-- Migration 0346: per-tenant description of the ideal customer for prospect enrichment.
-- Empty value = the default CRMtree profile in the AI prompt (no change for existing tenants).

INSERT INTO app_settings (tenant_id, key, value, value_type, label, description, category)
SELECT t.id, 'prospect.icp_client_profile', '', 'string',
       'Prospekty — opis idealnego klienta',
       'Kogo szukasz i co sprzedajesz. AI ocenia firmy względem tego opisu. Puste pole oznacza domyślny profil.',
       'crm'
FROM tenants t
ON CONFLICT (tenant_id, key) DO NOTHING;
