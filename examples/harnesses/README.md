# Cross-Harness Setup Examples

`diffpact` works alongside your existing coding agent CLIs without locking you into a single vendor.

## 1. Install Native Guard Hooks (Idempotent)

Run inside your repository (or linked worktree):

```bash
# Claude Code (.claude/settings.local.json)
diffpact install-hooks --harness claude-code

# OpenAI Codex CLI (.codex/hooks.json)
diffpact install-hooks --harness codex

# Google Gemini CLI (.gemini/settings.json)
diffpact install-hooks --harness gemini

# Antigravity agy (.agents/hooks.json)
diffpact install-hooks --harness agy
```

To preview any config without writing files:

```bash
diffpact print-config --harness claude-code
diffpact print-config --harness codex
diffpact print-config --harness gemini
diffpact print-config --harness agy
```

## 2. Launch Workers Through `diffpact run`

`diffpact run` wraps pre-flight boundary checks, strips `DIFFPACT_REVIEWER_SECRET` from worker child environments, prints live progress heartbeats, and executes host-side `diffpact verify` after exit:

```bash
# Claude Code (root-safe --permission-mode acceptEdits)
diffpact run --harness claude --prompt "Implement .diffpact/contract.json"

# OpenAI Codex CLI (auto-adds linked-worktree Git dirs for workspace-write commits)
diffpact run --harness codex --prompt "Implement .diffpact/contract.json"

# Crush (isolates .crush/ state outside the worktree via --data-dir)
diffpact run --harness crush --prompt "Implement .diffpact/contract.json"

# Gemini CLI / Antigravity agy
diffpact run --harness gemini --prompt "Implement .diffpact/contract.json"
diffpact run --harness agy --prompt "Implement .diffpact/contract.json"
```

## 3. `@vercel/board` Integration

Pin contracts onto board tasks and fail closed on completion until verified and independently reviewed:

```bash
diffpact board post-contract 42
# ...worker commits, verifies, and independent reviewer signs diffpact review...
diffpact board complete 42
```

- `exit 0` (`PASS`) → completes task on the board (reclaiming expired leases automatically).
- `exit 1` (`VIOLATION`) → fails task with structured violation summary.
- `exit 2` / `exit 3` (`INCOMPLETE` / `STALE`) → posts a `HOLD` note and keeps the task open without burning it.
