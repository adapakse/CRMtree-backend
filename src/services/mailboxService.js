'use strict';
// services/mailboxService.js
//
// The Inbox module: a CRM user's own mailbox inside CRM.
//
// Rules (handoff docs/email-inbox-handoff.md + decisions of Adam, 2026-12-11):
//  - PRIVACY: a mailbox is visible to its owner only — not to the tenant admin,
//    not to the super admin. Every query here filters by mailbox_user_id; a
//    message of someone else is reported as "not found".
//  - The index holds metadata only. Content and attachments are fetched live
//    from the provider when a message is opened.
//  - A sender whose company domain already belongs to a lead or partner of the
//    tenant never becomes a second lead. When exactly one record uses the
//    domain, the sync links the message to it by itself (mailboxIndexService);
//    otherwise creation is blocked and the answer says who owns the record.
//  - Linking a sender (new lead, existing lead, existing partner) moves ALL of
//    that sender's indexed messages of this mailbox onto the record as 'email'
//    activities — one activity per thread, like the processors write them — so
//    the record's e-mail tab shows the history and later mail matches by itself.
//  - A message can be linked to a record the mailbox owner may not see (the
//    processors match tenant-wide). The Inbox then says only that it is linked:
//    the record's id and name are withheld.
//  - Retention and the initial import range are set per tenant by its admin;
//    the import range can never exceed the retention.
//  - Message subjects, addresses and content are never logged.

const db = require('../config/database');
const { EMAIL_PROVIDERS } = require('../config/email-providers');
const leadCreateService = require('./leadCreateService');
const {
  CLASSIFICATIONS, splitAddress, isFreeEmailDomain, isBlocked, normalizeBlockPattern, companyNameFromDomain,
} = require('./mailboxClassifier');

const RETENTION_SETTING_KEY = 'mailbox_retention_days';
const BACKFILL_SETTING_KEY = 'mailbox_backfill_days';
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_BACKFILL_DAYS = 30;
const MIN_SETTING_DAYS = 1;
const MAX_RETENTION_DAYS = 365;

const LEAD_SOURCE_EMAIL = 'email';
// crm_lead_activities.title / crm_partner_activities.title are VARCHAR(300).
const ACTIVITY_TITLE_LENGTH = 300;
const MAX_PAGE_SIZE = 50;
const VIEWS = Object.freeze(['all', 'unknown', 'linked']);
const RECORD_TYPES = Object.freeze({ LEAD: 'lead', PARTNER: 'partner' });
// Retention never touches a message linked to a lead or partner.
const RETAINED_CLASSIFICATIONS = [
  CLASSIFICATIONS.UNKNOWN, CLASSIFICATIONS.IGNORED, CLASSIFICATIONS.DISMISSED, CLASSIFICATIONS.INTERNAL,
];

const ERRORS = Object.freeze({
  NOT_FOUND: 'MAILBOX_MESSAGE_NOT_FOUND',
  ALREADY_LINKED: 'MAILBOX_MESSAGE_ALREADY_LINKED',
  DUPLICATE_SENDER: 'MAILBOX_SENDER_ALREADY_IN_CRM',
  RECORD_NOT_FOUND: 'MAILBOX_RECORD_NOT_FOUND',
  RECORD_FORBIDDEN: 'MAILBOX_RECORD_FORBIDDEN',
  INVALID_PATTERN: 'MAILBOX_INVALID_BLOCK_PATTERN',
  INVALID_SETTINGS: 'MAILBOX_INVALID_SETTINGS',
  PROVIDER_FAILED: 'MAILBOX_PROVIDER_FAILED',
});

function createError(status, code, message, details) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (details) error.details = details;
  return error;
}

// ── Tenant settings ──────────────────────────────────────────────────────────

function readDays(value, fallback, max) {
  const days = Number.parseInt(value, 10);
  return Number.isInteger(days) && days >= MIN_SETTING_DAYS && days <= max ? days : fallback;
}

async function getSettings(tenantId) {
  const { rows } = await db.query(
    'SELECT key, value FROM app_settings WHERE tenant_id = $1 AND key = ANY($2)',
    [tenantId, [RETENTION_SETTING_KEY, BACKFILL_SETTING_KEY]],
  );
  const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const retentionDays = readDays(stored[RETENTION_SETTING_KEY], DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS);
  const backfillDays = Math.min(
    readDays(stored[BACKFILL_SETTING_KEY], DEFAULT_BACKFILL_DAYS, MAX_RETENTION_DAYS),
    retentionDays,
  );
  return { retention_days: retentionDays, backfill_days: backfillDays, max_retention_days: MAX_RETENTION_DAYS };
}

async function saveSetting(client, tenantId, key, days, label, description, userId) {
  await client.query(
    `INSERT INTO app_settings (tenant_id, key, value, label, description, value_type, category, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'number', 'crm', $6, now())
     ON CONFLICT (tenant_id, key) DO UPDATE
       SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, key, String(days), label, description, userId || null],
  );
}

async function updateSettings(tenantId, { retentionDays, backfillDays }, userId) {
  if (backfillDays > retentionDays) {
    throw createError(400, ERRORS.INVALID_SETTINGS, 'The initial import range cannot be longer than the retention period.');
  }
  await db.transaction(async (client) => {
    await saveSetting(client, tenantId, RETENTION_SETTING_KEY, retentionDays,
      'Skrzynka: retencja maili od nieznanych (dni)',
      'Po ilu dniach z indeksu skrzynki znikają maile niepowiązane z leadem ani partnerem', userId);
    await saveSetting(client, tenantId, BACKFILL_SETTING_KEY, backfillDays,
      'Skrzynka: zakres pierwszego pobrania (dni)',
      'Z ilu ostatnich dni pobierana jest poczta przy pierwszym podłączeniu skrzynki', userId);
  });
  return getSettings(tenantId);
}

// ── Reading the mailbox ──────────────────────────────────────────────────────

const LIST_COLUMNS = `
  m.id, m.provider, m.thread_id, m.from_email, m.from_name, m.subject, m.snippet,
  m.received_at, m.is_read, m.has_attachments, m.classification,
  m.lead_id, l.company AS lead_company, l.assigned_to AS lead_owner_id,
  m.partner_id, p.company AS partner_company, p.manager_id AS partner_owner_id`;
const LIST_JOINS = `
  FROM mailbox_messages m
  LEFT JOIN crm_leads l    ON l.id = m.lead_id    AND l.tenant_id = m.tenant_id
  LEFT JOIN crm_partners p ON p.id = m.partner_id AND p.tenant_id = m.tenant_id`;

function buildListConditions({ userId, view, search }) {
  const params = [userId];
  const conditions = ['m.mailbox_user_id = $1'];
  if (view === 'unknown') conditions.push(`m.classification = '${CLASSIFICATIONS.UNKNOWN}'`);
  if (view === 'linked') conditions.push(`m.classification = '${CLASSIFICATIONS.MATCHED}'`);
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
    const pattern = `$${params.length}`;
    conditions.push(`(m.subject ILIKE ${pattern} OR m.from_email ILIKE ${pattern}
                      OR m.from_name ILIKE ${pattern} OR m.snippet ILIKE ${pattern})`);
  }
  return { where: conditions.join(' AND '), params };
}

async function listMessages({ userId, view = 'all', search, page = 1, pageSize = MAX_PAGE_SIZE, canViewOwner }) {
  const { where, params } = buildListConditions({ userId, view, search });
  const [countResult, pageResult] = await Promise.all([
    db.query(`SELECT COUNT(*)::int AS total FROM mailbox_messages m WHERE ${where}`, params),
    db.query(
      `SELECT ${LIST_COLUMNS} ${LIST_JOINS}
       WHERE ${where}
       ORDER BY m.received_at DESC, m.id
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    ),
  ]);
  return {
    items: pageResult.rows.map((row) => toPublicMessage(row, canViewOwner)),
    total: countResult.rows[0].total,
    page,
    page_size: pageSize,
  };
}

async function getCounts(userId) {
  const { rows: [counts] } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE classification = '${CLASSIFICATIONS.UNKNOWN}' AND NOT is_read)::int AS unread_unknown,
            COUNT(*) FILTER (WHERE classification = '${CLASSIFICATIONS.UNKNOWN}')::int AS unknown
     FROM mailbox_messages WHERE mailbox_user_id = $1`,
    [userId],
  );
  return counts;
}

async function loadOwnMessage(queryable, messageId, userId, { forUpdate = false } = {}) {
  const { rows: [message] } = await queryable.query(
    `SELECT ${LIST_COLUMNS}, m.tenant_id, m.mailbox_user_id, m.provider_message_id, m.provider_folder_id,
            m.to_emails, m.cc_emails
     ${LIST_JOINS}
     WHERE m.id = $1 AND m.mailbox_user_id = $2 ${forUpdate ? 'FOR UPDATE OF m' : ''}`,
    [messageId, userId],
  );
  if (!message) throw createError(404, ERRORS.NOT_FOUND, 'Message not found.');
  return message;
}

const INTERNAL_MESSAGE_FIELDS = [
  'tenant_id', 'mailbox_user_id', 'provider_message_id', 'provider_folder_id', 'lead_owner_id', 'partner_owner_id',
];

// `canViewOwner(ownerId)` is the caller's CRM read scope.
function toPublicMessage(message, canViewOwner) {
  const publicMessage = Object.fromEntries(
    Object.entries(message).filter(([field]) => !INTERNAL_MESSAGE_FIELDS.includes(field)),
  );
  const linkedOwnerId = message.lead_id ? message.lead_owner_id : message.partner_owner_id;
  const isLinked = Boolean(message.lead_id || message.partner_id);
  const isRecordHidden = isLinked && !canViewOwner(linkedOwnerId);
  if (isRecordHidden) {
    Object.assign(publicMessage, { lead_id: null, lead_company: null, partner_id: null, partner_company: null });
  }
  return { ...publicMessage, is_linked_record_hidden: isRecordHidden };
}

async function fetchProviderContent(message, userId) {
  const service = EMAIL_PROVIDERS[message.provider]?.service;
  if (!service?.getMessage) {
    throw createError(502, ERRORS.PROVIDER_FAILED, 'This mail provider cannot return message content.');
  }
  try {
    return await service.getMessage(userId, message.provider_message_id, message.provider_folder_id || undefined);
  } catch (err) {
    console.error(`[Mailbox] Provider content fetch failed (provider=${message.provider} user=${userId}): ${err.message}`);
    throw createError(502, ERRORS.PROVIDER_FAILED, 'The message content could not be fetched from the mail provider.');
  }
}

async function getMessage(messageId, userId, canViewOwner) {
  const message = await loadOwnMessage(db, messageId, userId);
  const content = await fetchProviderContent(message, userId);
  if (!message.is_read) {
    await db.query('UPDATE mailbox_messages SET is_read = TRUE WHERE id = $1 AND mailbox_user_id = $2', [messageId, userId]);
  }
  return {
    ...toPublicMessage(message, canViewOwner),
    is_read: true,
    body: content.cleanBody || content.body || '',
    quoted_body: content.quotedBody || '',
    attachments: (content.attachments || []).map(({ filename, mimeType }) => ({ filename, mime_type: mimeType })),
  };
}

// ── Sender already in CRM? ───────────────────────────────────────────────────

/**
 * The lead or partner of the tenant that already uses the sender's company
 * domain (main address or a contact). Free mailbox domains never match —
 * two strangers on gmail.com are not the same company.
 */
// Every lead and partner of the tenant ($1) with an address in the domain ($2), main address or a contact.
const SENDER_DOMAIN_RECORDS_SQL = `
       SELECT 'lead' AS record_type, l.id::text AS record_id, l.company, l.assigned_to AS owner_id, 1 AS priority
         FROM crm_leads l WHERE l.tenant_id = $1 AND LOWER(l.email) LIKE $2
       UNION ALL
       SELECT 'lead', l.id::text, l.company, l.assigned_to, 2
         FROM crm_lead_contacts c JOIN crm_leads l ON l.id = c.lead_id AND l.tenant_id = $1
        WHERE LOWER(c.email) LIKE $2
       UNION ALL
       SELECT 'partner', p.id::text, p.company, p.manager_id, 3
         FROM crm_partners p WHERE p.tenant_id = $1 AND LOWER(p.email) LIKE $2
       UNION ALL
       SELECT 'partner', p.id::text, p.company, p.manager_id, 4
         FROM crm_partner_contacts c JOIN crm_partners p ON p.id = c.partner_id AND p.tenant_id = $1
        WHERE LOWER(c.email) LIKE $2`;

function companyDomainPattern(fromEmail) {
  const { domain } = splitAddress(fromEmail);
  if (!domain || isFreeEmailDomain(domain)) return null;
  return `%@${domain.replace(/[\\%_]/g, '\\$&')}`;
}

async function findExistingSenderRecord(queryable, tenantId, fromEmail) {
  const domainPattern = companyDomainPattern(fromEmail);
  if (!domainPattern) return null;
  const { rows: [existing] } = await queryable.query(
    `SELECT found.record_type, found.record_id, found.company, found.owner_id, u.display_name AS owner_name
     FROM (${SENDER_DOMAIN_RECORDS_SQL}
     ) found
     LEFT JOIN users u ON u.id = found.owner_id
     ORDER BY found.priority
     LIMIT 1`,
    [tenantId, domainPattern],
  );
  return existing || null;
}

/**
 * The one lead or partner that uses the sender's company domain. Null when
 * there is none or when several records share the domain — then the mailbox
 * owner picks the record, the sync never guesses.
 */
async function findSingleSenderDomainRecord(queryable, tenantId, fromEmail) {
  const domainPattern = companyDomainPattern(fromEmail);
  if (!domainPattern) return null;
  const { rows } = await queryable.query(
    `SELECT DISTINCT found.record_type, found.record_id FROM (${SENDER_DOMAIN_RECORDS_SQL}
     ) found
     LIMIT 2`,
    [tenantId, domainPattern],
  );
  return rows.length === 1 ? { recordType: rows[0].record_type, recordId: rows[0].record_id } : null;
}

// `canOperateForOwner(ownerId)` is the caller's write scope (own records, manager's group, substitutions).
function describeExistingRecord(existing, canOperateForOwner) {
  if (!existing) return null;
  const isInScope = canOperateForOwner(existing.owner_id);
  return {
    record_type: existing.record_type,
    // The id is given only to someone who may open the record.
    record_id: isInScope ? existing.record_id : null,
    company: existing.company,
    owner_name: existing.owner_name || null,
    can_link: isInScope,
  };
}

async function getLeadDraft({ messageId, userId, tenantId, canOperateForOwner }) {
  const message = await loadOwnMessage(db, messageId, userId);
  const { domain } = splitAddress(message.from_email);
  const isCompanyDomain = Boolean(domain) && !isFreeEmailDomain(domain);
  const contactName = message.from_name || '';
  const existing = await findExistingSenderRecord(db, tenantId, message.from_email);
  return {
    draft: {
      company: isCompanyDomain ? companyNameFromDomain(domain) : contactName,
      contact_name: contactName,
      email: message.from_email,
      website: isCompanyDomain ? domain : null,
      source: LEAD_SOURCE_EMAIL,
      notes: [message.subject, message.snippet].filter(Boolean).join('\n\n'),
      assigned_to: userId,
    },
    existing_record: describeExistingRecord(existing, canOperateForOwner),
  };
}

// ── Linking a sender to a record ─────────────────────────────────────────────

const ACTIVITY_TARGETS = {
  [RECORD_TYPES.LEAD]: { table: 'crm_lead_activities', idColumn: 'lead_id' },
  [RECORD_TYPES.PARTNER]: { table: 'crm_partner_activities', idColumn: 'partner_id' },
};

/**
 * Moves every not-yet-linked message of this sender (and the rest of their
 * threads) in the owner's index onto the record: one 'email' activity per
 * thread, written the way the processors write an incoming message, a read
 * marker per message, and the index rows become 'matched'.
 */
async function moveSenderMessagesToRecord(client, { userId, tenantId, fromEmail, recordType, recordId }) {
  const { table, idColumn } = ACTIVITY_TARGETS[recordType];
  const { rows: messages } = await client.query(
    `SELECT id, provider_message_id, thread_id, subject, snippet, received_at, is_read
     FROM mailbox_messages
     WHERE mailbox_user_id = $1 AND classification <> '${CLASSIFICATIONS.MATCHED}'
       AND (from_email = $2 OR thread_id IN (
              SELECT thread_id FROM mailbox_messages
              WHERE mailbox_user_id = $1 AND from_email = $2 AND thread_id IS NOT NULL))
     ORDER BY received_at
     FOR UPDATE`,
    [userId, fromEmail],
  );

  const requestedOwner = {
    leadId: recordType === RECORD_TYPES.LEAD ? recordId : null,
    partnerId: recordType === RECORD_TYPES.PARTNER ? recordId : null,
  };
  const threadOwners = new Map();
  for (const message of messages) {
    const threadId = message.thread_id || message.provider_message_id;
    if (!threadOwners.has(threadId)) {
      // A thread shared with another mailbox (Outlook conversations) may already
      // sit on a record; the index must then point at that record, not the new one.
      const existingOwner = await findThreadRecord(client, threadId, tenantId);
      if (!existingOwner) {
        await client.query(
          `INSERT INTO ${table}
             (${idColumn}, type, title, body, activity_at, gmail_thread_id, gmail_message_id,
              is_read, status, created_by, mailbox_user_id, tenant_id)
           VALUES ($1, 'email', $2, $3, $4, $5, $6, $7, 'new', NULL, $8, $9)`,
          [recordId, (message.subject || '(bez tematu)').slice(0, ACTIVITY_TITLE_LENGTH), message.snippet,
            message.received_at, threadId, message.provider_message_id, message.is_read, userId, tenantId],
        );
      }
      threadOwners.set(threadId, existingOwner || requestedOwner);
    }
    await client.query(
      `INSERT INTO crm_email_message_reads (gmail_message_id, gmail_thread_id, is_read, tenant_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (gmail_message_id) DO NOTHING`,
      [message.provider_message_id, threadId, message.is_read, tenantId],
    );
    const owner = threadOwners.get(threadId);
    await client.query(
      `UPDATE mailbox_messages
       SET classification = '${CLASSIFICATIONS.MATCHED}', lead_id = $2, partner_id = $3
       WHERE id = $1`,
      [message.id, owner.leadId, owner.partnerId],
    );
  }
  return messages.length;
}

async function findThreadRecord(client, threadId, tenantId) {
  const { rows: [leadActivity] } = await client.query(
    'SELECT lead_id FROM crm_lead_activities WHERE gmail_thread_id = $1 AND tenant_id = $2 LIMIT 1', [threadId, tenantId],
  );
  if (leadActivity) return { leadId: leadActivity.lead_id, partnerId: null };
  const { rows: [partnerActivity] } = await client.query(
    'SELECT partner_id FROM crm_partner_activities WHERE gmail_thread_id = $1 AND tenant_id = $2 LIMIT 1',
    [threadId, tenantId],
  );
  return partnerActivity ? { leadId: null, partnerId: partnerActivity.partner_id } : null;
}

function assertNotLinked(message) {
  if (message.classification === CLASSIFICATIONS.MATCHED) {
    throw createError(409, ERRORS.ALREADY_LINKED, 'This message is already linked to a lead or partner.');
  }
}

/**
 * Creates a lead from a message and moves the sender's messages onto it.
 * @param {object} input.fields  lead fields as for POST /api/crm/leads (already validated)
 */
async function createLeadFromMessage({ messageId, fields, user, tenantId, isCrmManager, canOperateForOwner, ipAddress }) {
  return db.transaction(async (client) => {
    const message = await loadOwnMessage(client, messageId, user.id, { forUpdate: true });
    assertNotLinked(message);

    // Two salespeople creating a lead for the same new company at once must not both pass the check below.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `mailbox-create-lead:${tenantId}:${splitAddress(message.from_email).domain}`,
    ]);
    const existing = await findExistingSenderRecord(client, tenantId, message.from_email);
    if (existing) {
      throw createError(409, ERRORS.DUPLICATE_SENDER,
        'The sender\'s company is already in CRM.',
        { existing_record: describeExistingRecord(existing, canOperateForOwner) });
    }

    const lead = await leadCreateService.createLead({
      fields: { ...fields, email: fields.email || message.from_email, source: fields.source || LEAD_SOURCE_EMAIL },
      user, tenantId, isCrmManager, ipAddress, client,
    });
    const movedMessages = await moveSenderMessagesToRecord(client, {
      userId: user.id, tenantId, fromEmail: message.from_email, recordType: RECORD_TYPES.LEAD, recordId: lead.id,
    });
    return { lead, moved_messages: movedMessages };
  });
}

async function loadLinkTarget(client, tenantId, { leadId, partnerId }) {
  if (leadId) {
    const { rows: [lead] } = await client.query(
      'SELECT id, company, assigned_to AS owner_id FROM crm_leads WHERE id = $1 AND tenant_id = $2', [leadId, tenantId],
    );
    return lead ? { ...lead, recordType: RECORD_TYPES.LEAD } : null;
  }
  const { rows: [partner] } = await client.query(
    'SELECT id, company, manager_id AS owner_id FROM crm_partners WHERE id = $1 AND tenant_id = $2', [partnerId, tenantId],
  );
  return partner ? { ...partner, recordType: RECORD_TYPES.PARTNER } : null;
}

async function addSenderAsContact(client, { target, tenantId, fromEmail, fromName }) {
  const contactsTable = target.recordType === RECORD_TYPES.LEAD ? 'crm_lead_contacts' : 'crm_partner_contacts';
  const idColumn = target.recordType === RECORD_TYPES.LEAD ? 'lead_id' : 'partner_id';
  await client.query(
    `INSERT INTO ${contactsTable} (${idColumn}, contact_name, email, tenant_id)
     SELECT $1, $2, $3::text, $4
     WHERE NOT EXISTS (SELECT 1 FROM ${contactsTable} WHERE ${idColumn} = $1 AND LOWER(email) = $3::text)`,
    [target.id, fromName || fromEmail, fromEmail, tenantId],
  );
}

/**
 * Automatic link made by the sync for a sender it recognised (decision of Adam,
 * 2026-12-14): the sender's messages of this mailbox go onto the record's card.
 */
function attachSenderToRecord({ userId, tenantId, fromEmail, recordType, recordId }) {
  return db.transaction((client) => moveSenderMessagesToRecord(client, { userId, tenantId, fromEmail, recordType, recordId }));
}

/** Links a message's sender to an existing lead or partner within the caller's scope. */
async function linkMessageToRecord({ messageId, leadId, partnerId, addAsContact, userId, tenantId, canOperateForOwner }) {
  return db.transaction(async (client) => {
    const message = await loadOwnMessage(client, messageId, userId, { forUpdate: true });
    assertNotLinked(message);

    const target = await loadLinkTarget(client, tenantId, { leadId, partnerId });
    if (!target) throw createError(404, ERRORS.RECORD_NOT_FOUND, 'Lead or partner not found.');
    if (!canOperateForOwner(target.owner_id)) {
      throw createError(403, ERRORS.RECORD_FORBIDDEN, 'You cannot link messages to this record.');
    }

    if (addAsContact) {
      await addSenderAsContact(client, { target, tenantId, fromEmail: message.from_email, fromName: message.from_name });
    }
    const movedMessages = await moveSenderMessagesToRecord(client, {
      userId, tenantId, fromEmail: message.from_email, recordType: target.recordType, recordId: target.id,
    });
    return { record_type: target.recordType, record_id: target.id, company: target.company, moved_messages: movedMessages };
  });
}

async function dismissMessage(messageId, userId) {
  const message = await loadOwnMessage(db, messageId, userId);
  assertNotLinked(message);
  await db.query(
    `UPDATE mailbox_messages SET classification = '${CLASSIFICATIONS.DISMISSED}' WHERE id = $1 AND mailbox_user_id = $2`,
    [messageId, userId],
  );
}

// ── Blocklist ────────────────────────────────────────────────────────────────

async function listBlocklist(userId) {
  const { rows } = await db.query(
    'SELECT id, pattern, created_at FROM mailbox_blocklist WHERE user_id = $1 ORDER BY pattern', [userId],
  );
  return rows;
}

/** Adds an address or domain; the sender's still-unknown messages become ignored. */
async function addToBlocklist({ userId, tenantId, pattern }) {
  const normalized = normalizeBlockPattern(pattern);
  if (!normalized) {
    throw createError(400, ERRORS.INVALID_PATTERN, 'Enter an e-mail address or a domain.');
  }
  return db.transaction(async (client) => {
    const { rows: [entry] } = await client.query(
      `INSERT INTO mailbox_blocklist (tenant_id, user_id, pattern) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, pattern) DO UPDATE SET pattern = EXCLUDED.pattern
       RETURNING id, pattern, created_at`,
      [tenantId, userId, normalized],
    );
    const { rows: candidates } = await client.query(
      `SELECT id, from_email FROM mailbox_messages
       WHERE mailbox_user_id = $1 AND classification = '${CLASSIFICATIONS.UNKNOWN}'`,
      [userId],
    );
    const blocklist = new Set([normalized]);
    const blockedIds = candidates.filter((row) => isBlocked(row.from_email, blocklist)).map((row) => row.id);
    if (blockedIds.length) {
      await client.query(
        `UPDATE mailbox_messages SET classification = '${CLASSIFICATIONS.IGNORED}' WHERE id = ANY($1)`, [blockedIds],
      );
    }
    return { ...entry, reclassified: blockedIds.length };
  });
}

async function removeFromBlocklist(entryId, userId) {
  const { rowCount } = await db.query('DELETE FROM mailbox_blocklist WHERE id = $1 AND user_id = $2', [entryId, userId]);
  return rowCount > 0;
}

// ── Housekeeping ─────────────────────────────────────────────────────────────

/**
 * For the disconnect handlers: the mailbox is already disconnected, so a failed
 * cleanup is logged instead of turning a successful disconnect into an error.
 */
async function deleteUserIndexAfterDisconnect(userId) {
  try {
    await deleteUserIndex(userId);
  } catch (err) {
    console.error(`[Mailbox] Index cleanup after disconnect failed (user=${userId}): ${err.message}`);
  }
}

/** Disconnecting a mailbox removes its whole index (the blocklist is the user's preference and stays). */
async function deleteUserIndex(userId) {
  await db.query('DELETE FROM mailbox_backfills WHERE user_id = $1', [userId]);
  const { rowCount } = await db.query('DELETE FROM mailbox_messages WHERE mailbox_user_id = $1', [userId]);
  return rowCount;
}

/** Deletes unlinked index rows older than each tenant's retention. Returns the number removed. */
async function purgeExpiredMessages() {
  const { rowCount } = await db.query(
    `DELETE FROM mailbox_messages m
     USING tenants t
     LEFT JOIN app_settings s ON s.tenant_id = t.id AND s.key = $1
     WHERE m.tenant_id = t.id
       AND m.classification = ANY($2)
       AND LEAST(m.created_at, m.received_at) < now() - make_interval(days =>
             CASE WHEN s.value ~ '^[0-9]{1,3}$'
                  THEN CASE WHEN s.value::int BETWEEN $3 AND $4 THEN s.value::int ELSE $5 END
                  ELSE $5 END)`,
    [RETENTION_SETTING_KEY, RETAINED_CLASSIFICATIONS, MIN_SETTING_DAYS, MAX_RETENTION_DAYS, DEFAULT_RETENTION_DAYS],
  );
  return rowCount;
}

module.exports = {
  ERRORS,
  VIEWS,
  MAX_PAGE_SIZE,
  MIN_SETTING_DAYS,
  MAX_RETENTION_DAYS,
  RECORD_TYPES,
  getSettings,
  updateSettings,
  listMessages,
  getCounts,
  getMessage,
  getLeadDraft,
  createLeadFromMessage,
  linkMessageToRecord,
  findSingleSenderDomainRecord,
  attachSenderToRecord,
  dismissMessage,
  listBlocklist,
  addToBlocklist,
  removeFromBlocklist,
  deleteUserIndex,
  deleteUserIndexAfterDisconnect,
  purgeExpiredMessages,
};
