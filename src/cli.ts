import fs from 'node:fs';
import path from 'node:path';
import { canonicalSha256, sha256Hex } from './canonical-json.ts';
import { amendContract, readAmendmentHistory } from './amend.ts';
import { createDelegatedSubcontract } from './delegate.ts';
import { installHarnessHooks, runDoctor } from './doctor.ts';
import { appendLedgerEvent, generateTaskReport } from './report.ts';
import {
  buildHarnessCommand,
  spawnCommandWithHeartbeat,
  type RunnableHarnessId
} from './runner.ts';
import { createManagedWorktree, inspectDirtyTreeDiagnostics, removeManagedWorktree } from './worktree.ts';
import {
  collectRepoChanges,
  commitExists,
  ensureGitInfoExclude,
  isAncestor,
  resolveCommitSha,
  resolveCurrentBranch,
  resolveHeadSha,
  resolveRepoRoot,
  runGitText
} from './git.ts';
import { runMergeVerify } from './merge-verify.ts';
import { checkStatus, runReview } from './review.ts';
import { validateContract, validateSessionIdentity } from './schema.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_STALE,
  EXIT_VIOLATION,
  type HarnessKind,
  type RequiredCheck,
  type SessionIdentity,
  type TaskContractV01
} from './types.ts';
import { runVerify, runVerifyAsync } from './verify.ts';
import { generateClaudeCodeConfig, handleClaudeCodeHook } from './adapters/claude-code.ts';
import {
  generateCodexConfig,
  handleCodexHook,
  handleCodexNotify,
  runWrappedCodexReview
} from './adapters/codex.ts';
import {
  generateAgyConfig,
  generateGeminiCliConfig,
  handleAgyHook,
  handleGeminiCliHook,
  verifyAgyWorkerPatch
} from './adapters/gemini-agy.ts';
import { boardCompleteGate, boardPostContract } from './adapters/vercel-board.ts';

const ZSH_IDENTITY_HINT =
  'Tip for zsh users: wrap variables in braces or single quotes (e.g. "codex:s-${n}:codex" or \'codex:s-1:codex\') so zsh does not treat "$n:c" as a parameter modifier.';

function parseSessionSpec(spec: string, ctx: string): SessionIdentity {
  const parts = spec.split(':');
  if (parts.length < 3) {
    throw new Error(`${ctx} must be formatted as "<agent_id>:<session_id>:<harness>" (got "${spec}"). ${ZSH_IDENTITY_HINT}`);
  }
  const agent_id = parts[0]!;
  const harness = parts[parts.length - 1]! as HarnessKind;
  const session_id = parts.slice(1, -1).join(':');
  try {
    return validateSessionIdentity({ agent_id, session_id, harness }, ctx);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes('.harness invalid')) {
      throw new Error(`${msg}. ${ZSH_IDENTITY_HINT}`);
    }
    throw err;
  }
}

function readStdinUtf8(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function printHelp(): void {
  const text = `diffpact v0.4.4 — Stateless Git task contracts & cross-harness review gates

Usage:
  diffpact [--cwd <dir>] [--contract <path>] [--json] <command> [options]
  diffpact <command> --help | diffpact help <command>

Global Options:
  --cwd <dir>, -C <dir>  Run command against target repo/worktree directory (default: current directory)
  --contract <path>      Path to contract.json relative to cwd (default: .diffpact/contract.json)
  --json                 Emit machine-readable JSON output
  -h, --help             Show global or per-command help

Commands:
  init                Create .diffpact/contract.json pinned to starting_sha
  amend               Record hash-chained scope or starting_sha amendment with reason
  exec [--resume] -- <cmd...>  Pre-flight check -> run worker -> post-flight verify (alias: wrap)
  run --harness <id>  Harness-aware launcher (claude | codex | crush | agy | gemini) with pre/post gate
  verify              Recompute Git diff boundaries, pinned versions, and run checks
  merge-verify        Post-merge gate across 2+ merged contracts/archives (runs union of checks)
  diff                Print primary raw Git diff + raw_diff_sha256 token for independent review
  review              Record non-self-certified review attestation bound to candidate_sha & diff
  status              Fast read-only gate check against live Git HEAD (+ review visibility)
  report              Emit Markdown PR card, JSON bundle, or SARIF 2.1.0 report
  worktree <create|remove>     Manage linked Git worktrees (+ archiving & subdir node_modules)
  delegate            Create monotonically narrowed child subcontract conserving max_budget_usd
  doctor              Probe Git, worktree state, root/sandbox warnings, and installed CLIs
  install-hooks       Merge diffpact hooks safely into claude-code | codex | gemini | agy
  hook <target>       Protocol hook for claude-code | codex | codex-notify | gemini | agy | auto
  board <subcommand>  @vercel/board adapter: post-contract <id> | complete <id>
  agy-verify-patch    Verify unattended agy-worker --diff patch before git apply
  print-config <kind> Emit drop-in config for claude-code | codex | gemini | agy

Deterministic Exit Codes:
  0 = PASS        All boundaries, checks, and required reviews verified
  1 = VIOLATION   Path/shell boundary breached, self-certification, or check failed
  2 = INCOMPLETE  Missing contract/receipt/review or skipped tests (No Silent Zero)
  3 = STALE       Git HEAD or contract drifted after receipt/review
`;
  process.stdout.write(text);
}

const COMMAND_HELP: Record<string, string> = {
  init: `Usage: diffpact [--contract <path>] [--json] init [options]

Create a SHA-pinned task contract (.diffpact/contract.json) and exclude .diffpact/ in .git/info/exclude.

Options:
  --task-id <id>                Task identifier (default: task-001)
  --type <coding|research>      Task type; research enforces empty allowed_paths (default: coding)
  --mission <text>              Human-readable task description
  --starting-sha <sha|ref>      Pin starting commit (full SHA, short SHA, or Git ref; stored as 40-char SHA; default: HEAD)
  --branch <name>               Pin expected Git branch (default: current branch)
  --implementer <a:s:h>         Implementer identity "<agent_id>:<session_id>:<harness>"
                                Harnesses: claude-code | codex | crush | gemini-cli | agy | vercel-board | manual | other
                                (zsh tip: use "codex:s-\${n}:codex" or single quotes so "$n:c" is not parsed as a modifier)
  --allow <glob>                Allowed repo-relative file glob (repeatable; supports quoted {a,b} braces)
  --read-only <glob>            Read-only file glob (repeatable; supports quoted {a,b} braces)
  --forbid <glob>               Forbidden file glob (repeatable; overrides allow)
  --check <id>=<cmd>            Blocking verification command (repeatable; also accepts bare <cmd>)
  --advisory-check <id>=<cmd>   Non-blocking visibility check recorded in receipt/report (repeatable)
  --check-timeout <id>=<sec>    Per-check timeout in seconds (default: 300)
  --max-budget <usd>            Optional USD budget ceiling for delegated subcontracts
  --lockfile <path>             Pin external interface lockfile SHA-256 (e.g. interfacedelta.lock.json)
  --allow-no-checks             Explicitly allow empty required_checks (otherwise exit 2 No Silent Zero)
  --allow-no-commit             Explicitly allow HEAD === starting_sha for coding contracts
`,
  amend: `Usage: diffpact [--contract <path>] [--json] amend [options]

Record a hash-chained scope or starting_sha amendment in .diffpact/amendments.jsonl.

Options:
  --authorized-by <id>          Orchestrator or human authorizing the amendment (required)
  --reason <text>               Why scope or base SHA changed (required)
  --add-allow <glob>            Append allowed path glob (repeatable)
  --add-read-only <glob>        Append read-only path glob (repeatable)
  --add-forbid <glob>           Append forbidden path glob (repeatable)
  --update-starting-sha <sha>   Re-pin starting_sha after rebasing onto updated main
  --history                     Print and validate the amendment hash chain
`,
  exec: `Usage: diffpact [--contract <path>] exec [--resume] [--heartbeat-sec <n>] -- <cmd...>

Pre-flight clean/ancestry check -> run bounded worker command -> detect contract tampering -> post-flight verify.
(Alias: diffpact wrap)

Options:
  --resume                      Accept dirty/untracked files strictly inside allowed_paths (alias: --allow-in-scope-dirty)
  --heartbeat-sec <n>           Emit stderr progress heartbeat every N seconds (default: 30 non-TTY, 0 TTY)
`,
  wrap: `Alias for "diffpact exec". Run "diffpact exec --help" for full options.
`,
  run: `Usage: diffpact [--contract <path>] [--json] run --harness <id> (--prompt <text> | --prompt-file <path>) [options]

Harness-aware launcher with pre-flight boundary guard, live heartbeats, and host post-flight verification.

Options:
  --harness <id>                Target CLI: claude (claude-code) | codex | crush | agy | gemini (gemini-cli)
  --prompt <text>               Inline task prompt
  --prompt-file <path>          Read task prompt from file
  --model <name>                Optional model identifier forwarded to the harness
  --reasoning-effort <level>    Optional reasoning effort (used by crush: low | medium | high)
  --data-dir <dir>              Custom Crush state dir (default: isolated <tmpdir>/diffpact-crush-*)
  --resume                      Resume interrupted session if dirty files are strictly inside allowed_paths
  --heartbeat-sec <n>           Stderr heartbeat interval in seconds (default: 30 non-TTY, 0 TTY)
  --dry-run                     Print resolved harness binary and flags without executing
`,
  verify: `Usage: diffpact [--contract <path>] [--json] verify [--heartbeat-sec <n>]

Recompute Git diff boundaries, symlinks/submodules, version assertions, lockfile pins, and checks,
writing a canonical SHA-256 signed receipt to .diffpact/receipt.json.

Options:
  --heartbeat-sec <n>           Stderr heartbeat interval for long-running checks (default: 30 non-TTY, 0 TTY)
`,
  'merge-verify': `Usage: diffpact [--json] merge-verify --from <path> [--from <path> ...] [options]

Post-merge verification gate across 2+ merged contracts or archived worktree evidence bundles.
Checks that every changed file since base SHA is authorized by at least one participating contract,
runs the deduplicated UNION of all contracts' required_checks & version pins, and writes a signed
merge receipt under .diffpact/merges/.

Recommended order:
  1. Merge or squash-merge verified branches onto main.
  2. Run "diffpact merge-verify --from <archive-a> --from <archive-b>" BEFORE any manual orchestrator fixes.
  3. If orchestrator integration glue edits were needed on main, pass "--allow-integration <glob> --reason '...'"
     (recorded in merge-receipt.json; global forbidden paths across all contracts remain strictly blocked).

Options:
  --from <path>                 Path to contract.json, .diffpact/ dir, worktree root, or .diffpact/archive/<bundle> (repeatable)
  --base <sha|ref>              Base commit before merge (default: common merge-base of contracts' starting_sha)
  --allow-integration <glob>    Explicitly authorize orchestrator integration glue files on main (repeatable; cannot override global forbidden_paths)
  --reason <text>               Optional audit reason recorded alongside --allow-integration in merge-receipt.json
  --allow-untracked             Ignore pre-existing untracked files on main (alias: --committed-only); still fails on dirty tracked files and records ignored paths in receipt
  --heartbeat-sec <n>           Stderr heartbeat interval in seconds (default: 30 non-TTY, 0 TTY)
  --write-receipt <path>        Custom path for merge-receipt.json
  --no-write                    Skip writing merge-receipt.json to disk
`,
  diff: `Usage: diffpact [--contract <path>] [--json] diff

Print the primary raw Git diff (starting_sha..HEAD) plus untracked files and the canonical
raw_diff_sha256 token for use with "diffpact review --diff-sha <sha>".
`,
  review: `Usage: diffpact [--cwd <dir>] [--contract <path>] [--json] review --reviewer <a:s:h> --verdict <approve|reject> (--diff-sha <sha> | --inspected-raw-diff) [options]

Record a non-self-certified review attestation bound to contract_sha256, receipt_sha256, candidate_sha, and raw_diff_sha256.
Set DIFFPACT_REVIEWER_SECRET in the orchestrator environment (automatically stripped from diffpact exec/run workers)
to HMAC-SHA256 sign and verify reviews so workers cannot forge reviewer attestations.

Options:
  --reviewer <a:s:h>            Reviewer identity "<agent_id>:<session_id>:<harness>" (must differ from implementer)
  --verdict <approve|reject>    Review verdict (required; no default)
  --summary <text>              Concise review summary
  --finding <text>              Specific finding line (repeatable)
  --diff-sha <sha>              Bind review cryptographically to raw_diff_sha256 from "diffpact diff" (recommended; >=12 hex chars)
  --inspected-raw-diff          Explicitly attest that you inspected the primary raw Git diff
  --summary-only                Mark inspected_raw_diff=false (fails closed when require_raw_diff_inspection is true)
  --lineage <id>                Custom evidence lineage identifier for multi-reviewer independence
  --adapter codex -- <cmd...>   Run read-only Codex reviewer wrapper and parse thread_id + JSONL verdict
`,
  status: `Usage: diffpact [--contract <path>] [--json] status [--require-review] [--integrator <agent_id>]

Fast stateless read-only gate check against live Git HEAD, receipt, and review attestations.
Without --require-review, checks verification receipt AND prints explicit review status (missing/approved/stale/rejected).

Options:
  --require-review              Fail closed (exit 2/3/1) unless required independent review(s) pass for current HEAD
  --integrator <agent_id>       Enforce canonical_integrator_agent_id / role_substitution policy
`,
  report: `Usage: diffpact [--contract <path>] [--json] report [--format <markdown|json|sarif>]

Render persisted contract, verification receipt, advisory checks, amendments, and reviews.

Options:
  --format <markdown|json|sarif> Output format (default: markdown, or json when --json is set)
`,
  worktree: `Usage: diffpact [--contract <path>] [--json] worktree <create|remove> <dir> [options]

Manage linked Git worktrees cleanly with automatic .diffpact/ exclusion, dependency sharing, and evidence archiving.

Subcommand "create":
  diffpact worktree create <dir> --branch <name> [--from <ref>] [--share-node-modules] [--node-modules-dir <subdir>]
    --branch <name>               New branch name to create (required)
    --from <ref>                  Starting ref/SHA (default: HEAD)
    --share-node-modules          Share node_modules cleanly (workspace-aware overlay for npm/pnpm monorepos;
                                  auto-discovers depth 1-2 package subdirs like site/node_modules if no root node_modules)
    --node-modules-dir <subdir>   Explicit package subdir containing node_modules (repeatable; e.g. site)

Subcommand "remove":
  diffpact worktree remove <dir> [--require-verified] [--delete-branch | --force-delete-branch] [--archive-dir <dir>] [--no-archive] [--force]
    --require-verified            Block removal unless "diffpact status --require-review" passes (exit 0);
                                  automatically uses "git branch -D" with --delete-branch for squash-merged branches
    --delete-branch               Delete worktree branch (uses -D if --require-verified or --force; never deletes main/master)
    --force-delete-branch         Delete worktree branch via "git branch -D" (never deletes main/master)
    --archive-dir <dir>           Custom archive destination (default: <main>/.diffpact/archive/<timestamp>-<task>-<sha>/)
    --no-archive                  Skip archiving .diffpact/ evidence before removing worktree
    --force                       Force worktree removal even if unverified or dirty
`,
  delegate: `Usage: diffpact [--contract <path>] [--json] delegate --subtask-id <id> --implementer <a:s:h> --allow <glob> [options]

Create a monotonically narrowed child subcontract under .diffpact/subcontracts/ conserving parent max_budget_usd.

Options:
  --subtask-id <id>             Child task identifier (required)
  --mission <text>              Child mission statement
  --implementer <a:s:h>         Child implementer identity (required)
  --allow <glob>                Narrowed allowed path glob (repeatable; must stay inside parent scope)
  --budget <usd>                Reserved USD budget (sum across subcontracts <= parent max_budget_usd)
  --branch <name>               Optional pinned branch
  --worktree <path>             Optional pinned worktree path
`,
  doctor: `Usage: diffpact [--json] doctor

Probe Node, Git, repository status, .git/info/exclude, installed agent CLIs (claude, codex, crush, agy, gemini, vercel),
and emit proactive warnings (root Claude permissions, Codex sandbox nesting, Crush .crush/ isolation).
`,
  'install-hooks': `Usage: diffpact [--contract <path>] [--json] install-hooks <claude-code|codex|gemini|agy> [--exclude]

Idempotently merge diffpact guard hooks into the target harness config file without clobbering user hooks.

Options:
  --exclude                     Add generated config path and .diffpact/ to .git/info/exclude
`,
  hook: `Usage: diffpact [--contract <path>] hook [claude-code|codex|codex-notify|gemini|agy|auto] [json-payload]

Process a harness hook event from stdin (or positional JSON argument) and enforce diffpact boundaries.
`,
  gate: `Alias for "diffpact hook". Run "diffpact hook --help" for details.
`,
  board: `Usage: diffpact [--contract <path>] [--json] board <post-contract|complete> <task-id> [options]

@vercel/board integration: post pinned contract hashes or gate task completion behind diffpact status.

Options:
  --vb-bin <path>               Custom @vercel/board executable path
  --no-require-review           Skip --require-review check on board complete
  --message <text>              Optional summary message
`,
  'agy-verify-patch': `Usage: diffpact [--contract <path>] [--json] agy-verify-patch <patch-file> [--allow-empty]

Verify an unattended agy-worker unified diff patch against contract boundaries before running git apply.
`,
  'print-config': `Usage: diffpact [--contract <path>] print-config <claude-code|codex|gemini|agy>

Print drop-in JSON hook configuration for the target harness to stdout.
`
};

function printCommandHelp(cmd: string): boolean {
  const entry = COMMAND_HELP[cmd];
  if (!entry) return false;
  process.stdout.write(entry);
  return true;
}

function failCliArg(cmd: string, message: string, jsonOut: boolean): number {
  const full = cmd ? `diffpact ${cmd}: ${message}` : `diffpact: ${message}`;
  if (jsonOut) {
    process.stdout.write(JSON.stringify({ exit_code: EXIT_INCOMPLETE, error: full }, null, 2) + '\n');
  } else {
    process.stderr.write(`${full}\n`);
  }
  return EXIT_INCOMPLETE;
}

function failUnknownFlag(cmd: string, flag: string, jsonOut: boolean, extraHint?: string): number {
  const hint = extraHint ? ` ${extraHint}` : '';
  return failCliArg(
    cmd,
    `Unknown option "${flag}". Run "diffpact ${cmd} --help" for valid options.${hint}`,
    jsonOut
  );
}

async function executeBoundedWorkerCommand(options: {
  contractPath: string;
  cwd: string;
  childCmd: string[];
  resume: boolean;
  heartbeatSec: number;
  label: string;
}): Promise<number> {
  const { contractPath, cwd, childCmd, resume, heartbeatSec, label } = options;
  const contractAbs = path.resolve(cwd, contractPath);
  if (!fs.existsSync(contractAbs)) {
    process.stderr.write(`Missing contract at "${contractAbs}"\n`);
    return EXIT_INCOMPLETE;
  }

  let contract: TaskContractV01;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    process.stderr.write(`Invalid contract: ${(err as Error).message}\n`);
    return EXIT_INCOMPLETE;
  }

  const repoRoot = resolveRepoRoot(cwd);
  const headBefore = resolveHeadSha(repoRoot);
  if (!commitExists(repoRoot, contract.starting_sha)) {
    process.stderr.write(`starting_sha ${contract.starting_sha} missing\n`);
    return EXIT_STALE;
  }
  if (!isAncestor(repoRoot, contract.starting_sha, headBefore)) {
    process.stderr.write(`starting_sha ${contract.starting_sha} is not an ancestor of HEAD ${headBefore}\n`);
    return EXIT_STALE;
  }

  if (contract.worktree.require_clean_start !== false) {
    const diag = inspectDirtyTreeDiagnostics(repoRoot, contract);
    if (!diag.clean) {
      if (resume) {
        if (diag.outOfBoundsViolations.length > 0) {
          process.stderr.write(
            'diffpact exec --resume pre-flight failed: dirty/untracked files exist outside allowed_paths:\n'
          );
          for (const v of diag.outOfBoundsViolations) {
            process.stderr.write(`  - [${v.code}] ${v.message}${v.path ? ` (${v.path})` : ''}\n`);
          }
          for (const hint of diag.symlinkGitignoreHints) {
            process.stderr.write(`  hint: ${hint}\n`);
          }
          return EXIT_VIOLATION;
        }
        process.stderr.write(
          `[diffpact] --resume accepted ${diag.dirtyEntries.length} in-scope dirty file(s): ${diag.dirtyEntries.map((d) => `${d.status} ${d.path}`).join(', ')}\n`
        );
      } else {
        const listed = diag.dirtyEntries.map((d) => `${d.status} ${d.path}`).join(', ');
        process.stderr.write(
          `diffpact exec pre-flight failed: working tree is not clean at start\n  Dirty paths: ${listed}\n`
        );
        for (const hint of diag.symlinkGitignoreHints) {
          process.stderr.write(`  hint: ${hint}\n`);
        }
        if (diag.outOfBoundsViolations.length === 0) {
          process.stderr.write(
            '  hint: All dirty files are inside allowed_paths; pass `--resume` (or `--allow-in-scope-dirty`) to continue an interrupted session.\n'
          );
        }
        return EXIT_VIOLATION;
      }
    }
  }

  const contractRawBefore = fs.readFileSync(contractAbs, 'utf8');
  const contractSha = canonicalSha256('diffpact/contract/v0.1', contract);
  const [bin, ...args] = childCmd;
  const workerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DIFFPACT_CONTRACT: contractAbs,
    DIFFPACT_CONTRACT_SHA256: contractSha,
    DIFFPACT_STARTING_SHA: contract.starting_sha
  };
  // Never leak orchestrator review signing secret into bounded worker subprocesses
  delete workerEnv.DIFFPACT_REVIEWER_SECRET;

  const child = await spawnCommandWithHeartbeat({
    bin: bin!,
    args,
    cwd: repoRoot,
    env: workerEnv,
    heartbeatSec,
    label
  });

  if (child.error) {
    const errCode = (child.error as NodeJS.ErrnoException).code ?? 'SPAWN_ERROR';
    process.stderr.write(`diffpact exec failed to spawn "${bin}" (${errCode}): ${child.error.message}\n`);
    return EXIT_VIOLATION;
  }

  // Guard against untrusted worker mutating or deleting contract.json during exec
  let contractTampered = false;
  if (!fs.existsSync(contractAbs)) {
    contractTampered = true;
  } else {
    try {
      const afterParsed = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
      if (canonicalSha256('diffpact/contract/v0.1', afterParsed) !== contractSha) {
        contractTampered = true;
      }
    } catch {
      contractTampered = true;
    }
  }
  if (contractTampered) {
    fs.mkdirSync(path.dirname(contractAbs), { recursive: true });
    fs.writeFileSync(contractAbs, contractRawBefore);
    process.stderr.write('diffpact exec VIOLATION: worker attempted to modify or delete contract.json (restored original)\n');
    runVerify({ contractPath: contractAbs, cwd: repoRoot, writeReceipt: true });
    return EXIT_VIOLATION;
  }

  const post = await runVerifyAsync({
    contractPath: contractAbs,
    cwd: repoRoot,
    writeReceipt: true,
    heartbeatSec
  });
  if (child.status !== 0 && post.exitCode === 0) {
    return EXIT_VIOLATION;
  }
  return post.exitCode;
}

export async function runCli(argv: string[]): Promise<number> {
  let contractPath = process.env.DIFFPACT_CONTRACT ?? '.diffpact/contract.json';
  let cwdArg: string | undefined;
  let jsonOut = false;
  let helpRequested = false;
  let missingGlobalValueFlag: string | undefined;

  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      rest.push('--', ...argv.slice(i + 1));
      break;
    }
    if (arg === '--contract') {
      if (!argv[i + 1]) {
        missingGlobalValueFlag = '--contract';
      } else {
        contractPath = argv[++i]!;
      }
    } else if (arg === '--cwd' || arg === '-C') {
      if (!argv[i + 1]) {
        missingGlobalValueFlag = arg;
      } else {
        cwdArg = argv[++i]!;
      }
    } else if (arg === '--json') {
      jsonOut = true;
    } else if (arg === '-h' || arg === '--help') {
      helpRequested = true;
    } else {
      rest.push(arg);
    }
  }

  const cmd = rest[0];
  if (cmd === 'help') {
    const topic = rest[1];
    if (topic && printCommandHelp(topic)) return 0;
    printHelp();
    return 0;
  }
  if (helpRequested) {
    if (cmd && printCommandHelp(cmd)) return 0;
    printHelp();
    return 0;
  }
  if (missingGlobalValueFlag) {
    return failCliArg(cmd ?? '', `Option "${missingGlobalValueFlag}" requires a value`, jsonOut);
  }
  if (!cmd) {
    printHelp();
    return EXIT_INCOMPLETE;
  }

  const workCwd = cwdArg ? path.resolve(process.cwd(), cwdArg) : process.cwd();
  if (cwdArg) {
    if (!fs.existsSync(workCwd) || !fs.statSync(workCwd).isDirectory()) {
      return failCliArg(cmd, `Directory not found for --cwd: "${cwdArg}"`, jsonOut);
    }
  }

  const subArgs = rest.slice(1);

  if (cmd === 'print-config') {
    const badFlag = subArgs.find((a) => a.startsWith('-'));
    if (badFlag) return failUnknownFlag('print-config', badFlag, jsonOut);
    const kind = subArgs[0];
    if (kind === 'claude-code') process.stdout.write(generateClaudeCodeConfig(contractPath) + '\n');
    else if (kind === 'codex') process.stdout.write(generateCodexConfig(contractPath) + '\n');
    else if (kind === 'gemini') process.stdout.write(generateGeminiCliConfig(contractPath) + '\n');
    else if (kind === 'agy') process.stdout.write(generateAgyConfig(contractPath) + '\n');
    else {
      process.stderr.write(`Unknown config target "${String(kind)}". Expected claude-code|codex|gemini|agy.\n`);
      return EXIT_INCOMPLETE;
    }
    return EXIT_PASS;
  }

  if (cmd === 'init') {
    let taskId = 'task-001';
    let taskType: 'coding' | 'research' = 'coding';
    let mission = 'Bounded implementation task';
    let startingSha = '';
    let branch = '';
    let implementerSpec = 'worker:session-1:manual';
    let maxBudgetUsd: number | undefined;
    let lockfilePath: string | undefined;
    let allowNoChecks = false;
    let allowNoCommit = false;
    const allowedPaths: string[] = [];
    const readOnlyPaths: string[] = [];
    const forbiddenPaths: string[] = [];
    const checks: RequiredCheck[] = [];
    const advisoryChecks: RequiredCheck[] = [];
    const checkTimeouts = new Map<string, number>();

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--task-id') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--task-id" requires a value', jsonOut);
        taskId = subArgs[++i]!;
      } else if (a === '--type') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--type" requires a value', jsonOut);
        taskType = subArgs[++i]! as 'coding' | 'research';
      } else if (a === '--mission') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--mission" requires a value', jsonOut);
        mission = subArgs[++i]!;
      } else if (a === '--starting-sha') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--starting-sha" requires a value', jsonOut);
        startingSha = subArgs[++i]!;
      } else if (a === '--branch') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--branch" requires a value', jsonOut);
        branch = subArgs[++i]!;
      } else if (a === '--implementer') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--implementer" requires a value', jsonOut);
        implementerSpec = subArgs[++i]!;
      } else if (a === '--allow') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--allow" requires a value', jsonOut);
        allowedPaths.push(subArgs[++i]!);
      } else if (a === '--read-only') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--read-only" requires a value', jsonOut);
        readOnlyPaths.push(subArgs[++i]!);
      } else if (a === '--forbid') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--forbid" requires a value', jsonOut);
        forbiddenPaths.push(subArgs[++i]!);
      } else if (a === '--max-budget') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--max-budget" requires a value', jsonOut);
        maxBudgetUsd = Number(subArgs[++i]!);
      } else if (a === '--lockfile') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--lockfile" requires a value', jsonOut);
        lockfilePath = subArgs[++i]!;
      } else if (a === '--allow-no-checks') {
        allowNoChecks = true;
      } else if (a === '--allow-no-commit') {
        allowNoCommit = true;
      } else if (a === '--check') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--check" requires a value', jsonOut);
        const rawChk = subArgs[++i]!;
        const eq = rawChk.indexOf('=');
        if (eq === -1) {
          checks.push({ id: `check-${checks.length + 1}`, command: rawChk, forbid_skipped: true });
        } else {
          checks.push({
            id: rawChk.slice(0, eq),
            command: rawChk.slice(eq + 1),
            forbid_skipped: true
          });
        }
      } else if (a === '--advisory-check') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--advisory-check" requires a value', jsonOut);
        const rawChk = subArgs[++i]!;
        const eq = rawChk.indexOf('=');
        if (eq === -1) {
          advisoryChecks.push({ id: `advisory-${advisoryChecks.length + 1}`, command: rawChk, forbid_skipped: false });
        } else {
          advisoryChecks.push({
            id: rawChk.slice(0, eq),
            command: rawChk.slice(eq + 1),
            forbid_skipped: false
          });
        }
      } else if (a === '--check-timeout') {
        if (!subArgs[i + 1]) return failCliArg('init', 'Option "--check-timeout" requires a value', jsonOut);
        const rawTo = subArgs[++i]!;
        const eq = rawTo.indexOf('=');
        if (eq > 0) {
          const sec = Number(rawTo.slice(eq + 1));
          if (Number.isFinite(sec) && sec > 0) {
            checkTimeouts.set(rawTo.slice(0, eq), sec);
          }
        }
      } else {
        return failUnknownFlag('init', a, jsonOut);
      }
    }

    for (const c of [...checks, ...advisoryChecks]) {
      const customSec = checkTimeouts.get(c.id);
      if (customSec !== undefined) c.timeout_sec = customSec;
    }

    try {
      const repoRoot = resolveRepoRoot(workCwd);
      let resolvedSha: string;
      if (startingSha) {
        const canonical = resolveCommitSha(repoRoot, startingSha);
        if (!canonical || !commitExists(repoRoot, canonical)) {
          process.stderr.write(`starting_sha "${startingSha}" does not resolve to a commit\n`);
          return EXIT_STALE;
        }
        resolvedSha = canonical;
      } else {
        resolvedSha = resolveHeadSha(repoRoot);
      }
      const resolvedBranch = branch || resolveCurrentBranch(repoRoot);
      const implementer = parseSessionSpec(implementerSpec, '--implementer');

      let lockfilePin: TaskContractV01['interfacedelta_lockfile'] = undefined;
      if (lockfilePath) {
        const lfAbs = path.resolve(repoRoot, lockfilePath);
        if (!fs.existsSync(lfAbs)) {
          process.stderr.write(`Lockfile "${lockfilePath}" not found\n`);
          return EXIT_INCOMPLETE;
        }
        lockfilePin = {
          path: lockfilePath,
          sha256: sha256Hex(fs.readFileSync(lfAbs)),
          must_remain_unmodified: true
        };
      }

      const contract: TaskContractV01 = validateContract({
        schema_version: 'diffpact-contract-v0.1',
        task_id: taskId,
        task_type: taskType,
        mission,
        starting_sha: resolvedSha,
        worktree: {
          branch: resolvedBranch,
          path: repoRoot,
          require_clean_start: true,
          require_clean_end: true
        },
        allowed_paths: allowedPaths,
        ...(readOnlyPaths.length > 0 ? { read_only_paths: readOnlyPaths } : {}),
        forbidden_paths: forbiddenPaths,
        ...(lockfilePin ? { interfacedelta_lockfile: lockfilePin } : {}),
        ...(maxBudgetUsd !== undefined
          ? { budget: { max_budget_usd: maxBudgetUsd, max_delegation_depth: 1 } }
          : {}),
        required_checks: checks,
        ...(advisoryChecks.length > 0 ? { advisory_checks: advisoryChecks } : {}),
        ...(allowNoChecks ? { allow_no_checks: true } : {}),
        ...(allowNoCommit ? { allow_no_commit: true } : {}),
        implementer_session: implementer,
        review_policy: {
          required_reviews: 1,
          require_non_self_certified: true,
          require_raw_diff_inspection: true
        }
      });

      const outAbs = path.resolve(workCwd, contractPath);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, JSON.stringify(contract, null, 2) + '\n');
      if (contractPath === '.diffpact/contract.json' || contractPath.startsWith('.diffpact/')) {
        ensureGitInfoExclude(repoRoot, '.diffpact/');
      }
      const contractSha = canonicalSha256('diffpact/contract/v0.1', contract);
      if (jsonOut) {
        process.stdout.write(JSON.stringify({ contract_path: outAbs, contract_sha256: contractSha }) + '\n');
      } else {
        process.stdout.write(`Initialized ${outAbs} (sha256=${contractSha.slice(0, 16)}…)\n`);
      }
      return EXIT_PASS;
    } catch (err) {
      process.stderr.write(`diffpact init failed: ${(err as Error).message}\n`);
      return EXIT_INCOMPLETE;
    }
  }

  if (cmd === 'verify') {
    let heartbeatSec = process.stderr.isTTY ? 0 : 30;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--heartbeat-sec') {
        if (!subArgs[i + 1]) return failCliArg('verify', 'Option "--heartbeat-sec" requires a value', jsonOut);
        const parsed = Number(subArgs[++i]!);
        if (Number.isFinite(parsed) && parsed >= 0) heartbeatSec = parsed;
      } else {
        return failUnknownFlag('verify', a, jsonOut);
      }
    }
    const res =
      heartbeatSec > 0
        ? await runVerifyAsync({ contractPath, cwd: workCwd, heartbeatSec })
        : runVerify({ contractPath, cwd: workCwd });
    if (jsonOut) {
      process.stdout.write(JSON.stringify(res.receipt ?? { exit_code: res.exitCode, error: res.error }, null, 2) + '\n');
    } else if (res.receipt) {
      process.stdout.write(
        `diffpact verify: ${res.receipt.status.toUpperCase()} (exit ${res.exitCode}) | candidate=${res.receipt.candidate_sha.slice(0, 8)} | receipt=${res.receipt.receipt_sha256.slice(0, 12)}\n`
      );
      for (const v of res.receipt.violations) {
        process.stderr.write(`  - [${v.code}] ${v.message}\n`);
      }
      for (const adv of res.receipt.advisory_checks ?? []) {
        if (adv.exit_code !== 0 || adv.skipped_count > 0) {
          process.stderr.write(
            `  - [ADVISORY:${adv.id}] non-blocking exit=${adv.exit_code} skipped=${adv.skipped_count} (${adv.duration_ms}ms)\n`
          );
        }
      }
    } else {
      process.stderr.write(`diffpact verify: ${res.error}\n`);
    }
    return res.exitCode;
  }

  if (cmd === 'diff') {
    if (subArgs.length > 0) {
      return failUnknownFlag('diff', subArgs[0]!, jsonOut);
    }
    const contractAbs = path.resolve(workCwd, contractPath);
    if (!fs.existsSync(contractAbs)) {
      process.stderr.write(`Missing contract at "${contractAbs}"\n`);
      return EXIT_INCOMPLETE;
    }
    try {
      const contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
      const repoRoot = resolveRepoRoot(workCwd);
      const headSha = resolveHeadSha(repoRoot);
      const snap = collectRepoChanges(repoRoot, contract.starting_sha, headSha);
      const patchText = runGitText(repoRoot, ['diff', '--binary', '-M', contract.starting_sha, headSha]);
      if (jsonOut) {
        process.stdout.write(
          JSON.stringify(
            {
              task_id: contract.task_id,
              starting_sha: contract.starting_sha,
              candidate_sha: headSha,
              raw_diff_sha256: snap.rawDiffSha256,
              changed_files: snap.changedFiles,
              untracked_files: snap.untrackedFiles,
              diff: patchText
            },
            null,
            2
          ) + '\n'
        );
      } else {
        process.stdout.write(patchText);
        if (patchText && !patchText.endsWith('\n')) process.stdout.write('\n');
        process.stdout.write(
          `\n# diffpact diff | task=${contract.task_id} | ${contract.starting_sha.slice(0, 8)}..${headSha.slice(0, 8)} | raw_diff_sha256=${snap.rawDiffSha256}\n`
        );
        process.stdout.write(
          `# Review with: diffpact review --reviewer <agent:session:harness> --verdict approve --diff-sha ${snap.rawDiffSha256.slice(0, 16)} --summary "..."\n`
        );
      }
      return EXIT_PASS;
    } catch (err) {
      process.stderr.write(`diffpact diff failed: ${(err as Error).message}\n`);
      return EXIT_INCOMPLETE;
    }
  }

  if (cmd === 'merge-verify') {
    const fromPaths: string[] = [];
    const allowIntegrationPaths: string[] = [];
    let integrationReason: string | undefined;
    let allowUntracked = false;
    let baseSha: string | undefined;
    let receiptPath: string | undefined;
    let writeReceipt = true;
    let heartbeatSec = process.stderr.isTTY ? 0 : 30;

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--from') {
        if (!subArgs[i + 1]) return failCliArg('merge-verify', 'Option "--from" requires a value', jsonOut);
        fromPaths.push(subArgs[++i]!);
      } else if (a === '--base') {
        if (!subArgs[i + 1]) return failCliArg('merge-verify', 'Option "--base" requires a value', jsonOut);
        baseSha = subArgs[++i]!;
      } else if (a === '--allow-integration') {
        if (!subArgs[i + 1]) return failCliArg('merge-verify', 'Option "--allow-integration" requires a value', jsonOut);
        allowIntegrationPaths.push(subArgs[++i]!);
      } else if (a === '--reason') {
        if (!subArgs[i + 1]) return failCliArg('merge-verify', 'Option "--reason" requires a value', jsonOut);
        integrationReason = subArgs[++i]!;
      } else if (a === '--allow-untracked' || a === '--committed-only') {
        allowUntracked = true;
      } else if (a === '--write-receipt') {
        if (!subArgs[i + 1]) return failCliArg('merge-verify', 'Option "--write-receipt" requires a value', jsonOut);
        receiptPath = subArgs[++i]!;
      } else if (a === '--no-write') {
        writeReceipt = false;
      } else if (a === '--heartbeat-sec') {
        if (!subArgs[i + 1]) return failCliArg('merge-verify', 'Option "--heartbeat-sec" requires a value', jsonOut);
        const parsed = Number(subArgs[++i]!);
        if (Number.isFinite(parsed) && parsed >= 0) heartbeatSec = parsed;
      } else if (a.startsWith('-')) {
        return failUnknownFlag('merge-verify', a, jsonOut);
      } else {
        fromPaths.push(a);
      }
    }

    if (fromPaths.length === 0) {
      process.stderr.write(
        'Usage: diffpact merge-verify --from <contract-or-archive-dir> [--from <path> ...] [--base <sha>] [--allow-integration <glob>] [--reason <text>] [--allow-untracked] [--heartbeat-sec <n>]\n'
      );
      return EXIT_INCOMPLETE;
    }

    const res = await runMergeVerify({
      fromPaths,
      cwd: workCwd,
      baseSha,
      ...(allowIntegrationPaths.length > 0 ? { allowIntegrationPaths } : {}),
      ...(integrationReason ? { integrationReason } : {}),
      ...(allowUntracked ? { allowUntracked } : {}),
      writeReceipt,
      receiptPath,
      heartbeatSec
    });
    if (jsonOut) {
      process.stdout.write(
        JSON.stringify(
          res.receipt ? { ...res.receipt, ...(res.receiptPath ? { receipt_path: res.receiptPath } : {}) } : { exit_code: res.exitCode, error: res.error },
          null,
          2
        ) + '\n'
      );
    } else if (res.receipt) {
      process.stdout.write(
        `diffpact merge-verify: ${res.receipt.status.toUpperCase()} (exit ${res.exitCode}) | contracts=${res.receipt.source_contracts.length} | checks=${res.receipt.checks.length} | merged=${res.receipt.merged_sha.slice(0, 8)} | receipt=${res.receipt.merge_receipt_sha256.slice(0, 12)}${res.receiptPath ? ` (${res.receiptPath})` : ''}\n`
      );
      for (const v of res.receipt.violations) {
        process.stderr.write(`  - [${v.code}] ${v.message}\n`);
      }
      if (
        !allowUntracked &&
        res.receipt.diff_summary.untracked_files.length > 0 &&
        res.receipt.violations.some((v) => v.code === 'DIRTY_WORKING_TREE' && v.message.includes('untracked file(s)'))
      ) {
        process.stderr.write(
          '  hint: Pre-existing untracked files on main tripped DIRTY_WORKING_TREE; stash/gitignore them or pass `--allow-untracked` (alias `--committed-only`) to verify only the committed merge diff (base..HEAD) while still blocking dirty tracked files.\n'
        );
      }
      if (
        allowIntegrationPaths.length === 0 &&
        res.receipt.violations.some((v) => v.code === 'OUTSIDE_ALLOWED_PATHS')
      ) {
        process.stderr.write(
          '  hint: Run `diffpact merge-verify` immediately after merging before manual orchestrator fixes, or pass `--allow-integration <glob> --reason "..."` to explicitly authorize integration glue files in merge-receipt.json.\n'
        );
      }
      for (const adv of res.receipt.advisory_checks ?? []) {
        if (adv.exit_code !== 0 || adv.skipped_count > 0) {
          process.stderr.write(
            `  - [ADVISORY:${adv.id}] non-blocking exit=${adv.exit_code} skipped=${adv.skipped_count} (${adv.duration_ms}ms)\n`
          );
        }
      }
    } else {
      process.stderr.write(`diffpact merge-verify: ${res.error}\n`);
    }
    return res.exitCode;
  }

  if (cmd === 'exec' || cmd === 'wrap') {
    const dashIdx = subArgs.indexOf('--');
    const preFlags = dashIdx >= 0 ? subArgs.slice(0, dashIdx) : [];
    const childCmd = dashIdx >= 0 ? subArgs.slice(dashIdx + 1) : subArgs;
    if (childCmd.length === 0) {
      process.stderr.write('diffpact exec requires a command after "--"\n');
      return EXIT_INCOMPLETE;
    }

    let resume = false;
    let heartbeatSec = process.stderr.isTTY ? 0 : 30;
    for (let i = 0; i < preFlags.length; i++) {
      const a = preFlags[i]!;
      if (a === '--resume' || a === '--allow-in-scope-dirty') {
        resume = true;
      } else if (a === '--heartbeat-sec') {
        if (!preFlags[i + 1]) return failCliArg(cmd, 'Option "--heartbeat-sec" requires a value', jsonOut);
        const parsed = Number(preFlags[++i]!);
        if (Number.isFinite(parsed) && parsed >= 0) heartbeatSec = parsed;
      } else {
        return failUnknownFlag(cmd, a, jsonOut);
      }
    }

    return executeBoundedWorkerCommand({
      contractPath,
      cwd: workCwd,
      childCmd,
      resume,
      heartbeatSec,
      label: `exec "${childCmd[0]}"`
    });
  }

  if (cmd === 'run') {
    let harnessRaw = '';
    let model: string | undefined;
    let reasoningEffort: string | undefined;
    let dataDir: string | undefined;
    let prompt = '';
    let promptFile = '';
    let resume = false;
    let dryRun = false;
    let heartbeatSec = process.stderr.isTTY ? 0 : 30;

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--harness') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--harness" requires a value', jsonOut);
        harnessRaw = subArgs[++i]!;
      } else if (a === '--model') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--model" requires a value', jsonOut);
        model = subArgs[++i]!;
      } else if (a === '--reasoning-effort') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--reasoning-effort" requires a value', jsonOut);
        reasoningEffort = subArgs[++i]!;
      } else if (a === '--data-dir') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--data-dir" requires a value', jsonOut);
        dataDir = subArgs[++i]!;
      } else if (a === '--prompt') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--prompt" requires a value', jsonOut);
        prompt = subArgs[++i]!;
      } else if (a === '--prompt-file') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--prompt-file" requires a value', jsonOut);
        promptFile = subArgs[++i]!;
      } else if (a === '--resume' || a === '--allow-in-scope-dirty') {
        resume = true;
      } else if (a === '--dry-run') {
        dryRun = true;
      } else if (a === '--heartbeat-sec') {
        if (!subArgs[i + 1]) return failCliArg('run', 'Option "--heartbeat-sec" requires a value', jsonOut);
        const parsed = Number(subArgs[++i]!);
        if (Number.isFinite(parsed) && parsed >= 0) heartbeatSec = parsed;
      } else {
        return failUnknownFlag('run', a, jsonOut);
      }
    }

    const harnessMap: Record<string, RunnableHarnessId> = {
      claude: 'claude',
      'claude-code': 'claude',
      codex: 'codex',
      crush: 'crush',
      agy: 'agy',
      'agy-worker': 'agy',
      gemini: 'gemini',
      'gemini-cli': 'gemini'
    };
    const harness = harnessMap[harnessRaw];
    if (!harness) {
      process.stderr.write(
        'Usage: diffpact run --harness <claude|codex|crush|agy|gemini> (--prompt <text> | --prompt-file <path>) [--model <m>] [--reasoning-effort <lvl>] [--data-dir <dir>] [--resume] [--heartbeat-sec <n>] [--dry-run]\n'
      );
      return EXIT_INCOMPLETE;
    }

    if (promptFile) {
      const absPrompt = path.resolve(workCwd, promptFile);
      if (!fs.existsSync(absPrompt)) {
        process.stderr.write(`Prompt file not found: "${absPrompt}"\n`);
        return EXIT_INCOMPLETE;
      }
      prompt = fs.readFileSync(absPrompt, 'utf8').trim();
    }
    if (!prompt) {
      process.stderr.write('diffpact run requires --prompt <text> or --prompt-file <path>\n');
      return EXIT_INCOMPLETE;
    }

    const repoRoot = resolveRepoRoot(workCwd);
    const built = buildHarnessCommand({ harness, repoRoot, prompt, model, reasoningEffort, dataDir });
    if (dryRun) {
      if (jsonOut) {
        process.stdout.write(JSON.stringify(built, null, 2) + '\n');
      } else {
        process.stdout.write(`${built.bin} ${built.args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}\n`);
        for (const n of built.notes) process.stderr.write(`note: ${n}\n`);
      }
      return EXIT_PASS;
    }

    if (built.dataDir) {
      fs.mkdirSync(built.dataDir, { recursive: true });
    }
    for (const n of built.notes) {
      process.stderr.write(`[diffpact run] ${n}\n`);
    }
    return executeBoundedWorkerCommand({
      contractPath,
      cwd: workCwd,
      childCmd: [built.bin, ...built.args],
      resume,
      heartbeatSec,
      label: `harness "${harness}"`
    });
  }

  if (cmd === 'worktree') {
    const action = subArgs[0];
    if (action === 'create') {
      let dir = '';
      let branch = '';
      let fromRef: string | undefined;
      let shareNodeModules = false;
      const nodeModulesDirs: string[] = [];
      for (let i = 1; i < subArgs.length; i++) {
        const a = subArgs[i]!;
        if (a === '--branch') {
          if (!subArgs[i + 1]) return failCliArg('worktree', 'Option "--branch" requires a value', jsonOut);
          branch = subArgs[++i]!;
        } else if (a === '--from') {
          if (!subArgs[i + 1]) return failCliArg('worktree', 'Option "--from" requires a value', jsonOut);
          fromRef = subArgs[++i]!;
        } else if (a === '--share-node-modules') {
          shareNodeModules = true;
        } else if (a === '--node-modules-dir') {
          if (!subArgs[i + 1]) return failCliArg('worktree', 'Option "--node-modules-dir" requires a value', jsonOut);
          nodeModulesDirs.push(subArgs[++i]!);
        } else if (a.startsWith('-')) {
          return failUnknownFlag('worktree', a, jsonOut);
        } else if (!dir) {
          dir = a;
        } else {
          return failCliArg('worktree', `Unexpected extra positional argument "${a}"`, jsonOut);
        }
      }
      if (!dir || !branch) {
        process.stderr.write(
          'Usage: diffpact worktree create <dir> --branch <name> [--from <ref>] [--share-node-modules] [--node-modules-dir <subdir>]\n'
        );
        return EXIT_INCOMPLETE;
      }
      try {
        const res = createManagedWorktree({
          cwd: workCwd,
          dir,
          branch,
          fromRef,
          shareNodeModules,
          ...(nodeModulesDirs.length > 0 ? { nodeModulesDirs } : {})
        });
        if (jsonOut) {
          process.stdout.write(JSON.stringify(res, null, 2) + '\n');
        } else {
          const pathsLabel = res.sharedNodeModulesPaths?.join(', ') ?? 'node_modules';
          const nmSummary = res.sharedNodeModules
            ? res.workspaceMode === 'workspace-overlay'
              ? `, workspace-aware ${pathsLabel} (${res.workspacePackagesLinked?.length ?? 0} local workspace package(s) linked)`
              : `, shared ${pathsLabel} excluded cleanly`
            : '';
          process.stdout.write(`Created worktree ${res.worktreePath} (branch=${res.branch}${nmSummary})\n`);
          if (res.nodeModulesNote) {
            process.stderr.write(`warning: ${res.nodeModulesNote}\n`);
          }
        }
        return EXIT_PASS;
      } catch (err) {
        process.stderr.write(`diffpact worktree create failed: ${(err as Error).message}\n`);
        return EXIT_VIOLATION;
      }
    }

    if (action === 'remove') {
      let dir = '';
      let deleteBranch = false;
      let forceDeleteBranch = false;
      let force = false;
      let requireVerified = false;
      let archiveDir: string | undefined;
      let noArchive = false;
      for (let i = 1; i < subArgs.length; i++) {
        const a = subArgs[i]!;
        if (a === '--delete-branch') deleteBranch = true;
        else if (a === '--force-delete-branch') forceDeleteBranch = true;
        else if (a === '--force') force = true;
        else if (a === '--require-verified') requireVerified = true;
        else if (a === '--archive-dir') {
          if (!subArgs[i + 1]) return failCliArg('worktree', 'Option "--archive-dir" requires a value', jsonOut);
          archiveDir = subArgs[++i]!;
        } else if (a === '--no-archive') noArchive = true;
        else if (a.startsWith('-')) return failUnknownFlag('worktree', a, jsonOut);
        else if (!dir) dir = a;
        else return failCliArg('worktree', `Unexpected extra positional argument "${a}"`, jsonOut);
      }
      if (!dir) {
        process.stderr.write(
          'Usage: diffpact worktree remove <dir> [--delete-branch] [--force-delete-branch] [--force] [--require-verified] [--archive-dir <dir>] [--no-archive]\n'
        );
        return EXIT_INCOMPLETE;
      }
      const res = removeManagedWorktree({
        cwd: workCwd,
        dir,
        deleteBranch,
        forceDeleteBranch,
        force,
        requireVerified,
        contractPath,
        archiveDir,
        noArchive
      });
      if (jsonOut) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      } else if (res.ok) {
        const branchMsg = res.branchDeleted && res.branch ? ` (deleted branch ${res.branch} via ${res.branchDeleteMode ?? '-d'})` : '';
        const archiveMsg = res.archivedTo ? ` (archived evidence to ${res.archivedTo})` : '';
        process.stdout.write(`Removed worktree ${res.worktreePath}${branchMsg}${archiveMsg}\n`);
      } else {
        process.stderr.write(`diffpact worktree remove failed: ${res.error}\n`);
      }
      return res.exitCode;
    }

    process.stderr.write(
      'Usage: diffpact worktree <create|remove> <dir> [options]\n'
    );
    return EXIT_INCOMPLETE;
  }

  if (cmd === 'review') {
    let reviewerSpec = '';
    let verdictRaw: string | undefined;
    let summary = 'Independent diff review completed';
    let adapter = '';
    let explicitInspectedRawDiff = false;
    let summaryOnly = false;
    let diffSha: string | undefined;
    let lineageId: string | undefined;
    const findings: string[] = [];

    const dashIdx = subArgs.indexOf('--');
    const flagArgs = dashIdx >= 0 ? subArgs.slice(0, dashIdx) : subArgs;
    const wrappedArgs = dashIdx >= 0 ? subArgs.slice(dashIdx + 1) : [];

    for (let i = 0; i < flagArgs.length; i++) {
      const a = flagArgs[i]!;
      if (a === '--reviewer') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--reviewer" requires a value', jsonOut);
        reviewerSpec = flagArgs[++i]!;
      } else if (a === '--verdict') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--verdict" requires a value ("approve" or "reject")', jsonOut);
        verdictRaw = flagArgs[++i]!;
      } else if (a === '--summary') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--summary" requires a value', jsonOut);
        summary = flagArgs[++i]!;
      } else if (a === '--finding') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--finding" requires a value', jsonOut);
        findings.push(flagArgs[++i]!);
      } else if (a === '--adapter') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--adapter" requires a value', jsonOut);
        adapter = flagArgs[++i]!;
      } else if (a === '--lineage') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--lineage" requires a value', jsonOut);
        lineageId = flagArgs[++i]!;
      } else if (a === '--diff-sha') {
        if (!flagArgs[i + 1]) return failCliArg('review', 'Option "--diff-sha" requires a value', jsonOut);
        diffSha = flagArgs[++i]!;
      } else if (a === '--inspected-raw-diff') {
        explicitInspectedRawDiff = true;
      } else if (a === '--summary-only') {
        summaryOnly = true;
      } else {
        const hint =
          a === '--decision' || a === '--status' || a === '--result'
            ? 'Use --verdict <approve|reject>.'
            : undefined;
        return failUnknownFlag('review', a, jsonOut, hint);
      }
    }

    if (adapter === 'codex' && wrappedArgs.length > 0) {
      const reviewerAgentId = reviewerSpec.split(':')[0] || 'codex-reviewer';
      const res = runWrappedCodexReview({
        contractPath,
        cwd: workCwd,
        reviewerAgentId,
        commandArgs: wrappedArgs,
        inspectedRawDiff: !summaryOnly,
        evidenceLineageId: lineageId
      });
      if (jsonOut) {
        process.stdout.write(
          JSON.stringify({ exit_code: res.exitCode, review_sha256: res.reviewSha256, ...(res.error ? { error: res.error } : {}) }) + '\n'
        );
      } else if (res.error) {
        process.stderr.write(`diffpact review [codex]: ${res.error}\n`);
      }
      return res.exitCode;
    }

    if (!verdictRaw) {
      return failCliArg(
        'review',
        'Missing required --verdict <approve|reject> option (verdict never defaults to approve).',
        jsonOut
      );
    }
    if (verdictRaw !== 'approve' && verdictRaw !== 'reject') {
      return failCliArg(
        'review',
        `Invalid --verdict "${verdictRaw}". Expected "approve" or "reject".`,
        jsonOut
      );
    }
    const verdict: 'approve' | 'reject' = verdictRaw;

    // On CLI, raw-diff inspection is NEVER silently assumed true; reviewer must pass --diff-sha <sha> or --inspected-raw-diff
    const inspectedRawDiff = !summaryOnly && (explicitInspectedRawDiff || Boolean(diffSha));
    if (!inspectedRawDiff && !summaryOnly) {
      const msg =
        'Raw-diff inspection must be explicitly attested: run `diffpact diff` to inspect the primary Git diff, then pass `--diff-sha <sha>` (recommended) or `--inspected-raw-diff` (or `--summary-only` if contract disables raw-diff inspection).';
      if (jsonOut) {
        process.stdout.write(JSON.stringify({ exit_code: EXIT_INCOMPLETE, error: msg }, null, 2) + '\n');
      } else {
        process.stderr.write(`diffpact review: ${msg}\n`);
      }
      return EXIT_INCOMPLETE;
    }

    try {
      const reviewer = parseSessionSpec(reviewerSpec, '--reviewer');
      const res = runReview({
        contractPath,
        cwd: workCwd,
        reviewer,
        verdict,
        summary,
        findings,
        inspectedRawDiff,
        expectedRawDiffSha256: diffSha,
        attestationMode: diffSha ? 'diff-sha-bound' : 'cli-explicit',
        evidenceLineageId: lineageId
      });
      if (jsonOut) {
        process.stdout.write(JSON.stringify(res.review ?? { exit_code: res.exitCode, error: res.error }, null, 2) + '\n');
      } else if (res.error) {
        process.stderr.write(`diffpact review: ${res.error}\n`);
      } else if (res.review) {
        const modeTag = res.review.attestation_hmac_sha256
          ? `${res.review.attestation_mode}+hmac`
          : (res.review.attestation_mode ?? 'cli-explicit');
        process.stdout.write(
          `diffpact review: ${res.review.verdict.toUpperCase()} | reviewer=${reviewer.agent_id} | mode=${modeTag} | review=${res.review.review_sha256.slice(0, 12)}\n`
        );
      }
      return res.exitCode;
    } catch (err) {
      process.stderr.write(`diffpact review error: ${(err as Error).message}\n`);
      return EXIT_INCOMPLETE;
    }
  }

  if (cmd === 'status') {
    let requireReview = false;
    let integratorAgentId: string | undefined;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--require-review') {
        requireReview = true;
      } else if (a === '--integrator') {
        if (!subArgs[i + 1]) return failCliArg('status', 'Option "--integrator" requires a value', jsonOut);
        integratorAgentId = subArgs[++i]!;
      } else {
        return failUnknownFlag('status', a, jsonOut);
      }
    }
    const st = checkStatus({ contractPath, cwd: workCwd, requireReview, integratorAgentId });
    if (jsonOut) {
      process.stdout.write(JSON.stringify(st, null, 2) + '\n');
    } else {
      process.stdout.write(`diffpact status: ${st.status.toUpperCase()} (exit ${st.exit_code}) — ${st.reason}\n`);
    }
    return st.exit_code;
  }

  if (cmd === 'delegate') {
    let subtaskId = '';
    let mission = 'Delegated subtask';
    let implementerSpec = '';
    let budgetUsd: number | undefined;
    let branch: string | undefined;
    let worktreePath: string | undefined;
    const allowedPaths: string[] = [];

    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--subtask-id') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--subtask-id" requires a value', jsonOut);
        subtaskId = subArgs[++i]!;
      } else if (a === '--mission') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--mission" requires a value', jsonOut);
        mission = subArgs[++i]!;
      } else if (a === '--implementer') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--implementer" requires a value', jsonOut);
        implementerSpec = subArgs[++i]!;
      } else if (a === '--allow') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--allow" requires a value', jsonOut);
        allowedPaths.push(subArgs[++i]!);
      } else if (a === '--budget') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--budget" requires a value', jsonOut);
        budgetUsd = Number(subArgs[++i]!);
      } else if (a === '--branch') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--branch" requires a value', jsonOut);
        branch = subArgs[++i]!;
      } else if (a === '--worktree') {
        if (!subArgs[i + 1]) return failCliArg('delegate', 'Option "--worktree" requires a value', jsonOut);
        worktreePath = subArgs[++i]!;
      } else {
        return failUnknownFlag('delegate', a, jsonOut);
      }
    }

    try {
      const implementer = parseSessionSpec(implementerSpec, '--implementer');
      const res = createDelegatedSubcontract({
        parentContractPath: contractPath,
        cwd: workCwd,
        subtaskId,
        mission,
        allowedPaths,
        reservedBudgetUsd: budgetUsd,
        implementer,
        branch,
        worktreePath
      });
      if (res.error) {
        process.stderr.write(`diffpact delegate: ${res.error}\n`);
      } else if (jsonOut) {
        process.stdout.write(JSON.stringify({ subcontract_path: res.subcontractPath }) + '\n');
      } else {
        process.stdout.write(`Created delegated subcontract ${res.subcontractPath}\n`);
      }
      return res.exitCode;
    } catch (err) {
      process.stderr.write(`diffpact delegate error: ${(err as Error).message}\n`);
      return EXIT_INCOMPLETE;
    }
  }

  if (cmd === 'hook' || cmd === 'gate') {
    const firstArgIsJson = Boolean(subArgs[0]?.trim().startsWith('{'));
    const target = firstArgIsJson ? 'auto' : (subArgs[0] ?? 'auto');
    if (target.startsWith('-')) {
      return failUnknownFlag(cmd, target, jsonOut);
    }
    const rawArgPayload = firstArgIsJson ? subArgs[0] : subArgs[1];
    const stdinText = rawArgPayload ?? readStdinUtf8();
    const resolvedContractPath = cwdArg ? path.resolve(workCwd, contractPath) : contractPath;

    let payload: Record<string, unknown> = {};
    if (stdinText.trim()) {
      try {
        payload = JSON.parse(stdinText) as Record<string, unknown>;
      } catch (err) {
        process.stderr.write(`diffpact hook: invalid JSON payload: ${(err as Error).message}\n`);
        return 2;
      }
    }

    let resolvedTarget = target;
    if (target === 'auto') {
      if ('hookEventName' in payload || 'toolCall' in payload) resolvedTarget = 'agy';
      else if (payload.type === 'agent-turn-complete') resolvedTarget = 'codex-notify';
      else if (
        payload.hook_event_name === 'BeforeTool' ||
        payload.hook_event_name === 'AfterTool' ||
        payload.hook_event_name === 'AfterAgent'
      ) {
        resolvedTarget = 'gemini';
      } else if (payload.tool_name === 'apply_patch') resolvedTarget = 'codex';
      else resolvedTarget = 'claude-code';
    }

    let res;
    if (resolvedTarget === 'claude-code') res = handleClaudeCodeHook(payload, resolvedContractPath);
    else if (resolvedTarget === 'codex') res = handleCodexHook(payload, resolvedContractPath);
    else if (resolvedTarget === 'codex-notify') res = handleCodexNotify(payload, resolvedContractPath);
    else if (resolvedTarget === 'gemini') res = handleGeminiCliHook(payload, resolvedContractPath);
    else if (resolvedTarget === 'agy') res = handleAgyHook(payload, resolvedContractPath);
    else {
      process.stderr.write(`Unknown hook target "${resolvedTarget}"\n`);
      return 2;
    }

    if (res.stderr) process.stderr.write(res.stderr + '\n');
    if (res.stdout) process.stdout.write(res.stdout + '\n');
    return res.exitCode;
  }

  if (cmd === 'board') {
    let vbBin: string | undefined;
    let requireReview = true;
    let summaryMessage: string | undefined;
    const positionals: string[] = [];
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--vb-bin') {
        if (!subArgs[i + 1]) return failCliArg('board', 'Option "--vb-bin" requires a value', jsonOut);
        vbBin = subArgs[++i]!;
      } else if (a === '--no-require-review') {
        requireReview = false;
      } else if (a === '--message') {
        if (!subArgs[i + 1]) return failCliArg('board', 'Option "--message" requires a value', jsonOut);
        summaryMessage = subArgs[++i]!;
      } else if (a.startsWith('-')) {
        return failUnknownFlag('board', a, jsonOut);
      } else {
        positionals.push(a);
      }
    }
    const action = positionals[0];
    const taskId = positionals[1];
    if (!action || !taskId) {
      process.stderr.write('Usage: diffpact board <post-contract|complete> <task-id> [--vb-bin <path>] [--no-require-review]\n');
      return EXIT_INCOMPLETE;
    }

    if (action === 'post-contract') {
      const r = boardPostContract({ contractPath, cwd: workCwd, taskId, vbBin });
      if (jsonOut) process.stdout.write(JSON.stringify(r) + '\n');
      else process.stdout.write(r.message + '\n');
      return r.exitCode;
    }
    if (action === 'complete') {
      const r = boardCompleteGate({
        contractPath,
        cwd: workCwd,
        taskId,
        vbBin,
        requireReview,
        summaryMessage
      });
      if (jsonOut) process.stdout.write(JSON.stringify(r) + '\n');
      else process.stdout.write(`${r.action.toUpperCase()}: ${r.detail}\n`);
      return r.exitCode;
    }
    process.stderr.write(`Unknown board subcommand "${action}"\n`);
    return EXIT_INCOMPLETE;
  }

  if (cmd === 'agy-verify-patch') {
    let allowEmpty = false;
    const positionals: string[] = [];
    for (const a of subArgs) {
      if (a === '--allow-empty') allowEmpty = true;
      else if (a.startsWith('-')) return failUnknownFlag('agy-verify-patch', a, jsonOut);
      else positionals.push(a);
    }
    const patchPath = positionals[0];
    if (!patchPath) {
      process.stderr.write('Usage: diffpact agy-verify-patch <patch-file> [--allow-empty]\n');
      return EXIT_INCOMPLETE;
    }
    const r = verifyAgyWorkerPatch({ contractPath, cwd: workCwd, patchPath, allowEmpty });
    if (jsonOut) {
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    } else if (r.exitCode === 0) {
      process.stdout.write(`agy-verify-patch PASS (${r.paths.length} file(s) within contract boundaries)\n`);
    } else {
      process.stderr.write(`agy-verify-patch BLOCKED (exit ${r.exitCode}):\n  - ${r.violations.join('\n  - ')}\n`);
    }
    return r.exitCode;
  }

  if (cmd === 'amend') {
    let showHistory = false;
    let authorizedBy = '';
    let reason = '';
    let updateStartingSha: string | undefined;
    const addAllowedPaths: string[] = [];
    const addReadOnlyPaths: string[] = [];
    const addForbiddenPaths: string[] = [];
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--history') {
        showHistory = true;
      } else if (a === '--authorized-by') {
        if (!subArgs[i + 1]) return failCliArg('amend', 'Option "--authorized-by" requires a value', jsonOut);
        authorizedBy = subArgs[++i]!;
      } else if (a === '--reason') {
        if (!subArgs[i + 1]) return failCliArg('amend', 'Option "--reason" requires a value', jsonOut);
        reason = subArgs[++i]!;
      } else if (a === '--add-allow') {
        if (!subArgs[i + 1]) return failCliArg('amend', 'Option "--add-allow" requires a value', jsonOut);
        addAllowedPaths.push(subArgs[++i]!);
      } else if (a === '--add-read-only') {
        if (!subArgs[i + 1]) return failCliArg('amend', 'Option "--add-read-only" requires a value', jsonOut);
        addReadOnlyPaths.push(subArgs[++i]!);
      } else if (a === '--add-forbid') {
        if (!subArgs[i + 1]) return failCliArg('amend', 'Option "--add-forbid" requires a value', jsonOut);
        addForbiddenPaths.push(subArgs[++i]!);
      } else if (a === '--update-starting-sha') {
        if (!subArgs[i + 1]) return failCliArg('amend', 'Option "--update-starting-sha" requires a value', jsonOut);
        updateStartingSha = subArgs[++i]!;
      } else {
        return failUnknownFlag('amend', a, jsonOut);
      }
    }
    if (showHistory) {
      const hist = readAmendmentHistory(contractPath, workCwd);
      if (jsonOut) process.stdout.write(JSON.stringify(hist, null, 2) + '\n');
      else process.stdout.write(`Amendments: ${hist.entries.length} (valid=${hist.valid})\n`);
      return hist.valid ? EXIT_PASS : EXIT_VIOLATION;
    }
    const res = amendContract({
      contractPath,
      cwd: workCwd,
      authorizedBy,
      reason,
      addAllowedPaths,
      addReadOnlyPaths,
      addForbiddenPaths,
      updateStartingSha
    });
    if (res.exitCode === 0 && res.entry) {
      try {
        const contractAbs = path.resolve(workCwd, contractPath);
        const parsed = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
        appendLedgerEvent(contractAbs, {
          kind: 'amend',
          task_id: parsed.task_id,
          exit_code: 0,
          summary: `Amendment #${res.amendmentCount} by ${authorizedBy}: ${reason}`,
          artifact_sha256: res.entry.entry_sha256
        });
      } catch {
        // ignore ledger error
      }
    }
    if (jsonOut) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    } else if (res.exitCode === 0) {
      process.stdout.write(
        `Amended ${contractPath} (amendment #${res.amendmentCount}, sha256=${res.contractSha256?.slice(0, 16)}…)\n`
      );
    } else {
      process.stderr.write(`diffpact amend failed (exit ${res.exitCode}): ${res.error}\n`);
    }
    return res.exitCode;
  }

  if (cmd === 'doctor') {
    if (subArgs.length > 0) {
      return failUnknownFlag('doctor', subArgs[0]!, jsonOut);
    }
    const doc = runDoctor({ cwd: workCwd });
    if (jsonOut) {
      process.stdout.write(JSON.stringify(doc, null, 2) + '\n');
    } else {
      process.stdout.write(
        `diffpact doctor: node=${doc.nodeVersion} git=${doc.gitAvailable} repo=${doc.insideGitRepo} exclude=${doc.diffpactExcludedInGit ?? false}\n`
      );
      for (const h of doc.harnesses) {
        process.stdout.write(
          `  [${h.installed ? 'FOUND' : '  -  '}] ${h.id.padEnd(14)} ${h.resolvedPath ?? h.binary}${h.version ? ` (${h.version})` : ''}\n`
        );
      }
      if (doc.warnings.length > 0) {
        process.stdout.write('Warnings:\n');
        for (const w of doc.warnings) {
          process.stdout.write(`  ! ${w}\n`);
        }
      }
    }
    return doc.ok ? EXIT_PASS : EXIT_INCOMPLETE;
  }

  if (cmd === 'install-hooks') {
    let target: 'claude-code' | 'codex' | 'gemini' | 'agy' | undefined;
    let excludeInGitInfo = false;
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--exclude') {
        excludeInGitInfo = true;
      } else if (a === '--harness') {
        if (!subArgs[i + 1]) return failCliArg('install-hooks', 'Option "--harness" requires a value', jsonOut);
        target = subArgs[++i]! as 'claude-code' | 'codex' | 'gemini' | 'agy';
      } else if (a.startsWith('-')) {
        return failUnknownFlag('install-hooks', a, jsonOut);
      } else if (!target) {
        target = a as 'claude-code' | 'codex' | 'gemini' | 'agy';
      } else {
        return failCliArg('install-hooks', `Unexpected extra argument "${a}"`, jsonOut);
      }
    }
    if (!target || !['claude-code', 'codex', 'gemini', 'agy'].includes(target)) {
      process.stderr.write('Usage: diffpact install-hooks <claude-code|codex|gemini|agy> [--exclude]\n');
      return EXIT_INCOMPLETE;
    }
    const r = installHarnessHooks({ target, cwd: workCwd, contractPath, excludeInGitInfo });
    if (jsonOut) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    else process.stdout.write(`${r.created ? 'Created' : 'Merged'} hooks in ${r.configPath}\n`);
    return EXIT_PASS;
  }

  if (cmd === 'report') {
    let format: 'markdown' | 'json' | 'sarif' = jsonOut ? 'json' : 'markdown';
    for (let i = 0; i < subArgs.length; i++) {
      const a = subArgs[i]!;
      if (a === '--format') {
        if (!subArgs[i + 1]) return failCliArg('report', 'Option "--format" requires a value', jsonOut);
        const f = subArgs[++i]!;
        if (f !== 'markdown' && f !== 'json' && f !== 'sarif') {
          return failCliArg('report', `Invalid --format "${f}". Expected markdown|json|sarif.`, jsonOut);
        }
        format = f;
      } else {
        return failUnknownFlag('report', a, jsonOut);
      }
    }
    const r = generateTaskReport({ contractPath, cwd: workCwd, format });
    if (r.error) {
      process.stderr.write(`diffpact report error: ${r.error}\n`);
      return r.exitCode;
    }
    process.stdout.write(r.output);
    return EXIT_PASS;
  }

  process.stderr.write(`Unknown command "${cmd}"\n`);
  return EXIT_INCOMPLETE;
}
