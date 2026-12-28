---
paths:
  - "src/services/projectMessageService.js"
  - "src/services/pushService.js"
  - "src/routes/project-tasks.js"
  - "src/routes/projects.js"
  - "src/__tests__/push.test.js"
---

### Czat — przeczytane i nieprzeczytane (zadanie Adama dla Prismy, 2026-11-25)

- **Jeden znacznik na osobę i wątek** (`project_message_reads`, migracja 0342): dokąd dana
  osoba przeczytała czat projektu (`task_id NULL`) albo czat zadania. Znacznik nigdy się nie
  cofa. Wiadomości sprzed migracji są oznaczone jako przeczytane.
- **Oznaczanie:** `PUT /api/projects/:id/messages/read` i `…/tasks/:taskId/messages/read`
  z opcjonalnym `last_message_id` (najnowsza wiadomość pokazana na ekranie; bez niego „teraz”).
  Autor wiadomości ma wątek przeczytany do swojej wiadomości.
- **Znaczniki przy wiadomości** (jak w WhatsAppie): każda wiadomość niesie `read_by` (kto z
  odbiorców wątku ją przeczytał) i `is_read_by_all`. Odbiorcy wątku = członkowie projektu poza
  autorem; czatu zadania nie dostaje uczestnik zewnętrzny, który nie jest do zadania przypisany.
- **Licznik:** `GET /api/projects/unread-messages` → `total` (menu i ikona aplikacji) oraz
  per projekt `unread`, `general_unread` i `tasks[]`. Liczą się tylko projekty, w których
  pytający jest członkiem (admin tenanta bez członkostwa nie dostaje licznika), i wiadomości
  nowsze niż jego dołączenie do projektu.
- **Push o nowej wiadomości** (`projectMessage`) idzie do pozostałych odbiorców wątku i niesie
  ich `total` jako liczbę na ikonie aplikacji (`apns.aps.badge`, `android.notification_count`).
  Po oznaczeniu wątku jako przeczytany iPhone’y tej osoby dostają samą nową liczbę, bez
  powiadomienia (`pushService.syncIconBadge`); na Androidzie znacznik ikony znika razem
  z powiadomieniem. **Samej aktualizacji liczby na iPhonie nie dało się sprawdzić bez
  urządzenia — do potwierdzenia przy pierwszym teście na iOS.**
- Kod: `projectMessageService.js`; testy: `project-tasks.test.js` (grupa `chat`), `push.test.js`.

### Czat — poprawianie i usuwanie własnych wiadomości (wymaganie Prismy, 2026-11-27)

- **Tylko przez 24 godziny od wysłania** (`CHANGE_WINDOW_HOURS` w `projectMessageService.js`; potem
  `CHAT_MESSAGE_TOO_OLD`, 409) — decyzja Kacpra z 2026-11-27: dość, by poprawić pomyłkę, za mało, by
  po tygodniu zmienić ustalenie. Bez ustawienia dla admina.
- **Poprzednia treść poprawionej wiadomości zostaje** w `project_message_versions` (migracja 0355).
  Lista wiadomości oddaje ją jako `previous_versions` wyłącznie PM-owi i adminowi tenanta; treści
  usuniętej wiadomości nie dostaje nikt.
- Tylko autor, tylko w otwartym projekcie: `PATCH` / `DELETE /api/projects/:id/messages/:messageId`
  (jedna para tras dla czatu projektu i czatów zadań). Poprawiona wiadomość ma `edited_at`.
- Usunięcie jest miękkie (`project_messages.deleted_at`, migracja 0354): wiersz zostaje, żeby wątek
  zachował kolejność, API zwraca go z pustym `body` i `is_deleted: true`, a liczniki nieprzeczytanych
  go pomijają (iPhone’y odbiorców dostają poprawioną liczbę na ikonie).
- Komentarza zwrotu zadania (`kind = 'review_return'`) nie da się zmienić ani usunąć — to zapis decyzji.

### Akceptacja zadania przez PM-a (wymaganie Prismy, 2026-11-27)

- **Dwa kroki:** osoba przypisana przenosi zadanie do statusu oznaczonego `is_review`
  (`project_task_statuses.is_review`, migracja 0353; domyślnie „Do weryfikacji”), a PM albo admin
  tenanta decyduje: `POST /api/projects/:id/tasks/:taskId/review` z `decision: accept | return`.
  Wejście zadania w taki status wysyła PM-om projektu (poza osobą, która je przeniosła) e-mail i push
  `projectTaskReadyForReview` (`notifyManagersOfReview`).
- **Akceptacja** przenosi zadanie do pierwszego aktywnego statusu kategorii `done`. **Zwrot wymaga
  komentarza**, przenosi zadanie do pierwszego aktywnego statusu `in_progress`, który nie jest
  statusem akceptacji, i zapisuje komentarz jako wiadomość w czacie zadania
  (`project_messages.kind = 'review_return'`) — przypisani dostają ją jako nieprzeczytaną i jako push.
- Każda decyzja ląduje w `project_task_reviews` (do rankingu: liczba zwrotów) i w historii zadania
  (`review_decision`, `review_comment`). Zadanie niesie `is_in_review`, `return_count`, a pojedyncze
  także `last_return` i `permissions.can_review`.
- Który status czeka na akceptację, wskazuje admin tenanta (`PATCH …/dictionaries/statuses/:id`
  z `is_review`). PM nadal może ustawić dowolny status ręcznie — to też jest jego decyzja.
- Testy: `project-tasks.test.js`, grupa `review by the PM`.

### Ranking zespołu (wymaganie Prismy, 2026-11-27)

`GET /api/projects/ranking?from=&to=[&project_id=]` — na osobę, za okres: zadania zakończone
(`completed_at` w okresie), % z nich zakończonych w terminie **z godziną** (bez godziny koniec dnia,
`Europe/Warsaw`; zadania bez terminu poza mianownikiem), zadania po terminie teraz i liczba zwrotów
do poprawy. Zakres: projekty, których pytający jest członkiem (admin tenanta — wszystkie). **Widzi
go cały zespół, z nazwiskami — tak chciał klient**; konta zewnętrzne nie widzą rankingu i w nim nie
występują. Reguły: nagłówek `projectPerformanceService.js`. Terminowość w pozostałych widokach
(„po terminie”, „zagrożone”) dalej liczy się po samej dacie — tego ranking nie zmienia.
Termin, który minął już w chwili założenia zadania, ranking traktuje jak brak terminu (nie obniża
terminowości i nie jest „po terminie”) — nikt nie mógł go dotrzymać; tak liczy też Bitrix24.
Tylko web. Testy: `project-tasks.test.js`, grupa `team ranking`.

Ta sama odpowiedź niesie obraz okresu wokół rankingu (dashboard z propozycji dla Prismy): `summary`
(zakończone w terminie i po terminie ze średnim spóźnieniem, przesunięte terminy z uzasadnieniem i bez,
zaległe i otwarte teraz, zagrożone wg progu tenanta, a pierwsze trzy także dla okresu tej samej długości
tuż wcześniej), `weeks` (5 ostatnich tygodni), `project_rows` (postęp, terminowość, przesunięcia,
zaległe, opóźnienie) i `deadline_moves` (20 ostatnich przesunięć z `audit_logs`: kto, z kiedy na kiedy,
dlaczego). Przesunięcie = zmiana terminu, który już istniał; pierwsze ustawienie się nie liczy.
