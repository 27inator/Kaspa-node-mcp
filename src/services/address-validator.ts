/**
 * Runtime Kaspa address validation.
 *
 * The Zod schemas in validation.ts cover prefix/length/charset, but only
 * `new kaspa.Address(...)` runs the real CashAddr checksum. Every tool that
 * accepts a Kaspa address as input must call validateKaspaAddress() before
 * letting the value reach a downstream RPC or transaction builder.
 */

import * as kaspa from "kaspa-wasm";

const { Address, NetworkType } = kaspa;

export type KaspaAddressPrefix = "kaspa" | "kaspatest" | "kaspadev" | "kaspasim";

/**
 * Validate a Kaspa address by constructing a kaspa.Address (which runs
 * checksum verification) and optionally checking that the prefix matches an
 * expected network. Returns the parsed Address on success; throws an Error
 * with a stable message shape on failure (callers wrap into McpError or
 * tool-result errors as they prefer).
 */
export function validateKaspaAddress(
  addr: string,
  expectedPrefix?: KaspaAddressPrefix
): kaspa.Address {
  // Address.validate() returns false on a bad address. The constructor
  // instead panics inside wasm, which surfaces as an opaque "unreachable"
  // error — so check first and only construct a known-good value.
  if (typeof addr !== "string" || !Address.validate(addr)) {
    throw new Error(
      "invalid Kaspa address: bad checksum or malformed address"
    );
  }
  let parsed: kaspa.Address;
  try {
    parsed = new Address(addr);
  } catch (e) {
    throw new Error(
      `invalid Kaspa address: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  if (expectedPrefix && parsed.prefix !== expectedPrefix) {
    throw new Error(
      `address prefix "${parsed.prefix}" does not match expected "${expectedPrefix}"`
    );
  }
  return parsed;
}

/** Map a wallet's NetworkType to the matching CashAddr prefix. */
export function prefixForNetwork(network: kaspa.NetworkType): KaspaAddressPrefix {
  switch (network) {
    case NetworkType.Mainnet:
      return "kaspa";
    case NetworkType.Devnet:
      return "kaspadev";
    case NetworkType.Simnet:
      return "kaspasim";
    default:
      return "kaspatest";
  }
}

/**
 * Same mapping from a network id string ("mainnet", "testnet-10", "devnet",
 * "simnet"). Throws on anything unrecognised instead of guessing a prefix.
 */
export function prefixForNetworkId(networkId: string): KaspaAddressPrefix {
  if (networkId === "mainnet") return "kaspa";
  if (/^testnet-\d+$/.test(networkId)) return "kaspatest";
  if (/^devnet(-\d+)?$/.test(networkId)) return "kaspadev";
  if (/^simnet(-\d+)?$/.test(networkId)) return "kaspasim";
  throw new Error(`unrecognised network id "${networkId}"`);
}

/**
 * Refuse an address that belongs to a different network than `networkId`.
 * A node looks addresses up by public key and ignores the prefix, so
 * without this a mainnet (or devnet) address queried on a testnet node
 * silently returns that key's testnet balance.
 */
export function assertAddressOnNetwork(addr: string, networkId: string): void {
  const want = prefixForNetworkId(networkId);
  const got = addr.slice(0, Math.max(0, addr.indexOf(":")));
  if (got !== want) {
    throw new Error(
      `address has prefix "${got}:" but the node is on ${networkId}, which uses "${want}:"`
    );
  }
}
