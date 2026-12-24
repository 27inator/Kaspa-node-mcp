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

process.env.KASPA_MNEMONIC = KASPA_TEST_MNEMONIC;
delete process.env.KASPA_NETWORK;
delete process.env.KASPA_PRIVATE_KEY;

const {
  SUPPORTED_NETWORKS,
  FALLBACK_NETWORK,
  resolveNetwork,
  noteNodeNetwork,
  getWallet,
  setWalletInstance,
  clearWalletInstance,
  KaspaWallet,
} = await import("./dist/services/wallet.js");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

// 1. Supported list: primaries first, opt-in testnets present.
{
  const ok =
    SUPPORTED_NETWORKS[0] === "mainnet" &&
    SUPPORTED_NETWORKS[1] === "testnet-10" &&
    SUPPORTED_NETWORKS.includes("testnet-12") &&
    SUPPORTED_NETWORKS.includes("testnet-14");
  check("supported networks: mainnet, testnet-10 first; 12 and 14 present", ok, SUPPORTED_NETWORKS.join(","));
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
  noteNodeNetwork("devnet");
  const r = resolveNetwork();
  check("unsupported node network ignored", r.network === "testnet-12" && r.source === "node", r.network);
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
  process.env.KASPA_NETWORK = "testnet-99";
  let err;
  try { getWallet(); } catch (e) { err = e; }
  const ok = err && /Invalid KASPA_NETWORK/.test(err.message) && /testnet-14/.test(err.message);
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

clearWalletInstance();

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length}/${results.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${results.length} checks passed`);
