/**
 * Phase 3e HTTP integration test: two-step send flow across two HTTP
 * requests proves the pending map is module-singleton, not per-McpServer.
 *
 * Setup:
 *   - KASPA_TEST_MOCK_TXSERVICE=1 makes buildPreview/signAndSubmit return
 *     canned data, so the test runs without a live Kaspa node.
 *   - KASPA_ENABLE_SIGNING=1 registers the two-step tools.
 *   - KASPA_MNEMONIC gives the server a wallet so isWalletConfigured() is
 *     true at the tool layer.
 *
 * Each HTTP /mcp POST creates a fresh McpServer (per Phase 1 lifecycle
 * fix). If the pending map were tied to McpServer instance scope, the
 * second request would not find the entry created by the first. The fact
 * that it does prove the map's module-singleton property.
 */

import { spawn } from "node:child_process";
import { hermeticEnv, startServer } from "./hermetic-env.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { request as httpRequest } from "node:http";

/**
 * http.request-based POST/GET. Node's built-in fetch was failing on
 * back-to-back loopback requests in this sandbox while curl worked
 * against the same listener — switching to http.request avoids that.
 */
function rawRequest({ method = "GET", path = "/", headers = {}, body, port }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const PORT = 4190;
const TOKEN = "h".repeat(40);
const BASE = `http://127.0.0.1:${PORT}`;
// Address derived from the standard "abandon ... about" mnemonic at BIP44
// account 0 on testnet-12. Self-sending is structurally valid — and we're
// running with mocked tx service so the broadcast path doesn't matter.
const RECIPIENT =
  "kaspatest:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9ssxd5s7gn";

// Temp HOME (the mock send/confirm records must not land in the real audit
// log) and no controlling terminal: HTTP callers get the terminal approval
// channel, so from a real terminal this server would otherwise stop and wait
// a minute for someone to type APPROVE.
const env = hermeticEnv({
  KASPA_ENABLE_HTTP: "1",
  KASPA_MCP_TOKEN: TOKEN,
  PORT: String(PORT),
  KASPA_ENABLE_SIGNING: "1",
  KASPA_TEST_MOCK_TXSERVICE: "1",
  KASPA_MNEMONIC:
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  KASPA_NETWORK: "testnet-12",
  // Disable rate limits in this test — Phase 5's HTTP integration tests
  // live in test-audit-rate-limit.mjs.
  KASPA_HTTP_RATE_CAPACITY: "10000",
  KASPA_HTTP_RATE_REFILL_PER_SEC: "10000",
  KASPA_SIGNING_RATE_CAPACITY: "10000",
  KASPA_SIGNING_RATE_REFILL_PER_SEC: "10000",
});

const server = startServer(env);
let stderr = "";
server.stderr.on("data", (b) => (stderr += b.toString()));

async function waitForListener() {
  // Ready means THIS child said it is listening. A reply on the port is not
  // enough: a server left over from an earlier run would reply as well.
  await server.listening;
}

/**
 * Issue an isolated HTTP /mcp request that initializes then runs one
 * tools/call in a SINGLE Streamable-HTTP exchange. The reason: each /mcp
 * POST creates a fresh McpServer (Phase 1), so initializing and calling
 * in two separate fetch() calls would also each be a fresh server. To
 * exercise the actual two-request → two-McpServer property, both requests
 * must do their own initialize+call.
 *
 * Streamable HTTP with enableJsonResponse:true accepts a single JSON-RPC
 * message per request, so initialize and tools/call go in separate
 * fetch()'es within the same logical "client session" — which here is just
 * the same wire shape. Each fetch lands on a fresh McpServer, so we get
 * the per-McpServer scope we want to test the singleton against.
 */
async function callTool(toolName, args) {
  await rawRequest({
    method: "POST",
    path: "/mcp",
    port: PORT,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2024-11-05", capabilities: {},
        clientInfo: { name: "phase3e", version: "0.0.1" },
      },
    }),
  });
  const r = await rawRequest({
    method: "POST",
    path: "/mcp",
    port: PORT,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  return r.body;
}

function extractToolJson(body) {
  // Streamable HTTP wraps tool results in { result: { content: [{ text: "<json>" }] } }
  try {
    const top = JSON.parse(body);
    const text = top?.result?.content?.[0]?.text;
    if (typeof text !== "string") return null;
    try { return JSON.parse(text); } catch { return { _raw: text }; }
  } catch {
    return null;
  }
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

try {
  await waitForListener();

  // ── HTTP REQUEST 1: kaspa_send_transaction → expect confirm_token ──
  const body1 = await callTool("kaspa_send_transaction", {
    to: RECIPIENT,
    amount: "1.5",
  });
  const r1 = extractToolJson(body1);
  const tokenOk =
    r1?.status === "preview_pending_confirmation" &&
    typeof r1?.confirm_token === "string" &&
    /^[0-9a-f]{32}$/.test(r1.confirm_token) &&
    typeof r1?.digest === "string" &&
    /^[0-9a-f]{8}$/.test(r1.digest);
  check(
    "request 1: kaspa_send_transaction returns 32-hex confirm_token + 8-hex digest",
    tokenOk,
    `status=${r1?.status} tokenLen=${r1?.confirm_token?.length} digestLen=${r1?.digest?.length} body=${body1.slice(0, 250)}`,
  );
  if (!tokenOk) throw new Error("can't continue without a token");

  // ── HTTP REQUEST 2: kaspa_confirm_send_transaction(token) ──
  // In HTTP mode the server never asks the client to approve, and the
  // server under test has no terminal (startServer gives it none), so the
  // resolver ends at "no_channel". That is the outcome to prove here: the
  // token was found across the McpServer boundary, and an HTTP caller could
  // not get the send approved by itself.
  const body2 = await callTool("kaspa_confirm_send_transaction", {
    confirm_token: r1.confirm_token,
  });
  const r2 = extractToolJson(body2);
  // The token was found (so the pending map is shared across requests) and
  // the send was NOT approved: an HTTP caller has no way to answer the
  // approval itself, and this server has no terminal. Exactly "no_channel"
  // — a reply that fails to parse, or any kind of success, fails this check.
  const lookupOk =
    r2 !== null && typeof r2 === "object" &&
    r2.reason === "no_channel" &&
    r2.error === "transaction not approved: no_channel";
  check(
    "request 2: token visible across requests; HTTP caller cannot get the send approved",
    lookupOk,
    `reason=${r2?.reason ?? "?"} status=${r2?.status ?? "-"} error=${(r2?.error ?? "").slice(0, 80)}`,
  );
  check(
    "request 2: nothing was submitted",
    r2 !== null && r2?.status === undefined && r2?.txId === undefined,
    `status=${r2?.status ?? "-"} txId=${r2?.txId ?? "-"}`,
  );

  // ── HTTP REQUEST 3: replay same token → must be already-used ──
  // Even though request 2 failed approval ("no_channel"), the token was
  // consumed (deleted) by consumePending. A replay must hit the generic
  // missing/used/expired error.
  const body3 = await callTool("kaspa_confirm_send_transaction", {
    confirm_token: r1.confirm_token,
  });
  const r3 = extractToolJson(body3);
  const replayOk =
    r3 !== null && typeof r3 === "object" &&
    r3.error === "confirm_token unknown, expired, or already used";
  check(
    "request 3: replaying the consumed token returns generic-error",
    replayOk,
    `error=${(r3?.error ?? "").slice(0, 80)}`,
  );
} finally {
  server.kill("SIGTERM");
  await sleep(300);
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  console.error("server stderr (last 800 chars):\n" + stderr.slice(-800));
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
