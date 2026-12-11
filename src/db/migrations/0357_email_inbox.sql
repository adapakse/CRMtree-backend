-- 0357_email_inbox.sql
-- User mailbox in CRM: an index of every incoming message of a connected
-- mailbox (metadata only — the content stays with the provider and is fetched
-- live), a per-user blocklist, and the 'email' lead source.
-- Idempotent.

-- ── Module is paid and switched on per tenant by the super admin ─────────────
-- A tenant without a tenant_features row counts as enabled, so every existing
-- tenant gets an explicit "off" row.
INSERT INTO tenant_features (tenant_id, feature, is_enabled)
SELECT t.id, 'email_inbox', FALSE
FROM tenants t
ON CONFLICT DO NOTHING;

-- ── Message index ────────────────────────────────────────────────────────────
-- classification: matched (linked to a lead/partner) | unknown (candidate for a
-- new lead) | internal (own domain) | ignored (bulk, no-reply, auto-reply,
-- blocklist) | dismissed (hidden by the owner).
-- provider_folder_id: Zoho needs the folder to fetch a message back.
CREATE TABLE IF NOT EXISTS mailbox_messages (
  id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mailbox_user_id     UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider            VARCHAR(20)  NOT NULL,
  provider_message_id TEXT         NOT NULL,
  provider_folder_id  TEXT,
  thread_id           TEXT,
  from_email          VARCHAR(320) NOT NULL,
  from_name           VARCHAR(300),
  to_emails           TEXT,
  cc_emails           TEXT,
  subject             TEXT,
  snippet             VARCHAR(300),
  received_at         TIMESTAMPTZ  NOT NULL,
  is_read             BOOLEAN      NOT NULL DEFAULT FALSE,
  has_attachments     BOOLEAN      NOT NULL DEFAULT FALSE,
  classification      VARCHAR(20)  NOT NULL
                      CHECK (classification IN ('matched', 'unknown', 'internal', 'ignored', 'dismissed')),
  lead_id             INTEGER      REFERENCES crm_leads(id) ON DELETE SET NULL,
  partner_id          UUID         REFERENCES crm_partners(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (mailbox_user_id, provider, provider_message_id)
);

CREATE INDEX IF NOT EXISTS idx_mailbox_messages_list
  ON mailbox_messages (mailbox_user_id, classification, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_mailbox_messages_sender
  ON mailbox_messages (mailbox_user_id, from_email);

-- ── Per-user blocklist: a full address or a bare domain, lowercase ──────────
CREATE TABLE IF NOT EXISTS mailbox_blocklist (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pattern     VARCHAR(320) NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, pattern)
);

-- ── Initial import of a mailbox (resumable, runs in the background) ──────────
CREATE TABLE IF NOT EXISTS mailbox_backfills (
  user_id      UUID         PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id    UUID         NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider     VARCHAR(20)  NOT NULL,
  status       VARCHAR(20)  NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'done', 'failed')),
  since        TIMESTAMPTZ  NOT NULL,
  page_cursor  TEXT,
  imported     INTEGER      NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ── Lead source 'email' for every tenant (crmtree-gold included: new tenants
-- copy their settings from it). The dictionary is a JSON array stored as text,
-- either of objects {value,label,group} or of plain strings.
DO $$
DECLARE
  setting  RECORD;
  sources  JSONB;
BEGIN
  FOR setting IN SELECT tenant_id, value FROM app_settings WHERE key = 'crm_lead_sources' LOOP
    BEGIN
      sources := setting.value::jsonb;
    EXCEPTION WHEN OTHERS THEN
      CONTINUE;
    END;
    IF jsonb_typeof(sources) <> 'array' THEN CONTINUE; END IF;
    -- An empty list means "use the built-in defaults" (GET /api/crm/leads/sources); leave it empty.
    IF jsonb_array_length(sources) = 0 THEN CONTINUE; END IF;
    IF sources @> '[{"value":"email"}]'::jsonb OR sources @> '["email"]'::jsonb THEN CONTINUE; END IF;

    IF jsonb_typeof(sources -> 0) = 'string' THEN
      sources := sources || '["email"]'::jsonb;
    ELSE
      sources := sources || '[{"value":"email","label":"E-mail","group":null}]'::jsonb;
    END IF;

    UPDATE app_settings SET value = sources::text, updated_at = now()
     WHERE tenant_id = setting.tenant_id AND key = 'crm_lead_sources';
  END LOOP;
END $$;
