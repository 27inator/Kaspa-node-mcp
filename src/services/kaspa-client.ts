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

const { RpcClient, Encoding } = kaspa;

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
 * Converts bigint values to numbers for JSON.stringify compatibility.
 */
function toPlainObject(value: unknown): unknown {
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toPlainObject);
  }
  if (typeof value === "object") {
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
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = (async () => {
      // Track the timeout timer explicitly so we can clear it on a fast
      // successful connect; otherwise it lingers and pins the event loop
      // until the timeout fires.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.rpc.connect({}),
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
        console.error(`[kaspa-mcp] Connected to ${this.config.endpoint} (Borsh)`);
        await this.reportNetwork();
      } finally {
        if (timer) clearTimeout(timer);
        // Clear regardless of outcome so a failed connect doesn't permanently
        // pin a rejected promise; the next caller gets to try again.
        this.connectPromise = null;
      }
    })();
    return this.connectPromise;
  }

  /** Best-effort: a node that cannot answer leaves network selection unchanged. */
  private async reportNetwork(): Promise<void> {
    if (!this.config.onNetworkDetected) return;
    try {
      const info = await this.request("getServerInfo");
      if (typeof info.networkId === "string") {
        this.config.onNetworkDetected(info.networkId);
      }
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
    try {
      await this.rpc.disconnect();
    } catch {
      // ignore disconnect errors
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  /**
   * Send an RPC request and wait for the response.
   * Maps method names to kaspa-wasm RpcClient methods.
   */
  async request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!this.connected) {
      await this.connect();
    }

    const fn = (this.rpc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[method];
    if (typeof fn !== "function") {
      throw new Error(`Unknown RPC method: ${method}`);
    }

    const hasParams = Object.keys(params).length > 0;

    // Track the timeout timer explicitly so we can clear it on a fast
    // successful RPC; otherwise it lingers up to requestTimeoutMs after
    // each call and pins the event loop, delaying process exit. Same
    // pattern as connect() uses; this is the per-request counterpart.
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        fn.call(this.rpc, hasParams ? params : undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Request ${method} timed out after ${this.config.requestTimeoutMs}ms`)),
            this.config.requestTimeoutMs,
          );
        }),
      ]);
      return toPlainObject(result) as Record<string, unknown>;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
