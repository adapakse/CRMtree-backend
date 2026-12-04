'use strict';
// ─────────────────────────────────────────────────────────────────
// routes/oauth-metadata.js — OAuth discovery documents for AI clients.
// Mounted at /.well-known (where clients look; the web app's server
// forwards these paths here) and at /api/.well-known.
// ─────────────────────────────────────────────────────────────────

const router = require('express').Router();
const {
  publicBaseUrl, protectedResourceMetadata, authorizationServerMetadata,
} = require('../services/oauth/oauthMetadata');

router.get(['/oauth-protected-resource', '/oauth-protected-resource/api/mcp'], (req, res) => {
  res.json(protectedResourceMetadata(publicBaseUrl(req)));
});

router.get('/oauth-authorization-server', (req, res) => {
  res.json(authorizationServerMetadata(publicBaseUrl(req)));
});

module.exports = router;
