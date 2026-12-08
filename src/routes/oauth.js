'use strict';
// ─────────────────────────────────────────────────────────────────
// routes/oauth.js — /api/oauth, the OAuth 2.1 server AI assistants use to
// connect to /api/mcp. Flow and rules: services/oauth/oauthService.js.
// Discovery documents: routes/oauth-metadata.js.
// ─────────────────────────────────────────────────────────────────

const router = require('express').Router();
const rateLimit = require('express-rate-limit');
const { body, param, query } = require('express-validator');
const db = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/errorHandler');
const { hasCrmAccess, isFeatureEnabled } = require('../middleware/crm-rbac');
const { OAuthError } = require('../services/oauth/oauthError');
const { registerDynamicClient, findClient, authenticateClient } = require('../services/oauth/oauthClientService');
const { publicBaseUrl } = require('../services/oauth/oauthMetadata');
const oauth = require('../services/oauth/oauthService');
const { getMcpAccess, readableModules, writableModules } = require('../services/mcp/mcpConfigService');

const CONSENT_PAGE_PATH = '/oauth/consent';
const HOUR_MS = 3600 * 1000;

// Registration needs no sign-in (RFC 7591), so it gets its own limit.
const registerLimit = rateLimit({ windowMs: HOUR_MS, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
const tokenLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false });

function sendOAuthError(err, res, next) {
  if (!(err instanceof OAuthError)) return next(err);
  return res.status(err.status).json(err);
}

router.post('/register', registerLimit, async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store').status(201).json(await registerDynamicClient(req.body || {}));
  } catch (err) {
    sendOAuthError(err, res, next);
  }
});

// The browser lands here from the AI app; the consent itself is a page of the web app.
router.get('/authorize', async (req, res, next) => {
  const baseUrl = publicBaseUrl(req);
  try {
    const { request } = await oauth.validateAuthorizationRequest(req.query, baseUrl);
    const ticket = oauth.signAuthorizationRequest(request);
    res.redirect(302, `${baseUrl}${CONSENT_PAGE_PATH}?request=${encodeURIComponent(ticket)}`);
  } catch (err) {
    if (!(err instanceof OAuthError)) return next(err);
    res.redirect(302, err.redirectUrl ?? `${baseUrl}${CONSENT_PAGE_PATH}?error=${encodeURIComponent(err.code)}`);
  }
});

async function unavailableReason(user) {
  if (!hasCrmAccess(user)) return 'no_crm_access';
  if (!(await isFeatureEnabled(user.tenant_id, 'mcp'))) return 'module_disabled';
  return null;
}

router.get('/consent', requireAuth, [query('request').isString().notEmpty()], validate, async (req, res, next) => {
  try {
    const request = oauth.verifyAuthorizationRequest(req.query.request, publicBaseUrl(req));
    const client = await findClient(request.client_id);
    if (!client) throw new OAuthError('invalid_client', 'unknown client_id');
    const { rows: [tenant] } = await db.query('SELECT name FROM tenants WHERE id = $1', [req.user.tenant_id]);
    const access = await getMcpAccess(req.user.tenant_id);
    res.json({
      client_name: client.client_name,
      redirect_host: new URL(request.redirect_uri).host,
      scopes: (await oauth.scopeAllowedByTenant(request.scope, req.user.tenant_id)).split(' '),
      modules: readableModules(access),
      writable_modules: writableModules(access),
      user: { display_name: req.user.display_name, email: req.user.email },
      tenant_name: tenant?.name ?? null,
      unavailable_reason: await unavailableReason(req.user),
    });
  } catch (err) {
    sendOAuthError(err, res, next);
  }
});

router.post('/consent', requireAuth,
  [body('request').isString().notEmpty(), body('decision').isIn(['approve', 'deny'])], validate,
  async (req, res, next) => {
    try {
      const request = oauth.verifyAuthorizationRequest(req.body.request, publicBaseUrl(req));
      if (req.body.decision === 'deny') return res.json({ redirect_url: oauth.denyAuthorizationRequest(request) });
      if (await unavailableReason(req.user)) throw new OAuthError('access_denied', 'this account cannot connect AI assistants', 403);
      res.json({ redirect_url: await oauth.approveAuthorizationRequest(request, req.user) });
    } catch (err) {
      sendOAuthError(err, res, next);
    }
  });

// "My settings" -> AI assistants: the signed-in user's own connections.
router.get('/connections', requireAuth, async (req, res, next) => {
  try {
    res.json(await oauth.listConnections(req.user.id));
  } catch (err) {
    next(err);
  }
});

router.delete('/connections/:id', requireAuth, [param('id').isUUID()], validate, async (req, res, next) => {
  try {
    if (!(await oauth.revokeConnection(req.user, req.params.id))) {
      return res.status(404).json({ error: 'Connection not found' });
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

router.post('/token', tokenLimit, async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const client = await authenticateClient(req);
    const baseUrl = publicBaseUrl(req);
    const { grant_type: grantType } = req.body;
    if (grantType === 'authorization_code') {
      return res.json(await oauth.exchangeAuthorizationCode({
        client,
        code: req.body.code,
        redirectUri: req.body.redirect_uri,
        codeVerifier: req.body.code_verifier,
        resource: req.body.resource,
      }, baseUrl));
    }
    if (grantType === 'refresh_token') {
      return res.json(await oauth.refreshAccessToken({ client, refreshToken: req.body.refresh_token }, baseUrl));
    }
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  } catch (err) {
    sendOAuthError(err, res, next);
  }
});

module.exports = router;
