'use strict';
// ─────────────────────────────────────────────────────────────────
// routes/admin-prospects.js  — wymaga feature flag 'prospects' + grupy "Prospekty"
//
// POST   /api/admin/prospects/import         — upload CSV
// GET    /api/admin/prospects                — lista z filtrami + paginacja
// GET    /api/admin/prospects/export         — CSV export (wg aktywnych filtrów)
// POST   /api/admin/prospects/enrich-batch   — uruchom batch enrichmentu
// GET    /api/admin/prospects/enrich-status  — postęp batcha
// POST   /api/admin/prospects/:id/to-lead    — utwórz lead CRM z prospektu
// PATCH  /api/admin/prospects/:id/score      — ręczna zmiana icp_score
// PATCH  /api/admin/prospects/:id/contact    — edycja osoby decyzyjnej (imię/telefon/e-mail)
// PATCH  /api/admin/prospects/:id/key-contacts — zapis listy kontaktów + osoba decyzyjna
// ─────────────────────────────────────────────────────────────────

const router  = require('express').Router();
const multer  = require('multer');
const { parse } = require('csv-parse/sync');
const { query, param, body } = require('express-validator');
const db      = require('../config/database');
const logger  = require('../utils/logger');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireFeature } = require('../middleware/crm-rbac');
const { validate } = require('../middleware/errorHandler');
const enrichSvc = require('../services/prospectEnrichmentService');
const discoverySvc = require('../services/competitorDiscoveryService');
const tenantIcpConfigService = require('../services/tenantIcpConfigService');
const { normalizeWebsiteUrl, normalizeLinkedinUrl } = require('../utils/urlUtils');
const { splitPhoneNumbers } = require('../utils/phoneList');
const { keptSource, phoneContactsToAdd, keyContactsMergeSql } = require('../services/prospectKeyContacts');

// Kontakty z AI bywają dłuższe niż kolumny crm_leads/crm_lead_contacts (np. stanowisko
// albo dwa numery w jednym polu) — bez przycięcia INSERT leciałby 22001.
function cut(value, maxLength) {
  const text = value == null ? '' : String(value).trim();
  return text ? text.slice(0, maxLength) : null;
}

// decision_maker_name/title/email are VARCHAR(200), decision_maker_phone VARCHAR(50) —
// the decision maker from key_contacts is copied into them, so key contacts share the limits.
const CONTACT_TEXT_MAX_LENGTH = 200;
const CONTACT_PHONE_MAX_LENGTH = 50;
// AI zapisuje do 25 kontaktów (mergeContacts), a handlowiec dopisuje kolejne ręcznie —
// limit tylko chroni przed przypadkowym zapisem tysięcy pozycji w jednym żądaniu.
const MAX_KEY_CONTACTS = 200;
const DECISION_MAKER_ROLE = 'decision_maker';

const DECISION_MAKER_EDITABLE_FIELDS = [
  { column: 'decision_maker_name',  contactKey: 'name' },
  { column: 'decision_maker_phone', contactKey: 'phone' },
  { column: 'decision_maker_email', contactKey: 'email' },
];

// key_contacts and the flat decision_maker_* columns are one model: exactly one contact
// may carry the decision_maker role, and that contact is what decision_maker_* holds.
// Enforced here, not only by the checkbox in the UI (two tabs could send two of them).
// Kilka numerów wpisanych w telefon jednej osoby zostaje przy niej pierwszy numer,
// a kolejne stają się osobnymi kontaktami z jej imieniem i stanowiskiem, zaraz pod
// nią (prośba Adama z 17.12).
function normalizeKeyContacts(rawContacts) {
  const rows = [];
  for (const c of rawContacts) {
    const [phone = null, ...morePhones] = splitPhoneNumbers(c.phone);
    const source = keptSource(c.source);
    const contact = {
      name:  c.name  || null,
      title: c.title || null,
      email: c.email || null,
      phone,
      role:  c.role === DECISION_MAKER_ROLE ? DECISION_MAKER_ROLE : null,
      ...(source ? { source } : {}),
    };
    if (!(contact.name || contact.title || contact.email || contact.phone)) continue;
    rows.push({ contact, morePhones });
  }
  // First numbers of everyone are known up front, so a number someone further down
  // the list has does not become a duplicate.
  const known = rows.map(r => r.contact);
  const contacts = [];
  for (const { contact, morePhones } of rows) {
    contacts.push(contact);
    const added = phoneContactsToAdd(known, morePhones, 'manual', contact);
    known.push(...added);
    contacts.push(...added);
  }

  let decisionMaker = null;
  for (const contact of contacts) {
    if (contact.role !== DECISION_MAKER_ROLE) continue;
    if (decisionMaker) contact.role = null;
    else decisionMaker = contact;
  }
  return { contacts, decisionMaker };
}

// ── "Prospekty" group check (mirrors the group_profiles/user_group_roles
// pattern already used for SEO editorial access — no new permission system) ──
async function requireProspectsAccess(req, res, next) {
  try {
    if (req.user.is_admin) return next();
    const { rows } = await db.query(
      `SELECT 1 FROM user_group_roles ugr
         JOIN group_profiles gp ON gp.id = ugr.group_id
        WHERE ugr.user_id = $1 AND gp.tenant_id = $2 AND gp.name = 'Prospekty'`,
      [req.user.id, req.user.tenant_id],
    );
    if (!rows.length) return res.status(403).json({ error: 'Brak uprawnień do modułu Prospekty.' });
    next();
  } catch (err) { next(err); }
}

router.use(requireAuth);
router.use(requireFeature('prospects'));
router.use(requireProspectsAccess);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

// ── Helper: filtr dostępu grupowego (dołącz do where + params) ────
// Dla zapytań na całej tabeli (lista, export).
// Admini widzą wszystko. Pozostali: group_id IS NULL (legacy) LUB
// są importerem LUB mają access_level='full' w grupie rekordu.

function addGroupAccess(where, params, userId, isAdmin) {
  if (isAdmin) return;
  params.push(userId);
  const p = params.length;
  where.push(`(
    prospect_companies.group_id IS NULL
    OR prospect_companies.imported_by = $${p}
    OR EXISTS (
      SELECT 1 FROM user_group_roles ugr
      WHERE ugr.user_id = $${p}
        AND ugr.group_id = prospect_companies.group_id
        AND ugr.access_level = 'full'
    )
  )`);
}

// Dla zapytań na pojedynczym rekordzie — zwraca fragment AND (...).
// Mutuje params (push userId jeśli nie admin).

function singleRecordAccessSQL(params, userId, isAdmin, tenantId) {
  params.push(tenantId);
  let sql = `AND tenant_id = $${params.length}`;
  if (isAdmin) return sql;
  params.push(userId);
  const p = params.length;
  return sql + ` AND (
    group_id IS NULL
    OR imported_by = $${p}
    OR EXISTS (
      SELECT 1 FROM user_group_roles ugr
      WHERE ugr.user_id = $${p}
        AND ugr.group_id = prospect_companies.group_id
        AND ugr.access_level = 'full'
    )
  )`;
}

// ── Helper: budowanie WHERE z filtrów ──────────────────────────────
// tenant_id jest zawsze pierwszym parametrem ($1) — pozwala bezpiecznie
// odwoływać się do niego w podzapytaniach (has_lead, lead_id, itd.).

function buildFilters(q, tenantId) {
  const where = ['prospect_companies.tenant_id = $1'];
  const params = [tenantId];

  if (q.status) {
    params.push(q.status);
    where.push(`enrichment_status = $${params.length}`);
  } else if (q.show_archived !== 'true') {
    where.push(`enrichment_status != 'archived'`);
  }
  if (q.imported_from) {
    params.push(q.imported_from);
    where.push(`imported_at >= $${params.length}`);
  }
  if (q.imported_to) {
    params.push(q.imported_to);
    where.push(`imported_at <= $${params.length}::date + interval '1 day'`);
  }
  if (q.enriched_from) {
    params.push(q.enriched_from);
    where.push(`enriched_at >= $${params.length}`);
  }
  if (q.enriched_to) {
    params.push(q.enriched_to);
    where.push(`enriched_at <= $${params.length}::date + interval '1 day'`);
  }
  if (q.score_min !== undefined && q.score_min !== '') {
    params.push(parseInt(q.score_min));
    where.push(`icp_score >= $${params.length}`);
  }
  if (q.score_max !== undefined && q.score_max !== '') {
    params.push(parseInt(q.score_max));
    where.push(`icp_score <= $${params.length}`);
  }
  if (q.search) {
    params.push(`%${q.search}%`);
    where.push(`(company_name ILIKE $${params.length} OR nip ILIKE $${params.length} OR source_database ILIKE $${params.length})`);
  }

  return { where, params };
}

// ── Helper: wykrywanie klucza kolumny po znormalizowanej nazwie ────

// Usuwa polskie znaki diakrytyczne z nagłówka CSV przed porównaniem z listą
// kandydatów (poprawka 21.09 — case "Wielkość"/"Branża": findColumnKey() nie
// usuwał diakrytyki wcale, więc np. "wielkość" nigdy nie dopasowywało się do
// kandydata "wielkosc" — sizeKey wychodził zawsze null, company_size nigdy się
// nie zapisywał mimo poprawnie wypełnionej kolumny w pliku źródłowym).
// Unicode NFD + usunięcie combining marks załatwia większość liter (ą/ć/ę/ń/
// ó/ś/ź/ż dekomponują się na literę bazową + znak diakrytyczny), ale polskie
// "ł"/"Ł" NIE dekomponują się w NFD (to odrębne punkty kodowe Unicode, nie
// litera+znak) — stąd jawna podmiana przed normalizacją.
function deaccentHeader(str) {
  return String(str)
    .replace(/[łŁ]/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function findColumnKey(rowKeys, candidates) {
  for (const c of candidates) {
    const normCandidate = deaccentHeader(c).toLowerCase().replace(/[\s_.-]/g, '');
    const found = rowKeys.find(k => deaccentHeader(k).toLowerCase().trim().replace(/[\s_.-]/g, '') === normCandidate);
    if (found) return found;
  }
  return null;
}

// Bezpieczna konwersja na integer — zwraca null jeśli niemożliwe
function safeInt(val) {
  if (val === null || val === undefined || val === '') return null;
  const s = String(val).replace(/[\s,]/g, '').replace(/[^0-9-]/g, '');
  const n = parseInt(s, 10);
  return isNaN(n) ? null : n;
}

// Bezpieczna konwersja roku (1800–2099)
function safeYear(val) {
  const n = safeInt(val);
  return (n != null && n >= 1800 && n <= 2099) ? n : null;
}

// ── POST /import ───────────────────────────────────────────────────

router.post('/import', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Brak pliku' });

    // Autodetekcja encodingu: UTF-8 (z BOM lub bez) → Windows-1250 (polskie CSV z Excela)
    // TextDecoder z fatal:true rzuca wyjątek przy niepoprawnych bajtach UTF-8,
    // co jest pewniejszym testem niż szukanie znaku zastępczego '?'.
    let csvText;
    let detectedEncoding = 'utf-8';
    try {
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(req.file.buffer);
      csvText = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw; // usuń BOM jeśli jest
    } catch {
      // Nie jest poprawnym UTF-8 — próba Windows-1250 (polskie CSV z Excela)
      detectedEncoding = 'windows-1250';
      const buf = req.file.buffer;
      // Usuń UTF-8 BOM (EF BB BF) jeśli plik ma BOM ale treść w CP1250
      const hasBom = buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      csvText = new TextDecoder('windows-1250').decode(hasBom ? buf.subarray(3) : buf);
    }

    // Autodetekcja separatora
    const firstLine = csvText.split('\n')[0] || '';
    const delimiter = (firstLine.split(';').length > firstLine.split(',').length) ? ';' : ',';

    let records;
    try {
      records = parse(csvText, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        bom: true,
        relax_column_count: true,
        delimiter,
      });
    } catch (e) {
      return res.status(400).json({ error: `Błąd parsowania CSV: ${e.message}` });
    }

    if (!records.length) {
      return res.status(400).json({ error: 'Plik CSV jest pusty lub nie zawiera wierszy danych.' });
    }

    // Pobierz pierwszą grupę importera z dostępem 'full'
    const { rows: groupRows } = await db.query(
      `SELECT group_id FROM user_group_roles
       WHERE user_id = $1 AND access_level = 'full'
       ORDER BY group_id LIMIT 1`,
      [req.user.id]
    );
    const importerGroupId = groupRows[0]?.group_id || null;

    // Wykryj klucze kolumn (case-insensitive, ignoruje -, _, spacje)
    const rowKeys    = Object.keys(records[0]);
    const sampleKeys = rowKeys.map(k => k.toLowerCase().trim());

    const nipKey      = findColumnKey(rowKeys, ['nip', 'nipfirmy', 'taxid']);
    // Szukaj BAZA po nazwie; fallback: pierwsza kolumna z pustym nagłówkiem (CSV bez nazwy kolumny)
    const bazaKey     = findColumnKey(rowKeys, ['baza', 'database', 'bazadanych', 'sourcedatabase', 'source', 'zrodlo'])
                        ?? (rowKeys[0] === '' ? '' : null);
    const regonKey    = findColumnKey(rowKeys, ['regon', 'regonfirmy']);
    const nameKey     = findColumnKey(rowKeys, ['companyname', 'nazwa', 'name', 'firma', 'nazwafirmy', 'nazwajednostki']);
    const krsKey   = findColumnKey(rowKeys, ['krs', 'krsnumber', 'numerkrs', 'krsnumer', 'nrkrs', 'krsno']);
    const wwwKey   = findColumnKey(rowKeys, ['www', 'website', 'strona', 'stranawww', 'url', 'webpage', 'stronainternetowa', 'adreswww']);

    const employmentKey  = findColumnKey(rowKeys, ['zatrudnienie', 'employment', 'pracownicy', 'employees', 'liczbapracownikow', 'liczbazatrudnionych']);
    const revenueKey     = findColumnKey(rowKeys, ['obrot', 'obroty', 'przychod', 'revenue', 'turnover', 'przychodyroczne']);
    const yearKey        = findColumnKey(rowKeys, ['rok', 'year', 'rokzalozenia', 'founded', 'rokpowstania', 'rokzaloz']);
    const sizeKey        = findColumnKey(rowKeys, ['wielkosc', 'size', 'rozmiar', 'kategoriarozmiaru', 'wielkoscfirmy']);
    const industryKey    = findColumnKey(rowKeys, ['branza', 'industry', 'sektor', 'sector', 'branżafirmy']);
    const profileKey     = findColumnKey(rowKeys, ['profil', 'profile', 'profildzialalnosci', 'opis', 'description']);
    const dmNameKey      = findColumnKey(rowKeys, ['osobadecyzyjna', 'decisionmaker', 'kontakt', 'contactperson', 'osobakontaktowa']);
    const dmTitleKey     = findColumnKey(rowKeys, ['stanowisko', 'position', 'title', 'rola', 'jobposition']);
    const dmDeptKey      = findColumnKey(rowKeys, ['komorka', 'department', 'dzial', 'jednostka', 'oddzial']);
    const phoneKey       = findColumnKey(rowKeys, ['telefon', 'phone', 'tel', 'mobile', 'numertelefonu', 'komorkowy']);
    const emailKey       = findColumnKey(rowKeys, ['email', 'mail', 'adresemail', 'emailkontaktowy']);
    const cityKey        = findColumnKey(rowKeys, ['miasto', 'city', 'miejscowosc']);
    const voivodeshipKey = findColumnKey(rowKeys, ['wojewodztwo', 'voivodeship', 'region', 'woj']);
    const pkdIdKey       = findColumnKey(rowKeys, ['pkdid', 'pkd', 'pkdcode', 'kodpkd']);
    const pkdDescKey     = findColumnKey(rowKeys, ['pkdopis', 'pkddescription', 'opisdzialalnosci', 'pkdopis']);
    const facebookKey    = findColumnKey(rowKeys, ['facebook', 'fb', 'facebookurl', 'fburl', 'facebooklink', 'facebook_url']);
    const linkedinKey    = findColumnKey(rowKeys, ['linkedin', 'li', 'lnkd', 'linkedinurl', 'linkedinfirma', 'linkedincompany', 'linkedin_url', 'linkedinpage']);
    const linkedinInKey  = findColumnKey(rowKeys, ['linkedin_in', 'linkedinkontakt', 'linkedinpersonal', 'linkedin_kontakt', 'linkedin_os']);
    const fbPersonalKey  = findColumnKey(rowKeys, ['facebook_kontakt', 'facebook_in', 'facebookpersonal', 'facebook_os', 'fbkontakt']);

    // Zestaw już obsłużonych kluczy — przy skanowaniu URL pomijamy te kolumny
    const handledKeys = new Set([
      bazaKey, nipKey, regonKey, nameKey, krsKey, wwwKey, facebookKey,
      linkedinKey, linkedinInKey, fbPersonalKey,
      employmentKey, revenueKey, yearKey, sizeKey, industryKey, profileKey,
      dmNameKey, dmTitleKey, dmDeptKey, phoneKey, emailKey, cityKey,
      voivodeshipKey, pkdIdKey, pkdDescKey,
    ].filter(Boolean));

    if (!nipKey) {
      return res.status(400).json({
        error: `Brak kolumny "nip" w pliku CSV. Znalezione kolumny: ${sampleKeys.join(', ')}`,
      });
    }
    if (!bazaKey) {
      return res.status(400).json({
        error: `Brak wymaganej kolumny "BAZA" w pliku CSV. Znalezione kolumny: ${sampleKeys.join(', ')}`,
      });
    }
    // Walidacja: każdy wiersz musi mieć wartość BAZA
    const missingBaza = records
      .map((row, i) => ({ row, i }))
      .filter(({ row }) => !String(row[bazaKey] || '').trim())
      .map(({ i }) => i + 2); // +2 bo nagłówek = wiersz 1, dane od wiersza 2
    if (missingBaza.length > 0) {
      return res.status(400).json({
        error: `Kolumna BAZA musi mieć wartość w każdym wierszu. Brakuje wartości w wierszach: ${missingBaza.slice(0, 10).join(', ')}${missingBaza.length > 10 ? ` i ${missingBaza.length - 10} kolejnych` : ''}.`,
      });
    }

    const getStr = (row, key) => key ? (row[key] || '').trim() || null : null;

    let added = 0, skipped = 0;
    const errorDetails = [];
    const inCrm = [];

    // One lookup for the whole file instead of one per row: a 1000-row import ran
    // 1000 unindexed REGEXP_REPLACE scans over leads and partners inside the request.
    const fileNips = [...new Set(records
      .map(row => String(row[nipKey] || '').replace(/\D/g, ''))
      .filter(nip => nip.length === 10))];
    const { rows: crmRows } = await db.query(
      `SELECT 'lead' AS src, id::text AS id, company AS name, REGEXP_REPLACE(nip, '[^0-9]', '', 'g') AS nip
         FROM crm_leads
        WHERE tenant_id = $2 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = ANY($1)
       UNION ALL
       SELECT 'partner' AS src, id::text AS id, company AS name, REGEXP_REPLACE(nip, '[^0-9]', '', 'g') AS nip
         FROM crm_partners
        WHERE tenant_id = $2 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = ANY($1)`,
      [fileNips, req.user.tenant_id]
    );
    // A lead wins over a partner for the same NIP, as the per-row query did (leads first).
    const crmRecordByNip = new Map();
    for (const crmRow of crmRows) if (!crmRecordByNip.has(crmRow.nip)) crmRecordByNip.set(crmRow.nip, crmRow);

    for (let i = 0; i < records.length; i++) {
      const row = records[i];
      const rawNip = String(row[nipKey] || '').replace(/\D/g, '');

      if (!rawNip) { errorDetails.push(`Wiersz ${i + 2}: pusta wartość NIP`); continue; }
      if (rawNip.length !== 10) {
        errorDetails.push(`Wiersz ${i + 2}: NIP "${rawNip}" ma ${rawNip.length} cyfr (wymagane 10)`);
        continue;
      }

      // A firm that is already a Lead or a Partner of this tenant is handled by sales — enriching
      // it again is pointless, so the row is skipped and listed in the response.
      const crmRecord = crmRecordByNip.get(rawNip);
      if (crmRecord) {
        inCrm.push({ row: i + 2, nip: rawNip, existsAs: crmRecord.src, existingId: crmRecord.id, existingName: crmRecord.name });
        continue;
      }

      const sourceDatabase = String(row[bazaKey] || '').trim() || null;
      const regon          = regonKey ? String(row[regonKey] || '').replace(/\D/g, '') || null : null;
      const name           = getStr(row, nameKey);
      const krsNumber = krsKey
        ? String(row[krsKey] || '').replace(/\D/g, '').padStart(10, '0').replace(/^0+$/, '') || null
        : null;

      // Strona WWW — pełna normalizacja (literówki w protokole, brak prefiksu, spacje)
      const websiteUrl = normalizeWebsiteUrl(getStr(row, wwwKey));

      // Facebook URL — normalizuj protokół
      let facebookUrl = facebookKey ? getStr(row, facebookKey) : null;
      if (facebookUrl && !/^https?:\/\//i.test(facebookUrl)) {
        facebookUrl = `https://${facebookUrl}`;
      }

      // LinkedIn URL (firmowy) — z dedykowanej kolumny lub z nazwy kolumny
      let linkedinUrl = linkedinKey ? getStr(row, linkedinKey) : null;
      if (linkedinUrl && !/^https?:\/\//i.test(linkedinUrl)) linkedinUrl = `https://${linkedinUrl}`;

      // Osobiste linki kontaktu
      let dmLinkedin = linkedinInKey ? getStr(row, linkedinInKey) : null;
      if (dmLinkedin && !/^https?:\/\//i.test(dmLinkedin)) dmLinkedin = `https://${dmLinkedin}`;
      let dmFacebook = fbPersonalKey ? getStr(row, fbPersonalKey) : null;
      if (dmFacebook && !/^https?:\/\//i.test(dmFacebook)) dmFacebook = `https://${dmFacebook}`;

      // Skanuj pozostałe kolumny — szukaj URL-i LinkedIn nieobsłużonych przez nazwy kolumn
      for (const colKey of Object.keys(row)) {
        if (handledKeys.has(colKey)) continue;
        const v = String(row[colKey] || '').trim();
        if (!v || v.length < 10) continue;
        const withProto = /^https?:\/\//i.test(v) ? v : `https://${v}`;
        try {
          const parsed = new URL(withProto);
          const host = parsed.hostname.replace(/^www\./, '');
          if (host === 'linkedin.com' || host === 'lnkd.in') {
            const path = parsed.pathname;
            if ((path.startsWith('/company/') || path.startsWith('/school/') || path.startsWith('/showcase/')) && !linkedinUrl) {
              linkedinUrl = withProto;
            } else if (path.startsWith('/in/') && !dmLinkedin) {
              dmLinkedin = withProto;
            } else if (!linkedinUrl) {
              linkedinUrl = withProto; // fallback — nieznana ścieżka LI traktuj jako firmowy
            }
          } else if ((host === 'facebook.com' || host === 'fb.com') && !facebookUrl) {
            facebookUrl = withProto;
          }
        } catch { /* pomiń nieprawidłowe URL */ }
      }

      const employmentCount = safeInt(getStr(row, employmentKey));
      // Surowy tekst zatrudnienia (np. '10-19 osób', '250+') zachowujemy w
      // employment_range — employment_count to tylko dolna granica takiego
      // przedziału i sam nie odróżnia dokładnej liczby od zakresu, a od tego
      // zależy bramka company_size (zakres przecinający próg 15 => unknown).
      const employmentRaw   = getStr(row, employmentKey);
      const employmentRange = employmentRaw ? employmentRaw.slice(0, 20) : null;
      // Revenue: może być z separatorami tysięcy (spacje lub kropki)
      const revenueRaw = getStr(row, revenueKey);
      // A range ("5 do 15") keeps its lower bound; gluing the digits gave 515.
      const annualRevenue = revenueRaw
        ? safeInt(revenueRaw.replace(/[\s.]/g, '').replace(',', '.').match(/\d+/)?.[0])
        : null;
      const foundingYear   = safeYear(getStr(row, yearKey));
      const companySize    = getStr(row, sizeKey);
      const industry       = getStr(row, industryKey);
      const companyProfile = getStr(row, profileKey);
      const dmName         = getStr(row, dmNameKey);
      const dmTitle        = getStr(row, dmTitleKey);
      // "Komórka" means an organisational unit in some source files and a mobile
      // number in others (workend files: "48602350630"). A value that is a phone
      // number goes to the phone field — the decision maker's mobile is worth more
      // than the company switchboard from "Telefon" — instead of the department.
      const dmDeptRaw      = getStr(row, dmDeptKey);
      const isDeptAPhoneNumber = !!dmDeptRaw && /^[\d\s+()./-]{7,}$/.test(dmDeptRaw);
      const dmDept         = isDeptAPhoneNumber ? null : dmDeptRaw;
      // Several numbers in one cell: the first is the decision maker's, the rest
      // become separate contacts (kept by enrichment thanks to source 'import').
      const [dmPhone = null, ...extraPhones] =
        splitPhoneNumbers((isDeptAPhoneNumber ? dmDeptRaw : null) || getStr(row, phoneKey));
      const importedContacts = phoneContactsToAdd([{ phone: dmPhone }], extraPhones, 'import', { name: dmName, title: dmTitle });
      const dmEmail        = getStr(row, emailKey);
      const city           = getStr(row, cityKey);
      const voivodeship    = getStr(row, voivodeshipKey);
      const pkdId          = getStr(row, pkdIdKey);
      const pkdDescription = getStr(row, pkdDescKey);

      try {
        const result = await db.query(
          `INSERT INTO prospect_companies (
             tenant_id, nip, regon, company_name, krs_number, website_url, website_source,
             employment_count, employment_range, annual_revenue, founding_year, company_size,
             industry, company_profile,
             decision_maker_name, decision_maker_title, decision_maker_dept,
             decision_maker_phone, decision_maker_email,
             city, voivodeship, pkd_id, pkd_description,
             source_database, facebook_url,
             linkedin_url, decision_maker_linkedin, decision_maker_facebook,
             group_id, imported_by, key_contacts
           )
           VALUES ($1,$2,$3,$4,$5,$6,$29,$7,$30,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$31::jsonb)
           ON CONFLICT (tenant_id, nip) DO UPDATE SET
             regon                = COALESCE(EXCLUDED.regon,         prospect_companies.regon),
             company_name         = COALESCE(EXCLUDED.company_name,  prospect_companies.company_name),
             krs_number           = COALESCE(EXCLUDED.krs_number,    prospect_companies.krs_number),
             -- An address corrected by hand survives a re-import of the same
             -- file: the file still carries the wrong address that was fixed.
             website_url          = CASE
               WHEN EXCLUDED.website_url IS NOT NULL
                AND prospect_companies.website_source IS DISTINCT FROM 'manual_correction'
               THEN EXCLUDED.website_url
               ELSE prospect_companies.website_url
             END,
             -- website_source: tylko gdy import faktycznie NIESIE nowy URL i
             -- rekord dotąd go nie miał — nie nadpisuj pochodzenia istniejącego
             -- URL-a (mógł być ustalony przez resolver/ręczną korektę po
             -- pierwszym imporcie — patrz migracja 0269, decyzja 20.08).
             website_source       = CASE
               WHEN EXCLUDED.website_url IS NOT NULL AND prospect_companies.website_url IS NULL
               THEN EXCLUDED.website_source
               ELSE prospect_companies.website_source
             END,
             employment_count     = COALESCE(EXCLUDED.employment_count,    prospect_companies.employment_count),
             employment_range     = COALESCE(EXCLUDED.employment_range,    prospect_companies.employment_range),
             annual_revenue       = COALESCE(EXCLUDED.annual_revenue,      prospect_companies.annual_revenue),
             founding_year        = COALESCE(EXCLUDED.founding_year,       prospect_companies.founding_year),
             company_size         = COALESCE(EXCLUDED.company_size,        prospect_companies.company_size),
             industry             = COALESCE(EXCLUDED.industry,            prospect_companies.industry),
             company_profile      = COALESCE(EXCLUDED.company_profile,     prospect_companies.company_profile),
             decision_maker_name  = COALESCE(EXCLUDED.decision_maker_name,  prospect_companies.decision_maker_name),
             decision_maker_title = COALESCE(EXCLUDED.decision_maker_title, prospect_companies.decision_maker_title),
             decision_maker_dept  = COALESCE(EXCLUDED.decision_maker_dept,  prospect_companies.decision_maker_dept),
             decision_maker_phone = COALESCE(EXCLUDED.decision_maker_phone, prospect_companies.decision_maker_phone),
             decision_maker_email = COALESCE(EXCLUDED.decision_maker_email, prospect_companies.decision_maker_email),
             city                 = COALESCE(EXCLUDED.city,            prospect_companies.city),
             voivodeship          = COALESCE(EXCLUDED.voivodeship,     prospect_companies.voivodeship),
             pkd_id               = COALESCE(EXCLUDED.pkd_id,          prospect_companies.pkd_id),
             pkd_description      = COALESCE(EXCLUDED.pkd_description, prospect_companies.pkd_description),
             source_database           = EXCLUDED.source_database,
             facebook_url              = COALESCE(EXCLUDED.facebook_url,              prospect_companies.facebook_url),
             linkedin_url              = COALESCE(EXCLUDED.linkedin_url,              prospect_companies.linkedin_url),
             decision_maker_linkedin   = COALESCE(EXCLUDED.decision_maker_linkedin,   prospect_companies.decision_maker_linkedin),
             decision_maker_facebook   = COALESCE(EXCLUDED.decision_maker_facebook,   prospect_companies.decision_maker_facebook),
             group_id             = COALESCE(prospect_companies.group_id,    EXCLUDED.group_id),
             imported_by          = COALESCE(prospect_companies.imported_by, EXCLUDED.imported_by),
             -- Re-import: numbers from the file join the existing list, without repeats.
             key_contacts         = CASE
               WHEN EXCLUDED.key_contacts IS NULL THEN prospect_companies.key_contacts
               WHEN jsonb_typeof(prospect_companies.key_contacts) = 'array' THEN
                 prospect_companies.key_contacts || COALESCE((
                   SELECT jsonb_agg(added.contact)
                     FROM jsonb_array_elements(EXCLUDED.key_contacts) AS added(contact)
                    WHERE NOT EXISTS (
                      SELECT 1 FROM jsonb_array_elements(prospect_companies.key_contacts) AS known(contact)
                       WHERE regexp_replace(COALESCE(known.contact->>'phone', ''), '\\D', '', 'g')
                           = regexp_replace(added.contact->>'phone', '\\D', '', 'g'))
                      AND regexp_replace(COALESCE(prospect_companies.decision_maker_phone, ''), '\\D', '', 'g')
                          <> regexp_replace(added.contact->>'phone', '\\D', '', 'g')
                 ), '[]'::jsonb)
               ELSE EXCLUDED.key_contacts
             END,
             enrichment_status    = CASE
               WHEN EXCLUDED.website_url IS NOT NULL
                AND (prospect_companies.website_url IS NULL
                     OR prospect_companies.enrichment_status = 'no_website')
               THEN 'pending'
               WHEN EXCLUDED.krs_number IS NOT NULL
                AND prospect_companies.krs_number IS NULL
               THEN 'pending'
               ELSE prospect_companies.enrichment_status
             END
           RETURNING (xmax = 0) AS inserted`,
          [
            req.user.tenant_id, rawNip, regon, name, krsNumber, websiteUrl,
            employmentCount, annualRevenue, foundingYear, companySize,
            industry, companyProfile,
            dmName, dmTitle, dmDept, dmPhone, dmEmail,
            city, voivodeship, pkdId, pkdDescription,
            sourceDatabase, facebookUrl,
            linkedinUrl, dmLinkedin, dmFacebook,
            importerGroupId, req.user.id,
            websiteUrl ? 'csv_import' : null,
            employmentRange,
            importedContacts.length ? JSON.stringify(importedContacts) : null,
          ]
        );
        if (result.rows[0]?.inserted) added++;
        else skipped++;
      } catch (e) {
        logger.warn('[Prospects] Import row error', { nip: rawNip, error: e.message });
        errorDetails.push(`Wiersz ${i + 2} (NIP ${rawNip}): ${e.message}`);
      }
    }

    res.json({
      added,
      skipped,
      errors: errorDetails.length,
      total: records.length,
      detected_encoding: detectedEncoding,
      detected_columns: sampleKeys,
      krs_column_detected: krsKey || null,
      www_column_detected: wwwKey || null,
      error_details: errorDetails.slice(0, 10),
      linkedin_column_detected: linkedinKey || null,
      facebook_column_detected: facebookKey || null,
      skipped_in_crm: inCrm.length,
      in_crm: inCrm.slice(0, 20),
    });
  } catch (err) { next(err); }
});

// ── GET / — lista z filtrami ────────────────────────────────────────

router.get('/',
  [
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
    query('status').optional().isString(),
    query('imported_from').optional().isDate(),
    query('imported_to').optional().isDate(),
    query('enriched_from').optional().isDate(),
    query('enriched_to').optional().isDate(),
    query('score_min').optional().isInt({ min: 0, max: 100 }),
    query('score_max').optional().isInt({ min: 0, max: 100 }),
    query('search').optional().isString().isLength({ max: 100 }),
    query('sort').optional().isIn(['imported_at', 'enriched_at', 'icp_score', 'company_name']),
    query('dir').optional().isIn(['asc', 'desc']),
  ],
  validate,
  async (req, res, next) => {
    try {
      const page  = req.query.page  || 1;
      const limit = req.query.limit || 50;
      const sort  = req.query.sort  || 'imported_at';
      const dir   = req.query.dir   || 'desc';
      const offset = (page - 1) * limit;

      const { where, params } = buildFilters(req.query, req.user.tenant_id);
      addGroupAccess(where, params, req.user.id, req.user.is_admin);
      const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';

      // Grand total: non-archived, group-access-aware, no user filters
      const gtWhere = [`tenant_id = $1`, `enrichment_status != 'archived'`];
      const gtParams = [req.user.tenant_id];
      addGroupAccess(gtWhere, gtParams, req.user.id, req.user.is_admin);

      params.push(limit, offset);
      const [dataResult, grandTotalResult] = await Promise.all([
        db.query(
          `SELECT
             id, nip, regon, company_name, imported_at,
             krs_number, legal_form, branches_count, branches_scope,
             website_url, employment_range,
             employment_count, annual_revenue, founding_year, company_size,
             industry, company_profile,
             decision_maker_name, decision_maker_title, decision_maker_dept,
             decision_maker_phone, decision_maker_email,
             city, voivodeship, pkd_id, pkd_description,
             source_database, facebook_url,
             linkedin_url, linkedin_status, pracuj_url, pracuj_status, decision_maker_linkedin, decision_maker_facebook,
             fb_about, fb_category, fb_fan_count,
             website_status,
             icp_score, icp_signals, icp_gates, icp_gate_status,
             icp_bonus_signals, icp_downgrade_flags, ai_summary, key_contacts,
             enriched_at, enrichment_status, enrichment_error, enrichment_log,
             note, note_author, note_updated_at,
             crm_lead_id,
             (prospect_companies.nip IS NOT NULL AND EXISTS(SELECT 1 FROM crm_leads WHERE tenant_id = $1 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = REGEXP_REPLACE(prospect_companies.nip, '[^0-9]', '', 'g') AND nip IS NOT NULL)) AS has_lead,
             (SELECT id FROM crm_leads WHERE tenant_id = $1 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = REGEXP_REPLACE(prospect_companies.nip, '[^0-9]', '', 'g') AND nip IS NOT NULL LIMIT 1) AS lead_id,
             (prospect_companies.nip IS NOT NULL AND EXISTS(SELECT 1 FROM crm_partners WHERE tenant_id = $1 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = REGEXP_REPLACE(prospect_companies.nip, '[^0-9]', '', 'g') AND nip IS NOT NULL)) AS has_partner,
             (SELECT id::text FROM crm_partners WHERE tenant_id = $1 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = REGEXP_REPLACE(prospect_companies.nip, '[^0-9]', '', 'g') AND nip IS NOT NULL LIMIT 1) AS partner_nav_id,
             COUNT(*) OVER ()::int AS total_count
           FROM prospect_companies
           ${whereSQL}
           ORDER BY ${sort} ${dir} NULLS LAST
           LIMIT $${params.length - 1} OFFSET $${params.length}`,
          params
        ),
        db.query(
          `SELECT COUNT(*) FROM prospect_companies WHERE ${gtWhere.join(' AND ')}`,
          gtParams
        ),
      ]);

      const total = dataResult.rows[0]?.total_count || 0;
      const grand_total = parseInt(grandTotalResult.rows[0]?.count || '0');
      res.json({
        // eslint-disable-next-line no-unused-vars -- destructure-to-discard, total_count is intentionally excluded from rest
        rows: dataResult.rows.map(r => { const { total_count, ...rest } = r; return rest; }),
        total,
        grand_total,
        page,
        limit,
        pages: Math.ceil(total / limit),
      });
    } catch (err) { next(err); }
  }
);

// ── GET /export — CSV export ────────────────────────────────────────

router.get('/export', async (req, res, next) => {
  try {
    const { where, params } = buildFilters(req.query, req.user.tenant_id);
    addGroupAccess(where, params, req.user.id, req.user.is_admin);
    const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const { rows } = await db.query(
      `SELECT
         nip, regon, company_name, source_database, imported_at,
         krs_number, legal_form, registered_address, registration_date,
         branches_count, branches_scope, website_url,
         employment_range,
         icp_score, icp_gate_status, ai_summary,
         enriched_at, enrichment_status, crm_lead_id
       FROM prospect_companies
       ${whereSQL}
       ORDER BY icp_score DESC NULLS LAST, company_name ASC`,
      params
    );

    const headers = [
      'NIP', 'REGON', 'Nazwa firmy', 'Baza źródłowa', 'Data importu',
      'KRS', 'Forma prawna', 'Adres', 'Data rejestracji',
      'Liczba oddziałów', 'Zasięg oddziałów', 'Strona WWW', 'Facebook URL',
      'FB Kategoria', 'FB Obserwujący', 'FB Opis',
      'Zatrudnienie',
      'Score ICP (0-100)', 'Kwalifikacja', 'Podsumowanie AI',
      'Data enrichmentu', 'Status', 'Lead CRM',
    ];

    const esc = v => {
      if (v === null || v === undefined) return '';
      const s = String(v).replace(/"/g, '""');
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s}"` : s;
    };

    const csvLines = [
      headers.join(','),
      ...rows.map(r => [
        esc(r.nip), esc(r.regon), esc(r.company_name), esc(r.source_database),
        esc(r.imported_at?.toISOString().split('T')[0]),
        esc(r.krs_number), esc(r.legal_form), esc(r.registered_address),
        esc(r.registration_date?.toISOString?.()?.split('T')[0]),
        esc(r.branches_count), esc(r.branches_scope), esc(r.website_url),
        esc(r.facebook_url), esc(r.fb_category), esc(r.fb_fan_count), esc(r.fb_about),
        esc(r.employment_range),
        esc(r.icp_score), esc(r.icp_gate_status),
        esc(r.ai_summary),
        esc(r.enriched_at?.toISOString().split('T')[0]),
        esc(r.enrichment_status), esc(r.crm_lead_id || ''),
      ].join(',')),
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="prospekty_${new Date().toISOString().split('T')[0]}.csv"`);
    res.send('﻿' + csvLines.join('\n')); // BOM dla Excel
  } catch (err) { next(err); }
});

// ── PATCH /:id/status — zmiana statusu (hold / archived / pending) ─

// ── PATCH /:id/note ────────────────────────────────────────────────

router.patch('/:id/note', async (req, res, next) => {
  try {
    const id   = parseInt(req.params.id);
    const note = typeof req.body.note === 'string' ? req.body.note.slice(0, 500) : null;
    const u    = req.user;
    const author = u.display_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email;

    // params order: $1=id, $2=note, $3=author — then singleRecordAccessSQL appends userId as $4 (non-admin)
    const noteParams = [id, note || null, note ? author : null];
    const accessClause = singleRecordAccessSQL(noteParams, u.id, u.is_admin, u.tenant_id);
    const { rows } = await db.query(
      `UPDATE prospect_companies
       SET note = $2, note_author = $3, note_updated_at = NOW(), updated_at = NOW()
       WHERE id = $1 ${accessClause}
       RETURNING id, note, note_author, note_updated_at`,
      noteParams
    );
    if (!rows.length) return res.status(404).json({ error: 'Rekord nie znaleziony' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

router.patch('/:id/status',
  [
    param('id').isInt({ min: 1 }).toInt(),
    body('status').isIn(['hold', 'archived', 'pending']),
  ],
  validate,
  async (req, res, next) => {
    try {
      const statusParams = [req.params.id, req.body.status];
      const accessClause = singleRecordAccessSQL(statusParams, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `UPDATE prospect_companies
         SET enrichment_status = $2, updated_at = NOW()
         WHERE id = $1 ${accessClause}
         RETURNING id, enrichment_status`,
        statusParams
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospekt nie znaleziony' });
      res.json(rows[0]);
    } catch (err) { next(err); }
  }
);

// ── PATCH /:id/score — ręczne nadpisanie icp_score (bez przeliczania enrichmentu) ─

router.patch('/:id/score',
  [
    param('id').isInt({ min: 1 }).toInt(),
    body('icp_score').isInt({ min: 0, max: 100 }).toInt(),
  ],
  validate,
  async (req, res, next) => {
    try {
      const params = [req.params.id, req.body.icp_score];
      const accessClause = singleRecordAccessSQL(params, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `UPDATE prospect_companies SET icp_score = $2, updated_at = NOW()
          WHERE id = $1 ${accessClause}
          RETURNING id, icp_score`,
        params
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospect not found' });
      res.json(rows[0]);
    } catch (err) { next(err); }
  }
);

// ── PATCH /:id/contact — edycja imienia/telefonu/e-maila osoby decyzyjnej ─
// Zmienia też wpis z rolą decision_maker w key_contacts, żeby oba miejsca
// pokazywały tę samą osobę.

router.patch('/:id/contact',
  [
    param('id').isInt({ min: 1 }).toInt(),
    body('decision_maker_name').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_TEXT_MAX_LENGTH }),
    body('decision_maker_phone').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_PHONE_MAX_LENGTH }),
    body('decision_maker_email').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_TEXT_MAX_LENGTH }),
  ],
  validate,
  async (req, res, next) => {
    try {
      const params = [req.params.id];
      const sets = [];
      const keyContactPatch = {};
      // "nr1, nr2" w telefonie osoby decyzyjnej: pierwszy numer zostaje w polu,
      // kolejne dopisujemy niżej jako osobne kontakty.
      const [firstPhone = null, ...extraPhones] = splitPhoneNumbers(req.body.decision_maker_phone);
      for (const { column, contactKey } of DECISION_MAKER_EDITABLE_FIELDS) {
        if (req.body[column] === undefined) continue;
        const value = column === 'decision_maker_phone' ? firstPhone : (req.body[column] || null);
        params.push(value);
        sets.push(`${column} = $${params.length}`);
        keyContactPatch[contactKey] = value;
      }
      if (!sets.length) return res.status(400).json({ error: 'No contact fields to update' });

      params.push(JSON.stringify(keyContactPatch), DECISION_MAKER_ROLE);
      const patchParam = params.length - 1;
      const roleParam = params.length;
      const accessClause = singleRecordAccessSQL(params, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `UPDATE prospect_companies
            SET ${sets.join(', ')},
                key_contacts = CASE
                  WHEN jsonb_typeof(key_contacts) = 'array' THEN (
                    SELECT COALESCE(jsonb_agg(
                             CASE WHEN contact->>'role' = $${roleParam} THEN contact || $${patchParam}::jsonb ELSE contact END
                             ORDER BY position), '[]'::jsonb)
                      FROM jsonb_array_elements(key_contacts) WITH ORDINALITY AS item(contact, position))
                  ELSE key_contacts
                END,
                updated_at = NOW()
          WHERE id = $1 ${accessClause}
          RETURNING id, decision_maker_name, decision_maker_title, decision_maker_phone, decision_maker_email, key_contacts`,
        params
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospect not found' });

      const prospect = rows[0];
      if (extraPhones.length) {
        const existing = Array.isArray(prospect.key_contacts) ? prospect.key_contacts : [];
        // The decision maker's own number counts as known even when key_contacts lacks them.
        const added = phoneContactsToAdd(
          [{ phone: prospect.decision_maker_phone }, ...existing], extraPhones, 'manual',
          { name: prospect.decision_maker_name, title: prospect.decision_maker_title });
        if (added.length) {
          // Right below the decision maker when they are on the list.
          const dmIndex = existing.findIndex(c => c?.role === DECISION_MAKER_ROLE);
          const keyContacts = dmIndex < 0
            ? [...existing, ...added]
            : [...existing.slice(0, dmIndex + 1), ...added, ...existing.slice(dmIndex + 1)];
          const { rows: [updated] } = await db.query(
            `UPDATE prospect_companies SET key_contacts = $2::jsonb, updated_at = NOW()
              WHERE id = $1 AND tenant_id = $3
              RETURNING key_contacts`,
            [prospect.id, JSON.stringify(keyContacts), req.user.tenant_id]
          );
          prospect.key_contacts = updated.key_contacts;
        }
      }
      res.json(prospect);
    } catch (err) { next(err); }
  }
);

// ── PATCH /:id/key-contacts — zapis całej listy kontaktów jednym żądaniem ─
// Dodawanie/usuwanie/wybór osoby decyzyjnej dzieje się na froncie; tu przychodzi
// docelowa tablica. Osoba decyzyjna trafia też do decision_maker_* (z niej
// konwersja na lead bierze główny kontakt).

router.patch('/:id/key-contacts',
  [
    param('id').isInt({ min: 1 }).toInt(),
    body('contacts').isArray({ max: MAX_KEY_CONTACTS }),
    body('contacts.*').isObject(),
    body('contacts.*.name').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_TEXT_MAX_LENGTH }),
    body('contacts.*.title').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_TEXT_MAX_LENGTH }),
    body('contacts.*.email').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_TEXT_MAX_LENGTH }),
    body('contacts.*.phone').optional({ nullable: true }).isString().trim().isLength({ max: CONTACT_PHONE_MAX_LENGTH }),
    body('contacts.*.role').optional({ nullable: true }).isIn([DECISION_MAKER_ROLE]),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { contacts, decisionMaker } = normalizeKeyContacts(req.body.contacts);
      const params = [
        req.params.id,
        JSON.stringify(contacts),
        decisionMaker?.name  ?? null,
        decisionMaker?.title ?? null,
        decisionMaker?.phone ?? null,
        decisionMaker?.email ?? null,
      ];
      const accessClause = singleRecordAccessSQL(params, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `UPDATE prospect_companies
            SET key_contacts         = $2::jsonb,
                decision_maker_name  = $3,
                decision_maker_title = $4,
                decision_maker_phone = $5,
                decision_maker_email = $6,
                updated_at           = NOW()
          WHERE id = $1 ${accessClause}
          RETURNING id, key_contacts, decision_maker_name, decision_maker_title,
                    decision_maker_phone, decision_maker_email`,
        params
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospect not found' });
      res.json(rows[0]);
    } catch (err) { next(err); }
  }
);

// ── POST /:id/re-process — wyczyść i kolejkuj ponowny enrichment ───

router.post('/:id/re-process',
  [param('id').isInt({ min: 1 }).toInt()],
  validate,
  async (req, res, next) => {
    try {
      // The update below would be overwritten by the run already in progress,
      // which finishes on the old address and saves its own result.
      if (enrichSvc.isCompanyBeingProcessed(req.params.id)) {
        return res.status(409).json({ error: 'This company is being processed right now. Try again when it finishes.' });
      }
      const manualUrl      = normalizeWebsiteUrl(
        typeof req.body?.website_url === 'string' ? req.body.website_url : null
      );
      const manualLinkedin = normalizeLinkedinUrl(
        typeof req.body?.linkedin_url === 'string' ? req.body.linkedin_url : null
      );
      // Pracuj.pl: bez dedykowanego normalizera (jak LinkedIn) — walidacja
      // ogranicza się do "wygląda jak https URL na domenie pracuj.pl", bo to
      // ręcznie wklejony link do listy ofert konkretnej firmy, nie coś parsowane
      // na segmenty jak profil LinkedIn.
      const rawPracuj = typeof req.body?.pracuj_url === 'string' ? req.body.pracuj_url.trim() : '';
      const manualPracuj = /^https:\/\/([a-z0-9-]+\.)?pracuj\.pl\//i.test(rawPracuj) ? rawPracuj : null;
      // NIP: tylko cyfry, dokładnie 10 znaków
      const rawNip = typeof req.body?.nip === 'string' ? req.body.nip.replace(/\D/g, '') : '';
      const manualNip = rawNip.length === 10 ? rawNip : null;

      const processLinkedin = req.body?.process_linkedin === true;
      const processPracuj   = req.body?.process_pracuj === true;

      // Odczytaj aktualny stan przed UPDATE — do wyznaczenia co faktycznie się zmieniło
      const { rows: currRows } = await db.query(
        `SELECT website_url, website_status, linkedin_url, linkedin_status, pracuj_url, pracuj_status FROM prospect_companies WHERE id = $1`,
        [req.params.id]
      );
      const curr = currRows[0] || {};

      const websiteChanged  = !!manualUrl      && manualUrl      !== curr.website_url;
      const linkedinChanged = !!manualLinkedin && manualLinkedin !== curr.linkedin_url;
      const pracujChanged   = !!manualPracuj   && manualPracuj   !== curr.pracuj_url;

      // Pomiń re-scraping gdy URL się nie zmienił i poprzednie przetwarzanie zakończyło się sukcesem
      const skipWebsite  = !websiteChanged  && curr.website_status  === 'ok';
      const skipLinkedin = !linkedinChanged && curr.linkedin_status === 'ok';
      const skipPracuj   = !pracujChanged   && curr.pracuj_status   === 'ok';
      const effectiveProcessLinkedin = processLinkedin && !skipLinkedin;
      const effectiveProcessPracuj   = processPracuj && !skipPracuj;

      const reprocessParams = [req.params.id, manualUrl, manualNip, manualLinkedin, manualPracuj];
      const accessClause = singleRecordAccessSQL(reprocessParams, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `UPDATE prospect_companies SET
           enrichment_status      = 'pending',
           enrichment_error       = NULL,
           enriched_at            = NULL,
           icp_score               = NULL,
           icp_signals             = NULL,
           icp_gates               = NULL,
           icp_gate_status         = NULL,
           icp_bonus_signals       = NULL,
           icp_downgrade_flags     = NULL,
           ai_summary             = NULL,
           -- AI szuka kontaktów od nowa; dopisane ręcznie i z pliku importu zostają.
           key_contacts           = ${keyContactsMergeSql('NULL')},
           legal_form             = NULL,
           registered_address     = NULL,
           registration_date      = NULL,
           branches_count         = NULL,
           branches_scope         = NULL,
           krs_website            = NULL,
           website_url            = COALESCE($2, website_url),
           -- Admin jawnie wpisał/poprawił URL w tym request'cie — etykieta
           -- pochodzenia do wyświetlenia w UI (migracja 0269, decyzja 20.08).
           -- UWAGA (poprawka 18.09): ta kolumna NIE jest już czytana przez
           -- enrichOne jako bezterminowe zaufanie — o pominięciu identity-check
           -- w TYM konkretnym uruchomieniu decyduje wyłącznie websiteChanged
           -- niżej (patrz opts.trustedDomain przekazywane do reEnrichOne).
           website_source          = CASE WHEN $2::TEXT IS NOT NULL THEN 'manual_correction' ELSE website_source END,
           nip                    = COALESCE($3::VARCHAR, nip),
           linkedin_url           = COALESCE($4, linkedin_url),
           pracuj_url              = COALESCE($5, pracuj_url),
           updated_at             = NOW()
         WHERE id = $1 ${accessClause}
         RETURNING id`,
        reprocessParams
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospekt nie znaleziony' });

      // Uruchom enrichment jednej firmy w tle (ustawia batchProgress dla pollingu frontendu)
      // trustedDomain: jednorazowe zaufanie identity-check WYŁĄCZNIE gdy TEN
      // request faktycznie przyniósł nowy, inny URL niż zapisany wcześniej
      // (websiteChanged) — nie dla samego ponownego użycia istniejącego URL-a,
      // i nie dla kolejnych re-processów tego samego rekordu bez nowej zmiany
      // (poprawka 18.09, patrz isDomainTrustedForThisRun w prospectEnrichmentService.js).
      enrichSvc.reEnrichOne(req.user.tenant_id, req.params.id, {
        processLinkedin: effectiveProcessLinkedin, skipWebsite, processPracuj: effectiveProcessPracuj,
        trustedDomain: websiteChanged,
      });

      res.json({ queued: true, id: req.params.id });
    } catch (err) {
      if (err.code === '23505' && err.constraint?.includes('nip')) {
        return res.status(409).json({ error: 'Inny rekord ma już podany NIP. Sprawdź duplikaty.' });
      }
      next(err);
    }
  }
);

// ── DELETE /:id ────────────────────────────────────────────────────

router.delete('/:id',
  [param('id').isInt({ min: 1 }).toInt()],
  validate,
  async (req, res, next) => {
    try {
      const delParams = [req.params.id];
      const accessClause = singleRecordAccessSQL(delParams, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `DELETE FROM prospect_companies WHERE id = $1 ${accessClause} RETURNING id, crm_lead_id`,
        delParams
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospekt nie znaleziony' });
      res.json({ deleted: true, id: rows[0].id, had_lead: !!rows[0].crm_lead_id });
    } catch (err) { next(err); }
  }
);

// ── POST /enrich-batch ─────────────────────────────────────────────

router.post('/enrich-batch', async (req, res, next) => {
  try {
    const progress = enrichSvc.getBatchProgress(req.user.tenant_id);
    if (progress.running) {
      return res.json({ alreadyRunning: true, progress });
    }
    // Uruchom batch w tle
    enrichSvc.runBatch(req.user.tenant_id).catch(err =>
      logger.error('[Prospects] Batch failed', { error: err.message })
    );
    res.json({ started: true });
  } catch (err) { next(err); }
});

// ── POST /enrich-stop ──────────────────────────────────────────────

router.post('/enrich-stop', async (req, res, next) => {
  try {
    await enrichSvc.requestBatchStop(req.user.tenant_id, req.user.id);
    res.json({ stopping: true });
  } catch (err) { next(err); }
});

// ── GET /enrich-status ─────────────────────────────────────────────

router.get('/enrich-status', async (req, res, next) => {
  try {
    const progress = enrichSvc.getBatchProgress(req.user.tenant_id);
    // The batch state lives in the replica that runs it. A poll answered by
    // another replica would otherwise read as "finished".
    if (!progress.running && await enrichSvc.isBatchRunningOnAnotherReplica(req.user.tenant_id)) {
      return res.json({ ...progress, running: true, running_on_another_replica: true });
    }
    res.json(progress);
  } catch (err) { next(err); }
});

// ── GET /scoring-rules — algorytm naliczania icp_score jako dane ────
// Jeden per-tenant (nie per-prospekt) — wagi/bramki są stałe w kodzie,
// jedyna część zależna od tenanta to blacklista ICP z app_settings.
// Pokazywane w zakładce "Zasady naliczania punktów" w Inspekcji.

router.get('/scoring-rules', async (req, res, next) => {
  try {
    const rules = await enrichSvc.getIcpScoringRules(req.user.tenant_id);
    res.json(rules);
  } catch (err) { next(err); }
});

// ── Konfiguracja sygnałów ICP — tenant-scoped, dla WŁASNEGO tenanta admina ──
// Decyzja 2026-09-22: każdy tenant admin (is_admin, nie tylko superadmin
// CRMTree) może teraz konfigurować ICP swojego tenanta — stąd te trasy
// (Ustawienia aplikacji → Enrichment/ICP), osobne od superadmin-owych
// GET/POST/PUT/DELETE /admin/tenants/:id/icp-* w admin-tenants.js (te
// zostają, używane wyłącznie z Panelu admina → Tenants, dowolny tenant po
// id). Celowo BRAK :id w URL — zawsze req.user.tenant_id z JWT, więc tenant
// admin fizycznie nie ma jak zaadresować cudzego tenanta. requireAdmin
// (dodatkowo ponad requireProspectsAccess z router.use wyżej) — edycja
// scoringu to bardziej wrażliwa akcja niż samo przeglądanie prospektów,
// niedostępna dla samych członków grupy "Prospekty" bez is_admin.

router.get('/icp-config', requireAdmin, async (req, res, next) => {
  try {
    const cfg = await tenantIcpConfigService.getActiveConfig(req.user.tenant_id);
    const validity = enrichSvc.evaluateIcpConfigValidity(cfg);
    const activeVersion = cfg.currentVersionId
      ? await tenantIcpConfigService.getConfigVersionById(req.user.tenant_id, cfg.currentVersionId)
      : null;
    res.json({
      qualification_threshold: cfg.qualificationThreshold,
      config_revision: cfg.configRevision,
      current_version_id: cfg.currentVersionId,
      current_version: activeVersion?.version ?? null,
      current_version_published_at: activeVersion?.created_at ?? null,
      current_version_author: activeVersion?.created_by_name ?? null,
      is_default: cfg.isDefault,
      signals: cfg.signals,
      signals_sum: validity.signalsSum,
      signals_max: validity.signalsMax,
      is_valid: validity.isValid,
      final_max_score: validity.finalMaxScore,
    });
  } catch (err) { next(err); }
});

router.post('/icp-signals',
  requireAdmin,
  [
    body('label').isString().trim().notEmpty().isLength({ max: 255 }),
    body('ai_definition').isString().trim().notEmpty(),
    body('short_description').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    body('points').isInt({ min: 0 }).toInt(),
    body('tier').optional({ nullable: true }).isString().trim(),
    body('active').optional().isBoolean(),
    body('sort_order').optional({ nullable: true }).isInt().toInt(),
    body('requires_any_of').optional({ nullable: true }).isArray(),
    body('requires_any_of.*').optional().isUUID(),
    body('expected_revision').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
  ], validate,
  async (req, res, next) => {
    try {
      await tenantIcpConfigService.materializeDefaultsIfFallback(req.user.tenant_id, req.user.id);
      const { signal, configRevision, published, version } = await tenantIcpConfigService.addSignal(req.user.tenant_id, {
        label: req.body.label,
        aiDefinition: req.body.ai_definition,
        shortDescription: req.body.short_description ?? null,
        points: req.body.points,
        tier: req.body.tier ?? null,
        active: req.body.active,
        sortOrder: req.body.sort_order,
        requiresAnyOf: req.body.requires_any_of,
      }, {
        expectedRevision: req.body.expected_revision,
        actorUserId: req.user.id,
      });
      logger.info('Tenant admin added ICP signal', { tenantId: req.user.tenant_id, signalKey: signal.key, published, by: req.user.email });
      res.status(201).json({ signal, config_revision: configRevision, published, version: version?.version ?? null });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  },
);

router.put('/icp-signals/:signalId',
  requireAdmin,
  [
    param('signalId').isUUID(),
    body('label').optional().isString().trim().notEmpty().isLength({ max: 255 }),
    body('ai_definition').optional().isString().trim().notEmpty(),
    body('short_description').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
    body('points').optional().isInt({ min: 0 }).toInt(),
    body('tier').optional({ nullable: true }).isString().trim(),
    body('active').optional().isBoolean(),
    body('sort_order').optional().isInt().toInt(),
    body('requires_any_of').optional({ nullable: true }).isArray(),
    body('requires_any_of.*').optional().isUUID(),
    body('expected_revision').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
  ], validate,
  async (req, res, next) => {
    try {
      const patch = {};
      if ('key' in req.body) patch.key = req.body.key;
      if ('label' in req.body) patch.label = req.body.label;
      if ('ai_definition' in req.body) patch.aiDefinition = req.body.ai_definition;
      if ('short_description' in req.body) patch.shortDescription = req.body.short_description;
      if ('points' in req.body) patch.points = req.body.points;
      if ('tier' in req.body) patch.tier = req.body.tier;
      if ('active' in req.body) patch.active = req.body.active;
      if ('sort_order' in req.body) patch.sortOrder = req.body.sort_order;
      if ('requires_any_of' in req.body) patch.requiresAnyOf = req.body.requires_any_of;

      const { signal, configRevision, published, version } = await tenantIcpConfigService.updateSignal(
        req.user.tenant_id, req.params.signalId, patch,
        { expectedRevision: req.body.expected_revision, actorUserId: req.user.id },
      );
      logger.info('Tenant admin updated ICP signal', { tenantId: req.user.tenant_id, signalKey: signal.key, published, by: req.user.email });
      res.json({ signal, config_revision: configRevision, published, version: version?.version ?? null });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  },
);

router.delete('/icp-signals/:signalId',
  requireAdmin,
  [
    param('signalId').isUUID(),
    body('expected_revision').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
  ], validate,
  async (req, res, next) => {
    try {
      const { configRevision, published, version } = await tenantIcpConfigService.deleteSignal(
        req.user.tenant_id, req.params.signalId,
        { expectedRevision: req.body?.expected_revision, actorUserId: req.user.id },
      );
      logger.info('Tenant admin deleted ICP signal', {
        tenantId: req.user.tenant_id, signalId: req.params.signalId, published, by: req.user.email,
      });
      res.json({ config_revision: configRevision, published, version: version?.version ?? null });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  },
);

// Górny limit firm w jednym wywołaniu bulk-add — model zwraca maksymalnie
// MAX_RESULTS, więc większa paczka oznacza spreparowane żądanie, nie UI.
const MAX_BULK_ADD = discoverySvc.MAX_RESULTS;

// ── "Znajdź konkurencję" ───────────────────────────────────────────
// Port z worktrips-doc. Wszystkie trzy trasy siedzą pod tym samym
// router.use(requireAuth / requireFeature('prospects') / requireProspectsAccess)
// co reszta modułu — nie ma tu własnej autoryzacji i nie może być.

// ── GET /discover-competitors-stream ──────────────────────────────
// SSE: wyniki spływają na bieżąco.
router.get('/discover-competitors-stream',
  [
    query('company_name').isString().trim().notEmpty().isLength({ max: 255 }),
    query('seed_nip').isString().customSanitizer(v => String(v).replace(/\D/g, ''))
      .isLength({ min: 10, max: 10 }).withMessage('seed_nip: dokładnie 10 cyfr'),
  ],
  validate,
  async (req, res) => {
    const { company_name, seed_nip } = req.query;

    res.setHeader('Content-Type',  'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection',    'keep-alive');
    res.flushHeaders();

    const send = (data) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      await discoverySvc.discoverStream(
        req.user.tenant_id, req.user.id, company_name, seed_nip,
        {
          onIndustry: (industry) => send({ type: 'industry', industry }),
          onCompany:  (company)  => send({ type: 'company',  ...company }),
        },
      );
      send({ type: 'done' });
    } catch (err) {
      logger.error('[Discovery] Stream error', { tenantId: req.user.tenant_id, message: err.message });
      send({
        type:    'error',
        billing: !!err.isBillingError,
        message: err.isBillingError ? err.message : 'Błąd wyszukiwania konkurencji.',
      });
    }

    res.end();
  },
);

// ── GET /discover-competitors/resolve-nip ──────────────────────────
// Płatny web search po NIP jednej firmy, wołany TYLKO z przycisku w wierszu
// wyników. Świadomie poza pipeline'em discovery — automatyczne wywołanie dla
// każdego kandydata było dominującą pozycją kosztową tej funkcji.
router.get('/discover-competitors/resolve-nip',
  [query('company_name').isString().trim().notEmpty().isLength({ max: 255 })],
  validate,
  async (req, res, next) => {
    try {
      const result = await discoverySvc.resolveNipOnDemand(req.tenantId, req.query.company_name);
      res.json(result);
    } catch (err) {
      if (err.isBillingError) {
        return res.status(402).json({ error: err.message, billing: true });
      }
      // Tenant bez skonfigurowanego AI albo z dostawcą bez web_search — 409 z
      // czytelnym komunikatem, nie 500 (aiClient nadaje status).
      if (err.status === 409) return res.status(409).json({ error: err.message });
      next(err);
    }
  },
);

// ── POST /discover-competitors ─────────────────────────────────────
// offset 0 → pełny pipeline; offset 5/10 → z cache (bez kosztu).
router.post('/discover-competitors',
  [
    body('company_name').isString().trim().notEmpty().isLength({ max: 255 }),
    body('seed_nip').isString().customSanitizer(v => String(v).replace(/\D/g, ''))
      .isLength({ min: 10, max: 10 }).withMessage('seed_nip: dokładnie 10 cyfr'),
    body('offset').optional().isInt({ min: 0, max: 10 }).toInt(),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { company_name, seed_nip, offset = 0 } = req.body;
      const result = await discoverySvc.discover(
        req.user.tenant_id, req.user.id, company_name, seed_nip, offset,
      );
      res.json(result);
    } catch (err) {
      if (err.isBillingError) {
        return res.status(402).json({ error: err.message, billing: true });
      }
      next(err);
    }
  },
);

// ── POST /discover-competitors/bulk-add ────────────────────────────
// Dodaje zaznaczone firmy do prospect_companies TEGO tenanta i uruchamia batch.
// source_database generowany automatycznie: {inicjały}_{YYYYMMDD}_{N}.
router.post('/discover-competitors/bulk-add',
  [
    body('companies').isArray({ min: 1, max: MAX_BULK_ADD }),
    body('companies.*.nip').isString(),
    body('companies.*.company_name').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
    body('companies.*.website_url').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  validate,
  async (req, res, next) => {
    try {
      const { companies } = req.body;
      const tenantId = req.user.tenant_id;

      const { rows: userRows } = await db.query(
        'SELECT first_name, last_name FROM users WHERE id = $1 AND tenant_id = $2',
        [req.user.id, tenantId],
      );
      const u = userRows[0] || {};
      const initials = ((u.first_name?.[0] || 'X') + (u.last_name?.[0] || 'X')).toUpperCase();
      const dateStr  = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const prefix   = `${initials}_${dateStr}`;

      // Numer sekwencyjny liczony W OBRĘBIE TENANTA — dwaj użytkownicy różnych
      // tenantów o tych samych inicjałach nie mogą na siebie nachodzić.
      const { rows: seqRows } = await db.query(
        `SELECT COUNT(DISTINCT source_database)::int AS cnt
           FROM prospect_companies
          WHERE tenant_id = $1 AND imported_by = $2
            AND source_database LIKE $3
            AND imported_at::date = CURRENT_DATE`,
        [tenantId, req.user.id, `${prefix}_%`],
      );
      const sourceName = `${prefix}_${(seqRows[0]?.cnt || 0) + 1}`;

      // Ta sama reguła grupy co przy imporcie CSV — pierwsza grupa użytkownika
      // z dostępem 'full'. Bez tego rekordy wpadłyby jako legacy (group_id NULL),
      // czyli widoczne dla całego tenanta niezależnie od grup.
      const { rows: groupRows } = await db.query(
        `SELECT group_id FROM user_group_roles
          WHERE user_id = $1 AND access_level = 'full'
          ORDER BY group_id LIMIT 1`,
        [req.user.id],
      );
      const groupId = groupRows[0]?.group_id || null;

      let skipped = 0;
      const addedIds = [];
      for (const c of companies) {
        const nipClean = String(c.nip || '').replace(/\D/g, '');
        if (nipClean.length !== 10) { skipped++; continue; }

        try {
          const { rows: insRows } = await db.query(
            `INSERT INTO prospect_companies
               (tenant_id, nip, company_name, website_url, website_source,
                source_database, group_id, imported_by, enrichment_status)
             VALUES ($1, $2, $3, $4, 'ai_discovery', $5, $6, $7, 'pending')
             ON CONFLICT (tenant_id, nip) DO NOTHING
             RETURNING id`,
            [tenantId, nipClean, c.company_name || null, c.website_url || null,
             sourceName, groupId, req.user.id],
          );
          if (insRows.length) addedIds.push(insRows[0].id); else skipped++;
        } catch (err) {
          logger.warn('[Discovery] Insert failed', { tenantId, nip: nipClean, error: err.message });
          skipped++;
        }
      }
      const added = addedIds.length;

      // Wzbogacamy WYŁĄCZNIE firmy dodane w tym żądaniu (zaznaczone przez
      // użytkownika). Wcześniejsze runBatch() brało cały backlog pending/error
      // tenanta, więc dodanie jednego konkurenta odpalało enrichment całej bazy.
      let batchStarted = false;
      if (added > 0 && !enrichSvc.getBatchProgress(tenantId).running) {
        enrichSvc.runBatchForIds(tenantId, addedIds).catch(err =>
          logger.error('[Discovery] Batch failed', { tenantId, error: err.message }));
        batchStarted = true;
      }

      logger.info('[Discovery] Bulk add', { tenantId, sourceName, added, skipped, batchStarted });
      res.json({ source_database: sourceName, added, skipped, batchStarted });
    } catch (err) { next(err); }
  },
);

// ── GET /:id/prompt — rekonstrukcja promptu wysłanego do Claude ────

router.get('/:id/prompt',
  [param('id').isInt({ min: 1 }).toInt()],
  validate,
  async (req, res, next) => {
    try {
      const promptParams = [req.params.id];
      const accessClause = singleRecordAccessSQL(promptParams, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `SELECT id, nip, company_name, krs_number, legal_form,
                registered_address, registration_date,
                branches_count, branches_scope, website_url,
                enrichment_log
         FROM prospect_companies WHERE id = $1 ${accessClause}`,
        promptParams
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospekt nie znaleziony' });
      const p = rows[0];
      const log = p.enrichment_log || {};

      // Rekonstrukcja krsData ze stored fields
      const krsData = log.krs?.found ? {
        companyName:       p.company_name,
        legalForm:         p.legal_form,
        registeredAddress: p.registered_address,
        registrationDate:  p.registration_date,
        branchesCount:     log.krs.branches_count,
        branchesScope:     log.krs.branches_scope,
      } : null;

      // Placeholder zamiast treści strony (nie przechowujemy)
      const websiteStats = log.website?.url
        ? `[TREŚĆ ZE STRONY WWW — nie przechowywana w bazie]\n` +
          `URL: ${log.website.url}\n` +
          `Metoda odkrycia: ${log.website.method || '?'}\n` +
          `Stron scraped: ${log.website.pages_count ?? '?'}\n` +
          `Znaków tekstu: ${log.website.chars_extracted ?? '?'}\n\n` +
          `Powyższe dane zastępują tutaj pełną treść scraped — w rzeczywistym prompcie\n` +
          `znajdowała się concatenacja tekstów ze wszystkich podstron.`
        : null;

      const icpConfig = await tenantIcpConfigService.getActiveConfig(req.user.tenant_id);
      const clientProfile = await enrichSvc.loadIcpClientProfile(req.user.tenant_id);
      const promptText = enrichSvc.buildPromptText(
        p, krsData, websiteStats, icpConfig.activeSignals, null, '', null, '', clientProfile,
      );
      res.json({ prompt: promptText });
    } catch (err) { next(err); }
  }
);
// ── POST /:id/to-lead ──────────────────────────────────────────────

router.post('/:id/to-lead',
  [
    param('id').isInt({ min: 1 }).toInt(),
    body('assigned_to').optional({ nullable: true }).isUUID(),
    body('tag').optional({ nullable: true }).isString().trim().isLength({ max: 50 }),
  ],
  validate,
  async (req, res, next) => {
    try {
      // Opcjonalna korekta NIP przed utworzeniem leada
      const rawNip = typeof req.body?.nip === 'string' ? req.body.nip.replace(/\D/g, '') : '';
      const confirmedNip = rawNip.length === 10 ? rawNip : null;

      const toLeadParams = [req.params.id];
      const accessClause = singleRecordAccessSQL(toLeadParams, req.user.id, req.user.is_admin, req.user.tenant_id);
      const { rows } = await db.query(
        `SELECT * FROM prospect_companies WHERE id = $1 ${accessClause}`,
        toLeadParams
      );
      if (!rows.length) return res.status(404).json({ error: 'Prospekt nie znaleziony' });
      let p = rows[0];
      const assignedTo = req.body.assigned_to || req.user.id;

      // Jeśli user podał inny NIP — zaktualizuj prospekt przed stworzeniem leada
      if (confirmedNip && confirmedNip !== p.nip) {
        try {
          await db.query(
            `UPDATE prospect_companies SET nip = $2, updated_at = NOW() WHERE id = $1`,
            [p.id, confirmedNip]
          );
          p = { ...p, nip: confirmedNip };
        } catch (nipErr) {
          if (nipErr.code === '23505' && nipErr.constraint?.includes('nip')) {
            return res.status(409).json({ error: 'Inny prospekt ma już ten NIP. Sprawdź duplikaty.', nip_conflict: true });
          }
          throw nipErr;
        }
      }

      if (p.crm_lead_id) {
        // Spróbuj zsynchronizować kontakty jeśli wcześniejsza konwersja ich nie zapisała
        let contacts409 = p.key_contacts;
        if (typeof contacts409 === 'string') {
          try { contacts409 = JSON.parse(contacts409); } catch { contacts409 = []; }
        }
        if (Array.isArray(contacts409) && contacts409.length) {
          const { rows: existingC } = await db.query(
            'SELECT COUNT(*) AS cnt FROM crm_lead_contacts WHERE lead_id = $1 AND tenant_id = $2',
            [p.crm_lead_id, req.user.tenant_id]
          );
          if (parseInt(existingC[0].cnt) === 0) {
            for (const c of contacts409) {
              if (!c.name && !c.email && !c.phone) continue;
              try {
                await db.query(
                  `INSERT INTO crm_lead_contacts (lead_id, contact_name, contact_title, email, phone, tenant_id)
                   VALUES ($1, $2, $3, $4, $5, $6)`,
                  [p.crm_lead_id, cut(c.name, 200), cut(c.title, 100), cut(c.email, 200), cut(c.phone, 50), req.user.tenant_id]
                );
              } catch (e) {
                logger.warn('[Prospects] Could not sync contact to existing lead', { error: e.message });
              }
            }
          }
        }
        return res.status(409).json({
          error: 'Lead już istnieje',
          crm_lead_id: p.crm_lead_id,
        });
      }

      // Sprawdź duplikat NIP tylko w crm_leads (partnerzy i DWH to inne byty)
      if (p.nip) {
        const { rows: nipCheck } = await db.query(
          `SELECT 1 FROM crm_leads
           WHERE tenant_id = $2 AND REGEXP_REPLACE(nip, '[^0-9]', '', 'g') = $1 AND nip IS NOT NULL
           LIMIT 1`,
          [p.nip, req.user.tenant_id]
        );
        if (nipCheck.length) {
          return res.status(409).json({ error: 'Lead z tym NIP już istnieje w CRM.' });
        }
      }

      // Sprawdź duplikat nazwy firmy — miękkie ostrzeżenie, user może potwierdzić (force)
      const force = req.body.force === true || req.body.force === 'true';
      if (!force) {
        const companyName = p.company_name || p.nip;
        const { rows: companyCheck } = await db.query(
          `SELECT 'lead' AS src, id::text, company FROM crm_leads WHERE tenant_id = $2 AND company ILIKE $1
           UNION ALL
           SELECT 'partner' AS src, id::text, company FROM crm_partners WHERE tenant_id = $2 AND company ILIKE $1
           LIMIT 1`,
          [`%${companyName}%`, req.user.tenant_id]
        );
        if (companyCheck.length) {
          const found = companyCheck[0];
          return res.status(409).json({
            error: 'duplicate_company',
            existing: { src: found.src, id: found.id, company: found.company },
          });
        }
      }

      // Zbuduj tagi z sygnałów ICP
      const signals = Array.isArray(p.icp_signals) ? p.icp_signals.filter(s => s.hit) : [];
      const userTag = typeof req.body.tag === 'string' ? req.body.tag.trim() : null;
      const tags = [
        p.source_database ? p.source_database : null,
        p.icp_gate_status ? `bramki:${p.icp_gate_status}` : null,
        p.icp_score >= 70 ? 'wysokie-dopasowanie-icp' : null,
        'prospekt',
        userTag || null,
      ].filter(Boolean);

      // crm_leads w CRMtree nie ma kolumn facebook_url/linkedin_url (inaczej niż
      // w worktrips-doc) — dopisujemy je do notatek, żeby nie zgubić danych z enrichmentu.
      const notes = [
        p.ai_summary || '',
        signals.length ? `Sygnały: ${signals.map(s => s.label).join('; ')}` : '',
        p.icp_score != null ? `Score dopasowania ICP: ${p.icp_score}/100` : '',
        p.facebook_url ? `Facebook: ${p.facebook_url}` : '',
        p.linkedin_url ? `LinkedIn: ${p.linkedin_url}` : '',
      ].filter(Boolean).join('\n\n');

      const nipForLead = p.nip ? `PL${p.nip}` : null;

      // Zbierz kontakty: (1) osoba decyzyjna z importu, (2) kontakty znalezione przez AI.
      // Budowane PRZED insertem leada, bo główny kontakt leada bierzemy z tej listy.
      const allContacts = [];

      // Kontakt z pliku importu — sam telefon bez nazwiska też się liczy
      if (p.decision_maker_name || p.decision_maker_email || p.decision_maker_phone) {
        const titleParts = [p.decision_maker_title, p.decision_maker_dept].filter(Boolean);
        allContacts.push({
          name:  p.decision_maker_name  || null,
          title: titleParts.join(' / ')  || null,
          email: p.decision_maker_email  || null,
          phone: p.decision_maker_phone  || null,
        });
      }

      // Kontakty z AI (key_contacts) — pomiń duplikaty po emailu lub nazwisku
      let aiContacts = p.key_contacts;
      if (typeof aiContacts === 'string') {
        try { aiContacts = JSON.parse(aiContacts); } catch { aiContacts = []; }
      }
      if (Array.isArray(aiContacts)) {
        const hasFlatDecisionMaker = allContacts.length > 0;
        for (const c of aiContacts) {
          if (!c.name && !c.email && !c.phone) continue;
          // PATCH /:id/key-contacts copies this contact into decision_maker_*, already added above.
          if (c.role === DECISION_MAKER_ROLE && hasFlatDecisionMaker) continue;
          const dupEmail = c.email && allContacts.some(x => x.email && x.email.toLowerCase() === c.email.toLowerCase());
          const dupName  = c.name  && allContacts.some(x => x.name  && x.name.toLowerCase()  === c.name.toLowerCase());
          if (!dupEmail && !dupName) allContacts.push(c);
        }
      }

      // Główny kontakt leada (pola contact_*/email/phone na karcie) — pierwszy kontakt
      // z telefonem, a osoba decyzyjna z importu jest pierwsza na liście, więc ma
      // pierwszeństwo przed kontaktami z AI.
      const primaryContact = allContacts.find(c => c.phone) || allContacts[0] || null;

      const { rows: leadRows } = await db.query(
        `INSERT INTO crm_leads
           (tenant_id, company, nip, notes, tags, stage, probability, source, website,
            contact_name, contact_title, email, phone, assigned_to, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'new', $6, 'Prospekt', $7, $8, $9, $10, $11, $12, NOW(), NOW())
         RETURNING id`,
        [
          req.user.tenant_id,
          p.company_name || p.nip,
          nipForLead,
          notes || null,
          tags,
          p.icp_score != null ? p.icp_score : null,
          p.website_url || null,
          cut(primaryContact?.name,  150),
          cut(primaryContact?.title, 100),
          cut(primaryContact?.email, 200),
          cut(primaryContact?.phone,  50),
          assignedTo,
        ]
      );
      const leadId = leadRows[0].id;

      await db.query(
        `UPDATE prospect_companies
         SET crm_lead_id = $2, enrichment_status = 'lead'
         WHERE id = $1`,
        [p.id, leadId]
      );

      let contactsSaved = 0;
      const contactErrors = [];
      for (const c of allContacts) {
        try {
          await db.query(
            `INSERT INTO crm_lead_contacts (lead_id, contact_name, contact_title, email, phone, tenant_id)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [leadId, cut(c.name, 200), cut(c.title, 100), cut(c.email, 200), cut(c.phone, 50), req.user.tenant_id]
          );
          contactsSaved++;
        } catch (e) {
          contactErrors.push(e.message);
          logger.warn('[Prospects] Could not insert lead contact', { leadId, error: e.message });
        }
      }
      // Nieudany zapis kontaktów nie przerywa konwersji, ale musi być widoczny w
      // odpowiedzi — wcześniej lądował tylko w logu i UI pokazywało sam sukces.
      if (contactErrors.length) {
        logger.error('[Prospects] Lead contacts partially failed', {
          leadId, failed: contactErrors.length, total: allContacts.length, firstError: contactErrors[0],
        });
      }

      res.json({
        crm_lead_id:     leadId,
        contacts_total:  allContacts.length,
        contacts_saved:  contactsSaved,
        contacts_failed: contactErrors.length,
      });
    } catch (err) { next(err); }
  }
);

module.exports = router;
// Eksport na potrzeby testów jednostkowych normalizacji nagłówków CSV (21.09,
// poprawka "Wielkość"→company_size) — router jest funkcją (Express), można
// bezpiecznie dopiąć właściwości bez wpływu na app.use('/api/admin/prospects', ...).
module.exports.findColumnKey = findColumnKey;
module.exports.deaccentHeader = deaccentHeader;
module.exports.normalizeKeyContacts = normalizeKeyContacts;
