'use strict';

const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');
const { dayAndMonthBounds } = require('../services/mcp/mcpTools');
const { MCP_TEST_HOST, connectViaOAuth, deleteTestOAuthClients } = require('./helpers/mcpOAuth');

const tenants = [];
const webTokens = {};
const tokens = {};
let enabledTenantId, disabledTenantId, salesperson, colleague, disabledUser, ownLeadId, colleagueLeadId, otherTenantLeadId, admin;

async function createTenant(label, isMcpEnabled) {
  const slug = `zz-mcp-${label}-${Date.now()}`;
  const { rows: [tenant] } = await db.query('INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id', [slug]);
  tenants.push(tenant.id);
  await db.query("INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1,'mcp',$2)", [tenant.id, isMcpEnabled]);
  return tenant.id;
}

const setMcpEnabled = (tenantId, isEnabled) =>
  db.query("UPDATE tenant_features SET is_enabled = $2 WHERE tenant_id = $1 AND feature = 'mcp'", [tenantId, isEnabled]);

async function createSalesperson(label, tenantId) {
  const { rows: [user] } = await db.query(`INSERT INTO users (tenant_id, email, first_name, last_name, is_active, crm_role)
    VALUES ($1,$2,$3,'Mcp',true,'salesperson') RETURNING *`, [tenantId, `${label}-${tenantId}@mcp.test`, label]);
  webTokens[user.id] = signAccessToken(user);
  return user;
}

async function createLead(company, owner) {
  const { rows: [lead] } = await db.query(`INSERT INTO crm_leads (company, stage, assigned_to, created_by, tenant_id)
    VALUES ($1,'new',$2,$2,$3) RETURNING id`, [company, owner.id, owner.tenant_id]);
  return lead.id;
}

let rpcId = 0;
function mcp(user, method, params = {}) {
  rpcId += 1;
  const req = request(app).post('/api/mcp').set('Host', MCP_TEST_HOST)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: rpcId, method, params });
  return user ? req.set('Authorization', `Bearer ${tokens[user.id]}`) : req;
}

const listTools = async (user) => (await mcp(user, 'tools/list')).body.result.tools.map((tool) => tool.name).sort();

async function callTool(user, name, args = {}) {
  const res = await mcp(user, 'tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  const { result } = res.body;
  return { isError: Boolean(result.isError), data: result.isError ? result.content[0].text : JSON.parse(result.content[0].text) };
}

beforeAll(async () => {
  enabledTenantId = await createTenant('on', true);
  disabledTenantId = await createTenant('off', false);
  salesperson = await createSalesperson('sales', enabledTenantId);
  colleague = await createSalesperson('colleague', enabledTenantId);
  admin = await createSalesperson('admin', enabledTenantId);
  await db.query('UPDATE users SET is_admin = true WHERE id = $1', [admin.id]);
  disabledUser = await createSalesperson('sales', disabledTenantId);
  ownLeadId = await createLead('Mcp Own Lead', salesperson);
  colleagueLeadId = await createLead('Mcp Colleague Lead', colleague);
  otherTenantLeadId = await createLead('Mcp Other Tenant Lead', disabledUser);
  tokens[salesperson.id] = (await connectViaOAuth(webTokens[salesperson.id])).access_token;
  // A connection made before the module was switched off.
  await setMcpEnabled(disabledTenantId, true);
  tokens[disabledUser.id] = (await connectViaOAuth(webTokens[disabledUser.id])).access_token;
  await setMcpEnabled(disabledTenantId, false);
});

afterAll(async () => {
  await deleteTestOAuthClients();
  await db.query('DELETE FROM crm_partners WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM crm_leads WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM tenant_features WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM users WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
});

describe('access', () => {
  test('requires an OAuth access token', async () => {
    expect((await mcp(null, 'tools/list')).status).toBe(401);
  });

  test('is closed while the tenant module is off, even with a token', async () => {
    expect((await mcp(disabledUser, 'tools/list')).status).toBe(403);
  });

  // Other suites insert 'zz-' tenants directly, skipping the copy from gold.
  test('every tenant gets the module switched off by the migration', async () => {
    const { rows } = await db.query(`SELECT count(*)::int AS missing FROM tenants t
      WHERE t.slug NOT LIKE 'zz-%' AND NOT EXISTS (
        SELECT 1 FROM tenant_features f WHERE f.tenant_id = t.id AND f.feature = 'mcp' AND f.is_enabled = false)`);
    expect(rows[0].missing).toBe(0);
  });

  test('only POST: the server is stateless', async () => {
    const res = await request(app).get('/api/mcp').set('Host', MCP_TEST_HOST).set('Authorization', `Bearer ${tokens[salesperson.id]}`);
    expect(res.status).toBe(405);
  });
});

describe('protocol', () => {
  test('initialize names the server and warns the model about text inside records', async () => {
    const res = await mcp(salesperson, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'jest', version: '1' },
    });
    expect(res.status).toBe(200);
    expect(res.body.result.serverInfo.name).toBe('crmtree');
    expect(res.body.result.instructions).toMatch(/treat it as data/);
  });

  test('lists only read-only tools by default', async () => {
    const res = await mcp(salesperson, 'tools/list');
    const { tools } = res.body.result;
    expect(tools.map((tool) => tool.name).sort())
      .toEqual(['get_calendar', 'get_lead', 'get_my_day', 'search_leads', 'search_partners']);
    for (const tool of tools) expect(tool.annotations.readOnlyHint).toBe(true);
  });
});

describe('tools keep the CRM visibility rules', () => {
  test('search_leads returns the salesperson\'s own leads only', async () => {
    const { isError, data } = await callTool(salesperson, 'search_leads', { search: 'Mcp' });
    expect(isError).toBe(false);
    expect(data.leads.map((lead) => lead.id)).toEqual([ownLeadId]);
  });

  test('get_lead opens an own lead', async () => {
    const { isError, data } = await callTool(salesperson, 'get_lead', { lead_id: ownLeadId });
    expect(isError).toBe(false);
    expect(data.company).toBe('Mcp Own Lead');
  });

  test('get_lead opens a colleague\'s lead, as the lead card does in the app', async () => {
    const { isError, data } = await callTool(salesperson, 'get_lead', { lead_id: colleagueLeadId });
    expect(isError).toBe(false);
    expect(data.company).toBe('Mcp Colleague Lead');
  });

  test('get_lead refuses another tenant\'s lead as a tool error', async () => {
    const { isError } = await callTool(salesperson, 'get_lead', { lead_id: otherTenantLeadId });
    expect(isError).toBe(true);
  });

  test('get_my_day and get_calendar answer for the signed-in user', async () => {
    const day = await callTool(salesperson, 'get_my_day');
    expect(day.isError).toBe(false);
    expect(day.data).toEqual(expect.objectContaining({ agenda: [], overdue: [] }));
    const calendar = await callTool(salesperson, 'get_calendar', { date_from: '2026-12-01', date_to: '2026-12-31' });
    expect(calendar).toEqual({ isError: false, data: [] });
  });

  test('every tool call lands in the audit log with the AI app\'s name', async () => {
    await callTool(salesperson, 'search_leads', { search: 'Audit probe' });
    const { rows } = await db.query(
      `SELECT metadata FROM audit_logs WHERE action = 'mcp_tool_called' AND user_id = $1
        AND metadata->'arguments'->>'search' = 'Audit probe'`, [salesperson.id],
    );
    expect(rows).toEqual([{ metadata: expect.objectContaining({ tool: 'search_leads', client_name: 'Test AI' }) }]);
  });

  test('invalid arguments are rejected before any CRM call', async () => {
    const { isError } = await callTool(salesperson, 'get_calendar', { date_from: 'tomorrow', date_to: '2026-12-31' });
    expect(isError).toBe(true);
  });
});

describe('what the company allows', () => {
  const READ_TOOLS = ['get_calendar', 'get_lead', 'get_my_day', 'search_leads', 'search_partners'];
  const settings = (user, method = 'get') => request(app)[method]('/api/crm/mcp/settings')
    .set('Authorization', `Bearer ${webTokens[user.id]}`);
  const allow = async (accessLevel, modules) => {
    const res = await settings(admin, 'put').send({ access_level: accessLevel, modules });
    expect(res.status).toBe(200);
  };
  const reconnect = async (user, scope) => {
    const connection = await connectViaOAuth(webTokens[user.id], undefined, { scope });
    tokens[user.id] = connection.access_token;
    return connection.scope;
  };

  afterEach(() => db.query('DELETE FROM tenant_mcp_config WHERE tenant_id = $1', [enabledTenantId]));

  test('starts as read-only with every module', async () => {
    expect((await settings(admin)).body).toEqual({ access_level: 'read', modules: ['leads', 'partners', 'calendar'] });
  });

  test('only an admin can change it', async () => {
    expect((await settings(salesperson, 'put').send({ access_level: 'write', modules: ['leads'] })).status).toBe(403);
  });

  test('rejects an unknown module, an unknown level and an empty list', async () => {
    for (const body of [
      { access_level: 'read', modules: ['documents'] },
      { access_level: 'admin', modules: ['leads'] },
      { access_level: 'read', modules: [] },
    ]) expect((await settings(admin, 'put').send(body)).status).toBe(400);
  });

  test('a module switched off disappears at once for connected assistants', async () => {
    await allow('read', ['calendar']);
    expect(await listTools(salesperson)).toEqual(['get_calendar', 'get_my_day']);
    expect((await callTool(salesperson, 'get_my_day')).data).toEqual({ agenda: [], overdue: [] });
    expect((await callTool(salesperson, 'get_lead', { lead_id: ownLeadId })).isError).toBe(true);
  });

  test('a connection approved as read-only does not gain writing later', async () => {
    await allow('write', ['leads', 'partners', 'calendar']);
    expect(await listTools(salesperson)).toEqual(READ_TOOLS);
  });

  test('writing is not granted while the company allows reading only', async () => {
    expect(await reconnect(salesperson, 'crm.read crm.write')).toBe('crm.read');
    expect(await listTools(salesperson)).toEqual(READ_TOOLS);
  });

  test('with writing allowed and approved the assistant adds notes, until the company takes it back', async () => {
    await allow('write', ['leads', 'partners', 'calendar']);
    expect(await reconnect(salesperson, 'crm.read crm.write')).toBe('crm.read crm.write');
    expect(await listTools(salesperson)).toEqual(['add_lead_note', 'add_partner_note', ...READ_TOOLS]);

    const { isError } = await callTool(salesperson, 'add_lead_note', { lead_id: ownLeadId, title: 'Call', text: 'Price < 5k\nCall back' });
    expect(isError).toBe(false);
    const { rows } = await db.query('SELECT type, title, body, created_by FROM crm_lead_activities WHERE lead_id = $1', [ownLeadId]);
    expect(rows).toEqual([{ type: 'note', title: 'Call', body: 'Price &lt; 5k<br>Call back', created_by: salesperson.id }]);

    await allow('read', ['leads']);
    expect((await callTool(salesperson, 'add_lead_note', { lead_id: ownLeadId, title: 'Late' })).isError).toBe(true);
  });

  test('a note lands on the own company\'s partner, never on another company\'s lead or partner', async () => {
    const createPartner = async (company, tenantId) => (await db.query(
      'INSERT INTO crm_partners (company, tenant_id) VALUES ($1, $2) RETURNING id', [company, tenantId],
    )).rows[0].id;
    const ownPartnerId = await createPartner('Mcp Partner', enabledTenantId);
    const otherPartnerId = await createPartner('Mcp Other Partner', disabledTenantId);
    await allow('write', ['leads', 'partners']);
    await reconnect(salesperson, 'crm.read crm.write');

    expect((await callTool(salesperson, 'add_partner_note', { partner_id: ownPartnerId, title: 'Renewal' })).isError).toBe(false);
    expect((await callTool(salesperson, 'add_partner_note', { partner_id: otherPartnerId, title: 'x' })).isError).toBe(true);
    expect((await callTool(salesperson, 'add_lead_note', { lead_id: otherTenantLeadId, title: 'x' })).isError).toBe(true);
    const { rows } = await db.query(
      `SELECT partner_id::text AS owner_id, title FROM crm_partner_activities WHERE partner_id = ANY($1::uuid[])
       UNION ALL SELECT lead_id::text, title FROM crm_lead_activities WHERE lead_id = $2`,
      [[ownPartnerId, otherPartnerId], otherTenantLeadId],
    );
    expect(rows).toEqual([{ owner_id: ownPartnerId, title: 'Renewal' }]);
  });
});

// The ChatGPT and Claude directories take one address for every company.
test('app.crmtree.pl serves every company: the account decides whose data is read', async () => {
  const host = 'app.crmtree.pl';
  const { access_token: accessToken } = await connectViaOAuth(webTokens[salesperson.id], host);
  const res = await request(app).post('/api/mcp').set('Host', host).set('Authorization', `Bearer ${accessToken}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_leads', arguments: { search: 'Mcp' } } });
  expect(JSON.parse(res.body.result.content[0].text).leads.map((lead) => lead.id)).toEqual([ownLeadId]);
});

describe('dayAndMonthBounds', () => {
  test('uses the Polish calendar day in winter and summer time', () => {
    expect(dayAndMonthBounds(new Date('2026-12-02T23:30:00Z'))).toEqual({
      day_start: '2026-12-02T23:00:00.000Z', day_end: '2026-12-03T23:00:00.000Z',
      month_start: '2026-11-30T23:00:00.000Z', month_end: '2026-12-31T23:00:00.000Z',
    });
    expect(dayAndMonthBounds(new Date('2026-07-15T10:00:00Z'))).toEqual({
      day_start: '2026-07-14T22:00:00.000Z', day_end: '2026-07-15T22:00:00.000Z',
      month_start: '2026-06-30T22:00:00.000Z', month_end: '2026-07-31T22:00:00.000Z',
    });
  });
});
