-- 0346_project_message_versions.sql
-- What a chat message said before its author corrected it. The chat feeds
-- decisions (returns for revision, agreed dates), so a correction must not
-- erase what was written: the project manager and the tenant admin can see
-- the earlier wording next to the "edited" mark.

CREATE TABLE IF NOT EXISTS project_message_versions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  message_id  UUID        NOT NULL REFERENCES project_messages(id) ON DELETE CASCADE,
  body        TEXT        NOT NULL,
  written_at  TIMESTAMPTZ NOT NULL,              -- when this wording was written
  replaced_at TIMESTAMPTZ NOT NULL DEFAULT now() -- when the author changed it
);

CREATE INDEX IF NOT EXISTS idx_project_message_versions_message
  ON project_message_versions(message_id, replaced_at);
