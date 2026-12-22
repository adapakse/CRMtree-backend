'use strict';
// services/googleAdsLeadService.js
// ─────────────────────────────────────────────────────────────────────────────
// Leads from Google Ads lead form assets (decisions of Adam, 2026-11-29).
//
// Google posts every submission to POST /api/webhooks/google-ads/:token. The token
// identifies the tenant; the "key" the admin pasted into the form comes back as
// google_key and must match. Payload format:
// https://developers.google.com/google-ads/webhook/docs/implementation
//
// What a submission becomes:
//   * is_test                          → logged only ('test');
//   * a lead with the same e-mail or phone (last 9 digits) exists
//                                      → 'merged': a follow-up task on that lead
//                                        for its owner, no new lead;
//   * otherwise                        → 'created': a new lead owned by the fixed
//                                        owner from the settings + follow-up task.
//   * The same google lead_id twice    → ignored (Google may deliver twice).
// Company name: the form's company answer, else the domain of a business e-mail,
// else the person's name (free mailboxes say nothing about the company).
// A consent answer (column chosen by the admin) that says "yes" grants the chosen
// consent type for that e-mail in crm_contact_consents.
// Texts written into the CRM are in the tenant's language (i18n scope crmTexts).
// ─────────────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const db = require('../config/database');
const config = require('../config');
const logger = require('../utils/logger');
const email = require('../utils/email');
const { encrypt, decrypt } = require('../utils/encrypt');
const { translate, formatDateTime } = require('../utils/i18n');
const { resolveLocale } = require('../config/locales');
const { getStageConfig } = require('./leadStageService');
const { listDefinitions, validateValue } = require('./tenantFieldService');
const { loadConsentTypes } = require('./consentService');
const pushService = require('./pushService');
const { notifyNewOwner } = require('./crmOwnerNotification');

const GOOGLE_ADS_SOURCE_NAME = 'Google Ads';
const LEAD_TAG = 'google-ads';
const MAX_FOLLOW_UP_HOURS = 168;
const MAX_FIELD_MAPPINGS = 30;

// Public mailboxes: their domain is not the company of the person who filled the form.
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com',
  'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'gmx.net', 'web.de', 'mail.ru',
  'yandex.ru', 'yandex.com', 'wp.pl', 'o2.pl', 'onet.pl', 'onet.eu', 'op.pl', 'interia.pl', 'interia.eu',
  'poczta.fm', 'tlen.pl', 'gazeta.pl', 'vp.pl', 'autograf.pl', 'buziaczek.pl', 'int.pl', 'spoko.pl', 'go2.pl',
  'seznam.cz', 'centrum.cz', 'libero.it', 'orange.fr', 'free.fr', 'laposte.net', 't-online.de', 'abv.bg',
]);

// Answers that count as consent. Compared after trimming and lower-casing.
const CONSENT_YES = new Set(['tak', 'yes', 'ja', 'oui', 'sí', 'si', 'da', 'true', '1', 'zgadzam się', 'wyrażam zgodę', 'i agree', 'agree']);

const STANDARD_COLUMNS = {
  FULL_NAME: 'fullName', FIRST_NAME: 'firstName', LAST_NAME: 'lastName',
  EMAIL: 'email', WORK_EMAIL: 'workEmail', PHONE_NUMBER: 'phone', WORK_PHONE: 'workPhone',
  COMPANY_NAME: 'company', JOB_TITLE: 'jobTitle', CITY: 'city', POSTAL_CODE: 'postalCode', COUNTRY: 'country',
};

// ── Configuration ────────────────────────────────────────────────────────────

function newSecret() {
  return crypto.randomBytes(24).toString('hex');
}

async function loadConfig(tenantId) {
  const { rows: [row] } = await db.query('SELECT * FROM tenant_google_ads_config WHERE tenant_id = $1', [tenantId]);
  if (!row) return null;
  return {
    tenantId,
    isEnabled: row.is_enabled,
    webhookToken: row.webhook_token,
    googleKey: decrypt(row.google_key_encrypted) || '',
    defaultOwnerId: row.default_owner_id,
    leadSource: row.lead_source,
    entryStage: row.entry_stage,
    followUpHours: row.follow_up_hours,
    consentColumn: row.consent_column,
    consentKey: row.consent_key,
    fieldMappings: Array.isArray(row.field_mappings) ? row.field_mappings : [],
  };
}

/** The tenant always gets a webhook URL and a key, so the admin can paste them into Google Ads at once. */
async function ensureConfig(tenantId) {
  await db.query(
    `INSERT INTO tenant_google_ads_config (tenant_id, webhook_token, google_key_encrypted)
     VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING`,
    [tenantId, newSecret(), encrypt(newSecret())],
  );
  return loadConfig(tenantId);
}

async function findTenantIdByWebhookToken(token) {
  if (!token || !/^[0-9a-f]{16,128}$/i.test(token)) return null;
  const { rows: [row] } = await db.query('SELECT tenant_id FROM tenant_google_ads_config WHERE webhook_token = $1', [token]);
  return row?.tenant_id || null;
}

function webhookUrl(token) {
  return `${String(config.appUrl || '').replace(/\/+$/, '')}/api/webhooks/google-ads/${token}`;
}

/** Everything the settings screen needs. The key itself is only returned by revealKey(). */
async function settingsView(tenantId) {
  const cfg = await ensureConfig(tenantId);
  const [{ rows: owners }, stageConfig, leadFields, consentTypes] = await Promise.all([
    db.query(
      `SELECT id, display_name, email FROM users
        WHERE tenant_id = $1 AND is_active AND NOT is_external
        ORDER BY display_name NULLS LAST, email`,
      [tenantId],
    ),
    getStageConfig(tenantId),
    listDefinitions(tenantId, 'lead', { activeOnly: true }),
    loadConsentTypes(tenantId),
  ]);
  return {
    is_enabled: cfg.isEnabled,
    webhook_url: webhookUrl(cfg.webhookToken),
    default_owner_id: cfg.defaultOwnerId,
    lead_source: cfg.leadSource,
    entry_stage: cfg.entryStage,
    follow_up_hours: cfg.followUpHours,
    consent_column: cfg.consentColumn,
    consent_key: cfg.consentKey,
    field_mappings: cfg.fieldMappings,
    owners: owners.map((user) => ({ id: user.id, name: user.display_name || user.email })),
    stages: stageConfig.stages
      .filter((stage) => stage.kind === 'open' && stage.active !== false)
      .map((stage) => ({ key: stage.key, label: stage.label })),
    lead_fields: leadFields.map((field) => ({ id: field.id, name: field.name, field_type: field.field_type })),
    consent_types: consentTypes.filter((type) => type && type.key).map((type) => ({ key: type.key, label: type.label || type.key })),
  };
}

async function revealKey(tenantId) {
  const cfg = await ensureConfig(tenantId);
  return cfg.googleKey;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const trimmedOrNull = (value, max) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
};

/** Validates the body of PUT /settings. Returns { patch } or { error }. */
async function validateSettings(tenantId, body = {}) {
  const view = await settingsView(tenantId);
  const patch = {};

  if (body.is_enabled !== undefined) patch.isEnabled = body.is_enabled === true;

  if (body.default_owner_id !== undefined) {
    if (body.default_owner_id === null) patch.defaultOwnerId = null;
    else if (!UUID_RE.test(String(body.default_owner_id)) || !view.owners.some((owner) => owner.id === body.default_owner_id)) {
      return { error: 'Unknown lead owner' };
    } else patch.defaultOwnerId = body.default_owner_id;
  }
  if (body.lead_source !== undefined) patch.leadSource = trimmedOrNull(body.lead_source, 80);
  if (body.entry_stage !== undefined) {
    const stage = trimmedOrNull(body.entry_stage, 60);
    if (stage && !view.stages.some((item) => item.key === stage)) return { error: 'Unknown lead stage' };
    patch.entryStage = stage;
  }
  if (body.follow_up_hours !== undefined) {
    const hours = Number(body.follow_up_hours);
    if (!Number.isInteger(hours) || hours < 0 || hours > MAX_FOLLOW_UP_HOURS) return { error: 'Follow-up time must be 0–168 hours' };
    patch.followUpHours = hours;
  }
  if (body.consent_column !== undefined) patch.consentColumn = trimmedOrNull(body.consent_column, 200);
  if (body.consent_key !== undefined) {
    const key = trimmedOrNull(body.consent_key, 100);
    if (key && !view.consent_types.some((type) => type.key === key)) return { error: 'Unknown consent type' };
    patch.consentKey = key;
  }
  if (body.field_mappings !== undefined) {
    if (!Array.isArray(body.field_mappings) || body.field_mappings.length > MAX_FIELD_MAPPINGS) {
      return { error: 'Invalid field mappings' };
    }
    const mappings = [];
    for (const item of body.field_mappings) {
      const column = trimmedOrNull(item?.column, 200);
      const fieldId = String(item?.field_id || '');
      if (!column || !view.lead_fields.some((field) => field.id === fieldId)) return { error: 'Invalid field mapping' };
      mappings.push({ column, field_id: fieldId });
    }
    patch.fieldMappings = mappings;
  }

  const enabledAfter = patch.isEnabled ?? view.is_enabled;
  const ownerAfter = patch.defaultOwnerId !== undefined ? patch.defaultOwnerId : view.default_owner_id;
  if (enabledAfter && !ownerAfter) return { error: 'Choose the lead owner before switching the integration on' };
  const consentColumnAfter = patch.consentColumn !== undefined ? patch.consentColumn : view.consent_column;
  const consentKeyAfter = patch.consentKey !== undefined ? patch.consentKey : view.consent_key;
  if (Boolean(consentColumnAfter) !== Boolean(consentKeyAfter)) return { error: 'Consent needs both the form question and the consent type' };
  return { patch };
}

async function saveSettings(tenantId, patch, userId) {
  await ensureConfig(tenantId);
  const columns = {
    isEnabled: 'is_enabled', defaultOwnerId: 'default_owner_id', leadSource: 'lead_source', entryStage: 'entry_stage',
    followUpHours: 'follow_up_hours', consentColumn: 'consent_column', consentKey: 'consent_key', fieldMappings: 'field_mappings',
  };
  const sets = [];
  const params = [tenantId];
  for (const [key, column] of Object.entries(columns)) {
    if (patch[key] === undefined) continue;
    params.push(key === 'fieldMappings' ? JSON.stringify(patch[key]) : patch[key]);
    sets.push(`${column} = $${params.length}${key === 'fieldMappings' ? '::jsonb' : ''}`);
  }
  params.push(userId);
  sets.push(`updated_by = $${params.length}`, 'updated_at = NOW()');
  await db.query(`UPDATE tenant_google_ads_config SET ${sets.join(', ')} WHERE tenant_id = $1`, params);
}

/** New URL or new key — the old one stops working at once. */
async function regenerateSecret(tenantId, kind, userId) {
  await ensureConfig(tenantId);
  if (kind === 'token') {
    await db.query('UPDATE tenant_google_ads_config SET webhook_token = $2, updated_by = $3, updated_at = NOW() WHERE tenant_id = $1', [tenantId, newSecret(), userId]);
  } else {
    await db.query('UPDATE tenant_google_ads_config SET google_key_encrypted = $2, updated_by = $3, updated_at = NOW() WHERE tenant_id = $1', [tenantId, encrypt(newSecret()), userId]);
  }
}

function keysMatch(expected, received) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(received || ''), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Submission parsing ───────────────────────────────────────────────────────

const clean = (value, max = 255) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
};
const phoneDigits = (phone) => String(phone || '').replace(/\D/g, '');

/** Google's WebhookLead → our flat shape. Unknown columns become "answers". */
function parseSubmission(payload) {
  const fields = {};
  const answers = [];
  for (const column of Array.isArray(payload?.user_column_data) ? payload.user_column_data : []) {
    const columnId = clean(column?.column_id, 200);
    const label = clean(column?.column_name, 200);
    const value = clean(column?.string_value, 2000);
    if (!value) continue;
    const standard = columnId && STANDARD_COLUMNS[columnId.toUpperCase()];
    if (standard) fields[standard] = value;
    else answers.push({ column: columnId || label, label: label || columnId, value });
  }
  const fullName = fields.fullName || [fields.firstName, fields.lastName].filter(Boolean).join(' ') || null;
  const rawEmail = fields.workEmail || fields.email || null;
  const emailValue = rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail.toLowerCase() : null;
  return {
    googleLeadId: clean(payload?.lead_id, 200),
    campaignId: clean(payload?.campaign_id, 64),
    formId: clean(payload?.form_id, 64),
    gclId: clean(payload?.gcl_id, 255),
    isTest: payload?.is_test === true,
    submittedAt: payload?.lead_submit_time && !Number.isNaN(Date.parse(payload.lead_submit_time)) ? new Date(payload.lead_submit_time) : new Date(),
    fullName,
    email: emailValue,
    phone: fields.workPhone || fields.phone || null,
    company: fields.company || null,
    jobTitle: fields.jobTitle || null,
    city: fields.city || null,
    answers,
  };
}

/** Company name rule (Adam, 2026-11-29): form answer → business e-mail domain → person → phone. */
function companyNameFor(submission, texts) {
  if (submission.company) return { company: submission.company, website: null };
  const domain = submission.email ? submission.email.split('@')[1] : null;
  if (domain && !FREE_EMAIL_DOMAINS.has(domain)) return { company: domain, website: `https://${domain}` };
  if (submission.fullName) return { company: submission.fullName, website: null };
  return { company: texts('unnamedCompany', { phone: submission.phone || '' }).trim(), website: null };
}

const sameColumn = (configured, answer) => {
  const wanted = String(configured || '').trim().toLowerCase();
  return wanted && [answer.column, answer.label].some((name) => String(name || '').trim().toLowerCase() === wanted);
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

// "Question?: answer" reads badly — no colon after a question that already ends with one.
const answerLine = (answer) => (/[?:]$/.test(answer.label) ? `${answer.label} ${answer.value}` : `${answer.label}: ${answer.value}`);

function describeSubmission(submission, texts, locale, timeZone) {
  const lines = [
    texts('details', {
      date: formatDateTime(locale, submission.submittedAt, timeZone),
      campaign: submission.campaignId || '—',
      form: submission.formId || '—',
    }),
  ];
  const contact = [submission.fullName, submission.jobTitle, submission.email, submission.phone, submission.city].filter(Boolean);
  if (contact.length) lines.push(contact.join(' · '));
  for (const answer of submission.answers) lines.push(answerLine(answer));
  if (submission.gclId) lines.push(`GCLID: ${submission.gclId}`);
  return {
    text: lines.join('\n'),
    html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(''),
  };
}

// ── Processing ───────────────────────────────────────────────────────────────

async function resolveOwner(client, tenantId, configuredOwnerId) {
  if (configuredOwnerId) {
    const { rows: [owner] } = await client.query('SELECT id FROM users WHERE id = $1 AND tenant_id = $2 AND is_active', [configuredOwnerId, tenantId]);
    if (owner) return owner.id;
  }
  // The configured owner left the company: the lead must not end up without an owner.
  const { rows: [admin] } = await client.query(
    'SELECT id FROM users WHERE tenant_id = $1 AND is_active AND is_admin ORDER BY created_at LIMIT 1', [tenantId]);
  logger.warn('[google-ads] configured lead owner is inactive or missing — using a tenant admin', { tenantId, configuredOwnerId });
  return admin?.id || null;
}

async function findExistingLead(client, tenantId, submission) {
  const digits = phoneDigits(submission.phone);
  const phoneTail = digits.length >= 9 ? digits.slice(-9) : null;
  if (!submission.email && !phoneTail) return null;
  const { rows: [lead] } = await client.query(
    `SELECT id, company, assigned_to FROM crm_leads
      WHERE tenant_id = $1 AND archived_at IS NULL
        AND (($2::text IS NOT NULL AND lower(trim(email)) = $2)
          OR ($3::text IS NOT NULL AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 9) = $3))
      ORDER BY updated_at DESC
      LIMIT 1`,
    [tenantId, submission.email, phoneTail],
  );
  return lead || null;
}

async function buildMappedValues(tenantId, mappings, answers) {
  if (!mappings.length || !answers.length) return {};
  const definitions = new Map((await listDefinitions(tenantId, 'lead', { activeOnly: true })).map((field) => [field.id, field]));
  const values = {};
  for (const mapping of mappings) {
    const definition = definitions.get(mapping.field_id);
    const answer = answers.find((item) => sameColumn(mapping.column, item));
    if (!definition || !answer) continue;
    try {
      const value = validateValue(definition, answer.value);
      if (value !== null) values[definition.id] = value;
    } catch {
      // A value outside a list field stays only in the activity text — the lead is still created.
    }
  }
  return values;
}

async function insertFollowUpTask(client, { tenantId, leadId, ownerId, title, body, dueAt }) {
  const { rows: [activity] } = await client.query(
    `INSERT INTO crm_lead_activities
       (tenant_id, lead_id, type, title, body, activity_at, status, priority, assigned_to, reminder_type, reminder_at, is_read, counts_as_activity)
     VALUES ($1, $2, 'task', $3, $4, $5, 'new', 'asap', $6, 'at_due', $5, true, false)
     RETURNING id`,
    [tenantId, leadId, title, body, dueAt, ownerId],
  );
  return activity.id;
}

/**
 * Handles one submission. Throws only on our own failure (Google retries then);
 * the caller has already checked the token and the key.
 */
async function processSubmission(tenantId, cfg, payload) {
  const submission = parseSubmission(payload);
  if (!submission.googleLeadId) {
    const error = new Error('lead_id missing');
    error.status = 400;
    throw error;
  }

  if (submission.isTest) {
    // Google's "Send test data" can repeat the same lead_id: refresh the entry so every test shows in the log
    await db.query(
      `INSERT INTO google_ads_lead_events
         (tenant_id, google_lead_id, result, campaign_id, form_id, gcl_id, contact_name, contact_email, payload)
       VALUES ($1, $2, 'test', $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (tenant_id, google_lead_id) DO UPDATE
         SET campaign_id = EXCLUDED.campaign_id, form_id = EXCLUDED.form_id, gcl_id = EXCLUDED.gcl_id,
             contact_name = EXCLUDED.contact_name, contact_email = EXCLUDED.contact_email,
             payload = EXCLUDED.payload, created_at = NOW()
         WHERE google_ads_lead_events.result = 'test'`,
      [tenantId, submission.googleLeadId, submission.campaignId, submission.formId, submission.gclId,
        submission.fullName, submission.email, JSON.stringify(payload)],
    );
    return { result: 'test' };
  }

  const { rows: [tenant] } = await db.query('SELECT default_locale, time_zone FROM tenants WHERE id = $1', [tenantId]);
  const locale = resolveLocale({ tenantDefaultLocale: tenant?.default_locale });
  const texts = (key, params) => translate(locale, `crmTexts.googleAds.${key}`, params);
  // Dates in the CRM texts are in the tenant's time zone, like in its e-mails
  const timeZone = tenant?.time_zone || 'Europe/Warsaw';
  const description = describeSubmission(submission, texts, locale, timeZone);

  const client = await db.getClient();
  let outcome;
  try {
    await client.query('BEGIN');
    const { rows: [event] } = await client.query(
      `INSERT INTO google_ads_lead_events
         (tenant_id, google_lead_id, result, campaign_id, form_id, gcl_id, contact_name, contact_email, payload)
       VALUES ($1, $2, 'test', $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (tenant_id, google_lead_id) DO NOTHING
       RETURNING id`,
      [tenantId, submission.googleLeadId, submission.campaignId, submission.formId, submission.gclId,
        submission.fullName, submission.email, JSON.stringify(payload)],
    );
    if (!event) {
      await client.query('ROLLBACK');
      return { result: 'duplicate' };
    }

    const dueAt = new Date(Date.now() + cfg.followUpHours * 3600 * 1000);
    const existing = await findExistingLead(client, tenantId, submission);
    if (existing) {
      const ownerId = existing.assigned_to || await resolveOwner(client, tenantId, cfg.defaultOwnerId);
      const title = texts('newSubmissionTitle');
      const activityId = await insertFollowUpTask(client, { tenantId, leadId: existing.id, ownerId, title, body: description.html, dueAt });
      await client.query('UPDATE crm_leads SET updated_at = NOW() WHERE id = $1 AND tenant_id = $2', [existing.id, tenantId]);
      await client.query("UPDATE google_ads_lead_events SET result = 'merged', lead_id = $2 WHERE id = $1", [event.id, existing.id]);
      outcome = { result: 'merged', leadId: existing.id, company: existing.company, ownerId, activityId, title, dueAt };
    } else {
      const ownerId = await resolveOwner(client, tenantId, cfg.defaultOwnerId);
      const stageConfig = await getStageConfig(tenantId);
      const stage = cfg.entryStage && stageConfig.selectableKeys.includes(cfg.entryStage) ? cfg.entryStage : stageConfig.entryKey;
      const { company, website } = companyNameFor(submission, texts);
      const customValues = await buildMappedValues(tenantId, cfg.fieldMappings, submission.answers);
      const { rows: [lead] } = await client.query(
        `INSERT INTO crm_leads
           (tenant_id, company, contact_name, contact_title, email, phone, source, stage, assigned_to,
            tags, notes, website, first_contact_date, custom_values)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
         RETURNING id`,
        [tenantId, company.slice(0, 255), submission.fullName, submission.jobTitle, submission.email, submission.phone,
          cfg.leadSource || GOOGLE_ADS_SOURCE_NAME, stage, ownerId, [LEAD_TAG],
          `${texts('leadNotes')}\n${description.text}`, website, submission.submittedAt.toISOString().slice(0, 10), JSON.stringify(customValues)],
      );
      await insertFollowUpTask(client, { tenantId, leadId: lead.id, ownerId, title: texts('followUpTitle'), body: description.html, dueAt });
      await client.query("UPDATE google_ads_lead_events SET result = 'created', lead_id = $2 WHERE id = $1", [event.id, lead.id]);
      outcome = { result: 'created', leadId: lead.id, company, ownerId };
    }

    const consentAnswer = cfg.consentColumn && submission.answers.find((answer) => sameColumn(cfg.consentColumn, answer));
    if (consentAnswer && cfg.consentKey && submission.email && CONSENT_YES.has(consentAnswer.value.trim().toLowerCase())) {
      await client.query(
        `INSERT INTO crm_contact_consents (tenant_id, email, consent_key, value, source, note)
         VALUES ($1, $2, $3, 'granted', 'google_ads_form', $4)
         ON CONFLICT (tenant_id, email, consent_key)
         DO UPDATE SET value = 'granted', source = 'google_ads_form', note = EXCLUDED.note, updated_by = NULL, updated_at = NOW()`,
        [tenantId, submission.email, cfg.consentKey,
          texts('consentNote', { campaign: submission.campaignId || '—', date: formatDateTime(locale, submission.submittedAt, timeZone) }).slice(0, 500)],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await notify(tenantId, outcome, texts);
  return outcome;
}

// Best effort and never throws: the lead is already saved.
async function notify(tenantId, outcome, texts) {
  if (!outcome?.ownerId) return;
  const assigner = { display_name: texts('assignerName') };
  try {
    if (outcome.result === 'created') {
      await notifyNewOwner({ ownerId: outcome.ownerId, assigner, sourceType: 'lead', sourceId: outcome.leadId, sourceName: outcome.company, tenantId });
      return;
    }
    await pushService.sendToUsers({
      userIds: [outcome.ownerId],
      kind: 'activityAssigned',
      params: { title: outcome.title, assignerName: assigner.display_name, sourceName: outcome.company || '' },
      data: { source_type: 'lead', source_id: outcome.leadId, activity_id: outcome.activityId },
    });
    const { rows: [owner] } = await db.query(
      `SELECT u.email, u.display_name, u.locale AS user_locale, t.default_locale AS tenant_default_locale
         FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active`,
      [outcome.ownerId, tenantId],
    );
    if (!owner?.email) return;
    await email.sendCrmActivityAssigned({
      tenantId,
      to: owner.email,
      locale: resolveLocale({ userLocale: owner.user_locale, tenantDefaultLocale: owner.tenant_default_locale }),
      assigneeName: owner.display_name || owner.email,
      assignerName: assigner.display_name,
      activityType: 'task',
      activityTitle: outcome.title,
      activityAt: outcome.dueAt,
      sourceName: outcome.company || `Lead #${outcome.leadId}`,
      sourceType: 'lead',
      sourceId: outcome.leadId,
    });
  } catch (error) {
    logger.warn('[google-ads] owner notification failed', { tenantId, leadId: outcome.leadId, error: error.message });
  }
}

// ── Event log (settings screen) ──────────────────────────────────────────────

const EVENT_RESULTS = ['created', 'merged', 'test'];
const MAX_PAGE_SIZE = 50;

async function listEvents(tenantId, { page = 1, pageSize = MAX_PAGE_SIZE, result = null, search = null } = {}) {
  const params = [tenantId];
  const conditions = ['e.tenant_id = $1'];
  if (result) { params.push(result); conditions.push(`e.result = $${params.length}`); }
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
    conditions.push(`(e.contact_name ILIKE $${params.length} OR e.contact_email ILIKE $${params.length} OR l.company ILIKE $${params.length})`);
  }
  const where = conditions.join(' AND ');
  const { rows: [{ total }] } = await db.query(
    `SELECT count(*)::int AS total FROM google_ads_lead_events e LEFT JOIN crm_leads l ON l.id = e.lead_id WHERE ${where}`, params);
  params.push(pageSize, (page - 1) * pageSize);
  const { rows } = await db.query(
    `SELECT e.id, e.result, e.lead_id, l.company AS lead_company, e.campaign_id, e.form_id,
            e.contact_name, e.contact_email, e.created_at
       FROM google_ads_lead_events e
       LEFT JOIN crm_leads l ON l.id = e.lead_id AND l.tenant_id = e.tenant_id
      WHERE ${where}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return { items: rows, total, page, page_size: pageSize };
}

module.exports = {
  EVENT_RESULTS,
  MAX_PAGE_SIZE,
  FREE_EMAIL_DOMAINS,
  loadConfig,
  ensureConfig,
  findTenantIdByWebhookToken,
  settingsView,
  revealKey,
  validateSettings,
  saveSettings,
  regenerateSecret,
  keysMatch,
  parseSubmission,
  companyNameFor,
  processSubmission,
  listEvents,
};
