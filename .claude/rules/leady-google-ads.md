---
paths:
  - "src/services/googleAdsLeadService.js"
  - "src/routes/crm-google-ads.js"
  - "src/routes/google-ads-webhook.js"
  - "src/__tests__/google-ads-leads.test.js"
---

## Leady z formularzy Google Ads (decyzje Adama, 2026-11-29) — nie cofaj bez pytania

Zgłoszenie z formularza w reklamie Google Ads (lead form asset) zakłada leada w CRM. Moduł
`google_ads_leads` włącza superadmin, konfiguruje **admin firmy** (Ustawienia → „Google Ads”).
Reguły w nagłówku `src/services/googleAdsLeadService.js`.

- **Webhook** `POST /api/webhooks/google-ads/:token` (`routes/google-ads-webhook.js`, bez sesji
  CRM, wyjątek w `api-rate-limit.js`). Token w URL wskazuje firmę, `google_key` w treści musi być
  równy kluczowi z ustawień (porównanie w stałym czasie). Google ponawia tylko przy 5xx, więc 5xx
  zwracamy wyłącznie przy własnym błędzie. Format: developers.google.com/google-ads/webhook.
- **Opiekun stały** z ustawień (`default_owner_id`); nieaktywny → pierwszy aktywny admin firmy.
- **Duplikaty:** ten sam `lead_id` od Google jest pomijany (`google_ads_lead_events` UNIQUE);
  ten sam e-mail albo telefon (ostatnie 9 cyfr) co istniejący lead → zadanie dla jego opiekuna
  zamiast nowego leada (`merged`). `is_test` tylko w logu.
- **Nazwa firmy:** odpowiedź „firma” z formularza → domena e-maila firmowego (strona leada =
  https://domena) → imię i nazwisko dla darmowych skrzynek (`FREE_EMAIL_DOMAINS`) → „Lead Google
  Ads + telefon”.
- **Zgoda:** odpowiedź „tak” na pytanie wskazane w ustawieniach zapisuje `granted` w
  `crm_contact_consents` (źródło `google_ads_form`).
- Teksty zapisywane do CRM (tytuły zadań, opis zgłoszenia) w języku firmy, zakres i18n
  `crmTexts.googleAds`. Treść z formularza w opisie aktywności jest escapowana (HTML).
- Tabele (0345): `tenant_google_ads_config` (zaszyfrowany klucz, `field_mappings` pytanie →
  pole dodatkowe leada), `google_ads_lead_events` (log; lista w ustawieniach ze stronami i filtrami).
- API ustawień: `routes/crm-google-ads.js` (klucz tylko przez `GET /settings/key`).
- Poza zakresem 1. wersji: formularze na stronach (web-to-lead), zwrot konwersji do Google
  (offline conversion import), raport skuteczności kampanii, przydział po regionie.
- Testy: `src/__tests__/google-ads-leads.test.js`.
