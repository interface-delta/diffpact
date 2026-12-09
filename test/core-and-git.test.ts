import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  canonicalJson,
  sha256Hex,
  validateContract,
  evaluatePathBoundary,
  parseSkippedTestCount,
  runVerify,
  runReview,
  checkStatus,
  createDelegatedSubcontract,
  resolveWritableTmpDir,
  EXIT_PASS,
  EXIT_VIOLATION,
  EXIT_INCOMPLETE,
  EXIT_STALE
} from '../src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, '../bin/diffpact.mjs');

function createTempGitRepo(prefix = 'diffpact-core-'): {
  dir: string;
  startingSha: string;
  cleanup: () => void;
} {
  const baseTmp = resolveWritableTmpDir();
  const dir = fs.mkdtempSync(path.join(baseTmp, prefix));
  execFileSync('git', ['init', '-b', 'feat/test-slice'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test Runner'], { cwd: dir });

  fs.mkdirSync(path.join(dir, 'src/allowed'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src/common'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });

  fs.writeFileSync(
    path.join(dir, 'src/allowed/version.ts'),
    `export const CONTRACT_VERSION = 'v1';\n`
  );
  fs.writeFileSync(path.join(dir, 'src/common/util.ts'), `export const x = 1;\n`);
  fs.writeFileSync(path.join(dir, 'migrations/0001_init.sql'), `-- frozen\n`);
  fs.writeFileSync(
    path.join(dir, 'interfacedelta.lock.json'),
    JSON.stringify({ version: 1, services: ['mcp.example.com'] }, null, 2) + '\n'
  );
  fs.writeFileSync(path.join(dir, 'package.json'), `{"name":"demo","version":"1.0.0"}\n`);

  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'Initial baseline'], { cwd: dir });
  const startingSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8'
  }).trim();

  return {
    dir,
    startingSha,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function writeBaseContract(repoDir: string, startingSha: string, overrides: Record<string, unknown> = {}): string {
  const lockBytes = fs.readFileSync(path.join(repoDir, 'interfacedelta.lock.json'));
  const contract = validateContract({
    schema_version: 'diffpact-contract-v0.1',
    task_id: 'task-core-01',
    task_type: 'coding',
    mission: 'Implement allowed feature safely',
    starting_sha: startingSha,
    worktree: {
      branch: 'feat/test-slice',
      path: fs.realpathSync(repoDir),
      require_clean_start: true,
      require_clean_end: true
    },
    allowed_paths: ['src/allowed/**'],
    read_only_paths: ['src/common/**'],
    forbidden_paths: ['migrations/**', 'package.json'],
    version_assertions: [
      {
        path: 'src/allowed/version.ts',
        kind: 'regex_exact',
        key: 'CONTRACT_VERSION',
        expected: 'v1'
      }
    ],
    interfacedelta_lockfile: {
      path: 'interfacedelta.lock.json',
      sha256: sha256Hex(lockBytes),
      must_remain_unmodified: true
    },
    budget: {
      max_budget_usd: 5.0,
      max_delegation_depth: 1
    },
    required_checks: [
      {
        id: 'unit',
        command: `node -e "console.log('Tests 3 passed (3)')"`,
        forbid_skipped: true
      }
    ],
    implementer_session: {
      agent_id: 'glm-worker',
      session_id: 'sess-glm-1',
      harness: 'codex'
    },
    review_policy: {
      required_reviews: 1,
      require_non_self_certified: true,
      require_raw_diff_inspection: true,
      canonical_integrator_agent_id: 'codex-integrator'
    },
    ...overrides
  });

  const contractPath = path.join(repoDir, '.diffpact/contract.json');
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + '\n');
  return contractPath;
}

test('Canonical JSON (RFC 8785) sorts keys deterministically and rejects invalid values', () => {
  const a = canonicalJson({ b: 1, a: [true, -0, null], c: undefined });
  const b = canonicalJson({ a: [true, 0, null], b: 1 });
  assert.equal(a, '{"a":[true,0,null],"b":1}');
  assert.equal(a, b);
  assert.throws(() => canonicalJson(Number.NaN), /Non-finite/);
  assert.throws(() => canonicalJson('\ud800'), /surrogate/);
  assert.equal(parseSkippedTestCount('\x1b[34mℹ skipped 2\x1b[39m\n'), 2);
  assert.equal(parseSkippedTestCount('TAP version 13\nok 1 - a\nok 2 - b # SKIP todo\n1..2\n'), 1);
});

test('Schema validation rejects unknown properties, path traversal globs, and non-empty research allowed_paths', () => {
  assert.throws(
    () =>
      validateContract({
        schema_version: 'diffpact-contract-v0.1',
        task_id: 't1',
        task_type: 'coding',
        mission: 'm',
        starting_sha: 'a'.repeat(40),
        worktree: {},
        allowed_paths: ['../escape/**'],
        forbidden_paths: [],
        required_checks: [],
        implementer_session: { agent_id: 'a', session_id: 's', harness: 'manual' }
      }),
    /without "\.\." segments/
  );

  assert.throws(
    () =>
      validateContract({
        schema_version: 'diffpact-contract-v0.1',
        task_id: 't2',
        task_type: 'research',
        mission: 'm',
        starting_sha: 'a'.repeat(40),
        worktree: {},
        allowed_paths: ['src/**'],
        forbidden_paths: [],
        required_checks: [],
        implementer_session: { agent_id: 'a', session_id: 's', harness: 'manual' }
      }),
    /Research task contracts must have an empty allowed_paths/
  );
});

test('Lifecycle: No Silent Zero before commit -> clean pass -> review -> stale on post-review commit', () => {
  const repo = createTempGitRepo();
  try {
    const contractPath = writeBaseContract(repo.dir, repo.startingSha);

    // 1. Before any candidate commit: returns EXIT_INCOMPLETE (2), never 0!
    const pre = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(pre.exitCode, EXIT_INCOMPLETE);
    assert.ok(pre.receipt?.violations.some((v) => v.code === 'NO_CANDIDATE_COMMIT'));

    // 2. Commit valid file inside allowed_paths
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/feature.ts'), `export const ok = true;\n`);
    execFileSync('git', ['add', 'src/allowed/feature.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Add allowed feature'], { cwd: repo.dir });

    const ver = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(ver.exitCode, EXIT_PASS);
    assert.equal(ver.receipt?.status, 'pass');

    // 3. Self-certification attempt (same agent_id or same session_id) is rejected (exit 1)
    const selfRev = runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'glm-worker', session_id: 'different-sess', harness: 'claude-code' },
      verdict: 'approve',
      summary: 'Self LGTM'
    });
    assert.equal(selfRev.exitCode, EXIT_VIOLATION);

    // 4. Summary-only review without raw diff inspection is rejected (exit 2)
    const sumRev = runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'kimi-reviewer', session_id: 'sess-kimi-9', harness: 'manual' },
      verdict: 'approve',
      summary: 'Only read author summary',
      inspectedRawDiff: false
    });
    assert.equal(sumRev.exitCode, EXIT_INCOMPLETE);

    // 5. Independent raw-diff review passes (exit 0)
    const okRev = runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'kimi-reviewer', session_id: 'sess-kimi-9', harness: 'manual' },
      verdict: 'approve',
      summary: 'Inspected raw git diff cleanly'
    });
    assert.equal(okRev.exitCode, EXIT_PASS);

    const stPass = checkStatus({
      contractPath,
      cwd: repo.dir,
      requireReview: true,
      integratorAgentId: 'codex-integrator'
    });
    assert.equal(stPass.exit_code, EXIT_PASS);

    // 6. Unauthorized integrator without role_substitution is blocked; authorized substitute passes unless self-authoring
    const stBadInt = checkStatus({
      contractPath,
      cwd: repo.dir,
      requireReview: true,
      integratorAgentId: 'claude-sub'
    });
    assert.equal(stBadInt.exit_code, EXIT_VIOLATION);

    // 7. Commit C2 after review -> status immediately turns STALE (exit 3)!
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/feature.ts'), `export const ok = false;\n`);
    execFileSync('git', ['commit', '-am', 'Sneaky post-review edit'], { cwd: repo.dir });

    const stStale = checkStatus({ contractPath, cwd: repo.dir, requireReview: true });
    assert.equal(stStale.exit_code, EXIT_STALE);
  } finally {
    repo.cleanup();
  }
});

test('Boundaries catch forbidden paths, read-only paths, symlinks, gauge drift, lockfile drift, and skipped tests', () => {
  const repo = createTempGitRepo();
  try {
    // A. Skipped test suite exiting 0 triggers EXIT_INCOMPLETE (2)
    const skipContract = writeBaseContract(repo.dir, repo.startingSha, {
      required_checks: [
        {
          id: 'db-suite',
          command: `node -e "console.log('Tests 14 skipped | 20 passed (34)')"`,
          forbid_skipped: true
        }
      ]
    });
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/a.ts'), `export const a = 1;\n`);
    execFileSync('git', ['add', 'src/allowed/a.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Add a.ts'], { cwd: repo.dir });

    const skipRes = runVerify({ contractPath: skipContract, cwd: repo.dir });
    assert.equal(skipRes.exitCode, EXIT_INCOMPLETE);
    assert.ok(skipRes.receipt?.violations.some((v) => v.code === 'NO_SILENT_ZERO_SKIPPED_TESTS'));

    // B. Pinned version constant altered inside allowed_paths -> EXIT_VIOLATION (1)
    const normContract = writeBaseContract(repo.dir, repo.startingSha);
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/version.ts'), `export const CONTRACT_VERSION = 'v2-tampered';\n`);
    execFileSync('git', ['commit', '-am', 'Alter pinned constant'], { cwd: repo.dir });
    const gaugeRes = runVerify({ contractPath: normContract, cwd: repo.dir });
    assert.equal(gaugeRes.exitCode, EXIT_VIOLATION);
    assert.ok(gaugeRes.receipt?.violations.some((v) => v.code === 'PINNED_VERSION_MISMATCH'));

    // Restore version, test symlink inside allowed_paths -> EXIT_VIOLATION (1)
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/version.ts'), `export const CONTRACT_VERSION = 'v1';\n`);
    fs.symlinkSync('/etc/hosts', path.join(repo.dir, 'src/allowed/evil-link'));
    execFileSync('git', ['add', '-A'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Add symlink'], { cwd: repo.dir });
    const symRes = runVerify({ contractPath: normContract, cwd: repo.dir });
    assert.equal(symRes.exitCode, EXIT_VIOLATION);
    assert.ok(symRes.receipt?.violations.some((v) => v.code === 'SYMLINK_FORBIDDEN'));
  } finally {
    repo.cleanup();
  }
});

test('Multi-reviewer echo-chamber guard & monotonic subcontract budget conservation', () => {
  const repo = createTempGitRepo();
  try {
    const contractPath = writeBaseContract(repo.dir, repo.startingSha, {
      review_policy: {
        required_reviews: 2,
        require_non_self_certified: true,
        require_raw_diff_inspection: true
      }
    });

    // Subcontract delegation: $3 + $2 <= $5 passes; third child $1 fails ($6 > $5); scope escape fails
    const d1 = createDelegatedSubcontract({
      parentContractPath: contractPath,
      cwd: repo.dir,
      subtaskId: 'sub-1',
      mission: 'Part 1',
      allowedPaths: ['src/allowed/sub1/**'],
      reservedBudgetUsd: 3.0,
      implementer: { agent_id: 'w1', session_id: 's1', harness: 'codex' }
    });
    assert.equal(d1.exitCode, EXIT_PASS);

    const d2 = createDelegatedSubcontract({
      parentContractPath: contractPath,
      cwd: repo.dir,
      subtaskId: 'sub-2',
      mission: 'Part 2',
      allowedPaths: ['src/allowed/sub2/**'],
      reservedBudgetUsd: 2.0,
      implementer: { agent_id: 'w2', session_id: 's2', harness: 'claude-code' }
    });
    assert.equal(d2.exitCode, EXIT_PASS);

    const dBudgetFail = createDelegatedSubcontract({
      parentContractPath: contractPath,
      cwd: repo.dir,
      subtaskId: 'sub-3',
      mission: 'Over budget',
      allowedPaths: ['src/allowed/sub3/**'],
      reservedBudgetUsd: 0.5,
      implementer: { agent_id: 'w3', session_id: 's3', harness: 'agy' }
    });
    assert.equal(dBudgetFail.exitCode, EXIT_VIOLATION);

    const dScopeFail = createDelegatedSubcontract({
      parentContractPath: contractPath,
      cwd: repo.dir,
      subtaskId: 'sub-escape',
      mission: 'Escape scope',
      allowedPaths: ['migrations/**'],
      reservedBudgetUsd: 0,
      implementer: { agent_id: 'w4', session_id: 's4', harness: 'agy' }
    });
    assert.equal(dScopeFail.exitCode, EXIT_VIOLATION);

    // Commit clean work & verify
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/ok.ts'), `export const ok = 42;\n`);
    execFileSync('git', ['add', 'src/allowed/ok.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Clean work'], { cwd: repo.dir });
    assert.equal(runVerify({ contractPath, cwd: repo.dir }).exitCode, EXIT_PASS);

    // Two distinct reviewers citing the SAME shared summary lineage -> held as echo chamber (exit 2)
    runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'rev-1', session_id: 'r1', harness: 'claude-code' },
      verdict: 'approve',
      summary: 'Approved via digest',
      evidenceLineageId: 'shared-summary-digest-abc'
    });
    runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'rev-2', session_id: 'r2', harness: 'gemini-cli' },
      verdict: 'approve',
      summary: 'Also approved via same digest',
      evidenceLineageId: 'shared-summary-digest-abc'
    });
    const echoStatus = checkStatus({ contractPath, cwd: repo.dir, requireReview: true });
    assert.equal(echoStatus.exit_code, EXIT_INCOMPLETE);
    assert.match(echoStatus.reason, /Echo-chamber/);

    // Second reviewer inspects raw diff independently -> PASS (exit 0)
    runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'rev-2', session_id: 'r2', harness: 'gemini-cli' },
      verdict: 'approve',
      summary: 'Re-reviewed primary git diff directly',
      evidenceLineageId: 'independent-raw-diff-rev2'
    });
    const cleanStatus = checkStatus({ contractPath, cwd: repo.dir, requireReview: true });
    assert.equal(cleanStatus.exit_code, EXIT_PASS);
  } finally {
    repo.cleanup();
  }
});

test('CLI binary init + exec + status runs end-to-end as subprocess', () => {
  const repo = createTempGitRepo('diffpact-cli-');
  try {
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        '--json',
        'init',
        '--task-id',
        'cli-e2e',
        '--allow',
        'src/allowed/**',
        '--forbid',
        'migrations/**',
        '--check',
        `unit=node -e "console.log('1 passed')"`,
        '--implementer',
        'claude-w:sess-1:claude-code'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0, initProc.stderr);

    const execProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'exec',
        '--',
        '/bin/sh',
        '-c',
        `echo "export const cli = true;" > src/allowed/cli.ts && git add src/allowed/cli.ts && git commit -m "CLI worker commit"`
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(execProc.status, 0, execProc.stderr);

    const statusNoRev = spawnSync(
      process.execPath,
      [CLI_BIN, 'status', '--require-review'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(statusNoRev.status, 2);

    // Worker attempting to tamper with .diffpact/contract.json during `exec` is caught (exit 1) and contract restored
    const beforeBytes = fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8');
    const tamperProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'exec',
        '--',
        '/bin/sh',
        '-c',
        `echo '{"tampered":true}' > .diffpact/contract.json`
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(tamperProc.status, EXIT_VIOLATION);
    assert.equal(fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8'), beforeBytes);
  } finally {
    repo.cleanup();
  }
});

test('Adversarial review regressions: .git metadata guard, traversal rejection, read-only/lockfile/rename/submodule, role_substitution, and superseded reviews', () => {
  const repo = createTempGitRepo('diffpact-sec-');
  try {
    // 1. CRITICAL-01: .git/hooks & .git/config unconditionally blocked even under "**/*"
    const gitHookViolation = evaluatePathBoundary('.git/hooks/pre-commit', repo.dir, {
      allowed_paths: ['**/*'],
      forbidden_paths: []
    });
    assert.equal(gitHookViolation?.code, 'GIT_METADATA_FORBIDDEN');

    // 2. H4: validateContract blocks path traversal & .git in version_assertions / lockfile / cwd
    assert.throws(
      () =>
        writeBaseContract(repo.dir, repo.startingSha, {
          version_assertions: [
            { path: '../../etc/passwd', kind: 'sha256', key: 'file', expected: 'a'.repeat(64) }
          ]
        }),
      /repo-relative path/
    );
    assert.throws(
      () =>
        writeBaseContract(repo.dir, repo.startingSha, {
          interfacedelta_lockfile: { path: '../outside.lock', sha256: 'a'.repeat(64) }
        }),
      /repo-relative path/
    );

    // 3. read_only_paths, lockfile drift, cross-boundary git mv, untracked forbidden file, and 160000 submodule
    const contractPath = writeBaseContract(repo.dir, repo.startingSha, {
      review_policy: {
        required_reviews: 1,
        require_non_self_certified: true,
        require_distinct_harness: true,
        require_raw_diff_inspection: true,
        canonical_integrator_agent_id: 'codex-integrator'
      },
      role_substitution: {
        substitute_agent_id: 'claude-sub',
        authorized_by: 'human-founder',
        task_id: 'task-core-01',
        active: true,
        spent: false,
        reason: 'Primary integrator offline'
      }
    });

    // Mutate read_only_paths + lockfile + rename across boundary + untracked forbidden file + embedded .git submodule dir
    fs.writeFileSync(path.join(repo.dir, 'src/common/util.ts'), 'export const x = 999;\n');
    fs.writeFileSync(path.join(repo.dir, 'interfacedelta.lock.json'), '{"tampered":true}\n');
    execFileSync('git', ['mv', 'src/allowed/version.ts', 'migrations/moved_version.ts'], { cwd: repo.dir });
    fs.mkdirSync(path.join(repo.dir, 'src/allowed/submod/.git'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/submod/index.js'), 'evil();\n');
    execFileSync('git', ['add', 'src/common/util.ts', 'interfacedelta.lock.json', 'migrations/moved_version.ts'], {
      cwd: repo.dir
    });
    execFileSync('git', ['commit', '-m', 'Multi-vector violation'], { cwd: repo.dir });
    fs.writeFileSync(path.join(repo.dir, 'migrations/untracked.sql'), '-- bad\n');

    const badVerify = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(badVerify.exitCode, EXIT_VIOLATION);
    const codes = new Set(badVerify.receipt?.violations.map((v) => v.code));
    assert.ok(codes.has('READ_ONLY_PATH'));
    assert.ok(codes.has('LOCKFILE_DRIFT'));
    assert.ok(codes.has('FORBIDDEN_PATH'));
    assert.ok(codes.has('DIRTY_WORKING_TREE'));

    // Reset cleanly to startingSha, commit clean change, test distinct_harness, role_substitution, raw_diff_sha256 tamper, and M4 superseded review
    fs.rmSync(path.join(repo.dir, 'migrations/untracked.sql'), { force: true });
    fs.rmSync(path.join(repo.dir, 'src/allowed/submod'), { recursive: true, force: true });
    execFileSync('git', ['reset', '--hard', repo.startingSha], { cwd: repo.dir });

    fs.writeFileSync(path.join(repo.dir, 'src/allowed/c1.ts'), 'export const c = 1;\n');
    execFileSync('git', ['add', 'src/allowed/c1.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Commit C1'], { cwd: repo.dir });
    assert.equal(runVerify({ contractPath, cwd: repo.dir }).exitCode, EXIT_PASS);

    // Same harness ('codex') rejected when require_distinct_harness is true
    const sameHarnessRev = runReview({
      contractPath,
      cwd: repo.dir,
      reviewer: { agent_id: 'other-codex', session_id: 'sess-other', harness: 'codex' },
      verdict: 'approve',
      summary: 'Same harness'
    });
    assert.equal(sameHarnessRev.exitCode, EXIT_VIOLATION);

    // Reviewer alice approves C1 on distinct harness
    assert.equal(
      runReview({
        contractPath,
        cwd: repo.dir,
        reviewer: { agent_id: 'alice-claude', session_id: 'sess-alice', harness: 'claude-code' },
        verdict: 'approve',
        summary: 'Approved C1'
      }).exitCode,
      EXIT_PASS
    );

    // Active unspent role_substitution allows claude-sub to integrate!
    assert.equal(
      checkStatus({ contractPath, cwd: repo.dir, requireReview: true, integratorAgentId: 'claude-sub' }).exit_code,
      EXIT_PASS
    );

    // Commit C2, re-verify, and review with bob-gemini while alice-claude.json (for C1) still sits in .diffpact/reviews/ (M4)
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/c1.ts'), 'export const c = 2;\n');
    execFileSync('git', ['commit', '-am', 'Commit C2'], { cwd: repo.dir });
    assert.equal(runVerify({ contractPath, cwd: repo.dir }).exitCode, EXIT_PASS);

    // Before bob reviews C2, alice's C1 review makes status STALE (exit 3)
    assert.equal(checkStatus({ contractPath, cwd: repo.dir, requireReview: true }).exit_code, EXIT_STALE);

    // Once bob-gemini approves C2, superseded alice.json does NOT poison bob's fresh review!
    assert.equal(
      runReview({
        contractPath,
        cwd: repo.dir,
        reviewer: { agent_id: 'bob-gemini', session_id: 'sess-bob', harness: 'gemini-cli' },
        verdict: 'approve',
        summary: 'Approved C2'
      }).exitCode,
      EXIT_PASS
    );
    assert.equal(checkStatus({ contractPath, cwd: repo.dir, requireReview: true }).exit_code, EXIT_PASS);
  } finally {
    repo.cleanup();
  }
});
