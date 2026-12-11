'use strict';
// routes/crm-inbox.js — /api/crm/inbox
//
// The CRM user's own mailbox. Every route acts on the mailbox of req.user and
// nobody else's: there is no user parameter anywhere, and a message of another
// user answers 404 (see services/mailboxService.js for the rules).
// Gated by the paid tenant module 'email_inbox' (switched on by the super admin).

const router = require('express').Router();
const { body, param, query } = require('express-validator');
const db = require('../config/database');
const { requireAuth } = require('../middleware/auth');
const { validate, injectAuditContext } = require('../middleware/errorHandler');
const { crmAuth, loadCrmScope, canOperateForOwner, requireFeature } = require('../middleware/crm-rbac');
const { leadCreateRules } = require('../middleware/lead-create-rules');
const { isTrainingMode } = require('../utils/trainingMode');
const mailboxService = require('../services/mailboxService');
const { FEATURE } = require('../services/mailboxIndexService');
const { LEAD_CREATE_ERRORS } = require('../services/leadCreateService');

const LEAD_CREATE_MESSAGES = {
  [LEAD_CREATE_ERRORS.UNKNOWN_STAGE]: 'Unknown lead stage.',
  [LEAD_CREATE_ERRORS.NIP_TAKEN]: 'This tax ID is already assigned to another record.',
};

// The Inbox works with whichever provider the tenant has active — it only needs one to be set.
async function requireAnyEmailProvider(req, res, next) {
  try {
    if (await isTrainingMode(req.tenantId)) return next();
    const { rows: [tenant] } = await db.query(
      'SELECT active_email_provider FROM tenants WHERE id = $1', [req.tenantId],
    );
    if (tenant?.active_email_provider) return next();
    return res.status(400).json({
      error: 'E-mail is not configured for this organisation.',
      code: 'PROVIDER_NOT_ACTIVE',
    });
  } catch (err) { next(err); }
}

router.use(requireAuth, injectAuditContext, crmAuth, requireFeature(FEATURE), requireAnyEmailProvider, loadCrmScope);

function sendServiceError(res, next, err) {
  if (Object.values(mailboxService.ERRORS).includes(err.code)) {
    return res.status(err.status).json({ error: err.message, code: err.code, ...(err.details || {}) });
  }
  if (LEAD_CREATE_MESSAGES[err.code]) {
    return res.status(err.status).json({ error: LEAD_CREATE_MESSAGES[err.code], code: err.code });
  }
  return next(err);
}

const handle = (action) => async (req, res, next) => {
  try {
    await action(req, res);
  } catch (err) {
    sendServiceError(res, next, err);
  }
};

const scopeCheckFor = (req) => (ownerId) => canOperateForOwner(req, ownerId);
// Read scope of CRM records, as resolved by loadCrmScope.
const readScopeCheckFor = (req) => (ownerId) => Boolean(
  req.user.is_admin || req.crmGlobalRead
  || (Array.isArray(req.crmScopeUserIds) && req.crmScopeUserIds.includes(ownerId)),
);
const messageIdRule = param('id').isUUID();

router.get(
  '/',
  [
    query('view').optional({ values: 'falsy' }).isIn(mailboxService.VIEWS),
    query('q').optional({ values: 'falsy' }).isString().trim().isLength({ max: 200 }),
    query('page').optional({ values: 'falsy' }).isInt({ min: 1 }).toInt(),
    query('page_size').optional({ values: 'falsy' }).isInt({ min: 1, max: mailboxService.MAX_PAGE_SIZE }).toInt(),
  ],
  validate,
  handle(async (req, res) => {
    res.json(await mailboxService.listMessages({
      userId: req.user.id,
      view: req.query.view || 'all',
      search: req.query.q || undefined,
      page: typeof req.query.page === 'number' ? req.query.page : 1,
      pageSize: typeof req.query.page_size === 'number' ? req.query.page_size : mailboxService.MAX_PAGE_SIZE,
      canViewOwner: readScopeCheckFor(req),
    }));
  }),
);

router.get('/counts', handle(async (req, res) => {
  res.json(await mailboxService.getCounts(req.user.id));
}));

router.get('/blocklist', handle(async (req, res) => {
  res.json({ items: await mailboxService.listBlocklist(req.user.id) });
}));

router.post(
  '/blocklist',
  [body('pattern').isString().trim().isLength({ min: 3, max: 320 })],
  validate,
  handle(async (req, res) => {
    const entry = await mailboxService.addToBlocklist({
      userId: req.user.id, tenantId: req.tenantId, pattern: req.body.pattern,
    });
    res.status(201).json(entry);
  }),
);

router.delete('/blocklist/:entryId', [param('entryId').isUUID()], validate, handle(async (req, res) => {
  const isRemoved = await mailboxService.removeFromBlocklist(req.params.entryId, req.user.id);
  if (!isRemoved) return res.status(404).json({ error: 'Blocklist entry not found.' });
  return res.status(204).end();
}));

router.get('/:id', [messageIdRule], validate, handle(async (req, res) => {
  res.json(await mailboxService.getMessage(req.params.id, req.user.id, readScopeCheckFor(req)));
}));

router.get('/:id/lead-draft', [messageIdRule], validate, handle(async (req, res) => {
  res.json(await mailboxService.getLeadDraft({
    messageId: req.params.id,
    userId: req.user.id,
    tenantId: req.tenantId,
    canOperateForOwner: scopeCheckFor(req),
  }));
}));

router.post('/:id/create-lead', [messageIdRule, ...leadCreateRules], validate, handle(async (req, res) => {
  const result = await mailboxService.createLeadFromMessage({
    messageId: req.params.id,
    fields: req.body,
    user: req.user,
    tenantId: req.tenantId,
    isCrmManager: req.isCrmManager,
    canOperateForOwner: scopeCheckFor(req),
    ipAddress: req.auditContext?.ipAddress,
  });
  res.status(201).json(result);
}));

router.post(
  '/:id/link',
  [
    messageIdRule,
    body('lead_id').optional({ nullable: true }).isInt({ min: 1 }).toInt(),
    body('partner_id').optional({ nullable: true }).isUUID(),
    body('add_as_contact').optional().isBoolean({ strict: true }),
    body().custom((value) => Boolean(value?.lead_id) !== Boolean(value?.partner_id))
      .withMessage('Provide exactly one of lead_id and partner_id.'),
  ],
  validate,
  handle(async (req, res) => {
    res.json(await mailboxService.linkMessageToRecord({
      messageId: req.params.id,
      leadId: req.body.lead_id || null,
      partnerId: req.body.partner_id || null,
      addAsContact: req.body.add_as_contact === true,
      userId: req.user.id,
      tenantId: req.tenantId,
      canOperateForOwner: scopeCheckFor(req),
    }));
  }),
);

router.post('/:id/dismiss', [messageIdRule], validate, handle(async (req, res) => {
  await mailboxService.dismissMessage(req.params.id, req.user.id);
  res.status(204).end();
}));

module.exports = router;
