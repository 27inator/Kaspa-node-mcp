# Project State — kaspa-node-mcp

**Last Updated:** 2026-12-24 · **Verified Against Base Commit:** `1e0cda7`
**Branch & Working-Tree State:** `hardening` · clean once this file is committed
**Current Phase:** Maintenance (hardening pass complete per `README.md`; not yet merged to `main`)
**Two-Axis Profile:** Band 4 × `Moderate` · **Archetype:** local CLI/SDK-style MCP server

## 1. Objectives & Authoritative Pointers
- **Goal (met 2026-12-24):** generate a wallet on whatever Kaspa network the server is connected to, and sign and send against a live node, local or public.
- **Durable docs:** `README.md` (security model, env reference, live checks) · `AGENTS.md` (commands, invariants, authority rules) · `vendor/kaspa-wasm/PROVENANCE.md`

## 2. Live Implementation & Verification Status
- **Automated:** `npm test` (build + 12 suites) passes on Node v22.15.0, 2026-12-24, at `1e0cda7`. Suites use a dead endpoint or the mock transaction service.
- **Verified live through the real server over MCP, 2026-12-24** (`tests/manual/live-generate.mjs`, `tests/manual/live-send.mjs`):
  - **Local node** (kaspad 1.2.1-toc.3, private devnet, `ws://`): wallet generated on devnet with a `kaspadev:` address, file unlocked after restart, funded, then signed and sent from the generated wallet; recipient balance arrived. Also sent from an env-mnemonic wallet.
  - **Public node** (testnet-10, `wss://`, server 2.1.0): wallet generated on testnet-10; a funded env-mnemonic wallet signed and sent twice; recipient balances arrived.
  - **`wss://node.kaspaseal.dev`** (testnet-10, server 2.3.0): wallet generated on testnet-10 and unlocked after restart; funded from the kaspaseal faucet; two sends signed from the generated wallet file, both received.
  - **Public mainnet node:** generation refused without `KASPA_NETWORK=mainnet` (no file written); with it, a `kaspa:` wallet was generated and unlocked. Nothing was sent on mainnet; the scratch wallet was deleted unfunded.
  - Approval in every send came by MCP elicitation; the consumed confirm token was rejected on replay.
- **Read-only tools verified live, 2026-12-24** (`tests/manual/live-read.mjs` against `wss://node.kaspaseal.dev`, testnet-10, server 2.3.0): all 12 tools, 17 steps, run against three addresses — one whose UTXO set makes the node hang up (clear error, server recovered), one with about 289,000 UTXOs (capped list, exact totals), one with a single UTXO. Bugs found and fixed in this pass: `kaspa_get_utxos` crashed for any address with UTXOs; coin supply and nonce were rounded; a bad checksum surfaced as "unreachable"; addresses from another network were answered with the wrong network's balance; no cap on UTXO listings; calls failed for about 4s after a dropped connection.
- **Network checks verified live, 2026-12-24 (read-only probes, unfunded throwaway keys):** a preview is refused when the node is on testnet-10 and the wallet is labelled testnet-12; refused when the node is on **mainnet** and the wallet is labelled testnet-10; proceeds to the UTXO stage when both are testnet-10. After the node dropped the socket, the node's network was asked again (2 detections) once the client reconnected.
- **Unverified:** a real KPM anchor through `kaspa_verify_kpm_anchor` (only the not-an-anchor path was exercised live); sending with a payload; sending on mainnet (deliberately never attempted); the `/dev/tty` typed-approval fallback against a live node; multi-transaction (chained) sends; simnet and testnets other than testnet-10 against a live node; the HTTP transport against a live node; `test-wallet-store.mjs` (not in the runner).
- **In progress:** nothing.

## 3. Active Decisions, Failed Hypotheses & Workarounds
- **Found 2026-12-24 (automated commit review, then widened):** the wallet's network is only a label; before this fix a wallet labelled testnet on a mainnet node could have spent mainnet coins with a preview that said "testnet". Now enforced at the signing boundary.
- **Decisions (owner, 2026-12-24):** network selection is `KASPA_NETWORK` → node-reported network → `testnet-10`; mainnet always requires `KASPA_NETWORK=mainnet` on every activation path.
- **Failed hypotheses / negative memory:**
  - `kaspa-wasm` 1.1.0 cannot send to a Toccata node: fees come out 100x under the node's minimum (2036 vs 203600 sompi) and the transaction is rejected as non-standard.
  - Spending fresh mining rewards fails with "immature UTXO"; coin selection must skip them.
  - The public kaspanet TN10 faucet blocks automated clients (HTTP 403). The kaspaseal faucet (`faucet.kaspaseal.dev`) works headlessly.
- **Temporary workarounds:** none.

## 4. Known Limitations, Active Risks & Live Open Questions
- **Known limitations / deferred debt:**
  - No CI and no linter; local `npm test` is the only gate, and the live checks are manual.
  - `npm test` appends to the real `~/.kaspa-mcp/audit.log` because some suites do not override `HOME`.
  - `test-wallet-store.mjs` is at the repo root but absent from `run-tests.mjs`, and it uses the real home directory.
  - `test-audit-rate-limit.mjs` passes but prints `audit serialize failed for rate_limited: Do not know how to serialize a BigInt`; not yet determined whether that is an intended test case.
  - The coinbase maturity threshold is a fixed 1000 DAA, conservative on networks slower than 10 blocks per second.
  - `kaspa_generate_mnemonic` needs a controlling terminal; clients that launch the server without one cannot generate wallets.
- **Active risks:**
  - The vendored wasm is a Toccata build; behaviour against a pre-Toccata node is unverified (both public nodes tested were 2.1.0).
  - The Band 4 changes made on 2026-12-24 have had no independent review.
- **Live open questions for the owner:**
  - Merge `hardening` to `main` now, or after an independent review?

## 5. Next Recommended Action
1. Restart the running MCP server so it loads the new build.
2. Independent review of the Band 4 changes (`src/services/wallet.ts`, `wallet-unlock.ts`, `transaction.ts`, `vendor/kaspa-wasm/`) before merging to `main`.
