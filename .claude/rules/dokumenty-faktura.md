---
paths:
  - "src/routes/documents.js"
  - "src/services/invoiceDocumentService.js"
  - "src/services/invoiceVisualisationPdfService.js"
  - "src/__tests__/documents.test.js"
  - "src/__tests__/invoice-documents.test.js"
  - "src/routes/signing.js"
  - "src/services/signusService.js"
---

## Moduł Dokumenty — typ „Faktura”

Dokumenty (`src/routes/documents.js`) mają typ (`doc_type`, zwykły tekst od migracji 0128),
status (enum `doc_status`), typ GDPR i grupę dostępu (`group_id` → `group_profiles`; kto ma
rolę w grupie, widzi dokument — `permissionService`). Słowniki leżą w `app_settings` tenanta
jako tablice JSON **kodów** (etykiety tłumaczy frontend): `doc_types`, `doc_statuses`,
`doc_gdpr_types`, `doc_contract_subjects`, `doc_entity1_options`, `doc_payment_statuses`.
Admin tenanta edytuje je przez `PUT /api/admin/settings`; nowy tenant kopiuje je z
`crmtree-gold`, więc migracja dodająca słownik musi objąć także ten tenant.

**Faktura to dokument z `doc_type = 'invoice'`** (decyzje biznesowe, 2026-10-05 — nie cofaj
bez pytania). Reguły i mapowanie są w nagłówku `src/services/invoiceDocumentService.js`:

- **Istniejące kolumny w nowym znaczeniu:** `signing_date` = data wystawienia,
  `expiration_date` = termin płatności (najwcześniejszy) — celowo ta sama kolumna, żeby
  kolorowanie „wygasa wkrótce” i filtry po dacie działały dla terminu płatności; `entities` =
  [nabywca, sprzedawca] (własna firma pierwsza, kontrahent drugi — jak w każdym dokumencie);
  `nip` = NIP sprzedawcy; `contract_subject` nie jest używany (zawsze `NULL`, wartość z
  żądania jest pomijana).
- **Kolumny tylko dla faktury** (migracja 0320): `invoice_number`, `net_amount`,
  `vat_amount`, `gross_amount`, `currency`, `bank_account`, `payment_status`,
  `ksef_invoice_id` (NULL = faktura wpisana ręcznie). Dla innych typów są puste, a próba ich
  ustawienia daje 400; zmiana typu z faktury na inny je czyści. Umowy i pozostałe typy
  działają jak dotąd.
- **Status płatności** to wartość słownika `doc_payment_statuses` (domyślnie `unpaid`,
  `partially_paid`, `paid`, `overdue`), ustawiana ręcznie; nowa faktura dostaje `unpaid`.
  „Po terminie” jest dodatkowo **wyliczane przy odczycie**: `is_payment_overdue` = termin
  płatności minął i status ≠ `paid`. Zapisanego statusu nic samo nie zmienia. Kod `paid` jest
  przez to znaczący — usunięcie go ze słownika wyłącza „opłacone” dla flagi.
- **Faktura wpisana ręcznie** (zagraniczna, sprzed KSeF) powstaje zwykłym
  `POST /api/documents` z plikiem PDF i polami faktury; dostaje status `new` jak każdy
  dokument i może przejść zwykły obieg.
- **Odpowiedź szczegółów faktury ma `project_links`** — pozycje kosztów projektów powiązane
  z dokumentem (projekt, zadanie, kwota, status, kto i kiedy powiązał). Widzi je każdy, kto
  widzi dokument, także bez dostępu do projektu; `can_open` mówi tylko, czy może do projektu
  wejść (członek albo admin). Przy wyłączonych finansach projektów lista jest pusta.
- Faktura zarejestrowana z KSeF albo powiązana z kosztami nie może zmienić typu (409).
  Usunięcie dokumentu odpina go od pozycji kosztów (powiązanie z fakturą KSeF zostaje).
- `POST /api/documents` odpowiada **po** zatwierdzeniu transakcji — wcześniej odpowiedź
  wychodziła przed `COMMIT` i natychmiastowy odczyt nowego dokumentu potrafił dać 404.

**Co reaguje na daty dokumentu:** tylko frontend (progi `expiration_red_days` /
`expiration_soon_days`) i filtry listy (`expiry_before` / `expiry_after`). Backend nie ma
żadnego joba ani maila o wygasaniu — `emailService.sendExpiryWarning` istnieje, ale nikt go
nie wywołuje (a jego treść mówi o „wygasającym dokumencie”, więc przed podpięciem trzeba by ją
rozróżnić dla faktur). `signing_date` nadpisuje podpis elektroniczny (`signing.js`,
`signusService.js`) — faktur się nie podpisuje, więc nie koliduje to z datą wystawienia.

Testy: `src/__tests__/invoice-documents.test.js`, `documents.test.js`.
