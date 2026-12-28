-- Transcripts of softphone calls, saved by the backend (pbxTranscriptService)
-- instead of being pasted into a note by the salesperson's browser.
--
-- transcript_status:
--   none        = not applicable (unanswered call, or a call from before this change)
--   pending     = waiting for the phone exchange
--   ready       = saved in transcript_text
--   too_short   = the exchange does not transcribe calls this short
--   unavailable = the exchange returned no transcript in time

ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS pbx_call_id            VARCHAR(120);
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS transcript_status      VARCHAR(20) NOT NULL DEFAULT 'none';
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS transcript_text        TEXT;
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS transcript_attempts    INTEGER     NOT NULL DEFAULT 0;
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS transcript_next_try_at TIMESTAMPTZ;
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS transcript_error       VARCHAR(40);
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS note                   TEXT;
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS lead_activity_id       INTEGER;
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS partner_activity_id    INTEGER;
ALTER TABLE pbx_call_log ADD COLUMN IF NOT EXISTS analysis_sent_at       TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pbx_call_log_transcript_queue
  ON pbx_call_log (transcript_next_try_at) WHERE transcript_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_pbx_call_log_lead
  ON pbx_call_log (tenant_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pbx_call_log_partner
  ON pbx_call_log (tenant_id, partner_id) WHERE partner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pbx_call_log_lead_activity
  ON pbx_call_log (lead_activity_id) WHERE lead_activity_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pbx_call_log_partner_activity
  ON pbx_call_log (partner_activity_id) WHERE partner_activity_id IS NOT NULL;
