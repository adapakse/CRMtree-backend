# CRMtree Backend

## Projekt
Node.js/Express REST API — backend generycznego CRM dla przedsiębiorstw różnych branż,
skupionego na dynamicznej pracy handlowców oraz zarządzaniu lejkiem sprzedażowym,
upsellem i cross-sellem.
Katalog: `C:\Users\Adam\Documents\crmtree-backend`

## Stack
- Node.js 20 + Express
- PostgreSQL (pg pool)
- JWT auth + SAML bypass w trybie dev (`NODE_ENV=development`)

## Uruchomienie lokalne
```bash
npm start   # port 3001
```
DB: PostgreSQL lokalny, baza `crmtree`, user `postgres`, hasło w `.env.local`

## Kluczowe pliki
- `src/server.js` — entry point (nie index.js!)
- `src/config/index.js` — konfiguracja (port, db, jwt)
- `src/db/migrate.js` — migracje (`npm run migrate`)
- `Dockerfile` — `CMD ["node", "src/server.js"]`

## Git workflow
- Remote `origin` = GitHub (`git@github-crmtree:adapakse/CRMtree-backend.git`) — jedyny i
  właściwy remote; osobnego remote `crmtree` nie ma.
- Branch roboczy: `develop`. Push na `develop` uruchamia `deploy-int.yml`: migracje na bazie
  INT, potem wdrożenie `crmtree-backend-int`. Większą zmianę rób na gałęzi
  `feature/<opisowa-nazwa>` i scalaj do `develop` po przejściu testów.
- **W tym repozytorium pracuje równolegle kilka sesji.** Przed pushem zawsze `git fetch` i
  scal `origin/develop`, potem `npm run migrate` i pełne testy. Commituj tylko swoje pliki.
  Do większej zmiany użyj osobnego worktree (`git worktree add ../crmtree-backend-<temat>`),
  żeby nie przełączać gałęzi w katalogu, w którym pracuje inna sesja.
- Numer migracji bierz po `git fetch` z `origin/develop`, nie z lokalnego katalogu.
- Merge do `master` robi Adam ręcznie po testach (master = deploy produkcyjny na Azure).

## Deploy (CI/CD)
- GitHub Actions workflow: `.github/workflows/deploy.yml`
- Odpala się automatycznie po pushu do `master`
- Pipeline: Docker build → push do ACR → Azure Container App update
- Azure Container App: `crmtree-backend.salmonsmoke-415d1384.polandcentral.azurecontainerapps.io`
- Azure DB: `crmtree-db.postgres.database.azure.com`, baza `crmtreedb`, user `crmtreeadmin`

## Ważne
- Port aplikacji: 3000 (domyślny) lub z env `PORT`
- Azure ingress target port: 3000
- Azure PostgreSQL wymaga `Allow access from Azure services` w Networking
- DWH schema: per-tenant, patrz sekcja „Infrastruktura Azure i sekrety” niżej — poprzednia
  wersja tej notatki (tylko `dwh.partner`/`dwh.sales`) była nieaktualna.

## Projekty NIE mylić
- `worktrips-doc-backend` — osobna aplikacja worktrips

## Instrukcja użytkownika — aktualizuj razem ze zmianą (decyzja Adama, 2026-11-03)
Interaktywna instrukcja CRMtree jest częścią aplikacji i leży w repo frontendu
(`CRMtree-frontend/src/assets/manual/<język>.html`, 10 języków). Zmiana w backendzie, którą
użytkownik zauważy (nowa funkcja, inna reguła uprawnień, inny przepływ, nowy status, nowy mail),
wymaga w tym samym zadaniu aktualizacji odpowiedniego rozdziału instrukcji we wszystkich 10
plikach. Same poprawki błędów nie. Zasady i strażnik w Git: `CRMtree-frontend/CLAUDE.md`, sekcja
„Instrukcja użytkownika (manual)”.

---

## Infrastruktura Azure i sekrety

### Środowiska
- **PROD**: Container Apps `crmtree-backend` / `crmtree-frontend` (resource group
  `rg-crmtree-prod`), DB `crmtreedb` na `crmtree-db.postgres.database.azure.com`. Deploy
  automatyczny z brancha `master` (GitHub Actions).
- **INT**: `crmtree-backend-int` / `crmtree-frontend-int` (ten sam resource group, ten sam
  serwer Postgres, osobna baza `crmtreedb_int`). Deploy z brancha `develop`. Ma
  `NODE_ENV=development` — aktywuje `POST /api/auth/dev-login` i `GET /api/auth/saml` (dev
  SSO bypass: lista userów tenanta, logowanie bez hasła). **Te trasy NIE istnieją na PROD**
  (`NODE_ENV=production` → 404).
- Subdomeny tenantów: `app.crmtree.pl` (uniwersalny login) / `{slug}.crmtree.pl`
  (per-tenant), analogicznie `app.int.crmtree.pl` / `{slug}.int.crmtree.pl` na INT —
  wildcard DNS + cert na obu, nowy tenant nie wymaga żadnej dodatkowej konfiguracji DNS.
  Certy wildcard (Let's Encrypt, 90 dni) odnawia automatycznie
  `.github/workflows/renew-wildcard-certs.yml` — szczegóły w `docs/tenant-subdomains-infra.md`.

### Sekrety — wszystko w Azure Key Vault (`crmtree-vault`), nigdy w plikach ani w kodzie
Container Apps (PROD i INT) referencują sekrety przez `secretRef` → Key Vault, przez
system-assigned managed identity
(`keyvaultref:https://crmtree-vault.vault.azure.net/secrets/<nazwa>,identityref:system`).
**Nigdy nie wklejaj realnych wartości sekretów do repo, do tego pliku ani do commit
message** — poniżej tylko nazwy, nie wartości.

Aktualna lista (nazwa sekretu w Key Vault → zmienna env):
- `db-password` → `DB_PASSWORD`
- `jwt-secret` → `JWT_SECRET`
- `google-client-secret` → `GOOGLE_CLIENT_SECRET`
- `anthropic-api-key` → `ANTHROPIC_API_KEY`
- `pexels-api-key` → `PEXELS_API_KEY`
- `deepseek-api-key` → `DEEPSEEK_API_KEY` (zmienna gotowa, kod jeszcze z niej nie korzysta)
- `serper-api-key` → `SERPER_API_KEY` (zmienna gotowa, kod jeszcze z niej nie korzysta)
- `facebook-access-token` → `FACEBOOK_ACCESS_TOKEN` (zmienna gotowa, kod jeszcze z niej nie korzysta)
- `gus-regon-key` → `GUS_REGON_KEY` (zmienna gotowa, kod jeszcze z niej nie korzysta)
- `zeptomail-smtp-password` → `EMAIL_SMTP_PASSWORD` (token wysyłki ZeptoMail — patrz „Maile systemowe”)

Celowy wyjątek: hasło do ACR (`crmtreeregistryazurecrio-crmtreeregistry`) zostaje jako
zwykły sekret Container Appa, nie w Key Vault — to auto-zarządzane przez Azure poświadczenie
do pullowania obrazów Dockera, nie sekret aplikacji.

Lokalnie: prawdziwe wartości w `.env.local` (gitignored — `.env.*` w `.gitignore`). Do repo
trafia tylko `.env.example` z placeholderami.

### Pułapki poznane w praktyce (nieoczywiste z samego kodu)

**Soft-delete tenanta nie zwalnia `name`/`slug`.** Unikalny constraint na `tenants.name`/
`tenants.slug` NIE jest filtrowany po `deleted_at IS NULL` — próba odtworzenia tenanta pod
tą samą nazwą zaraz po skasowaniu zawsze rzuca `23505`. `POST /admin/tenants` łapie ten
wyjątek i zwraca czytelne 409 zamiast 500 (patrz `admin-tenants.js`). Jeśli będzie potrzeba
realnego odtwarzania nazwy po skasowaniu, trzeba by zrobić partial unique index
(`WHERE deleted_at IS NULL`) — świadomie jeszcze tego nie zrobiono.

**Login musi być scopowany po hoście, nie tylko po e-mailu.** Ten sam e-mail może istnieć na
wielu tenantach jednocześnie (realny przypadek w danych testowych). Każde miejsce, które
robi `SELECT ... FROM users WHERE lower(email)=$1` (login, dev-login, `GET /saml` picker)
MUSI dodatkowo filtrować po `tenant_id` rozpoznanym z subdomeny hosta — patrz
`resolveHostTenantId()` w `routes/auth.js`, korzysta z `matchTenantSlug`/
`resolveRequestHost` z `config/tenantHost.js`. Bez tego `LIMIT 1` bez `ORDER BY` zwraca
nondeterministycznie losowy wiersz — realnie spowodowało to blokadę logowania („Tenant nie
jest już dostępny”) dla części userów, dopóki nie zostało naprawione.

**DWH: tabele są per-tenant, nazwa zależy od `dwh_schema_prefix`.** Kod (`crm-partners.js`,
`crm-sales-data.js`) buduje nazwę tabeli dynamicznie: `dwh.${req.dwhPrefix}_partner` /
`dwh.${req.dwhPrefix}_sales`, gdzie `req.dwhPrefix` = `tenants.dwh_schema_prefix` (ustawiane
w `middleware/auth.js`, fallback `crmtree_gold`). **Każdy nowy tenant potrzebuje własnej
pary tabel** (`dwh.<prefix>_partner`, `dwh.<prefix>_sales`, ta sama struktura co
`dwh.crmtree_gold_partner`/`_sales`) — bez nich `GET /crm/partners` i cały moduł
`/crm/sales-data` rzucają 500 (`relation "dwh.<prefix>_partner" does not exist`).
`crm_partners.dwh_partner_id` (globalnie unikalny w całej tabeli, nie per tenant) łączy
partnera CRM z jego wierszem w DWH — bez tego linku dane sprzedażowe w raportach nie
przypiszą się do właściwego opiekuna.

**`git remote origin` bywa martwy po forku z Worktrips.** Jeśli klonujesz to repo i widzisz
w `git remote -v` adres `bastion.org.hotailors.com`, to relikt po forku — upewnij się, że
`origin` faktycznie wskazuje na `github.com/adapakse/CRMtree-backend` (użyj
`git remote set-url origin ...` jeśli nie).

---

## Zanim napiszesz nowy kod
- Zanim napiszesz funkcję albo klasę, przeszukaj repo. Jeśli podobna już jest, użyj jej; ta sama
  reguła ma jedno miejsce w kodzie.

## Wiedza o modułach
Opisy modułów są w `.claude/rules/`. Wczytują się same, gdy Claude czyta lub edytuje pliki modułu.
Gdy zadanie dotyczy modułu, a nie otworzyłeś jeszcze jego plików, przeczytaj opis sam. Odwołania
„sekcja wyżej” i „niżej” w opisach mogą prowadzić do innego pliku z tej listy.

**Aktualizuj opisy razem ze zmianą.** Gdy zmieniasz działanie modułu albo zapada nowa decyzja, w tym
samym zadaniu popraw opis modułu (nie ten plik). Dla nowego modułu utwórz plik w `.claude/rules/` z
listą jego plików w `paths:` i dopisz go poniżej.

- `.claude/rules/maile-zeptomail.md` — maile systemowe (ZeptoMail, sandbox, linki w mailach)
- `.claude/rules/whatsapp.md` — WhatsApp
- `.claude/rules/leady-google-ads.md` — leady z formularzy Google Ads
- `.claude/rules/mcp.md` — MCP, plugin dla asystentów AI (Claude, ChatGPT) i logowanie OAuth
- `.claude/rules/dokumenty-faktura.md` — Dokumenty, typ „Faktura”
- `.claude/rules/projekty-decyzje.md` — Projekty: decyzje biznesowe, aplikacja mobilna, poza zakresem
- `.claude/rules/projekty-terminy.md` — Projekty: kontrola terminów
- `.claude/rules/projekty-listy.md` — Projekty: listy, filtry, stronicowanie
- `.claude/rules/projekty-finanse.md` — Projekty: finanse
- `.claude/rules/projekty-ksef.md` — Projekty: faktury KSeF
- `.claude/rules/projekty-baza-i-pliki.md` — Projekty: baza danych i kluczowe pliki
- `.claude/rules/projekty-czat.md` — Projekty: czat i powiadomienia push
- `.claude/rules/kursy-nbp.md` — kursy walut NBP
- `.claude/rules/skrzynka.md` — Skrzynka (moduł `email_inbox`): prywatna skrzynka handlowca, lead z maila
- `.claude/rules/rozmowy-i-aktywnosc.md` — transkrypcje rozmów z softphone’a, data ostatniej aktywności leada
- `.claude/rules/i18n.md` — wielojęzyczność
- `.claude/rules/standardy-kodu.md` — standardy kodu i język komunikatów API

Czytaj, gdy zadanie tego dotyczy:
- `docs/claude/dostep-do-bazy-azure.md` — dostęp do bazy Azure z lokalnego komputera
- `docs/claude/whatsapp-lokalny-dev-i-meta.md` — WhatsApp: lokalny webhook i konfiguracja w Meta

Decyzje, których nie cofaj bez pytania, także gdy nie otworzyłeś plików modułu: maile systemowe idą
przez ZeptoMail, a WhatsApp ma jeden numer na firmę (nie na użytkownika).
