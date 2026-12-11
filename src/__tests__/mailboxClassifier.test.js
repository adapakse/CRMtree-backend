'use strict';

// Inbox module — classification of an incoming message (no database).

const {
  classifyMessage,
  companyNameFromDomain,
  normalizeBlockPattern,
  isBlocked,
} = require('../services/mailboxClassifier');

const MAILBOX = 'anna@acme.pl';
const classify = (overrides) => classifyMessage({
  fromEmail: 'jan@klient.pl', mailboxEmail: MAILBOX, headers: {}, blocklist: new Set(), isMatched: false,
  ...overrides,
});

describe('classifyMessage', () => {
  test('a stranger is a lead candidate', () => {
    expect(classify()).toBe('unknown');
  });

  test('a message matched to a lead or partner stays matched, whatever its headers', () => {
    expect(classify({ isMatched: true, headers: { 'list-unsubscribe': '<mailto:x@y.pl>' } })).toBe('matched');
    expect(classify({ isMatched: true, fromEmail: 'ola@acme.pl' })).toBe('matched');
  });

  test('the own company domain is internal', () => {
    expect(classify({ fromEmail: 'Ola@ACME.pl' })).toBe('internal');
  });

  test('a free mailbox domain is never treated as the own company domain', () => {
    expect(classify({ mailboxEmail: 'anna@gmail.com', fromEmail: 'jan@gmail.com' })).toBe('unknown');
  });

  test.each([
    'noreply@shop.pl', 'no-reply@shop.pl', 'no_reply@shop.pl', 'donotreply@shop.pl',
    'mailer-daemon@googlemail.com', 'postmaster@shop.pl', 'bounce+123@shop.pl',
  ])('%s is ignored as a no-reply address', (fromEmail) => {
    expect(classify({ fromEmail })).toBe('ignored');
  });

  test('"reply@" and names that merely contain "noreply" are not no-reply addresses', () => {
    expect(classify({ fromEmail: 'reply@klient.pl' })).toBe('unknown');
    expect(classify({ fromEmail: 'jan.noreplyowski@klient.pl' })).toBe('unknown');
  });

  test('bulk mail is ignored', () => {
    expect(classify({ headers: { 'list-unsubscribe': '<https://x.pl/u>' } })).toBe('ignored');
    expect(classify({ headers: { precedence: 'Bulk' } })).toBe('ignored');
    expect(classify({ headers: { precedence: 'list' } })).toBe('ignored');
  });

  test('auto-replies are ignored, "Auto-Submitted: no" is not one', () => {
    expect(classify({ headers: { 'auto-submitted': 'auto-replied' } })).toBe('ignored');
    expect(classify({ headers: { 'x-autoreply': 'yes' } })).toBe('ignored');
    expect(classify({ headers: { 'auto-submitted': 'no' } })).toBe('unknown');
  });

  test('missing headers (provider does not expose them) do not break classification', () => {
    expect(classify({ headers: undefined })).toBe('unknown');
  });

  test('a blocked address or domain is ignored', () => {
    expect(classify({ blocklist: new Set(['jan@klient.pl']) })).toBe('ignored');
    expect(classify({ blocklist: new Set(['klient.pl']) })).toBe('ignored');
    expect(classify({ blocklist: new Set(['inny.pl']) })).toBe('unknown');
  });

  test('a sender without a domain is ignored', () => {
    expect(classify({ fromEmail: 'undisclosed-recipients' })).toBe('ignored');
    expect(classify({ fromEmail: '' })).toBe('ignored');
  });
});

describe('isBlocked', () => {
  test('a blocked domain also blocks its subdomains, but not a lookalike', () => {
    const blocklist = new Set(['klient.pl']);
    expect(isBlocked('x@mail.klient.pl', blocklist)).toBe(true);
    expect(isBlocked('x@nieklient.pl', blocklist)).toBe(false);
  });
});

describe('normalizeBlockPattern', () => {
  test('accepts an address or a domain, lowercased', () => {
    expect(normalizeBlockPattern(' Jan@Klient.PL ')).toBe('jan@klient.pl');
    expect(normalizeBlockPattern('@Klient.pl')).toBe('klient.pl');
    expect(normalizeBlockPattern('klient.pl')).toBe('klient.pl');
  });

  test('rejects anything else', () => {
    expect(normalizeBlockPattern('klient')).toBeNull();
    expect(normalizeBlockPattern('jan@klient')).toBeNull();
    expect(normalizeBlockPattern('jan kowalski@klient.pl')).toBeNull();
    expect(normalizeBlockPattern('')).toBeNull();
  });
});

describe('companyNameFromDomain', () => {
  test.each([
    ['acme-group.pl', 'Acme Group'],
    ['acme.com', 'Acme'],
    ['shop.acme.com.pl', 'Acme'],
    ['big_data.co.uk', 'Big Data'],
    ['localhost', ''],
  ])('%s → "%s"', (domain, expected) => {
    expect(companyNameFromDomain(domain)).toBe(expected);
  });
});
