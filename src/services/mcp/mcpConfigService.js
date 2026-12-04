'use strict';
// ─────────────────────────────────────────────────────────────────
// services/mcp/mcpConfigService.js — what a company lets AI assistants do
// over MCP, per CRM module. Set by the tenant admin (routes/crm-mcp.js);
// checked on every request, so a change works at once for assistants
// already connected.
// ─────────────────────────────────────────────────────────────────

const db = require('../../config/database');
const { isFeatureEnabled } = require('../../middleware/crm-rbac');

const MCP_MODULE_LEVELS = {
  leads:     ['none', 'read', 'write'],
  partners:  ['none', 'read', 'write'],
  calendar:  ['none', 'read', 'write'],
  projects:  ['none', 'read', 'write'],
  documents: ['none', 'read'],
};
const DEFAULT_ACCESS = { leads: 'read', partners: 'read', calendar: 'read', projects: 'none', documents: 'none' };

async function getMcpAccess(tenantId) {
  const { rows: [config] } = await db.query('SELECT access FROM tenant_mcp_config WHERE tenant_id = $1', [tenantId]);
  const access = config?.access ?? DEFAULT_ACCESS;
  return (await isFeatureEnabled(tenantId, 'projects')) ? access : { ...access, projects: 'none' };
}

async function saveMcpAccess(tenantId, requestedAccess, userId) {
  const access = Object.fromEntries(Object.keys(MCP_MODULE_LEVELS).map((module) => [module, requestedAccess[module]]));
  await db.query(
    `INSERT INTO tenant_mcp_config (tenant_id, access, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE
       SET access = EXCLUDED.access, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, JSON.stringify(access), userId],
  );
  return getMcpAccess(tenantId);
}

const readableModules = (access) => Object.keys(access).filter((module) => access[module] !== 'none');
const writableModules = (access) => Object.keys(access).filter((module) => access[module] === 'write');

module.exports = { MCP_MODULE_LEVELS, getMcpAccess, saveMcpAccess, readableModules, writableModules };
