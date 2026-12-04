-- 0348_mcp_feature_off_by_default.sql
-- MCP sends CRM data to the customer's AI provider, so it stays off until the
-- customer asks for it (decision of 2026-12-02). requireFeature() allows a
-- module without a row, hence an explicit "off" row for every tenant —
-- crmtree-gold included, which new tenants copy their modules from.

INSERT INTO tenant_features (tenant_id, feature, is_enabled)
SELECT t.id, 'mcp', FALSE
FROM tenants t
ON CONFLICT DO NOTHING;
