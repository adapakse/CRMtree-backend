'use strict';
// ─────────────────────────────────────────────────────────────────
// services/oauth/oauthService.js — OAuth 2.1 for the MCP endpoint.
//
// Flow: GET /api/oauth/authorize checks the request and hands the browser a
// signed, 10-minute "authorization request" to the consent page of the web
// app; the signed-in user approves; POST /api/oauth/consent creates a
// one-time code; the AI client exchanges it (with PKCE) at /api/oauth/token.
//
// Rules (decisions of 2026-12-02):
// - Scopes: crm.read always; crm.write only when the app asks for it and the
//   company allows writing (mcpConfigService) at the moment of consent;
//   offline_access when asked.
// - Access tokens live 1 h and are bound to the tenant host's /api/mcp URL
//   (audience) and issuer; they are refused everywhere else in the API
//   (middleware/auth.js). Each names its grant, so disconnecting the app
//   (revoking the grant) stops it immediately.
// - Refresh tokens rotate on every use (OAuth 2.1 for public clients);
//   presenting a used one again revokes the whole grant.
// - One connection per user and AI app: connecting the same app again
//   replaces the previous connection. The user lists and disconnects them in
//   "My settings" (listConnections / revokeConnection).
// ─────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('../../config');
const db = require('../../config/database');
const audit = require('../auditService');
const { OAuthError } = require('./oauthError');
const { findClient, isRegisteredRedirectUri } = require('./oauthClientService');
const { SCOPE_CRM_READ, SCOPE_CRM_WRITE, SCOPE_OFFLINE_ACCESS, mcpResourceUrl } = require('./oauthMetadata');
const { getMcpAccess, writableModules } = require('../mcp/mcpConfigService');

const AUTHORIZATION_REQUEST_AUDIENCE = 'crmtree:oauth-authorization-request';
const AUTHORIZATION_REQUEST_TTL = '10m';
const AUTHORIZATION_CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_MS = 60 * 24 * 3600 * 1000;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
const withoutTrailingSlash = (url) => url.replace(/\/+$/, '');

function supportedScope(requestedScope) {
  const requested = String(requestedScope || '').split(' ');
  return [SCOPE_CRM_READ, ...[SCOPE_CRM_WRITE, SCOPE_OFFLINE_ACCESS].filter((scope) => requested.includes(scope))].join(' ');
}

// The company is known only once the user has signed in, so its limit is
// applied on the consent screen and again when the user approves.
async function scopeAllowedByTenant(scope, tenantId) {
  if (writableModules(await getMcpAccess(tenantId)).length) return scope;
  return scope.split(' ').filter((name) => name !== SCOPE_CRM_WRITE).join(' ');
}

function buildRedirectUrl(redirectUri, params) {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  return url.toString();
}

// Errors before the redirect URI is trusted are shown to the user (never
// redirected — no open redirect); later ones go back to the client.
async function validateAuthorizationRequest(query, baseUrl) {
  const client = await findClient(query.client_id);
  if (!client) throw new OAuthError('invalid_client', 'unknown client_id');

  const redirectUri = query.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
  if (!isRegisteredRedirectUri(client, redirectUri)) {
    throw new OAuthError('invalid_request', 'redirect_uri is not registered for this client');
  }

  const redirectError = (code, description) => {
    const error = new OAuthError(code, description);
    error.redirectUrl = buildRedirectUrl(redirectUri, {
      error: code, error_description: description, state: query.state, iss: baseUrl,
    });
    return error;
  };
  if (query.response_type !== 'code') throw redirectError('unsupported_response_type', 'response_type must be code');
  if (!query.code_challenge || query.code_challenge_method !== 'S256') {
    throw redirectError('invalid_request', 'PKCE with code_challenge_method S256 is required');
  }
  const resource = mcpResourceUrl(baseUrl);
  if (query.resource && withoutTrailingSlash(query.resource) !== resource) {
    throw redirectError('invalid_target', 'resource must be this server\'s MCP endpoint');
  }

  return {
    client,
    request: {
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: query.code_challenge,
      scope: supportedScope(query.scope),
      state: query.state ?? null,
      resource,
      issuer: baseUrl,
    },
  };
}

const signAuthorizationRequest = (request) => jwt.sign(request, config.jwt.secret, {
  algorithm: 'HS256', audience: AUTHORIZATION_REQUEST_AUDIENCE, expiresIn: AUTHORIZATION_REQUEST_TTL,
});

function verifyAuthorizationRequest(ticket, baseUrl) {
  let request;
  try {
    request = jwt.verify(ticket, config.jwt.secret, { algorithms: ['HS256'], audience: AUTHORIZATION_REQUEST_AUDIENCE });
  } catch {
    throw new OAuthError('invalid_request', 'the authorization request is invalid or expired');
  }
  if (request.issuer !== baseUrl) throw new OAuthError('invalid_request', 'the authorization request belongs to another address');
  return request;
}

async function approveAuthorizationRequest(request, user) {
  const code = randomToken();
  const scope = await scopeAllowedByTenant(request.scope, user.tenant_id);
  await db.query(
    `INSERT INTO oauth_authorization_codes
       (code_hash, tenant_id, user_id, client_id, redirect_uri, code_challenge, scope, resource, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [sha256(code), user.tenant_id, user.id, request.client_id, request.redirect_uri, request.code_challenge,
      scope, request.resource, new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS)],
  );
  return buildRedirectUrl(request.redirect_uri, { code, state: request.state, iss: request.issuer });
}

const denyAuthorizationRequest = (request) => buildRedirectUrl(request.redirect_uri, {
  error: 'access_denied', error_description: 'the user denied access', state: request.state, iss: request.issuer,
});

async function issueTokens(grant, baseUrl) {
  const accessToken = jwt.sign(
    { sub: grant.user_id, tenant_id: grant.tenant_id, gid: grant.id, scope: grant.scope, client_id: grant.client_id },
    config.jwt.secret,
    { algorithm: 'HS256', audience: grant.resource, issuer: baseUrl, expiresIn: ACCESS_TOKEN_TTL_SECONDS },
  );
  const refreshToken = randomToken();
  await db.query(
    'INSERT INTO oauth_refresh_tokens (token_hash, grant_id, expires_at) VALUES ($1, $2, $3)',
    [sha256(refreshToken), grant.id, new Date(Date.now() + REFRESH_TOKEN_TTL_MS)],
  );
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: grant.scope,
  };
}

async function assertUserActive(userId) {
  const { rows: [user] } = await db.query(
    'SELECT id, email, display_name, tenant_id, is_active FROM users WHERE id = $1', [userId],
  );
  if (!user?.is_active) throw new OAuthError('invalid_grant', 'the user is no longer active');
  return user;
}

const isPkceValid = (codeVerifier, codeChallenge) =>
  typeof codeVerifier === 'string' && crypto.createHash('sha256').update(codeVerifier).digest('base64url') === codeChallenge;

async function exchangeAuthorizationCode({ client, code, redirectUri, codeVerifier, resource }, baseUrl) {
  // Marking the code used in the same statement makes it single-use under concurrency.
  const { rows: [stored] } = await db.query(
    `UPDATE oauth_authorization_codes SET used_at = now()
      WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING *`,
    [sha256(String(code || ''))],
  );
  const isValid = stored
    && stored.client_id === client.client_id
    && (!redirectUri || stored.redirect_uri === redirectUri)
    && stored.resource === mcpResourceUrl(baseUrl)
    && (!resource || withoutTrailingSlash(resource) === stored.resource)
    && isPkceValid(codeVerifier, stored.code_challenge);
  if (!isValid) throw new OAuthError('invalid_grant', 'the authorization code is invalid, expired or already used');
  const user = await assertUserActive(stored.user_id);

  await db.query(
    'UPDATE oauth_grants SET revoked_at = now() WHERE user_id = $1 AND client_id = $2 AND revoked_at IS NULL',
    [stored.user_id, stored.client_id],
  );
  const { rows: [grant] } = await db.query(
    `INSERT INTO oauth_grants (tenant_id, user_id, client_id, scope, resource)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [stored.tenant_id, stored.user_id, stored.client_id, stored.scope, stored.resource],
  );
  await audit.log({
    user, action: 'mcp_connection_created',
    metadata: { grant_id: grant.id, client_name: client.client_name, scope: grant.scope },
  });
  return issueTokens(grant, baseUrl);
}

async function refreshAccessToken({ client, refreshToken }, baseUrl) {
  const tokenHash = sha256(String(refreshToken || ''));
  const { rows: [rotated] } = await db.query(
    `UPDATE oauth_refresh_tokens SET used_at = now()
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
      RETURNING grant_id`,
    [tokenHash],
  );
  if (!rotated) {
    await db.query(
      `UPDATE oauth_grants SET revoked_at = now()
        WHERE revoked_at IS NULL AND id = (SELECT grant_id FROM oauth_refresh_tokens WHERE token_hash = $1 AND used_at IS NOT NULL)`,
      [tokenHash],
    );
    throw new OAuthError('invalid_grant', 'the refresh token is invalid, expired or already used');
  }

  const { rows: [grant] } = await db.query('SELECT * FROM oauth_grants WHERE id = $1 AND revoked_at IS NULL', [rotated.grant_id]);
  if (!grant || grant.client_id !== client.client_id || grant.resource !== mcpResourceUrl(baseUrl)) {
    throw new OAuthError('invalid_grant', 'the connection was revoked');
  }
  await assertUserActive(grant.user_id);
  return issueTokens(grant, baseUrl);
}

// Returns the token's claims and the AI app's name, or null when it is not a
// live MCP token for this address.
async function verifyMcpAccessToken(token, baseUrl) {
  let claims;
  try {
    claims = jwt.verify(token, config.jwt.secret, {
      algorithms: ['HS256'], audience: mcpResourceUrl(baseUrl), issuer: baseUrl,
    });
  } catch {
    return null;
  }
  const { rows: [grant] } = await db.query(
    `UPDATE oauth_grants g SET last_used_at = now()
       FROM oauth_clients c
      WHERE g.id = $1 AND g.revoked_at IS NULL AND c.client_id = g.client_id
      RETURNING c.client_name`,
    [claims.gid],
  );
  return grant ? { claims, clientName: grant.client_name } : null;
}

// Connections that still work: not revoked and holding a live refresh token.
async function listConnections(userId) {
  const { rows } = await db.query(
    `SELECT g.id, c.client_name, g.created_at, g.last_used_at
       FROM oauth_grants g
       JOIN oauth_clients c ON c.client_id = g.client_id
      WHERE g.user_id = $1 AND g.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM oauth_refresh_tokens r
                     WHERE r.grant_id = g.id AND r.used_at IS NULL AND r.expires_at > now())
      ORDER BY g.created_at DESC`,
    [userId],
  );
  return rows;
}

// Returns false when the connection is not the user's or is already gone.
async function revokeConnection(user, grantId) {
  const { rows: [revoked] } = await db.query(
    `UPDATE oauth_grants g SET revoked_at = now()
       FROM oauth_clients c
      WHERE g.id = $1 AND g.user_id = $2 AND g.revoked_at IS NULL AND c.client_id = g.client_id
      RETURNING g.id, c.client_name`,
    [grantId, user.id],
  );
  if (!revoked) return false;
  await audit.log({
    user, action: 'mcp_connection_revoked', metadata: { grant_id: revoked.id, client_name: revoked.client_name },
  });
  return true;
}

module.exports = {
  validateAuthorizationRequest,
  signAuthorizationRequest,
  verifyAuthorizationRequest,
  scopeAllowedByTenant,
  approveAuthorizationRequest,
  denyAuthorizationRequest,
  exchangeAuthorizationCode,
  refreshAccessToken,
  verifyMcpAccessToken,
  listConnections,
  revokeConnection,
};
