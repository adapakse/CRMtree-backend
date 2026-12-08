---
paths:
  - "src/**/*.js"
---

### Komunikaty API — tylko po angielsku (decyzja Adama, 2026-10-05)

Komunikaty zwracane przez API (`res.status(...).json({ error })`, komunikaty walidacji) **nie
są tłumaczone na 10 języków — piszemy je wyłącznie po angielsku.** Nie buduj dla nich katalogu
tłumaczeń. Nowe trasy (finanse projektu, KSeF, faktury w Dokumentach, kontrola terminów) są już
po angielsku; starsze moduły mają jeszcze ok. 840 polskich komunikatów w ponad 50 plikach.
Ich zamiana na angielskie to osobna, szeroka zmiana — uzgodnij termin z Adamem (inne sesje
pracują w tych samych plikach) i popraw razem z nią testy, które sprawdzają polskie brzmienie.
Frontend nie powinien pokazywać komunikatu API wprost tam, gdzie może dać własny, przetłumaczony.

## Code quality standards

### Language
- **All code must be written in English**: variable names, function names, class names,
  constant names, and inline comments.
- API messages (errors and validation messages returned in responses) are written in English
  only — decision of 2026-10-05, see "Komunikaty API — tylko po angielsku". Older modules still
  return Polish messages; do not add new Polish ones.
- User-facing texts that ARE translated (e-mails, the KSeF invoice PDF) live in
  `src/i18n/<scope>/<lang>.json`, never as literals in code.

### Naming conventions
- Use descriptive, self-explanatory names — a reader should understand intent without
  needing a comment.
- Prefer `getLeadsByStage()` over `getData()` or `fn1()`.
- Boolean variables: use `is`, `has`, `can`, `should` prefix
  (`isActive`, `hasPermission`, `canDelete`).
- Route handler files: `crm-leads.js`, `crm-partners.js` (kebab-case, domain prefix).
- Avoid abbreviations unless universally understood (`url`, `id`, `api`, `req`, `res`).

### KISS — Keep It Simple, Stupid
- Solve the problem at hand, not hypothetical future problems.
- Three similar lines of code are better than a premature abstraction.
- If a function does more than one thing, split it.
- Avoid over-engineering: no unnecessary middleware chains, factories, or design
  patterns unless complexity clearly justifies them.

### Clean Code (Node.js/Express-specific)
- One route file = one domain (`crm-leads.js`, `crm-partners.js`).
- Route handlers must be thin — business logic belongs in services, not inline in routes.
- Always use parameterized queries (`$1, $2`) — never string-interpolate SQL (SQL injection).
- Use `async/await` consistently — no mixing with `.then()` chains.
- Always pass errors to `next(err)` or use the `validate` middleware — no silent catches.
- Do not add comments that explain *what* the code does — well-named identifiers
  already do that. Only add a comment when explaining *why* something non-obvious
  is done (a workaround, a constraint, a subtle invariant).
- No dead code, no commented-out blocks left in the codebase.

### Security
- Never string-interpolate user input into SQL queries (use parameterized queries only).
- Never log sensitive data (passwords, tokens, personal data).
- Validate all incoming request data at route level using `express-validator`.
- Validate all data at system boundaries (request body, query params, external APIs).
