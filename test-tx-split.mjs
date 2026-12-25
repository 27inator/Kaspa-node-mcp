/**
 * Phase 4.5 smoke test: transaction service split.
 *
 * Verifies the structural guarantees that Phase 3 will rely on:
 *   1. Module exposes buildPreview and signAndSubmit, and no single-call
 *      build-and-send function.
 *   2. buildPreview rejects amounts below MIN_OUTPUT_SOMPI BEFORE any RPC.
 *   3. signAndSubmit's network-drift guard fires before any RPC and refuses
 *      to sign a TxParams whose `network` no longer matches the wallet.
 *   4. signAndSubmit's sender-drift guard fires before any RPC.
 *   5. TxParams round-trips through JSON cleanly (no WASM object leaks).
 *
 * Tests 2-4 work without a live Kaspa node because the early guards run
 * before createRpcClient() opens a WebSocket.
 */

import "./dist/services/setup.js"; // WebSocket polyfill (no-op on modern Node)
import { spawnSync } from "node:child_process";
import { applyHermeticEnv, hermeticEnv } from "./hermetic-env.mjs";

const KASPA_TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

// Temp HOME, no inherited KASPA_* variables, both endpoints dead: the
// "rejected before any RPC" checks below must hold on their own, but if one
// ever regressed it could not reach a real node from here.
applyHermeticEnv({ KASPA_MNEMONIC: KASPA_TEST_MNEMONIC, KASPA_NETWORK: "testnet-12" });

const txModule = await import("./dist/services/transaction.js");
const {
  buildPreview, signAndSubmit, isSpendable, COINBASE_MATURITY_DAA, assertNodeMatchesWallet,
  assertFeeAcceptable, describePayload, renderPreview, isTransportFailure, isExplicitRejection,
  signAndSubmitBuilt, SubmitOutcomeUnknownError,
} = txModule;
const { getWallet, setWalletInstance, KaspaWallet, clearWalletInstance } =
  await import("./dist/services/wallet.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

// 1. Module exports present and callable
{
  const ok =
    typeof buildPreview === "function" &&
    typeof signAndSubmit === "function";
  check("module exports buildPreview / signAndSubmit", ok);
  // The old one-call sendKaspa() built, signed and broadcast with no human
  // approval in between. It must stay gone.
  check(
    "no single-call build-and-send function is exported",
    txModule.sendKaspa === undefined &&
      !Object.keys(txModule).some((k) => /^send/i.test(k)),
    Object.keys(txModule).filter((k) => /send/i.test(k)).join(",") || "none",
  );
}

// 2. buildPreview rejects below-minimum amount BEFORE any RPC connection
{
  let err;
  try {
    await buildPreview({
      to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
      amountSompi: 1_000_000n, // 0.01 KAS, below the 0.1 KAS minimum
      priorityFeeSompi: 0n,
    });
  } catch (e) {
    err = e;
  }
  const ok = err && /amount too small|0\.1 KAS|storage mass/i.test(err.message);
  check(
    "buildPreview: <0.1 KAS rejected before RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 3. signAndSubmit network-drift guard. Wallet is on testnet-12; we feed
//    TxParams with network "testnet-10" and expect a throw before any RPC.
//
//    We use the wallet's own address as the recipient so the new recipient-
//    checksum check passes — we want this test to exercise the drift guard,
//    not bounce on recipient validation.
{
  const wallet = getWallet(); // testnet-12
  const fakeParams = {
    to: wallet.getAddress(),
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    network: "testnet-10", // <-- drifted
    senderAddress: wallet.getAddress(),
  };
  let err;
  try {
    await signAndSubmit(fakeParams);
  } catch (e) {
    err = e;
  }
  const ok = err && /wallet network changed/i.test(err.message);
  check(
    "signAndSubmit: network drift rejected before RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 4. signAndSubmit sender-drift guard.
//    Same trick: real recipient (= wallet address) so we land on the drift
//    guard rather than the recipient checksum.
{
  const wallet = getWallet();
  const fakeParams = {
    to: wallet.getAddress(),
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    network: wallet.getNetworkId(),
    // Different but checksum-valid testnet address — same mnemonic, account
    // index 1 instead of 0, which derives a different BIP44 path.
    senderAddress: KaspaWallet.fromMnemonic(
      KASPA_TEST_MNEMONIC,
      "testnet-12",
      1
    ).getAddress(),
  };
  let err;
  try {
    await signAndSubmit(fakeParams);
  } catch (e) {
    err = e;
  }
  const ok = err && /sender address changed/i.test(err.message);
  check(
    "signAndSubmit: sender drift rejected before RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 5. TxParams round-trips through JSON without losing data and without
//    sneaking in any WASM-only types (BigInt, Address, etc.). We construct
//    a representative shape and verify all fields survive.
{
  const wallet = getWallet();
  const params = {
    to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    payload: "deadbeef",
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  let roundTrip;
  try {
    roundTrip = JSON.parse(JSON.stringify(params));
  } catch (e) {
    roundTrip = null;
  }
  const ok =
    roundTrip &&
    roundTrip.to === params.to &&
    roundTrip.amountSompi === params.amountSompi &&
    roundTrip.priorityFeeSompi === params.priorityFeeSompi &&
    roundTrip.payload === params.payload &&
    roundTrip.network === params.network &&
    roundTrip.senderAddress === params.senderAddress;
  check("TxParams JSON-roundtrips cleanly", ok);
}

// 6. signAndSubmit validates malformed amountSompi (non-decimal) before RPC
{
  const wallet = getWallet();
  const params = {
    to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
    amountSompi: "0xabc",
    priorityFeeSompi: "0",
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  let err;
  try { await signAndSubmit(params); } catch (e) { err = e; }
  const ok = err && /amountSompi.*decimal/i.test(err.message);
  check(
    "signAndSubmit: non-decimal amountSompi rejected pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 7. signAndSubmit rejects negative priorityFee (would have parsed via raw
//    BigInt() before the validation fix).
{
  const wallet = getWallet();
  const params = {
    to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
    amountSompi: "100000000",
    priorityFeeSompi: "-1",
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  let err;
  try { await signAndSubmit(params); } catch (e) { err = e; }
  // "-1" fails the decimal-only regex first; either rejection is acceptable.
  const ok = err && /priorityFee|decimal/i.test(err.message);
  check(
    "signAndSubmit: negative priorityFee rejected pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 8. signAndSubmit rejects payload with odd hex length
{
  const wallet = getWallet();
  const params = {
    to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    payload: "abc", // odd length
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  let err;
  try { await signAndSubmit(params); } catch (e) { err = e; }
  const ok = err && /payload/i.test(err.message);
  check(
    "signAndSubmit: odd-length payload rejected pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 9. signAndSubmit enforces KASPA_MAX_SOMPI_PER_TX cap (default 1000 KAS).
//    Total spend amount + fee = 1001 KAS > cap.
{
  const wallet = getWallet();
  const params = {
    to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
    amountSompi: (1000n * 100_000_000n).toString(),
    priorityFeeSompi: (1n * 100_000_000n).toString(), // 1 KAS fee → total > cap
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  let err;
  try { await signAndSubmit(params); } catch (e) { err = e; }
  const ok = err && /KASPA_MAX_SOMPI_PER_TX|cap/i.test(err.message);
  check(
    "signAndSubmit: total > cap rejected pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 10a. signAndSubmit rejects non-string `to` field (typeof guard)
{
  const wallet = getWallet();
  const params = {
    to: 12345, // not a string
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  let err;
  try { await signAndSubmit(params); } catch (e) { err = e; }
  const ok = err && /to must be a string/i.test(err.message);
  check(
    "signAndSubmit: non-string `to` rejected pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 10b. signAndSubmit rejects a recipient on another network before RPC.
//      The address is a REAL mainnet address with a valid checksum, so the
//      only thing wrong with it is the network — this isolates the prefix
//      check from the checksum check (10c covers that one).
{
  const wallet = getWallet();
  const mainnetAddr = KaspaWallet.fromMnemonic(KASPA_TEST_MNEMONIC, "mainnet", 0).getAddress();
  const params = {
    to: mainnetAddr,
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    network: wallet.getNetworkId(), // testnet-12 → expects kaspatest: prefix
    senderAddress: wallet.getAddress(),
  };
  let err;
  try { await signAndSubmit(params, "2036"); } catch (e) { err = e; }
  const ok = err && /recipient address prefix "kaspa" does not match expected "kaspatest"/.test(err.message);
  check(
    "signAndSubmit: valid mainnet recipient rejected for a testnet send, pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 10c. buildPreview also rejects bad-checksum recipient before RPC
{
  let err;
  try {
    await buildPreview({
      to: "kaspatest:" + "q".repeat(60), // valid charset, bad checksum
      amountSompi: 100_000_000n,
      priorityFeeSompi: 0n,
    });
  } catch (e) { err = e; }
  const ok = err && /recipient invalid Kaspa address: bad checksum or malformed address/.test(err.message);
  check(
    "buildPreview: bad-checksum recipient rejected pre-RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// 11. buildPreview enforces the cap directly (Phase 3 will call this path).
{
  let err;
  try {
    await buildPreview({
      to: "kaspatest:qzr0kzh7ypvfczks24mcakmccfd2drm6tjmprr8h0w6m6sn3rspqyfp7chx0u",
      amountSompi: 1001n * 100_000_000n, // 1001 KAS, over default 1000 cap
      priorityFeeSompi: 0n,
    });
  } catch (e) { err = e; }
  const ok = err && /KASPA_MAX_SOMPI_PER_TX|cap/i.test(err.message);
  check(
    "buildPreview: cap enforced before RPC",
    !!ok,
    err ? err.message : "no throw"
  );
}

// Coin selection: immature mining rewards are never spendable; ordinary
// outputs always are. (Found live: a node rejects a tx that spends a
// coinbase output before it matures.)
{
  const now = 5000n;
  const ok =
    isSpendable({ amount: 1n, isCoinbase: false, blockDaaScore: now }, now) &&
    isSpendable({ amount: 1n }, now) &&
    isSpendable({ amount: 1n, isCoinbase: true, blockDaaScore: now - COINBASE_MATURITY_DAA }, now) &&
    !isSpendable({ amount: 1n, isCoinbase: true, blockDaaScore: now - COINBASE_MATURITY_DAA + 1n }, now) &&
    !isSpendable({ amount: 1n, isCoinbase: true, blockDaaScore: now }, now) &&
    !isSpendable({ amount: 1n, isCoinbase: true }, now);
  check("coin selection: immature coinbase outputs excluded", ok);
}

// Signing boundary: the node the tx is submitted to must report the
// wallet's network. A wallet labelled testnet on a mainnet node would spend
// real mainnet coins (a node ignores the address prefix), so any mismatch —
// and any node that will not say — is refused before UTXOs are even fetched.
{
  const tryIt = (node, wallet) => { try { assertNodeMatchesWallet(node, wallet); return "ok"; } catch (e) { return e.message; } };
  const ok =
    tryIt("testnet-10", "testnet-10") === "ok" &&
    tryIt("mainnet", "mainnet") === "ok" &&
    tryIt("devnet", "devnet") === "ok" &&
    /node is on "mainnet" but the wallet is on "testnet-10"/.test(tryIt("mainnet", "testnet-10")) &&
    /real funds/.test(tryIt("mainnet", "testnet-10")) &&
    /node is on "testnet-10" but the wallet is on "mainnet"/.test(tryIt("testnet-10", "mainnet")) &&
    /node is on "testnet-10" but the wallet is on "testnet-12"/.test(tryIt("testnet-10", "testnet-12")) &&
    /did not report/.test(tryIt(undefined, "testnet-10")) &&
    /did not report/.test(tryIt("", "testnet-10")) &&
    /did not report/.test(tryIt(10, "testnet-10"));
  check("signing refuses when the node's network differs from the wallet's", ok, tryIt("mainnet", "testnet-10").slice(0, 90));
}

// The fee of the transaction actually built must fit what was approved.
{
  const outcome = (...a) => { try { assertFeeAcceptable(...a); return "ok"; } catch (e) { return e.message; } };
  const KAS = 100_000_000n;
  const cap = 1000n * KAS; // default KASPA_MAX_SOMPI_PER_TX
  const ok =
    outcome(2036n, 1n * KAS) === "ok" &&                       // preview: under the cap
    outcome(2036n, 1n * KAS, 2036n) === "ok" &&                // signing: same fee as approved
    outcome(4072n, 1n * KAS, 2036n) === "ok" &&                // exactly double is still allowed
    /against 2036 sompi shown in the approved preview.*more than double/.test(outcome(4073n, 1n * KAS, 2036n)) &&
    /Nothing was signed/.test(outcome(50n * KAS, 1n * KAS, 2036n)) &&
    /more than double/.test(outcome(1n, 1n * KAS, 0n)) &&      // an approved fee of 0 allows nothing
    outcome(0n, cap) === "ok" &&                               // amount exactly at the cap, no fee
    /exceeds KASPA_MAX_SOMPI_PER_TX cap/.test(outcome(1n, cap)) &&        // fee pushes it over
    /exceeds KASPA_MAX_SOMPI_PER_TX cap/.test(outcome(1n, cap, 1n));      // also at signing time
  check("fee rule: cap covers amount + all fees; signing fee at most double the approved fee", ok, outcome(4073n, 1n * KAS, 2036n).slice(0, 80));

  // A priority fee is fixed by the request and sits in both numbers. Only
  // the network's part may move, so a big priority fee buys no extra slack.
  const P = 5n * KAS;                      // priority fee the human saw and approved
  const approved = P + 2036n;              // fee in the preview
  const prio =
    outcome(P + 2036n, 1n * KAS, approved, P) === "ok" &&
    outcome(P + 4072n, 1n * KAS, approved, P) === "ok" &&                 // network part exactly doubled
    /more than double/.test(outcome(P + 4073n, 1n * KAS, approved, P)) && // one sompi more
    /more than double/.test(outcome(2n * approved, 1n * KAS, approved, P)) && // "double the total" is NOT allowed
    /more than double/.test(outcome(P, 1n * KAS, P - 1n, P));             // approved fee below the priority fee: refuse
  check("fee rule: with a priority fee, only the network's part of the fee gets the slack", prio,
    outcome(2n * approved, 1n * KAS, approved, P).slice(0, 80));
}

// signAndSubmit will not get as far as a node without the approved fee.
{
  const wallet = getWallet();
  const params = {
    to: wallet.getAddress(),
    amountSompi: "100000000",
    priorityFeeSompi: "0",
    network: wallet.getNetworkId(),
    senderAddress: wallet.getAddress(),
  };
  const outcome = async (fee) => { try { await signAndSubmit(params, fee); return "no throw"; } catch (e) { return e.message; } };
  const missing = await outcome(undefined);
  const junk = await outcome("12.5");
  const number = await outcome(2036);
  check(
    "signAndSubmit: refuses pre-RPC when the approved fee is missing or malformed",
    /approvedFeeSompi must be a string/.test(missing) &&
      /approvedFeeSompi must be a non-negative decimal integer/.test(junk) &&
      /approvedFeeSompi must be a string/.test(number),
    missing,
  );
}

// What the approver is shown for a payload: all of it, never just a size.
{
  const hexOf = (s) => Buffer.from(s, "latin1").toString("hex");
  const text = describePayload(hexOf("hello world"));
  const binary = describePayload("00ff10ABcd");
  const esc = describePayload("1b5b324a"); // ESC [ 2 J — must not reach a terminal as text
  const ok =
    /size:   11 bytes/.test(text) && text.includes('text:   "hello world"') && /sha256: [0-9a-f]{64}/.test(text) &&
    /size:   5 bytes/.test(binary) && /hex:\n    00ff10abcd\n/.test(binary) && !/text:/.test(binary) &&
    /hex:\n    1b5b324a\n/.test(esc) && !esc.includes("\u001b") &&
    /NOT the transaction details/.test(text) && text.endsWith("END OF PAYLOAD");
  check("approval shows the whole payload (text when short and plain, otherwise hex)", ok, text.split("\n")[4]?.trim());

  // The payload is free text from whoever asked for the send. It must not be
  // able to dress itself up as the transaction details.
  const shownAsHex = (s) => { const d = describePayload(hexOf(s)); return /\n  hex:\n/.test(d) && !/\n  text:/.test(d) && !d.includes(s); };
  const forged = "to: kaspatest:bob" + " ".repeat(60) + "amount: 1 KAS";
  const hexOnly =
    shownAsHex(forged) &&                                 // space padding to fake line breaks
    shownAsHex("a  b") &&                                 // any run of spaces
    shownAsHex("x".repeat(121)) &&                        // longer than a line or two
    shownAsHex("see <b>this</b>") &&                      // HTML
    shownAsHex("**to:** bob") && shownAsHex("`to` bob") && shownAsHex("a|b|c") &&   // Markdown
    shownAsHex("![x](http://example.invalid/p.png)") &&   // Markdown image: a client would fetch it
    shownAsHex("line1\nline2") && shownAsHex("tab\there") &&
    !shownAsHex("x".repeat(120)) && !shownAsHex('{"memo":"rent, May"}');           // short plain text stays readable
  check("payload that could imitate the details (long, padded, markup) is shown as hex only", hexOnly);

  // Layout: whatever the payload, the real details are the LAST thing in the
  // preview (directly above the terminal's approval line) and, with a
  // payload, also the first (top of a client dialog).
  const details = ["network: testnet-10", "to:      kaspatest:real", "amount:  5 KAS", "fee:     ~0.002 KAS"];
  const big = "41".repeat(10_000);                        // the largest payload allowed
  const withBig = renderPreview(details, big).split("\n");
  const tail = withBig.slice(-(details.length + 1));
  const head = withBig.slice(1, 1 + details.length);
  const lastPayloadLine = withBig.lastIndexOf("END OF PAYLOAD");
  const layout =
    withBig[0] === "TRANSACTION TO APPROVE" && head.join("|") === details.join("|") &&
    tail.slice(0, details.length).join("|") === details.join("|") &&
    /^payload: 10000 bytes, sha256 [0-9a-f]{64}$/.test(tail[details.length]) &&
    /^TRANSACTION TO APPROVE \(the same details again/.test(withBig[withBig.length - details.length - 2]) &&
    lastPayloadLine > 0 && lastPayloadLine < withBig.length - details.length - 2 &&     // nothing of the payload after the details
    withBig.filter((l) => /^    [0-9a-f]+$/.test(l)).join("").replace(/ /g, "") === big && // every byte is shown
    withBig.every((l) => l.length <= 100);                                            // no line long enough to wrap far
  check("preview layout: details first and last, the whole payload in between", layout,
    `${withBig.length} lines, last: ${withBig[withBig.length - 1]}`);

  const none = renderPreview(details).split("\n");
  check("preview layout: a send without a payload says so",
    none.length === details.length + 1 && none[none.length - 1] === "payload: none" && none[0] === details[0]);
}

// The signing loop itself, with stand-in transactions: order of checks, and
// what each kind of failure is reported as.
{
  const KAS = 100_000_000n;
  const ID = (c) => c.repeat(64);
  const REJECT = "RPC Server (remote error) -> Rejected transaction abc: transaction is not standard: fee too low";
  const mk = (fee, id, submit) => {
    const tx = { feeSompi: fee, signed: 0, submitted: 0 };
    tx.sign = () => { tx.signed++; return id; };
    tx.submit = async () => { tx.submitted++; return submit ? submit() : id; };
    return tx;
  };
  const run = async (txs, approved, prio = 0n) => {
    try { return { ok: await signAndSubmitBuilt(txs, 1n * KAS, approved, prio) }; } catch (e) { return { err: e }; }
  };

  // (a) happy path: every transaction signed then submitted, in order.
  {
    const txs = [mk(1000n, ID("a")), mk(1500n, ID("b")), mk(500n, ID("c"))];
    const r = await run(txs, 3000n);
    check("signing loop: all transactions signed and submitted in order, fees summed",
      r.ok && r.ok.txIds.join() === [ID("a"), ID("b"), ID("c")].join() && r.ok.totalFeeSompi === 3000n &&
        txs.every((t) => t.signed === 1 && t.submitted === 1));
  }
  // (b) the TOTAL fee is checked before the first signature.
  {
    const txs = [mk(1000n, ID("a")), mk(1000n, ID("b")), mk(5000n, ID("c"))]; // 7000 against 3000 approved
    const r = await run(txs, 3000n);
    check("signing loop: fee over the approved amount → nothing is signed, nothing is submitted",
      r.err && /more than double/.test(r.err.message) && /Nothing was signed/.test(r.err.message) &&
        txs.every((t) => t.signed === 0 && t.submitted === 0), r.err?.message.slice(0, 70));
  }
  // (c) no transactions at all is an error, not an empty success.
  {
    const r = await run([], 0n);
    check("signing loop: no transactions built → error", r.err && /no transactions produced/.test(r.err.message));
  }
  // (d) the node says no → a plain failure carrying the node's reason.
  {
    const txs = [mk(1000n, ID("a"), () => { throw new Error(REJECT); })];
    const r = await run(txs, 1000n);
    check("signing loop: an explicit rejection by the node is a plain failure",
      r.err && !(r.err instanceof SubmitOutcomeUnknownError) && r.err.message === REJECT);
  }
  // (e) anything else → outcome unknown. This is the default on purpose.
  for (const [what, detail] of [
    ["a dropped connection", "RPC Server (remote error) -> WebSocket -> WebSocket is not connected"],
    ["a timeout", "submitTransaction timed out after 60000ms"],
    ["an error nobody has seen before", "channel closed"],
    // The node refuses a duplicate, which means the transaction IS in (from
    // an earlier submit whose reply was lost). Not a failed payment.
    ["a rejection saying the transaction is already in the mempool",
      "RPC Server (remote error) -> Rejected transaction abc: transaction abc is already in the mempool"],
    ["a non-Error value", null],
  ]) {
    const txs = [mk(1000n, ID("a"), () => { throw detail === null ? "boom" : new Error(detail); })];
    const r = await run(txs, 1000n);
    check(`signing loop: ${what} during submit → outcome unknown, with the id to check`,
      r.err instanceof SubmitOutcomeUnknownError && r.err.txId === ID("a") && r.err.earlierTxIds.length === 0 &&
        /Do NOT send again/.test(r.err.message), r.err?.message.slice(0, 60));
  }
  // (f) second of three fails: the first is already out, the third is never touched.
  {
    const lost = [mk(1000n, ID("a")), mk(1000n, ID("b"), () => { throw new Error("socket hang up"); }), mk(1000n, ID("c"))];
    const r1 = await run(lost, 3000n);
    const rejected = [mk(1000n, ID("a")), mk(1000n, ID("b"), () => { throw new Error(REJECT); }), mk(1000n, ID("c"))];
    const r2 = await run(rejected, 3000n);
    check("signing loop: failure on the 2nd of 3 names the one already broadcast and stops",
      r1.err instanceof SubmitOutcomeUnknownError && r1.err.txId === ID("b") && r1.err.earlierTxIds.join() === ID("a") &&
        lost[2].signed === 0 && lost[2].submitted === 0 &&
        !(r2.err instanceof SubmitOutcomeUnknownError) && /partially completed\. 1 tx\(s\) broadcast/.test(r2.err.message) &&
        r2.err.message.includes(ID("a")) && rejected[2].signed === 0,
      r2.err?.message.slice(0, 70));
  }
  // (g) what counts as "the node said no".
  check("explicit rejection is recognised narrowly",
    isExplicitRejection(REJECT) &&
      isExplicitRejection("Rejected transaction abc: one of the transaction inputs spends an immature UTXO") &&
      !isExplicitRejection("RPC Server (remote error) -> WebSocket disconnected") &&
      !isExplicitRejection("Rejected transaction abc: connection reset") &&   // ambiguous wording → unknown
      !isExplicitRejection("Rejected transaction abc: transaction abc is already in the mempool") &&
      !isExplicitRejection("Rejected transaction abc: transaction abc was already accepted by the consensus") &&
      !isExplicitRejection("") && !isExplicitRejection("internal error"));
}

// A lost reply while handing a signed transaction to the node is "unknown",
// not "failed": the message must carry the id to check and warn off a retry.
{
  const e = new SubmitOutcomeUnknownError("ab".repeat(32), ["cd".repeat(32)], "WebSocket disconnected");
  const ok =
    e instanceof Error && e.txId === "ab".repeat(32) &&
    /may or may not have been accepted/.test(e.message) && /Do NOT send again/.test(e.message) &&
    e.message.includes("ab".repeat(32)) && e.message.includes("cd".repeat(32)) &&
    isTransportFailure("RPC Server (remote error) -> WebSocket disconnected") &&
    isTransportFailure("RPC Server (remote error) -> WebSocket -> WebSocket is not connected") &&
    isTransportFailure("submitTransaction timed out after 60000ms") &&
    !isTransportFailure("Rejected transaction abc: transaction is not standard: fee too low") &&
    !isTransportFailure("Storage mass exceeds maximum");
  check("lost reply during submit is reported as outcome unknown, with the transaction id", ok);
}

// The test-only switch that fakes broadcasts must not start against a real
// endpoint: there every approved send would report success and send nothing.
{
  const run = (endpoint) => spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("./dist/services/setup.js"); await import("./dist/services/transaction.js"); console.log("LOADED");'],
    { env: hermeticEnv({ KASPA_TEST_MOCK_TXSERVICE: "1", KASPA_ENDPOINT: endpoint, KASPA_BORSH_ENDPOINT: endpoint }), encoding: "utf8" },
  );
  const real = run("ws://127.0.0.1:17210");
  const dead = run("ws://127.0.0.1:1");
  // Sends faked while balances come from a real node would be the worst mix.
  const mixed = (queries, sends) => spawnSync(
    process.execPath,
    ["--input-type=module", "-e", 'await import("./dist/services/setup.js"); await import("./dist/services/transaction.js"); console.log("LOADED");'],
    { env: hermeticEnv({ KASPA_TEST_MOCK_TXSERVICE: "1", KASPA_ENDPOINT: queries, KASPA_BORSH_ENDPOINT: sends }), encoding: "utf8" },
  );
  const realQueries = mixed("ws://127.0.0.1:17210", "ws://127.0.0.1:1");
  const realSends = mixed("ws://127.0.0.1:1", "ws://127.0.0.1:17210");
  const refused = (r) => r.status !== 0 && /test-only switch that fakes broadcasts/.test(r.stderr) && !/LOADED/.test(r.stdout);
  check(
    "mock transaction switch is refused unless every node endpoint is the dead test endpoint",
    refused(real) && refused(realQueries) && refused(realSends) && dead.status === 0 && /LOADED/.test(dead.stdout),
    `real: exit ${real.status}; real queries only: exit ${realQueries.status}; real sends only: exit ${realSends.status}; test endpoint: exit ${dead.status}`,
  );
}

clearWalletInstance();

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
