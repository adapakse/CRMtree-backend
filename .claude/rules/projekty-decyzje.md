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
---

## Moduł Projekty

Projekty z zespołem, zadaniami, osią czasu i czatem. Osobny moduł poza CRM — dostępny dla
każdego usera tenanta, niezależnie od roli handlowej. Zobacz też `CRMtree-frontend/CLAUDE.md`.

### Decyzje biznesowe (Adam, 2026-10-03/04) — nie cofaj bez pytania

- **Flaga modułu `projects`** w `tenant_features`, włączana ręcznie przez superadmina, bez
  związku z planem billingowym. Migracja 0309 wstawia wiersz „wyłączone” każdemu tenantowi.
- **Role w projekcie:** `pm`, `internal_participant`, `external_participant`, `controller`
  + poziom `full` / `read`. PM zawsze `full`, kontroler zawsze `read` (nie edytuje treści,
  ale zmienia status na dowolnym zadaniu wg macierzy przejść). Uczestnik z `full` edytuje
  tylko zadania, do których jest przypisany. Osoby i zadanie nadrzędne ustawia tylko PM.
  Admin tenanta zarządza każdym projektem jak PM.
- **Zakładanie projektów:** `users.can_create_projects` (nadaje admin) albo admin; twórca
  zostaje PM-em. Projekt musi mieć co najmniej jednego PM-a.
- **Konto zewnętrzne (`users.is_external`):** zwykłe, płatne konto, które ma dostęp wyłącznie
  do Projektów. `requireAuth` odrzuca jego żądania poza `/api/projects`, `/api/auth`,
  `/api/profile`, `/api/admin/settings` (lista `EXTERNAL_USER_API_PREFIXES` w
  `middleware/auth.js`). W projekcie widzi tylko zadania przypisane do siebie.
- **Projektów i zadań się nie usuwa.** Projekt można zamknąć (tylko do odczytu, znika z
  domyślnej listy) i otworzyć ponownie. Pozycje słowników się dezaktywuje.
- **Słowniki per tenant** (statusy z kategorią `todo`/`in_progress`/`done`, typy, priorytety),
  macierz przejść statusów per rola, definicje pól dodatkowych. Domyślne wartości powstają
  leniwie przy pierwszym użyciu (`projectConfigService.ensureDefaults`), nie w migracji.
- **Pola dodatkowe** definiuje admin tenanta, PM dołącza je do projektu (nie do pojedynczego
  zadania) z flagą wymagalności. Wartości leżą w `project_tasks.custom_values` (JSONB,
  klucz = id definicji). Typy: `text`, `number`, `list`, `date`, `money` (kwota + waluta).
- **Zadania projektowe NIE są w tabelach aktywności CRM.** Mają własną tabelę i są podpięte
  jako kolejne źródło do tych samych list i joba przypomnień. Nie przenoś ich do
  `crm_lead_activities` / `crm_partner_activities` — te tabele wymagają leada/partnera i
  zasilają raporty.
- **Powiązanie z CRM:** projekt ma najwyżej jedno powiązanie — `lead_id` albo `partner_id`
  (CHECK w bazie). Jeden lead/partner może mieć wiele projektów. Wiąże tylko osoba z dostępem
  do CRM i tylko z rekordem w swoim zakresie. Przy konwersji leada projekty przechodzą na
  partnera (`moveLeadProjectsToPartner` w trasie migracji leada).
- **Widoczność na karcie leada/partnera:** projekty i ich zadania widzi każdy, kto widzi
  kartę, także bez członkostwa w projekcie (`can_open` mówi, czy może wejść do projektu).
- **Godzina zadania jest opcjonalna** (zadanie Adama dla Prismy, 2026-11-25):
  `project_tasks.end_time` (migracja 0343), w API `end_time` jako `"HH:MM"` albo `null`.
  Wymaga daty zakończenia i znika razem z nią. Z godziną przypomnienie względne wychodzi o tej
  godzinie, a kalendarz stawia zadanie o niej; **bez godziny jak dotąd o 09:00**
  `Europe/Warsaw` (`REMINDER_LOCAL_TIME` w `projectTaskService.js`). Terminowość („po
  terminie”, „zagrożone”) dalej liczy się wyłącznie po dacie — godzina jej nie zmienia.

### Aplikacja mobilna (decyzje Adama, 2026-10-08)

Aplikacja `crmtree-mobile` ma moduł Projekty (lista, karta projektu, zadania, czat) i dostaje
kontrolę terminów oraz finanse projektu. Opis dla sesji mobilnej:
`crmtree-frontend/docs/mobile-handoff-project-deadlines-finance.md`. Ustalenia, które wiążą też
backend:

- telefon ma **pełny zestaw filtrów** z list webowych i doładowuje kolejne strony przy
  przewijaniu (te same trasy i parametry co web);
- **Gantt jest budowany także w telefonie** (`/tasks/gantt`, `/portfolio/gantt`);
- **powiadomień push o terminach nie ma** — wystarczają maile; nie dodawaj ich bez pytania;
- **finanse w telefonie są tylko do odczytu** (bez dodawania i edycji kosztów), a **KSeF jest
  wyłącznie w webie**.

### Poza zakresem

Załączniki, zależności między zadaniami, edycja i usuwanie
wiadomości czatu. W finansach: VAT, wiele walut w jednym projekcie. W KSeF: faktury korygujące,
faktury sprzedaży jako przychód, integracja z płatnościami.
