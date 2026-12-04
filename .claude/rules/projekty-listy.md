---
paths:
  - "src/middleware/project-list-query.js"
  - "src/services/projectTaskListService.js"
  - "src/services/projectTaskFilters.js"
  - "src/services/projectService.js"
  - "src/services/projectPortfolioService.js"
  - "src/routes/projects.js"
  - "src/routes/project-tasks.js"
  - "src/routes/project-portfolio.js"
  - "src/__tests__/project-lists.test.js"
---

### Listy modułu Projekty — stronicowanie, sortowanie, filtry (decyzja z 2026-10-06)

**Każda lista jest stronicowana i filtrowana po stronie serwera.** Jedna konwencja
(`middleware/project-list-query.js`): `page` (≥ 1), `page_size` (1–50, domyślnie 50),
`sort` + `order` (`asc` | `desc`), odpowiedź `{ items, total, page, page_size }`. Błędna
wartość = 400, pusta = filtr nieużyty.

- **Zgodność z aplikacją mobilną:** `GET /api/projects` zwraca tę samą stronę także pod starą
  nazwą `projects` (alias `items`), bo wydana aplikacja mobilna czyta listę z tego pola.
  Usuń alias dopiero, gdy aplikacja przejdzie na `items` i stronicowanie. Specyfikacja
  `mobile-v1.yaml` nie opisuje tras Projektów, a aplikacja z nich korzysta — przed zmianą
  kształtu którejkolwiek odpowiedzi `/api/projects*` sprawdź `crmtree-mobile`
  (`lib/features/projects/data/projects_repository.dart`), nie samą specyfikację.
- **Listy zadań** — jedno zapytanie (`projectTaskListService.js`), trzy zakresy:
  `GET /api/projects/:id/tasks/search` (zadania projektu), `GET /api/projects/my-tasks`
  (moje zadania), `GET /api/projects/portfolio/tasks` (widok międzyprojektowy). Wiersze są
  **płaskie** — przefiltrowana strona nie może być drzewem, więc zadanie niesie
  `parent_task_id` / `parent_task_number` / `parent_task_name`.
- **Oś czasu** potrzebuje całego przefiltrowanego zbioru: `GET /api/projects/:id/tasks/gantt`
  i `GET /api/projects/portfolio/gantt` — bez stron, limit 500 zadań i flaga `truncated`,
  te same filtry.
- **Sortowanie zadań:** `number`, `name`, `parent` (podzadania pogrupowane po zadaniu
  nadrzędnym, zadania bez nadrzędnego na końcu w obu kierunkach), `project`, `status`,
  `priority`, `type`, `assignee`, `start_date`, `end_date`, `original_end_date`, `slip_days`,
  `days_overdue`, `timeliness`, `cost`.
- **Filtry zadań** (`projectTaskFilters.js`, te same nazwy wszędzie): `name`, `number`,
  `project_ids`, `status_ids`, `status_category`, `priority_ids`, `type_ids`, `assignee`
  (id albo `unassigned`; w „moich zadaniach” ignorowany), `start_from`/`start_to`,
  `end_from`/`end_to`, `original_end_from`/`original_end_to`, `slip_min`/`slip_max`,
  `cost_min`/`cost_max`, `timeliness`.
- **Koszt zadania** w listach (`cost_total`, `cost_currency`) = suma WŁASNYCH pozycji kosztów
  zadania (planowane + poniesione, bez podzadań), w walucie projektu — **bez przeliczania
  między projektami**. Istnieje tylko dla osób, które czytają finanse danego projektu (admin,
  PM, kontroler) i przy włączonych finansach; dla pozostałych pole jest `null`, a filtr kosztu
  przepuszcza zadanie.
- **Lista projektów** (`GET /api/projects`, `projectService.searchProjects`) — filtry:
  `status`, `name` (nazwa albo prefiks), `start_from`/`start_to`, `end_from`/`end_to`,
  `delayed`, `delay_reason` (`task_after_end` | `end_passed`, lista — dowolny z podanych),
  `lead_id`, `partner_id`, `my_role` (`pm` | `controller` | `participant`), `pm` (id usera —
  projekty, w których jest PM-em), `overdue_min`/`overdue_max` i `at_risk_min`/`at_risk_max`
  (liczba zadań, liczby całkowite ≥ 0), `progress_min`/`progress_max` (całkowite 0–100),
  `cost_min`/`cost_max` i `revenue_min`/`revenue_max` (kwoty rzeczywiste, te same co
  w `finance`; ta sama reguła widoczności co koszt zadania); sortowanie: `name`, `key`,
  `status`, `start_date`, `end_date`, `delay`, `pm` (alfabetycznie pierwszy PM), `progress`,
  `overdue`, `at_risk`, `cost`, `revenue` (surowe kwoty w walucie projektu, bez przeliczania;
  projekty, których finansów pytający nie czyta, idą na koniec w obu kierunkach).
  `GET /api/projects/portfolio/projects` to to samo zapytanie zawężone do zakresu widoku
  (zawsze tylko otwarte).
  - **Zasada właściciela produktu: każda kolumna tabeli ma filtr i sortowanie.** Dodając
    kolumnę do przeglądu projektów albo listy zadań, dodaj od razu jej filtr i klucz sortowania.
  - **`progress_percent`** w wierszu projektu = udział zakończonych zadań zaokrąglony do
    całego procenta, 0 dla projektu bez zadań. Filtr i sortowanie postępu działają na tej
    samej liczbie — frontend ma ją pokazywać, a nie liczyć własną.
  - **`can_filter_finance`** w odpowiedzi obu list projektów: finanse włączone i pytający
    czyta finanse co najmniej jednego projektu (admin tenanta albo PM/kontroler dowolnego
    projektu, otwartego lub zamkniętego). Frontend pokazuje filtry kosztu i przychodu tylko
    wtedy.
- **Zostały bez stron, celowo:** `GET /api/projects/:id/tasks` (całe drzewo dla niefiltrowanego
  widoku projektu) i `GET /api/projects/assigned-tasks` (zasilanie kalendarza i dashboardu CRM
  — potrzebują całego zbioru). Nie dodawaj do nich filtrów — do tego są listy stronicowane.
