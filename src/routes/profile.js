'use strict';
// src/routes/profile.js
// Ustawienia profilu zalogowanego usera (stopka email, język interfejsu,
// powiadomienia o terminach w projektach)

const router     = require('express').Router();
const { body, param } = require('express-validator');
const db         = require('../config/database');
const { requireAuth }                  = require('../middleware/auth');
const { validate, injectAuditContext } = require('../middleware/errorHandler');
const { SUPPORTED_LOCALES }            = require('../config/locales');

router.use(requireAuth, injectAuditContext);

// PUT /api/profile/locale — interface language of the signed-in user.
// null clears the choice: the user follows the tenant's default again.
router.put('/locale',
  [body('locale').optional({ nullable: true }).isIn(SUPPORTED_LOCALES)],
  validate,
  async (req, res, next) => {
    try {
      const locale = req.body.locale ?? null;
      await db.query(
        'UPDATE users SET locale = $1 WHERE id = $2 AND tenant_id = $3',
        [locale, req.user.id, req.tenantId]
      );
      res.json({ locale });
    } catch (err) { next(err); }
  }
);

// PUT /api/profile/theme — light or dark theme of the signed-in user, kept on
// the account so it follows them to every computer.
router.put('/theme',
  [body('theme_mode').isIn(['light', 'dark'])],
  validate,
  async (req, res, next) => {
    try {
      await db.query(
        'UPDATE users SET theme_mode = $1 WHERE id = $2 AND tenant_id = $3',
        [req.body.theme_mode, req.user.id, req.tenantId]
      );
      res.json({ theme_mode: req.body.theme_mode });
    } catch (err) { next(err); }
  }
);

// PUT /api/profile/project-deadline-notifications — the user's own switch for
// the automatic project deadline e-mails (daily overdue summary, end date
// changed, project became delayed), in every project at once.
router.put('/project-deadline-notifications',
  [body('is_enabled').isBoolean({ strict: true })],
  validate,
  async (req, res, next) => {
    try {
      await db.query(
        'UPDATE users SET project_deadline_notifications_enabled = $1 WHERE id = $2 AND tenant_id = $3',
        [req.body.is_enabled, req.user.id, req.tenantId]
      );
      res.json({ project_deadline_notifications_enabled: req.body.is_enabled });
    } catch (err) { next(err); }
  }
);

// GET /api/profile/signature — pobierz HTML stopki bieżącego usera
router.get('/signature', async (req, res, next) => {
  try {
    const { rows } = await db.query(
      'SELECT html FROM user_email_signatures WHERE user_id = $1 AND tenant_id = $2',
      [req.user.id, req.tenantId]
    );
    res.json({ html: rows[0]?.html || '' });
  } catch (err) { next(err); }
});

// PUT /api/profile/signature — zapisz HTML stopki
router.put('/signature',
  [body('html').optional({ nullable: true }).isString()],
  validate,
  async (req, res, next) => {
    try {
      const html = req.body.html ?? '';
      await db.query(`
        INSERT INTO user_email_signatures (user_id, html, updated_at, tenant_id)
        VALUES ($1, $2, NOW(), $3)
        ON CONFLICT (user_id) DO UPDATE SET html = EXCLUDED.html, updated_at = NOW()
      `, [req.user.id, html, req.tenantId]);
      res.json({ ok: true });
    } catch (err) { next(err); }
  }
);

// ── Email templates (own ones only, inside the signed-in user's tenant) ──────
const TEMPLATE_COLUMNS = 'id, user_id, name, body, created_at, updated_at';

router.get('/email-templates', async (req, res, next) => {
  try {
    const { rows } = await db.query(
      `SELECT ${TEMPLATE_COLUMNS} FROM user_email_templates
       WHERE user_id = $1 AND tenant_id = $2
       ORDER BY name ASC`,
      [req.user.id, req.tenantId]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

router.post('/email-templates',
  [
    body('name').isString().trim().notEmpty().isLength({ max: 200 }),
    body('body').optional({ nullable: true }).isString(),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { rows } = await db.query(
        `INSERT INTO user_email_templates (tenant_id, user_id, name, body)
         VALUES ($1, $2, $3, $4)
         RETURNING ${TEMPLATE_COLUMNS}`,
        [req.tenantId, req.user.id, req.body.name, req.body.body ?? '']
      );
      res.json(rows[0]);
    } catch (err) { next(err); }
  }
);

router.put('/email-templates/:id',
  [
    param('id').isUUID(),
    body('name').optional().isString().trim().notEmpty().isLength({ max: 200 }),
    body('body').optional({ nullable: true }).isString(),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { rows } = await db.query(
        `UPDATE user_email_templates
         SET name = COALESCE($1, name), body = COALESCE($2, body), updated_at = NOW()
         WHERE id = $3 AND user_id = $4 AND tenant_id = $5
         RETURNING ${TEMPLATE_COLUMNS}`,
        [req.body.name ?? null, req.body.body ?? null, req.params.id, req.user.id, req.tenantId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Nie znaleziono' });
      res.json(rows[0]);
    } catch (err) { next(err); }
  }
);

router.delete('/email-templates/:id',
  [param('id').isUUID()],
  validate,
  async (req, res, next) => {
    try {
      await db.query(
        'DELETE FROM user_email_templates WHERE id = $1 AND user_id = $2 AND tenant_id = $3',
        [req.params.id, req.user.id, req.tenantId]
      );
      res.json({ ok: true });
    } catch (err) { next(err); }
  }
);

module.exports = router;
