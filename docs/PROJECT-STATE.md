# Project State — kaspa-node-mcp

**Last Updated:** 2026-12-24 · **Verified Against Base Commit:** `558e78b`
**Branch & Working-Tree State:** `hardening`; PR #1 carries it into `main` by squash-merge only (owner decision)
**Current Phase:** Maintenance (hardening pass reviewed and fixed)
**Two-Axis Profile:** Band 4 × `Moderate` · **Archetype:** local CLI/SDK-style MCP server

## 1. Objectives & Authoritative Pointers
- **Goal (met 2026-12-24):** generate a wallet on whatever Kaspa network the server is connected to, and sign and send against a live node, local or public.
- **Durable docs:** `README.md` (security model, env reference, live checks) · `AGENTS.md` (commands, invariants, authority rules) · `vendor/kaspa-wasm/PROVENANCE.md`

## 2. Live Implementation & Verification Status
- **Automated:** `npm test` (build + 13 suites) passes on Node v22.15.0, 2026-12-24, at `558e78b` (`✓ all 13 suites passed in 42.1s`). The real `~/.kaspa-mcp/audit.log` was the same size before and after; no server process was left behind. Each check added in the last fix round was seen to fail with its fix removed.
- **Test harness, by hand:** a suite interrupted while its server was listening left no server; with another server already on its port the suite failed instead of passing against it.
- **Terminal, by hand with a real terminal attached:** three queued prompts timed out one after another, left no shell, echo back on; `test-wallet-unlock.mjs` 14/14 including its terminal-only check.
- **Private local devnet** (kaspad 1.2.1-toc.3, loopback, no peers; real server over MCP; every send received):
  - *Final build:* typed `/dev/tty` approval in HTTP mode (wrong text refused, another preview's digest refused, `APPROVE <digest>` signed and sent; server stopped while a prompt waited left no prompt shell), 9/9 steps. A stdio client that approved and closed the pipe at once: outcome and transaction id in the audit log, 3 of 3 (before the fix: an approved record and no outcome, 3 of 3).
  - *Build before the last fix round (signing path unchanged since, except the "already" rule):* plain send; 4,560-byte payload made to look like transaction details (shown as hex, details first and last); 9-byte text payload; 0.05 KAS priority fee; 9,000 KAS in 4 chained transactions; each fee equal to its preview. A preview was refused with the wallet labelled `testnet-12` on the devnet node.
- **Node client, loopback, final build:** after 1, 3 and 20 timed-out connects the client reconnects once a node is up (first or second call).
- **Read-only tools, final build:** `tests/manual/live-read.mjs` against `wss://node.kaspaseal.dev` (testnet-10, server 2.3.0), all 17 steps.
- **Earlier builds of this branch, 2026-12-24:** one 0.2 KAS testnet-10 send through `wss://node.kaspaseal.dev`; wallet generation as the first call on devnet and testnet-10, refusal on a public mainnet node without `KASPA_NETWORK=mainnet`; the round trips recorded in commit `d4f03c7`.
- **Unverified:** payload, priority-fee and chained sends and the typed approval on a public network (private devnet only); any send on mainnet (never attempted); a real KPM anchor through `kaspa_verify_kpm_anchor`; simnet and testnets other than testnet-10; whether a browser page can reach the loopback port without an `Origin` header; the node's exact wording for a duplicate transaction (the "already" rule is from memory of the node's source).
- **In progress:** nothing.

## 3. Active Decisions, Failed Hypotheses & Workarounds
- **Review, 2026-12-24:** four independent read-only reviews of `main..hardening` (signing; keys and network; transport; read path and tests), three rounds, final verdict Approve from each, then Approve from each again on the last small fixes. The reviewers were AI agents, not a human security reviewer.
- **Decisions (owner, 2026-12-24):** network is `KASPA_NETWORK` → node-reported → `testnet-10` placeholder; mainnet always needs `KASPA_NETWORK=mainnet`; for the wallet file `KASPA_NETWORK` wins over the file's label; the old single-call `sendKaspa` is deleted; PR #1 is squash-merged so the legacy scripts never reach `main`.
- **A recovery phrase was committed in `950d1d6`** (three legacy scripts under `tests/manual/`, now deleted). It stays readable in the `hardening` branch history and the PR's refs on GitHub. Treat that wallet as burned on every network.
- **Failed hypotheses / negative memory:**
  - `kaspa-wasm` 1.1.0 cannot send to a Toccata node (fees 100x too low).
  - Spending fresh mining rewards fails with "immature UTXO"; coin selection skips them.
  - Closing a wasm client whose connect is still in flight, or starting a second connect beside it, crashes the process against a port that accepts and stays silent (unhandled `ws` error). `ConnectStrategy.Fallback` crashes the same way through the library's own timeout. One attempt is kept and waited on instead.
  - The public kaspanet TN10 faucet blocks automated clients; `faucet.kaspaseal.dev` works headlessly.
- **Temporary workarounds:** none.

## 4. Known Limitations, Active Risks & Live Open Questions
- **Known limitations / deferred debt:**
  - No CI and no linter; local `npm test` is the only gate, and the live checks are manual.
  - No cumulative spend limit: the cap is per transaction, and approvals are not counted over time.
  - After a connect timeout the wasm client's attempt stays open in the background, so the process ends only through its shutdown handler. Against a port that accepts and stays silent it waits on that one socket and does not retry until the peer closes it (recovery there is untested). A failed send during a node outage leaves its own short-lived client behind the same way.
  - An approved send can still end with no recorded outcome (`README.md` says how to spot it in the log): the server is killed outright; the 75-second shutdown wait runs out (the steps before a submit can take 150 seconds with a very slow node, the wait prints nothing while it runs, and a second Ctrl-C is ignored during it); or an approval arrives more than 200 ms into a signal-triggered shutdown while the client is still attached.
  - In `signAndSubmit()` the send connection is closed (`rpc.disconnect()`, awaited with no time limit) before the outcome is recorded. If that call hung or crashed, for example on a connection that dropped right after the submit, a broadcast transaction would have no recorded id. Found by review, not reproduced.
  - The 5xx log line does not strip control characters from the error message. A prompt shell that ignores SIGTERM is left behind when the server exits within 2 seconds.
  - On load the wallet file's scrypt parameters are not read from the file, and bad JSON or an unknown version is reported as a wrong password. The file's `network` and `accountIndex` are not authenticated (hence `KASPA_NETWORK` wins).
  - An unknown value for a gate variable is treated as off without a warning. The prompt queue has no length limit. The elicitation request has no timeout, and a confirm call ignores client cancellation. The signing rate limit is charged before the token's format is checked.
  - A short plain-text payload is shown as text and may contain `:`, `/`, `.`, `@`, so it can show a URL or a line shaped like a detail, inside the labelled payload block.
  - `kaspa_verify_kpm_anchor` without `expectedHash` reports `verified` for any well-formed anchor (its description says so).
  - Coin selection is smallest-first, and the coinbase maturity threshold is a fixed 1000 DAA.
  - `kaspa_generate_mnemonic` needs a controlling terminal.
  - Weak or untested spots in the suites: `preflight()` calling `assertNodeMatchesWallet()`, the wiring of shutdown to `finishSendsBeforeExit()`, and the wasm adapter in `signAndSubmit()` are covered only by the live checks; the `disconnect` listener that forgets the node's network, `parseKpmPayload`, the cleanup after a failed wallet-file write and the prompt's forced-kill path have no test; three checks ("TxParams JSON-roundtrips cleanly", the duplicate singleton check, "no bearer / no mnemonic in log") cannot fail in practice.
- **Active risks:**
  - Approval by elicitation is only as strong as the MCP client; approval on a shared terminal can be typed by an agent that has a shell there.
  - The HTTP rate limit runs before authentication on one shared bucket, so a local flood can lock out the real client; audit writes fail open. Both are documented in `README.md`; the reviewers judged neither a blocker; neither has been explicitly accepted by the owner.
  - The vendored wasm is a Toccata build; behaviour against a pre-Toccata node is unverified.
- **Live open questions for the owner:**
  - Accept the two documented trade-offs above (shared pre-auth rate limit; audit fail-open), or change them?
  - Close the send connection only after the outcome is recorded (or with a time limit)? Small change in `src/services/transaction.ts`, a sensitive path.
  - Does Band 4 here call for a human security review beyond the agent reviews?

## 5. Next Recommended Action
1. If PR #1 is still open: squash-merge it (never a merge commit, which would carry the committed phrase into `main`).
2. Restart the running MCP server so it loads the new build.
3. Move any funds off the wallet whose phrase was committed, and stop using it.
