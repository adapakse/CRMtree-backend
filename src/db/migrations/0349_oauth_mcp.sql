-- 0349_oauth_mcp.sql
-- OAuth 2.1 for the MCP endpoint (/api/mcp): AI assistants (Claude, ChatGPT)
-- connect on behalf of a user. Rules: services/oauth/oauthService.js.
-- Kept apart from refresh_tokens on purpose: POST /auth/refresh turns those
-- into full web sessions, and an AI connection must never become one.

-- A client registered dynamically (random client_id) or described by a
-- Client ID Metadata Document (client_id is the document's https URL).
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id           TEXT PRIMARY KEY,
  client_name         TEXT NOT NULL,
  redirect_uris       TEXT[] NOT NULL,
  client_secret_hash  TEXT,
  registration_type   TEXT NOT NULL CHECK (registration_type IN ('dynamic', 'metadata_document')),
  metadata_fetched_at TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per approved connection of a user with a client ("connected app").
-- Revoking it ends the connection at once: every access token names its grant.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id    TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  scope        TEXT NOT NULL,
  resource     TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_user ON oauth_grants (user_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
  code_hash      TEXT PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope          TEXT NOT NULL,
  resource       TEXT NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  used_at        TIMESTAMPTZ
);

-- Rotated on every use; presenting a used one again revokes the whole grant.
CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id   UUID NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_grant ON oauth_refresh_tokens (grant_id);
