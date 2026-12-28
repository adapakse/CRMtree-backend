---
paths:
  - "src/services/projectImportService.js"
  - "src/services/csvImportTemplateService.js"
  - "src/routes/crm-import.js"
  - "src/__tests__/project-import.test.js"
---

# Import projektów z CSV

- Jeden wiersz = jedno zadanie; dane projektu w kolumnach `project_*` (w każdym wierszu te same
  albo tylko raz). Wiersz bez danych zadania = projekt bez zadań.
- Status, typ i priorytet zadania to nazwy z aktywnych słowników tenanta — te same, które szablon
  wypisuje w nagłówku. Wartość spoza słownika jest błędem, nigdy cichą wartością domyślną.
- Wiersz bez `project_name` odrzuca cały plik; powtórzona kolumna też (inaczej dane ginęłyby po cichu).
- Projekt z choć jednym błędem nie jest zapisywany wcale; pozostałe projekty z pliku wchodzą.
- Projekt i zadania zapisują `insertProject` / `insertTasks` — te same co przy ręcznym dodawaniu.
- Import nie wysyła powiadomień. Zakończone zadanie bez `task_completed_date` ma puste `completed_at`.
- Błędy wierszy mają `code` + `params`; teksty są we froncie (`crm.csvImport.projectErrors`).
