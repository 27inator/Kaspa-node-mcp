/**
 * Phase 2 smoke test: startup wallet unlock.
 *
 * Verifies:
 *   1. tty.ts async prompts honor a timeout without blocking the event loop.
 *   2. With KASPA_ENABLE_SIGNING unset, no unlock happens (read-only mode).
 *   3. With KASPA_ENABLE_SIGNING=1 + KASPA_WALLET_PASSWORD env, the wallet
 *      unlocks at startup AFTER the MCP transport is up (server keeps
 *      responding to /health while unlock runs).
 *   4. KASPA_WALLET_PASSWORD with the wrong password leaves the wallet locked
 *      but does not crash the server.
 *   5. kaspa_load_wallet is no longer registered as a tool.
 */

import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { hermeticEnv, startServer } from "./hermetic-env.mjs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const PORT = 4140;
const TOKEN = "z".repeat(40);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

// ──────────────────────────────────────────────────────────────────────
// Test 1: async TTY timeout / event loop responsiveness
// ──────────────────────────────────────────────────────────────────────
{
  const { promptPassword, isTtyAvailable } = await import("./dist/services/tty.js");
  if (!isTtyAvailable()) {
    // Reported as a skip, not counted as a pass: nothing was tested.
    console.log("- skipped: tty.ts async timeout (no /dev/tty in this environment)");
  } else {
    let evLoopTickedDuringPrompt = false;
    const tickInterval = setInterval(() => { evLoopTickedDuringPrompt = true; }, 100);
    let err;
    const start = Date.now();
    try {
      await promptPassword("(test) timeout: ", { timeoutMs: 600 });
    } catch (e) { err = e; }
    clearInterval(tickInterval);
    const elapsed = Date.now() - start;
    const ok =
      err && /timed out/i.test(err.message) &&
      elapsed >= 500 && elapsed < 3000 &&
      evLoopTickedDuringPrompt;
    check(
      "tty.ts: async timeout fires + event loop stays responsive",
      !!ok,
      `elapsed=${elapsed}ms tick=${evLoopTickedDuringPrompt} err=${err && err.message}`
    );
  }
}

// ──────────────────────────────────────────────────────────────────────
// Set up a temp wallet file we can target. Save with a known password.
// ──────────────────────────────────────────────────────────────────────
const TMP_HOME = mkdtempSync(join(tmpdir(), "kaspa-mcp-test-"));
const KNOWN_PASSWORD = "correct-horse-battery-staple";
const KNOWN_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

// Write the encrypted wallet under TMP_HOME/.kaspa-mcp/wallet.enc.
{
  const env = hermeticEnv({ HOME: TMP_HOME });
  const result = spawn("node", [
    "--input-type=module",
    "-e",
    `
    process.env.HOME = ${JSON.stringify(TMP_HOME)};
    const { saveEncryptedWallet } = await import("./dist/services/wallet-store.js");
    saveEncryptedWallet(
      ${JSON.stringify(KNOWN_MNEMONIC)},
      ${JSON.stringify(KNOWN_PASSWORD)},
      "testnet-12",
      0
    );
    `,
  ], { env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve) => result.on("close", resolve));
  const walletPath = join(TMP_HOME, ".kaspa-mcp", "wallet.enc");
  if (!existsSync(walletPath)) {
    throw new Error(`failed to create test wallet at ${walletPath}`);
  }
}

/** A fresh temp HOME holding a wallet file labelled with `network`. */
function makeWalletHome(network) {
  const home = mkdtempSync(join(tmpdir(), "kaspa-mcp-test-"));
  const r = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    const { saveEncryptedWallet } = await import("./dist/services/wallet-store.js");
    saveEncryptedWallet(${JSON.stringify(KNOWN_MNEMONIC)}, ${JSON.stringify(KNOWN_PASSWORD)}, ${JSON.stringify(network)}, 0);
    `,
  ], { env: hermeticEnv({ HOME: home }), encoding: "utf8" });
  if (r.status !== 0 || !existsSync(join(home, ".kaspa-mcp", "wallet.enc"))) {
    throw new Error(`failed to create a ${network} test wallet: ${r.stderr}`);
  }
  return home;
}

// ──────────────────────────────────────────────────────────────────────
// Helper: spawn a server with the temp HOME and wait for it to bind.
// ──────────────────────────────────────────────────────────────────────
async function spawnServer(extraEnv, home = TMP_HOME) {
  // hermeticEnv drops every inherited KASPA_* variable (so the wallet must
  // come from the encrypted file, and a KASPA_NETWORK in the developer's
  // shell cannot change which network it lands on).
  const env = hermeticEnv({
    HOME: home,
    KASPA_ENABLE_HTTP: "1",
    KASPA_MCP_TOKEN: TOKEN,
    PORT: String(PORT),
    // Bound the TTY prompt so a developer running this from a real terminal
    // doesn't wait 60s after a wrong-password test before the prompt times
    // out. CI sandboxes have no /dev/tty so this is a no-op there.
    KASPA_WALLET_UNLOCK_TIMEOUT_MS: "300",
    ...extraEnv,
  });

  const proc = startServer(env);
  let stderr = "";
  proc.stderr.on("data", (b) => (stderr += b.toString()));

  try {
    await proc.listening; // this child, not a leftover server on the port
  } catch (e) {
    proc.kill("SIGTERM");
    throw new Error(`server did not bind: ${e.message}`);
  }
  return { proc, stderrRef: () => stderr };
}

async function callToolsList(proc_unused, stderrRef_unused) {
  await fetch(`${BASE}/mcp`, {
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
        clientInfo: { name: "phase2-smoke", version: "0.0.1" },
      },
    }),
  });
  const r = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "tools/list", params: {},
    }),
  });
  return r.text();
}

try {
  // ────────────────────────────────────────────────────────────────────
  // Test 2: read-only server (no signing flag) does NOT prompt or unlock.
  //         /health responds immediately, no "Wallet unlocked" log line.
  // ────────────────────────────────────────────────────────────────────
  {
    const { proc, stderrRef } = await spawnServer({});
    await sleep(500); // give the (non-)unlock task a chance
    proc.kill("SIGTERM");
    await sleep(200);
    const log = stderrRef();
    const ok =
      !log.includes("Wallet unlocked via") &&
      !log.includes("Prompting for wallet password");
    check("read-only mode: no unlock attempted", ok, log.split("\n").slice(0, 3).join(" | "));
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 3: signing enabled + correct env password → unlock succeeds AFTER
  //         transport is up. /health stays responsive throughout. Env is
  //         tried FIRST (before any TTY prompt), so even on a TTY-available
  //         host the unlock log appears within ~1s.
  // ────────────────────────────────────────────────────────────────────
  {
    const t0 = Date.now();
    const { proc, stderrRef } = await spawnServer({
      KASPA_ENABLE_SIGNING: "1",
      KASPA_WALLET_PASSWORD: KNOWN_PASSWORD,
    });
    // /health was reachable at this point (spawnServer waited on it).
    // Wait briefly for the unlock task to complete.
    await sleep(800);
    // Confirm /health still responds (server didn't deadlock during unlock).
    const r = await fetch(`${BASE}/health`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    proc.kill("SIGTERM");
    await sleep(200);
    const elapsed = Date.now() - t0;
    const log = stderrRef();
    // Env-first: the env-trial log appears BEFORE any TTY prompt log. A
    // TTY-prompt line followed by env would indicate we regressed back to
    // TTY-first. Within the elapsed bound, that ordering is enforced.
    const idxEnv = log.indexOf("Trying KASPA_WALLET_PASSWORD env");
    const idxTty = log.indexOf("Prompting for wallet password");
    const ok =
      log.includes("Wallet unlocked via KASPA_WALLET_PASSWORD env") &&
      (r.status === 200 || r.status === 503) &&
      idxEnv >= 0 &&
      (idxTty < 0 || idxEnv < idxTty);
    check(
      "signing+env: env-first, unlocked, /health responsive",
      ok,
      `health=${r.status} elapsed=${elapsed}ms idxEnv=${idxEnv} idxTty=${idxTty}`
    );
    check(
      "no KASPA_NETWORK: the wallet takes the network recorded in the file",
      /Wallet unlocked via KASPA_WALLET_PASSWORD env: kaspatest:\S+ \(testnet-12\)/.test(log) &&
        !log.includes("because KASPA_NETWORK is set"),
      (log.split("\n").find((l) => l.includes("Wallet unlocked")) ?? "no unlock line").slice(0, 120),
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // KASPA_NETWORK overrides the network recorded in the file. The keys are
  // the same on every network; the file only remembers where the wallet was
  // created. (Before this, a file made for testnet-12 could never send
  // through a testnet-10 node, whatever KASPA_NETWORK said.)
  // ────────────────────────────────────────────────────────────────────
  const unlockLog = async (extraEnv, home) => {
    const { proc, stderrRef } = await spawnServer(
      { KASPA_ENABLE_SIGNING: "1", KASPA_WALLET_PASSWORD: KNOWN_PASSWORD, ...extraEnv },
      home,
    );
    await sleep(800);
    proc.kill("SIGTERM");
    await sleep(250);
    return stderrRef();
  };
  const line = (log, needle) => (log.split("\n").find((l) => l.includes(needle)) ?? `no line with "${needle}"`).slice(0, 150);

  {
    const log = await unlockLog({ KASPA_NETWORK: "testnet-10" });
    check(
      "KASPA_NETWORK=testnet-10 overrides a file made for testnet-12",
      log.includes('Wallet file was created for "testnet-12"; using "testnet-10" because KASPA_NETWORK is set') &&
        /Wallet unlocked via KASPA_WALLET_PASSWORD env: kaspatest:\S+ \(testnet-10\)/.test(log),
      line(log, "Wallet unlocked"),
    );
  }
  {
    // Explicit mainnet is the one way onto mainnet, for a file wallet too.
    const log = await unlockLog({ KASPA_NETWORK: "mainnet" });
    check(
      "KASPA_NETWORK=mainnet puts a file wallet on mainnet (explicit opt-in)",
      /Wallet unlocked via KASPA_WALLET_PASSWORD env: kaspa:\S+ \(mainnet\)/.test(log),
      line(log, "Wallet unlocked"),
    );
  }
  {
    // A file that says mainnet is not enough on its own.
    const home = makeWalletHome("mainnet");
    try {
      const refused = await unlockLog({}, home);
      check(
        "a file labelled mainnet is NOT activated without KASPA_NETWORK=mainnet",
        refused.includes("Wallet file decrypted but was NOT activated") &&
          refused.includes("KASPA_NETWORK=mainnet") &&
          !refused.includes("Wallet unlocked"),
        line(refused, "NOT activated"),
      );
      const moved = await unlockLog({ KASPA_NETWORK: "testnet-10" }, home);
      check(
        "the same file with KASPA_NETWORK=testnet-10 becomes a testnet-10 wallet",
        /Wallet unlocked via KASPA_WALLET_PASSWORD env: kaspatest:\S+ \(testnet-10\)/.test(moved),
        line(moved, "Wallet unlocked"),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  {
    // The network field sits outside the encrypted part of the file, so it
    // can be edited by hand. Nonsense there must not produce an active wallet.
    const home = makeWalletHome("testnet-12");
    try {
      const path = join(home, ".kaspa-mcp", "wallet.enc");
      for (const [label, edit] of [
        ["an unknown network", (d) => { d.network = "bogusnet"; }],
        ["a negative account index", (d) => { d.accountIndex = -1; }],
        ["a non-integer account index", (d) => { d.accountIndex = "0; drop"; }],
      ]) {
        const original = readFileSync(path, "utf8");
        const data = JSON.parse(original);
        edit(data);
        writeFileSync(path, JSON.stringify(data));
        const log = await unlockLog({}, home);
        writeFileSync(path, original);
        check(
          `a file with ${label} is NOT activated`,
          log.includes("Wallet file decrypted but was NOT activated") && !log.includes("Wallet unlocked"),
          line(log, "NOT activated"),
        );
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 4: signing enabled + WRONG env password → wallet stays locked,
  //         server does not crash. /health still responds.
  // ────────────────────────────────────────────────────────────────────
  {
    const { proc, stderrRef } = await spawnServer({
      KASPA_ENABLE_SIGNING: "1",
      KASPA_WALLET_PASSWORD: "obviously-wrong",
    });
    await sleep(800);
    const r = await fetch(`${BASE}/health`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    proc.kill("SIGTERM");
    await sleep(200);
    const log = stderrRef();
    const ok =
      log.includes("did not decrypt") &&
      log.includes("Wallet remains locked") &&
      (r.status === 200 || r.status === 503);
    check(
      "signing+wrong password: wallet locked, server alive",
      ok,
      `health=${r.status} log_has_remains_locked=${log.includes("Wallet remains locked")}`
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 5: kaspa_load_wallet is no longer in tools/list.
  // ────────────────────────────────────────────────────────────────────
  {
    // Use a different port — previous tests' kills may not have released
    // PORT in time for a fresh listen() to succeed cleanly.
    const localBase = `http://127.0.0.1:${PORT + 1}`;
    const env = hermeticEnv({
      HOME: TMP_HOME,
      KASPA_ENABLE_HTTP: "1",
      KASPA_MCP_TOKEN: TOKEN,
      PORT: String(PORT + 1),
    });
    const proc = startServer(env);
    let stderr = "";
    proc.stderr.on("data", (b) => (stderr += b.toString()));

    await proc.listening;

    await fetch(`${localBase}/mcp`, {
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
          clientInfo: { name: "phase2-smoke", version: "0.0.1" },
        },
      }),
    });
    const r = await fetch(`${localBase}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const body = await r.text();
    proc.kill("SIGTERM");
    await sleep(300);

    // Match the literal "name":"kaspa_load_wallet" registration, not the
    // bare string — descriptions/error hints may still mention old tool
    // names harmlessly.
    let toolNames = [];
    try {
      const parsed = JSON.parse(body);
      toolNames = (parsed.result?.tools ?? []).map((t) => t.name);
    } catch { /* fall through with empty list */ }
    const hasLoadWallet = toolNames.includes("kaspa_load_wallet");
    const hasGetMyAddress = toolNames.includes("kaspa_get_my_address");
    const ok = !hasLoadWallet && hasGetMyAddress;
    check(
      "kaspa_load_wallet removed from tools/list",
      ok,
      `tools=${toolNames.length} hasGetMyAddress=${hasGetMyAddress} hasLoadWallet=${hasLoadWallet}`
    );
  }
} finally {
  rmSync(TMP_HOME, { recursive: true, force: true });
}

// At shutdown the server stops waiting prompts and starts no new ones
// (stopActivePrompts). The second half needs no terminal. It runs in a
// child process because the switch cannot be turned back.
{
  const { spawnSync } = await import("node:child_process");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const tty = await import("./dist/services/tty.js");
    tty.stopActivePrompts();
    const out = [];
    for (const ask of [() => tty.promptPassword("pw: ", { timeoutMs: 500 }), () => tty.promptLine("line: ", { timeoutMs: 500 })]) {
      try { await ask(); out.push("answered"); } catch (e) { out.push(e.constructor.name); }
    }
    console.log(JSON.stringify(out));
  `], { env: hermeticEnv(), encoding: "utf8", timeout: 15_000 });
  let out = [];
  try { out = JSON.parse(child.stdout.trim().split("\n").pop()); } catch { /* reported below */ }
  check("tty.ts: once shutdown has begun, no new prompt is started",
    child.status === 0 && out.length === 2 && out.every((n) => n === "PromptAbortedError"),
    `exit=${child.status} ${out.join(",")}`);
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
