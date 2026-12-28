'use strict';

// Softphone calls: saved with an entry on the lead, transcript fetched by the
// backend job, sent to the analysis, visible only inside the tenant.

jest.mock('axios');
jest.mock('../services/ai/aiClient', () => ({ ...jest.requireActual('../services/ai/aiClient'), callAi: jest.fn() }));
const axios   = require('axios');
const request = require('supertest');
const app     = require('../app');
const db      = require('../config/database');
const { signAccessToken } = require('../middleware/auth');
const { callAi } = require('../services/ai/aiClient');
const callAnalysisService = require('../services/callAnalysisService');
const service = require('../services/pbxTranscriptService');
const { copyLeadActivitiesToPartner } = require('../services/entityAttachmentService');

const DOMAIN = 'pbx-transcripts-test.crmtree.local';
const PHONE  = '+48 501 234 567';
const NIP    = '5261040828';
const DONE = {
  agent_status: 'finished', client_status: 'finished',
  agent_segments:  [{ start: 0, end: 2, text: 'Dzień dobry' }, { start: 2, end: 9, text: 'Świetnie' }],
  client_segments: [{ start: 0, end: 5, text: 'Szukam CRM' }],
};

let tenantId, otherTenantId, rep, colleague, stranger, leadId, partnerId;
const realAnalyzeOne = callAnalysisService.analyzeOne;
let analyzeOne;
const auth = user => ({ Authorization: `Bearer ${signAccessToken(user)}` });

async function createTenant(slug) {
  const { rows: [tenant] } = await db.query(
    `INSERT INTO tenants (name, slug, is_active, default_locale) VALUES ($1, $1, TRUE, 'pl')
     ON CONFLICT (slug) DO UPDATE SET is_active = TRUE, deleted_at = NULL RETURNING id`, [slug]);
  await db.query(
    `INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1, 'pbx', TRUE)
     ON CONFLICT (tenant_id, feature) DO UPDATE SET is_enabled = TRUE`, [tenant.id]);
  return tenant.id;
}

async function createUser(name, tenant) {
  const { rows: [user] } = await db.query(
    `INSERT INTO users (email, first_name, last_name, is_active, crm_role, tenant_id)
     VALUES ($1, $2, 'Test', TRUE, 'salesperson', $3) RETURNING *`, [`${name}@${DOMAIN}`, name, tenant]);
  await db.query('INSERT INTO user_pbx_credentials (user_id, pat_token) VALUES ($1, $2)', [user.id, 'test-token']);
  return user;
}

async function cleanUp() {
  const tenants = [tenantId, otherTenantId];
  for (const table of ['pbx_call_log', 'call_analysis_companies', 'crm_lead_activities', 'crm_partner_activities', 'crm_leads', 'crm_partners', 'audit_logs']) {
    await db.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [tenants]);
  }
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%@${DOMAIN}`]);
}

const logCall = (overrides = {}, user = rep) => request(app).post('/api/pbx/call-log').set(auth(user)).send({
  direction: 'outbound', status: 'answered', callee_number: PHONE, duration_sec: 65,
  started_at: new Date().toISOString(), pbx_call_id: 'pbx-1', ...overrides,
});
const readCall = async id => (await db.query('SELECT * FROM pbx_call_log WHERE id = $1', [id])).rows[0];
const passNoteWait = async () => {
  await db.query(`UPDATE pbx_call_log SET transcript_next_try_at = now() WHERE tenant_id = $1 AND transcript_status <> 'pending'`, [tenantId]);
  await service.processDueAnalyses();
};
const runQueue = async () => {
  await db.query(`UPDATE pbx_call_log SET transcript_next_try_at = now() WHERE tenant_id = $1 AND transcript_status = 'pending'`, [tenantId]);
  await service.processDueTranscripts();
};

beforeAll(async () => {
  tenantId      = await createTenant('zz-pbx-transcripts');
  otherTenantId = await createTenant('zz-pbx-transcripts-other');
  await cleanUp();
  rep       = await createUser('rep', tenantId);
  colleague = await createUser('colleague', tenantId);
  stranger  = await createUser('stranger', otherTenantId);
  analyzeOne = jest.spyOn(callAnalysisService, 'analyzeOne').mockResolvedValue({ status: 'done' });
});

beforeEach(async () => {
  axios.get.mockReset();
  analyzeOne.mockClear();
  for (const table of ['pbx_call_log', 'call_analysis_companies', 'crm_leads', 'crm_partners']) {
    await db.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1)`, [[tenantId, otherTenantId]]);
  }
  ({ rows: [{ id: leadId }] } = await db.query(
    `INSERT INTO crm_leads (company, phone, nip, assigned_to, tenant_id) VALUES ('Lead', $1, $2, $3, $4) RETURNING id`,
    [PHONE, NIP, rep.id, tenantId]));
  ({ rows: [{ id: partnerId }] } = await db.query(
    `INSERT INTO crm_partners (company, tenant_id, manager_id) VALUES ('Partner', $1, $2) RETURNING id`, [tenantId, rep.id]));
});

afterAll(async () => {
  await cleanUp();
  await db.query('DELETE FROM tenants WHERE id = ANY($1)', [[tenantId, otherTenantId]]);
});

test('joins both legs by the end of the phrase and skips empty ones', () => {
  expect(service.assembleTranscript({ ...DONE, client_segments: [...DONE.client_segments, { start: 9, end: 10, text: ' ' }] }, 'Anna'))
    .toBe('[Anna] Dzień dobry\n[Klient] Szukam CRM\n[Anna] Świetnie');
});

test('an answered call is matched by number, added to the lead and queued', async () => {
  const res = await logCall();
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ ok: true, lead_id: leadId, transcript_status: 'pending' });

  const { rows: [activity] } = await db.query('SELECT * FROM crm_lead_activities WHERE lead_id = $1', [leadId]);
  expect(activity).toMatchObject({
    id: res.body.activity_id, type: 'call', status: 'closed', duration_min: 1,
    title: `Połączenie wychodzące do ${PHONE}`, created_by: rep.id,
  });
  const lead = await request(app).get(`/api/crm/leads/${leadId}`).set(auth(rep));
  expect(lead.body.activities[0].is_softphone_call).toBe(true);
  expect(lead.body.last_activity_at).not.toBeNull();
});

test('a repeated save of the same call returns the first one', async () => {
  const started_at = new Date().toISOString();
  const first  = await logCall({ started_at });
  const second = await logCall({ started_at });
  expect(second.body).toEqual(first.body);
  const { rows } = await db.query('SELECT id FROM crm_lead_activities WHERE lead_id = $1', [leadId]);
  expect(rows).toHaveLength(1);
});

test('missed and very short calls are not queued', async () => {
  expect((await logCall({ status: 'not_answered', duration_sec: 0 })).body).toMatchObject({ activity_id: null, transcript_status: 'none' });
  expect((await logCall({ duration_sec: 3 })).body.transcript_status).toBe('too_short');
});

test('the job stores a ready transcript and sends it to the analysis once', async () => {
  const { body: { id } } = await logCall();
  axios.get.mockResolvedValue({ data: DONE });
  await runQueue();
  await service.processDueAnalyses();
  expect(analyzeOne).not.toHaveBeenCalled(); // still waiting for a note
  await passNoteWait();
  await passNoteWait();

  const call = await readCall(id);
  expect(call.transcript_status).toBe('ready');
  expect(call.transcript_text).toBe('[rep Test] Dzień dobry\n[Klient] Szukam CRM\n[rep Test] Świetnie');
  const { rows } = await db.query('SELECT * FROM call_analysis_companies WHERE tenant_id = $1', [tenantId]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ nip: NIP, company_name: 'Lead', calls_count: 1, salesperson_id: rep.id });
  expect(analyzeOne).toHaveBeenCalledTimes(1);
});

test('an unfinished transcript is retried and given up after the time limit', async () => {
  const { body: { id } } = await logCall();
  axios.get.mockResolvedValue({ data: { agent_status: 'processing', client_status: 'processing' } });
  await runQueue();
  const waiting = await readCall(id);
  expect(waiting.transcript_status).toBe('pending');
  expect(new Date(waiting.transcript_next_try_at).getTime()).toBeGreaterThan(Date.now());

  await db.query(`UPDATE pbx_call_log SET created_at = now() - interval '4 hours' WHERE id = $1`, [id]);
  await runQueue();
  expect(await readCall(id)).toMatchObject({ transcript_status: 'unavailable', transcript_error: 'timeout' });
  expect(analyzeOne).not.toHaveBeenCalled();
});

test('a transcript that became ready during downtime is still fetched', async () => {
  const { body: { id } } = await logCall();
  await db.query(`UPDATE pbx_call_log SET created_at = now() - interval '4 hours' WHERE id = $1`, [id]);
  axios.get.mockResolvedValue({ data: DONE });
  await runQueue();
  expect((await readCall(id)).transcript_status).toBe('ready');
  expect(analyzeOne).toHaveBeenCalledTimes(1);
});

test('a failed hand-over to the analysis is repeated', async () => {
  const { body: { id } } = await logCall();
  axios.get.mockResolvedValue({ data: DONE });
  await runQueue();
  const addCallNote = jest.spyOn(callAnalysisService, 'addCallNote').mockRejectedValueOnce(new Error('db down'));
  await passNoteWait();
  expect((await readCall(id)).analysis_sent_at).toBeNull();
  await passNoteWait();
  expect((await readCall(id)).analysis_sent_at).not.toBeNull();
  addCallNote.mockRestore();
});

test('a lookup skips calls already assigned and asks only for the time of this call', async () => {
  const first = await logCall({ pbx_call_id: '77' });
  const { body: { id } } = await logCall({ pbx_call_id: null });
  await db.query(`UPDATE pbx_call_log SET transcript_status = 'ready' WHERE id = $1`, [first.body.id]);
  axios.get.mockImplementation(async url => url.endsWith('/transcription')
    ? { data: DONE }
    : { data: [{ id: 77, called_number: '501234567', started_at: new Date().toISOString() }] });
  await runQueue();
  const call = await readCall(id);
  expect(call).toMatchObject({ transcript_status: 'pending', transcript_error: 'call_not_found' });
  const { params } = axios.get.mock.calls[0][1];
  expect(params.started_from).toBe((await readCall(first.body.id)).created_at.toISOString());
  expect(params.started_to).toBe(call.created_at.toISOString());
});

test('after the conversion the partner has the calls and gets the new ones', async () => {
  const { body: { id } } = await logCall();
  await db.query('UPDATE crm_partners SET lead_id = $1 WHERE id = $2', [leadId, partnerId]);
  await db.query('UPDATE crm_leads SET converted_at = now() WHERE id = $1', [leadId]);
  await copyLeadActivitiesToPartner({ tenantId, leadId, partnerId });
  expect(await readCall(id)).toMatchObject({ lead_id: leadId, partner_id: partnerId, partner_activity_id: expect.any(Number) });
  expect((await logCall()).body).toMatchObject({ lead_id: null, partner_id: partnerId });
  const { body } = await request(app).get(`/api/crm/partners/${partnerId}/call-transcripts`).set(auth(rep));
  expect(body).toHaveLength(2);
});

test('without a call ID the call is looked up in the exchange history', async () => {
  const { body: { id } } = await logCall({ pbx_call_id: null });
  axios.get.mockImplementation(async url => url.endsWith('/transcription')
    ? { data: DONE }
    : { data: [{ id: 77, called_number: '501234567', started_at: new Date().toISOString() }] });
  await runQueue();
  expect((await readCall(id)).transcript_status).toBe('ready');
  expect(axios.get.mock.calls[0][0]).toMatch(/outbound-calls$/);
  expect(axios.get.mock.calls[1][0]).toMatch(/outbound-calls\/77\/transcription$/);
});

test('only the caller can add a note; it is analysed together with the transcript', async () => {
  const { body: { id, activity_id } } = await logCall();
  const patch = user => request(app).patch(`/api/pbx/call-log/${id}/note`).set(auth(user)).send({ note: 'Oddzwonić' });
  expect((await patch(colleague)).status).toBe(404);
  expect((await patch(stranger)).status).toBe(404);
  expect((await patch(rep)).status).toBe(200);
  expect(analyzeOne).not.toHaveBeenCalled();

  const { rows: [activity] } = await db.query('SELECT body FROM crm_lead_activities WHERE id = $1', [activity_id]);
  expect(activity.body).toBe('Oddzwonić');
  axios.get.mockResolvedValue({ data: DONE });
  await runQueue();
  const { rows: [company] } = await db.query('SELECT notes_text FROM call_analysis_companies WHERE tenant_id = $1', [tenantId]);
  expect(company.notes_text).toMatch(/Oddzwonić\n\n\[rep Test\] Dzień dobry/);
});

test('a note added after the analysis joins the same call and is analysed again', async () => {
  const { body: { id } } = await logCall();
  axios.get.mockResolvedValue({ data: DONE });
  await runQueue();
  await passNoteWait();
  await request(app).patch(`/api/pbx/call-log/${id}/note`).set(auth(rep)).send({ note: 'Oddzwonić w piątek' }).expect(200);
  const { rows: [company] } = await db.query(
    'SELECT notes_text, calls_count, analysis_status FROM call_analysis_companies WHERE tenant_id = $1', [tenantId]);
  expect(company).toMatchObject({ calls_count: 1, analysis_status: 'pending' });
  expect(company.notes_text).toMatch(/Świetnie\n\n---\n\nOddzwonić w piątek$/);
  expect(analyzeOne).toHaveBeenCalledTimes(2);
});

test('the second analysis of a call moves its follow-up instead of adding another', async () => {
  analyzeOne.mockImplementation(realAnalyzeOne);
  const answer = followUpDate => ({ content: JSON.stringify({ score: 60, summary: 'x', follow_up_required: true, follow_up_date_iso: followUpDate }) });
  // A follow-up never lands on a weekend, so neither do the dates given here.
  const inDays = days => {
    const date = new Date(Date.now() + days * 86_400_000);
    while ([0, 6].includes(date.getUTCDay())) date.setUTCDate(date.getUTCDate() + 1);
    return date.toISOString().slice(0, 10);
  };
  callAi.mockResolvedValueOnce(answer(inDays(10))).mockResolvedValueOnce(answer(inDays(20)));

  const { body: { id } } = await logCall();
  axios.get.mockResolvedValue({ data: DONE });
  await runQueue();
  await passNoteWait();
  await analyzeOne.mock.results[0].value;
  await request(app).patch(`/api/pbx/call-log/${id}/note`).set(auth(rep)).send({ note: 'Jednak później' }).expect(200);
  await analyzeOne.mock.results[1].value;

  const { rows: tasks } = await db.query(
    `SELECT activity_at FROM crm_lead_activities WHERE lead_id = $1 AND type = 'task'`, [leadId]);
  expect(tasks.map(task => task.activity_at.toISOString().slice(0, 10))).toEqual([inDays(20)]);
  analyzeOne.mockResolvedValue({ status: 'done' });
});

describe('missed incoming call', () => {
  const missCall = (overrides, user) => logCall({
    direction: 'inbound', status: 'missed', callee_number: undefined, caller_number: PHONE, duration_sec: 0, ...overrides }, user);
  const readNotes = async () => (await db.query(
    'SELECT id, type, status, title, assigned_to FROM crm_lead_activities WHERE lead_id = $1 ORDER BY id', [leadId])).rows;

  test('leaves an open note visible on the card, without moving the last activity', async () => {
    await missCall();
    expect(await readNotes()).toEqual([expect.objectContaining({
      type: 'note', status: 'new', title: `Nieodebrane połączenie od ${PHONE}`, assigned_to: rep.id })]);
    const { body: lead } = await request(app).get(`/api/crm/leads/${leadId}`).set(auth(rep)).expect(200);
    expect(lead.activities[0].is_softphone_call).toBe(false);
    const { rows: [{ last_activity_at: lastActivityAt }] } = await db.query('SELECT last_activity_at FROM crm_leads WHERE id = $1', [leadId]);
    expect(lastActivityAt).toBeNull();
  });

  test('leaves the note on a partner too', async () => {
    await db.query('UPDATE crm_partners SET phone = $2 WHERE id = $1', [partnerId, '600 700 800']);
    await missCall({ caller_number: '600700800' });
    const { rows } = await db.query('SELECT type, status FROM crm_partner_activities WHERE partner_id = $1', [partnerId]);
    expect(rows).toEqual([{ type: 'note', status: 'new' }]);
  });

  test.each([['the same ID', 'pbx-1', 1], ['no ID', undefined, 1], ['different IDs', 'pbx-2', 2]])(
    'reported by two people at once with %s', async (_, secondId, expectedNotes) => {
      await Promise.all([missCall({}, rep), missCall({ pbx_call_id: secondId }, colleague)]);
      expect(await readNotes()).toHaveLength(expectedNotes);
    });

  test('the note goes away when a colleague answered, unless someone worked on it', async () => {
    await missCall();
    const answer = () => logCall({ direction: 'inbound', callee_number: undefined, caller_number: PHONE, duration_sec: 5 }, colleague);
    await db.query(`UPDATE crm_lead_activities SET body = 'Oddzwonię' WHERE lead_id = $1`, [leadId]);
    await answer();
    expect((await readNotes()).map(note => note.type)).toEqual(['note', 'call']);
    await db.query(`UPDATE crm_lead_activities SET body = NULL WHERE lead_id = $1`, [leadId]);
    await answer();
    expect((await readNotes()).map(note => note.type)).toEqual(['call', 'call']);
  });

  test('a second tab of the person who answered leaves no note', async () => {
    await missCall();
    await logCall({ direction: 'inbound', callee_number: undefined, caller_number: PHONE, duration_sec: 5 });
    expect((await readNotes()).map(note => note.type)).toEqual(['call']);
  });

  test.each([
    ['answered by a colleague a moment earlier', -3, 60, 0],
    ['after a finished earlier call', -50, 10, 1],
    ['answered later', 30, 10, 0],
  ])('the counter on the list: %s', async (_, offsetSec, durationSec, expectedCount) => {
    const missedAt = Date.now() - 3_600_000;
    await missCall({ started_at: new Date(missedAt).toISOString() });
    await logCall({ direction: 'inbound', callee_number: undefined, caller_number: PHONE, duration_sec: durationSec,
      started_at: new Date(missedAt + offsetSec * 1000).toISOString() }, colleague);
    const { body } = await request(app).get('/api/crm/leads').set(auth(rep)).expect(200);
    const leads = body.data || body.leads || body.items || body;
    expect(leads.find(lead => String(lead.id) === String(leadId)).missed_call_count).toBe(expectedCount);
  });
});

test.each(['hold', 'archived'])('a company with status %s keeps it and is not analysed after a call', async status => {
  await db.query(
    `INSERT INTO call_analysis_companies (tenant_id, nip, analysis_status, imported_by) VALUES ($1, $2, $3, $4)`,
    [tenantId, NIP, status, rep.id]);
  axios.get.mockResolvedValue({ data: DONE });
  await logCall();
  await runQueue();
  await passNoteWait();
  const { rows: [company] } = await db.query('SELECT analysis_status, notes_text FROM call_analysis_companies WHERE nip = $1 AND tenant_id = $2', [NIP, tenantId]);
  expect(company.analysis_status).toBe(status);
  expect(company.notes_text).toContain('Szukam CRM');
  expect(analyzeOne).not.toHaveBeenCalled();
});

test('an interrupted analysis is repeated, an old one only goes back to the list', async () => {
  await db.query(
    `INSERT INTO call_analysis_companies (tenant_id, nip, analysis_status, imported_by, updated_at) VALUES
       ($1, '1111111111', 'analyzing', $2, now() - interval '20 minutes'),
       ($1, '2222222222', 'analyzing', $2, now() - interval '3 days'),
       ($1, '3333333333', 'analyzing', $2, now())`, [tenantId, rep.id]);
  analyzeOne.mockResolvedValue({ status: 'done' });
  await service.resumeInterruptedAnalyses();
  await service.resumeInterruptedAnalyses();
  expect(analyzeOne.mock.calls).toEqual([[tenantId, '1111111111']]);
  const { rows } = await db.query('SELECT nip, analysis_status FROM call_analysis_companies WHERE tenant_id = $1 ORDER BY nip', [tenantId]);
  expect(rows.map(row => row.analysis_status)).toEqual(['analyzing', 'pending', 'analyzing']);
});

test('the tab lists answered calls of the lead or the partner', async () => {
  await logCall();
  await logCall({ status: 'not_answered' });
  await logCall({ callee_number: '600700800', partner_id: partnerId });

  const lead = await request(app).get(`/api/crm/leads/${leadId}/call-transcripts`).set(auth(rep));
  expect(lead.body).toHaveLength(1);
  expect(lead.body[0]).toMatchObject({ user_name: 'rep Test', transcript_status: 'pending', duration_sec: 65 });

  const partner = await request(app).get(`/api/crm/partners/${partnerId}/call-transcripts`).set(auth(rep));
  expect(partner.body).toHaveLength(1);
});

test('another tenant sees nothing and cannot attach a call to a foreign lead', async () => {
  await logCall();
  expect((await request(app).get(`/api/crm/leads/${leadId}/call-transcripts`).set(auth(stranger))).status).toBe(404);
  const partner = await request(app).get(`/api/crm/partners/${partnerId}/call-transcripts`).set(auth(stranger));
  expect(partner.body?.length ?? 0).toBe(0);

  const res = await logCall({ lead_id: leadId }, stranger);
  expect(res.body).toMatchObject({ lead_id: null, activity_id: null });
});
