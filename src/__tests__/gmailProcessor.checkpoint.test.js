"use strict";

// Punkt odczytu skrzynki Gmail (user_gmail_tokens.history_id):
//  - przesuwany DOPIERO po przetworzeniu wszystkich wiadomości z zakresu,
//  - błąd pobrania wiadomości (limit, sieć, token) → wyjątek, punkt bez zmian
//    (powiadomienie wraca do kolejki, mail nie ginie),
//  - 404 (wiadomość skasowana w Gmailu) → pominięcie, punkt przesunięty,
//  - punkt = koniec historii z Gmaila, nie historyId z powiadomienia.

const mockPoolQuery = jest.fn();
jest.mock("../config/database", () => ({ pool: { query: mockPoolQuery } }));
jest.mock("../services/emailContactSync", () => ({
  parseEmailHeader: (h) => {
    const m = String(h || "").match(/<([^>]+)>/);
    return { name: "", email: (m ? m[1] : String(h || "")).toLowerCase() };
  },
  autoSaveLeadContacts: jest.fn(),
  autoSavePartnerContacts: jest.fn(),
  storeAttachment: jest.fn(),
}));
jest.mock("../services/gmailService", () => ({
  getNewMessages:          jest.fn(),
  getMessage:              jest.fn(),
  getAttachmentBuffer:     jest.fn(),
  getCurrentHistoryId:     jest.fn(),
  listRecentInboxMessages: jest.fn(),
}));

const gmailService = require("../services/gmailService");
const processor    = require("../services/gmailProcessor");

let savedHistoryIds;
let inserted;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  savedHistoryIds = [];
  inserted = [];
  mockPoolQuery.mockImplementation(async (sql, params = []) => {
    const s = sql.replace(/\s+/g, " ").trim();
    if (/FROM user_gmail_tokens WHERE LOWER\(email\)/.test(s)) {
      return { rows: [{ user_id: "U1", tenant_id: "T1", history_id: "1000" }] };
    }
    if (/^UPDATE user_gmail_tokens SET history_id/.test(s)) {
      savedHistoryIds.push(params[0]);
      return { rowCount: 1 };
    }
    if (/^SELECT id FROM crm_leads WHERE LOWER\(email\)/.test(s)) return { rows: [{ id: 7 }] };
    if (/^INSERT INTO crm_lead_activities/.test(s)) {
      inserted.push(params[5]);
      return { rows: [{ id: 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});
afterEach(() => jest.restoreAllMocks());

const msg = (id) => ({
  id, threadId: `T-${id}`, subject: "Oferta", from: "Jan <jan@klient.pl>",
  body: "<p>ok</p>", date: "2026-12-01T10:00:00.000Z", attachments: [],
});

test("wszystkie wiadomości przetworzone → punkt = koniec historii z Gmaila, nie z powiadomienia", async () => {
  gmailService.getNewMessages.mockResolvedValue({ messageIds: ["A", "B"], historyId: "2000" });
  gmailService.getMessage.mockImplementation(async (_u, id) => msg(id));

  const res = await processor.processNotification("handlowiec@firma.pl", "9999");

  expect(res.processed).toBe(2);
  expect(inserted).toEqual(["A", "B"]);
  expect(savedHistoryIds).toEqual(["2000"]);
});

test("błąd pobrania wiadomości (np. limit zapytań) → wyjątek, punkt odczytu bez zmian", async () => {
  gmailService.getNewMessages.mockResolvedValue({ messageIds: ["A", "B"], historyId: "2000" });
  gmailService.getMessage.mockImplementation(async (_u, id) => {
    if (id === "B") throw Object.assign(new Error("Rate limit exceeded"), { code: 429 });
    return msg(id);
  });

  await expect(processor.processNotification("handlowiec@firma.pl", "2000")).rejects.toThrow("Rate limit");
  expect(savedHistoryIds).toEqual([]);
});

test("wiadomość skasowana w Gmailu (404) → pominięta, reszta zapisana, punkt przesunięty", async () => {
  gmailService.getNewMessages.mockResolvedValue({ messageIds: ["A", "B"], historyId: "2000" });
  gmailService.getMessage.mockImplementation(async (_u, id) => {
    if (id === "A") throw Object.assign(new Error("Not Found"), { code: 404 });
    return msg(id);
  });

  const res = await processor.processNotification("handlowiec@firma.pl", "2000");

  expect(res.processed).toBe(1);
  expect(inserted).toEqual(["B"]);
  expect(savedHistoryIds).toEqual(["2000"]);
});
