'use strict';

// Konfiguracja AI wybranego tenanta przez super admina
// (admin-tenants.js /:id/ai — te same trasy co /admin/settings/ai, tylko tenant
// z URL-a). Reguły samego zapisu sprawdza aiProviderConfig.test.js; tutaj
// tylko to, co dochodzi: właściwy tenant, dostęp wyłącznie dla super admina.

// Dostawca AI jest podmieniony — zapis weryfikuje klucz jednym wywołaniem.
jest.mock('axios');

const axios = require('axios');
const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');

const SLUG = 'zz-admin-tenants-ai-test';
const API = '/api/admin/tenants';
const USER_COLUMNS = 'id, email, display_name, is_admin, is_active, crm_role, tenant_id, is_super_admin';

let tenantId;
let superAdmin;
let superAdminToken;

beforeAll(async () => {
  ({ rows: [superAdmin] } = await db.query(
    `SELECT ${USER_COLUMNS} FROM users WHERE is_super_admin = true AND is_active = true LIMIT 1`,
  ));
  if (!superAdmin) throw new Error('Brak super admina w lokalnej bazie — wymagany do tego testu');
  superAdminToken = signAccessToken(superAdmin);

  await db.query('DELETE FROM tenants WHERE slug = $1', [SLUG]);
  const { rows: [tenant] } = await db.query(
    `INSERT INTO tenants (name, slug, is_active) VALUES ('Admin Tenants AI Test', $1, TRUE) RETURNING id`,
    [SLUG],
  );
  tenantId = tenant.id;
  await db.query(
    `INSERT INTO tenant_ai_config (tenant_id, purpose, provider, api_key, api_key_hint)
     VALUES ($1, 'enrichment', 'deepseek', 'sk-test-secret-1234', '1234')`,
    [tenantId],
  );
});

afterAll(async () => {
  await db.query('DELETE FROM tenants WHERE id = $1', [tenantId]);
});

const as = (token, req) => req.set('Authorization', `Bearer ${token}`);

describe('super admin — konfiguracja AI wybranego tenanta', () => {
  test('GET zwraca konfigurację TEGO tenanta, bez klucza', async () => {
    const res = await as(superAdminToken, request(app).get(`${API}/${tenantId}/ai`));

    expect(res.status).toBe(200);
    expect(res.body.config.enrichment).toMatchObject({ provider: 'deepseek', api_key_hint: '1234' });
    expect(JSON.stringify(res.body)).not.toContain('sk-test-secret');
    expect(res.body.providers.length).toBeGreaterThan(0);
    expect(res.body.purposes.length).toBeGreaterThan(0);
  });

  test('własna konfiguracja super admina (/admin/settings/ai) nie pokazuje cudzego tenanta', async () => {
    const res = await as(superAdminToken, request(app).get('/api/admin/settings/ai'));

    expect(res.status).toBe(200);
    expect(res.body.config.enrichment?.api_key_hint).not.toBe('1234');
  });

  test('PUT zapisuje klucz wybranemu tenantowi, nie tenantowi super admina', async () => {
    axios.post.mockResolvedValue({
      data: { model: 'deepseek-chat', choices: [{ message: { content: 'pong' } }],
              usage: { prompt_tokens: 11, completion_tokens: 2 } },
    });
    const ownBefore = await db.query(
      'SELECT api_key_hint FROM tenant_ai_config WHERE tenant_id = $1 AND purpose = $2',
      [superAdmin.tenant_id, 'call_analysis'],
    );

    const res = await as(superAdminToken, request(app)
      .put(`${API}/${tenantId}/ai/call_analysis`)
      .send({ provider: 'deepseek', api_key: 'sk-test-secret-5678' }));

    expect(res.status).toBe(200);
    expect(res.body.config).toMatchObject({ purpose: 'call_analysis', provider: 'deepseek', api_key_hint: '5678' });
    const { rows } = await db.query(
      'SELECT updated_by FROM tenant_ai_config WHERE tenant_id = $1 AND purpose = $2',
      [tenantId, 'call_analysis'],
    );
    expect(rows).toEqual([{ updated_by: superAdmin.id }]);
    const ownAfter = await db.query(
      'SELECT api_key_hint FROM tenant_ai_config WHERE tenant_id = $1 AND purpose = $2',
      [superAdmin.tenant_id, 'call_analysis'],
    );
    expect(ownAfter.rows).toEqual(ownBefore.rows);
  });

  test('DELETE wyłącza funkcję u wybranego tenanta', async () => {
    const res = await as(superAdminToken, request(app).delete(`${API}/${tenantId}/ai/enrichment`));

    expect(res.status).toBe(200);
    const { rows } = await db.query('SELECT purpose FROM tenant_ai_config WHERE tenant_id = $1', [tenantId]);
    expect(rows).toEqual([{ purpose: 'call_analysis' }]);
  });

  test('nieznany tenant → 404', async () => {
    const res = await as(superAdminToken,
      request(app).get(`${API}/00000000-0000-4000-8000-000000000000/ai`));

    expect(res.status).toBe(404);
  });

  test('admin tenanta bez uprawnień super admina → 403', async () => {
    const { rows: [tenantAdmin] } = await db.query(
      `SELECT ${USER_COLUMNS} FROM users
        WHERE is_admin = true AND is_active = true AND is_super_admin IS NOT TRUE LIMIT 1`,
    );
    if (!tenantAdmin) throw new Error('Brak zwykłego admina tenanta w lokalnej bazie');

    const res = await as(signAccessToken(tenantAdmin), request(app).get(`${API}/${tenantId}/ai`));

    expect(res.status).toBe(403);
  });
});
