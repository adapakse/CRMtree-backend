'use strict';
// services/mailboxClassifier.js
//
// Decides what an incoming message of a connected mailbox is, for the Inbox
// module. Pure functions, no database — the caller supplies the match found by
// the processors, the mailbox owner's blocklist and the message headers.
//
//   matched  — the processors linked it to a lead or partner;
//   internal — sent from the mailbox owner's own company domain;
//   ignored  — never a lead candidate: no-reply address, bulk mail,
//              auto-reply, or blocked by the owner;
//   unknown  — everything else: a candidate for a new lead.
//
// A free mailbox domain (gmail.com, wp.pl …) is never "own company domain" —
// otherwise a salesperson on Gmail would have every Gmail sender hidden.

const CLASSIFICATIONS = Object.freeze({
  MATCHED: 'matched',
  UNKNOWN: 'unknown',
  INTERNAL: 'internal',
  IGNORED: 'ignored',
  DISMISSED: 'dismissed',
});

const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'hotmail.pl',
  'yahoo.com', 'yahoo.pl', 'wp.pl', 'onet.pl', 'onet.eu', 'op.pl', 'interia.pl',
  'interia.eu', 'poczta.fm', 'o2.pl', 'tlen.pl', 'gazeta.pl', 'live.com', 'live.pl',
  'msn.com', 'me.com', 'icloud.com', 'protonmail.com', 'protonmail.ch', 'proton.me',
  'zoho.com', 'mail.com', 'gmx.com', 'gmx.de', 'web.de', 'yandex.com', 'yandex.ru',
  'aol.com',
]);

const NO_REPLY_LOCAL_PART = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounces?|notifications?)([+-].*)?$/;

// Second-level labels that are part of the public suffix, not of the company name.
const SECOND_LEVEL_SUFFIXES = new Set(['com', 'co', 'net', 'org', 'edu', 'gov', 'biz', 'info']);

function splitAddress(email) {
  const normalized = String(email || '').trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex < 1 || atIndex === normalized.length - 1) return { email: normalized, localPart: '', domain: '' };
  return { email: normalized, localPart: normalized.slice(0, atIndex), domain: normalized.slice(atIndex + 1) };
}

function isFreeEmailDomain(domain) {
  return FREE_EMAIL_DOMAINS.has(String(domain || '').toLowerCase());
}

function isNoReplyAddress(email) {
  return NO_REPLY_LOCAL_PART.test(splitAddress(email).localPart);
}

function readHeader(headers, name) {
  const value = headers ? headers[name] : undefined;
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isBulkMail(headers) {
  if (readHeader(headers, 'list-unsubscribe')) return true;
  const precedence = readHeader(headers, 'precedence');
  return precedence === 'bulk' || precedence === 'list' || precedence === 'junk';
}

function isAutoReply(headers) {
  const autoSubmitted = readHeader(headers, 'auto-submitted');
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  return Boolean(readHeader(headers, 'x-autoreply') || readHeader(headers, 'x-autorespond'));
}

// A blocklist entry is a full address or a bare domain; a domain also blocks its subdomains.
function isBlocked(email, blocklist) {
  if (!blocklist || !blocklist.size) return false;
  const { email: address, domain } = splitAddress(email);
  if (blocklist.has(address)) return true;
  if (!domain) return false;
  const labels = domain.split('.');
  for (let start = 0; start < labels.length - 1; start += 1) {
    if (blocklist.has(labels.slice(start).join('.'))) return true;
  }
  return false;
}

function normalizeBlockPattern(pattern) {
  const value = String(pattern || '').trim().toLowerCase().replace(/^@/, '');
  if (!value || /\s/.test(value)) return null;
  if (value.includes('@')) {
    const { localPart, domain } = splitAddress(value);
    return localPart && domain.includes('.') ? value : null;
  }
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) ? value : null;
}

/**
 * @param {object} input
 * @param {string} input.fromEmail        sender address
 * @param {string} input.mailboxEmail     address of the connected mailbox
 * @param {object} [input.headers]        lowercase header names → values (may be missing)
 * @param {Set<string>} [input.blocklist] the owner's blocked addresses and domains
 * @param {boolean} [input.isMatched]     the processors linked it to a lead/partner
 */
function classifyMessage({ fromEmail, mailboxEmail, headers, blocklist, isMatched }) {
  if (isMatched) return CLASSIFICATIONS.MATCHED;

  const sender = splitAddress(fromEmail);
  if (!sender.domain) return CLASSIFICATIONS.IGNORED;

  const ownDomain = splitAddress(mailboxEmail).domain;
  if (ownDomain && sender.domain === ownDomain && !isFreeEmailDomain(ownDomain)) {
    return CLASSIFICATIONS.INTERNAL;
  }

  if (isNoReplyAddress(sender.email) || isBulkMail(headers) || isAutoReply(headers)
      || isBlocked(sender.email, blocklist)) {
    return CLASSIFICATIONS.IGNORED;
  }
  return CLASSIFICATIONS.UNKNOWN;
}

// "acme-group.pl" → "Acme Group"; "shop.acme.com.pl" → "Acme".
function companyNameFromDomain(domain) {
  const labels = String(domain || '').toLowerCase().split('.').filter(Boolean);
  if (labels.length < 2) return '';
  labels.pop();
  if (labels.length > 1 && SECOND_LEVEL_SUFFIXES.has(labels[labels.length - 1])) labels.pop();
  const companyLabel = labels[labels.length - 1];
  return companyLabel
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

module.exports = {
  CLASSIFICATIONS,
  FREE_EMAIL_DOMAINS,
  splitAddress,
  isFreeEmailDomain,
  isNoReplyAddress,
  isBulkMail,
  isAutoReply,
  isBlocked,
  normalizeBlockPattern,
  classifyMessage,
  companyNameFromDomain,
};
