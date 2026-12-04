'use strict';
// ─────────────────────────────────────────────────────────────────
// services/mcp/mcpTools.js — the tools CRMtree offers to AI assistants
// (Claude, ChatGPT) over MCP. The company chooses the modules and whether
// assistants may write (mcpConfigService); writing is limited to adding
// notes — no tool may edit, delete or send anything.
//
// Every tool works through the same endpoints as the mobile app
// (src/openapi/mobile-v1.yaml), so visibility rules (own leads for a
// salesperson, the team for a manager, substitutions, module grants) stay
// in one place. `api` (get/post) is supplied by routes/mcp.js.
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

const LEAD_ID = z.number().int().positive().describe('Lead id from search_leads');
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
  server.registerTool('search_leads', {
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

  server.registerTool('get_lead', {
    title: 'Lead card',
    description: 'The full lead card: company data, contacts, stage, value, notes and activity history.',
    inputSchema: { lead_id: LEAD_ID },
    annotations: READ_ONLY,
  }, toToolHandler(({ lead_id: leadId }) => api.get(`/crm/leads/${leadId}`)));

  if (!canWrite) return;
  server.registerTool('add_lead_note', {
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
  server.registerTool('search_partners', {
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

  if (!canWrite) return;
  server.registerTool('add_partner_note', {
    title: 'Add a note to a customer',
    description: 'Add a note to the partner history as the signed-in user. Use only when the user asks to save something.',
    inputSchema: { partner_id: z.string().uuid().describe('crm_uuid from search_partners'), ...NOTE_FIELDS },
    annotations: ADDS_DATA,
  }, toToolHandler(async ({ partner_id: partnerId, ...note }) => {
    const activity = await api.post(`/crm/partners/${partnerId}/activities`, toNoteActivity(note));
    return { note_id: activity.id, partner_id: partnerId };
  }));
}

function registerCalendarTools(server, api, { includesLeads }) {
  server.registerTool('get_my_day', {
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

  server.registerTool('get_calendar', {
    title: 'Calendar',
    description: 'Dated meetings, calls and open tasks on leads and partners between two dates (both inclusive).',
    inputSchema: {
      date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD'),
      date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD, inclusive'),
    },
    annotations: READ_ONLY,
  }, toToolHandler(async (args) => {
    const items = await api.get('/crm/leads/calendar', args);
    return items.map((item) => pickFields(item, AGENDA_FIELDS));
  }));
}

function registerCrmTools(server, api, { modules, canWrite }) {
  const includesLeads = modules.includes('leads');
  if (includesLeads) registerLeadTools(server, api, canWrite);
  if (modules.includes('partners')) registerPartnerTools(server, api, canWrite);
  if (modules.includes('calendar')) registerCalendarTools(server, api, { includesLeads });
}

module.exports = { registerCrmTools, dayAndMonthBounds };
