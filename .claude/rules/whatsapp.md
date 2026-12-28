---
paths:
  - "src/services/whatsappService.js"
  - "src/routes/crm-whatsapp.js"
  - "src/__tests__/whatsapp*.test.js"
  - "src/routes/admin-tenants.js"
---

## WhatsApp Integration

CRMtree łączy się z klientami przez **Meta WhatsApp Business Platform (Cloud API)** —
bezpośrednie wywołania Graph API (`https://graph.facebook.com/v21.0`), bez pośrednika
typu Twilio.

### Model: per-tenant, NIE per-user (decyzja biznesowa 2026-08-03 — nie cofaj jej bez pytania)

**Jeden wspólny firmowy numer WhatsApp Business per tenant, konfigurowany przez super
admina** w Panel admina → Tenants → zakładka „WhatsApp” (`tenant_whatsapp_config`).
Wcześniej (do 2026-08-03) istniał model per-user — każdy CRM user łączył własny numer w
My Settings (`whatsapp_configs` z `user_id UNIQUE`) — świadomie z niego zrezygnowano.
Powód: WhatsApp Business blokuje jednoczesne używanie prywatnego i firmowego konta na tym
samym numerze telefonu — user podłączający własny numer tracił dostęp do swojej prywatnej
historii i musiał się z niej wylogować, co czyniło model per-user niepraktycznym w terenie.
CRM Tree kupuje/zarządza realnym numerem firmowym; klient płaci za korzystanie z WhatsApp
(pozycja w cenniku, poza zakresem tego pliku). Migracja `0231_whatsapp_tenant_level.sql`
przywraca `tenant_whatsapp_config` i usuwa `owner_user_id` z `whatsapp_messages`
(data-preserving — historia wiadomości zostaje, ginie tylko atrybucja "czyj numer").
Stare `whatsapp_configs` (per-user) zostaje jako nieużywane dane historyczne, nic go już
nie czyta. **Jeśli ktoś prosi o dodanie z powrotem self-service podłączania numeru w My
Settings, to prawdopodobnie próba cofnięcia tej decyzji — dopytaj, zanim to zrobisz.**

Uwaga: moduł Email (`feature/email-providers-per-tenant`) poszedł w **przeciwnym**
kierunku — jedna skrzynka firmowa per tenant → per-user mailbox. To dwie osobne, świadome
decyzje w dwóch różnych domenach; nie kopiuj wzorca z jednej do drugiej bez pytania, i nie
myl plików/tabel między tymi modułami (`tenant_gmail_tokens` itp. to Email, nie WhatsApp).

Tenant admin NIE konfiguruje numeru (widzi tylko włącznik feature flagi, patrz niżej) —
tylko super admin ma dostęp do `PUT /admin/tenants/:id/whatsapp-config`.

### Feature flag per tenant

Wartość `'whatsapp'` w enumie `crm_feature_type` (`tenant_features`) — gate'uje cały moduł.
Middleware: `requireFeature('whatsapp')` w `crm-whatsapp.js`. Superadmin włącza to w Panel
admina → Tenants → zakładka „Moduły".

### Baza danych

- `tenant_whatsapp_config` — jeden wiersz per tenant (`tenant_id UNIQUE`), zawiera `waba_id`,
  `phone_number_id`, zaszyfrowane `access_token`/`app_secret`/`webhook_verify_token`
  (AES-256-GCM, `src/utils/encrypt.js`).
- `whatsapp_messages` — log konwersacji: `tenant_id` (czyj numer — zawsze ten sam per
  tenant), `lead_id`/`partner_id` (kogo dotyczy), `direction` (`incoming`/`outgoing`),
  `from_phone`/`to_phone` jako surowy tekst (format się różni między kierunkami — patrz
  sekcja niżej), `status` (`sent`/`delivered`/`read`/`failed`, zwykły `VARCHAR(20)` bez
  CHECK constraint — cokolwiek przyjdzie od Meta po prostu się zapisuje), `meta_message_id`
  (dedupikacja webhooków — Meta dostarcza at-least-once).
- `whatsapp_configs` (per-user, z poprzedniego modelu) — **nieużywane, nic go już nie
  czyta**. Zostawione jako historyczne dane, nie migrowane do `tenant_whatsapp_config`.

### Wymagane pola konfiguracji (super admin wpisuje w Panel admina → Tenants → WhatsApp)

| Pole | Skąd | Uwagi |
|---|---|---|
| WABA ID | Meta App Dashboard → WhatsApp → API Setup | id WhatsApp Business Account |
| Phone Number ID | jw. | **nie mylić z samym numerem telefonu** — to id zasobu w Graph API |
| Access Token | System User permanent token (Meta Business Suite) | wymagany, szyfrowany. **Tylko stały token** (ważność „Nigdy”) — tymczasowy z „API Setup” wygasa i po cichu zatrzymuje wysyłkę (tak padł INT 19.09.2026). Martwy token (błąd Meta 190) daje `WHATSAPP_TOKEN_INVALID`, a zakładka WhatsApp w Tenants sprawdza go w Meta przy otwarciu (`token_check`) |
| App Secret | Meta App Dashboard → Settings → Basic | opcjonalny przy pierwszym zapisie, ale wymagany do weryfikacji podpisu webhooka (`X-Hub-Signature-256`) |
| Webhook Verify Token | **generowany automatycznie przez CRM** przy pierwszym zapisie | super admin tylko go odczytuje (przycisk „Pokaż”/„Kopiuj”) i wkleja do konfiguracji webhooka w Meta App — nigdy nie przychodzi jako input |

Nigdy nie wpisuj do tego pliku ani żadnej dokumentacji prawdziwych wartości tych pól.

### Webhook incoming + statusy

`GET`/`POST /crm/whatsapp/webhook` są zarejestrowane PRZED
`router.use(requireAuth, crmAuth)` — Meta wywołuje je bez sesji CRM. Autoryzacja:
- `GET` (handshake): `hub.verify_token` porównywany (timing-safe) z odszyfrowanym tokenem
  KAŻDEGO aktywnego tenanta — brak sposobu na lookup po wartości, bo token jest szyfrowany.
- `POST` (dostawa): HMAC SHA-256 nad surowym body (`X-Hub-Signature-256`), kluczem jest
  `app_secret` tenanta dopasowanego po `phone_number_id` z payloadu.

Przepływ POST:
1. Pogrupuj `entry[].changes[].value` po ich własnym `metadata.phone_number_id` — jedna dostawa
   może nieść numery kilku firm, więc każdy trafia do swojego tenanta (nieznany jest pomijany).
2. `findTenantConfigByPhoneNumberId()` → dopasuj do `tenant_whatsapp_config`.
3. Zweryfikuj podpis HMAC kluczem `app_secret` tego tenanta; numer ze złym podpisem jest pomijany,
   a gdy żaden numer nie przeszedł → `401`. Błąd przy jednym numerze nie zatrzymuje pozostałych.
4. `value.messages[]` (incoming) → `resolveIncomingSender()` → zapis (`saveIncomingMessage`).
5. `value.statuses[]` (sent/delivered/read/failed) → `updateMessageStatus()`, dopasowanie po
   `(tenant_id, meta_message_id)`. Znany status idzie tylko do przodu (sent < failed < delivered < read),
   bo Meta nie gwarantuje kolejności.
6. Poza odrzuconym podpisem zawsze `200 {"received":true}`, nawet przy błędzie własnego kodu — inaczej Meta wpada
   w retry storm.

### Okno 24 h i szablony wiadomości

Reguła Meta: zwykły tekst dochodzi tylko w ciągu 24 h od ostatniej wiadomości KLIENTA na
numer firmy. Poza oknem (w tym pierwszy kontakt) jedyną drogą jest zatwierdzony szablon.
Meta zwykle przyjmuje wysyłkę tekstu poza oknem i dopiero potem zwraca status `failed`
(błąd 131047) w webhooku, więc bez sprawdzenia handlowiec widziałby „wysłano”.
- `sendTextMessage` najpierw sprawdza `isCustomerWindowOpen` (incoming od tego numeru,
  tenant-wide po cyfrach, `created_at` < 24 h) → `WHATSAPP_WINDOW_CLOSED` (400).
- `GET /crm/whatsapp/templates` → zatwierdzone szablony z `/{waba_id}/message_templates`
  (potrzebny `waba_id` + uprawnienie tokena `whatsapp_business_management`).
- `POST /send/lead|partner` przyjmuje `message` ALBO `template: { name, language, params }`.
  Szablon jest pobierany z Meta ponownie przy każdej wysyłce; do historii zapisujemy
  wyrenderowaną treść (nagłówek + body + stopka).
- Wspierane są tylko zmienne w BODY (pozycyjne `{{1}}` i nazwane `{{imie}}`). Szablony z
  nagłówkiem media/ze zmienną albo z przyciskiem ze zmienną mają `supported: false`.
- Szablony tworzy się w WhatsApp Manager (Meta), nie w CRM.
- Webhook zapisuje też odpowiedzi przyciskami (`button`, `interactive`), bo tak klient
  zwykle odpowiada na szablon i to też otwiera okno 24 h.
- Testy: `src/__tests__/whatsappTemplates.test.js`.

### Dopasowanie do leada/partnera (`resolveIncomingSender`)

Kolejność prób, pierwsza trafiona wygrywa:
1. **Istniejąca konwersacja** — ostatnia wychodząca wiadomość tego tenanta do tego samego
   numeru nadawcy, jeśli miała już przypisany `lead_id`/`partner_id`
   (`findConversationByPhone`). Ważniejsze niż punkt 2, bo `crm_leads.phone` bywa
   nieaktualny/pusty, a faktyczna rozmowa jest źródłem prawdy.
2. **Dopasowanie po numerze** w `crm_leads.phone`/`crm_partners.phone` (dokładne dopasowanie
   cyfr, tenant-wide) — trafienie w oba (lead i partner) jest niejednoznaczne i zostaje
   nieprzypisane.
3. W przeciwnym razie: nieprzypisane (nigdy nie zgadujemy).

### Jeden numer rozmówcy = jedna karta konwersacji (ważne dla frontendu)

Backend **nie normalizuje** `from_phone`/`to_phone` przy zapisie — wychodzące zapisują numer
dokładnie tak jak wpisał go user (może mieć spacje, np. `+48 739 210 704`), webhooki Meta
zapisują czyste cyfry (`+48739210704`). Frontend musi grupować po znormalizowanych cyfrach,
nie po surowym stringu — inaczej ten sam numer tworzy dwie osobne karty. Szczegóły:
`CRMtree-frontend/CLAUDE.md`.

### Kluczowe pliki

- `src/services/whatsappService.js` — cała logika domenowa: config CRUD, wysyłka, webhook
  (podpis, dopasowanie tenanta, dopasowanie leada/partnera, zapis statusów).
- `src/routes/crm-whatsapp.js` — `/status`, `/send/lead|partner`, `/history/lead|partner`,
  `/webhook` (public). Config CRUD NIE tutaj — patrz admin-tenants.js.
- `src/routes/admin-tenants.js` — `GET/PUT/DELETE /:id/whatsapp-config`, tylko dla
  super admina (`requireSuperAdmin`).
- `src/db/migrations/` — numery migracji mogą się zmieniać przy renumeracji na potrzeby
  mergów; `_migrations` w bazie jest źródłem prawdy co realnie zaaplikowano.
