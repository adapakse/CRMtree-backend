'use strict';
// src/services/pbxTranscriptService.js
//
// Saves softphone calls without any action from the salesperson:
//   1. registerCall() — POST /api/pbx/call-log after every call: the row in
//      pbx_call_log, the call entry on the lead/partner and the transcript queue.
//   2. processDueTranscripts() — job (src/jobs/pbx-transcripts.js) that asks
//      ip-pbx.eu for the transcript until it is ready and stores it.
//   3. The stored text goes to the call analysis when the company has a tax ID.
//
// Before, the browser polled for at most 45 s and pasted the text into a note,
// so long calls and closed popups lost their transcript.

const axios  = require('axios');
const db     = require('../config/database');
const logger = require('../utils/logger');
const { translate } = require('../utils/i18n');
const callAnalysisService = require('./callAnalysisService');

const PBX_BASE = 'https://ub24as22.ip-pbx.eu/virtualPBX/api/';

const MIN_DURATION_SEC = 5;
const MAX_WAIT_BASE_MS = 15 * 60_000;
const MAX_WAIT_CAP_MS  = 3 * 60 * 60_000;
const BATCH_SIZE       = 5;
// The salesperson gets this long to add a note, so that it is analysed together with the transcript.
const NOTE_WAIT_MS     = 10 * 60_000;
const MAX_LISTED_CALLS = 200;

// Speaker labels inside transcript_text. The client label is a marker the web
// app translates, so it must stay the same in every language.
const CLIENT_SPEAKER = 'Klient';
const UNKNOWN_AGENT_SPEAKER = 'Handlowiec';

const TRANSCRIPT_ERRORS = {
  TIMEOUT:      'timeout',
  NO_TOKEN:     'no_token',
  NOT_RECORDED: 'not_recorded',
  EMPTY:        'empty',
  NOT_FOUND:    'call_not_found',
  PBX_ERROR:    'pbx_error',
};

// ── Pure helpers ──────────────────────────────────────────────────

function lastNineDigits(number) {
  return String(number || '').replace(/\D/g, '').slice(-9);
}

function normalizeNip(raw) {
  if (!raw) return null;
  return String(raw).replace(/^[A-Za-z]{2}/, '').replace(/\D/g, '') || null;
}

function clientNumber(call) {
  return call.direction === 'outbound' ? call.callee_number : call.caller_number;
}

function initialTranscriptStatus(status, durationSec) {
  if (status !== 'answered') return 'none';
  return (durationSec ?? 0) < MIN_DURATION_SEC ? 'too_short' : 'pending';
}

/** The exchange needs longer for longer calls: 15 min + 6 × the call, 3 h at most. */
function maxWaitMs(durationSec) {
  return Math.min(MAX_WAIT_CAP_MS, MAX_WAIT_BASE_MS + 6 * (durationSec ?? 0) * 1000);
}

function nextDelayMs(ageMs) {
  if (ageMs < 3 * 60_000)  return 20_000;
  if (ageMs < 30 * 60_000) return 60_000;
  return 5 * 60_000;
}

function isTranscriptDone(data) {
  const isDone = status => status === 'finished' || status === 'failed';
  return !!data && isDone(data.agent_status) && isDone(data.client_status);
}

/**
 * Joins both audio legs into "[speaker] text" lines. Sorted by `end`: the
 * exchange pads the `start` of a phrase backwards into the preceding silence.
 */
function assembleTranscript(data, agentName) {
  const segments = [
    ...(data?.agent_segments  ?? []).map(s => ({ ...s, speaker: agentName || UNKNOWN_AGENT_SPEAKER })),
    ...(data?.client_segments ?? []).map(s => ({ ...s, speaker: CLIENT_SPEAKER })),
  ].sort((a, b) => (a.end - b.end) || (a.start - b.start));

  return segments
    .map(s => ({ speaker: s.speaker, text: String(s.text || '').trim() }))
    .filter(s => s.text)
    .map(s => `[${s.speaker}] ${s.text}`)
    .join('\n');
}

/** "YYYY-MM-DD HH:MM" — the analysis counts "tomorrow" from the salesperson's day, not from UTC. */
function formatWarsawDateTime(date) {
  return new Date(date).toLocaleString('sv-SE', { timeZone: 'Europe/Warsaw' }).slice(0, 16);
}

// ── ip-pbx.eu ─────────────────────────────────────────────────────

function pbxHeaders(pat) {
  return { Authorization: `Bearer ${pat}` };
}

async function getUserPat(userId) {
  const { rows } = await db.query('SELECT pat_token FROM user_pbx_credentials WHERE user_id = $1', [userId]);
  return rows[0]?.pat_token || null;
}

/**
 * Finds the call in the exchange history by number and time; the exchange keeps
 * incoming and outgoing calls in two separate lists. `notBefore` and `notAfter`
 * keep out the neighbouring calls with the same number (a quick redial), and
 * `usedIds` the ones already assigned to another call.
 */
async function findCall(pat, { number, startedAt, direction, notBefore, notAfter, usedIds }) {
  const digits = lastNineDigits(number);
  const startedAtMs = new Date(startedAt).getTime();
  if (!digits || isNaN(startedAtMs)) return null;

  const path = direction === 'outbound' ? 'outbound-calls' : 'calls';
  const timeWindow = {
    started_from: new Date(Math.max(startedAtMs - 5 * 60_000, notBefore ? new Date(notBefore).getTime() : 0)).toISOString(),
    started_to:   new Date(notAfter).toISOString(),
    limit: 50,
  };
  const listCalls = async (params) => {
    const { data } = await axios.get(`${PBX_BASE}${path}`, { params, headers: pbxHeaders(pat), timeout: 10_000 });
    return Array.isArray(data) ? data : (data?.calls ?? data?.items ?? []);
  };

  let calls = await listCalls({
    ...timeWindow,
    [direction === 'outbound' ? 'called_number' : 'caller_number']: digits,
  });
  if (!calls.length) {
    // The number filter misses some formats — match the whole window by hand.
    calls = (await listCalls(timeWindow)).filter(c =>
      lastNineDigits(c.called_number) === digits || lastNineDigits(c.caller_number) === digits);
  }

  const distance = c => Math.abs(new Date(c.started_at) - startedAtMs);
  const closest = calls
    .filter(c => !usedIds.includes(String(c.id)))
    .sort((a, b) => distance(a) - distance(b))[0];
  if (closest?.id == null) return null;
  return { id: String(closest.id), isRecorded: closest.recording_enabled !== false };
}

/** Transcript under the address for the call's direction, then the other one; null when both say 404. */
async function fetchTranscription(pat, callId, direction) {
  const id = encodeURIComponent(callId);
  const paths = [`calls/${id}/transcription`, `outbound-calls/${id}/transcription`];
  if (direction === 'outbound') paths.reverse();

  for (const path of paths) {
    try {
      const { data } = await axios.get(`${PBX_BASE}${path}`, { headers: pbxHeaders(pat), timeout: 8_000 });
      return data;
    } catch (err) {
      if (err.response?.status !== 404) throw err;
    }
  }
  return null;
}

// ── CRM side ──────────────────────────────────────────────────────

/** Calls of the same person around this one, so that a lookup cannot take a transcript of another call. */
async function getNeighbouringCalls(call) {
  const { rows: [neighbours] } = await db.query(
    `SELECT MAX(created_at) FILTER (WHERE created_at < $3) AS previous_call_at,
            COALESCE(array_agg(pbx_call_id) FILTER (WHERE pbx_call_id IS NOT NULL), '{}') AS used_ids
       FROM pbx_call_log
      WHERE user_id = $1 AND id <> $2
        AND created_at BETWEEN $3::timestamptz - interval '1 day' AND $3::timestamptz + interval '1 day'`,
    [call.user_id, call.id, call.created_at]
  );
  return neighbours;
}

/**
 * Lead first, then partner, by the last nine digits of the number — within one
 * tenant. A converted lead is only history, so its partner is returned instead.
 */
async function findCompanyByPhone(tenantId, phone) {
  const digits = lastNineDigits(phone);
  if (digits.length < 7) return null;
  const suffix = `%${digits}`;

  const { rows: leads } = await db.query(
    `SELECT l.id, l.company AS company_name, l.nip,
            (SELECT p.id FROM crm_partners p WHERE p.lead_id = l.id AND p.tenant_id = l.tenant_id LIMIT 1) AS converted_partner_id
       FROM crm_leads l
      WHERE l.tenant_id = $2
        AND (REGEXP_REPLACE(COALESCE(l.phone, ''), '[^0-9]', '', 'g') LIKE $1
         OR EXISTS (SELECT 1 FROM crm_lead_contacts c
                     WHERE c.lead_id = l.id
                       AND REGEXP_REPLACE(COALESCE(c.phone, ''), '[^0-9]', '', 'g') LIKE $1))
      ORDER BY l.converted_at IS NOT NULL, l.id DESC
      LIMIT 1`,
    [suffix, tenantId]
  );
  if (leads.length) {
    const { converted_partner_id: convertedPartnerId, ...lead } = leads[0];
    return convertedPartnerId ? { ...lead, type: 'partner', id: convertedPartnerId } : { type: 'lead', ...lead };
  }

  const { rows: partners } = await db.query(
    `SELECT id, company AS company_name, nip
       FROM crm_partners
      WHERE tenant_id = $2
        AND (REGEXP_REPLACE(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE $1
         OR REGEXP_REPLACE(COALESCE(billing_phone, ''), '[^0-9]', '', 'g') LIKE $1)
      LIMIT 1`,
    [suffix, tenantId]
  );
  return partners.length ? { type: 'partner', ...partners[0] } : null;
}

/** The company the browser named, only if it belongs to the tenant; otherwise matched by number. */
async function resolveCompany(tenantId, payload) {
  if (payload.lead_id) {
    const { rows } = await db.query(
      'SELECT id, nip FROM crm_leads WHERE id = $1 AND tenant_id = $2', [payload.lead_id, tenantId]);
    if (rows.length) return { type: 'lead', ...rows[0] };
  }
  if (payload.partner_id) {
    const { rows } = await db.query(
      'SELECT id, nip FROM crm_partners WHERE id = $1 AND tenant_id = $2', [payload.partner_id, tenantId]);
    if (rows.length) return { type: 'partner', ...rows[0] };
  }
  return findCompanyByPhone(tenantId, clientNumber(payload));
}

/**
 * Entry on the lead/partner, titled in the tenant's language like other shared
 * entries: a closed "call", or an open note to call back after a missed one,
 * which does not move the date of the last activity.
 */
async function createCallActivity(call, client = db) {
  const isLead = !!call.lead_id;
  const isMissed = call.status === 'missed';
  const { rows: [tenant] } = await db.query('SELECT default_locale FROM tenants WHERE id = $1', [call.tenant_id]);
  const locale = tenant?.default_locale;
  const titleKey = isMissed ? 'missedTitle' : call.direction === 'inbound' ? 'incomingTitle' : 'outgoingTitle';
  const title = translate(
    locale,
    `crmTexts.softphone.${titleKey}`,
    { number: clientNumber(call) || translate(locale, 'crmTexts.softphone.unknownNumber') },
  );
  const durationMin = call.duration_sec > 0 ? Math.max(1, Math.round(call.duration_sec / 60)) : null;

  const { rows: [activity] } = await client.query(
    `INSERT INTO ${isLead ? 'crm_lead_activities' : 'crm_partner_activities'}
       (${isLead ? 'lead_id' : 'partner_id'}, tenant_id, type, status, title, activity_at, duration_min, assigned_to, created_by
        ${isLead ? ', counts_as_activity' : ''})
     VALUES ($1, $2, $7, $8, $3, $4, $5, $6, $6 ${isLead ? `, ${!isMissed}` : ''})
     RETURNING id`,
    [
      call.lead_id || call.partner_id, call.tenant_id, title, call.started_at, durationMin, call.user_id,
      isMissed ? 'note' : 'call', isMissed ? 'new' : 'closed',
    ]
  );
  await client.query(
    `UPDATE pbx_call_log SET ${isLead ? 'lead_activity_id' : 'partner_activity_id'} = $2 WHERE id = $1`,
    [call.id, activity.id]
  );
  if (isLead) {
    await client.query('UPDATE crm_leads SET updated_at = now() WHERE id = $1 AND tenant_id = $2', [call.lead_id, call.tenant_id]);
  }
  return activity.id;
}

/**
 * The exchange rings several people at once and every browser that did not
 * answer reports the call as missed — one note is enough. The same call is
 * recognised by its ID, or by the number within 90 s when an ID is missing. The
 * lock makes simultaneous reports wait for each other.
 */
async function createMissedCallNote(call) {
  const digits = lastNineDigits(call.caller_number);
  return db.transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`missed-call:${call.tenant_id}:${digits}`]);
    const { rows } = await client.query(
      `SELECT 1 FROM pbx_call_log
        WHERE tenant_id = $1 AND id <> $2 AND status = 'missed' AND direction = 'inbound'
          AND (lead_activity_id IS NOT NULL OR partner_activity_id IS NOT NULL)
          AND CASE WHEN pbx_call_id IS NOT NULL AND $3::varchar IS NOT NULL THEN pbx_call_id = $3
                   ELSE RIGHT(REGEXP_REPLACE(caller_number, '[^0-9]', '', 'g'), 9) = $4
                    AND created_at > now() - interval '90 seconds' END
        LIMIT 1`,
      [call.tenant_id, call.id, call.pbx_call_id, digits]
    );
    return rows.length ? null : createCallActivity(call, client);
  });
}

/**
 * Somebody answered the call, so the notes left by the others who heard it ring
 * (or by this person's second tab) go away, unless someone already worked on them. An answered call is saved when
 * it ends, so it was picked up its duration ago.
 */
async function removeMissedNotesOfAnsweredCall(call) {
  for (const [table, column] of [['crm_lead_activities', 'lead_activity_id'], ['crm_partner_activities', 'partner_activity_id']]) {
    await db.query(
      `DELETE FROM ${table} a USING pbx_call_log c
        WHERE a.id = c.${column} AND a.tenant_id = $1 AND a.type = 'note' AND a.status = 'new' AND a.body IS NULL
          AND c.tenant_id = $1 AND c.status = 'missed' AND c.direction = 'inbound'
          AND RIGHT(REGEXP_REPLACE(c.caller_number, '[^0-9]', '', 'g'), 9) = $2
          AND c.created_at BETWEEN now() - ($3::int * interval '1 second') - interval '45 seconds'
                               AND now() - ($3::int * interval '1 second') + interval '45 seconds'`,
      [call.tenant_id, lastNineDigits(call.caller_number), call.duration_sec]
    );
  }
}

/** The browser repeats the request when the answer got lost — the call must not be saved (and analysed) twice. */
async function findSavedCall(userId, { direction, caller_number, callee_number, started_at }) {
  if (!started_at) return null;
  const { rows } = await db.query(
    `SELECT id, lead_id, partner_id, COALESCE(lead_activity_id, partner_activity_id) AS activity_id, transcript_status
       FROM pbx_call_log
      WHERE user_id = $1 AND started_at = $2 AND direction = $3
        AND caller_number IS NOT DISTINCT FROM $4 AND callee_number IS NOT DISTINCT FROM $5
      LIMIT 1`,
    [userId, started_at, direction, caller_number || null, callee_number || null]
  );
  return rows[0] || null;
}

async function registerCall({ tenantId, user }, payload) {
  const { direction, status, caller_number, callee_number, duration_sec, started_at, ended_at, pbx_call_id } = payload;
  const alreadySaved = await findSavedCall(user.id, payload);
  if (alreadySaved) return alreadySaved;

  const company   = await resolveCompany(tenantId, payload);
  const leadId    = company?.type === 'lead'    ? company.id : null;
  const partnerId = company?.type === 'partner' ? company.id : null;
  const transcriptStatus = initialTranscriptStatus(status, duration_sec);

  const { rows: [call] } = await db.query(
    `INSERT INTO pbx_call_log
       (tenant_id, direction, status, caller_number, callee_number, nip,
        duration_sec, started_at, ended_at, user_id, lead_id, partner_id, group_id,
        pbx_call_id, transcript_status, transcript_next_try_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::varchar,
             CASE WHEN $15::varchar = 'pending' THEN now() + interval '10 seconds' END)
     RETURNING *`,
    [
      tenantId, direction, status, caller_number || null, callee_number || null,
      normalizeNip(payload.nip) || normalizeNip(company?.nip),
      duration_sec ?? 0, started_at || new Date().toISOString(), ended_at || null,
      user.id, leadId, partnerId, user.group_id || null,
      pbx_call_id || null, transcriptStatus,
    ]
  );

  let activityId = null;
  if (company) {
    try {
      if (status === 'answered') {
        activityId = await createCallActivity(call);
        if (direction === 'inbound') await removeMissedNotesOfAnsweredCall(call);
      } else if (status === 'missed' && direction === 'inbound') {
        activityId = await createMissedCallNote(call);
      }
    } catch (err) {
      // The call itself is already saved; a missing timeline entry must not fail the request.
      logger.warn('[PBX] Call activity not created', { callLogId: call.id, error: err.message });
    }
  }
  return { id: call.id, lead_id: leadId, partner_id: partnerId, activity_id: activityId, transcript_status: transcriptStatus };
}

// ── Call analysis ─────────────────────────────────────────────────

/** Sends the call's text to the analysis once; the UPDATE reserves it against a parallel run. */
async function sendToAnalysis(callLogId) {
  const { rows: [call] } = await db.query(
    `UPDATE pbx_call_log SET analysis_sent_at = now()
      WHERE id = $1 AND analysis_sent_at IS NULL AND length(nip) = 10
        AND (transcript_text IS NOT NULL OR note IS NOT NULL)
      RETURNING *`,
    [callLogId]
  );
  if (!call) return;

  try {
    const { rows: [context] } = await db.query(
      `SELECT u.display_name,
              COALESCE((SELECT company FROM crm_leads    WHERE id = $2 AND tenant_id = $4),
                       (SELECT company FROM crm_partners WHERE id = $3 AND tenant_id = $4)) AS company_name
         FROM users u WHERE u.id = $1`,
      [call.user_id, call.lead_id, call.partner_id, call.tenant_id]
    );
    await callAnalysisService.addCallNote(call.tenant_id, {
      nip: call.nip,
      companyName: context?.company_name || null,
      note: [call.note, call.transcript_text].filter(Boolean).join('\n\n'),
      callDate: formatWarsawDateTime(call.started_at),
      userId: call.user_id,
      salespersonId: call.user_id,
      salespersonName: context?.display_name || null,
    });
  } catch (err) {
    // Back to processDueAnalyses().
    await db.query(
      `UPDATE pbx_call_log SET analysis_sent_at = NULL, transcript_next_try_at = now() + interval '10 minutes' WHERE id = $1`,
      [call.id]
    );
    logger.warn('[PBX] Call not sent to the analysis', { callLogId: call.id, error: err.message });
    return;
  }

  await analyzeUnlessParked(call);
}

/** A company on hold or archived keeps its status: the call is added to its notes, without a paid analysis. */
async function analyzeUnlessParked(call, options) {
  const { rows } = await db.query(
    `SELECT 1 FROM call_analysis_companies WHERE tenant_id = $1 AND nip = $2 AND analysis_status IN ('hold', 'archived')`,
    [call.tenant_id, call.nip]
  );
  if (rows.length) return;
  // In the background: the analysis takes several seconds.
  callAnalysisService.analyzeOne(call.tenant_id, call.nip, options).catch(err =>
    logger.warn('[PBX] Analysis after a call failed', { callLogId: call.id, error: err.message }));
}

/** A note written after the call went to the analysis: added to the same call and analysed again. */
async function sendLateNote(call) {
  try {
    await callAnalysisService.appendNoteToCompany(call.tenant_id, call.nip, call.note);
  } catch (err) {
    logger.warn('[PBX] Late note not sent to the analysis', { callLogId: call.id, error: err.message });
    return;
  }
  await analyzeUnlessParked(call, { repeatedSince: call.analysis_sent_at });
}

// ── Transcript queue ──────────────────────────────────────────────

async function finishTranscript(call, status, { text = null, error = null, pbxCallId = null } = {}) {
  const { rows: [saved] } = await db.query(
    `UPDATE pbx_call_log
        SET transcript_status = $2, transcript_text = $3, transcript_error = $4,
            pbx_call_id = COALESCE($5, pbx_call_id),
            transcript_next_try_at = created_at + ($6::int * interval '1 millisecond')
      WHERE id = $1
      RETURNING note, created_at`,
    [call.id, status, text, error, pbxCallId, NOTE_WAIT_MS]
  );
  if (saved.note || Date.now() - new Date(saved.created_at).getTime() >= NOTE_WAIT_MS) await sendToAnalysis(call.id);
}

/** Finished calls that still wait for the analysis: no note came in time, or sending failed. */
async function processDueAnalyses() {
  const { rows: calls } = await db.query(
    `UPDATE pbx_call_log c
        SET transcript_next_try_at = now() + interval '5 minutes'
       FROM (SELECT id FROM pbx_call_log
              WHERE transcript_status <> 'pending' AND analysis_sent_at IS NULL
                AND transcript_next_try_at <= now() AND created_at > now() - interval '1 day'
                AND length(nip) = 10 AND (transcript_text IS NOT NULL OR note IS NOT NULL)
              ORDER BY transcript_next_try_at
              LIMIT $1
              FOR UPDATE SKIP LOCKED) due
      WHERE c.id = due.id
      RETURNING c.id`,
    [BATCH_SIZE]
  );
  for (const call of calls) await sendToAnalysis(call.id);
}

/**
 * A restart in the middle of an analysis leaves the company as "analyzing", which
 * no list action touches. A recent one is analysed again; an older one only goes
 * back to "pending", so that a backlog does not start paid calls by itself.
 */
async function resumeInterruptedAnalyses() {
  const { rows: companies } = await db.query(
    `UPDATE call_analysis_companies c
        SET analysis_status = CASE WHEN due.is_recent THEN 'analyzing' ELSE 'pending' END, updated_at = now()
       FROM (SELECT tenant_id, nip, updated_at > now() - interval '1 day' AS is_recent
               FROM call_analysis_companies
              WHERE analysis_status = 'analyzing' AND updated_at < now() - interval '15 minutes'
              LIMIT $1
              FOR UPDATE SKIP LOCKED) due
      WHERE c.tenant_id = due.tenant_id AND c.nip = due.nip
      RETURNING c.tenant_id, c.nip, due.is_recent`,
    [BATCH_SIZE]
  );
  for (const { tenant_id, nip, is_recent } of companies) {
    if (is_recent) await callAnalysisService.analyzeOne(tenant_id, nip);
  }
}

async function retryLater(call, error) {
  // created_at is the server's clock at the end of the call, independent of the browser's.
  const ageMs = Date.now() - new Date(call.created_at).getTime();
  if (ageMs > maxWaitMs(call.duration_sec)) {
    return finishTranscript(call, 'unavailable', { error: error || call.transcript_error || TRANSCRIPT_ERRORS.TIMEOUT });
  }
  await db.query(
    `UPDATE pbx_call_log
        SET transcript_next_try_at = now() + ($2::int * interval '1 millisecond'), transcript_error = $3
      WHERE id = $1`,
    [call.id, nextDelayMs(ageMs), error]
  );
}

async function processCall(call) {
  const pat = await getUserPat(call.user_id);
  if (!pat) return finishTranscript(call, 'unavailable', { error: TRANSCRIPT_ERRORS.NO_TOKEN });

  // The ID from the call header does not always work, so every third try also
  // looks the call up in the exchange history.
  const callIds = call.pbx_call_id ? [call.pbx_call_id] : [];
  let error = null;
  if (!call.pbx_call_id || call.transcript_attempts % 3 === 0) {
    try {
      const neighbours = await getNeighbouringCalls(call);
      const found = await findCall(pat, {
        number: clientNumber(call), startedAt: call.started_at, direction: call.direction,
        notBefore: neighbours.previous_call_at, notAfter: call.created_at, usedIds: neighbours.used_ids,
      });
      if (found && !found.isRecorded) {
        return finishTranscript(call, 'unavailable', { error: TRANSCRIPT_ERRORS.NOT_RECORDED });
      }
      if (found && !callIds.includes(found.id)) callIds.push(found.id);
    } catch (err) {
      error = TRANSCRIPT_ERRORS.PBX_ERROR;
      logger.warn('[PBX transcript] Call lookup failed', { callLogId: call.id, error: err.message });
    }
  }
  if (!callIds.length) return retryLater(call, error || TRANSCRIPT_ERRORS.NOT_FOUND);

  for (const callId of callIds) {
    let data;
    try {
      data = await fetchTranscription(pat, callId, call.direction);
    } catch (err) {
      error = TRANSCRIPT_ERRORS.PBX_ERROR;
      logger.warn('[PBX transcript] Fetch failed', { callLogId: call.id, error: err.message });
      continue;
    }
    if (!isTranscriptDone(data)) continue;

    const text = assembleTranscript(data, call.user_name);
    return text
      ? finishTranscript(call, 'ready', { text, pbxCallId: callId })
      : finishTranscript(call, 'unavailable', { error: TRANSCRIPT_ERRORS.EMPTY });
  }
  return retryLater(call, error);
}

/**
 * One run of the queue. SKIP LOCKED plus a five-minute lease keep a second
 * backend replica from taking the same calls.
 */
async function processDueTranscripts() {
  const { rows: calls } = await db.query(
    `UPDATE pbx_call_log c
        SET transcript_attempts = c.transcript_attempts + 1,
            transcript_next_try_at = now() + interval '5 minutes'
       FROM (SELECT id FROM pbx_call_log
              WHERE transcript_status = 'pending' AND transcript_next_try_at <= now()
              ORDER BY transcript_next_try_at
              LIMIT $1
              FOR UPDATE SKIP LOCKED) due
      WHERE c.id = due.id
      RETURNING c.*, (SELECT display_name FROM users WHERE id = c.user_id) AS user_name`,
    [BATCH_SIZE]
  );
  for (const call of calls) {
    try {
      await processCall(call);
    } catch (err) {
      // The lease expires on its own, so the call comes back to the queue.
      logger.error('[PBX transcript] Processing failed', { callLogId: call.id, error: err.message });
    }
  }
}

// ── Note and list ─────────────────────────────────────────────────

/** Salesperson's own note to their own call; null when the call is not theirs. */
async function saveNote({ tenantId, userId }, callLogId, note) {
  const { rows: [call] } = await db.query(
    'UPDATE pbx_call_log SET note = $4 WHERE id = $1 AND tenant_id = $2 AND user_id = $3 RETURNING *',
    [callLogId, tenantId, userId, note]
  );
  if (!call) return null;

  if (call.lead_activity_id) {
    await db.query('UPDATE crm_lead_activities SET body = $2 WHERE id = $1 AND tenant_id = $3', [call.lead_activity_id, note, tenantId]);
  }
  if (call.partner_activity_id) {
    await db.query('UPDATE crm_partner_activities SET body = $2 WHERE id = $1 AND tenant_id = $3', [call.partner_activity_id, note, tenantId]);
  }
  // While the transcript is pending, the note goes to the analysis together with it.
  if (call.analysis_sent_at) await sendLateNote(call);
  else if (call.transcript_status !== 'pending') await sendToAnalysis(call.id);
  return call;
}

/** Answered calls for the "Call transcripts" tab of a lead or a partner. */
async function listForCompany(tenantId, { leadId = null, partnerId = null }) {
  const { rows } = await db.query(
    `SELECT c.id, c.direction, c.caller_number, c.callee_number, c.duration_sec, c.started_at,
            c.transcript_status, c.transcript_text, c.transcript_error, c.note,
            u.display_name AS user_name
       FROM pbx_call_log c
       LEFT JOIN users u ON u.id = c.user_id AND u.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1 AND (c.lead_id = $2::int OR c.partner_id = $3::uuid)
        AND c.status = 'answered' AND c.transcript_status <> 'none'
      ORDER BY c.started_at DESC
      LIMIT ${MAX_LISTED_CALLS}`,
    [tenantId, leadId, partnerId]
  );
  return rows;
}

module.exports = {
  registerCall, processDueTranscripts, processDueAnalyses, resumeInterruptedAnalyses, saveNote, listForCompany, findCompanyByPhone, normalizeNip,
  assembleTranscript, initialTranscriptStatus, isTranscriptDone, maxWaitMs,
};
