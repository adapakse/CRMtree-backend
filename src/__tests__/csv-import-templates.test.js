'use strict';

const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');

const tenantIds = [];

async function createTenant(label) {
  const slug = `zz-csv-import-${label}-${Date.now()}`;
  const { rows: [tenant] } = await db.query('INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id', [slug]);
  tenantIds.push(tenant.id);
  const { rows: [user] } = await db.query(`INSERT INTO users
    (tenant_id, email, first_name, last_name, is_active, is_admin, crm_role)
    VALUES ($1,$2,'Import','Test',true,true,'sales_manager') RETURNING *`,
  [tenant.id, `importer-${label}-${tenant.id}@csv-import.test`]);
  return { tenantId: tenant.id, user, token: signAccessToken(user) };
}

async function setSetting(tenantId, key, value) {
  await db.query(`INSERT INTO app_settings (tenant_id, key, value, value_type, label)
    VALUES ($1,$2,$3,'json',$2)`, [tenantId, key, JSON.stringify(value)]);
}

function parseTemplate(body) {
  const text = body.replace(/^﻿/, '');
  const [header, example] = text.split('\n');
  return { text, header, example };
}

async function downloadTemplate(token, type) {
  const res = await request(app)
    .get(`/api/crm/import/template/${type}`)
    .set('Authorization', `Bearer ${token}`)
    .buffer(true)
    .parse((response, callback) => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => callback(null, data));
    });
  expect(res.status).toBe(200);
  return parseTemplate(res.body);
}

function importCsv(token, type, csvText) {
  return request(app)
    .post(`/api/crm/import/${type}`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', Buffer.from(csvText, 'utf8'), `${type}.csv`);
}

let owner;
let other;

beforeAll(async () => {
  owner = await createTenant('owner');
  other = await createTenant('other');

  await setSetting(owner.tenantId, 'crm_industries', ['Machining', 'Plastics']);
  await setSetting(owner.tenantId, 'crm_lead_sources', [{ value: 'Trade_fair', label: 'Trade fair', group: null }]);
  await setSetting(owner.tenantId, 'doc_types', ['supply_agreement', 'nda', 'invoice']);
  await setSetting(owner.tenantId, 'doc_contract_subjects', ['Component supply']);
  await db.query('INSERT INTO crm_partner_groups (name, tenant_id) VALUES ($1,$2)', ['Key accounts', owner.tenantId]);
  await db.query(`INSERT INTO group_profiles (name, display_name, is_active, tenant_id)
    VALUES ('purchasing','Purchasing',true,$1)`, [owner.tenantId]);

  // Same e-mail in another tenant must never be picked as the lead owner.
  await db.query(`INSERT INTO users (tenant_id, email, first_name, last_name, is_active, crm_role)
    VALUES ($1,'shared-rep@csv-import.test','Other','Rep',true,'salesperson')`, [other.tenantId]);
});

afterAll(async () => {
  const ids = tenantIds;
  await db.query('DELETE FROM document_tags WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM documents WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM crm_partners WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM crm_partner_groups WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM group_profiles WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM crm_import_logs WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [ids]).catch(() => {});
  await db.query('DELETE FROM app_settings WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM doc_number_seq WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM users WHERE tenant_id = ANY($1::uuid[])', [ids]);
  await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [ids]);
});

describe('CSV import templates', () => {
  test('leads template lists the tenant dictionaries and an example row', async () => {
    const { header, example } = await downloadTemplate(owner.token, 'leads');

    expect(header.split(';')[0]).toBe('company');
    expect(header).toContain('industry[Machining|Plastics]');
    expect(header).toContain('source[Trade_fair]');
    expect(header).toMatch(/stage\[new\|qualification\|/);
    expect(header).toContain('nip');
    expect(example).toContain('Machining');
    expect(example).toContain('Trade_fair');
  });

  test('partners template has tenant groups and no removed partner_number column', async () => {
    const { header, example } = await downloadTemplate(owner.token, 'partners');

    expect(header).toContain('group_name[Key accounts]');
    expect(header).not.toContain('partner_number');
    expect(example).toContain('Key accounts');
  });

  test('documents template offers only importable document types', async () => {
    const { header, example } = await downloadTemplate(owner.token, 'documents');

    expect(header).toContain('doc_type[supply_agreement|nda]');
    expect(header).toContain('group_name[Purchasing]');
    expect(header).toContain('contract_subject[Component supply]');
    expect(example).toContain('supply_agreement');
  });

  test('another tenant does not see these dictionaries', async () => {
    const { header } = await downloadTemplate(other.token, 'partners');
    expect(header).not.toContain('Key accounts');
  });

  test('unknown template type is 404', async () => {
    const res = await request(app).get('/api/crm/import/template/sales').set('Authorization', `Bearer ${owner.token}`);
    expect(res.status).toBe(404);
  });
});

describe('importing a downloaded template', () => {
  test.each(['leads', 'partners', 'documents'])('%s template imports its example row', async type => {
    const { text } = await downloadTemplate(owner.token, type);

    const res = await importCsv(owner.token, type, text);

    expect(res.status).toBe(200);
    expect(res.body.errors).toEqual([]);
    expect(res.body.imported).toBe(1);
  });

  test('a NIP already present in leads or partners is rejected', async () => {
    const { text } = await downloadTemplate(owner.token, 'leads');

    const res = await importCsv(owner.token, 'leads', text);

    expect(res.body.imported).toBe(0);
    expect(res.body.errors[0]).toMatchObject({ field: 'nip' });
  });

  test('an owner e-mail from another tenant falls back to the importing user', async () => {
    const csv = 'company;stage;assigned_to_email\nCross Tenant Check Ltd;new;shared-rep@csv-import.test';

    const res = await importCsv(owner.token, 'leads', csv);

    expect(res.body.imported).toBe(1);
    const { rows: [lead] } = await db.query(
      'SELECT assigned_to FROM crm_leads WHERE company = $1 AND tenant_id = $2', ['Cross Tenant Check Ltd', owner.tenantId]
    );
    expect(lead.assigned_to).toBe(owner.user.id);
  });

  test('an invoice row is rejected by the documents import', async () => {
    const csv = 'name;doc_type\nInvoice 1/2026;invoice';

    const res = await importCsv(owner.token, 'documents', csv);

    expect(res.body.imported).toBe(0);
    expect(res.body.errors[0]).toMatchObject({ row: 2 });
  });
});
