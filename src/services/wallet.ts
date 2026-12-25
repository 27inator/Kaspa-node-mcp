/**
 * Wallet module for key management and address derivation.
 *
 * Supports BIP39 mnemonic and raw private key input.
 *
 * Network selection (see resolveNetwork): an explicit KASPA_NETWORK wins,
 * otherwise the wallet follows the network the connected node reports
 * (any testnet, devnet, simnet),
 * otherwise it falls back to testnet-10. Mainnet always requires
 * KASPA_NETWORK=mainnet (see assertMainnetAllowed), whatever the source.
 */

import * as kaspa from "kaspa-wasm";

const { PrivateKey, NetworkType, Mnemonic, XPrv } = kaspa;

/**
 * Any network a rusty-kaspa node can be on: mainnet, any numbered testnet,
 * devnet, simnet. mainnet and testnet-10 are the primary targets.
 */
export type NetworkTypeName = "mainnet" | `testnet-${number}` | "devnet" | "simnet";

export const PRIMARY_NETWORKS = ["mainnet", "testnet-10"] as const;

/** Human-readable list for error messages and tool descriptions. */
export const SUPPORTED_NETWORKS_HINT =
  "mainnet, testnet-<n> (e.g. testnet-10, testnet-12, testnet-14), devnet, simnet";

const NETWORK_ID_RE = /^(mainnet|testnet-\d{1,4}|devnet|simnet)$/;

/** Used only when KASPA_NETWORK is unset and no node has reported its network. */
export const FALLBACK_NETWORK: NetworkTypeName = "testnet-10";

export function isSupportedNetwork(value: unknown): value is NetworkTypeName {
  // The type check matters: a regex test coerces, so ["mainnet"] would pass
  // it and then slip past every strict === "mainnet" comparison.
  return typeof value === "string" && NETWORK_ID_RE.test(value);
}

function getNetworkType(network: NetworkTypeName): kaspa.NetworkType {
  if (network === "mainnet") return NetworkType.Mainnet;
  if (network === "devnet") return NetworkType.Devnet;
  if (network === "simnet") return NetworkType.Simnet;
  if (isSupportedNetwork(network)) return NetworkType.Testnet;
  throw new Error(`Unsupported network: ${network}`);
}

function derivePrivateKeyFromMnemonic(
  phrase: string,
  accountIndex = 0
): kaspa.PrivateKey {
  const mnemonic = new Mnemonic(phrase);
  const seed = mnemonic.toSeed();
  const xprv = new XPrv(seed);

  // BIP44 path: m/44'/111111'/account'/0/0
  // 44'      = purpose (BIP44)
  // 111111'  = Kaspa coin type
  // account' = account index (hardened)
  // 0        = external chain (receive addresses)
  // 0        = address index
  const derived = xprv
    .deriveChild(44, true)
    .deriveChild(111111, true)
    .deriveChild(accountIndex, true)
    .deriveChild(0, false)
    .deriveChild(0, false);

  return derived.toPrivateKey();
}

export class KaspaWallet {
  private privateKey: kaspa.PrivateKey;
  private keypair: kaspa.Keypair;
  private network: NetworkTypeName;
  private _mnemonic?: string;
  private _accountIndex: number = 0;

  private constructor(
    privateKey: kaspa.PrivateKey,
    network: NetworkTypeName
  ) {
    this.privateKey = privateKey;
    this.keypair = privateKey.toKeypair();
    this.network = network;
  }

  static fromPrivateKey(
    privateKeyHex: string,
    network: NetworkTypeName = FALLBACK_NETWORK
  ): KaspaWallet {
    if (!privateKeyHex) throw new Error("Private key is required");
    const privateKey = new PrivateKey(privateKeyHex);
    return new KaspaWallet(privateKey, network);
  }

  static fromMnemonic(
    phrase: string,
    network: NetworkTypeName = FALLBACK_NETWORK,
    accountIndex = 0
  ): KaspaWallet {
    if (!phrase) throw new Error("Mnemonic phrase is required");
    const privateKey = derivePrivateKeyFromMnemonic(phrase, accountIndex);
    const wallet = new KaspaWallet(privateKey, network);
    wallet._mnemonic = phrase;
    wallet._accountIndex = accountIndex;
    return wallet;
  }

  getAddress(): string {
    return this.keypair.toAddress(getNetworkType(this.network)).toString();
  }

  getPrivateKey(): kaspa.PrivateKey {
    return this.privateKey;
  }

  getNetworkType(): kaspa.NetworkType {
    return getNetworkType(this.network);
  }

  getNetworkId(): string {
    return this.network;
  }

  getMnemonic(): string | undefined {
    return this._mnemonic;
  }

  getAccountIndex(): number {
    return this._accountIndex;
  }
}

// ── Singleton ──────────────────────────────────────────────────────────

let walletInstance: KaspaWallet | null = null;
// True when getWallet() built the instance without an explicit KASPA_NETWORK,
// so it should be rebuilt if the node later reports a different network.
let walletFollowsNode = false;
let nodeNetwork: NetworkTypeName | null = null;

export type NetworkSource = "env" | "node" | "default";

/**
 * Mainnet gate. Every path that can put a wallet on mainnet — env keys, the
 * encrypted wallet file, kaspa_generate_mnemonic — requires the operator to
 * have set KASPA_NETWORK=mainnet. Neither a node's report, a stored file,
 * nor a tool argument is enough on its own.
 */
export function assertMainnetAllowed(network: string): void {
  if (network === "mainnet" && process.env.KASPA_NETWORK !== "mainnet") {
    throw new Error(
      "Mainnet wallet use requires an explicit KASPA_NETWORK=mainnet; set it and restart."
    );
  }
}

/**
 * Decide which network wallet operations use:
 *   1. KASPA_NETWORK, if set (throws if unsupported)
 *   2. the network the connected node reported — any non-mainnet network; a mainnet
 *      node without KASPA_NETWORK=mainnet throws, so real funds are never
 *      reached by auto-detection
 *   3. FALLBACK_NETWORK (testnet-10)
 */
export function resolveNetwork(): { network: NetworkTypeName; source: NetworkSource } {
  const env = process.env.KASPA_NETWORK;
  if (env) {
    if (!isSupportedNetwork(env)) {
      throw new Error(
        `Invalid KASPA_NETWORK: "${env}". Supported: ${SUPPORTED_NETWORKS_HINT}`
      );
    }
    return { network: env, source: "env" };
  }
  if (nodeNetwork === "mainnet") {
    throw new Error(
      "The connected node is on mainnet. Wallet use on mainnet requires an explicit " +
        "KASPA_NETWORK=mainnet; set it and restart."
    );
  }
  if (nodeNetwork) return { network: nodeNetwork, source: "node" };
  return { network: FALLBACK_NETWORK, source: "default" };
}

/**
 * Record the network id the connected node reported. Ignored for networks
 * this server does not support. If an env-key wallet was already built on a
 * different guessed network, it is dropped so the next use rebuilds it; any
 * pending preview from the old network is then rejected by the drift guard
 * in transaction.ts.
 */
export function noteNodeNetwork(networkId: string): void {
  if (!isSupportedNetwork(networkId)) {
    console.error(
      `[kaspa-mcp] Node reports network "${networkId}", which is not supported for wallet use ` +
        `(${SUPPORTED_NETWORKS_HINT}).`
    );
    return;
  }
  nodeNetwork = networkId;
  const env = process.env.KASPA_NETWORK;
  if (env && env !== networkId) {
    console.error(
      `[kaspa-mcp] WARNING: KASPA_NETWORK is "${env}" but the node reports "${networkId}". ` +
        `The wallet stays on "${env}", and sends are refused until the two agree.`
    );
  }
  if (walletInstance && walletFollowsNode && walletInstance.getNetworkId() !== networkId) {
    walletInstance = null;
    walletFollowsNode = false;
  }
}

/**
 * Get or create the wallet singleton from environment variables.
 * Throws if neither KASPA_MNEMONIC nor KASPA_PRIVATE_KEY is set.
 */
export function getWallet(): KaspaWallet {
  if (!walletInstance) {
    const mnemonic = process.env.KASPA_MNEMONIC;
    const privateKey = process.env.KASPA_PRIVATE_KEY;
    const { network, source } = resolveNetwork();

    const accountIndexStr = process.env.KASPA_ACCOUNT_INDEX || "0";
    const accountIndex = parseInt(accountIndexStr, 10);
    if (isNaN(accountIndex) || accountIndex < 0) {
      throw new Error(
        `Invalid KASPA_ACCOUNT_INDEX: "${accountIndexStr}". Must be a non-negative integer.`
      );
    }

    if (mnemonic) {
      walletInstance = KaspaWallet.fromMnemonic(mnemonic, network, accountIndex);
    } else if (privateKey) {
      walletInstance = KaspaWallet.fromPrivateKey(privateKey, network);
    } else {
      throw new Error(
        "Either KASPA_MNEMONIC or KASPA_PRIVATE_KEY environment variable must be set for wallet operations"
      );
    }
    walletFollowsNode = source !== "env";
    console.error(`[kaspa-mcp] Wallet network: ${network} (source: ${source})`);
  }
  return walletInstance;
}

/**
 * Activate a wallet at runtime (e.g. from encrypted file). Throws if the
 * wallet is on mainnet and KASPA_NETWORK=mainnet is not set.
 */
export function setWalletInstance(wallet: KaspaWallet): void {
  assertMainnetAllowed(wallet.getNetworkId());
  walletInstance = wallet;
  walletFollowsNode = false;
}

/** Clear the active wallet. */
export function clearWalletInstance(): void {
  walletInstance = null;
  walletFollowsNode = false;
}

/** Check if a wallet is active or configured (without throwing). */
export function isWalletConfigured(): boolean {
  return !!(walletInstance || process.env.KASPA_MNEMONIC || process.env.KASPA_PRIVATE_KEY);
}
