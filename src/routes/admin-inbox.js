'use strict';
// routes/admin-inbox.js — /api/admin/inbox
//
// Tenant admin settings of the Inbox module: how long unlinked messages stay
// in the index, and how many days back a newly connected mailbox is imported.
// The admin sets the numbers only — mailboxes themselves stay private.

const router = require('express').Router();
const { body } = require('express-validator');
const audit = require('../services/auditService');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireFeature } = require('../middleware/crm-rbac');
const { validate, injectAuditContext } = require('../middleware/errorHandler');
const mailboxService = require('../services/mailboxService');
const { FEATURE } = require('../services/mailboxIndexService');

router.use(requireAuth, requireAdmin, injectAuditContext, requireFeature(FEATURE));

const daysRule = (field) => body(field)
  .isInt({ min: mailboxService.MIN_SETTING_DAYS, max: mailboxService.MAX_RETENTION_DAYS }).toInt();

router.get('/settings', async (req, res, next) => {
  try {
    res.json(await mailboxService.getSettings(req.tenantId));
  } catch (err) { next(err); }
});

router.put(
  '/settings',
  [daysRule('retention_days'), daysRule('backfill_days')],
  validate,
  async (req, res, next) => {
    try {
      const before = await mailboxService.getSettings(req.tenantId);
      const after = await mailboxService.updateSettings(
        req.tenantId,
        { retentionDays: req.body.retention_days, backfillDays: req.body.backfill_days },
        req.user.id,
      );
      await audit.log({
        user: req.user,
        action: 'mailbox_settings_updated',
        beforeState: { retention_days: before.retention_days, backfill_days: before.backfill_days },
        afterState: { retention_days: after.retention_days, backfill_days: after.backfill_days },
        ipAddress: req.auditContext?.ipAddress,
      });
      res.json(after);
    } catch (err) {
      if (err.code === mailboxService.ERRORS.INVALID_SETTINGS) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  },
);

module.exports = router;
