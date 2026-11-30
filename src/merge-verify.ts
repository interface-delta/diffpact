import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { evaluatePathBoundary, normalizeRepoRelativePath } from './boundaries.ts';
import { canonicalSha256, sha256Hex } from './canonical-json.ts';
import {
  collectRepoChanges,
  commitExists,
  ensureGitInfoExclude,
  isAncestor,
  resolveCurrentBranch,
  resolveHeadSha,
  resolveRepoRoot,
  runGitText
} from './git.ts';
import { validateContract } from './schema.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_STALE,
  EXIT_VIOLATION,
  type CheckRunResult,
  type ExitCode,
  type InterfaceDeltaLockfilePin,
  type MergeVerificationReceiptV01,
  type RequiredCheck,
  type TaskContractV01,
  type VersionAssertion,
  type ViolationItem
} from './types.ts';
import { classifyCheckProcessOutcome, parseSkippedTestCount } from './verify.ts';

export interface MergeVerifyOptions {
  fromPaths: string[];
  cwd?: string;
  baseSha?: string;
  allowIntegrationPaths?: string[];
  integrationReason?: string;
  allowUntracked?: boolean;
  writeReceipt?: boolean;
  receiptPath?: string;
  shellPath?: string;
  heartbeatSec?: number;
  onHeartbeat?: (message: string) => void;
}

export interface MergeVerifyResult {
  exitCode: ExitCode;
  receipt?: MergeVerificationReceiptV01;
  receiptPath?: string;
  error?: string;
}

interface LoadedSourceContract {
  resolvedPath: string;
  contract: TaskContractV01;
  contractSha256: string;
}

export function resolveSourceContractPath(inputPath: string, cwd: string): string {
  const abs = path.resolve(cwd, inputPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Contract or archive path not found: "${inputPath}"`);
  }
  const st = fs.statSync(abs);
  if (st.isFile()) return abs;
  if (st.isDirectory()) {
    const direct = path.join(abs, 'contract.json');
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
    const nested = path.join(abs, '.diffpact', 'contract.json');
    if (fs.existsSync(nested) && fs.statSync(nested).isFile()) return nested;
  }
  throw new Error(`No contract.json found inside "${inputPath}"`);
}

function dedupeChecks(
  sources: Array<{ taskId: string; checks: RequiredCheck[] }>
): RequiredCheck[] {
  const byCmdKey = new Map<string, RequiredCheck>();
  const usedIds = new Set<string>();
  const out: RequiredCheck[] = [];

  for (const src of sources) {
    for (const chk of src.checks) {
      const cmdKey = `${chk.cwd ?? '.'}\0${chk.command.trim()}`;
      const existing = byCmdKey.get(cmdKey);
      if (existing) {
        if (chk.timeout_sec && (!existing.timeout_sec || chk.timeout_sec > existing.timeout_sec)) {
          existing.timeout_sec = chk.timeout_sec;
        }
        if (chk.forbid_skipped !== false) {
          existing.forbid_skipped = true;
        }
        continue;
      }

      let id = chk.id;
      if (usedIds.has(id)) {
        id = `${src.taskId}:${chk.id}`;
      }
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${src.taskId}:${chk.id}-${suffix++}`;
      }
      usedIds.add(id);

      const merged: RequiredCheck = {
        ...chk,
        id
      };
      byCmdKey.set(cmdKey, merged);
      out.push(merged);
    }
  }

  return out;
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

function evaluateMergedVersionAssertions(repoRoot: string, assertions: VersionAssertion[]): ViolationItem[] {
  const violations: ViolationItem[] = [];
  const seen = new Set<string>();
  for (const assertion of assertions) {
    const key = `${assertion.path}\0${assertion.kind}\0${assertion.key}\0${assertion.expected}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const safeRel = normalizeRepoRelativePath(assertion.path, repoRoot);
    if (!safeRel.ok) {
      violations.push({ code: 'PATH_ESCAPE', path: assertion.path, message: safeRel.reason });
      continue;
    }
    const targetPath = path.join(repoRoot, safeRel.relPath);
    if (!fs.existsSync(targetPath)) {
      violations.push({
        code: 'PINNED_VERSION_FILE_MISSING',
        path: assertion.path,
        message: `File "${assertion.path}" required by merged version_assertions is missing`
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
        const val = resolveJsonPointer(JSON.parse(buf.toString('utf8')), assertion.key);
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

function resolveCommonBaseSha(repoRoot: string, contracts: TaskContractV01[], explicitBase?: string): string {
  if (explicitBase) {
    return runGitText(repoRoot, ['rev-parse', '--verify', `${explicitBase}^{commit}`]).trim();
  }
  const uniqueStarts = [...new Set(contracts.map((c) => c.starting_sha))];
  if (uniqueStarts.length === 1) return uniqueStarts[0]!;
  try {
    return runGitText(repoRoot, ['merge-base', '--octopus', ...uniqueStarts]).trim();
  } catch {
    return uniqueStarts[0]!;
  }
}

function evaluatePathAcrossMergedContracts(
  relPath: string,
  repoRoot: string,
  contracts: TaskContractV01[],
  integrationPolicy?: Pick<TaskContractV01, 'allowed_paths' | 'forbidden_paths'> | null
): ViolationItem | null {
  const failures: ViolationItem[] = [];
  for (const contract of contracts) {
    const v = evaluatePathBoundary(relPath, repoRoot, contract);
    if (v === null) {
      // Explicitly authorized by at least one participating contract in the merge
      return null;
    }
    failures.push(v);
  }
  if (integrationPolicy) {
    const vi = evaluatePathBoundary(relPath, repoRoot, integrationPolicy);
    if (vi === null) {
      // Explicitly authorized as orchestrator post-merge integration glue (and not globally forbidden)
      return null;
    }
    failures.push(vi);
  }
  // Unauthorized by EVERY participating contract (and integration scope): prefer strongest violation
  const priority = ['GIT_METADATA_FORBIDDEN', 'PATH_ESCAPE', 'FORBIDDEN_PATH', 'READ_ONLY_PATH'];
  for (const code of priority) {
    const hit = failures.find((f) => f.code === code);
    if (hit) return hit;
  }
  return (
    failures[0] ?? {
      code: 'OUTSIDE_ALLOWED_PATHS',
      path: relPath,
      message: `Path "${relPath}" is not authorized by any merged contract`
    }
  );
}

function executeCheck(
  chk: RequiredCheck,
  checkCwd: string,
  shellPath: string,
  heartbeatSec: number,
  onHeartbeat?: (message: string) => void
): Promise<{ result: CheckRunResult; outcome: ReturnType<typeof classifyCheckProcessOutcome> }> {
  if (heartbeatSec <= 0 && !onHeartbeat) {
    const startMs = Date.now();
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const proc = spawnSync(shellPath, ['-c', chk.command], {
      cwd: checkCwd,
      env: childEnv,
      timeout: (chk.timeout_sec ?? 300) * 1000,
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'buffer'
    });
    const stdoutBuf = proc.stdout ?? Buffer.alloc(0);
    const stderrBuf = proc.stderr ?? Buffer.alloc(0);
    const outcome = classifyCheckProcessOutcome({
      error: proc.error ?? null,
      status: proc.status,
      signal: proc.signal
    });
    return Promise.resolve({
      outcome,
      result: {
        id: chk.id,
        command: chk.command,
        exit_code: outcome.exitCode,
        skipped_count: parseSkippedTestCount(stdoutBuf.toString('utf8') + '\n' + stderrBuf.toString('utf8')),
        duration_ms: Date.now() - startMs,
        stdout_sha256: sha256Hex(stdoutBuf),
        stderr_sha256: sha256Hex(stderrBuf),
        ...(outcome.timedOut ? { timed_out: true } : {}),
        ...(outcome.spawnErrorCode ? { spawn_error_code: outcome.spawnErrorCode } : {}),
        ...(outcome.spawnErrorMessage ? { spawn_error_message: outcome.spawnErrorMessage } : {})
      }
    });
  }

  return new Promise((resolve) => {
    const startMs = Date.now();
    const timeoutSec = chk.timeout_sec ?? 300;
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
    child.stdout?.on('data', (c: Buffer) => stdoutChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr?.on('data', (c: Buffer) => stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutSec * 1000);
    timeoutTimer.unref?.();

    const hbTimer =
      heartbeatSec > 0
        ? setInterval(() => {
            const elapsedSec = Math.max(1, Math.round((Date.now() - startMs) / 1000));
            const msg = `[diffpact merge-verify] running check "${chk.id}" (pid=${child.pid ?? 'unknown'}, elapsed ${elapsedSec}s / timeout ${timeoutSec}s)...`;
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
      const stdoutBuf = Buffer.concat(stdoutChunks);
      const stderrBuf = Buffer.concat(stderrChunks);
      const outcome = classifyCheckProcessOutcome({ error: spawnErr, status, signal, timedOut });
      resolve({
        outcome,
        result: {
          id: chk.id,
          command: chk.command,
          exit_code: outcome.exitCode,
          skipped_count: parseSkippedTestCount(stdoutBuf.toString('utf8') + '\n' + stderrBuf.toString('utf8')),
          duration_ms: Date.now() - startMs,
          stdout_sha256: sha256Hex(stdoutBuf),
          stderr_sha256: sha256Hex(stderrBuf),
          ...(outcome.timedOut ? { timed_out: true } : {}),
          ...(outcome.spawnErrorCode ? { spawn_error_code: outcome.spawnErrorCode } : {}),
          ...(outcome.spawnErrorMessage ? { spawn_error_message: outcome.spawnErrorMessage } : {})
        }
      });
    };

    child.on('error', (err) => {
      spawnErr = err;
      finish(null, null);
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/**
 * Post-merge verification gate across two or more merged task contracts (or archived
 * `.diffpact/archive/...` bundles). Verifies that:
 * 1. The merged working tree is clean and every changed file since `base_sha` is authorized
 *    by at least one participating contract (catching unauthorized conflict-resolution edits).
 * 2. The deduplicated UNION of all contracts' `required_checks`, `version_assertions`, and
 *    `interfacedelta_lockfile` pins passes on the joined tree (with No Silent Zero enforcement).
 * 3. A canonical SHA-256 signed `merge-receipt.json` is written durably under `.diffpact/merges/`.
 */
export async function runMergeVerify(options: MergeVerifyOptions): Promise<MergeVerifyResult> {
  const cwd = options.cwd ?? process.cwd();
  if (!options.fromPaths || options.fromPaths.length === 0) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: 'diffpact merge-verify requires at least one --from <contract-or-archive-dir> path'
    };
  }

  const loaded: LoadedSourceContract[] = [];
  for (const rawPath of options.fromPaths) {
    try {
      const resolvedPath = resolveSourceContractPath(rawPath, cwd);
      const contract = validateContract(JSON.parse(fs.readFileSync(resolvedPath, 'utf8')));
      const contractSha256 = canonicalSha256('diffpact/contract/v0.1', contract);
      loaded.push({ resolvedPath, contract, contractSha256 });
    } catch (err) {
      return {
        exitCode: EXIT_INCOMPLETE,
        error: `Failed to load source contract "${rawPath}": ${(err as Error).message}`
      };
    }
  }

  let repoRoot: string;
  let headSha: string;
  let branch: string;
  try {
    repoRoot = resolveRepoRoot(cwd);
    headSha = resolveHeadSha(repoRoot);
    branch = resolveCurrentBranch(repoRoot);
  } catch (err) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Git repository unavailable at "${cwd}": ${(err as Error).message}`
    };
  }

  const contracts = loaded.map((l) => l.contract);
  let baseSha: string;
  try {
    baseSha = resolveCommonBaseSha(repoRoot, contracts, options.baseSha);
  } catch (err) {
    return {
      exitCode: EXIT_STALE,
      error: `Failed to resolve merge base SHA: ${(err as Error).message}`
    };
  }

  const violations: ViolationItem[] = [];
  let staleDetected = false;
  let incompleteDetected = false;

  if (!commitExists(repoRoot, baseSha)) {
    staleDetected = true;
    violations.push({
      code: 'BASE_SHA_MISSING',
      message: `Merge base SHA ${baseSha} does not exist in Git object store`
    });
  } else if (!isAncestor(repoRoot, baseSha, headSha)) {
    staleDetected = true;
    violations.push({
      code: 'BASE_SHA_NOT_ANCESTOR',
      message: `Merge base SHA ${baseSha} is not an ancestor of merged HEAD ${headSha}`
    });
  }

  const snap = commitExists(repoRoot, baseSha)
    ? collectRepoChanges(repoRoot, baseSha, headSha)
    : { changedFiles: [], untrackedFiles: [], workingTreeClean: false, trackedTreeClean: false, rawDiffSha256: sha256Hex('') };

  const allowUntracked = Boolean(options.allowUntracked);
  const ignoredUntrackedFiles = allowUntracked ? [...snap.untrackedFiles] : [];

  if (allowUntracked) {
    if (!snap.trackedTreeClean) {
      violations.push({
        code: 'DIRTY_WORKING_TREE',
        message: 'Merged working tree has uncommitted changes to tracked files (not ignored by --allow-untracked)'
      });
    }
  } else if (!snap.workingTreeClean) {
    const onlyUntracked = snap.trackedTreeClean && snap.untrackedFiles.length > 0;
    violations.push({
      code: 'DIRTY_WORKING_TREE',
      message: onlyUntracked
        ? `Merged working tree has ${snap.untrackedFiles.length} untracked file(s) outside .diffpact/: ${snap.untrackedFiles.slice(0, 5).join(', ')}${snap.untrackedFiles.length > 5 ? ', …' : ''}`
        : 'Merged working tree has uncommitted or untracked changes outside .diffpact/'
    });
  }

  const allowedUnion = [...new Set(contracts.flatMap((c) => c.allowed_paths))].sort();
  const forbiddenIntersection =
    contracts.length > 0
      ? [...new Set(contracts[0]!.forbidden_paths)].filter((p) =>
          contracts.every((c) => c.forbidden_paths.includes(p))
        ).sort()
      : [];

  const safeIntegrationGlobs: string[] = [];
  for (const rawGlob of options.allowIntegrationPaths ?? []) {
    const norm = rawGlob.trim().normalize('NFC').replace(/\\/g, '/');
    if (!norm || norm.startsWith('/') || norm.split('/').includes('..') || norm.includes('\0')) {
      return {
        exitCode: EXIT_INCOMPLETE,
        error: `Invalid --allow-integration glob "${rawGlob}": must be a clean repo-relative glob without leading "/" or ".." segments`
      };
    }
    safeIntegrationGlobs.push(norm);
  }
  const integrationPolicy =
    safeIntegrationGlobs.length > 0
      ? {
          allowed_paths: safeIntegrationGlobs,
          forbidden_paths: forbiddenIntersection
        }
      : null;

  const outOfBoundsSet = new Set<string>();
  for (const ch of snap.changedFiles) {
    if (ch.is_symlink) {
      outOfBoundsSet.add(ch.path);
      violations.push({
        code: 'SYMLINK_FORBIDDEN',
        path: ch.path,
        message: `Symlink "${ch.path}" is forbidden in merged tree`
      });
    }
    if (ch.is_submodule) {
      outOfBoundsSet.add(ch.path);
      violations.push({
        code: 'SUBMODULE_FORBIDDEN',
        path: ch.path,
        message: `Git submodule "${ch.path}" is forbidden in merged tree`
      });
    }
    const vNew = evaluatePathAcrossMergedContracts(ch.path, repoRoot, contracts, integrationPolicy);
    if (vNew) {
      outOfBoundsSet.add(ch.path);
      violations.push(vNew);
    }
    if (ch.old_path) {
      const vOld = evaluatePathAcrossMergedContracts(ch.old_path, repoRoot, contracts, integrationPolicy);
      if (vOld) {
        outOfBoundsSet.add(ch.old_path);
        violations.push(vOld);
      }
    }
  }
  if (!allowUntracked) {
    for (const ut of snap.untrackedFiles) {
      const vUt = evaluatePathAcrossMergedContracts(ut, repoRoot, contracts, integrationPolicy);
      if (vUt) {
        outOfBoundsSet.add(ut);
        violations.push(vUt);
      }
    }
  }

  // Union version assertions & lockfile pins
  const allAssertions = contracts.flatMap((c) => c.version_assertions ?? []);
  const versionViolations = evaluateMergedVersionAssertions(repoRoot, allAssertions);
  violations.push(...versionViolations);
  const versionAssertionsOk = versionViolations.length === 0;

  const lockfiles: InterfaceDeltaLockfilePin[] = contracts
    .map((c) => c.interfacedelta_lockfile)
    .filter((lf): lf is InterfaceDeltaLockfilePin => Boolean(lf));
  let lockfilesOk: boolean | null = null;
  if (lockfiles.length > 0) {
    lockfilesOk = true;
    const seenLock = new Set<string>();
    for (const lf of lockfiles) {
      const key = `${lf.path}\0${lf.sha256}`;
      if (seenLock.has(key)) continue;
      seenLock.add(key);
      const safeRel = normalizeRepoRelativePath(lf.path, repoRoot);
      if (!safeRel.ok) {
        lockfilesOk = false;
        violations.push({ code: 'PATH_ESCAPE', path: lf.path, message: safeRel.reason });
        continue;
      }
      const lfAbs = path.join(repoRoot, safeRel.relPath);
      if (!fs.existsSync(lfAbs)) {
        lockfilesOk = false;
        violations.push({ code: 'LOCKFILE_MISSING', path: lf.path, message: `Pinned lockfile "${lf.path}" is missing` });
      } else {
        const actual = sha256Hex(fs.readFileSync(lfAbs));
        if (actual !== lf.sha256) {
          lockfilesOk = false;
          violations.push({
            code: 'LOCKFILE_DRIFT',
            path: lf.path,
            message: `Pinned lockfile "${lf.path}" drifted: expected ${lf.sha256}, got ${actual}`
          });
        }
      }
    }
  }

  // Union checks across all participating contracts
  const unionRequired = dedupeChecks(
    contracts.map((c) => ({ taskId: c.task_id, checks: c.required_checks }))
  );
  const unionAdvisory = dedupeChecks(
    contracts.map((c) => ({ taskId: c.task_id, checks: c.advisory_checks ?? [] }))
  );
  const allAllowNoChecks = contracts.every((c) => c.allow_no_checks === true);

  const shellPath = options.shellPath ?? '/bin/sh';
  const heartbeatSec = options.heartbeatSec ?? 0;
  const checkResults: CheckRunResult[] = [];

  if (unionRequired.length === 0 && !allAllowNoChecks) {
    incompleteDetected = true;
    violations.push({
      code: 'NO_SILENT_ZERO_EMPTY_CHECKS',
      message: 'Merged contracts define zero required_checks'
    });
  } else {
    for (const chk of unionRequired) {
      const checkCwd = !chk.cwd || chk.cwd === '.' ? repoRoot : path.join(repoRoot, chk.cwd);
      const { result, outcome } = await executeCheck(chk, checkCwd, shellPath, heartbeatSec, options.onHeartbeat);
      checkResults.push(result);

      if (outcome.timedOut) {
        violations.push({
          code: 'REQUIRED_CHECK_TIMEOUT',
          message: `Merged required check "${chk.id}" timed out after ${chk.timeout_sec ?? 300}s (exit 124)`
        });
      } else if (outcome.spawnErrorCode) {
        violations.push({
          code: 'CHECK_SPAWN_ERROR',
          message: `Merged required check "${chk.id}" failed to spawn (${outcome.spawnErrorCode}): ${outcome.spawnErrorMessage ?? 'unknown'}`
        });
      } else if (result.exit_code !== 0) {
        violations.push({
          code: 'REQUIRED_CHECK_FAILED',
          message: `Merged required check "${chk.id}" exited with code ${result.exit_code}`
        });
      } else if (chk.forbid_skipped !== false && result.skipped_count > 0) {
        incompleteDetected = true;
        violations.push({
          code: 'NO_SILENT_ZERO_SKIPPED_TESTS',
          message: `Merged required check "${chk.id}" exited 0 but skipped ${result.skipped_count} test(s)`
        });
      }
    }
  }

  const advisoryResults: CheckRunResult[] = [];
  for (const adv of unionAdvisory) {
    const checkCwd = !adv.cwd || adv.cwd === '.' ? repoRoot : path.join(repoRoot, adv.cwd);
    const { result } = await executeCheck(adv, checkCwd, shellPath, heartbeatSec, options.onHeartbeat);
    advisoryResults.push(result);
  }

  const hardViolations = violations.filter(
    (v) =>
      ![
        'BASE_SHA_MISSING',
        'BASE_SHA_NOT_ANCESTOR',
        'NO_SILENT_ZERO_EMPTY_CHECKS',
        'NO_SILENT_ZERO_SKIPPED_TESTS'
      ].includes(v.code)
  );

  let finalExit: ExitCode = EXIT_PASS;
  let status: MergeVerificationReceiptV01['status'] = 'pass';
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
    schema_version: 'diffpact-merge-receipt-v0.1' as const,
    verified_at: new Date().toISOString(),
    base_sha: baseSha,
    merged_sha: headSha,
    raw_diff_sha256: snap.rawDiffSha256,
    branch,
    repo_root: repoRoot,
    working_tree_clean: snap.workingTreeClean,
    status,
    exit_code: finalExit,
    source_contracts: loaded.map((l) => ({
      path: l.resolvedPath,
      task_id: l.contract.task_id,
      contract_sha256: l.contractSha256,
      starting_sha: l.contract.starting_sha
    })),
    merged_policy: {
      allowed_paths: allowedUnion,
      global_forbidden_paths: forbiddenIntersection,
      ...(safeIntegrationGlobs.length > 0 ? { integration_allowed_paths: [...new Set(safeIntegrationGlobs)].sort() } : {}),
      ...(options.integrationReason ? { integration_reason: options.integrationReason } : {}),
      ...(allowUntracked ? { allow_untracked: true } : {}),
      required_checks_count: unionRequired.length,
      advisory_checks_count: unionAdvisory.length
    },
    diff_summary: {
      changed_files: snap.changedFiles,
      untracked_files: allowUntracked ? [] : snap.untrackedFiles,
      ...(ignoredUntrackedFiles.length > 0 ? { ignored_untracked_files: ignoredUntrackedFiles } : {}),
      out_of_bounds_files: [...outOfBoundsSet].sort()
    },
    version_assertions_ok: versionAssertionsOk,
    lockfiles_ok: lockfilesOk,
    checks: checkResults,
    ...(advisoryResults.length > 0 ? { advisory_checks: advisoryResults } : {}),
    violations
  };

  const mergeReceiptSha256 = canonicalSha256('diffpact/merge-receipt/v0.1', receiptBody);
  const receipt: MergeVerificationReceiptV01 = {
    merge_receipt_sha256: mergeReceiptSha256,
    ...receiptBody
  };

  let writtenPath: string | undefined;
  if (options.writeReceipt !== false) {
    const stamp = receipt.verified_at.replace(/[:.]/g, '-');
    writtenPath = options.receiptPath
      ? path.resolve(cwd, options.receiptPath)
      : path.join(repoRoot, '.diffpact', 'merges', `${stamp}-${headSha.slice(0, 8)}.json`);
    fs.mkdirSync(path.dirname(writtenPath), { recursive: true });
    fs.writeFileSync(writtenPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    try {
      ensureGitInfoExclude(repoRoot, '.diffpact/');
    } catch {
      // ignore
    }
  }

  return {
    exitCode: finalExit,
    receipt,
    ...(writtenPath ? { receiptPath: writtenPath } : {})
  };
}
