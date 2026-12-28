'use strict';
// Addresses offered in the compose window on a lead / partner card.

const { getContactSuggestions } = require('../services/contactSuggestionsService');

function fakeDb(map) {
  return { query: jest.fn(async (sql) => {
    for (const [needle, rows] of map) if (sql.includes(needle)) return { rows };
    return { rows: [] };
  }) };
}

const T = 'tenant-1';
const USERS = ['FROM users', [{ name: 'Handlowiec', email: 'h@crmtree.pl' }]];

test('lead: main contact, extra contacts and agent before CRM users, no duplicates', async () => {
  const db = fakeDb([
    ['FROM crm_lead_contacts', [{ contact_name: 'Ewa', email: 'ewa@firma.pl' }, { contact_name: 'Jan bis', email: 'JAN@firma.pl' }]],
    ['FROM crm_leads', [{ contact_name: 'Jan', email: 'jan@firma.pl', agent_name: 'Agent', agent_email: 'agent@biuro.pl' }]],
    USERS,
  ]);
  const r = await getContactSuggestions(db, { tenantId: T, leadId: '5' });
  expect(r.map(x => x.email)).toEqual(['jan@firma.pl', 'ewa@firma.pl', 'agent@biuro.pl', 'h@crmtree.pl']);
  expect(r[0].name).toBe('Jan');
});

test('partner: extra contacts and billing address; no name -> the address', async () => {
  const db = fakeDb([
    ['FROM crm_partner_contacts', [{ contact_name: 'Ola', email: 'ola@p.pl' }]],
    ['FROM crm_partners', [{ id: 'p1', contact_name: null, email: 'a@p.pl', billing_email: 'faktury@p.pl', billing_contact_name: 'Księgowość' }]],
    USERS,
  ]);
  const r = await getContactSuggestions(db, { tenantId: T, partnerId: '12' });
  expect(r.map(x => x.email)).toEqual(['a@p.pl', 'ola@p.pl', 'faktury@p.pl', 'h@crmtree.pl']);
  expect(r[0].name).toBe('a@p.pl');
});

test('no lead nor partner: CRM users only; empty / invalid addresses skipped', async () => {
  const db = fakeDb([['FROM users', [{ name: 'X', email: 'x@w.com' }, { name: 'Y', email: null }, { name: 'Z', email: 'bez-malpy' }]]]);
  expect((await getContactSuggestions(db, { tenantId: T })).map(x => x.email)).toEqual(['x@w.com']);
});

test('every query is scoped to the tenant', async () => {
  const db = fakeDb([['FROM crm_leads', [{ contact_name: 'Jan', email: 'jan@firma.pl' }]], ['FROM crm_partners', [{ id: 'p1', email: 'a@p.pl' }]]]);
  await getContactSuggestions(db, { tenantId: T, leadId: '5', partnerId: '12' });
  for (const [sql, params] of db.query.mock.calls) {
    if (sql.includes('FROM crm_partner_contacts')) { expect(params).toEqual(['p1']); continue; } // partner already tenant-checked
    expect(sql).toMatch(/tenant_id\s*=\s*\$\d/);
    expect(params).toContain(T);
  }
});

test('lead from another tenant (not found) adds none of its contacts', async () => {
  const db = fakeDb([['FROM crm_lead_contacts', [{ contact_name: 'Obcy', email: 'obcy@x.pl' }]], USERS]);
  const r = await getContactSuggestions(db, { tenantId: T, leadId: '5' });
  expect(r.map(x => x.email)).toEqual(['h@crmtree.pl']);
});
