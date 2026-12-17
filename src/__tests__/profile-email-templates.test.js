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

describe('edge cases', () => {
  test('name: 200 characters is fine, 201 is rejected; Polish letters and emoji are kept', async () => {
    const ok = await api('post', '/email-templates', alice).send({ name: 'ż'.repeat(199) + '🌳', body: '' });
    expect(ok.status).toBe(200);
    expect(ok.body.name).toBe('ż'.repeat(199) + '🌳');
    expect((await api('post', '/email-templates', alice).send({ name: 'a'.repeat(201) })).status).toBe(400);
    expect((await api('post', '/email-templates', alice).send({})).status).toBe(400);
    expect((await api('post', '/email-templates', alice).send({ name: 123 })).status).toBe(400);
  });

  test('a long body with a pasted image (base64, ~2 MB) saves', async () => {
    const img = `<p><img src="data:image/png;base64,${'A'.repeat(2 * 1024 * 1024)}"></p>`;
    const res = await api('post', '/email-templates', alice).send({ name: 'Duży', body: img });
    expect(res.status).toBe(200);
    expect(res.body.body.length).toBe(img.length);
  });

  test('missing or null body saves as empty text; editing only the name keeps the body', async () => {
    const a = await api('post', '/email-templates', alice).send({ name: 'Bez treści' });
    expect(a.body.body).toBe('');
    const b = await api('post', '/email-templates', alice).send({ name: 'Null', body: null });
    expect(b.body.body).toBe('');
    await api('put', `/email-templates/${b.body.id}`, alice).send({ body: '<p>x</p>' });
    const kept = await api('put', `/email-templates/${b.body.id}`, alice).send({ name: 'Null 2', body: null });
    expect(kept.body).toMatchObject({ name: 'Null 2', body: '<p>x</p>' });
    expect((await api('put', `/email-templates/${b.body.id}`, alice).send({ name: '   ' })).status).toBe(400);
  });

  test('two templates with the same name are allowed; list is sorted by name', async () => {
    await api('post', '/email-templates', bob).send({ name: 'B' });
    await api('post', '/email-templates', bob).send({ name: 'A' });
    await api('post', '/email-templates', bob).send({ name: 'A' });
    expect((await api('get', '/email-templates', bob)).body.map(t => t.name)).toEqual(['A', 'A', 'B']);
  });

  test('editing or deleting a template that does not exist', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect((await api('put', `/email-templates/${id}`, alice).send({ name: 'x' })).status).toBe(404);
    expect((await api('delete', `/email-templates/${id}`, alice)).status).toBe(200);
  });

  test('without signing in: 401', async () => {
    expect((await request(app).get('/api/profile/email-templates')).status).toBe(401);
  });
});
