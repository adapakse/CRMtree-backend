'use strict';

// System e-mails go out through ZeptoMail over SMTP (utils/email.js). These
// tests stub nodemailer, so nothing leaves the machine and no database is needed.

const mockSendMail = jest.fn();
const mockCreateTransport = jest.fn(() => ({ sendMail: mockSendMail }));
jest.mock('nodemailer', () => ({ createTransport: mockCreateTransport }));

const SMTP = { host: 'smtp.zeptomail.test', port: 587, user: 'emailapikey', password: 'token' };

function loadEmailWith({ isDev = false, sendInDev = false, sandbox = false, transport = 'smtp', smtp = SMTP } = {}) {
  jest.resetModules();
  jest.doMock('../config', () => {
    const actual = jest.requireActual('../config');
    return {
      ...actual,
      isDev,
      email: { from: 'noreply@crmtree.pl', fromName: 'CRMtree', smtp, sendInDev, sandbox, transport, apiUrl: 'https://api.zeptomail.test/v1.1/email' },
    };
  });
  return require('../utils/email');
}

beforeEach(() => {
  mockSendMail.mockReset().mockResolvedValue({});
  mockCreateTransport.mockClear();
});

test('sends through SMTP with STARTTLS on 587 and the CRMtree sender', async () => {
  const email = loadEmailWith();
  await email.sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>Hello <b>there</b></p>' });

  expect(mockCreateTransport).toHaveBeenCalledWith({
    host: 'smtp.zeptomail.test',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: 'emailapikey', pass: 'token' },
  });
  expect(mockSendMail).toHaveBeenCalledWith({
    from: { name: 'CRMtree', address: 'noreply@crmtree.pl' },
    to: 'a@firma-testowa.pl',
    subject: 'Hi',
    html: '<p>Hello <b>there</b></p>',
    text: 'Hello there',
  });
});

test('port 465 uses implicit TLS', async () => {
  const email = loadEmailWith({ smtp: { ...SMTP, port: 465 } });
  await email.sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' });

  expect(mockCreateTransport).toHaveBeenCalledWith(expect.objectContaining({ secure: true, requireTLS: false }));
});

test('development environments only log unless sending is switched on', async () => {
  await loadEmailWith({ isDev: true }).sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' });
  expect(mockSendMail).not.toHaveBeenCalled();

  await loadEmailWith({ isDev: true, sendInDev: true }).sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' });
  expect(mockSendMail).toHaveBeenCalledTimes(1);
});

test('a missing SMTP setting or a failed send never throws', async () => {
  const unconfigured = loadEmailWith({ smtp: { ...SMTP, host: '', password: '' } });
  await expect(unconfigured.sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' })).resolves.toBeUndefined();
  expect(mockSendMail).not.toHaveBeenCalled();

  mockSendMail.mockRejectedValueOnce(new Error('550 rejected'));
  const configured = loadEmailWith();
  await expect(configured.sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' })).resolves.toBeUndefined();
});

test('a ZeptoMail sandbox agent lets a development environment run the real sending path', async () => {
  const email = loadEmailWith({ isDev: true, sandbox: true });
  const info = jest.spyOn(require('../utils/logger'), 'info');
  await email.sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' });

  expect(mockSendMail).toHaveBeenCalledTimes(1);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('[SANDBOX]'), { to: 'a@firma-testowa.pl', subject: 'Hi' });
  info.mockRestore();
});

test('startup says where e-mails go and warns about the risky settings', () => {
  const cases = [
    [{ isDev: false, sandbox: true }, 'warn', /NIE są doręczane/],
    [{ isDev: true, sandbox: true }, 'info', /sandbox ZeptoMail/],
    [{ isDev: true, sendInDev: true }, 'warn', /PRAWDZIWE/],
    [{ isDev: true }, 'info', /tylko w logu/],
  ];
  for (const [settings, level, message] of cases) {
    const email = loadEmailWith(settings);
    const spy = jest.spyOn(require('../utils/logger'), level);
    email.logEmailMode();
    expect(spy).toHaveBeenCalledWith(expect.stringMatching(message));
    spy.mockRestore();
  }
});

test('the API transport posts to ZeptoMail with the Send Mail token and never uses SMTP', async () => {
  const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, text: async () => '' });
  try {
    const email = loadEmailWith({ transport: 'api', smtp: { ...SMTP, password: 'Zoho-enczapikey abc123' } });
    await email.sendMail({ to: 'a@firma-testowa.pl, b@firma-testowa.pl', subject: 'Hi', html: '<p>Hello</p>' });

    expect(mockCreateTransport).not.toHaveBeenCalled();
    const [url, request] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.zeptomail.test/v1.1/email');
    expect(request.headers.Authorization).toBe('Zoho-enczapikey abc123');
    expect(JSON.parse(request.body)).toEqual({
      from: { address: 'noreply@crmtree.pl', name: 'CRMtree' },
      to: [{ email_address: { address: 'a@firma-testowa.pl' } }, { email_address: { address: 'b@firma-testowa.pl' } }],
      subject: 'Hi',
      htmlbody: '<p>Hello</p>',
      textbody: 'Hello',
    });

    fetchMock.mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Invalid API Token' });
    await expect(email.sendMail({ to: 'a@firma-testowa.pl', subject: 'Hi', html: '<p>x</p>' })).resolves.toBeUndefined();
  } finally {
    fetchMock.mockRestore();
  }
});

test('addresses in domains reserved for testing never get mail', async () => {
  const email = loadEmailWith();
  expect(email.isReservedTestAddress('user1@example.com')).toBe(true);
  expect(email.isReservedTestAddress('MANAGER@Example.ORG')).toBe(true);
  expect(email.isReservedTestAddress('a@demo.test')).toBe(true);
  expect(email.isReservedTestAddress('a@crmtree.pl')).toBe(false);
  expect(email.isReservedTestAddress('a@example.com.pl')).toBe(false);

  await email.sendMail({ to: 'user1@example.com', subject: 'Hi', html: '<p>x</p>' });
  expect(mockSendMail).not.toHaveBeenCalled();

  await email.sendMail({ to: 'user1@example.com, real@crmtree.pl', subject: 'Hi', html: '<p>x</p>' });
  expect(mockSendMail).toHaveBeenCalledTimes(1);
  expect(mockSendMail.mock.calls[0][0].to).toBe('real@crmtree.pl');
});
