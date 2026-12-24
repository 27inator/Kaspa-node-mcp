# Project State — kaspa-node-mcp

**Last Updated:** 2026-12-24 · **Verified Against Base Commit:** `15436e8`
**Branch & Working-Tree State:** `hardening` (ahead of `main` and of `origin/hardening`; not pushed) · clean once this file is committed
**Current Phase:** Maintenance (hardening pass Phases 0–5 complete per `README.md`; not yet merged to `main`)
**Two-Axis Profile:** Band 4 × `Moderate` · **Archetype:** local CLI/SDK-style MCP server

## 1. Objectives & Authoritative Pointers
- **Goal:** Keep the hardened server correct and safe while further work lands; next objective not yet set by the owner.
- **Durable docs:** `README.md` (security model, env reference) · `AGENTS.md` (commands, invariants, authority rules)

## 2. Live Implementation & Verification Status
- **Completed & verified:** network selection is `KASPA_NETWORK` → node-reported testnet → `testnet-10`, with `testnet-14` added; mainnet is refused on every path (node report, encrypted wallet file, `kaspa_generate_mnemonic` argument) unless `KASPA_NETWORK=mainnet`. `npm test` (build + 11 suites) passed in 13.0s on Node v22.15.0, 2026-12-24, at `15436e8`. All suites use a dead endpoint or the mock transaction service.
- **Verified live (read-only, no keys, 2026-12-24):** node-network detection via the post-connect `getServerInfo` hook. A public testnet-10 node moved resolution from `default` to `node`; a public mainnet node made `resolveNetwork()` throw the `KASPA_NETWORK=mainnet` error. One-off manual check, not part of `npm test`.
- **Unverified:** signing, sending, and every other behaviour against a live node; the `tests/manual/` scripts; `test-wallet-store.mjs` (not in the runner, not executed).
- **In progress:** nothing.

## 3. Active Decisions, Failed Hypotheses & Workarounds
- **ADRs / blocking spikes:** none recorded.
- **Failed hypotheses:** none recorded.
- **Temporary workarounds:** none.

## 4. Known Limitations, Active Risks & Live Open Questions
- **Known limitations / deferred debt:**
  - No CI and no linter; local `npm test` is the only gate.
  - `npm test` appends to the real `~/.kaspa-mcp/audit.log` because some suites do not override `HOME`.
  - `test-wallet-store.mjs` is at the repo root but absent from `run-tests.mjs`, and it uses the real home directory.
  - `README.md` names legacy test files (`test-full-workflow.mjs`, `test-v110.mjs`, `test-kasdk.mjs`, root `test-wallet.mjs`) that are no longer in the tree; the survivors live in `tests/manual/`.
  - `test-audit-rate-limit.mjs` passes but prints `audit serialize failed for rate_limited: Do not know how to serialize a BigInt`; not yet determined whether that is an intended test case.
- **Active risks:**
  - Provenance of `vendor/kaspa-wasm` (which rusty-kaspa branch it was built from) is not recorded, so TN10 consensus compatibility is unverified.
  - Band 4 code has had no independent review recorded in this repository.
- **Live open questions for the owner:**
  - Merge `hardening` to `main` now, or after an independent review?

## 5. Next Recommended Action
1. Owner picks the next objective and answers the two open questions above.
2. Before code edits: state mode, band, and authorised scope per `AGENTS.md`; re-run `npm test` if source files have changed since `15436e8`.
