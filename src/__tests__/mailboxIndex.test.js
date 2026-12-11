'use strict';

// Inbox module — what the processors write to the index (no real database):
//  - an unknown sender is indexed (it used to be dropped),
//  - a matched message is still recorded by the processor and indexed as matched,
//  - processing the same message twice does not add a second row,
//  - nothing is indexed when the tenant does not have the module,
//  - an indexing failure never breaks the sync.

const mockPoolQuery = jest.fn();
const mockIsFeatureEnabled = jest.fn();
jest.mock('../config/database', () => ({ pool: { query: mockPoolQuery } }));
jest.mock('../middleware/crm-rbac', () => ({ isFeatureEnabled: mockIsFeatureEnabled }));
jest.mock('../services/emailContactSync', () => ({
  parseEmailHeader: (header) => {
    const match = String(header || '').match(/^(.*?)\s*<([^>]+)>$/);
    return match
      ? { name: match[1].trim(), email: match[2].toLowerCase() }
      : { name: '', email: String(header || '').toLowerCase() };
  },
  autoSaveLeadContacts: jest.fn(),
  autoSavePartnerContacts: jest.fn(),
  storeAttachment: jest.fn(),
}));
jest.mock('../services/outlookService', () => ({ getAttachmentBuffer: jest.fn() }));

const { processOneMessage } = require('../services/outlookProcessor');
const { indexIncomingMessage, buildSnippet } = require('../services/mailboxIndexService');

const TENANT = 'T1';
const USER = 'U1';
const MAILBOX = 'anna@acme.pl';

let indexRows;          // provider_message_id → inserted row params
let leadActivities;     // activities the processor wrote
let knownLeadEmails;
let blocklist;

const message = (overrides = {}) => ({
  id: 'M1', threadId: 'TH1', subject: 'Zapytanie', from: 'Jan Nowak <jan@klient.pl>',
  to: MAILBOX, cc: '', date: '2026-12-01T10:00:00.000Z', snippet: 'Dzień dobry', body: '', attachments: [],
  headers: {}, ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  indexRows = new Map();
  leadActivities = [];
  knownLeadEmails = new Set();
  blocklist = [];
  mockIsFeatureEnabled.mockResolvedValue(true);

  mockPoolQuery.mockImplementation(async (sql, params = []) => {
    const statement = sql.replace(/\s+/g, ' ').trim();
    if (/^SELECT lead_id FROM crm_lead_activities WHERE gmail_thread_id/.test(statement)) {
      const activity = leadActivities.find((row) => row.threadId === params[0]);
      return { rows: activity ? [{ lead_id: activity.leadId }] : [] };
    }
    if (/^SELECT partner_id FROM crm_partner_activities/.test(statement)) return { rows: [] };
    if (/^SELECT id FROM crm_leads WHERE LOWER\(email\)/.test(statement)) {
      return { rows: knownLeadEmails.has(params[0]) ? [{ id: 7 }] : [] };
    }
    if (/^INSERT INTO crm_lead_activities/.test(statement)) {
      leadActivities.push({ leadId: params[0], threadId: params[4], messageId: params[5] });
      return { rowCount: 1, rows: [{ id: 1 }] };
    }
    if (/^SELECT pattern FROM mailbox_blocklist/.test(statement)) {
      return { rows: blocklist.map((pattern) => ({ pattern })) };
    }
    if (/^INSERT INTO mailbox_messages/.test(statement)) {
      const providerMessageId = params[3];
      const existing = indexRows.get(providerMessageId);
      const incoming = { classification: params[14], leadId: params[15], fromEmail: params[6], snippet: params[11] };
      if (!existing) { indexRows.set(providerMessageId, incoming); return { rowCount: 1 }; }
      if (incoming.classification === 'matched' && existing.classification !== 'matched') {
        indexRows.set(providerMessageId, { ...existing, ...incoming });
        return { rowCount: 1 };
      }
      return { rowCount: 0 };
    }
    return { rows: [], rowCount: 0 };
  });
});

afterEach(() => jest.restoreAllMocks());

describe('processor + index', () => {
  test('a message from an unknown sender is indexed as a lead candidate', async () => {
    const isRecorded = await processOneMessage(message(), TENANT, USER, MAILBOX);

    expect(isRecorded).toBe(false);
    expect(leadActivities).toHaveLength(0);
    expect(indexRows.get('M1')).toMatchObject({ classification: 'unknown', leadId: null, fromEmail: 'jan@klient.pl' });
  });

  test('a message from a known lead still creates the activity and is indexed as matched', async () => {
    knownLeadEmails.add('jan@klient.pl');

    const isRecorded = await processOneMessage(message(), TENANT, USER, MAILBOX);

    expect(isRecorded).toBe(true);
    expect(leadActivities).toEqual([{ leadId: 7, threadId: 'TH1', messageId: 'M1' }]);
    expect(indexRows.get('M1')).toMatchObject({ classification: 'matched', leadId: 7 });
  });

  test('processing the same message again does not add a second index row', async () => {
    await processOneMessage(message(), TENANT, USER, MAILBOX);
    await processOneMessage(message(), TENANT, USER, MAILBOX);

    expect(indexRows.size).toBe(1);
  });

  test('a colleague from the own domain is indexed as internal, a newsletter as ignored', async () => {
    await processOneMessage(message({ id: 'M2', threadId: 'TH2', from: 'ola@acme.pl' }), TENANT, USER, MAILBOX);
    await processOneMessage(
      message({ id: 'M3', threadId: 'TH3', headers: { 'list-unsubscribe': '<https://x.pl/u>' } }), TENANT, USER, MAILBOX,
    );

    expect(indexRows.get('M2').classification).toBe('internal');
    expect(indexRows.get('M3').classification).toBe('ignored');
  });

  test('a sender on the owner\'s blocklist is indexed as ignored', async () => {
    blocklist = ['klient.pl'];

    await processOneMessage(message(), TENANT, USER, MAILBOX);

    expect(indexRows.get('M1').classification).toBe('ignored');
  });
});

describe('indexIncomingMessage', () => {
  const input = (msg) => ({ provider: 'outlook', msg, tenantId: TENANT, userId: USER, mailboxEmail: MAILBOX });

  test('writes nothing when the tenant does not have the Inbox module', async () => {
    mockIsFeatureEnabled.mockResolvedValue(false);

    expect(await indexIncomingMessage(input(message()))).toBe(false);
    expect(indexRows.size).toBe(0);
  });

  test('the owner\'s own outgoing message is not indexed', async () => {
    expect(await indexIncomingMessage(input(message({ from: MAILBOX })))).toBe(false);
    expect(await indexIncomingMessage(input(message({ isOutgoing: true })))).toBe(false);
    expect(indexRows.size).toBe(0);
  });

  test('a database failure is swallowed — the sync must go on', async () => {
    mockPoolQuery.mockRejectedValue(new Error('connection lost'));

    await expect(indexIncomingMessage(input(message()))).resolves.toBe(false);
  });
});

describe('buildSnippet', () => {
  test('strips HTML and keeps at most 300 characters', () => {
    expect(buildSnippet({ body: '<p>Dzień&nbsp;dobry,<br>  proszę o ofertę.</p>' })).toBe('Dzień dobry, proszę o ofertę.');
    expect(buildSnippet({ snippet: 'x'.repeat(400) })).toHaveLength(300);
    expect(buildSnippet({})).toBeNull();
  });
});
