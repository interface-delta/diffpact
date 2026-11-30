import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalSha256, sha256Hex } from './canonical-json.ts';
import { evaluatePathBoundary, normalizeRepoRelativePath } from './boundaries.ts';
import {
  collectRepoChanges,
  commitExists,
  isAncestor,
  resolveCurrentBranch,
  resolveHeadSha,
  resolveRepoRoot
} from './git.ts';
import { validateContract } from './schema.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_STALE,
  EXIT_VIOLATION,
  type CheckRunResult,
  type ExitCode,
  type RequiredCheck,
  type TaskContractV01,
  type VerificationReceiptV01,
  type ViolationItem
} from './types.ts';

export interface ClassifiedCheckOutcome {
  exitCode: number;
  timedOut: boolean;
  spawnErrorCode?: string;
  spawnErrorMessage?: string;
}

/**
 * Classifies child process outcomes accurately so sandbox/spawn errors (EPERM, EACCES, ENOENT)
 * are NEVER masked as exit code 124 (timeout).
 */
export function classifyCheckProcessOutcome(input: {
  error?: Error | null;
  status: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
}): ClassifiedCheckOutcome {
  const err = input.error ?? null;
  const errCode = (err as NodeJS.ErrnoException | null)?.code;
  const isTimeout =
    input.timedOut === true ||
    errCode === 'ETIMEDOUT' ||
    (input.signal === 'SIGTERM' && Boolean(err && /ETIMEDOUT|timed?\s*out/i.test(err.message)));

  if (isTimeout) {
    return { exitCode: 124, timedOut: true };
  }
  if (err) {
    const code = typeof errCode === 'string' && errCode.length > 0 ? errCode : 'SPAWN_ERROR';
    return {
      exitCode: code === 'ENOENT' ? 127 : 126,
      timedOut: false,
      spawnErrorCode: code,
      spawnErrorMessage: err.message
    };
  }
  return { exitCode: input.status ?? 1, timedOut: false };
}

/**
 * Parses skipped test counts from common runners (Vitest, Node --test / TAP, Jest, Pytest)
 * so skipped suites cannot silently masquerade as complete verification ("No Silent Zero").
 */
export function parseSkippedTestCount(combinedOutput: string): number {
  const cleanOutput = combinedOutput.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
  let maxSkipped = 0;
  const patterns = [
    /\b(\d+)\s+skipped\b/gi,
    /[#ℹ]\s*skipped\s+(\d+)\b/gi,
    /\bskipped:\s*(\d+)\b/gi,
    /\b(\d+)\s+pending\b/gi
  ];
  for (const pat of patterns) {
    let m: RegExpExecArray | null;
    while ((m = pat.exec(cleanOutput)) !== null) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxSkipped) {
        maxSkipped = n;
      }
    }
  }
  const tapDirectiveMatches = cleanOutput.match(/^(?:ok|not ok)\s+\d+\b[^#\r\n]*#\s*SKIP\b/gim);
  if (tapDirectiveMatches && tapDirectiveMatches.length > maxSkipped) {
    maxSkipped = tapDirectiveMatches.length;
  }
  return maxSkipped;
}

function resolveJsonPointer(obj: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') return obj;
  const segments = pointer
    .replace(/^\//, '')
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = obj;
  for (const seg of segments) {
    if (cur === null || typeof cur !== 'object' || !(seg in (cur as Record<string, unknown>))) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function evaluateVersionAssertions(repoRoot: string, contract: TaskContractV01): ViolationItem[] {
  const violations: ViolationItem[] = [];
  for (const assertion of contract.version_assertions ?? []) {
    const safeRel = normalizeRepoRelativePath(assertion.path, repoRoot);
    if (!safeRel.ok) {
      violations.push({
        code: 'PATH_ESCAPE',
        path: assertion.path,
        message: safeRel.reason
      });
      continue;
    }
    const targetPath = path.join(repoRoot, safeRel.relPath);
    if (!fs.existsSync(targetPath)) {
      violations.push({
        code: 'PINNED_VERSION_FILE_MISSING',
        path: assertion.path,
        message: `File "${assertion.path}" required by version_assertions is missing`
      });
      continue;
    }
    const buf = fs.readFileSync(targetPath);
    if (assertion.kind === 'sha256') {
      const actual = sha256Hex(buf);
      if (actual !== assertion.expected) {
        violations.push({
          code: 'PINNED_VERSION_MISMATCH',
          path: assertion.path,
          message: `SHA-256 mismatch on "${assertion.path}": expected ${assertion.expected}, got ${actual}`
        });
      }
    } else if (assertion.kind === 'json_pointer') {
      try {
        const parsed = JSON.parse(buf.toString('utf8'));
        const val = resolveJsonPointer(parsed, assertion.key);
        if (String(val) !== assertion.expected) {
          violations.push({
            code: 'PINNED_VERSION_MISMATCH',
            path: assertion.path,
            message: `JSON pointer "${assertion.key}" in "${assertion.path}": expected "${assertion.expected}", got "${String(val)}"`
          });
        }
      } catch (err) {
        violations.push({
          code: 'PINNED_VERSION_INVALID_JSON',
          path: assertion.path,
          message: `Invalid JSON in "${assertion.path}": ${(err as Error).message}`
        });
      }
    } else if (assertion.kind === 'regex_exact') {
      const text = buf.toString('utf8');
      const escapedKey = assertion.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`${escapedKey}\\s*[:=]\\s*['"\`]?([^'"\`\\s;,]+)['"\`]?`);
      const m = text.match(re);
      if (!m || m[1] !== assertion.expected) {
        violations.push({
          code: 'PINNED_VERSION_MISMATCH',
          path: assertion.path,
          message: `Constant "${assertion.key}" in "${assertion.path}": expected "${assertion.expected}", got "${m?.[1] ?? '<missing>'}"`
        });
      }
    }
  }
  return violations;
}

function evaluateSubcontracts(
  contractDir: string,
  parentContract: TaskContractV01,
  parentSha256: string,
  repoRoot: string
): { count: number; violations: ViolationItem[] } {
  const subDir = path.join(contractDir, 'subcontracts');
  if (!fs.existsSync(subDir)) return { count: 0, violations: [] };

  const files = fs
    .readdirSync(subDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const violations: ViolationItem[] = [];
  let totalReserved = 0;
  const maxDepth = parentContract.budget?.max_delegation_depth ?? 1;

  for (const file of files) {
    const full = path.join(subDir, file);
    let sub: TaskContractV01;
    try {
      sub = validateContract(JSON.parse(fs.readFileSync(full, 'utf8')));
    } catch (err) {
      violations.push({
        code: 'INVALID_SUBCONTRACT',
        path: full,
        message: `Subcontract "${file}" invalid: ${(err as Error).message}`
      });
      continue;
    }

    if (sub.budget?.parent_contract_sha256 && sub.budget.parent_contract_sha256 !== parentSha256) {
      violations.push({
        code: 'STALE_SUBCONTRACT_PARENT_HASH',
        path: full,
        message: `Subcontract "${file}" parent_contract_sha256 does not match active parent contract`
      });
    }

    const depth = sub.budget?.delegation_depth ?? 1;
    if (depth > maxDepth) {
      violations.push({
        code: 'DELEGATION_DEPTH_EXCEEDED',
        path: full,
        message: `Subcontract "${file}" depth ${depth} exceeds max_delegation_depth ${maxDepth}`
      });
    }

    // Check literal sample probe of child allowed_paths against parent forbidden/read_only/allowed
    for (const childGlob of sub.allowed_paths) {
      const samplePath = childGlob.replace(/\*\*/g, 'sample_dir').replace(/\*/g, 'sample_item').replace(/\?/g, 'x');
      const v = evaluatePathBoundary(samplePath, repoRoot, parentContract);
      if (v) {
        violations.push({
          code: 'CHILD_SCOPE_ENLARGEMENT',
          path: childGlob,
          message: `Subcontract "${file}" glob "${childGlob}" escapes parent boundaries (${v.code})`
        });
      }
    }

    totalReserved += sub.budget?.reserved_budget_usd ?? sub.budget?.max_budget_usd ?? 0;
  }

  if (
    typeof parentContract.budget?.max_budget_usd === 'number' &&
    totalReserved > parentContract.budget.max_budget_usd + 1e-9
  ) {
    violations.push({
      code: 'SHARED_BUDGET_MULTIPLICATION',
      message: `Subcontracts reserve $${totalReserved.toFixed(2)} exceeding parent max_budget_usd $${parentContract.budget.max_budget_usd.toFixed(2)}`
    });
  }

  return { count: files.length, violations };
}

export interface VerifyOptions {
  contractPath: string;
  cwd?: string;
  writeReceipt?: boolean;
  shellPath?: string;
}

export interface VerifyAsyncOptions extends VerifyOptions {
  heartbeatSec?: number;
  onHeartbeat?: (message: string) => void;
}

function buildCheckViolation(
  chk: RequiredCheck,
  res: CheckRunResult,
  outcome: ClassifiedCheckOutcome
): ViolationItem | null {
  if (outcome.timedOut) {
    return {
      code: 'REQUIRED_CHECK_TIMEOUT',
      message: `Required check "${chk.id}" timed out after ${chk.timeout_sec ?? 300}s (exit 124)`
    };
  }
  if (outcome.spawnErrorCode) {
    return {
      code: 'CHECK_SPAWN_ERROR',
      message: `Required check "${chk.id}" failed to spawn (${outcome.spawnErrorCode}): ${outcome.spawnErrorMessage ?? 'unknown spawn error'} (not a timeout; check sandbox or shell permissions)`
    };
  }
  if (res.exit_code !== 0) {
    return {
      code: 'REQUIRED_CHECK_FAILED',
      message: `Required check "${chk.id}" exited with code ${res.exit_code}`
    };
  }
  return null;
}

function resolveCheckCwd(chk: RequiredCheck, repoRoot: string): { ok: true; cwd: string } | { ok: false; violation: ViolationItem } {
  if (!chk.cwd || chk.cwd === '.') return { ok: true, cwd: repoRoot };
  const safeCwd = normalizeRepoRelativePath(chk.cwd, repoRoot);
  if (!safeCwd.ok) {
    return {
      ok: false,
      violation: {
        code: 'PATH_ESCAPE',
        path: chk.cwd,
        message: safeCwd.reason
      }
    };
  }
  return { ok: true, cwd: path.join(repoRoot, safeCwd.relPath) };
}

function executeCheckSync(
  chk: RequiredCheck,
  checkCwd: string,
  shellPath: string
): { result: CheckRunResult; outcome: ClassifiedCheckOutcome } {
  const startMs = Date.now();
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const timeoutMs = (chk.timeout_sec ?? 300) * 1000;
  const proc = spawnSync(shellPath, ['-c', chk.command], {
    cwd: checkCwd,
    env: childEnv,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'buffer'
  });
  const durationMs = Date.now() - startMs;
  const stdoutBuf = proc.stdout ?? Buffer.alloc(0);
  const stderrBuf = proc.stderr ?? Buffer.alloc(0);
  const combinedText = stdoutBuf.toString('utf8') + '\n' + stderrBuf.toString('utf8');
  const skippedCount = parseSkippedTestCount(combinedText);
  const outcome = classifyCheckProcessOutcome({
    error: proc.error ?? null,
    status: proc.status,
    signal: proc.signal
  });

  const result: CheckRunResult = {
    id: chk.id,
    command: chk.command,
    exit_code: outcome.exitCode,
    skipped_count: skippedCount,
    duration_ms: durationMs,
    stdout_sha256: sha256Hex(stdoutBuf),
    stderr_sha256: sha256Hex(stderrBuf),
    ...(outcome.timedOut ? { timed_out: true } : {}),
    ...(outcome.spawnErrorCode ? { spawn_error_code: outcome.spawnErrorCode } : {}),
    ...(outcome.spawnErrorMessage ? { spawn_error_message: outcome.spawnErrorMessage } : {})
  };
  return { result, outcome };
}

function executeCheckAsync(
  chk: RequiredCheck,
  checkCwd: string,
  shellPath: string,
  heartbeatSec: number,
  onHeartbeat?: (message: string) => void
): Promise<{ result: CheckRunResult; outcome: ClassifiedCheckOutcome }> {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const timeoutSec = chk.timeout_sec ?? 300;
    const timeoutMs = timeoutSec * 1000;
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let spawnErr: Error | null = null;
    let timedOut = false;
    let settled = false;

    const child = spawn(shellPath, ['-c', chk.command], {
      cwd: checkCwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore kill error
      }
    }, timeoutMs);
    timeoutTimer.unref?.();

    const hbTimer =
      heartbeatSec > 0
        ? setInterval(() => {
            const elapsedSec = Math.max(1, Math.round((Date.now() - startMs) / 1000));
            const msg = `[diffpact] running check "${chk.id}" (pid=${child.pid ?? 'unknown'}, elapsed ${elapsedSec}s / timeout ${timeoutSec}s)...`;
            if (onHeartbeat) onHeartbeat(msg);
            else process.stderr.write(msg + '\n');
          }, heartbeatSec * 1000)
        : null;
    hbTimer?.unref?.();

    const finish = (status: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (hbTimer) clearInterval(hbTimer);

      const durationMs = Date.now() - startMs;
      const stdoutBuf = Buffer.concat(stdoutChunks);
      const stderrBuf = Buffer.concat(stderrChunks);
      const combinedText = stdoutBuf.toString('utf8') + '\n' + stderrBuf.toString('utf8');
      const skippedCount = parseSkippedTestCount(combinedText);
      const outcome = classifyCheckProcessOutcome({
        error: spawnErr,
        status,
        signal,
        timedOut
      });

      const result: CheckRunResult = {
        id: chk.id,
        command: chk.command,
        exit_code: outcome.exitCode,
        skipped_count: skippedCount,
        duration_ms: durationMs,
        stdout_sha256: sha256Hex(stdoutBuf),
        stderr_sha256: sha256Hex(stderrBuf),
        ...(outcome.timedOut ? { timed_out: true } : {}),
        ...(outcome.spawnErrorCode ? { spawn_error_code: outcome.spawnErrorCode } : {}),
        ...(outcome.spawnErrorMessage ? { spawn_error_message: outcome.spawnErrorMessage } : {})
      };
      resolve({ result, outcome });
    };

    child.on('error', (err) => {
      spawnErr = err;
      finish(null, null);
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

export function runVerify(options: VerifyOptions): {
  exitCode: ExitCode;
  receipt?: VerificationReceiptV01;
  error?: string;
} {
  const contractAbs = path.resolve(options.cwd ?? process.cwd(), options.contractPath);
  if (!fs.existsSync(contractAbs)) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Missing contract file at "${contractAbs}" (No Silent Zero)`
    };
  }

  let contract: TaskContractV01;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Invalid contract schema: ${(err as Error).message}`
    };
  }

  const contractSha256 = canonicalSha256('diffpact/contract/v0.1', contract);
  const workDir = options.cwd ?? path.dirname(path.dirname(contractAbs));

  let repoRoot: string;
  let headSha: string;
  let branch: string;
  try {
    repoRoot = resolveRepoRoot(workDir);
    headSha = resolveHeadSha(repoRoot);
    branch = resolveCurrentBranch(repoRoot);
  } catch (err) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Git repository unavailable at "${workDir}": ${(err as Error).message}`
    };
  }

  const violations: ViolationItem[] = [];
  let staleDetected = false;
  let incompleteDetected = false;

  // 1. Starting SHA & Ancestry checks
  if (!commitExists(repoRoot, contract.starting_sha)) {
    staleDetected = true;
    violations.push({
      code: 'STARTING_SHA_MISSING',
      message: `starting_sha ${contract.starting_sha} does not exist in Git object store`
    });
  } else if (!isAncestor(repoRoot, contract.starting_sha, headSha)) {
    staleDetected = true;
    violations.push({
      code: 'STARTING_SHA_NOT_ANCESTOR',
      message: `starting_sha ${contract.starting_sha} is not an ancestor of HEAD ${headSha}`
    });
  }

  if (contract.candidate_sha && contract.candidate_sha !== headSha) {
    staleDetected = true;
    violations.push({
      code: 'CANDIDATE_SHA_MISMATCH',
      message: `Pinned candidate_sha ${contract.candidate_sha} does not match HEAD ${headSha}`
    });
  }

  // 2. Worktree & Branch checks
  if (contract.worktree.branch && contract.worktree.branch !== branch) {
    violations.push({
      code: 'BRANCH_MISMATCH',
      message: `Expected branch "${contract.worktree.branch}", found "${branch}"`
    });
  }
  if (contract.worktree.path) {
    let expectedReal: string;
    try {
      expectedReal = fs.realpathSync(contract.worktree.path);
    } catch {
      expectedReal = path.resolve(contract.worktree.path);
    }
    if (expectedReal !== repoRoot) {
      violations.push({
        code: 'WORKTREE_PATH_MISMATCH',
        message: `Expected worktree "${expectedReal}", found "${repoRoot}"`
      });
    }
  }

  // 3. Collect repo changes & evaluate path/symlink boundaries
  const snap = commitExists(repoRoot, contract.starting_sha)
    ? collectRepoChanges(repoRoot, contract.starting_sha, headSha)
    : { changedFiles: [], untrackedFiles: [], workingTreeClean: false, rawDiffSha256: sha256Hex('') };

  if (contract.worktree.require_clean_end !== false && !snap.workingTreeClean) {
    violations.push({
      code: 'DIRTY_WORKING_TREE',
      message: 'Working tree has uncommitted or untracked changes outside .diffpact/'
    });
  }

  if (
    contract.task_type === 'coding' &&
    !contract.allow_no_commit &&
    headSha === contract.starting_sha
  ) {
    incompleteDetected = true;
    violations.push({
      code: 'NO_CANDIDATE_COMMIT',
      message: 'HEAD equals starting_sha; coding contract requires at least one candidate commit unless allow_no_commit is true'
    });
  }

  const outOfBoundsSet = new Set<string>();
  for (const ch of snap.changedFiles) {
    if (ch.is_symlink) {
      outOfBoundsSet.add(ch.path);
      violations.push({
        code: 'SYMLINK_FORBIDDEN',
        path: ch.path,
        message: `Symlink "${ch.path}" is forbidden inside bounded task worktrees`
      });
    }
    if (ch.is_submodule) {
      outOfBoundsSet.add(ch.path);
      violations.push({
        code: 'SUBMODULE_FORBIDDEN',
        path: ch.path,
        message: `Git submodule (mode 160000) "${ch.path}" is forbidden inside bounded task worktrees`
      });
    }
    const vNew = evaluatePathBoundary(ch.path, repoRoot, contract);
    if (vNew) {
      outOfBoundsSet.add(ch.path);
      violations.push(vNew);
    }
    if (ch.old_path) {
      const vOld = evaluatePathBoundary(ch.old_path, repoRoot, contract);
      if (vOld) {
        outOfBoundsSet.add(ch.old_path);
        violations.push(vOld);
      }
    }
  }
  for (const ut of snap.untrackedFiles) {
    const fullUt = path.join(repoRoot, ut);
    try {
      if (fs.lstatSync(fullUt).isSymbolicLink()) {
        outOfBoundsSet.add(ut);
        violations.push({
          code: 'SYMLINK_FORBIDDEN',
          path: ut,
          message: `Untracked symlink "${ut}" is forbidden`
        });
      }
    } catch {
      // ignore
    }
    const vUt = evaluatePathBoundary(ut, repoRoot, contract);
    if (vUt) {
      outOfBoundsSet.add(ut);
      violations.push(vUt);
    }
  }

  // 4. Version assertions & optional InterfaceDelta lockfile pin
  const versionViolations = evaluateVersionAssertions(repoRoot, contract);
  violations.push(...versionViolations);
  const versionAssertionsOk = versionViolations.length === 0;

  let lockfileOk: boolean | null = null;
  if (contract.interfacedelta_lockfile) {
    const safeLockRel = normalizeRepoRelativePath(contract.interfacedelta_lockfile.path, repoRoot);
    const lfPath = safeLockRel.ok ? path.join(repoRoot, safeLockRel.relPath) : '';
    if (!safeLockRel.ok) {
      lockfileOk = false;
      violations.push({
        code: 'PATH_ESCAPE',
        path: contract.interfacedelta_lockfile.path,
        message: safeLockRel.reason
      });
    } else if (!fs.existsSync(lfPath)) {
      lockfileOk = false;
      violations.push({
        code: 'LOCKFILE_MISSING',
        path: contract.interfacedelta_lockfile.path,
        message: `Pinned InterfaceDelta lockfile "${contract.interfacedelta_lockfile.path}" is missing`
      });
    } else {
      const actualSha = sha256Hex(fs.readFileSync(lfPath));
      lockfileOk = actualSha === contract.interfacedelta_lockfile.sha256;
      if (!lockfileOk) {
        violations.push({
          code: 'LOCKFILE_DRIFT',
          path: contract.interfacedelta_lockfile.path,
          message: `InterfaceDelta lockfile SHA-256 drifted: expected ${contract.interfacedelta_lockfile.sha256}, got ${actualSha}`
        });
      }
    }
  }

  // 5. Monotonic Subcontracts check
  const subCheck = evaluateSubcontracts(path.dirname(contractAbs), contract, contractSha256, repoRoot);
  violations.push(...subCheck.violations);

  // 6. Required checks execution + No Silent Zero enforcement
  const shellPath = options.shellPath ?? '/bin/sh';
  const checkResults: CheckRunResult[] = [];
  if (contract.required_checks.length === 0 && !contract.allow_no_checks) {
    incompleteDetected = true;
    violations.push({
      code: 'NO_SILENT_ZERO_EMPTY_CHECKS',
      message: 'required_checks is empty without allow_no_checks: true'
    });
  } else {
    for (const chk of contract.required_checks) {
      const cwdRes = resolveCheckCwd(chk, repoRoot);
      if (!cwdRes.ok) {
        violations.push(cwdRes.violation);
        continue;
      }
      const { result, outcome } = executeCheckSync(chk, cwdRes.cwd, shellPath);
      checkResults.push(result);

      const failViol = buildCheckViolation(chk, result, outcome);
      if (failViol) {
        violations.push(failViol);
      } else if (chk.forbid_skipped !== false && result.skipped_count > 0) {
        incompleteDetected = true;
        violations.push({
          code: 'NO_SILENT_ZERO_SKIPPED_TESTS',
          message: `Required check "${chk.id}" exited 0 but skipped ${result.skipped_count} test(s)`
        });
      }
    }
  }

  // 7. Optional advisory checks (recorded in receipt for reviewer visibility; never block exit 0)
  const advisoryResults: CheckRunResult[] = [];
  for (const adv of contract.advisory_checks ?? []) {
    const cwdRes = resolveCheckCwd(adv, repoRoot);
    if (!cwdRes.ok) {
      advisoryResults.push({
        id: adv.id,
        command: adv.command,
        exit_code: 126,
        skipped_count: 0,
        duration_ms: 0,
        stdout_sha256: sha256Hex(''),
        stderr_sha256: sha256Hex(cwdRes.violation.message),
        spawn_error_code: 'PATH_ESCAPE',
        spawn_error_message: cwdRes.violation.message
      });
      continue;
    }
    const { result } = executeCheckSync(adv, cwdRes.cwd, shellPath);
    advisoryResults.push(result);
  }

  // Determine canonical status & exit code:
  // Violation (1) outranks Incomplete (2), Stale (3) outranks Pass (0); if stale git ancestry, return 3 unless explicit boundary violation (1).
  const hardViolations = violations.filter(
    (v) =>
      ![
        'STARTING_SHA_MISSING',
        'STARTING_SHA_NOT_ANCESTOR',
        'CANDIDATE_SHA_MISMATCH',
        'NO_CANDIDATE_COMMIT',
        'NO_SILENT_ZERO_EMPTY_CHECKS',
        'NO_SILENT_ZERO_SKIPPED_TESTS'
      ].includes(v.code)
  );

  let finalExit: ExitCode = EXIT_PASS;
  let status: VerificationReceiptV01['status'] = 'pass';
  if (hardViolations.length > 0) {
    finalExit = EXIT_VIOLATION;
    status = 'violation';
  } else if (staleDetected) {
    finalExit = EXIT_STALE;
    status = 'stale';
  } else if (incompleteDetected) {
    finalExit = EXIT_INCOMPLETE;
    status = 'incomplete';
  }

  const receiptBody = {
    schema_version: 'diffpact-receipt-v0.1' as const,
    contract_sha256: contractSha256,
    task_id: contract.task_id,
    verified_at: new Date().toISOString(),
    starting_sha: contract.starting_sha,
    candidate_sha: headSha,
    raw_diff_sha256: snap.rawDiffSha256,
    branch,
    worktree_path: repoRoot,
    working_tree_clean: snap.workingTreeClean,
    status,
    exit_code: finalExit,
    diff_summary: {
      changed_files: snap.changedFiles,
      untracked_files: snap.untrackedFiles,
      out_of_bounds_files: [...outOfBoundsSet].sort()
    },
    version_assertions_ok: versionAssertionsOk,
    interfacedelta_lockfile_ok: lockfileOk,
    subcontracts_checked: subCheck.count,
    checks: checkResults,
    ...(advisoryResults.length > 0 ? { advisory_checks: advisoryResults } : {}),
    violations
  };

  const receiptSha256 = canonicalSha256('diffpact/receipt/v0.1', receiptBody);
  const receipt: VerificationReceiptV01 = {
    receipt_sha256: receiptSha256,
    ...receiptBody
  };

  if (options.writeReceipt !== false) {
    const outDir = path.dirname(contractAbs);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  }

  return { exitCode: finalExit, receipt };
}

/**
 * Async variant of `runVerify` that emits periodic stderr heartbeats during long-running checks.
 */
export async function runVerifyAsync(options: VerifyAsyncOptions): Promise<{
  exitCode: ExitCode;
  receipt?: VerificationReceiptV01;
  error?: string;
}> {
  const heartbeatSec = options.heartbeatSec ?? 0;
  if (heartbeatSec <= 0 && !options.onHeartbeat) {
    return runVerify(options);
  }

  const contractAbs = path.resolve(options.cwd ?? process.cwd(), options.contractPath);
  if (!fs.existsSync(contractAbs)) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Missing contract file at "${contractAbs}" (No Silent Zero)`
    };
  }

  let contract: TaskContractV01;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Invalid contract schema: ${(err as Error).message}`
    };
  }

  // Run synchronous boundary/lockfile/subcontract analysis first without executing checks,
  // then run required + advisory checks asynchronously with heartbeats.
  const baseContractNoChecks: TaskContractV01 = {
    ...contract,
    required_checks: [],
    advisory_checks: [],
    allow_no_checks: true
  };
  const tmpNoChecksPath = path.join(path.dirname(contractAbs), `.tmp-verify-${process.pid}-${Date.now()}.json`);
  let baseRes: { exitCode: ExitCode; receipt?: VerificationReceiptV01; error?: string };
  try {
    fs.writeFileSync(tmpNoChecksPath, JSON.stringify(baseContractNoChecks));
    baseRes = runVerify({
      contractPath: tmpNoChecksPath,
      cwd: options.cwd,
      writeReceipt: false
    });
  } finally {
    try {
      if (fs.existsSync(tmpNoChecksPath)) fs.unlinkSync(tmpNoChecksPath);
    } catch {
      // ignore
    }
  }

  if (!baseRes.receipt) return baseRes;

  const contractSha256 = canonicalSha256('diffpact/contract/v0.1', contract);
  const repoRoot = baseRes.receipt.worktree_path;
  const shellPath = options.shellPath ?? '/bin/sh';
  const violations: ViolationItem[] = [...baseRes.receipt.violations];
  let incompleteDetected = baseRes.receipt.status === 'incomplete';
  const staleDetected = baseRes.receipt.status === 'stale';

  const checkResults: CheckRunResult[] = [];
  if (contract.required_checks.length === 0 && !contract.allow_no_checks) {
    incompleteDetected = true;
    violations.push({
      code: 'NO_SILENT_ZERO_EMPTY_CHECKS',
      message: 'required_checks is empty without allow_no_checks: true'
    });
  } else {
    for (const chk of contract.required_checks) {
      const cwdRes = resolveCheckCwd(chk, repoRoot);
      if (!cwdRes.ok) {
        violations.push(cwdRes.violation);
        continue;
      }
      const { result, outcome } = await executeCheckAsync(
        chk,
        cwdRes.cwd,
        shellPath,
        heartbeatSec,
        options.onHeartbeat
      );
      checkResults.push(result);
      const failViol = buildCheckViolation(chk, result, outcome);
      if (failViol) {
        violations.push(failViol);
      } else if (chk.forbid_skipped !== false && result.skipped_count > 0) {
        incompleteDetected = true;
        violations.push({
          code: 'NO_SILENT_ZERO_SKIPPED_TESTS',
          message: `Required check "${chk.id}" exited 0 but skipped ${result.skipped_count} test(s)`
        });
      }
    }
  }

  const advisoryResults: CheckRunResult[] = [];
  for (const adv of contract.advisory_checks ?? []) {
    const cwdRes = resolveCheckCwd(adv, repoRoot);
    if (!cwdRes.ok) {
      advisoryResults.push({
        id: adv.id,
        command: adv.command,
        exit_code: 126,
        skipped_count: 0,
        duration_ms: 0,
        stdout_sha256: sha256Hex(''),
        stderr_sha256: sha256Hex(cwdRes.violation.message),
        spawn_error_code: 'PATH_ESCAPE',
        spawn_error_message: cwdRes.violation.message
      });
      continue;
    }
    const { result } = await executeCheckAsync(adv, cwdRes.cwd, shellPath, heartbeatSec, options.onHeartbeat);
    advisoryResults.push(result);
  }

  const hardViolations = violations.filter(
    (v) =>
      ![
        'STARTING_SHA_MISSING',
        'STARTING_SHA_NOT_ANCESTOR',
        'CANDIDATE_SHA_MISMATCH',
        'NO_CANDIDATE_COMMIT',
        'NO_SILENT_ZERO_EMPTY_CHECKS',
        'NO_SILENT_ZERO_SKIPPED_TESTS'
      ].includes(v.code)
  );

  let finalExit: ExitCode = EXIT_PASS;
  let status: VerificationReceiptV01['status'] = 'pass';
  if (hardViolations.length > 0) {
    finalExit = EXIT_VIOLATION;
    status = 'violation';
  } else if (staleDetected) {
    finalExit = EXIT_STALE;
    status = 'stale';
  } else if (incompleteDetected) {
    finalExit = EXIT_INCOMPLETE;
    status = 'incomplete';
  }

  const receiptBody = {
    schema_version: 'diffpact-receipt-v0.1' as const,
    contract_sha256: contractSha256,
    task_id: contract.task_id,
    verified_at: new Date().toISOString(),
    starting_sha: contract.starting_sha,
    candidate_sha: baseRes.receipt.candidate_sha,
    raw_diff_sha256: baseRes.receipt.raw_diff_sha256,
    branch: baseRes.receipt.branch,
    worktree_path: repoRoot,
    working_tree_clean: baseRes.receipt.working_tree_clean,
    status,
    exit_code: finalExit,
    diff_summary: baseRes.receipt.diff_summary,
    version_assertions_ok: baseRes.receipt.version_assertions_ok,
    interfacedelta_lockfile_ok: baseRes.receipt.interfacedelta_lockfile_ok,
    subcontracts_checked: baseRes.receipt.subcontracts_checked,
    checks: checkResults,
    ...(advisoryResults.length > 0 ? { advisory_checks: advisoryResults } : {}),
    violations
  };

  const receiptSha256 = canonicalSha256('diffpact/receipt/v0.1', receiptBody);
  const receipt: VerificationReceiptV01 = {
    receipt_sha256: receiptSha256,
    ...receiptBody
  };

  if (options.writeReceipt !== false) {
    const outDir = path.dirname(contractAbs);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  }

  return { exitCode: finalExit, receipt };
}
