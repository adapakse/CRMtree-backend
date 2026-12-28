'use strict';
// Lead history entry when the salesperson (assigned_to) changes: who changed it,
// when (the entry's created_at), from whom to whom. Names are stored in the entry so
// the history stays readable after a user is renamed or removed.

const db = require('../config/database');
const audit = require('./auditService');

const ACTION = 'crm_lead_owner_changed';

async function userName(id, tenantId, q) {
  if (!id) return null;
  const { rows } = await q('SELECT display_name, email FROM users WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
  return rows[0] ? (rows[0].display_name || rows[0].email || null) : null;
}

/**
 * Writes the owner-change entry. Does nothing when the owner did not change.
 * A failed write never breaks the main operation. Returns true when the entry was written.
 */
async function logLeadOwnerChange({ user, tenantId, leadId, beforeOwnerId, afterOwnerId, ipAddress, source, query }) {
  const from = beforeOwnerId || null;
  const to   = afterOwnerId || null;
  if (String(from) === String(to)) return false;
  const q = query || db.query.bind(db);
  try {
    const [fromName, toName] = await Promise.all([userName(from, tenantId, q), userName(to, tenantId, q)]);
    await audit.log({
      user,
      action:      ACTION,
      beforeState: { assigned_to: from, assigned_to_name: fromName },
      afterState:  { assigned_to: to,   assigned_to_name: toName },
      metadata:    { lead_id: leadId, from_user_id: from, to_user_id: to, ...(source ? { source } : {}) },
      ipAddress,
    });
    return true;
  } catch (err) {
    return false;
  }
}

module.exports = { logLeadOwnerChange, ACTION };
