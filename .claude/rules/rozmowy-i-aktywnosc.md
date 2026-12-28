---
paths:
  - "src/services/pbxTranscriptService.js"
  - "src/jobs/pbx-transcripts.js"
  - "src/routes/pbx.js"
  - "src/routes/crm-leads.js"
  - "src/services/callAnalysisService.js"
---

## Transkrypcje rozmów (softphone)

- `POST /api/pbx/call-log` zapisuje rozmowę, przypisuje ją do leada lub partnera (z przeglądarki albo
  po ostatnich 9 cyfrach numeru, zawsze w obrębie tenanta) i dodaje zamkniętą aktywność `call`.
  Tytuł aktywności jest w języku tenanta (`crmTexts.softphone`).
- Nieodebrane przychodzące to otwarta notatka „do oddzwonienia” (`counts_as_activity = false`), jedna na
  połączenie, choć zgłasza je przeglądarka każdej osoby, u której dzwoniło. Gdy ktoś inny odebrał, notatka znika przy
  zapisie jego rozmowy, chyba że ktoś ją już zmienił lub zamknął.
- Transkrypcję pobiera job `pbx-transcripts` co 15 s, tokenem PAT osoby, która dzwoniła. Kolejka to
  wiersze `pbx_call_log` ze statusem `pending`; `SKIP LOCKED` i 5-minutowa dzierżawa chronią przed
  podwójnym pobraniem przy kilku replikach. Limit czekania: 15 min + 6 × długość rozmowy, maks. 3 h.
- Statusy: `none`, `pending`, `ready`, `too_short` (poniżej 5 s), `unavailable`.
- W `transcript_text` klient to zawsze `[Klient]`, a handlowiec bez nazwy `[Handlowiec]` — frontend
  tłumaczy te znaczniki, więc nie zmieniaj ich i nie tłumacz w backendzie.
- Gotowa transkrypcja (i notatka handlowca) idzie raz do analizatora rozmów, gdy NIP ma 10 cyfr
  (`analysis_sent_at`). Analiza czeka na notatkę do 10 minut od końca rozmowy; późniejsza notatka
  dopisuje się do tej samej rozmowy i uruchamia analizę drugi raz (tak jak w WorkTrips.doc);
  otwarte zadanie follow-up z pierwszej analizy zmienia wtedy termin, drugie nie powstaje. Firma ze statusem
  `hold` lub `archived` dostaje tylko notatkę, bez analizy. Analizę przerwaną restartem job ponawia po 15 min (starszą niż doba tylko odkłada do `pending`). To płatne wywołanie AI na każdą taką rozmowę.
- Karty leada i partnera oznaczają odebrane rozmowy `is_softphone_call`; frontend pokazuje je tylko
  w zakładce „Transkrypcje rozmów”.

## Data ostatniej aktywności leada (`crm_leads.last_activity_at`)

- Ustawia ją trigger przy dodaniu aktywności, a cofa przy usunięciu (migracje 0361 i 0363). Nie liczą się `marketing_email` ani
  wpisy z `counts_as_activity = false`.
- Zadanie, które system dodaje sam (koniec Holda, follow-up z analizy rozmów, Google Ads), zapisuj
  z `counts_as_activity = false`.
- Odpowiedź klienta w znanym wątku nie dodaje aktywności, dlatego procesory Gmail, Outlook i Zoho
  ustawiają datę same.
