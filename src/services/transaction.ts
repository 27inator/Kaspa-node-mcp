/**
 * Transaction building and submission module.
 *
 * Phase 4.5 split:
 *   - buildPreview()   — fetches UTXOs, runs the WASM Generator, returns a
 *                        plain-JSON parameter bundle + fee estimate. NO
 *                        signing, NO broadcast, NO WASM objects retained.
 *   - signAndSubmit()  — re-fetches UTXOs (freshness guarantee), rebuilds
 *                        the Generator, signs each pending tx with the
 *                        active wallet, submits to the node.
 *
 * There is deliberately no single-call "build and send" function here: the
 * only caller of signAndSubmit() is the confirm tool, after a human approved.
 *
 * Each entry point owns its own ephemeral kaspa-wasm RpcClient and
 * disconnects it in `finally`. We do not share a long-lived signing client
 * because the WASM RpcClient is bound to a specific networkId at construction
 * time and the wallet (which determines that network) can change at runtime.
 */

import * as kaspa from "kaspa-wasm";
import { createHash } from "node:crypto";
import { getWallet } from "./wallet.js";
import { policy } from "./policy.js";
import { validateKaspaAddress, prefixForNetworkId } from "./address-validator.js";

const {
  Generator,
  RpcClient,
  Encoding,
  sompiToKaspaString,
  Address,
  estimateTransactions,
} = kaspa;

const CONNECT_TIMEOUT_MS = 30_000;
// Upper bound for one node call on the signing path, so a node that stops
// answering cannot hold an approved send open indefinitely.
const RPC_CALL_TIMEOUT_MS = 60_000;
// The endpoint every hermetic suite points at. Nothing listens there.
const TEST_ENDPOINT = "ws://127.0.0.1:1";

// ── Test-only mock seam ───────────────────────────────────────────────
//
// When KASPA_TEST_MOCK_TXSERVICE=1, buildPreview and signAndSubmit return
// canned data WITHOUT touching the kaspa-wasm RPC client. This lets the
// HTTP two-request test prove that the pending map survives per-request
// McpServer instances without needing a live Kaspa node or a mock wRPC
// listener. It is gated behind an env var that emits a loud startup
// warning, and the value MUST never be set in production.
//
// A real server with this set would report "submitted" for sends that never
// reach the chain. So it is refused outright unless no real node can be
// reached at all: both the endpoint sends go to and the one queries go to
// must be the dead test endpoint. (Checking only the first would allow real
// balances next to faked sends.)
const TX_MOCK = process.env.KASPA_TEST_MOCK_TXSERVICE === "1";
if (
  TX_MOCK &&
  (getBorshEndpoint() !== TEST_ENDPOINT ||
    (process.env.KASPA_ENDPOINT ?? "ws://127.0.0.1:17210") !== TEST_ENDPOINT)
) {
  throw new Error(
    "KASPA_TEST_MOCK_TXSERVICE=1 is a test-only switch that fakes broadcasts. It is refused " +
      `unless every node endpoint (KASPA_ENDPOINT, and KASPA_BORSH_ENDPOINT if set) is the test ` +
      `endpoint ${TEST_ENDPOINT}. Unset it.`
  );
}
if (TX_MOCK) {
  console.error(
    "[kaspa-mcp] *** KASPA_TEST_MOCK_TXSERVICE=1 — transaction service is " +
      "MOCKED. buildPreview/signAndSubmit return canned data; broadcasts do " +
      "NOT reach a Kaspa node. This must NEVER be enabled in production. ***"
  );
}

// TN12+ uses 3-dimensional mass (compute, storage, transient).
// Storage mass = C / output_value, so tiny outputs are extremely heavy.
// Reject amounts below 0.1 KAS to avoid "Storage mass exceeds maximum"
// errors from the Generator.
const MIN_OUTPUT_SOMPI = 10_000_000n; // 0.1 KAS

// Coinbase (mining reward) outputs cannot be spent until they mature; a tx
// spending one earlier is rejected by the node. Consensus maturity is 100
// seconds of blocks, i.e. 1000 DAA at 10 blocks per second. Using the 10 BPS
// figure everywhere is conservative on slower networks: a reward is merely
// held back a little longer, never spent too early.
export const COINBASE_MATURITY_DAA = 1000n;

export interface UtxoLike {
  amount: bigint;
  isCoinbase?: boolean;
  blockDaaScore?: bigint;
}

export function isSpendable(entry: UtxoLike, virtualDaaScore: bigint): boolean {
  if (!entry.isCoinbase) return true;
  if (typeof entry.blockDaaScore !== "bigint") return false;
  return entry.blockDaaScore + COINBASE_MATURITY_DAA <= virtualDaaScore;
}

// ── Shared input validation ───────────────────────────────────────────
//
// signAndSubmit() is a load-bearing signing boundary. Even though Phase 3
// will only feed it server-generated TxParams, we validate every field
// before any RPC so a bug, refactor mistake, or future entry point cannot
// turn a malformed bundle into a real broadcast.

function assertString(field: string, raw: unknown): asserts raw is string {
  if (typeof raw !== "string") {
    throw new Error(`${field} must be a string (got ${typeof raw})`);
  }
}

function parseSompiField(field: string, raw: unknown): bigint {
  assertString(field, raw);
  if (!/^\d+$/.test(raw)) {
    throw new Error(
      `${field} must be a non-negative decimal integer (got "${raw}")`
    );
  }
  return BigInt(raw);
}

function checkAmounts(amountSompi: bigint, priorityFeeSompi: bigint): void {
  if (amountSompi <= 0n) {
    throw new Error("amount must be > 0");
  }
  if (priorityFeeSompi < 0n) {
    throw new Error("priorityFee cannot be negative");
  }
  if (amountSompi < MIN_OUTPUT_SOMPI) {
    throw new Error(
      `amount too small: minimum is 0.1 KAS (${MIN_OUTPUT_SOMPI} sompi) ` +
        `due to storage mass rules`
    );
  }
  // Cap applies to total spend so a high fee can't bypass the limit.
  const total = amountSompi + priorityFeeSompi;
  if (total > policy.maxSompiPerTx) {
    throw new Error(
      `total spend ${total} sompi (amount=${amountSompi} + ` +
        `fee=${priorityFeeSompi}) exceeds KASPA_MAX_SOMPI_PER_TX cap ` +
        `${policy.maxSompiPerTx} sompi`
    );
  }
}

/**
 * Bound the fee of a built transaction.
 *
 * checkAmounts() above can only see the amount and the priority fee; the
 * network fee exists once the transaction is built. And it is built twice:
 * once for the preview, and again from fresh coins when it is signed. So:
 *   - amount + ALL fees must fit under the spend cap, and
 *   - at signing time the fee may not be more than double the fee the human
 *     saw in the preview. (Coins arriving or leaving in between can change
 *     the inputs and so the fee a little; doubling means something else is
 *     going on, and the human should look at a fresh preview.)
 */
export function assertFeeAcceptable(
  feeSompi: bigint,
  amountSompi: bigint,
  approvedFeeSompi?: bigint,
  priorityFeeSompi: bigint = 0n
): void {
  const total = amountSompi + feeSompi;
  if (total > policy.maxSompiPerTx) {
    throw new Error(
      `total spend ${total} sompi (amount=${amountSompi} + fees=${feeSompi}) exceeds ` +
        `KASPA_MAX_SOMPI_PER_TX cap ${policy.maxSompiPerTx} sompi`
    );
  }
  if (approvedFeeSompi !== undefined) {
    // Both numbers include the priority fee, which the request fixes. Only
    // the network's own part can move between preview and signing, so only
    // that part gets the slack; otherwise a large priority fee would buy a
    // large tolerance.
    const approvedNetwork = approvedFeeSompi - priorityFeeSompi;
    const nowNetwork = feeSompi - priorityFeeSompi;
    if (approvedNetwork < 0n || nowNetwork > approvedNetwork * 2n) {
      throw new Error(
        `the fee is now ${feeSompi} sompi, against ${approvedFeeSompi} sompi shown in the ` +
          `approved preview: the network's part of it is more than double (the wallet's coins ` +
          `changed since then). Nothing was signed or sent. Preview the send again.`
      );
    }
  }
}

/**
 * Raised when a signed transaction was handed to the node and no clear
 * answer came back: it may or may not have been accepted. Reporting that as
 * a plain failure invites a retry that pays twice.
 */
export class SubmitOutcomeUnknownError extends Error {
  constructor(
    public readonly txId: string,
    public readonly earlierTxIds: string[],
    detail: string
  ) {
    super(
      `the node gave no clear answer while transaction ${txId} was being submitted (${detail}). ` +
        `It may or may not have been accepted. Do NOT send again until you have checked ` +
        `whether ${txId} exists on the network.` +
        (earlierTxIds.length > 0
          ? ` ${earlierTxIds.length} earlier transaction(s) of this send were broadcast: ` +
            `[${earlierTxIds.join(", ")}].`
          : "")
    );
    this.name = "SubmitOutcomeUnknownError";
  }
}

/** True when an error from a node call means "no answer", not "the node said no". */
export function isTransportFailure(message: string): boolean {
  return /websocket|disconnect|not connected|connection|timed out|timeout/i.test(message);
}

/**
 * True only when the node itself refused the transaction ("Rejected
 * transaction <id>: <reason>"). Every other failure of a submit is treated
 * as "outcome unknown": telling someone a payment failed when it may have
 * gone through is the expensive mistake, so that is never the default.
 *
 * A rejection that says "already" (already in the mempool, already
 * accepted) is not a refusal in that sense: it usually means the
 * transaction is in from an earlier submit, for example one whose reply was
 * lost. It is reported as unknown, so the id gets looked up instead of sent
 * again. The word also catches other replies ("already spent"); "unknown,
 * check the id" is still the right guidance for those.
 */
export function isExplicitRejection(message: string): boolean {
  return (
    /rejected transaction/i.test(message) &&
    !/already/i.test(message) &&
    !isTransportFailure(message)
  );
}

/** One built transaction of a send, as the signing loop needs it. */
export interface BuiltTx {
  feeSompi: bigint;
  /** Signs the transaction and returns its id. */
  sign(): string;
  /** Hands the signed transaction to the node; resolves to the accepted id. */
  submit(): Promise<string>;
}

/**
 * The signing loop, kept free of node and wasm objects so it can be tested.
 *
 * Order matters: the fee of ALL transactions is checked against the cap and
 * against what the human approved before the first one is signed, while
 * refusing is still free.
 */
export async function signAndSubmitBuilt(
  built: BuiltTx[],
  amountSompi: bigint,
  approvedFeeSompi: bigint,
  priorityFeeSompi: bigint
): Promise<{ txIds: string[]; totalFeeSompi: bigint }> {
  if (built.length === 0) {
    throw new Error("transaction generation failed: no transactions produced");
  }
  const totalFeeSompi = built.reduce((sum, tx) => sum + tx.feeSompi, 0n);
  assertFeeAcceptable(totalFeeSompi, amountSompi, approvedFeeSompi, priorityFeeSompi);

  const txIds: string[] = [];
  const afterEarlierBroadcasts = (e: unknown): Error => {
    const detail = e instanceof Error ? e.message : String(e);
    if (txIds.length === 0) return e instanceof Error ? e : new Error(detail);
    return new Error(
      `transaction partially completed. ${txIds.length} tx(s) broadcast: ` +
        `[${txIds.join(", ")}]. Error: ${detail}`
    );
  };

  for (const tx of built) {
    let id: string;
    try {
      id = tx.sign();
    } catch (e) {
      throw afterEarlierBroadcasts(e); // this one was never handed over
    }
    try {
      txIds.push(await tx.submit());
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      if (!isExplicitRejection(detail)) {
        throw new SubmitOutcomeUnknownError(id, [...txIds], detail);
      }
      throw afterEarlierBroadcasts(e);
    }
  }
  return { txIds, totalFeeSompi };
}

function withTimeout<T>(what: string, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} timed out after ${RPC_CALL_TIMEOUT_MS}ms`)),
        RPC_CALL_TIMEOUT_MS
      );
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// A payload is free-form data chosen by whoever asked for the send, and it
// is shown to the human who approves. It must not be able to pass itself off
// as the transaction details, on a terminal or in a client that renders
// Markdown or HTML. So it is shown as text only when it is short and made of
// letters, digits, single spaces and plain punctuation; anything else,
// including anything long, is shown as hex.
const PAYLOAD_TEXT_MAX_BYTES = 120;
const PAYLOAD_PLAIN_TEXT = /^[A-Za-z0-9 .,:;_\-\/@=+{}"']*$/;
const PAYLOAD_HEX_PER_LINE = 64;

function payloadSha256(payloadHex: string): string {
  return createHash("sha256").update(Buffer.from(payloadHex, "hex")).digest("hex");
}

/**
 * The payload block of a preview: all of the payload, never just a size.
 * It is published on chain permanently, so the approver gets to see it.
 */
export function describePayload(payloadHex: string): string {
  const bytes = payloadHex.length / 2;
  const text = Buffer.from(payloadHex, "hex").toString("latin1");
  const asText =
    bytes <= PAYLOAD_TEXT_MAX_BYTES && PAYLOAD_PLAIN_TEXT.test(text) && !text.includes("  ");
  const hex = payloadHex.toLowerCase();
  const hexLines: string[] = [];
  for (let i = 0; i < hex.length; i += PAYLOAD_HEX_PER_LINE) {
    hexLines.push(`    ${hex.substring(i, i + PAYLOAD_HEX_PER_LINE)}`);
  }
  return (
    `PAYLOAD: data attached to this transaction and published permanently on chain.\n` +
    `It was supplied with the request. It is NOT the transaction details.\n` +
    `  size:   ${bytes} bytes\n` +
    `  sha256: ${payloadSha256(payloadHex)}\n` +
    (asText ? `  text:   ${JSON.stringify(text)}\n` : `  hex:\n${hexLines.join("\n")}\n`) +
    `END OF PAYLOAD`
  );
}

/**
 * Lays out what the approver reads. The transaction details are the last
 * thing in it, so on a terminal they sit directly above the line where the
 * approval is typed however long the payload is. With a payload they are
 * also the first thing, for a client that shows the top of a long message.
 */
export function renderPreview(detailLines: string[], payloadHex?: string): string {
  if (!payloadHex) {
    return [...detailLines, "payload: none"].join("\n");
  }
  const details = [
    ...detailLines,
    `payload: ${payloadHex.length / 2} bytes, sha256 ${payloadSha256(payloadHex)}`,
  ].join("\n");
  return (
    `TRANSACTION TO APPROVE\n${details}\n\n` +
    `${describePayload(payloadHex)}\n\n` +
    `TRANSACTION TO APPROVE (the same details again, below the payload)\n${details}`
  );
}

function checkPayload(payload: unknown): void {
  if (payload === undefined || payload === null) return;
  if (typeof payload !== "string") {
    throw new Error(`payload must be a string (got ${typeof payload})`);
  }
  if (payload.length === 0) return;
  if (!/^[0-9a-fA-F]+$/.test(payload)) {
    throw new Error("payload must be hex-encoded");
  }
  if (payload.length % 2 !== 0) {
    throw new Error("payload hex length must be even");
  }
  if (payload.length > 20_000) {
    throw new Error("payload exceeds 20_000 hex chars");
  }
}

/**
 * Recipient validation scoped to a specific network. Runs the real CashAddr
 * checksum (via kaspa.Address) and refuses to send to an address whose prefix
 * doesn't match the network the preview was built for. Lives in the service
 * so Phase 3's direct callers don't have to re-implement it.
 */
function checkRecipient(to: unknown, networkId: string): void {
  assertString("to", to);
  const expectedPrefix = prefixForNetworkId(networkId);
  try {
    validateKaspaAddress(to, expectedPrefix);
  } catch (e) {
    throw new Error(
      `recipient ${e instanceof Error ? e.message : String(e)} ` +
        `(network: ${networkId})`
    );
  }
}

// KASPA_BORSH_ENDPOINT is a legacy override from when the query tools spoke a
// different wRPC encoding than the signing path. When set, it is the node
// transactions are built against and broadcast to. The network check in
// preflight() runs on that same connection, so a different node here cannot
// move coins on an unexpected network.
function getBorshEndpoint(): string {
  return process.env.KASPA_BORSH_ENDPOINT ?? process.env.KASPA_ENDPOINT ?? "ws://127.0.0.1:17210";
}

function endpointVarName(): string {
  return process.env.KASPA_BORSH_ENDPOINT ? "KASPA_BORSH_ENDPOINT" : "KASPA_ENDPOINT";
}

function connectWithTimeout(
  rpc: { connect: (options: Record<string, never>) => Promise<void> },
  timeoutMs: number
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("RPC connection timed out"));
      }
    }, timeoutMs);

    rpc.connect({}).then(
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      },
      (err: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    );
  });
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

/**
 * Create an ephemeral WASM RpcClient connected to the local node's Borsh
 * endpoint, scoped to the active wallet's network. Caller MUST disconnect
 * in a finally block.
 */
async function createRpcClient(): Promise<kaspa.RpcClient> {
  const wallet = getWallet();
  const rpc = new RpcClient({
    url: getBorshEndpoint(),
    encoding: Encoding.Borsh,
    networkId: wallet.getNetworkId(),
  });
  await connectWithTimeout(rpc, CONNECT_TIMEOUT_MS);
  return rpc;
}

// ── Plain JSON parameter bundle ───────────────────────────────────────

/**
 * Self-contained, JSON-serializable description of a pending transaction.
 *
 * Holds NO WASM objects, NO UTXO snapshots, NO PendingTransaction handles —
 * this is what the Phase 3 pending-tx map will store across the
 * preview-then-confirm boundary. signAndSubmit() re-derives all UTXO state
 * from these params at submit time so a stale preview cannot cause a
 * spend with stale inputs.
 *
 * bigints are encoded as decimal strings so the bundle round-trips cleanly
 * through JSON.stringify if we ever serialize it (e.g., for an audit log).
 */
export interface TxParams {
  to: string;
  amountSompi: string;       // bigint as decimal string
  priorityFeeSompi: string;  // bigint as decimal string
  payload?: string;          // hex
  network: string;           // network id captured at preview time
  senderAddress: string;     // captured at preview time
}

export interface BuildPreview {
  /** Human-readable summary suitable for stderr / TTY confirmation. */
  previewText: string;
  /** Fee estimate as decimal-string sompi. */
  feeSompi: string;
  /** How many chained txs the Generator would emit. */
  totalTransactions: number;
  /** Echoed back to signAndSubmit verbatim. */
  params: TxParams;
}

export interface SubmitResult {
  txId: string;
  fee: string;       // KAS string for human display
  totalTransactions: number;
  /** Present only under KASPA_TEST_MOCK_TXSERVICE: nothing was broadcast. */
  mock?: true;
}

/**
 * The signing boundary's network check. The wallet's network is only a
 * label; what decides where coins move is the node the transaction is
 * submitted to. A node looks UTXOs up by public key and ignores the address
 * prefix, so a wallet labelled testnet pointed at a mainnet node would
 * happily spend MAINNET coins while the preview said "testnet". Refuse
 * unless the node itself reports the wallet's network.
 *
 * This runs on the same connection that will broadcast, so it also covers a
 * node that changed since startup, failed network detection, and
 * KASPA_NETWORK set to something other than the node's network.
 */
export function assertNodeMatchesWallet(nodeNetworkId: unknown, walletNetworkId: string): void {
  if (typeof nodeNetworkId !== "string" || nodeNetworkId.length === 0) {
    throw new Error(
      "the node did not report which network it is on — refusing to build or sign a transaction"
    );
  }
  if (nodeNetworkId !== walletNetworkId) {
    throw new Error(
      `the node is on "${nodeNetworkId}" but the wallet is on "${walletNetworkId}" — refusing to ` +
        `build or sign a transaction. Point ${endpointVarName()} at a ${walletNetworkId} node, or set ` +
        `KASPA_NETWORK=${nodeNetworkId} and restart` +
        (nodeNetworkId === "mainnet" ? " (mainnet moves real funds)." : ".")
    );
  }
}

// ── Internal: shared validation + UTXO fetch ──────────────────────────

interface FetchedContext {
  rpc: kaspa.RpcClient;
  entries: Array<{ amount: bigint }>;
  senderAddress: string;
}

async function preflight(
  to: string,
  amountSompi: bigint,
  priorityFeeSompi: bigint
): Promise<FetchedContext> {
  // checkAmounts() must have run before reaching here. Caller contract,
  // not silent — preflight focuses on RPC-dependent checks (sync, balance).

  const wallet = getWallet();
  const senderAddress = wallet.getAddress();
  const rpc = await createRpcClient();

  try {
    const { isSynced, virtualDaaScore, networkId: nodeNetworkId } = await withTimeout(
      "getServerInfo",
      rpc.getServerInfo()
    );
    assertNodeMatchesWallet(nodeNetworkId, wallet.getNetworkId());
    if (!isSynced) {
      throw new Error("node is not synced — cannot submit transactions");
    }

    const { entries: allEntries } = await withTimeout(
      "getUtxosByAddresses",
      rpc.getUtxosByAddresses([new Address(senderAddress)])
    );
    if (!allEntries || allEntries.length === 0) {
      throw new Error(
        `no UTXOs available for address ${senderAddress}. Fund the wallet first.`
      );
    }

    // Drop mining rewards that have not matured yet (see COINBASE_MATURITY_DAA).
    const entries = (allEntries as UtxoLike[]).filter((e) =>
      isSpendable(e, BigInt(virtualDaaScore))
    );
    const immatureSompi = (allEntries as UtxoLike[]).reduce(
      (sum, e) => sum + e.amount,
      0n
    ) - entries.reduce((sum, e) => sum + e.amount, 0n);
    const immatureNote =
      immatureSompi > 0n
        ? ` (${sompiToKaspaString(immatureSompi)} KAS more is immature mining reward, not spendable yet)`
        : "";

    const totalBalance = entries.reduce((sum, e) => sum + e.amount, 0n);
    if (totalBalance < amountSompi + priorityFeeSompi) {
      throw new Error(
        `insufficient balance: have ${sompiToKaspaString(totalBalance)} KAS spendable${immatureNote}, ` +
          `need at least ${sompiToKaspaString(amountSompi)} KAS + fees`
      );
    }

    // Sort UTXOs smallest first for efficient consolidation.
    (entries as Array<{ amount: bigint }>).sort((a, b) =>
      a.amount > b.amount ? 1 : -1
    );

    return { rpc, entries: entries as Array<{ amount: bigint }>, senderAddress };
  } catch (err) {
    // Failed before we hand the rpc back to the caller — clean up here.
    try { await rpc.disconnect(); } catch { /* noop */ }
    throw err;
  }
}

function buildGenerator(
  to: string,
  amountSompi: bigint,
  priorityFeeSompi: bigint,
  payload: string | undefined,
  entries: unknown,
  senderAddress: string,
  networkId: string
): kaspa.Generator {
  return new Generator({
    entries: entries as never,
    outputs: [{ address: to, amount: amountSompi }],
    priorityFee: priorityFeeSompi,
    changeAddress: senderAddress,
    networkId,
    ...(payload ? { payload: hexToBytes(payload) } : {}),
  });
}

// ── Public: buildPreview ──────────────────────────────────────────────

export async function buildPreview(args: {
  to: string;
  amountSompi: bigint;
  priorityFeeSompi: bigint;
  payload?: string;
}): Promise<BuildPreview> {
  const { to, amountSompi, priorityFeeSompi, payload } = args;

  // Validate before any RPC. Phase 3 will call buildPreview directly, so
  // the cap, minimum-output rules, and recipient checksum/prefix must live
  // here, not just at the tool handler.
  checkAmounts(amountSompi, priorityFeeSompi);
  checkPayload(payload);

  const wallet = getWallet();
  const networkId = wallet.getNetworkId();
  checkRecipient(to, networkId);

  if (TX_MOCK) {
    // Canned preview that round-trips through the same TxParams shape so
    // signAndSubmit (also mocked) sees a faithful bundle.
    const params: TxParams = {
      to,
      amountSompi: amountSompi.toString(),
      priorityFeeSompi: priorityFeeSompi.toString(),
      ...(payload ? { payload } : {}),
      network: networkId,
      senderAddress: wallet.getAddress(),
    };
    return {
      previewText: renderPreview(
        [
          `[MOCK] network: ${networkId}`,
          `[MOCK] to: ${to}`,
          `[MOCK] amount: ${amountSompi} sompi`,
          `[MOCK] fee: 1234 sompi`,
        ],
        payload || undefined
      ),
      feeSompi: "1234",
      totalTransactions: 1,
      params,
    };
  }

  const ctx = await preflight(to, amountSompi, priorityFeeSompi);
  try {
    // Use the WASM SDK's purpose-built estimator — it returns a
    // GeneratorSummary without producing PendingTransaction handles, which
    // is exactly the shape we want for preview (no WASM objects need to
    // outlive this call).
    let summary: Awaited<ReturnType<typeof estimateTransactions>>;
    try {
      summary = await estimateTransactions({
        entries: ctx.entries as never,
        outputs: [{ address: to, amount: amountSompi }],
        priorityFee: priorityFeeSompi,
        changeAddress: ctx.senderAddress,
        networkId,
        ...(payload ? { payload: hexToBytes(payload) } : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/storage mass/i.test(msg)) {
        // Kaspa penalises very small outputs. The usual cause here is that
        // the amount is close to the balance, leaving tiny change.
        throw new Error(
          `${msg}: this send would leave change that is too small to be a valid output ` +
            `(roughly under ${sompiToKaspaString(MIN_OUTPUT_SOMPI)} KAS). Send a smaller amount ` +
            `so at least that much is left over.`
        );
      }
      throw e;
    }

    const feeSompi = BigInt(summary.fees);
    const total = Number(summary.transactions);
    if (total === 0) {
      throw new Error("transaction generation failed: no transactions produced");
    }
    assertFeeAcceptable(feeSompi, amountSompi, undefined, priorityFeeSompi);

    const params: TxParams = {
      to,
      amountSompi: amountSompi.toString(),
      priorityFeeSompi: priorityFeeSompi.toString(),
      ...(payload ? { payload } : {}),
      network: networkId,
      senderAddress: ctx.senderAddress,
    };

    const previewText = renderPreview(
      [
        `network: ${networkId}`,
        `from:    ${ctx.senderAddress}`,
        `to:      ${to}`,
        `amount:  ${sompiToKaspaString(amountSompi)} KAS (${amountSompi} sompi)`,
        `fee:     ~${sompiToKaspaString(feeSompi)} KAS (${feeSompi} sompi)`,
        `chunks:  ${total} tx(s)`,
      ],
      payload || undefined
    );

    return {
      previewText,
      feeSompi: feeSompi.toString(),
      totalTransactions: total,
      params,
    };
  } finally {
    try { await ctx.rpc.disconnect(); } catch { /* noop */ }
  }
}

// ── Public: signAndSubmit ─────────────────────────────────────────────

/**
 * @param approvedFeeSompi the fee shown in the preview the human approved
 *   (decimal-string sompi). The transaction is rebuilt here from fresh coins;
 *   its fee is checked against this before anything is signed.
 */
export async function signAndSubmit(
  params: TxParams,
  approvedFeeSompi: string
): Promise<SubmitResult> {
  // Validate the params bundle before anything else. The pending-tx map
  // (Phase 3) will only ever contain server-generated params, but
  // signAndSubmit is the signing boundary — defend it as if any caller
  // could feed it arbitrary input. Every string field is type-checked
  // explicitly; the regex/checksum validators rely on the assertion.
  if (params === null || typeof params !== "object") {
    throw new Error(`params must be an object (got ${typeof params})`);
  }
  assertString("params.network", params.network);
  assertString("params.senderAddress", params.senderAddress);

  const amountSompi = parseSompiField("amountSompi", params.amountSompi);
  const priorityFeeSompi = parseSompiField(
    "priorityFeeSompi",
    params.priorityFeeSompi
  );
  checkAmounts(amountSompi, priorityFeeSompi);
  checkPayload(params.payload);
  // Recipient checksum is verified against params.network (not the wallet's
  // current network) so the validation is consistent with the params bundle
  // even before drift guards have a chance to run.
  checkRecipient(params.to, params.network);

  const wallet = getWallet();

  if (TX_MOCK) {
    // Same drift checks as the real path so test coverage stays honest;
    // bypass only the RPC-bound work.
    if (wallet.getNetworkId() !== params.network) {
      throw new Error(
        `wallet network changed since preview: was "${params.network}", ` +
          `now "${wallet.getNetworkId()}"`
      );
    }
    if (wallet.getAddress() !== params.senderAddress) {
      throw new Error(
        `wallet sender address changed since preview: was "${params.senderAddress}", ` +
          `now "${wallet.getAddress()}"`
      );
    }
    return {
      txId: "0xmocktx" + Math.floor(Math.random() * 1e9).toString(16),
      fee: "0.00001234",
      totalTransactions: 1,
      mock: true,
    };
  }

  // Network drift guard: if the active wallet's network changed between
  // preview and submit, refuse rather than sending to the wrong network's
  // address.
  if (wallet.getNetworkId() !== params.network) {
    throw new Error(
      `wallet network changed since preview: was "${params.network}", ` +
        `now "${wallet.getNetworkId()}"`
    );
  }
  if (wallet.getAddress() !== params.senderAddress) {
    throw new Error(
      `wallet sender address changed since preview: was "${params.senderAddress}", ` +
        `now "${wallet.getAddress()}"`
    );
  }

  const approvedFee = parseSompiField("approvedFeeSompi", approvedFeeSompi);

  // Re-fetch UTXOs fresh. We deliberately do not reuse anything from the
  // preview step — the preview is a state-machine handle, not a snapshot.
  const ctx = await preflight(params.to, amountSompi, priorityFeeSompi);

  try {
    const generator = buildGenerator(
      params.to,
      amountSompi,
      priorityFeeSompi,
      params.payload,
      ctx.entries,
      ctx.senderAddress,
      params.network
    );

    // Build every transaction of the send BEFORE signing any of them, so the
    // fee can be checked against what the human approved while refusing is
    // still free.
    const built: BuiltTx[] = [];
    let pending: kaspa.PendingTransaction | undefined;
    while ((pending = await generator.next())) {
      const tx = pending;
      built.push({
        feeSompi: BigInt(tx.feeAmount),
        // The id does not depend on the signature; it is read here so a lost
        // reply can still be reported with the id to look up.
        sign: () => {
          tx.sign([wallet.getPrivateKey()]);
          return tx.id;
        },
        submit: () => withTimeout("submitTransaction", tx.submit(ctx.rpc)),
      });
    }

    const { txIds, totalFeeSompi } = await signAndSubmitBuilt(
      built,
      amountSompi,
      approvedFee,
      priorityFeeSompi
    );
    return {
      txId: txIds[txIds.length - 1],
      fee: sompiToKaspaString(totalFeeSompi).toString(),
      totalTransactions: txIds.length,
    };
  } finally {
    try { await ctx.rpc.disconnect(); } catch { /* noop */ }
  }
}
