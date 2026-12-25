/**
 * Manual live end-to-end check: real MCP server, real node, real broadcast.
 *
 * NOT part of `npm test`. It spends real coins on whatever network the node
 * is on, so it only runs when you pass --approve, and it refuses mainnet.
 *
 * What it does, all through the MCP protocol against `dist/index.js`:
 *   1. tools/list            — signing tools are advertised
 *   2. kaspa_get_server_info — which network the node is on
 *   3. kaspa_get_my_address  — the wallet followed that network
 *   4. kaspa_send_transaction         — preview + confirm_token
 *   5. kaspa_confirm_send_transaction — approval arrives by MCP elicitation;
 *      this script plays the human-facing client and accepts only if the
 *      digest in the prompt matches the digest of the preview it requested
 *   6. polls the recipient's balance until the amount arrives
 *
 * Wallet source, either:
 *   - KASPA_MNEMONIC in the environment (recipient defaults to BIP44
 *     account 1 of the same mnemonic), or
 *   - the encrypted wallet file under $HOME/.kaspa-mcp, unlocked with
 *     KASPA_WALLET_PASSWORD (then --to is required)
 *
 * Usage:
 *
 *   npm run build
 *   KASPA_MNEMONIC="..." node tests/manual/live-send.mjs \
 *     --endpoint ws://127.0.0.1:17210 --amount 1 --approve
 *
 * Options:
 *   --endpoint <url>   wRPC Borsh URL, ws:// or wss:// (required)
 *   --network <id>     set KASPA_NETWORK for the server (default: unset, so
 *                      the server follows the node)
 *   --amount <KAS>     default 1
 *   --to <address>     default: account 1 of the same mnemonic
 *   --payload <hex>    attach this payload; the run then also checks that
 *                      the approval prompt ends with the transaction details
 *   --priority-fee <sompi>  add a priority fee (whole sompi)
 *   --approve          actually broadcast; without it the run stops after
 *                      the preview and declines the confirmation
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const endpoint = arg("endpoint");
const network = arg("network");
const amount = arg("amount", "1");
const payload = arg("payload");
const priorityFee = arg("priority-fee");
const approve = process.argv.includes("--approve");
let to = arg("to");

if (!endpoint) {
  console.error("--endpoint is required");
  process.exit(2);
}
const fromFile = !process.env.KASPA_MNEMONIC;
if (fromFile && !process.env.KASPA_WALLET_PASSWORD) {
  console.error("set KASPA_MNEMONIC, or KASPA_WALLET_PASSWORD to unlock the wallet file");
  process.exit(2);
}
if (fromFile && !to) {
  console.error("--to is required when sending from the wallet file");
  process.exit(2);
}
if (network === "mainnet") {
  console.error("refusing: this script never broadcasts on mainnet");
  process.exit(2);
}

const steps = [];
function step(name, ok, detail = "") {
  steps.push({ name, ok });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
  if (!ok) finish(1);
}

const env = {
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  KASPA_ENDPOINT: endpoint,
  KASPA_ENABLE_SIGNING: "1",
  ...(fromFile
    ? { KASPA_WALLET_PASSWORD: process.env.KASPA_WALLET_PASSWORD }
    : { KASPA_MNEMONIC: process.env.KASPA_MNEMONIC }),
  ...(network ? { KASPA_NETWORK: network } : {}),
  // Passed through when set, to try a send large enough to need several
  // chained transactions (the default cap is 1000 KAS).
  ...(process.env.KASPA_MAX_SOMPI_PER_TX ? { KASPA_MAX_SOMPI_PER_TX: process.env.KASPA_MAX_SOMPI_PER_TX } : {}),
};

const transport = new StdioClientTransport({
  command: "node",
  args: [join(ROOT, "dist", "index.js")],
  env,
  stderr: "pipe",
});
const serverLog = [];
transport.stderr?.on("data", (d) => serverLog.push(String(d)));

const client = new Client(
  { name: "live-send-check", version: "1.0.0" },
  { capabilities: { elicitation: {} } },
);

let expectedDigest = null;
let elicitationSeen = false;
let approvalMessage = "";
client.setRequestHandler(ElicitRequestSchema, async (req) => {
  elicitationSeen = true;
  const message = req.params.message ?? "";
  approvalMessage = message;
  // A long payload is cut in the middle for this printout only.
  const shown = message.split("\n");
  const printed = shown.length > 40 ? [...shown.slice(0, 18), `   … ${shown.length - 36} lines …`, ...shown.slice(-18)] : shown;
  console.log("\n── approval prompt from server ──\n" + printed.join("\n") + "\n─────────────────────────────────\n");
  const digestMatches = expectedDigest !== null && message.includes(`digest: ${expectedDigest}`);
  if (approve && digestMatches) {
    return { action: "accept", content: { confirmed: true } };
  }
  return { action: "decline" };
});

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = res.content?.[0]?.text ?? "";
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { isError: res.isError === true, data, text };
}

function finish(code) {
  client.close().catch(() => {});
  if (code !== 0) {
    console.error("\n── server stderr (tail) ──\n" + serverLog.join("").split("\n").slice(-15).join("\n"));
  }
  const failed = steps.filter((s) => !s.ok).length;
  console.log(failed ? `\n${failed}/${steps.length} steps failed` : `\nall ${steps.length} steps passed`);
  process.exit(code);
}

await client.connect(transport);

// 1. Signing tools advertised.
{
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  step(
    "signing tools advertised",
    names.includes("kaspa_send_transaction") && names.includes("kaspa_confirm_send_transaction"),
  );
}

// 2. Node network.
const info = await call("kaspa_get_server_info");
step("node reachable", !info.isError && typeof info.data.networkId === "string",
  info.isError ? info.text : `${info.data.networkId}, server ${info.data.serverVersion}, synced=${info.data.isSynced}`);
const nodeNetwork = info.data.networkId;
if (nodeNetwork === "mainnet") {
  console.error("refusing: node is on mainnet");
  finish(2);
}

// 3. Wallet followed the node (or the explicit --network).
let me;
for (let i = 0; i < 20; i++) {
  me = await call("kaspa_get_my_address");
  if (!me.isError) break;
  await new Promise((r) => setTimeout(r, 500)); // file unlock runs just after startup
}
step("wallet active on the node's network",
  !me.isError && me.data.network === (network ?? nodeNetwork),
  me.isError ? me.text : `${me.data.network} ${me.data.address}`);
const sender = me.data.address;

if (!to) {
  const { KaspaWallet } = await import(join(ROOT, "dist", "services", "wallet.js"));
  to = KaspaWallet.fromMnemonic(process.env.KASPA_MNEMONIC, me.data.network, 1).getAddress();
}

const balBefore = await call("kaspa_get_balance", { address: sender });
step("sender has funds", !balBefore.isError && Number(balBefore.data.balance) > 0,
  balBefore.isError ? balBefore.text : `${balBefore.data.balanceKas} KAS`);
const toBefore = await call("kaspa_get_balance", { address: to });
const toBeforeSompi = BigInt(toBefore.data.balance ?? 0);

// 4. Preview.
const preview = await call("kaspa_send_transaction", {
  to, amount,
  ...(payload ? { payload } : {}),
  ...(priorityFee ? { priorityFee: Number(priorityFee) } : {}),
});
step("preview built", !preview.isError && typeof preview.data.confirm_token === "string",
  preview.isError ? preview.text : `digest ${preview.data.digest}, fee ${preview.data.fee ?? preview.data.feeSompi ?? "?"}`);
expectedDigest = preview.data.digest;
const previewText = String(preview.data.preview ?? "");
if (!payload) console.log(previewText);
if (payload) {
  // The details must be the first and the last thing the approver reads,
  // with the whole payload in between and nothing after them.
  const lines = previewText.split("\n");
  const first = lines.indexOf("TRANSACTION TO APPROVE");
  const last = lines.findIndex((l) => l.startsWith("TRANSACTION TO APPROVE (the same details again"));
  const endOfPayload = lines.lastIndexOf("END OF PAYLOAD");
  const tail = lines.slice(last + 1);
  const hexShown = lines.filter((l) => /^    [0-9a-f]+$/.test(l)).join("").replace(/ /g, "");
  const textShown = lines.find((l) => l.startsWith("  text:   "));
  step("preview with a payload: details first and last, payload in between",
    first === 0 && last > endOfPayload && endOfPayload > 0 &&
      tail.some((l) => l.startsWith("to:      " + to)) && tail.some((l) => l.startsWith("amount:")) &&
      tail.some((l) => l.startsWith("fee:")) && /^payload: \d+ bytes, sha256 [0-9a-f]{64}$/.test(tail[tail.length - 1]) &&
      (textShown !== undefined || hexShown === payload.toLowerCase()),
    `${lines.length} lines; payload shown as ${textShown ? "text" : "hex"}; last line: ${tail[tail.length - 1]?.slice(0, 40)}…`);
}

// 5. Confirm (approval via elicitation).
const confirm = await call("kaspa_confirm_send_transaction", { confirm_token: preview.data.confirm_token });
step("server asked for approval by elicitation", elicitationSeen);
if (payload) {
  const msgLines = approvalMessage.split("\n").filter((l) => l !== "");
  const lastDetails = msgLines.map((l) => l.startsWith("TRANSACTION TO APPROVE (the same details again")).lastIndexOf(true);
  step("approval prompt: no payload line comes after the transaction details",
    lastDetails > 0 && !msgLines.slice(lastDetails).some((l) => /^    [0-9a-f]+$/.test(l) || l.startsWith("  text:")),
    `${msgLines.length} lines`);
}

if (!approve) {
  step("declined confirmation is refused", confirm.isError, confirm.text.replace(/\s+/g, " ").slice(0, 120));
  console.log("\n(no --approve: nothing was broadcast)");
  finish(0);
}

step("signed and broadcast", !confirm.isError && typeof confirm.data.txId === "string",
  confirm.isError ? confirm.text : `txId ${confirm.data.txId}, fee ${confirm.data.fee} KAS, via ${confirm.data.approvalMethod}`);

// A consumed token must not work twice.
const replay = await call("kaspa_confirm_send_transaction", { confirm_token: preview.data.confirm_token });
step("confirm token is single-use", replay.isError);

// 6. Wait for the recipient's balance to move.
{
  const wantSompi = BigInt(Math.round(Number(amount) * 1e8));
  let arrived = false;
  let last = toBeforeSompi;
  for (let i = 0; i < 60 && !arrived; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const b = await call("kaspa_get_balance", { address: to });
    if (!b.isError) {
      last = BigInt(b.data.balance);
      arrived = last - toBeforeSompi >= wantSompi;
    }
  }
  step("recipient balance increased by the amount sent", arrived,
    `${to}: ${toBeforeSompi} → ${last} sompi`);
}

finish(0);
