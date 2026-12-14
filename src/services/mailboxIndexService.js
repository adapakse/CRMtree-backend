'use strict';
// services/mailboxIndexService.js
//
// Writes every incoming message of a connected mailbox to the Inbox index
// (mailbox_messages) — metadata only, the content stays with the provider.
// Called by the three processors AFTER they have run their own matching, so
// the lead/partner card keeps working exactly as before: whether a message is
// "matched" is read back from the activities the processors wrote.
//
// A sender the processors did not link but who belongs to a company already in
// CRM is linked here (decision of Adam, 2026-12-14): the only lead or partner
// using the sender's company domain gets the message on its card. Imported
// history is linked the same way, by exact address first.
//
// Indexing is best-effort: a failure here is logged and never breaks the sync.
// Message subjects, addresses and content are never logged.

const { pool } = require('../config/database');
const { isFeatureEnabled } = require('../middleware/crm-rbac');
const { parseEmailHeader } = require('./emailContactSync');
const { CLASSIFICATIONS, classifyMessage, splitAddress } = require('./mailboxClassifier');
const mailboxService = require('./mailboxService');

const FEATURE = 'email_inbox';
const SNIPPET_LENGTH = 300;

function buildSnippet(msg) {
  const source = msg.snippet || msg.cleanBody || msg.body || '';
  const text = String(source)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, SNIPPET_LENGTH) || null;
}

async function loadBlocklist(userId) {
  const { rows } = await pool.query('SELECT pattern FROM mailbox_blocklist WHERE user_id = $1', [userId]);
  return new Set(rows.map((row) => row.pattern));
}

// The processors link a message by writing an 'email' activity for its thread.
async function findThreadMatch(threadId, tenantId) {
  if (!threadId) return { leadId: null, partnerId: null };
  const [leadResult, partnerResult] = await Promise.all([
    pool.query(
      'SELECT lead_id FROM crm_lead_activities WHERE gmail_thread_id = $1 AND tenant_id = $2 LIMIT 1',
      [threadId, tenantId],
    ),
    pool.query(
      'SELECT partner_id FROM crm_partner_activities WHERE gmail_thread_id = $1 AND tenant_id = $2 LIMIT 1',
      [threadId, tenantId],
    ),
  ]);
  return {
    leadId: leadResult.rows[0]?.lead_id || null,
    partnerId: partnerResult.rows[0]?.partner_id || null,
  };
}

// Same rule as step 2 of the processors: the sender's exact address on a lead,
// partner or one of their contacts.
async function findSenderMatch(senderEmail, tenantId) {
  const { rows: [lead] } = await pool.query(
    `SELECT l.id FROM crm_leads l
     WHERE l.tenant_id = $2
       AND (LOWER(l.email) = $1
            OR EXISTS (SELECT 1 FROM crm_lead_contacts c WHERE c.lead_id = l.id AND LOWER(c.email) = $1))
     LIMIT 1`,
    [senderEmail, tenantId],
  );
  if (lead) return { recordType: mailboxService.RECORD_TYPES.LEAD, recordId: lead.id };
  const { rows: [partner] } = await pool.query(
    `SELECT p.id FROM crm_partners p
     WHERE p.tenant_id = $2
       AND (LOWER(p.email) = $1
            OR EXISTS (SELECT 1 FROM crm_partner_contacts c WHERE c.partner_id = p.id AND LOWER(c.email) = $1))
     LIMIT 1`,
    [senderEmail, tenantId],
  );
  return partner ? { recordType: mailboxService.RECORD_TYPES.PARTNER, recordId: partner.id } : null;
}

/**
 * The record a not-yet-linked message belongs to: the sender's exact address
 * for imported history (live mail was already checked by its processor), then
 * the single record of the sender's company domain. Mail the classifier set
 * aside (newsletters, blocked senders, colleagues) is never linked by domain.
 */
async function findRecordOfSender({ fromEmail, tenantId, classification, isBackfill }) {
  const exactMatch = isBackfill ? await findSenderMatch(fromEmail, tenantId) : null;
  if (exactMatch) return exactMatch;
  if (classification !== CLASSIFICATIONS.UNKNOWN) return null;
  return mailboxService.findSingleSenderDomainRecord(pool, tenantId, fromEmail);
}

async function writeIndexRow({ provider, msg, tenantId, userId, mailboxEmail, isBackfill = false }) {
  const sender = parseEmailHeader(msg.from || '');
  const { email: fromEmail, domain } = splitAddress(sender.email);
  const ownAddress = splitAddress(mailboxEmail).email;
  // Only incoming mail is indexed; the owner's own messages are not lead candidates.
  if (!domain || msg.isOutgoing || fromEmail === ownAddress) return false;

  const [threadMatch, blocklist] = await Promise.all([
    findThreadMatch(msg.threadId, tenantId),
    loadBlocklist(userId),
  ]);
  const { leadId, partnerId } = threadMatch;
  const classification = classifyMessage({
    fromEmail,
    mailboxEmail,
    headers: msg.headers,
    blocklist,
    isMatched: Boolean(leadId || partnerId),
  });

  // A message already in the index only changes when it becomes matched —
  // a later sync must not undo the owner's "dismiss".
  const { rowCount } = await pool.query(
    `INSERT INTO mailbox_messages
       (tenant_id, mailbox_user_id, provider, provider_message_id, provider_folder_id, thread_id,
        from_email, from_name, to_emails, cc_emails, subject, snippet, received_at,
        has_attachments, classification, lead_id, partner_id, is_read)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (mailbox_user_id, provider, provider_message_id) DO UPDATE
       SET classification = EXCLUDED.classification,
           lead_id        = EXCLUDED.lead_id,
           partner_id     = EXCLUDED.partner_id
     WHERE EXCLUDED.classification = '${CLASSIFICATIONS.MATCHED}'
       AND mailbox_messages.classification <> '${CLASSIFICATIONS.MATCHED}'`,
    [
      tenantId, userId, provider, String(msg.id), msg.folderId || null, msg.threadId || null,
      fromEmail, (sender.name || msg.fromName || '').slice(0, 300) || null,
      msg.to || null, msg.cc || null, msg.subject || null, buildSnippet(msg),
      msg.date ? new Date(msg.date) : new Date(),
      Boolean(msg.attachments && msg.attachments.length),
      classification, leadId, leadId ? null : partnerId,
      // Imported history must not flood the "new messages" counter.
      isBackfill,
    ],
  );
  if (rowCount > 0 && classification !== CLASSIFICATIONS.MATCHED) {
    const record = await findRecordOfSender({ fromEmail, tenantId, classification, isBackfill });
    if (record) await mailboxService.attachSenderToRecord({ userId, tenantId, fromEmail, ...record });
  }
  return rowCount > 0;
}

/**
 * Indexes one message fetched by a processor. Does nothing when the tenant
 * does not have the Inbox module switched on.
 * @returns {Promise<boolean>} true when a row was written or updated
 */
async function indexIncomingMessage({ provider, msg, tenantId, userId, mailboxEmail }) {
  try {
    if (!tenantId || !(await isFeatureEnabled(tenantId, FEATURE))) return false;
    return await writeIndexRow({ provider, msg, tenantId, userId, mailboxEmail });
  } catch (err) {
    console.error(`[MailboxIndex] Indexing failed (provider=${provider} user=${userId}): ${err.message}`);
    return false;
  }
}

/**
 * Indexes one message of the initial import. Unlike indexIncomingMessage it
 * lets errors through: the import must not move its cursor past a failed page.
 * @returns {Promise<boolean>} true when a row was written or updated
 */
function indexBackfilledMessage({ provider, msg, tenantId, userId, mailboxEmail }) {
  return writeIndexRow({ provider, msg, tenantId, userId, mailboxEmail, isBackfill: true });
}

module.exports = { FEATURE, indexIncomingMessage, indexBackfilledMessage, buildSnippet };
