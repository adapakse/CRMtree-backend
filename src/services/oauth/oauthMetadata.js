'use strict';
// ─────────────────────────────────────────────────────────────────
// services/oauth/oauthMetadata.js — public addresses of the OAuth server
// and the discovery documents AI clients read before connecting
// (RFC 9728 protected resource metadata, RFC 8414 server metadata).
//
// Every tenant host is its own issuer (https://acme.crmtree.pl), so a token
// issued on one company's address is never accepted on another's.
// ─────────────────────────────────────────────────────────────────

const SCOPE_CRM_READ = 'crm.read';
const SCOPE_CRM_WRITE = 'crm.write';
const SCOPE_OFFLINE_ACCESS = 'offline_access';
const MCP_PATH = '/api/mcp';

const LOCAL_HOST_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// The frontend server forwards the browser's host as x-crm-tenant-host
// (the same header the tenant-host guard in middleware/auth.js trusts).
function publicBaseUrl(req) {
  const host = req.headers['x-crm-tenant-host'] || req.headers.host;
  const protocol = LOCAL_HOST_PATTERN.test(host) ? 'http' : 'https';
  return `${protocol}://${host}`;
}

const mcpResourceUrl = (baseUrl) => `${baseUrl}${MCP_PATH}`;

const protectedResourceMetadataUrl = (baseUrl) => `${baseUrl}/.well-known/oauth-protected-resource${MCP_PATH}`;

function protectedResourceMetadata(baseUrl) {
  return {
    resource: mcpResourceUrl(baseUrl),
    authorization_servers: [baseUrl],
    scopes_supported: [SCOPE_CRM_READ, SCOPE_CRM_WRITE],
    bearer_methods_supported: ['header'],
    resource_name: 'CRMtree',
  };
}

function authorizationServerMetadata(baseUrl) {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/api/oauth/authorize`,
    token_endpoint: `${baseUrl}/api/oauth/token`,
    registration_endpoint: `${baseUrl}/api/oauth/register`,
    scopes_supported: [SCOPE_CRM_READ, SCOPE_CRM_WRITE, SCOPE_OFFLINE_ACCESS],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

module.exports = {
  SCOPE_CRM_READ,
  SCOPE_CRM_WRITE,
  SCOPE_OFFLINE_ACCESS,
  publicBaseUrl,
  mcpResourceUrl,
  protectedResourceMetadataUrl,
  protectedResourceMetadata,
  authorizationServerMetadata,
};
