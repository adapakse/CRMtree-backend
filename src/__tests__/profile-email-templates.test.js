'use strict';

// My settings → Email templates: save, edit, delete own templates; another
// user (also from another tenant) never sees or changes them.

const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');

const tenants = [];
let alice, bob, carol;

async function tenant() {
  const slug = `zz-tpl-${Date.now()}-${tenants.length}`;
  const { rows: [t] } = await db.query('INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id', [slug]);
  tenants.push(t.id);
  return t.id;
}
async function user(label, tenantId) {
  const { rows: [u] } = await db.query(`INSERT INTO users (tenant_id, email, first_name, last_name, is_active, crm_role)
    VALUES ($1,$2,$3,'Test',true,'salesperson') RETURNING *`, [tenantId, `${label}-${tenantId}@tpl.test`, label]);
  return { ...u, token: signAccessToken(u) };
}
const api = (method, path, who) => request(app)[method](`/api/profile${path}`).set('Authorization', `Bearer ${who.token}`);

beforeAll(async () => {
  const t1 = await tenant();
  const t2 = await tenant();
  alice = await user('alice', t1);
  bob   = await user('bob', t1);
  carol = await user('carol', t2);
});

afterAll(async () => {
  for (const t of tenants) {
    await db.query('DELETE FROM user_email_templates WHERE tenant_id=$1', [t]);
    await db.query('DELETE FROM audit_logs WHERE tenant_id=$1', [t]);
    await db.query('DELETE FROM users WHERE tenant_id=$1', [t]);
    await db.query('DELETE FROM tenants WHERE id=$1', [t]);
  }
  await db.pool?.end?.();
});

test('save, list, edit and delete an own template', async () => {
  const body = '<p>Dzień dobry,</p><ul><li>punkt</li></ul><p><strong>Cennik:</strong> <a href="https://crmtree.pl/pricing">link</a></p>';
  const created = await api('post', '/email-templates', alice).send({ name: 'Oferta', body });
  expect(created.status).toBe(200);
  expect(created.body).toMatchObject({ name: 'Oferta', body, user_id: alice.id });

  const list = await api('get', '/email-templates', alice);
  expect(list.status).toBe(200);
  expect(list.body.map(t => t.name)).toEqual(['Oferta']);

  const edited = await api('put', `/email-templates/${created.body.id}`, alice).send({ name: 'Oferta 2' });
  expect(edited.status).toBe(200);
  expect(edited.body).toMatchObject({ name: 'Oferta 2', body });

  const del = await api('delete', `/email-templates/${created.body.id}`, alice);
  expect(del.status).toBe(200);
  expect((await api('get', '/email-templates', alice)).body).toEqual([]);
});

test('a template without a name is rejected', async () => {
  const res = await api('post', '/email-templates', alice).send({ name: '  ', body: 'x' });
  expect(res.status).toBe(400);
});

test('other users, also from another tenant, cannot see or change it', async () => {
  const { body: tpl } = await api('post', '/email-templates', alice).send({ name: 'Prywatny', body: 'tresc' });

  for (const other of [bob, carol]) {
    expect((await api('get', '/email-templates', other)).body).toEqual([]);
    expect((await api('put', `/email-templates/${tpl.id}`, other).send({ name: 'hack' })).status).toBe(404);
    await api('delete', `/email-templates/${tpl.id}`, other);
  }
  const mine = await api('get', '/email-templates', alice);
  expect(mine.body.map(t => t.name)).toEqual(['Prywatny']);
});

test('a malformed id gives 400, not a server error', async () => {
  expect((await api('put', '/email-templates/nie-uuid', alice).send({ name: 'x' })).status).toBe(400);
});
