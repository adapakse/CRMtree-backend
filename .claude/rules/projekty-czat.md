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
