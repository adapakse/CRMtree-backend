'use strict';

jest.mock('../services/pushService', () => ({ sendToUsers: jest.fn().mockResolvedValue(undefined) }));

const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');
const emailUtil = require('../utils/email');
const googleAds = require('../services/googleAdsLeadService');

const tenants = [];
let tenantId, otherTenantId, admin, owner, salesperson, otherAdmin, webhookUrl, googleKey;
const tokens = {};

async function createUser(label, tenant, { isAdmin = false, isActive = true } = {}) {
  const { rows: [user] } = await db.query(`INSERT INTO users
    (tenant_id, email, first_name, last_name, is_active, is_admin, crm_role)
    VALUES ($1,$2,$3,'GoogleAds',$4,$5,'salesperson') RETURNING *`,
  [tenant, `${label}-${tenant}@googleads.test`, label, isActive, isAdmin]);
  tokens[user.id] = signAccessToken(user);
  return user;
}

const api = (method, url, user = admin) => request(app)[method](url).set('Authorization', `Bearer ${tokens[user.id]}`);

let leadSeq = 0;
function submission({ columns = [], isTest = false, key = googleKey, leadId } = {}) {
  leadSeq += 1;
  return {
    lead_id: leadId || `test-lead-${Date.now()}-${leadSeq}`,
    api_version: '1.0',
    form_id: 4242,
    campaign_id: 777,
    gcl_id: 'GCL-abc',
    google_key: key,
    is_test: isTest,
    lead_submit_time: '2026-11-29T10:15:00Z',
    user_column_data: columns.map(([columnId, value, name]) => ({ column_id: columnId, string_value: value, column_name: name || columnId })),
  };
}
const post = (body) => request(app).post(new URL(webhookUrl).pathname).send(body);

beforeAll(async () => {
  for (const other of [false, true]) {
    const slug = `zz-google-ads-${other ? 'other-' : ''}${Date.now()}`;
    const { rows: [tenant] } = await db.query('INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id', [slug]);
    tenants.push(tenant.id);
    if (other) otherTenantId = tenant.id; else tenantId = tenant.id;
    await db.query("INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1,'google_ads_leads',true)", [tenant.id]);
  }
  await db.query(`INSERT INTO app_settings (tenant_id, key, value, value_type, label)
    VALUES ($1, 'crm.consent_types', '[{"key":"marketing_comm","label":"Marketing"}]', 'json', 'Consent types')`, [tenantId]);
  admin = await createUser('admin', tenantId, { isAdmin: true });
  owner = await createUser('owner', tenantId);
  salesperson = await createUser('sales', tenantId);
  otherAdmin = await createUser('other-admin', otherTenantId, { isAdmin: true });
  jest.spyOn(emailUtil, 'sendCrmOwnerAssigned').mockResolvedValue(undefined);
  jest.spyOn(emailUtil, 'sendCrmActivityAssigned').mockResolvedValue(undefined);
});

afterAll(async () => {
  await db.query('DELETE FROM crm_contact_consents WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM google_ads_lead_events WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM crm_lead_activities WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM tenant_google_ads_config WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM app_settings WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM users WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
});

describe('settings', () => {
  test('only a tenant admin reads the settings; the key is never in them', async () => {
    expect((await api('get', '/api/crm/google-ads/settings', salesperson)).status).toBe(403);
    const res = await api('get', '/api/crm/google-ads/settings');
    expect(res.status).toBe(200);
    expect(res.body.webhook_url).toMatch(/\/api\/webhooks\/google-ads\/[0-9a-f]{48}$/);
    expect(JSON.stringify(res.body)).not.toMatch(/google_key/);
    expect(res.body.owners.map(o => o.id)).toEqual(expect.arrayContaining([owner.id, admin.id]));
    webhookUrl = res.body.webhook_url;
    googleKey = (await api('get', '/api/crm/google-ads/settings/key')).body.google_key;
    expect(googleKey).toMatch(/^[0-9a-f]{48}$/);
  });

  test('cannot be switched on without an owner, nor with an owner from another tenant', async () => {
    expect((await api('put', '/api/crm/google-ads/settings').send({ is_enabled: true })).status).toBe(400);
    expect((await api('put', '/api/crm/google-ads/settings').send({ is_enabled: true, default_owner_id: otherAdmin.id })).status).toBe(400);
    const res = await api('put', '/api/crm/google-ads/settings').send({
      is_enabled: true, default_owner_id: owner.id, lead_source: 'GoogleAds_PMax', follow_up_hours: 3,
      consent_column: 'marketing_consent', consent_key: 'marketing_comm',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ is_enabled: true, default_owner_id: owner.id, follow_up_hours: 3 });
  });
});

describe('webhook', () => {
  test('rejects an unknown URL and a wrong key', async () => {
    expect((await request(app).post('/api/webhooks/google-ads/deadbeefdeadbeefdeadbeef').send(submission())).status).toBe(404);
    expect((await post(submission({ key: 'wrong' }))).status).toBe(401);
  });

  test('a test submission creates no lead', async () => {
    const res = await post(submission({ isTest: true, columns: [['EMAIL', 'test@example.com']] }));
    expect(res.status).toBe(200);
    const { rows } = await db.query("SELECT count(*)::int n FROM crm_leads WHERE tenant_id=$1", [tenantId]);
    expect(rows[0].n).toBe(0);
  });

  test('a repeated test submission (same lead_id) refreshes its log entry instead of vanishing', async () => {
    const leadId = `google-test-data-${Date.now()}`;
    await post(submission({ isTest: true, leadId, columns: [['FULL_NAME', 'First Test']] }));
    await db.query('UPDATE google_ads_lead_events SET created_at = NOW() - INTERVAL \'1 hour\' WHERE tenant_id=$1 AND google_lead_id=$2', [tenantId, leadId]);
    const res = await post(submission({ isTest: true, leadId, columns: [['FULL_NAME', 'Second Test']] }));
    expect(res.status).toBe(200);
    const { rows } = await db.query(
      "SELECT result, contact_name, created_at > NOW() - INTERVAL '1 minute' AS fresh FROM google_ads_lead_events WHERE tenant_id=$1 AND google_lead_id=$2",
      [tenantId, leadId]);
    expect(rows).toEqual([{ result: 'test', contact_name: 'Second Test', fresh: true }]);
  });

  test('creates a lead named after the business e-mail domain, owned by the configured owner, with a follow-up task and consent', async () => {
    const body = submission({ columns: [
      ['FULL_NAME', 'Jan Kowalski'], ['EMAIL', 'Jan.Kowalski@Firma-Testowa.pl'], ['PHONE_NUMBER', '+48 600 100 200'],
      ['marketing_consent', 'Tak', 'Zgoda marketingowa'], ['budget', 'ok. 50 tys.', 'Budżet'], ['when', 'Q1 2027', 'Kiedy wdrożenie?'],
    ] });
    const res = await post(body);
    expect(res.status).toBe(200);
    const { rows: [lead] } = await db.query("SELECT * FROM crm_leads WHERE tenant_id=$1 AND email='jan.kowalski@firma-testowa.pl'", [tenantId]);
    expect(lead).toMatchObject({ company: 'firma-testowa.pl', website: 'https://firma-testowa.pl', contact_name: 'Jan Kowalski',
      assigned_to: owner.id, source: 'GoogleAds_PMax', tags: ['google-ads'] });
    expect(lead.notes).toContain('Budżet: ok. 50 tys.');
    expect(lead.notes).toContain('Kiedy wdrożenie? Q1 2027');
    // Submitted 10:15 UTC = 11:15 in the tenant's default time zone (Europe/Warsaw, CET)
    expect(lead.notes).toContain('11:15');
    const { rows: tasks } = await db.query('SELECT * FROM crm_lead_activities WHERE lead_id=$1', [lead.id]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ type: 'task', priority: 'asap', assigned_to: owner.id, reminder_type: 'at_due', status: 'new' });
    const { rows: [consent] } = await db.query("SELECT value, source FROM crm_contact_consents WHERE tenant_id=$1 AND email='jan.kowalski@firma-testowa.pl'", [tenantId]);
    expect(consent).toEqual({ value: 'granted', source: 'google_ads_form' });
    expect(emailUtil.sendCrmOwnerAssigned).toHaveBeenCalled();

    // The same lead delivered again by Google is ignored
    expect((await post(body)).status).toBe(200);
    const { rows: again } = await db.query("SELECT count(*)::int n FROM crm_leads WHERE tenant_id=$1 AND email='jan.kowalski@firma-testowa.pl'", [tenantId]);
    expect(again[0].n).toBe(1);
  });

  test('a known phone number adds a task to the existing lead instead of a duplicate', async () => {
    const res = await post(submission({ columns: [['FULL_NAME', 'Jan K.'], ['PHONE_NUMBER', '600100200']] }));
    expect(res.status).toBe(200);
    const { rows: leads } = await db.query("SELECT id FROM crm_leads WHERE tenant_id=$1", [tenantId]);
    expect(leads).toHaveLength(1);
    const { rows: tasks } = await db.query('SELECT title FROM crm_lead_activities WHERE lead_id=$1 ORDER BY id', [leads[0].id]);
    expect(tasks).toHaveLength(2);
    expect(emailUtil.sendCrmActivityAssigned).toHaveBeenCalled();
    const { rows: [event] } = await db.query("SELECT result, lead_id FROM google_ads_lead_events WHERE tenant_id=$1 ORDER BY id DESC LIMIT 1", [tenantId]);
    expect(event).toEqual({ result: 'merged', lead_id: leads[0].id });
  });

  test('a free mailbox falls back to the person name; the form company answer wins over everything', async () => {
    await post(submission({ columns: [['FULL_NAME', 'Anna Nowak'], ['EMAIL', 'anna.nowak@gmail.com']] }));
    await post(submission({ columns: [['FULL_NAME', 'Piotr Wiśniewski'], ['EMAIL', 'piotr@agencja.pl'], ['COMPANY_NAME', 'Agencja Reklamowa Sp. z o.o.']] }));
    const { rows } = await db.query("SELECT email, company FROM crm_leads WHERE tenant_id=$1 AND email IN ('anna.nowak@gmail.com','piotr@agencja.pl') ORDER BY email", [tenantId]);
    expect(rows).toEqual([
      { email: 'anna.nowak@gmail.com', company: 'Anna Nowak' },
      { email: 'piotr@agencja.pl', company: 'Agencja Reklamowa Sp. z o.o.' },
    ]);
  });

  test('an inactive owner hands the lead to a tenant admin', async () => {
    await db.query('UPDATE users SET is_active=false WHERE id=$1', [owner.id]);
    try {
      await post(submission({ columns: [['EMAIL', 'kontakt@nowa-firma.pl']] }));
      const { rows: [lead] } = await db.query("SELECT assigned_to FROM crm_leads WHERE tenant_id=$1 AND email='kontakt@nowa-firma.pl'", [tenantId]);
      expect(lead.assigned_to).toBe(admin.id);
    } finally {
      await db.query('UPDATE users SET is_active=true WHERE id=$1', [owner.id]);
    }
  });

  test('escapes HTML from the form in the activity body', async () => {
    await post(submission({ columns: [['EMAIL', 'xss@hacker-firma.pl'], ['note', '<img src=x onerror=alert(1)>', 'Uwagi']] }));
    const { rows: [task] } = await db.query(`SELECT a.body FROM crm_lead_activities a JOIN crm_leads l ON l.id=a.lead_id
      WHERE l.tenant_id=$1 AND l.email='xss@hacker-firma.pl'`, [tenantId]);
    expect(task.body).not.toContain('<img');
    expect(task.body).toContain('&lt;img');
  });

  test('a switched-off integration rejects submissions', async () => {
    await api('put', '/api/crm/google-ads/settings').send({ is_enabled: false });
    expect((await post(submission({ columns: [['EMAIL', 'late@firma-off.pl']] }))).status).toBe(403);
    await api('put', '/api/crm/google-ads/settings').send({ is_enabled: true });
  });
});

describe('event log', () => {
  test('is paged, filterable and tenant-scoped', async () => {
    const all = await api('get', '/api/crm/google-ads/events');
    expect(all.status).toBe(200);
    expect(all.body.total).toBeGreaterThanOrEqual(6);
    const merged = await api('get', '/api/crm/google-ads/events?result=merged');
    expect(merged.body.items.every(e => e.result === 'merged')).toBe(true);
    const paged = await api('get', '/api/crm/google-ads/events?page=1&page_size=2');
    expect(paged.body.items).toHaveLength(2);
    expect((await api('get', '/api/crm/google-ads/events?page_size=500')).status).toBe(400);
    const other = await api('get', '/api/crm/google-ads/events', otherAdmin);
    expect(other.body.total).toBe(0);
  });
});

describe('company name rule', () => {
  const texts = (key, params) => `Lead Google Ads ${params.phone}`;
  test.each([
    [{ company: 'ACME S.A.', email: 'a@acme.pl' }, 'ACME S.A.'],
    [{ email: 'a@acme.pl' }, 'acme.pl'],
    [{ email: 'a@wp.pl', fullName: 'Ola Ola' }, 'Ola Ola'],
    [{ phone: '+48 1' }, 'Lead Google Ads +48 1'],
  ])('%j → %s', (submissionData, expected) => {
    expect(googleAds.companyNameFor(submissionData, texts).company).toBe(expected);
  });
});
