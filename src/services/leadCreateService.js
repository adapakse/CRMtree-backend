'use strict';
// services/leadCreateService.js
//
// The one place a CRM user creates a lead by hand: POST /api/crm/leads and
// "create lead from e-mail" in the Inbox. Entry stage from the tenant's
// configuration, the NIP uniqueness rule (leads and partners), the owner rule
// (only a manager assigns to someone else) and the audit entry live here.
//
// Errors carry `status` and `code`; the message stays Polish because the
// leads route returned it that way before this was extracted — callers that
// must answer in English map the code.

const db = require('../config/database');
const audit = require('./auditService');
const leadStageService = require('./leadStageService');
const { isAllowedLogoUpdate } = require('../utils/logoPath');

const LEAD_CREATE_ERRORS = Object.freeze({
  UNKNOWN_STAGE: 'UNKNOWN_LEAD_STAGE',
  NIP_TAKEN: 'LEAD_NIP_TAKEN',
});

function createError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

/**
 * @param {object} input
 * @param {object} input.fields        validated request body of POST /api/crm/leads
 * @param {object} input.user          req.user
 * @param {string} input.tenantId
 * @param {boolean} input.isCrmManager
 * @param {string} [input.ipAddress]
 * @param {object} [input.client]      transaction client; defaults to the pool
 * @returns {Promise<object>} the new crm_leads row
 */
async function createLead({ fields, user, tenantId, isCrmManager, ipAddress, client }) {
  const queryable = client || db;
  const {
    company, contact_name, contact_title, email, phone, source,
    value_pln, annual_turnover_currency, online_pct, probability, close_date, industry,
    assigned_to, tags, notes, hot = false, nip,
  } = fields;

  // The entry stage comes from the tenant's configuration, not a constant.
  const stageConfig = await leadStageService.getStageConfig(tenantId);
  const stage = fields.stage || stageConfig.entryKey;
  if (!stageConfig.selectableKeys.includes(stage)) {
    throw createError(400, LEAD_CREATE_ERRORS.UNKNOWN_STAGE, `Nieznany etap leada: "${stage}".`);
  }

  const ownerId = isCrmManager ? (assigned_to || user.id) : user.id;

  if (nip) {
    const { rows: nipOwners } = await queryable.query(
      `SELECT 'lead' AS src FROM crm_leads WHERE nip = $1 AND tenant_id = $2
       UNION ALL SELECT 'partner' AS src FROM crm_partners WHERE nip = $1 AND tenant_id = $2
       LIMIT 1`,
      [nip, tenantId],
    );
    if (nipOwners.length) {
      throw createError(409, LEAD_CREATE_ERRORS.NIP_TAKEN, 'Ten Numer NIP jest już przypisany dla innego rekordu.');
    }
  }

  const { rows: [lead] } = await queryable.query(`
    INSERT INTO crm_leads
      (company, contact_name, contact_title, email, phone, source, stage,
       value_pln, annual_turnover_currency, online_pct, probability, close_date, industry, assigned_to,
       tags, notes, hot, nip, created_by, agent_name, agent_email, agent_phone,
       website, logo_url, first_contact_date, tenant_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
    RETURNING *
  `, [
    company, contact_name || null, contact_title || null, email || null,
    phone || null, source || null, stage,
    value_pln || null, annual_turnover_currency || 'PLN', online_pct || null, probability || null,
    close_date || null, industry || null,
    ownerId, tags || [], notes || null, hot, nip || null, user.id,
    fields.agent_name || null, fields.agent_email || null, fields.agent_phone || null,
    // Only an enrichment upload path is kept; anything else could point at another
    // company's file in the shared blob container (read back by /:id/logo-img).
    fields.website || null, isAllowedLogoUpdate(fields.logo_url || null, null) ? (fields.logo_url || null) : null,
    fields.first_contact_date || null, tenantId,
  ]);

  await audit.log({
    user,
    action: 'crm_lead_create',
    afterState: { company, stage, assigned_to: ownerId },
    metadata: { lead_id: lead.id },
    ipAddress,
    client,
  });

  return lead;
}

module.exports = { createLead, LEAD_CREATE_ERRORS };
