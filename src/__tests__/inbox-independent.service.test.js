'use strict';

// Independent tests of mailboxService with a mocked database, provider and lead creation.

const mockQuery = jest.fn();
const mockProviderGetMessage = jest.fn();
const mockCreateLead = jest.fn();

jest.mock('../config/database', () => {
  const run = (...args) => mockQuery(...args);
  return {
    query: run,
    transaction: async (fn) => fn({ query: run }),
    getClient: jest.fn(),
    healthCheck: jest.fn(),
    pool: { query: run },
  };
});
jest.mock('../config/email-providers', () => ({
  EMAIL_PROVIDERS: {
    gmail: { service: { getMessage: (...a) => mockProviderGetMessage(...a) } },
    outlook: { service: { getMessage: (...a) => mockProviderGetMessage(...a) } },
  },
}));
jest.mock('../services/leadCreateService', () => ({
  createLead: (...a) => mockCreateLead(...a),
  LEAD_CREATE_ERRORS: {},
}));

const service = require('../services/mailboxService');

const TENANT = 'T1';
const ME = 'USER-ME';
const SOMEONE_ELSE = 'USER-OTHER';
const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();

let db;

function ownMessage(overrides = {}) {
  return {
    id: 'M1', tenant_id: TENANT, mailbox_user_id: ME, provider: 'gmail',
    provider_message_id: 'PM1', provider_folder_id: null, thread_id: 'TH1',
    from_email: 'anna@acme-group.pl', from_name: 'Anna Nowak', subject: 'Oferta', snippet: 'Dzien dobry',
    received_at: '2026-12-01T10:00:00Z', is_read: false, has_attachments: false,
    classification: 'unknown', lead_id: null, partner_id: null, ...overrides,
  };
}

function resetDb() {
  db = {
    messages: [ownMessage()],
    existing: null,            // record the fake finds for "sender already in CRM"
    leads: [],                 // { id, tenant_id, company, owner_id }
    partners: [],
    toMove: [],                // rows for the "messages of this sender" select
    unknownCandidates: [],
    settings: [],
    blocklistDeleteCount: 1,
  };
}

function installFakeDb() {
  mockQuery.mockImplementation(async (rawSql, params = []) => {
    const sql = normalize(rawSql);
    if (/FROM mailbox_messages m LEFT JOIN crm_leads l .* WHERE m\.id = \$1 AND m\.mailbox_user_id = \$2/.test(sql)) {
      const row = db.messages.find((m) => m.id === params[0] && m.mailbox_user_id === params[1]);
      return { rows: row ? [row] : [] };
    }
    if (/SELECT COUNT\(\*\)::int AS total/.test(sql)) return { rows: [{ total: 3 }] };
    if (/^SELECT m\.id, m\.provider/.test(sql)) return { rows: [ownMessage()] };
    if (/FROM \( SELECT 'lead' AS record_type/.test(sql)) return { rows: db.existing ? [db.existing] : [] };
    if (/^SELECT id, company, assigned_to AS owner_id FROM crm_leads WHERE id = \$1 AND tenant_id = \$2/.test(sql)) {
      const lead = db.leads.find((l) => l.id === params[0] && l.tenant_id === params[1]);
      return { rows: lead ? [{ id: lead.id, company: lead.company, owner_id: lead.owner_id }] : [] };
    }
    if (/^SELECT id, company, manager_id AS owner_id FROM crm_partners WHERE id = \$1 AND tenant_id = \$2/.test(sql)) {
      const partner = db.partners.find((p) => p.id === params[0] && p.tenant_id === params[1]);
      return { rows: partner ? [{ id: partner.id, company: partner.company, owner_id: partner.owner_id }] : [] };
    }
    if (/^SELECT id, provider_message_id, thread_id, subject, snippet, received_at, is_read FROM mailbox_messages/.test(sql)) {
      return { rows: db.toMove };
    }
    if (/^SELECT id, from_email FROM mailbox_messages/.test(sql)) return { rows: db.unknownCandidates };
    if (/^SELECT key, value FROM app_settings/.test(sql)) return { rows: db.settings };
    if (/^INSERT INTO mailbox_blocklist/.test(sql)) {
      return { rows: [{ id: 'B1', pattern: params[2], created_at: 'now' }] };
    }
    if (/^DELETE FROM mailbox_blocklist/.test(sql)) return { rowCount: db.blocklistDeleteCount, rows: [] };
    if (/^SELECT id, pattern, created_at FROM mailbox_blocklist/.test(sql)) return { rows: [{ id: 'B1', pattern: 'x.pl' }] };
    return { rows: [], rowCount: 0 };
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  resetDb();
  installFakeDb();
  mockProviderGetMessage.mockResolvedValue({ cleanBody: 'Hello', quotedBody: 'Quoted', attachments: [{ filename: 'a.pdf', mimeType: 'application/pdf', attachmentId: 'secret-id' }] });
  mockCreateLead.mockImplementation(async ({ fields }) => ({ id: 'LEAD-NEW', company: fields.company }));
});
afterEach(() => jest.restoreAllMocks());

const sqlCalls = (regex) => mockQuery.mock.calls.filter(([sql]) => regex.test(normalize(sql)));
const canOperate = jest.fn((ownerId) => ownerId === ME);
const NOT_FOUND = { status: 404, code: service.ERRORS.NOT_FOUND };

// ── Privacy: every statement is restricted to the caller's mailbox ──────────

describe('mailbox privacy', () => {
  test('listMessages filters by the calling user in both the count and the page query', async () => {
    const result = await service.listMessages({ userId: ME, view: 'all', page: 2, pageSize: 10 });
    expect(result).toMatchObject({ total: 3, page: 2, page_size: 10 });
    expect(Array.isArray(result.items)).toBe(true);
    expect(mockQuery.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [sql, params] of mockQuery.mock.calls) {
      expect(normalize(sql)).toMatch(/mailbox_user_id = \$1/);
      expect(params[0]).toBe(ME);
    }
  });

  test('listMessages page 2 with page size 10 skips 10 rows', async () => {
    await service.listMessages({ userId: ME, page: 2, pageSize: 10 });
    const [, params] = sqlCalls(/LIMIT/)[0];
    expect(params.slice(-2)).toEqual([10, 10]);
  });

  test('the search term is passed as a parameter, never concatenated into SQL, and LIKE wildcards are escaped', async () => {
    await service.listMessages({ userId: ME, search: "x'; DROP TABLE mailbox_messages; --%_" });
    for (const [sql, params] of mockQuery.mock.calls) {
      expect(sql).not.toContain('DROP TABLE');
      expect(params.some((p) => typeof p === 'string' && p.includes('DROP TABLE'))).toBe(true);
    }
    const searchParam = mockQuery.mock.calls[0][1].find((p) => typeof p === 'string' && p.includes('DROP'));
    expect(searchParam).toContain('\\%');
    expect(searchParam).toContain('\\_');
  });

  test('"unknown" and "linked" views restrict classification, still within the user', async () => {
    await service.listMessages({ userId: ME, view: 'unknown' });
    expect(normalize(mockQuery.mock.calls[0][0])).toMatch(/classification = 'unknown'/);
    mockQuery.mockClear();
    await service.listMessages({ userId: ME, view: 'linked' });
    expect(normalize(mockQuery.mock.calls[0][0])).toMatch(/classification = 'matched'/);
  });

  test('getCounts is restricted to the user', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ unread_unknown: 2, unknown: 5 }] });
    await expect(service.getCounts(ME)).resolves.toEqual({ unread_unknown: 2, unknown: 5 });
    expect(mockQuery.mock.calls[0][1]).toEqual([ME]);
    expect(normalize(mockQuery.mock.calls[0][0])).toMatch(/mailbox_user_id = \$1/);
  });

  test('getMessage of another user yields "not found" and the provider is never called', async () => {
    await expect(service.getMessage('M1', SOMEONE_ELSE)).rejects.toMatchObject(NOT_FOUND);
    expect(mockProviderGetMessage).not.toHaveBeenCalled();
    expect(sqlCalls(/^UPDATE mailbox_messages/)).toHaveLength(0);
  });

  test('getMessage of an unknown id yields "not found"', async () => {
    await expect(service.getMessage('NOPE', ME)).rejects.toMatchObject(NOT_FOUND);
  });

  test('getMessage returns live content, marks the row read for this user and hides internal columns', async () => {
    const result = await service.getMessage('M1', ME);
    expect(mockProviderGetMessage).toHaveBeenCalledWith(ME, 'PM1', undefined);
    expect(result).toMatchObject({ id: 'M1', body: 'Hello', quoted_body: 'Quoted', is_read: true });
    expect(result.attachments).toEqual([{ filename: 'a.pdf', mime_type: 'application/pdf' }]);
    expect(result).not.toHaveProperty('tenant_id');
    expect(result).not.toHaveProperty('mailbox_user_id');
    expect(result).not.toHaveProperty('provider_message_id');
    const [update] = sqlCalls(/^UPDATE mailbox_messages SET is_read/);
    expect(update[1]).toEqual(['M1', ME]);
  });

  test('a provider failure becomes a 502 error that does not leak the provider message', async () => {
    mockProviderGetMessage.mockRejectedValue(new Error('token abc123 expired'));
    const error = await service.getMessage('M1', ME).catch((e) => e);
    expect(error.status).toBe(502);
    expect(error.message).not.toContain('abc123');
    expect(sqlCalls(/^UPDATE mailbox_messages SET is_read/)).toHaveLength(0);
  });

  test('dismissMessage of another user: not found, no UPDATE', async () => {
    await expect(service.dismissMessage('M1', SOMEONE_ELSE)).rejects.toMatchObject(NOT_FOUND);
    expect(sqlCalls(/^UPDATE mailbox_messages/)).toHaveLength(0);
  });

  test('dismissMessage updates only the caller\'s row', async () => {
    await service.dismissMessage('M1', ME);
    const [[sql, params]] = sqlCalls(/^UPDATE mailbox_messages SET classification = 'dismissed'/);
    expect(normalize(sql)).toMatch(/mailbox_user_id = \$2/);
    expect(params).toEqual(['M1', ME]);
  });

  test('dismissing an already linked message is refused', async () => {
    db.messages = [ownMessage({ classification: 'matched', lead_id: 5 })];
    await expect(service.dismissMessage('M1', ME)).rejects.toMatchObject({ status: 409 });
  });

  test('getLeadDraft, createLeadFromMessage and linkMessageToRecord all report another user\'s message as not found', async () => {
    db.leads = [{ id: 'L1', tenant_id: TENANT, company: 'X', owner_id: ME }];
    await expect(service.getLeadDraft({ messageId: 'M1', userId: SOMEONE_ELSE, tenantId: TENANT, canOperateForOwner: canOperate }))
      .rejects.toMatchObject(NOT_FOUND);
    await expect(service.createLeadFromMessage({
      messageId: 'M1', fields: { company: 'X' }, user: { id: SOMEONE_ELSE }, tenantId: TENANT, isCrmManager: true, canOperateForOwner: () => true,
    })).rejects.toMatchObject(NOT_FOUND);
    await expect(service.linkMessageToRecord({
      messageId: 'M1', leadId: 'L1', userId: SOMEONE_ELSE, tenantId: TENANT, canOperateForOwner: () => true,
    })).rejects.toMatchObject(NOT_FOUND);
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(sqlCalls(/^UPDATE mailbox_messages/)).toHaveLength(0);
    expect(sqlCalls(/^INSERT INTO crm_lead_activities/)).toHaveLength(0);
  });

  test('moving a sender\'s messages only selects the caller\'s mailbox', async () => {
    db.leads = [{ id: 'L1', tenant_id: TENANT, company: 'X', owner_id: ME }];
    await service.linkMessageToRecord({ messageId: 'M1', leadId: 'L1', userId: ME, tenantId: TENANT, canOperateForOwner: canOperate });
    const [[sql, params]] = sqlCalls(/^SELECT id, provider_message_id, thread_id/);
    expect(normalize(sql)).toMatch(/mailbox_user_id = \$1/);
    expect(params[0]).toBe(ME);
  });

  test('blocklist operations are scoped to the user', async () => {
    await service.listBlocklist(ME);
    expect(mockQuery.mock.calls[0][1]).toEqual([ME]);
    mockQuery.mockClear();

    await expect(service.removeFromBlocklist('B1', ME)).resolves.toBe(true);
    expect(mockQuery.mock.calls[0][1]).toEqual(['B1', ME]);
    expect(normalize(mockQuery.mock.calls[0][0])).toMatch(/user_id = \$2/);

    db.blocklistDeleteCount = 0;
    await expect(service.removeFromBlocklist('B1', SOMEONE_ELSE)).resolves.toBe(false);
  });

  test('deleteUserIndex deletes only the given user\'s index', async () => {
    await service.deleteUserIndex(ME);
    const deletes = sqlCalls(/^DELETE FROM/);
    expect(deletes.length).toBeGreaterThan(0);
    for (const [, params] of deletes) expect(params).toEqual([ME]);
    expect(deletes.some(([sql]) => /mailbox_messages/.test(sql))).toBe(true);
    expect(deletes.some(([sql]) => /mailbox_blocklist/.test(sql))).toBe(false);
  });
});

// ── Lead draft ───────────────────────────────────────────────────────────────

describe('getLeadDraft', () => {
  const draftFor = (overrides) => {
    db.messages = [ownMessage(overrides)];
    return service.getLeadDraft({ messageId: 'M1', userId: ME, tenantId: TENANT, canOperateForOwner: canOperate });
  };

  test('company sender: name from domain, website, source "email", assigned to the caller', async () => {
    const { draft, existing_record: existing } = await draftFor({});
    expect(draft).toMatchObject({
      company: 'Acme Group', contact_name: 'Anna Nowak', email: 'anna@acme-group.pl',
      website: 'acme-group.pl', source: 'email', assigned_to: ME,
    });
    expect(draft.notes).toContain('Oferta');
    expect(existing).toBeNull();
  });

  test('free-domain sender: company is the sender\'s name, no website, no duplicate lookup', async () => {
    db.existing = { record_type: 'lead', record_id: '1', company: 'Should not match', owner_id: SOMEONE_ELSE, owner_name: 'Bob' };
    const { draft, existing_record: existing } = await draftFor({ from_email: 'anna.nowak@gmail.com' });
    expect(draft.company).toBe('Anna Nowak');
    expect(draft.website).toBeNull();
    expect(existing).toBeNull();
    expect(sqlCalls(/SELECT 'lead' AS record_type/)).toHaveLength(0);
  });

  test('existing record of another salesperson: owner name shown, record id hidden', async () => {
    db.existing = { record_type: 'lead', record_id: 'LEAD-77', company: 'Acme Group', owner_id: SOMEONE_ELSE, owner_name: 'Bob Seller' };
    const { existing_record: existing } = await draftFor({});
    expect(existing).toMatchObject({ record_type: 'lead', owner_name: 'Bob Seller', company: 'Acme Group' });
    expect(existing.record_id).toBeNull();
    expect(JSON.stringify(existing)).not.toContain('LEAD-77');
  });

  test('existing record the caller can operate on: id exposed', async () => {
    db.existing = { record_type: 'partner', record_id: 'P-1', company: 'Acme Group', owner_id: ME, owner_name: 'Me' };
    const { existing_record: existing } = await draftFor({});
    expect(existing).toMatchObject({ record_type: 'partner', record_id: 'P-1' });
  });

  test('the duplicate lookup is tenant-scoped', async () => {
    await draftFor({});
    const [[, params]] = sqlCalls(/SELECT 'lead' AS record_type/);
    expect(params[0]).toBe(TENANT);
    expect(params[1]).toContain('acme-group.pl');
  });
});

// ── Create lead from message ─────────────────────────────────────────────────

describe('createLeadFromMessage', () => {
  const create = (overrides = {}) => service.createLeadFromMessage({
    messageId: 'M1', fields: { company: 'Acme Group' }, user: { id: ME }, tenantId: TENANT,
    isCrmManager: false, canOperateForOwner: canOperate, ipAddress: '1.2.3.4', ...overrides,
  });

  test('refuses when the sender\'s company is already in CRM, naming the owner but hiding the id', async () => {
    db.existing = { record_type: 'lead', record_id: 'LEAD-77', company: 'Acme Group', owner_id: SOMEONE_ELSE, owner_name: 'Bob Seller' };
    const error = await create().catch((e) => e);
    expect(error.status).toBe(409);
    expect(error.code).toBe(service.ERRORS.DUPLICATE_SENDER);
    expect(error.details.existing_record).toMatchObject({ owner_name: 'Bob Seller', record_id: null });
    expect(JSON.stringify(error.details)).not.toContain('LEAD-77');
    expect(mockCreateLead).not.toHaveBeenCalled();
    expect(sqlCalls(/^UPDATE mailbox_messages/)).toHaveLength(0);
  });

  test('when the caller may operate on the existing record its id is given', async () => {
    db.existing = { record_type: 'lead', record_id: 'LEAD-77', company: 'Acme Group', owner_id: ME, owner_name: 'Me' };
    const error = await create().catch((e) => e);
    expect(error.status).toBe(409);
    expect(error.details.existing_record.record_id).toBe('LEAD-77');
  });

  test('a free-domain sender never counts as "same company": the lead is created', async () => {
    db.messages = [ownMessage({ from_email: 'someone@gmail.com' })];
    db.existing = { record_type: 'lead', record_id: 'LEAD-77', company: 'Other gmail user', owner_id: SOMEONE_ELSE, owner_name: 'Bob' };
    await expect(create()).resolves.toMatchObject({ lead: { id: 'LEAD-NEW' } });
    expect(mockCreateLead).toHaveBeenCalled();
  });

  test('creates the lead through createLeadService with the caller\'s identity and defaults from the message', async () => {
    await create({ fields: { company: 'Acme Group' }, isCrmManager: true });
    expect(mockCreateLead).toHaveBeenCalledTimes(1);
    const args = mockCreateLead.mock.calls[0][0];
    expect(args).toMatchObject({ user: { id: ME }, tenantId: TENANT, isCrmManager: true, ipAddress: '1.2.3.4' });
    expect(args.fields).toMatchObject({ company: 'Acme Group', email: 'anna@acme-group.pl', source: 'email' });
    expect(args.client).toBeDefined();
  });

  test('explicit email and source from the form are kept', async () => {
    await create({ fields: { company: 'Acme', email: 'other@acme-group.pl', source: 'referral' } });
    expect(mockCreateLead.mock.calls[0][0].fields).toMatchObject({ email: 'other@acme-group.pl', source: 'referral' });
  });

  test('moves the sender\'s messages and whole threads onto the new lead and marks them matched', async () => {
    db.toMove = [
      { id: 'M1', provider_message_id: 'PM1', thread_id: 'TH1', subject: 'Oferta', snippet: 's', received_at: '2026-12-01' },
      { id: 'M2', provider_message_id: 'PM2', thread_id: 'TH1', subject: 'Re: Oferta', snippet: 's', received_at: '2026-12-02' },
      { id: 'M3', provider_message_id: 'PM3', thread_id: 'TH2', subject: 'Inne', snippet: 's', received_at: '2026-12-03' },
    ];
    const result = await create();
    expect(result.moved_messages).toBe(3);
    expect(sqlCalls(/^INSERT INTO crm_lead_activities/)).toHaveLength(2); // one activity per thread
    // One UPDATE per message: a thread already on another record keeps that record.
    const updates = sqlCalls(/^UPDATE mailbox_messages SET classification = 'matched'/);
    expect(updates.map(([, params]) => params[0])).toEqual(['M1', 'M2', 'M3']);
    const updateParams = updates[0][1];
    expect(updateParams[1]).toBe('LEAD-NEW');
    for (const [, params] of sqlCalls(/^INSERT INTO crm_lead_activities/)) {
      expect(params[0]).toBe('LEAD-NEW');
      expect(params).toContain(ME);
      expect(params).toContain(TENANT);
    }
  });

  test('an already linked message cannot create a second lead', async () => {
    db.messages = [ownMessage({ classification: 'matched', lead_id: 3 })];
    await expect(create()).rejects.toMatchObject({ status: 409, code: service.ERRORS.ALREADY_LINKED });
    expect(mockCreateLead).not.toHaveBeenCalled();
  });

  test('if lead creation fails (e.g. duplicate NIP) no message is moved', async () => {
    mockCreateLead.mockRejectedValue(Object.assign(new Error('nip'), { status: 409, code: 'LEAD_NIP_TAKEN' }));
    await expect(create()).rejects.toMatchObject({ code: 'LEAD_NIP_TAKEN' });
    expect(sqlCalls(/^UPDATE mailbox_messages/)).toHaveLength(0);
  });
});

// ── Link to an existing record ───────────────────────────────────────────────

describe('linkMessageToRecord', () => {
  const link = (overrides = {}) => service.linkMessageToRecord({
    messageId: 'M1', leadId: 'L1', userId: ME, tenantId: TENANT, canOperateForOwner: canOperate, ...overrides,
  });

  beforeEach(() => {
    db.leads = [
      { id: 'L1', tenant_id: TENANT, company: 'Mine', owner_id: ME },
      { id: 'L2', tenant_id: TENANT, company: 'Not mine', owner_id: SOMEONE_ELSE },
      { id: 'L3', tenant_id: 'T-OTHER', company: 'Other tenant', owner_id: ME },
    ];
    db.partners = [{ id: 'P1', tenant_id: TENANT, company: 'Partner', owner_id: ME }];
    db.toMove = [{ id: 'M1', provider_message_id: 'PM1', thread_id: 'TH1', subject: 's', snippet: 'x', received_at: '2026-12-01' }];
  });

  test('links to a lead within the caller\'s scope', async () => {
    await expect(link()).resolves.toMatchObject({ record_type: 'lead', record_id: 'L1', moved_messages: 1 });
    const [[, params]] = sqlCalls(/^UPDATE mailbox_messages SET classification = 'matched'/);
    expect(params[1]).toBe('L1');
  });

  test('links to a partner within the caller\'s scope', async () => {
    await expect(link({ leadId: undefined, partnerId: 'P1' })).resolves.toMatchObject({ record_type: 'partner', record_id: 'P1' });
    expect(sqlCalls(/^INSERT INTO crm_partner_activities/)).toHaveLength(1);
    const [[, params]] = sqlCalls(/^UPDATE mailbox_messages SET classification = 'matched'/);
    expect(params.slice(1)).toEqual([null, 'P1']);
  });

  test('a record outside the caller\'s scope gives 403 and nothing is written', async () => {
    await expect(link({ leadId: 'L2' })).rejects.toMatchObject({ status: 403, code: service.ERRORS.RECORD_FORBIDDEN });
    expect(sqlCalls(/^(UPDATE|INSERT)/)).toHaveLength(0);
  });

  test('a record of another tenant is not found and nothing is written', async () => {
    await expect(link({ leadId: 'L3' })).rejects.toMatchObject({ status: 404, code: service.ERRORS.RECORD_NOT_FOUND });
    expect(sqlCalls(/^(UPDATE|INSERT)/)).toHaveLength(0);
  });

  test('the record lookup is made with the tenant id', async () => {
    await link();
    const [[, params]] = sqlCalls(/FROM crm_leads WHERE id = \$1 AND tenant_id = \$2/);
    expect(params).toEqual(['L1', TENANT]);
  });

  test('a non-existent record gives 404', async () => {
    await expect(link({ leadId: 'NOPE' })).rejects.toMatchObject({ status: 404 });
  });

  test('add_as_contact adds the sender as a contact of the record', async () => {
    await link({ addAsContact: true });
    const [[, params]] = sqlCalls(/^INSERT INTO crm_lead_contacts/);
    expect(params).toEqual(expect.arrayContaining(['L1', 'anna@acme-group.pl', TENANT]));
  });

  test('without add_as_contact no contact is written', async () => {
    await link({ addAsContact: false });
    expect(sqlCalls(/^INSERT INTO crm_lead_contacts/)).toHaveLength(0);
  });

  test('an already linked message is refused', async () => {
    db.messages = [ownMessage({ classification: 'matched', lead_id: 9 })];
    await expect(link()).rejects.toMatchObject({ status: 409, code: service.ERRORS.ALREADY_LINKED });
  });
});

// ── Blocklist ────────────────────────────────────────────────────────────────

describe('addToBlocklist', () => {
  test.each(['', 'not a pattern', 'jan@', 'localhost'])('invalid pattern %j gives 400 and writes nothing', async (pattern) => {
    await expect(service.addToBlocklist({ userId: ME, tenantId: TENANT, pattern }))
      .rejects.toMatchObject({ status: 400, code: service.ERRORS.INVALID_PATTERN });
    expect(sqlCalls(/^(INSERT|UPDATE)/)).toHaveLength(0);
  });

  test('stores the normalised pattern for the user and reclassifies only matching unknown messages', async () => {
    db.unknownCandidates = [
      { id: 'A', from_email: 'x@vendor.com' },
      { id: 'B', from_email: 'y@mail.vendor.com' },
      { id: 'C', from_email: 'z@notvendor.com' },
      { id: 'D', from_email: 'q@other.pl' },
    ];
    const result = await service.addToBlocklist({ userId: ME, tenantId: TENANT, pattern: ' @Vendor.COM ' });
    const [[, insertParams]] = sqlCalls(/^INSERT INTO mailbox_blocklist/);
    expect(insertParams).toEqual([TENANT, ME, 'vendor.com']);
    const [[sql, updateParams]] = sqlCalls(/^UPDATE mailbox_messages SET classification = 'ignored'/);
    expect(updateParams[0]).toEqual(['A', 'B']);
    expect(result).toMatchObject({ pattern: 'vendor.com', reclassified: 1 + 1 });
    expect(sql).not.toMatch(/matched/);
  });

  test('candidates are selected from the caller\'s mailbox and only among unknown messages', async () => {
    await service.addToBlocklist({ userId: ME, tenantId: TENANT, pattern: 'vendor.com' });
    const [[sql, params]] = sqlCalls(/^SELECT id, from_email FROM mailbox_messages/);
    expect(params).toEqual([ME]);
    expect(normalize(sql)).toMatch(/classification = 'unknown'/);
  });

  test('when nothing matches no UPDATE is issued', async () => {
    db.unknownCandidates = [{ id: 'D', from_email: 'q@other.pl' }];
    const result = await service.addToBlocklist({ userId: ME, tenantId: TENANT, pattern: 'vendor.com' });
    expect(result.reclassified).toBe(0);
    expect(sqlCalls(/^UPDATE mailbox_messages/)).toHaveLength(0);
  });
});

// ── Tenant settings ──────────────────────────────────────────────────────────

describe('getSettings', () => {
  const settingsWith = (rows) => { db.settings = rows; return service.getSettings(TENANT); };
  const retention = (value) => ({ key: 'mailbox_retention_days', value });
  const backfill = (value) => ({ key: 'mailbox_backfill_days', value });

  test('falls back to 90 / 30 when nothing is stored', async () => {
    await expect(settingsWith([])).resolves.toMatchObject({ retention_days: 90, backfill_days: 30 });
  });

  test('the query is scoped to the tenant', async () => {
    await settingsWith([]);
    expect(mockQuery.mock.calls[0][1][0]).toBe(TENANT);
  });

  test('stored valid values are returned', async () => {
    await expect(settingsWith([retention('120'), backfill('45')])).resolves.toMatchObject({ retention_days: 120, backfill_days: 45 });
  });

  test('a stored import range above the retention is clamped to the retention', async () => {
    await expect(settingsWith([retention('20'), backfill('60')])).resolves.toMatchObject({ retention_days: 20, backfill_days: 20 });
  });

  test('the default import range of 30 is also clamped by a short retention', async () => {
    await expect(settingsWith([retention('10')])).resolves.toMatchObject({ retention_days: 10, backfill_days: 10 });
  });

  test.each(['abc', '', '-5', '0', null, undefined, 'NaN'])('garbage stored value %j falls back to the defaults', async (garbage) => {
    await expect(settingsWith([retention(garbage), backfill(garbage)])).resolves.toMatchObject({ retention_days: 90, backfill_days: 30 });
  });
});

describe('updateSettings', () => {
  test('rejects an import range longer than the retention and writes nothing', async () => {
    await expect(service.updateSettings(TENANT, { retentionDays: 30, backfillDays: 31 }, ME))
      .rejects.toMatchObject({ status: 400, code: service.ERRORS.INVALID_SETTINGS });
    expect(sqlCalls(/^INSERT INTO app_settings/)).toHaveLength(0);
  });

  test('accepts an import range equal to the retention and writes both values for the tenant', async () => {
    await service.updateSettings(TENANT, { retentionDays: 45, backfillDays: 45 }, ME);
    const writes = sqlCalls(/^INSERT INTO app_settings/);
    expect(writes).toHaveLength(2);
    const stored = Object.fromEntries(writes.map(([, p]) => [p[1], p[2]]));
    expect(stored).toEqual({ mailbox_retention_days: '45', mailbox_backfill_days: '45' });
    for (const [, params] of writes) expect(params[0]).toBe(TENANT);
  });
});

// ── Housekeeping ─────────────────────────────────────────────────────────────

describe('purgeExpiredMessages', () => {
  test('only unlinked classifications are purged (never matched) and the default retention is 90 days', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 4 });
    await expect(service.purgeExpiredMessages()).resolves.toBe(4);
    const [sql, params] = mockQuery.mock.calls[0];
    const classifications = params.find(Array.isArray);
    expect(classifications).toEqual(expect.arrayContaining(['unknown', 'ignored', 'dismissed']));
    expect(classifications).not.toContain('matched');
    expect(params).toContain(90);
    expect(normalize(sql)).toMatch(/tenant/i);
  });
});
