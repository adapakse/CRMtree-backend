'use strict';
// scripts/error-codes-check.js — `npm run errors:check`
//
// Lists the error messages in src/ that the catalog (src/config/errorCodes.json)
// does not know: such a message reaches a user of another language only as a
// general "why it failed" text. Give it a code (in the catalog, or right at
// the call site) and a text in the web's and the mobile app's 10 languages —
// or add it to "unlisted" when no person can ever see it.
//
// Exits with 0 either way: it is a report, not a gate.

const fs = require('fs');
const path = require('path');
const catalog = require('../src/config/errorCodes.json');

const SOURCE_ROOT = path.join(__dirname, '..', 'src');
const SKIPPED_FOLDERS = ['__tests__', 'migrations', 'i18n', 'openapi'];
// The super-admin panel and the public pages are Polish on purpose.
const SKIPPED_FILES = new Set([
  'routes/admin-tenants.js', 'routes/admin-billing.js', 'routes/public-blog.js',
  'services/testAccountService.js', 'routes/admin-data.js',
]);
const LITERAL = String.raw`(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)")`;
const PATTERNS = [
  new RegExp(String.raw`\berror:\s*` + LITERAL, 'g'),
  new RegExp(String.raw`httpError\(\s*\d+\s*,\s*` + LITERAL, 'g'),
];

function listSourceFiles(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED_FOLDERS.includes(entry.name) ? [] : listSourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

const known = new Set([...Object.keys(catalog.codes), ...catalog.unlisted]);
const missing = [];
for (const file of listSourceFiles(SOURCE_ROOT)) {
  const relative = path.relative(SOURCE_ROOT, file).replace(/\\/g, '/');
  if (SKIPPED_FILES.has(relative)) continue;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const pattern of PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        const message = (match[1] ?? match[2] ?? '').replace(/\\(['"])/g, '$1');
        const hasOwnCode = /code:\s*'/.test(line) || /',\s*'[A-Z][A-Z0-9_]+'/.test(line);
        if (message.length >= 4 && !hasOwnCode && !known.has(message)) {
          missing.push(`${relative}:${index + 1}  ${message}`);
        }
      }
    }
  });
}

if (missing.length) {
  console.log(`${missing.length} error message(s) without a code:\n`);
  console.log(missing.join('\n'));
} else {
  console.log(`Every error message has a code (${Object.keys(catalog.codes).length} in the catalog).`);
}
