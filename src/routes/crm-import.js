'use strict';
// ─────────────────────────────────────────────────────────────────
// routes/crm-import.js
//
// POST /api/crm/import/leads     — upload CSV → import leadów
// POST /api/crm/import/partners  — upload CSV → import partnerów
// POST /api/crm/import/projects  — upload CSV → projects with their tasks (projectImportService)
// GET  /api/crm/import/logs      — historia importów
// GET  /api/crm/import/template/:type — pobierz szablon CSV
// ─────────────────────────────────────────────────────────────────

const router  = require('express').Router();
const multer  = require('multer');
const { parse } = require('csv-parse');
const { Readable } = require('stream');
const db    = require('../config/database');
const audit = require('../services/auditService');
const { requireAuth }                  = require('../middleware/auth');
const { injectAuditContext }           = require('../middleware/errorHandler');
const { crmAuth, requireCrmManager, requireFeature, loadCrmScope, loadCrmModuleGrants, pushCrmScopeCondition } = require('../middleware/crm-rbac');
const perms                            = require('../services/permissionService');
const leadStageSvc                     = require('../services/leadStageService');
const templateSvc                      = require('../services/csvImportTemplateService');
const projectImportService             = require('../services/projectImportService');
const { errorBody, httpError }         = require('../utils/httpError');

router.use(requireAuth, injectAuditContext, crmAuth);

// Multer: pamięć RAM, tylko CSV, max 10 MB
const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 10 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    if (!file.originalname.match(/\.(csv|txt)$/i)) {
      return cb(httpError(422, 'Only .csv files are allowed', 'IMPORT_FILE_TYPE'), false);
    }
    cb(null, true);
  },
});

// ── Helpers normalizacji ──────────────────────────────────────────
function detectDelimiter(text) {
  const firstLine = text.split('\n')[0] || '';
  const semicolons = (firstLine.match(/;/g) || []).length;
  const commas     = (firstLine.match(/,/g) || []).length;
  return semicolons > commas ? ';' : ',';
}

// Excel saves "CSV" in the Windows code page, where names such as "Zakończone"
// are not valid UTF-8 and would never match a dictionary.
function decodeCsv(buffer) {
  const text = new TextDecoder('utf-8').decode(buffer);
  const broken = (text.match(/\uFFFD/g) || []).length;
  if (!broken) return text;
  // A single damaged character must not turn a whole UTF-8 file into wrong letters.
  const readable = (text.match(/[^\x00-\x7F\uFFFD]/g) || []).length;
  return readable >= broken ? text : new TextDecoder('windows-1250').decode(buffer);
}

// "stage[new|qualification]" → "stage": the template lists the allowed values in the header.
const stripHint = header => header.trim().toLowerCase().replace(/\[.*?\]/g, '').trim();

// `checkColumns` may refuse the header before a repeated column overwrites the first one.
function parseCsvBuffer(buffer, { cleanColumn = stripHint, checkColumns } = {}) {
  return new Promise((resolve, reject) => {
    const records = [];
    let csvText = decodeCsv(buffer);
    if (csvText.charCodeAt(0) === 0xFEFF) csvText = csvText.slice(1);

    const delimiter = detectDelimiter(csvText);
    console.log('[CRM Import] Wykryty separator:', JSON.stringify(delimiter));

    const readHeader = header => {
      if (checkColumns) checkColumns(header.map(cleanColumn));
      return header;
    };
    Readable.from(csvText)
      .pipe(parse({ columns: readHeader, skip_empty_lines: true, trim: true, bom: true, delimiter }))
      .on('data', row => {
        const normalized = {};
        for (const [k, v] of Object.entries(row)) {
          const cleanKey = cleanColumn(k);
          let value = typeof v === 'string' ? v.trim() : v;
          // Export prefixes formula-like cells with ' (CSV injection guard); drop it on re-import.
          if (typeof value === 'string' && /^'[=+\-@\t\r]/.test(value)) value = value.slice(1);
          normalized[cleanKey] = value;
        }
        records.push(normalized);
      })
      .on('error', reject)
      .on('end',   () => resolve(records));
  });
}

const nStr   = v => (v || '').trim() || null;
const nFloat = v => {
  // Strip thousands separators (space, dot used as thousands sep) and normalise decimal comma
  let s = (v || '').trim().replace(/\s/g, '');
  // If both . and , present: European format (1.000,50) or US format (1,000.50)
  if (s.includes('.') && s.includes(',')) {
    // whichever comes last is the decimal separator
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.'); // European: remove dots, comma→dot
    } else {
      s = s.replace(/,/g, ''); // US: remove commas
    }
  } else {
    s = s.replace(',', '.'); // single comma → decimal dot
  }
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
};
const nInt        = v => { const n = parseInt(v);  return isNaN(n) ? null : n; };
const nProbability = v => {
  if (!v) return null;
  let s = String(v).trim().replace('%', '').replace(',', '.').trim();
  let n = parseFloat(s);
  if (isNaN(n)) return null;
  // If value looks like a decimal fraction (0.0–1.0) convert to percent
  if (n > 0 && n <= 1) n = Math.round(n * 100);
  // Clamp to 0–100
  n = Math.min(100, Math.max(0, Math.round(n)));
  return n;
};
const nDate  = v => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d.toISOString().slice(0, 10); };
const nBool  = v => ['1','true','yes','tak','t'].includes((v || '').toLowerCase().trim());
const nTags  = v => v ? v.split(/[,;|]/).map(t => t.trim()).filter(Boolean) : [];

const { PARTNER_STATUSES } = templateSvc;

// Same rule as creating a lead or partner by hand: a NIP may exist only once
// across the tenant's leads and partners.
async function isNipTaken(tenantId, nip) {
  const { rows } = await db.query(
    `SELECT 1 FROM crm_leads WHERE nip = $1 AND tenant_id = $2
     UNION ALL SELECT 1 FROM crm_partners WHERE nip = $1 AND tenant_id = $2
     LIMIT 1`,
    [nip, tenantId]
  );
  return rows.length > 0;
}

async function readMaxRows(tenantId) {
  try {
    const { rows } = await db.query(
      "SELECT value FROM app_settings WHERE key='crm_csv_max_rows' AND tenant_id=$1", [tenantId]
    );
    return parseInt(rows[0]?.value) || 5000;
  } catch (_) { return 5000; }
}

async function findTenantUserIdByEmail(tenantId, email) {
  const { rows } = await db.query(
    'SELECT id FROM users WHERE email ILIKE $1 AND tenant_id = $2 LIMIT 1',
    [email, tenantId]
  );
  return rows[0]?.id || null;
}

// ── POST /api/crm/import/leads ────────────────────────────────────
router.post('/leads', upload.single('file'), async (req, res, next) => {
  if (!req.file) return res.status(422).json({ error: 'Plik CSV jest wymagany (pole: file)' });

  let records;
  try { records = await parseCsvBuffer(req.file.buffer); }
  catch (e) { return res.status(422).json({ error: `Błąd parsowania CSV: ${e.message}` }); }

  const maxRows = await readMaxRows(req.tenantId);
  if (records.length > maxRows) {
    return res.status(422).json({ error: `Plik zawiera ${records.length} wierszy. Limit: ${maxRows}` });
  }

  // Utwórz log importu
  const { rows: logRows } = await db.query(`
    INSERT INTO crm_import_logs (import_type, filename, rows_total, imported_by, tenant_id)
    VALUES ('leads', $1, $2, $3, $4) RETURNING id
  `, [req.file.originalname, records.length, req.user.id, req.tenantId]).catch(next);

  const importId = logRows[0].id;
  let imported = 0, skipped = 0;
  const errors = [];

  // Etapy są konfigurowalne per tenant — import przyjmuje dokładnie te kody,
  // które tenant ma u siebie (leadStageService.js).
  const stageConfig = await leadStageSvc.getStageConfig(req.tenantId);

  for (let i = 0; i < records.length; i++) {
    const row    = records[i];
    const rowNum = i + 2;

    if (i === 0) console.log('[CRM Import leads] Kolumny CSV:', Object.keys(row));
    const company = nStr(row.company || row.firma || row['company name'] || row.nazwa);
    if (!company) {
      errors.push({ row: rowNum, field: 'company', error: 'Pole company jest wymagane' });
      skipped++;
      continue;
    }

    const stage = nStr(row.stage || row.etap) || stageConfig.entryKey;
    if (!stageConfig.selectableKeys.includes(stage)) {
      errors.push({ row: rowNum, field: 'stage', error: `Nieznany etap: ${stage}` });
      skipped++;
      continue;
    }

    const nip = nStr(row.nip);

    try {
      if (nip && await isNipTaken(req.tenantId, nip)) {
        errors.push({ row: rowNum, field: 'nip', error: `NIP ${nip} already exists in leads or partners` });
        skipped++;
        continue;
      }

      const assignedEmail = nStr(row.assigned_to_email || row.handlowiec_email);
      const assignedTo = (assignedEmail && await findTenantUserIdByEmail(req.tenantId, assignedEmail)) || req.user.id;

      await db.query(`
        INSERT INTO crm_leads
          (company, contact_name, contact_title, email, phone, source, stage,
           value_pln, annual_turnover_currency, probability, close_date, industry,
           assigned_to, tags, notes, hot, created_by,
           online_pct, agent_name, agent_email, agent_phone, first_contact_date,
           tenant_id, nip)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
      `, [
        company,
        nStr(row.contact_name || row.kontakt),
        nStr(row.contact_title || row.stanowisko),
        nStr(row.email),
        nStr(row.phone || row.telefon),
        nStr(row.source || row.zrodlo) || 'inne',
        stage,
        nFloat(row.value_pln || row.wartosc),
        nStr(row.annual_turnover_currency || row.waluta) || 'PLN',
        nProbability(row.probability   || row.prawdopodobienstwo),
        nDate(row.close_date   || row.data_zamkniecia),
        nStr(row.industry      || row.branza),
        assignedTo,
        nTags(row.tags || row.tagi),
        nStr(row.notes || row.notatki),
        nBool(row.hot),
        req.user.id,
        nInt(row.online_pct || row.procent_online),
        nStr(row.agent_name),
        nStr(row.agent_email),
        nStr(row.agent_phone),
        nDate(row.first_contact_date || row.pierwszy_kontakt),
        req.tenantId,
        nip,
      ]);
      imported++;
    } catch (e) {
      errors.push({ row: rowNum, company, error: e.message });
      skipped++;
    }
  }

  // Aktualizuj log
  await db.query(`
    UPDATE crm_import_logs
    SET rows_imported=$1, rows_skipped=$2, rows_error=$3,
        error_details=$4, status='done', finished_at=now()
    WHERE id=$5 AND tenant_id=$6
  `, [imported, skipped - errors.length, errors.length,
      errors.length ? JSON.stringify(errors.slice(0, 100)) : null, importId, req.tenantId])
    .catch(() => {});

  await audit.log({
    user:      req.user,
    action:    'crm_import_leads',
    afterState: { filename: req.file.originalname, imported, errors: errors.length },
    metadata:  { import_id: importId },
    ipAddress: req.auditContext?.ipAddress,
  });

  res.json({
    import_id:    importId,
    filename:     req.file.originalname,
    rows_total:   records.length,
    imported,
    skipped:      skipped - errors.length,
    errors_count: errors.length,
    errors:       errors.slice(0, 20),
  });
});

// ── POST /api/crm/import/partners ─────────────────────────────────
router.post('/partners', upload.single('file'), async (req, res, next) => {
  if (!req.file) return res.status(422).json({ error: 'Plik CSV jest wymagany (pole: file)' });

  let records;
  try { records = await parseCsvBuffer(req.file.buffer); }
  catch (e) { return res.status(422).json({ error: `Błąd parsowania CSV: ${e.message}` }); }

  // Załaduj mapę grup (name → id) z bazy
  const { rows: groups } = await db.query(
    'SELECT id, name FROM crm_partner_groups WHERE tenant_id = $1', [req.tenantId]
  ).catch(() => ({ rows: [] }));
  const groupMap = {};
  groups.forEach(g => { groupMap[g.name.toLowerCase()] = g.id; });

  const { rows: logRows } = await db.query(`
    INSERT INTO crm_import_logs (import_type, filename, rows_total, imported_by, tenant_id)
    VALUES ('partners', $1, $2, $3, $4) RETURNING id
  `, [req.file.originalname, records.length, req.user.id, req.tenantId]).catch(next);

  const importId = logRows[0].id;
  let imported = 0, skipped = 0;
  const errors = [];

  for (let i = 0; i < records.length; i++) {
    const row    = records[i];
    const rowNum = i + 2;

    if (i === 0) console.log('[CRM Import partners] Kolumny CSV:', Object.keys(row));
    const company = nStr(row.company || row.firma || row['company name'] || row.nazwa);
    if (!company) {
      errors.push({ row: rowNum, field: 'company', error: 'Pole company jest wymagane' });
      skipped++;
      continue;
    }

    const statusRaw = nStr(row.status) || 'onboarding';
    const status    = PARTNER_STATUSES.includes(statusRaw) ? statusRaw : 'onboarding';

    const groupName = nStr(row.group_name || row.grupa);
    const groupId   = groupName ? (groupMap[groupName.toLowerCase()] || null) : null;

    const nip = nStr(row.nip);

    try {
      if (nip && await isNipTaken(req.tenantId, nip)) {
        errors.push({ row: rowNum, field: 'nip', error: `NIP ${nip} already exists in leads or partners` });
        skipped++;
        continue;
      }

      const managerEmail = nStr(row.manager_email || row.opiekun_email);
      const managerId = (managerEmail && await findTenantUserIdByEmail(req.tenantId, managerEmail)) || req.user.id;

      await db.query(`
        INSERT INTO crm_partners
          (company, nip, address,
           contact_name, contact_title, email, phone,
           billing_contact_name, billing_contact_title, billing_email, billing_phone,
           industry, group_id, manager_id,
           contract_signed, contract_expires, contract_value,
           status, notes,
           annual_turnover_currency, online_pct, tags,
           credit_limit_value, credit_limit_currency,
           deposit_value, deposit_currency, deposit_date_in, deposit_date_out,
           commission_value, commission_basis,
           agent_name, agent_email, agent_phone,
           subdomain, language, partner_currency, country,
           billing_address, billing_zip, billing_city, billing_country, billing_email_address,
           admin_first_name, admin_last_name, admin_email,
           created_by, tenant_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44,$45,$46,$47)
      `, [
        company,
        nip,
        nStr(row.address || row.adres),
        nStr(row.contact_name || row.kontakt),
        nStr(row.contact_title || row.stanowisko),
        nStr(row.email),
        nStr(row.phone || row.telefon),
        nStr(row.billing_contact_name),
        nStr(row.billing_contact_title),
        nStr(row.billing_email),
        nStr(row.billing_phone),
        nStr(row.industry || row.branza),
        groupId,
        managerId,
        nDate(row.contract_signed  || row.data_podpisania),
        nDate(row.contract_expires || row.data_wygasniecia),
        nFloat(row.contract_value || row.wartosc_umowy),
        status,
        nStr(row.notes || row.notatki),
        nStr(row.annual_turnover_currency || row.waluta) || 'PLN',
        nInt(row.online_pct || row.procent_online),
        nTags(row.tags || row.tagi),
        nFloat(row.credit_limit_value),
        nStr(row.credit_limit_currency) || 'PLN',
        nFloat(row.deposit_value),
        nStr(row.deposit_currency) || 'PLN',
        nDate(row.deposit_date_in),
        nDate(row.deposit_date_out),
        nFloat(row.commission_value),
        nStr(row.commission_basis) || 'nie_dotyczy',
        nStr(row.agent_name),
        nStr(row.agent_email),
        nStr(row.agent_phone),
        // Zadanie A
        nStr(row.subdomain || row.subdomena),
        nStr(row.language || row.jezyk),
        nStr(row.partner_currency || row.waluta_partnera),
        nStr(row.country || row.kraj),
        // Zadanie B
        nStr(row.billing_address || row.billing_adres),
        nStr(row.billing_zip || row.billing_kod_pocztowy),
        nStr(row.billing_city || row.billing_miasto),
        nStr(row.billing_country || row.billing_kraj),
        nStr(row.billing_email_address || row.billing_email_rozliczeniowy),
        // Zadanie C
        nStr(row.admin_first_name || row.admin_imie),
        nStr(row.admin_last_name  || row.admin_nazwisko),
        nStr(row.admin_email),
        req.user.id,
        req.tenantId,
      ]);
      imported++;
    } catch (e) {
      errors.push({ row: rowNum, company, error: e.message });
      skipped++;
    }
  }

  await db.query(`
    UPDATE crm_import_logs
    SET rows_imported=$1, rows_skipped=$2, rows_error=$3,
        error_details=$4, status='done', finished_at=now()
    WHERE id=$5 AND tenant_id=$6
  `, [imported, skipped - errors.length, errors.length,
      errors.length ? JSON.stringify(errors.slice(0, 100)) : null, importId, req.tenantId])
    .catch(() => {});

  await audit.log({
    user:      req.user,
    action:    'crm_import_partners',
    afterState: { filename: req.file.originalname, imported, errors: errors.length },
    metadata:  { import_id: importId },
    ipAddress: req.auditContext?.ipAddress,
  });

  res.json({
    import_id:    importId,
    filename:     req.file.originalname,
    rows_total:   records.length,
    imported,
    skipped:      skipped - errors.length,
    errors_count: errors.length,
    errors:       errors.slice(0, 20),
  });
});

// ── POST /api/crm/import/documents ───────────────────────────────
router.post('/documents', upload.single('file'), async (req, res, next) => {
  if (!req.file) return res.status(422).json({ error: 'Plik CSV jest wymagany (pole: file)' });

  let records;
  try { records = await parseCsvBuffer(req.file.buffer); }
  catch (e) { return res.status(422).json({ error: `Błąd parsowania CSV: ${e.message}` }); }

  let dictionaries;
  try { dictionaries = await templateSvc.loadDocumentDictionaries(req.tenantId); }
  catch (err) { return next(err); }
  const { docTypes, gdprTypes, docStatuses } = dictionaries;

  // Załaduj mapę grup dokumentowych
  const { rows: groups } = await db.query(
    'SELECT id, name, display_name FROM group_profiles WHERE is_active = true AND tenant_id = $1', [req.tenantId]
  ).catch(() => ({ rows: [] }));
  const groupMap = {};
  groups.forEach(g => {
    groupMap[g.name.toLowerCase()] = g.id;
    if (g.display_name) groupMap[g.display_name.toLowerCase()] = g.id;
  });

  // Załaduj mapę userów (email → id) do resolwowania pola owner
  const { rows: users } = await db.query(
    'SELECT id, email FROM users WHERE is_active = true AND tenant_id = $1', [req.tenantId]
  ).catch(() => ({ rows: [] }));
  const userMap = {};
  users.forEach(u => { userMap[u.email.toLowerCase()] = u.id; });

  const { rows: logRows } = await db.query(
    `INSERT INTO crm_import_logs (import_type, filename, rows_total, imported_by, tenant_id)
     VALUES ('documents', $1, $2, $3, $4) RETURNING id`,
    [req.file.originalname, records.length, req.user.id, req.tenantId]
  ).catch(next);

  const importId = logRows[0].id;
  let imported = 0, skipped = 0;
  const errors = [];

  for (let i = 0; i < records.length; i++) {
    const row    = records[i];
    const rowNum = i + 2;

    if (i === 0) console.log('[CRM Import documents] Kolumny CSV:', Object.keys(row));

    const name = nStr(row.name || row.nazwa || row.document_name);
    if (!name) {
      errors.push({ row: rowNum, field: 'name', error: 'Pole name jest wymagane' });
      skipped++; continue;
    }

    const docType = nStr(row.doc_type || row.typ_dokumentu) || docTypes[0];
    if (!docTypes.includes(docType)) {
      errors.push({ row: rowNum, field: 'doc_type', error: `Nieznany typ dokumentu: ${docType}. Dostępne: ${docTypes.join(', ')}` });
      skipped++; continue;
    }

    const gdprType = nStr(row.gdpr_type || row.typ_gdpr) || 'no_gdpr';
    if (!gdprTypes.includes(gdprType)) {
      errors.push({ row: rowNum, field: 'gdpr_type', error: `Nieznany typ GDPR: ${gdprType}. Dostępne: ${gdprTypes.join(', ')}` });
      skipped++; continue;
    }

    const status = nStr(row.status) || 'new';
    if (!docStatuses.includes(status)) {
      errors.push({ row: rowNum, field: 'status', error: `Nieznany status: ${status}. Dostępne: ${docStatuses.join(', ')}` });
      skipped++; continue;
    }

    const groupName = nStr(row.group_name || row.grupa);
    const groupId = groupName ? (groupMap[groupName.toLowerCase()] || null) : null;

    // entities — podmioty (pipe-separated)
    const entity1 = nStr(row.entity_1 || row.entity1 || row.podmiot_1);
    const entity2 = nStr(row.entity_2 || row.entity2 || row.podmiot_2);
    const entities = [entity1, entity2].filter(Boolean);

    // owner — email właściciela dokumentu
    const ownerEmail = nStr(row.owner_email || row.owner || row.wlasciciel_email);
    const ownerId = ownerEmail ? (userMap[ownerEmail.toLowerCase()] || null) : null;

    // tags — format: klucz1:wartość1;klucz2:wartość2
    const tagsRaw = nStr(row.tags || row.tagi) || '';
    const parsedTags = tagsRaw
      ? tagsRaw.split(';').map(t => t.trim()).filter(Boolean).map(t => {
          const sep = t.indexOf(':');
          if (sep < 1) return null;
          return { key: t.slice(0, sep).trim(), value: t.slice(sep + 1).trim() };
        }).filter(Boolean)
      : [];

    try {
      const { rows: docRows } = await db.query(`
        INSERT INTO documents
          (name, doc_type, gdpr_type, status, group_id, entities,
           creation_date, signing_date, expiration_date,
           created_by, owner_id,
           nip, country, contract_subject,
           contact_name, contact_email, contact_phone,
           tenant_id)
        VALUES ($1,$2,$3,$4::doc_status,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        RETURNING id
      `, [
        name,
        docType,
        gdprType,
        status,
        groupId,
        entities,
        nDate(row.creation_date || row.data_utworzenia) || new Date().toISOString().slice(0,10),
        nDate(row.signing_date || row.data_podpisania),
        nDate(row.expiration_date || row.data_waznosci),
        req.user.id,            // created_by
        ownerId || req.user.id, // owner_id — z CSV lub fallback na importującego
        nStr(row.nip),
        nStr(row.country || row.kraj_kontrahenta),
        nStr(row.contract_subject || row.przedmiot_umowy),
        nStr(row.contact_name || row.kontakt_imie_nazwisko),
        nStr(row.contact_email || row.kontakt_email),
        nStr(row.contact_phone || row.kontakt_telefon),
        req.tenantId,
      ]);

      // Importuj tagi
      if (parsedTags.length && docRows[0]?.id) {
        const docId = docRows[0].id;
        for (const tag of parsedTags) {
          await db.query(
            `INSERT INTO document_tags (document_id, key, value, created_by, tenant_id)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [docId, tag.key, tag.value, req.user.id, req.tenantId]
          ).catch(() => {}); // ignoruj błędy pojedynczych tagów
        }
      }

      imported++;
    } catch (e) {
      errors.push({ row: rowNum, field: name, error: e.message });
      skipped++;
    }
  }

  await db.query(
    `UPDATE crm_import_logs
     SET rows_imported=$1, rows_skipped=$2, rows_error=$3,
         error_details=$4, status='done', finished_at=now()
     WHERE id=$5 AND tenant_id=$6`,
    [imported, skipped - errors.length, errors.length,
     errors.length ? JSON.stringify(errors.slice(0,100)) : null, importId, req.tenantId]
  ).catch(() => {});

  await audit.log({
    user:      req.user,
    action:    'crm_import_documents',
    afterState: { filename: req.file.originalname, imported, errors: errors.length },
    metadata:  { import_id: importId },
    ipAddress: req.auditContext?.ipAddress,
  });

  res.json({
    import_id: importId, filename: req.file.originalname,
    rows_total: records.length, imported,
    skipped: skipped - errors.length, errors_count: errors.length,
    errors: errors.slice(0, 20),
  });
});

// ── POST /api/crm/import/projects ─────────────────────────────────
// The same right as creating a project by hand (routes/projects.js).
function requireProjectCreator(req, res, next) {
  if (req.user.is_admin || req.user.can_create_projects) return next();
  return res.status(403).json({ error: 'No permission to create projects', code: 'PROJECT_CREATE_FORBIDDEN' });
}
const projectsAccess = [requireFeature('projects'), requireProjectCreator];

function logImportedProjects(req, importId, projects) {
  const entries = projects.flatMap(project => [
    {
      action: 'project_created', afterState: { name: project.name },
      metadata: { project_id: project.id, project_key: project.key, import_id: importId },
    },
    ...project.tasks.map(task => ({
      action: 'project_task_created',
      afterState: { name: task.name, status_id: task.status_id, assignee_ids: task.assignee_ids },
      metadata: { project_id: project.id, task_id: task.id, task_number: task.task_number, import_id: importId },
    })),
  ]);
  return audit.logMany({
    user: req.user, entries, ipAddress: req.auditContext?.ipAddress, userAgent: req.auditContext?.userAgent,
  });
}

router.post('/projects', ...projectsAccess, loadCrmScope, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(422).json({ error: 'A CSV file is required (field: file)', code: 'PROJECT_IMPORT_EMPTY' });

    let records;
    try {
      records = await parseCsvBuffer(req.file.buffer, {
        cleanColumn: projectImportService.cleanColumnName, checkColumns: projectImportService.assertNoRepeatedColumn,
      });
    } catch (err) {
      if (err.status) throw err;
      return res.status(422).json({
        error: `The CSV file cannot be read: ${err.message}`,
        code: 'PROJECT_IMPORT_UNREADABLE', params: { line: err.lines || 1 },
      });
    }
    const rowCount = projectImportService.countRows(records);
    const maxRows = await readMaxRows(req.tenantId);
    if (rowCount > maxRows) {
      return res.status(422).json({
        error: `The file has ${rowCount} rows. Limit: ${maxRows}`,
        code: 'PROJECT_IMPORT_TOO_MANY_ROWS', params: { count: rowCount, limit: maxRows },
      });
    }

    const { projects, importedRows, errors } = await projectImportService.importProjects({
      tenantId: req.tenantId, user: req.user, crmScopeUserIds: req.crmScopeUserIds, records,
    });
    const skippedRows = rowCount - importedRows;
    const { rows: [importLog] } = await db.query(
      `INSERT INTO crm_import_logs
         (import_type, filename, rows_total, rows_imported, rows_skipped, rows_error, error_details,
          status, finished_at, imported_by, tenant_id)
       VALUES ('projects', $1, $2, $3, $4, $5, $6, 'done', now(), $7, $8) RETURNING id`,
      [req.file.originalname, rowCount, importedRows, skippedRows, errors.length,
       errors.length ? JSON.stringify(errors.slice(0, 100)) : null, req.user.id, req.tenantId]
    );
    await logImportedProjects(req, importLog.id, projects);
    await audit.log({
      user:      req.user,
      action:    'crm_import_projects',
      afterState: { filename: req.file.originalname, imported: projects.length, errors: errors.length },
      metadata:  { import_id: importLog.id },
      ipAddress: req.auditContext?.ipAddress,
    });

    res.json({
      import_id: importLog.id, filename: req.file.originalname,
      rows_total: rowCount, imported: importedRows, skipped: skippedRows,
      projects_imported: projects.length,
      tasks_imported: projects.reduce((sum, project) => sum + project.tasks.length, 0),
      errors_count: errors.length, errors: errors.slice(0, 100),
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json(errorBody(err));
    next(err);
  }
});

// ── GET /api/crm/import/logs ──────────────────────────────────────
router.get('/logs', async (req, res, next) => {
  try {
    const params = [req.tenantId];
    let where = 'WHERE l.tenant_id = $1';
    // Handlowiec widzi tylko swoje importy
    if (!req.isCrmManager) {
      params.push(req.user.id);
      where += ` AND l.imported_by = $${params.length}`;
    }
    const { rows } = await db.query(`
      SELECT l.*, u.display_name AS imported_by_name
      FROM crm_import_logs l
      LEFT JOIN users u ON u.id = l.imported_by AND u.tenant_id = $1
      ${where}
      ORDER BY l.started_at DESC
      LIMIT 100
    `, params);
    res.json(rows);
  } catch (err) { next(err); }
});

// ── GET /api/crm/import/template/:type ───────────────────────────
router.get('/template/projects', ...projectsAccess, (_req, _res, next) => next());
router.get('/template/:type', async (req, res, next) => {
  try {
    const template = await templateSvc.buildTemplate(req.params.type, req.tenantId, req.user);
    if (!template) return res.status(404).json({ error: 'Unknown template type. Use: leads, partners, documents or projects' });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="import_${req.params.type}_template.csv"`);
    res.send('﻿' + template); // BOM, so Excel reads the file as UTF-8
  } catch (err) { next(err); }
});


// ── GET /api/crm/import/export/:type ─────────────────────────────
// Export existing data as CSV using same column format as import template.
// Export shows exactly what the user may see in the lists: leads/partners by the
// CRM role scope (own / group / grants), documents by group visibility.
// Documents use group visibility (below), not the CRM role scope.
const exportCrmScope = (req, res, next) => (req.params.type === 'documents' ? next() : loadCrmScope(req, res, next));
const exportGrants = (req, res, next) => (req.params.type === 'documents'
  ? next()
  : loadCrmModuleGrants(req.params.type === 'partners' ? 'partners' : 'leads')(req, res, next));

router.get('/export/:type', exportCrmScope, exportGrants,
  async (req, res, next) => {
  try {
    const { type } = req.params;
    const bom = '﻿';

    // Helper: escape CSV cell (wrap in quotes if contains comma/quote/newline)
    const cell = v => {
      if (v === null || v === undefined) return '';
      let s = String(v);
      // CSV injection: a value starting with = + - @ (or tab/CR) is run as a
      // formula by Excel. Prefix it with ' so it stays text. Plain numbers and
      // phone numbers (+48 600 …, -12.5) are left as they are.
      if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d\s().,-]+$/.test(s)) s = "'" + s;
      if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
        return '"' + s.replace(/"/g, '""') + '"';
      }
      return s;
    };
    const row = cols => cols.map(cell).join(',');
    const fmt = v => v ? String(v).slice(0, 10) : ''; // date formatting

    if (type === 'leads') {
      // Header identical to import template (without bracket hints for data rows)
      const header = 'company,nip,contact_name,contact_title,email,phone,source,stage,value_pln,annual_turnover_currency,probability,close_date,first_contact_date,industry,assigned_to_email,notes,hot,tags,agent_name,agent_email,agent_phone,online_pct';

      const params = [req.tenantId];
      const conds = [];
      pushCrmScopeCondition(req.crmScopeUserIds, 'l.assigned_to', params, conds);
      const scope = conds.map(c => ` AND ${c}`).join('');
      const { rows } = await db.query(`
        SELECT l.*, u.email AS assigned_to_email_val
        FROM crm_leads l
        LEFT JOIN users u ON u.id = l.assigned_to AND u.tenant_id = $1
        WHERE l.converted_at IS NULL AND l.tenant_id = $1 ${scope}
        ORDER BY l.company
      `, params);

      const lines = [header];
      for (const r of rows) {
        lines.push(row([
          r.company, r.nip, r.contact_name, r.contact_title,
          r.email, r.phone, r.source, r.stage,
          r.value_pln, r.annual_turnover_currency, r.probability,
          fmt(r.close_date), fmt(r.first_contact_date), r.industry, r.assigned_to_email_val,
          r.notes, r.hot ? 'true' : 'false',
          (r.tags || []).join('|'),
          r.agent_name, r.agent_email, r.agent_phone, r.online_pct,
        ]));
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="export_leads_${new Date().toISOString().slice(0,10)}.csv"`);
      return res.send(bom + lines.join('\n'));
    }

    if (type === 'partners') {
      const header = 'company,nip,address,contact_name,contact_title[CEO|CFO|CTO|COO|VP|Director|Manager|Specialist|Owner|Other],email,phone,industry[IT|Finance|Transport|Tourism|Healthcare|Retail|Manufacturing|Legal|Education|Other],group_name,contract_signed,contract_expires,contract_value,status[onboarding|active|inactive|churned],notes,annual_turnover_currency[PLN|EUR|USD|GBP|CHF],online_pct,tags,billing_contact_name,billing_contact_title,billing_email,billing_phone,credit_limit_value,credit_limit_currency[PLN|EUR|USD|GBP],deposit_value,deposit_currency[PLN|EUR|USD|GBP],deposit_date_in,deposit_date_out,commission_value,commission_basis[nie_dotyczy|segmenty|rezerwacje|progi_obrotowe],agent_name,agent_email,agent_phone,manager_email,subdomain,language,partner_currency,country,billing_address,billing_zip,billing_city,billing_country,billing_email_address,admin_first_name,admin_last_name,admin_email';

      const pParams = [req.tenantId];
      const pConds = [];
      pushCrmScopeCondition(req.crmScopeUserIds, 'p.manager_id', pParams, pConds);
      const { rows } = await db.query(`
        SELECT p.*, g.name AS group_name_val,
               mu.email AS manager_email_val
        FROM crm_partners p
        LEFT JOIN crm_partner_groups g ON g.id = p.group_id
        LEFT JOIN users mu ON mu.id = p.manager_id AND mu.tenant_id = $1
        WHERE p.tenant_id = $1 ${pConds.map(c => ` AND ${c}`).join('')}
        ORDER BY p.company
      `, pParams);

      const lines = [header];
      for (const r of rows) {
        lines.push(row([
          r.company, r.nip, r.address,
          r.contact_name, r.contact_title, r.email, r.phone,
          r.industry, r.group_name_val,
          fmt(r.contract_signed), fmt(r.contract_expires), r.contract_value,
          r.status, r.notes, r.annual_turnover_currency, r.online_pct,
          (r.tags || []).join('|'),
          r.billing_contact_name, r.billing_contact_title, r.billing_email, r.billing_phone,
          r.credit_limit_value, r.credit_limit_currency,
          r.deposit_value, r.deposit_currency,
          fmt(r.deposit_date_in), fmt(r.deposit_date_out),
          r.commission_value, r.commission_basis,
          r.agent_name, r.agent_email, r.agent_phone, r.manager_email_val,
          // Zadanie A
          r.subdomain, r.language, r.partner_currency, r.country,
          // Zadanie B
          r.billing_address, r.billing_zip, r.billing_city, r.billing_country, r.billing_email_address,
          // Zadanie C
          r.admin_first_name, r.admin_last_name, r.admin_email,
        ]));
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="export_partners_${new Date().toISOString().slice(0,10)}.csv"`);
      return res.send(bom + lines.join('\n'));
    }

    if (type === 'documents') {
      // Same group visibility as GET /api/documents (admin sees everything).
      const docParams = [req.tenantId];
      let docVis = '';
      if (!req.user.is_admin) {
        const vis = await perms.buildVisibilityFilter(req.user.id, 2);
        docParams.push(...vis.params);
        docVis = ` AND (${vis.sql})`;
      }
      const header = 'name,doc_type,gdpr_type,status,group_name,owner_email[format:email@domena.pl],entity_1,entity_2,nip,country,contract_subject,contact_name,contact_email,contact_phone,creation_date,signing_date,expiration_date,tags';

      const { rows } = await db.query(`
        SELECT d.name, d.doc_type, d.gdpr_type, d.status,
               gp.display_name AS group_name_val,
               u.email AS owner_email_val,
               d.entities, d.nip, d.country, d.contract_subject,
               d.contact_name, d.contact_email, d.contact_phone,
               d.creation_date, d.signing_date, d.expiration_date,
               COALESCE(
                 (SELECT string_agg(key || ':' || value, ';' ORDER BY key)
                  FROM document_tags WHERE document_id = d.id),
               '') AS tags_str
        FROM documents d
        LEFT JOIN group_profiles gp ON gp.id = d.group_id
        LEFT JOIN users u ON u.id = d.owner_id AND u.tenant_id = $1
        WHERE d.deleted_at IS NULL AND d.tenant_id = $1 ${docVis}
        ORDER BY d.doc_number
      `, docParams);

      const lines = [header];
      for (const r of rows) {
        const entities = r.entities || [];
        lines.push(row([
          r.name, r.doc_type, r.gdpr_type, r.status,
          r.group_name_val,
          r.owner_email_val || '',
          entities[0] || '', entities[1] || '',
          r.nip || '', r.country || '', r.contract_subject || '',
          r.contact_name || '', r.contact_email || '', r.contact_phone || '',
          fmt(r.creation_date), fmt(r.signing_date), fmt(r.expiration_date),
          r.tags_str || '',
        ]));
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="export_documents_${new Date().toISOString().slice(0,10)}.csv"`);
      return res.send(bom + lines.join('\n'));
    }

    return res.status(404).json({ error: 'Nieznany typ. Użyj: leads, partners lub documents' });
  } catch (err) { next(err); }
});

module.exports = router;
