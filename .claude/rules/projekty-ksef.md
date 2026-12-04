---
paths:
  - "src/routes/ksef.js"
  - "src/routes/admin-ksef.js"
  - "src/services/ksef*.js"
  - "src/jobs/ksef-sync.js"
  - "src/services/invoiceDocumentService.js"
  - "src/services/invoiceVisualisationPdfService.js"
  - "src/routes/project-finance.js"
  - "src/__tests__/ksef*.test.js"
  - "src/__tests__/invoice*.test.js"
  - "src/__tests__/helpers/ksefMock.js"
---

### Faktury kosztowe z KSeF — etap 3 (decyzje biznesowe, 2026-10-05) — nie cofaj bez pytania

Faktury zakupu pobierane z KSeF (Krajowy System e-Faktur, API 2.0) do lokalnej kopii i
wiązane z pozycjami kosztów projektu. Istnieją tylko u tenantów z włączonymi finansami
projektów — przy wyłączonych każda trasa KSeF odpowiada 403, a job pomija tenanta.

- **Konfiguracja należy do admina tenanta** (nie superadmina): lista firm, każda = własny
  NIP tenanta (nabywca na fakturach) + token KSeF wklejony przez admina. Wiele NIP-ów na
  tenanta jest dozwolone, każdy raz. Token jest sprawdzany przez **uwierzytelnienie w KSeF
  przed zapisem**, leży zaszyfrowany (`src/utils/encrypt.js` — ten sam mechanizm co sekrety
  WhatsApp i skrzynek) i **nigdy nie wraca w API** — tylko `token_hint` (4 ostatnie znaki).
  Nie loguj tokenu ani tokenów dostępowych. Usunięcie firmy zostawia jej faktury
  (`company_id` → NULL).
- **Zakres pierwszej synchronizacji:** ustawienie tenanta `ksef_initial_sync_days` w
  `app_settings` (domyślnie 30, 1–365). Liczy się wg daty trwałego zapisu w KSeF, nie daty
  wystawienia; obowiązuje dla firm dodanych po zmianie.
- **Synchronizacja:** job co 30 minut + „synchronizuj teraz” (`POST /api/ksef/sync`, 202,
  działa w tle). Tylko faktury zakupu (`Subject2`), **korekty są pomijane** (typ zaczynający
  się od `KOR`). Zapisujemy surowy XML i pola sparsowane. Filtr eksportu to data trwałego
  zapisu (`PermanentStorage`), kursor `ksef_companies.sync_from` idzie tylko do przodu i jest
  zapisywany po każdym oknie (okno ≤ 90 dni, ostatnie otwarte — do znacznika HWM). Maks. 6
  eksportów na przebieg (limit KSeF: 20 eksportów/h na NIP). HWM spóźnia się ok. 2 minuty —
  pusty wynik tuż po wystawieniu faktury jest normalny. Wstawianie przez
  `ON CONFLICT (tenant_id, ksef_number) DO NOTHING`.
- **Jedna synchronizacja firmy naraz, także między instancjami:** sesyjna blokada doradcza
  Postgresa (`pg_try_advisory_lock`) trzymana na osobnym połączeniu przez cały przebieg.
- **Status firmy:** `active`; `invalid` — KSeF odrzucił token, firma wypada z synchronizacji
  do czasu podmiany tokenu; `error` — inny błąd (sieć, 5xx, limit, zepsuta paczka), ponawiany
  w następnym przebiegu, opis w `last_error`. Jedna firma z błędem nie zatrzymuje pozostałych.
- **HTTP 429:** czekamy tyle, ile każe `Retry-After` (do 60 s, do 3 razy); dłuższe czekanie
  kończy przebieg błędem. Token dostępowy (ok. 15 min) jest odświeżany przed oknem, gdy
  zostało mu mniej niż 5 minut; odmowa odświeżenia → ponowne uwierzytelnienie.
- **VAT faktury walutowej:** metadane KSeF podają VAT w PLN, a netto/brutto w walucie
  faktury — zapisujemy VAT jako brutto − netto.
- **Pola z XML są opcjonalne** (data sprzedaży, termin i forma płatności, rachunek, znacznik
  i data zapłaty, kwota do zapłaty, adresy, pozycje): brak elementu = `null`, nigdy błąd.
  Parser to `fast-xml-parser` z wartościami jako tekst (NIP i rachunek zachowują zera).
- **Kto widzi faktury:** osobne uprawnienie `users.can_view_ksef_invoices` nadawane przez
  admina tenanta w panelu użytkowników (`/api/auth/me` je zwraca); admin ma je zawsze. Konto
  zewnętrzne nie może go dostać. Bez niego każda trasa `/api/ksef` odpowiada 403.
- **Wiązanie z kosztami:** pozycja kosztu MOŻE wskazywać fakturę
  (`project_cost_items.ksef_invoice_id`), nie musi. `POST …/finance/costs` z
  `ksef_invoice_id`: kwota domyślna = całe netto faktury (edytowalna), data = data
  wystawienia, dostawca i numer dokumentu z faktury. Przy innej walucie niż projekt kwota
  domyślna liczy się kursem NBP z dnia roboczego przed datą **wystawienia** faktury (nie datą
  kosztu); jawne `amount` wygrywa. Istniejącą pozycję podpina i odpina
  `PATCH` z `ksef_invoice_id` / `null`; usunięcie pozycji usuwa powiązanie.
- **Wiązanie nigdy nie jest blokowane.** Ta sama faktura może być powiązana wiele razy — z
  wieloma zadaniami i projektami, nawet dwa razy z tym samym. Zamiast blokady każda
  odpowiedź z powiązaną pozycją niesie `ksef_invoice` (z `links_count`, `linked_total`,
  `is_over_allocated`) i `other_links` (pozostałe pozycje tej samej faktury).
  `linked_total` jest w walucie faktury: powiązanie w tej samej walucie liczy się kwotą;
  w innej — `original_amount`, jeśli wpisano go w walucie faktury, inaczej kwotą przeliczoną
  kursem NBP dla daty wystawienia; brak kursu → `null` (nie zgadujemy).
  `is_over_allocated` = `linked_total` > netto faktury; liczą się pozycje `planned`
  i `incurred`.
- **Kto wiąże:** kto może zapisywać finanse projektu (PM, admin tenanta) **i** ma uprawnienie
  KSeF. Uczestnik z opcją „dodaje koszty do własnych zadań” nigdy nie użyje faktury KSeF.
  Podsumowanie faktury i `other_links` widzi każdy, kto czyta finanse projektu — także bez
  uprawnienia KSeF (uczestnik widzący tylko własne pozycje ich nie dostaje). Zamknięty
  projekt — tylko odczyt. Podpięcie i odpięcie idą do `audit_logs` jak inne zmiany kosztu
  (`ksef_invoice_id` w `before_state` / `after_state`).

### Faktury KSeF w Dokumentach — etap 4 (decyzje biznesowe, 2026-10-05) — nie cofaj bez pytania

Fakturę z KSeF rejestruje się jako dokument typu „Faktura” (mapowanie pól — sekcja „Moduł
Dokumenty”). Kod: `invoiceDocumentService.js`, PDF: `invoiceVisualisationPdfService.js`.

- **Kiedy:** automatycznie przy pierwszym powiązaniu faktury z pozycją kosztu (utworzenie
  pozycji z `ksef_invoice_id` albo podpięcie przez `PATCH`) oraz jawnie:
  `POST /api/ksef/invoices/:id/document` (uprawnienie KSeF; 201 nowy dokument, 200 gdy już
  był). **Jeden żywy dokument na fakturę KSeF** (częściowy indeks unikalny po
  `tenant_id, ksef_invoice_id`); usunięty dokument zwalnia fakturę do ponownej rejestracji.
- **Grupa dostępu:** admin tenanta wybiera JEDNĄ grupę dla dokumentów faktur w ustawieniach
  KSeF (`PUT /api/admin/ksef/settings` z `invoice_documents_group_id`, `null` czyści;
  `GET /api/admin/ksef` zwraca `invoice_documents_group`). Leży w `app_settings` pod kluczem
  `ksef_invoice_documents_group_id`. Bez wybranej (albo po dezaktywacji) grupy rejestracja
  automatyczna jest pomijana — **wiązanie z kosztem i tak się udaje** — a jawna odpowiada 409.
  Listy i szczegóły faktur niosą `document_id` i `is_document_group_configured`.
- **Bez obiegu:** dokument dostaje status `completed` („zarejestrowany, nic do zrobienia”),
  żadnych zadań akceptacji ani podpisu. Właściciel = użytkownik, którego akcja go
  zarejestrowała (może nie należeć do grupy — wtedy sam dokumentu nie otworzy).
- **Dane** z wiersza `ksef_invoices`: numer, sprzedawca, nabywca, daty, kwoty, waluta,
  rachunek; status płatności: `is_paid` → `paid`, zapłata częściowa → `partially_paid`,
  inaczej `unpaid`. Późniejsze zmiany w dokumencie są ręczne — synchronizacja go nie nadpisuje.
- **Wizualizacja PDF jest głównym plikiem dokumentu** (wersja 1), więc istniejący podgląd
  pokazuje ją bez zmian we frontendzie. Zawiera wyraźną informację, że to wizualizacja danych
  z KSeF, a nie oryginał. Etykiety idą przez i18n (zakres `invoicePdf`), język = domyślny
  język tenanta. Ta sama biblioteka i czcionka co faktura rozliczeniowa
  (`src/utils/pdfDocument.js`: PDFKit + DejaVu, wyłączone ligatury) — nie dodawaj drugiej
  biblioteki PDF. Treść powstaje w `buildVisualisationContent` (testowalna bez renderowania).
- **Pozycja kosztu ↔ dokument faktury** (`project_cost_items.document_id`): pozycja powiązana
  z fakturą KSeF zawsze wskazuje dokument zarejestrowany z tej faktury (albo żaden) — pole
  `document_id` w żądaniu jest wtedy ignorowane, a rejestracja dokumentu uzupełnia je także
  na wcześniejszych pozycjach. Dokument wpisany ręcznie podpina i odpina (`POST` / `PATCH`
  z `document_id`) osoba z prawem zapisu finansów projektu, która widzi dokument; uprawnienie
  KSeF nie jest potrzebne. Podanie dokumentu zarejestrowanego z KSeF jest wiązaniem tej
  faktury KSeF (z jej regułą uprawnień). Dokumentu ręcznego i faktury KSeF nie łączy się na
  jednej pozycji (400).
- **`other_links` jest wspólne:** wszystkie pozostałe pozycje dzielące fakturę KSeF **albo**
  dokument, każda raz. Wiązanie nadal nigdy nie jest blokowane. Pozycja niesie też
  `document` (id, numer, nazwa, `can_open` dla oglądającego).
- Poza zakresem: korekty, faktury sprzedaży, integracja z płatnościami/bankiem, odświeżanie
  dokumentu po zmianie faktury.

**Zmienna środowiskowa:** `KSEF_ENVIRONMENT` = `test` | `production` (to nie sekret —
zwykła zmienna Container Appa). Pusta = integracja wyłączona: job nie startuje (ostrzeżenie
w logu), zapis tokenu i „synchronizuj teraz” odpowiadają 400, ekran konfiguracji dostaje
`is_configured: false`. Adresy API są w `ksefApiClient.js`. Klucz szyfrowania tokenów to
istniejące `EMAIL_ENCRYPTION_KEY` (z fallbackiem na `JWT_SECRET`) — zmiana klucza unieważnia
zapisane tokeny.

**Token testowy:** środowisko testowe MF (`api-test.ksef.mf.gov.pl`) przyjmuje dowolny NIP
z poprawną sumą kontrolną i certyfikat samopodpisany (tylko z
`?verifyCertificateChain=false`). Token powstaje tak: uwierzytelnienie XAdES pieczęcią
samopodpisaną dla NIP-u nabywcy → `POST /tokens` z `permissions: ["InvoiceRead"]` (wartość
tokenu wraca tylko raz) → faktury testowe wysyła się sesją online jako inny NIP
(sprzedawca). Backend nie zawiera kodu XAdES — to narzędzie deweloperskie, nie funkcja
aplikacji. Lokalnie ustaw `KSEF_ENVIRONMENT=test` w `.env.local`. Testy Jest nie wołają
prawdziwego KSeF (`src/__tests__/helpers/ksefMock.js` udaje API z prawdziwym RSA/AES).
