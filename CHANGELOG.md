# Changelog

All notable changes to **`diffpact`** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.4.4] — 2026-12-09

### Added
- **Quoted `{a,b}` Brace-Glob Support (`boundaries.ts`, `schema.ts`, `delegate.ts`):** `--allow`, `--read-only`, `--forbid`, and subcontract delegation now natively expand balanced `{a,b}` comma-alternation globs (capped at 64 variants per glob to prevent combinatorial blowup) while preserving literal non-comma braces such as `routes/{id}/page.ts`, rejecting `..` path traversal inside any expanded branch, and enforcing strict deny precedence.
- **Writable Temp-Dir Resolution (`resolveWritableTmpDir`):** Added `resolveWritableTmpDir()` preferring `os.tmpdir()` (honoring `TMPDIR`/`TEMP`/`TMP`) with `W_OK | X_OK` checks before falling back to `/var/tmp` and `/tmp`, fixing `EROFS` failures in sandboxed/containerized environments where `/var/tmp` is mounted read-only (applied across `diffpact run --harness crush`, `examples/quickstart/run.mjs`, and the full test suite).

### Improved
- **Read-Only Codex Sandbox `TSX_DISABLE_CACHE=1` Support:** `runWrappedCodexReview()` now defaults `TSX_DISABLE_CACHE=1` (when unset) and strips `DIFFPACT_REVIEWER_SECRET` from child reviewer subprocesses, avoiding `/tmp` cache write failures when running `tsx`/`vitest` under `codex exec --sandbox read-only`. `diffpact doctor` now also surfaces the `TSX_DISABLE_CACHE=1` tip when `codex` is installed.
- **Documentation & SARIF Version:** Refreshed `README.md` with updated production multi-agent validation stats and bumped SARIF 2.1.0 driver version to `0.4.4`.

---

## [0.4.3] — 2026-11-30

### Security & Safety Fixes
- **Fail-Closed CLI Argument Parsing Across All Subcommands:** Unrecognized CLI flags (e.g., passing `--decision request-changes` instead of `--verdict reject`) and missing option values now immediately fail closed with exit code `2` (`INCOMPLETE`) across every subcommand instead of being silently ignored.
- **Required `--verdict <approve|reject>` on `diffpact review` (No Silent Approve Default):** Removed the dangerous implicit `approve` default on CLI `diffpact review`. Reviewers must explicitly pass `--verdict approve` or `--verdict reject`; omitting `--verdict`, passing an invalid verdict value, or passing `--decision` fails closed with exit `2` without writing a review attestation.

### Added
- **Global `--cwd <dir>` (`-C <dir>`) Option:** Supported consistently across all subcommands (`init`, `verify`, `diff`, `review`, `status`, `amend`, `report`, `merge-verify`, `exec`, `run`, `worktree`, `delegate`, `doctor`, `install-hooks`, `board`, `agy-verify-patch`, `hook`), validating that the target directory exists before execution.
- **Short-SHA & Git Ref Resolution for `--starting-sha` and `--update-starting-sha`:** `diffpact init --starting-sha` and `diffpact amend --update-starting-sha` now resolve abbreviated short SHAs (e.g., 7-char commits) and Git refs (`HEAD~1`, branch names) via `git rev-parse --verify <ref>^{commit}` and persist the canonical 40-character lowercase SHA-1 in `.diffpact/contract.json`.
- **Clean Pipe Exit (`EPIPE`):** Added a clean `stdout` `EPIPE` handler in `bin/diffpact.mjs` so piping output (e.g., `diffpact doctor | head`) exits `0` without stack traces.

### Changed
- Normalized `package.json` `bin.diffpact` path (`bin/diffpact.mjs`), preserved pre-emitted `.d.ts` declarations during `scripts/build.mjs` when `tsc` is absent, and updated SARIF 2.1.0 driver version to `0.4.3`.

---

## [0.4.2] — 2026-11-30

### Added
- **Committed-Only Post-Merge Verification (`merge-verify --allow-untracked` / `--committed-only`):** Allows `diffpact merge-verify` to ignore pre-existing untracked scratch files on `main` while **still failing closed** (`DIRTY_WORKING_TREE`) on any uncommitted modifications to tracked files.
  - Records `merged_policy.allow_untracked: true` and `diff_summary.ignored_untracked_files` inside the canonical SHA-256 signed `merge-receipt.json` for full auditability.
  - Default `merge-verify` remains strict clean-tree, now listing the exact untracked file paths in `DIRTY_WORKING_TREE` and printing an actionable hint pointing to `--allow-untracked` / `--committed-only` when only untracked files are dirty.

### Changed
- Added `trackedTreeClean` to `RepoChangeSnapshot` in `git.ts` and updated SARIF 2.1.0 driver version to `0.4.2`.

---

## [0.4.1] — 2026-11-30

### Added
- **Orchestrator Post-Merge Integration Scope (`merge-verify --allow-integration <glob> --reason <text>`):** Supports both the recommended post-merge order (running `diffpact merge-verify` right after merging before any manual orchestrator fixes) and explicit, auditable post-merge integration glue edits on `main`:
  - `--allow-integration <glob>` (repeatable) and `--reason <text>` authorize specified repo-relative integration glue files and record them inside the signed `merge-receipt.json` (`merged_policy.integration_allowed_paths` / `integration_reason`).
  - Global `forbidden_paths` shared by all merged contracts (plus `.git/` metadata, symlinks, and submodules) remain strictly blocked even when `--allow-integration` is set.
  - When `merge-verify` fails with `OUTSIDE_ALLOWED_PATHS`, stderr now prints an explicit workflow hint explaining both the merge-first order and `--allow-integration`.
- **`zsh` Identity-String Modifier Warning (`$n:c`):**
  - Updated `parseSessionSpec` error messages (`diffpact init --implementer`, `diffpact review --reviewer`, `diffpact delegate --implementer`) with an explicit `zsh` hint when colons are mangled or a harness name is invalid (e.g., `"codex:s-$n:codex"` expanding `$n:c` as a `zsh` modifier → use `"codex:s-${n}:codex"` or single quotes).
  - Documented the `zsh` quoting rule in `README.md` and `diffpact init --help`.

### Changed
- Updated SARIF 2.1.0 driver version to `0.4.1`.

---

## [0.4.0] — 2026-11-30

### Added
- **Durable Evidence Archiving on Worktree Cleanup (`worktree remove`):** Before removing a linked Git worktree, `diffpact worktree remove` now automatically archives `.diffpact/` (`contract.json`, `receipt.json`, `reviews/`, `amendments.jsonl`, `ledger.jsonl`, and `subcontracts/`) **plus** generated `report.md` and `report.json` to `<main>/.diffpact/archive/<timestamp>-<task>-<sha>/` and excludes `.diffpact/` in the main repository's `.git/info/exclude`. Added `--archive-dir <dir>` and `--no-archive` flags.
- **Post-Merge Multi-Contract Gate (`diffpact merge-verify`):** Added `diffpact merge-verify --from <path> --from <path> [--base <sha>] [--heartbeat-sec <n>] [--write-receipt <path>]` to verify merged branches on `main`:
  - Resolves source contracts from `contract.json`, `.diffpact/`, worktree roots, or archived bundles under `.diffpact/archive/`.
  - Verifies that every changed file since `base_sha` is authorized by at least one participating contract (catching unauthorized edits introduced during manual conflict resolution).
  - Runs the deduplicated **union** of all participating contracts' `required_checks`, `advisory_checks`, `version_assertions`, and `interfacedelta_lockfile` pins, and writes a canonical SHA-256 signed `merge-receipt.json` under `.diffpact/merges/`.
- **Primary Diff Viewer (`diffpact diff`):** Prints the exact `git diff <starting_sha>..<HEAD>` alongside the canonical `raw_diff_sha256` token for independent reviewers.
- **Cryptographic Diff-SHA & Orchestrator HMAC Review Binding:**
  - Added `--diff-sha <sha>` on `diffpact review` (verified against live `raw_diff_sha256`, recording `attestation_mode: "diff-sha-bound"`).
  - Added optional `DIFFPACT_REVIEWER_SECRET` HMAC-SHA256 signing and verification (`attestation_hmac_sha256`) on review attestations; `diffpact exec` and `diffpact run` automatically strip `DIFFPACT_REVIEWER_SECRET` from worker subprocesses so workers cannot forge reviews.
- **Per-Command CLI Help:** Added dedicated help text for every subcommand via `diffpact <command> --help` / `-h` and `diffpact help <command>`.
- **Subdirectory `node_modules` Auto-Discovery:** `diffpact worktree create --share-node-modules` now automatically discovers depth 1–2 package subdirectories containing `package.json` and `node_modules` (such as `site/node_modules`) when no root `node_modules` exists, adds `--node-modules-dir <subdir>`, and prints an explicit stderr warning if no `node_modules` directory is found.
- **Install & `PATH` Setup Documentation:** Overhauled `README.md` to `v0.4.0` with local `PATH` installation (`npm link`, `npm install -g`, direct symlink), complete quickstart, and command reference.

### Changed
- **Explicit Review Attestation Required on CLI (`diffpact review`):** CLI `diffpact review` no longer silently assumes `inspected_raw_diff: true`. Reviewers must explicitly pass `--diff-sha <sha>` (recommended) or `--inspected-raw-diff` (or `--summary-only` when the contract disables `require_raw_diff_inspection`), failing closed with exit `2` otherwise.
- **Unambiguous `diffpact status` Review Visibility:** Even without `--require-review`, `diffpact status` now always evaluates existing reviews and reports `review_status` (`missing`, `approved`, `stale`, `rejected`, `incomplete`, `invalid`) in both human-readable and `--json` output (e.g., `Checks verified; review: missing (0/1 — run \`diffpact status --require-review\` before merge)`).
- Updated SARIF 2.1.0 driver version to `0.4.0` and extended `schemas/review.schema.json` with optional `attestation_mode` and `attestation_hmac_sha256`.

---

## [0.3.2] — 2026-11-29

### Added
- **Monorepo Workspace-Aware `--share-node-modules`:** When `package.json` defines `workspaces` (array or `{ packages }`) or `pnpm-workspace.yaml` exists, `diffpact worktree create --share-node-modules` now creates a real `<worktree>/node_modules/` overlay that symlinks third-party dependencies (and `.bin`) from the main checkout while symlinking every local workspace package (including splitting scoped namespaces like `@org/*`) to the worktree's own directories—preventing cross-package edits from importing stale main-checkout code while keeping `git status` clean.
- **First-Class `crush` Harness Support:**
  - Added `'crush'` to `HarnessKind`, `VALID_HARNESSES`, `schemas/contract.schema.json`, and `diffpact doctor` probes (with a proactive `.crush/` isolation warning).
  - Added `diffpact run --harness crush [--model <m>] [--reasoning-effort <level>] [--data-dir <dir>]`, isolating Crush state outside the worktree via `--data-dir /var/tmp/diffpact-crush-...` and `--quiet` so `.crush/` never dirties Git.
- **Squash-Merge Branch Cleanup (`worktree remove`):** Added `--force-delete-branch` and automatically switched `--delete-branch` to `git branch -D` when `--require-verified` has already passed (preventing false "branch not fully merged" errors after `git merge --squash` while still protecting unverified branches and refusing to delete `main`/`master`).

### Fixed
- Upgraded `diffpact doctor` binary version parsing to skip ASCII-art banners (such as `crush --version`) and display the real version line cleanly.

---

## [0.3.1] — 2026-11-29

### Added
- **Companion Worktree Teardown (`diffpact worktree remove`):** Added `diffpact worktree remove <dir> [--require-verified] [--delete-branch] [--force]` to verify `diffpact status --require-review`, remove linked Git worktrees cleanly, prune stale Git worktree metadata, and optionally delete feature branches (never deleting `main` or `master`).

### Fixed
- **Linked Git Worktree Commits Inside Codex Sandboxes:** `diffpact run --harness codex` now resolves `git rev-parse --git-dir` and `git rev-parse --git-common-dir` via `resolveExternalGitAddDirs` and passes `--add-dir` for both when they live outside the worktree root, allowing `git add && git commit` to write `index.lock`, objects, and branch refs cleanly inside Codex's `-s workspace-write` sandbox.

---

## [0.3.0] — 2026-11-29

*Field-driven upgrades from live multi-agent production sprints across parallel Codex and Claude Code worktrees.*

### Added
- **Safe Mid-Task Resume (`diffpact exec --resume` / `--allow-in-scope-dirty`):** Allows resuming interrupted worker sessions when dirty/untracked files exist **strictly** inside `allowed_paths`, while still blocking immediately on any forbidden, read-only, or out-of-bounds dirty path.
- **Managed Worktree Setup (`diffpact worktree create`):** Added `diffpact worktree create <dir> --branch <name> [--from <ref>] [--share-node-modules]` with automatic `.diffpact/` and `node_modules` registration in `.git/info/exclude`.
- **Harness-Aware Launcher (`diffpact run --harness <claude|codex|agy|gemini>`):** Automatically emits known-good non-interactive flags (root-safe `--permission-mode acceptEdits --allowedTools ... -- <prompt>` for Claude Code; modern `exec -s workspace-write --add-dir ... --ephemeral` for Codex `0.172+`), supports `--prompt` / `--prompt-file` / `--model` / `--resume` / `--dry-run`, and runs host post-flight verification.
- **Live Progress Heartbeats & Per-Check Timeouts:** Added async check/worker execution with `--heartbeat-sec <n>` (default `30s` non-TTY) and `--check-timeout <id>=<sec>` on `diffpact init`.
- **Non-Blocking Advisory Checks (`--advisory-check`):** Added optional `advisory_checks` on contracts and receipts so cross-repo or baseline tests are executed and rendered in Markdown/JSON reports for reviewer visibility without blocking `exit 0`.
- **Proactive `doctor` Warnings:** Added root/Claude and Codex sandbox nesting diagnostics to `diffpact doctor`.

### Fixed
- **Honest Spawn vs. Timeout Classification (`classifyCheckProcessOutcome`):** Stopped masking child process spawn errors (`EPERM`, `EACCES`, `ENOENT`) as exit code `124` (timeout). Real timeouts emit `124` (`REQUIRED_CHECK_TIMEOUT`, `timed_out: true`); spawn failures emit `126`/`127` with `CHECK_SPAWN_ERROR`, `spawn_error_code`, and `spawn_error_message`.
- **Actionable Dirty-Tree Diagnostics:** `diffpact exec` pre-flight failures now list exact dirty paths and detect untracked symlinks colliding with trailing-slash `.gitignore` patterns (e.g., `node_modules/`).

---

## [0.2.0] — 2026-11-27

### Added
- **Hash-Chained Scope & Base Amendments (`diffpact amend`):** Record auditable mid-task scope enlargements (`--add-allow`, `--add-read-only`, `--add-forbid`) or post-rebase `--update-starting-sha` updates in `.diffpact/amendments.jsonl` with `--authorized-by`, `--reason`, SHA-256 chain integrity verification (`--history`), and automatic stale-receipt invalidation.
- **Environment Diagnostics & Idempotent Hook Installer (`diffpact doctor`, `diffpact install-hooks`):** Probe Node, Git, worktree cleanliness, `.git/info/exclude`, and installed harness CLIs; idempotently merge `diffpact` guard hooks into `.claude/settings.json`, `.codex/hooks.json`, `.gemini/settings.json`, or `.agents/hooks.json` without erasing existing user hooks.
- **Multi-Format Reporting & Event Ledger (`diffpact report`):** Generate Markdown PR cards, deterministic canonical JSON bundles, and **SARIF 2.1.0** security/compliance reports, plus append-only `.diffpact/ledger.jsonl` event logging.

---

## [0.1.0] — 2026-11-27

### Added
- **Core Stateless Git Verification Engine (`init`, `exec`/`wrap`, `verify`, `review`, `status`, `delegate`):**
  - RFC 8785 canonical JSON hashing (`canonicalSha256`) and JSON Schemas (`contract.schema.json`, `receipt.schema.json`, `review.schema.json`).
  - Strict boundary precedence (`.git` metadata deny > `forbidden_paths` > `read_only_paths` > `allowed_paths`), symlink (`120000`) and submodule (`160000`) rejection, rename-aware `git diff -M -z`, path traversal protection, and contract tamper detection during `exec`.
  - **No Silent Zero:** Missing contracts/receipts, zero candidate commits, empty `required_checks`, or skipped test suites (Vitest, `node --test`/TAP, Jest, Pytest) return exit `2` (`INCOMPLETE`).
  - **Version Assertions & External Interface Lockfile Pinning:** `sha256`, `json_pointer`, and `regex_exact` pins plus `interfacedelta.lock.json` drift detection.
  - **Non-Self-Certified Review & Monotonic Delegation:** Distinct implementer/reviewer identity enforcement, multi-reviewer echo-chamber lineage guard, `role_substitution` / `canonical_integrator_agent_id` checks, automatic `exit 3` (`STALE`) invalidation on `HEAD` drift, and monotonically narrowed child subcontracts conserving `max_budget_usd`.
  - **Deterministic Exit Codes:** `0` (`PASS`), `1` (`VIOLATION`), `2` (`INCOMPLETE`), `3` (`STALE`).
- **Four Cross-Harness Adapters (`hook`, `board`, `agy-verify-patch`, `print-config`):**
  - `@vercel/board` (`post-contract` / `complete` gate)
  - Claude Code (`PreToolUse` / `PostToolUse` / `Stop` hooks with shell/inline-interpreter guards and loop cap)
  - OpenAI Codex CLI (`apply_patch` / `Bash` hook guard + wrapped read-only JSONL reviewer + `notify` hook)
  - Google Gemini CLI & Antigravity (`agy` hooks + unattended `agy-worker --diff` pre-apply patch verifier)
- **Zero Runtime Dependencies:** Pure Node.js (`>= 22.6.0`) TypeScript implementation under the MIT License.
