'use strict';
// CSV import templates built from the tenant's own dictionaries.
//
// A dictionary-backed column carries its allowed values in the header,
// e.g. "stage[new|qualification|closed_won]". The import strips the bracket
// part from column names, so a filled template is accepted as-is. The example
// row always uses values taken from those same dictionaries.
//
// Templates use ";" because Excel with Polish regional settings opens a
// comma-separated file as a single column. The import detects the delimiter.

const db = require('../config/database');
const leadStageSvc = require('./leadStageService');
const projectConfigService = require('./projectConfigService');
const { CUSTOM_FIELD_PREFIX, PROJECT_STATUSES } = require('./projectImportService');

const CURRENCIES = ['PLN', 'EUR', 'USD', 'GBP', 'CHF'];
const PARTNER_STATUSES = ['onboarding', 'active', 'inactive', 'churned'];
const PARTNER_LANGUAGES = ['Polski', 'Angielski', 'Niemiecki', 'Rumuński', 'Rosyjski'];
const COMMISSION_BASES = ['nie_dotyczy', 'segmenty', 'rezerwacje', 'progi_obrotowe'];
const DATE_HINT = 'format:YYYY-MM-DD';
const PARTICIPANT_HINT = ['email', 'email:read'];
const DELIMITER = ';';

// Invoices need amounts and a PDF, which a CSV row cannot carry — they are
// registered in Documents or from KSeF, never through this import.
const DOC_TYPES_NOT_IMPORTABLE = ['invoice'];

const DEFAULTS = {
  crm_contact_titles: ['CEO', 'CFO', 'CTO', 'COO', 'VP', 'Director', 'Manager', 'Specialist', 'Owner', 'Other'],
  crm_industries: ['IT', 'Finance', 'Transport', 'Tourism', 'Healthcare', 'Retail', 'Manufacturing', 'Legal', 'Education', 'Other'],
  crm_partner_statuses: PARTNER_STATUSES,
  doc_types: ['partner_agreement', 'nda', 'it_supplier_agreement', 'employee_agreement'],
  doc_gdpr_types: ['no_gdpr', 'data_processing_entrustment', 'data_administration'],
  doc_statuses: ['new', 'being_edited', 'being_approved', 'being_signed', 'signed', 'completed', 'rejected'],
  doc_contract_subjects: [],
  doc_entity1_options: [],
};

async function readSettingLists(tenantId, keys) {
  const { rows } = await db.query(
    'SELECT key, value FROM app_settings WHERE tenant_id = $1 AND key = ANY($2)',
    [tenantId, keys]
  );
  const lists = {};
  for (const key of keys) lists[key] = DEFAULTS[key] || [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed) && parsed.length) lists[row.key] = parsed;
    } catch (_) { /* malformed setting — keep the default */ }
  }
  return lists;
}

async function readLeadSourceValues(tenantId) {
  const { rows } = await db.query(
    "SELECT value FROM app_settings WHERE tenant_id = $1 AND key = 'crm_lead_sources'",
    [tenantId]
  );
  if (!rows.length) return [];
  try {
    const parsed = JSON.parse(rows[0].value);
    return parsed.map(source => (typeof source === 'object' ? source.value : source)).filter(Boolean);
  } catch (_) {
    return [];
  }
}

async function loadDocumentDictionaries(tenantId) {
  const lists = await readSettingLists(tenantId, ['doc_types', 'doc_gdpr_types', 'doc_statuses']);
  return {
    docTypes: lists.doc_types.filter(type => !DOC_TYPES_NOT_IMPORTABLE.includes(type)),
    gdprTypes: lists.doc_gdpr_types,
    docStatuses: lists.doc_statuses,
  };
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",;\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// The import cuts the hint off at the first "]", so values that contain one
// cannot be listed in the header.
function headerColumn(name, values) {
  if (!values || !values.length || values.some(value => String(value).includes(']'))) return name;
  return `${name}[${values.join('|')}]`;
}

function pick(values, preferred) {
  return values.find(value => value === preferred) || values[0] || '';
}

// `column.example` is one value, or — when the template has several example
// rows — a list with the value of each row.
function toCsv(columns, exampleRowCount = 1) {
  const header = columns.map(column => csvCell(headerColumn(column.name, column.values))).join(DELIMITER);
  const lines = [header];
  for (let row = 0; row < exampleRowCount; row++) {
    lines.push(columns
      .map(column => csvCell(Array.isArray(column.example) ? column.example[row] : column.example))
      .join(DELIMITER));
  }
  return lines.join('\n');
}

async function buildLeadsTemplate(tenantId) {
  const [stageConfig, lists, sources] = await Promise.all([
    leadStageSvc.getStageConfig(tenantId),
    readSettingLists(tenantId, ['crm_contact_titles', 'crm_industries']),
    readLeadSourceValues(tenantId),
  ]);
  const stages = stageConfig.selectableKeys;
  const openStages = stages.filter(key => key !== stageConfig.wonKey && key !== stageConfig.lostKey);
  return toCsv([
    { name: 'company', example: 'Przykładowa Fabryka Sp. z o.o.' },
    { name: 'nip', example: '5260001246' },
    { name: 'contact_name', example: 'Jan Kowalski' },
    { name: 'contact_title', values: lists.crm_contact_titles, example: pick(lists.crm_contact_titles, 'CEO') },
    { name: 'email', example: 'jan.kowalski@example.com' },
    { name: 'phone', example: '+48 600 100 200' },
    { name: 'source', values: sources, example: sources[0] || '' },
    { name: 'stage', values: stages, example: openStages[1] || openStages[0] || stages[0] || '' },
    { name: 'value_pln', example: '150000' },
    { name: 'annual_turnover_currency', values: CURRENCIES, example: 'PLN' },
    { name: 'probability', values: ['0-100'], example: '40' },
    { name: 'close_date', values: [DATE_HINT], example: '2027-03-31' },
    { name: 'first_contact_date', values: [DATE_HINT], example: '2026-12-01' },
    { name: 'industry', values: lists.crm_industries, example: pick(lists.crm_industries, 'Manufacturing') },
    { name: 'assigned_to_email', example: 'handlowiec@twojafirma.pl' },
    { name: 'notes', example: 'Zainteresowani dostawą 500 szt. miesięcznie' },
    { name: 'hot', values: ['true', 'false'], example: 'false' },
    { name: 'tags', example: 'targi|produkcja' },
    { name: 'agent_name', example: '' },
    { name: 'agent_email', example: '' },
    { name: 'agent_phone', example: '' },
    { name: 'online_pct', values: ['0-100'], example: '' },
  ]);
}

async function buildPartnersTemplate(tenantId) {
  const [lists, groupResult] = await Promise.all([
    readSettingLists(tenantId, ['crm_contact_titles', 'crm_industries', 'crm_partner_statuses']),
    db.query('SELECT name FROM crm_partner_groups WHERE tenant_id = $1 ORDER BY name', [tenantId]),
  ]);
  const statuses = lists.crm_partner_statuses.filter(status => PARTNER_STATUSES.includes(status));
  const groups = groupResult.rows.map(row => row.name);
  return toCsv([
    { name: 'company', example: 'Przykładowy Klient S.A.' },
    { name: 'nip', example: '5270103391' },
    { name: 'address', example: 'ul. Przemysłowa 10, 61-001 Poznań' },
    { name: 'contact_name', example: 'Anna Nowak' },
    { name: 'contact_title', values: lists.crm_contact_titles, example: pick(lists.crm_contact_titles, 'Director') },
    { name: 'email', example: 'anna.nowak@example.com' },
    { name: 'phone', example: '+48 601 200 300' },
    { name: 'industry', values: lists.crm_industries, example: pick(lists.crm_industries, 'Manufacturing') },
    { name: 'group_name', values: groups, example: groups[0] || '' },
    { name: 'contract_signed', values: [DATE_HINT], example: '2026-01-15' },
    { name: 'contract_expires', values: [DATE_HINT], example: '2027-01-14' },
    { name: 'contract_value', example: '500000' },
    { name: 'status', values: statuses, example: pick(statuses, 'active') },
    { name: 'notes', example: 'Stały odbiorca komponentów' },
    { name: 'annual_turnover_currency', values: CURRENCIES, example: 'PLN' },
    { name: 'online_pct', values: ['0-100'], example: '' },
    { name: 'tags', example: 'kluczowy|eksport' },
    { name: 'billing_contact_name', example: 'Piotr Wiśniewski' },
    { name: 'billing_contact_title', example: 'Główny księgowy' },
    { name: 'billing_email', example: 'ksiegowosc@example.com' },
    { name: 'billing_phone', example: '+48 601 200 301' },
    { name: 'credit_limit_value', example: '100000' },
    { name: 'credit_limit_currency', values: CURRENCIES, example: 'PLN' },
    { name: 'deposit_value', example: '' },
    { name: 'deposit_currency', values: CURRENCIES, example: '' },
    { name: 'deposit_date_in', values: [DATE_HINT], example: '' },
    { name: 'deposit_date_out', values: [DATE_HINT], example: '' },
    { name: 'commission_value', example: '' },
    { name: 'commission_basis', values: COMMISSION_BASES, example: '' },
    { name: 'agent_name', example: '' },
    { name: 'agent_email', example: '' },
    { name: 'agent_phone', example: '' },
    { name: 'manager_email', example: 'opiekun@twojafirma.pl' },
    { name: 'subdomain', example: '' },
    { name: 'language', values: PARTNER_LANGUAGES, example: 'Polski' },
    { name: 'partner_currency', values: CURRENCIES, example: 'PLN' },
    { name: 'country', example: 'Polska' },
    { name: 'billing_address', example: 'ul. Przemysłowa 10' },
    { name: 'billing_zip', example: '61-001' },
    { name: 'billing_city', example: 'Poznań' },
    { name: 'billing_country', example: 'Polska' },
    { name: 'billing_email_address', example: 'faktury@example.com' },
    { name: 'admin_first_name', example: '' },
    { name: 'admin_last_name', example: '' },
    { name: 'admin_email', example: '' },
  ]);
}

async function buildDocumentsTemplate(tenantId) {
  const [dictionaries, lists, groupResult] = await Promise.all([
    loadDocumentDictionaries(tenantId),
    readSettingLists(tenantId, ['doc_contract_subjects', 'doc_entity1_options']),
    db.query(
      `SELECT COALESCE(display_name, name) AS name FROM group_profiles
       WHERE tenant_id = $1 AND is_active = true ORDER BY 1`,
      [tenantId]
    ),
  ]);
  const { docTypes, gdprTypes, docStatuses } = dictionaries;
  const groups = groupResult.rows.map(row => row.name);
  const subjects = lists.doc_contract_subjects;
  const ownEntities = lists.doc_entity1_options;
  return toCsv([
    { name: 'name', example: 'Umowa ramowa dostaw 2027' },
    { name: 'doc_type', values: docTypes, example: pick(docTypes, 'partner_agreement') },
    { name: 'gdpr_type', values: gdprTypes, example: pick(gdprTypes, 'no_gdpr') },
    { name: 'status', values: docStatuses, example: pick(docStatuses, 'signed') },
    { name: 'group_name', values: groups, example: groups[0] || '' },
    { name: 'owner_email', values: ['format:email@domena.pl'], example: 'wlasciciel@twojafirma.pl' },
    { name: 'entity_1', values: ownEntities, example: ownEntities[0] || 'Twoja Firma Sp. z o.o.' },
    { name: 'entity_2', example: 'Przykładowy Klient S.A.' },
    { name: 'nip', example: '5270103391' },
    { name: 'country', example: 'Polska' },
    { name: 'contract_subject', values: subjects, example: subjects[0] || '' },
    { name: 'contact_name', example: 'Anna Nowak' },
    { name: 'contact_email', example: 'anna.nowak@example.com' },
    { name: 'contact_phone', example: '+48 601 200 300' },
    { name: 'creation_date', values: [DATE_HINT], example: '2026-12-01' },
    { name: 'signing_date', values: [DATE_HINT], example: '2026-12-15' },
    { name: 'expiration_date', values: [DATE_HINT, 'puste=Czas nieokreślony'], example: '2027-12-31' },
    { name: 'tags', values: ['klucz:wartość;klucz2:wartość2'], example: 'numer_umowy:2026/DOST/001' },
  ]);
}

// The finished example task must not be completed in the future.
const daysFromToday = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

const CUSTOM_FIELD_HINTS = {
  date: [DATE_HINT],
  number: ['format:1234.50'],
  money: ['format:1234.50 PLN'],
};

// One example project: a finished task, a parent task in progress and its
// subtask. The project columns repeat in every row, the people are the person
// who downloads the template.
async function buildProjectsTemplate(tenantId, user) {
  const config = await projectConfigService.getConfig(tenantId);
  const active = items => items.filter(item => item.is_active);
  const names = items => active(items).map(item => item.name);
  const statuses = active(config.statuses);
  const types = names(config.types);
  const priorities = names(config.priorities);
  const statusOf = category => (statuses.find(status => status.category === category) || statuses[0])?.name;
  const hasDoneStatus = statuses.some(status => status.category === 'done');

  return toCsv([
    { name: 'project_name', example: 'Wdrożenie CRM - Przykładowy Klient' },
    { name: 'project_description', example: 'Przykładowy projekt z szablonu importu' },
    { name: 'project_status', values: PROJECT_STATUSES, example: 'open' },
    { name: 'project_start_date', values: [DATE_HINT], example: daysFromToday(-14) },
    { name: 'project_end_date', values: [DATE_HINT], example: daysFromToday(60) },
    { name: 'project_company_nip', example: '' },
    { name: 'project_managers', values: ['email'], example: user.email },
    { name: 'project_internal_participants', values: PARTICIPANT_HINT, example: '' },
    { name: 'project_external_participants', values: PARTICIPANT_HINT, example: '' },
    { name: 'project_controllers', values: ['email'], example: '' },
    { name: 'task_id', example: ['1', '2', '3'] },
    { name: 'parent_task_id', example: ['', '', '2'] },
    { name: 'task_name', example: ['Spotkanie startowe', 'Konfiguracja systemu', 'Import leadów'] },
    { name: 'task_description', example: ['Ustalenie zakresu i terminów', '', 'Plik od klienta'] },
    { name: 'task_type', values: types, example: [types[1] || types[0], types[0], types[0]] },
    { name: 'task_status', values: statuses.map(status => status.name), example: [statusOf('done'), statusOf('in_progress'), statusOf('todo')] },
    { name: 'task_priority', values: priorities, example: [priorities[0], priorities[1] || priorities[0], priorities[0]] },
    { name: 'task_start_date', values: [DATE_HINT], example: [daysFromToday(-14), daysFromToday(-13), daysFromToday(-7)] },
    { name: 'task_end_date', values: [DATE_HINT], example: [daysFromToday(-14), daysFromToday(14), daysFromToday(7)] },
    { name: 'task_end_time', values: ['format:HH:MM'], example: ['10:00', '', ''] },
    { name: 'task_completed_date', values: [DATE_HINT], example: [hasDoneStatus ? daysFromToday(-14) : '', '', ''] },
    { name: 'task_assignees', values: ['email|email'], example: user.email },
    ...active(config.field_definitions).map(field => ({
      name: `${CUSTOM_FIELD_PREFIX}${field.name}`,
      values: field.field_type === 'list' ? field.options : CUSTOM_FIELD_HINTS[field.field_type],
      example: '',
    })),
  ], 3);
}

const BUILDERS = {
  leads: buildLeadsTemplate,
  partners: buildPartnersTemplate,
  documents: buildDocumentsTemplate,
  projects: buildProjectsTemplate,
};

async function buildTemplate(type, tenantId, user) {
  const builder = BUILDERS[type];
  return builder ? builder(tenantId, user) : null;
}

module.exports = {
  buildTemplate,
  loadDocumentDictionaries,
  DOC_TYPES_NOT_IMPORTABLE,
  PARTNER_STATUSES,
};
