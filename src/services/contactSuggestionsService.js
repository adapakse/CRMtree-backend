'use strict';
// E-mail addresses offered in the compose window on a lead / partner card.
// First the lead's / partner's own addresses (main contact, extra contacts, agent,
// billing address), then the tenant's CRM users. No duplicates (case-insensitive).
// Every query is scoped to the tenant.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createCollector() {
  const list = [];
  const seen = new Set();
  return {
    add(email, name) {
      const e = String(email || '').trim();
      if (!e || !e.includes('@')) return;
      const key = e.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      list.push({ email: e, name: (name && String(name).trim()) || e });
    },
    list,
  };
}

async function getContactSuggestions(db, { tenantId, leadId, partnerId } = {}) {
  const out = createCollector();

  if (leadId) {
    const id = parseInt(leadId, 10);
    if (Number.isInteger(id)) {
      const [lead, extra] = await Promise.all([
        db.query('SELECT contact_name, email, agent_name, agent_email FROM crm_leads WHERE id=$1 AND tenant_id=$2', [id, tenantId]),
        db.query(`SELECT c.contact_name, c.email FROM crm_lead_contacts c
                    JOIN crm_leads l ON l.id = c.lead_id
                   WHERE c.lead_id=$1 AND l.tenant_id=$2 ORDER BY c.id`, [id, tenantId]),
      ]);
      const l = lead.rows[0];
      if (l) {
        out.add(l.email, l.contact_name);
        extra.rows.forEach(c => out.add(c.email, c.contact_name));
        out.add(l.agent_email, l.agent_name);
      }
    }
  }

  if (partnerId) {
    const pid = String(partnerId);
    const cols = 'id, contact_name, email, billing_contact_name, billing_email, agent_name, agent_email';
    const partnerQ = UUID_RE.test(pid)
      ? await db.query(`SELECT ${cols} FROM crm_partners WHERE id=$1 AND tenant_id=$2`, [pid, tenantId])
      : await db.query(`SELECT ${cols} FROM crm_partners WHERE dwh_partner_id=$1 AND tenant_id=$2`, [parseInt(pid, 10), tenantId]);
    const p = partnerQ.rows[0];
    if (p) {
      out.add(p.email, p.contact_name);
      const extra = await db.query('SELECT contact_name, email FROM crm_partner_contacts WHERE partner_id=$1 ORDER BY id', [p.id]);
      extra.rows.forEach(c => out.add(c.email, c.contact_name));
      out.add(p.billing_email, p.billing_contact_name);
      out.add(p.agent_email, p.agent_name);
    }
  }

  const { rows: users } = await db.query(`
    SELECT display_name AS name, email
    FROM users
    WHERE is_active = true
      AND (crm_role IN ('salesperson','sales_manager') OR is_admin = true)
      AND tenant_id = $1
    ORDER BY display_name
  `, [tenantId]);
  users.forEach(u => out.add(u.email, u.name));

  return out.list;
}

module.exports = { getContactSuggestions };
