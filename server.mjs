import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

const ALLOWED_TOPICS  = new Set(["delivery", "pricing", "other"]);
const AI_TIMEOUT_MS   = 300;
const CORS_ORIGIN     = process.env.CORS_ORIGIN ?? "*";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin":  CORS_ORIGIN,
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...CORS_HEADERS,
  });
  response.end(JSON.stringify(body));
}

async function handleTriage(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json(response, 400, { status: "invalid_input" });
  }

  const { text } = parsed;
  if (typeof text !== "string" || text.trim() === "") {
    return json(response, 400, { status: "invalid_input" });
  }

  const ac    = new AbortController();
  const timer = setTimeout(() => ac.abort(), AI_TIMEOUT_MS);

  let aiRaw;
  try {
    aiRaw = await classify(text, { signal: ac.signal });
  } catch {
    return json(response, 200, { status: "manual_review", topic: null, draft: null });
  } finally {
    clearTimeout(timer);
  }

  let aiResult;
  try {
    aiResult = JSON.parse(aiRaw);
  } catch {
    return json(response, 200, { status: "manual_review", topic: null, draft: null });
  }

  const { topic, draft } = aiResult ?? {};
  if (
    !ALLOWED_TOPICS.has(topic) ||
    typeof draft !== "string" ||
    draft.trim() === ""
  ) {
    return json(response, 200, { status: "manual_review", topic: null, draft: null });
  }

  return json(response, 200, { status: "ready", topic, draft });
}

createServer(async (request, response) => {
  // CORS preflight
  if (request.method === "OPTIONS") {
    response.writeHead(204, CORS_HEADERS);
    response.end();
    return;
  }

  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      ...CORS_HEADERS,
    });
    response.end(html);
    return;
  }

  if (request.method !== "POST" || request.url !== "/api/triage") {
    return json(response, 404, { status: "not_found" });
  }

  try {
    await handleTriage(request, response);
  } catch {
    json(response, 500, { status: "server_error" });
  }
}).listen(Number(process.env.PORT || 3000), "127.0.0.1", () => {
  console.log(`Server running at http://127.0.0.1:${process.env.PORT || 3000}  (CORS_ORIGIN=${CORS_ORIGIN})`);
});
