'use strict';

// Project tasks — per-role permissions (content vs. status vs. structure),
// the status transition matrix, task visibility of external participants,
// hierarchy rules, custom field values, history and assignment emails.
//
// Multi-tenant: everything is created under one dedicated test tenant and
// cleaned up by tenant_id.

const request = require('supertest');
const app       = require('../app');
const db        = require('../config/database');
const emailUtil = require('../utils/email');
const { signAccessToken } = require('../middleware/auth');

const SLUG         = 'zz-project-tasks-test';
const EMAIL_DOMAIN = '@project-tasks-test.crmtree.local';

let tenantId;
let admin, pm, worker, reader, external, controller, outsider;
let project, config, statusByName;
let assignmentEmailSpy;
const tokens = {};

const api = (method, url, user) =>
  request(app)[method](url).set('Authorization', `Bearer ${tokens[user.id]}`);
const tasksUrl = (suffix = '') => `/api/projects/${project.id}/tasks${suffix}`;

async function mkUser(local, { isAdmin = false, isExternal = false, canCreate = false } = {}) {
  const { rows: [user] } = await db.query(
    `INSERT INTO users (email, first_name, last_name, is_admin, is_active, tenant_id, is_external, can_create_projects)
     VALUES ($1, $2, 'Test', $3, TRUE, $4, $5, $6) RETURNING *`,
    [`${local}${EMAIL_DOMAIN}`, local, isAdmin, tenantId, isExternal, canCreate],
  );
  tokens[user.id] = signAccessToken(user);
  return user;
}

async function cleanup() {
  await db.query('DELETE FROM projects WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM project_field_definitions WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM project_task_statuses WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM project_task_types WHERE tenant_id = $1', [tenantId]);
  await db.query('DELETE FROM project_task_priorities WHERE tenant_id = $1', [tenantId]);
  await db.query(
    'DELETE FROM audit_logs WHERE user_id IN (SELECT id FROM users WHERE email LIKE $1)',
    [`%${EMAIL_DOMAIN}`],
  );
  await db.query('DELETE FROM users WHERE email LIKE $1', [`%${EMAIL_DOMAIN}`]);
}

async function createTask(body = {}) {
  const res = await api('post', tasksUrl(), pm).send({ name: 'Zadanie', ...body });
  expect(res.status).toBe(201);
  return res.body;
}

const patchTask = (user, task, body) => api('patch', tasksUrl(`/${task.id}`), user).send(body);

beforeAll(async () => {
  const { rows: [tenant] } = await db.query(
    `INSERT INTO tenants (name, slug, is_active) VALUES ('Project Tasks Test', $1, TRUE)
     ON CONFLICT (slug) DO UPDATE SET is_active = TRUE RETURNING id`,
    [SLUG],
  );
  tenantId = tenant.id;
  await db.query(
    `INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1, 'projects', TRUE)
     ON CONFLICT (tenant_id, feature) DO UPDATE SET is_enabled = TRUE`,
    [tenantId],
  );
  await cleanup();

  admin      = await mkUser('tadmin', { isAdmin: true });
  pm         = await mkUser('tpm', { canCreate: true });
  worker     = await mkUser('tworker');
  reader     = await mkUser('treader');
  external   = await mkUser('texternal', { isExternal: true });
  controller = await mkUser('tcontroller');
  outsider   = await mkUser('toutsider');

  config = (await api('get', '/api/projects/config', admin)).body;
  statusByName = Object.fromEntries(config.statuses.map((status) => [status.name, status.id]));

  project = (await api('post', '/api/projects', pm).send({ name: 'Test Zadań' })).body;
  const members = [
    { user_id: worker.id,     role: 'internal_participant', access_level: 'full' },
    { user_id: reader.id,     role: 'internal_participant', access_level: 'read' },
    { user_id: external.id,   role: 'external_participant', access_level: 'full' },
    { user_id: controller.id, role: 'controller' },
  ];
  for (const member of members) {
    await api('post', `/api/projects/${project.id}/members`, pm).send(member);
  }
});

afterAll(async () => {
  await cleanup();
  await db.query('DELETE FROM tenants WHERE slug = $1', [SLUG]);
});

beforeEach(async () => {
  await db.query('DELETE FROM project_tasks WHERE project_id = $1', [project.id]);
  assignmentEmailSpy = jest.spyOn(emailUtil, 'sendProjectTaskAssigned').mockResolvedValue();
});

afterEach(() => jest.restoreAllMocks());

describe('creating tasks', () => {
  test('PM creates tasks numbered consecutively, starting in the first "todo" status', async () => {
    const first = await createTask();
    const second = await createTask();
    expect(second.task_number).toBe(first.task_number + 1);
    expect(first.status_id).toBe(statusByName['Do zrobienia']);
    expect(first.parent_task_id).toBeNull();
  });

  test('a participant cannot create a task', async () => {
    expect((await api('post', tasksUrl(), worker).send({ name: 'X' })).status).toBe(403);
  });

  test('assignees must be project members', async () => {
    const res = await api('post', tasksUrl(), pm).send({ name: 'X', assignee_ids: [outsider.id] });
    expect(res.status).toBe(400);
  });

  test('new assignees are notified by email, the assigning PM is not', async () => {
    await createTask({ assignee_ids: [worker.id, pm.id] });
    expect(assignmentEmailSpy).toHaveBeenCalledTimes(1);
    expect(assignmentEmailSpy.mock.calls[0][0]).toMatchObject({ to: worker.email, projectName: 'Test Zadań' });
  });

  test('end date before start date is rejected', async () => {
    const res = await api('post', tasksUrl(), pm)
      .send({ name: 'X', start_date: '2026-10-10', end_date: '2026-10-01' });
    expect(res.status).toBe(400);
  });
});

describe('editing content', () => {
  test('a full-access participant edits only tasks assigned to them', async () => {
    const mine = await createTask({ assignee_ids: [worker.id] });
    const notMine = await createTask();
    expect((await patchTask(worker, mine, { description: 'Postęp' })).status).toBe(200);
    expect((await patchTask(worker, notMine, { description: 'Postęp' })).status).toBe(403);
  });

  test('a read-access participant edits nothing, not even the status', async () => {
    const task = await createTask({ assignee_ids: [reader.id] });
    expect((await patchTask(reader, task, { description: 'X' })).status).toBe(403);
    expect((await patchTask(reader, task, { status_id: statusByName['W toku'] })).status).toBe(403);
  });

  test('only the PM changes assignees and the parent task', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    expect((await patchTask(worker, task, { assignee_ids: [worker.id, reader.id] })).status).toBe(403);
    expect((await patchTask(pm, task, { assignee_ids: [worker.id, reader.id] })).status).toBe(200);
  });

  test('a task cannot be edited in a closed project', async () => {
    const task = await createTask();
    await api('post', `/api/projects/${project.id}/close`, pm);
    try {
      expect((await patchTask(pm, task, { name: 'Y' })).status).toBe(409);
      const detail = await api('get', tasksUrl(`/${task.id}`), pm);
      expect(detail.body.permissions).toEqual({
        can_edit_content: false, can_edit_structure: false, allowed_status_ids: [], can_review: false,
      });
    } finally {
      await api('post', `/api/projects/${project.id}/reopen`, pm);
    }
  });
});

describe('status transitions', () => {
  test('a participant moves an assigned task only along the matrix', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    const detail = await api('get', tasksUrl(`/${task.id}`), worker);
    expect(detail.body.permissions.allowed_status_ids).toEqual([statusByName['W toku']]);

    expect((await patchTask(worker, task, { status_id: statusByName['Zakończone'] })).status).toBe(403);
    expect((await patchTask(worker, task, { status_id: statusByName['W toku'] })).status).toBe(200);
  });

  test('a controller changes status on any task along the matrix but never edits content', async () => {
    const task = await createTask({ status_id: statusByName['Do weryfikacji'] });
    expect((await patchTask(controller, task, { name: 'Zmiana' })).status).toBe(403);
    expect((await patchTask(controller, task, { status_id: statusByName['Zakończone'] })).status).toBe(200);
    expect((await patchTask(controller, task, { status_id: statusByName['W toku'] })).status).toBe(403);
  });

  test('the PM and the tenant admin move a task to any status', async () => {
    const task = await createTask();
    expect((await patchTask(pm, task, { status_id: statusByName['Zakończone'] })).status).toBe(200);
    expect((await patchTask(admin, task, { status_id: statusByName['Do zrobienia'] })).status).toBe(200);
  });
});

describe('visibility', () => {
  test('an external participant sees only tasks assigned to them', async () => {
    const assigned = await createTask({ assignee_ids: [external.id] });
    const other = await createTask({ assignee_ids: [worker.id] });

    const list = await api('get', tasksUrl(), external);
    expect(list.body.map((task) => task.id)).toEqual([assigned.id]);
    expect((await api('get', tasksUrl(`/${other.id}`), external)).status).toBe(404);
    expect((await patchTask(external, other, { status_id: statusByName['W toku'] })).status).toBe(404);
  });

  test('"mine" narrows the list for an internal participant who otherwise sees everything', async () => {
    const mine = await createTask({ assignee_ids: [worker.id] });
    await createTask();
    expect((await api('get', tasksUrl(), worker)).body).toHaveLength(2);
    const onlyMine = await api('get', tasksUrl('?mine=true'), worker);
    expect(onlyMine.body.map((task) => task.id)).toEqual([mine.id]);
  });

  test('a non-member cannot reach the tasks at all', async () => {
    expect((await api('get', tasksUrl(), outsider)).status).toBe(404);
  });
});

describe('hierarchy', () => {
  test('a task cannot become a child of its own descendant or of a task from another project', async () => {
    const parent = await createTask();
    const child = await createTask({ parent_task_id: parent.id });
    expect(child.parent_task_id).toBe(parent.id);

    expect((await patchTask(pm, parent, { parent_task_id: child.id })).status).toBe(400);
    expect((await patchTask(pm, parent, { parent_task_id: parent.id })).status).toBe(400);

    const otherProject = (await api('post', '/api/projects', pm).send({ name: 'Inny Projekt' })).body;
    const foreign = (await api('post', `/api/projects/${otherProject.id}/tasks`, pm).send({ name: 'Obce' })).body;
    expect((await patchTask(pm, child, { parent_task_id: foreign.id })).status).toBe(400);
  });
});

describe('custom fields', () => {
  let budget, stage;

  beforeAll(async () => {
    const withBudget = await api('post', '/api/admin/project-config/fields', admin)
      .send({ name: 'Budżet', field_type: 'money' });
    const withStage = await api('post', '/api/admin/project-config/fields', admin)
      .send({ name: 'Etap', field_type: 'list', options: ['Analiza', 'Wdrożenie'] });
    budget = withBudget.body.field_definitions.find((field) => field.name === 'Budżet');
    stage = withStage.body.field_definitions.find((field) => field.name === 'Etap');
    await api('put', `/api/projects/${project.id}/fields`, pm).send({
      fields: [{ field_definition_id: budget.id, is_required: true }, { field_definition_id: stage.id }],
    });
  });

  afterAll(async () => {
    await api('put', `/api/projects/${project.id}/fields`, pm).send({ fields: [] });
  });

  test('a required field must be filled when the task is created', async () => {
    const res = await api('post', tasksUrl(), pm).send({ name: 'Bez budżetu' });
    expect(res.status).toBe(400);
  });

  test('values are validated against the field type', async () => {
    const validBudget = { amount: 1500.5, currency: 'PLN' };
    const badCurrency = await api('post', tasksUrl(), pm)
      .send({ name: 'X', custom_values: { [budget.id]: { amount: 10, currency: 'zł' } } });
    expect(badCurrency.status).toBe(400);

    const badOption = await api('post', tasksUrl(), pm)
      .send({ name: 'X', custom_values: { [budget.id]: validBudget, [stage.id]: 'Nieznany' } });
    expect(badOption.status).toBe(400);

    const created = await api('post', tasksUrl(), pm)
      .send({ name: 'X', custom_values: { [budget.id]: validBudget, [stage.id]: 'Analiza' } });
    expect(created.status).toBe(201);
    expect(created.body.custom_values).toEqual({ [budget.id]: validBudget, [stage.id]: 'Analiza' });

    const cleared = await patchTask(pm, created.body, { custom_values: { [stage.id]: null } });
    expect(cleared.body.custom_values).toEqual({ [budget.id]: validBudget });
  });
});

describe('review by the PM', () => {
  const review = (user, task, body) => api('post', tasksUrl(`/${task.id}/review`), user).send(body);
  const handOver = async (task) => {
    await patchTask(worker, task, { status_id: statusByName['W toku'] });
    const handed = await patchTask(worker, task, { status_id: statusByName['Do weryfikacji'] });
    expect(handed.status).toBe(200);
    return handed.body;
  };

  test('the assignee hands the task over; only the PM decides, and only while it waits', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    expect((await review(pm, task, { decision: 'accept' })).body.code).toBe('TASK_NOT_IN_REVIEW');

    const waiting = await handOver(task);
    expect(waiting.is_in_review).toBe(true);
    expect(waiting.permissions.can_review).toBe(false);
    expect((await api('get', tasksUrl(`/${task.id}`), pm)).body.permissions.can_review).toBe(true);

    const byWorker = await review(worker, task, { decision: 'accept' });
    expect(byWorker.status).toBe(403);
    expect(byWorker.body.code).toBe('TASK_REVIEW_PM_ONLY');
    expect((await review(pm, task, { decision: 'maybe' })).status).toBe(400);
  });

  test('a return needs a comment, sends the task back to work and tells the assignee in the task chat', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    await handOver(task);

    const silent = await review(pm, task, { decision: 'return', comment: '   ' });
    expect(silent.status).toBe(400);
    expect(silent.body.code).toBe('TASK_RETURN_COMMENT_REQUIRED');

    const returned = await review(pm, task, { decision: 'return', comment: 'Brakuje załącznika z wyceną' });
    expect(returned.status).toBe(200);
    expect(returned.body).toMatchObject({
      status_id: statusByName['W toku'], is_in_review: false, return_count: 1,
      last_return: { comment: 'Brakuje załącznika z wyceną' },
    });

    const thread = (await api('get', tasksUrl(`/${task.id}/messages`), worker)).body;
    expect(thread.at(-1)).toMatchObject({ body: 'Brakuje załącznika z wyceną', kind: 'review_return', author_id: pm.id });
    const unread = (await api('get', '/api/projects/unread-messages', worker)).body;
    expect(unread.projects.flatMap((entry) => entry.tasks)).toContainEqual({ task_id: task.id, unread: 1 });

    const history = (await api('get', tasksUrl(`/${task.id}/history`), pm)).body;
    expect(history[0]).toMatchObject({ review_decision: 'returned', review_comment: 'Brakuje załącznika z wyceną' });
  });

  test('two decisions sent at once end as one', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    await handOver(task);

    const answers = await Promise.all([
      review(pm, task, { decision: 'return', comment: 'Popraw' }),
      review(pm, task, { decision: 'return', comment: 'Popraw' }),
    ]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409).body.code).toBe('TASK_NOT_IN_REVIEW');
    const { rows: [counted] } = await db.query(
      'SELECT count(*)::int AS decisions FROM project_task_reviews WHERE task_id = $1', [task.id],
    );
    expect(counted.decisions).toBe(1);
  });

  test('accepting closes the task and records when; returns stay counted', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    await handOver(task);
    await review(pm, task, { decision: 'return', comment: 'Popraw daty' });
    await patchTask(worker, task, { status_id: statusByName['Do weryfikacji'] });

    const accepted = await review(pm, task, { decision: 'accept' });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      status_id: statusByName['Zakończone'], status_category: 'done', return_count: 1,
    });
    const { rows: [stored] } = await db.query('SELECT completed_at FROM project_tasks WHERE id = $1', [task.id]);
    expect(stored.completed_at).not.toBeNull();
    const { rows: decisions } = await db.query(
      'SELECT decision FROM project_task_reviews WHERE task_id = $1 ORDER BY created_at', [task.id],
    );
    expect(decisions.map((row) => row.decision)).toEqual(['returned', 'accepted']);
  });
});

describe('team ranking', () => {
  const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
  const ranking = (user, params = `from=${isoDay(-40)}&to=${isoDay(1)}`) => api('get', `/api/projects/ranking?${params}`, user);
  const rowOf = (response, user) => response.body.people.find((person) => person.user_id === user.id)
    || { completed: 0, overdue: 0, returns: 0, on_time_percent: null };
  const review = (task, body) => api('post', tasksUrl(`/${task.id}/review`), pm).send(body);
  // A task with a past due date as it would really exist: created while the date was still ahead.
  const createEarlier = async (body) => {
    const task = await createTask(body);
    await db.query("UPDATE project_tasks SET created_at = now() - interval '60 days' WHERE id = $1", [task.id]);
    return task;
  };
  const handOver = async (task) => {
    await patchTask(worker, task, { status_id: statusByName['W toku'] });
    await patchTask(worker, task, { status_id: statusByName['Do weryfikacji'] });
  };

  test('counts accepted tasks, punctuality with the hour, overdue tasks and returns per person', async () => {
    const before = rowOf(await ranking(pm), worker);

    const late = await createEarlier({ assignee_ids: [worker.id], end_date: isoDay(-2) });
    await handOver(late);
    await review(late, { decision: 'accept' });

    const onTime = await createTask({ assignee_ids: [worker.id], end_date: isoDay(3), end_time: '12:00' });
    await handOver(onTime);
    await review(onTime, { decision: 'return', comment: 'Popraw' });
    await patchTask(worker, onTime, { status_id: statusByName['Do weryfikacji'] });
    await review(onTime, { decision: 'accept' });

    await createEarlier({ assignee_ids: [worker.id], end_date: isoDay(-5) });

    const response = await ranking(pm);
    expect(response.status).toBe(200);
    const after = rowOf(response, worker);
    expect(after.display_name).toBeTruthy();
    expect(after.completed - before.completed).toBe(2);
    expect(after.overdue - before.overdue).toBe(1);
    expect(after.returns - before.returns).toBe(1);
    expect(after.on_time_percent).toBeGreaterThan(0);
    expect(after.on_time_percent).toBeLessThan(100);
    expect(after.on_time_sample - (before.on_time_sample ?? 0)).toBe(2);

    // A period before any of it: nothing completed or returned then.
    const earlier = rowOf(await ranking(pm, `from=${isoDay(-400)}&to=${isoDay(-300)}`), worker);
    expect(earlier.completed).toBe(0);
    expect(earlier.returns).toBe(0);
  });

  test('the picture of the period: finished on time and late, moved due dates, open and overdue, per project', async () => {
    // Earlier tests may have left tasks behind: every number is checked as a change.
    const before = (await ranking(pm)).body;
    const beforeProject = before.project_rows.find((row) => row.id === project.id);
    const beforeWorker = rowOf({ body: before }, worker);

    const late = await createEarlier({ assignee_ids: [worker.id], end_date: isoDay(-2) });
    await handOver(late);
    await review(late, { decision: 'accept' });
    const moved = await createEarlier({ assignee_ids: [worker.id], end_date: isoDay(-5) });
    await patchTask(pm, moved, { end_date: isoDay(4), end_date_change_reason: 'Klient przesunął odbiór' });
    await createEarlier({ assignee_ids: [worker.id], end_date: isoDay(-3) });

    const { body } = await ranking(pm);
    const change = (key) => body.summary[key] - before.summary[key];
    expect(['completed', 'completed_on_time', 'completed_late', 'moved', 'moved_with_reason', 'overdue', 'open'].map(change))
      .toEqual([1, 0, 1, 1, 1, 1, 2]);
    expect(body.summary.average_days_late).toBeGreaterThan(1);
    expect(body.summary.at_risk_threshold_days).toEqual(expect.any(Number));
    expect(body.summary.previous).toMatchObject({ completed: 0, moved: 0 });

    expect(body.weeks).toHaveLength(5);
    const lateThisWeek = (data) => data.weeks.at(-1).late;
    expect(lateThisWeek(body) - lateThisWeek(before)).toBe(1);

    const projectRow = body.project_rows.find((row) => row.id === project.id);
    expect(projectRow).toMatchObject({ key: project.key, name: project.name });
    expect(projectRow.pm_names).toBeTruthy();
    expect(projectRow.moved - beforeProject.moved).toBe(1);
    expect(projectRow.overdue - beforeProject.overdue).toBe(1);
    expect(projectRow.progress_percent).toBeGreaterThan(0);
    expect(projectRow.progress_percent).toBeLessThan(100);

    expect(body.deadline_moves[0]).toMatchObject({
      task_id: moved.id, previous_end_date: isoDay(-5), new_end_date: isoDay(4), days_moved: 9,
      reason: 'Klient przesunął odbiór', project_key: project.key,
    });
    const workerRow = rowOf({ body }, worker);
    expect(workerRow.moved - (beforeWorker.moved ?? 0)).toBe(1);
    expect(workerRow.open - (beforeWorker.open ?? 0)).toBe(2);
  });

  test('a due date that had already passed when the task was created is no deadline', async () => {
    const before = (await ranking(pm)).body.summary;
    const bornLate = await createTask({ assignee_ids: [worker.id], end_date: isoDay(-4) });
    expect((await ranking(pm)).body.summary.overdue - before.overdue).toBe(0);

    await handOver(bornLate);
    await review(bornLate, { decision: 'accept' });
    const after = (await ranking(pm)).body.summary;
    expect(after.completed - before.completed).toBe(1);
    expect(after.completed_late - before.completed_late).toBe(0);
  });

  test('the whole team sees it with names; an external account and a stranger do not', async () => {
    await createEarlier({ assignee_ids: [worker.id], end_date: isoDay(-5) });
    const forWorker = await ranking(worker);
    expect(forWorker.status).toBe(200);
    expect(forWorker.body.people.length).toBeGreaterThan(0);
    expect(forWorker.body.projects).toEqual([{ id: project.id, key: project.key, name: project.name }]);
    const otherProject = '00000000-0000-4000-8000-000000000000';
    expect((await ranking(worker, `from=${isoDay(-40)}&to=${isoDay(1)}&project_id=${otherProject}`)).body.people).toEqual([]);

    const forExternal = await ranking(external);
    expect(forExternal.status).toBe(403);
    expect(forExternal.body.code).toBe('RANKING_FORBIDDEN');

    expect((await ranking(outsider)).body.people).toEqual([]);
    expect((await ranking(pm, `from=${isoDay(1)}&to=${isoDay(-1)}`)).body.code).toBe('RANKING_PERIOD_INVALID');
    expect((await ranking(pm, 'from=yesterday&to=today')).status).toBe(400);
  });
});

describe('error codes', () => {
  // The message stays as it is (not translated); the code is what the web and
  // the mobile app turn into a text in the user's language.
  test('what a person can run into carries a stable code next to the message', async () => {
    const missing = await api('get', tasksUrl('/00000000-0000-4000-8000-000000000000'), pm);
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: 'Nie znaleziono zadania', code: 'TASK_NOT_FOUND' });

    const noTime = await api('post', tasksUrl(), pm).send({ name: 'X', end_time: '10:00' });
    expect(noTime.body.code).toBe('TASK_TIME_NEEDS_DATE');

    const notPm = await api('post', tasksUrl(), worker).send({ name: 'X' });
    expect(notPm.status).toBe(403);
    expect(notPm.body.code).toBe('TASK_CREATE_PM_ONLY');

    const outsiderView = await api('get', `/api/projects/${project.id}`, outsider);
    expect(outsiderView.body).toMatchObject({ code: 'PROJECT_NOT_FOUND' });
  });
});

describe('hour of a task', () => {
  test('is optional, needs a due date and goes away with it', async () => {
    const created = await api('post', tasksUrl(), pm).send({ name: 'Spotkanie', end_date: '2031-03-10', end_time: '14:30' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ end_date: '2031-03-10', end_time: '14:30' });
    expect((await createTask({ end_date: '2031-03-10' })).end_time).toBeNull();

    expect((await api('post', tasksUrl(), pm).send({ name: 'X', end_time: '10:00' })).status).toBe(400);
    expect((await api('post', tasksUrl(), pm).send({ name: 'X', end_date: '2031-03-10', end_time: '25:00' })).status).toBe(400);

    const moved = await patchTask(pm, created.body, { end_time: '08:15' });
    expect(moved.body.end_time).toBe('08:15');
    const cleared = await patchTask(pm, created.body, { end_date: null });
    expect(cleared.body).toMatchObject({ end_date: null, end_time: null });
    expect((await patchTask(pm, created.body, { end_time: '09:00' })).status).toBe(400);
  });

  test('a reminder relative to the due date fires at the hour of the task, 09:00 without one', async () => {
    const reminderOf = async (task) => (await db.query(
      `SELECT to_char(reminder_at AT TIME ZONE 'Europe/Warsaw', 'YYYY-MM-DD HH24:MI') AS at FROM project_tasks WHERE id = $1`,
      [task.id],
    )).rows[0].at;

    const timed = (await api('post', tasksUrl(), pm)
      .send({ name: 'Z godziną', end_date: '2031-03-10', end_time: '14:30', reminder_type: '1d_before' })).body;
    expect(await reminderOf(timed)).toBe('2031-03-09 14:30');
    await patchTask(pm, timed, { end_time: '16:00' });
    expect(await reminderOf(timed)).toBe('2031-03-09 16:00');
    await patchTask(pm, timed, { end_time: null });
    expect(await reminderOf(timed)).toBe('2031-03-09 09:00');
  });
});

describe('chat', () => {
  test('a corrected message shows its earlier wording to the PM only; after 24 hours it cannot be changed', async () => {
    const url = `/api/projects/${project.id}/messages`;
    const posted = (await api('post', url, worker).send({ body: 'Wycena: 12 400 zł' })).body;
    await api('patch', `${url}/${posted.id}`, worker).send({ body: 'Wycena: 14 900 zł' });

    const find = async (user) => (await api('get', url, user)).body.find((message) => message.id === posted.id);
    expect((await find(pm)).previous_versions).toEqual([
      expect.objectContaining({ body: 'Wycena: 12 400 zł' }),
    ]);
    expect((await find(worker)).previous_versions).toBeUndefined();
    expect((await find(reader)).previous_versions).toBeUndefined();

    await db.query("UPDATE project_messages SET created_at = now() - interval '25 hours' WHERE id = $1", [posted.id]);
    const late = await api('patch', `${url}/${posted.id}`, worker).send({ body: 'Za późno' });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('CHAT_MESSAGE_TOO_OLD');
    expect((await api('delete', `${url}/${posted.id}`, worker)).body.code).toBe('CHAT_MESSAGE_TOO_OLD');
    await db.query('DELETE FROM project_messages WHERE id = $1', [posted.id]);
  });

  test('the author corrects an own message or takes it back; nobody else can', async () => {
    const url = `/api/projects/${project.id}/messages`;
    const { rows: [general] } = await db.query(
      `INSERT INTO project_messages (tenant_id, project_id, author_id, body, created_at)
       VALUES ($1, $2, $3, 'Spotkanie o 10', now() + interval '1 minute') RETURNING id`,
      [tenantId, project.id, pm.id],
    );
    const unreadOf = async (user) => (await api('get', '/api/projects/unread-messages', user)).body.total;
    const before = await unreadOf(worker);

    const byOther = await api('patch', `${url}/${general.id}`, worker).send({ body: 'Zmiana' });
    expect(byOther.status).toBe(403);
    expect(byOther.body.code).toBe('CHAT_MESSAGE_NOT_OWN');

    const edited = await api('patch', `${url}/${general.id}`, pm).send({ body: 'Spotkanie o 11' });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ body: 'Spotkanie o 11', is_deleted: false });
    expect(edited.body.edited_at).not.toBeNull();

    expect((await api('delete', `${url}/${general.id}`, worker)).status).toBe(403);
    expect((await api('delete', `${url}/${general.id}`, pm)).status).toBe(204);
    const thread = (await api('get', url, worker)).body;
    expect(thread.find((message) => message.id === general.id)).toMatchObject({ body: '', is_deleted: true });
    expect(await unreadOf(worker)).toBe(before - 1);

    // What it said before stays for whoever manages the project — and only for them.
    const { rows: versions } = await db.query('SELECT body FROM project_message_versions WHERE message_id = $1', [general.id]);
    expect(versions).toEqual([{ body: 'Spotkanie o 10' }]);

    const again = await api('patch', `${url}/${general.id}`, pm).send({ body: 'Jeszcze raz' });
    expect(again.status).toBe(404);
    expect(again.body.code).toBe('CHAT_MESSAGE_NOT_FOUND');
    await db.query('DELETE FROM project_messages WHERE id = $1', [general.id]);
  });

  test('members talk in the project thread; a non-member cannot read it', async () => {
    const posted = await api('post', `/api/projects/${project.id}/messages`, reader).send({ body: 'Dzień dobry' });
    expect(posted.status).toBe(201);
    expect(posted.body).toMatchObject({ body: 'Dzień dobry', author_id: reader.id });

    const thread = await api('get', `/api/projects/${project.id}/messages`, external);
    expect(thread.body.map((message) => message.body)).toEqual(['Dzień dobry']);
    expect((await api('get', `/api/projects/${project.id}/messages`, outsider)).status).toBe(404);
  });

  test('a task thread is separate and as visible as the task', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    await api('post', tasksUrl(`/${task.id}/messages`), worker).send({ body: 'Pytanie do zadania' });

    const taskThread = await api('get', tasksUrl(`/${task.id}/messages`), pm);
    expect(taskThread.body.map((message) => message.body)).toEqual(['Pytanie do zadania']);
    const projectThread = await api('get', `/api/projects/${project.id}/messages`, pm);
    expect(projectThread.body.map((message) => message.body)).not.toContain('Pytanie do zadania');

    expect((await api('get', tasksUrl(`/${task.id}/messages`), external)).status).toBe(404);
    expect((await api('post', tasksUrl(`/${task.id}/messages`), external).send({ body: 'x' })).status).toBe(404);
  });

  test('an empty message is rejected', async () => {
    expect((await api('post', `/api/projects/${project.id}/messages`, pm).send({ body: '   ' })).status).toBe(400);
  });

  const unreadOf = async (user) => {
    const summary = (await api('get', '/api/projects/unread-messages', user)).body;
    return summary.projects.find((entry) => entry.project_id === project.id)
      || { unread: 0, general_unread: 0, tasks: [] };
  };
  const markProjectRead = (user, body = {}) =>
    api('put', `/api/projects/${project.id}/messages/read`, user).send(body);

  test('a new message is unread for the other members until they open the thread', async () => {
    await markProjectRead(worker);
    await markProjectRead(pm);
    const posted = await api('post', `/api/projects/${project.id}/messages`, pm).send({ body: 'Nowy termin' });

    expect((await unreadOf(worker)).general_unread).toBe(1);
    expect((await unreadOf(pm)).general_unread).toBe(0);
    const total = (await api('get', '/api/projects/unread-messages', worker)).body.total;
    expect(total).toBeGreaterThanOrEqual(1);

    expect((await markProjectRead(worker, { last_message_id: posted.body.id })).status).toBe(204);
    expect((await unreadOf(worker)).general_unread).toBe(0);
    expect((await markProjectRead(outsider)).status).toBe(404);
    expect((await markProjectRead(worker, { last_message_id: 'x' })).status).toBe(400);
  });

  test('own message shows who has read it and when everyone has', async () => {
    const posted = await api('post', `/api/projects/${project.id}/messages`, pm).send({ body: 'Czy wszyscy widzą?' });
    expect(posted.body).toMatchObject({ read_by: [], is_read_by_all: false });
    const find = async () => (await api('get', `/api/projects/${project.id}/messages`, pm)).body
      .find((message) => message.id === posted.body.id);

    await markProjectRead(worker);
    const afterOne = await find();
    expect(afterOne.read_by.map((reader_) => reader_.user_id)).toEqual([worker.id]);
    expect(afterOne.is_read_by_all).toBe(false);

    for (const member of [reader, external, controller]) await markProjectRead(member);
    const afterAll_ = await find();
    expect(afterAll_.read_by).toHaveLength(4);
    expect(afterAll_.is_read_by_all).toBe(true);
  });

  test('a marker set to an older message leaves newer ones unread and never moves back', async () => {
    await markProjectRead(worker);
    const first = await api('post', `/api/projects/${project.id}/messages`, pm).send({ body: 'Pierwsza' });
    await api('post', `/api/projects/${project.id}/messages`, pm).send({ body: 'Druga' });

    await markProjectRead(worker, { last_message_id: first.body.id });
    expect((await unreadOf(worker)).general_unread).toBe(1);
    await markProjectRead(worker);
    await markProjectRead(worker, { last_message_id: first.body.id });
    expect((await unreadOf(worker)).general_unread).toBe(0);
  });

  test('a task thread is counted apart and only for those who see the task', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    await api('post', tasksUrl(`/${task.id}/messages`), pm).send({ body: 'Do zadania' });

    const workerUnread = await unreadOf(worker);
    expect(workerUnread.tasks).toContainEqual({ task_id: task.id, unread: 1 });
    expect((await unreadOf(external)).tasks.map((entry) => entry.task_id)).not.toContain(task.id);

    expect((await api('put', tasksUrl(`/${task.id}/messages/read`), external).send({})).status).toBe(404);
    expect((await api('put', tasksUrl(`/${task.id}/messages/read`), worker).send({})).status).toBe(204);
    expect((await unreadOf(worker)).tasks.map((entry) => entry.task_id)).not.toContain(task.id);
  });

  test('a new message is pushed to the others in the thread with their unread total as the icon badge', async () => {
    const projectMessageService = require('../services/projectMessageService');
    const task = await createTask({ assignee_ids: [worker.id] });
    for (const member of [worker, reader, external, controller]) await markProjectRead(member);
    const calls = [];
    const push = { isConfigured: () => true, sendToUsers: async (call) => { calls.push(call); } };

    const posted = await api('post', tasksUrl(`/${task.id}/messages`), pm).send({ body: 'Proszę o wycenę' });
    await projectMessageService.notifyNewMessage({
      tenantId, project, task, author: pm, message: posted.body, push,
    });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.kind).toBe('projectMessage');
    // The external participant is not assigned to the task, so the thread is not theirs.
    expect([...call.userIds].sort()).toEqual([worker.id, reader.id, controller.id].sort());
    expect(call.params).toMatchObject({
      threadName: `${project.key}-${task.task_number} ${task.name}`, excerpt: 'Proszę o wycenę',
    });
    expect(call.data).toEqual({ source_type: 'project_message', project_id: project.id, task_id: task.id });
    // The app clears a read thread's notifications by the opening of this tag.
    expect(call.tag).toBe(`project_message:${project.id}:${task.id}:${posted.body.id}`);
    expect(call.badgeByUserId[worker.id]).toBe((await api('get', '/api/projects/unread-messages', worker)).body.total);

    const unconfigured = { isConfigured: () => false, sendToUsers: async () => { throw new Error('must not send'); } };
    await projectMessageService.notifyNewMessage({ tenantId, project, author: pm, message: posted.body, push: unconfigured });
  });
});

describe('external account', () => {
  test('is refused outside the Projects, auth, profile and settings APIs', async () => {
    expect((await api('get', '/api/groups', external)).status).toBe(403);
    expect((await api('get', '/api/admin/users', external)).status).toBe(403);
    expect((await api('get', '/api/auth/me', external)).status).toBe(200);
    expect((await api('get', '/api/projects', external)).status).toBe(200);
    expect((await api('get', '/api/groups', worker)).status).not.toBe(403);
  });
});

describe('history', () => {
  test('records creation and each change with before/after values', async () => {
    const task = await createTask();
    await patchTask(pm, task, { name: 'Nowa nazwa', status_id: statusByName['W toku'] });

    const history = await api('get', tasksUrl(`/${task.id}/history`), pm);
    expect(history.status).toBe(200);
    expect(history.body.map((entry) => entry.action)).toEqual(['project_task_updated', 'project_task_created']);
    expect(history.body[0].before_state).toEqual({ name: 'Zadanie', status_id: statusByName['Do zrobienia'] });
    expect(history.body[0].after_state).toEqual({ name: 'Nowa nazwa', status_id: statusByName['W toku'] });
  });

  test('a request that changes nothing leaves no history entry', async () => {
    const task = await createTask();
    await patchTask(pm, task, { name: 'Zadanie' });
    const history = await api('get', tasksUrl(`/${task.id}/history`), pm);
    expect(history.body).toHaveLength(1);
  });
});

describe('reporting a task as ready for review', () => {
  const pushService = require('../services/pushService');
  let secondPm;
  let sendMailSpy, pushSpy;

  const reviewMails = () => sendMailSpy.mock.calls.map(([mail]) => mail)
    .filter((mail) => /do weryfikacji|ready for review/i.test(mail.subject));
  const reviewPushes = () => pushSpy.mock.calls.map(([push]) => push)
    .filter((push) => push.kind === 'projectTaskReadyForReview');

  beforeAll(async () => {
    secondPm = await mkUser('tpm2');
    await db.query("UPDATE users SET locale = 'en' WHERE id = $1", [secondPm.id]);
    await api('post', `/api/projects/${project.id}/members`, pm).send({ user_id: secondPm.id, role: 'pm' });
  });

  afterAll(async () => {
    await api('delete', `/api/projects/${project.id}/members/${secondPm.id}`, pm);
  });

  beforeEach(() => {
    sendMailSpy = jest.spyOn(emailUtil, 'sendMail').mockResolvedValue();
    pushSpy = jest.spyOn(pushService, 'sendToUsers').mockResolvedValue({ sent: 0 });
  });

  test('a participant reporting a task notifies every PM by e-mail and push, each in their language', async () => {
    const task = await createTask({ assignee_ids: [worker.id], status_id: statusByName['W toku'], end_date: '2026-12-01' });
    sendMailSpy.mockClear();
    pushSpy.mockClear();

    expect((await patchTask(worker, task, { status_id: statusByName['Do weryfikacji'] })).status).toBe(200);

    const mails = reviewMails();
    expect(mails.map((mail) => mail.to).sort()).toEqual([pm.email, secondPm.email].sort());
    expect(mails.find((mail) => mail.to === pm.email).subject).toMatch(/^\[CRMtree\] Zadanie do weryfikacji: /);
    expect(mails.find((mail) => mail.to === secondPm.email).subject).toMatch(/^\[CRMtree\] Task ready for review: /);
    expect(mails[0].html).toContain(`/projects/${project.id}?task=${task.id}`);

    const [push] = reviewPushes();
    expect(push.userIds.sort()).toEqual([pm.id, secondPm.id].sort());
    expect(push.data).toEqual({ source_type: 'project_task', project_id: project.id, task_id: task.id });
    expect(push.params).toMatchObject({ taskName: 'Zadanie', projectName: 'Test Zadań' });
  });

  test('the PM who moves the task is not notified, the other PM is', async () => {
    const task = await createTask({ status_id: statusByName['W toku'] });
    expect((await patchTask(pm, task, { status_id: statusByName['Do weryfikacji'] })).status).toBe(200);
    expect(reviewMails().map((mail) => mail.to)).toEqual([secondPm.email]);
    expect(reviewPushes()[0].userIds).toEqual([secondPm.id]);
  });

  test('other status changes and other edits notify nobody', async () => {
    const task = await createTask({ assignee_ids: [worker.id] });
    await patchTask(worker, task, { status_id: statusByName['W toku'] });
    await patchTask(worker, task, { name: 'Inna nazwa' });
    expect(reviewMails()).toEqual([]);
    await patchTask(worker, task, { status_id: statusByName['Do weryfikacji'] });
    sendMailSpy.mockClear();
    pushSpy.mockClear();

    expect((await patchTask(controller, task, { status_id: statusByName['W toku'] })).status).toBe(200);
    await patchTask(pm, task, { status_id: statusByName['Zakończone'] });
    expect(reviewMails()).toEqual([]);
    expect(reviewPushes()).toEqual([]);
  });

  test('a failing mail server does not break the status change', async () => {
    sendMailSpy.mockRejectedValue(new Error('SMTP down'));
    const task = await createTask({ assignee_ids: [worker.id], status_id: statusByName['W toku'] });
    const res = await patchTask(worker, task, { status_id: statusByName['Do weryfikacji'] });
    expect(res.status).toBe(200);
    expect(res.body.status_id).toBe(statusByName['Do weryfikacji']);
  });
});
