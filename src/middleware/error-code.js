'use strict';
// middleware/error-code.js
//
// API messages are not translated (see CLAUDE.md, "Kody błędów"). So that a
// failure still reaches the user in their language, every error answer that
// carries a known message gets its stable `code` here; the web and the mobile
// app hold a text for each code in all 10 languages.
//
// The catalog (config/errorCodes.json: message → code) is the one place that
// knows the codes of the older modules — their ~60 route and service files
// are not touched. An answer that already has a `code` is left alone.
// `npm run errors:check` lists messages in the source that the catalog lacks.

const { codes: CODE_BY_MESSAGE, patterns: PATTERN_ENTRIES = [] } = require('../config/errorCodes.json');

// A few messages are a fixed opening followed by details the server appends
// ("Błąd wysyłki emaila: <reason>"): their catalog entry ends with ": ".
const OPENINGS = Object.keys(CODE_BY_MESSAGE).filter((message) => message.endsWith(': '));

function codeOf(message) {
  if (Object.prototype.hasOwnProperty.call(CODE_BY_MESSAGE, message)) return CODE_BY_MESSAGE[message];
  const opening = OPENINGS.find((candidate) => message.startsWith(candidate));
  return opening ? CODE_BY_MESSAGE[opening] : null;
}

// Messages built from values ("Plik zawiera 1200 wierszy. Limit: 1000") are
// recognised by their fixed wording; the values go out as `params`, which the
// clients put into their own text.
const PATTERNS = PATTERN_ENTRIES.map((entry) => ({ ...entry, regex: new RegExp(entry.pattern, 's') }));

function matchPattern(message) {
  for (const { regex, code, params } of PATTERNS) {
    const match = regex.exec(message);
    if (match) return { code, params: Object.fromEntries(params.map((name, index) => [name, match[index + 1]])) };
  }
  return null;
}

function attachErrorCode(req, res, next) {
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    const isCodelessError = res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body)
      && typeof body.error === 'string' && !body.code;
    if (!isCodelessError) return sendJson(body);
    const code = codeOf(body.error);
    if (code) return sendJson({ ...body, code });
    const matched = matchPattern(body.error);
    return sendJson(matched ? { ...body, ...matched } : body);
  };
  next();
}

module.exports = { attachErrorCode, codeOf, matchPattern };
