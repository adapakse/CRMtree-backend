'use strict';
// ─────────────────────────────────────────────────────────────────
// services/oauth/oauthClientService.js — who the AI client is.
//
// Two ways in, both from the MCP authorization spec:
// - Client ID Metadata Document (preferred by the spec): client_id is an
//   https URL serving a JSON description of the client. Fetched and cached
//   in oauth_clients for CLIENT_METADATA_TTL_MS.
// - Dynamic Client Registration (RFC 7591, deprecated by the spec but still
//   used by many clients): POST /api/oauth/register returns a random client_id.
// ─────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const db = require('../../config/database');
const { OAuthError } = require('./oauthError');

const CLIENT_METADATA_TTL_MS = 24 * 3600 * 1000;
const CLIENT_METADATA_MAX_BYTES = 64 * 1024;
const CLIENT_METADATA_TIMEOUT_MS = 5000;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 200;
const TOKEN_ENDPOINT_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];
const LOCAL_REDIRECT_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// The metadata document URL comes from the client, so the fetch must not be
// steerable at our own network (SSRF).
const PRIVATE_ADDRESSES = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) {
  PRIVATE_ADDRESSES.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) {
  PRIVATE_ADDRESSES.addSubnet(address, prefix, 'ipv6');
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Redirects go to https, or to a local port for desktop apps (Claude Code, Claude Desktop).
function isAllowedRedirectUri(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.hash) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_REDIRECT_HOSTS.has(url.hostname));
}

// Desktop apps listen on a port picked at sign-in, so a local address matches
// on any port (RFC 8252 §7.3). Everything else must match exactly.
function withoutLocalPort(redirectUri) {
  const url = new URL(redirectUri);
  if (url.protocol !== 'http:') return redirectUri;
  url.port = '';
  return url.href;
}

const isRegisteredRedirectUri = (client, redirectUri) => isAllowedRedirectUri(redirectUri)
  && client.redirect_uris.some((registered) => withoutLocalPort(registered) === withoutLocalPort(redirectUri));

function validatedRedirectUris(redirectUris) {
  const isValid = Array.isArray(redirectUris) && redirectUris.length > 0 && redirectUris.length <= MAX_REDIRECT_URIS
    && redirectUris.every((uri) => typeof uri === 'string' && isAllowedRedirectUri(uri));
  if (!isValid) throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be https or local http URLs without a fragment');
  return redirectUris;
}

function validatedClientName(clientName, fallback) {
  if (clientName === undefined) return fallback;
  if (typeof clientName !== 'string' || !clientName.trim() || clientName.length > MAX_CLIENT_NAME_LENGTH) {
    throw new OAuthError('invalid_client_metadata', 'client_name is invalid');
  }
  return clientName.trim();
}

async function registerDynamicClient(metadata) {
  const redirectUris = validatedRedirectUris(metadata.redirect_uris);
  const authMethod = metadata.token_endpoint_auth_method ?? 'client_secret_basic';
  if (!TOKEN_ENDPOINT_AUTH_METHODS.includes(authMethod)) {
    throw new OAuthError('invalid_client_metadata', 'unsupported token_endpoint_auth_method');
  }
  const grantTypes = metadata.grant_types ?? ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grantTypes) || !grantTypes.every((type) => ['authorization_code', 'refresh_token'].includes(type))) {
    throw new OAuthError('invalid_client_metadata', 'unsupported grant_types');
  }
  const clientName = validatedClientName(metadata.client_name, new URL(redirectUris[0]).hostname);

  const clientId = `dyn_${crypto.randomBytes(16).toString('hex')}`;
  const clientSecret = authMethod === 'none' ? null : crypto.randomBytes(32).toString('hex');
  await db.query(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, client_secret_hash, registration_type)
     VALUES ($1, $2, $3, $4, 'dynamic')`,
    [clientId, clientName, redirectUris, clientSecret && sha256(clientSecret)],
  );
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: clientName,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod,
    grant_types: grantTypes,
    response_types: ['code'],
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
  };
}

const isMetadataDocumentClientId = (clientId) => typeof clientId === 'string' && clientId.startsWith('https://');

async function assertPublicHost(hostname) {
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true });
  } catch {
    throw new OAuthError('invalid_client', 'client metadata host does not resolve');
  }
  const isPrivate = addresses.some(({ address, family }) => PRIVATE_ADDRESSES.check(address, family === 6 ? 'ipv6' : 'ipv4'));
  if (isPrivate) throw new OAuthError('invalid_client', 'client metadata host is not public');
}

async function fetchClientMetadataDocument(clientId) {
  const url = new URL(clientId);
  if (url.pathname === '/' || url.hash) throw new OAuthError('invalid_client', 'client_id URL must have a path');
  await assertPublicHost(url.hostname);

  let response;
  try {
    response = await fetch(url, {
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(CLIENT_METADATA_TIMEOUT_MS),
    });
  } catch {
    throw new OAuthError('invalid_client', 'client metadata document could not be fetched');
  }
  const text = response.ok ? await response.text() : '';
  if (!response.ok || text.length > CLIENT_METADATA_MAX_BYTES) {
    throw new OAuthError('invalid_client', 'client metadata document could not be fetched');
  }
  let document;
  try { document = JSON.parse(text); } catch { throw new OAuthError('invalid_client', 'client metadata document is not JSON'); }
  if (document.client_id !== clientId) throw new OAuthError('invalid_client', 'client metadata client_id does not match its URL');
  return {
    clientName: validatedClientName(document.client_name, url.hostname),
    redirectUris: validatedRedirectUris(document.redirect_uris),
  };
}

async function refreshMetadataDocumentClient(clientId) {
  const { clientName, redirectUris } = await fetchClientMetadataDocument(clientId);
  const { rows: [client] } = await db.query(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, registration_type, metadata_fetched_at)
     VALUES ($1, $2, $3, 'metadata_document', now())
     ON CONFLICT (client_id) DO UPDATE
       SET client_name = EXCLUDED.client_name, redirect_uris = EXCLUDED.redirect_uris, metadata_fetched_at = now()
     RETURNING *`,
    [clientId, clientName, redirectUris],
  );
  return client;
}

// Returns the client row, or null when the client_id is unknown.
async function findClient(clientId) {
  if (typeof clientId !== 'string' || !clientId) return null;
  const { rows: [client] } = await db.query('SELECT * FROM oauth_clients WHERE client_id = $1', [clientId]);
  if (!isMetadataDocumentClientId(clientId)) return client ?? null;
  const isFresh = client && Date.now() - new Date(client.metadata_fetched_at).getTime() < CLIENT_METADATA_TTL_MS;
  return isFresh ? client : refreshMetadataDocumentClient(clientId);
}

function readClientCredentials(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Basic ')) {
    // RFC 6749 §2.3.1: both parts are form-encoded first, so the first ':' is the separator.
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0) return {};
    return {
      clientId: decodeURIComponent(decoded.slice(0, separator)),
      clientSecret: decodeURIComponent(decoded.slice(separator + 1)),
    };
  }
  return { clientId: req.body.client_id, clientSecret: req.body.client_secret };
}

// Token endpoint: a public client (no secret registered) proves itself with
// PKCE alone; a confidential one must present its secret.
async function authenticateClient(req) {
  const { clientId, clientSecret } = readClientCredentials(req);
  const client = await findClient(clientId);
  if (!client) throw new OAuthError('invalid_client', 'unknown client', 401);
  if (!client.client_secret_hash) return client;

  const isSecretValid = typeof clientSecret === 'string'
    && crypto.timingSafeEqual(Buffer.from(sha256(clientSecret)), Buffer.from(client.client_secret_hash));
  if (!isSecretValid) throw new OAuthError('invalid_client', 'client authentication failed', 401);
  return client;
}

module.exports = { registerDynamicClient, findClient, authenticateClient, isRegisteredRedirectUri };
