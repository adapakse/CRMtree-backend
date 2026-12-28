"use strict";
// src/routes/crm-partners.js
// Analogicznie do crm-leads.js — dodano integrację z Google Calendar przy tworzeniu spotkania.

const express  = require("express");
const router   = express.Router();
const { pool } = require("../config/database");
const { requireAuth } = require("../middleware/auth");
const { crmAuth, loadCrmScope, loadCrmModuleGrants, canOperateForOwner, requireFeature, pushCrmScopeCondition } = require("../middleware/crm-rbac");
const projectCrmLinkService = require("../services/projectCrmLinkService");
const tenantFields = require("../services/tenantFieldService");
const calendarService = require("../services/calendarService");
const { autoSavePartnerContacts } = require("../services/gmailProcessor");
const audit    = require("../services/auditService");
const onboardingWithdrawal = require("../services/onboardingWithdrawalService");
const { body } = require("express-validator");
const { validate } = require("../middleware/errorHandler");
const config   = require("../config");
const email    = require("../utils/email");
const pushService = require("../services/pushService");
const pbxTranscriptService = require("../services/pbxTranscriptService");
const { resolveLocale } = require("../config/locales");
const logger   = require("../utils/logger");
const { isAllowedLogoUpdate } = require("../utils/logoPath");
const { ANSWERED_AFTER_MISSED_SQL } = require("../utils/missedCallsSql");

// Wspólne middleware dla wszystkich tras (requireAuth + crmAuth są też per-route dla jasności)
router.use(requireAuth, crmAuth, loadCrmScope, loadCrmModuleGrants("partners"));

// ── Pomocnicze ────────────────────────────────────────────────────────────────
function assertManager(req, res) {
  const u = req.user;
  if (!u?.is_admin && u?.crm_role !== "sales_manager") {
    res.status(403).json({ error: "Brak uprawnień" });
    return false;
  }
  return true;
}

async function isOnboardingGroupMember(userId, pool) {
  const { rows } = await pool.query(
    `SELECT 1 FROM user_group_roles ugr
     JOIN group_profiles gp ON gp.id = ugr.group_id
     WHERE ugr.user_id = $1 AND gp.is_active = TRUE AND gp.name ILIKE '%onboarding%'
     LIMIT 1`,
    [userId]
  );
  return rows.length > 0;
}

// ═══════════════════════════════════════════════════════════════════════════════
// LISTA PARTNERÓW
// ═══════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════════
// ONBOARDING PANEL — globalne endpointy dla panelu Onboarding
// ══════════════════════════════════════════════════════════════════════════════

// GET /api/crm/partners/onboarding — lista partnerów w statusie 'onboarding'
// z zadaniami i postępem. Manager widzi wszystkich, handlowiec tylko swoich.
router.get("/onboarding", requireAuth, crmAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const isManager = req.isCrmManager;

    const { search = '', assigned_to = '' } = req.query;
    const params = [req.tenantId];
    const conds  = ["p.tenant_id = $1", "p.status = 'onboarding'"];

    if (req.user.is_admin || req.user.crm_role === 'sales_manager') {
      // admin i manager widzą wszystkich partnerów w onboardingu
    } else {
      // Handlowiec z grupy onboarding widzi wszystkich.
      // Pozostali widzą partnerów gdzie są managerem LUB mają przypisane zadania.
      const inOnboardingGroup = await isOnboardingGroupMember(userId, pool).catch(() => false);
      if (!inOnboardingGroup) {
        params.push(userId);
        conds.push(`(
          p.manager_id = $${params.length}
          OR EXISTS (
            SELECT 1 FROM crm_onboarding_tasks t
            WHERE t.partner_id = p.id AND t.assigned_to = $${params.length}
          )
        )`);
      }
    }
    if (search) {
      params.push(`%${search}%`);
      conds.push(`(p.company ILIKE $${params.length} OR p.nip ILIKE $${params.length})`);
    }

    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

    const { rows: partners } = await pool.query(`
      SELECT p.id,
             COALESCE(COALESCE(dm.company_name, dm.name), p.company) AS company,
             COALESCE(dm.tax_numbers, p.nip) AS nip,
             p.onboarding_step, p.status,
             p.created_at, p.manager_id,
             p.dwh_partner_id,
             u.display_name AS manager_name,
             (SELECT COUNT(*) FROM crm_onboarding_tasks t WHERE t.partner_id = p.id)::int AS task_count,
             (SELECT COUNT(*) FROM crm_onboarding_tasks t WHERE t.partner_id = p.id AND t.done = true)::int AS done_count
      FROM crm_partners p
      LEFT JOIN dwh.${req.dwhPrefix}_partner dm ON dm.partner_id = p.dwh_partner_id
      LEFT JOIN users u ON u.id = p.manager_id AND u.tenant_id = $1
      ${where}
      ORDER BY p.created_at DESC
    `, params);

    res.json(partners);
  } catch (err) {
    console.error("GET /onboarding error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// GET /api/crm/partners/onboarding/tasks — wszystkie zadania dla panelu onboarding
// Filtry: partner_id, assigned_to, step, done
router.get("/onboarding/tasks", requireAuth, crmAuth, async (req, res) => {
  try {
    const userId   = req.user.id;
    const isManager = req.isCrmManager;
    const { partner_id, assigned_to, step, done } = req.query;

    const params = [req.tenantId];
    const conds  = ["p.tenant_id = $1", "p.status = 'onboarding'"];

    if (!isManager) {
      const inOnboardingGroup = await isOnboardingGroupMember(userId, pool).catch(() => false);
      if (!inOnboardingGroup) {
        // Handlowiec widzi zadania gdzie jest przypisany LUB jest managerem partnera
        params.push(userId);
        conds.push(`(t.assigned_to = $${params.length} OR p.manager_id = $${params.length})`);
      } else if (assigned_to) {
        params.push(assigned_to);
        conds.push(`t.assigned_to = $${params.length}`);
      }
    } else if (assigned_to) {
      params.push(assigned_to);
      conds.push(`t.assigned_to = $${params.length}`);
    }

    if (partner_id) {
      params.push(partner_id);
      conds.push(`t.partner_id = $${params.length}`);
    }
    if (step !== undefined && step !== '') {
      params.push(parseInt(step));
      conds.push(`t.step = $${params.length}`);
    }
    if (done !== undefined && done !== '') {
      params.push(done === 'true');
      conds.push(`t.done = $${params.length}`);
    }

    const where = 'WHERE ' + conds.join(' AND ');

    const { rows } = await pool.query(`
      SELECT t.*,
             p.company AS partner_name, p.nip AS partner_nip, p.onboarding_step AS partner_step,
             u.display_name AS assigned_to_name,
             db.display_name AS done_by_name
      FROM crm_onboarding_tasks t
      JOIN crm_partners p ON p.id = t.partner_id
      LEFT JOIN users u  ON u.id  = t.assigned_to AND u.tenant_id  = $1
      LEFT JOIN users db ON db.id = t.done_by     AND db.tenant_id = $1
      ${where}
      ORDER BY t.due_date ASC NULLS LAST, t.created_at ASC
    `, params);

    res.json(rows);
  } catch (err) {
    console.error("GET /onboarding/tasks error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.get("/", requireAuth, crmAuth, async (req, res) => {
  try {
    const {
      search = "", status = "", group_name = "",
      manager_id = "", industry = "",
      page = "1", limit = "50",
      sort = "company", dir = "asc",
    } = req.query;

    const allowedSort = ["company", "status", "contract_signed", "contract_value", "created_at",
                         "industry", "group_name", "manager_name", "contract_expires"];
    const sortCol = allowedSort.includes(sort) ? sort : "company";
    const sortDir = dir === "desc" ? "DESC" : "ASC";

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const params = [req.tenantId];
    const where  = [];

    // tenant scope
    where.push(`p.tenant_id = $1`);
    // Pomijaj partnerów bez sensownej nazwy — wymagane co najmniej 2 litery
    where.push(`LENGTH(REGEXP_REPLACE(COALESCE(p.company, dm.company_name, dm.name, ''), '[^a-zA-ZąćęłńóśźżĄĆĘŁŃÓŚŹŻ]', '', 'g')) >= 2`);
    // Wyklucz partnerów w trakcie onboardingu — widoczni tylko w panelu Onboarding
    where.push(`(p.status IS NULL OR p.status != 'onboarding')`);
    // Wyklucz konta testowe z DWH
    where.push(`COALESCE(dm.is_test_account, false) = false`);

    if (search) {
      params.push(`%${search}%`);
      where.push(`(
        COALESCE(p.company, dm.company_name, dm.name) ILIKE $${params.length}
        OR dm.company_name ILIKE $${params.length}
        OR dm.name ILIKE $${params.length}
        OR p.email ILIKE $${params.length}
        OR COALESCE(p.nip, dm.tax_numbers) ILIKE $${params.length}
        OR p.contact_name ILIKE $${params.length}
        OR p.phone ILIKE $${params.length}
      )`);
    }
    if (status) {
      params.push(status);
      // A partner known only from the data warehouse has no CRM status and
      // is listed as active, so it has to match the "active" filter too.
      where.push(`COALESCE(p.status, 'active') = $${params.length}`);
    }
    if (group_name) {
      params.push(group_name);
      where.push(`COALESCE(CASE WHEN dm.partner_group = 'Partner_basic' THEN NULL ELSE dm.partner_group END, g.name) = $${params.length}`);
    }
    if (industry) {
      params.push(industry);
      where.push(`p.industry = $${params.length}`);
    }
    // Scope widoczności
    if (req.user.is_admin || req.crmGlobalRead) {
      if (manager_id) { params.push(manager_id); where.push(`p.manager_id = $${params.length}`); }
    } else if (req.user.crm_role === 'sales_manager') {
      if (manager_id) {
        params.push(manager_id); where.push(`p.manager_id = $${params.length}`);
      } else {
        pushCrmScopeCondition(req.crmScopeUserIds, 'p.manager_id', params, where);
      }
    } else {
      // own partners, plus partners of anyone this user is actively substituting
      const scopeIds = (req.crmScopeUserIds && req.crmScopeUserIds.length)
        ? req.crmScopeUserIds
        : [req.user.id];
      params.push(scopeIds); where.push(`p.manager_id = ANY($${params.length}::uuid[])`);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const orderExpr =
      sortCol === 'company'
        ? `COALESCE(p.company, dm.company_name, dm.name) ${sortDir} NULLS LAST`
      : sortCol === 'group_name'
        ? `COALESCE(CASE WHEN dm.partner_group = 'Partner_basic' THEN NULL ELSE dm.partner_group END, g.name) ${sortDir} NULLS LAST`
      : sortCol === 'manager_name'
        ? `u.display_name ${sortDir} NULLS LAST`
      : `p.${sortCol} ${sortDir} NULLS LAST`;

    const countQ = await pool.query(
      `SELECT COUNT(*)
       FROM dwh.${req.dwhPrefix}_partner dm
       FULL OUTER JOIN crm_partners p ON p.dwh_partner_id = dm.partner_id
       LEFT JOIN crm_partner_groups g ON g.id = p.group_id
       ${whereSql}`,
      params
    );
    const total = parseInt(countQ.rows[0].count);

    params.push(parseInt(limit), offset);
    const rows = await pool.query(
      `SELECT dm.partner_id                                                        AS id,
              p.id                                                                  AS crm_uuid,
              COALESCE(p.company, dm.company_name, dm.name)                        AS company,
              dm.partner_id                                                         AS dwh_partner_id,
              COALESCE(dm.company_name, dm.name)                                   AS dwh_company_name,
              dm.subdomain,
              dm.billing_language                                                   AS language,
              dm.billing_currency                                                   AS partner_currency,
              dm.country,
              dm.tax_numbers                                                        AS dwh_nip,
              dm.is_test_account,
              COALESCE(p.status, 'active')                                         AS status,
              p.manager_id,
              u.display_name                                                        AS manager_name,
              p.contract_value,
              p.contract_signed,
              p.onboarding_step,
              p.tags,
              COALESCE(CASE WHEN dm.partner_group = 'Partner_basic' THEN NULL ELSE dm.partner_group END, g.name) AS group_name,
              (SELECT COUNT(*) FROM crm_partner_activities WHERE partner_id = p.id AND tenant_id = p.tenant_id AND type != 'email' AND status IS NOT NULL AND status != 'closed')::int AS non_email_activity_count,
              (SELECT COUNT(*) FROM crm_partner_activities WHERE partner_id = p.id AND tenant_id = p.tenant_id AND type = 'email' AND is_read = false)::int AS new_email_count,
              (SELECT MAX(updated_at) FROM crm_partner_activities WHERE partner_id = p.id AND tenant_id = p.tenant_id AND type = 'email' AND is_read = false) AS last_reply_at,
              (SELECT COUNT(*) FROM sms_messages
                 WHERE partner_id = p.id AND tenant_id = p.tenant_id AND direction = 'inbound' AND is_read = false)::int AS unread_sms_count,
              (SELECT COUNT(*) FROM whatsapp_messages
                 WHERE partner_id = p.id AND tenant_id = p.tenant_id AND direction = 'incoming' AND is_read = false)::int AS unread_whatsapp_count,
              (SELECT COUNT(*) FROM pbx_call_log c
                 WHERE c.partner_id = p.id AND c.tenant_id = p.tenant_id AND c.direction = 'inbound' AND c.status = 'missed'
                   AND NOT EXISTS (
                     SELECT 1 FROM pbx_call_log c2
                     WHERE c2.partner_id = c.partner_id AND c2.tenant_id = c.tenant_id
                       AND ${ANSWERED_AFTER_MISSED_SQL}
                   ))::int AS missed_call_count,
              (SELECT COUNT(*) FROM crm_partner_documents WHERE partner_id = p.id AND tenant_id = p.tenant_id)::int AS doc_count,
              p.churn_exempt,
              COALESCE(dm.created_at, p.created_at) AS active_since,
              p.website,
              p.logo_url,
              next_act.type        AS next_activity_type,
              next_act.title       AS next_activity_title,
              next_act.activity_at AS next_activity_at,
              (SELECT churn_level FROM crm_partner_scores WHERE partner_id = p.id AND tenant_id = p.tenant_id LIMIT 1) AS churn_risk,
              (SELECT churn_score FROM crm_partner_scores WHERE partner_id = p.id AND tenant_id = p.tenant_id LIMIT 1) AS churn_score
       FROM dwh.${req.dwhPrefix}_partner dm
       FULL OUTER JOIN crm_partners p ON p.dwh_partner_id = dm.partner_id
       LEFT JOIN users u ON u.id = p.manager_id AND u.tenant_id = $1
       LEFT JOIN crm_partner_groups g ON g.id = p.group_id
       -- The earliest open dated meeting, call or task (an overdue one comes
       -- first); the mobile partner list shows it on the tile.
       LEFT JOIN LATERAL (
         SELECT a.type, a.title, a.activity_at
           FROM crm_partner_activities a
          WHERE a.partner_id = p.id AND a.tenant_id = p.tenant_id
            AND a.type IN ('meeting','call','task')
            AND a.activity_at IS NOT NULL
            AND COALESCE(a.status, 'new') <> 'closed'
          ORDER BY a.activity_at ASC
          LIMIT 1
       ) next_act ON TRUE
       ${whereSql}
       ORDER BY ${orderExpr}
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ data: rows.rows, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    console.error("GET /crm/partners error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ZADANIA — partner activities (non-email), for calendar "Zadania" tab
// ═══════════════════════════════════════════════════════════════════════════════
// GET /api/crm/partners/tasks
// query: assigned_to (UUID), type (string), include_closed (bool)
router.get("/tasks", requireAuth, crmAuth, async (req, res) => {
  try {
    const { assigned_to, type, include_closed, include_no_date } = req.query;
    const showClosed  = include_closed  === 'true';
    const includeNoDate = include_no_date === 'true';

    const conds  = ["a.type != 'email'", "p.tenant_id = $1"];
    const params = [req.tenantId];

    if (!showClosed)    conds.push("a.status != 'closed'");
    if (!includeNoDate) conds.push("a.activity_at IS NOT NULL");
    if (type) { params.push(type); conds.push(`a.type = $${params.length}`); }

    // Scope — kto widzi które aktywności
    // assigned_to może być pojedynczym UUID lub listą rozdzieloną przecinkami (filtr po grupie)
    const assignedIds = assigned_to ? assigned_to.split(',').map(s => s.trim()).filter(Boolean) : [];
    const pushAssignedFilter = (col) => {
      if (assignedIds.length === 1) {
        params.push(assignedIds[0]); conds.push(`${col} = $${params.length}`);
      } else {
        params.push(assignedIds); conds.push(`${col} = ANY($${params.length}::uuid[])`);
      }
    };
    if (req.user.is_admin) {
      if (assignedIds.length) pushAssignedFilter('COALESCE(a.assigned_to, p.manager_id)');
    } else if (req.user.crm_role === 'sales_manager') {
      if (assignedIds.length) {
        pushAssignedFilter('COALESCE(a.assigned_to, p.manager_id)');
      } else {
        pushCrmScopeCondition(req.crmScopeUserIds, 'COALESCE(a.assigned_to, p.manager_id)', params, conds);
      }
    } else {
      params.push(req.user.id); conds.push(`COALESCE(a.assigned_to, p.manager_id) = $${params.length}`);
    }

    const where = 'WHERE ' + conds.join(' AND ');

    const { rows } = await pool.query(`
      SELECT
        a.id, a.type, a.title, a.body, a.activity_at, a.duration_min,
        a.participants, a.meeting_location, a.created_by, a.status, a.close_comment,
        a.updated_at,
        u.display_name   AS created_by_name,
        'partner'        AS source_type,
        p.id             AS source_id,
        p.company        AS source_name,
        mu.display_name  AS assigned_to_name,
        mu.id            AS assigned_to_id,
        au.display_name  AS act_assigned_to_name,
        a.assigned_to    AS act_assigned_to_id,
        (SELECT COUNT(*) FROM entity_attachments ea
          WHERE ea.partner_activity_id = a.id AND ea.tenant_id = a.tenant_id)::int AS attachment_count,
              EXISTS (SELECT 1 FROM pbx_call_log pc WHERE pc.partner_activity_id = a.id AND pc.status = 'answered') AS is_softphone_call
      FROM crm_partner_activities a
      JOIN crm_partners p   ON p.id  = a.partner_id
      LEFT JOIN users u     ON u.id  = a.created_by  AND u.tenant_id  = $1
      LEFT JOIN users mu    ON mu.id = p.manager_id  AND mu.tenant_id = $1
      LEFT JOIN users au    ON au.id = a.assigned_to AND au.tenant_id = $1
      ${where}
      ORDER BY
        CASE WHEN a.activity_at IS NULL THEN 1 ELSE 0 END,
        a.activity_at ASC
    `, params);

    res.json(rows);
  } catch (err) {
    console.error("GET /crm/partners/tasks error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// LISTA NAZW GRUP (do filtrów) — źródło: COALESCE(dwh.partner_group, local group)
// ═══════════════════════════════════════════════════════════════════════════════
router.get("/group-names", requireAuth, crmAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT DISTINCT COALESCE(CASE WHEN dm.partner_group = 'Partner_basic' THEN NULL ELSE dm.partner_group END, g.name) AS group_name
       FROM dwh.${req.dwhPrefix}_partner dm
       LEFT JOIN crm_partners p ON p.dwh_partner_id = dm.partner_id
       LEFT JOIN crm_partner_groups g ON g.id = p.group_id
       WHERE COALESCE(CASE WHEN dm.partner_group = 'Partner_basic' THEN NULL ELSE dm.partner_group END, g.name) IS NOT NULL
       ORDER BY group_name`
    );
    res.json(rows.map(r => r.group_name));
  } catch (err) {
    console.error("GET /crm/partners/group-names error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SZCZEGÓŁY PARTNERA
// ═══════════════════════════════════════════════════════════════════════════════
// Lazy-create crm_partner dla danego dwh_partner_id (zwraca crm_partners.id)
async function ensureCrmPartner(dwhPartnerId, pool, tenantId, dwhPrefix) {
  // 1. Szukaj po dwh_partner_id (partnerzy z DWH)
  const byDwh = await pool.query(
    `SELECT id FROM crm_partners WHERE dwh_partner_id = $1 AND tenant_id = $2`, [dwhPartnerId, tenantId]
  );
  if (byDwh.rows.length) return byDwh.rows[0].id;

  // 2. Szukaj po bezpośrednim crm_partners.id (partnerzy onboardingowi bez DWH)
  // Owinięte w try/catch bo na serwerze crm_partners.id jest UUID — porównanie z int rzuca błąd
  try {
    const direct = await pool.query(
      `SELECT id FROM crm_partners WHERE id = $1 AND tenant_id = $2`, [dwhPartnerId, tenantId]
    );
    if (direct.rows.length) return direct.rows[0].id;
  } catch (e) {
    // Type mismatch (uuid = integer) — pomiń
  }

  // 3. Spróbuj lazy-create z DWH
  const dm = await pool.query(
    `SELECT COALESCE(NULLIF(trim(company_name),''), NULLIF(trim(name),''), partner_id::text) AS company
     FROM dwh.${dwhPrefix}_partner WHERE partner_id = $1`, [dwhPartnerId]
  );
  if (!dm.rows.length) return null;
  const ins = await pool.query(
    `INSERT INTO crm_partners (company, dwh_partner_id, status, onboarding_step, created_at, updated_at, tenant_id)
     VALUES ($1, $2, 'active', 3, now(), now(), $3)
     ON CONFLICT (dwh_partner_id) DO UPDATE SET updated_at = now()
     RETURNING id`,
    [dm.rows[0].company, dwhPartnerId, tenantId]
  );
  return ins.rows[0].id;
}

// Rozwiązuje partnera po UUID (onboarding) lub integer (DWH)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function resolveCrmPartnerId(rawId, pool, tenantId, dwhPrefix) {
  if (UUID_RE.test(rawId)) {
    const r = await pool.query("SELECT id FROM crm_partners WHERE id = $1 AND tenant_id = $2", [rawId, tenantId]);
    return r.rows[0]?.id ?? null;
  }
  const num = parseInt(rawId);
  if (isNaN(num)) return null;
  return ensureCrmPartner(num, pool, tenantId, dwhPrefix);
}

router.get("/:id", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: 'Nie znaleziono' });

    const partnerQ = await pool.query(
      `SELECT
              -- id = dwh_partner_id (używany w URL i przez frontend jako klucz)
              dm.partner_id AS id,
              p.id          AS crm_id,
              -- Pola wyłącznie CRM (nie mają odpowiednika w DWH)
              p.company, p.nip, p.address,
              p.contact_name, p.contact_title, p.email, p.phone,
              p.billing_contact_name, p.billing_contact_title, p.billing_email, p.billing_phone,
              p.credit_limit_value, p.credit_limit_currency,
              p.deposit_value, p.deposit_currency, p.deposit_date_in, p.deposit_date_out,
              p.commission_value, p.commission_basis, p.industry, p.group_id, p.lead_id,
              p.manager_id, p.contract_signed, p.contract_expires, p.contract_value,
              p.status, p.annual_turnover_currency, p.online_pct, p.license_count,
              p.active_users, p.onboarding_step, p.tags, p.notes,
              p.website, p.source, p.first_contact_date, p.logo_url,
              p.agent_name, p.agent_email, p.agent_phone,
              p.created_by, p.created_at, p.updated_at, p.dwh_partner_id,
              -- Pola dodatkowe tenanta (migracja 0328). Ta lista kolumn jest
              -- jawna, nie SELECT * — bez tego wpisu wartości zapisywały się,
              -- ale wracały jako puste.
              p.custom_values,
              -- Dane DWH dla identyfikacji
              COALESCE(dm.company_name, dm.name) AS dwh_company_name,
              dm.tax_numbers                     AS dwh_nip,
              -- Pola DWH-fillable: CRM ma pierwszeństwo, DWH uzupełnia puste (COALESCE)
              -- Dla każdego pola zwracamy wartość scaloną + flagę czy pochodzi z DWH
              COALESCE(p.subdomain, dm.subdomain)                                AS subdomain,
              (p.subdomain IS NULL AND dm.subdomain IS NOT NULL)                 AS subdomain_from_dwh,
              COALESCE(p.language, dm.billing_language)                          AS language,
              (p.language IS NULL AND dm.billing_language IS NOT NULL)           AS language_from_dwh,
              COALESCE(p.partner_currency, dm.billing_currency)                  AS partner_currency,
              (p.partner_currency IS NULL AND dm.billing_currency IS NOT NULL)   AS partner_currency_from_dwh,
              COALESCE(p.country, dm.country)                                    AS country,
              (p.country IS NULL AND dm.country IS NOT NULL)                     AS country_from_dwh,
              COALESCE(p.billing_address, dm.address)                            AS billing_address,
              (p.billing_address IS NULL AND dm.address IS NOT NULL)             AS billing_address_from_dwh,
              COALESCE(p.billing_zip, dm.zip_code)                               AS billing_zip,
              (p.billing_zip IS NULL AND dm.zip_code IS NOT NULL)                AS billing_zip_from_dwh,
              COALESCE(p.billing_city, dm.town)                                  AS billing_city,
              (p.billing_city IS NULL AND dm.town IS NOT NULL)                   AS billing_city_from_dwh,
              COALESCE(p.billing_country, dm.billing_country)                    AS billing_country,
              (p.billing_country IS NULL AND dm.billing_country IS NOT NULL)     AS billing_country_from_dwh,
              COALESCE(p.billing_email_address, dm.emails::text)                  AS billing_email_address,
              (p.billing_email_address IS NULL AND dm.emails IS NOT NULL)        AS billing_email_address_from_dwh,
              p.admin_first_name,
              false AS admin_first_name_from_dwh,
              p.admin_last_name,
              false AS admin_last_name_from_dwh,
              p.admin_email,
              false AS admin_email_from_dwh,
              -- Pola DWH (produkcja)
              dm.max_debit,
              dm.currency             AS dwh_currency,
              dm.customer_service_note,
              dm.switched_to_prod_at,
              dm.domain,
              dm.is_test_account,
              dm.self_registered,
              dm.super_partner,
              dm.eknf_id,
              dm.partner_id_eknf,
              dm.is_contract_signed   AS dwh_is_contract_signed,
              dm.custom_contact_email AS dwh_custom_contact_email,
              dm.created_at           AS dwh_created_at,
              COALESCE(dm.created_at, p.created_at) AS active_since,
              dm.updated_at           AS dwh_updated_at,
              -- Relacje
              u.display_name AS manager_name,
              COALESCE(CASE WHEN dm.partner_group = 'Partner_basic' THEN NULL ELSE dm.partner_group END, g.name) AS group_name
       FROM crm_partners p
       LEFT JOIN dwh.${req.dwhPrefix}_partner dm ON dm.partner_id = p.dwh_partner_id
       LEFT JOIN users u ON u.id = p.manager_id AND u.tenant_id = $2
       LEFT JOIN crm_partner_groups g ON g.id = p.group_id
       WHERE p.id = $1 AND p.tenant_id = $2`,
      [crmId, req.tenantId]
    );
    if (!partnerQ.rows.length) return res.status(404).json({ error: "Nie znaleziono" });

    const partner = partnerQ.rows[0];

    // dm.emails jest jsonb na serwerze — ::text zwraca ["x@y.com"], wyciągnij sam adres
    if (partner.billing_email_address) {
      const raw = String(partner.billing_email_address).trim();
      if (raw.startsWith('[') || raw.startsWith('"')) {
        try {
          const parsed = JSON.parse(raw);
          partner.billing_email_address = Array.isArray(parsed) ? (parsed[0] || null) : (typeof parsed === 'string' ? parsed : null);
        } catch { partner.billing_email_address = null; }
      }
    }

    // Aktywności
    const actsQ = await pool.query(
      `SELECT a.*,
              u.display_name  AS created_by_name,
              au.display_name AS assigned_to_name,
              (SELECT COUNT(*) FROM entity_attachments ea
                WHERE ea.partner_activity_id = a.id AND ea.tenant_id = a.tenant_id)::int AS attachment_count,
              EXISTS (SELECT 1 FROM pbx_call_log pc WHERE pc.partner_activity_id = a.id AND pc.status = 'answered') AS is_softphone_call
       FROM crm_partner_activities a
       LEFT JOIN users u  ON u.id  = a.created_by  AND u.tenant_id  = $2
       LEFT JOIN users au ON au.id = a.assigned_to AND au.tenant_id = $2
       WHERE a.partner_id = $1 AND a.tenant_id = $2
       ORDER BY COALESCE(a.activity_at, a.created_at) DESC`,
      [crmId, req.tenantId]
    );
    partner.activities = actsQ.rows;

    // Szanse (opportunities z aktywności)
    partner.all_opportunities = actsQ.rows
      .filter(a => a.type === "opportunity")
      .map(a => ({
        id: a.id, title: a.title,
        opp_value: a.opp_value, opp_currency: a.opp_currency,
        opp_status: a.opp_status, opp_due_date: a.opp_due_date,
        activity_at: a.activity_at,
      }));

    // Dodatkowe kontakty (auto-zapisane z korespondencji)
    try {
      const ecQ = await pool.query(
        `SELECT * FROM crm_partner_contacts WHERE partner_id=$1 AND tenant_id=$2 ORDER BY created_at`,
        [crmId, req.tenantId]
      );
      partner.extra_contacts = ecQ.rows;
    } catch (_) {
      partner.extra_contacts = [];
    }

    // Pola dodatkowe tenanta: definicje razem z wartościami (migracja 0328).
    partner.custom_fields = await tenantFields.describeValues(
      req.tenantId, 'partner', partner.custom_values,
    );

    res.json(partner);
  } catch (err) {
    console.error("GET /crm/partners/:id error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// UTWÓRZ PARTNERA
// ═══════════════════════════════════════════════════════════════════════════════
router.post("/", requireAuth, crmAuth, async (req, res) => {
  if (!assertManager(req, res)) return;
  try {
    const {
      company, status = "onboarding",
      nip, address, industry,
      contact_name, contact_title, email, phone,
      billing_contact_name, billing_contact_title, billing_email, billing_phone,
      credit_limit_value, credit_limit_currency,
      deposit_value, deposit_currency, deposit_date_in, deposit_date_out,
      commission_value, commission_basis,
      manager_id, group_id,
      contract_signed, contract_expires, contract_value, annual_turnover_currency,
      online_pct, active_users, tags, notes,
      agent_name, agent_email, agent_phone,
    } = req.body;

    if (!company) return res.status(400).json({ error: "Pole company jest wymagane" });

    // Parsuj tags bezpiecznie — frontend może wysłać string zamiast tablicy
    let safeTags = [];
    if (Array.isArray(tags)) {
      safeTags = tags;
    } else if (typeof tags === 'string' && tags.trim()) {
      try { safeTags = JSON.parse(tags); } catch (_) { safeTags = []; }
    }

    // Sprawdź unikalność NIP
    if (nip) {
      const nipCheck = await pool.query(
        `SELECT 'lead' AS src FROM crm_leads WHERE nip = $1 AND tenant_id = $2
         UNION ALL SELECT 'partner' AS src FROM crm_partners WHERE nip = $1 AND tenant_id = $2
         LIMIT 1`,
        [nip, req.tenantId]
      );
      if (nipCheck.rows.length) {
        return res.status(409).json({ error: 'Ten Numer NIP jest już przypisany dla innego rekordu.' });
      }
    }

    const r = await pool.query(
      `INSERT INTO crm_partners (
        company, status,
        nip, address, industry,
        contact_name, contact_title, email, phone,
        billing_contact_name, billing_contact_title, billing_email, billing_phone,
        credit_limit_value, credit_limit_currency,
        deposit_value, deposit_currency, deposit_date_in, deposit_date_out,
        commission_value, commission_basis,
        manager_id, group_id,
        contract_signed, contract_expires, contract_value, annual_turnover_currency,
        online_pct, active_users, tags, notes,
        agent_name, agent_email, agent_phone,
        created_by, tenant_id
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
        $21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36
      ) RETURNING *`,
      [
        company, status,
        nip || null, address || null, industry || null,
        contact_name || null, contact_title || null, email || null, phone || null,
        billing_contact_name || null, billing_contact_title || null,
        billing_email || null, billing_phone || null,
        credit_limit_value ?? null, credit_limit_currency || "PLN",
        deposit_value ?? null, deposit_currency || "PLN",
        deposit_date_in || null, deposit_date_out || null,
        commission_value ?? null, commission_basis || "nie_dotyczy",
        manager_id || null, group_id ? parseInt(group_id) : null,
        contract_signed || null, contract_expires || null,
        contract_value ?? null, annual_turnover_currency || "PLN",
        online_pct ?? null, active_users ?? null,
        safeTags,
        notes || null,
        agent_name || null, agent_email || null, agent_phone || null,
        req.user.id, req.tenantId,
      ]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error("POST /crm/partners error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// AKTUALIZUJ PARTNERA
// ═══════════════════════════════════════════════════════════════════════════════
router.patch("/:id", requireAuth, crmAuth, async (req, res) => {
  try {
    // Znajdź crm_partner po UUID lub dwh_partner_id (integer)
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: 'Partner nie znaleziony' });
    const id = crmId;

    // Scope check: manager może edytować tylko partnerów ze swojej grupy albo
    // objętych grantem 'full' (crmWriteScopeUserIds — patrz loadCrmModuleGrants).
    const writeScope = req.crmWriteScopeUserIds ?? req.crmScopeUserIds;
    if (!req.user.is_admin && req.user.crm_role === 'sales_manager' && writeScope) {
      const { rows: partnerRows } = await pool.query(
        'SELECT manager_id FROM crm_partners WHERE id = $1 AND tenant_id = $2', [id, req.tenantId],
      );
      if (!partnerRows.length) return res.status(404).json({ error: 'Partner nie znaleziony' });
      if (!writeScope.includes(partnerRows[0].manager_id)) {
        return res.status(403).json({
          error: 'Nie możesz edytować tego partnera — jego manager nie należy do Twojej grupy.',
        });
      }
    }

    // Sprawdź unikalność NIP przy aktualizacji (wyklucz własny rekord)
    if (req.body.nip) {
      const partnerDwh = await pool.query('SELECT dwh_partner_id FROM crm_partners WHERE id = $1 AND tenant_id = $2', [id, req.tenantId]);
      const isDwhLinked = !!partnerDwh.rows[0]?.dwh_partner_id;
      if (!isDwhLinked) {
        // Sprawdź unikalność tylko dla partnerów bez DWH (ręcznie zarządzane NIP)
        const nipCheck = await pool.query(
          `SELECT 'lead' AS src FROM crm_leads WHERE nip = $1 AND tenant_id = $3
           UNION ALL SELECT 'partner' AS src FROM crm_partners WHERE nip = $1 AND id != $2 AND tenant_id = $3
           LIMIT 1`,
          [req.body.nip, id, req.tenantId]
        );
        if (nipCheck.rows.length) {
          return res.status(409).json({ error: 'Ten Numer NIP jest już przypisany dla innego rekordu.' });
        }
      }
    }

    // Pola edytowalne przez CRM.
    // Zasada "CRM-first, DWH fills gaps":
    //  - Na etapie onboardingu wszystkie pola są edytowalne.
    //  - Po aktywacji pola DWH-fillable są edytowalne tylko gdy DWH nie dostarczyło wartości
    //    (logika ograniczeń realizowana na frontendzie — backend przyjmuje wszystkie pola).
    const allowed = [
      "company", "status",
      "nip", "address", "industry",
      "website", "source", "first_contact_date", "logo_url",
      "contact_name", "contact_title", "email", "phone",
      "billing_contact_name", "billing_contact_title", "billing_email", "billing_phone",
      "credit_limit_value", "credit_limit_currency",
      "deposit_value", "deposit_currency", "deposit_date_in", "deposit_date_out",
      "commission_value", "commission_basis",
      "manager_id", "group_id",
      "contract_signed", "contract_expires", "contract_value", "annual_turnover_currency",
      "online_pct", "active_users", "tags", "notes",
      "agent_name", "agent_email", "agent_phone",
      "onboarding_step",
      // Worktrips Partner ID (dawny dwh_partner_id) — ustawiany przez managera / administratora
      "dwh_partner_id",
      // Pola DWH-fillable — edytowalne gdy CRM nie ma wartości lub partner w statusie onboarding
      "subdomain", "language", "partner_currency", "country",
      "billing_address", "billing_zip", "billing_city", "billing_country", "billing_email_address",
      "admin_first_name", "admin_last_name", "admin_email",
      "churn_exempt",
    ];

    // Pobierz aktualny stan PRZED aktualizacją (do audit logu)
    const { rows: beforeRows } = await pool.query(
      `SELECT ${allowed.join(', ')} FROM crm_partners WHERE id = $1 AND tenant_id = $2`,
      [id, req.tenantId]
    );
    if (!beforeRows.length) return res.status(404).json({ error: "Nie znaleziono" });
    const beforeSnap = beforeRows[0];
    if (req.body.logo_url !== undefined && !isAllowedLogoUpdate(req.body.logo_url, beforeSnap.logo_url)) {
      return res.status(400).json({ error: "Nieprawidłowa ścieżka logo" });
    }

    const sets   = [];
    const params = [];
    for (const key of allowed) {
      if (key in req.body) {
        params.push(req.body[key] === "" ? null : req.body[key]);
        sets.push(`${key} = $${params.length}`);
      }
    }

    // Pola dodatkowe tenanta (migracja 0328). Scalane z tym, co już jest na
    // rekordzie, więc formatka może przysłać tylko zmienione pole.
    if (req.body.custom_values !== undefined) {
      try {
        const { rows: cvRows } = await pool.query(
          'SELECT custom_values FROM crm_partners WHERE id = $1 AND tenant_id = $2', [id, req.tenantId],
        );
        const merged = await tenantFields.buildCustomValues(
          req.tenantId, 'partner', req.body.custom_values, cvRows[0]?.custom_values,
        );
        params.push(JSON.stringify(merged));
        sets.push(`custom_values = $${params.length}::jsonb`);
      } catch (e) {
        return res.status(e.status || 400).json({ error: e.message });
      }
    }

    // Przy uruchomieniu partnera (status → 'active') wymuś onboarding_step = 4
    if (req.body.status === 'active' && beforeSnap.status === 'onboarding' && !('onboarding_step' in req.body)) {
      params.push(4);
      sets.push(`onboarding_step = $${params.length}`);
    }

    if (!sets.length) return res.status(400).json({ error: "Brak pól do aktualizacji" });

    params.push(id, req.tenantId);
    const r = await pool.query(
      `UPDATE crm_partners SET ${sets.join(", ")}, updated_at = NOW()
       WHERE id = $${params.length - 1} AND tenant_id = $${params.length}
       RETURNING *`,
      params
    );
    if (!r.rows.length) return res.status(404).json({ error: "Nie znaleziono" });
    r.rows[0].id = r.rows[0].dwh_partner_id;

    // Gdy churn_exempt zmienione na TRUE — usuń istniejący scoring (badge zniknie natychmiast)
    if (req.body.churn_exempt === true) {
      try {
        await pool.query(
          'DELETE FROM crm_partner_scores WHERE partner_id = $1 AND tenant_id = $2',
          [r.rows[0].crm_uuid ?? r.rows[0].id, req.tenantId]
        );
      } catch (scoreErr) {
        logger.warn('Błąd czyszczenia churn scoring przy exempt:', { error: scoreErr.message });
      }
    }

    // Synchronizuj lead: stage → 'onboarded' gdy partner aktywowany
    if (req.body.status === 'active' && r.rows[0].lead_id) {
      try {
        await pool.query(
          `UPDATE crm_leads SET stage = 'onboarded', updated_at = NOW()
           WHERE id = $1 AND stage != 'onboarded'`,
          [r.rows[0].lead_id]
        );
      } catch (leadSyncErr) {
        logger.warn('Błąd synchronizacji stage leada przy aktywacji partnera', {
          error: leadSyncErr.message, lead_id: r.rows[0].lead_id,
        });
      }
    }

    // Audit log — tylko zmienione pola
    try {
      const afterSnap  = r.rows[0];
      const beforeState = {};
      const afterState  = {};
      // Normalizuje daty (Date object lub ISO timestamp) do YYYY-MM-DD string.
      // Zapobiega fałszywym różnicom spowodowanym zmianą czasu UTC vs lokalny.
      const normDate = v => {
        if (v === null || v === undefined) return null;
        if (v instanceof Date) {
          const pad = n => String(n).padStart(2, '0');
          return `${v.getFullYear()}-${pad(v.getMonth()+1)}-${pad(v.getDate())}`;
        }
        if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) {
          const d = new Date(v);
          const pad = n => String(n).padStart(2, '0');
          return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
        }
        return v;
      };
      const requestedKeys = Object.keys(req.body).filter(k => allowed.includes(k));
      for (const k of requestedKeys) {
        const bv = normDate(beforeSnap[k]);
        const av = normDate(afterSnap[k]);
        // Porównaj serializując — obsługuje null, tablice (tags), liczby
        if (JSON.stringify(bv ?? null) !== JSON.stringify(av ?? null)) {
          beforeState[k] = bv ?? null;
          afterState[k]  = av ?? null;
        }
      }
      if (Object.keys(afterState).length > 0) {
        await audit.log({
          user:        req.user,
          action:      'crm_partner_update',
          beforeState,
          afterState,
          metadata:    { partner_id: parseInt(id) },
        });
      }
    } catch (auditErr) {
      logger.warn('Błąd zapisu audit logu dla partnera', { error: auditErr.message, partner_id: id });
    }

    // The partner has a new owner. Not awaited: notifying must not slow the request down.
    if (r.rows[0].manager_id && r.rows[0].manager_id !== beforeSnap.manager_id && r.rows[0].manager_id !== req.user.id) {
      notifyNewOwner({
        ownerId: r.rows[0].manager_id, assigner: req.user, tenantId: req.tenantId,
        sourceType: 'partner', sourceId: r.rows[0].id, sourceName: r.rows[0].company,
      });
    }

    res.json(r.rows[0]);
  } catch (err) {
    console.error("PATCH /crm/partners/:id error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// USUŃ PARTNERA
// ═══════════════════════════════════════════════════════════════════════════════
router.delete("/:id", requireAuth, crmAuth, async (req, res) => {
  if (!assertManager(req, res)) return;
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    await pool.query("DELETE FROM crm_partners WHERE id = $1 AND tenant_id = $2", [crmId, req.tenantId]);
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /crm/partners/:id error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ── POST /:id/withdraw-onboarding — back from onboarding to a funnel stage ──
// target_stage is validated against the tenant's own lead stages in the service.
router.post("/:id/withdraw-onboarding",
  requireAuth, crmAuth,
  [body("target_stage").isString().trim().notEmpty().withMessage("target_stage is required")],
  validate,
  async (req, res, next) => {
    if (!req.isCrmManager) {
      return res.status(403).json({ error: "Only a sales manager or an admin can withdraw a partner from onboarding." });
    }
    try {
      const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
      if (!crmId) return res.status(404).json({ error: "Partner not found" });

      const result = await onboardingWithdrawal.withdrawPartnerFromOnboarding({
        tenantId: req.tenantId, partnerId: crmId, targetStage: req.body.target_stage,
      });

      await audit.log({
        user:        req.user,
        action:      "crm_partner_onboarding_withdrawn",
        beforeState: { partner_id: crmId, partner_status: result.partner.status },
        afterState:  { lead_id: result.leadId, lead_stage: result.stage },
        metadata:    { partner_id: crmId, lead_id: result.leadId, company: result.partner.company },
        ipAddress:   req.auditContext?.ipAddress,
      });

      res.json({ lead_id: result.leadId, stage: result.stage });
    } catch (err) {
      next(err);
    }
  },
);

// ═══════════════════════════════════════════════════════════════════════════════
// AKTYWNOŚCI
// ═══════════════════════════════════════════════════════════════════════════════
// Projects linked to the partner, with their tasks — visible to everyone who
// can open the partner card, project member or not.
router.get("/:id/projects", requireAuth, crmAuth, requireFeature("projects"), async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Nie znaleziono" });
    res.json(await projectCrmLinkService.listLinkedProjects({ tenantId: req.tenantId, viewer: req.user, partnerId: crmId }));
  } catch (err) {
    logger.error("GET /partners/:id/projects error", { error: err.message });
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.get("/:id/activities", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.json([]);
    const r = await pool.query(
      `SELECT a.*, u.display_name AS created_by_name, au.display_name AS assigned_to_name,
              (SELECT COUNT(*) FROM entity_attachments ea
                WHERE ea.partner_activity_id = a.id AND ea.tenant_id = a.tenant_id)::int AS attachment_count,
              EXISTS (SELECT 1 FROM pbx_call_log pc WHERE pc.partner_activity_id = a.id AND pc.status = 'answered') AS is_softphone_call
       FROM crm_partner_activities a
       LEFT JOIN users u  ON u.id  = a.created_by  AND u.tenant_id  = $2
       LEFT JOIN users au ON au.id = a.assigned_to AND au.tenant_id = $2
       WHERE a.partner_id = $1 AND a.tenant_id = $2
       ORDER BY COALESCE(a.activity_at, a.created_at) DESC`,
      [crmId, req.tenantId]
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ── Helper: oblicz reminder_at z activity_at + reminder_type ──────────────────
// Kopia z crm-leads.js (jak w worktrips — każda trasa ma własną).
function computeReminderAt(activity_at, reminder_type, reminder_at_custom) {
  if (!activity_at || !reminder_type || reminder_type === 'none') return null;
  const due = new Date(activity_at);
  if (isNaN(due.getTime())) return null;
  if (reminder_type === 'custom') {
    if (!reminder_at_custom) return null;
    const c = new Date(reminder_at_custom);
    return isNaN(c.getTime()) ? null : c.toISOString();
  }
  const d = new Date(due);
  if      (reminder_type === 'at_due')     { /* w terminie */ }
  else if (reminder_type === '30m_before') d.setMinutes(d.getMinutes() - 30);
  else if (reminder_type === '1h_before')  d.setHours(d.getHours() - 1);
  else if (reminder_type === '1d_before')  d.setDate(d.getDate() - 1);
  else if (reminder_type === '2d_before')  d.setDate(d.getDate() - 2);
  else if (reminder_type === '3d_before')  d.setDate(d.getDate() - 3);
  else return null;
  return d.toISOString();
}

// ── POST /crm/partners/:id/activities ─────────────────────────────────────────
// Przy typie 'meeting' automatycznie tworzy event w Google Calendar.
// ── Additional contacts of a partner ──────────────────────────────
// The same contract as the lead's contacts (crm-leads.js): GET lists them,
// POST replaces the whole set with { contacts: [...] }. The main contact
// stays on the partner itself.
router.get("/:id/call-transcripts", requireAuth, crmAuth, requireFeature("pbx"), async (req, res, next) => {
  try {
    const partnerId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!partnerId) return res.json([]);
    res.json(await pbxTranscriptService.listForCompany(req.tenantId, { partnerId }));
  } catch (err) { next(err); }
});

router.get("/:id/contacts", requireAuth, crmAuth, async (req, res) => {
  try {
    const partnerId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!partnerId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const { rows } = await pool.query(
      "SELECT * FROM crm_partner_contacts WHERE partner_id = $1 AND tenant_id = $2 ORDER BY created_at, id",
      [partnerId, req.tenantId]
    );
    res.json(rows);
  } catch (err) {
    logger.error("GET /crm/partners/:id/contacts error", { error: err.message });
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.post("/:id/contacts", requireAuth, crmAuth, async (req, res) => {
  const { contacts } = req.body;
  if (!Array.isArray(contacts)) return res.status(400).json({ error: "contacts must be array" });
  const client = await pool.connect();
  try {
    const partnerId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!partnerId) return res.status(404).json({ error: "Partner nie znaleziony" });

    // One transaction: a failed insert must not leave the partner without
    // the contacts it had.
    await client.query("BEGIN");
    await client.query("DELETE FROM crm_partner_contacts WHERE partner_id = $1 AND tenant_id = $2", [partnerId, req.tenantId]);
    const inserted = [];
    for (const contact of contacts) {
      if (!contact.contact_name && !contact.email && !contact.phone) continue;
      const { rows } = await client.query(
        `INSERT INTO crm_partner_contacts (partner_id, contact_name, contact_title, email, phone, tenant_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [partnerId, contact.contact_name || null, contact.contact_title || null, contact.email || null, contact.phone || null, req.tenantId]
      );
      inserted.push(rows[0]);
    }
    await client.query("COMMIT");
    res.json(inserted);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    logger.error("POST /crm/partners/:id/contacts error", { error: err.message });
    res.status(500).json({ error: "Błąd serwera" });
  } finally {
    client.release();
  }
});

// ── GET /api/crm/partners/:id/logo-img ── the logo as image bytes ──
// Same as the lead route: streamed from blob storage, so the client needs no
// SAS URL.
router.get("/:id/logo-img", requireAuth, crmAuth, async (req, res) => {
  try {
    const partnerId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    const { rows } = partnerId
      ? await pool.query("SELECT logo_url FROM crm_partners WHERE id = $1 AND tenant_id = $2", [partnerId, req.tenantId])
      : { rows: [] };
    if (!rows.length || !rows[0].logo_url) return res.status(404).end();
    const { buffer, contentType } = await require("../services/storageService").downloadDocument(rows[0].logo_url);
    res.setHeader("Content-Type", contentType || "image/png");
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.send(buffer);
  } catch (err) {
    logger.warn("GET /crm/partners/:id/logo-img error", { error: err.message });
    res.status(500).json({ error: "Błąd serwera" });
  }
});

const TASK_PRIORITIES = ["asap", "important", "medium", "low"];

router.post("/:id/activities", requireAuth, crmAuth, async (req, res) => {
  try {
    const partnerId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!partnerId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const {
      type = "note", title, body,
      activity_at, duration_min, meeting_location, participants,
      assigned_to,
      reminder_type, reminder_at: reminder_at_custom,
      // pola szansy sprzedaży
      opp_value, opp_currency, opp_status, opp_due_date,
      // Gmail thread
      gmail_thread_id, gmail_message_id,
    } = req.body;

    if (!title) return res.status(400).json({ error: "Pole title jest wymagane" });
    if (req.body.priority && !TASK_PRIORITIES.includes(req.body.priority)) {
      return res.status(400).json({ error: "Nieznany priorytet" });
    }
    // Only a task has a priority.
    const priority = type === "task" ? (req.body.priority || null) : null;

    const reminderTypeSafe = ['at_due','30m_before','1h_before','1d_before','2d_before','3d_before','custom'].includes(reminder_type) ? reminder_type : null;
    const reminderAt = computeReminderAt(activity_at, reminderTypeSafe, reminder_at_custom);

    // Pobierz dane partnera do Calendar
    const partnerQ = await pool.query(
      "SELECT company, email FROM crm_partners WHERE id = $1 AND tenant_id = $2",
      [partnerId, req.tenantId]
    );
    if (!partnerQ.rows.length) return res.status(404).json({ error: "Nie znaleziono partnera" });
    const partner = partnerQ.rows[0];

    const r = await pool.query(
      `INSERT INTO crm_partner_activities (
        partner_id, type, title, body,
        activity_at, duration_min, meeting_location, participants,
        assigned_to,
        opp_value, opp_currency, opp_status, opp_due_date,
        gmail_thread_id, gmail_message_id,
        created_by, status, tenant_id,
        reminder_type, reminder_at, reminder_sent, priority
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'new',$17,$18,$19,false,$20)
      RETURNING *,
        (SELECT display_name FROM users WHERE id = created_by  AND tenant_id = $17) AS created_by_name,
        (SELECT display_name FROM users WHERE id = assigned_to AND tenant_id = $17) AS assigned_to_name`,
      [
        partnerId, type, title, body || null,
        activity_at || null,
        duration_min ? parseInt(duration_min) : null,
        meeting_location || null,
        participants || null,
        assigned_to || null,
        opp_value ?? null, opp_currency || "PLN",
        opp_status || null, opp_due_date || null,
        gmail_thread_id || null, gmail_message_id || null,
        req.user.id,
        req.tenantId,
        reminderTypeSafe, reminderAt || null,
        priority,
      ]
    );
    const newAct = r.rows[0];

    await audit.log({
      user:       req.user,
      action:     'crm_activity_create',
      afterState: { type, title, assigned_to: assigned_to || null, activity_at: activity_at || null },
      metadata:   { partner_id: partnerId, activity_id: newAct.id, source: 'partner' },
    });

    if (assigned_to && assigned_to !== req.user.id) {
      // Not awaited: the phone notification must not slow the request down.
      pushService.sendToUsers({
        userIds: [assigned_to],
        kind: 'activityAssigned',
        params: { title, assignerName: req.user.display_name || req.user.email, sourceName: partner.company || '' },
        data: { source_type: 'partner', source_id: partnerId, activity_id: newAct.id },
      });
    }

    // Auto-zapis uczestników spotkania jako kontakty partnera.
    if (type === 'meeting' && participants) {
      const participantEmails = participants
        .split(/[,;]+/)
        .map(s => s.trim())
        .filter(s => s.includes('@'));
      if (participantEmails.length) {
        autoSavePartnerContacts(partnerId, participantEmails).catch(e =>
          console.warn('[CRM] autoSavePartnerContacts from meeting:', e.message),
        );
      }
    }

    // ── Powiadomienie email — tylko gdy przypisano do innego usera ────────────
    if (assigned_to && assigned_to !== req.user.id) {
      setImmediate(async () => {
        try {
          const { rows: assigneeRows } = await pool.query(
            `SELECT u.email, u.display_name, u.locale AS user_locale, t.default_locale AS tenant_default_locale
             FROM users u JOIN tenants t ON t.id = u.tenant_id
             WHERE u.id=$1 AND u.tenant_id=$2`, [assigned_to, req.tenantId]
          );
          if (assigneeRows.length && assigneeRows[0].email) {
            await email.sendCrmActivityAssigned({
              tenantId:      req.tenantId,
              to:            assigneeRows[0].email,
              locale:        resolveLocale({
                userLocale:          assigneeRows[0].user_locale,
                tenantDefaultLocale: assigneeRows[0].tenant_default_locale,
              }),
              assigneeName:  assigneeRows[0].display_name || assigneeRows[0].email,
              assignerName:  req.user.display_name || req.user.email,
              activityType:  type,
              activityTitle: title,
              activityAt:    activity_at || null,
              sourceName:    partner.company || `Partner #${partnerId}`,
              sourceType:    'partner',
              sourceId:      partnerId,
            });
          }
        } catch (emailErr) {
          logger.warn('Błąd wysyłki emaila o przypisaniu aktywności', { error: emailErr.message });
        }
      });
    }

    // ── Integracja Google Calendar (tylko dla spotkań) ─────────────────────────
    if (type === "meeting" && activity_at) {
      setImmediate(async () => {
        try {
          const startTime = new Date(activity_at);
          const durationMs = (parseInt(duration_min) || 60) * 60 * 1000;
          const endTime = new Date(startTime.getTime() + durationMs);

          const attendees = [];
          if (partner.email) attendees.push({ email: partner.email });
          if (participants) {
            participants.split(/[,;\s]+/).forEach(e => {
              const trimmed = e.trim();
              if (trimmed && trimmed.includes("@")) attendees.push({ email: trimmed });
            });
          }

          await calendarService.createEvent({
            summary: `${title} — ${partner.company}`,
            description: body || `Spotkanie z partnerem: ${partner.company}\nMiejsce: ${meeting_location || "—"}`,
            location: meeting_location || "",
            startTime: startTime.toISOString(),
            endTime: endTime.toISOString(),
            attendees,
            organizerEmail: req.user.email || config.google.impersonateEmail,
          });
        } catch (calErr) {
          console.warn("[Calendar] Nie udało się utworzyć eventu dla partnera:", calErr.message);
        }
      });
    }

    res.status(201).json(newAct);
  } catch (err) {
    console.error("POST /crm/partners/:id/activities error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.patch("/:id/activities/:actId", requireAuth, crmAuth, async (req, res) => {
  try {
    const partnerId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!partnerId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const actId     = parseInt(req.params.actId);

    const { rows: existing } = await pool.query(
      'SELECT * FROM crm_partner_activities WHERE id=$1 AND partner_id=$2 AND tenant_id=$3',
      [actId, partnerId, req.tenantId]
    );
    if (!existing.length) return res.status(404).json({ error: 'Aktywność nie znaleziona' });
    const act = existing[0];

    const { rows: parentPartner } = await pool.query(
      'SELECT manager_id FROM crm_partners WHERE id=$1 AND tenant_id=$2',
      [partnerId, req.tenantId]
    );
    const canOperate =
      act.created_by === req.user.id ||
      req.isCrmManager ||
      canOperateForOwner(req, act.assigned_to) ||
      canOperateForOwner(req, act.created_by) ||
      canOperateForOwner(req, parentPartner[0]?.manager_id ?? null);
    if (!canOperate) {
      return res.status(403).json({ error: 'Brak uprawnień do edycji tej aktywności' });
    }

    const newStatus = req.body.status ?? act.status;

    const type             = req.body.type             ?? act.type;
    const title            = req.body.title            ?? act.title;
    const body             = req.body.body             !== undefined ? req.body.body             : act.body;
    const activity_at      = req.body.activity_at      !== undefined ? req.body.activity_at      : act.activity_at;
    const participants     = req.body.participants     !== undefined ? req.body.participants     : act.participants;
    const meeting_location = req.body.meeting_location !== undefined ? req.body.meeting_location : act.meeting_location;
    const assigned_to      = req.body.assigned_to      !== undefined ? req.body.assigned_to      : act.assigned_to;
    const close_comment    = req.body.close_comment    !== undefined ? req.body.close_comment    : act.close_comment;
    if (req.body.priority && !TASK_PRIORITIES.includes(req.body.priority)) {
      return res.status(400).json({ error: "Nieznany priorytet" });
    }
    const priority         = req.body.priority         !== undefined ? (req.body.priority || null) : act.priority;
    const opp_value        = req.body.opp_value        !== undefined ? req.body.opp_value        : act.opp_value;
    const opp_currency     = req.body.opp_currency     !== undefined ? req.body.opp_currency     : act.opp_currency;
    const opp_status       = req.body.opp_status       !== undefined ? req.body.opp_status       : act.opp_status;
    const opp_due_date     = req.body.opp_due_date     !== undefined ? req.body.opp_due_date     : act.opp_due_date;
    const reminder_type      = req.body.reminder_type !== undefined ? req.body.reminder_type : act.reminder_type;
    const reminder_at_custom = req.body.reminder_at   !== undefined ? req.body.reminder_at   : null;

    const needsRecompute = req.body.activity_at !== undefined || req.body.reminder_type !== undefined || req.body.reminder_at !== undefined;
    const reminderTypeSafe = ['at_due','30m_before','1h_before','1d_before','2d_before','3d_before','custom'].includes(reminder_type) ? reminder_type : null;
    const reminder_at   = needsRecompute ? computeReminderAt(activity_at, reminderTypeSafe, reminder_at_custom) : act.reminder_at;
    const reminder_sent = needsRecompute ? false : act.reminder_sent;

    const { rows } = await pool.query(`
      UPDATE crm_partner_activities
      SET type=$1, title=$2, body=$3, activity_at=$4, participants=$5, meeting_location=$6,
          assigned_to=$7, status=$8, close_comment=$9,
          opp_value=$10, opp_currency=$11, opp_status=$12, opp_due_date=$13,
          reminder_type=$14, reminder_at=$15, reminder_sent=$16, priority=$19,
          updated_at=NOW()
      WHERE id=$17 AND tenant_id=$18
      RETURNING *,
        (SELECT display_name FROM users WHERE id = created_by  AND tenant_id = $18) AS created_by_name,
        (SELECT display_name FROM users WHERE id = assigned_to AND tenant_id = $18) AS assigned_to_name
    `, [type, title, body||null, activity_at||null, participants||null, meeting_location||null,
        assigned_to||null, newStatus, close_comment||null,
        opp_value??null, opp_currency||'PLN', opp_status||null, opp_due_date||null,
        reminderTypeSafe, reminder_at||null, reminder_sent,
        actId, req.tenantId, priority]);

    const auditAction = newStatus === 'closed' && act.status !== 'closed'
      ? 'crm_activity_close'
      : 'crm_activity_update';

    await audit.log({
      user:        req.user,
      action:      auditAction,
      beforeState: { type: act.type, title: act.title, status: act.status, assigned_to: act.assigned_to },
      afterState:  { type, title, status: newStatus, assigned_to, close_comment },
      metadata:    { partner_id: partnerId, activity_id: actId, source: 'partner' },
    });

    res.json(rows[0]);
  } catch (err) {
    console.error("PATCH /crm/partners/:id/activities/:actId error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.delete("/:id/activities/:actId", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const u = req.user;
    const actQ = await pool.query(
      "SELECT created_by, assigned_to FROM crm_partner_activities WHERE id = $1 AND partner_id = $2 AND tenant_id = $3",
      [req.params.actId, crmId, req.tenantId]
    );
    if (!actQ.rows.length) return res.status(404).json({ error: "Nie znaleziono" });
    const { rows: parentPartner } = await pool.query(
      "SELECT manager_id FROM crm_partners WHERE id = $1 AND tenant_id = $2",
      [crmId, req.tenantId]
    );
    const canOperate =
      actQ.rows[0].created_by === u.id ||
      req.isCrmManager ||
      canOperateForOwner(req, actQ.rows[0].created_by) ||
      canOperateForOwner(req, actQ.rows[0].assigned_to) ||
      canOperateForOwner(req, parentPartner[0]?.manager_id ?? null);
    if (!canOperate) return res.status(403).json({ error: "Brak uprawnień" });

    await pool.query(
      "DELETE FROM crm_partner_activities WHERE id = $1 AND partner_id = $2 AND tenant_id = $3",
      [req.params.actId, crmId, req.tenantId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ── PATCH /:id/activities/:actId/read ───────────────────────────────
router.patch("/:id/activities/:actId/read", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId  = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const actId  = parseInt(req.params.actId);
    const isRead = req.body.is_read !== undefined ? !!req.body.is_read : true;
    const { rows } = await pool.query(
      "UPDATE crm_partner_activities SET is_read=$1, updated_at=NOW() WHERE id=$2 AND partner_id=$3 AND tenant_id=$4 RETURNING id",
      [isRead, actId, crmId, req.tenantId]
    );
    if (!rows.length) return res.status(404).json({ error: "Nie znaleziono" });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// HISTORIA ZMIAN — audit_logs dla partnera
// ═══════════════════════════════════════════════════════════════════════════════
router.get("/:id/history", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });

    const { rows: pRows } = await pool.query(
      'SELECT dwh_partner_id FROM crm_partners WHERE id = $1 AND tenant_id = $2', [crmId, req.tenantId]
    );
    const dwhPartnerId = pRows[0]?.dwh_partner_id ?? null;

    const { rows } = await pool.query(`
      SELECT id, user_name, user_email, action,
             before_state, after_state, metadata, created_at
      FROM audit_logs
      WHERE (metadata->>'partner_id' = $1::text
          OR ($2::text IS NOT NULL AND metadata->>'partner_id' = $2::text))
        AND document_id IS NULL
      ORDER BY created_at DESC
      LIMIT 100
    `, [String(crmId), dwhPartnerId ? String(dwhPartnerId) : null]);

    res.json(rows);
  } catch (err) {
    console.error("GET /crm/partners/:id/history error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ONBOARDING TASKS — /onboarding-tasks (alias zgodny z frontendem)
// ═══════════════════════════════════════════════════════════════════════════════
router.get("/:id/onboarding-tasks", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.json([]);
    const r = await pool.query(
      `SELECT t.*, u.display_name AS assigned_to_name, d.display_name AS done_by_name
       FROM crm_onboarding_tasks t
       LEFT JOIN users u ON u.id = t.assigned_to AND u.tenant_id = $2
       LEFT JOIN users d ON d.id = t.done_by AND d.tenant_id = $2
       WHERE t.partner_id = $1 AND t.tenant_id = $2
       ORDER BY t.step, t.created_at`,
      [crmId, req.tenantId]
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.post("/:id/onboarding-tasks", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const { step = 0, title, body, type = "task", assigned_to, due_date, due_time } = req.body;
    if (!title) return res.status(400).json({ error: "title jest wymagane" });
    const r = await pool.query(
      `INSERT INTO crm_onboarding_tasks (partner_id, step, title, body, type, assigned_to, due_date, due_time, created_by, tenant_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [crmId, step, title, body || null, type, assigned_to || null, due_date || null, due_time || null, req.user.id, req.tenantId]
    );
    const task = r.rows[0];
    if (assigned_to) {
      const uQ = await pool.query("SELECT display_name FROM users WHERE id=$1 AND tenant_id=$2", [assigned_to, req.tenantId]);
      task.assigned_to_name = uQ.rows[0]?.display_name || null;
    }
    res.status(201).json(task);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.patch("/:id/onboarding-tasks/:taskId", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const { taskId } = req.params;
    const id = crmId;
    const allowed = ["title", "body", "type", "assigned_to", "due_date", "due_time", "done"];
    const sets   = [];
    const params = [];
    for (const key of allowed) {
      if (key in req.body) {
        if (key === "done") {
          params.push(req.body.done ? req.user.id : null);
          sets.push(`done_by = $${params.length}`);
          params.push(req.body.done ? new Date().toISOString() : null);
          sets.push(`done_at = $${params.length}`);
          params.push(!!req.body.done);
          sets.push(`done = $${params.length}`);
        } else {
          params.push(req.body[key] === "" ? null : req.body[key]);
          sets.push(`${key} = $${params.length}`);
        }
      }
    }
    if (!sets.length) return res.status(400).json({ error: "Brak pól" });
    params.push(taskId, id, req.tenantId);
    const r = await pool.query(
      `UPDATE crm_onboarding_tasks SET ${sets.join(", ")}, updated_at = NOW()
       WHERE id = $${params.length - 2} AND partner_id = $${params.length - 1} AND tenant_id = $${params.length}
       RETURNING *`,
      params
    );
    if (!r.rows.length) return res.status(404).json({ error: "Nie znaleziono" });
    const task = r.rows[0];
    if (task.assigned_to) {
      const uQ = await pool.query("SELECT display_name FROM users WHERE id=$1 AND tenant_id=$2", [task.assigned_to, req.tenantId]);
      task.assigned_to_name = uQ.rows[0]?.display_name || null;
    }
    if (task.done_by) {
      const dQ = await pool.query("SELECT display_name FROM users WHERE id=$1 AND tenant_id=$2", [task.done_by, req.tenantId]);
      task.done_by_name = dQ.rows[0]?.display_name || null;
    }
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.delete("/:id/onboarding-tasks/:taskId", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    await pool.query(
      "DELETE FROM crm_onboarding_tasks WHERE id = $1 AND partner_id = $2 AND tenant_id = $3",
      [req.params.taskId, crmId, req.tenantId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ONBOARDING TASKS — /tasks (oryginalne endpointy — zachowane dla backcompatibility)
router.get("/:id/tasks", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.json([]);
    const r = await pool.query(
      `SELECT t.*, u.display_name AS assigned_to_name, d.display_name AS done_by_name
       FROM crm_onboarding_tasks t
       LEFT JOIN users u ON u.id = t.assigned_to AND u.tenant_id = $2
       LEFT JOIN users d ON d.id = t.done_by AND d.tenant_id = $2
       WHERE t.partner_id = $1 AND t.tenant_id = $2
       ORDER BY t.step, t.created_at`,
      [crmId, req.tenantId]
    );
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.post("/:id/tasks", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const { step = 0, title, body, type = "task", assigned_to, due_date, due_time } = req.body;
    if (!title) return res.status(400).json({ error: "title jest wymagane" });
    const r = await pool.query(
      `INSERT INTO crm_onboarding_tasks (partner_id, step, title, body, type, assigned_to, due_date, due_time, created_by, tenant_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [crmId, step, title, body || null, type, assigned_to || null, due_date || null, due_time || null, req.user.id, req.tenantId]
    );
    const task = r.rows[0];
    if (assigned_to) {
      const uQ = await pool.query("SELECT display_name FROM users WHERE id=$1 AND tenant_id=$2", [assigned_to, req.tenantId]);
      task.assigned_to_name = uQ.rows[0]?.display_name || null;
    }
    res.status(201).json(task);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.patch("/:id/tasks/:taskId", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const { taskId } = req.params;
    const id = crmId;
    const allowed = ["title", "body", "type", "assigned_to", "due_date", "due_time", "done"];
    const sets   = [];
    const params = [];
    for (const key of allowed) {
      if (key in req.body) {
        if (key === "done") {
          params.push(req.body.done ? req.user.id : null);
          sets.push(`done_by = $${params.length}`);
          params.push(req.body.done ? new Date().toISOString() : null);
          sets.push(`done_at = $${params.length}`);
          params.push(!!req.body.done);
          sets.push(`done = $${params.length}`);
        } else {
          params.push(req.body[key] === "" ? null : req.body[key]);
          sets.push(`${key} = $${params.length}`);
        }
      }
    }
    if (!sets.length) return res.status(400).json({ error: "Brak pól" });
    params.push(taskId, id, req.tenantId);
    const r = await pool.query(
      `UPDATE crm_onboarding_tasks SET ${sets.join(", ")}, updated_at = NOW()
       WHERE id = $${params.length - 2} AND partner_id = $${params.length - 1} AND tenant_id = $${params.length}
       RETURNING *`,
      params
    );
    if (!r.rows.length) return res.status(404).json({ error: "Nie znaleziono" });
    const task = r.rows[0];
    // Dołącz display names
    if (task.assigned_to) {
      const uQ = await pool.query("SELECT display_name FROM users WHERE id=$1 AND tenant_id=$2", [task.assigned_to, req.tenantId]);
      task.assigned_to_name = uQ.rows[0]?.display_name || null;
    }
    if (task.done_by) {
      const dQ = await pool.query("SELECT display_name FROM users WHERE id=$1 AND tenant_id=$2", [task.done_by, req.tenantId]);
      task.done_by_name = dQ.rows[0]?.display_name || null;
    }
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

router.delete("/:id/tasks/:taskId", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    await pool.query(
      "DELETE FROM crm_onboarding_tasks WHERE id = $1 AND partner_id = $2 AND tenant_id = $3",
      [req.params.taskId, crmId, req.tenantId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// ONBOARDING STEP (advance)
// ═══════════════════════════════════════════════════════════════════════════════
router.post("/:id/onboarding-step", requireAuth, crmAuth, async (req, res) => {
  const isManager = req.user.is_admin || req.user.crm_role === 'sales_manager';
  if (!isManager) {
    const allowed = await isOnboardingGroupMember(req.user.id, pool);
    if (!allowed) return res.status(403).json({ error: "Brak uprawnień" });
  }
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Nie znaleziono" });
    const { step } = req.body;
    const isFinishing = step >= 4;
    const update = isFinishing
      ? "SET onboarding_step = 4, status = 'active', updated_at = NOW()"
      : `SET onboarding_step = ${parseInt(step)}, updated_at = NOW()`;
    const r = await pool.query(
      `UPDATE crm_partners ${update} WHERE id = $1 AND tenant_id = $2 RETURNING *, lead_id`,
      [crmId, req.tenantId]
    );
    if (!r.rows.length) return res.status(404).json({ error: "Nie znaleziono" });
    if (isFinishing && r.rows[0].lead_id) {
      await pool.query(`UPDATE crm_leads SET stage='onboarded', updated_at=now() WHERE id=$1`, [r.rows[0].lead_id]);
    }
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ── PATCH /:id/onboarding — alias wywoływany przez frontend (crm-api.service.ts)
router.patch("/:id/onboarding", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Nie znaleziono partnera" });
    const { step } = req.body;
    if (step === undefined || step === null) {
      return res.status(400).json({ error: "Pole step jest wymagane" });
    }
    const stepInt = parseInt(step);
    const isFinishing = stepInt >= 4;
    const update = isFinishing
      ? "SET onboarding_step = 4, status = 'active', updated_at = NOW()"
      : `SET onboarding_step = ${stepInt}, updated_at = NOW()`;
    const r = await pool.query(
      `UPDATE crm_partners ${update} WHERE id = $1 AND tenant_id = $2 RETURNING *, lead_id`,
      [crmId, req.tenantId]
    );
    if (!r.rows.length) return res.status(404).json({ error: "Nie znaleziono partnera" });
    // Gdy onboarding zakończony — zaktualizuj powiązanego leada
    if (isFinishing && r.rows[0].lead_id) {
      await pool.query(
        `UPDATE crm_leads SET stage='onboarded', updated_at=now() WHERE id=$1`,
        [r.rows[0].lead_id]
      );
    }
    res.json(r.rows[0]);
  } catch (err) {
    console.error("PATCH /onboarding error:", err);
    res.status(500).json({ error: "Błąd serwera" });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// DOKUMENTY POWIĄZANE
// ═══════════════════════════════════════════════════════════════════════════════
router.get("/:id/documents", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const r = await pool.query(
      `SELECT pd.*, d.name AS document_title, d.status AS document_status,
              d.doc_number, d.doc_type
       FROM crm_partner_documents pd
       LEFT JOIN documents d ON d.id = pd.document_id
       WHERE pd.partner_id = $1 AND pd.tenant_id = $2
       ORDER BY pd.linked_at DESC`,
      [crmId, req.tenantId]
    );
    res.json(r.rows);
  } catch (err) {
    console.error("GET /crm/partners/:id/documents error:", err.message);
    res.status(500).json({ error: "Błąd serwera", detail: err.message });
  }
});

router.post("/:id/documents", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    const { document_id, doc_role } = req.body;
    const r = await pool.query(
      `INSERT INTO crm_partner_documents (partner_id, document_id, doc_role, linked_by, tenant_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (partner_id, document_id) DO UPDATE SET doc_role = EXCLUDED.doc_role
       RETURNING *`,
      [crmId, document_id, doc_role || null, req.user.id, req.tenantId]
    );
    res.status(201).json(r.rows[0] || { partner_id: crmId, document_id });
  } catch (err) {
    console.error("POST /crm/partners/:id/documents error:", err.message);
    res.status(500).json({ error: "Błąd serwera", detail: err.message });
  }
});

router.delete("/:id/documents/:docId", requireAuth, crmAuth, async (req, res) => {
  try {
    const crmId = await resolveCrmPartnerId(req.params.id, pool, req.tenantId, req.dwhPrefix);
    if (!crmId) return res.status(404).json({ error: "Partner nie znaleziony" });
    await pool.query(
      "DELETE FROM crm_partner_documents WHERE partner_id = $1 AND document_id = $2 AND tenant_id = $3",
      [crmId, req.params.docId, req.tenantId]
    );
    res.status(204).end();
  } catch (err) {
    console.error("DELETE /crm/partners/:id/documents error:", err.message);
    res.status(500).json({ error: "Błąd serwera", detail: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// GRUPY PARTNERÓW
// ═══════════════════════════════════════════════════════════════════════════════
router.get("/groups/list", requireAuth, crmAuth, async (req, res) => {
  try {
    const r = await pool.query("SELECT * FROM crm_partner_groups WHERE tenant_id = $1 ORDER BY name", [req.tenantId]);
    res.json(r.rows);
  } catch (err) {
    res.status(500).json({ error: "Błąd serwera" });
  }
});

module.exports = router;
