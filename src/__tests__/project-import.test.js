'use strict';

const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');

const tenantIds = [];

async function createTenant(label) {
  const slug = `zz-project-import-${label}-${Date.now()}`;
  const { rows: [tenant] } = await db.query(
    "INSERT INTO tenants (name, slug, default_locale) VALUES ($1,$1,'pl') RETURNING id", [slug]);
  tenantIds.push(tenant.id);
  await db.query(`INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1,'projects',true)
    ON CONFLICT (tenant_id, feature) DO UPDATE SET is_enabled = true`, [tenant.id]);
  return tenant.id;
}

async function createUser(tenantId, name, columns = {}) {
  const values = { is_admin: false, crm_role: 'salesperson', is_external: false, can_create_projects: false, ...columns };
  const { rows: [user] } = await db.query(`INSERT INTO users
    (tenant_id, email, first_name, last_name, is_active, is_admin, crm_role, is_external, can_create_projects)
    VALUES ($1,$2,$3,'Test',true,$4,$5,$6,$7) RETURNING *`,
  [tenantId, `${name}-${tenantId}@project-import.test`, name,
    values.is_admin, values.crm_role, values.is_external, values.can_create_projects]);
  return { ...user, token: signAccessToken(user) };
}

function importCsv(token, csv) {
  return request(app).post('/api/crm/import/projects')
    .set('Authorization', `Bearer ${token}`)
    .attach('file', Buffer.isBuffer(csv) ? csv : Buffer.from(csv, 'utf8'), 'projects.csv');
}

async function downloadTemplate(token) {
  const res = await request(app).get('/api/crm/import/template/projects')
    .set('Authorization', `Bearer ${token}`).buffer(true)
    .parse((response, callback) => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { data += chunk; });
      response.on('end', () => callback(null, data));
    });
  return { status: res.status, text: String(res.body || '').replace(/^\uFEFF/, '') };
}

const csvOf = (...rows) => rows.map((row) => row.join(';')).join('\n');

async function readTasks(projectName) {
  const { rows } = await db.query(
    `SELECT t.*, s.name AS status, ty.name AS type, pr.name AS priority, parent.name AS parent_name,
            t.start_date::text, t.end_date::text, to_char(t.end_time,'HH24:MI') AS end_time,
            t.completed_at,
            (t.completed_at AT TIME ZONE 'Europe/Warsaw')::date::text AS completed_date,
            ARRAY(SELECT a.user_id FROM project_task_assignees a WHERE a.task_id = t.id) AS assignees
     FROM project_tasks t JOIN projects p ON p.id = t.project_id
     JOIN project_task_statuses s ON s.id = t.status_id
     LEFT JOIN project_task_types ty ON ty.id = t.type_id
     LEFT JOIN project_task_priorities pr ON pr.id = t.priority_id
     LEFT JOIN project_tasks parent ON parent.id = t.parent_task_id
     WHERE p.name = $1 AND p.tenant_id = $2 ORDER BY t.task_number`, [projectName, tenantId]);
  return rows;
}
const findProject = async (name) => (await db.query(
  'SELECT *, start_date::text, end_date::text FROM projects WHERE name = $1 AND tenant_id = $2', [name, tenantId])).rows[0];

let tenantId;
let admin;
let worker;
let external;
let controller;

beforeAll(async () => {
  tenantId = await createTenant('owner');
  admin = await createUser(tenantId, 'admin', { is_admin: true, crm_role: 'sales_manager' });
  worker = await createUser(tenantId, 'worker');
  external = await createUser(tenantId, 'external', { is_external: true, crm_role: null });
  controller = await createUser(tenantId, 'controller');
  await db.query("INSERT INTO crm_partners (company, nip, tenant_id) VALUES ('Partner','PL527-010-33-91',$1)", [tenantId]);
  await db.query("INSERT INTO crm_leads (company, nip, tenant_id, assigned_to) VALUES ('Lead','5260001246',$1,$2)", [tenantId, admin.id]);
  await db.query(`INSERT INTO project_field_definitions (tenant_id, name, field_type, options)
    VALUES ($1,'Etap wdrożenia','list','["Analiza","Start"]'), ($1,'Budżet','money','[]')`, [tenantId]);
});

afterAll(async () => {
  for (const table of ['projects', 'crm_leads', 'crm_partners', 'crm_import_logs', 'audit_logs',
    'project_field_definitions', 'project_task_statuses', 'project_task_types', 'project_task_priorities',
    'app_settings', 'users']) {
    await db.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::uuid[])`, [tenantIds]).catch(() => {});
  }
  await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenantIds]).catch(() => {});
});

describe('projects template', () => {
  test('lists the project dictionaries and imports as it is', async () => {
    const { status, text } = await downloadTemplate(admin.token);
    expect(status).toBe(200);
    const header = text.split('\n')[0];
    expect(header).toContain('task_status[Do zrobienia|W toku|Do weryfikacji|Zakończone]');
    expect(header).toContain('task_priority[Niski|Średni|Wysoki|Krytyczny]');
    expect(header).toContain('field:Etap wdrożenia[Analiza|Start]');

    const res = await importCsv(admin.token, text);
    expect(res.body.errors).toEqual([]);
    expect(res.body).toMatchObject({ projects_imported: 1, tasks_imported: 3, imported: 3, skipped: 0 });

    const tasks = await readTasks('Wdrożenie CRM - Przykładowy Klient');
    expect(tasks.map((task) => task.status)).toEqual(['Zakończone', 'W toku', 'Do zrobienia']);
    expect(tasks.map((task) => task.parent_name)).toEqual([null, null, 'Konfiguracja systemu']);
    expect(tasks.map((task) => task.task_number)).toEqual([1, 2, 3]);
    expect(tasks[0]).toMatchObject({ end_time: '10:00', completed_date: tasks[0].end_date, assignees: [admin.id] });
    expect(tasks[0].completed_date < new Date().toISOString().slice(0, 10)).toBe(true);
  });

  test('a status renamed by the admin is the one in the template', async () => {
    await db.query("UPDATE project_task_statuses SET name = 'Zrobione' WHERE tenant_id = $1 AND name = 'Zakończone'", [tenantId]);
    const { text } = await downloadTemplate(admin.token);
    expect(text.split('\n')[0]).toContain('|Zrobione]');
    await db.query("UPDATE project_task_statuses SET name = 'Zakończone' WHERE tenant_id = $1 AND name = 'Zrobione'", [tenantId]);
  });

  test('needs the right to create projects and the module switched on', async () => {
    expect((await downloadTemplate(worker.token)).status).toBe(403);
    expect((await importCsv(worker.token, 'project_name;task_name\nA;B')).body.code).toBe('PROJECT_CREATE_FORBIDDEN');
    const otherTenant = await createTenant('off');
    await db.query("UPDATE tenant_features SET is_enabled = false WHERE tenant_id = $1 AND feature = 'projects'", [otherTenant]);
    const otherAdmin = await createUser(otherTenant, 'admin', { is_admin: true });
    expect((await downloadTemplate(otherAdmin.token)).status).toBe(403);
  });
});

describe('importing projects', () => {
  test('keeps the project data, the team, the company and the custom fields', async () => {
    const res = await importCsv(admin.token, csvOf(
      ['project_name', 'project_description', 'project_status', 'project_start_date', 'project_end_date', 'project_company_nip',
        'project_internal_participants', 'project_external_participants', 'project_controllers',
        'task_id', 'parent_task_id', 'task_name', 'task_status', 'task_type', 'task_priority', 'task_assignees', 'field:Etap wdrożenia', 'field:Budżet'],
      ['Pełny', 'Opis', 'closed', '01.02.2027', '2027-03-31', '5270103391',
        `${worker.email}:read`, external.email, controller.email,
        'b', 'a', 'Podzadanie', 'w toku', 'spotkanie', 'WYSOKI', `${worker.email}|${external.email}`, 'analiza', '1 200,50 pln'],
      ['Pełny', '', '', '', '', '', '', '', '', 'a', '', 'Nadrzędne', '', '', '', '', '', ''],
    ));
    expect(res.body.errors).toEqual([]);

    const project = await findProject('Pełny');
    expect(project).toMatchObject({ description: 'Opis', status: 'closed', closed_by: admin.id, start_date: '2027-02-01', end_date: '2027-03-31', lead_id: null });
    expect(project.partner_id).toBeTruthy();
    const { rows: members } = await db.query('SELECT user_id, role, access_level FROM project_members WHERE project_id = $1', [project.id]);
    expect(members).toEqual(expect.arrayContaining([
      { user_id: admin.id, role: 'pm', access_level: 'full' },
      { user_id: worker.id, role: 'internal_participant', access_level: 'read' },
      { user_id: external.id, role: 'external_participant', access_level: 'full' },
      { user_id: controller.id, role: 'controller', access_level: 'read' },
    ]));
    const [child, parent] = await readTasks('Pełny');
    expect(child).toMatchObject({ status: 'W toku', type: 'Spotkanie', priority: 'Wysoki', parent_name: 'Nadrzędne' });
    expect(Object.values(child.custom_values)).toEqual(expect.arrayContaining(['Analiza', { amount: 1200.5, currency: 'PLN' }]));
    expect(parent.status).toBe('Do zrobienia');

    const { rows: history } = await db.query(
      "SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'project_task_created' AND metadata->>'task_id' = $2", [tenantId, child.id]);
    expect(history).toHaveLength(1);
  });

  test('a status outside the dictionary rejects its project only', async () => {
    const res = await importCsv(admin.token, csvOf(
      ['project_name', 'task_name', 'task_status'],
      ['Zły', 'Pierwsze', 'W toku'], ['Zły', 'Drugie', 'done'], ['Dobry', 'Zadanie', 'Zakończone'],
    ));
    expect(res.body).toMatchObject({ projects_imported: 1, imported: 1, skipped: 2, errors_count: 1 });
    expect(res.body.errors[0]).toMatchObject({
      row: 3, company: 'Zły', field: 'task_status', code: 'NOT_IN_DICTIONARY',
      params: { value: 'done', allowed: 'Do zrobienia, W toku, Do weryfikacji, Zakończone' },
    });
    expect(await findProject('Zły')).toBeUndefined();
    // No completion date given: the task must not count as completed today.
    expect((await readTasks('Dobry'))[0].completed_at).toBeNull();
  });

  test('a file saved by Excel in the Windows code page keeps Polish letters', async () => {
    const csv = Buffer.from('project_name;task_name;task_status\nExcel;Zadanie;Zako\xF1czone', 'latin1');
    const res = await importCsv(admin.token, csv);
    expect(res.body.errors).toEqual([]);
    expect((await readTasks('Excel'))[0].status).toBe('Zakończone');
  });

  test('a project without tasks and empty rows from a spreadsheet', async () => {
    const res = await importCsv(admin.token, csvOf(['project_name', 'task_name'], ['Bez zadań', ''], ['', '']));
    expect(res.body).toMatchObject({ projects_imported: 1, tasks_imported: 0, errors_count: 0 });
  });

  test('the same file twice does not create the project again', async () => {
    const csv = csvOf(['project_name', 'task_name'], ['Dwa razy', 'Zadanie']);
    expect((await importCsv(admin.token, csv)).body.projects_imported).toBe(1);
    const second = await importCsv(admin.token, csv);
    expect(second.body.projects_imported).toBe(0);
    expect(second.body.errors[0].code).toBe('PROJECT_EXISTS');
  });

  test.each([
    ['a missing parent', { parent_task_id: '9' }, 'PARENT_NOT_FOUND'],
    ['a task that is its own parent', { task_id: '1', parent_task_id: '1' }, 'PARENT_LOOP'],
    ['a wrong date', { task_end_date: '31.02.2027' }, 'DATE_INVALID'],
    ['an end before the start', { task_start_date: '2027-02-02', task_end_date: '2027-02-01' }, 'END_DATE_BEFORE_START'],
    ['a year that is a typing mistake', { task_end_date: '0027-01-01' }, 'DATE_INVALID'],
    ['an hour without a date', { task_end_time: '10:00' }, 'TIME_NEEDS_DATE'],
    ['a completion date of an open task', { task_status: 'W toku', task_completed_date: '2027-01-01' }, 'COMPLETED_NOT_DONE'],
    ['an unknown person', { task_assignees: 'nobody@project-import.test' }, 'USER_NOT_FOUND'],
    ['an unknown company', { project_company_nip: '1111111111' }, 'COMPANY_NOT_FOUND'],
    ['an unknown project status', { project_status: 'W toku' }, 'NOT_IN_DICTIONARY'],
    ['a value outside a custom list', { 'field:Etap wdrożenia': 'Koniec' }, 'FIELD_VALUE_INVALID'],
  ])('%s is reported', async (_label, values, code) => {
    const columns = { project_name: 'Błędny', task_name: 'Zadanie', ...values };
    const res = await importCsv(admin.token, csvOf(Object.keys(columns), Object.values(columns)));
    expect(res.body.errors.map((error) => error.code)).toEqual([code]);
    expect(await findProject('Błędny')).toBeUndefined();
  });

  test('an assignee outside the team, two roles, conflicting project values', async () => {
    const res = await importCsv(admin.token, csvOf(
      ['project_name', 'project_end_date', 'project_managers', 'project_controllers', 'task_name', 'task_assignees'],
      ['Zespół', '2027-01-01', controller.email, controller.email, 'A', worker.email],
      ['Zespół', '2027-01-02', '', '', 'B', ''],
    ));
    expect(res.body.errors.map((error) => error.code).sort())
      .toEqual(['ASSIGNEE_NOT_MEMBER', 'MEMBER_TWO_ROLES', 'PROJECT_VALUE_CONFLICT']);
  });

  test('a misspelled or missing column stops the whole file', async () => {
    const unknown = await importCsv(admin.token, 'project_name;task_name;task_state\nA;B;C');
    expect(unknown.status).toBe(422);
    expect(unknown.body).toMatchObject({ code: 'PROJECT_IMPORT_COLUMNS_UNKNOWN', params: { columns: 'task_state' } });
    const missing = await importCsv(admin.token, 'project_name\nA');
    expect(missing.body).toMatchObject({ code: 'PROJECT_IMPORT_COLUMNS_MISSING', params: { columns: 'task_name' } });
  });

  test('a row without a project name stops the whole file', async () => {
    const res = await importCsv(admin.token, csvOf(['project_name', 'task_name'], ['Alfa', 'Z1'], ['', 'Z2'], ['Beta', 'Z3']));
    expect(res.body).toMatchObject({ projects_imported: 0, imported: 0, errors_count: 1 });
    expect(res.body.errors[0]).toMatchObject({ row: 3, code: 'PROJECT_NAME_MISSING' });
    expect(await findProject('Alfa')).toBeUndefined();
  });

  test('a repeated column is refused instead of overwriting the first one', async () => {
    const res = await importCsv(admin.token, 'project_name;task_name;task_status;task_status[W toku]\nPowtórka;A;Zakończone;W toku');
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'PROJECT_IMPORT_COLUMNS_REPEATED', params: { columns: 'task_status' } });
  });

  test('custom fields with brackets in their names stay apart', async () => {
    await db.query(`INSERT INTO project_field_definitions (tenant_id, name, field_type, options)
      VALUES ($1,'Kwota [netto]','number','[]'), ($1,'Kwota [brutto]','number','[]'), ($1,'Waga [kg','list','["Lekka","Inna"]')`, [tenantId]);
    const res = await importCsv(admin.token, csvOf(
      ['project_name', 'task_name', 'field:Kwota [netto][format:1234.50]', 'field:Kwota [brutto]', 'field:Waga [kg[Lekka|Inna]'],
      ['Nawiasy', 'A', '1.234,50', '1,518.40', 'lekka']));
    expect(res.body.errors).toEqual([]);
    expect(Object.values((await readTasks('Nawiasy'))[0].custom_values).sort()).toEqual([1234.5, 1518.4, 'Lekka']);
    const { text } = await downloadTemplate(admin.token);
    expect((await importCsv(admin.token, text.replaceAll('Przykładowy Klient', 'Nawiasy'))).body.errors).toEqual([]);
    await db.query("DELETE FROM project_field_definitions WHERE tenant_id = $1 AND name ~ 'Kwota|Waga'", [tenantId]).catch(() => {});
  });

  test('a number that can be read in two ways is refused', async () => {
    await db.query(`INSERT INTO project_field_definitions (tenant_id, name, field_type, options)
      VALUES ($1,'Ilość','number','[]')`, [tenantId]);
    const importNumber = (name, number) => importCsv(admin.token, csvOf(['project_name', 'task_name', 'field:Ilość'], [name, 'A', number]));
    for (const number of ['1,500', '1.500']) {
      const res = await importNumber('Niejasna liczba', number);
      expect(res.body).toMatchObject({ projects_imported: 0, errors_count: 1 });
    }
    expect((await importNumber('Jasna liczba', '0,125')).body.errors).toEqual([]);
    expect(Object.values((await readTasks('Jasna liczba'))[0].custom_values)).toEqual([0.125]);
  });

  test('one damaged character does not change the other letters of a UTF-8 file', async () => {
    const res = await importCsv(admin.token, Buffer.concat([
      Buffer.from('project_name;task_name;task_status\nŻółty;Zadanie ', 'utf8'), Buffer.from([0xF1]), Buffer.from(';Zakończone', 'utf8')]));
    expect(res.body.errors).toEqual([]);
    expect((await readTasks('Żółty'))[0].status).toBe('Zakończone');
  });

  test('imports running at the same time do not create the project twice', async () => {
    const csv = csvOf(['project_name', 'task_name'], ['Równolegle', 'A']);
    const results = await Promise.all([importCsv(admin.token, csv), importCsv(admin.token, csv), importCsv(admin.token, csv)]);
    expect(results.reduce((sum, res) => sum + res.body.projects_imported, 0)).toBe(1);
    expect(results.flatMap((res) => res.body.errors.map((error) => error.code))).toEqual(['PROJECT_EXISTS', 'PROJECT_EXISTS']);
  });

  test('more than 200 projects with the same key prefix', async () => {
    const res = await importCsv(admin.token, csvOf(['project_name', 'task_name'],
      ...Array.from({ length: 210 }, (_, index) => [`Quantum unikat${index}`, 'A'])));
    expect(res.body).toMatchObject({ projects_imported: 210, errors_count: 0 });
  }, 60000);

  test('files that cannot be used are named', async () => {
    const broken = await importCsv(admin.token, 'project_name;task_name\nA;B\nC');
    expect(broken.body).toMatchObject({ code: 'PROJECT_IMPORT_UNREADABLE', params: { line: 3 } });
    const spreadsheet = await request(app).post('/api/crm/import/projects').set('Authorization', `Bearer ${admin.token}`)
      .attach('file', Buffer.from('PK'), 'projects.xlsx');
    expect(spreadsheet.status).toBe(422);
    expect(spreadsheet.body.code).toBe('IMPORT_FILE_TYPE');
  });

  test('the row limit does not count empty rows', async () => {
    await db.query("INSERT INTO app_settings (tenant_id, key, value, label) VALUES ($1,'crm_csv_max_rows','2','Limit')", [tenantId]);
    const fits = await importCsv(admin.token, csvOf(['project_name', 'task_name'], ['Limit', 'A'], ['Limit', 'B'], ['', ''], ['', '']));
    expect(fits.body).toMatchObject({ rows_total: 2, imported: 2, skipped: 0 });
    const tooLong = await importCsv(admin.token, csvOf(['project_name', 'task_name'], ['X', 'A'], ['X', 'B'], ['X', 'C']));
    expect(tooLong.body.code).toBe('PROJECT_IMPORT_TOO_MANY_ROWS');
    await db.query("DELETE FROM app_settings WHERE tenant_id = $1 AND key = 'crm_csv_max_rows'", [tenantId]);
  });

  test('a salesperson links only a lead from their own scope', async () => {
    const creator = await createUser(tenantId, 'creator', { can_create_projects: true });
    const csv = csvOf(['project_name', 'project_company_nip', 'task_name'], ['Cudzy lead', '526-000-12-46', 'A']);
    expect((await importCsv(creator.token, csv)).body.errors[0].code).toBe('COMPANY_NOT_FOUND');
    expect((await importCsv(admin.token, csv)).body.projects_imported).toBe(1);
    expect((await findProject('Cudzy lead')).lead_id).toBeTruthy();
  });
});
