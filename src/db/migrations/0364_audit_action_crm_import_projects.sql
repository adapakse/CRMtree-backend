-- 0364_audit_action_crm_import_projects.sql
-- audit_action value for the CSV import of projects with their tasks.

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'crm_import_projects';
