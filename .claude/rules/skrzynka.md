---
paths:
  - "src/services/mailbox*.js"
  - "src/services/leadCreateService.js"
  - "src/routes/crm-inbox.js"
  - "src/routes/admin-inbox.js"
  - "src/jobs/mailbox-*.js"
  - "src/middleware/lead-create-rules.js"
  - "src/__tests__/mailbox*.test.js"
  - "src/__tests__/inbox-independent.*.test.js"
---

## Skrzynka (moduł `email_inbox`)

Prywatna skrzynka handlowca w CRM: wszystkie przychodzące maile z jego podłączonej skrzynki, także
od nadawców, których nie ma w CRM — z nich jednym kliknięciem powstaje lead. Etap 1 (decyzje Adama,
2026-12-11).

### Decyzje — nie cofaj bez pytania
- **Prywatność:** skrzynkę widzi wyłącznie jej właściciel. Admin firmy i super admin nie mają
  żadnej ścieżki do cudzej skrzynki — każde zapytanie filtruje po `mailbox_user_id = req.user.id`,
  cudza wiadomość to 404.
- **Indeks trzyma tylko metadane** (`mailbox_messages`: nadawca, temat, 300 znaków zajawki). Treść
  i załączniki czytane są na żywo od dostawcy (`GET /api/crm/inbox/:id`).
- **Moduł dodatkowo płatny:** flaga `email_inbox` w `tenant_features`, migracja 0357 wstawia każdej
  firmie jawne `FALSE` (brak wiersza liczy się jako „włączone”). Włącza super admin.
- **Nadawca z firmy, która już jest w CRM** (ta sama domena w leadach, kontaktach lub partnerach):
  mail sam przypina się do tego rekordu — w Skrzynce i na karcie (decyzja Adama, 2026-12-14),
  na bieżąco i przy pierwszym pobraniu. Warunek: domenę ma dokładnie jeden lead lub partner; gdy
  kilka, nic nie zgadujemy i mail zostaje „od nieznanego”. Dopasowanie procesorów po dokładnym
  adresie i wątku zostaje bez zmian. Maile pominięte (newsletter, blokowani) i wewnętrzne nie są
  przypinane po domenie.
- Gdy mail mimo to jest „od nieznanego”, a firma jest w CRM (kilka rekordów na domenie, rekord
  założony później): tworzenie leada jest blokowane (409 `MAILBOX_SENDER_ALREADY_IN_CRM`) ze
  wskazaniem właściciela.
  Identyfikator rekordu dostaje tylko ten, kto może na nim pracować (`can_link`). Darmowe domeny
  (gmail.com itd.) nigdy nie liczą się jako „ta sama firma”.
- **Retencja:** maile niepowiązane (`unknown`, `ignored`, `dismissed`, `internal`) są kasowane po N
  dniach od daty maila; powiązanych (`matched`) nie kasujemy. N ustawia admin firmy
  (`mailbox_retention_days`, domyślnie 90, 1–365).
- **Pierwsze pobranie:** `mailbox_backfill_days` (domyślnie 30), nigdy więcej niż retencja. Tylko
  folder Odebrane.
- Odłączenie skrzynki kasuje jej indeks i wpis kolejki pobrania; lista blokowanych zostaje.

### Jak to działa
- Procesory (`gmailProcessor`, `outlookProcessor`, `zohoProcessor`) dopasowują maile jak dotąd
  (`matchAndRecordMessage`, logika nietknięta), a po nich `mailboxIndexService.indexIncomingMessage`
  zapisuje wiersz indeksu. Czy mail jest „powiązany”, indeks odczytuje z aktywności, które zapisał
  procesor. Błąd indeksowania jest logowany i nie przerywa synchronizacji.
- Klasyfikacja (`mailboxClassifier.js`, czyste funkcje): `matched` → `internal` (własna, niedarmowa
  domena) → `ignored` (no-reply, `List-Unsubscribe`, `Precedence: bulk|list`, autoodpowiedzi, lista
  blokowanych) → `unknown`. Zoho nie zwraca nagłówków, więc tam działa tylko no-reply i blokowani.
- `mailboxService.js` — lista, liczniki, treść, propozycja leada, utworzenie leada, podpięcie,
  ignorowanie, lista blokowanych, ustawienia, retencja. Utworzenie leada i podpięcie przenoszą
  wszystkie maile nadawcy z tej skrzynki na rekord: jedna aktywność `email` na wątek. Wątek, który
  już wisi na innym rekordzie, zostaje tam, a indeks wskazuje ten rekord.
- Tworzenie leada jest w jednym miejscu: `leadCreateService.createLead` — używa go
  `POST /api/crm/leads` i skrzynka.
- `mailboxBackfillService.js` + `jobs/mailbox-backfill.js` (co minutę): kolejkuje każdą podłączoną
  skrzynkę firmy z modułem, która nie ma wiersza w `mailbox_backfills`, i pobiera po 4 strony × 25
  maili na przebieg, zapisując kursor. Pobranie wstecz nie uruchamia procesorów. Mail znanego
  nadawcy (dokładny adres, potem jedyny rekord domeny) trafia na kartę leada lub partnera jako
  aktywność `email` — od razu „przeczytana”, tak jak wiersz indeksu, żeby stara poczta nie
  wyglądała na nową.
- Przypinanie po domenie robi `mailboxIndexService` po zapisaniu wiersza indeksu:
  `mailboxService.findSingleSenderDomainRecord` + `attachSenderToRecord` (ta sama ścieżka co
  ręczne „Podepnij do…”, bez dodawania osoby kontaktowej).
- `jobs/mailbox-retention.js` (co godzinę) kasuje przeterminowane wiersze.
- Powiązany rekord poza zakresem czytelnika: lista i podgląd mówią tylko „powiązany”
  (`is_linked_record_hidden`), bez identyfikatora i nazwy.

### Trasy
- `/api/crm/inbox` — `GET /` (`view=all|unknown|linked`, `q`, `page`, `page_size` ≤ 50), `/counts`,
  `/blocklist` (GET, POST, DELETE `/:entryId`), `/:id`, `/:id/lead-draft`, POST `/:id/create-lead`,
  `/:id/link`, `/:id/dismiss`.
- `/api/admin/inbox/settings` — GET, PUT (`retention_days`, `backfill_days`), tylko admin firmy.

### Testy
`npm test -- mailbox inbox-independent`. `mailbox-inbox` i `mailbox-backfill` chodzą na bazie,
dostawca poczty jest w nich zawsze podstawiony. `inbox-independent.*` napisał niezależny agent ze
specyfikacji — nie dopasowuj ich oczekiwań do kodu.
