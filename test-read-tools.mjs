/**
 * Read-only tool plumbing that needs no Kaspa node:
 *   - toPlainObject unwraps kaspa-wasm class instances via toJSON()
 *   - bigints stay exact (number when safe, decimal string otherwise)
 *   - UTXO entries are normalised to the documented shape
 *   - sompi → KAS conversion is exact above 2^53
 *   - bad addresses give a clean error (no wasm "unreachable" panic text)
 *   - an address from another network is refused
 *
 *   - the real tool handlers check addresses against the node's network
 *     before asking for anything, and block search never reports "not
 *     found" for blocks it could not read
 *
 * Regression cover for a bug found on a live node: kaspa_get_utxos threw
 * "Cannot read properties of undefined (reading 'amount')" for any address
 * that had UTXOs, because wasm objects were never unwrapped.
 */

import "./dist/services/setup.js"; // WebSocket polyfill (no-op on modern Node)
import { applyHermeticEnv } from "./hermetic-env.mjs";

applyHermeticEnv(); // temp HOME, no inherited KASPA_* variables, dead endpoints

const { toPlainObject, KaspaWrpcClient } = await import("./dist/services/kaspa-client.js");
const { normalizeUtxoEntry, summarizeUtxos, UTXO_DEFAULT_LIMIT, registerTools } = await import(
  "./dist/tools/kaspa-tools.js"
);
const { sompiToKas, bigintToJson } = await import("./dist/types.js");
const { validateKaspaAddress, assertAddressOnNetwork, prefixForNetworkId } = await import(
  "./dist/services/address-validator.js"
);
const kaspa = await import("kaspa-wasm");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

const TN_ADDR = "kaspatest:qq9a3uf93v7t8ky7hxqdeqx0pd8wvxt3llaq0mlkrxuf7nj7hx9qz5x6ps4lj";
const DEV_ADDR = "kaspadev:qrkgk7t93kcur4z86ycg0wjg4umg2w0q9e3c8sj02vdhe8p2s452kec77rumz";
const MAIN_ADDR = "kaspa:qqn5glm4uwgmhtdwerq0wnsqj6e9u7hmurq67xhznvx8nep4rx3ls5k3m7qd3";

// A stand-in for a kaspa-wasm class instance: one opaque own property, data
// reachable only through toJSON() — the exact shape UtxoEntryReference has.
class FakeWasmUtxo {
  constructor() { this.__wbg_ptr = 12345; }
  toJSON() {
    return {
      isCoinbase: false,
      blockDaaScore: 658124542n,
      scriptPublicKey: { script: "20aa", version: 0 },
      entry: {
        address: { prefix: "kaspatest", payload: TN_ADDR.split(":")[1], version: "PubKey" },
        outpoint: { transactionId: "95c384bc".padEnd(64, "0"), index: 1 },
        amount: 14592800n,
        scriptPublicKey: { script: "20aa", version: 0 },
        blockDaaScore: 658124542n,
        isCoinbase: false,
      },
      amount: 14592800n,
      outpoint: { transactionId: "95c384bc".padEnd(64, "0"), index: 1 },
    };
  }
}

// 1. toPlainObject unwraps toJSON() objects instead of copying the pointer.
{
  const plain = toPlainObject({ entries: [new FakeWasmUtxo()] });
  const e = plain.entries[0];
  const ok = !("__wbg_ptr" in e) && e.amount === 14592800 && e.entry.blockDaaScore === 658124542;
  check("toPlainObject unwraps wasm objects via toJSON()", ok, JSON.stringify(Object.keys(e)));
}

// 2. A real kaspa-wasm object round-trips too (Address has toJSON()).
{
  const plain = toPlainObject({ a: new kaspa.Address(TN_ADDR) });
  const ok = plain.a && !("__wbg_ptr" in Object(plain.a));
  check("toPlainObject unwraps a real kaspa-wasm instance", !!ok, JSON.stringify(plain.a).slice(0, 80));
}

// 3. bigints: exact number when safe, exact string when not — never rounded.
{
  const big = 2719181784737802887n; // real circulating supply, above 2^53
  const plain = toPlainObject({ small: 42n, edge: 9007199254740991n, big });
  const ok =
    plain.small === 42 &&
    plain.edge === 9007199254740991 &&
    plain.big === "2719181784737802887" &&
    bigintToJson(9007199254740992n) === "9007199254740992";
  check("bigint → number when exact, decimal string otherwise", ok, JSON.stringify(plain));
}

// 4. UTXO entry normalised to the documented shape; totals exact.
{
  const plain = toPlainObject({ entries: [new FakeWasmUtxo(), new FakeWasmUtxo()] });
  const entries = plain.entries.map(normalizeUtxoEntry);
  const e = entries[0];
  const ok =
    e.address === TN_ADDR &&
    e.outpoint.index === 1 &&
    e.outpoint.transactionId.startsWith("95c384bc") &&
    e.utxoEntry.amount === 14592800 &&
    e.utxoEntry.blockDaaScore === 658124542 &&
    e.utxoEntry.isCoinbase === false &&
    summarizeUtxos([new FakeWasmUtxo(), new FakeWasmUtxo()]).totalBalance === 29185600;
  check("UTXO entry normalised: address, outpoint, utxoEntry.amount", ok, JSON.stringify(e).slice(0, 120));
}

// 5. Already-normalised entries (older JSON shape) pass through unchanged.
{
  const legacy = {
    address: TN_ADDR,
    outpoint: { transactionId: "ab".repeat(32), index: 0 },
    utxoEntry: { amount: 5, blockDaaScore: 7, isCoinbase: true, scriptPublicKey: "20aa" },
  };
  const e = normalizeUtxoEntry(legacy);
  check("legacy-shaped UTXO entry passes through", JSON.stringify(e) === JSON.stringify(legacy));
}

// 6. Totals above 2^53 stay exact.
{
  const mk = (amount) => ({ address: TN_ADDR, outpoint: { transactionId: "", index: 0 }, utxoEntry: { amount, blockDaaScore: 0, isCoinbase: false, scriptPublicKey: "" } });
  const out = summarizeUtxos([mk("9007199254740993"), mk(4)]);
  check("UTXO total above 2^53 is an exact string",
    out.totalBalance === "9007199254740997" && out.totalBalanceKas === "90071992.54740997", String(out.totalBalance));
}

// 6b. Huge UTXO sets: totals cover everything, only the largest are listed.
//     (Found live: one address owned 286,412 UTXOs; returning them all
//     produced a response too large to deliver.)
{
  class RawUtxo {
    constructor(amount, index) { this.__wbg_ptr = index; this._a = amount; this._i = index; }
    get amount() { return this._a; }
    toJSON() {
      return {
        entry: {
          address: { prefix: "kaspatest", payload: TN_ADDR.split(":")[1] },
          outpoint: { transactionId: "cd".repeat(32), index: this._i },
          amount: this._a, blockDaaScore: 1n, isCoinbase: false, scriptPublicKey: { script: "20aa", version: 0 },
        },
      };
    }
  }
  const N = 50_000;
  const raw = Array.from({ length: N }, (_, i) => new RawUtxo(BigInt(i + 1), i));
  const t0 = Date.now();
  const out = summarizeUtxos(raw); // default limit
  const ms = Date.now() - t0;
  const expectTotal = (BigInt(N) * BigInt(N + 1)) / 2n;
  const ok =
    out.totalUtxos === N &&
    BigInt(out.totalBalance) === expectTotal &&
    out.returned === UTXO_DEFAULT_LIMIT &&
    out.entries.length === UTXO_DEFAULT_LIMIT &&
    out.truncated === true &&
    out.entries[0].utxoEntry.amount === N &&          // largest first
    out.entries[1].utxoEntry.amount === N - 1 &&
    out.entries[0].address === TN_ADDR;
  check("large UTXO set: exact totals, largest-first, capped", ok, `${N} in → ${out.returned} out, ${ms}ms`);

  const small = summarizeUtxos(raw.slice(0, 3), 10);
  check("small UTXO set is returned whole, not truncated",
    small.returned === 3 && small.truncated === false && small.totalBalance === 6);
  const none = summarizeUtxos([], 10);
  check("empty UTXO set", none.totalUtxos === 0 && none.totalBalance === 0 && none.totalBalanceKas === "0.00000000" && none.truncated === false);
}

// 7. sompiToKas is exact for numbers, strings and bigints.
{
  const ok =
    sompiToKas(14592800) === "0.14592800" &&
    sompiToKas(0) === "0.00000000" &&
    sompiToKas(100000000) === "1.00000000" &&
    sompiToKas("2719181784737802887") === "27191817847.37802887" &&
    sompiToKas(2900000000000000000n) === "29000000000.00000000";
  check("sompiToKas exact (incl. coin supply above 2^53)", ok, sompiToKas("2719181784737802887"));
}

// 8. Bad addresses: clean message, no wasm panic text.
{
  const bad = [TN_ADDR.slice(0, -1) + "k", "kaspatest:" + "q".repeat(61), "garbage", ""];
  const messages = bad.map((a) => { try { validateKaspaAddress(a); return "no throw"; } catch (e) { return e.message; } });
  const ok = messages.every((m) => /^invalid Kaspa address: /.test(m) && !/unreachable/.test(m));
  check("bad address → clean error, no 'unreachable'", ok, messages[0]);
  // and the validator still works afterwards
  check("validator still accepts a good address after bad ones", validateKaspaAddress(TN_ADDR).prefix === "kaspatest");
}

// 9. Address from another network is refused; matching one passes.
{
  const tryOn = (a, net) => { try { assertAddressOnNetwork(a, net); return "ok"; } catch (e) { return e.message; } };
  const ok =
    tryOn(TN_ADDR, "testnet-10") === "ok" &&
    tryOn(TN_ADDR, "testnet-14") === "ok" &&
    tryOn(MAIN_ADDR, "mainnet") === "ok" &&
    tryOn(DEV_ADDR, "devnet") === "ok" &&
    /node is on testnet-10/.test(tryOn(DEV_ADDR, "testnet-10")) &&
    /node is on testnet-10/.test(tryOn(MAIN_ADDR, "testnet-10")) &&
    /node is on mainnet/.test(tryOn(TN_ADDR, "mainnet"));
  check("address from another network refused", ok, tryOn(DEV_ADDR, "testnet-10"));
}

// 10. Node client rides out a dropped socket. kaspa-wasm reconnects by
//     itself; until then calls fail with "WebSocket is not connected".
//     (Found live: after the node hung up, every tool failed for ~4s.)
{
  const mk = (rpc) => {
    const c = new KaspaWrpcClient({ endpoint: "ws://127.0.0.1:1" });
    c.rpc = rpc;          // stand-in for the kaspa-wasm client
    c.connected = true;   // skip the real connect
    return c;
  };

  let calls = 0;
  const flaky = mk({
    getServerInfo: async () => {
      calls++;
      if (calls <= 2) throw new Error("RPC Server (remote error) -> WebSocket -> WebSocket is not connected");
      return { networkId: "testnet-10", virtualDaaScore: 7n };
    },
  });
  const r = await flaky.request("getServerInfo");
  check("request waits out 'WebSocket is not connected' and succeeds", r.networkId === "testnet-10" && calls === 3, `${calls} attempts`);

  let midCalls = 0;
  const dropped = mk({
    getUtxosByAddresses: async () => { midCalls++; throw new Error("RPC Server (remote error) -> WebSocket disconnected"); },
  });
  let err;
  try { await dropped.request("getUtxosByAddresses", { addresses: ["x"] }); } catch (e) { err = e; }
  check("a drop mid-request is not retried", midCalls === 1 && /WebSocket disconnected/.test(err?.message ?? ""), `${midCalls} attempt`);

  let otherCalls = 0;
  const broken = mk({ getInfo: async () => { otherCalls++; throw new Error("boom"); } });
  let err2;
  try { await broken.request("getInfo"); } catch (e) { err2 = e; }
  check("other errors surface immediately", otherCalls === 1 && err2?.message === "boom");
}

// 11. The node's network is never guessed.
{
  // prefix mapping is strict
  const prefix = (id) => { try { return prefixForNetworkId(id); } catch (e) { return "THROWS"; } };
  const ok =
    prefix("mainnet") === "kaspa" && prefix("testnet-10") === "kaspatest" && prefix("testnet-14") === "kaspatest" &&
    prefix("devnet") === "kaspadev" && prefix("simnet") === "kaspasim" &&
    prefix("bogusnet") === "THROWS" && prefix("") === "THROWS" && prefix("testnet") === "THROWS";
  check("prefixForNetworkId refuses unrecognised networks", ok);
  let err;
  try { assertAddressOnNetwork(TN_ADDR, "bogusnet"); } catch (e) { err = e; }
  check("address check fails closed on an unrecognised node network", /unrecognised network id/.test(err?.message ?? ""));
}

// 12. getNodeNetworkId(): callers arriving while the first connect is still
//     detecting the network wait for the answer (the address check used to
//     be skipped in that window), and an unknown network is an error.
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let infoCalls = 0;
  let detectedAt = 0;
  const noted = [];
  const c = new KaspaWrpcClient({ endpoint: "ws://127.0.0.1:1", onNetworkDetected: (n) => noted.push(n) });
  c.rpc = {
    connect: async () => {},
    getServerInfo: async () => { infoCalls++; await sleep(150); detectedAt = Date.now(); return { networkId: "testnet-10" }; },
  };
  const first = c.getNodeNetworkId();
  await sleep(40); // socket is "connected" by now, detection still in flight
  const lateResolved = { at: 0 };
  const late = c.getNodeNetworkId().then((n) => { lateResolved.at = Date.now(); return n; });
  const [a, b] = await Promise.all([first, late]);
  const ok = a === "testnet-10" && b === "testnet-10" && lateResolved.at >= detectedAt && detectedAt > 0 &&
    infoCalls === 1 && noted.length === 1 && noted[0] === "testnet-10";
  check("late caller waits for network detection instead of racing it", ok, `getServerInfo calls: ${infoCalls}`);

  const mk = (getServerInfo) => {
    const k = new KaspaWrpcClient({ endpoint: "ws://127.0.0.1:1" });
    k.rpc = { connect: async () => {}, getServerInfo };
    return k;
  };
  const outcome = async (k) => { try { return await k.getNodeNetworkId(); } catch (e) { return "THROWS: " + e.message; } };
  const silent = await outcome(mk(async () => ({})));
  const failing = await outcome(mk(async () => { throw new Error("rpc down"); }));
  check("unknown node network is an error, not a skipped check",
    /did not report/.test(silent) && /rpc down/.test(failing), `${silent} | ${failing}`);

  // a later successful answer is picked up (nothing is cached as "unknown")
  let n = 0;
  const flaky = mk(async () => { if (++n < 3) throw new Error("rpc down"); return { networkId: "mainnet" }; });
  await outcome(flaky);
  check("network is re-asked after a failed detection", (await outcome(flaky)) === "mainnet", `${n} asks`);
}

// 13. The real tool handlers, registered against a stand-in server and a
//     stand-in node client. This is the wiring: that the handlers actually
//     CALL the checks tested one by one above.
{
  const register = (client) => {
    const handlers = {};
    registerTools({ registerTool: (name, _def, handler) => { handlers[name] = handler; } }, client);
    return handlers;
  };
  const run = async (handler, args) => {
    try {
      const r = await handler(args);
      return { threw: null, isError: r.isError === true, text: r.content?.[0]?.text ?? "" };
    } catch (e) { return { threw: e.message, isError: true, text: "" }; }
  };
  const refusal = (r) => r.threw ?? r.text;

  // (a) address on another network: refused before the node is asked for
  //     any balance or UTXO.
  for (const [nodeNet, addr, label] of [
    ["mainnet", TN_ADDR, "testnet address on a mainnet node"],
    ["testnet-10", MAIN_ADDR, "mainnet address on a testnet-10 node"],
    ["testnet-10", DEV_ADDR, "devnet address on a testnet-10 node"],
  ]) {
    const requests = [];
    const client = {
      getNodeNetworkId: async () => nodeNet,
      request: async (m) => { requests.push(m); return {}; },
      requestRaw: async (m) => { requests.push(m); return { entries: [] }; },
    };
    const h = register(client);
    const bal = await run(h.kaspa_get_balance, { address: addr });
    const utx = await run(h.kaspa_get_utxos, { addresses: [addr], limit: 100 });
    check(
      `tools: ${label} is refused by balance and UTXO tools, node not queried`,
      bal.isError && utx.isError && /but the node is on/.test(refusal(bal)) && /but the node is on/.test(refusal(utx)) &&
        requests.length === 0,
      `requests=${requests.length} ${refusal(bal).slice(0, 70)}`,
    );
  }

  // (b) node's network unknown: refused, not answered unchecked.
  {
    const requests = [];
    const client = {
      getNodeNetworkId: async () => { throw new Error("the node did not report which network it is on"); },
      request: async (m) => { requests.push(m); return {}; },
      requestRaw: async (m) => { requests.push(m); return { entries: [] }; },
    };
    const h = register(client);
    const bal = await run(h.kaspa_get_balance, { address: TN_ADDR });
    const utx = await run(h.kaspa_get_utxos, { addresses: [TN_ADDR], limit: 100 });
    check(
      "tools: with the node's network unknown, balance and UTXO queries are refused",
      bal.isError && utx.isError && /did not report which network/.test(refusal(bal)) &&
        /did not report which network/.test(refusal(utx)) && requests.length === 0,
      `requests=${requests.length}`,
    );
  }

  // (c) matching network: the query goes through.
  {
    const requests = [];
    const client = {
      getNodeNetworkId: async () => "testnet-10",
      request: async (m) => { requests.push(m); return { balance: 14592800 }; },
      requestRaw: async (m) => { requests.push(m); return { entries: [] }; },
    };
    const h = register(client);
    const bal = await run(h.kaspa_get_balance, { address: TN_ADDR });
    check("tools: an address on the node's network is answered",
      !bal.isError && requests.length === 1 && /0\.14592800/.test(bal.text), bal.text.replace(/\s+/g, " ").slice(0, 90));
  }

  // (d) block search. One unreadable block is skipped; a node that stops
  //     answering ends the search with an error — never "not found".
  {
    const TX = "ab".repeat(32);
    const hashes = Array.from({ length: 6 }, (_, i) => String(i + 1).repeat(64).slice(0, 64));
    const chain = (failing) => ({
      getNodeNetworkId: async () => "testnet-10",
      request: async (method, params) => {
        if (method === "getBlockDagInfo") return { tipHashes: [hashes[0]] };
        const i = hashes.indexOf(params.hash);
        if (failing(i)) throw new Error("RPC Server (remote error) -> WebSocket -> WebSocket is not connected");
        return {
          block: {
            header: { daaScore: 1, timestamp: 1, parentsByLevel: [i + 1 < hashes.length ? [hashes[i + 1]] : []] },
            verboseData: { transactionIds: [], isChainBlock: true },
            transactions: [],
          },
        };
      },
    });
    const search = (client) => run(register(client).kaspa_search_blocks_for_transaction, { transactionId: TX, maxBlocks: 50 });

    const healthy = await search(chain(() => false));
    const healthyData = JSON.parse(healthy.text);
    check("block search: all blocks readable → not found, with the true count",
      !healthy.isError && healthyData.found === false && healthyData.blocksSearched === 6 && healthyData.blocksUnreadable === undefined,
      `searched=${healthyData.blocksSearched}`);

    const dead = await search(chain(() => true));
    check("block search: node not answering → error, never 'not found'",
      dead.isError && /search incomplete/.test(refusal(dead)) && /not a "not found" result/.test(refusal(dead)) &&
        !/"found": false/.test(dead.text),
      refusal(dead).slice(0, 90));

    // Readable at first, then one block the node will not return. On a
    // single-parent chain that ends the walk: everything behind that block
    // is unreached, so this must be an error too, with honest counts.
    const partial = await search(chain((i) => i === 2));
    check("block search: one unreadable block → 'incomplete' error with the counts, not 'not found'",
      partial.isError && /search incomplete/.test(refusal(partial)) &&
        /did not return 1 of the blocks/.test(refusal(partial)) && /2 block\(s\) were read/.test(refusal(partial)) &&
        !/"found": false/.test(partial.text),
      refusal(partial).slice(0, 110));

    // The transaction is found before the bad block is reached → found.
    {
      const client = chain((i) => i === 4);
      const inner = client.request;
      client.request = async (method, params) => {
        const r = await inner(method, params);
        if (method === "getBlock" && params.hash === hashes[1]) {
          r.block.verboseData.transactionIds = [TX];
          r.block.transactions = [{ verboseData: { transactionId: TX } }];
        }
        return r;
      };
      const found = await search(client);
      const data = found.isError ? {} : JSON.parse(found.text);
      check("block search: found in a readable block → found, with where",
        data.found === true && data.blockHash === hashes[1] && data.blocksSearched === 2);
    }

    // A tip with many parents, none of which the node returns: stop after
    // three failures in a row instead of asking for every one of them.
    {
      const tip = "f".repeat(64);
      const parents = Array.from({ length: 8 }, (_, i) => String(i + 1).repeat(64).slice(0, 64));
      const asked = [];
      const client = {
        getNodeNetworkId: async () => "testnet-10",
        request: async (method, params) => {
          if (method === "getBlockDagInfo") return { tipHashes: [tip] };
          asked.push(params.hash);
          if (params.hash !== tip) throw new Error("RPC Server (remote error) -> WebSocket -> WebSocket is not connected");
          return { block: { header: { daaScore: 1, timestamp: 1, parentsByLevel: [parents] }, verboseData: { transactionIds: [] }, transactions: [] } };
        },
      };
      const r = await search(client);
      check("block search: three unreadable blocks in a row → stops asking and reports an error",
        r.isError && /3 in a row, so the search stopped/.test(refusal(r)) && /1 block\(s\) were read/.test(refusal(r)) &&
          asked.length === 4,                                 // the tip + three parents, not all eight
        `asked for ${asked.length} blocks`);
    }

    // A reply with no block in it is "unreadable", not "read and empty".
    {
      const client = chain(() => false);
      const inner = client.request;
      client.request = async (method, params) => (method === "getBlock" && params.hash === hashes[1] ? {} : inner(method, params));
      const r = await search(client);
      check("block search: a reply without a block counts as unreadable",
        r.isError && /search incomplete/.test(refusal(r)) && /1 block\(s\) were read/.test(refusal(r)), refusal(r).slice(0, 90));
    }
  }
}

// 15. The vendored kaspa-wasm files are byte-for-byte the ones recorded in
//     PROVENANCE.md. This library handles the keys; an edit to any of its
//     files, or a swapped binary, must not pass unnoticed.
{
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const dir = new URL("./vendor/kaspa-wasm/", import.meta.url);
  const note = readFileSync(new URL("PROVENANCE.md", dir), "utf8");
  const recorded = [...note.matchAll(/^\s*\|\s*`([^`]+)`\s*\|\s*`([0-9a-f]{64})`\s*\|/gm)].map((m) => [m[1], m[2]]);
  const wrong = recorded.filter(([file, hash]) =>
    createHash("sha256").update(readFileSync(new URL(file, dir))).digest("hex") !== hash);
  const names = recorded.map(([f]) => f);
  // Every file in the directory must be in the table (the note itself
  // aside), so a file added next to the library cannot go unrecorded.
  const { readdirSync } = await import("node:fs");
  const present = readdirSync(dir).filter((f) => f !== "PROVENANCE.md").sort();
  const unrecorded = present.filter((f) => !names.includes(f));
  const missing = names.filter((f) => !present.includes(f));
  check(
    "vendored kaspa-wasm: every file is in PROVENANCE.md and matches its recorded hash",
    wrong.length === 0 && unrecorded.length === 0 && missing.length === 0 &&
      ["kaspa_bg.wasm", "kaspa.js", "kaspa.d.ts", "kaspa_bg.wasm.d.ts", "package.json"].every((f) => names.includes(f)),
    wrong.length ? `MISMATCH: ${wrong.map(([f]) => f).join(", ")}`
      : unrecorded.length ? `NOT RECORDED: ${unrecorded.join(", ")}`
      : missing.length ? `RECORDED BUT ABSENT: ${missing.join(", ")}` : `${recorded.length} files`,
  );
}

// 14. isConnected() reflects the live socket, not "connected once".
{
  const c = new KaspaWrpcClient({ endpoint: "ws://127.0.0.1:1" });
  c.connected = true;
  c.rpc = { isConnected: false };
  const dropped = c.isConnected();
  c.rpc = { isConnected: true };
  const up = c.isConnected();
  c.connected = false;
  const never = c.isConnected();
  check("client: isConnected() is false once the socket has dropped", dropped === false && up === true && never === false);
}

// 16. A connect that times out leaves the client usable: the next call tries
//     again and fails the same clean way, rather than hanging or throwing
//     something else. Run in a child process, because the wasm client keeps
//     trying in the background after a timeout (see connect() in
//     kaspa-client.ts for why that attempt is not cancelled) and would hold
//     this suite open. Recovery once a node is back was checked by hand on
//     loopback (2026-12-24): after one timed-out connect the next call
//     works, after three it works on the second call. A hermetic suite has
//     no node to bring back.
{
  const { spawnSync } = await import("node:child_process");
  const { hermeticEnv } = await import("./hermetic-env.mjs");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    await import("./dist/services/setup.js");
    const { KaspaWrpcClient } = await import("./dist/services/kaspa-client.js");
    const c = new KaspaWrpcClient({ endpoint: "ws://127.0.0.1:1", connectTimeoutMs: 300 });
    const out = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      try { await c.connect(); out.push("connected"); } catch (e) { out.push(e.message + " @" + (Date.now() - t0)); }
    }
    console.log(JSON.stringify({ out, connected: c.isConnected() }));
    process.exit(0);
  `], { env: hermeticEnv(), encoding: "utf8", timeout: 20_000 });
  let r = { out: [] };
  try { r = JSON.parse(child.stdout.trim().split("\n").pop()); } catch { /* reported below */ }
  check("client: a connect that timed out can be tried again, with the same clean error each time",
    child.status === 0 && r.out.length === 3 && r.connected === false &&
      r.out.every((m) => /timed out after 300ms @\d+$/.test(m) && Number(m.split("@")[1]) < 2000),
    `exit=${child.status} ${r.out.map((m) => m.slice(-24)).join(" | ")}`);
}

// 17. A node port that accepts the connection and then says nothing. Closing
//     a socket in that state kills the process (the ws library raises an
//     "error" event nothing listens for), so neither a timed-out connect nor
//     disconnect() may close it, and repeated connects must wait on the one
//     attempt instead of starting more. A refusing port cannot show this.
{
  const { spawnSync } = await import("node:child_process");
  const { hermeticEnv } = await import("./hermetic-env.mjs");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import net from "node:net";
    await import("./dist/services/setup.js");
    const { KaspaWrpcClient } = await import("./dist/services/kaspa-client.js");
    const held = [];
    const silent = net.createServer((s) => { held.push(s); s.on("error", () => {}); });
    await new Promise((r) => silent.listen(0, "127.0.0.1", r));
    const c = new KaspaWrpcClient({ endpoint: "ws://127.0.0.1:" + silent.address().port, connectTimeoutMs: 300 });
    let attempts = 0;
    const real = c.rpc.connect.bind(c.rpc);
    c.rpc.connect = (o) => { attempts++; return real(o); };
    const out = [];
    for (let i = 0; i < 3; i++) {
      try { await c.connect(); out.push("connected"); } catch (e) { out.push(e.message); }
    }
    await c.disconnect();
    await new Promise((r) => setTimeout(r, 700));   // a crash would arrive on a later tick
    console.log(JSON.stringify({ out, attempts, accepted: held.length }));
    process.exit(0);
  `], { env: hermeticEnv(), encoding: "utf8", timeout: 20_000 });
  let r = { out: [] };
  try { r = JSON.parse(child.stdout.trim().split("\n").pop()); } catch { /* reported below */ }
  const crash = (child.stderr || "").split("\n").find((l) => /^Error|Unhandled/.test(l)) ?? "";
  check("client: a silent node port → clean timeouts, one connect attempt, no crash on disconnect",
    child.status === 0 && r.out.length === 3 && r.out.every((m) => /timed out after 300ms$/.test(m)) &&
      r.attempts === 1 && r.accepted >= 1,
    `exit=${child.status} attempts=${r.attempts} accepted=${r.accepted} ${crash.slice(0, 80)}`);
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
