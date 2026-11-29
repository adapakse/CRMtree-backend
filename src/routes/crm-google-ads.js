'use strict';
// routes/crm-google-ads.js
// ─────────────────────────────────────────────────────────────────────────────
// Settings of leads from Google Ads lead forms — tenant admin only, module flag
// 'google_ads_leads'. Rules: services/googleAdsLeadService.js.
//
// GET  /api/crm/google-ads/settings              — settings, webhook URL, dictionaries for the form
// PUT  /api/crm/google-ads/settings              — save settings
// GET  /api/crm/google-ads/settings/key          — the key to paste into the Google Ads form
// POST /api/crm/google-ads/settings/regenerate   — new URL ({kind:'token'}) or new key ({kind:'key'})
// GET  /api/crm/google-ads/events                — received submissions (paged, filters: result, search)
// Webhook: routes/google-ads-webhook.js (POST /api/webhooks/google-ads/:token)
// ─────────────────────────────────────────────────────────────────────────────

const router = require('express').Router();
const { requireAuth } = require('../middleware/auth');
const { injectAuditContext } = require('../middleware/errorHandler');
const { requireFeature } = require('../middleware/crm-rbac');
const audit = require('../services/auditService');
const googleAds = require('../services/googleAdsLeadService');

function requireTenantAdmin(req, res, next) {
  if (!req.tenantId) return res.status(403).json({ error: 'Access denied' });
  if (req.user?.is_admin || req.user?.is_super_admin) return next();
  return res.status(403).json({ error: 'Only a tenant admin can change the Google Ads settings' });
}

router.use(requireAuth, injectAuditContext, requireTenantAdmin, requireFeature('google_ads_leads'));

const auditSnapshot = (view) => ({
  is_enabled: view.is_enabled, default_owner_id: view.default_owner_id, lead_source: view.lead_source,
  entry_stage: view.entry_stage, follow_up_hours: view.follow_up_hours, consent_column: view.consent_column,
  consent_key: view.consent_key, field_mappings: view.field_mappings,
});

router.get('/settings', async (req, res, next) => {
  try {
    res.json(await googleAds.settingsView(req.tenantId));
  } catch (err) { next(err); }
});

router.put('/settings', async (req, res, next) => {
  try {
    const { patch, error } = await googleAds.validateSettings(req.tenantId, req.body);
    if (error) return res.status(400).json({ error });
    const before = await googleAds.settingsView(req.tenantId);
    await googleAds.saveSettings(req.tenantId, patch, req.user.id);
    const after = await googleAds.settingsView(req.tenantId);
    await audit.log({
      user: req.user,
      action: 'settings_updated',
      beforeState: auditSnapshot(before),
      afterState: auditSnapshot(after),
      metadata: { kind: 'tenant_google_ads_config' },
      ipAddress: req.auditContext?.ipAddress,
    });
    res.json(after);
  } catch (err) { next(err); }
});

router.get('/settings/key', async (req, res, next) => {
  try {
    res.json({ google_key: await googleAds.revealKey(req.tenantId) });
  } catch (err) { next(err); }
});

router.post('/settings/regenerate', async (req, res, next) => {
  try {
    const kind = req.body?.kind;
    if (kind !== 'token' && kind !== 'key') return res.status(400).json({ error: 'kind must be "token" or "key"' });
    await googleAds.regenerateSecret(req.tenantId, kind, req.user.id);
    await audit.log({
      user: req.user,
      action: 'settings_updated',
      metadata: { kind: 'tenant_google_ads_config', regenerated: kind },
      ipAddress: req.auditContext?.ipAddress,
    });
    res.json(await googleAds.settingsView(req.tenantId));
  } catch (err) { next(err); }
});

router.get('/events', async (req, res, next) => {
  try {
    const page = Number.parseInt(req.query.page, 10) || 1;
    const pageSize = Number.parseInt(req.query.page_size, 10) || googleAds.MAX_PAGE_SIZE;
    const result = req.query.result ? String(req.query.result) : null;
    const search = req.query.search ? String(req.query.search).trim().slice(0, 100) : null;
    if (page < 1 || pageSize < 1 || pageSize > googleAds.MAX_PAGE_SIZE) return res.status(400).json({ error: 'Invalid page' });
    if (result && !googleAds.EVENT_RESULTS.includes(result)) return res.status(400).json({ error: 'Invalid result filter' });
    res.json(await googleAds.listEvents(req.tenantId, { page, pageSize, result, search: search || null }));
  } catch (err) { next(err); }
});

module.exports = router;
