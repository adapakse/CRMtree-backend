-- 0344_google_ads_leads_feature_flag.sql
-- Tenant-level module toggle for leads from Google Ads lead forms. Separate migration:
-- Postgres forbids using a new enum value in the transaction that added it,
-- and migrate.js runs each file as one transaction.

ALTER TYPE crm_feature_type ADD VALUE IF NOT EXISTS 'google_ads_leads';
