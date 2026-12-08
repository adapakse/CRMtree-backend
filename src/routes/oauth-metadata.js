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

// OpenAI checks that we own the domain before it lists the ChatGPT plugin:
// the token comes from its submission portal and is set per environment.
router.get('/openai-apps-challenge', (req, res) => {
  const token = process.env.OPENAI_APPS_CHALLENGE;
  if (!token) return res.sendStatus(404);
  res.type('text/plain').send(token);
});

module.exports = router;
