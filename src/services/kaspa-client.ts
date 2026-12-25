/**
 * Kaspa wRPC Borsh client.
 *
 * Wraps kaspa-wasm's RpcClient with Borsh encoding to communicate
 * with any rusty-kaspa node's Borsh wRPC endpoint (--rpclisten-borsh).
 * No JSON wRPC endpoint (--rpclisten-json) is needed.
 *
 * Network-agnostic: works with mainnet, testnet-10, testnet-11,
 * any other testnet, devnet, simnet — just point it at the right endpoint.
 */

import * as kaspa from "kaspa-wasm";
import { bigintToJson } from "../types.js";

const { RpcClient, Encoding } = kaspa;

// When the node drops the socket, kaspa-wasm reconnects by itself within a
// few seconds (measured: ~4s). Until then every call fails with "WebSocket
// is not connected". Such a request never left this process, so it is safe
// to wait and send it again. A drop in the middle of a request ("WebSocket
// disconnected") is NOT retried: repeating the request that made the node
// hang up would only repeat the hang-up.
const RECONNECT_WAIT_MS = 8_000;
const RECONNECT_POLL_MS = 500;

function isSocketDown(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /WebSocket is not connected/i.test(msg);
}

export interface KaspaClientConfig {
  /** wRPC Borsh WebSocket URL, e.g. ws://127.0.0.1:17210 */
  endpoint: string;
  /** Optional network ID (e.g. "mainnet", "testnet-10", "testnet-12"). Auto-detected if omitted. */
  networkId?: string;
  /** Called after each successful connect with the network id the node reports. */
  onNetworkDetected?: (networkId: string) => void;
  /** Connection timeout in ms (default: 10000) */
  connectTimeoutMs?: number;
  /** Per-request timeout in ms (default: 30000) */
  requestTimeoutMs?: number;
}

/**
 * Recursively convert WASM response objects to plain JSON-serializable objects.
 *
 * - kaspa-wasm class instances (e.g. UtxoEntryReference) expose their data
 *   only through getters and toJSON(); their sole own property is an
 *   internal pointer. They are unwrapped via toJSON() first.
 * - bigint becomes a number when it fits exactly, otherwise a decimal
 *   string (see bigintToJson) — never a rounded number.
 */
export function toPlainObject(value: unknown): unknown {
  if (typeof value === "bigint") {
    return bigintToJson(value);
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toPlainObject);
  }
  if (typeof value === "object") {
    const maybeJson = (value as { toJSON?: () => unknown }).toJSON;
    if (typeof maybeJson === "function") {
      const unwrapped = maybeJson.call(value);
      if (unwrapped !== value) return toPlainObject(unwrapped);
    }
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      result[key] = toPlainObject(val);
    }
    return result;
  }
  return value;
}

export class KaspaWrpcClient {
  private rpc: kaspa.RpcClient;
  private config: KaspaClientConfig & { connectTimeoutMs: number; requestTimeoutMs: number };
  private connected = false;
  // Mutex so concurrent connect() calls (eager warm-up + lazy first request)
  // collapse into a single underlying rpc.connect({}). Without this, two
  // callers can race on the same WASM RpcClient.
  private connectPromise: Promise<void> | null = null;
  /**
   * The wasm client's own connect attempt. It retries by itself until it
   * gets through, so it is kept across our timeouts and waited on again by
   * the next connect() instead of starting a second attempt beside it.
   */
  private rpcConnect: Promise<void> | null = null;
  // Network id the node last reported. Cleared whenever the socket drops,
  // so nothing keeps trusting an answer from a previous connection.
  private nodeNetworkId: string | null = null;

  constructor(config: KaspaClientConfig) {
    this.config = {
      connectTimeoutMs: 10000,
      requestTimeoutMs: 30000,
      ...config,
    };

    const rpcConfig: kaspa.IRpcConfig = {
      url: this.config.endpoint,
      encoding: Encoding.Borsh,
    };
    if (this.config.networkId) {
      rpcConfig.networkId = this.config.networkId;
    }
    this.rpc = new RpcClient(rpcConfig);
    this.rpc.addEventListener("disconnect", () => {
      this.nodeNetworkId = null;
    });
  }

  async connect(): Promise<void> {
    // In-flight connect first: `connected` flips to true before network
    // detection has finished, and a caller arriving in that window must
    // wait for the whole thing rather than proceed with the network unknown.
    if (this.connectPromise) return this.connectPromise;
    if (this.connected) return;

    this.connectPromise = (async () => {
      // Track the timeout timer explicitly so we can clear it on a fast
      // successful connect; otherwise it lingers and pins the event loop
      // until the timeout fires.
      let timer: NodeJS.Timeout | undefined;
      try {
        if (!this.rpcConnect) {
          const attempt: Promise<void> = this.rpc.connect({});
          this.rpcConnect = attempt;
          // A failed attempt is forgotten so the next call starts a new one.
          attempt.catch(() => {
            if (this.rpcConnect === attempt) this.rpcConnect = null;
          });
        }
        await Promise.race([
          this.rpcConnect,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(
                `Connection to ${this.config.endpoint} timed out after ${this.config.connectTimeoutMs}ms`
              )),
              this.config.connectTimeoutMs,
            );
          }),
        ]);
        this.connected = true;
        this.rpcConnect = null;
        console.error(`[kaspa-mcp] Connected to ${this.config.endpoint} (Borsh)`);
        await this.reportNetwork();
      } finally {
        if (timer) clearTimeout(timer);
        // Clear regardless of outcome so a failed connect doesn't permanently
        // pin a rejected promise; the next caller gets to try again.
        //
        // After a timeout the wasm client is still trying in the background,
        // and that attempt is deliberately NOT cancelled here. Closing a
        // socket that has connected at TCP level but not finished the
        // WebSocket handshake makes the ws library raise an "error" event
        // nobody listens for, which kills the whole process (reproduced
        // offline against a port that accepts and then stays silent). The
        // attempt stays in `rpcConnect` and the next connect() waits on it.
        // The cost of leaving it: the process no longer ends by itself, so
        // shutdown forces the exit.
        this.connectPromise = null;
      }
    })();
    return this.connectPromise;
  }

  /**
   * The network id the node reports ("mainnet", "testnet-10", ...). Asks
   * the node when it is not known yet (first use, or after a reconnect).
   * Throws if it cannot be determined — callers that depend on the network
   * must not guess.
   */
  async getNodeNetworkId(): Promise<string> {
    await this.connect();
    if (this.nodeNetworkId === null) await this.detectNetwork();
    if (this.nodeNetworkId === null) {
      throw new Error("the node did not report which network it is on");
    }
    return this.nodeNetworkId;
  }

  private async detectNetwork(): Promise<void> {
    const info = await this.request("getServerInfo");
    if (typeof info.networkId !== "string" || info.networkId.length === 0) return;
    this.nodeNetworkId = info.networkId;
    this.config.onNetworkDetected?.(info.networkId);
  }

  /** Best-effort at connect time; getNodeNetworkId() is the strict path. */
  private async reportNetwork(): Promise<void> {
    try {
      await this.detectNetwork();
    } catch (err) {
      console.error(
        `[kaspa-mcp] Could not read network id from node: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    // Only close a socket that is open. Closing one that is still connecting
    // can kill the process (see connect()); such an attempt is left alone
    // and the caller, which is on its way out, exits regardless.
    if (this.rpc.isConnected !== true) return;
    this.rpcConnect = null;
    try {
      await this.rpc.disconnect();
    } catch {
      // ignore disconnect errors
    }
  }

  /**
   * Whether there is a live socket right now. `connected` alone only says
   * that connect() succeeded once; the wasm client knows if the socket has
   * dropped since.
   */
  isConnected(): boolean {
    return this.connected && this.rpc.isConnected === true;
  }

  /**
   * Send an RPC request and wait for the response, converted to plain JSON.
   * Maps method names to kaspa-wasm RpcClient methods.
   */
  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return toPlainObject(await this.requestRaw(method, params)) as Record<string, unknown>;
  }

  /**
   * Same as request() but returns the kaspa-wasm result untouched. Use it
   * when a response can hold a very large list (an address may own
   * hundreds of thousands of UTXOs) and only part of it should be
   * converted and returned.
   */
  async requestRaw(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.connected) {
      await this.connect();
    }

    const fn = (this.rpc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[method];
    if (typeof fn !== "function") {
      throw new Error(`Unknown RPC method: ${method}`);
    }

    const hasParams = Object.keys(params).length > 0;

    const waitUntil = Date.now() + RECONNECT_WAIT_MS;
    for (;;) {
      try {
        return await this.callOnce(fn, method, hasParams ? params : undefined);
      } catch (err) {
        if (!isSocketDown(err) || Date.now() >= waitUntil) throw err;
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_POLL_MS));
      }
    }
  }

  private async callOnce(
    fn: (...args: unknown[]) => Promise<unknown>,
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<unknown> {
    // Track the timeout timer explicitly so we can clear it on a fast
    // successful RPC; otherwise it lingers up to requestTimeoutMs after
    // each call and pins the event loop, delaying process exit. Same
    // pattern as connect() uses; this is the per-request counterpart.
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        fn.call(this.rpc, params),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Request ${method} timed out after ${this.config.requestTimeoutMs}ms`)),
            this.config.requestTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
