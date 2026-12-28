'use strict';
// Lead history: salesperson change entry (who, from whom, to whom).

jest.mock('../config/database', () => ({ query: jest.fn() }));
jest.mock('../services/auditService', () => ({ log: jest.fn().mockResolvedValue(undefined) }));

const audit = require('../services/auditService');
const { logLeadOwnerChange, ACTION } = require('../services/leadOwnerAuditService');

const USERS = { u1: { display_name: 'Anna Nowak', email: 'anna@w.com' }, u2: { display_name: null, email: 'jan@w.com' } };
const query = jest.fn(async (_sql, [id, tenant]) => ({ rows: tenant === 't1' && USERS[id] ? [USERS[id]] : [] }));
const actor = { id: 'm1', email: 'manager@w.com', display_name: 'Manager', tenant_id: 't1' };

beforeEach(() => { audit.log.mockClear(); query.mockClear(); });

test('owner change -> entry with names, author and ids', async () => {
  const ok = await logLeadOwnerChange({ user: actor, tenantId: 't1', leadId: 7, beforeOwnerId: 'u1', afterOwnerId: 'u2', ipAddress: '1.2.3.4', source: 'lead_edit', query });
  expect(ok).toBe(true);
  const arg = audit.log.mock.calls[0][0];
  expect(arg.action).toBe(ACTION);
  expect(arg.user).toBe(actor);
  expect(arg.beforeState).toEqual({ assigned_to: 'u1', assigned_to_name: 'Anna Nowak' });
  expect(arg.afterState).toEqual({ assigned_to: 'u2', assigned_to_name: 'jan@w.com' });
  expect(arg.metadata).toEqual({ lead_id: 7, from_user_id: 'u1', to_user_id: 'u2', source: 'lead_edit' });
  expect(query.mock.calls.every(([sql, p]) => /tenant_id = \$2/.test(sql) && p[1] === 't1')).toBe(true);
});

test('same owner -> no entry', async () => {
  expect(await logLeadOwnerChange({ user: actor, tenantId: 't1', leadId: 7, beforeOwnerId: 'u1', afterOwnerId: 'u1', query })).toBe(false);
  expect(audit.log).not.toHaveBeenCalled();
});

test('lead without owner gets one -> empty "from"', async () => {
  await logLeadOwnerChange({ user: actor, tenantId: 't1', leadId: 7, beforeOwnerId: null, afterOwnerId: 'u1', query });
  const arg = audit.log.mock.calls[0][0];
  expect(arg.beforeState).toEqual({ assigned_to: null, assigned_to_name: null });
  expect(arg.afterState.assigned_to_name).toBe('Anna Nowak');
});

test('user from another tenant -> no name leaks', async () => {
  await logLeadOwnerChange({ user: actor, tenantId: 't2', leadId: 7, beforeOwnerId: 'u1', afterOwnerId: 'u2', query });
  const arg = audit.log.mock.calls[0][0];
  expect(arg.beforeState.assigned_to_name).toBeNull();
  expect(arg.afterState.assigned_to_name).toBeNull();
});

test('a failed write never breaks the main operation', async () => {
  const bad = jest.fn().mockRejectedValue(new Error('db down'));
  await expect(logLeadOwnerChange({ user: actor, tenantId: 't1', leadId: 1, beforeOwnerId: 'u1', afterOwnerId: 'u2', query: bad })).resolves.toBe(false);
});
