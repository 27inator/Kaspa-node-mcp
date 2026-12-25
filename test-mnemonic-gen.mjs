/**
 * Phase 3b smoke test: kaspa_generate_mnemonic redesign.
 *
 * In-process tests that swap the TTY ops layer so we can prove:
 *   - The mnemonic ONLY reaches the writeMnemonic channel.
 *   - The tool result NEVER contains the mnemonic phrase.
 *   - The fingerprint returned to the model is address-derived (public),
 *     not mnemonic-derived (secret).
 *   - Refusal paths fire BEFORE any file write or display:
 *       no-tty, existing-wallet, empty-password.
 *   - "saved-but-not-displayed" path fires when writeMnemonic throws after
 *     a successful encrypt+write.
 *
 * Runs entirely in-process (no spawned server, no MCP transport). Tests
 * call generateMnemonicHandler() directly with the TTY seam swapped via
 * _setTtyImplForTests().
 */

import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

// ── Setup that must run BEFORE the modules under test are imported. ───
// HOME determines the wallet-store directory (computed at import time).
// Temp HOME, no inherited KASPA_* variables, dead node endpoints. The
// handler never guesses a network, so the suite names one; the checks about
// "no network known" unset it themselves.
const SUITE_NETWORK = "testnet-10";
const TMP_HOME = (await import("./hermetic-env.mjs")).applyHermeticEnv({ KASPA_NETWORK: SUITE_NETWORK });
// Don't inherit any KASPA_* config that could accidentally satisfy
// preconditions other tests rely on the absence of.
delete process.env.KASPA_WALLET_PASSWORD;
delete process.env.KASPA_MNEMONIC;
delete process.env.KASPA_PRIVATE_KEY;
// Policy parses on first import; setup mode must be on for the handler
// itself doesn't require it (it's the registration gate that does), but
// we leave it on for consistency with how production runs the handler.
process.env.KASPA_ENABLE_WALLET_SETUP = "1";

// WebSocket polyfill must load before kaspa-wasm.
await import("./dist/services/setup.js");

const { generateMnemonicHandler, networkForNewWallet, registerWalletTools } = await import("./dist/tools/wallet-tools.js");
const { _setTtyImplForTests, _resetTtyImpl } = await import("./dist/services/tty.js");
const { walletFileExists, getWalletFilePath, loadEncryptedWallet } =
  await import("./dist/services/wallet-store.js");
const { isWalletConfigured, getWallet, clearWalletInstance } =
  await import("./dist/services/wallet.js");
const { saveEncryptedWallet: saveWalletFile } = await import("./dist/services/wallet-store.js");
const realTty = await import("./dist/services/tty.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

const BIP39_WORD_RE = /\b[a-z]{3,8}(?:\s+[a-z]{3,8}){11}\b|\b[a-z]{3,8}(?:\s+[a-z]{3,8}){23}\b/;

function bodyOf(result) {
  return result.content[0].text;
}

function isErr(result) {
  return result.isError === true;
}

function freshTtyMock() {
  const captured = { writes: [], passwordPrompts: 0 };
  const impl = {
    isTtyAvailable: () => true,
    promptPassword: async () => {
      captured.passwordPrompts++;
      return "test-password-12345";
    },
    promptLine: async () => "",
    writeMnemonic: async (text) => {
      captured.writes.push(text);
    },
  };
  return { captured, impl };
}

function cleanupWalletFile() {
  try {
    rmSync(getWalletFilePath(), { force: true });
  } catch { /* */ }
  clearWalletInstance();
}

try {
  // ────────────────────────────────────────────────────────────────────
  // Test 0: nothing says which network → refuse, create nothing. This runs
  // first, while no node has reported a network to this process. The
  // network is written into the wallet file, so it must never be a guess.
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { impl, captured } = freshTtyMock();
    _setTtyImplForTests(impl);
    delete process.env.KASPA_NETWORK;
    const result = await generateMnemonicHandler({});
    process.env.KASPA_NETWORK = SUITE_NETWORK;
    _resetTtyImpl();
    const body = bodyOf(result);
    check("handler called with no network known: refused, no file, no prompt, nothing displayed",
      isErr(result) && /network for the new wallet is not known/.test(body) && /No wallet was created/.test(body) &&
        !walletFileExists() && captured.passwordPrompts === 0 && captured.writes.length === 0 && !isWalletConfigured(),
      body.replace(/\s+/g, " ").slice(0, 110));
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 1: no TTY → refuse without writing or displaying
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { impl } = freshTtyMock();
    impl.isTtyAvailable = () => false;
    _setTtyImplForTests(impl);
    const result = await generateMnemonicHandler({});
    _resetTtyImpl();

    const body = bodyOf(result);
    const ok =
      isErr(result) &&
      /\/dev\/tty unavailable/i.test(body) &&
      !walletFileExists() &&
      !BIP39_WORD_RE.test(body);
    check("no TTY: refused, no file written, no words leaked", ok, body.slice(0, 120));
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 2: existing wallet file → refuse, file untouched, no words
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    // Write a sentinel file
    const { saveEncryptedWallet } = await import("./dist/services/wallet-store.js");
    saveEncryptedWallet(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
      "old-pw",
      "testnet-12",
      0,
    );
    const before = readFileSync(getWalletFilePath());

    const { impl } = freshTtyMock();
    _setTtyImplForTests(impl);
    const result = await generateMnemonicHandler({});
    _resetTtyImpl();

    const after = readFileSync(getWalletFilePath());
    const body = bodyOf(result);
    const ok =
      isErr(result) &&
      /would be overwritten/i.test(body) &&
      /mv .+\.bak/.test(body) &&
      Buffer.compare(before, after) === 0 &&
      !BIP39_WORD_RE.test(body);
    check(
      "existing wallet: refused, file unchanged, recovery hint shown",
      ok,
      body.slice(0, 160),
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 3: empty password from TTY → refuse, no file written, no words
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { impl } = freshTtyMock();
    impl.promptPassword = async () => "";
    _setTtyImplForTests(impl);
    const result = await generateMnemonicHandler({});
    _resetTtyImpl();

    const body = bodyOf(result);
    const ok =
      isErr(result) &&
      /no password provided/i.test(body) &&
      !walletFileExists() &&
      !BIP39_WORD_RE.test(body);
    check("empty password: refused, no file, no leak", ok, body.slice(0, 120));
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 4: happy path — words ONLY on TTY, fingerprint is address-derived,
  //         file is decryptable, wallet is activated
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { captured, impl } = freshTtyMock();
    _setTtyImplForTests(impl);
    const result = await generateMnemonicHandler({ wordCount: 24, network: "testnet-12" });
    _resetTtyImpl();

    const body = bodyOf(result);
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = null; }

    // (a) result has the right shape and no mnemonic
    const shapeOk =
      !isErr(result) &&
      parsed?.status === "saved" &&
      parsed?.network === "testnet-12" &&
      typeof parsed?.address === "string" &&
      typeof parsed?.fingerprint === "string" &&
      /^[0-9a-f]{16}$/.test(parsed.fingerprint) &&
      !BIP39_WORD_RE.test(body);

    // (b) words went to writeMnemonic exactly once. Count 12 or 24 entries
    //     of the form `<n>. <word>` in the display rather than relying on
    //     a contiguous-words regex (the columnar layout breaks adjacency).
    let mnemonicWordCount = 0;
    if (captured.writes[0]) {
      for (const _ of captured.writes[0].matchAll(/\b\d+\.\s+[a-z]+/g)) {
        mnemonicWordCount++;
      }
    }
    const ttyOk =
      captured.writes.length === 1 &&
      (mnemonicWordCount === 12 || mnemonicWordCount === 24) &&
      captured.writes[0].includes(parsed.address);

    // (c) fingerprint is address-derived, NOT mnemonic-derived
    const expectedFp = createHash("sha256")
      .update(`${parsed.network}:${parsed.address}`)
      .digest("hex")
      .slice(0, 16);
    const fpOk = parsed.fingerprint === expectedFp;

    // (d) file decrypts with the test password
    let decryptOk = false;
    let decryptedAddress = null;
    try {
      const dec = loadEncryptedWallet("test-password-12345");
      decryptOk = typeof dec.mnemonic === "string" && dec.mnemonic.split(/\s+/).length === 24;
      // Re-derive address from the decrypted mnemonic
      const { KaspaWallet } = await import("./dist/services/wallet.js");
      const wallet = KaspaWallet.fromMnemonic(dec.mnemonic, "testnet-12", 0);
      decryptedAddress = wallet.getAddress();
    } catch { /* */ }
    const fileOk = decryptOk && decryptedAddress === parsed.address;

    // (e) wallet is activated
    const activatedOk = isWalletConfigured() && getWallet().getAddress() === parsed.address;

    check(
      "happy path: shape ok, no mnemonic in result, fingerprint address-derived",
      shapeOk && fpOk && !BIP39_WORD_RE.test(body),
      `shape=${shapeOk} fp=${fpOk}`,
    );
    check(
      "happy path: mnemonic written to writeMnemonic only",
      ttyOk,
      `writes=${captured.writes.length} words=${mnemonicWordCount} addrInTty=${captured.writes[0]?.includes(parsed.address)}`,
    );
    check("happy path: file decrypts to same address", fileOk, `decryptedAddr=${decryptedAddress}`);
    check("happy path: wallet activated", activatedOk);

    // (f) Real leak detection: extract the mnemonic words IN ORDER from
    //     the TTY display (numbered "<n>. <word>" entries) and check that
    //     no 4-word sequence from the original phrase appears in the tool
    //     result body. A real leak would include a contiguous run; an
    //     individual common word ("right", "down", etc.) appearing in
    //     both the BIP39 list and our message text is just coincidence.
    if (captured.writes[0]) {
      const ordered = new Array(24);
      for (const m of captured.writes[0].matchAll(/\b(\d+)\.\s+([a-z]+)/g)) {
        ordered[parseInt(m[1], 10) - 1] = m[2];
      }
      let leakedSeq = null;
      for (let i = 0; i + 3 < ordered.length; i++) {
        if (!ordered[i] || !ordered[i+1] || !ordered[i+2] || !ordered[i+3]) continue;
        const seq = `${ordered[i]} ${ordered[i+1]} ${ordered[i+2]} ${ordered[i+3]}`;
        if (body.includes(seq)) { leakedSeq = seq; break; }
      }
      check(
        "happy path: no mnemonic-word sequence leaks into tool result",
        leakedSeq === null,
        leakedSeq ? `leakedSeq="${leakedSeq}"` : `extracted=${ordered.filter(Boolean).length}`,
      );
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // Test 5: writeMnemonic fails after file write → "saved-but-not-displayed"
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { impl } = freshTtyMock();
    let attempted = "";
    impl.writeMnemonic = async (text) => { attempted = text; throw new Error("simulated tty failure"); };
    _setTtyImplForTests(impl);
    const result = await generateMnemonicHandler({});
    _resetTtyImpl();

    const body = bodyOf(result);
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    // The words the handler tried to display, in order; no run of four of
    // them may appear in what went back to the model.
    const words = [];
    for (const m of attempted.matchAll(/\b(\d+)\.\s+([a-z]+)/g)) words[parseInt(m[1], 10) - 1] = m[2];
    let leaked = false;
    for (let i = 0; i + 3 < words.length; i++) {
      if (body.includes(`${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]}`)) leaked = true;
    }
    const checks = {
      isErr: isErr(result),
      status: parsed?.status === "saved-but-not-displayed",
      fileExists: walletFileExists(),
      hasDisplayedWarning: /could NOT be displayed/i.test(parsed?.warning ?? ""),
      hasMvHint: /mv .+\.bak/.test(parsed?.warning ?? ""),
      wordsWereGenerated: words.filter(Boolean).length === 24,
      noWordsInResult: !leaked && !BIP39_WORD_RE.test(body),
    };
    const ok = Object.values(checks).every(Boolean);
    check(
      "writeMnemonic fails: file written, explicit warning, no words in result",
      ok,
      Object.entries(checks).map(([k, v]) => `${k}=${v}`).join(" "),
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Two overlapping generate calls. Both pass the "no wallet file yet"
  // check, then both wait for a password. Exactly one wallet may result:
  // the later write must fail, not replace a wallet whose words were
  // already shown.
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { captured, impl } = freshTtyMock();
    let release;
    const gate = new Promise((r) => { release = r; });
    impl.promptPassword = async () => { captured.passwordPrompts++; await gate; return "test-password-12345"; };
    _setTtyImplForTests(impl);
    const a = generateMnemonicHandler({ network: "testnet-12" });
    const b = generateMnemonicHandler({ network: "testnet-12" });
    while (captured.passwordPrompts < 2) await new Promise((r) => setTimeout(r, 5));
    release();
    const outcomes = await Promise.allSettled([a, b]);
    _resetTtyImpl();

    const saved = [];
    const refused = [];
    for (const o of outcomes) {
      if (o.status === "rejected") { refused.push("THREW: " + String(o.reason?.message ?? o.reason)); continue; }
      const body = bodyOf(o.value);
      if (!isErr(o.value) && JSON.parse(body).status === "saved") saved.push(JSON.parse(body));
      else refused.push(body);
    }
    let fileAddress = null;
    try {
      const dec = loadEncryptedWallet("test-password-12345");
      const { KaspaWallet } = await import("./dist/services/wallet.js");
      fileAddress = KaspaWallet.fromMnemonic(dec.mnemonic, "testnet-12", 0).getAddress();
    } catch { /* */ }
    const ok =
      saved.length === 1 && refused.length === 1 &&
      /refusing to overwrite the existing wallet file/.test(refused[0]) &&
      !/^THREW/.test(refused[0]) &&                         // a clean tool error, not an exception
      /No new wallet was created and no words were displayed/.test(refused[0]) &&
      captured.writes.length === 1 &&                       // only one set of words was ever shown
      captured.writes[0].includes(saved[0].address) &&      // ...and it is the wallet that was kept
      fileAddress === saved[0].address &&                   // ...and the file holds that same wallet
      isWalletConfigured() && getWallet().getAddress() === saved[0].address;
    check(
      "two overlapping generate calls: one wallet kept, the other refused, file never replaced",
      ok,
      `saved=${saved.length} refused=${refused.length} shown=${captured.writes.length} fileMatches=${fileAddress === saved[0]?.address} msg=${(refused[0] ?? "").slice(0, 70)}`,
    );
  }

  // The file write itself refuses to replace an existing file.
  {
    cleanupWalletFile();
    const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
    saveWalletFile(words, "first-password", "testnet-12", 0);
    const before = readFileSync(getWalletFilePath());
    let err;
    try { saveWalletFile(words, "second-password", "testnet-10", 0); } catch (e) { err = e; }
    const after = readFileSync(getWalletFilePath());
    check(
      "wallet file write refuses to replace an existing file",
      /refusing to overwrite the existing wallet file/.test(err?.message ?? "") && Buffer.compare(before, after) === 0,
      err?.message?.slice(0, 80) ?? "no throw",
    );
  }

  // A tampered integrity tag (here: cut short) must not decrypt.
  {
    const path = getWalletFilePath();
    const original = readFileSync(path, "utf8");
    const data = JSON.parse(original);
    data.authTag = Buffer.from(data.authTag, "base64").subarray(0, 4).toString("base64");
    (await import("node:fs")).writeFileSync(path, JSON.stringify(data));
    let err;
    try { loadEncryptedWallet("first-password"); } catch (e) { err = e; }
    (await import("node:fs")).writeFileSync(path, original);
    let stillOk = false;
    try { stillOk = loadEncryptedWallet("first-password").mnemonic.split(" ").length === 12; } catch { /* */ }
    check(
      "wallet file with a shortened integrity tag does not decrypt",
      /Incorrect password or corrupted wallet file/.test(err?.message ?? "") && stillOk,
      err?.message ?? "decrypted (bad)",
    );
  }

  // ────────────────────────────────────────────────────────────────────
  // Which network a new wallet is created for when the caller names none.
  // The answer is written into the wallet file, so it must never be a guess.
  // ────────────────────────────────────────────────────────────────────
  {
    cleanupWalletFile();
    const { noteNodeNetwork } = await import("./dist/services/wallet.js");
    const outcome = async (client) => { try { return await networkForNewWallet(client); } catch (e) { return "THROWS: " + e.message; } };
    const asks = { n: 0 };
    const node = (id) => ({ getNodeNetworkId: async () => { asks.n++; if (id instanceof Error) throw id; return id; } });

    delete process.env.KASPA_NETWORK;
    const devnet = await outcome(node("devnet"));
    const tn12 = await outcome(node("testnet-12"));
    const down = await outcome(node(new Error("the node did not report which network it is on")));
    const odd = await outcome(node("bogusnet"));
    const mainnetNoEnv = await outcome(node("mainnet"));
    check("new wallet, no KASPA_NETWORK: takes the node's network", devnet === "devnet" && tn12 === "testnet-12", `${devnet}, ${tn12}`);
    check("new wallet, node unreachable: fails instead of guessing testnet-10",
      /^THROWS: /.test(down) && !/testnet-10/.test(down), down.slice(0, 80));
    check("new wallet, node on an unsupported network: fails", /^THROWS: .*bogusnet.*does not support/.test(odd), odd.slice(0, 80));
    check("new wallet, mainnet node without KASPA_NETWORK=mainnet: fails",
      /^THROWS: .*KASPA_NETWORK=mainnet/.test(mainnetNoEnv), mainnetNoEnv.slice(0, 90));

    // With KASPA_NETWORK set the node is not even asked.
    noteNodeNetwork("testnet-10");
    process.env.KASPA_NETWORK = "testnet-14";
    asks.n = 0;
    const fromEnv = await outcome(node("devnet"));
    delete process.env.KASPA_NETWORK;
    check("new wallet, KASPA_NETWORK set: used as is, node not asked", fromEnv === "testnet-14" && asks.n === 0, `${fromEnv}, asks=${asks.n}`);

    // The tool as a client reaches it: registered against a stand-in server
    // and a stand-in node. KASPA_NETWORK is still unset here.
    const registered = (client) => {
      const handlers = {};
      registerWalletTools({ registerTool: (name, _def, handler) => { handlers[name] = handler; } }, client);
      return handlers.kaspa_generate_mnemonic;
    };
    const call = async (client, args = {}) => {
      cleanupWalletFile();
      const { impl, captured } = freshTtyMock();
      _setTtyImplForTests(impl);
      const r = await registered(client)(args);
      _resetTtyImpl();
      return { r, body: bodyOf(r), captured, file: walletFileExists() };
    };

    const unreachable = await call(node(new Error("the node did not report which network it is on")));
    check("registered tool, node unreachable: no wallet, no file, no prompt",
      isErr(unreachable.r) && /No wallet was created/.test(unreachable.body) && /never guessed/.test(unreachable.body) &&
        !unreachable.file && unreachable.captured.passwordPrompts === 0 && unreachable.captured.writes.length === 0,
      unreachable.body.replace(/\s+/g, " ").slice(0, 100));

    const onMainnet = await call(node("mainnet"));
    check("registered tool, mainnet node without KASPA_NETWORK=mainnet: no wallet, no file",
      isErr(onMainnet.r) && /KASPA_NETWORK=mainnet/.test(onMainnet.body) && !onMainnet.file &&
        onMainnet.captured.writes.length === 0, onMainnet.body.replace(/\s+/g, " ").slice(0, 100));

    const argMainnet = await call(node("testnet-10"), { network: "mainnet" });
    check("registered tool, network:\"mainnet\" as an argument: still refused",
      isErr(argMainnet.r) && /KASPA_NETWORK=mainnet/.test(argMainnet.body) && !argMainnet.file,
      argMainnet.body.replace(/\s+/g, " ").slice(0, 100));

    const auditPath = join(TMP_HOME, ".kaspa-mcp", "audit.log");
    const auditBefore = existsSync(auditPath) ? readFileSync(auditPath, "utf8").length : 0;
    const onDevnet = await call(node("devnet"));
    const made = isErr(onDevnet.r) ? {} : JSON.parse(onDevnet.body);
    {
      const added = (existsSync(auditPath) ? readFileSync(auditPath, "utf8") : "").slice(auditBefore);
      const records = added.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const rec = records.find((r) => r.event === "wallet_generated");
      check("creating a wallet leaves an audit record with public facts only",
        records.filter((r) => r.event === "wallet_generated").length === 1 &&
          rec.network === "devnet" && rec.address === made.address && rec.displayed === true &&
          rec.path === getWalletFilePath() && !BIP39_WORD_RE.test(added) && !added.includes("test-password-12345"),
        rec ? Object.keys(rec).join(",") : "no wallet_generated record");
    }
    check("registered tool, devnet node: wallet created on devnet, words shown once on the terminal only",
      made.status === "saved" && made.network === "devnet" && String(made.address).startsWith("kaspadev:") &&
        onDevnet.file && loadEncryptedWallet("test-password-12345").network === "devnet" &&
        onDevnet.captured.writes.length === 1 && !BIP39_WORD_RE.test(onDevnet.body),
      `${made.network} ${String(made.address).slice(0, 24)}`);
    cleanupWalletFile();
  }

  // ────────────────────────────────────────────────────────────────────
  // Terminal prompts never overlap. (Real prompt code, with the terminal
  // replaced by a missing one: each call fails, but strictly one after the
  // other — which is the property that keeps two password prompts from
  // fighting over the terminal's echo setting.)
  // ────────────────────────────────────────────────────────────────────
  {
    const enqueue = realTty.makeSerialQueue();
    let running = 0, maxRunning = 0;
    const order = [];
    const task = (name, ms, fail = false) => async () => {
      running++; maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, ms));
      order.push(name);
      running--;
      if (fail) throw new Error(`${name} failed`);
      return name;
    };
    // Handed over together; the first is the slowest, the second fails.
    const settled = await Promise.allSettled([
      enqueue(task("first", 40)),
      enqueue(task("second", 5, true)),
      enqueue(task("third", 1)),
    ]);
    check(
      "prompt queue: one at a time, in order, and a failed prompt does not block the next",
      maxRunning === 1 && order.join(",") === "first,second,third" &&
        settled[0].value === "first" && settled[1].status === "rejected" && settled[2].value === "third",
      `max at once=${maxRunning} order=${order.join(",")}`,
    );
  }
} finally {
  _resetTtyImpl();
  try { rmSync(TMP_HOME, { recursive: true, force: true }); } catch { /* */ }
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
