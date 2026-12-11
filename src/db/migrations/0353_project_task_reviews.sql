-- 0353_project_task_reviews.sql
-- Two-stage completion of project tasks (requested by a customer, 2026-11-27):
-- the assignee hands the finished work over for review, and the project
-- manager either accepts it (the task becomes done) or returns it with a
-- mandatory comment (the task goes back to work).
--
-- * project_task_statuses.is_review marks the status a task waits in for the
--   manager's decision. Statuses stay the company's own dictionary, so the
--   flag — not a name — says which one it is.
-- * project_task_reviews keeps every decision; the returns are counted in the
--   performance ranking.
-- * project_messages.kind marks a chat message the system wrote for a
--   decision (the comment of a return), so the chat can label it.

ALTER TABLE project_task_statuses ADD COLUMN IF NOT EXISTS is_review BOOLEAN NOT NULL DEFAULT FALSE;

-- The seeded "in review" status of existing companies, under each of the
-- names it was seeded with (src/i18n/projectDefaults/<lang>.json).
UPDATE project_task_statuses
SET is_review = TRUE
WHERE category = 'in_progress'
  AND name IN ('Do weryfikacji', 'In review', 'Zur Prüfung', 'Da verificare', 'En revisión',
               'À vérifier', 'De verificat', 'На проверке', 'V pregledu', 'Na provjeri');

CREATE TABLE IF NOT EXISTS project_task_reviews (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id   UUID        NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id      UUID        NOT NULL REFERENCES project_tasks(id) ON DELETE CASCADE,
  reviewer_id  UUID        REFERENCES users(id) ON DELETE SET NULL,
  decision     VARCHAR(10) NOT NULL CHECK (decision IN ('accepted', 'returned')),
  comment      TEXT        CHECK (comment IS NULL OR length(comment) <= 4000),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (decision <> 'returned' OR length(btrim(coalesce(comment, ''))) > 0)
);

CREATE INDEX IF NOT EXISTS idx_project_task_reviews_task ON project_task_reviews(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_task_reviews_project ON project_task_reviews(project_id, created_at);

ALTER TABLE project_messages ADD COLUMN IF NOT EXISTS kind VARCHAR(30);
