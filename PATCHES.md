# DarojaAI patches on upstream Paperclip

This branch is upstream `paperclipai/paperclip` **v2026.1202.0** (latest stable on
2026-12-06) plus the patches below, cherry-picked unchanged (`git cherry-pick -x`,
so every commit names its upstream source). The only other additions are this file and
build tooling under `.daroja/` (payload build and pack, not part of the shipped code) plus
`.github/workflows/daroja-release.yml` (test, build, keyless cosign signature, release).

- **Which build is pinned.** This branch (`daroja/v2026.1202.0+daroja.1`) is the default branch. The prod and test pins (paperclip-ops #18, #21; linux-desktop-seed #4336) run `v2026.1117.0+daroja.2` from branch `agent/infra-actions/v2026.1117.0-daroja.2` (tag `fastpath-2026.1117.0-daroja.2`). That branch carries rows 1–2 plus one fork-only row (PEM minimum length, commit `ad2d52203`). The pin of record is an operator decision (DAR-1247).
- Release stamp: `2026.1202.0+daroja.1` (this branch; the 1117 branch uses `2026.1117.0+daroja.2`) (set in `cli/package.json` and `server/package.json` at
  package time only; the build also records the commit in `server/dist/build-info.json`).
- Approval: board 304cfece (2026-12-05), phase 2 on test and head only. Prod needs a separate board approval.
- Stop rule: when an upstream **stable** release contains every patch below, the fork
  stops and we return to npm (weekly check, DAR-656).
- Rollback target: npm **2026.1202.0**, the same upstream base. Going back to an older
  npm release would be a database downgrade. paperclip-ops refuses that.

| # | Type | Upstream | Upstream state (2026-12-06) | Upstream commits → fork commits | Files | What it fixes |
|---|---|---|---|---|---|---|
| 1 | security | [paperclipai/paperclip#21655](https://github.com/paperclipai/paperclip/pull/21655) "fix: redact private keys in agent responses and exports" | open, head `f36fb580e` | `8997cf562`→`228ff3511`, `519ba06b5`→`b4fcf3ffc`, `caefb0003`→`2bdc4cd4a`, `59ef63446`→`88494793a`, `79a246a65`→`da59a6bd9`, `f36fb580e`→`9b4a9b22e` | `server/src/redaction.ts`, `server/src/services/company-portability.ts`, 3 test files | Private identity keys (PEM blocks, private-key fields) are redacted from agent API responses and left out of company exports |
| 2 | security | [paperclipai/paperclip#23455](https://github.com/paperclipai/paperclip/pull/23455) "fix: redact private identity keys on historical run reads" | open, head `591d8dfcd` | `591d8dfcd`→`3613cce61` | `server/src/services/run-secret-redaction.ts`, 1 new test file | Run logs and transcripts written before a key was registered are scrubbed on read (PEM blocks incl. JSON-escaped, bare Ed25519 PKCS#8 DER) |

Check: `git diff --stat v2026.1202.0 3613cce61` is 7 files, +351/−9, the sum of the two
PRs' own counts (+297/−8 and +54/−1). Both applied with no conflicts.

## Tracking issues (DarojaAI/paperclip-release)

Each patch row has one issue in this repo. Each issue names the public paperclipai/paperclip item, or states the search that found none.

| Patch | paperclip-release issue | Public paperclipai/paperclip item |
|---|---|---|
| Row 1: redact private keys in agent responses and exports | #5 | [#21655](https://github.com/paperclipai/paperclip/pull/21655) (PR, open) |
| Row 2: redact private identity keys on historical run reads | #6 | [#23455](https://github.com/paperclipai/paperclip/pull/23455) (PR, open) |
| 1117 branch only: PEM body minimum length (`ad2d52203`) | #7 | none found: searched "PEM minimum", "PEM private key redact" |
| 1117 branch only: overlay build (`.daroja/overlay-build.sh`) | #8 | none found: searched "overlay build", "ignore-scripts", "allowScripts" |
| Runner metadata erased by run-failure redaction (no row yet) | #14 | none found: searched "GITHUB_JOB" |

Shipped fork work with no patch row: #9 (install fast path, done), #16 (upstream workflow parking, done), #17 (release workflow, done).

## Adding or dropping a patch

1. Each row needs a `type` (`security` or `bug`) and an upstream link. A bug patch needs an
   upstream issue or PR; a fork-only change is not allowed.
2. Cherry-pick with `-x` onto the upstream stable tag. Do not rewrite the change.
3. Bump the stamp (`+daroja.<n+1>`) and add a row. When upstream ships a patch in a
   stable release, drop the row and rebase onto that release.
4. **Patches carry no database migrations.** A patch must not add or change anything under
   `packages/db/src/migrations/` or any other schema migration. paperclip-ops allows a move
   from `+daroja.n` to `+daroja.(n-1)` and back to npm at the same base, and that is only safe
   when every build on one base has the same schema. An upstream fix that needs a migration
   waits for the upstream release that contains it. Check before tagging:
   `git diff --stat v<base> HEAD -- packages/db` must be empty.
