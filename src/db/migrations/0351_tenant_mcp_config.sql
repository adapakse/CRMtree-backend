-- 0351_tenant_mcp_config.sql
-- What a company lets AI assistants (MCP) do: read only or also write, and
-- which parts of the CRM. No row = read only, every part
-- (services/mcp/mcpConfigService.js).
CREATE TABLE IF NOT EXISTS tenant_mcp_config (
  tenant_id    UUID        PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  access_level TEXT        NOT NULL CHECK (access_level IN ('read', 'write')),
  modules      TEXT[]      NOT NULL,
  updated_by   UUID        REFERENCES users(id) ON DELETE SET NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
