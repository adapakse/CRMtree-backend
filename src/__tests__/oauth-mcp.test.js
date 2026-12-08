'use strict';

const dns = require('dns');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const app = require('../app');
const db = require('../config/database');
const { signAccessToken } = require('../middleware/auth');
const {
  MCP_TEST_HOST, REDIRECT_URI, withHost, registerClient, pkcePair, authorize, ticketFrom, decide, token,
  connectViaOAuth, deleteTestOAuthClients,
} = require('./helpers/mcpOAuth');

const BASE_URL = `http://${MCP_TEST_HOST}`;
const tenants = [];
let enabledTenantId, disabledTenantId, user, disabledUser, webToken;

async function createTenantWithUser(label, isMcpEnabled) {
  const slug = `zz-oauth-${label}-${Date.now()}`;
  const { rows: [tenant] } = await db.query('INSERT INTO tenants (name, slug) VALUES ($1,$1) RETURNING id', [slug]);
  tenants.push(tenant.id);
  await db.query("INSERT INTO tenant_features (tenant_id, feature, is_enabled) VALUES ($1,'mcp',$2)", [tenant.id, isMcpEnabled]);
  const { rows: [created] } = await db.query(`INSERT INTO users (tenant_id, email, first_name, last_name, is_active, crm_role)
    VALUES ($1,$2,'OAuth','Test',true,'salesperson') RETURNING *`, [tenant.id, `oauth-${tenant.id}@oauth.test`]);
  return { tenantId: tenant.id, user: created };
}

const mcpList = (accessToken, host = MCP_TEST_HOST) => withHost(request(app).post('/api/mcp'), host)
  .set('Accept', 'application/json, text/event-stream')
  .set('Authorization', `Bearer ${accessToken}`)
  .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

beforeAll(async () => {
  ({ tenantId: enabledTenantId, user } = await createTenantWithUser('on', true));
  ({ tenantId: disabledTenantId, user: disabledUser } = await createTenantWithUser('off', false));
  webToken = signAccessToken(user);
});

afterAll(async () => {
  jest.restoreAllMocks();
  await deleteTestOAuthClients();
  await db.query('DELETE FROM tenant_features WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM audit_logs WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM users WHERE tenant_id = ANY($1::uuid[])', [tenants]);
  await db.query('DELETE FROM tenants WHERE id = ANY($1::uuid[])', [tenants]);
});

describe('discovery', () => {
  test('401 from /api/mcp points to the protected resource metadata', async () => {
    const res = await withHost(request(app).post('/api/mcp'), MCP_TEST_HOST).send({});
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate'])
      .toBe(`Bearer resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/api/mcp", scope="crm.read crm.write"`);
  });

  test('protected resource metadata names this host as the authorization server', async () => {
    const res = await withHost(request(app).get('/.well-known/oauth-protected-resource/api/mcp'), MCP_TEST_HOST);
    expect(res.body).toEqual(expect.objectContaining({
      resource: `${BASE_URL}/api/mcp`, authorization_servers: [BASE_URL], scopes_supported: ['crm.read', 'crm.write'],
    }));
  });

  test('authorization server metadata advertises PKCE S256, CIMD and the issuer parameter', async () => {
    const res = await withHost(request(app).get('/.well-known/oauth-authorization-server'), MCP_TEST_HOST);
    expect(res.body).toEqual(expect.objectContaining({
      issuer: BASE_URL,
      token_endpoint: `${BASE_URL}/api/oauth/token`,
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    }));
    expect(res.body.scopes_supported).toContain('offline_access');
  });

  test('serves the OpenAI domain verification token as plain text once it is set', async () => {
    delete process.env.OPENAI_APPS_CHALLENGE;
    await request(app).get('/.well-known/openai-apps-challenge').expect(404);
    process.env.OPENAI_APPS_CHALLENGE = 'challenge-token';
    try {
      const res = await request(app).get('/.well-known/openai-apps-challenge').expect(200);
      expect(res.text).toBe('challenge-token');
      expect(res.type).toBe('text/plain');
    } finally {
      delete process.env.OPENAI_APPS_CHALLENGE;
    }
  });
});

describe('dynamic client registration', () => {
  test.each([
    ['plain http outside localhost', ['http://evil.example/callback']],
    ['a fragment', ['https://ai-client.example/callback#x']],
    ['no redirect URI', []],
  ])('refuses redirect URIs with %s', async (_label, redirectUris) => {
    const res = await withHost(request(app).post('/api/oauth/register'), MCP_TEST_HOST).send({ redirect_uris: redirectUris });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_redirect_uri');
  });

  test('a confidential client gets a secret and must present it', async () => {
    const client = await registerClient(MCP_TEST_HOST, { token_endpoint_auth_method: 'client_secret_post' });
    expect(client.client_secret).toEqual(expect.any(String));
    const res = await token({ grant_type: 'refresh_token', refresh_token: 'x', client_id: client.client_id, client_secret: 'wrong' });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('invalid_client');
  });
});

describe('authorization request', () => {
  test('an unregistered redirect URI is never followed', async () => {
    const client = await registerClient();
    const res = await authorize(client.client_id, pkcePair().challenge, { redirect_uri: 'https://evil.example/steal' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${BASE_URL}/oauth/consent?error=invalid_request`);
  });

  test('a desktop app may come back on any local port, but only to its own path', async () => {
    const client = await registerClient(MCP_TEST_HOST, { redirect_uris: [REDIRECT_URI, 'http://localhost/callback'] });
    const authorizeTo = (redirectUri) => authorize(client.client_id, pkcePair().challenge, { redirect_uri: redirectUri });
    expect(ticketFrom(await authorizeTo('http://localhost:46446/callback'))).toBeTruthy();
    for (const refused of ['http://localhost:46446/other', 'http://evil.example:46446/callback', 'https://ai-client.example:8443/callback']) {
      expect(ticketFrom(await authorizeTo(refused))).toBeNull();
    }
  });

  test('without PKCE the client gets an error on its own redirect URI', async () => {
    const client = await registerClient();
    const res = await authorize(client.client_id, undefined, { code_challenge_method: 'plain' });
    const location = new URL(res.headers.location);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe('state-123');
  });

  test('a resource other than this MCP endpoint is refused', async () => {
    const client = await registerClient();
    const res = await authorize(client.client_id, pkcePair().challenge, { resource: 'https://other.example/api/mcp' });
    expect(new URL(res.headers.location).searchParams.get('error')).toBe('invalid_target');
  });

  test('the consent page shows the client, its redirect host and the account', async () => {
    const client = await registerClient();
    const ticket = ticketFrom(await authorize(client.client_id, pkcePair().challenge));
    const res = await withHost(request(app).get('/api/oauth/consent'), MCP_TEST_HOST)
      .set('Authorization', `Bearer ${webToken}`).query({ request: ticket });
    expect(res.body).toEqual(expect.objectContaining({
      client_name: 'Test AI', redirect_host: 'ai-client.example', scopes: ['crm.read', 'offline_access'], unavailable_reason: null,
    }));
  });

  test('a user whose company has the module off cannot approve', async () => {
    const client = await registerClient();
    const ticket = ticketFrom(await authorize(client.client_id, pkcePair().challenge));
    const offToken = signAccessToken(disabledUser);
    const info = await withHost(request(app).get('/api/oauth/consent'), MCP_TEST_HOST)
      .set('Authorization', `Bearer ${offToken}`).query({ request: ticket });
    expect(info.body.unavailable_reason).toBe('module_disabled');
    expect((await decide(ticket, offToken)).status).toBe(403);
  });

  test('denying sends access_denied back to the client', async () => {
    const client = await registerClient();
    const ticket = ticketFrom(await authorize(client.client_id, pkcePair().challenge));
    const url = new URL((await decide(ticket, webToken, 'deny')).body.redirect_url);
    expect(url.searchParams.get('error')).toBe('access_denied');
    expect(url.searchParams.get('iss')).toBe(BASE_URL);
  });
});

describe('tokens', () => {
  async function codeFor(client, challenge) {
    const ticket = ticketFrom(await authorize(client.client_id, challenge));
    return new URL((await decide(ticket, webToken)).body.redirect_url).searchParams.get('code');
  }

  test('a code works once and only with the matching PKCE verifier', async () => {
    const client = await registerClient();
    const { verifier, challenge } = pkcePair();
    const code = await codeFor(client, challenge);
    const exchange = (codeVerifier) => token({
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: codeVerifier, client_id: client.client_id,
    });
    expect((await exchange('wrong-verifier')).body.error).toBe('invalid_grant');
    const code2 = await codeFor(client, challenge);
    const ok = await token({
      grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: client.client_id,
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual(expect.objectContaining({ token_type: 'Bearer', expires_in: 3600, scope: 'crm.read offline_access' }));
    expect(ok.headers['cache-control']).toBe('no-store');
    const reused = await token({
      grant_type: 'authorization_code', code: code2, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: client.client_id,
    });
    expect(reused.body.error).toBe('invalid_grant');
  });

  test('the access token opens /api/mcp and nothing else', async () => {
    const { access_token: accessToken } = await connectViaOAuth(webToken);
    expect((await mcpList(accessToken)).status).toBe(200);
    const crm = await withHost(request(app).get('/api/crm/leads'), MCP_TEST_HOST).set('Authorization', `Bearer ${accessToken}`);
    expect(crm.status).toBe(401);
  });

  test('a regular CRMtree session token is refused by /api/mcp', async () => {
    expect((await mcpList(webToken)).status).toBe(401);
  });

  test('a token issued on one address is refused on another', async () => {
    const { access_token: accessToken } = await connectViaOAuth(webToken);
    expect((await mcpList(accessToken, 'localhost:4300')).status).toBe(401);
  });

  test('refresh rotates; replaying an old refresh token disconnects the app', async () => {
    const first = await connectViaOAuth(webToken);
    const refresh = (refreshToken) => token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: first.client_id });
    const second = await refresh(first.refresh_token);
    expect(second.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.refresh_token);
    expect((await mcpList(second.body.access_token)).status).toBe(200);

    expect((await refresh(first.refresh_token)).body.error).toBe('invalid_grant');
    expect((await mcpList(second.body.access_token)).status).toBe(401);
    expect((await refresh(second.body.refresh_token)).body.error).toBe('invalid_grant');
  });
});

describe('client ID metadata documents', () => {
  const CLIENT_ID = 'https://ai-client.example/oauth/client.json';
  const realFetch = global.fetch;

  function serveMetadata(document) {
    jest.spyOn(global, 'fetch').mockImplementation((url, options) => (String(url) === CLIENT_ID
      ? Promise.resolve(new Response(JSON.stringify(document), { status: 200, headers: { 'content-type': 'application/json' } }))
      : realFetch(url, options)));
  }

  afterEach(() => jest.restoreAllMocks());

  test('a client described by its metadata document connects without registering', async () => {
    jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    serveMetadata({ client_id: CLIENT_ID, client_name: 'Metadata AI', redirect_uris: [REDIRECT_URI] });
    const { verifier, challenge } = pkcePair();
    const ticket = ticketFrom(await authorize(CLIENT_ID, challenge));
    const code = new URL((await decide(ticket, webToken)).body.redirect_url).searchParams.get('code');
    const res = await token({
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: CLIENT_ID,
    });
    expect(res.status).toBe(200);
  });

  test('a document whose client_id differs from its URL is refused', async () => {
    jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    await db.query('DELETE FROM oauth_clients WHERE client_id = $1', [CLIENT_ID]);
    serveMetadata({ client_id: 'https://someone-else.example/client.json', client_name: 'X', redirect_uris: [REDIRECT_URI] });
    const res = await authorize(CLIENT_ID, pkcePair().challenge);
    expect(res.headers.location).toBe(`${BASE_URL}/oauth/consent?error=invalid_client`);
  });

  test('a metadata host on a private network is never fetched', async () => {
    jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '10.0.0.5', family: 4 }]);
    const fetchSpy = jest.spyOn(global, 'fetch');
    await db.query('DELETE FROM oauth_clients WHERE client_id = $1', [CLIENT_ID]);
    const res = await authorize(CLIENT_ID, pkcePair().challenge);
    expect(res.headers.location).toBe(`${BASE_URL}/oauth/consent?error=invalid_client`);
    expect(fetchSpy).not.toHaveBeenCalledWith(new URL(CLIENT_ID), expect.anything());
  });
});

describe('connections in "My settings"', () => {
  const connections = (token = webToken) => withHost(request(app).get('/api/oauth/connections'), MCP_TEST_HOST)
    .set('Authorization', `Bearer ${token}`);
  const disconnect = (id, token = webToken) => withHost(request(app).delete(`/api/oauth/connections/${id}`), MCP_TEST_HOST)
    .set('Authorization', `Bearer ${token}`);
  const grantOf = (accessToken) => jwt.decode(accessToken).gid;

  test('the user sees the app and disconnecting stops it at once', async () => {
    const { access_token: accessToken } = await connectViaOAuth(webToken);
    const grantId = grantOf(accessToken);
    const listed = (await connections()).body.find((connection) => connection.id === grantId);
    expect(listed).toEqual(expect.objectContaining({ client_name: 'Test AI', last_used_at: null }));

    expect((await disconnect(grantId)).status).toBe(204);
    expect((await mcpList(accessToken)).status).toBe(401);
    expect((await connections()).body.map((connection) => connection.id)).not.toContain(grantId);
    const { rows } = await db.query(
      "SELECT metadata FROM audit_logs WHERE action = 'mcp_connection_revoked' AND metadata->>'grant_id' = $1", [grantId],
    );
    expect(rows).toHaveLength(1);
  });

  test('connecting is written to the audit log', async () => {
    const { access_token: accessToken } = await connectViaOAuth(webToken);
    const { rows } = await db.query(
      "SELECT user_id, metadata FROM audit_logs WHERE action = 'mcp_connection_created' AND metadata->>'grant_id' = $1",
      [grantOf(accessToken)],
    );
    expect(rows).toEqual([expect.objectContaining({ user_id: user.id, metadata: expect.objectContaining({ client_name: 'Test AI' }) })]);
  });

  test('nobody else can disconnect it', async () => {
    const { access_token: accessToken } = await connectViaOAuth(webToken);
    const grantId = grantOf(accessToken);
    expect((await disconnect(grantId, signAccessToken(disabledUser))).status).toBe(404);
    expect((await mcpList(accessToken)).status).toBe(200);
  });

  test('connecting the same app again replaces the old connection', async () => {
    const client = await registerClient();
    const connectOnce = async () => {
      const { verifier, challenge } = pkcePair();
      const ticket = ticketFrom(await authorize(client.client_id, challenge));
      const code = new URL((await decide(ticket, webToken)).body.redirect_url).searchParams.get('code');
      return (await token({
        grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: client.client_id,
      })).body.access_token;
    };
    const first = await connectOnce();
    const second = await connectOnce();
    expect((await mcpList(first)).status).toBe(401);
    expect((await mcpList(second)).status).toBe(200);
  });

  test('each connection has its own request limit', async () => {
    const { access_token: accessToken } = await connectViaOAuth(webToken);
    const statuses = [];
    for (let i = 0; i < 61; i += 1) statuses.push((await mcpList(accessToken)).status);
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
    const fresh = await connectViaOAuth(webToken);
    expect((await mcpList(fresh.access_token)).status).toBe(200);
  });
});
