# Wtyczka CRMtree do katalogu ChatGPT

Paczka, którą wgrywa się w portalu OpenAI (https://platform.openai.com/plugins).
Claude nie potrzebuje paczki: tam zgłasza się sam adres `https://app.crmtree.pl/api/mcp`
(https://claude.ai/directory/manage).

## Zbudowanie ZIP

```bash
cd mcp-plugin && zip -r ~/Desktop/crmtree-chatgpt-plugin.zip plugin.json mcp.json assets
```

Pliki muszą być w głównym folderze ZIP-a, nie w podfolderze.

## Czego nie ma w paczce (wpisuje się w portalu)

- Login i hasło konta demo dla recenzentów (formularz „Review details”). Nigdy w repo.
- Link do filmu z testami (`review.demo_recording_url`), gdy film będzie nagrany.
- Token potwierdzenia domeny: wpisać jako zmienną `OPENAI_APPS_CHALLENGE` na produkcji
  (backend zwraca go pod `/.well-known/openai-apps-challenge`).

## Konto demo

Scenariusze testowe w `plugin.json` zakładają osobną firmę demo na produkcji z danymi
przykładowymi (m.in. lead „Baltic Freight” i gorące leady na etapie oferty),
wszystkimi modułami na „Odczyt i zmiany” i kontem bez logowania dwuetapowego.
Szczegóły w `.claude/rules/mcp.md`.
