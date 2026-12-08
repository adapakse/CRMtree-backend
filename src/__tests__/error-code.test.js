'use strict';
// No database: the middleware that gives error answers their stable code.

const express = require('express');
const request = require('supertest');
const { attachErrorCode, codeOf, matchPattern } = require('../middleware/error-code');
const catalog = require('../config/errorCodes.json');

function buildApp() {
  const app = express();
  app.use(attachErrorCode);
  app.get('/known', (req, res) => res.status(404).json({ error: 'Version not found' }));
  app.get('/own-code', (req, res) => res.status(404).json({ error: 'Version not found', code: 'MY_OWN' }));
  app.get('/unknown', (req, res) => res.status(400).json({ error: 'Something nobody catalogued 123' }));
  app.get('/opening', (req, res) => res.status(502).json({ error: 'Błąd wysyłki emaila: SMTP 550' }));
  app.get('/success', (req, res) => res.json({ error: 'Version not found' }));
  return app;
}

describe('error codes on answers', () => {
  const app = buildApp();

  test('a known message gets its code; the message itself stays', async () => {
    const res = await request(app).get('/known');
    expect(res.body).toEqual({ error: 'Version not found', code: catalog.codes['Version not found'] });
    expect(res.body.code).toBeTruthy();
  });

  test('a code set by the route is never replaced', async () => {
    expect((await request(app).get('/own-code')).body.code).toBe('MY_OWN');
  });

  test('an unknown message and a successful answer are left as they are', async () => {
    expect((await request(app).get('/unknown')).body).toEqual({ error: 'Something nobody catalogued 123' });
    expect((await request(app).get('/success')).body).toEqual({ error: 'Version not found' });
  });

  test('a message with appended details is recognised by its opening', async () => {
    expect((await request(app).get('/opening')).body.code).toBe(codeOf('Błąd wysyłki emaila: '));
    expect(codeOf('Błąd wysyłki emaila: ')).toBeTruthy();
  });

  test('a message built from values is recognised by its wording and hands the values over', async () => {
    const valuesApp = express();
    valuesApp.use(attachErrorCode);
    valuesApp.get('/rows', (req, res) => res.status(400).json({ error: 'Plik zawiera 1200 wierszy. Limit: 1000' }));
    expect((await request(valuesApp).get('/rows')).body).toEqual({
      error: 'Plik zawiera 1200 wierszy. Limit: 1000',
      code: 'IMPORT_ROW_LIMIT_EXCEEDED',
      params: { count: '1200', limit: '1000' },
    });
    // Two wordings that start alike keep their own codes.
    expect(matchPattern('Kampania ma 900 odbiorców (limit 500). Potwierdź większą wysyłkę.').code)
      .toBe('CAMPAIGN_RECIPIENT_LIMIT_CONFIRM');
    expect(matchPattern('Nothing like any pattern')).toBeNull();
  });

  test('the catalog is well formed', () => {
    for (const [message, code] of Object.entries(catalog.codes)) {
      expect(typeof message).toBe('string');
      expect(code).toMatch(/^[A-Za-z][A-Za-z0-9_]+$/);
    }
    expect(catalog.unlisted.filter((message) => message in catalog.codes)).toEqual([]);
  });
});
