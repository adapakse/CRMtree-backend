'use strict';
// services/projectPerformanceService.js
//
// The team ranking of the Projects module (requested by a customer,
// 2026-11-27): per person, for a period —
//
//   completed        tasks assigned to the person that reached a "done" status
//                    in the period (project_tasks.completed_at). By default
//                    only the project manager can move a task there, so this
//                    is "closed and accepted".
//   on_time_percent  the share of those, among the ones that had a deadline,
//                    finished no later than it. The deadline is the due date
//                    with the task's hour — the end of the day without one —
//                    in Europe/Warsaw. null when none of them had a deadline.
//                    A due date that had already passed when the task was
//                    created is no deadline here (nobody could have met it).
//   overdue          the person's unfinished tasks whose deadline has passed
//                    and falls no later than the end of the period. It is the
//                    state now, not a history: a task finished late leaves it.
//   returns          how many times the project manager returned a task
//                    assigned to the person for revision in the period.
//
// Scope: the open and closed projects the asking person is a member of; the
// tenant admin sees every project. Everyone in scope sees every row with the
// names — the customer wants the ranking visible to the whole team. External
// accounts neither see the ranking nor appear in it.
//
// Around the ranking the same answer carries the picture of the period
// (the dashboard the customer was shown as a proposal):
//
//   summary        tasks finished on time / late (with the average delay),
//                  due dates moved (how many with a reason), tasks overdue now,
//                  open tasks and how many of them are at risk — and the
//                  first three again for the period of the same length just
//                  before, so the screen can say "6 more than before".
//   weeks          the last five weeks up to the end of the period: tasks
//                  finished on time and late in each.
//   project_rows   per project: progress (done / all tasks), punctuality in
//                  the period, moved due dates, overdue tasks, delay.
//   deadline_moves the latest moved due dates: who, from when to when, why.
//
// A task with several assignees counts for each of them in the ranking but
// once in the summary. A due date "moved" is a change of a due date that
// already existed — setting the first one is not a move.
//
// This is deliberately apart from projectDeadlineService: "overdue" there is
// counted by date only (a decision of 2026-11-25) and that rule is unchanged.

const db = require('../config/database');
const projectConfigService = require('./projectConfigService');
const projectDeadlineService = require('./projectDeadlineService');
const { httpError } = require('../utils/httpError');

const TIME_ZONE = 'Europe/Warsaw';
const END_OF_DAY = '23:59:59';
const TREND_WEEKS = 5;
const DEADLINE_MOVES_LIMIT = 20;
const DAY_MS = 86400000;

// The moment a task is due, as a timestamptz.
const DUE_MOMENT_SQL = `((t.end_date + COALESCE(t.end_time, TIME '${END_OF_DAY}')) AT TIME ZONE '${TIME_ZONE}')`;
// A task whose due date had already passed when it was created was late from
// its first second — nobody could have met it. Here it counts as a task
// without a deadline: it lowers nobody's punctuality and is not "overdue".
const DEADLINE_SQL = `(CASE WHEN t.end_date IS NULL OR ${DUE_MOMENT_SQL} < t.created_at THEN NULL ELSE ${DUE_MOMENT_SQL} END)`;

// The projects the ranking may draw from, by name — also the choices of its
// project filter.
async function listScopeProjects({ tenantId, user }) {
  const { rows } = user.is_admin
    ? await db.query('SELECT id, key, name FROM projects WHERE tenant_id = $1 ORDER BY name', [tenantId])
    : await db.query(
      `SELECT p.id, p.key, p.name FROM projects p
       JOIN project_members m ON m.project_id = p.id AND m.user_id = $2
       WHERE p.tenant_id = $1 ORDER BY p.name`,
      [tenantId, user.id],
    );
  return rows;
}

const PERIOD_SQL = `
  SELECT ($2::date)::timestamp AT TIME ZONE '${TIME_ZONE}' AS starts_at,
         ($3::date + 1)::timestamp AT TIME ZONE '${TIME_ZONE}' AS ends_at`;

// Changes of a due date that already existed, in the projects and the period.
const MOVES_SQL = `
  SELECT log.id, log.created_at, log.user_name,
         (log.metadata->>'task_id')::uuid AS task_id,
         (log.before_state->>'end_date')::date AS previous_end_date,
         (log.after_state->>'end_date')::date AS new_end_date,
         NULLIF(btrim(log.metadata->>'end_date_change_reason'), '') AS reason
  FROM audit_logs log CROSS JOIN period
  WHERE log.tenant_id = $4 AND log.action = 'project_task_updated'
    AND log.metadata->>'project_id' = ANY($1::text[])
    AND log.after_state ? 'end_date' AND log.before_state->>'end_date' IS NOT NULL
    AND log.created_at >= period.starts_at AND log.created_at < period.ends_at`;

const isoDay = (date) => date.toISOString().slice(0, 10);

// The period of the same length that ends the day before `from`.
function previousPeriod(from, to) {
  const start = Date.parse(`${from}T00:00:00Z`);
  const length = Date.parse(`${to}T00:00:00Z`) - start + DAY_MS;
  return { from: isoDay(new Date(start - length)), to: isoDay(new Date(start - DAY_MS)) };
}

// What happened in a period: finished on time and late, due dates moved.
async function loadPeriodNumbers({ tenantId, projectIds, from, to }) {
  const { rows: [numbers] } = await db.query(
    `WITH period AS (${PERIOD_SQL}),
     finished AS (
       SELECT t.completed_at, ${DEADLINE_SQL} AS deadline
       FROM project_tasks t
       JOIN project_task_statuses s ON s.id = t.status_id AND s.category = 'done'
       CROSS JOIN period
       WHERE t.project_id = ANY($1::uuid[])
         AND t.completed_at >= period.starts_at AND t.completed_at < period.ends_at
     ),
     moves AS (${MOVES_SQL})
     SELECT (SELECT COUNT(*)::int FROM finished) AS completed,
            (SELECT COUNT(*)::int FROM finished WHERE deadline IS NULL OR completed_at <= deadline) AS completed_on_time,
            (SELECT COUNT(*)::int FROM finished WHERE completed_at > deadline) AS completed_late,
            (SELECT ROUND(AVG(EXTRACT(EPOCH FROM completed_at - deadline) / 86400)::numeric, 1)::float
               FROM finished WHERE completed_at > deadline) AS average_days_late,
            (SELECT COUNT(*)::int FROM moves) AS moved,
            (SELECT COUNT(*)::int FROM moves WHERE reason IS NOT NULL) AS moved_with_reason`,
    [projectIds, from, to, tenantId],
  );
  return numbers;
}

// The state right now: what is overdue (due no later than the end of the
// period), what is open and what of it is due within the at-risk threshold.
async function loadCurrentNumbers({ tenantId, projectIds, to }) {
  const atRiskDays = await projectConfigService.getAtRiskThresholdDays(tenantId);
  const { rows: [numbers] } = await db.query(
    `WITH open_tasks AS (
       SELECT ${DEADLINE_SQL} AS deadline
       FROM project_tasks t
       JOIN project_task_statuses s ON s.id = t.status_id AND s.category <> 'done'
       WHERE t.project_id = ANY($1::uuid[])
     )
     SELECT COUNT(*)::int AS open,
            COUNT(*) FILTER (WHERE deadline < now()
              AND deadline < ($2::date + 1)::timestamp AT TIME ZONE '${TIME_ZONE}')::int AS overdue,
            COALESCE(CEIL(SUM(EXTRACT(EPOCH FROM now() - deadline) / 86400) FILTER (WHERE deadline < now()
              AND deadline < ($2::date + 1)::timestamp AT TIME ZONE '${TIME_ZONE}')), 0)::int AS overdue_days,
            COUNT(*) FILTER (WHERE deadline >= now() AND deadline < now() + make_interval(days => $3))::int AS at_risk
     FROM open_tasks`,
    [projectIds, to, atRiskDays],
  );
  return { ...numbers, at_risk_threshold_days: atRiskDays };
}

// Tasks finished on time and late in each of the last weeks (Monday to
// Sunday) up to the one the period ends in — or the current one when the
// period reaches into the future; a week with nothing is still there.
async function loadWeeklyTrend({ projectIds, to }) {
  const { rows } = await db.query(
    `WITH last_day AS (
       SELECT LEAST($2::date, (now() AT TIME ZONE '${TIME_ZONE}')::date) AS day
     ),
     weeks AS (
       SELECT generate_series(date_trunc('week', last_day.day) - make_interval(weeks => ${TREND_WEEKS - 1}),
                              date_trunc('week', last_day.day), interval '1 week')::date AS week_start
       FROM last_day
     ),
     finished AS (
       SELECT date_trunc('week', t.completed_at AT TIME ZONE '${TIME_ZONE}')::date AS week_start,
              COALESCE(t.completed_at > ${DEADLINE_SQL}, FALSE) AS is_late
       FROM project_tasks t
       JOIN project_task_statuses s ON s.id = t.status_id AND s.category = 'done'
       WHERE t.project_id = ANY($1::uuid[]) AND t.completed_at IS NOT NULL
     )
     SELECT to_char(weeks.week_start, 'YYYY-MM-DD') AS week_start,
            to_char(weeks.week_start + 6, 'YYYY-MM-DD') AS week_end,
            COUNT(finished.*) FILTER (WHERE NOT finished.is_late)::int AS on_time,
            COUNT(finished.*) FILTER (WHERE finished.is_late)::int AS late
     FROM weeks LEFT JOIN finished ON finished.week_start = weeks.week_start
     GROUP BY weeks.week_start ORDER BY weeks.week_start`,
    [projectIds, to],
  );
  return rows;
}

async function loadProjectRows({ tenantId, projectIds, from, to }) {
  const [{ rows }, delays] = await Promise.all([
    db.query(
      `WITH period AS (${PERIOD_SQL}),
       moves AS (${MOVES_SQL}),
       tasks AS (
         SELECT t.id, t.project_id, t.completed_at, s.category,
                ${DEADLINE_SQL} AS deadline
         FROM project_tasks t JOIN project_task_statuses s ON s.id = t.status_id
         WHERE t.project_id = ANY($1::uuid[])
       )
       SELECT p.id, p.key, p.name,
              (SELECT string_agg(u.display_name, ', ' ORDER BY u.display_name)
                 FROM project_members m JOIN users u ON u.id = m.user_id
                 WHERE m.project_id = p.id AND m.role = 'pm') AS pm_names,
              COUNT(tasks.id)::int AS task_count,
              COUNT(tasks.id) FILTER (WHERE tasks.category = 'done')::int AS done_count,
              COUNT(tasks.id) FILTER (WHERE tasks.category = 'done' AND tasks.deadline IS NOT NULL
                AND tasks.completed_at >= period.starts_at AND tasks.completed_at < period.ends_at)::int AS finished_with_deadline,
              COUNT(tasks.id) FILTER (WHERE tasks.category = 'done' AND tasks.deadline IS NOT NULL
                AND tasks.completed_at >= period.starts_at AND tasks.completed_at < period.ends_at
                AND tasks.completed_at <= tasks.deadline)::int AS finished_on_time,
              COUNT(tasks.id) FILTER (WHERE tasks.category <> 'done' AND tasks.deadline < now()
                AND tasks.deadline < period.ends_at)::int AS overdue,
              (SELECT COUNT(*)::int FROM moves JOIN project_tasks moved_task ON moved_task.id = moves.task_id
                 WHERE moved_task.project_id = p.id) AS moved
       FROM projects p CROSS JOIN period
       LEFT JOIN tasks ON tasks.project_id = p.id
       WHERE p.id = ANY($1::uuid[])
       GROUP BY p.id, period.starts_at, period.ends_at
       ORDER BY p.name`,
      [projectIds, from, to, tenantId],
    ),
    projectDeadlineService.loadProjectDelays(projectIds),
  ]);
  return rows.map(({ task_count: taskCount, done_count: doneCount, finished_with_deadline: withDeadline,
    finished_on_time: onTime, ...row }) => ({
    ...row,
    progress_percent: taskCount ? Math.round((doneCount / taskCount) * 100) : 0,
    on_time_percent: withDeadline ? Math.round((onTime / withDeadline) * 100) : null,
    is_delayed: delays.get(row.id)?.is_delayed === true,
  }));
}

async function loadDeadlineMoves({ tenantId, projectIds, from, to }) {
  const { rows } = await db.query(
    `WITH period AS (${PERIOD_SQL}),
     moves AS (${MOVES_SQL})
     SELECT moves.id, moves.created_at, moves.user_name, moves.reason,
            to_char(moves.previous_end_date, 'YYYY-MM-DD') AS previous_end_date,
            to_char(moves.new_end_date, 'YYYY-MM-DD') AS new_end_date,
            (moves.new_end_date - moves.previous_end_date) AS days_moved,
            t.id AS task_id, t.task_number, t.name AS task_name, p.id AS project_id, p.key AS project_key
     FROM moves
     JOIN project_tasks t ON t.id = moves.task_id
     JOIN projects p ON p.id = t.project_id
     ORDER BY moves.created_at DESC
     LIMIT ${DEADLINE_MOVES_LIMIT}`,
    [projectIds, from, to, tenantId],
  );
  return rows;
}

// Per person: due dates moved on their tasks in the period, and what they have open now.
async function loadPeopleExtras({ tenantId, projectIds, from, to }) {
  const { rows } = await db.query(
    `WITH period AS (${PERIOD_SQL}),
     moves AS (${MOVES_SQL}),
     moved AS (
       SELECT a.user_id, COUNT(*)::int AS moved
       FROM moves JOIN project_task_assignees a ON a.task_id = moves.task_id GROUP BY a.user_id
     ),
     open_tasks AS (
       SELECT a.user_id, COUNT(*)::int AS open
       FROM project_task_assignees a
       JOIN project_tasks t ON t.id = a.task_id AND t.project_id = ANY($1::uuid[])
       JOIN project_task_statuses s ON s.id = t.status_id AND s.category <> 'done'
       GROUP BY a.user_id
     )
     SELECT COALESCE(moved.user_id, open_tasks.user_id) AS user_id,
            COALESCE(moved.moved, 0) AS moved, COALESCE(open_tasks.open, 0) AS open
     FROM moved FULL JOIN open_tasks ON open_tasks.user_id = moved.user_id`,
    [projectIds, from, to, tenantId],
  );
  return new Map(rows.map((row) => [row.user_id, row]));
}

/**
 * The ranking for [from, to] (calendar days in Europe/Warsaw, both included),
 * optionally narrowed to one project. Rows come sorted by completed tasks,
 * then by punctuality; people with nothing to show in the period are left out.
 */
async function getRanking({ tenantId, user, from, to, projectId = null }) {
  if (user.is_external) throw httpError(403, 'The ranking is not available to external accounts', 'RANKING_FORBIDDEN');
  if (from > to) throw httpError(400, 'The period ends before it starts', 'RANKING_PERIOD_INVALID');
  const projects = await listScopeProjects({ tenantId, user });
  const projectIds = projects.map((project) => project.id).filter((id) => !projectId || id === projectId);
  if (!projectIds.length) {
    return { from, to, projects, people: [], summary: null, weeks: [], project_rows: [], deadline_moves: [] };
  }
  const scope = { tenantId, projectIds, from, to };
  const [periodNumbers, previousNumbers, currentNumbers, weeks, projectRows, deadlineMoves, peopleExtras] =
    await Promise.all([
      loadPeriodNumbers(scope),
      loadPeriodNumbers({ ...scope, ...previousPeriod(from, to) }),
      loadCurrentNumbers(scope),
      loadWeeklyTrend(scope),
      loadProjectRows(scope),
      loadDeadlineMoves(scope),
      loadPeopleExtras(scope),
    ]);

  const { rows } = await db.query(
    `WITH period AS (
       SELECT ($2::date)::timestamp AT TIME ZONE '${TIME_ZONE}' AS starts_at,
              ($3::date + 1)::timestamp AT TIME ZONE '${TIME_ZONE}' AS ends_at
     ),
     assigned AS (
       SELECT a.user_id, t.id, t.end_date, t.completed_at, s.category,
              ${DEADLINE_SQL} AS deadline
       FROM project_task_assignees a
       JOIN project_tasks t ON t.id = a.task_id AND t.project_id = ANY($1::uuid[])
       JOIN project_task_statuses s ON s.id = t.status_id
     ),
     task_numbers AS (
       SELECT assigned.user_id,
              COUNT(*) FILTER (WHERE category = 'done' AND completed_at >= period.starts_at
                                 AND completed_at < period.ends_at)::int AS completed,
              COUNT(*) FILTER (WHERE category = 'done' AND completed_at >= period.starts_at
                                 AND completed_at < period.ends_at AND deadline IS NOT NULL)::int AS completed_with_deadline,
              COUNT(*) FILTER (WHERE category = 'done' AND completed_at >= period.starts_at
                                 AND completed_at < period.ends_at AND deadline IS NOT NULL
                                 AND completed_at <= deadline)::int AS completed_on_time,
              COUNT(*) FILTER (WHERE category <> 'done' AND deadline < now()
                                 AND deadline < period.ends_at)::int AS overdue
       FROM assigned CROSS JOIN period
       GROUP BY assigned.user_id
     ),
     return_numbers AS (
       SELECT a.user_id, COUNT(*)::int AS returns
       FROM project_task_reviews review
       JOIN project_task_assignees a ON a.task_id = review.task_id
       CROSS JOIN period
       WHERE review.project_id = ANY($1::uuid[]) AND review.decision = 'returned'
         AND review.created_at >= period.starts_at AND review.created_at < period.ends_at
       GROUP BY a.user_id
     )
     SELECT u.id AS user_id, u.display_name,
            COALESCE(n.completed, 0) AS completed,
            COALESCE(n.completed_with_deadline, 0) AS completed_with_deadline,
            COALESCE(n.completed_on_time, 0) AS completed_on_time,
            COALESCE(n.overdue, 0) AS overdue,
            COALESCE(r.returns, 0) AS returns
     FROM users u
     LEFT JOIN task_numbers n ON n.user_id = u.id
     LEFT JOIN return_numbers r ON r.user_id = u.id
     WHERE u.tenant_id = $4 AND NOT u.is_external
       AND (n.user_id IS NOT NULL OR r.user_id IS NOT NULL)`,
    [projectIds, from, to, tenantId],
  );

  const people = rows
    .map(({ completed_with_deadline: withDeadline, completed_on_time: onTime, ...row }) => ({
      ...row,
      on_time_percent: withDeadline ? Math.round((onTime / withDeadline) * 100) : null,
      // How many tasks the percentage rests on — a handful makes it a matter of chance.
      on_time_sample: withDeadline,
      moved: peopleExtras.get(row.user_id)?.moved ?? 0,
      open: peopleExtras.get(row.user_id)?.open ?? 0,
    }))
    // Someone with nothing finished, overdue, returned, moved or open has no row.
    .filter((row) => row.completed + row.overdue + row.returns + row.moved + row.open > 0)
    .sort((a, b) => b.completed - a.completed
      || (b.on_time_percent ?? -1) - (a.on_time_percent ?? -1)
      || a.overdue - b.overdue
      || (a.display_name || '').localeCompare(b.display_name || ''));
  return {
    from,
    to,
    projects,
    people,
    summary: { ...periodNumbers, ...currentNumbers, previous: previousNumbers },
    weeks,
    project_rows: projectRows,
    deadline_moves: deadlineMoves,
  };
}

module.exports = { getRanking };
