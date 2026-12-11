'use strict';
// services/mailboxBackfillService.js
//
// Initial import of the Inbox module: the metadata of the INBOX messages a
// mailbox received in the last N days (N = the tenant's "backfill_days").
//
//  - A mailbox is queued when it has no mailbox_backfills row yet, which covers
//    both a newly connected mailbox and a tenant that just got the module.
//    Disconnecting deletes the row (mailboxService.deleteUserIndex), so a
//    reconnect imports again.
//  - The import writes to the index only. It does not run the processors, so
//    old mail never appears on a lead/partner card as new.
//  - It is paged and resumable: a few pages per run, the provider's cursor is
//    stored after every page. A claim is one atomic UPDATE, so several app
//    instances do not import the same mailbox at once.
// Message subjects, addresses and content are never logged.

const { pool } = require('../config/database');
const { EMAIL_PROVIDERS } = require('../config/email-providers');
const { isFeatureEnabled } = require('../middleware/crm-rbac');
const mailboxIndexService = require('./mailboxIndexService');
const mailboxService = require('./mailboxService');

const TOKEN_TABLES = {
  gmail: 'user_gmail_tokens',
  outlook: 'user_outlook_tokens',
  zoho: 'user_zoho_tokens',
};
const PAGE_SIZE = 25;
const PAGES_PER_RUN = 4;
const MAX_MAILBOXES_PER_RUN = 20;
const STALE_RUNNING_MINUTES = 15;
const FAILED_RETRY_MINUTES = 60;
const LAST_ERROR_LENGTH = 500;

/** Queues every connected mailbox of a tenant with the module that has not been imported yet. */
async function enqueueMissingBackfills() {
  const backfillDaysByTenant = new Map();
  let queuedCount = 0;
  for (const [provider, tokenTable] of Object.entries(TOKEN_TABLES)) {
    const { rows: mailboxes } = await pool.query(
      `SELECT u.id AS user_id, u.tenant_id
       FROM ${tokenTable} token
       JOIN users u ON u.id = token.user_id AND u.is_active
       JOIN tenants t ON t.id = u.tenant_id AND t.is_active AND t.deleted_at IS NULL
                     AND t.active_email_provider = $1
       LEFT JOIN tenant_features f ON f.tenant_id = t.id AND f.feature = $2
       LEFT JOIN mailbox_backfills b ON b.user_id = u.id
       WHERE b.user_id IS NULL AND token.email IS NOT NULL AND COALESCE(f.is_enabled, TRUE)`,
      [provider, mailboxIndexService.FEATURE],
    );
    for (const mailbox of mailboxes) {
      if (!backfillDaysByTenant.has(mailbox.tenant_id)) {
        const settings = await mailboxService.getSettings(mailbox.tenant_id);
        backfillDaysByTenant.set(mailbox.tenant_id, settings.backfill_days);
      }
      const { rowCount } = await pool.query(
        `INSERT INTO mailbox_backfills (user_id, tenant_id, provider, since)
         VALUES ($1, $2, $3, now() - make_interval(days => $4::int))
         ON CONFLICT (user_id) DO NOTHING`,
        [mailbox.user_id, mailbox.tenant_id, provider, backfillDaysByTenant.get(mailbox.tenant_id)],
      );
      queuedCount += rowCount;
    }
  }
  return queuedCount;
}

async function claimNextBackfill(excludedUserIds) {
  const { rows: [job] } = await pool.query(
    `UPDATE mailbox_backfills
     SET status = 'running', updated_at = now()
     WHERE user_id = (
       SELECT user_id FROM mailbox_backfills
       WHERE user_id <> ALL($1::uuid[])
         AND (status = 'pending'
              OR (status = 'running' AND updated_at < now() - make_interval(mins => $2::int))
              OR (status = 'failed'  AND updated_at < now() - make_interval(mins => $3::int)))
       ORDER BY updated_at
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING user_id, tenant_id, provider, since, page_cursor`,
    [excludedUserIds, STALE_RUNNING_MINUTES, FAILED_RETRY_MINUTES],
  );
  return job || null;
}

async function loadMailboxEmail(job) {
  const { rows: [token] } = await pool.query(
    `SELECT email FROM ${TOKEN_TABLES[job.provider]} WHERE user_id = $1`, [job.user_id],
  );
  return token?.email || null;
}

async function importPage(job, mailboxEmail, cursor) {
  const { service } = EMAIL_PROVIDERS[job.provider];
  const { items, nextCursor } = await service.listInboxMessagesSince(job.user_id, {
    since: job.since, cursor, pageSize: PAGE_SIZE,
  });
  let importedCount = 0;
  let failedCount = 0;
  for (const item of items) {
    try {
      const msg = await service.getMessage(job.user_id, item.id, item.folderId);
      const isWritten = await mailboxIndexService.indexBackfilledMessage({
        provider: job.provider, msg, tenantId: job.tenant_id, userId: job.user_id, mailboxEmail,
      });
      if (isWritten) importedCount += 1;
    } catch (err) {
      // One unreadable message (deleted meanwhile, malformed) must not stop the import.
      failedCount += 1;
      console.error(`[MailboxBackfill] Message skipped (provider=${job.provider} user=${job.user_id}): ${err.message}`);
    }
  }
  if (items.length && failedCount === items.length) {
    throw new Error('Every message of the page failed to import');
  }
  return { importedCount, nextCursor };
}

/** Imports up to PAGES_PER_RUN pages of one claimed mailbox and stores the progress. */
async function runBackfill(job) {
  const mailboxEmail = await loadMailboxEmail(job);
  const isStillWanted = mailboxEmail && await isFeatureEnabled(job.tenant_id, mailboxIndexService.FEATURE);
  if (!isStillWanted) {
    // Removed, not finished: a reconnect or re-enabled module queues it again.
    await pool.query('DELETE FROM mailbox_backfills WHERE user_id = $1', [job.user_id]);
    return;
  }
  try {
    let cursor = job.page_cursor;
    for (let pageNumber = 0; pageNumber < PAGES_PER_RUN; pageNumber += 1) {
      const { importedCount, nextCursor } = await importPage(job, mailboxEmail, cursor);
      cursor = nextCursor;
      await pool.query(
        `UPDATE mailbox_backfills
         SET status = $2, page_cursor = $3, imported = imported + $4, last_error = NULL, updated_at = now()
         WHERE user_id = $1`,
        [job.user_id, cursor ? 'pending' : 'done', cursor, importedCount],
      );
      if (!cursor) return;
    }
  } catch (err) {
    console.error(`[MailboxBackfill] Import failed (provider=${job.provider} user=${job.user_id}): ${err.message}`);
    await pool.query(
      `UPDATE mailbox_backfills SET status = 'failed', last_error = $2, updated_at = now() WHERE user_id = $1`,
      [job.user_id, String(err.message).slice(0, LAST_ERROR_LENGTH)],
    );
  }
}

/** One pass of the job: queue new mailboxes, then advance each waiting import by a few pages. */
async function runPendingBackfills() {
  await enqueueMissingBackfills();
  const handledUserIds = [];
  while (handledUserIds.length < MAX_MAILBOXES_PER_RUN) {
    const job = await claimNextBackfill(handledUserIds);
    if (!job) break;
    handledUserIds.push(job.user_id);
    await runBackfill(job);
  }
  return handledUserIds.length;
}

module.exports = { PAGE_SIZE, PAGES_PER_RUN, enqueueMissingBackfills, runPendingBackfills };
