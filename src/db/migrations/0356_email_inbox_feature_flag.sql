-- 0356_email_inbox_feature_flag.sql
-- Tenant-level module toggle for the user mailbox ("Inbox") in CRM. Separate
-- migration: Postgres forbids using a new enum value in the transaction that
-- added it, and migrate.js runs each file as one transaction.

ALTER TYPE crm_feature_type ADD VALUE IF NOT EXISTS 'email_inbox';

-- Audit entry for a tenant admin changing the Inbox retention / import range.
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'mailbox_settings_updated';
