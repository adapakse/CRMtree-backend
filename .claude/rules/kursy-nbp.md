---
paths:
  - "src/services/exchangeRateService.js"
  - "src/jobs/exchange-rates-sync.js"
  - "src/services/crmSalesMetricsService.js"
  - "src/__tests__/exchange-rates.test.js"
  - "src/__tests__/exchangeRateNbpClient.test.js"
---

## Kursy walut (NBP)

Jedno źródło kursów dla całej aplikacji: tabela A NBP (kursy średnie), globalna tabela
`nbp_exchange_rates` (waluta, data, kurs do PLN) — **nie per tenant**. Kod:
`src/services/exchangeRateService.js`, job `src/jobs/exchange-rates-sync.js`.

- **Reguła kursu:** `getRate(waluta, data)` zwraca kurs z **ostatniego dnia roboczego PRZED
  datą** (polska zasada księgowa), nigdy z samego dnia. PLN = 1, dwie waluty obce liczymy
  przez PLN (`getCrossRate`). Dla daty przyszłej bierzemy najnowszą opublikowaną tabelę.
  Nieznana waluta albo brak kursu → błąd 4xx (422), **nigdy cichy kurs 1**. Kurs starszy
  niż 10 dni od daty nie jest uznawany za „ostatni dzień roboczy”.
- **Zasilanie:** job co godzinę dociąga dni po najnowszym zapisanym (pierwsze uruchomienie:
  ostatnie ~3 miesiące), upsert jest idempotentny. API NBP: maks. 93 dni na zapytanie (kod
  tnie po 90), 404 = brak tabeli w zakresie, 400 gdy zakres kończy się w przyszłości.
- **Zapisany zakres jest ciągły** (od najstarszego do najnowszego dnia nie ma dziur poza
  dniami bez tabeli). Dlatego dociąganie wstecz na żądanie (`getRate` dla daty starszej niż
  zapisane) zawsze sięga aż do najstarszego zapisanego dnia — nie rób z tego „okienka”, bo
  późniejszy odczyt zwróci nieaktualny kurs. Jedno żądanie dociąga najwyżej ok. 3 lata.
- **Raporty sprzedaży** (`crmSalesMetricsService.loadExchangeRates`, używane przez ekran
  mobilny i `GET /api/crm/leads/report`): najnowszy kurs NBP dla EUR/USD/GBP/CHF, stałe
  4.25/3.90/4.90/4.20 tylko gdy tabela kursów jest pusta — takie same dla każdego tenanta.
  Dawne ustawienia tenanta `exchange_rate_eur|usd|gbp|chf` w `app_settings` **nie są już
  czytane**, a migracja 0318 usuwa je wszystkim tenantom (także `crmtree-gold`, z którego
  nowe tenanty kopiują ustawienia). Nie przywracaj ręcznego kursu per tenant bez pytania —
  decyzja Adama z 2026-10-05.
- Testy nie wołają prawdziwego NBP (`fetch` jest podmieniany). Dane testowe kursów leżą
  w roku 1999 — sprzed archiwum NBP (2002) — żeby nie kolidować z prawdziwymi kursami
  w globalnej tabeli. Testy: `exchange-rates.test.js`, `exchangeRateNbpClient.test.js`.
