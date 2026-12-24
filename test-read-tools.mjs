/**
 * Read-only tool plumbing that needs no Kaspa node:
 *   - toPlainObject unwraps kaspa-wasm class instances via toJSON()
 *   - bigints stay exact (number when safe, decimal string otherwise)
 *   - UTXO entries are normalised to the documented shape
 *   - sompi → KAS conversion is exact above 2^53
 *   - bad addresses give a clean error (no wasm "unreachable" panic text)
 *   - an address from another network is refused
 *
 * Regression cover for a bug found on a live node: kaspa_get_utxos threw
 * "Cannot read properties of undefined (reading 'amount')" for any address
 * that had UTXOs, because wasm objects were never unwrapped.
 */

import "./dist/services/setup.js"; // WebSocket polyfill (no-op on modern Node)

const { toPlainObject, KaspaWrpcClient } = await import("./dist/services/kaspa-client.js");
const { normalizeUtxoEntry, summarizeUtxos, UTXO_DEFAULT_LIMIT } = await import(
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

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
