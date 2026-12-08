-- 0352_tenant_mcp_access_per_module.sql
-- What AI assistants may do is now chosen per CRM module:
-- { "leads": "none" | "read" | "write", ... }. The current choice is carried
-- over; the calendar was read-only, so it stays read-only.
ALTER TABLE tenant_mcp_config ADD COLUMN IF NOT EXISTS access JSONB;

UPDATE tenant_mcp_config SET access = jsonb_build_object(
  'leads',     CASE WHEN 'leads'    = ANY(modules) THEN access_level ELSE 'none' END,
  'partners',  CASE WHEN 'partners' = ANY(modules) THEN access_level ELSE 'none' END,
  'calendar',  CASE WHEN 'calendar' = ANY(modules) THEN 'read'       ELSE 'none' END,
  'projects',  'none',
  'documents', 'none')
WHERE access IS NULL;

ALTER TABLE tenant_mcp_config
  ALTER COLUMN access SET NOT NULL,
  DROP COLUMN access_level,
  DROP COLUMN modules;
