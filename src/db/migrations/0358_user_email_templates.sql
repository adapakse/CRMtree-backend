-- 0358_user_email_templates.sql
-- Email templates per user (My settings → Email templates). The screen and the
-- compose window came over from Worktrips in May 2026 without this table and
-- the /api/profile/email-templates routes, so every save failed.
-- Idempotent.

CREATE TABLE IF NOT EXISTS user_email_templates (
  id         UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       VARCHAR(200) NOT NULL,
  body       TEXT         NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_email_templates_user
  ON user_email_templates (tenant_id, user_id);
