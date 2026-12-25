/**
 * Phase 1 integration smoke test: HTTP middleware ordering and behavior.
 *
 * Spawns the built server with HTTP enabled + a known token + a clearly
 * unreachable KASPA_ENDPOINT (so the node-connect fails in the background
 * and /health reports "disconnected" but auth checks still run).
 *
 * Asserts:
 *   1. Missing Authorization → 401
 *   2. Wrong bearer            → 401
 *   3. Wrong Host header       → 403
 *   4. Disallowed Origin       → 403
 *   5. Empty allowlist + no Origin + valid bearer → /health → 503 disconnected
 *   6. Body cap on /mcp        → 413
 *   7. POST /mcp without bearer → 401 (auth runs before json parser)
 */

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { request as httpRequest } from "node:http";
import { hermeticEnv, startServer } from "./hermetic-env.mjs";

/**
 * Low-level HTTP request that honors arbitrary Host headers (fetch() rewrites
 * Host to match the URL, so we can't use it to test DNS-rebinding defense).
 */
function rawRequest({ path = "/", method = "GET", headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: PORT, path, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const PORT = 4137;
const TOKEN = "x".repeat(40); // valid: ascii, >=32 chars
const BASE = `http://127.0.0.1:${PORT}`;

const env = hermeticEnv({
  KASPA_ENABLE_HTTP: "1",
  KASPA_MCP_TOKEN: TOKEN,
  PORT: String(PORT),
});

const server = startServer(env);
let stderr = "";
server.stderr.on("data", (b) => { stderr += b.toString(); });

async function waitForListener() {
  // Ready means THIS child said it is listening. A reply on the port is not
  // enough: a server left over from an earlier run would reply as well.
  await server.listening;
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

try {
  await waitForListener();

  // 1. Missing Authorization
  {
    const r = await fetch(`${BASE}/health`);
    check("missing Authorization → 401", r.status === 401, `got ${r.status}`);
  }

  // 2. Wrong bearer
  {
    const r = await fetch(`${BASE}/health`, {
      headers: { authorization: "Bearer wrong-token-here-also-32+chars-long-yes" },
    });
    check("wrong bearer → 401", r.status === 401, `got ${r.status}`);
  }

  // 3. Wrong Host header (fetch() can't override Host, so use http.request)
  {
    const r = await rawRequest({
      path: "/health",
      headers: {
        host: "evil.example:80",
        authorization: `Bearer ${TOKEN}`,
      },
    });
    check("wrong Host → 403", r.status === 403, `got ${r.status} body=${r.body}`);
  }

  // 4. Disallowed Origin (allowlist is empty by default, so any Origin is rejected)
  {
    const r = await fetch(`${BASE}/health`, {
      headers: { authorization: `Bearer ${TOKEN}`, origin: "http://attacker.example" },
    });
    check("disallowed Origin → 403", r.status === 403, `got ${r.status}`);
  }

  // 5. Happy path: valid bearer, no Origin, correct Host. Upstream is dead so
  //    isConnected() returns false → /health returns 503 with {status:"disconnected"}.
  {
    const r = await fetch(`${BASE}/health`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const body = await r.json();
    const ok =
      r.status === 503 &&
      body.status === "disconnected" &&
      !("endpoint" in body); // /health must not leak the upstream URL
    check(
      "valid bearer + dead upstream → 503 disconnected (no endpoint leak)",
      ok,
      `status=${r.status} body=${JSON.stringify(body)}`
    );
  }

  // 6. Body cap on /mcp (300kb > 256kb limit)
  {
    const big = "x".repeat(300_000);
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ blob: big }),
    });
    // express.json with a limit returns 413 on oversize.
    const text = await r.text();
    check("/mcp oversized body → 413", r.status === 413, `got ${r.status}`);
    // The refusal must not hand back a stack trace with file paths.
    check(
      "/mcp oversized body: plain JSON error, no stack trace",
      text === JSON.stringify({ error: "request body too large" }) && !/node_modules|\bat \w/.test(text),
      text.slice(0, 80),
    );
  }

  // 6b. Malformed JSON → 400, again without a stack trace.
  {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{ this is not json",
    });
    const text = await r.text();
    check(
      "/mcp malformed JSON → 400 with a plain error, no stack trace",
      r.status === 400 && text === JSON.stringify({ error: "bad request" }),
      `got ${r.status} ${text.slice(0, 80)}`,
    );
  }

  // 6c. The size cap only works for bodies the JSON parser reads. A
  //     look-alike content type would skip the parser and reach the MCP
  //     transport, which reads the whole body with no limit. Such requests
  //     must be turned away — including a large one.
  {
    const big = JSON.stringify({ blob: "x".repeat(300_000) });
    const statuses = [];
    for (const ct of ["application/json-seq", "text/plain", "application/x-www-form-urlencoded"]) {
      const r = await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": ct },
        body: big,
      });
      statuses.push(r.status);
      await r.text();
    }
    check(
      "/mcp with a non-JSON content type → 415 (size cap cannot be sidestepped)",
      statuses.every((s) => s === 415),
      `statuses=${statuses.join(",")}`,
    );
  }

  // 6d. The edges of that rule: JSON with a charset parameter is still
  //     JSON, and a POST that names no content type at all is not.
  {
    const withCharset = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json; charset=utf-8",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const listed = await withCharset.text();
    const none = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: new Uint8Array(Buffer.from("{}")),   // bytes: fetch adds no content type of its own
    });
    await none.text();
    check(
      "/mcp: 'application/json; charset=utf-8' is served, a POST with no content type → 415",
      withCharset.status === 200 && /kaspa_get_info/.test(listed) && none.status === 415,
      `charset=${withCharset.status} none=${none.status}`,
    );
  }

  // 7. POST /mcp without bearer → 401 (auth runs before json parser)
  {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    check("/mcp without bearer → 401 (auth before json)", r.status === 401, `got ${r.status}`);
  }

  // 8. Authenticated MCP initialize round-trip. Proves the per-request
  //    server/transport lifecycle works end-to-end.
  {
    const r = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "phase1-smoke", version: "0.0.1" },
        },
      }),
    });
    const body = await r.text();
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const ok =
      r.status === 200 &&
      parsed?.jsonrpc === "2.0" &&
      parsed?.id === 1 &&
      parsed?.result?.serverInfo?.name === "kaspa-node-mcp-server";
    check(
      "authenticated initialize → serverInfo round-trip",
      ok,
      `status=${r.status} body=${body.slice(0, 200)}`
    );
  }

  // 9. Concurrent initialize requests (proves no singleton-server race).
  //    With a shared McpServer, the second connect() would error out.
  {
    const mkInit = (id) =>
      fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: `concurrent-${id}`, version: "0.0.1" },
          },
        }),
      }).then(async (r) => ({ status: r.status, body: await r.text() }));

    const [a, b, c] = await Promise.all([mkInit(11), mkInit(12), mkInit(13)]);
    const allOk = [a, b, c].every(
      (r) => r.status === 200 && r.body.includes("kaspa-node-mcp-server")
    );
    check(
      "3x concurrent initialize → all succeed (no singleton race)",
      allOk,
      `statuses=${[a, b, c].map((r) => r.status).join(",")}`
    );
  }

  // A second server on the SAME port must fail loudly and exit. If it
  // logged "bound" and carried on, the client would be sending its bearer
  // token to whichever process really owns the port.
  {
    const second = startServer(hermeticEnv({
      KASPA_ENABLE_HTTP: "1", KASPA_MCP_TOKEN: TOKEN, PORT: String(PORT),
    }));
    let err2 = "";
    second.stderr.on("data", (b) => { err2 += b.toString(); });
    const code = await Promise.race([
      new Promise((resolve) => second.on("exit", (c) => resolve(c))),
      sleep(6000).then(() => "still running"),
    ]);
    if (code === "still running") second.kill("SIGKILL");
    check(
      "port already in use → server exits non-zero and never claims to be bound",
      code === 1 && /Could not bind 127\.0\.0\.1:\d+/.test(err2) && !/HTTP MCP server bound/.test(err2),
      `exit=${code} stderr=${err2.split("\n").filter((l) => /bind|bound/i.test(l)).join(" | ").slice(0, 140)}`,
    );
  }
} finally {
  server.kill("SIGTERM");
  await sleep(200);
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  console.error("server stderr:\n" + stderr);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
