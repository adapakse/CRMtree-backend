'use strict';
// src/jobs/mailbox-backfill.js
//
// Advances the initial imports of the Inbox module (services/mailboxBackfillService.js)
// once a minute. A pass that is still running is not started again, so a slow
// provider cannot pile up overlapping imports.

const logger = require('../utils/logger');
const mailboxBackfillService = require('../services/mailboxBackfillService');

const TICK_INTERVAL_MS = 60_000;
let isPassRunning = false;

async function tick() {
  if (isPassRunning) return;
  isPassRunning = true;
  try {
    await mailboxBackfillService.runPendingBackfills();
  } catch (err) {
    logger.error('[mailbox-backfill] Tick error', { error: err.message });
  } finally {
    isPassRunning = false;
  }
}

function startMailboxBackfillJob() {
  setInterval(tick, TICK_INTERVAL_MS);
  logger.info('[mailbox-backfill] Job started (running every minute)');
}

module.exports = { startMailboxBackfillJob };
