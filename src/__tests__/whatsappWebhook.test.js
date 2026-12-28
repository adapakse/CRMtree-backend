'use strict';

// Meta webhook for WhatsApp: verify handshake, signature check, incoming
// messages, statuses and routing to the right company when one delivery
// carries several numbers. Database and encryption are replaced, so the
// suite runs anywhere — it proves the routing and the guards, not a real
// Meta delivery.

jest.mock('../config/database', () => {
  const query = jest.fn();
  return { pool: { query }, query };
});
jest.mock('../utils/encrypt', () => ({ encrypt: v => v, decrypt: v => v }));

const crypto  = require('crypto');
const express = require('express');
const request = require('supertest');
const { pool } = require('../config/database');
const router  = require('../routes/crm-whatsapp');

// Same raw-body capture as app.js, so the signature is checked on Meta's bytes.
function buildApp() {
  const app = express();
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
  app.use('/api/crm/whatsapp', router);
  return app;
}

const COMPANIES = {
  'pn-prisma': { tenant_id: 'tenant-prisma', phone_number_id: 'pn-prisma', display_phone_number: '+48 780 000 000', app_secret: 'secret-prisma', webhook_verify_token: 'verify-prisma' },
  'pn-other':  { tenant_id: 'tenant-other',  phone_number_id: 'pn-other',  display_phone_number: '+48 500 000 000', app_secret: 'secret-other',  webhook_verify_token: 'verify-other' },
};

let inserted, statusUpdates;
beforeEach(() => {
  inserted = [];
  statusUpdates = [];
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql, params = []) => {
    if (sql.includes('SELECT webhook_verify_token')) return { rows: Object.values(COMPANIES) };
    if (sql.includes('FROM tenant_whatsapp_config') && sql.includes('phone_number_id = $1')) {
      return { rows: COMPANIES[params[0]] ? [COMPANIES[params[0]]] : [] };
    }
    if (sql.includes('INSERT INTO whatsapp_messages')) {
      // The unique (tenant_id, meta_message_id) index: a repeated delivery adds nothing.
      if (!inserted.some(r => r.tenantId === params[0] && r.metaMessageId === params[6])) {
        inserted.push({ tenantId: params[0], fromPhone: params[3], body: params[5], metaMessageId: params[6] });
      }
      return { rows: [] };
    }
    if (sql.includes('UPDATE whatsapp_messages SET status')) {
      statusUpdates.push({ status: params[0], tenantId: params[1], metaMessageId: params[2], rank: params[3] });
      return { rows: [] };
    }
    return { rows: [] }; // lead/partner lookups: sender not in CRM
  });
});

function value(phoneNumberId, { messages, statuses } = {}) {
  return { field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, messages, statuses } };
}
const textMessage = (id, from, text) => ({ id, from, type: 'text', text: { body: text } });

function post(payload, secret) {
  const raw = JSON.stringify(payload);
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return request(buildApp()).post('/api/crm/whatsapp/webhook')
    .set('Content-Type', 'application/json').set('X-Hub-Signature-256', signature).send(raw);
}

describe('verify handshake (GET)', () => {
  test('the right verify token gets the challenge back', async () => {
    const res = await request(buildApp()).get('/api/crm/whatsapp/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-prisma', 'hub.challenge': '12345' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('12345');
  });

  test('a wrong verify token is refused', async () => {
    const res = await request(buildApp()).get('/api/crm/whatsapp/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '12345' });
    expect(res.status).toBe(403);
  });
});

describe('deliveries (POST)', () => {
  test('an incoming message is saved for the company that owns the number', async () => {
    const res = await post({ object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [
      value('pn-prisma', { messages: [textMessage('wamid.1', '48600100200', 'Dzień dobry')] }),
    ] }] }, 'secret-prisma');

    expect(res.status).toBe(200);
    expect(inserted).toEqual([{ tenantId: 'tenant-prisma', fromPhone: '+48600100200', body: 'Dzień dobry', metaMessageId: 'wamid.1' }]);
  });

  test('a delivery Meta repeats does not create a second message', async () => {
    const payload = { entry: [{ changes: [value('pn-prisma', { messages: [textMessage('wamid.2', '48600100200', 'Halo')] })] }] };
    await post(payload, 'secret-prisma');
    await post(payload, 'secret-prisma');
    expect(inserted).toHaveLength(1);
  });

  test('a wrong signature is refused and nothing is saved', async () => {
    const res = await post({ entry: [{ changes: [value('pn-prisma', { messages: [textMessage('wamid.3', '48600100200', 'x')] })] }] }, 'forged');
    expect(res.status).toBe(401);
    expect(inserted).toHaveLength(0);
  });

  test('a number no company has configured is acknowledged and ignored', async () => {
    const res = await post({ entry: [{ changes: [value('pn-unknown', { messages: [textMessage('wamid.4', '48600100200', 'x')] })] }] }, 'secret-prisma');
    expect(res.status).toBe(200);
    expect(inserted).toHaveLength(0);
  });

  test('statuses update the message of that company', async () => {
    const res = await post({ entry: [{ changes: [value('pn-prisma', { statuses: [{ id: 'wamid.out', status: 'delivered' }] })] }] }, 'secret-prisma');
    expect(res.status).toBe(200);
    expect(statusUpdates).toEqual([{ status: 'delivered', tenantId: 'tenant-prisma', metaMessageId: 'wamid.out', rank: 3 }]);
  });

  test('a status Meta adds in the future is still written (no rank, no guard)', async () => {
    await post({ entry: [{ changes: [value('pn-prisma', { statuses: [{ id: 'wamid.out', status: 'deleted' }] })] }] }, 'secret-prisma');
    expect(statusUpdates[0]).toMatchObject({ status: 'deleted', rank: null });
  });

  test('one delivery with two companies\' numbers files each message under its own company', async () => {
    // Both numbers behind one app share its secret — the batching case.
    COMPANIES['pn-other'].app_secret = 'secret-prisma';
    try {
      await post({ entry: [
        { changes: [value('pn-prisma', { messages: [textMessage('wamid.p', '48600100200', 'do Prismy')] })] },
        { changes: [value('pn-other',  { messages: [textMessage('wamid.o', '48600300400', 'do innej firmy')] })] },
      ] }, 'secret-prisma');
    } finally {
      COMPANIES['pn-other'].app_secret = 'secret-other';
    }
    expect(inserted.map(m => [m.metaMessageId, m.tenantId])).toEqual([
      ['wamid.p', 'tenant-prisma'], ['wamid.o', 'tenant-other'],
    ]);
  });

  test('a number signed with another company\'s secret is skipped, the rest still lands', async () => {
    await post({ entry: [
      { changes: [value('pn-prisma', { messages: [textMessage('wamid.p2', '48600100200', 'ok')] })] },
      { changes: [value('pn-other',  { messages: [textMessage('wamid.o2', '48600300400', 'nie')] })] },
    ] }, 'secret-prisma');
    expect(inserted.map(m => m.metaMessageId)).toEqual(['wamid.p2']);
  });

  test('a failure while saving one company\'s message does not lose the other company\'s', async () => {
    const answer = pool.query.getMockImplementation();
    pool.query.mockImplementation(async (sql, params = []) => {
      if (sql.includes('INSERT INTO whatsapp_messages') && params[0] === 'tenant-prisma') throw new Error('database error');
      return answer(sql, params);
    });
    COMPANIES['pn-other'].app_secret = 'secret-prisma';
    try {
      const res = await post({ entry: [{ changes: [
        value('pn-prisma', { messages: [textMessage('wamid.20', '48600100200', 'A')] }),
        value('pn-other', { messages: [textMessage('wamid.21', '48600100201', 'B')] }),
      ] }] }, 'secret-prisma');
      expect(res.status).toBe(200);
      expect(inserted.map(row => [row.tenantId, row.body])).toEqual([['tenant-other', 'B']]);
    } finally { COMPANIES['pn-other'].app_secret = 'secret-other'; }
  });
});
