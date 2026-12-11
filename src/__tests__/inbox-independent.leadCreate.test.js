'use strict';

// Independent tests of leadCreateService.createLead (extracted from POST /api/crm/leads).
// Reference behaviour: the original route in origin/develop.

const mockQuery = jest.fn();
const mockGetStageConfig = jest.fn();
const mockAuditLog = jest.fn();

jest.mock('../config/database', () => ({ query: (...a) => mockQuery(...a) }));
jest.mock('../services/auditService', () => ({ log: (...a) => mockAuditLog(...a) }));
jest.mock('../services/leadStageService', () => ({ getStageConfig: (...a) => mockGetStageConfig(...a) }));

const { createLead, LEAD_CREATE_ERRORS } = require('../services/leadCreateService');

const TENANT = 'T1';
const USER = { id: 'USER-ME', email: 'me@acme.pl', tenant_id: TENANT };
const OTHER = 'USER-OTHER';

let nipOwners;

const normalize = (sql) => sql.replace(/\s+/g, ' ').trim();
const insertCall = () => mockQuery.mock.calls.find(([sql]) => /INSERT INTO crm_leads/.test(sql));
const insertedValues = () => {
  const [sql, params] = insertCall();
  const columns = normalize(sql).match(/INSERT INTO crm_leads \(([^)]+)\)/)[1].split(',').map((c) => c.trim());
  return Object.fromEntries(columns.map((column, i) => [column, params[i]]));
};

beforeEach(() => {
  jest.clearAllMocks();
  nipOwners = [];
  mockGetStageConfig.mockResolvedValue({ entryKey: 'new', selectableKeys: ['new', 'contacted', 'offer'] });
  mockQuery.mockImplementation(async (sql, params) => {
    const s = normalize(sql);
    if (/^SELECT 'lead' AS src/.test(s)) return { rows: nipOwners };
    if (/INSERT INTO crm_leads/.test(s)) return { rows: [{ id: 'LEAD-1', company: params[0] }] };
    return { rows: [] };
  });
});

const create = (fields, extra = {}) => createLead({
  fields: { company: 'Acme Sp. z o.o.', ...fields }, user: USER, tenantId: TENANT, isCrmManager: false, ...extra,
});

describe('owner assignment', () => {
  test('a non-manager cannot assign a lead to someone else', async () => {
    await create({ assigned_to: OTHER });
    expect(insertedValues().assigned_to).toBe(USER.id);
  });

  test('a manager can assign a lead to someone else', async () => {
    await create({ assigned_to: OTHER }, { isCrmManager: true });
    expect(insertedValues().assigned_to).toBe(OTHER);
  });

  test('a manager without assigned_to gets the lead themselves', async () => {
    await create({}, { isCrmManager: true });
    expect(insertedValues().assigned_to).toBe(USER.id);
  });

  test('created_by is always the calling user', async () => {
    await create({ assigned_to: OTHER }, { isCrmManager: true });
    expect(insertedValues().created_by).toBe(USER.id);
  });
});

describe('NIP uniqueness', () => {
  test('a NIP already used by a lead or partner gives 409 with the documented code and nothing is inserted', async () => {
    nipOwners = [{ src: 'partner' }];
    await expect(create({ nip: '1234567890' })).rejects.toMatchObject({
      status: 409, code: LEAD_CREATE_ERRORS.NIP_TAKEN,
    });
    expect(LEAD_CREATE_ERRORS.NIP_TAKEN).toBe('LEAD_NIP_TAKEN');
    expect(insertCall()).toBeUndefined();
    expect(mockAuditLog).not.toHaveBeenCalled();
  });

  test('the NIP check is scoped to the tenant', async () => {
    await create({ nip: '1234567890' });
    const [, params] = mockQuery.mock.calls.find(([sql]) => /SELECT 'lead' AS src/.test(sql));
    expect(params).toEqual(['1234567890', TENANT]);
  });

  test('a free NIP creates the lead', async () => {
    await expect(create({ nip: '1234567890' })).resolves.toMatchObject({ id: 'LEAD-1' });
  });

  test('without a NIP the uniqueness query is not run', async () => {
    await create({});
    expect(mockQuery.mock.calls.some(([sql]) => /SELECT 'lead' AS src/.test(sql))).toBe(false);
  });
});

describe('stage', () => {
  test('an unknown stage gives 400 with the documented code and nothing is inserted', async () => {
    await expect(create({ stage: 'no_such_stage' })).rejects.toMatchObject({
      status: 400, code: LEAD_CREATE_ERRORS.UNKNOWN_STAGE,
    });
    expect(LEAD_CREATE_ERRORS.UNKNOWN_STAGE).toBe('UNKNOWN_LEAD_STAGE');
    expect(insertCall()).toBeUndefined();
  });

  test('without a stage the tenant\'s entry stage is used (not a hard-coded "new")', async () => {
    mockGetStageConfig.mockResolvedValue({ entryKey: 'qualification', selectableKeys: ['qualification', 'offer'] });
    await create({});
    expect(mockGetStageConfig).toHaveBeenCalledWith(TENANT);
    expect(insertedValues().stage).toBe('qualification');
  });

  test('a stage that exists in the tenant configuration is accepted', async () => {
    await create({ stage: 'offer' });
    expect(insertedValues().stage).toBe('offer');
  });

  test('a tenant whose configuration lacks "new" rejects stage "new"', async () => {
    mockGetStageConfig.mockResolvedValue({ entryKey: 'qualification', selectableKeys: ['qualification'] });
    await expect(create({ stage: 'new' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('persistence and audit', () => {
  test('writes tenant_id and the optional fields as the old route did', async () => {
    await create({ email: 'a@b.pl', contact_name: 'Anna', website: 'b.pl', source: 'email', notes: 'n' });
    expect(insertedValues()).toMatchObject({
      tenant_id: TENANT, company: 'Acme Sp. z o.o.', email: 'a@b.pl', contact_name: 'Anna',
      website: 'b.pl', source: 'email', notes: 'n', hot: false, annual_turnover_currency: 'PLN',
    });
  });

  test('absent optional fields are stored as null', async () => {
    await create({});
    expect(insertedValues()).toMatchObject({ contact_name: null, email: null, phone: null, nip: null, source: null, website: null });
  });

  test('writes the crm_lead_create audit entry with the new lead id', async () => {
    await create({});
    expect(mockAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'crm_lead_create',
      user: USER,
      afterState: expect.objectContaining({ company: 'Acme Sp. z o.o.', stage: 'new', assigned_to: USER.id }),
      metadata: { lead_id: 'LEAD-1' },
    }));
  });

  test('inside a transaction the supplied client is used for every statement, not the pool', async () => {
    const client = { query: jest.fn(async (sql, params) => {
      if (/INSERT INTO crm_leads/.test(sql)) return { rows: [{ id: 'LEAD-2' }] };
      return { rows: [] };
    }) };
    const lead = await create({ nip: '1234567890' }, { client });
    expect(lead.id).toBe('LEAD-2');
    expect(client.query).toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([sql]) => /crm_leads/.test(sql))).toBe(false);
    expect(mockAuditLog).toHaveBeenCalledWith(expect.objectContaining({ client }));
  });
});
