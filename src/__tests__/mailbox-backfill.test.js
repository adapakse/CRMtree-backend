'use strict';

// Inbox module — initial import, against the database. The provider is never
// called: outlookService.listInboxMessagesSince / getMessage are replaced.
//  - a connected mailbox of a tenant with the module is queued once, with the tenant's range,
//  - the import is paged and resumes from the stored cursor,
//  - imported history is read, a known sender is linked in the index only (no activity),
//  - a failed page keeps its cursor; a disconnected mailbox drops out of the queue.

const db = require('../config/database');
const outlookService = require('../services/outlookService');
const mailboxBackfillService = require('../services/mailboxBackfillService');

const DOMAIN = '@backfill-test.crmtree.local';
const SLUG = 'zz-inbox-backfill';
const { PAGE_SIZE, PAGES_PER_RUN } = mailboxBackfillService;

let tenantId;
let userId;

async function cleanup() {
  const { rows } = await db.query('SELECT id FROM tenants WHERE slug = $1', [SLUG]);
  const ids = rows.map((row) => row.id);
  if (!ids.length) return;
  await db.query('DELETE FROM mailbox_backfills WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM mailbox_messages WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM user_outlook_tokens WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_lead_activities WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%${DOMAIN}`]);
  await db.query('DELETE FROM app_settings WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM tenant_features WHERE tenant_id = ANY($1)', [ids]);
  await db.query('DELETE FROM tenants WHERE id = ANY($1)', [ids]);
}

async function setFeature(isEnabled) {
  await db.query(
    `INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1, 'email_inbox', $2)
     ON CONFLICT (tenant_id, feature) DO UPDATE SET is_enabled = EXCLUDED.is_enabled`,
    [tenantId, isEnabled],
  );
}

async function connectMailbox() {
  await db.query(
    `INSERT INTO user_outlook_tokens (user_id, tenant_id, access_token, email)
     VALUES ($1, $2, 'test-token', $3) ON CONFLICT DO NOTHING`,
    [userId, tenantId, `anna${DOMAIN}`],
  );
}

const loadJob = async () => (await db.query('SELECT * FROM mailbox_backfills WHERE user_id = $1', [userId])).rows[0];

// A fake mailbox of `total` messages served in pages; the cursor is the next offset.
function fakeMailbox(total, { sender = (index) => `klient${index}@firma-${index}.pl` } = {}) {
  jest.spyOn(outlookService, 'listInboxMessagesSince').mockImplementation(async (_userId, { cursor, pageSize }) => {
    const start = Number(cursor) || 0;
    const end = Math.min(start + pageSize, total);
    const items = [];
    for (let index = start; index < end; index += 1) items.push({ id: `m-${index}` });
    return { items, nextCursor: end < total ? String(end) : null };
  });
  jest.spyOn(outlookService, 'getMessage').mockImplementation(async (_userId, messageId) => {
    const index = Number(messageId.split('-')[1]);
    return {
      id: messageId, threadId: `t-${index}`, subject: `Zapytanie ${index}`, from: sender(index),
      fromName: 'Jan Nowak', to: `anna${DOMAIN}`, cc: '', date: new Date().toISOString(),
      body: '<p>Dzień dobry</p>', cleanBody: '<p>Dzień dobry</p>', attachments: [], headers: {},
    };
  });
}

beforeAll(async () => {
  await cleanup();
  const { rows: [tenant] } = await db.query(
    `INSERT INTO tenants (name, slug, is_active, active_email_provider) VALUES ('Inbox backfill', $1, TRUE, 'outlook')
     ON CONFLICT (slug) DO UPDATE SET is_active = TRUE, deleted_at = NULL, active_email_provider = 'outlook'
     RETURNING id`,
    [SLUG],
  );
  tenantId = tenant.id;
  const { rows: [user] } = await db.query(
    `INSERT INTO users (email, first_name, last_name, is_admin, is_active, crm_role, tenant_id)
     VALUES ($1, 'Anna', 'Test', FALSE, TRUE, 'salesperson', $2) RETURNING id`,
    [`anna${DOMAIN}`, tenantId],
  );
  userId = user.id;
});

afterAll(cleanup);

beforeEach(async () => {
  jest.restoreAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await db.query('DELETE FROM mailbox_backfills WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM mailbox_messages WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM crm_lead_activities WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM app_settings WHERE tenant_id = $1', [tenantId]);
  await setFeature(true);
  await connectMailbox();
});

describe('queueing', () => {
  test('a connected mailbox is queued once, 30 days back by default', async () => {
    await mailboxBackfillService.enqueueMissingBackfills();
    await mailboxBackfillService.enqueueMissingBackfills();

    const job = await loadJob();
    expect(job).toMatchObject({ provider: 'outlook', status: 'pending', imported: 0 });
    const daysBack = (Date.now() - new Date(job.since).getTime()) / 86_400_000;
    expect(Math.round(daysBack)).toBe(30);
  });

  test('the range follows the tenant setting', async () => {
    await db.query(
      `INSERT INTO app_settings (tenant_id, key, value, label, value_type, category)
       VALUES ($1, 'mailbox_backfill_days', '7', 'x', 'number', 'mailbox')`,
      [tenantId],
    );
    await mailboxBackfillService.enqueueMissingBackfills();

    const daysBack = (Date.now() - new Date((await loadJob()).since).getTime()) / 86_400_000;
    expect(Math.round(daysBack)).toBe(7);
  });

  test('nothing is queued when the tenant does not have the module', async () => {
    await setFeature(false);
    await mailboxBackfillService.enqueueMissingBackfills();
    expect(await loadJob()).toBeUndefined();
  });
});

describe('importing', () => {
  test('a small mailbox is imported in one pass, as already read', async () => {
    fakeMailbox(3);

    await mailboxBackfillService.runPendingBackfills();

    expect(await loadJob()).toMatchObject({ status: 'done', imported: 3, page_cursor: null });
    const { rows } = await db.query(
      'SELECT classification, is_read FROM mailbox_messages WHERE mailbox_user_id = $1', [userId],
    );
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.classification === 'unknown' && row.is_read)).toBe(true);
  });

  test('a large mailbox stops after a few pages and resumes from the stored cursor', async () => {
    const perPass = PAGE_SIZE * PAGES_PER_RUN;
    fakeMailbox(perPass + 5);

    await mailboxBackfillService.runPendingBackfills();
    expect(await loadJob()).toMatchObject({ status: 'pending', imported: perPass, page_cursor: String(perPass) });

    await mailboxBackfillService.runPendingBackfills();
    expect(await loadJob()).toMatchObject({ status: 'done', imported: perPass + 5 });
    const { rows: [{ total }] } = await db.query(
      'SELECT COUNT(*)::int AS total FROM mailbox_messages WHERE mailbox_user_id = $1', [userId],
    );
    expect(total).toBe(perPass + 5);
  });

  test('a known sender is linked in the index and the lead card gets no activity', async () => {
    const { rows: [lead] } = await db.query(
      `INSERT INTO crm_leads (company, email, stage, assigned_to, created_by, tenant_id)
       VALUES ('Stały Klient', 'jan@staly-klient.pl', 'new', $1, $1, $2) RETURNING id`,
      [userId, tenantId],
    );
    fakeMailbox(1, { sender: () => 'Jan <JAN@staly-klient.pl>' });

    await mailboxBackfillService.runPendingBackfills();

    const { rows } = await db.query(
      'SELECT classification, lead_id FROM mailbox_messages WHERE mailbox_user_id = $1', [userId],
    );
    expect(rows).toEqual([{ classification: 'matched', lead_id: lead.id }]);
    const { rows: activities } = await db.query('SELECT id FROM crm_lead_activities WHERE lead_id = $1', [lead.id]);
    expect(activities).toEqual([]);
  });

  test('one unreadable message is skipped, the rest is imported', async () => {
    fakeMailbox(3);
    const getMessage = outlookService.getMessage.getMockImplementation();
    outlookService.getMessage.mockImplementation(async (id, messageId) => {
      if (messageId === 'm-1') throw new Error('not found');
      return getMessage(id, messageId);
    });

    await mailboxBackfillService.runPendingBackfills();

    expect(await loadJob()).toMatchObject({ status: 'done', imported: 2 });
  });

  test('a provider failure marks the import failed and it is not retried at once', async () => {
    jest.spyOn(outlookService, 'listInboxMessagesSince').mockRejectedValue(new Error('token expired'));

    await mailboxBackfillService.runPendingBackfills();
    await mailboxBackfillService.runPendingBackfills();

    expect(await loadJob()).toMatchObject({ status: 'failed', last_error: 'token expired', page_cursor: null });
    expect(outlookService.listInboxMessagesSince).toHaveBeenCalledTimes(1);
  });

  test('a mailbox disconnected meanwhile leaves the queue without calling the provider', async () => {
    fakeMailbox(3);
    await mailboxBackfillService.enqueueMissingBackfills();
    await db.query('DELETE FROM user_outlook_tokens WHERE user_id = $1', [userId]);

    await mailboxBackfillService.runPendingBackfills();

    expect(await loadJob()).toBeUndefined();
    expect(outlookService.listInboxMessagesSince).not.toHaveBeenCalled();
  });
});
