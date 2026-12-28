-- Corrections to 0361 and 0362.

-- 1. A client's unread reply in a known thread added no entry; updated_at of the
--    thread's entry is then the time of the reply. Replies already read cannot be
--    restored: opening a thread overwrites their dates.
UPDATE crm_leads l
   SET last_activity_at = reply.replied_at
  FROM (SELECT lead_id, MAX(updated_at) AS replied_at
          FROM crm_lead_activities
         WHERE type = 'email' AND is_read = false
         GROUP BY lead_id) reply
 WHERE reply.lead_id = l.id
   AND (l.last_activity_at IS NULL OR l.last_activity_at < reply.replied_at);

-- 2. Deleting the newest activity moves the date back to the one before it.
CREATE OR REPLACE FUNCTION crm_leads_restore_last_activity() RETURNS trigger AS $$
BEGIN
  UPDATE crm_leads
     SET last_activity_at = (SELECT MAX(created_at)
                               FROM crm_lead_activities
                              WHERE lead_id = OLD.lead_id AND type <> 'marketing_email' AND counts_as_activity)
   WHERE id = OLD.lead_id AND last_activity_at = OLD.created_at;
  RETURN OLD;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_crm_lead_activities_restore_last_activity ON crm_lead_activities;
CREATE TRIGGER trg_crm_lead_activities_restore_last_activity
  AFTER DELETE ON crm_lead_activities
  FOR EACH ROW EXECUTE FUNCTION crm_leads_restore_last_activity();

-- 3. Finished calls that still wait for the call analysis (processDueAnalyses).
CREATE INDEX IF NOT EXISTS idx_pbx_call_log_analysis_queue
  ON pbx_call_log (transcript_next_try_at)
  WHERE transcript_status <> 'pending' AND analysis_sent_at IS NULL AND transcript_next_try_at IS NOT NULL;
