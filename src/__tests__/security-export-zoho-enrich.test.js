'use strict';

// Security fixes: CSV export limited to the user's scope + formula escaping,
// Zoho token exchange only to known Zoho data centres, enrich never fetching
// private addresses, logo_url restricted to enrichment uploads.

const http = require('http');
const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');
const zohoService = require('../services/zohoService');

let tenantId;
let admin, alice, bob;

async function user(label, extra) {
  const { rows: [u] } = await db.query(`INSERT INTO users
    (tenant_id, email, first_name, last_name, is_active, is_admin, crm_role)
    VALUES ($1,$2,$3,'Test',true,$4,$5) RETURNING *`,
  [tenantId, `${label}-${tenantId}@sec.test`, label, extra.is_admin, extra.crm_role]);
  return { ...u, token: signAccessToken(u) };
}

function getText(path, token) {
  return request(app).get(path).set('Authorization', `Bearer ${token}`)
    .buffer(true)
    .parse((res, cb) => { let d = ''; res.setEncoding('utf8'); res.on('data', c => { d += c; }); res.on('end', () => cb(null, d)); });
}

beforeAll(async () => {
  const slug = `zz-sec-${Date.now()}`;
  ({ rows: [{ id: tenantId }] } = await db.query('INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id', [slug]));
  admin = await user('admin', { is_admin: true, crm_role: 'sales_manager' });
  alice = await user('alice', { is_admin: false, crm_role: 'salesperson' });
  bob   = await user('bob',   { is_admin: false, crm_role: 'salesperson' });
  await db.query(`INSERT INTO crm_leads (tenant_id, company, assigned_to, notes) VALUES
    ($1,'Alice Lead',$2,'=HYPERLINK("http://x","klik")'), ($1,'Bob Lead',$3,'+48 600 100 200')`, [tenantId, alice.id, bob.id]);
  await db.query(`INSERT INTO crm_partners (tenant_id, company, manager_id) VALUES
    ($1,'Alice Partner',$2), ($1,'Bob Partner',$3)`, [tenantId, alice.id, bob.id]);
  await db.query(`INSERT INTO documents (tenant_id, doc_number, doc_type, name) VALUES ($1,'SEC/1','contract','Tajna umowa')`, [tenantId]);
});

afterAll(async () => {
  await db.query('DELETE FROM documents WHERE tenant_id=$1', [tenantId]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id=$1', [tenantId]);
  await db.query('DELETE FROM crm_partners WHERE tenant_id=$1', [tenantId]);
  await db.query('DELETE FROM audit_logs WHERE tenant_id=$1', [tenantId]);
  await db.query('DELETE FROM crm_import_logs WHERE tenant_id=$1', [tenantId]);
  await db.query('DELETE FROM users WHERE tenant_id=$1', [tenantId]);
  await db.query('DELETE FROM tenants WHERE id=$1', [tenantId]);
  await db.pool?.end?.();
});

describe('CSV export scope', () => {
  test('salesperson exports only own leads', async () => {
    const res = await getText('/api/crm/import/export/leads', alice.token);
    expect(res.status).toBe(200);
    expect(res.body).toContain('Alice Lead');
    expect(res.body).not.toContain('Bob Lead');
  });

  test('salesperson exports only own partners', async () => {
    const res = await getText('/api/crm/import/export/partners', alice.token);
    expect(res.status).toBe(200);
    expect(res.body).toContain('Alice Partner');
    expect(res.body).not.toContain('Bob Partner');
  });

  test('salesperson without a document group exports no documents; admin sees them', async () => {
    const asAlice = await getText('/api/crm/import/export/documents', alice.token);
    expect(asAlice.status).toBe(200);
    expect(asAlice.body).not.toContain('Tajna umowa');
    const asAdmin = await getText('/api/crm/import/export/documents', admin.token);
    expect(asAdmin.body).toContain('Tajna umowa');
  });

  test('admin exports all leads; formulas are neutralised, phone numbers kept', async () => {
    const res = await getText('/api/crm/import/export/leads', admin.token);
    expect(res.body).toContain('Alice Lead');
    expect(res.body).toContain('Bob Lead');
    expect(res.body).toContain(`"'=HYPERLINK(""http://x"",""klik"")"`);
    expect(res.body).toContain(',+48 600 100 200,');
  });
});

describe('Zoho token exchange', () => {
  test('unknown accounts-server is refused before anything is sent', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch');
    await expect(zohoService.exchangeCodeAndSave('code', alice.id, 'https://evil.example'))
      .rejects.toThrow(/Nieznany Zoho DC/);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe('enrich and logo_url', () => {
  let server; let hits = 0; let port;
  beforeAll(() => new Promise(resolve => {
    server = http.createServer((req, res) => { hits++; res.end('<title>Internal</title>'); });
    server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
  }));
  afterAll(() => new Promise(resolve => server.close(resolve)));

  test('enrich does not fetch a private address', async () => {
    const res = await request(app).post('/api/crm/leads/enrich')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ domain: `127.0.0.1:${port}` });
    expect(res.body.company || null).not.toBe('Internal');
    expect(hits).toBe(0);
  });

  test('logo_url accepts only enrichment paths, empty value or the current value', async () => {
    const { rows: [lead] } = await db.query(`SELECT id FROM crm_leads WHERE tenant_id=$1 AND company='Alice Lead'`, [tenantId]);
    const patch = body => request(app).patch(`/api/crm/leads/${lead.id}`).set('Authorization', `Bearer ${alice.token}`).send(body);
    expect((await patch({ logo_url: 'documents/other-tenant/umowa.pdf' })).status).toBe(400);
    expect((await patch({ logo_url: 'logos/../documents/x.pdf' })).status).toBe(400);
    expect((await patch({ logo_url: 'logos/1700000000_example_com.png' })).status).toBe(200);
    expect((await patch({ logo_url: 'logos/1700000000_example_com.png' })).status).toBe(200);
    expect((await patch({ logo_url: null })).status).toBe(200);
  });
});

describe('review follow-ups', () => {
  test('creating a lead ignores a logo_url outside enrichment uploads', async () => {
    const res = await request(app).post('/api/crm/leads').set('Authorization', `Bearer ${alice.token}`)
      .send({ company: 'Logo Probe', logo_url: 'documents/other-tenant/umowa.pdf' });
    expect([200, 201]).toContain(res.status);
    const { rows: [lead] } = await db.query(`SELECT logo_url FROM crm_leads WHERE tenant_id=$1 AND company='Logo Probe'`, [tenantId]);
    expect(lead.logo_url).toBeNull();
  });

  test("re-import drops the ' added by the export", async () => {
    const csv = "company,notes\nReimport Probe,'- punkt 1\n";
    const res = await request(app).post('/api/crm/import/leads').set('Authorization', `Bearer ${admin.token}`)
      .attach('file', Buffer.from(csv, 'utf8'), 'leads.csv');
    expect(res.status).toBe(200);
    const { rows: [lead] } = await db.query(`SELECT notes FROM crm_leads WHERE tenant_id=$1 AND company='Reimport Probe'`, [tenantId]);
    expect(lead.notes).toBe('- punkt 1');
  });

  test('sales manager without a group can still export documents (group visibility applies)', async () => {
    const mgr = await user('mgr', { is_admin: false, crm_role: 'sales_manager' });
    const res = await getText('/api/crm/import/export/documents', mgr.token);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain('Tajna umowa');
  });
});
