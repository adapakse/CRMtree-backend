'use strict';
// services/projectImportService.js
//
// CSV import of whole projects: one row = one task, and every row repeats the
// project it belongs to in the project_* columns. Project values may be given
// in the first row only; a later row that says something else is an error.
//
// Type, status and priority are the names from the tenant's own project
// dictionaries. The template lists them in the column headers.
//
// A project is imported whole or not at all: everything is checked first and
// one bad row rejects its project, while the other projects of the file still
// go in. A row without a project name rejects the whole file, because nobody
// can tell which project would be incomplete. The importing user becomes a PM, as when creating a project by hand.
// Nobody is notified about imported tasks.

const { randomUUID } = require('crypto');

const db = require('../config/database');
const logger = require('../utils/logger');
const projectConfigService = require('./projectConfigService');
const projectCrmLinkService = require('./projectCrmLinkService');
const projectService = require('./projectService');
const projectTaskService = require('./projectTaskService');
const { httpError } = require('../utils/httpError');

const PROJECT_STATUSES = ['open', 'closed'];
const CUSTOM_FIELD_PREFIX = 'field:';
const PEOPLE_COLUMNS = {
  project_managers:              'pm',
  project_internal_participants: 'internal_participant',
  project_external_participants: 'external_participant',
  project_controllers:           'controller',
};
const PROJECT_COLUMNS = [
  'project_name', 'project_description', 'project_status', 'project_start_date', 'project_end_date',
  'project_company_nip', ...Object.keys(PEOPLE_COLUMNS),
];
const TASK_COLUMNS = [
  'task_id', 'parent_task_id', 'task_name', 'task_description', 'task_type', 'task_status', 'task_priority',
  'task_start_date', 'task_end_date', 'task_end_time', 'task_completed_date', 'task_assignees',
];
const REQUIRED_COLUMNS = ['project_name', 'task_name'];

const MAX_PROJECT_NAME_LENGTH = 200;
const MAX_TASK_NAME_LENGTH    = 300;
const MAX_DESCRIPTION_LENGTH  = 20000;
// An earlier year is a typing mistake (0027 instead of 2027).
const EARLIEST_DATE = '1900-01-01';

const lower = (text) => text.trim().toLowerCase();
const activeOnly = (items) => items.filter((item) => item.is_active);

const hasValues = (record) => Object.values(record).some(Boolean);
/** Rows with any value; a spreadsheet adds empty ones at the end. */
const countRows = (records) => records.filter(hasValues).length;

/**
 * Column name without the [hint] of the template. The name of a custom field
 * may contain brackets of its own, so there the hint is recognised later, when
 * the fields of the tenant are known.
 */
function cleanColumnName(header) {
  const name = lower(header);
  return name.startsWith(CUSTOM_FIELD_PREFIX) ? name : name.replace(/\[.*?\]/g, '').trim();
}

/** The custom field a column stands for: its name, alone or followed by a [hint]. */
function findFieldOfColumn(column, fields) {
  const name = column.slice(CUSTOM_FIELD_PREFIX.length).trim();
  return fields.find((field) => lower(field.name) === name)
    || fields
      .filter((field) => name.startsWith(lower(field.name)) && /^\s*\[.*\]$/.test(name.slice(lower(field.name).length)))
      .sort((a, b) => b.name.length - a.name.length)[0];
}

function assertNoRepeatedColumn(columns) {
  const repeated = [...new Set(columns.filter((column, index) => column && columns.indexOf(column) !== index))];
  if (repeated.length) {
    throw httpError(422, `Repeated columns: ${repeated.join(', ')}`, 'PROJECT_IMPORT_COLUMNS_REPEATED', { columns: repeated.join(', ') });
  }
}

/** YYYY-MM-DD, or DD.MM.YYYY that Excel turns dates into. Returns undefined when it is not a date. */
function parseDate(text) {
  const polish = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  const iso = polish ? `${polish[3]}-${polish[2].padStart(2, '0')}-${polish[1].padStart(2, '0')}` : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return undefined;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso && iso >= EARLIEST_DATE
    ? iso : undefined;
}

function parseTime(text) {
  const match = /^(\d{1,2}):([0-5]\d)(?::00)?$/.exec(text);
  if (!match || Number(match[1]) > 23) return undefined;
  return `${match[1].padStart(2, '0')}:${match[2]}`;
}

function parseNumber(text) {
  let plain = text.replace(/\s/g, '');
  if (/^-?[1-9]\d{0,2}[.,]\d{3}$/.test(plain)) return undefined; // 1,500: one and a half thousand, or one and a half?
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(plain)) plain = plain.replace(/\./g, '');      // 1.234,50
  else if (/^-?\d{1,3}(,\d{3})+\.\d+$/.test(plain)) plain = plain.replace(/,/g, ''); // 1,234.50
  plain = plain.replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(plain) ? Number(plain) : undefined;
}

function parseCustomValue(field, text) {
  switch (field.field_type) {
    case 'number': return parseNumber(text);
    case 'date':   return parseDate(text);
    case 'list':   return field.options.find((option) => lower(option) === lower(text));
    case 'money': {
      const match = /^(.+?)\s*([A-Za-z]{3})$/.exec(text);
      return match ? { amount: parseNumber(match[1]), currency: match[2].toUpperCase() } : undefined;
    }
    default: return text;
  }
}

/** Collects the errors of one project; a project with any error is not imported. */
function createErrorList(projectName) {
  const errors = [];
  return {
    errors,
    add(row, field, code, error, params) {
      errors.push({ row, field, company: projectName, code, error, ...(params ? { params } : {}) });
    },
  };
}

async function loadContext({ tenantId, user, crmScopeUserIds }) {
  const [config, { rows: users }, { rows: visibleProjects }] = await Promise.all([
    projectConfigService.getConfig(tenantId),
    db.query('SELECT id, email, is_external FROM users WHERE tenant_id = $1 AND is_active', [tenantId]),
    db.query(
      `SELECT p.name FROM projects p
       WHERE p.tenant_id = $1 AND ($3::boolean OR EXISTS (
         SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = $2))`,
      [tenantId, user.id, Boolean(user.is_admin)],
    ),
  ]);
  const byName = (items) => new Map(activeOnly(items).map((item) => [lower(item.name), item]));
  const statuses = activeOnly(config.statuses);
  return {
    tenantId,
    user,
    crmScopeUserIds: crmScopeUserIds || null,
    statuses: byName(config.statuses),
    types: byName(config.types),
    priorities: byName(config.priorities),
    defaultStatus: statuses.find((status) => status.category === 'todo') || statuses[0],
    fields: activeOnly(config.field_definitions),
    fieldByColumn: new Map(),
    userByEmail: new Map(users.map((person) => [lower(person.email), person])),
    existingNames: new Set(visibleProjects.map((project) => lower(project.name))),
  };
}

/** Checks the header and finds the custom field behind each field: column. */
function readColumns(records, context) {
  const columns = Object.keys(records[0]).filter(Boolean);
  const missing = REQUIRED_COLUMNS.filter((column) => !columns.includes(column));
  if (missing.length) {
    throw httpError(422, `Missing columns: ${missing.join(', ')}`, 'PROJECT_IMPORT_COLUMNS_MISSING', { columns: missing.join(', ') });
  }
  // A misspelled column would otherwise be dropped in silence.
  for (const column of columns.filter((name) => name.startsWith(CUSTOM_FIELD_PREFIX))) {
    const field = findFieldOfColumn(column, context.fields);
    if (field) context.fieldByColumn.set(column, field);
  }
  assertNoRepeatedColumn([...context.fieldByColumn.values()].map((field) => `${CUSTOM_FIELD_PREFIX}${field.name}`));
  const known = new Set([...PROJECT_COLUMNS, ...TASK_COLUMNS, ...context.fieldByColumn.keys()]);
  const unknown = columns.filter((column) => !known.has(column));
  if (unknown.length) {
    throw httpError(422, `Unknown columns: ${unknown.join(', ')}`, 'PROJECT_IMPORT_COLUMNS_UNKNOWN', { columns: unknown.join(', ') });
  }
}

function groupRowsByProject(records) {
  const projects = new Map();
  const orphanErrors = [];
  records.forEach((record, index) => {
    if (!hasValues(record)) return;
    const row = index + 2;
    if (!record.project_name) {
      orphanErrors.push({ row, field: 'project_name', code: 'PROJECT_NAME_MISSING', error: 'No project name; nothing was imported from the file' });
      return;
    }
    const key = lower(record.project_name);
    if (!projects.has(key)) projects.set(key, { name: record.project_name, rows: [] });
    projects.get(key).rows.push({ row, record });
  });
  return { projects: [...projects.values()], orphanErrors };
}

/** One value per project column, with the row it was first given in. */
function mergeProjectColumns(rows, list) {
  const merged = {};
  for (const column of PROJECT_COLUMNS.slice(1)) {
    for (const { row, record } of rows) {
      const value = record[column];
      if (!value) continue;
      if (!merged[column]) merged[column] = { value, row };
      else if (merged[column].value !== value) {
        list.add(row, column, 'PROJECT_VALUE_CONFLICT',
          `Differs from the value in row ${merged[column].row}`, { firstRow: merged[column].row });
      }
    }
  }
  return merged;
}

function readDate(text, row, column, list) {
  if (!text) return null;
  const date = parseDate(text);
  if (!date) list.add(row, column, 'DATE_INVALID', `Not a date (YYYY-MM-DD): ${text}`, { value: text });
  return date || null;
}

function readDictionaryItem(text, items, row, column, list) {
  if (!text) return null;
  const item = items.get(lower(text));
  if (!item) {
    const allowed = [...items.values()].map((entry) => entry.name).join(', ');
    list.add(row, column, 'NOT_IN_DICTIONARY', `Not in the dictionary: ${text}. Allowed: ${allowed}`, { value: text, allowed });
  }
  return item || null;
}

function checkLength(text, max, row, column, list) {
  if (text && text.length > max) list.add(row, column, 'TOO_LONG', `Longer than ${max} characters`, { max });
}

const splitPeople = (text) => (text || '').split(/[|,]/).map((entry) => entry.trim()).filter(Boolean);

/** Project team from the role columns; "email:read" gives a participant read-only access. */
function readMembers(columns, context, list) {
  const members = new Map([[context.user.id, { role: 'pm', accessLevel: 'full' }]]);
  for (const [column, role] of Object.entries(PEOPLE_COLUMNS)) {
    if (!columns[column]) continue;
    const { value, row } = columns[column];
    for (const entry of splitPeople(value)) {
      const [email, level = 'full'] = entry.split(':').map(lower);
      const person = context.userByEmail.get(email);
      if (!person) {
        list.add(row, column, 'USER_NOT_FOUND', `No active user: ${email}`, { value: email });
        continue;
      }
      if (members.has(person.id)) {
        if (members.get(person.id).role !== role) {
          list.add(row, column, 'MEMBER_TWO_ROLES', `Has more than one role: ${email}`, { value: email });
        }
        continue;
      }
      try {
        projectService.assertRoleMatchesAccountKind(role, person.is_external);
        members.set(person.id, { role, accessLevel: projectService.resolveAccessLevel(role, level) });
      } catch (err) {
        list.add(row, column, err.code || 'ACCESS_LEVEL_INVALID', err.message, { value: entry });
      }
    }
  }
  return members;
}

async function readProject(rows, context, list) {
  const columns = mergeProjectColumns(rows, list);
  const text = (column) => columns[column]?.value || null;
  const rowOf = (column) => columns[column]?.row;
  const firstRow = rows[0].row;

  checkLength(rows[0].record.project_name, MAX_PROJECT_NAME_LENGTH, firstRow, 'project_name', list);
  checkLength(text('project_description'), MAX_DESCRIPTION_LENGTH, rowOf('project_description'), 'project_description', list);
  if (context.existingNames.has(lower(rows[0].record.project_name))) {
    list.add(firstRow, 'project_name', 'PROJECT_EXISTS', 'A project with this name already exists');
  }

  const status = lower(text('project_status') || 'open');
  if (!PROJECT_STATUSES.includes(status)) {
    const allowed = PROJECT_STATUSES.join(', ');
    list.add(rowOf('project_status'), 'project_status', 'NOT_IN_DICTIONARY',
      `Not in the dictionary: ${status}. Allowed: ${allowed}`, { value: status, allowed });
  }

  const startDate = readDate(text('project_start_date'), rowOf('project_start_date'), 'project_start_date', list);
  const endDate = readDate(text('project_end_date'), rowOf('project_end_date'), 'project_end_date', list);
  if (startDate && endDate && endDate < startDate) {
    list.add(rowOf('project_end_date'), 'project_end_date', 'END_DATE_BEFORE_START', 'The end date is earlier than the start date');
  }

  const nip = text('project_company_nip');
  const company = nip && await projectCrmLinkService.findCompanyByNip({
    tenantId: context.tenantId, nip, crmScopeUserIds: context.crmScopeUserIds,
  });
  if (nip && !company) {
    list.add(rowOf('project_company_nip'), 'project_company_nip', 'COMPANY_NOT_FOUND',
      `No lead or partner with this tax number: ${nip}`, { value: nip });
  }

  return {
    name: rows[0].record.project_name,
    description: text('project_description'),
    status, startDate, endDate, company,
    members: readMembers(columns, context, list),
  };
}

function readCustomValues(record, row, context, list) {
  const values = {};
  for (const [column, field] of context.fieldByColumn) {
    if (!record[column]) continue;
    try {
      values[field.id] = projectTaskService.cleanCustomValue(field, parseCustomValue(field, record[column]));
    } catch (_) {
      list.add(row, `${CUSTOM_FIELD_PREFIX}${field.name}`, 'FIELD_VALUE_INVALID', `Invalid value: ${record[column]}`, { value: record[column] });
    }
  }
  return values;
}

function readTask({ row, record }, members, context, list) {
  if (!record.task_name) list.add(row, 'task_name', 'REQUIRED', 'The value is required');
  checkLength(record.task_name, MAX_TASK_NAME_LENGTH, row, 'task_name', list);
  checkLength(record.task_description, MAX_DESCRIPTION_LENGTH, row, 'task_description', list);

  const status = record.task_status
    ? readDictionaryItem(record.task_status, context.statuses, row, 'task_status', list)
    : context.defaultStatus;
  const startDate = readDate(record.task_start_date, row, 'task_start_date', list);
  const endDate = readDate(record.task_end_date, row, 'task_end_date', list);
  if (startDate && endDate && endDate < startDate) {
    list.add(row, 'task_end_date', 'END_DATE_BEFORE_START', 'The end date is earlier than the start date');
  }
  const endTime = record.task_end_time ? parseTime(record.task_end_time) : null;
  if (record.task_end_time && !endTime) {
    list.add(row, 'task_end_time', 'TIME_INVALID', `Not an hour (HH:MM): ${record.task_end_time}`, { value: record.task_end_time });
  } else if (endTime && !record.task_end_date) {
    list.add(row, 'task_end_time', 'TIME_NEEDS_DATE', 'The hour needs task_end_date');
  }
  const completedDate = readDate(record.task_completed_date, row, 'task_completed_date', list);
  if (completedDate && status && status.category !== 'done') {
    list.add(row, 'task_completed_date', 'COMPLETED_NOT_DONE', 'Only a finished task has a completion date');
  }

  const assigneeIds = [];
  for (const email of splitPeople(record.task_assignees)) {
    const person = context.userByEmail.get(lower(email));
    if (!person) list.add(row, 'task_assignees', 'USER_NOT_FOUND', `No active user: ${email}`, { value: email });
    else if (!members.has(person.id)) {
      list.add(row, 'task_assignees', 'ASSIGNEE_NOT_MEMBER', `Not in the project team: ${email}`, { value: email });
    } else assigneeIds.push(person.id);
  }

  return {
    row,
    ref: record.task_id || null,
    parentRef: record.parent_task_id || null,
    statusId: status?.id,
    completedDate,
    assigneeIds,
    customValues: readCustomValues(record, row, context, list),
    input: {
      name: record.task_name,
      description: record.task_description,
      type_id: readDictionaryItem(record.task_type, context.types, row, 'task_type', list)?.id,
      priority_id: readDictionaryItem(record.task_priority, context.priorities, row, 'task_priority', list)?.id,
      start_date: startDate,
      end_date: endDate,
      end_time: endTime,
    },
  };
}

function checkTaskTree(tasks, list) {
  const byRef = new Map();
  for (const task of tasks) {
    if (!task.ref) continue;
    if (byRef.has(task.ref)) {
      list.add(task.row, 'task_id', 'TASK_ID_REPEATED', `Already used in row ${byRef.get(task.ref).row}`, { firstRow: byRef.get(task.ref).row });
    } else byRef.set(task.ref, task);
  }
  for (const task of tasks) {
    if (task.parentRef && !byRef.has(task.parentRef)) {
      list.add(task.row, 'parent_task_id', 'PARENT_NOT_FOUND', `No such task_id in this project: ${task.parentRef}`, { value: task.parentRef });
    }
    const visited = new Set();
    let current = task;
    while (current?.parentRef && !visited.has(current)) {
      visited.add(current);
      current = byRef.get(current.parentRef);
      if (current === task) {
        list.add(task.row, 'parent_task_id', 'PARENT_LOOP', 'The task is its own parent');
      }
    }
  }
}

const isTaskRow = ({ record }) => Object.keys(record)
  .some((column) => (TASK_COLUMNS.includes(column) || column.startsWith(CUSTOM_FIELD_PREFIX)) && record[column]);

/** The same name may have been imported by someone else since this import started. */
async function assertNameStillFree(client, name, { tenantId, user }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project-import:${tenantId}`]);
  const { rows } = await client.query(
    `SELECT 1 FROM projects p
     WHERE p.tenant_id = $1 AND lower(p.name) = lower($2) AND ($4::boolean OR EXISTS (
       SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = $3)) LIMIT 1`,
    [tenantId, name, user.id, Boolean(user.is_admin)],
  );
  if (rows.length) throw httpError(409, 'A project with this name already exists', 'PROJECT_EXISTS');
}

async function saveProject({ project, tasks }, { tenantId, user }) {
  // Ids are given up front, so a subtask may stand above its parent in the file.
  const idByRef = new Map(tasks.filter((task) => task.ref).map((task) => [task.ref, randomUUID()]));
  return db.transaction(async (client) => {
    await assertNameStillFree(client, project.name, { tenantId, user });
    const created = await projectService.insertProject(client, { tenantId, user, ...project });
    for (const [userId, member] of project.members) {
      if (userId === user.id) continue;
      await client.query(
        `INSERT INTO project_members (project_id, user_id, tenant_id, role, access_level, added_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [created.id, userId, tenantId, member.role, member.accessLevel, user.id],
      );
    }
    // A custom field used by any task belongs to the project.
    const fieldIds = [...new Set(tasks.flatMap((task) => Object.keys(task.customValues)))];
    for (const [index, fieldId] of fieldIds.entries()) {
      await client.query(
        `INSERT INTO project_fields (project_id, field_definition_id, tenant_id, is_required, sort_order)
         VALUES ($1, $2, $3, FALSE, $4)`,
        [created.id, fieldId, tenantId, index],
      );
    }

    const saved = await projectTaskService.insertTasks(client, {
      tenantId, projectId: created.id, creatorId: user.id,
      // A finished task without a date stays without one, otherwise every old
      // task would count as completed late today (completedDate is null then).
      tasks: tasks.map((task) => ({
        ...task,
        id: idByRef.get(task.ref),
        input: { ...task.input, parent_task_id: idByRef.get(task.parentRef) },
      })),
    });
    const savedTasks = tasks.map((task, index) => ({
      ...saved[index], name: task.input.name, status_id: task.statusId, assignee_ids: task.assigneeIds,
    }));

    const isClosed = project.status === 'closed';
    await client.query(
      `UPDATE projects
       SET lead_id = $2, partner_id = $3, status = $4,
           closed_at = CASE WHEN $5 THEN now() END, closed_by = CASE WHEN $5 THEN $6::uuid END
       WHERE id = $1`,
      [created.id, project.company?.lead_id || null, project.company?.partner_id || null,
       project.status, isClosed, user.id],
    );
    return { id: created.id, key: created.key, name: created.name, tasks: savedTasks };
  });
}

/**
 * `records` are the parsed CSV rows. Returns the imported projects with their
 * tasks, the number of imported rows and the errors of the rejected projects.
 */
async function importProjects({ tenantId, user, crmScopeUserIds, records }) {
  if (!countRows(records)) {
    throw httpError(422, 'The file has no rows', 'PROJECT_IMPORT_EMPTY');
  }
  const context = await loadContext({ tenantId, user, crmScopeUserIds });
  readColumns(records, context);

  const { projects: groups, orphanErrors } = groupRowsByProject(records);
  const errors = [...orphanErrors];
  const projects = [];
  let importedRows = 0;

  for (const { name, rows } of groups) {
    const list = createErrorList(name);
    try {
      const project = await readProject(rows, context, list);
      // A row with project columns only describes a project without tasks.
      const tasks = rows.filter(isTaskRow).map((entry) => readTask(entry, project.members, context, list));
      checkTaskTree(tasks, list);

      if (!list.errors.length && !orphanErrors.length) {
        projects.push(await saveProject({ project, tasks }, context));
        importedRows += rows.length;
      }
    } catch (err) {
      if (err.code === 'PROJECT_EXISTS') list.add(rows[0].row, 'project_name', err.code, err.message);
      else {
        logger.error('Project import failed', { tenantId, error: err.message });
        list.add(rows[0].row, null, 'SAVE_FAILED', 'The project could not be saved');
      }
    }
    errors.push(...list.errors);
  }
  errors.sort((a, b) => a.row - b.row);
  return { projects, importedRows, errors };
}

module.exports = {
  CUSTOM_FIELD_PREFIX,
  PROJECT_STATUSES,
  assertNoRepeatedColumn,
  cleanColumnName,
  countRows,
  importProjects,
};
