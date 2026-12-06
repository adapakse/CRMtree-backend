'use strict';
// ─────────────────────────────────────────────────────────────────
// routes/crm-mcp.js — what the company lets AI assistants do (tenant admin,
// module `mcp`). The assistants' own endpoint is routes/mcp.js.
//
// GET /api/crm/mcp/settings
// PUT /api/crm/mcp/settings   { access: { leads: 'none'|'read'|'write', ... } }
// ─────────────────────────────────────────────────────────────────

const router = require('express').Router();
const { body } = require('express-validator');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { validate, injectAuditContext } = require('../middleware/errorHandler');
const { requireFeature } = require('../middleware/crm-rbac');
const audit = require('../services/auditService');
const { MCP_MODULE_LEVELS, getMcpAccess, saveMcpAccess, readableModules } = require('../services/mcp/mcpConfigService');

router.use(requireAuth, injectAuditContext, requireAdmin, requireFeature('mcp'));

router.get('/settings', async (req, res, next) => {
  try {
    res.json({ access: await getMcpAccess(req.tenantId) });
  } catch (err) {
    next(err);
  }
});

router.put('/settings',
  [
    ...Object.entries(MCP_MODULE_LEVELS).map(([module, levels]) => body(`access.${module}`).isIn(levels)),
    body('access').custom((access) => readableModules(access ?? {}).length > 0).withMessage('Choose at least one module'),
  ],
  validate,
  async (req, res, next) => {
    try {
      const before = await getMcpAccess(req.tenantId);
      const after = await saveMcpAccess(req.tenantId, req.body.access, req.user.id);
      await audit.log({
        user: req.user,
        action: 'settings_updated',
        beforeState: before,
        afterState: after,
        metadata: { kind: 'tenant_mcp_config' },
        ipAddress: req.auditContext?.ipAddress,
      });
      res.json({ access: after });
    } catch (err) {
      next(err);
    }
  });

module.exports = router;
