---
paths:
  - "src/services/projectDeadline*.js"
  - "src/services/projectTask*.js"
  - "src/services/projectPortfolioService.js"
  - "src/routes/project-tasks.js"
  - "src/routes/project-portfolio.js"
  - "src/jobs/crm-reminders.js"
  - "src/__tests__/project-deadline*.test.js"
  - "src/services/crmReminderService.js"
---

### Kontrola terminów (decyzje biznesowe, 2026-10-06) — nie cofaj bez pytania

Wszystko poniżej jest **liczone przy odczycie, nigdy zapisywane jako status**. „Dziś” to data
w strefie `Europe/Warsaw` (ta sama co przypomnienia). Reguły: nagłówek
`projectDeadlineService.js`.

- **Terminowość zadania** (`timeliness`): `overdue` — termin (`end_date`) przed dziś i kategoria
  statusu inna niż `done`; `at_risk` — nie po terminie, kategoria `todo` i termin w oknie
  dziś … dziś+N (włącznie); `on_time` — każde inne niezakończone zadanie z terminem. Zadanie
  bez terminu i zadanie zakończone mają `null`. `days_overdue` tylko dla `overdue`.
- **Próg N** ustawia admin tenanta (`PUT /api/admin/project-config/deadlines`,
  `at_risk_threshold_days` 0–30, domyślnie 3). Leży w `app_settings` pod kluczem
  `projects_at_risk_threshold_days`, tak jak przełącznik finansów; `GET /api/projects/config`
  go zwraca.
- **Zakończone po terminie** (`is_completed_late`): zadanie jest w statusie `done` i weszło do
  niego po swoim terminie. Do tego służy `project_tasks.completed_at` — ustawiane przy wejściu
  w status kategorii `done`, czyszczone przy wyjściu (także gdy admin zmieni kategorię statusu).
  Brak `completed_at` na zakończonym zadaniu (nie dało się odtworzyć z historii) = nie „po
  terminie”.
- **`has_overdue_subtasks`**: któreś podzadanie (dowolnie głęboko) jest po terminie. To słabszy
  znacznik — zadanie nadrzędne nie staje się przez to opóźnione. Uczestnik zewnętrzny widzi go
  tylko dla podzadań przypisanych do siebie.
- **Daty projektu:** opcjonalne `projects.start_date` / `end_date` (koniec ≥ początek), edytuje
  PM i admin tenanta w otwartym projekcie (`PATCH /api/projects/:id`, audyt `project_updated`).
  **Nigdy nie blokują dat zadań** — zadanie może kończyć się po końcu projektu.
- **Opóźnienie projektu** (`is_delayed`, `delay_reasons`, `delay_details`): `task_after_end` —
  niezakończone zadanie ma termin po końcu projektu; `end_passed` — koniec projektu minął,
  a zostały niezakończone zadania. Bez daty końca projekt nigdy nie jest opóźniony; zamknięty
  też nie. Zwracane na karcie projektu, liście projektów i listach projektów na karcie
  leada/partnera.
- **Termin pierwotny:** `project_tasks.original_end_date` = pierwszy termin, jaki zadanie
  kiedykolwiek dostało. **Nigdy nie jest nadpisywany** — także po wyczyszczeniu terminu; zadanie
  założone bez terminu dostaje go przy pierwszym ustawieniu. `slip_days` = termin − termin
  pierwotny (`null`, gdy równe albo czegoś brak; ujemne przy przyspieszeniu). Śledzimy tylko
  koniec, nie początek. Kto może zmieniać daty — bez zmian, bez akceptacji.
- **Powód zmiany terminu:** `PATCH` zadania przyjmuje opcjonalne `end_date_change_reason`
  (≤ 500 znaków); trafia do `audit_logs.metadata` i wraca w historii zadania jako
  `end_date_change_reason`. Podany bez faktycznej zmiany terminu jest ignorowany.
- **Widok międzyprojektowy** (`/api/projects/portfolio`): admin tenanta — wszystkie otwarte
  projekty; każdy inny — otwarte projekty, w których jest PM-em albo kontrolerem; pozostali 403.
  `GET /api/projects/config` zwraca `has_cross_project_view`. Zamknięte projekty nigdy tu nie
  wchodzą. Filtry widoku zasilają dwa słowniki zakresu, bez stron (limit 500 + `truncated`):
  `GET /portfolio/people` → `{ people: [{ user_id, display_name }] }` — każdy, kto jest członkiem
  projektu z zakresu albo jest przypisany do zadania w takim projekcie (także konto
  nieaktywne), po nazwie; `GET /portfolio/project-options` →
  `{ projects: [{ id, key, name, start_date, end_date }] }` — wszystkie projekty zakresu, po
  prefiksie (wybór projektów i linie końca projektu na osi czasu).
- **Maile** (`projectDeadlineNotificationService.js`), w języku **odbiorcy** jak każdy inny
  mail:
  - *zmiana terminu zadania* — od razu, do PM-ów projektu poza tym, który sam zmienił
    (także pierwsze ustawienie i wyczyszczenie terminu);
  - *projekt stał się opóźniony* — od razu, do wszystkich PM-ów, tylko gdy zmiana (termin
    zadania, ponowne otwarcie zadania, nowe zadanie, data końca projektu) przełącza projekt
    z „nieopóźniony” na opóźniony przez `task_after_end`; dopóki zostaje opóźniony, nic więcej
    nie wychodzi. Sam `end_passed` trafia do podsumowania dziennego — **tylko raz**, w dniu po
    dacie końca projektu (decyzja Adama z 2026-10-08: opóźniony projekt zgłaszamy raz, nie
    codziennie);
  - *podsumowanie dzienne* — z joba przypomnień, od 09:00 `Europe/Warsaw`, **jeden mail na
    osobę dziennie**: przypisany (także konto zewnętrzne) dostaje swoje zadania po terminie,
    PM — zadania po terminie i opóźnione projekty swoich projektów; kto jest jednym i drugim,
    dostaje obie części w jednym mailu. Zadania, które stały się opóźnione dziś (termin
    wczoraj), idą pierwsze z oznaczeniem „nowe”. Admin tenanta nie jest dopisywany. Idempotencja:
    wiersz w `project_deadline_digests` (osoba + dzień).
  - **Wyłącznik jest per użytkownik, nie per projekt:** `users.project_deadline_notifications_enabled`
    (domyślnie włączone), zmieniany w „Moje ustawienia” przez
    `PUT /api/profile/project-deadline-notifications`, zwracany przez `/api/auth/me`. Wyłącza
    wszystkie trzy maile we wszystkich projektach.
  - Zamknięty projekt nie wysyła nic. Błąd wysyłki nigdy nie psuje żądania ani joba.
