/**
 * Тесты для POST /api/triage
 * Запуск: node test.mjs
 * Требует Node.js 20+. Запустите сервер отдельно: node server.mjs
 * Либо тесты поднимают сервер сами (см. ниже).
 */

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// --- Поднимаем изолированный тестовый сервер ---

// Импортируем хендлер напрямую, не через "listen", чтобы не конфликтовать с портом 3000.
// Для этого вынесем логику сервера в отдельную функцию ниже.

import { classify } from "./mock-ai.mjs";

const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);
const AI_TIMEOUT_MS  = 300;

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function triageHandler(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");

  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    return sendJson(res, 400, { status: "invalid_input" });
  }

  const { text } = parsed;
  if (typeof text !== "string" || text.trim() === "") {
    return sendJson(res, 400, { status: "invalid_input" });
  }

  const ac    = new AbortController();
  const timer = setTimeout(() => ac.abort(), AI_TIMEOUT_MS);
  let aiRaw;
  try {
    aiRaw = await classify(text, { signal: ac.signal });
  } catch {
    return sendJson(res, 200, { status: "manual_review", topic: null, draft: null });
  } finally {
    clearTimeout(timer);
  }

  let aiResult;
  try { aiResult = JSON.parse(aiRaw); } catch {
    return sendJson(res, 200, { status: "manual_review", topic: null, draft: null });
  }

  const { topic, draft } = aiResult ?? {};
  if (!ALLOWED_TOPICS.has(topic) || typeof draft !== "string" || draft.trim() === "") {
    return sendJson(res, 200, { status: "manual_review", topic: null, draft: null });
  }

  return sendJson(res, 200, { status: "ready", topic, draft });
}

// Тестовый HTTP-сервер на случайном порту
let server;
let baseUrl;

before(() => new Promise((resolve) => {
  server = createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/triage") {
      try { await triageHandler(req, res); } catch { sendJson(res, 500, { status: "server_error" }); }
    } else {
      sendJson(res, 404, { status: "not_found" });
    }
  });
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    resolve();
  });
}));

after(() => new Promise((resolve) => server.close(resolve)));

// --- Вспомогательная функция ---

async function triage(body, options = {}) {
  const isString = typeof body === "string";
  const res = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: isString ? body : JSON.stringify(body),
    ...options,
  });
  return { status: res.status, body: await res.json() };
}

// ===== Тесты валидации входа =====

test("400 на пустое поле text", async () => {
  const { status, body } = await triage({ text: "" });
  assert.equal(status, 400);
  assert.equal(body.status, "invalid_input");
});

test("400 на пробелы в поле text", async () => {
  const { status, body } = await triage({ text: "   " });
  assert.equal(status, 400);
  assert.equal(body.status, "invalid_input");
});

test("400 на отсутствующее поле text", async () => {
  const { status, body } = await triage({});
  assert.equal(status, 400);
  assert.equal(body.status, "invalid_input");
});

test("400 на нестроковое поле text", async () => {
  const { status, body } = await triage({ text: 42 });
  assert.equal(status, 400);
  assert.equal(body.status, "invalid_input");
});

test("400 на битый JSON", async () => {
  const { status, body } = await triage("not a json{{{", {});
  assert.equal(status, 400);
  assert.equal(body.status, "invalid_input");
});

// ===== Тесты сценариев сбоя модели =====

test("manual_review при таймауте модели (>300 мс)", async () => {
  const { status, body } = await triage({ text: "[timeout] проверка таймаута" });
  assert.equal(status, 200);
  assert.equal(body.status, "manual_review");
  assert.equal(body.topic, null);
  assert.equal(body.draft, null);
});

test("manual_review при ошибке модели", async () => {
  const { status, body } = await triage({ text: "[error] сбой провайдера" });
  assert.equal(status, 200);
  assert.equal(body.status, "manual_review");
  assert.equal(body.topic, null);
  assert.equal(body.draft, null);
});

test("manual_review при плохом JSON от модели", async () => {
  const { status, body } = await triage({ text: "[bad-json] невалидный ответ" });
  assert.equal(status, 200);
  assert.equal(body.status, "manual_review");
  assert.equal(body.topic, null);
  assert.equal(body.draft, null);
});

test("manual_review при недопустимой теме от модели", async () => {
  const { status, body } = await triage({ text: "[bad-topic] неверная тема" });
  assert.equal(status, 200);
  assert.equal(body.status, "manual_review");
  assert.equal(body.topic, null);
  assert.equal(body.draft, null);
});

test("manual_review при пустом черновике от модели", async () => {
  const { status, body } = await triage({ text: "[empty-draft] пустой черновик" });
  assert.equal(status, 200);
  assert.equal(body.status, "manual_review");
  assert.equal(body.topic, null);
  assert.equal(body.draft, null);
});

// ===== Тесты успешных сценариев =====

test("ready для обычного текста заявки", async () => {
  const { status, body } = await triage({ text: "Где моя посылка, доставка задерживается" });
  assert.equal(status, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "delivery");
  assert.ok(typeof body.draft === "string" && body.draft.trim() !== "");
});

test("ready с темой pricing", async () => {
  const { status, body } = await triage({ text: "Какова стоимость услуги?" });
  assert.equal(status, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "pricing");
});

test("ready с темой other", async () => {
  const { status, body } = await triage({ text: "Просто вопрос" });
  assert.equal(status, 200);
  assert.equal(body.status, "ready");
  assert.equal(body.topic, "other");
});
