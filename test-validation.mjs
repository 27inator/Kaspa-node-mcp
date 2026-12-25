/**
 * Phase 4 smoke test: tool input validation.
 *
 * Spawns the MCP server over HTTP (with a known token) and exercises the
 * validation surface that Phase 4 introduced:
 *   - Bad address shape on kaspa_get_balance → tool error
 *   - Bad checksum (well-shaped but invalid CashAddr) → tool error
 *   - Bad block hash length → tool error
 *   - Oversized payload on kaspa_send_transaction → tool error
 *
 * Uses a guaranteed-fail KASPA_ENDPOINT so we don't depend on a live node;
 * validation runs before any RPC is attempted.
 */

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { hermeticEnv, startServer } from "./hermetic-env.mjs";

const PORT = 4138;
const TOKEN = "y".repeat(40);
const BASE = `http://127.0.0.1:${PORT}`;

const env = hermeticEnv({
  KASPA_ENABLE_HTTP: "1",
  KASPA_MCP_TOKEN: TOKEN,
  PORT: String(PORT),
  // Phase 3a gates kaspa_send_transaction behind KASPA_ENABLE_SIGNING=1.
  // This test verifies the tool's Zod input validation, so signing must be
  // enabled — otherwise the tool isn't registered and we test "tool not
  // found" instead of the validation we care about.
  KASPA_ENABLE_SIGNING: "1",
  // A wallet (the public test vector) so the send checks reach the rule
  // under test instead of stopping at "no active wallet".
  KASPA_MNEMONIC:
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  KASPA_NETWORK: "testnet-12",
});

const server = startServer(env);
let stderr = "";
server.stderr.on("data", (b) => { stderr += b.toString(); });

async function waitForListener() {
  // Ready means THIS child said it is listening. A reply on the port is not
  // enough: a server left over from an earlier run would reply as well.
  await server.listening;
}

async function callTool(name, args) {
  // initialize → tools/call
  const init = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "phase4-smoke", version: "0.0.1" },
      },
    }),
  });
  if (init.status !== 200) throw new Error(`initialize failed: ${init.status}`);

  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await r.text();
  // Unwrap the reply: a JSON-RPC error, or a tool result whose text is
  // itself JSON. Assertions below look at these fields, never at substrings
  // of the raw (string-escaped) HTTP body.
  let rpc = null;
  try { rpc = JSON.parse(body); } catch { /* leave null */ }
  const text = rpc?.result?.content?.[0]?.text ?? "";
  let data = null;
  try { data = JSON.parse(text); } catch { /* plain-text tool error */ }
  return {
    status: r.status,
    body,
    answered: rpc !== null,
    rpcError: rpc?.error?.message ?? null,
    isError: rpc?.result?.isError === true,
    text,
    data,
    /** the message of whichever kind of refusal this was */
    refusal: rpc?.error?.message ?? (rpc?.result?.isError === true ? (data?.error ?? text) : null),
  };
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

try {
  await waitForListener();

  // 1. Bad address shape — fails Zod schema (must reject before reaching node)
  {
    const r = await callTool("kaspa_get_balance", { address: "not-a-kaspa-address" });
    // Refused by the input schema, naming the tool and the field.
    const ok = r.isError &&
      /Input validation error/.test(r.refusal) &&
      /kaspa_get_balance/.test(r.refusal) &&
      /address/.test(r.refusal) &&
      r.data?.balance === undefined;
    check("bad address shape rejected by the input schema", ok, `refusal=${String(r.refusal).slice(0, 120)}`);
  }

  // 2. Well-shaped but bad checksum (right prefix + valid charset, wrong checksum)
  //    All q's pass charset/length checks but fail kaspa.Address checksum.
  {
    const r = await callTool("kaspa_get_balance", {
      address: "kaspatest:" + "q".repeat(60),
    });
    // Passes the schema (shape is fine) and is refused by the checksum
    // check in the handler, with the exact message address-validator throws.
    const ok = r.isError &&
      r.refusal === "invalid Kaspa address: bad checksum or malformed address" &&
      r.data?.balance === undefined;
    check("bad checksum rejected by the address validator", ok, `refusal=${String(r.refusal).slice(0, 120)}`);
  }

  // 3. Bad block hash length
  {
    const r = await callTool("kaspa_get_block", { hash: "deadbeef" });
    const ok = r.isError &&
      /Input validation error/.test(r.refusal) &&
      /kaspa_get_block/.test(r.refusal) &&
      /"minimum": 64/.test(r.refusal) &&
      r.data?.block === undefined;
    check("short block hash rejected by the input schema", ok, `refusal=${String(r.refusal).slice(0, 120)}`);
  }

  // 4. Oversized payload on send tool
  {
    const huge = "ab".repeat(11_000); // 22000 hex chars > 20000 cap
    const r = await callTool("kaspa_send_transaction", {
      to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
      amount: "1.0",
      payload: huge,
    });
    const ok = r.isError &&
      /Input validation error/.test(r.refusal) &&
      /kaspa_send_transaction/.test(r.refusal) &&
      /"maximum": 20000/.test(r.refusal) &&
      r.data?.confirm_token === undefined;
    check("oversized payload rejected by the input schema, no token issued", ok, `refusal=${String(r.refusal).slice(0, 120)}`);
  }

  // 5. Sompi over the per-tx cap. Default cap is 1000 KAS =
  //    100_000_000_000 sompi; 9999 KAS exceeds it. A wallet is configured,
  //    so the refusal must be the cap itself — and it must come before any
  //    preview exists, i.e. with no confirm_token in the reply.
  {
    const r = await callTool("kaspa_send_transaction", {
      to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
      amount: "9999",
    });
    const ok = r.isError &&
      /exceeds KASPA_MAX_SOMPI_PER_TX cap 100000000000 sompi/.test(r.refusal) &&
      r.data?.confirm_token === undefined &&
      r.data?.status === undefined;
    check("9999 KAS send refused by the spend cap, no token issued", ok, `refusal=${String(r.refusal).slice(0, 120)}`);
  }

  // 6. The same send just under the cap is NOT refused by the cap. It stops
  //    at the next check instead (this recipient has a bad checksum, which
  //    is checked after the amounts and still before any node is contacted).
  //    This pins that check 5 fires because of the amount.
  {
    const r = await callTool("kaspa_send_transaction", {
      to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
      amount: "999",
    });
    const ok = r.isError &&
      !/KASPA_MAX_SOMPI_PER_TX/.test(String(r.refusal)) &&
      /^recipient invalid Kaspa address: bad checksum or malformed address/.test(String(r.refusal)) &&
      r.data?.confirm_token === undefined;
    check("999 KAS send is not refused by the cap (stops at the recipient check)", ok, `refusal=${String(r.refusal).slice(0, 120)}`);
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
