/**
 * Manual live check of the read-only tools: real MCP server, real node.
 *
 * NOT part of `npm test`. Read-only: no wallet, no keys, nothing is signed
 * or sent, so it is safe against any network including mainnet.
 *
 *   npm run build
 *   node tests/manual/live-read.mjs --endpoint wss://node.example/…
 *
 * Options:
 *   --endpoint <url>   wRPC Borsh URL, ws:// or wss:// (required)
 *   --address <addr>   address to query for balance/UTXOs (default: the
 *                      recipient of a recent transaction, so it has UTXOs)
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}
const endpoint = arg("endpoint");
let address = arg("address");
if (!endpoint) { console.error("--endpoint is required"); process.exit(2); }

// One checksum-valid address per network type, used to prove that an
// address from a different network than the node's is refused.
const OTHER_NETWORK_ADDRESS = {
  kaspa: "kaspatest:qq9a3uf93v7t8ky7hxqdeqx0pd8wvxt3llaq0mlkrxuf7nj7hx9qz5x6ps4lj",
  kaspatest: "kaspa:qqn5glm4uwgmhtdwerq0wnsqj6e9u7hmurq67xhznvx8nep4rx3ls5k3m7qd3",
  kaspadev: "kaspatest:qq9a3uf93v7t8ky7hxqdeqx0pd8wvxt3llaq0mlkrxuf7nj7hx9qz5x6ps4lj",
  kaspasim: "kaspatest:qq9a3uf93v7t8ky7hxqdeqx0pd8wvxt3llaq0mlkrxuf7nj7hx9qz5x6ps4lj",
};

const steps = [];
function step(name, ok, detail = "") {
  steps.push({ name, ok });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}
const oneLine = (s) => String(s).replace(/\s+/g, " ").slice(0, 160);
const kas = (sompi) => {
  const v = BigInt(sompi);
  return `${v / 100000000n}.${(v % 100000000n).toString().padStart(8, "0")}`;
};

const transport = new StdioClientTransport({
  command: "node",
  args: [join(ROOT, "dist", "index.js")],
  env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", KASPA_ENDPOINT: endpoint },
  stderr: "ignore",
});
const client = new Client({ name: "live-read-check", version: "1.0.0" }, { capabilities: {} });
await client.connect(transport);

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = res.content?.[0]?.text ?? "";
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { isError: res.isError === true, data, text };
}

// 1. Only the read-only tools are advertised without capability flags.
{
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  const gated = ["kaspa_send_transaction", "kaspa_confirm_send_transaction", "kaspa_generate_mnemonic", "kaspa_save_wallet"];
  step("read-only launch advertises no wallet/signing tools",
    names.length === 12 && !gated.some((g) => names.includes(g)), `${names.length} tools`);
}

// 2. Node health and identity.
const info = await call("kaspa_get_info");
step("kaspa_get_info", !info.isError && typeof info.data.isSynced === "boolean",
  info.isError ? oneLine(info.text) : `server ${info.data.serverVersion}, synced=${info.data.isSynced}, utxoIndex=${info.data.isUtxoIndexed}`);

const server = await call("kaspa_get_server_info");
step("kaspa_get_server_info", !server.isError && typeof server.data.networkId === "string",
  server.isError ? oneLine(server.text) : `${server.data.networkId}, DAA ${server.data.virtualDaaScore}`);
const network = server.data.networkId;

const dag = await call("kaspa_get_block_dag_info");
step("kaspa_get_block_dag_info", !dag.isError && dag.data.network === network && typeof dag.data.sink === "string",
  dag.isError ? oneLine(dag.text) : `${dag.data.blockCount} blocks, ${dag.data.tipHashes?.length} tips`);

// 3. Block fetch, then find a transaction in it and by backwards search.
const block = await call("kaspa_get_block", { hash: dag.data.sink, includeTransactions: false });
const txIds = block.data.block?.verboseData?.transactionIds ?? [];
step("kaspa_get_block (sink)", !block.isError && block.data.block?.header?.hash === dag.data.sink && txIds.length > 0,
  block.isError ? oneLine(block.text) : `${txIds.length} tx(s), DAA ${block.data.block.header.daaScore}`);

const searchTx = txIds[txIds.length - 1];
const search = await call("kaspa_search_blocks_for_transaction", { transactionId: searchTx, maxBlocks: 200 });
step("kaspa_search_blocks_for_transaction finds a just-mined tx", !search.isError && search.data.found === true,
  search.isError ? oneLine(search.text) : search.data.found ? `in block ${String(search.data.blockHash).slice(0, 16)}…` : oneLine(search.data.message));

const found = await call("kaspa_find_transaction_in_block", { blockHash: dag.data.sink, transactionId: searchTx });
step("kaspa_find_transaction_in_block (present)", !found.isError && found.data.found === true && found.data.transaction?.outputs?.length > 0,
  found.isError ? oneLine(found.text) : `${found.data.transaction?.inputs?.length} in / ${found.data.transaction?.outputs?.length} out`);

const absent = await call("kaspa_find_transaction_in_block", { blockHash: dag.data.sink, transactionId: "0".repeat(64) });
step("kaspa_find_transaction_in_block (absent)", !absent.isError && absent.data.found === false);

const kpm = await call("kaspa_verify_kpm_anchor", { blockHash: dag.data.sink, transactionId: searchTx });
step("kaspa_verify_kpm_anchor answers for a non-anchor tx", !kpm.isError && typeof kpm.data.verified === "boolean",
  `verified=${kpm.data.verified}${kpm.data.error ? " (" + kpm.data.error + ")" : ""}`);

// 4. Balance and UTXOs for an address that has some.
if (!address) {
  address = found.data.transaction?.outputs?.[0]?.verboseData?.scriptPublicKeyAddress;
}
const balance = await call("kaspa_get_balance", { address });
step("kaspa_get_balance", !balance.isError && balance.data.balance !== undefined,
  balance.isError ? oneLine(balance.text) : `${balance.data.balanceKas} KAS  ${address}`);

const utxos = await call("kaspa_get_utxos", { addresses: [address] });
// Some addresses own so many UTXOs that the node hangs up instead of
// answering. The server must say so clearly and keep working afterwards.
const tooLarge = utxos.isError && /too many UTXOs/.test(utxos.text);
if (tooLarge) {
  step("kaspa_get_utxos explains a UTXO set too large for the node", true, oneLine(utxos.text));
  const after = await call("kaspa_get_server_info");
  step("server keeps working after the node dropped the connection", !after.isError && after.data.networkId === network,
    after.isError ? oneLine(after.text) : "next call succeeded");
} else {
  const entries = utxos.data.entries ?? [];
  const e = entries[0];
  const shapeOk = !!e && typeof e.address === "string" && e.address === address &&
    typeof e.outpoint?.transactionId === "string" && e.outpoint.transactionId.length === 64 &&
    Number.isInteger(e.outpoint?.index) && e.utxoEntry?.amount !== undefined &&
    e.utxoEntry?.blockDaaScore !== undefined && typeof e.utxoEntry?.isCoinbase === "boolean";
  // Totals always cover every UTXO. If the list was capped (truncated), the
  // listed entries are the largest ones and add up to less than the total.
  let sumOk = false;
  try {
    const listed = entries.reduce((s, x) => s + BigInt(x.utxoEntry.amount), 0n);
    const total = BigInt(utxos.data.totalBalance);
    const sortedDesc = entries.every((x, i) => i === 0 || BigInt(entries[i - 1].utxoEntry.amount) >= BigInt(x.utxoEntry.amount));
    sumOk =
      utxos.data.totalBalanceKas === kas(total) &&
      utxos.data.returned === entries.length &&
      sortedDesc &&
      (utxos.data.truncated
        ? utxos.data.totalUtxos > entries.length && listed <= total
        : utxos.data.totalUtxos === entries.length && listed === total);
  } catch { /* shape failure already reported */ }
  step("kaspa_get_utxos returns entries in the documented shape", !utxos.isError && shapeOk,
    utxos.isError ? oneLine(utxos.text) : `${entries.length} of ${utxos.data.totalUtxos} UTXO(s) listed, total ${utxos.data.totalBalanceKas} KAS`);
  step("kaspa_get_utxos totals are consistent with the entries", !utxos.isError && sumOk,
    utxos.data.truncated ? "capped list, largest first" : "full list");
}

// 5. Address validation.
{
  const flipped = address.slice(0, -1) + (address.endsWith("q") ? "p" : "q");
  const bad = await call("kaspa_get_balance", { address: flipped });
  step("bad checksum → clean error", bad.isError && /invalid Kaspa address/.test(bad.text) && !/unreachable/.test(bad.text), oneLine(bad.text));

  const prefix = address.slice(0, address.indexOf(":"));
  const foreign = OTHER_NETWORK_ADDRESS[prefix];
  const wrongBal = await call("kaspa_get_balance", { address: foreign });
  const wrongUtxo = await call("kaspa_get_utxos", { addresses: [address, foreign] });
  step("address from another network is refused (balance and UTXOs)",
    wrongBal.isError && wrongUtxo.isError && /node is on/.test(wrongBal.text), oneLine(wrongBal.text));
}

// 6. Supply, fees, wallet status.
const supply = await call("kaspa_get_coin_supply");
{
  let exact = false;
  try {
    exact = supply.data.circulatingKas === kas(supply.data.circulatingSompi) && supply.data.maxKas === kas(supply.data.maxSompi);
  } catch { /* */ }
  step("kaspa_get_coin_supply is exact", !supply.isError && exact,
    supply.isError ? oneLine(supply.text) : `${supply.data.circulatingKas} of ${supply.data.maxKas} KAS (sompi: ${supply.data.circulatingSompi})`);
}

const fee = await call("kaspa_estimate_fee");
step("kaspa_estimate_fee", !fee.isError && typeof fee.data.estimate?.priorityBucket?.feerate === "number",
  fee.isError ? oneLine(fee.text) : `priority feerate ${fee.data.estimate.priorityBucket.feerate}`);

const me = await call("kaspa_get_my_address");
step("kaspa_get_my_address reports no wallet in read-only mode", me.isError && /No active wallet/.test(me.text));

await client.close().catch(() => {});
const failed = steps.filter((s) => !s.ok).length;
console.log(failed ? `\n${failed}/${steps.length} steps failed` : `\nall ${steps.length} steps passed`);
process.exit(failed ? 1 : 0);
