'use strict';
// routes/google-ads-webhook.js
// ─────────────────────────────────────────────────────────────────────────────
// POST /api/webhooks/google-ads/:token — Google Ads lead form webhook of ONE tenant
// (no CRM session). The token in the URL identifies the tenant; google_key in the
// body must equal the key from the tenant settings. Rules: googleAdsLeadService.js.
// Google treats 4xx as final and retries 5xx, so only our own failures answer 5xx.
// ─────────────────────────────────────────────────────────────────────────────

const router = require('express').Router();
const db = require('../config/database');
const logger = require('../utils/logger');
const googleAds = require('../services/googleAdsLeadService');

async function isModuleEnabled(tenantId) {
  const { rows: [row] } = await db.query(
    "SELECT is_enabled FROM tenant_features WHERE tenant_id = $1 AND feature = 'google_ads_leads'", [tenantId]);
  return row?.is_enabled === true;
}

router.post('/:token', async (req, res) => {
  let tenantId;
  let cfg;
  try {
    tenantId = await googleAds.findTenantIdByWebhookToken(req.params.token);
    if (!tenantId) {
      // Logged: otherwise a wrong URL looks as if Google sent nothing
      logger.warn('[google-ads-webhook] rejected — unknown webhook token', { tokenPrefix: String(req.params.token || '').slice(0, 6) });
      return res.status(404).json({});
    }
    cfg = await googleAds.loadConfig(tenantId);
    if (!cfg?.isEnabled || !(await isModuleEnabled(tenantId))) {
      logger.warn('[google-ads-webhook] rejected — integration switched off', { tenantId });
      return res.status(403).json({});
    }
  } catch (error) {
    logger.error('[google-ads-webhook] tenant lookup failed', { error: error.message });
    return res.status(500).json({});
  }

  if (!googleAds.keysMatch(cfg.googleKey, req.body?.google_key)) {
    logger.warn('[google-ads-webhook] rejected — wrong key (is the key in the Google Ads form the one from CRM settings?)', { tenantId });
    return res.status(401).json({});
  }

  try {
    const outcome = await googleAds.processSubmission(tenantId, cfg, req.body);
    logger.info('[google-ads-webhook] submission processed', { tenantId, result: outcome.result, leadId: outcome.leadId || null });
    return res.status(200).json({});
  } catch (error) {
    if (error.status === 400) {
      logger.warn('[google-ads-webhook] rejected — invalid submission', { tenantId, error: error.message });
      return res.status(400).json({});
    }
    logger.error('[google-ads-webhook] processing failed — Google will retry', { tenantId, error: error.message });
    return res.status(500).json({});
  }
});

module.exports = router;
