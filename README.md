# kaspa-node-mcp

MCP server for interacting with any [rusty-kaspa](https://github.com/kaspanet/rusty-kaspa) node via wRPC Borsh over WebSocket.

Gives AI agents (Claude Code, OpenClaw, etc.) the ability to query the Kaspa blockchain, manage a wallet, preview transactions, and — only with explicit human approval — broadcast them.

## What's in the box

- **Read-only queries** against any Kaspa network — mainnet and testnet-10 are the primary targets; any other testnet (testnet-12, testnet-14, …), devnet and simnet also work
- **BIP39/BIP44 wallet** with AES-256-GCM + scrypt (N=65536, r=8, p=1) encrypted persistence
- **Hardened HTTP transport** (off by default; loopback-only, bearer-auth, Host/Origin allowlist)
- **Two-step signing** — the model proposes, the *user* approves via MCP elicitation or a `/dev/tty` prompt
- **Operator-set caps** on per-tx spend, preview rate, and signing rate
- **Append-only audit log** at `~/.kaspa-mcp/audit.log`
- **KPM anchor verification** (`KPM1 || mode || hash` payload format)

> **Status: hardening pass complete (Phases 0–5).** The README, the threat model, and the launch recipes below all reflect the current code. There are no `kaspa_load_wallet`, no `TRANSPORT=http`, no password-as-tool-argument paths anymore — if you see those mentioned somewhere, that doc is stale.

## Security model

The default posture is **read-only stdio**. Every additional capability is gated behind an explicit env flag so a misconfigured launch never accidentally exposes signing or HTTP.

| Capability | Default | Enable with |
|---|---|---|
| Read-only Kaspa queries | ✓ | (always on) |
| HTTP transport | OFF | `KASPA_ENABLE_HTTP=1` + `KASPA_MCP_TOKEN` |
| Wallet setup (generate mnemonic / save) | OFF | `KASPA_ENABLE_WALLET_SETUP=1` |
| Signing (preview + confirm send) | OFF | `KASPA_ENABLE_SIGNING=1` |

Tools whose gate is OFF are **not advertised** in `tools/list` — the model can't see them, can't try them.

### Threat model — what this server defends against

| Threat | Defense |
|---|---|
| Browser pages reaching loopback HTTP via DNS rebinding | `Host` header allowlist, bind to `127.0.0.1` only |
| Cross-origin probes | `Origin` allowlist (empty by default — any `Origin` is rejected) |
| Bearer token brute force | Constant-time compare, ASCII-only token, ≥32 chars, **process-global rate limit** sits before auth |
| Body-size DoS | 256 KB body cap, applied *after* auth so unauth requests don't force JSON parsing. A POST that is not `application/json` gets 415, so the cap cannot be sidestepped with a look-alike content type |
| Per-request McpServer race | One fresh `McpServer` per `/mcp` request, with shared upstream client |
| Model self-authorizing a broadcast | `kaspa_send_transaction` builds a preview only; `kaspa_confirm_send_transaction` requires user approval via MCP elicitation or `/dev/tty`. There is no single-call send. See "How strong the approval is" below |
| Approving a transaction you never saw | The terminal prompt prints the whole preview (network, sender, recipient, amount, fee, payload) and the transaction details are the last thing above the line where you type `APPROVE <digest>`; the elicitation message carries the same preview |
| Payload you did not read | The preview shows the whole payload with its byte count and SHA-256, not just a length |
| Payload that imitates the transaction details | A payload is free text from whoever asked for the send. It is shown as text only when it is at most 120 bytes of letters, digits, single spaces and plain punctuation; anything longer, padded, or containing markup is shown as hex. The real details are printed before **and** after the payload, so no payload can push them off the top of a dialog or away from the terminal's approval line |
| Fee changed between preview and signing | Signing is refused if the network's part of the real fee is more than twice what the approved preview showed (a priority fee is fixed by the request and gets no slack); nothing is signed and you preview again |
| Paying twice after an unclear failure | A submit counts as failed only when the node explicitly rejects the transaction. A dropped connection, a timeout, any other error, and a rejection that says the transaction is "already" in (it got through on an earlier try) are reported as outcome **unknown**, with the transaction id to look up and a warning not to send again until you have checked |
| A send cut off when the client or the server goes away | Shutdown first lets an approved send finish (up to 75 seconds) so its outcome and transaction id reach the audit log, and stops any terminal prompt still waiting so none is left on the terminal |
| Wallet labelled testnet pointed at a mainnet node (a node ignores address prefixes, so it would spend real coins) | Before building or signing, the node that will receive the transaction must report the wallet's exact network; otherwise the send is refused |
| Stale preview replayed after parameters changed | Confirm digest includes a server nonce; single-use, 5-min TTL pending map |
| Confirm-token reuse / leakage | Atomic consume-then-delete; tokens never logged raw (sha256[:16] hashes in audit) |
| Excessive amount via tool args | Per-tx cap on **amount + every fee** (network fee and priority fee; `KASPA_MAX_SOMPI_PER_TX`, default 1000 KAS), checked at preview and again at signing |
| A second wallet silently replacing the first | The wallet file is created exclusively; if one exists the call is refused and the existing file is left untouched, even when two calls race |
| New wallet created for the wrong network | `kaspa_generate_mnemonic` takes the network from `KASPA_NETWORK`, else from the node. It never guesses: if neither is available no wallet is created |
| Test switch that fakes broadcasts left on | `KASPA_TEST_MOCK_TXSERVICE=1` stops the server at startup unless the node endpoint is the dead test endpoint `ws://127.0.0.1:1` |
| Preview spam filling the pending map / burning RPC | Preview rate limit + pending-map cap (`KASPA_MAX_PENDING_TX`, default 50) |
| Mnemonic / password in LLM transcript | Mnemonic displayed **only on `/dev/tty`**; password from env or `/dev/tty`, never as a tool argument |
| Audit-log disk flood from a denial loop | Rate-limit events are accumulated in memory and flushed once per 5s window |

### What this server does NOT defend against

- A compromised local host. If an attacker has read access to `~/.kaspa-mcp/wallet.enc` AND can grab the password (env, keylogger, swap), they have the wallet. The encryption is meaningful against casual disk reads, not local-root.
- A malicious Kaspa node. The server trusts the upstream node it's pointed at.
- An agent that can read your MCP client's config file. `KASPA_MNEMONIC`, `KASPA_PRIVATE_KEY` and `KASPA_WALLET_PASSWORD` placed in an `env` block sit there in plain text, and an agent with file access can read them without going through this server at all. Prefer the encrypted file, with the password typed at a terminal the client does not share (see "How strong the approval is").
- A flood of unauthenticated HTTP requests. The rate limit runs before authentication and is shared by all callers, so anything that can reach the loopback port without a foreign `Host` or `Origin` header can lock out the real client for as long as it keeps going: another local process, or a web page in your browser whose requests carry no `Origin` (not verified against a browser; it depends on the browser's local-network rules). No request gets past authentication this way and nothing can be sent or sent twice; it affects availability only.
- Total spend over time. The cap is per transaction; there is no daily or cumulative limit. The signing rate limit (5 per minute by default) is the only brake.
- Side-channel leaks of the mnemonic through `kaspa-wasm` internals. JS strings are immutable; we drop our references but cannot guarantee in-process erasure.

### How strong the approval is

The two approval channels are not equal.

- **Terminal (`/dev/tty`)** is the stronger one. The prompt is written to and read from your terminal by a separate process, outside the MCP conversation. It is always used in HTTP mode. Two limits:
  - **A shared terminal.** When a full-screen client starts the server (stdio mode), both read the same terminal, and keystrokes meant for the server's prompt can go to the client instead. An approval may not register, and a wallet password typed there can end up in the client's input box, where the model can read it. If a prompt does not react to your first keystrokes, stop typing. To give prompts a terminal of their own, run the server in HTTP mode from a separate terminal and point the client at it.
  - **An agent with a shell.** A coding agent that can run commands as you on the same machine is a local program like any other: on some systems it can write to your terminal, and it can read files you can read. The terminal prompt keeps the approval out of the MCP conversation; it does not protect against a model that has been given a shell on the machine that holds the wallet.
- **MCP elicitation** (stdio mode, when the client supports it) is only as strong as the client. The server sends the preview and asks the client to collect your answer. A client that auto-answers elicitations, or lets the model answer them, removes the human from the loop, and this server cannot detect that. Use a client you trust to show the prompt to you, and check its settings for anything that auto-accepts.

More generally, any local program running as you may be able to type into your terminal. That is a compromised host, which is out of scope above.

## Tools

### Always registered (read-only)

| Tool | Purpose |
|---|---|
| `kaspa_get_info` | Node health |
| `kaspa_get_server_info` | Network ID, RPC version, DAA score |
| `kaspa_get_block_dag_info` | DAG state |
| `kaspa_get_block` | Fetch block by hash |
| `kaspa_get_balance` | Address balance |
| `kaspa_get_utxos` | UTXOs for up to 100 addresses. Count and total cover every UTXO; only the largest `limit` (default 100, max 1000) are listed |
| `kaspa_find_transaction_in_block` | Find/parse a tx in a specific block |
| `kaspa_search_blocks_for_transaction` | BFS recent blocks for a tx |
| `kaspa_verify_kpm_anchor` | Verify a KPM anchor payload |
| `kaspa_get_coin_supply` | Circulating / max supply |
| `kaspa_get_my_address` | Show active wallet address (errors if none) |
| `kaspa_estimate_fee` | Fee estimates |

### Gated by `KASPA_ENABLE_WALLET_SETUP=1`

| Tool | Purpose |
|---|---|
| `kaspa_generate_mnemonic` | Generate BIP39 mnemonic, encrypt to disk. Mnemonic is displayed **only on `/dev/tty`**; the tool result returns `{status, path, address, fingerprint}` — never the words. The network is `KASPA_NETWORK`, else the one the node reports; with neither, the call fails and creates nothing. Refuses if a wallet file already exists. |
| `kaspa_save_wallet` | Encrypt currently-active mnemonic-based wallet to disk. Password from env or `/dev/tty`. Schema is `{}` — no `password` argument. Refuses if a wallet file already exists, and while the wallet's network is still a placeholder (no `KASPA_NETWORK`, node not yet heard from). |

### Gated by `KASPA_ENABLE_SIGNING=1`

| Tool | Purpose |
|---|---|
| `kaspa_send_transaction` | **Preview only.** Builds and validates a transaction, stores it in a pending-confirmation map, returns `{confirm_token, digest, preview, expires_at}`. Does NOT sign, does NOT broadcast. |
| `kaspa_confirm_send_transaction` | Asks the user to approve via MCP elicitation (stdio, if the client supports it) or a `/dev/tty` prompt (always in HTTP mode). Only on approval: re-fetches UTXOs, re-checks the cap and the fee, signs, broadcasts. Single-use token; 5-min TTL. Returns `status: "submitted"`, or an error with `outcome: "unknown"` and the `txId` to check when the node gave no clear answer to the submit. |

## Wallet activation — how it gets a wallet

Three ways, in order of preference:

1. **Encrypted file** at `~/.kaspa-mcp/wallet.enc`, unlocked at startup. Requires `KASPA_ENABLE_SIGNING=1` *or* `KASPA_ENABLE_WALLET_SETUP=1`. Password source: `KASPA_WALLET_PASSWORD` env (tried first if set) → `/dev/tty` prompt (60s timeout). Unlock runs **after** the MCP transport is up, in a child `sh` process, so it doesn't block initialization. The file records the network it was created for; if `KASPA_NETWORK` is set, that wins and the server logs the difference. The same words give the same keys on every network, so this only changes which network the wallet is used on. A file that decrypts but cannot be used (unknown network, mainnet without `KASPA_NETWORK=mainnet`, bad account index) is **not** activated and the reason is logged.
2. `KASPA_MNEMONIC` env var. In a client config file this is plain text that an agent with file access can read; see "What this server does NOT defend against".
3. `KASPA_PRIVATE_KEY` env var (raw hex; cannot be re-saved with `kaspa_save_wallet`).

The old `kaspa_load_wallet(password)` tool is **removed**. Tool arguments traverse the LLM's context window; passing a password through one defeats the encryption.

## Launch recipes

### Read-only (default — no wallet, no signing)

```bash
KASPA_ENDPOINT=ws://127.0.0.1:17210 node dist/index.js
```

Use this for chain queries, KPM anchor verification, etc. None of the wallet/signing tools are advertised.

### Claude Code MCP config (stdio)

```json
{
  "mcpServers": {
    "kaspa-node": {
      "command": "node",
      "args": ["/path/to/kaspa-node-mcp/dist/index.js"],
      "env": {
        "KASPA_ENDPOINT": "ws://127.0.0.1:17210"
      }
    }
  }
}
```

For signing, add `KASPA_ENABLE_SIGNING: "1"` to the `env` block (and have an encrypted wallet or `KASPA_MNEMONIC` in env).

### Wallet setup (one-time, interactive)

```bash
KASPA_ENABLE_WALLET_SETUP=1 KASPA_ENDPOINT=ws://127.0.0.1:17210 node dist/index.js
```

Then ask Claude (or whatever client) to call `kaspa_generate_mnemonic`. The 24 words appear on your terminal — **write them down** — and the encrypted file is created. Stop the server, drop the setup flag, and relaunch with signing enabled.

### Production signing (stdio, interactive)

```bash
KASPA_ENABLE_SIGNING=1 \
KASPA_ENDPOINT=ws://127.0.0.1:17210 \
node dist/index.js
```

At startup the server prompts for the wallet password on `/dev/tty`. Once unlocked, `kaspa_send_transaction` builds previews; `kaspa_confirm_send_transaction` asks the user (via elicitation or TTY) before broadcasting.

For headless setups, set `KASPA_WALLET_PASSWORD=...` to skip the prompt. Note that env vars can leak via shell history, launch configs, crash reports, and process inspection — prefer the TTY path for interactive launches.

### HTTP transport (hardened)

```bash
KASPA_ENABLE_HTTP=1 \
KASPA_MCP_TOKEN="$(openssl rand -hex 32)" \
KASPA_ENDPOINT=ws://127.0.0.1:17210 \
PORT=3001 \
node dist/index.js
```

Then register `http://127.0.0.1:3001/mcp` with the bearer token in your client. The server binds **127.0.0.1 only**; cross-host access requires a separate reverse proxy you control.

The legacy `TRANSPORT=http` flag is gone — the server exits 1 if it sees it without `KASPA_ENABLE_HTTP=1`, to make sure stale launch configs surface the migration.

## Environment variable reference

### Network / wallet

| Variable | Default | Purpose |
|---|---|---|
| `KASPA_ENDPOINT` | `ws://127.0.0.1:17210` | wRPC Borsh WebSocket URL |
| `KASPA_BORSH_ENDPOINT` |  | Legacy. If set, **sends** go to this URL instead of `KASPA_ENDPOINT` (queries still use `KASPA_ENDPOINT`). Leave it unset unless you mean that. The network check before every send runs against this connection, and its refusal names this variable. |
| `KASPA_NETWORK` | *(auto)* | `mainnet`, `testnet-<n>` (e.g. `testnet-10`, `testnet-12`, `testnet-14`), `devnet`, `simnet`. If unset, the wallet follows the network the connected node reports; a wallet from `KASPA_MNEMONIC` / `KASPA_PRIVATE_KEY` that is used before the node has answered is labelled `testnet-10` until it does. New wallets from `kaspa_generate_mnemonic` never use that fallback: they need `KASPA_NETWORK` or a reachable node. If set, it also overrides the network recorded in the encrypted wallet file. **Mainnet always requires `KASPA_NETWORK=mainnet`:** it is never auto-followed from a node, a wallet file stored as mainnet is not activated at unlock, and `kaspa_generate_mnemonic` refuses `network: "mainnet"` without it. If set and the node disagrees, a warning is logged and **sends are refused**: the wallet's network must equal the network the node itself reports. |
| `KASPA_ACCOUNT_INDEX` | `0` | BIP44 account index |
| `KASPA_MNEMONIC` |  | BIP39 phrase (alternative to encrypted file) |
| `KASPA_PRIVATE_KEY` |  | Raw hex private key (unsaveable) |
| `KASPA_WALLET_PASSWORD` |  | Wallet password for headless setups. **Less preferred than TTY** — leaks via shell history / process inspection. |

### Capability gates (all default OFF)

| Variable | Effect |
|---|---|
| `KASPA_ENABLE_HTTP=1` | Enables the HTTP transport. Requires `KASPA_MCP_TOKEN`. |
| `KASPA_ENABLE_SIGNING=1` | Registers `kaspa_send_transaction` + `kaspa_confirm_send_transaction` and triggers startup wallet unlock. |
| `KASPA_ENABLE_WALLET_SETUP=1` | Registers `kaspa_generate_mnemonic` + `kaspa_save_wallet`. Also triggers startup unlock if a wallet file exists. |

### HTTP-specific

| Variable | Default | Notes |
|---|---|---|
| `KASPA_MCP_TOKEN` |  | Bearer token. **Required** when HTTP is enabled. ≥32 chars, ASCII (hex / base64 / base64url). Generate with `openssl rand -hex 32`. |
| `KASPA_ALLOWED_ORIGINS` | *(empty)* | Comma-separated allowlist for `Origin` header. Empty means: any request that sends an `Origin` header is rejected — meant for non-browser clients. |
| `PORT` | `3000` | Loopback bind port. |

### Caps and rate limits

| Variable | Default | Notes |
|---|---|---|
| `KASPA_MAX_SOMPI_PER_TX` | `100_000_000_000` (1000 KAS) | Enforced on **amount + every fee** (network fee and priority fee, not just amount), inside `buildPreview` and again inside `signAndSubmit` on the real transaction. |
| `KASPA_MAX_PENDING_TX` | `50` | Hard cap on simultaneous unconfirmed previews. |
| `KASPA_HTTP_RATE_CAPACITY` | `60` | HTTP token-bucket burst. Process-global (loopback-only). |
| `KASPA_HTTP_RATE_REFILL_PER_SEC` | `2` | HTTP refill. |
| `KASPA_PREVIEW_RATE_CAPACITY` | `10` | Preview burst (gates `kaspa_send_transaction`). |
| `KASPA_PREVIEW_RATE_REFILL_PER_SEC` | `~0.167` (10/min) | Preview refill. |
| `KASPA_SIGNING_RATE_CAPACITY` | `5` | Signing burst (gates `kaspa_confirm_send_transaction`, fires **before** consuming the pending entry, so a denial doesn't burn the token). |
| `KASPA_SIGNING_RATE_REFILL_PER_SEC` | `~0.083` (5/min) | Signing refill. |

### Test-only — **never set in production**

These exist purely so the in-repo test suite can exercise behavior that's otherwise time- or hardware-dependent. The server emits loud warnings to stderr when any of them are set.

| Variable | Purpose |
|---|---|
| `KASPA_TEST_MOCK_TXSERVICE=1` | Makes `buildPreview` and `signAndSubmit` return canned data **without** touching the Kaspa node. The two-step HTTP integration test uses this to exercise the pending-map singleton without needing a live node. Emits a loud stderr banner on startup. **The server refuses to start with it unless every node endpoint (`KASPA_ENDPOINT`, and `KASPA_BORSH_ENDPOINT` if set) is the dead test endpoint `ws://127.0.0.1:1`.** Under it a preview is marked `[MOCK]` in its text, and a confirm result and its audit record say `status: "mock_not_broadcast"`, `mock: true`. |
| `KASPA_WALLET_UNLOCK_TIMEOUT_MS` | Shortens the 60s TTY-unlock timeout for tests on systems where `/dev/tty` is openable. Emits a stderr warning the first time the override fires. |

## Audit log

Appended to `~/.kaspa-mcp/audit.log` (chmod 600), one JSON object per line.

Events:

| Event | Fields (besides `ts`, `pid`) |
|---|---|
| `wallet_unlocked` | `source` (`env` / `tty`), `network`, `address` |
| `wallet_generated` | `network`, `address`, `path`, `displayed` (false when the file was written but the words could not be shown) |
| `wallet_saved` | `network`, `address`, `path`, `source` (`env` / `tty`, where the password came from) |
| `send_preview_created` | `tokenHash` (sha256[:16] of confirm_token), `digest`, `network`, `to`, `amountSompi`, `priorityFeeSompi`, `feeSompiEstimate`, `payloadBytes`, `senderAddress`, `expiresAt` |
| `confirm_attempted` | `tokenHash`, `digest`, `approved` (bool), `method` (`elicitation` / `tty`) or `reason` |
| `confirm_submitted` | `tokenHash`, `digest`, `txId`, `fee`, `totalTransactions`, `method`; `mock: true` only under the test switch |
| `confirm_failed` | `reason` (`bad_token_format` / `unknown_or_expired` / `submit_error` / `submit_outcome_unknown`), plus `tokenHash`, `digest`, `method` when known. `submit_outcome_unknown` also carries the `txId` to look up (and `earlierTxIds` already broadcast for the same send): the transaction may have been accepted |
| `rate_limited` | `layer` (`http` / `preview` / `signing`), `count`, `firstAt`, `lastAt` — **aggregated** over a ~5s window so a denial loop can't drive sync disk writes |
| `pending_cap_reached` | `cap`, `current` |

What's **not** in the audit log:
- Bearer tokens, confirm tokens, mnemonics, seeds, private keys, wallet passwords (defense-in-depth: a central redactor in `audit.ts` scrubs any field whose name contains `password / mnemonic / seed / secret / bearer / auth / private / token`, walking nested objects, with `*Hash` keys exempted as opaque correlation IDs).
- Full transaction payloads — only the byte count.

Not recorded today: failed unlock attempts and refused wallet generation or save calls (a failed unlock is reported on stderr only). A `confirm_attempted` record with `approved: true` and no `confirm_submitted` or `confirm_failed` after it for the same `tokenHash` means the server was stopped in the middle of that send (killed, or still unfinished 75 seconds into a shutdown): treat its outcome as unknown. If the log cannot be written, the server says so on stderr **once per process** and carries on; later failures are silent and a send is not blocked by a failed log write. The log is a record, not a control: the approval and the chain are what protect a send.

You are responsible for retention and rotation. The server appends; it doesn't truncate.

## KPM anchor verification

The `kaspa_verify_kpm_anchor` tool parses the on-chain payload format used by KPM:

```
Bytes: "KPM1" (4) || modeByte (1) || hash (32)   = 37 bytes total
modeByte 0x01 = INDIVIDUAL (single event hash)
modeByte 0x02 = MERKLE (Merkle root)
```

Verification flow:

1. KPM anchors data in block B with txid T.
2. Call `kaspa_verify_kpm_anchor` with `blockHash=B`, `transactionId=T`, `expectedHash=X`.
3. The tool fetches B, finds T, parses the KPM payload, returns `verified: true` iff the on-chain hash matches.

## Development

```bash
npm install
npm run build      # tsc → dist/
npm run dev        # watch mode
npm start          # node dist/index.js
```

### Test suites

Thirteen test files at the repo root. They need no node and touch nothing of yours: each runs with a temporary `HOME`, no inherited `KASPA_*` variables, and a node endpoint that cannot connect (`hermetic-env.mjs`). A suite waits for the server it started itself and stops it when the run ends, an interrupt included, so a server left over from an earlier run makes the suite fail instead of answering for it. Run them all with:

```bash
npm test
```

`npm test`'s `pretest` step runs `tsc` first so a fresh clone (where `dist/` is gitignored) builds before suites import from it. The runner (`run-tests.mjs`) executes each suite in dependency order and **halts on first failure** so a later integration suite never reports green over dirty state. For an ad-hoc subset:

```bash
npm run build && node test-http-security.mjs   # single suite
```

What each covers:

| File | Coverage |
|---|---|
| `test-http-security.mjs` | HTTP middleware: 401/403/413/415 (JSON with a charset is served, no content type is not), body cap, plain-JSON errors with no stack trace, host/origin checks, init round-trip, concurrent-init race fix, exit when the port is taken |
| `test-validation.mjs` | Zod schemas: address shape/checksum, hash length, payload cap, sompi cap |
| `test-network-select.mjs` | Wallet network selection: `KASPA_NETWORK` → node-reported network → `testnet-10` fallback; any testnet / devnet / simnet id accepted with the right address prefix; mainnet refused without `KASPA_NETWORK=mainnet` on every path (node report, wallet file, generate argument); testnet-14 accepted; env-pinned and explicitly activated wallets are not swapped |
| `test-read-tools.mjs` | Read-only plumbing: kaspa-wasm objects unwrapped, large numbers exact, UTXO entries normalised and capped, clean bad-address errors, the real balance/UTXO handlers refuse addresses from another network before asking the node, block search never reports "not found" for blocks it could not read, client rides out a dropped node connection, can retry a timed-out connect, and survives a node port that accepts and stays silent (one connect attempt, no crash), every vendored `kaspa-wasm` file matches its recorded hash |
| `test-tx-split.mjs` | `transaction.ts` split: build/sign separation, no single-call send exported, drift guards, type checks, recipient validation, cap on amount + all fees, fee limit at signing (network part only), payload display rules and preview layout, the signing loop with stand-in transactions (fee checked before the first signature, explicit rejection vs outcome unknown, partial completion), mock switch refused off the test endpoint |
| `test-wallet-store.mjs` | Encrypted file: save/load round-trip, wrong password, no plaintext words, an existing file is never replaced |
| `test-wallet-unlock.mjs` | Startup unlock: no-flag → no prompt; env-first ordering; wrong-password resilience; `KASPA_NETWORK` overrides the file's network; a file that decrypts but cannot be used is not activated; no prompt is started once shutdown has begun |
| `test-tool-gates.mjs` | `tools/list` advertising matches `KASPA_ENABLE_SIGNING` / `KASPA_ENABLE_WALLET_SETUP`, for all four gated tools; a stdio server exits when its client goes away |
| `test-mnemonic-gen.mjs` | Generate-mnemonic flow: TTY-only display, no plaintext file, address-derived fingerprint, save-but-not-displayed path, two overlapping calls keep one wallet, network taken from the node and never guessed (handler and registered tool) |
| `test-save-wallet.mjs` | Save flow: empty-schema, env vs TTY password, overwrite refusal (also when a file appears during the password prompt), placeholder-network refusal, private-key refusal, no password leak |
| `test-confirmations.mjs` | Pending map + approval resolver + two-step handler (all branches), cross-McpServer singleton, terminal prompt shows the preview with the real details directly above the approval line even under a long forged payload, unknown-outcome and mock results labelled, shutdown waits for an approved send and for nothing else |
| `test-send-confirm-http.mjs` | Real wire two-request HTTP round-trip: token from request 1 is consumable in request 2, and an HTTP caller cannot get a send approved by itself (the switch that keeps HTTP off elicitation is unit-tested in `test-confirmations.mjs`) |
| `test-audit-rate-limit.mjs` | Token bucket, audit JSONL + chmod 600, bucketed rate-limit auditing, scrubber depth cap + circular survival, redactor on compound/nested keys |

### Manual live checks (real node, real coins)

Three scripts under `tests/manual/` drive the real server over MCP against a live node. They are not part of `npm test`.

```bash
npm run build

# Read-only: exercises all 12 query tools. No wallet, no coins, safe on any network.
node tests/manual/live-read.mjs --endpoint wss://<node>

# Generate a wallet on whatever network the node is on, as the first call of
# the session (needs a real terminal; use a scratch HOME so your real
# ~/.kaspa-mcp/wallet.enc is untouched). Against a mainnet node without
# --network mainnet it checks that generation is refused and no file is written.
HOME="$(mktemp -d)" KASPA_WALLET_PASSWORD="test-password" \
  node tests/manual/live-generate.mjs --endpoint ws://127.0.0.1:17210

# Preview → approve → sign → broadcast → wait for the recipient's balance.
# Without --approve it stops after the preview and broadcasts nothing.
KASPA_MNEMONIC="..." node tests/manual/live-send.mjs \
  --endpoint wss://<public-node>/kaspa/testnet-10/wrpc/borsh --amount 0.3 --approve
```

`live-send.mjs` refuses to run against mainnet; `--payload <hex>` and `--priority-fee <sompi>` exercise those paths and check that the approval prompt ends with the transaction details. `live-generate.mjs` creates a mainnet wallet only with `--network mainnet`. `--endpoint` takes a local `ws://` URL or a public `wss://` one.

### Vendored `kaspa-wasm`

`vendor/kaspa-wasm` is `kaspa-wasm@1.2.0-toc.2`, recorded as built from rusty-kaspa tag `tn10-toc2`; see `vendor/kaspa-wasm/PROVENANCE.md`, which lists a SHA-256 for every file (re-checked by `npm test`) and says what those hashes do and do not prove. It must carry the fee and mass rules of the node you talk to: the older 1.1.0 build computed fees 100x too low for a Toccata node, which rejected every transaction.

### Read-tool behaviour worth knowing

- **Addresses must belong to the node's network.** A node looks addresses up by public key and ignores the prefix, so a `kaspa:` address queried on a testnet node would silently return that key's testnet balance. The server refuses it instead, and refuses the query altogether if it cannot find out which network the node is on.
- **Numbers stay exact.** Values above 2^53 (coin supply, block nonce) are returned as decimal strings, never as rounded numbers.
- **Very large UTXO sets.** `kaspa_get_utxos` lists only the largest entries (totals are still complete). For some addresses a node hangs up instead of answering at all; the tool says so, and the server reconnects by itself within a few seconds.
- **`kaspa_search_blocks_for_transaction` only reaches back 200 blocks**, about 20 seconds on a 10-blocks-per-second network. For anything older, use `kaspa_find_transaction_in_block` with the block hash. "Not found" means every block asked for was read and the transaction was in none of them. If the node fails to return even one block, the tool reports the search as incomplete (an error, with how many were read and how many were not) rather than "not found".

### Spending rules worth knowing

- **Mining rewards** are skipped by coin selection until they mature (1000 DAA). The error message says how much is immature.
- **Tiny change is not allowed.** A send that would leave less than about 0.1 KAS as change is rejected with an explanation; send a smaller amount.
- **The fee you approve is the fee you pay, within a factor of two.** Coins are re-selected at signing, so the network fee can differ slightly from the preview. More than double and the send is refused before anything is signed. A priority fee is paid exactly as approved.
- **"Outcome unknown" is not "failed".** Unless the node explicitly rejected the transaction, a failed submit is reported as unknown: look the returned `txId` up (or check the sender's balance) before sending again. A rejection saying the transaction is "already" in the mempool or accepted is reported the same way, because it means that transaction did get through.
- **Smallest coins are spent first.** That tidies up small outputs over time, but a wallet holding many tiny ones pays a higher fee (more inputs, sometimes several chained transactions) than a largest-first choice would. The fee is in the preview before you approve.
- **The HTTP server exits if it cannot bind its port.** It does not report itself as listening when another process holds `127.0.0.1:<PORT>`.

## License

MIT
