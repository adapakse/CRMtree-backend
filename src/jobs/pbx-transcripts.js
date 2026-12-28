'use strict';
// src/jobs/pbx-transcripts.js
//
// Fetches finished call transcripts from ip-pbx.eu (it has no webhook) — see
// pbxTranscriptService.js.

const logger = require('../utils/logger');
const pbxTranscriptService = require('../services/pbxTranscriptService');

let isRunning = false;

async function tick() {
  if (isRunning) return;
  isRunning = true;
  try {
    await pbxTranscriptService.processDueTranscripts();
    await pbxTranscriptService.processDueAnalyses();
    await pbxTranscriptService.resumeInterruptedAnalyses();
  } catch (err) {
    logger.error('[pbx-transcripts] Tick error', { error: err.message });
  } finally {
    isRunning = false;
  }
}

function startPbxTranscriptsJob() {
  setInterval(tick, 15_000);
  logger.info('[pbx-transcripts] Job started (polling every 15 seconds)');
}

module.exports = { startPbxTranscriptsJob };
