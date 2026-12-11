'use strict';

// Inbox module — routes against the database:
//  - privacy: a mailbox is visible to its owner only (also not to the tenant admin),
//  - the module flag gates everything,
//  - create-lead creates the lead and moves the sender's whole thread onto it,
//  - a sender whose company is already in CRM is blocked, with the owner's name,
//  - linking to a record outside the caller's scope is refused,
//  - the blocklist reclassifies, retention removes old unlinked rows only,
//  - the import range can never exceed the retention.
// The mail provider is never called — gmailService.getMessage is replaced.

const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const gmailService = require('../services/gmailService');
const mailboxService = require('../services/mailboxService');
const { signAccessToken } = require('../middleware/auth');

const DOMAIN = '@inbox-test.crmtree.local';
const SLUG_ON = 'zz-inbox-on';
const SLUG_OFF = 'zz-inbox-off';

let ON;    // { id, admin, anna, bartek } — each { id, token }
let OFF;

async function mkTenant(slug, isFeatureOn) {
  const { rows: [tenant] } = await db.query(
    `INSERT INTO tenants (name, slug, is_active, active_email_provider) VALUES ($1, $2, TRUE, 'gmail')
     ON CONFLICT (slug) DO UPDATE SET is_active = TRUE, deleted_at = NULL, active_email_provider = 'gmail'
     RETURNING id`,
    [`Inbox ${slug}`, slug],
  );
  await db.query(
    `INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1, 'email_inbox', $2)
     ON CONFLICT (tenant_id, feature) DO UPDATE SET is_enabled = EXCLUDED.is_enabled`,
    [tenant.id, isFeatureOn],
  );
  const mkUser = async (local, isAdmin, role) => {
    const { rows: [user] } = await db.query(
      `INSERT INTO users (email, first_name, last_name, is_admin, is_active, crm_role, tenant_id)
       VALUES ($1, $2, 'Test', $3, TRUE, $4, $5) RETURNING *`,
      [`${local}.${slug}${DOMAIN}`, local, isAdmin, role, tenant.id],
    );
    return { id: user.id, token: signAccessToken(user) };
  };
  return {
    id: tenant.id,
    admin: await mkUser('admin', true, 'sales_manager'),
    anna: await mkUser('anna', false, 'salesperson'),
    bartek: await mkUser('bartek', false, 'salesperson'),
  };
}

async function cleanup() {
  const { rows } = await db.query('SELECT id FROM tenants WHERE slug = ANY($1)', [[SLUG_ON, SLUG_OFF]]);
  const ids = rows.map((row) => row.id);
  if (!ids.length) return;
  await db.query('DELETE FROM mailbox_messages WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM mailbox_blocklist WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_email_message_reads WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_lead_activities WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_partner_activities WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_lead_contacts WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM audit_logs WHERE user_email LIKE $1', [`%${DOMAIN}`]);
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%${DOMAIN}`]);
  await db.query('DELETE FROM app_settings WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM tenant_features WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM tenants WHERE id = ANY($1)', [ids]);
}

let messageCounter = 0;
async function addMessage(owner, overrides = {}) {
  messageCounter += 1;
  const row = {
    provider_message_id: `msg-${messageCounter}`,
    thread_id: `thread-${messageCounter}`,
    from_email: 'jan@klient-testowy.pl',
    from_name: 'Jan Nowak',
    subject: 'Zapytanie ofertowe',
    snippet: 'Dzień dobry, proszę o ofertę.',
    received_at: new Date(),
    classification: 'unknown',
    created_at: new Date(),
    ...overrides,
  };
  const { rows: [inserted] } = await db.query(
    `INSERT INTO mailbox_messages
       (tenant_id, mailbox_user_id, provider, provider_message_id, thread_id, from_email, from_name,
        subject, snippet, received_at, classification, created_at)
     VALUES ($1, $2, 'gmail', $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [ON.id, owner.id, row.provider_message_id, row.thread_id, row.from_email, row.from_name,
      row.subject, row.snippet, row.received_at, row.classification, row.created_at],
  );
  return inserted.id;
}

const api = (user) => ({
  get: (path) => request(app).get(`/api/crm/inbox${path}`).set('Authorization', `Bearer ${user.token}`),
  post: (path, payload) => request(app).post(`/api/crm/inbox${path}`).set('Authorization', `Bearer ${user.token}`).send(payload),
  delete: (path) => request(app).delete(`/api/crm/inbox${path}`).set('Authorization', `Bearer ${user.token}`),
});

beforeAll(async () => {
  await cleanup();
  ON = await mkTenant(SLUG_ON, true);
  OFF = await mkTenant(SLUG_OFF, false);
});

afterAll(async () => {
  await cleanup();
});

beforeEach(async () => {
  await db.query('DELETE FROM mailbox_messages WHERE tenant_id = $1', [ON.id]);
  await db.query('DELETE FROM mailbox_blocklist WHERE tenant_id = $1', [ON.id]);
  await db.query('DELETE FROM crm_lead_activities WHERE tenant_id = $1', [ON.id]);
  await db.query('DELETE FROM crm_lead_contacts WHERE tenant_id = $1', [ON.id]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = $1', [ON.id]);
  jest.restoreAllMocks();
});

describe('module flag', () => {
  test('every route answers 403 when the tenant does not have the module', async () => {
    const response = await api(OFF.anna).get('/');
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('FEATURE_DISABLED');
  });
});

describe('privacy', () => {
  test('the list shows only the caller\'s own mailbox', async () => {
    await addMessage(ON.anna);
    await addMessage(ON.bartek);

    const own = await api(ON.anna).get('/');
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ total: 1, page: 1 });
    expect(own.body.items).toHaveLength(1);

    const admin = await api(ON.admin).get('/');
    expect(admin.body.total).toBe(0);
  });

  test('another user\'s message is "not found" for a colleague and for the tenant admin', async () => {
    const messageId = await addMessage(ON.anna);
    const getMessage = jest.spyOn(gmailService, 'getMessage');

    for (const intruder of [ON.bartek, ON.admin]) {
      expect((await api(intruder).get(`/${messageId}`)).status).toBe(404);
      expect((await api(intruder).get(`/${messageId}/lead-draft`)).status).toBe(404);
      expect((await api(intruder).post(`/${messageId}/dismiss`)).status).toBe(404);
      expect((await api(intruder).post(`/${messageId}/create-lead`, { company: 'X' })).status).toBe(404);
    }
    expect(getMessage).not.toHaveBeenCalled();
  });
});

describe('reading', () => {
  test('views, search and the unknown counter', async () => {
    await addMessage(ON.anna, { subject: 'Oferta na dachy' });
    await addMessage(ON.anna, { classification: 'ignored', from_email: 'noreply@sklep.pl' });
    await addMessage(ON.anna, { classification: 'dismissed' });

    expect((await api(ON.anna).get('/?view=all')).body.total).toBe(3);
    expect((await api(ON.anna).get('/?view=unknown')).body.total).toBe(1);
    expect((await api(ON.anna).get('/?view=linked')).body.total).toBe(0);
    expect((await api(ON.anna).get('/?q=dachy')).body.total).toBe(1);
    expect((await api(ON.anna).get('/?view=wrong')).status).toBe(400);
    expect((await api(ON.anna).get('/?page_size=51')).status).toBe(400);
    expect((await api(ON.anna).get('/counts')).body).toEqual({ unread_unknown: 1, unknown: 1 });
  });

  test('opening a message returns the live content and marks it read', async () => {
    const messageId = await addMessage(ON.anna);
    jest.spyOn(gmailService, 'getMessage').mockResolvedValue({
      cleanBody: '<p>Treść</p>', quotedBody: '', attachments: [{ filename: 'oferta.pdf', mimeType: 'application/pdf', attachmentId: 'a1' }],
    });

    const response = await api(ON.anna).get(`/${messageId}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ body: '<p>Treść</p>', is_read: true });
    expect(response.body.attachments).toEqual([{ filename: 'oferta.pdf', mime_type: 'application/pdf' }]);
    expect(response.body).not.toHaveProperty('provider_message_id');
    expect((await api(ON.anna).get('/counts')).body.unread_unknown).toBe(0);
  });

  test('a provider failure is a 502, not a crash', async () => {
    const messageId = await addMessage(ON.anna);
    jest.spyOn(gmailService, 'getMessage').mockRejectedValue(new Error('token expired'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await api(ON.anna).get(`/${messageId}`);

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('MAILBOX_PROVIDER_FAILED');
  });
});

describe('create lead from a message', () => {
  test('the draft is filled from the sender', async () => {
    const messageId = await addMessage(ON.anna, { from_email: 'jan@acme-group.pl' });

    const { body } = await api(ON.anna).get(`/${messageId}/lead-draft`);

    expect(body.draft).toMatchObject({
      company: 'Acme Group', contact_name: 'Jan Nowak', email: 'jan@acme-group.pl',
      website: 'acme-group.pl', source: 'email', assigned_to: ON.anna.id,
    });
    expect(body.existing_record).toBeNull();
  });

  test('a free mailbox domain gives the sender\'s name as the company and no website', async () => {
    const messageId = await addMessage(ON.anna, { from_email: 'jan.nowak@gmail.com' });

    const { body } = await api(ON.anna).get(`/${messageId}/lead-draft`);

    expect(body.draft).toMatchObject({ company: 'Jan Nowak', website: null });
  });

  test('creates the lead and moves every message of the sender onto it', async () => {
    const firstId = await addMessage(ON.anna, { thread_id: 'thread-A', received_at: new Date('2026-12-01T10:00:00Z') });
    await addMessage(ON.anna, { thread_id: 'thread-A', received_at: new Date('2026-12-02T10:00:00Z') });
    await addMessage(ON.anna, { thread_id: 'thread-B' });
    await addMessage(ON.anna, { from_email: 'ktos@inna-firma.pl' });

    const response = await api(ON.anna).post(`/${firstId}/create-lead`, { company: 'Klient Testowy' });

    expect(response.status).toBe(201);
    expect(response.body.moved_messages).toBe(3);
    const lead = response.body.lead;
    expect(lead).toMatchObject({ company: 'Klient Testowy', email: 'jan@klient-testowy.pl', source: 'email', assigned_to: ON.anna.id });

    const { rows: activities } = await db.query(
      `SELECT gmail_thread_id, type, mailbox_user_id FROM crm_lead_activities WHERE lead_id = $1 ORDER BY gmail_thread_id`, [lead.id],
    );
    expect(activities).toEqual([
      { gmail_thread_id: 'thread-A', type: 'email', mailbox_user_id: ON.anna.id },
      { gmail_thread_id: 'thread-B', type: 'email', mailbox_user_id: ON.anna.id },
    ]);
    expect((await api(ON.anna).get('/?view=linked')).body.total).toBe(3);
    expect((await api(ON.anna).get('/?view=unknown')).body.total).toBe(1);
    expect((await api(ON.anna).post(`/${firstId}/create-lead`, { company: 'Drugi raz' })).status).toBe(409);
  });

  test('is blocked when the sender\'s company already belongs to another salesperson', async () => {
    const { rows: [existingLead] } = await db.query(
      `INSERT INTO crm_leads (company, email, stage, assigned_to, created_by, tenant_id)
       VALUES ('Klient Testowy', 'biuro@klient-testowy.pl', 'new', $1, $1, $2) RETURNING id`,
      [ON.bartek.id, ON.id],
    );
    const messageId = await addMessage(ON.anna);

    const draft = await api(ON.anna).get(`/${messageId}/lead-draft`);
    expect(draft.body.existing_record).toMatchObject({
      record_type: 'lead', record_id: null, company: 'Klient Testowy', can_link: false,
    });
    expect(draft.body.existing_record.owner_name).toBeTruthy();

    const response = await api(ON.anna).post(`/${messageId}/create-lead`, { company: 'Klient Testowy 2' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('MAILBOX_SENDER_ALREADY_IN_CRM');
    expect(response.body.existing_record.can_link).toBe(false);
    const { rows } = await db.query('SELECT id FROM crm_leads WHERE tenant_id = $1', [ON.id]);
    expect(rows.map((row) => row.id)).toEqual([existingLead.id]);
  });
});

describe('link to an existing record', () => {
  async function mkLead(owner) {
    const { rows: [lead] } = await db.query(
      `INSERT INTO crm_leads (company, stage, assigned_to, created_by, tenant_id)
       VALUES ('Stary Klient', 'new', $1, $1, $2) RETURNING id`,
      [owner.id, ON.id],
    );
    return lead.id;
  }

  test('links the sender to the caller\'s own lead and adds the contact', async () => {
    const leadId = await mkLead(ON.anna);
    const messageId = await addMessage(ON.anna);

    const response = await api(ON.anna).post(`/${messageId}/link`, { lead_id: leadId, add_as_contact: true });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ record_type: 'lead', record_id: leadId, moved_messages: 1 });
    const { rows: contacts } = await db.query('SELECT email FROM crm_lead_contacts WHERE lead_id = $1', [leadId]);
    expect(contacts).toEqual([{ email: 'jan@klient-testowy.pl' }]);
  });

  test('a lead of another salesperson is refused', async () => {
    const leadId = await mkLead(ON.bartek);
    const messageId = await addMessage(ON.anna);

    const response = await api(ON.anna).post(`/${messageId}/link`, { lead_id: leadId });

    expect(response.status).toBe(403);
    expect((await api(ON.anna).get('/?view=unknown')).body.total).toBe(1);
  });

  test('needs exactly one target', async () => {
    const messageId = await addMessage(ON.anna);
    expect((await api(ON.anna).post(`/${messageId}/link`, {})).status).toBe(400);
  });
});

describe('dismiss and blocklist', () => {
  test('a dismissed message leaves the unknown view', async () => {
    const messageId = await addMessage(ON.anna);

    expect((await api(ON.anna).post(`/${messageId}/dismiss`)).status).toBe(204);
    expect((await api(ON.anna).get('/?view=unknown')).body.total).toBe(0);
  });

  test('blocking a domain reclassifies the sender\'s unknown messages, for this user only', async () => {
    await addMessage(ON.anna);
    await addMessage(ON.anna, { from_email: 'ktos@inna-firma.pl' });
    await addMessage(ON.bartek);

    const added = await api(ON.anna).post('/blocklist', { pattern: 'Klient-Testowy.pl' });

    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ pattern: 'klient-testowy.pl', reclassified: 1 });
    expect((await api(ON.anna).get('/?view=unknown')).body.total).toBe(1);
    expect((await api(ON.bartek).get('/?view=unknown')).body.total).toBe(1);
    expect((await api(ON.bartek).get('/blocklist')).body.items).toEqual([]);

    expect((await api(ON.bartek).delete(`/blocklist/${added.body.id}`)).status).toBe(404);
    expect((await api(ON.anna).delete(`/blocklist/${added.body.id}`)).status).toBe(204);
  });

  test('rejects something that is neither an address nor a domain', async () => {
    const response = await api(ON.anna).post('/blocklist', { pattern: 'to nie adres' });
    expect(response.status).toBe(400);
  });
});

describe('retention and settings', () => {
  const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const adminApi = (user) => ({
    get: () => request(app).get('/api/admin/inbox/settings').set('Authorization', `Bearer ${user.token}`),
    put: (payload) => request(app).put('/api/admin/inbox/settings').set('Authorization', `Bearer ${user.token}`).send(payload),
  });

  test('defaults are 90 days of retention and 30 days of import', async () => {
    await db.query('DELETE FROM app_settings WHERE tenant_id = $1', [ON.id]);
    expect((await adminApi(ON.admin).get()).body).toMatchObject({ retention_days: 90, backfill_days: 30 });
  });

  test('only the tenant admin changes them, and the import range cannot exceed the retention', async () => {
    expect((await adminApi(ON.anna).put({ retention_days: 60, backfill_days: 30 })).status).toBe(403);
    expect((await adminApi(ON.admin).put({ retention_days: 20, backfill_days: 30 })).status).toBe(400);

    const saved = await adminApi(ON.admin).put({ retention_days: 60, backfill_days: 45 });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ retention_days: 60, backfill_days: 45 });
  });

  test('retention removes old unlinked messages and never a linked one', async () => {
    await adminApi(ON.admin).put({ retention_days: 60, backfill_days: 30 });
    await addMessage(ON.anna, { created_at: daysAgo(61) });
    await addMessage(ON.anna, { created_at: daysAgo(61), classification: 'ignored' });
    await addMessage(ON.anna, { created_at: daysAgo(59) });
    await addMessage(ON.anna, { created_at: daysAgo(400), classification: 'matched' });

    await mailboxService.purgeExpiredMessages();

    const { rows } = await db.query(
      'SELECT classification FROM mailbox_messages WHERE tenant_id = $1 ORDER BY classification', [ON.id],
    );
    expect(rows.map((row) => row.classification)).toEqual(['matched', 'unknown']);
  });

  test('disconnecting a mailbox removes its whole index', async () => {
    await addMessage(ON.anna);
    await addMessage(ON.bartek);

    await mailboxService.deleteUserIndex(ON.anna.id);

    const { rows } = await db.query('SELECT mailbox_user_id FROM mailbox_messages WHERE tenant_id = $1', [ON.id]);
    expect(rows).toEqual([{ mailbox_user_id: ON.bartek.id }]);
  });
});
