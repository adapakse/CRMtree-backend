-- Date of the last activity on a lead: e-mail, note, call, meeting or task.
-- Campaign e-mails and entries the system adds on its own (counts_as_activity =
-- false) do not count, nor do edits of the lead's data.
-- A trigger keeps the date, so every current and future source of activities is
-- covered. One exception: a client's reply in a known e-mail thread updates the
-- existing entry instead of adding one — the mail processors set the date then.

ALTER TABLE crm_leads           ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;
ALTER TABLE crm_lead_activities ADD COLUMN IF NOT EXISTS counts_as_activity BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_crm_leads_tenant_last_activity ON crm_leads (tenant_id, last_activity_at);

-- Automatic entries saved so far: the end-of-Hold task (its title in the 10
-- languages of crmTexts.hold.taskTitle), the follow-up task from the call
-- analysis and the "contact the lead" task from a Google Ads form.
UPDATE crm_lead_activities a
   SET counts_as_activity = false
 WHERE a.counts_as_activity
   AND a.type = 'task'
   AND (   a.call_analysis_nip IS NOT NULL
        OR EXISTS (SELECT 1 FROM crm_leads l WHERE l.hold_task_id = a.id)
        OR a.title IN ('Wznów działania sprzedażowe — koniec Holda',
                      'Resume sales activities — hold ended',
                      'Vertriebsaktivitäten wieder aufnehmen — Zurückstellung beendet',
                      'Riprendi le attività di vendita — sospensione terminata',
                      'Reanudar las actividades de venta — fin de la espera',
                      'Reprendre les actions commerciales — fin de la mise en attente',
                      'Reluați activitățile de vânzare — așteptarea s-a încheiat',
                      'Возобновите продажи — пауза завершена',
                      'Nadaljujte prodajne aktivnosti — zadržanje končano',
                      'Nastavite prodajne aktivnosti — čekanje završeno')
        OR a.title IN ('Skontaktuj się z leadem z Google Ads',
                      'Nowe zgłoszenie z Google Ads — skontaktuj się',
                      'Contact the Google Ads lead',
                      'New Google Ads submission — get in touch',
                      'Google-Ads-Lead kontaktieren',
                      'Neue Google-Ads-Einsendung — Kontakt aufnehmen',
                      'Contatta il lead di Google Ads',
                      'Nuovo invio da Google Ads — contatta il cliente',
                      'Contactar con el lead de Google Ads',
                      'Nuevo envío de Google Ads — ponte en contacto',
                      'Contacter le lead Google Ads',
                      'Nouvel envoi Google Ads — prendre contact',
                      'Contactează lead-ul din Google Ads',
                      'Trimitere nouă din Google Ads — ia legătura',
                      'Свяжитесь с лидом из Google Ads',
                      'Новая заявка из Google Ads — свяжитесь с клиентом',
                      'Stopite v stik z leadom iz Google Ads',
                      'Nova oddaja iz Google Ads — stopite v stik',
                      'Kontaktirajte lead iz Google Ads',
                      'Nova prijava iz Google Ads — javite se'));

CREATE OR REPLACE FUNCTION crm_leads_touch_last_activity() RETURNS trigger AS $$
BEGIN
  IF NEW.type <> 'marketing_email' AND NEW.counts_as_activity THEN
    UPDATE crm_leads
       SET last_activity_at = GREATEST(last_activity_at, NEW.created_at)
     WHERE id = NEW.lead_id;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_crm_lead_activities_last_activity ON crm_lead_activities;
CREATE TRIGGER trg_crm_lead_activities_last_activity
  AFTER INSERT ON crm_lead_activities
  FOR EACH ROW EXECUTE FUNCTION crm_leads_touch_last_activity();

UPDATE crm_leads l
   SET last_activity_at = latest.created_at
  FROM (SELECT lead_id, MAX(created_at) AS created_at
          FROM crm_lead_activities
         WHERE type <> 'marketing_email' AND counts_as_activity
         GROUP BY lead_id) latest
 WHERE latest.lead_id = l.id
   AND (l.last_activity_at IS NULL OR l.last_activity_at < latest.created_at);
