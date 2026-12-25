/**
 * Network selection for wallet operations (services/wallet.ts).
 *
 * Order under test: KASPA_NETWORK → testnet reported by the node →
 * testnet-10 fallback. Mainnet is never auto-followed. No Kaspa node is contacted; noteNodeNetwork() is
 * called directly to stand in for the client's post-connect report.
 */

import "./dist/services/setup.js"; // WebSocket polyfill (no-op on modern Node)

const KASPA_TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyHermeticEnv } from "./hermetic-env.mjs";

// HOME decides where the wallet file and audit log live (read at import).
// Temp HOME, no inherited KASPA_* variables (a KASPA_NETWORK exported in the
// developer's shell would change what this suite tests), dead endpoints.
const TMP_HOME = applyHermeticEnv();
const FILE_PW = "network-suite-password-123456";
process.env.KASPA_WALLET_PASSWORD = FILE_PW; // startup unlock, headless
process.env.KASPA_ENABLE_SIGNING = "1";

process.env.KASPA_MNEMONIC = KASPA_TEST_MNEMONIC;
delete process.env.KASPA_NETWORK;
delete process.env.KASPA_PRIVATE_KEY;

const {
  PRIMARY_NETWORKS,
  isSupportedNetwork,
  FALLBACK_NETWORK,
  resolveNetwork,
  noteNodeNetwork,
  getWallet,
  setWalletInstance,
  clearWalletInstance,
  KaspaWallet,
  isWalletConfigured,
} = await import("./dist/services/wallet.js");
const { saveEncryptedWallet, getWalletFilePath, walletFileExists } = await import(
  "./dist/services/wallet-store.js"
);
const { tryStartupUnlock, _resetUnlockState } = await import(
  "./dist/services/wallet-unlock.js"
);
const { generateMnemonicHandler } = await import("./dist/tools/wallet-tools.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

// 1. Network ids: primaries, any numbered testnet, devnet, simnet.
{
  const good = ["mainnet", "testnet-10", "testnet-11", "testnet-12", "testnet-14", "testnet-99", "devnet", "simnet"];
  const bad = ["testnet", "testnet-", "Mainnet", "kaspa", "", "testnet-10 ", "bogusnet"];
  const ok =
    PRIMARY_NETWORKS[0] === "mainnet" &&
    PRIMARY_NETWORKS[1] === "testnet-10" &&
    good.every(isSupportedNetwork) &&
    !bad.some(isSupportedNetwork);
  check("network ids: mainnet, testnet-<n>, devnet, simnet accepted; junk rejected", ok);
}

// 1b. Address prefix per network type.
{
  const prefixes = Object.fromEntries(
    ["testnet-10", "testnet-14", "devnet", "simnet"].map((net) => [
      net,
      KaspaWallet.fromMnemonic(KASPA_TEST_MNEMONIC, net, 0).getAddress().split(":")[0],
    ]),
  );
  const ok =
    prefixes["testnet-10"] === "kaspatest" &&
    prefixes["testnet-14"] === "kaspatest" &&
    prefixes["devnet"] === "kaspadev" &&
    prefixes["simnet"] === "kaspasim";
  check("address prefix follows network type", ok, JSON.stringify(prefixes));
}

// 2. Nothing set, node silent → testnet-10 fallback.
{
  const r = resolveNetwork();
  const w = getWallet();
  const ok =
    FALLBACK_NETWORK === "testnet-10" &&
    r.network === "testnet-10" &&
    r.source === "default" &&
    w.getNetworkId() === "testnet-10" &&
    w.getAddress().startsWith("kaspatest:");
  check("unset + no node report → testnet-10", ok, `${r.network}/${r.source}`);
}

// 3. Node reports mainnet with KASPA_NETWORK unset → fail closed. The
//    wallet built on the fallback is dropped and nothing replaces it.
{
  const before = getWallet().getAddress();
  noteNodeNetwork("mainnet");
  let resolveErr, walletErr;
  try { resolveNetwork(); } catch (e) { resolveErr = e; }
  try { getWallet(); } catch (e) { walletErr = e; }
  const ok =
    before.startsWith("kaspatest:") &&
    /KASPA_NETWORK=mainnet/.test(resolveErr?.message ?? "") &&
    /KASPA_NETWORK=mainnet/.test(walletErr?.message ?? "");
  check("mainnet node without KASPA_NETWORK=mainnet → no wallet", ok, walletErr ? walletErr.message : "no throw");
}

// 3b. Explicit KASPA_NETWORK=mainnet on a mainnet node → mainnet wallet.
{
  process.env.KASPA_NETWORK = "mainnet";
  const r = resolveNetwork();
  const w = getWallet();
  const ok = r.source === "env" && w.getNetworkId() === "mainnet" && w.getAddress().startsWith("kaspa:");
  check("KASPA_NETWORK=mainnet → mainnet wallet", ok, `${r.network}/${r.source}`);
  delete process.env.KASPA_NETWORK;
  clearWalletInstance();
}

// 3c. Node reports a testnet → followed.
{
  noteNodeNetwork("testnet-12");
  const r = resolveNetwork();
  const w = getWallet();
  const ok = r.network === "testnet-12" && r.source === "node" && w.getNetworkId() === "testnet-12";
  check("node reports testnet-12 → followed", ok, `${r.network}/${r.source}`);
}

// 4. Unsupported node network is ignored (previous detection stands).
{
  noteNodeNetwork("bogusnet");
  const r = resolveNetwork();
  check("unrecognised node network ignored", r.network === "testnet-12" && r.source === "node", r.network);

  noteNodeNetwork("devnet");
  const d = resolveNetwork();
  const w = getWallet();
  check(
    "node reports devnet → followed, kaspadev: address",
    d.network === "devnet" && d.source === "node" && w.getAddress().startsWith("kaspadev:"),
    `${d.network}/${d.source}`
  );
}

// 5. Explicit KASPA_NETWORK beats the node report.
{
  clearWalletInstance();
  process.env.KASPA_NETWORK = "testnet-12";
  noteNodeNetwork("testnet-10");
  const r = resolveNetwork();
  const w = getWallet();
  noteNodeNetwork("mainnet"); // must NOT rebuild an env-pinned wallet
  const ok =
    r.network === "testnet-12" &&
    r.source === "env" &&
    w.getNetworkId() === "testnet-12" &&
    getWallet() === w;
  check("KASPA_NETWORK wins over node report and pins the wallet", ok, `${r.network}/${r.source}`);
}

// 6. testnet-14 is accepted and derives a testnet address.
{
  clearWalletInstance();
  process.env.KASPA_NETWORK = "testnet-14";
  const w = getWallet();
  const ok = w.getNetworkId() === "testnet-14" && w.getAddress().startsWith("kaspatest:");
  check("KASPA_NETWORK=testnet-14 accepted", ok, w.getNetworkId());
}

// 7. Invalid KASPA_NETWORK throws and names the supported set.
{
  clearWalletInstance();
  process.env.KASPA_NETWORK = "testnet";
  let err;
  try { getWallet(); } catch (e) { err = e; }
  const ok = err && /Invalid KASPA_NETWORK/.test(err.message) && /devnet/.test(err.message);
  check("invalid KASPA_NETWORK rejected", !!ok, err ? err.message : "no throw");
}

// 8. A wallet activated explicitly (encrypted file / generate) is never
//    swapped out by a node report.
{
  delete process.env.KASPA_NETWORK;
  const explicit = KaspaWallet.fromMnemonic(KASPA_TEST_MNEMONIC, "testnet-10", 0);
  setWalletInstance(explicit);
  noteNodeNetwork("mainnet");
  check("explicitly activated wallet survives node report", getWallet() === explicit);
}

// 9. Mainnet gate on explicit activation.
{
  clearWalletInstance();
  delete process.env.KASPA_NETWORK;
  const mainnetWallet = KaspaWallet.fromMnemonic(KASPA_TEST_MNEMONIC, "mainnet", 0);
  let err;
  try { setWalletInstance(mainnetWallet); } catch (e) { err = e; }
  process.env.KASPA_NETWORK = "mainnet";
  let okWithEnv = true;
  try { setWalletInstance(mainnetWallet); } catch { okWithEnv = false; }
  check(
    "setWalletInstance: mainnet refused without KASPA_NETWORK=mainnet, allowed with it",
    /KASPA_NETWORK=mainnet/.test(err?.message ?? "") && okWithEnv,
    err ? err.message : "no throw"
  );
}

// 10. kaspa_generate_mnemonic: network "mainnet" as a tool argument is
//     refused before anything is written.
{
  clearWalletInstance();
  delete process.env.KASPA_NETWORK;
  const res = await generateMnemonicHandler({ wordCount: 24, network: "mainnet" });
  const text = res.content?.[0]?.text ?? "";
  const ok = res.isError === true && /KASPA_NETWORK=mainnet/.test(text) && !walletFileExists();
  check("generate_mnemonic: mainnet argument refused, no file written", ok, text.replace(/\s+/g, " ").slice(0, 80));
}

// 11. Encrypted wallet file stored as mainnet: decrypts but is NOT
//     activated without KASPA_NETWORK=mainnet; activates with it.
{
  delete process.env.KASPA_MNEMONIC; // otherwise startup unlock is skipped
  delete process.env.KASPA_NETWORK;
  clearWalletInstance();
  saveEncryptedWallet(KASPA_TEST_MNEMONIC, FILE_PW, "mainnet", 0);
  _resetUnlockState();
  await tryStartupUnlock();
  const blocked = existsSync(getWalletFilePath()) && !isWalletConfigured();

  process.env.KASPA_NETWORK = "mainnet";
  _resetUnlockState();
  await tryStartupUnlock();
  const active = isWalletConfigured() && getWallet().getNetworkId() === "mainnet";
  check("mainnet wallet file: locked out without KASPA_NETWORK=mainnet, unlocks with it", blocked && active, `blocked=${blocked} active=${active}`);
}

clearWalletInstance();
try { rmSync(TMP_HOME, { recursive: true, force: true }); } catch { /* */ }

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
