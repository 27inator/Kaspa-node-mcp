/**
 * Manual live check: generate a wallet on whatever network the node is on.
 *
 * NOT part of `npm test`. Needs a controlling terminal, because the server
 * shows the mnemonic on /dev/tty only. Run it from a real terminal, with a
 * scratch HOME so it cannot touch your real ~/.kaspa-mcp/wallet.enc:
 *
 *   npm run build
 *   HOME="$(mktemp -d)" KASPA_WALLET_PASSWORD="some-test-password" \
 *     node tests/manual/live-generate.mjs --endpoint ws://127.0.0.1:17210
 *
 * It calls kaspa_generate_mnemonic WITHOUT a network argument, as the very
 * FIRST tool call of the session, and checks that the new wallet landed on
 * the network the node reports, with the right address prefix, and that the
 * encrypted file was written. It then restarts the server in signing mode
 * and checks the file unlocks to the same address.
 *
 * "First call" matters: the node connection is lazy, so nothing has asked
 * the node for its network yet. An earlier version of this script asked the
 * node first, which hid a bug where a generate-first session wrote the
 * testnet-10 fallback into the wallet file whatever the node was on.
 *
 * Against a mainnet node without --network mainnet the expected outcome is
 * a refusal and NO wallet file; the script checks exactly that.
 *
 * Options:
 *   --endpoint <url>   wRPC Borsh URL, ws:// or wss:// (required)
 *   --network <id>     set KASPA_NETWORK for the server (needed for mainnet)
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const endpoint = arg("endpoint");
const network = arg("network");
if (!endpoint) { console.error("--endpoint is required"); process.exit(2); }
if (!process.env.KASPA_WALLET_PASSWORD) { console.error("KASPA_WALLET_PASSWORD must be set"); process.exit(2); }

const PREFIX = { mainnet: "kaspa", devnet: "kaspadev", simnet: "kaspasim" };
const steps = [];
function step(name, ok, detail = "") {
  steps.push({ name, ok });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) {
    console.log(`\n${steps.filter((s) => !s.ok).length}/${steps.length} steps failed`);
    // Kill the server we started rather than leave it behind (it would also
    // exit by itself once this process, its only client, is gone).
    try { current?.transport?.close(); } catch { /* exiting anyway */ }
    process.exit(1);
  }
}
let current; // the server session in use, for step() to close on failure

async function start(flag) {
  const transport = new StdioClientTransport({
    command: "node",
    args: [join(ROOT, "dist", "index.js")],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      KASPA_ENDPOINT: endpoint,
      KASPA_WALLET_PASSWORD: process.env.KASPA_WALLET_PASSWORD,
      [flag]: "1",
      ...(network ? { KASPA_NETWORK: network } : {}),
    },
    stderr: "ignore",
  });
  const client = new Client({ name: "live-generate-check", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  current = { transport };
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    const text = res.content?.[0]?.text ?? "";
    let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { isError: res.isError === true, data, text };
  };
  return { client, call };
}

// ── Setup mode: generate, before anything else has contacted the node ──
let s = await start("KASPA_ENABLE_WALLET_SETUP");
const walletFile = join(process.env.HOME ?? "", ".kaspa-mcp", "wallet.enc");
const gen = await s.call("kaspa_generate_mnemonic", {});

const info = await s.call("kaspa_get_server_info");
step("node reachable", !info.isError, info.isError ? info.text : `${info.data.networkId}, server ${info.data.serverVersion}`);
const nodeNetwork = info.data.networkId;

if (nodeNetwork === "mainnet" && !network) {
  // The one way onto mainnet is KASPA_NETWORK=mainnet. Without it a
  // generate call must be refused outright and leave nothing behind.
  step("mainnet node without --network mainnet: generation refused",
    gen.isError && /KASPA_NETWORK=mainnet/.test(gen.text), gen.text.replace(/\s+/g, " ").slice(0, 160));
  step("no wallet file was written", !existsSync(walletFile), walletFile);
  await s.client.close();
  console.log(`\nall ${steps.length} steps passed`);
  process.exit(0);
}

step("wallet generated as the first call of the session", !gen.isError && gen.data.status === "saved", gen.isError ? gen.text.replace(/\s+/g, " ").slice(0, 200) : gen.data.address);
step("wallet is on the node's network", gen.data.network === nodeNetwork, `${gen.data.network} (node: ${nodeNetwork})`);
const wantPrefix = PREFIX[nodeNetwork] ?? "kaspatest";
step("address prefix matches the network", String(gen.data.address).startsWith(wantPrefix + ":"), wantPrefix);
step("encrypted wallet file written", existsSync(gen.data.path), gen.data.path);
step("tool result does not contain the mnemonic", !/(\b[a-z]{3,8}\b\s+){11,}/.test(gen.text));
await s.client.close();

// ── Signing mode: the file unlocks to the same wallet ─────────────────
s = await start("KASPA_ENABLE_SIGNING");
let me;
for (let i = 0; i < 20; i++) {
  me = await s.call("kaspa_get_my_address");
  if (!me.isError) break;
  await new Promise((r) => setTimeout(r, 500)); // startup unlock runs after the transport is up
}
step("wallet file unlocks to the same address after restart",
  !me.isError && me.data.address === gen.data.address && me.data.network === nodeNetwork,
  me.isError ? me.text.replace(/\s+/g, " ").slice(0, 200) : `${me.data.network} ${me.data.address}`);
await s.client.close();

console.log(`\nall ${steps.length} steps passed`);
console.log(`ADDRESS=${gen.data.address}`);
process.exit(0);
