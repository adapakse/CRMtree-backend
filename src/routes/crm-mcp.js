'use strict';
// ─────────────────────────────────────────────────────────────────
// routes/crm-mcp.js — what the company lets AI assistants do (tenant admin,
// module `mcp`). The assistants' own endpoint is routes/mcp.js.
//
// GET /api/crm/mcp/settings
// PUT /api/crm/mcp/settings   { access_level: 'read'|'write', modules: [...] }
// ─────────────────────────────────────────────────────────────────

const router = require('express').Router();
const { body } = require('express-validator');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { validate, injectAuditContext } = require('../middleware/errorHandler');
const { requireFeature } = require('../middleware/crm-rbac');
const audit = require('../services/auditService');
const { MCP_MODULES, MCP_ACCESS_LEVELS, getMcpConfig, saveMcpConfig } = require('../services/mcp/mcpConfigService');

router.use(requireAuth, injectAuditContext, requireAdmin, requireFeature('mcp'));

router.get('/settings', async (req, res, next) => {
  try {
    res.json(await getMcpConfig(req.tenantId));
  } catch (err) {
    next(err);
  }
});

router.put('/settings',
  [
    body('access_level').isIn(MCP_ACCESS_LEVELS),
    body('modules').isArray({ min: 1 }),
    body('modules.*').isIn(MCP_MODULES),
  ],
  validate,
  async (req, res, next) => {
    try {
      const before = await getMcpConfig(req.tenantId);
      const after = await saveMcpConfig(req.tenantId, req.body, req.user.id);
      await audit.log({
        user: req.user,
        action: 'settings_updated',
        beforeState: before,
        afterState: after,
        metadata: { kind: 'tenant_mcp_config' },
        ipAddress: req.auditContext?.ipAddress,
      });
      res.json(after);
    } catch (err) {
      next(err);
    }
  });

module.exports = router;
