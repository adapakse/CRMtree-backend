'use strict';
// services/projectConfigService.js
//
// Tenant-level configuration of the Projects module, edited by the tenant
// admin: task dictionaries (statuses, types, priorities), the status
// transition matrix per project role, custom field definitions, the project
// finance switch and the cost category dictionary.
//
// Dictionary rows are deactivated, never deleted — tasks and cost items keep
// referencing them, so an old task still shows the status it was left in.
//
// The finance switch is an app_settings row; a tenant without the row has
// project finance switched off. The "at risk" threshold of deadline control
// is stored the same way; a tenant without the row uses the default.

const db = require('../config/database');
const { translate } = require('../utils/i18n');

const COST_CATEGORIES = 'cost-categories';
const DICTIONARY_TABLES = {
  statuses:          'project_task_statuses',
  types:             'project_task_types',
  priorities:        'project_task_priorities',
  [COST_CATEGORIES]: 'project_cost_categories',
};
const FINANCE_SETTING_KEY = 'projects_finance_enabled';
const AT_RISK_SETTING_KEY = 'projects_at_risk_threshold_days';
const DEFAULT_AT_RISK_THRESHOLD_DAYS = 3;
const MAX_AT_RISK_THRESHOLD_DAYS     = 30;

const STATUS_CATEGORIES = ['todo', 'in_progress', 'done'];
// The PM is absent on purpose: a PM may always move a task between any statuses.
const TRANSITION_ROLES  = ['internal_participant', 'external_participant', 'controller'];
const FIELD_TYPES       = ['text', 'number', 'list', 'date', 'money'];

const MAX_LIST_OPTIONS       = 100;
const MAX_LIST_OPTION_LENGTH = 120;

// Default names are i18n keys (scope projectDefaults), rendered once in the
// tenant's default language when the dictionaries are seeded — afterwards they
// are ordinary tenant data the admin can rename.
const DEFAULT_STATUSES = [
  { key: 'todo',       category: 'todo',        color: '#6B7280' },
  { key: 'inProgress', category: 'in_progress', color: '#3B82F6' },
  { key: 'review',     category: 'in_progress', color: '#F59E0B', isReview: true },
  { key: 'done',       category: 'done',        color: '#3BAA5D' },
];
const DEFAULT_TYPES = [
  { key: 'task',      color: '#3B82F6' },
  { key: 'meeting',   color: '#8B5CF6' },
  { key: 'milestone', color: '#F59E0B' },
];
const DEFAULT_PRIORITIES = [
  { key: 'low',      color: '#6B7280' },
  { key: 'medium',   color: '#3B82F6' },
  { key: 'high',     color: '#F59E0B' },
  { key: 'critical', color: '#DC2626' },
];
const DEFAULT_COST_CATEGORIES = ['ownWork', 'subcontractors', 'materials', 'licences', 'travel', 'other'];
// [role, from status key, to status key]
const DEFAULT_TRANSITIONS = [
  ['internal_participant', 'todo',       'inProgress'],
  ['internal_participant', 'inProgress', 'todo'],
  ['internal_participant', 'inProgress', 'review'],
  ['external_participant', 'todo',       'inProgress'],
  ['external_participant', 'inProgress', 'todo'],
  ['external_participant', 'inProgress', 'review'],
  ['controller',           'review',     'done'],
  ['controller',           'review',     'inProgress'],
];

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function dictionaryTable(dictionary) {
  const table = DICTIONARY_TABLES[dictionary];
  if (!table) throw httpError(404, 'Nieznany słownik');
  return table;
}

function rethrowDuplicateName(err) {
  if (err.code === '23505') throw httpError(409, 'Pozycja o tej nazwie już istnieje');
  throw err;
}

async function loadTenantLocale(client, tenantId) {
  const { rows: [tenant] } = await client.query('SELECT default_locale FROM tenants WHERE id = $1', [tenantId]);
  return tenant?.default_locale;
}

async function seedDefaults(tenantId) {
  await db.transaction(async (client) => {
    // Serialises concurrent first reads of the same tenant's configuration.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project_config:${tenantId}`]);
    const { rows: existing } = await client.query(
      'SELECT 1 FROM project_task_statuses WHERE tenant_id = $1 LIMIT 1', [tenantId],
    );
    if (existing.length) return;

    const locale = await loadTenantLocale(client, tenantId);
    const statusIdByKey = {};
    for (const [index, status] of DEFAULT_STATUSES.entries()) {
      const { rows: [row] } = await client.query(
        `INSERT INTO project_task_statuses (tenant_id, name, category, color, sort_order, is_review)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [tenantId, translate(locale, `projectDefaults.statuses.${status.key}`), status.category, status.color, index,
         status.isReview === true],
      );
      statusIdByKey[status.key] = row.id;
    }
    for (const [index, type] of DEFAULT_TYPES.entries()) {
      await client.query(
        `INSERT INTO project_task_types (tenant_id, name, color, sort_order)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [tenantId, translate(locale, `projectDefaults.types.${type.key}`), type.color, index],
      );
    }
    for (const [index, priority] of DEFAULT_PRIORITIES.entries()) {
      await client.query(
        `INSERT INTO project_task_priorities (tenant_id, name, color, sort_order)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [tenantId, translate(locale, `projectDefaults.priorities.${priority.key}`), priority.color, index],
      );
    }
    for (const [role, from, to] of DEFAULT_TRANSITIONS) {
      await client.query(
        `INSERT INTO project_status_transitions (tenant_id, role, from_status_id, to_status_id)
         VALUES ($1, $2, $3, $4)`,
        [tenantId, role, statusIdByKey[from], statusIdByKey[to]],
      );
    }
  });
}

async function ensureDefaults(tenantId) {
  const { rows: anyStatus } = await db.query(
    'SELECT 1 FROM project_task_statuses WHERE tenant_id = $1 LIMIT 1', [tenantId],
  );
  if (!anyStatus.length) await seedDefaults(tenantId);
}

async function isFinanceEnabled(tenantId) {
  const { rows: [setting] } = await db.query(
    'SELECT value FROM app_settings WHERE tenant_id = $1 AND key = $2', [tenantId, FINANCE_SETTING_KEY],
  );
  return setting?.value === 'true';
}

async function setFinanceEnabled(tenantId, isEnabled, userId) {
  await db.query(
    `INSERT INTO app_settings (tenant_id, key, value, label, description, value_type, category, updated_by, updated_at)
     VALUES ($1, $2, $3, 'Finanse projektów',
             'Budżet, koszty i przychody w module Projekty', 'boolean', 'projects', $4, now())
     ON CONFLICT (tenant_id, key) DO UPDATE
       SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, FINANCE_SETTING_KEY, isEnabled ? 'true' : 'false', userId || null],
  );
}

async function getAtRiskThresholdDays(tenantId) {
  const { rows: [setting] } = await db.query(
    'SELECT value FROM app_settings WHERE tenant_id = $1 AND key = $2', [tenantId, AT_RISK_SETTING_KEY],
  );
  const days = Number.parseInt(setting?.value, 10);
  const isUsable = Number.isInteger(days) && days >= 0 && days <= MAX_AT_RISK_THRESHOLD_DAYS;
  return isUsable ? days : DEFAULT_AT_RISK_THRESHOLD_DAYS;
}

async function setAtRiskThresholdDays(tenantId, days, userId) {
  await db.query(
    `INSERT INTO app_settings (tenant_id, key, value, label, description, value_type, category, updated_by, updated_at)
     VALUES ($1, $2, $3, 'Projekty: próg zagrożenia terminu (dni)',
             'Ile dni przed terminem nierozpoczęte zadanie jest oznaczane jako zagrożone', 'number', 'projects', $4, now())
     ON CONFLICT (tenant_id, key) DO UPDATE
       SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, AT_RISK_SETTING_KEY, String(days), userId || null],
  );
}

// Cost categories arrived after the other dictionaries, so tenants that already
// have statuses still need their own first-use seeding.
async function ensureDefaultCostCategories(tenantId) {
  const { rows: anyCategory } = await db.query(
    'SELECT 1 FROM project_cost_categories WHERE tenant_id = $1 LIMIT 1', [tenantId],
  );
  if (anyCategory.length) return;
  await db.transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`project_cost_categories:${tenantId}`]);
    const { rows: existing } = await client.query(
      'SELECT 1 FROM project_cost_categories WHERE tenant_id = $1 LIMIT 1', [tenantId],
    );
    if (existing.length) return;
    const locale = await loadTenantLocale(client, tenantId);
    for (const [index, key] of DEFAULT_COST_CATEGORIES.entries()) {
      await client.query(
        'INSERT INTO project_cost_categories (tenant_id, name, sort_order) VALUES ($1, $2, $3)',
        [tenantId, translate(locale, `projectDefaults.costCategories.${key}`), index],
      );
    }
  });
}

async function listCostCategories(tenantId) {
  await ensureDefaultCostCategories(tenantId);
  const { rows } = await db.query(
    `SELECT id, name, sort_order, is_active
     FROM project_cost_categories WHERE tenant_id = $1 ORDER BY sort_order, name`,
    [tenantId],
  );
  return rows;
}

async function getConfig(tenantId) {
  await ensureDefaults(tenantId);
  const [isFinanceOn, atRiskThresholdDays] = await Promise.all([
    isFinanceEnabled(tenantId), getAtRiskThresholdDays(tenantId),
  ]);

  const [statuses, types, priorities, transitions, fieldDefinitions, costCategories] = await Promise.all([
    db.query(
      `SELECT id, name, category, color, sort_order, is_active, is_review
       FROM project_task_statuses WHERE tenant_id = $1 ORDER BY sort_order, name`, [tenantId]),
    db.query(
      `SELECT id, name, color, sort_order, is_active
       FROM project_task_types WHERE tenant_id = $1 ORDER BY sort_order, name`, [tenantId]),
    db.query(
      `SELECT id, name, color, sort_order, is_active
       FROM project_task_priorities WHERE tenant_id = $1 ORDER BY sort_order, name`, [tenantId]),
    db.query(
      `SELECT role, from_status_id, to_status_id
       FROM project_status_transitions WHERE tenant_id = $1`, [tenantId]),
    db.query(
      `SELECT id, name, field_type, options, sort_order, is_active
       FROM project_field_definitions WHERE tenant_id = $1 ORDER BY sort_order, name`, [tenantId]),
    isFinanceOn ? listCostCategories(tenantId) : [],
  ]);

  return {
    statuses:          statuses.rows,
    types:             types.rows,
    priorities:        priorities.rows,
    transitions:       transitions.rows,
    field_definitions: fieldDefinitions.rows,
    finance_enabled:   isFinanceOn,
    cost_categories:   costCategories,
    at_risk_threshold_days: atRiskThresholdDays,
  };
}

async function createDictionaryItem(tenantId, dictionary, { name, color, category }) {
  const table = dictionaryTable(dictionary);
  const isStatus = dictionary === 'statuses';
  if (isStatus && !STATUS_CATEGORIES.includes(category)) {
    throw httpError(400, 'Status wymaga kategorii: todo, in_progress lub done');
  }
  const columns = ['tenant_id', 'name'];
  const params  = [tenantId, name];
  if (dictionary !== COST_CATEGORIES) { columns.push('color'); params.push(color || '#6B7280'); }
  if (isStatus) { columns.push('category'); params.push(category); }
  const placeholders = params.map((_, index) => `$${index + 1}`);
  try {
    const { rows: [row] } = await db.query(
      `INSERT INTO ${table} (${columns.join(', ')}, sort_order)
       VALUES (${placeholders.join(', ')},
               (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM ${table} WHERE tenant_id = $1))
       RETURNING *`,
      params,
    );
    return row;
  } catch (err) { return rethrowDuplicateName(err); }
}

async function updateDictionaryItem(tenantId, dictionary, id, changes) {
  const table = dictionaryTable(dictionary);
  const editable = ['name', 'is_active'];
  if (dictionary !== COST_CATEGORIES) editable.push('color');
  // is_review: tasks in this status wait for the PM to accept or return them.
  if (dictionary === 'statuses') editable.push('category', 'is_review');

  const setClauses = [];
  const params = [];
  for (const field of editable) {
    if (changes[field] === undefined) continue;
    params.push(changes[field]);
    setClauses.push(`${field} = $${params.length}`);
  }
  if (!setClauses.length) throw httpError(400, 'Brak pól do zmiany');

  if (dictionary === 'statuses' && changes.is_active === false) {
    const { rows } = await db.query(
      `SELECT 1 FROM project_task_statuses
       WHERE tenant_id = $1 AND is_active AND id <> $2 LIMIT 1`,
      [tenantId, id],
    );
    if (!rows.length) throw httpError(409, 'Musi pozostać co najmniej jeden aktywny status');
  }

  params.push(id, tenantId);
  try {
    const { rows: [row] } = await db.query(
      `UPDATE ${table} SET ${setClauses.join(', ')}, updated_at = now()
       WHERE id = $${params.length - 1} AND tenant_id = $${params.length}
       RETURNING *`,
      params,
    );
    if (!row) throw httpError(404, 'Nie znaleziono pozycji słownika');
    if (dictionary === 'statuses' && changes.category !== undefined) await syncCompletionOfStatus(row);
    return row;
  } catch (err) { return rethrowDuplicateName(err); }
}

// Re-categorising a status moves every task in it into or out of "done" at once.
async function syncCompletionOfStatus(status) {
  await db.query(
    `UPDATE project_tasks
     SET completed_at = CASE WHEN $2 = 'done' THEN COALESCE(completed_at, now()) ELSE NULL END
     WHERE status_id = $1`,
    [status.id, status.category],
  );
}

async function reorderDictionary(tenantId, dictionary, orderedIds) {
  const table = dictionaryTable(dictionary);
  await db.query(
    `UPDATE ${table} AS item
     SET sort_order = ordered.position - 1, updated_at = now()
     FROM unnest($2::uuid[]) WITH ORDINALITY AS ordered(id, position)
     WHERE item.id = ordered.id AND item.tenant_id = $1`,
    [tenantId, orderedIds],
  );
}

async function replaceRoleTransitions(tenantId, role, transitions) {
  if (!TRANSITION_ROLES.includes(role)) throw httpError(400, 'Nieznana rola projektowa');

  const statusIds = [...new Set(transitions.flatMap((t) => [t.from_status_id, t.to_status_id]))];
  const { rows: known } = await db.query(
    'SELECT id FROM project_task_statuses WHERE tenant_id = $1 AND id = ANY($2::uuid[])',
    [tenantId, statusIds],
  );
  if (known.length !== statusIds.length) throw httpError(400, 'Nieznany status w macierzy przejść');
  if (transitions.some((t) => t.from_status_id === t.to_status_id)) {
    throw httpError(400, 'Przejście musi prowadzić do innego statusu');
  }

  await db.transaction(async (client) => {
    await client.query(
      'DELETE FROM project_status_transitions WHERE tenant_id = $1 AND role = $2', [tenantId, role],
    );
    for (const transition of transitions) {
      await client.query(
        `INSERT INTO project_status_transitions (tenant_id, role, from_status_id, to_status_id)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [tenantId, role, transition.from_status_id, transition.to_status_id],
      );
    }
  });
}

function sanitizeListOptions(fieldType, options) {
  if (fieldType !== 'list') return [];
  if (!Array.isArray(options)) throw httpError(400, 'Pole typu lista wymaga tablicy wartości');
  const clean = [...new Set(options.map((option) => String(option).trim()).filter(Boolean))];
  if (!clean.length) throw httpError(400, 'Pole typu lista wymaga co najmniej jednej wartości');
  if (clean.length > MAX_LIST_OPTIONS) throw httpError(400, 'Zbyt wiele wartości listy');
  if (clean.some((option) => option.length > MAX_LIST_OPTION_LENGTH)) {
    throw httpError(400, 'Wartość listy jest zbyt długa');
  }
  return clean;
}

async function createFieldDefinition(tenantId, { name, field_type: fieldType, options }) {
  if (!FIELD_TYPES.includes(fieldType)) throw httpError(400, 'Nieznany typ pola');
  const cleanOptions = sanitizeListOptions(fieldType, options);
  try {
    const { rows: [row] } = await db.query(
      `INSERT INTO project_field_definitions (tenant_id, name, field_type, options, sort_order)
       VALUES ($1, $2, $3, $4::jsonb,
               (SELECT COALESCE(MAX(sort_order), -1) + 1
                FROM project_field_definitions WHERE tenant_id = $1))
       RETURNING id, name, field_type, options, sort_order, is_active`,
      [tenantId, name, fieldType, JSON.stringify(cleanOptions)],
    );
    return row;
  } catch (err) { return rethrowDuplicateName(err); }
}

// field_type is immutable: values already stored on tasks were validated against it.
async function updateFieldDefinition(tenantId, id, { name, options, is_active: isActive }) {
  const { rows: [current] } = await db.query(
    'SELECT field_type FROM project_field_definitions WHERE id = $1 AND tenant_id = $2',
    [id, tenantId],
  );
  if (!current) throw httpError(404, 'Nie znaleziono pola');

  const setClauses = [];
  const params = [];
  if (name !== undefined)     { params.push(name);     setClauses.push(`name = $${params.length}`); }
  if (isActive !== undefined) { params.push(isActive); setClauses.push(`is_active = $${params.length}`); }
  if (options !== undefined) {
    params.push(JSON.stringify(sanitizeListOptions(current.field_type, options)));
    setClauses.push(`options = $${params.length}::jsonb`);
  }
  if (!setClauses.length) throw httpError(400, 'Brak pól do zmiany');

  params.push(id, tenantId);
  try {
    const { rows: [row] } = await db.query(
      `UPDATE project_field_definitions SET ${setClauses.join(', ')}, updated_at = now()
       WHERE id = $${params.length - 1} AND tenant_id = $${params.length}
       RETURNING id, name, field_type, options, sort_order, is_active`,
      params,
    );
    return row;
  } catch (err) { return rethrowDuplicateName(err); }
}

module.exports = {
  STATUS_CATEGORIES,
  TRANSITION_ROLES,
  FIELD_TYPES,
  COST_CATEGORIES,
  FINANCE_SETTING_KEY,
  AT_RISK_SETTING_KEY,
  DEFAULT_AT_RISK_THRESHOLD_DAYS,
  MAX_AT_RISK_THRESHOLD_DAYS,
  ensureDefaults,
  isFinanceEnabled,
  setFinanceEnabled,
  getAtRiskThresholdDays,
  setAtRiskThresholdDays,
  listCostCategories,
  getConfig,
  createDictionaryItem,
  updateDictionaryItem,
  reorderDictionary,
  replaceRoleTransitions,
  createFieldDefinition,
  updateFieldDefinition,
};
