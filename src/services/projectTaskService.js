'use strict';
// services/projectTaskService.js
//
// Tasks of a project.
//
// Who may do what (actor = { user, membership, canManage }):
//   - PM / tenant admin (canManage): everything, any status change.
//   - internal / external participant: content of tasks they are assigned to,
//     and only with access_level "full"; status changes on those tasks as
//     far as the tenant's transition matrix allows for their role.
//   - controller: never edits content; changes status on any task as far as
//     the transition matrix allows.
//   - external participant additionally sees only tasks assigned to them.
// Task structure (parent, assignees) is always the PM's.
//
// Tasks are never deleted. History is kept in audit_logs, keyed by
// metadata.task_id.
//
// Deadlines: every task carries computed deadline fields (rules in
// projectDeadlineService). Two facts behind them are stored here:
// original_end_date — the first end date the task ever had, never overwritten
// — and completed_at, set while the task is in a "done" status.

const { randomUUID } = require('crypto');

const db = require('../config/database');
const logger = require('../utils/logger');
const emailUtil = require('../utils/email');
const pushService = require('./pushService');
const { resolveLocale } = require('../config/locales');
const projectService = require('./projectService');
const projectConfigService = require('./projectConfigService');
const projectDeadlineService = require('./projectDeadlineService');
const { httpError } = require('../utils/httpError');

const CONTENT_FIELDS   = [
  'name', 'description', 'type_id', 'priority_id', 'start_date', 'end_date', 'end_time', 'custom_values',
  'reminder_type', 'reminder_at',
];
// The hour of a task is optional. Without it relative reminders are sent at
// the hour the task is shown at in the calendar.
const REMINDER_LOCAL_TIME = '09:00';
const REMINDER_TIME_ZONE  = projectDeadlineService.TIME_ZONE;
const STRUCTURE_FIELDS = ['parent_task_id', 'assignee_ids'];
const PARTICIPANT_ROLES = ['internal_participant', 'external_participant'];

const MAX_TEXT_VALUE_LENGTH = 5000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const HISTORY_LIMIT = 200;

// `today` and `onlyAssignedTo` are query placeholders — see taskDeadlineColumns.
const taskSelect = (deadlinePlaceholders) => `
  SELECT t.id, t.project_id, t.task_number, t.name, t.description,
         t.type_id, t.status_id, t.priority_id, t.start_date, t.end_date,
         to_char(t.end_time, 'HH24:MI') AS end_time,
         t.parent_task_id, t.custom_values, t.created_by, t.created_at, t.updated_at,
         t.reminder_type, t.reminder_at,
         s.category AS status_category, s.is_review AS is_in_review,
         (SELECT COUNT(*)::int FROM project_task_reviews review
           WHERE review.task_id = t.id AND review.decision = 'returned') AS return_count,
         ${projectDeadlineService.taskDeadlineColumns(deadlinePlaceholders)},
         COALESCE((
           SELECT json_agg(json_build_object('user_id', u.id, 'display_name', u.display_name)
                           ORDER BY u.last_name, u.first_name)
           FROM project_task_assignees a
           JOIN users u ON u.id = a.user_id
           WHERE a.task_id = t.id
         ), '[]'::json) AS assignees
  FROM project_tasks t
  JOIN project_task_statuses s ON s.id = t.status_id`;

function seesOnlyAssignedTasks(actor) {
  return !actor.canManage && actor.membership?.role === 'external_participant';
}

// The user whose assignments limit what the actor may learn about subtasks.
function subtaskViewerId(actor) {
  return seesOnlyAssignedTasks(actor) ? actor.user.id : null;
}

function isAssignedTo(task, userId) {
  return task.assignees.some((assignee) => assignee.user_id === userId);
}

function canEditContent(task, actor) {
  if (actor.canManage) return true;
  return PARTICIPANT_ROLES.includes(actor.membership?.role)
    && actor.membership.access_level === 'full'
    && isAssignedTo(task, actor.user.id);
}

function mayUseTransitionMatrix(task, actor) {
  if (actor.membership?.role === 'controller') return true;
  return canEditContent(task, actor);
}

async function listAllowedStatusIds(tenantId, task, actor) {
  if (actor.canManage) {
    const { rows } = await db.query(
      'SELECT id FROM project_task_statuses WHERE tenant_id = $1 AND is_active AND id <> $2',
      [tenantId, task.status_id],
    );
    return rows.map((row) => row.id);
  }
  if (!mayUseTransitionMatrix(task, actor)) return [];
  const { rows } = await db.query(
    `SELECT tr.to_status_id
     FROM project_status_transitions tr
     JOIN project_task_statuses s ON s.id = tr.to_status_id AND s.is_active
     WHERE tr.tenant_id = $1 AND tr.role = $2 AND tr.from_status_id = $3`,
    [tenantId, actor.membership.role, task.status_id],
  );
  return rows.map((row) => row.to_status_id);
}

// Every task of the project the actor may see, unpaged — the tree of the
// project view is built from it. The filterable, paged lists are in
// projectTaskListService.
async function listTasks({ projectId, actor, onlyMine }) {
  const params = [projectId, projectDeadlineService.todayInWarsaw(), subtaskViewerId(actor)];
  let assignedCondition = '';
  if (onlyMine || seesOnlyAssignedTasks(actor)) {
    params.push(actor.user.id);
    assignedCondition = `AND EXISTS (SELECT 1 FROM project_task_assignees mine
                                     WHERE mine.task_id = t.id AND mine.user_id = $4)`;
  }
  const { rows } = await db.query(
    `${taskSelect({ today: '$2', onlyAssignedTo: '$3' })}
     WHERE t.project_id = $1 ${assignedCondition} ORDER BY t.task_number`,
    params,
  );
  return rows;
}

// Returns null when the task does not exist in the project or the actor may not see it.
async function findVisibleTask({ projectId, taskId, actor }) {
  const { rows: [task] } = await db.query(
    `${taskSelect({ today: '$3', onlyAssignedTo: '$4' })} WHERE t.id = $1 AND t.project_id = $2`,
    [taskId, projectId, projectDeadlineService.todayInWarsaw(), subtaskViewerId(actor)],
  );
  if (!task) return null;
  if (seesOnlyAssignedTasks(actor) && !isAssignedTo(task, actor.user.id)) return null;
  return task;
}

async function getTask({ tenantId, project, taskId, actor }) {
  const task = await findVisibleTask({ projectId: project.id, taskId, actor });
  if (!task) return null;
  const isOpen = project.status === 'open';
  const { rows: [lastReturn] } = await db.query(
    `SELECT review.comment, review.created_at, u.display_name AS reviewer_name
     FROM project_task_reviews review
     LEFT JOIN users u ON u.id = review.reviewer_id
     WHERE review.task_id = $1 AND review.decision = 'returned'
     ORDER BY review.created_at DESC LIMIT 1`,
    [task.id],
  );
  return {
    ...task,
    // What the manager wrote the last time the task came back for revision.
    last_return: lastReturn || null,
    permissions: {
      can_edit_content:   isOpen && canEditContent(task, actor),
      can_edit_structure: isOpen && actor.canManage,
      allowed_status_ids: isOpen ? await listAllowedStatusIds(tenantId, task, actor) : [],
      // Accepting or returning a task that waits for review is the PM's.
      can_review:         isOpen && actor.canManage && task.is_in_review === true,
    },
  };
}

// The status a reviewed task moves to: the first active "done" status when
// accepted; when returned — the first active status of work in progress that
// is not the review status itself (a company without one falls back to "to do").
async function findStatusAfterReview(tenantId, decision) {
  const { rows } = await db.query(
    `SELECT id, category, is_review FROM project_task_statuses
     WHERE tenant_id = $1 AND is_active ORDER BY sort_order, name`,
    [tenantId],
  );
  const pick = (test) => rows.find(test)?.id || null;
  if (decision === 'accept') return pick((status) => status.category === 'done');
  return pick((status) => status.category === 'in_progress' && !status.is_review)
    || pick((status) => status.category === 'todo');
}

/**
 * The PM's decision on a task that waits for review. Accepting moves it to
 * the final status (completed_at records the moment); returning needs a
 * comment, moves it back to work and writes the comment into the task's chat,
 * so the assignees are notified through the chat's own channels.
 */
async function reviewTask({ tenantId, project, taskId, actor, decision, comment }) {
  const task = await findVisibleTask({ projectId: project.id, taskId, actor });
  if (!task) throw httpError(404, 'Nie znaleziono zadania', 'TASK_NOT_FOUND');
  if (!actor.canManage) throw httpError(403, 'Only the project manager reviews tasks', 'TASK_REVIEW_PM_ONLY');
  if (!task.is_in_review) throw httpError(409, 'The task is not waiting for review', 'TASK_NOT_IN_REVIEW');
  const reason = (comment || '').trim();
  if (decision === 'return' && !reason) {
    throw httpError(400, 'Returning a task needs a comment', 'TASK_RETURN_COMMENT_REQUIRED');
  }
  const nextStatusId = await findStatusAfterReview(tenantId, decision);
  if (!nextStatusId) throw httpError(409, 'Brak skonfigurowanych statusów zadań', 'TASK_NO_STATUSES');

  await db.transaction(async (client) => {
    // The status condition makes two decisions sent at once end as one: the
    // second finds the task already moved and changes nothing.
    const { rowCount } = await client.query(
      'UPDATE project_tasks SET status_id = $1, updated_at = now() WHERE id = $2 AND status_id = $3',
      [nextStatusId, task.id, task.status_id],
    );
    if (!rowCount) throw httpError(409, 'The task is not waiting for review', 'TASK_NOT_IN_REVIEW');
    await syncCompletedAt(client, task.id);
    await client.query(
      `INSERT INTO project_task_reviews (tenant_id, project_id, task_id, reviewer_id, decision, comment)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tenantId, project.id, task.id, actor.user.id, decision === 'accept' ? 'accepted' : 'returned', reason || null],
    );
  });
  return {
    task,
    before: { status_id: task.status_id },
    after:  { status_id: nextStatusId },
    comment: reason || null,
  };
}

async function assertActiveDictionaryItem(table, tenantId, id, label) {
  if (!id) return;
  const { rows } = await db.query(
    `SELECT 1 FROM ${table} WHERE id = $1 AND tenant_id = $2 AND is_active`, [id, tenantId],
  );
  if (!rows.length) throw httpError(400, `Nieznana lub nieaktywna pozycja słownika: ${label}`, 'TASK_DICTIONARY_ITEM_INVALID');
}

async function assertAssigneesAreMembers(projectId, assigneeIds) {
  if (!assigneeIds.length) return;
  const { rows } = await db.query(
    'SELECT user_id FROM project_members WHERE project_id = $1 AND user_id = ANY($2::uuid[])',
    [projectId, assigneeIds],
  );
  if (rows.length !== new Set(assigneeIds).size) {
    throw httpError(400, 'Zadanie można przypisać tylko członkom projektu', 'TASK_ASSIGNEES_NOT_MEMBERS');
  }
}

async function assertValidParent({ projectId, taskId, parentTaskId }) {
  if (!parentTaskId) return;
  if (parentTaskId === taskId) throw httpError(400, 'Zadanie nie może być własnym zadaniem nadrzędnym', 'TASK_PARENT_SELF');
  const { rows: ancestors } = await db.query(
    `WITH RECURSIVE chain AS (
       SELECT id, parent_task_id, project_id FROM project_tasks WHERE id = $1
       UNION
       SELECT p.id, p.parent_task_id, p.project_id
       FROM project_tasks p JOIN chain c ON p.id = c.parent_task_id
     )
     SELECT id, project_id FROM chain`,
    [parentTaskId],
  );
  const parent = ancestors.find((row) => row.id === parentTaskId);
  if (!parent || parent.project_id !== projectId) {
    throw httpError(400, 'Zadanie nadrzędne musi należeć do tego samego projektu', 'TASK_PARENT_OTHER_PROJECT');
  }
  if (taskId && ancestors.some((row) => row.id === taskId)) {
    throw httpError(400, 'Zadanie nadrzędne nie może być podzadaniem tego zadania', 'TASK_PARENT_IS_SUBTASK');
  }
}

function isEmptyValue(value) {
  return value === null || value === undefined || value === '';
}

function cleanCustomValue(field, value) {
  const invalid = () => httpError(400, `Nieprawidłowa wartość pola „${field.name}”`, 'TASK_FIELD_INVALID', { name: field.name });
  switch (field.field_type) {
    case 'text':
      if (typeof value !== 'string' || value.length > MAX_TEXT_VALUE_LENGTH) throw invalid();
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
      return value;
    case 'list':
      if (!field.options.includes(value)) throw invalid();
      return value;
    case 'date':
      if (typeof value !== 'string' || !ISO_DATE_RE.test(value) || Number.isNaN(Date.parse(value))) throw invalid();
      return value;
    case 'money':
      if (!value || typeof value.amount !== 'number' || !Number.isFinite(value.amount)
          || !CURRENCY_RE.test(value.currency || '')) throw invalid();
      return { amount: value.amount, currency: value.currency };
    default:
      throw invalid();
  }
}

// `submitted` holds values for the project's current fields only; values of
// fields since removed from the project stay in `existing` untouched.
function mergeCustomValues(projectFields, existing, submitted) {
  if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) {
    throw httpError(400, 'custom_values musi być obiektem');
  }
  const fieldById = new Map(projectFields.map((field) => [field.field_definition_id, field]));
  const merged = { ...existing };
  for (const [fieldId, value] of Object.entries(submitted)) {
    const field = fieldById.get(fieldId);
    if (!field) throw httpError(400, 'Pole nie jest dodane do tego projektu');
    if (isEmptyValue(value)) delete merged[fieldId];
    else merged[fieldId] = cleanCustomValue(field, value);
  }
  const missing = projectFields.find(
    (field) => field.is_required && isEmptyValue(merged[field.field_definition_id]),
  );
  if (missing) throw httpError(400, `Pole „${missing.name}” jest wymagane`, 'TASK_FIELD_REQUIRED', { name: missing.name });
  return merged;
}

function assertDateOrder(startDate, endDate) {
  if (startDate && endDate && endDate < startDate) {
    throw httpError(400, 'Data zakończenia nie może być wcześniejsza niż data początku', 'END_DATE_BEFORE_START');
  }
}

function assertTimeHasDate(endDate, endTime) {
  if (endTime && !endDate) throw httpError(400, 'The hour of a task needs a due date', 'TASK_TIME_NEEDS_DATE');
}

async function findDefaultStatusId(tenantId) {
  // A task can be the first thing a tenant does in the module, before anyone read the configuration.
  await projectConfigService.ensureDefaults(tenantId);
  const { rows: [status] } = await db.query(
    `SELECT id FROM project_task_statuses
     WHERE tenant_id = $1 AND is_active
     ORDER BY (category = 'todo') DESC, sort_order
     LIMIT 1`,
    [tenantId],
  );
  if (!status) throw httpError(409, 'Brak skonfigurowanych statusów zadań', 'TASK_NO_STATUSES');
  return status.id;
}

// Stores the reminder choice and derives when it fires. Re-arming
// (reminder_sent = false) happens on every call: the callers invoke this only
// when the reminder settings or the due date changed.
async function applyReminder(client, taskId, reminderType, customReminderAt) {
  if (reminderType === 'custom' && !customReminderAt) {
    throw httpError(400, 'Własne przypomnienie wymaga daty', 'TASK_REMINDER_NEEDS_DATE');
  }
  await client.query(
    `UPDATE project_tasks
     SET reminder_type = $2::text,
         reminder_sent = FALSE,
         reminder_at = CASE
           WHEN $2::text IS NULL THEN NULL
           WHEN $2::text = 'custom' THEN $3::timestamptz
           WHEN end_date IS NULL THEN NULL
           ELSE ((end_date + COALESCE(end_time, $4::time)) AT TIME ZONE $5::text)
                - make_interval(days => CASE $2::text WHEN '1d_before' THEN 1 WHEN '2d_before' THEN 2
                                                     WHEN '3d_before' THEN 3 ELSE 0 END)
         END
     WHERE id = $1`,
    [taskId, reminderType || null, customReminderAt || null, REMINDER_LOCAL_TIME, REMINDER_TIME_ZONE],
  );
}

// Keeps completed_at in step with the status: set when the task enters a
// "done" status (a move between two done statuses keeps the first moment),
// cleared when it leaves.
async function syncCompletedAt(client, taskId) {
  await client.query(
    `UPDATE project_tasks t
     SET completed_at = CASE WHEN s.category = 'done' THEN COALESCE(t.completed_at, now()) ELSE NULL END
     FROM project_task_statuses s
     WHERE s.id = t.status_id AND t.id = $1`,
    [taskId],
  );
}

async function replaceAssignees(client, tenantId, taskId, assigneeIds) {
  await client.query('DELETE FROM project_task_assignees WHERE task_id = $1', [taskId]);
  for (const userId of new Set(assigneeIds)) {
    await client.query(
      'INSERT INTO project_task_assignees (task_id, user_id, tenant_id) VALUES ($1, $2, $3)',
      [taskId, userId, tenantId],
    );
  }
}

// Writes tasks that have already been validated, in one go, and gives them the
// next numbers of their project in the given order. A task may bring its own
// `id`, so that another task of the same call can name it as its parent.
// `completedDate` is for work finished in the past: the given day, or null when
// the day is unknown. Left out, a task in a finished status is completed now.
async function insertTasks(client, { tenantId, projectId, creatorId, tasks }) {
  if (!tasks.length) return [];
  const { rows: [counter] } = await client.query(
    `UPDATE projects SET next_task_number = next_task_number + $2::int
     WHERE id = $1 RETURNING next_task_number - $2::int AS first_number`,
    [projectId, tasks.length],
  );
  const created = tasks.map((task, index) => ({
    id: task.id || randomUUID(),
    task_number: counter.first_number + index,
  }));
  const rows = tasks.map(({ statusId, customValues, completedDate, input }, index) => ({
    ...created[index],
    name: input.name,
    description: input.description || null,
    type_id: input.type_id || null,
    status_id: statusId,
    priority_id: input.priority_id || null,
    start_date: input.start_date || null,
    end_date: input.end_date || null,
    end_time: input.end_time || null,
    parent_task_id: input.parent_task_id || null,
    custom_values: customValues,
    is_past: completedDate !== undefined,
    completed_on: completedDate || null,
  }));
  await client.query(
    `INSERT INTO project_tasks
       (id, tenant_id, project_id, task_number, name, description, type_id, status_id, priority_id,
        start_date, end_date, original_end_date, parent_task_id, custom_values, created_by, end_time, completed_at)
     SELECT r.id, $1, $2, r.task_number, r.name, r.description, r.type_id, r.status_id, r.priority_id,
            r.start_date, r.end_date, r.end_date, r.parent_task_id, r.custom_values, $3, r.end_time,
            CASE WHEN s.category <> 'done' THEN NULL
                 WHEN r.is_past THEN (r.completed_on + time '12:00') AT TIME ZONE $5
                 ELSE now() END
     FROM jsonb_to_recordset($4::jsonb) AS r(
            id uuid, task_number int, name text, description text, type_id uuid, status_id uuid, priority_id uuid,
            start_date date, end_date date, end_time time, parent_task_id uuid, custom_values jsonb,
            is_past boolean, completed_on date)
     JOIN project_task_statuses s ON s.id = r.status_id`,
    [tenantId, projectId, creatorId, JSON.stringify(rows), projectDeadlineService.TIME_ZONE],
  );
  const assignees = tasks.flatMap((task, index) =>
    [...new Set(task.assigneeIds)].map((userId) => ({ task_id: created[index].id, user_id: userId })));
  if (assignees.length) {
    await client.query(
      `INSERT INTO project_task_assignees (task_id, user_id, tenant_id)
       SELECT r.task_id, r.user_id, $1 FROM jsonb_to_recordset($2::jsonb) AS r(task_id uuid, user_id uuid)`,
      [tenantId, JSON.stringify(assignees)],
    );
  }
  return created;
}

async function createTask({ tenantId, project, actor, input }) {
  if (!actor.canManage) throw httpError(403, 'Zadania zakłada PM projektu', 'TASK_CREATE_PM_ONLY');

  const assigneeIds = input.assignee_ids || [];
  const statusId = input.status_id || await findDefaultStatusId(tenantId);
  assertDateOrder(input.start_date, input.end_date);
  assertTimeHasDate(input.end_date, input.end_time);
  await Promise.all([
    assertActiveDictionaryItem('project_task_statuses', tenantId, statusId, 'status'),
    assertActiveDictionaryItem('project_task_types', tenantId, input.type_id, 'typ'),
    assertActiveDictionaryItem('project_task_priorities', tenantId, input.priority_id, 'priorytet'),
    assertAssigneesAreMembers(project.id, assigneeIds),
    assertValidParent({ projectId: project.id, taskId: null, parentTaskId: input.parent_task_id }),
  ]);
  const projectFields = await projectService.listProjectFields(project.id);
  const customValues = mergeCustomValues(projectFields, {}, input.custom_values || {});

  const taskId = await db.transaction(async (client) => {
    const [created] = await insertTasks(client, {
      tenantId, projectId: project.id, creatorId: actor.user.id,
      tasks: [{ statusId, customValues, assigneeIds, input }],
    });
    if (input.reminder_type) await applyReminder(client, created.id, input.reminder_type, input.reminder_at);
    return created.id;
  });

  const task = await findVisibleTask({ projectId: project.id, taskId, actor });
  return { task, addedAssigneeIds: [...new Set(assigneeIds)] };
}

async function assertStatusChangeAllowed({ tenantId, task, actor, nextStatusId }) {
  await assertActiveDictionaryItem('project_task_statuses', tenantId, nextStatusId, 'status');
  if (actor.canManage) return;
  const allowed = await listAllowedStatusIds(tenantId, task, actor);
  if (!allowed.includes(nextStatusId)) {
    throw httpError(403, 'Twoja rola nie pozwala na tę zmianę statusu', 'TASK_STATUS_CHANGE_FORBIDDEN');
  }
}

async function updateTask({ tenantId, project, actor, taskId, changes }) {
  const task = await findVisibleTask({ projectId: project.id, taskId, actor });
  if (!task) throw httpError(404, 'Nie znaleziono zadania', 'TASK_NOT_FOUND');

  const has = (field) => changes[field] !== undefined;
  if (STRUCTURE_FIELDS.some(has) && !actor.canManage) {
    throw httpError(403, 'Zadanie nadrzędne i przypisane osoby zmienia PM projektu', 'TASK_STRUCTURE_PM_ONLY');
  }
  if (CONTENT_FIELDS.some(has) && !canEditContent(task, actor)) {
    throw httpError(403, 'Brak uprawnień do edycji tego zadania', 'TASK_EDIT_FORBIDDEN');
  }

  const isStatusChange = has('status_id') && changes.status_id !== task.status_id;
  if (isStatusChange) {
    await assertStatusChangeAllowed({ tenantId, task, actor, nextStatusId: changes.status_id });
  }
  assertDateOrder(
    has('start_date') ? changes.start_date : task.start_date,
    has('end_date') ? changes.end_date : task.end_date,
  );
  if (has('type_id') && changes.type_id !== task.type_id) {
    await assertActiveDictionaryItem('project_task_types', tenantId, changes.type_id, 'typ');
  }
  if (has('priority_id') && changes.priority_id !== task.priority_id) {
    await assertActiveDictionaryItem('project_task_priorities', tenantId, changes.priority_id, 'priorytet');
  }
  if (has('parent_task_id')) {
    await assertValidParent({ projectId: project.id, taskId, parentTaskId: changes.parent_task_id });
  }
  if (has('assignee_ids')) await assertAssigneesAreMembers(project.id, changes.assignee_ids);

  const next = {};
  for (const field of ['name', 'description', 'type_id', 'priority_id', 'start_date', 'end_date', 'end_time', 'parent_task_id']) {
    if (has(field) && changes[field] !== task[field]) next[field] = changes[field];
  }
  // An hour belongs to a due date: it goes away with it and cannot be set without one.
  const nextEndDate = has('end_date') ? changes.end_date : task.end_date;
  if (!nextEndDate && task.end_time && !has('end_time')) next.end_time = null;
  assertTimeHasDate(nextEndDate, 'end_time' in next ? next.end_time : task.end_time);
  if (isStatusChange) next.status_id = changes.status_id;
  if (has('custom_values')) {
    const projectFields = await projectService.listProjectFields(project.id);
    const merged = mergeCustomValues(projectFields, task.custom_values, changes.custom_values);
    if (JSON.stringify(merged) !== JSON.stringify(task.custom_values)) next.custom_values = merged;
  }

  const previousAssigneeIds = task.assignees.map((assignee) => assignee.user_id);
  const nextAssigneeIds = has('assignee_ids') ? [...new Set(changes.assignee_ids)] : previousAssigneeIds;
  const addedAssigneeIds = nextAssigneeIds.filter((id) => !previousAssigneeIds.includes(id));
  const assigneesChanged = addedAssigneeIds.length > 0 || nextAssigneeIds.length !== previousAssigneeIds.length;

  const nextReminderType = has('reminder_type') ? changes.reminder_type : task.reminder_type;
  const reminderSettingsChanged = (has('reminder_type') && changes.reminder_type !== task.reminder_type)
    || (nextReminderType === 'custom' && has('reminder_at')
        && new Date(changes.reminder_at).getTime() !== new Date(task.reminder_at).getTime());
  // A changed due date moves a relative reminder with it.
  const reminderNeedsRecalculation = reminderSettingsChanged
    || (Boolean(nextReminderType) && nextReminderType !== 'custom' && ('end_date' in next || 'end_time' in next));

  const changedFields = Object.keys(next);
  if (!changedFields.length && !assigneesChanged && !reminderNeedsRecalculation) {
    return { task, before: null, after: null, addedAssigneeIds: [], endDateChangeReason: null };
  }
  // A reason sent without an actual change of the end date has nothing to explain.
  const endDateChangeReason = 'end_date' in next ? (changes.end_date_change_reason || '').trim() || null : null;

  await db.transaction(async (client) => {
    if (changedFields.length) {
      const setClauses = changedFields.map((field, index) =>
        `${field} = $${index + 1}${field === 'custom_values' ? '::jsonb' : ''}`);
      const params = changedFields.map((field) =>
        (field === 'custom_values' ? JSON.stringify(next[field]) : next[field]));
      params.push(taskId);
      await client.query(
        `UPDATE project_tasks SET ${setClauses.join(', ')}, updated_at = now() WHERE id = $${params.length}`,
        params,
      );
    }
    if (next.end_date) {
      await client.query(
        'UPDATE project_tasks SET original_end_date = end_date WHERE id = $1 AND original_end_date IS NULL',
        [taskId],
      );
    }
    if ('status_id' in next) await syncCompletedAt(client, taskId);
    if (assigneesChanged) await replaceAssignees(client, tenantId, taskId, nextAssigneeIds);
    if (reminderNeedsRecalculation) {
      await applyReminder(client, taskId, nextReminderType, has('reminder_at') ? changes.reminder_at : task.reminder_at);
    }
  });

  const before = Object.fromEntries(changedFields.map((field) => [field, task[field]]));
  const after = { ...next };
  if (assigneesChanged) {
    before.assignee_ids = previousAssigneeIds;
    after.assignee_ids = nextAssigneeIds;
  }
  if (reminderSettingsChanged) {
    before.reminder_type = task.reminder_type;
    after.reminder_type = nextReminderType;
  }
  // The PM always sees the task; a participant keeps seeing it because only the PM changes assignees.
  const updated = await findVisibleTask({ projectId: project.id, taskId, actor });
  return { task: updated, before, after, addedAssigneeIds, endDateChangeReason };
}

async function listTaskHistory({ tenantId, taskId }) {
  const { rows } = await db.query(
    `SELECT id, user_name, action, before_state, after_state, created_at,
            metadata->>'end_date_change_reason' AS end_date_change_reason,
            metadata->>'review_decision' AS review_decision,
            metadata->>'review_comment' AS review_comment
     FROM audit_logs
     WHERE tenant_id = $1 AND metadata->>'task_id' = $2
     ORDER BY created_at DESC
     LIMIT ${HISTORY_LIMIT}`,
    [tenantId, taskId],
  );
  return rows;
}

// Best effort: a failed notification must not fail the request that assigned the task.
async function notifyNewAssignees({ project, task, assigner, assigneeIds }) {
  const recipientIds = assigneeIds.filter((id) => id !== assigner.id);
  if (!recipientIds.length) return;
  pushService.sendToUsers({
    userIds: recipientIds,
    kind: 'projectTaskAssigned',
    params: {
      taskLabel: `${project.key}-${task.task_number}`, taskName: task.name,
      assignerName: assigner.display_name || assigner.email, projectName: project.name,
    },
    data: { source_type: 'project_task', project_id: project.id, task_id: task.id },
  });
  try {
    const { rows: recipients } = await db.query(
      `SELECT u.email, u.display_name, u.tenant_id, u.locale AS user_locale, t.default_locale AS tenant_default_locale
       FROM users u
       LEFT JOIN tenants t ON t.id = u.tenant_id
       WHERE u.id = ANY($1::uuid[]) AND u.is_active`, [recipientIds],
    );
    await Promise.all(recipients.map((recipient) => emailUtil.sendProjectTaskAssigned({
      tenantId: recipient.tenant_id,
      to: recipient.email,
      locale: resolveLocale({ userLocale: recipient.user_locale, tenantDefaultLocale: recipient.tenant_default_locale }),
      assigneeName: recipient.display_name,
      assignerName: assigner.display_name,
      projectId: project.id,
      projectName: project.name,
      taskId: task.id,
      taskLabel: `${project.key}-${task.task_number}`,
      taskName: task.name,
      endDate: [task.end_date, task.end_time].filter(Boolean).join(' '),
    })));
  } catch (err) {
    logger.warn('Project task assignment email failed', { taskId: task.id, error: err.message });
  }
}

/**
 * The assignee handed the task over: every PM of the project, except the person
 * who changed the status, gets an e-mail and a push. Best effort, like notifyNewAssignees.
 */
async function notifyManagersOfReview({ project, task, previousStatusId, changedBy }) {
  if (!task.is_in_review) return;
  try {
    const { rows: [previousStatus] } = await db.query(
      'SELECT is_review FROM project_task_statuses WHERE id = $1', [previousStatusId],
    );
    if (previousStatus?.is_review) return;
    const { rows: managers } = await db.query(
      `SELECT u.id, u.email, u.display_name, u.tenant_id, u.locale AS user_locale, t.default_locale AS tenant_default_locale
       FROM project_members m
       JOIN users u ON u.id = m.user_id AND u.is_active
       JOIN tenants t ON t.id = m.tenant_id
       WHERE m.project_id = $1 AND m.role = 'pm' AND u.id <> $2`, [project.id, changedBy.id],
    );
    if (!managers.length) return;
    const taskLabel = `${project.key}-${task.task_number}`;
    const changedByName = changedBy.display_name || changedBy.email;
    pushService.sendToUsers({
      userIds: managers.map((manager) => manager.id),
      kind: 'projectTaskReadyForReview',
      params: { taskLabel, taskName: task.name, changedByName, projectName: project.name },
      data: { source_type: 'project_task', project_id: project.id, task_id: task.id },
    });
    await Promise.all(managers.map((manager) => emailUtil.sendProjectTaskReadyForReview({
      tenantId: manager.tenant_id,
      to: manager.email,
      locale: resolveLocale({ userLocale: manager.user_locale, tenantDefaultLocale: manager.tenant_default_locale }),
      recipientName: manager.display_name,
      changedByName,
      projectId: project.id,
      projectName: project.name,
      taskId: task.id,
      taskLabel,
      taskName: task.name,
      endDate: task.end_date,
    })));
  } catch (err) {
    logger.warn('Project task review notification failed', { taskId: task.id, error: err.message });
  }
}

module.exports = {
  REMINDER_LOCAL_TIME,
  seesOnlyAssignedTasks,
  listTasks,
  getTask,
  cleanCustomValue,
  insertTasks,
  createTask,
  updateTask,
  reviewTask,
  listTaskHistory,
  notifyNewAssignees,
  notifyManagersOfReview,
};
