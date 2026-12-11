'use strict';
// middleware/lead-create-rules.js
//
// Validation of the fields a CRM user may set when creating a lead by hand —
// shared by POST /api/crm/leads and "create lead from e-mail" in the Inbox,
// so both accept exactly the same input (the logic is in leadCreateService).

const { body } = require('express-validator');

const leadCreateRules = [
  body('company').notEmpty().trim(),
  body('contact_name').optional().trim(),
  body('contact_title').optional().trim(),
  body('email').optional({ nullable: true, checkFalsy: true }).isEmail().normalizeEmail(),
  body('phone').optional().trim(),
  body('source').optional().trim(),
  // Lista dozwolonych etapów zależy od tenanta (tenant_lead_stages), więc nie
  // da się jej zamknąć w isIn() — sprawdzamy ją w handlerze.
  body('stage').optional().isString().trim(),
  body('value_pln').optional({ nullable: true }).isFloat({ min: 0 }),
  body('annual_turnover_currency').optional({ nullable: true }).isString(),
  body('online_pct').optional({ nullable: true }).isInt({ min: 0, max: 100 }),
  body('probability').optional({ nullable: true }).isInt({ min: 0, max: 100 }),
  body('close_date').optional({ nullable: true }).isDate(),
  body('industry').optional().trim(),
  body('assigned_to').optional({ nullable: true, checkFalsy: true }).matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
  body('tags').optional().isArray(),
  body('notes').optional().trim(),
  body('hot').optional().isBoolean(),
  body('first_contact_date').optional({ nullable: true }).isDate(),
  body('nip').optional({ nullable: true }).trim(),
  body('first_contact_date').optional({ nullable: true }).isDate(),
];

module.exports = { leadCreateRules };
