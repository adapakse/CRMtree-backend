'use strict';
// ─────────────────────────────────────────────────────────────────
// services/mcp/mcpConfigService.js — what a company lets AI assistants do
// over MCP. Set by the tenant admin (routes/crm-mcp.js); checked on every
// request, so a change works at once for assistants already connected.
// ─────────────────────────────────────────────────────────────────

const db = require('../../config/database');

const MCP_MODULES = ['leads', 'partners', 'calendar'];
const MCP_ACCESS_LEVELS = ['read', 'write'];
const DEFAULT_CONFIG = { access_level: 'read', modules: MCP_MODULES };

async function getMcpConfig(tenantId) {
  const { rows: [config] } = await db.query(
    'SELECT access_level, modules FROM tenant_mcp_config WHERE tenant_id = $1', [tenantId],
  );
  return config ?? DEFAULT_CONFIG;
}

async function saveMcpConfig(tenantId, { access_level: accessLevel, modules }, userId) {
  const { rows: [config] } = await db.query(
    `INSERT INTO tenant_mcp_config (tenant_id, access_level, modules, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id) DO UPDATE
       SET access_level = EXCLUDED.access_level, modules = EXCLUDED.modules,
           updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING access_level, modules`,
    [tenantId, accessLevel, MCP_MODULES.filter((module) => modules.includes(module)), userId],
  );
  return config;
}

// Writing means adding notes to leads and partners; the calendar is read-only.
const allowsWriting = ({ access_level: accessLevel, modules }) =>
  accessLevel === 'write' && (modules.includes('leads') || modules.includes('partners'));

module.exports = { MCP_MODULES, MCP_ACCESS_LEVELS, getMcpConfig, saveMcpConfig, allowsWriting };
