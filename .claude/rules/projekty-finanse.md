---
paths:
  - "src/routes/project-finance.js"
  - "src/routes/admin-project-config.js"
  - "src/services/projectFinance*.js"
  - "src/services/projectConfigService.js"
  - "src/__tests__/project-finance.test.js"
  - "src/__tests__/projectFinanceCalculations.test.js"
---

### Finanse projektu — etap 1 (decyzje Adama, 2026-10-05) — nie cofaj bez pytania

Controlling projektu, nie księgowość: **kwoty netto, bez VAT, jedna waluta na projekt**.
Faktury kosztowe z KSeF i ich rejestrację w Dokumentach opisują osobne sekcje niżej; typ
dokumentu „Faktura” — sekcja „Moduł Dokumenty” wyżej.

- **Przełącznik per tenant:** admin tenanta włącza finanse w ustawieniach Projektów
  (`PUT /api/admin/project-config/finance`). Leży w `app_settings` pod kluczem
  `projects_finance_enabled`; brak wiersza = wyłączone. Przy wyłączonym każda trasa finansów
  (i słownik kategorii kosztów) odpowiada 403, a pozostałe odpowiedzi mają `finance: null`.
  Wyłączenie ukrywa dane, nie usuwa ich.
- **Kategorie kosztów:** słownik admina tenanta (nazwa, kolejność, aktywność), jeden poziom,
  bez usuwania — tylko dezaktywacja. Nieaktywna kategoria zostaje na istniejących pozycjach
  i w budżecie, który już ją ma; nie da się jej wybrać na nowo. Domyślne (Praca własna,
  Podwykonawcy, Materiały, Licencje, Podróże, Inne) powstają leniwie
  (`projectConfigService.listCostCategories`).
- **Budżet (plan):** waluta projektu (ISO, domyślnie PLN — zmienna tylko, dopóki projekt nie
  ma żadnej pozycji kosztu ani przychodu), planowany przychód, planowany koszt per kategoria.
  Zadanie może mieć własny planowany koszt (`project_tasks.planned_cost`) — raportowany
  **obok** budżetu kategorii, nigdy do niego nie dodawany i nie zwracany w odpowiedziach
  zadań.
- **Pozycje kosztów** (`planned` | `incurred`): data, kwota > 0 w walucie projektu,
  kategoria (wymagana), opis, opcjonalne zadanie tego samego projektu, dostawca, numer
  dokumentu. **Pozycje przychodów** (`planned` | `invoiced` | `paid`) są tylko na projekcie,
  nigdy na zadaniu. Jedne i drugie usuwa się naprawdę (hard delete); edycja tylko w otwartym
  projekcie.
- **Koszt w innej walucie:** `original_amount` + `original_currency` bez `amount` → kwota
  liczona kursem NBP wg reguły poniżej, kurs i jego data zapisane na pozycji. **Jawne
  `amount` zawsze wygrywa** (wtedy kursu nie zapisujemy). Przy edycji przeliczamy tylko, gdy
  żądanie dotyka kwot — sama zmiana daty nie zmienia kwoty.
- **Definicje liczb:** przychód rzeczywisty = pozycje `invoiced` + `paid`; koszt rzeczywisty
  = pozycje `incurred`; koszt planowany = suma budżetów kategorii; marża % = marża /
  przychód (`null` bez przychodu); pozostały budżet i odchylenie kategorii = budżet −
  poniesione (pozycje `planned` nie robią przekroczenia). Suma zadania = własne pozycje +
  wszystkich podzadań. Arytmetyka jest w `projectFinanceCalculations.js` (bez bazy).
- **Uprawnienia:** PM i admin tenanta — wszystko. Kontroler — czyta wszystko, nic nie
  zapisuje. Uczestnik wewnętrzny — nic, chyba że PM włączy na projekcie
  `participants_can_add_costs`: wtedy dodaje koszty do zadań, do których jest przypisany,
  i widzi/edytuje/usuwa wyłącznie pozycje, które sam utworzył (budżetu, przychodów
  i podsumowania dalej nie widzi). Uczestnik zewnętrzny — nigdy nic. Zamknięty projekt —
  tylko odczyt.
- **Strona CRM:** kto widzi kartę leada/partnera, widzi tam sumy finansowe powiązanego
  projektu (plan/wykonanie przychodu i kosztu, marża) także bez członkostwa — same sumy,
  bez pozycji. Lista projektów pokazuje sumy tylko PM-owi, adminowi i kontrolerowi.
- **Podpowiedź planowanego przychodu:** gdy projekt jest powiązany z leadem mającym wartość,
  a planowany przychód jest pusty, podsumowanie zwraca `suggested_planned_revenue` (wartość
  leada po najnowszym kursie). Nic nie zapisuje się samo. Przychody projektu nie mają
  związku z transakcjami partnera ani danymi sprzedażowymi.
- Pole dodatkowe typu `money` nie wchodzi do żadnej liczby finansowej.
- **Historia:** zmiany pozycji idą do `audit_logs` (`project_cost_*`, `project_revenue_*`,
  plan jako `project_updated`). Metadane celowo **nie mają `task_id`** — historię zadania
  czyta każdy, kto widzi zadanie, także uczestnik zewnętrzny.
- Ustawienia finansowe projektu są w osobnej tabeli `project_finance`, a nie w `projects`,
  bo `projects` jest czytane przez `SELECT *` w odpowiedziach dla wszystkich członków.
