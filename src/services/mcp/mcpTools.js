'use strict';
// ─────────────────────────────────────────────────────────────────
// services/mcp/mcpTools.js — the tools CRMtree offers to AI assistants
// (Claude, ChatGPT) over MCP. The company chooses what they may do in each
// module (mcpConfigService). No tool may delete anything or send a message
// to a customer.
//
// Every tool works through the same endpoints as the mobile app
// (src/openapi/mobile-v1.yaml), so visibility rules (own leads for a
// salesperson, the team for a manager, substitutions, module grants) stay
// in one place. `api` (get/post/patch) is supplied by routes/mcp.js.
// ─────────────────────────────────────────────────────────────────

const { z } = require('zod');
const { htmlText } = require('../../utils/email');

// Users' "today" is the Polish calendar day, like reminders and digests.
const TIME_ZONE = 'Europe/Warsaw';
const LIST_LIMIT_MAX = 50;

const LEAD_STAGES = ['new', 'qualification', 'presentation', 'offer', 'negotiation', 'closed_won', 'closed_lost', 'archived'];

const LEAD_LIST_FIELDS = ['id', 'company', 'contact_name', 'email', 'phone', 'stage', 'hot', 'value_pln',
  'probability', 'close_date', 'source', 'assigned_to_name', 'updated_at'];
const PARTNER_LIST_FIELDS = ['crm_uuid', 'company', 'status', 'manager_name', 'contract_value', 'churn_risk',
  'next_activity_type', 'next_activity_title', 'next_activity_at'];
const AGENDA_FIELDS = ['id', 'type', 'title', 'activity_at', 'status', 'source_type', 'source_id', 'source_name',
  'company', 'assigned_to_name'];

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const ADDS_DATA = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
// Overwrites existing values, so AI apps can ask the user first.
const CHANGES_DATA = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

// Claude's directory reads a tool's display name from annotations.title (the older place in
// the MCP spec), ChatGPT from title, so both carry the same name.
function registerTool(server, name, config, handler) {
  return server.registerTool(name, { ...config, annotations: { ...config.annotations, title: config.title } }, handler);
}

const PARTNER_CARD_FIELDS = ['company', 'status', 'nip', 'address', 'industry', 'website',
  'contact_name', 'contact_title', 'email', 'phone', 'contract_signed', 'contract_expires', 'contract_value', 'notes'];
const PROJECT_FIELDS = ['id', 'key', 'name', 'description', 'status', 'start_date', 'end_date', 'partner_name', 'lead_name'];
const PROJECT_TASK_FIELDS = ['id', 'task_number', 'name', 'description', 'status_id', 'start_date', 'end_date', 'assignees'];
const DOCUMENT_FIELDS = ['id', 'doc_number', 'name', 'doc_type', 'status', 'entities', 'contract_subject', 'signing_date',
  'expiration_date', 'owner_name', 'invoice_number', 'gross_amount', 'currency', 'payment_status'];

const LEAD_ID = z.number().int().positive().describe('Lead id from search_leads');
const PARTNER_ID = z.string().uuid().describe('crm_uuid from search_partners');
const PROJECT_ID = z.string().uuid().describe('Project id from search_projects');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const CONTACT_FIELDS = {
  contact_name: z.string().trim().max(200).optional(),
  contact_title: z.string().trim().max(200).optional().describe('Job title of the contact person'),
  email: z.string().email().optional(),
  phone: z.string().trim().max(50).optional(),
  industry: z.string().trim().max(200).optional(),
  website: z.string().url().optional(),
};
const LEAD_FIELDS = {
  ...CONTACT_FIELDS,
  value_pln: z.number().min(0).optional(),
  probability: z.number().int().min(0).max(100).optional(),
  close_date: DATE.optional().describe('Expected closing date, YYYY-MM-DD'),
  hot: z.boolean().optional(),
};
// source_type and source_id of a calendar item point at its lead or partner.
const ACTIVITY_OWNER = {
  source_type: z.enum(['lead', 'partner']),
  source_id: z.string().regex(/^(\d+|[0-9a-f-]{36})$/i).describe('Lead id, or crm_uuid of a partner'),
};
const ACTIVITY_TIME = z.string().datetime({ offset: true })
  .describe('With the time zone offset, e.g. 2026-12-07T10:00:00+01:00. Users are in Poland unless they say otherwise');
const NOTE_FIELDS = {
  title: z.string().trim().min(1).max(200).describe('Short title of the note'),
  text: z.string().trim().max(5000).optional().describe('Plain text of the note'),
};

const pickFields = (row, fields) =>
  Object.fromEntries(fields.filter((field) => row[field] !== undefined).map((field) => [field, row[field]]));

function timeZoneOffsetMs(timestamp, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(timestamp).map((p) => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(timestamp / 1000) * 1000;
}

// Midnight of a calendar date in the zone. Polish DST switches at 02:00/03:00,
// never at midnight, so one offset lookup is exact.
function zonedMidnight(year, month, day, timeZone) {
  const utcMidnight = Date.UTC(year, month - 1, day);
  return new Date(utcMidnight - timeZoneOffsetMs(utcMidnight, timeZone)).toISOString();
}

function dayAndMonthBounds(now = new Date(), timeZone = TIME_ZONE) {
  const [year, month, day] = new Intl.DateTimeFormat('en-CA', { timeZone }).format(now).split('-').map(Number);
  return {
    day_start: zonedMidnight(year, month, day, timeZone),
    day_end: zonedMidnight(year, month, day + 1, timeZone),
    month_start: zonedMidnight(year, month, 1, timeZone),
    month_end: zonedMidnight(year, month + 1, 1, timeZone),
  };
}

// The app shows activity text as HTML.
const toNoteActivity = ({ title, text }) => ({ type: 'note', title, body: text ? htmlText(text) : '' });

const activityOwnerPath = (sourceType, sourceId) => `/crm/${sourceType}s/${sourceId}`;

const asToolResult = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

// A failed call goes back to the model as a readable tool error, so it can
// explain it to the user, instead of a protocol error.
const toToolHandler = (fn) => async (args) => {
  try {
    return asToolResult(await fn(args));
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] };
  }
};

function registerLeadTools(server, api, canWrite) {
  registerTool(server, 'search_leads', {
    title: 'Search leads',
    description: 'Search leads visible to the user (own leads for a salesperson, the team for a manager). '
      + 'The search text matches company, contact, e-mail, NIP, phone, notes and tags. '
      + 'Archived leads are hidden unless stage is "archived".',
    inputSchema: {
      search: z.string().max(200).optional().describe('Free text, e.g. a company name or NIP'),
      stage: z.enum(LEAD_STAGES).optional(),
      hot: z.boolean().optional().describe('Only leads marked as hot'),
      mine: z.boolean().optional().describe('Only leads assigned to the signed-in user'),
      limit: z.number().int().min(1).max(LIST_LIMIT_MAX).default(20),
    },
    annotations: READ_ONLY,
  }, toToolHandler(async (args) => {
    const result = await api.get('/crm/leads', args);
    return { total: result.total, leads: result.data.map((lead) => pickFields(lead, LEAD_LIST_FIELDS)) };
  }));

  registerTool(server, 'get_lead', {
    title: 'Lead card',
    description: 'The full lead card: company data, contacts, stage, value, notes and activity history.',
    inputSchema: { lead_id: LEAD_ID },
    annotations: READ_ONLY,
  }, toToolHandler(({ lead_id: leadId }) => api.get(`/crm/leads/${leadId}`)));

  if (!canWrite) return;
  registerTool(server, 'create_lead', {
    title: 'New lead',
    description: 'Create a lead owned by the signed-in user. Search first, so the company is not added twice.',
    inputSchema: { company: z.string().trim().min(1).max(200), nip: z.string().trim().max(20).optional(), ...LEAD_FIELDS },
    annotations: ADDS_DATA,
  }, toToolHandler(async (lead) => pickFields(await api.post('/crm/leads', lead), LEAD_LIST_FIELDS)));

  registerTool(server, 'update_lead', {
    title: 'Change a lead',
    description: 'Change the stage or data of a lead. Send only the fields the user asked to change. '
      + 'A lead moves one stage at a time; a refused move answers with the allowed stages.',
    inputSchema: {
      lead_id: LEAD_ID,
      company: z.string().trim().min(1).max(200).optional(),
      stage: z.string().max(100).optional().describe('Stage key, as returned by search_leads'),
      lost_reason: z.string().trim().max(500).optional().describe('Only when the lead is lost'),
      ...LEAD_FIELDS,
    },
    annotations: CHANGES_DATA,
  }, toToolHandler(async ({ lead_id: leadId, ...changes }) =>
    pickFields(await api.patch(`/crm/leads/${leadId}`, changes), LEAD_LIST_FIELDS)));

  registerTool(server, 'add_lead_note', {
    title: 'Add a note to a lead',
    description: 'Add a note to the lead history as the signed-in user. Use only when the user asks to save something.',
    inputSchema: { lead_id: LEAD_ID, ...NOTE_FIELDS },
    annotations: ADDS_DATA,
  }, toToolHandler(async ({ lead_id: leadId, ...note }) => {
    // The activities route does not check the lead itself; the card does.
    const lead = await api.get(`/crm/leads/${leadId}`);
    const activity = await api.post(`/crm/leads/${leadId}/activities`, toNoteActivity(note));
    return { note_id: activity.id, lead_id: lead.id, company: lead.company };
  }));
}

function registerPartnerTools(server, api, canWrite) {
  registerTool(server, 'search_partners', {
    title: 'Search customers',
    description: 'Search partners (existing customers): status, account manager, contract value, '
      + 'churn risk and the next planned activity.',
    inputSchema: {
      search: z.string().max(200).optional(),
      status: z.enum(['active', 'inactive', 'churned']).optional(),
      limit: z.number().int().min(1).max(LIST_LIMIT_MAX).default(20),
    },
    annotations: READ_ONLY,
  }, toToolHandler(async (args) => {
    const result = await api.get('/crm/partners', args);
    return { total: result.total, partners: result.data.map((partner) => pickFields(partner, PARTNER_LIST_FIELDS)) };
  }));

  registerTool(server, 'get_partner', {
    title: 'Customer card',
    description: 'Company data, contact person and contract of one partner.',
    inputSchema: { partner_id: PARTNER_ID },
    annotations: READ_ONLY,
  }, toToolHandler(async ({ partner_id: partnerId }) =>
    ({ partner_id: partnerId, ...pickFields(await api.get(`/crm/partners/${partnerId}`), PARTNER_CARD_FIELDS) })));

  if (!canWrite) return;
  registerTool(server, 'update_partner', {
    title: 'Change a customer',
    description: 'Change the contact or company data of a partner. Send only the fields the user asked to change.',
    inputSchema: { partner_id: PARTNER_ID, address: z.string().trim().max(500).optional(), ...CONTACT_FIELDS },
    annotations: CHANGES_DATA,
  }, toToolHandler(async ({ partner_id: partnerId, ...changes }) =>
    ({ partner_id: partnerId, ...pickFields(await api.patch(`/crm/partners/${partnerId}`, changes), PARTNER_CARD_FIELDS) })));

  registerTool(server, 'add_partner_note', {
    title: 'Add a note to a customer',
    description: 'Add a note to the partner history as the signed-in user. Use only when the user asks to save something.',
    inputSchema: { partner_id: PARTNER_ID, ...NOTE_FIELDS },
    annotations: ADDS_DATA,
  }, toToolHandler(async ({ partner_id: partnerId, ...note }) => {
    const activity = await api.post(`/crm/partners/${partnerId}/activities`, toNoteActivity(note));
    return { note_id: activity.id, partner_id: partnerId };
  }));
}

function registerCalendarTools(server, api, { includesLeads, canWrite, userId }) {
  registerTool(server, 'get_my_day', {
    title: 'My day',
    description: "The signed-in user's day in CRMtree: today's meetings, calls and tasks and overdue items"
      + (includesLeads ? ', leads waiting for a reaction (unread messages, missed calls) and the KPIs of this month.' : '.'),
    annotations: READ_ONLY,
  }, toToolHandler(async () => {
    const today = await api.get('/crm/mobile/today', dayAndMonthBounds());
    return {
      agenda: today.agenda.map((item) => pickFields(item, AGENDA_FIELDS)),
      overdue: today.overdue.map((item) => pickFields(item, AGENDA_FIELDS)),
      ...(includesLeads && { attention: today.attention, kpis: today.kpis }),
    };
  }));

  registerTool(server, 'get_calendar', {
    title: 'Calendar',
    description: 'Dated meetings, calls and open tasks on leads and partners between two dates (both inclusive).',
    inputSchema: {
      date_from: DATE.describe('YYYY-MM-DD'),
      date_to: DATE.describe('YYYY-MM-DD, inclusive'),
    },
    annotations: READ_ONLY,
  }, toToolHandler(async (args) => {
    const items = await api.get('/crm/leads/calendar', args);
    return items.map((item) => pickFields(item, AGENDA_FIELDS));
  }));

  if (!canWrite) return;
  registerTool(server, 'add_activity', {
    title: 'Plan an activity',
    description: 'Plan a call, meeting or task for the signed-in user on a lead or a partner. Nobody is invited.',
    inputSchema: {
      ...ACTIVITY_OWNER,
      type: z.enum(['call', 'meeting', 'task']),
      title: NOTE_FIELDS.title,
      text: NOTE_FIELDS.text,
      activity_at: ACTIVITY_TIME,
      duration_min: z.number().int().min(5).max(1440).optional(),
    },
    annotations: ADDS_DATA,
  }, toToolHandler(async ({ source_type: sourceType, source_id: sourceId, text, ...activity }) => {
    // The partner route e-mails a calendar invitation to the customer.
    if (sourceType === 'partner' && activity.type === 'meeting') {
      throw new Error('Meetings with partners can only be added in CRMtree, because the customer gets an invitation.');
    }
    const path = activityOwnerPath(sourceType, sourceId);
    // The lead activities route does not check the lead itself; the card does.
    if (sourceType === 'lead') await api.get(path);
    const created = await api.post(`${path}/activities`, { ...activity, body: text ? htmlText(text) : '', assigned_to: userId });
    return pickFields(created, AGENDA_FIELDS);
  }));

  registerTool(server, 'update_activity', {
    title: 'Change an activity',
    description: 'Move a call, meeting or task to another time, rename it or close it. Ids come from get_my_day or get_calendar.',
    inputSchema: {
      ...ACTIVITY_OWNER,
      activity_id: z.number().int().positive(),
      title: NOTE_FIELDS.title.optional(),
      activity_at: ACTIVITY_TIME.optional(),
      status: z.enum(['open', 'closed']).optional(),
    },
    annotations: CHANGES_DATA,
  }, toToolHandler(async ({ source_type: sourceType, source_id: sourceId, activity_id: activityId, ...changes }) =>
    pickFields(await api.patch(`${activityOwnerPath(sourceType, sourceId)}/activities/${activityId}`, changes), AGENDA_FIELDS)));
}

function registerProjectTools(server, api, canWrite) {
  registerTool(server, 'search_projects', {
    title: 'Search projects',
    description: 'Projects the user can open.',
    inputSchema: {
      name: z.string().max(100).optional(),
      status: z.enum(['open', 'closed']).default('open'),
    },
    annotations: READ_ONLY,
  }, toToolHandler(async (args) => {
    const result = await api.get('/projects', args);
    return { total: result.total, projects: result.items.map((project) => pickFields(project, PROJECT_FIELDS)) };
  }));

  registerTool(server, 'get_project', {
    title: 'Project and its tasks',
    description: 'One project with its tasks and the list of task statuses (status_id of a task).',
    inputSchema: { project_id: PROJECT_ID },
    annotations: READ_ONLY,
  }, toToolHandler(async ({ project_id: projectId }) => {
    const [{ project }, tasks, { statuses }] = await Promise.all([
      api.get(`/projects/${projectId}`), api.get(`/projects/${projectId}/tasks`), api.get('/projects/config'),
    ]);
    return {
      ...pickFields(project, PROJECT_FIELDS),
      tasks: tasks.map((task) => pickFields(task, PROJECT_TASK_FIELDS)),
      statuses: statuses.map((status) => pickFields(status, ['id', 'name'])),
    };
  }));

  if (!canWrite) return;
  registerTool(server, 'create_project_task', {
    title: 'New project task',
    description: 'Add a task to a project. People are assigned in CRMtree.',
    inputSchema: {
      project_id: PROJECT_ID,
      name: z.string().trim().min(1).max(300),
      description: z.string().trim().max(5000).optional(),
      start_date: DATE.optional(),
      end_date: DATE.optional(),
    },
    annotations: ADDS_DATA,
  }, toToolHandler(async ({ project_id: projectId, ...task }) =>
    pickFields(await api.post(`/projects/${projectId}/tasks`, task), PROJECT_TASK_FIELDS)));

  registerTool(server, 'update_project_task_status', {
    title: 'Change a task status',
    description: 'Move a project task to another status.',
    inputSchema: {
      project_id: PROJECT_ID,
      task_id: z.string().uuid().describe('Task id from get_project'),
      status_id: z.string().uuid().describe('Status id from get_project'),
    },
    annotations: CHANGES_DATA,
  }, toToolHandler(async ({ project_id: projectId, task_id: taskId, status_id: statusId }) =>
    pickFields(await api.patch(`/projects/${projectId}/tasks/${taskId}`, { status_id: statusId }), PROJECT_TASK_FIELDS)));
}

function registerDocumentTools(server, api) {
  registerTool(server, 'search_documents', {
    title: 'Search documents',
    description: 'Contracts, invoices and other documents the user can open: number, parties, dates and status. '
      + 'The content of the files is not available.',
    inputSchema: {
      search: z.string().max(200).optional().describe('Name, number or company'),
      expiry_before: DATE.optional().describe('Expires on or before this day, YYYY-MM-DD'),
      expiry_after: DATE.optional(),
      limit: z.number().int().min(1).max(LIST_LIMIT_MAX).default(20),
    },
    annotations: READ_ONLY,
  }, toToolHandler(async (args) => {
    const result = await api.get('/documents', args);
    return { total: result.total, documents: result.data.map((document) => pickFields(document, DOCUMENT_FIELDS)) };
  }));
}

function registerCrmTools(server, api, { readable, writable, userId }) {
  const includesLeads = readable.includes('leads');
  if (includesLeads) registerLeadTools(server, api, writable.includes('leads'));
  if (readable.includes('partners')) registerPartnerTools(server, api, writable.includes('partners'));
  if (readable.includes('calendar')) {
    registerCalendarTools(server, api, { includesLeads, canWrite: writable.includes('calendar'), userId });
  }
  if (readable.includes('projects')) registerProjectTools(server, api, writable.includes('projects'));
  if (readable.includes('documents')) registerDocumentTools(server, api);
}

module.exports = { registerCrmTools, dayAndMonthBounds };
