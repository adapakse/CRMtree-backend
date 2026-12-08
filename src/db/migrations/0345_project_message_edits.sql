-- 0345_project_message_edits.sql
-- The author of a chat message may correct it or take it back (requested by
-- a customer, 2026-11-27).
--
-- * edited_at  — when the body was last changed; the chat shows "edited".
-- * deleted_at — the message was taken back. The row stays so the thread
--   keeps its order and the read markers stay valid; the API returns it
--   without its body, and it no longer counts as unread for anyone.

ALTER TABLE project_messages ADD COLUMN IF NOT EXISTS edited_at  TIMESTAMPTZ;
ALTER TABLE project_messages ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
