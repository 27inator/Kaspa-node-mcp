/**
 * Phase 3e tests: confirmations module + approval resolver +
 * two-step send/confirm flow.
 *
 * Coverage:
 *   - confirmations.ts: createPending → token+digest+expires; consumePending
 *     atomic delete; expiry; sweep.
 *   - approval.ts resolver: elicit-approved, elicit-declined,
 *     elicit-unsupported→tty-match, ...→tty-mismatch, ...→no-channel.
 *   - confirmSendTransactionHandler: token unknown/expired/used returns
 *     generic error; token format invalid same; happy path with mocked
 *     channel + mocked submit; decline/mismatch refuses; submit-failure
 *     does not retain entry.
 *   - Cross-instance singleton: two separate "pretend McpServer scopes"
 *     in the same process see the same pending map (proves the property
 *     HTTP per-request McpServer instances need).
 */

import { setTimeout as sleep } from "node:timers/promises";

// Temp HOME, no inherited KASPA_* variables, dead node endpoints.
const TMP_HOME = (await import("./hermetic-env.mjs")).applyHermeticEnv();
delete process.env.KASPA_WALLET_PASSWORD;
delete process.env.KASPA_MNEMONIC;
delete process.env.KASPA_PRIVATE_KEY;
process.env.KASPA_ENABLE_SIGNING = "1";
// Set a known mnemonic so the wallet activates without TTY/file unlock.
process.env.KASPA_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
process.env.KASPA_NETWORK = "testnet-12";
// Phase 5: raise the per-process signing rate limit well above what the
// confirmations test exercises (~10 confirm calls in milliseconds). The
// default 5-capacity bucket would otherwise starve the test. Dedicated
// rate-limit coverage lives in test-audit-rate-limit.mjs.
process.env.KASPA_SIGNING_RATE_CAPACITY = "10000";
process.env.KASPA_SIGNING_RATE_REFILL_PER_SEC = "10000";

await import("./dist/services/setup.js");

const {
  createPending,
  consumePending,
  expireSweep,
  _resetForTests: resetConfirms,
  _pendingSize,
} = await import("./dist/services/confirmations.js");
const { resolveApproval, makeApprovalChannel } = await import("./dist/services/approval.js");
const { confirmSendTransactionHandler, waitForSendsInFlight } = await import("./dist/tools/wallet-tools.js");
const { SubmitOutcomeUnknownError, renderPreview } = await import("./dist/services/transaction.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

const sampleParams = () => ({
  to: "kaspatest:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9ssxd5s7gn",
  amountSompi: "100000000",
  priorityFeeSompi: "0",
  network: "testnet-12",
  senderAddress: "kaspatest:qqd6e65yefepe9wk0m9vuxdufxd80sphy67gwwd0vdaumzdt4tc9ssxd5s7gn",
});

function bodyOf(r) { return r.content[0].text; }
function isErr(r) { return r.isError === true; }

try {
  // ────────────────────────────────────────────────────────────────────
  // confirmations.ts unit tests
  // ────────────────────────────────────────────────────────────────────
  {
    resetConfirms();
    const { token, digest, expiresAt } = createPending(sampleParams(), "1234", "preview text");
    const ok =
      /^[0-9a-f]{32}$/.test(token) &&
      /^[0-9a-f]{8}$/.test(digest) &&
      expiresAt > Date.now() + 4 * 60_000 &&
      expiresAt < Date.now() + 6 * 60_000 &&
      _pendingSize() === 1;
    check("createPending: 32-hex token, 8-hex digest, ~5min TTL, 1 entry", ok,
      `tokenLen=${token.length} digestLen=${digest.length} ttl=${expiresAt - Date.now()}`);
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview");
    const first = consumePending(token);
    const second = consumePending(token);
    const ok = first !== null && second === null && _pendingSize() === 0;
    check("consumePending: returns entry once, then null (single-use, deleted)", ok,
      `first=${first !== null} second=${second === null} size=${_pendingSize()}`);
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview", 50 /* ms TTL */);
    await sleep(80);
    const result = consumePending(token);
    const ok = result === null && _pendingSize() === 0;
    check("expired token: consume returns null and entry is gone", ok);
  }

  {
    resetConfirms();
    const { token: t1 } = createPending(sampleParams(), "1234", "p1", 50);
    const { token: t2 } = createPending(sampleParams(), "1234", "p2", 5_000);
    await sleep(80);
    const removed = expireSweep();
    const ok = removed === 1 && _pendingSize() === 1 && consumePending(t1) === null && consumePending(t2) !== null;
    check("expireSweep: removes only expired entries", ok,
      `removed=${removed} t1=${consumePending(t1) === null} t2=${consumePending(t2) !== null}`);
  }

  // ────────────────────────────────────────────────────────────────────
  // approval.ts resolver
  // ────────────────────────────────────────────────────────────────────
  function mockChannel({ elicit, ttyAvailable = false, ttyResponse = "", ttyThrows = false, seen = {} }) {
    return {
      tryElicit: async (preview, digest) => { seen.elicit = { preview, digest }; return elicit; },
      isTtyAvailable: () => ttyAvailable,
      promptTty: async (prompt) => {
        seen.ttyPrompt = prompt;
        if (ttyThrows) throw new Error("tty failure");
        return ttyResponse;
      },
    };
  }

  // The terminal prompt is the only thing a human sees on that channel, so
  // it has to contain the transaction itself — not just the digest to type.
  {
    const preview = "network: testnet-12\nto:      kaspatest:qqexample\namount:  1.5 KAS (150000000 sompi)";
    const seen = {};
    const r = await resolveApproval(
      mockChannel({ elicit: "unsupported", ttyAvailable: true, ttyResponse: "APPROVE abc12345", seen }),
      preview, "abc12345"
    );
    const p = seen.ttyPrompt ?? "";
    check("resolver: the terminal prompt shows the whole preview, then the phrase to type",
      r.approved === true && p.includes(preview) && p.includes("APPROVE abc12345") &&
        p.indexOf(preview) < p.indexOf("APPROVE abc12345") && seen.elicit?.preview === preview,
      JSON.stringify(p.slice(0, 60)));
  }
  // A payload is free text chosen by whoever asked for the send. However
  // long it is, and whatever it says, the lines directly above the place
  // where the human types must be the real transaction details.
  {
    const details = [
      "network: testnet-12",
      "to:      kaspatest:qqthe-real-recipient",
      "amount:  999 KAS (99900000000 sompi)",
      "fee:     ~0.002 KAS (203600 sompi)",
    ];
    const fake = "to: kaspatest:qqsomeone-harmless" + " ".repeat(70) + "amount: 1 KAS";
    const payload = Buffer.from(fake.repeat(40), "latin1").toString("hex"); // ~4.5 kB of forged text
    const seen = {};
    await resolveApproval(
      mockChannel({ elicit: "unsupported", ttyAvailable: true, ttyResponse: "no", seen }),
      renderPreview(details, payload), "abc12345"
    );
    const lines = (seen.ttyPrompt ?? "").split("\n");
    const typeLine = lines.findIndex((l) => l.startsWith("Type APPROVE abc12345"));
    const above = lines.slice(0, typeLine).filter((l) => l !== "");
    const lastScreen = above.slice(-(details.length + 2));   // header, details, payload summary
    check("resolver: with a long forged payload, the real details sit directly above the approval line",
      typeLine > 0 &&
        /^TRANSACTION TO APPROVE/.test(lastScreen[0]) &&
        lastScreen.slice(1, 1 + details.length).join("|") === details.join("|") &&
        /^payload: \d+ bytes, sha256 [0-9a-f]{64}$/.test(lastScreen[lastScreen.length - 1]) &&
        !(seen.ttyPrompt ?? "").includes("someone-harmless") &&          // the forged text never appears as text
        // Between the repeated header and the approval line there is nothing
        // but the details: no payload line can follow them.
        lines.slice(lines.lastIndexOf(lastScreen[0]) + 1, typeLine).filter((l) => l !== "").join("|") ===
          lastScreen.slice(1).join("|") &&
        lines.lastIndexOf("END OF PAYLOAD") < lines.lastIndexOf(lastScreen[0]),
      `${lines.length} lines; above the prompt: ${JSON.stringify(lastScreen[2])}`);
  }
  // Typing just the digest, or the phrase with something extra, approves nothing.
  {
    const answers = ["abc12345", "approve abc12345", "APPROVE abc12345 yes", "APPROVE", "", "y"];
    const outcomes = [];
    for (const a of answers) {
      const r = await resolveApproval(
        mockChannel({ elicit: "unsupported", ttyAvailable: true, ttyResponse: a }),
        "preview", "abc12345"
      );
      outcomes.push(r.approved === false && r.reason === "tty_mismatch");
    }
    check("resolver: only the exact phrase approves", outcomes.every(Boolean), outcomes.join(","));
  }
  // HTTP mode: the channel must not even try to ask the client.
  {
    let asked = false;
    const fakeServer = { server: { elicitInput: async () => { asked = true; return { action: "accept", content: { confirmed: true } }; } } };
    const off = await makeApprovalChannel(fakeServer, { elicitation: false }).tryElicit("p", "d");
    const on = await makeApprovalChannel(fakeServer, { elicitation: true }).tryElicit("p", "d");
    check("approval channel: enabled asks the client; disabled answers 'unsupported' (HTTP mode)",
      off === "unsupported" && asked === true && on?.approved === true,
      `off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    asked = false;
    await makeApprovalChannel(fakeServer, { elicitation: false }).tryElicit("p", "d");
    check("approval channel: with elicitation disabled the client is not contacted", asked === false);
  }
  // A client answer that is anything other than an explicit accept + true is not approval.
  {
    const answers = [
      { action: "accept", content: { confirmed: false } },
      { action: "accept", content: {} },
      { action: "accept", content: { confirmed: "true" } },
      { action: "decline", content: { confirmed: true } },
      { action: "cancel" },
      null,
    ];
    const outs = [];
    for (const a of answers) {
      const ch = makeApprovalChannel({ server: { elicitInput: async () => a } });
      const r = await ch.tryElicit("p", "d");
      outs.push(r !== "unsupported" && r.approved === false);
    }
    check("approval channel: only action=accept with confirmed===true approves", outs.every(Boolean), outs.join(","));
  }

  {
    const r = await resolveApproval(
      mockChannel({ elicit: { approved: true } }),
      "preview", "abc12345"
    );
    check("resolver: elicit accept → approved via elicitation",
      r.approved === true && r.method === "elicitation");
  }
  {
    const r = await resolveApproval(
      mockChannel({ elicit: { approved: false } }),
      "preview", "abc12345"
    );
    check("resolver: elicit decline → declined",
      r.approved === false && r.reason === "declined");
  }
  {
    const r = await resolveApproval(
      mockChannel({ elicit: "unsupported", ttyAvailable: true, ttyResponse: "APPROVE abc12345" }),
      "preview", "abc12345"
    );
    check("resolver: elicit unsupported + tty exact match → approved via tty",
      r.approved === true && r.method === "tty");
  }
  {
    const r = await resolveApproval(
      mockChannel({ elicit: "unsupported", ttyAvailable: true, ttyResponse: "APPROVE wrong" }),
      "preview", "abc12345"
    );
    check("resolver: tty phrase mismatch → tty_mismatch",
      r.approved === false && r.reason === "tty_mismatch");
  }
  {
    const r = await resolveApproval(
      mockChannel({ elicit: "unsupported", ttyAvailable: false }),
      "preview", "abc12345"
    );
    check("resolver: no elicit + no tty → no_channel",
      r.approved === false && r.reason === "no_channel");
  }
  {
    const r = await resolveApproval(
      mockChannel({ elicit: "unsupported", ttyAvailable: true, ttyThrows: true }),
      "preview", "abc12345"
    );
    check("resolver: tty throws → tty_failed",
      r.approved === false && r.reason === "tty_failed");
  }

  // ────────────────────────────────────────────────────────────────────
  // confirmSendTransactionHandler: token validation + happy path
  // ────────────────────────────────────────────────────────────────────
  {
    resetConfirms();
    const channel = mockChannel({ elicit: { approved: true } });
    const r = await confirmSendTransactionHandler(
      { confirm_token: "not-hex" },
      { channel, submit: async () => ({ txId: "x", fee: "0", totalTransactions: 1 }) },
    );
    const ok = isErr(r) && bodyOf(r).includes("unknown, expired, or already used");
    check("confirm: bad-format token → generic error", ok, bodyOf(r).slice(0, 120));
  }

  {
    resetConfirms();
    const channel = mockChannel({ elicit: { approved: true } });
    const r = await confirmSendTransactionHandler(
      { confirm_token: "0".repeat(32) }, // valid format, not in map
      { channel, submit: async () => ({ txId: "x", fee: "0", totalTransactions: 1 }) },
    );
    const ok = isErr(r) && bodyOf(r).includes("unknown, expired, or already used");
    check("confirm: unknown token → generic error", ok);
  }

  {
    resetConfirms();
    const { token, digest } = createPending(sampleParams(), "1234", "preview");
    const channel = mockChannel({ elicit: { approved: true } });
    let submitArgs;
    let submitFee;
    const r = await confirmSendTransactionHandler(
      { confirm_token: token },
      {
        channel,
        submit: async (params, approvedFee) => {
          submitArgs = params;
          submitFee = approvedFee;
          return { txId: "0xfeedface", fee: "0.0001", totalTransactions: 1 };
        },
      },
    );
    const parsed = JSON.parse(bodyOf(r));
    const ok =
      !isErr(r) &&
      parsed.status === "submitted" &&
      parsed.mock === undefined &&
      parsed.txId === "0xfeedface" &&
      parsed.approvalMethod === "elicitation" &&
      parsed.digest === digest &&
      submitArgs?.to === sampleParams().to &&
      submitFee === "1234" &&  // the fee from the approved preview reaches the signer
      _pendingSize() === 0;  // single-use deletion
    check("confirm: happy path → submit invoked, entry deleted, txId returned", ok,
      `status=${parsed.status} method=${parsed.approvalMethod} sizeAfter=${_pendingSize()}`);
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview");
    // Decline path
    const channel = mockChannel({ elicit: { approved: false } });
    let submitCalled = false;
    const r = await confirmSendTransactionHandler(
      { confirm_token: token },
      {
        channel,
        submit: async () => { submitCalled = true; return { txId: "x", fee: "0", totalTransactions: 1 }; },
      },
    );
    const ok = isErr(r) && bodyOf(r).includes("not approved") && !submitCalled && _pendingSize() === 0;
    check("confirm: decline → no submit, entry deleted (single-use)", ok,
      `submitCalled=${submitCalled} sizeAfter=${_pendingSize()}`);
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview");
    // Submit failure: signAndSubmit throws
    const channel = mockChannel({ elicit: { approved: true } });
    const r = await confirmSendTransactionHandler(
      { confirm_token: token },
      { channel, submit: async () => { throw new Error("simulated submit failure"); } },
    );
    const ok = isErr(r) && bodyOf(r).includes("submit failed") && _pendingSize() === 0;
    check("confirm: submit failure → entry deleted, error returned", ok);
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview");
    // The reply was lost after the transaction was handed over: not a plain failure.
    const channel = mockChannel({ elicit: { approved: true } });
    const txId = "ab".repeat(32);
    const earlier = "cd".repeat(32);
    const r = await confirmSendTransactionHandler(
      { confirm_token: token },
      { channel, submit: async () => { throw new SubmitOutcomeUnknownError(txId, [earlier], "WebSocket disconnected"); } },
    );
    const parsed = JSON.parse(bodyOf(r));
    const ok = isErr(r) && parsed.outcome === "unknown" && parsed.txId === txId &&
      Array.isArray(parsed.earlierTxIds) && parsed.earlierTxIds.join() === earlier &&
      /Do NOT send again/.test(parsed.error) && !/submit failed/.test(parsed.error) && _pendingSize() === 0;
    check("confirm: lost reply → outcome unknown with the transaction id, not 'submit failed'", ok, parsed.error?.slice(0, 60));
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview");
    // Test-only mock results must never read as a real broadcast.
    const channel = mockChannel({ elicit: { approved: true } });
    const r = await confirmSendTransactionHandler(
      { confirm_token: token },
      { channel, submit: async () => ({ txId: "0xmocktx1", fee: "0", totalTransactions: 1, mock: true }) },
    );
    const parsed = JSON.parse(bodyOf(r));
    check("confirm: a mock result is labelled, never 'submitted'",
      parsed.status === "mock_not_broadcast" && parsed.mock === true, `status=${parsed.status}`);
  }

  // Shutdown waits for a send that has been approved until its outcome has
  // been recorded (waitForSendsInFlight), and for nothing else.
  {
    resetConfirms();
    const t0 = Date.now();
    const idle = await waitForSendsInFlight(1000);
    const idleMs = Date.now() - t0;
    const { token } = createPending(sampleParams(), "1234", "preview");
    const channel = mockChannel({ elicit: { approved: true } });
    let submitDoneAt = 0;
    const started = Date.now();
    const call = confirmSendTransactionHandler(
      { confirm_token: token },
      { channel, submit: async () => {
        await sleep(300);
        submitDoneAt = Date.now();
        return { txId: "ab".repeat(32), fee: "0", totalTransactions: 1, mock: true };
      } },
    );
    await sleep(30);                                        // the approval reaches the signing step
    const tooShort = await waitForSendsInFlight(50);        // gives up: reports one unfinished
    const left = await waitForSendsInFlight(5000);
    const drainedAt = Date.now();
    await call;
    check("shutdown wait: returns at once when idle, and waits for an approved send until it has finished",
      idle === 0 && idleMs < 100 && tooShort === 1 && left === 0 && submitDoneAt > 0 &&
        drainedAt >= submitDoneAt && drainedAt - started < 2000,
      `idle=${idle} (${idleMs}ms) short-wait=${tooShort} left=${left} waited=${drainedAt - started}ms`);
  }
  {
    resetConfirms();
    let submitted = false;
    const declined = createPending(sampleParams(), "1234", "preview");
    await confirmSendTransactionHandler(
      { confirm_token: declined.token },
      { channel: mockChannel({ elicit: { approved: false } }), submit: async () => { submitted = true; return {}; } },
    );
    const refused = createPending(sampleParams(), "1234", "preview");
    const r = await confirmSendTransactionHandler(
      { confirm_token: refused.token },
      { channel: mockChannel({ elicit: { approved: true } }), submit: async () => { throw new Error("Rejected transaction abc: fee too low"); } },
    );
    check("shutdown wait: a declined send and a send the node refused leave nothing in flight",
      submitted === false && isErr(r) && (await waitForSendsInFlight(1000)) === 0);
  }

  {
    resetConfirms();
    const { token } = createPending(sampleParams(), "1234", "preview");
    const channel = mockChannel({ elicit: { approved: true } });
    const submit = async () => ({ txId: "x", fee: "0", totalTransactions: 1 });
    // First confirm consumes
    await confirmSendTransactionHandler({ confirm_token: token }, { channel, submit });
    // Second confirm with same token must fail
    const r2 = await confirmSendTransactionHandler({ confirm_token: token }, { channel, submit });
    const ok = isErr(r2) && bodyOf(r2).includes("unknown, expired, or already used");
    check("confirm: token reuse → generic error", ok);
  }

  // ────────────────────────────────────────────────────────────────────
  // Cross-McpServer singleton: simulate two HTTP /mcp requests
  // (each gets its own McpServer instance) sharing the pending map.
  // We use the registered tool registration path for both, registering
  // tools twice on two different fake-server objects. Both registrations
  // close over the same imported confirmations module.
  // ────────────────────────────────────────────────────────────────────
  {
    resetConfirms();
    // "Server A" creates an entry directly via createPending — same as
    // what kaspa_send_transaction does internally.
    const { token } = createPending(sampleParams(), "1234", "preview from server A");
    // "Server B" runs the confirm handler. The pending map is module-
    // singleton, so the entry created in Server A's scope must be visible
    // here. If we'd made the map per-McpServer, this would fail.
    const channel = mockChannel({ elicit: { approved: true } });
    const r = await confirmSendTransactionHandler(
      { confirm_token: token },
      { channel, submit: async () => ({ txId: "0xcafebabe", fee: "0.0001", totalTransactions: 1 }) },
    );
    const parsed = JSON.parse(bodyOf(r));
    const ok = !isErr(r) && parsed.txId === "0xcafebabe";
    check("singleton: entry created in scope A is consumable from scope B", ok,
      `txId=${parsed.txId}`);
  }
} finally {
  try { (await import("node:fs")).rmSync(TMP_HOME, { recursive: true, force: true }); } catch { /* */ }
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
