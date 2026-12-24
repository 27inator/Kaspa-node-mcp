# Provenance of this vendored `kaspa-wasm`

- **Version:** `kaspa-wasm@1.2.0-toc.2` (nodejs target)
- **Source:** https://github.com/kaspanet/rusty-kaspa at commit
  `97415b689462bec8a1a36f1665302529ea8a3108` (tag `tn10-toc2`, on master)
- **Why this build:** it carries the Toccata hardfork rules, including the
  100-sompi/gram minimum relay fee. The previous copy here (1.1.0) computed
  fees 100x too low, so a Toccata node rejected every transaction as
  non-standard.
- **Where the bytes came from:** copied unmodified from
  `vendor/kaspa-wasm/dist/` in the kaspaseal repository, which records the
  full toolchain pins in its `MANIFEST.yml` and verifies the bytes in CI.
- **SHA-256 of `kaspa_bg.wasm`:**
  `abda6cf618cd60f9075d78bc6afdd98cae57f8a70b857bcc7bf95ad9050f7770`

Do not edit these files in place. To update, copy a new build and update
this note in the same commit.
