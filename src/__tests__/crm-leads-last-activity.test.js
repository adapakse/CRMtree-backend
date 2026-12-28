'use strict';

// Last activity date on a lead, the "Activity" filter on the lead list and the
// weekly series of new leads in the report.

const request = require('supertest');
const app     = require('../app');
const db      = require('../config/database');
const { signAccessToken } = require('../middleware/auth');

const DOMAIN = 'lead-last-activity-test.crmtree.local';
let tenantId, rep;
const auth = () => ({ Authorization: `Bearer ${signAccessToken(rep)}` });

async function cleanUp() {
  for (const table of ['crm_lead_activities', 'crm_leads', 'audit_logs']) {
    await db.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
  }
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
}
async function createLead(company, createdAt = '2026-12-02') {
  const { rows: [lead] } = await db.query(
    `INSERT INTO crm_leads (company, assigned_to, tenant_id, created_at) VALUES ($1, $2, $3, $4) RETURNING id`,
    [company, rep.id, tenantId, createdAt]);
  return lead.id;
}
const addActivity = (leadId, type, createdAt, counts = true) => db.query(
  `INSERT INTO crm_lead_activities (lead_id, tenant_id, type, title, created_at, counts_as_activity) VALUES ($1, $2, $3, 'x', $4, $5)`,
  [leadId, tenantId, type, createdAt, counts]);
const listCompanies = async query =>
  (await request(app).get('/api/crm/leads').query(query).set(auth()).expect(200)).body.data.map(l => l.company).sort();

beforeAll(async () => {
  ({ rows: [{ id: tenantId }] } = await db.query(
    `INSERT INTO tenants (name, slug, is_active) VALUES ('Last activity', 'zz-lead-last-activity', TRUE)
     ON CONFLICT (slug) DO UPDATE SET is_active = TRUE, deleted_at = NULL RETURNING id`));
  await cleanUp();
  ({ rows: [rep] } = await db.query(
    `INSERT INTO users (email, first_name, last_name, is_active, crm_role, tenant_id)
     VALUES ($1, 'rep', 'Test', TRUE, 'salesperson', $2) RETURNING *`, [`rep@${DOMAIN}`, tenantId]));

  const called = await createLead('Called');
  await addActivity(called, 'call', '2026-12-10T10:00:00Z');
  await addActivity(called, 'note', '2026-12-05T10:00:00Z');
  await createLead('Untouched', '2026-12-09');
  const automatic = await createLead('Automatic only', '2026-12-09');
  await addActivity(automatic, 'marketing_email', '2026-12-10T10:00:00Z');
  await addActivity(automatic, 'task', '2026-12-10T10:00:00Z', false);
});

afterAll(async () => {
  await cleanUp();
  await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
});

test('keeps the newest date and ignores campaigns and automatic entries', async () => {
  const { rows } = await db.query('SELECT company, last_activity_at FROM crm_leads WHERE tenant_id = $1 ORDER BY company', [tenantId]);
  expect(rows.map(r => [r.company, r.last_activity_at?.toISOString() ?? null])).toEqual([
    ['Automatic only', null], ['Called', '2026-12-10T10:00:00.000Z'], ['Untouched', null],
  ]);
});

test('deleting the newest activity moves the date back', async () => {
  const leadId = await createLead('Deleted note', '2026-11-01');
  const readDate = async () => (await db.query('SELECT last_activity_at FROM crm_leads WHERE id = $1', [leadId])).rows[0].last_activity_at;
  await addActivity(leadId, 'note', '2026-11-02T10:00:00Z');
  await addActivity(leadId, 'note', '2026-11-03T10:00:00Z');
  await db.query(`DELETE FROM crm_lead_activities WHERE lead_id = $1 AND created_at = '2026-11-03T10:00:00Z'`, [leadId]);
  expect(await readDate()).toEqual(new Date('2026-11-02T10:00:00Z'));
  await db.query('DELETE FROM crm_lead_activities WHERE lead_id = $1', [leadId]);
  expect(await readDate()).toBeNull();
  await db.query('DELETE FROM crm_leads WHERE id = $1', [leadId]);
});

test('filters by no activity and by a date range including its last day', async () => {
  expect(await listCompanies({ no_activity: 'true' })).toEqual(['Automatic only', 'Untouched']);
  expect(await listCompanies({ last_activity_from: '2026-12-10', last_activity_to: '2026-12-10' })).toEqual(['Called']);
  expect(await listCompanies({ last_activity_from: '2026-12-11' })).toEqual([]);
  expect(await listCompanies({ no_activity: 'false' })).toHaveLength(3);
});

test('the report counts new leads by week', async () => {
  const { body } = await request(app).get('/api/crm/leads/report')
    .query({ date_from: '2026-12-01', date_to: '2026-12-31' }).set(auth()).expect(200);
  expect(body.new_leads_weekly).toEqual([
    { week_start: '2026-11-30', count: 1 }, { week_start: '2026-12-07', count: 2 },
  ]);
});
