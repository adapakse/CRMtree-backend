-- 0345_google_ads_lead_forms.sql
-- Leads from Google Ads lead form assets (decisions of Adam, 2026-11-29):
--   * Google posts every form submission to a webhook of ONE tenant;
--   * the lead goes to a fixed owner chosen by the tenant admin;
--   * a submission from an e-mail / phone that already has a lead is added to
--     that lead as an activity instead of creating a duplicate;
--   * the company name comes from the form, else from the e-mail domain;
--   * a consent answer from the form is stored in crm_contact_consents.
-- Configured by the tenant admin. Idempotent.

-- ── Per-tenant configuration ─────────────────────────────────────────────────
-- webhook_token: random hex in the webhook URL — identifies the tenant.
-- google_key_encrypted: the "key" pasted into the Google Ads form next to the URL;
--   Google sends it back in every lead (google_key). AES-256-GCM (utils/encrypt.js).
-- entry_stage: NULL = the tenant's first open stage.
-- field_mappings: [{"column": "<Google column_id or question>", "field_id": "<tenant_field_definitions.id>"}]
CREATE TABLE IF NOT EXISTS tenant_google_ads_config (
  tenant_id             UUID         PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  is_enabled            BOOLEAN      NOT NULL DEFAULT FALSE,
  webhook_token         VARCHAR(128) NOT NULL UNIQUE,
  google_key_encrypted  TEXT         NOT NULL,
  default_owner_id      UUID         REFERENCES users(id) ON DELETE SET NULL,
  lead_source           VARCHAR(80),
  entry_stage           VARCHAR(60),
  follow_up_hours       INTEGER      NOT NULL DEFAULT 2 CHECK (follow_up_hours BETWEEN 0 AND 168),
  consent_column        VARCHAR(200),
  consent_key           VARCHAR(100),
  field_mappings        JSONB        NOT NULL DEFAULT '[]'::jsonb,
  updated_by            UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Log of received submissions ──────────────────────────────────────────────
-- google_lead_id is unique per tenant: Google may deliver the same lead twice.
CREATE TABLE IF NOT EXISTS google_ads_lead_events (
  id              BIGSERIAL    PRIMARY KEY,
  tenant_id       UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  google_lead_id  VARCHAR(200) NOT NULL,
  result          VARCHAR(20)  NOT NULL CHECK (result IN ('created', 'merged', 'test')),
  lead_id         INTEGER      REFERENCES crm_leads(id) ON DELETE SET NULL,
  campaign_id     VARCHAR(64),
  form_id         VARCHAR(64),
  gcl_id          VARCHAR(255),
  contact_name    VARCHAR(255),
  contact_email   VARCHAR(320),
  payload         JSONB        NOT NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, google_lead_id)
);

CREATE INDEX IF NOT EXISTS idx_google_ads_lead_events_tenant_list
  ON google_ads_lead_events (tenant_id, created_at DESC);

COMMENT ON TABLE google_ads_lead_events IS
  'Submissions of Google Ads lead forms received by the webhook: what each one became (new lead, activity on an existing lead, test).';

-- ── Module flag: off for every existing tenant ───────────────────────────────
INSERT INTO tenant_features (tenant_id, feature, is_enabled)
SELECT t.id, 'google_ads_leads', FALSE
FROM tenants t
ON CONFLICT DO NOTHING;
