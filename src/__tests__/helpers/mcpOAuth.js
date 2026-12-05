'use strict';
// Connects a test AI client to /api/mcp the way Claude and ChatGPT do:
// dynamic registration → authorize → user consent → code exchange with PKCE.

const crypto = require('crypto');
const request = require('supertest');
const app = require('../../app');
const db = require('../../config/database');

// A fixed local host: the issuer and token audience are derived from it.
const MCP_TEST_HOST = 'localhost:4200';
const REDIRECT_URI = 'https://ai-client.example/callback';

const withHost = (req, host) => req.set('Host', host);

async function registerClient(host = MCP_TEST_HOST, metadata = {}) {
  const res = await withHost(request(app).post('/api/oauth/register'), host)
    .send({ redirect_uris: [REDIRECT_URI], client_name: 'Test AI', token_endpoint_auth_method: 'none', ...metadata });
  return res.body;
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function authorize(clientId, challenge, { host = MCP_TEST_HOST, ...params } = {}) {
  return withHost(request(app).get('/api/oauth/authorize'), host).query({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'state-123', scope: 'crm.read offline_access',
    resource: `${host.startsWith('localhost') ? 'http' : 'https'}://${host}/api/mcp`, ...params,
  });
}

const ticketFrom = (authorizeResponse) => new URL(authorizeResponse.headers.location).searchParams.get('request');

function decide(ticket, webToken, decision = 'approve', host = MCP_TEST_HOST) {
  return withHost(request(app).post('/api/oauth/consent'), host)
    .set('Authorization', `Bearer ${webToken}`).send({ request: ticket, decision });
}

function token(params, host = MCP_TEST_HOST) {
  return withHost(request(app).post('/api/oauth/token'), host).type('form').send(params);
}

async function connectViaOAuth(webToken, host = MCP_TEST_HOST, authorizeParams = {}) {
  const client = await registerClient(host);
  const { verifier, challenge } = pkcePair();
  const consent = await decide(ticketFrom(await authorize(client.client_id, challenge, { host, ...authorizeParams })), webToken, 'approve', host);
  const code = new URL(consent.body.redirect_url).searchParams.get('code');
  const res = await token({
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier, client_id: client.client_id,
  }, host);
  return { ...res.body, client_id: client.client_id };
}

// Grants, codes and refresh tokens go with their client (ON DELETE CASCADE).
const deleteTestOAuthClients = () =>
  db.query("DELETE FROM oauth_clients WHERE redirect_uris[1] LIKE 'https://ai-client.example/%'");

module.exports = {
  deleteTestOAuthClients,
  MCP_TEST_HOST, REDIRECT_URI, withHost, registerClient, pkcePair, authorize, ticketFrom, decide, token, connectViaOAuth,
};
