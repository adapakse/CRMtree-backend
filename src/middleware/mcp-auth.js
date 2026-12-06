'use strict';
// ─────────────────────────────────────────────────────────────────
// middleware/mcp-auth.js — /api/mcp accepts only OAuth access tokens issued
// for it (audience = this host's /api/mcp). A missing or dead token gets 401
// with the discovery pointer AI clients need to start the OAuth flow.
//
// Each connection has its own request budget (MCP_REQUESTS_PER_MINUTE, and
// the general API limit keyed by connection in middleware/api-rate-limit.js),
// so a looping assistant cannot use up the user's own budget in the app.
// ─────────────────────────────────────────────────────────────────

const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const { verifyMcpAccessToken } = require('../services/oauth/oauthService');
const { SCOPE_CRM_READ, SCOPE_CRM_WRITE, publicBaseUrl, protectedResourceMetadataUrl } = require('../services/oauth/oauthMetadata');

const INTERNAL_TOKEN_TTL = '5m';
const MCP_REQUESTS_PER_MINUTE = 60;

// gid keeps the tools' internal API calls on the connection's request budget.
const signInternalAccessToken = (claims) => jwt.sign(
  { sub: claims.sub, tenant_id: claims.tenant_id, gid: claims.gid },
  config.jwt.secret,
  { algorithm: 'HS256', expiresIn: INTERNAL_TOKEN_TTL },
);

async function requireMcpAccessToken(req, res, next) {
  try {
    const baseUrl = publicBaseUrl(req);
    const metadataUrl = protectedResourceMetadataUrl(baseUrl);
    const header = req.headers.authorization || '';
    const verified = header.startsWith('Bearer ') ? await verifyMcpAccessToken(header.slice(7), baseUrl) : null;
    if (!verified) {
      return res.status(401)
        .set('WWW-Authenticate', `Bearer resource_metadata="${metadataUrl}", scope="${SCOPE_CRM_READ} ${SCOPE_CRM_WRITE}"`)
        .json({ error: 'invalid_token' });
    }
    const { claims, clientName } = verified;
    const scopes = String(claims.scope).split(' ');
    if (!scopes.includes(SCOPE_CRM_READ)) {
      return res.status(403)
        .set('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${SCOPE_CRM_READ}", resource_metadata="${metadataUrl}"`)
        .json({ error: 'insufficient_scope' });
    }
    // No token passthrough (MCP spec): from here on the request, and every API
    // call the tools make, carries a short-lived token of our own instead.
    req.headers.authorization = `Bearer ${signInternalAccessToken(claims)}`;
    req.mcpConnection = { grantId: claims.gid, clientName, canWrite: scopes.includes(SCOPE_CRM_WRITE) };
    next();
  } catch (err) {
    next(err);
  }
}

const mcpRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: MCP_REQUESTS_PER_MINUTE,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `mcp:${req.mcpConnection.grantId}`,
  message: { error: 'Too many requests, please try again later.' },
});

module.exports = { requireMcpAccessToken, mcpRateLimit };
