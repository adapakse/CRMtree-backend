---
paths:
  - "src/routes/projects.js"
  - "src/routes/project-tasks.js"
  - "src/routes/project-portfolio.js"
  - "src/routes/project-finance.js"
  - "src/routes/admin-project-config.js"
  - "src/services/project*.js"
  - "src/middleware/project-*.js"
  - "src/__tests__/project*.test.js"
  - "src/routes/ksef.js"
  - "src/routes/admin-ksef.js"
  - "src/services/ksef*.js"
  - "src/db/migrations/0307_*.sql"
  - "src/db/migrations/0309_*.sql"
  - "src/db/migrations/031[0-1]_*.sql"
  - "src/db/migrations/0316_*.sql"
  - "src/db/migrations/0317_*.sql"
  - "src/db/migrations/0319_*.sql"
  - "src/db/migrations/0320_*.sql"
  - "src/db/migrations/0326_*.sql"
---

### Baza danych (migracje 0307–0311, finanse 0316–0317, KSeF 0319, faktury w Dokumentach 0320, terminy 0326)

Numer 0326 noszą dwa pliki (`0326_project_deadlines.sql` i `0326_tenant_lead_stages.sql` z
innej, równoległej zmiany). To nieszkodliwe — migracje są śledzone po nazwie pliku i nie zależą
od siebie — ale przed dodaniem migracji zawsze zrób `git fetch` i sprawdź numery na
`origin/develop`: przy kilku sesjach pracujących naraz numer „następny wolny” szybko się
dezaktualizuje.

`project_task_statuses`, `project_task_types`, `project_task_priorities`,
`project_status_transitions`, `project_field_definitions`, `projects`, `project_members`,
`project_fields`, `project_tasks`, `project_task_assignees`, `project_messages`. Kolumny na
`users`: `phone`, `company`, `department`, `is_external`, `can_create_projects`.
Numer zadania = `projects.key` (prefiks generowany z nazwy przy zakładaniu, niezmienny) +
licznik `projects.next_task_number`.

Finanse: `project_cost_categories`, `project_finance` (0–1 wiersz na projekt: waluta,
planowany przychód, `participants_can_add_costs`), `project_category_budgets`,
`project_cost_items` (z kolumnami `original_amount`, `original_currency`, `exchange_rate`,
`exchange_rate_date`), `project_revenue_items`, kolumna `project_tasks.planned_cost` oraz
globalna tabela kursów `nbp_exchange_rates`.

KSeF: `ksef_companies` (NIP, zaszyfrowany token, `token_hint`, `status`, `last_error`,
kursor `sync_from`, `last_attempt_at`, `last_synced_at`; `UNIQUE (tenant_id, nip)`),
`ksef_invoices` (pola z metadanych i XML, `payment` i `lines` jako JSONB, `metadata`,
`raw_xml`; `UNIQUE (tenant_id, ksef_number)`), kolumny
`project_cost_items.ksef_invoice_id` / `ksef_linked_by` / `ksef_linked_at` oraz
`users.can_view_ksef_invoices`.

Faktury w Dokumentach (0320): kolumny faktury na `documents` (lista w sekcji „Moduł
Dokumenty”), `project_cost_items.document_id` / `document_linked_by` / `document_linked_at`,
słownik `doc_payment_statuses` dla każdego tenanta i kod `invoice` dopisany do `doc_types`.

Kontrola terminów (0326): `projects.start_date` / `end_date`,
`project_tasks.original_end_date` / `completed_at`,
`users.project_deadline_notifications_enabled`, tabela `project_deadline_digests`
(`user_id`, `digest_date`). Migracja uzupełnia istniejące zadania z `audit_logs`: termin
pierwotny = wartość sprzed pierwszej zapisanej zmiany terminu (inaczej termin bieżący),
`completed_at` = ostatnie zapisane wejście w status `done` (inaczej `NULL`).

### Kluczowe pliki

- `src/routes/projects.js` — projekty, członkowie, pola, powiązanie z CRM, czat projektu,
  `GET /assigned-tasks` (musi być zarejestrowane przed `/:id`).
- `src/routes/project-tasks.js` — zadania, historia, czat zadania (`/api/projects/:id/tasks`),
  w tym `/search`, `/gantt` i `/assignee-summary` (zarejestrowane przed `/:taskId`).
- `src/routes/project-portfolio.js` (`/api/projects/portfolio`, montowane w `app.js` przed
  trasami z `/:id`) — widok międzyprojektowy: `/tasks`, `/gantt`, `/projects`.
- `src/middleware/project-list-query.js` — parametry stronicowania, sortowania i filtrów list.
- `src/routes/project-finance.js` — finanse projektu (`/api/projects/:id/finance`):
  podsumowanie, plan, pozycje kosztów i przychodów, planowany koszt zadania.
- `src/routes/admin-project-config.js` — konfiguracja admina tenanta, w tym przełącznik
  finansów i słownik `cost-categories`.
- `src/routes/admin-ksef.js` (`/api/admin/ksef`) — firmy i tokeny KSeF, zakres pierwszej
  synchronizacji. `src/routes/ksef.js` (`/api/ksef`) — lista i szczegóły faktur, stan firm,
  „synchronizuj teraz”. Wiązanie faktur idzie przez `project-finance.js`.
- KSeF w serwisach: `ksefApiClient.js` (HTTP: uwierzytelnienie tokenem, eksport, 429),
  `ksefPackage.js` (hash, AES, ZIP), `ksefInvoiceParser.js` (FA(3)), `ksefSyncService.js`
  (okna, kursor, blokada, statusy — reguły w nagłówku pliku), `ksefCompanyService.js`
  (konfiguracja i tokeny), `ksefInvoiceService.js` (lista, szczegóły, powiązania — reguła
  `linked_total` w nagłówku pliku), `invoiceDocumentService.js` (typ „Faktura”, rejestracja
  faktur KSeF, grupa dostępu, `project_links`), `invoiceVisualisationPdfService.js`.
  Job: `src/jobs/ksef-sync.js`.
- `src/middleware/project-access.js` — `loadProject` (404 także dla nie-członka, żeby nie
  ujawniać id), `requireProjectManager`, `requireOpenProject`, a dla finansów
  `requireFinanceEnabled`, `requireKsefAccess`, `loadFinanceAccess` i `requireFinance*` /
  `requireCost*`.
- Terminy: `projectDeadlineService.js` (reguły i fragmenty SQL terminowości oraz opóźnienia
  projektu), `projectDeadlineNotificationService.js` (maile), `projectTaskListService.js`
  + `projectTaskFilters.js` (stronicowane listy zadań), `projectPortfolioService.js` (zakres
  widoku międzyprojektowego).
- `src/services/projectService.js`, `projectTaskService.js` (reguły uprawnień do zadań są
  opisane w nagłówku pliku), `projectConfigService.js`, `projectCrmLinkService.js`,
  `projectMessageService.js`, `projectFinanceService.js` (reguły uprawnień do finansów
  w nagłówku pliku), `projectFinanceCalculations.js`.
- `GET /api/crm/leads/:id/projects` i `/api/crm/partners/:id/projects` — w trasach CRM.
- Przypomnienia: trzeci blok w `src/services/crmReminderService.js`; maile
  `sendProjectTaskAssigned` (od razu przy przypisaniu) i `sendProjectTaskReminder`. Ten sam
  job (`src/jobs/crm-reminders.js`) po przypomnieniach wysyła dzienne podsumowania terminów.
- Historia zadania: `audit_logs` z `metadata.task_id` (akcje `project_task_created` /
  `project_task_updated`).
- Testy: `src/__tests__/projects.test.js`, `project-tasks.test.js`,
  `project-deadlines.test.js` (terminowość, daty i opóźnienie projektu, termin pierwotny,
  filtry zadań, widok międzyprojektowy), `project-lists.test.js` (stronicowanie, sortowanie,
  oś czasu, filtry listy projektów), `project-deadline-emails.test.js` (maile),
  `projects-crm-integration.test.js`, `project-finance.test.js`,
  `projectFinanceCalculations.test.js` (bez bazy), `ksef-sync.test.js` (klient, paczki,
  synchronizacja), `ksef-invoices.test.js` (trasy, uprawnienia, wiązanie),
  `ksefInvoiceParser.test.js` (bez bazy; fixture to próbka MF `tpl-fa3-s3.xml`),
  `invoice-documents.test.js` (typ „Faktura”, rejestracja z KSeF, dokument ↔ koszt),
  `invoiceVisualisationPdf.test.js` (bez bazy).
