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
- **SHA-256 of every file in this directory** other than this note (checked
  by `test-read-tools.mjs` on each `npm test`: an edit to any of them, or a
  file added here without a row, fails the suite):

  | File | SHA-256 |
  |---|---|
  | `kaspa_bg.wasm` | `abda6cf618cd60f9075d78bc6afdd98cae57f8a70b857bcc7bf95ad9050f7770` |
  | `kaspa.js` | `c908471fed9223a52245978c988255889f5e5ea7d848824b1b1f5be93007c7f2` |
  | `kaspa.d.ts` | `83cb606a7728e43a2f961ca4df7d9004db87c16c43f35ea4a0c0a2132a45f5e9` |
  | `kaspa_bg.wasm.d.ts` | `db8548caf23749088ab35fe36005be6f1eb70e3c66a446973b034b4acf31dc75` |
  | `package.json` | `9649f0861f766ab4deeccf32f9b79684ac96c1bdc6ddce50ecdd53c9fff66525` |
  | `LICENSE` | `fb06b99a835c4cdade7f2f180fd87c0198d552cf1e0cd14c34716411b009a92f` |
  | `README.md` | `1de8298e80ff6ac1e3b1549f6e5e01534ad624722f273c0ce6302ee5b20db7fd` |

## What this does and does not establish

- **It does:** let anyone detect a later change to these files, and name the
  version and upstream commit they are claimed to come from.
- **It does not:** prove that these bytes were built from that commit. The
  hashes were recorded in this repository together with the files, there is
  no reproducible build here, and the kaspaseal `MANIFEST.yml` / CI claim
  above is about another repository and was not re-verified from this one.
  Anyone who needs that assurance must rebuild from the named commit and
  compare hashes.

Do not edit these files in place. To update, copy a new build and update
this note (including the table) in the same commit.
