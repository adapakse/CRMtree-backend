'use strict';

// Independent tests: indexing of incoming mail through the Outlook and Zoho
// processors (processOneMessage). The database is replaced by a small
// in-memory fake that understands only the statements these paths use.

const mockState = {};
const mockQuery = jest.fn();

jest.mock('../config/database', () => ({
  query: (...args) => mockQuery(...args),
  pool: { query: (...args) => mockQuery(...args) },
}));
jest.mock('../services/storageService', () => ({}));
jest.mock('../services/outlookService', () => ({ getAttachmentBuffer: jest.fn() }));
jest.mock('../services/zohoService', () => ({ getAttachmentBuffer: jest.fn() }));

const outlookProcessor = require('../services/outlookProcessor');
const zohoProcessor = require('../services/zohoProcessor');

const TENANT = 'T1';
const USER = 'U1';
const MAILBOX = 'jan.kowalski@acme.pl';

function normalize(sql) { return sql.replace(/\s+/g, ' ').trim(); }

function insertedColumns(sql) {
  const match = normalize(sql).match(/INSERT INTO mailbox_messages \(([^)]+)\)/);
  return match[1].split(',').map((column) => column.trim());
}

function resetState() {
  mockState.featureEnabled = true;
  mockState.noFeatureQueries = false;
  mockState.blocklist = [];
  mockState.leadsByEmail = {};      // email -> lead id
  mockState.threadLead = {};        // thread id -> lead id
  mockState.activities = [];        // inserted activity rows
  mockState.rows = new Map();       // unique key -> mailbox_messages row
  mockState.mailboxQueries = 0;
  mockState.failOnIndexInsert = false;
  mockState.failOnFeatureLookup = false;
}

function installFakeDb() {
  mockQuery.mockImplementation(async (rawSql, params = []) => {
    const sql = normalize(rawSql);
    if (/FROM tenant_features/.test(sql)) {
      if (mockState.failOnFeatureLookup) throw new Error('feature lookup down');
      return { rows: [{ is_enabled: mockState.featureEnabled }] };
    }
    if (/mailbox_(messages|blocklist)/.test(sql)) mockState.mailboxQueries += 1;
    if (/FROM mailbox_blocklist/.test(sql)) {
      return { rows: mockState.blocklist.map((pattern) => ({ pattern })) };
    }
    if (/^SELECT lead_id FROM crm_lead_activities WHERE gmail_thread_id/.test(sql)) {
      const fromActivities = mockState.activities.find((a) => a.thread === params[0]);
      const leadId = mockState.threadLead[params[0]] || (fromActivities && fromActivities.leadId);
      return { rows: leadId ? [{ lead_id: leadId }] : [] };
    }
    if (/^SELECT partner_id FROM crm_partner_activities/.test(sql)) return { rows: [] };
    if (/^SELECT id FROM crm_leads WHERE LOWER\(email\)/.test(sql)) {
      const id = mockState.leadsByEmail[params[0]];
      return { rows: id ? [{ id }] : [] };
    }
    if (/^INSERT INTO crm_lead_activities/.test(sql)) {
      if (mockState.activities.some((a) => a.messageId === params[5])) return { rows: [], rowCount: 0 };
      mockState.activities.push({ leadId: params[0], thread: params[4], messageId: params[5] });
      return { rows: [{ id: 1 }], rowCount: 1 };
    }
    if (/^INSERT INTO mailbox_messages/.test(sql)) {
      if (mockState.failOnIndexInsert) throw new Error('index table missing');
      const columns = insertedColumns(sql);
      const row = Object.fromEntries(columns.map((column, i) => [column, params[i]]));
      const key = `${row.mailbox_user_id}|${row.provider}|${row.provider_message_id}`;
      const existing = mockState.rows.get(key);
      if (!existing) { mockState.rows.set(key, row); return { rows: [], rowCount: 1 }; }
      if (row.classification === 'matched' && existing.classification !== 'matched') {
        mockState.rows.set(key, { ...existing, classification: 'matched', lead_id: row.lead_id });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  });
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockQuery.mockReset();
  resetState();
  installFakeDb();
});
afterEach(() => jest.restoreAllMocks());

const message = (overrides = {}) => ({
  id: 'MSG-1', threadId: 'THR-1', subject: 'Zapytanie ofertowe',
  from: 'Anna Nowak <anna@customer.pl>', to: MAILBOX, cc: '',
  body: '<p>Dzien dobry, prosze o oferte.</p>', date: '2026-12-01T10:00:00.000Z',
  attachments: [], ...overrides,
});

const indexedRows = () => [...mockState.rows.values()];

describe.each([
  ['outlook', outlookProcessor],
  ['zoho', zohoProcessor],
])('%s processOneMessage', (provider, processor) => {
  const run = (msg = message()) => processor.processOneMessage(msg, TENANT, USER, MAILBOX);

  test('an unknown sender is indexed as unknown and the old return value (false) is kept', async () => {
    const result = await run();
    expect(result).toBe(false);
    expect(indexedRows()).toHaveLength(1);
    expect(indexedRows()[0]).toMatchObject({
      tenant_id: TENANT, mailbox_user_id: USER, provider, provider_message_id: 'MSG-1',
      from_email: 'anna@customer.pl', classification: 'unknown',
    });
    expect(mockState.activities).toHaveLength(0);
  });

  test('a sender matching a lead still produces the activity AND a matched index row', async () => {
    mockState.leadsByEmail['anna@customer.pl'] = 7;
    const result = await run();
    expect(result).toBe(true);
    expect(mockState.activities).toHaveLength(1);
    expect(indexedRows()).toHaveLength(1);
    expect(indexedRows()[0]).toMatchObject({ classification: 'matched', lead_id: 7 });
  });

  test('a message in a thread already linked to a lead is indexed as matched', async () => {
    mockState.threadLead['THR-1'] = 9;
    await run();
    expect(indexedRows()[0]).toMatchObject({ classification: 'matched', lead_id: 9 });
  });

  test('processing the same unknown message twice yields one row', async () => {
    await run();
    await run();
    expect(indexedRows()).toHaveLength(1);
  });

  test('processing the same matched message twice yields one row and one activity', async () => {
    mockState.leadsByEmail['anna@customer.pl'] = 7;
    await run();
    await run();
    expect(indexedRows()).toHaveLength(1);
    expect(mockState.activities).toHaveLength(1);
  });

  test('re-processing never undoes a matched row', async () => {
    mockState.leadsByEmail['anna@customer.pl'] = 7;
    await run();
    mockState.leadsByEmail = {};
    mockState.threadLead = {};
    mockState.activities = [];
    await run();
    expect(indexedRows()[0].classification).toBe('matched');
  });

  test('module switched off: nothing is written to the index and the return value is unchanged', async () => {
    mockState.featureEnabled = false;
    mockState.leadsByEmail['anna@customer.pl'] = 7;
    expect(await run()).toBe(true);
    expect(indexedRows()).toHaveLength(0);
    expect(mockState.mailboxQueries).toBe(0);

    mockState.leadsByEmail = {};
    mockState.activities = [];
    expect(await run(message({ id: 'MSG-2', threadId: 'THR-2' }))).toBe(false);
    expect(indexedRows()).toHaveLength(0);
  });

  test('an indexing error does not make processOneMessage throw or change its return value', async () => {
    mockState.failOnIndexInsert = true;
    await expect(run()).resolves.toBe(false);

    mockState.leadsByEmail['anna@customer.pl'] = 7;
    await expect(run(message({ id: 'MSG-2', threadId: 'THR-2' }))).resolves.toBe(true);
    expect(mockState.activities).toHaveLength(1);
  });

  test('a failing feature lookup does not break the sync either', async () => {
    mockState.failOnFeatureLookup = true;
    await expect(run()).resolves.toBe(false);
  });

  test('the owner\'s own outgoing mail is not indexed', async () => {
    await run(message({ from: `Jan Kowalski <${MAILBOX}>` }));
    await run(message({ id: 'MSG-2', from: MAILBOX.toUpperCase() }));
    expect(indexedRows()).toHaveLength(0);
  });

  test('display name with a comma is parsed: address lowercased, name kept', async () => {
    await run(message({ from: '"Nowak, Jan" <Jan@X.PL>' }));
    expect(indexedRows()[0]).toMatchObject({ from_email: 'jan@x.pl', from_name: 'Nowak, Jan' });
  });

  test('a message without a usable sender is not indexed and does not throw', async () => {
    await expect(run(message({ from: '' }))).resolves.toBe(false);
    await expect(run(message({ id: 'MSG-2', from: undefined }))).resolves.toBe(false);
    await expect(run(message({ id: 'MSG-3', from: 'not an address' }))).resolves.toBe(false);
    expect(indexedRows()).toHaveLength(0);
  });

  test('a no-reply sender is stored as ignored, a colleague as internal', async () => {
    await run(message({ id: 'A', from: 'noreply@shop.com' }));
    await run(message({ id: 'B', from: 'anna@acme.pl' }));
    const byId = Object.fromEntries(indexedRows().map((row) => [row.provider_message_id, row.classification]));
    expect(byId).toEqual({ A: 'ignored', B: 'internal' });
  });

  test('the owner\'s blocklist is applied (address and domain)', async () => {
    mockState.blocklist = ['customer.pl'];
    await run();
    expect(indexedRows()[0].classification).toBe('ignored');
  });

  test('a blocked sender that is a known lead is still matched', async () => {
    mockState.blocklist = ['customer.pl'];
    mockState.leadsByEmail['anna@customer.pl'] = 7;
    await run();
    expect(indexedRows()[0].classification).toBe('matched');
  });

  test('bulk mail (List-Unsubscribe) is stored as ignored', async () => {
    await run(message({ headers: { 'list-unsubscribe': '<mailto:u@x.com>' } }));
    expect(indexedRows()[0].classification).toBe('ignored');
  });

  test('only metadata is stored: the snippet is short and has no markup', async () => {
    const longBody = `<p>${'Lorem ipsum '.repeat(200)}</p><style>p{color:red}</style>`;
    await run(message({ body: longBody }));
    const { snippet } = indexedRows()[0];
    expect(snippet.length).toBeLessThanOrEqual(500);
    expect(snippet).not.toMatch(/<[a-z]/i);
    expect(snippet).not.toMatch(/color:red/);
    expect(Object.keys(indexedRows()[0])).not.toEqual(expect.arrayContaining(['body']));
  });

  test('indexing never logs the subject or the sender address', async () => {
    mockState.failOnIndexInsert = true;
    await run(message({ subject: 'SECRET-SUBJECT-XYZ', from: 'secret.person@customer.pl' }));
    const logged = console.error.mock.calls.flat().join(' ');
    expect(logged).not.toContain('SECRET-SUBJECT-XYZ');
    expect(logged).not.toContain('secret.person@customer.pl');
  });
});
