'use strict';
// src/jobs/mailbox-retention.js
//
// Removes Inbox index rows that are not linked to a lead or partner and are
// older than the tenant's retention (services/mailboxService.js). The delete
// is idempotent, so an hourly tick keeps the job stateless — same setInterval
// pattern as exchange-rates-sync.js.

const logger = require('../utils/logger');
const mailboxService = require('../services/mailboxService');

async function tick() {
  try {
    const removedCount = await mailboxService.purgeExpiredMessages();
    if (removedCount) logger.info('[mailbox-retention] Expired messages removed', { removedCount });
  } catch (err) {
    logger.error('[mailbox-retention] Tick error', { error: err.message });
  }
}

function startMailboxRetentionJob() {
  tick();
  setInterval(tick, 60 * 60_000);
  logger.info('[mailbox-retention] Job started (running hourly)');
}

module.exports = { startMailboxRetentionJob };
