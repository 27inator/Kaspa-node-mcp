/**
 * Phase 3a smoke test: tool registration gating.
 *
 * Verifies, via the wire protocol's tools/list, that:
 *   1. With no flags: send/save/generate are NOT advertised.
 *   2. With KASPA_ENABLE_SIGNING=1 only: send IS advertised; save/generate
 *      are still NOT.
 *   3. With KASPA_ENABLE_WALLET_SETUP=1 only: save+generate ARE advertised;
 *      send is still NOT.
 *   4. With both flags: all three are advertised.
 *   5. A gated tool that is not advertised cannot be called by name either.
 *   6. Only "1" and "true" turn a gate on; "0", "false", "yes", "TRUE", an
 *      empty value and a padded value all leave it off.
 *
 * "send" above means BOTH signing tools: kaspa_send_transaction (preview)
 * and kaspa_confirm_send_transaction (the one that signs and broadcasts).
 *
 * Read-only tools (kaspa_get_info, kaspa_get_balance, kaspa_estimate_fee,
 * kaspa_get_my_address, etc.) are present in every configuration.
 */

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { hermeticEnv, startServer } from "./hermetic-env.mjs";

const TOKEN = "g".repeat(40);

const SETUP_TOOLS = ["kaspa_save_wallet", "kaspa_generate_mnemonic"];
const SIGNING_TOOLS = ["kaspa_send_transaction", "kaspa_confirm_send_transaction"];
const ALWAYS_TOOLS = [
  "kaspa_get_info",
  "kaspa_get_my_address",
  "kaspa_estimate_fee",
];

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

let nextPort = 4150;
async function listToolsWith(extraEnv, callByName = []) {
  const port = nextPort++;
  // Temp HOME and no inherited KASPA_* variables: with signing or setup
  // switched on, the server would otherwise try to unlock the developer's
  // real wallet file. startServer keeps it from prompting on their terminal.
  const env = hermeticEnv({
    KASPA_ENABLE_HTTP: "1",
    KASPA_MCP_TOKEN: TOKEN,
    PORT: String(port),
    ...extraEnv,
  });

  const proc = startServer(env);
  let stderr = "";
  proc.stderr.on("data", (b) => (stderr += b.toString()));

  const base = `http://127.0.0.1:${port}`;
  // This child, not whatever else might hold the port: a leftover server
  // could answer with a different set of gates switched on.
  await proc.listening;

  await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: {
        protocolVersion: "2024-11-05", capabilities: {},
        clientInfo: { name: "phase3a-smoke", version: "0.0.1" },
      },
    }),
  });
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  const body = await r.text();

  // Not being listed is one thing; not being callable is what matters.
  const calls = {};
  let id = 10;
  for (const name of callByName) {
    const cr = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: id++, method: "tools/call",
        params: {
          name,
          arguments: name === "kaspa_confirm_send_transaction" ? { confirm_token: "0".repeat(32) }
            : name === "kaspa_send_transaction" ? { to: "kaspatest:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9ssxd5s7gn", amount: "1" }
            : {},
        },
      }),
    });
    calls[name] = await cr.text();
  }

  proc.kill("SIGTERM");
  await sleep(250);

  let toolNames = [];
  let parsedOk = false;
  try {
    toolNames = (JSON.parse(body).result?.tools ?? []).map((t) => t.name);
    parsedOk = Array.isArray(JSON.parse(body).result?.tools);
  } catch { /* */ }
  return { toolNames, stderr, calls, parsedOk };
}

/** True when the reply says the tool does not exist — and nothing ran. */
function refusedAsUnknown(reply) {
  return (
    typeof reply === "string" &&
    /not found/i.test(reply) &&
    // any of these would mean a handler actually executed
    !/confirm_token unknown|preview_pending_confirmation|No active wallet|password|rate limit|saved/i.test(reply)
  );
}

function assertSet(label, names, mustHave, mustLack) {
  const missing = mustHave.filter((n) => !names.includes(n));
  const leaked = mustLack.filter((n) => names.includes(n));
  const ok = missing.length === 0 && leaked.length === 0;
  check(label, ok, `missing=${missing.join(",")||"-"} leaked=${leaked.join(",")||"-"} total=${names.length}`);
}

// 1. No flags → no signing/setup tools, listed or callable
{
  const gated = [...SIGNING_TOOLS, ...SETUP_TOOLS];
  const { toolNames, calls, parsedOk } = await listToolsWith({}, gated);
  check("no flags: tools/list answered", parsedOk && toolNames.length > 0, `total=${toolNames.length}`);
  assertSet("no flags: only read-only tools", toolNames, ALWAYS_TOOLS, gated);
  const stillCallable = gated.filter((n) => !refusedAsUnknown(calls[n]));
  check(
    "no flags: gated tools cannot be called by name either",
    stillCallable.length === 0,
    stillCallable.length ? `callable: ${stillCallable.join(",")} → ${String(calls[stillCallable[0]]).slice(0, 120)}` : `${gated.length} tools refused as unknown`,
  );
}

// 2. Signing only
{
  const { toolNames } = await listToolsWith({ KASPA_ENABLE_SIGNING: "1" });
  assertSet(
    "signing only: send + confirm advertised, setup gated out",
    toolNames,
    [...ALWAYS_TOOLS, ...SIGNING_TOOLS],
    SETUP_TOOLS,
  );
}

// 3. Setup only
{
  const { toolNames } = await listToolsWith({ KASPA_ENABLE_WALLET_SETUP: "1" });
  assertSet(
    "setup only: save+generate advertised, send gated out",
    toolNames,
    [...ALWAYS_TOOLS, ...SETUP_TOOLS],
    SIGNING_TOOLS,
  );
}

// 4. Both flags
{
  const { toolNames } = await listToolsWith({
    KASPA_ENABLE_SIGNING: "1",
    KASPA_ENABLE_WALLET_SETUP: "1",
  });
  assertSet(
    "both flags: send + save + generate all advertised",
    toolNames,
    [...ALWAYS_TOOLS, ...SIGNING_TOOLS, ...SETUP_TOOLS],
    [],
  );
}

// 5. Only "1" and "true" switch a gate on. Anything else leaves it off —
//    a typo must never be read as "enabled".
{
  for (const value of ["0", "false", "", " 1", "TRUE", "yes", "on"]) {
    const { toolNames, calls, parsedOk } = await listToolsWith(
      { KASPA_ENABLE_SIGNING: value, KASPA_ENABLE_WALLET_SETUP: value },
      ["kaspa_confirm_send_transaction", "kaspa_generate_mnemonic"],
    );
    const leaked = [...SIGNING_TOOLS, ...SETUP_TOOLS].filter((n) => toolNames.includes(n));
    check(
      `gate value ${JSON.stringify(value)} leaves signing and setup off`,
      parsedOk && leaked.length === 0 &&
        refusedAsUnknown(calls.kaspa_confirm_send_transaction) &&
        refusedAsUnknown(calls.kaspa_generate_mnemonic),
      leaked.length ? `leaked=${leaked.join(",")}` : `total=${toolNames.length}`,
    );
  }
  const { toolNames } = await listToolsWith({ KASPA_ENABLE_SIGNING: "true" });
  check('gate value "true" switches signing on',
    SIGNING_TOOLS.every((n) => toolNames.includes(n)), `total=${toolNames.length}`);
}

// A stdio server must not outlive its client. The client is the other end
// of stdin; when that closes nobody can reach the server, and with signing
// on it would sit there with an unlocked wallet in memory.
{
  const startStdio = (extra) => {
    const proc = spawn("node", ["dist/index.js"], {
      env: hermeticEnv(extra), stdio: ["pipe", "ignore", "pipe"], detached: true,
    });
    let err = "";
    proc.stderr.on("data", (b) => (err += b.toString()));
    const exited = new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));
    return { proc, exited, err: () => err };
  };
  const within = (p, ms) => Promise.race([p, sleep(ms).then(() => "still running")]);

  const s = startStdio({ KASPA_ENABLE_SIGNING: "1" });
  await sleep(700);                              // up and waiting for a client
  const aliveBefore = s.proc.exitCode === null;
  s.proc.stdin.end();                            // the client goes away
  const out = await within(s.exited, 4000);
  if (out === "still running") s.proc.kill("SIGKILL");
  check("stdio server exits when its client closes the connection",
    aliveBefore && out !== "still running" && out.code === 0, `alive before=${aliveBefore} then ${JSON.stringify(out)}`);

  // Control: with the client still there, it stays up.
  const c = startStdio({});
  const stays = await within(c.exited, 1500);
  c.proc.kill("SIGKILL");
  check("stdio server stays up while its client is connected", stays === "still running", JSON.stringify(stays));
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
