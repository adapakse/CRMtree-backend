---
paths:
  - "src/utils/email.js"
  - "src/services/emailService.js"
  - "src/config/tenantHost.js"
  - "src/__tests__/email-*.test.js"
  - "src/__tests__/tenantHost.test.js"
---

### Maile systemowe — ZeptoMail (decyzja Adama, 2026-10-22) — nie cofaj bez pytania

Wszystkie maile, które wysyła sam CRMtree (przypomnienia, dzienny raport zadań o 09:00,
przypisanie zadania i maile terminów w Projektach, dokumenty i podpisy), idą przez
**ZeptoMail** — usługę Zoho do maili transakcyjnych — po SMTP, z adresu
`noreply@crmtree.pl`. To nie dotyczy skrzynek handlowców podpiętych w module Email (Gmail,
Outlook, Zoho per user) — to osobny mechanizm.

- **Dlaczego:** do 2026-10 wysyłka szła przez Gmail API kontem serwisowym Google
  „w imieniu” `noreply@worktrips.com` (relikt po Worktrips). Na PROD Google odrzucał token
  (`unauthorized_client`), więc **żaden mail systemowy nie wychodził**. Poczta `crmtree.pl`
  jest na Zoho Mail, nie w Google Workspace, więc tą drogą nie da się wysyłać z adresu CRMtree.
  Zwykła skrzynka Zoho odpada przez limit 50–500 maili na godzinę — raporty o 09:00 wychodzą
  wszystkie naraz. ZeptoMail jest płatny za liczbę maili (2,50 USD za 10 000).
  **Nie wracaj do Gmail API ani nie wysyłaj z prywatnej skrzynki.**
- **Kod:** jedno miejsce wysyłki — `sendMail()` w `src/utils/email.js` (nodemailer → SMTP).
  `src/services/emailService.js` (dokumenty, podpisy) tylko trzyma własne szablony i woła
  `sendMail()`. Błąd wysyłki jest logowany (`Błąd wysyłki emaila`) i nigdy nie psuje żądania
  ani joba. Udana wysyłka loguje `Email wysłany`.
- **Konfiguracja** (`config.email`): `EMAIL_SMTP_HOST` (z panelu ZeptoMail — zależy od
  centrum danych Zoho, bez wartości domyślnej), `EMAIL_SMTP_PORT` (587, STARTTLS; 465 =
  TLS od razu), `EMAIL_SMTP_USER` (`emailapikey`), `EMAIL_SMTP_PASSWORD` (token „Send Mail”
  agenta — sekret w Key Vault), `EMAIL_FROM` (`noreply@crmtree.pl`), `EMAIL_FROM_NAME`
  (`CRMtree`). Bez hosta albo tokenu każdy mail kończy się błędem w logu.
- **Tryb deweloperski:** przy `NODE_ENV=development` (lokalnie i na **INT**) maile są tylko
  logowane (`[DEV] Email NIE wysłany`), chyba że `EMAIL_SEND_IN_DEV=true`. **Na INT jest
  wyłączone** (od 2026-10-23): baza INT ma skopiowane prawdziwe konta i 23.10 raporty poszły
  do osób spoza zespołu. Włączaj tylko na czas testu i wyłączaj od razu po nim. Stara zmienna
  `GOOGLE_SEND_IN_DEV` dotyczy już tylko zaproszeń kalendarza (`calendarService.js`).
- **Sandbox ZeptoMail na środowiskach testowych (decyzja Adama, 2026-12-02):** INT i lokalnie
  maile z procesów (raport dzienny, zadania churn, przypomnienia, Projekty) idą przez **agenta
  sandbox** ZeptoMail — `EMAIL_SANDBOX=true` + token SMTP agenta sandbox
  (https://www.zoho.com/cpaas/help/agent-sandbox.html). ZeptoMail przyjmuje je i loguje (3 dni,
  do 10 000 dziennie, symulacja odbić), ale **nikomu ich nie doręcza**, więc testujemy pełną
  drogę wysyłki mimo prawdziwych adresów w bazie INT. Log: `[SANDBOX] Email wysłany do sandboxa`.
  Agenta sandbox nie da się zamienić na produkcyjny (osobny token, sekret
  `zeptomail-sandbox-smtp-password`). **Sandbox odrzuca logowanie SMTP (535), a przyjmuje API**
  (sprawdzone 2026-12-02), dlatego na INT `EMAIL_TRANSPORT=api` — wysyłka przez
  `POST https://api.zeptomail.eu/v1.1/email` z tym samym tokenem (`EMAIL_SMTP_PASSWORD`). Przy starcie backend loguje
  tryb wysyłki i ostrzega przy `EMAIL_SANDBOX=true` w produkcji oraz `EMAIL_SEND_IN_DEV=true`
  bez sandboxa (`logEmailMode()` w `utils/email.js`). SMS-y sandboxa działają tylko w indyjskim
  centrum danych Zoho — CRMtree z nich nie korzysta.
- **Linki w mailach prowadzą na adres firmy odbiorcy** (`https://{slug}.crmtree.pl/...`, na
  INT `https://{slug}.int.crmtree.pl/...`), nie na wspólne `app.crmtree.pl`. Ten sam e-mail
  może mieć konta w kilku firmach, a logowanie na wspólnym hoście wybiera jedno z nich —
  link do leada innej firmy kończył się „nie znaleziono”. Każda funkcja `send*` w
  `email.js` przyjmuje `tenantId` **odbiorcy** i buduje linki od `appUrlFor(tenantId)`;
  adres liczy `tenantAppUrl()` z `config/tenantHost.js` (`app.` w `FRONTEND_URL` → slug).
  Firma ze slugiem zarezerwowanym (np. `crmtree-gold`), brak `tenantId` i lokalny
  `localhost` zostają przy adresie wspólnym. **Nowy mail z linkiem musi dostać `tenantId`.**
- **Domena:** `crmtree.pl` jest zweryfikowana w ZeptoMail rekordami DKIM (TXT) i CNAME
  (adres odbić) w DNS; SPF nie jest potrzebny. Bez weryfikacji ZeptoMail odrzuca nadawcę.
- **Diagnoza:** w logach Container Appa szukaj `Email wysłany` / `Błąd wysyłki emaila` /
  `[Digest]`; w panelu ZeptoMail są logi doręczeń i odbić.
- **Znana zaległość:** szablony w `emailService.js` (obieg dokumentu, podpis) mają jeszcze
  branding „worktrips.doc” i angielskie teksty spoza i18n — do przerobienia osobno.
- Testy: `src/__tests__/email-transport.test.js` (bez bazy; nodemailer podmieniony),
  `email-links.test.js` (adres firmy w linkach, bez bazy), `tenantHost.test.js`. Testy,
  które sprawdzają treść maili, podmieniają `emailUtil.sendMail` przez `jest.spyOn`.
