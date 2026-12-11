'use strict';

// Independent tests of the Inbox classifier, derived from the handoff spec
// (section 4.2) and the product owner's decisions — not from the implementation.

const {
  classifyMessage, isBlocked, normalizeBlockPattern, companyNameFromDomain,
} = require('../services/mailboxClassifier');

const OWNER = 'jan.kowalski@acme.pl';

const classify = (overrides = {}) => classifyMessage({
  fromEmail: 'client@customer.com',
  mailboxEmail: OWNER,
  headers: {},
  blocklist: new Set(),
  isMatched: false,
  ...overrides,
});

describe('own company domain vs free mailbox domains', () => {
  test('a colleague from the same company domain is internal', () => {
    expect(classify({ fromEmail: 'anna@acme.pl' })).toBe('internal');
  });

  test('own domain comparison is case-insensitive', () => {
    expect(classify({ fromEmail: 'ANNA@ACME.PL', mailboxEmail: 'Jan@Acme.pl' })).toBe('internal');
  });

  test('a salesperson on gmail.com still sees strangers from gmail.com', () => {
    expect(classify({ fromEmail: 'stranger@gmail.com', mailboxEmail: 'sales.person@gmail.com' })).toBe('unknown');
  });

  test.each(['wp.pl', 'onet.pl', 'outlook.com', 'yahoo.com', 'interia.pl'])(
    'owner on free domain %s does not hide senders from that domain', (domain) => {
      expect(classify({ fromEmail: `someone@${domain}`, mailboxEmail: `owner@${domain}` })).toBe('unknown');
    },
  );

  test('a sender from another company is unknown', () => {
    expect(classify({ fromEmail: 'buyer@other-company.eu' })).toBe('unknown');
  });

  test('a lookalike of the own domain is not internal', () => {
    expect(classify({ fromEmail: 'x@acme.pl.evil.com' })).not.toBe('internal');
    expect(classify({ fromEmail: 'x@notacme.pl' })).not.toBe('internal');
  });
});

describe('no-reply style addresses', () => {
  test.each([
    'noreply@shop.com', 'no-reply@shop.com', 'no_reply@shop.com', 'donotreply@shop.com',
    'do-not-reply@shop.com', 'mailer-daemon@shop.com', 'postmaster@shop.com', 'NoReply@Shop.com',
  ])('%s is ignored', (fromEmail) => {
    expect(classify({ fromEmail })).toBe('ignored');
  });

  test('no-reply on a free domain is ignored too', () => {
    expect(classify({ fromEmail: 'noreply@gmail.com' })).toBe('ignored');
  });

  test.each([
    'reply@customer.com', 'anna.noreply@customer.com', 'support@customer.com',
    'bouncer@customer.com', 'jan.postmaster@customer.com', 'replyto@customer.com',
  ])('near-miss %s is NOT ignored', (fromEmail) => {
    expect(classify({ fromEmail })).toBe('unknown');
  });
});

describe('headers', () => {
  test('List-Unsubscribe marks bulk mail as ignored', () => {
    expect(classify({ headers: { 'list-unsubscribe': '<mailto:u@x.com>' } })).toBe('ignored');
  });

  test.each(['bulk', 'list', 'BULK'])('Precedence: %s is ignored', (precedence) => {
    expect(classify({ headers: { precedence } })).toBe('ignored');
  });

  test('Precedence: normal is not ignored', () => {
    expect(classify({ headers: { precedence: 'normal' } })).toBe('unknown');
  });

  test.each(['auto-replied', 'auto-generated'])('Auto-Submitted: %s is ignored', (value) => {
    expect(classify({ headers: { 'auto-submitted': value } })).toBe('ignored');
  });

  test('Auto-Submitted: no is NOT an auto-reply', () => {
    expect(classify({ headers: { 'auto-submitted': 'no' } })).toBe('unknown');
  });

  test('X-Autoreply marks an auto-reply', () => {
    expect(classify({ headers: { 'x-autoreply': 'yes' } })).toBe('ignored');
  });

  test('missing, null and empty headers do not break classification', () => {
    expect(classify({ headers: undefined })).toBe('unknown');
    expect(classify({ headers: null })).toBe('unknown');
    expect(classify({ headers: {} })).toBe('unknown');
  });

  test('empty List-Unsubscribe value does not mark the message as bulk', () => {
    expect(classify({ headers: { 'list-unsubscribe': '' } })).toBe('unknown');
  });
});

describe('blocklist', () => {
  test('blocked address is ignored', () => {
    expect(classify({ fromEmail: 'spam@vendor.com', blocklist: new Set(['spam@vendor.com']) })).toBe('ignored');
  });

  test('blocking an address does not block another address of the same domain', () => {
    expect(classify({ fromEmail: 'other@vendor.com', blocklist: new Set(['spam@vendor.com']) })).toBe('unknown');
  });

  test('blocked domain is ignored for every address in it', () => {
    expect(classify({ fromEmail: 'anyone@vendor.com', blocklist: new Set(['vendor.com']) })).toBe('ignored');
  });

  test('blocked domain also blocks its subdomains', () => {
    expect(classify({ fromEmail: 'a@mail.vendor.com', blocklist: new Set(['vendor.com']) })).toBe('ignored');
    expect(classify({ fromEmail: 'a@x.y.vendor.com', blocklist: new Set(['vendor.com']) })).toBe('ignored');
  });

  test('blocked subdomain does not block the parent domain', () => {
    expect(isBlocked('a@vendor.com', new Set(['mail.vendor.com']))).toBe(false);
  });

  test('lookalike domains are not blocked', () => {
    const blocklist = new Set(['vendor.com']);
    expect(isBlocked('a@notvendor.com', blocklist)).toBe(false);
    expect(isBlocked('a@vendor.com.evil.io', blocklist)).toBe(false);
    expect(isBlocked('a@vendor.company', blocklist)).toBe(false);
    expect(isBlocked('a@vendor-com.io', blocklist)).toBe(false);
  });

  test('lookalike address is not blocked', () => {
    const blocklist = new Set(['jan@x.pl']);
    expect(isBlocked('ajan@x.pl', blocklist)).toBe(false);
    expect(isBlocked('jan@x.pl.evil.com', blocklist)).toBe(false);
  });

  test('sender case does not defeat the blocklist', () => {
    expect(isBlocked('Spam@Vendor.COM', new Set(['vendor.com']))).toBe(true);
    expect(isBlocked('SPAM@VENDOR.COM', new Set(['spam@vendor.com']))).toBe(true);
  });

  test('empty or missing blocklist blocks nothing', () => {
    expect(isBlocked('a@b.com', new Set())).toBe(false);
    expect(isBlocked('a@b.com', undefined)).toBe(false);
  });

  test('a blocked sender that is already matched stays matched', () => {
    expect(classify({ isMatched: true, fromEmail: 'a@vendor.com', blocklist: new Set(['vendor.com']) })).toBe('matched');
  });
});

describe('missing or malformed sender', () => {
  test.each([undefined, null, '', '   ', 'not-an-address', '@nodomain', 'nolocal@', 'a@b@'])(
    'sender %j never becomes a lead candidate and does not throw', (fromEmail) => {
      let result;
      expect(() => { result = classify({ fromEmail }); }).not.toThrow();
      expect(['unknown', 'matched', 'internal']).not.toContain(result);
    },
  );

  test('missing mailbox address does not throw and does not hide anybody as internal', () => {
    expect(classify({ mailboxEmail: undefined })).toBe('unknown');
  });

  test('isMatched wins over bulk headers (the lead activity is already recorded)', () => {
    expect(classify({ isMatched: true, headers: { 'list-unsubscribe': '<x>' } })).toBe('matched');
  });
});

describe('normalizeBlockPattern', () => {
  test.each([
    ['  Acme.PL ', 'acme.pl'],
    ['@acme.pl', 'acme.pl'],
    ['Jan@X.pl', 'jan@x.pl'],
    ['mail.vendor.com', 'mail.vendor.com'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeBlockPattern(input)).toBe(expected);
  });

  test.each(['', '   ', undefined, null, 'localhost', 'a b.pl', 'jan@', '@', 'jan@nodot', 'x@y z.pl'])(
    '%j is rejected', (input) => {
      expect(normalizeBlockPattern(input)).toBeNull();
    },
  );
});

describe('companyNameFromDomain', () => {
  test('acme-group.pl -> Acme Group', () => {
    expect(companyNameFromDomain('acme-group.pl')).toBe('Acme Group');
  });

  test('simple domains are capitalised', () => {
    expect(companyNameFromDomain('acme.com')).toBe('Acme');
    expect(companyNameFromDomain('ACME.PL')).toBe('Acme');
  });

  test('a second-level public suffix is not part of the name', () => {
    expect(companyNameFromDomain('acme.com.pl')).toBe('Acme');
  });

  test('empty or single-label input gives an empty name', () => {
    expect(companyNameFromDomain('')).toBe('');
    expect(companyNameFromDomain(undefined)).toBe('');
    expect(companyNameFromDomain('localhost')).toBe('');
  });
});
