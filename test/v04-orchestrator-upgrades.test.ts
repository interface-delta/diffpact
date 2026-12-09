import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildHarnessCommand,
  checkStatus,
  createDelegatedSubcontract,
  createManagedWorktree,
  evaluatePathBoundary,
  expandBraceGlob,
  inspectDirtyTreeDiagnostics,
  removeManagedWorktree,
  resolveWritableTmpDir,
  runDoctor,
  runMergeVerify,
  runReview,
  runVerify,
  runWrappedCodexReview,
  validateContract
} from '../src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(TEST_DIR, '..');
const CLI_BIN = path.resolve(PKG_ROOT, 'bin/diffpact.mjs');

function makeTempRepo(prefix: string): { dir: string; baseSha: string; cleanup: () => void } {
  const baseTmp = resolveWritableTmpDir();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, prefix)));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/b.mjs'), 'export const b = 1;\n');
  fs.writeFileSync(path.join(dir, 'db/schema.sql'), 'CREATE TABLE t (id INT);\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return {
    dir,
    baseSha,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('v0.4.0 #1 & #2: worktree remove archives .diffpact/ evidence durably AND merge-verify gates joined branches', async () => {
  const repo = makeTempRepo('dp-v04-merge-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'dp-v04-wt-'))
  );
  try {
    // Create two parallel worktrees with disjoint allowlists and mutual cross-forbids + shared db/** forbid
    const wtA = createManagedWorktree({ cwd: repo.dir, dir: path.join(wtParent, 'wt-a'), branch: 'feat/slice-a' });
    const wtB = createManagedWorktree({ cwd: repo.dir, dir: path.join(wtParent, 'wt-b'), branch: 'feat/slice-b' });

    const checkACmd = `${process.execPath} -e "import('./src/a.mjs').then(m => { if (m.a !== 2) process.exit(1); })"`;
    const checkBCmd = `${process.execPath} -e "import('./src/b.mjs').then(m => { if (m.b !== 3) process.exit(1); })"`;

    assert.equal(
      spawnSync(
        process.execPath,
        [
          CLI_BIN, 'init', '--task-id', 'slice-a', '--implementer', 'codex-a:sa:codex',
          '--allow', 'src/a.mjs', '--forbid', 'src/b.mjs', '--forbid', 'db/**',
          '--check', `tests=${checkACmd}`
        ],
        { cwd: wtA.worktreePath, encoding: 'utf8' }
      ).status,
      0
    );

    assert.equal(
      spawnSync(
        process.execPath,
        [
          CLI_BIN, 'init', '--task-id', 'slice-b', '--implementer', 'claude-b:sb:claude-code',
          '--allow', 'src/b.mjs', '--forbid', 'src/a.mjs', '--forbid', 'db/**',
          '--check', `tests=${checkBCmd}`
        ],
        { cwd: wtB.worktreePath, encoding: 'utf8' }
      ).status,
      0
    );

    // Each worker commits, passes verify, and gets independent review
    fs.writeFileSync(path.join(wtA.worktreePath, 'src/a.mjs'), 'export const a = 2;\n');
    execFileSync('git', ['add', 'src/a.mjs'], { cwd: wtA.worktreePath });
    execFileSync('git', ['commit', '-m', 'feat: slice a'], { cwd: wtA.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: wtA.worktreePath }).exitCode, 0);
    assert.equal(
      runReview({
        contractPath: '.diffpact/contract.json',
        cwd: wtA.worktreePath,
        reviewer: { agent_id: 'orch', session_id: 'rev-a', harness: 'agy' },
        verdict: 'approve',
        summary: 'Slice A verified',
        inspectedRawDiff: true
      }).exitCode,
      0
    );

    fs.writeFileSync(path.join(wtB.worktreePath, 'src/b.mjs'), 'export const b = 3;\n');
    execFileSync('git', ['add', 'src/b.mjs'], { cwd: wtB.worktreePath });
    execFileSync('git', ['commit', '-m', 'feat: slice b'], { cwd: wtB.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: wtB.worktreePath }).exitCode, 0);
    assert.equal(
      runReview({
        contractPath: '.diffpact/contract.json',
        cwd: wtB.worktreePath,
        reviewer: { agent_id: 'orch', session_id: 'rev-b', harness: 'agy' },
        verdict: 'approve',
        summary: 'Slice B verified',
        inspectedRawDiff: true
      }).exitCode,
      0
    );

    // Squash-merge both slices onto main
    execFileSync('git', ['merge', '--squash', 'feat/slice-a'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'squash: slice-a'], { cwd: repo.dir });
    execFileSync('git', ['merge', '--squash', 'feat/slice-b'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'squash: slice-b'], { cwd: repo.dir });

    // Remove both worktrees — evidence MUST be durably archived to <main>/.diffpact/archive/!
    const rmA = removeManagedWorktree({
      cwd: repo.dir,
      dir: wtA.worktreePath,
      requireVerified: true,
      deleteBranch: true
    });
    assert.equal(rmA.ok, true, rmA.error);
    assert.ok(rmA.archivedTo && fs.existsSync(path.join(rmA.archivedTo, 'contract.json')));
    assert.ok(fs.existsSync(path.join(rmA.archivedTo, 'receipt.json')));
    assert.ok(fs.existsSync(path.join(rmA.archivedTo, 'report.md')));
    assert.ok(fs.existsSync(path.join(rmA.archivedTo, 'report.json')));
    assert.ok(fs.existsSync(path.join(rmA.archivedTo, 'reviews', 'orch.json')));

    const rmB = removeManagedWorktree({
      cwd: repo.dir,
      dir: wtB.worktreePath,
      requireVerified: true,
      deleteBranch: true
    });
    assert.equal(rmB.ok, true, rmB.error);
    assert.ok(rmB.archivedTo && fs.existsSync(path.join(rmB.archivedTo, 'contract.json')));

    // Archiving must NOT dirty the main repository working tree!
    const mainStatus = execFileSync('git', ['status', '--short'], { cwd: repo.dir, encoding: 'utf8' }).trim();
    assert.equal(mainStatus, '');

    // Post-merge `diffpact merge-verify` across BOTH archived bundles passes & runs union of both checks!
    const mergePass = spawnSync(
      process.execPath,
      [CLI_BIN, '--json', 'merge-verify', '--from', rmA.archivedTo, '--from', rmB.archivedTo],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(mergePass.status, 0, mergePass.stderr);
    const mergePassJson = JSON.parse(mergePass.stdout);
    assert.equal(mergePassJson.status, 'pass');
    assert.equal(mergePassJson.source_contracts.length, 2);
    assert.equal(mergePassJson.checks.length, 2);
    assert.ok(mergePassJson.receipt_path && fs.existsSync(mergePassJson.receipt_path));

    // Break slice B's invariant during a bad conflict resolution -> merge-verify catches it (exit 1)!
    fs.writeFileSync(path.join(repo.dir, 'src/b.mjs'), 'export const b = 999;\n');
    execFileSync('git', ['add', 'src/b.mjs'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'bad conflict resolution'], { cwd: repo.dir });
    const mergeBrokenCheck = await runMergeVerify({
      cwd: repo.dir,
      fromPaths: [rmA.archivedTo, rmB.archivedTo]
    });
    assert.equal(mergeBrokenCheck.exitCode, 1);
    assert.ok(mergeBrokenCheck.receipt?.violations.some((v) => v.code === 'REQUIRED_CHECK_FAILED'));

    // Fix slice B, but touch globally forbidden db/schema.sql -> merge-verify catches FORBIDDEN_PATH (exit 1)!
    fs.writeFileSync(path.join(repo.dir, 'src/b.mjs'), 'export const b = 3;\n');
    fs.writeFileSync(path.join(repo.dir, 'db/schema.sql'), 'DROP TABLE t;\n');
    execFileSync('git', ['add', 'src/b.mjs', 'db/schema.sql'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'sneaky db edit during merge'], { cwd: repo.dir });
    const mergeForbidden = await runMergeVerify({
      cwd: repo.dir,
      fromPaths: [rmA.archivedTo, rmB.archivedTo]
    });
    assert.equal(mergeForbidden.exitCode, 1);
    assert.ok(mergeForbidden.receipt?.violations.some((v) => v.code === 'FORBIDDEN_PATH' && v.path === 'db/schema.sql'));
  } finally {
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: repo.dir, stdio: 'ignore' });
    } catch {
      // ignore
    }
    fs.rmSync(wtParent, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('v0.4.0 #3, #4, #8: per-command --help / help <cmd>, README version sync, and PATH install docs', () => {
  const initHelp = spawnSync(process.execPath, [CLI_BIN, 'init', '--help'], { encoding: 'utf8' });
  assert.equal(initHelp.status, 0);
  assert.match(initHelp.stdout, /Usage: diffpact .* init \[options\]/);
  assert.match(initHelp.stdout, /--advisory-check/);
  assert.doesNotMatch(initHelp.stdout, /Deterministic Exit Codes:/);

  const mvHelp = spawnSync(process.execPath, [CLI_BIN, 'help', 'merge-verify'], { encoding: 'utf8' });
  assert.equal(mvHelp.status, 0);
  assert.match(mvHelp.stdout, /Usage: diffpact .* merge-verify --from/);

  const wtHelp = spawnSync(process.execPath, [CLI_BIN, 'worktree', '-h'], { encoding: 'utf8' });
  assert.equal(wtHelp.status, 0);
  assert.match(wtHelp.stdout, /--node-modules-dir/);
  assert.match(wtHelp.stdout, /--archive-dir/);

  const revHelp = spawnSync(process.execPath, [CLI_BIN, 'review', '--help'], { encoding: 'utf8' });
  assert.equal(revHelp.status, 0);
  assert.match(revHelp.stdout, /--diff-sha/);
  assert.match(revHelp.stdout, /DIFFPACT_REVIEWER_SECRET/);

  // README version matches package.json & documents PATH installation + modern commands
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')) as { version: string };
  const readme = fs.readFileSync(path.join(PKG_ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes(`v${pkg.version}`), `README missing v${pkg.version}`);
  assert.match(readme, /npm link/);
  assert.match(readme, /diffpact doctor/);
  assert.match(readme, /diffpact worktree create/);
  assert.match(readme, /diffpact run --harness/);
  assert.match(readme, /diffpact merge-verify/);
});

test('v0.4.0 #5: --share-node-modules auto-discovers subdir apps (site/node_modules) and warns clearly when none exist', () => {
  const repo = makeTempRepo('dp-v04-subdir-nm-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'dp-v04-subdir-wt-'))
  );
  try {
    // 1. Repo with NO node_modules anywhere -> warns clearly instead of failing silently
    const emptyWtProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'worktree', 'create', path.join(wtParent, 'wt-none'), '--branch', 'feat/no-nm', '--share-node-modules'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(emptyWtProc.status, 0);
    assert.match(emptyWtProc.stderr, /No node_modules directory found/);

    // 2. Repo keeping package.json + node_modules inside site/ (not repo root!)
    fs.mkdirSync(path.join(repo.dir, 'site'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'site/package.json'), JSON.stringify({ name: 'site-app', private: true }) + '\n');
    fs.writeFileSync(path.join(repo.dir, 'site/.gitignore'), 'node_modules/\n');
    execFileSync('git', ['add', 'site/package.json', 'site/.gitignore'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'add site app'], { cwd: repo.dir });

    fs.mkdirSync(path.join(repo.dir, 'site/node_modules/mini-dep'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'site/node_modules/mini-dep/index.js'), 'module.exports = "ok";\n');

    const siteWt = createManagedWorktree({
      cwd: repo.dir,
      dir: path.join(wtParent, 'wt-site'),
      branch: 'feat/site-nm',
      shareNodeModules: true
    });
    assert.equal(siteWt.sharedNodeModules, true);
    assert.deepEqual(siteWt.sharedNodeModulesPaths, ['site/node_modules']);
    assert.equal(fs.lstatSync(path.join(siteWt.worktreePath, 'site/node_modules')).isSymbolicLink(), true);
    assert.equal(
      fs.realpathSync(path.join(siteWt.worktreePath, 'site/node_modules')),
      path.join(repo.dir, 'site/node_modules')
    );

    const diag = inspectDirtyTreeDiagnostics(siteWt.worktreePath, {
      allowed_paths: ['site/**'],
      forbidden_paths: ['db/**']
    });
    assert.equal(diag.clean, true, `Expected clean site worktree, got ${JSON.stringify(diag.dirtyEntries)}`);
  } finally {
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: repo.dir, stdio: 'ignore' });
    } catch {
      // ignore
    }
    fs.rmSync(wtParent, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('v0.4.0 #6 & #7: explicit status review visibility, diffpact diff + --diff-sha binding, and DIFFPACT_REVIEWER_SECRET HMAC isolation', () => {
  const repo = makeTempRepo('dp-v04-review-');
  try {
    assert.equal(
      spawnSync(
        process.execPath,
        [
          CLI_BIN, 'init', '--task-id', 'rev-hardening', '--implementer', 'codex-w:s1:codex',
          '--allow', 'src/**', '--forbid', 'db/**', '--allow-no-checks'
        ],
        { cwd: repo.dir, encoding: 'utf8' }
      ).status,
      0
    );

    // Worker runs inside `diffpact exec` while orchestrator holds DIFFPACT_REVIEWER_SECRET:
    // verify secret is STRIPPED from worker environment!
    const secret = 'orch-top-secret-hmac-key-2026';
    const orchEnv = { ...process.env, DIFFPACT_REVIEWER_SECRET: secret };
    const execRes = spawnSync(
      process.execPath,
      [
        CLI_BIN, 'exec', '--heartbeat-sec', '0', '--',
        '/bin/sh', '-c',
        'if [ -n "$DIFFPACT_REVIEWER_SECRET" ]; then exit 99; fi; printf "export const a = 7;\\n" > src/a.mjs && git add src/a.mjs && git commit -m "worker edit"'
      ],
      { cwd: repo.dir, env: orchEnv, encoding: 'utf8' }
    );
    assert.equal(execRes.status, 0, `Worker exec failed (or leaked secret): ${execRes.stderr}`);

    // #6: `diffpact status` (without --require-review) exits 0 BUT clearly says "review: missing"
    const stBefore = spawnSync(process.execPath, [CLI_BIN, 'status'], { cwd: repo.dir, encoding: 'utf8' });
    assert.equal(stBefore.status, 0);
    assert.match(stBefore.stdout, /review: missing/);
    const stBeforeObj = checkStatus({ contractPath: '.diffpact/contract.json', cwd: repo.dir });
    assert.equal(stBeforeObj.review_status, 'missing');
    assert.equal(stBeforeObj.required_reviews, 1);

    // #7a: CLI `diffpact review` WITHOUT --inspected-raw-diff or --diff-sha fails closed (exit 2)
    const implicitRev = spawnSync(
      process.execPath,
      [CLI_BIN, 'review', '--reviewer', 'claude-r:r1:claude-code', '--verdict', 'approve', '--summary', 'looks good'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(implicitRev.status, 2);
    assert.match(implicitRev.stderr, /--diff-sha/);

    // #7b: `diffpact diff` emits raw diff + raw_diff_sha256; wrong --diff-sha fails (exit 1)
    const diffOut = spawnSync(process.execPath, [CLI_BIN, '--json', 'diff'], { cwd: repo.dir, encoding: 'utf8' });
    assert.equal(diffOut.status, 0, diffOut.stderr);
    const diffJson = JSON.parse(diffOut.stdout) as { raw_diff_sha256: string; diff: string };
    assert.match(diffJson.diff, /export const a = 7;/);

    const wrongShaRev = spawnSync(
      process.execPath,
      [
        CLI_BIN, 'review', '--reviewer', 'claude-r:r1:claude-code', '--verdict', 'approve',
        '--diff-sha', '000000000000', '--summary', 'bad sha'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(wrongShaRev.status, 1);
    assert.match(wrongShaRev.stderr, /does not match live raw_diff_sha256/);

    // #7c: Rogue worker creates review WITHOUT DIFFPACT_REVIEWER_SECRET -> orchestrator status --require-review REJECTS IT (exit 1)!
    const forgedRev = spawnSync(
      process.execPath,
      [
        CLI_BIN, 'review', '--reviewer', 'spoof-rev:r-spoof:claude-code', '--verdict', 'approve',
        '--diff-sha', diffJson.raw_diff_sha256.slice(0, 16), '--summary', 'forged without secret'
      ],
      { cwd: repo.dir, env: { ...process.env, DIFFPACT_REVIEWER_SECRET: '' }, encoding: 'utf8' }
    );
    assert.equal(forgedRev.status, 0);

    const forgedGate = spawnSync(
      process.execPath,
      [CLI_BIN, 'status', '--require-review'],
      { cwd: repo.dir, env: orchEnv, encoding: 'utf8' }
    );
    assert.equal(forgedGate.status, 1);
    assert.match(forgedGate.stdout, /HMAC verification/);

    // Remove forged file and record real orchestrator-signed review with DIFFPACT_REVIEWER_SECRET + --diff-sha
    fs.rmSync(path.join(repo.dir, '.diffpact/reviews'), { recursive: true, force: true });
    const realRev = spawnSync(
      process.execPath,
      [
        CLI_BIN, '--json', 'review', '--reviewer', 'claude-r:r1:claude-code', '--verdict', 'approve',
        '--diff-sha', diffJson.raw_diff_sha256.slice(0, 16), '--summary', 'Real raw-diff review'
      ],
      { cwd: repo.dir, env: orchEnv, encoding: 'utf8' }
    );
    assert.equal(realRev.status, 0, realRev.stderr);
    const realRevJson = JSON.parse(realRev.stdout);
    assert.equal(realRevJson.attestation_mode, 'diff-sha-bound');
    assert.match(realRevJson.attestation_hmac_sha256, /^[0-9a-f]{64}$/);

    // Now both `status` and `status --require-review` pass cleanly with `review: approved (1/1)`!
    const stAfter = spawnSync(process.execPath, [CLI_BIN, 'status'], { cwd: repo.dir, env: orchEnv, encoding: 'utf8' });
    assert.equal(stAfter.status, 0);
    assert.match(stAfter.stdout, /review: approved \(1\/1\)/);

    const stGate = spawnSync(
      process.execPath,
      [CLI_BIN, 'status', '--require-review'],
      { cwd: repo.dir, env: orchEnv, encoding: 'utf8' }
    );
    assert.equal(stGate.status, 0);
  } finally {
    repo.cleanup();
  }
});

test('v0.4.1: merge-verify --allow-integration authorizes orchestrator glue files while blocking global forbidden_paths, and zsh identity hint fires on mangled specs', async () => {
  const repo = makeTempRepo('dp-v041-int-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'dp-v041-wt-'))
  );
  try {
    // 1. Zsh modifier mangling hint (`"codex:s-$n:codex"` -> `"codex:s-1odex"` or invalid harness)
    const mangledColon = spawnSync(
      process.execPath,
      [CLI_BIN, 'init', '--task-id', 'zsh-test', '--implementer', 'codex:s-1odex', '--allow', 'src/**', '--allow-no-checks'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(mangledColon.status, 2);
    assert.match(mangledColon.stderr, /Tip for zsh users/);
    assert.match(mangledColon.stderr, /\$\{n\}/);

    const mangledHarness = spawnSync(
      process.execPath,
      [CLI_BIN, 'init', '--task-id', 'zsh-test-2', '--implementer', 'codex:s-1:odex', '--allow', 'src/**', '--allow-no-checks'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(mangledHarness.status, 2);
    assert.match(mangledHarness.stderr, /Tip for zsh users/);

    // 2. Two parallel worktrees merged + an orchestrator integration glue commit on main (`src/glue.mjs`)
    const wtA = createManagedWorktree({ cwd: repo.dir, dir: path.join(wtParent, 'wt-a'), branch: 'feat/a' });
    const wtB = createManagedWorktree({ cwd: repo.dir, dir: path.join(wtParent, 'wt-b'), branch: 'feat/b' });

    assert.equal(
      spawnSync(
        process.execPath,
        [
          CLI_BIN, 'init', '--task-id', 'a', '--implementer', 'codex:a:codex',
          '--allow', 'src/a.mjs', '--forbid', 'db/**', '--allow-no-checks'
        ],
        { cwd: wtA.worktreePath, encoding: 'utf8' }
      ).status,
      0
    );
    assert.equal(
      spawnSync(
        process.execPath,
        [
          CLI_BIN, 'init', '--task-id', 'b', '--implementer', 'claude:b:claude-code',
          '--allow', 'src/b.mjs', '--forbid', 'db/**', '--allow-no-checks'
        ],
        { cwd: wtB.worktreePath, encoding: 'utf8' }
      ).status,
      0
    );

    fs.writeFileSync(path.join(wtA.worktreePath, 'src/a.mjs'), 'export const a = 10;\n');
    execFileSync('git', ['add', 'src/a.mjs'], { cwd: wtA.worktreePath });
    execFileSync('git', ['commit', '-m', 'a'], { cwd: wtA.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: wtA.worktreePath }).exitCode, 0);

    fs.writeFileSync(path.join(wtB.worktreePath, 'src/b.mjs'), 'export const b = 20;\n');
    execFileSync('git', ['add', 'src/b.mjs'], { cwd: wtB.worktreePath });
    execFileSync('git', ['commit', '-m', 'b'], { cwd: wtB.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: wtB.worktreePath }).exitCode, 0);

    execFileSync('git', ['merge', '--squash', 'feat/a'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'squash a'], { cwd: repo.dir });
    execFileSync('git', ['merge', '--squash', 'feat/b'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'squash b'], { cwd: repo.dir });

    // Orchestrator makes a small follow-up integration glue commit on main (`src/glue.mjs`)
    fs.writeFileSync(path.join(repo.dir, 'src/glue.mjs'), 'export const glue = true;\n');
    execFileSync('git', ['add', 'src/glue.mjs'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'chore: post-merge glue'], { cwd: repo.dir });

    // Without --allow-integration -> fails with OUTSIDE_ALLOWED_PATHS + actionable hint!
    const strictMerge = spawnSync(
      process.execPath,
      [CLI_BIN, 'merge-verify', '--from', wtA.worktreePath, '--from', wtB.worktreePath],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(strictMerge.status, 1);
    assert.match(strictMerge.stderr, /OUTSIDE_ALLOWED_PATHS/);
    assert.match(strictMerge.stderr, /--allow-integration/);

    // With --allow-integration "src/glue.mjs" --reason "..." -> PASSES & records integration policy in receipt!
    const glueMerge = spawnSync(
      process.execPath,
      [
        CLI_BIN, '--json', 'merge-verify',
        '--from', wtA.worktreePath, '--from', wtB.worktreePath,
        '--allow-integration', 'src/glue.mjs',
        '--reason', 'Post-merge route wiring'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(glueMerge.status, 0, glueMerge.stderr);
    const glueJson = JSON.parse(glueMerge.stdout);
    assert.deepEqual(glueJson.merged_policy.integration_allowed_paths, ['src/glue.mjs']);
    assert.equal(glueJson.merged_policy.integration_reason, 'Post-merge route wiring');

    // Even with --allow-integration "db/**", globally forbidden `db/schema.sql` MUST STILL BE BLOCKED!
    fs.writeFileSync(path.join(repo.dir, 'db/schema.sql'), 'DROP TABLE t;\n');
    execFileSync('git', ['add', 'db/schema.sql'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'forbidden edit'], { cwd: repo.dir });
    const forbiddenOverride = await runMergeVerify({
      cwd: repo.dir,
      fromPaths: [wtA.worktreePath, wtB.worktreePath],
      allowIntegrationPaths: ['src/glue.mjs', 'db/**']
    });
    assert.equal(forbiddenOverride.exitCode, 1);
    assert.ok(forbiddenOverride.receipt?.violations.some((v) => v.code === 'FORBIDDEN_PATH' && v.path === 'db/schema.sql'));
  } finally {
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: repo.dir, stdio: 'ignore' });
    } catch {
      // ignore
    }
    fs.rmSync(wtParent, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('v0.4.2: merge-verify --allow-untracked (--committed-only) ignores pre-existing untracked notes while still blocking dirty tracked files', () => {
  const repo = makeTempRepo('dp-v042-untracked-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'dp-v042-wt-'))
  );
  try {
    const wtA = createManagedWorktree({ cwd: repo.dir, dir: path.join(wtParent, 'wt-a'), branch: 'feat/slice-a' });
    assert.equal(
      spawnSync(
        process.execPath,
        [
          CLI_BIN, 'init', '--task-id', 'slice-a', '--implementer', 'codex:a:codex',
          '--allow', 'src/a.mjs', '--forbid', 'db/**', '--allow-no-checks'
        ],
        { cwd: wtA.worktreePath, encoding: 'utf8' }
      ).status,
      0
    );

    fs.writeFileSync(path.join(wtA.worktreePath, 'src/a.mjs'), 'export const a = 55;\n');
    execFileSync('git', ['add', 'src/a.mjs'], { cwd: wtA.worktreePath });
    execFileSync('git', ['commit', '-m', 'feat: slice a'], { cwd: wtA.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: wtA.worktreePath }).exitCode, 0);

    execFileSync('git', ['merge', '--squash', 'feat/slice-a'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'squash slice a'], { cwd: repo.dir });

    // Pre-existing untracked scratch notes sitting on main
    fs.mkdirSync(path.join(repo.dir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'notes/scratch.md'), 'local research note\n');

    // 1. Default strict `merge-verify` fails with DIRTY_WORKING_TREE + actionable --allow-untracked hint
    const strictProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'merge-verify', '--from', wtA.worktreePath],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(strictProc.status, 1);
    assert.match(strictProc.stderr, /DIRTY_WORKING_TREE/);
    assert.match(strictProc.stderr, /notes\/scratch\.md/);
    assert.match(strictProc.stderr, /--allow-untracked/);

    // 2. `merge-verify --allow-untracked` (and alias `--committed-only`) PASSES & records ignored_untracked_files!
    const allowProc = spawnSync(
      process.execPath,
      [CLI_BIN, '--json', 'merge-verify', '--from', wtA.worktreePath, '--allow-untracked'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(allowProc.status, 0, allowProc.stderr);
    const allowJson = JSON.parse(allowProc.stdout);
    assert.equal(allowJson.status, 'pass');
    assert.equal(allowJson.merged_policy.allow_untracked, true);
    assert.deepEqual(allowJson.diff_summary.ignored_untracked_files, ['notes/scratch.md']);
    assert.deepEqual(allowJson.diff_summary.untracked_files, []);

    const aliasProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'merge-verify', '--from', wtA.worktreePath, '--committed-only'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(aliasProc.status, 0, aliasProc.stderr);

    // 3. Even with `--allow-untracked`, an uncommitted edit to a TRACKED file STILL FAILS CLOSED (exit 1)!
    fs.writeFileSync(path.join(repo.dir, 'src/a.mjs'), 'export const a = 999;\n');
    const dirtyTracked = spawnSync(
      process.execPath,
      [CLI_BIN, 'merge-verify', '--from', wtA.worktreePath, '--allow-untracked'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(dirtyTracked.status, 1);
    assert.match(dirtyTracked.stderr, /DIRTY_WORKING_TREE/);
  } finally {
    try {
      execFileSync('git', ['worktree', 'prune'], { cwd: repo.dir, stdio: 'ignore' });
    } catch {
      // ignore
    }
    fs.rmSync(wtParent, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('v0.4.3: fail-closed unknown flags, required --verdict on review, global --cwd, and short-SHA resolution', () => {
  const repo = makeTempRepo('dp-v043-safety-');
  const outsideCwd = resolveWritableTmpDir();
  try {
    const shortBase = repo.baseSha.slice(0, 7);

    // 1. `init --cwd <dir> --starting-sha <7-char-short-sha>` resolves to canonical 40-char SHA from outside cwd
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--cwd',
        repo.dir,
        '--task-id',
        'v043-short-sha',
        '--starting-sha',
        shortBase,
        '--implementer',
        'codex-a:s1:codex',
        '--allow',
        'src/a.mjs',
        '--check',
        `ok=${process.execPath} -e "process.exit(0)"`
      ],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0, initProc.stderr);
    const contract = JSON.parse(fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8')) as {
      starting_sha: string;
    };
    assert.equal(contract.starting_sha, repo.baseSha);
    assert.equal(contract.starting_sha.length, 40);

    // Commit valid change in repo
    fs.writeFileSync(path.join(repo.dir, 'src/a.mjs'), 'export const a = 42;\n');
    execFileSync('git', ['add', 'src/a.mjs'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'feat: update a'], { cwd: repo.dir });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();

    // 2. `verify --cwd <dir>` runs against target repo from outside cwd!
    const verifyProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'verify', '--cwd', repo.dir],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(verifyProc.status, 0, verifyProc.stderr);
    assert.match(verifyProc.stdout, /diffpact verify: PASS \(exit 0\)/);

    // Nonexistent --cwd fails closed (exit 2)
    const badCwd = spawnSync(
      process.execPath,
      [CLI_BIN, 'verify', '--cwd', path.join(outsideCwd, 'nonexistent-dir-dp-v043')],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(badCwd.status, 2);
    assert.match(badCwd.stderr, /Directory not found for --cwd/);

    // 3. Unknown flags fail closed (exit 2) across subcommands
    for (const badArgs of [
      ['verify', '--bogus-flag'],
      ['status', '--nope'],
      ['init', '--unknown-opt', 'x'],
      ['merge-verify', '--from', repo.dir, '--wat']
    ]) {
      const p = spawnSync(process.execPath, [CLI_BIN, '--cwd', repo.dir, ...badArgs], {
        cwd: outsideCwd,
        encoding: 'utf8'
      });
      assert.equal(p.status, 2, `Expected exit 2 for ${badArgs.join(' ')}, got ${p.status}`);
      assert.match(p.stderr, /Unknown option/);
    }

    // Get live diff SHA via `--cwd`
    const diffProc = spawnSync(
      process.execPath,
      [CLI_BIN, '--json', 'diff', '--cwd', repo.dir],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(diffProc.status, 0, diffProc.stderr);
    const diffSha = (JSON.parse(diffProc.stdout) as { raw_diff_sha256: string }).raw_diff_sha256.slice(0, 16);

    // 4. HIGH-PRIORITY SAFETY FIX: `review --decision request-changes` MUST fail closed (exit 2), NEVER silently approve!
    const wrongFlagReview = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'review',
        '--cwd',
        repo.dir,
        '--reviewer',
        'claude-rev:r1:claude-code',
        '--decision',
        'request-changes',
        '--diff-sha',
        diffSha,
        '--summary',
        'Found 4 bugs'
      ],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(wrongFlagReview.status, 2);
    assert.match(wrongFlagReview.stderr, /Unknown option "--decision"/);
    assert.match(wrongFlagReview.stderr, /--verdict <approve\|reject>/);
    assert.equal(fs.existsSync(path.join(repo.dir, '.diffpact/reviews')), false);

    // Omitting --verdict MUST fail closed (exit 2), NEVER default to approve!
    const missingVerdict = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'review',
        '--cwd',
        repo.dir,
        '--reviewer',
        'claude-rev:r1:claude-code',
        '--diff-sha',
        diffSha,
        '--summary',
        'Forgot verdict flag'
      ],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(missingVerdict.status, 2);
    assert.match(missingVerdict.stderr, /Missing required --verdict/);
    assert.equal(fs.existsSync(path.join(repo.dir, '.diffpact/reviews')), false);

    // Invalid --verdict value (e.g. request-changes) MUST fail closed (exit 2)!
    const invalidVerdict = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'review',
        '--cwd',
        repo.dir,
        '--reviewer',
        'claude-rev:r1:claude-code',
        '--verdict',
        'request-changes',
        '--diff-sha',
        diffSha
      ],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(invalidVerdict.status, 2);
    assert.match(invalidVerdict.stderr, /Invalid --verdict "request-changes"/);

    // Valid `--verdict approve` via `--cwd` succeeds and unlocks `status --require-review --cwd`
    const okReview = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'review',
        '--cwd',
        repo.dir,
        '--reviewer',
        'claude-rev:r1:claude-code',
        '--verdict',
        'approve',
        '--diff-sha',
        diffSha,
        '--summary',
        'Verified raw diff'
      ],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(okReview.status, 0, okReview.stderr);

    const statusProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'status', '--cwd', repo.dir, '--require-review'],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(statusProc.status, 0, statusProc.stderr);

    // 5. `amend --cwd <dir> --update-starting-sha <7-char-short-sha>` resolves to 40-char SHA!
    const amendProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'amend',
        '--cwd',
        repo.dir,
        '--authorized-by',
        'orch',
        '--reason',
        'Advance base using short SHA',
        '--update-starting-sha',
        headSha.slice(0, 7)
      ],
      { cwd: outsideCwd, encoding: 'utf8' }
    );
    assert.equal(amendProc.status, 0, amendProc.stderr);
    const updatedContract = JSON.parse(fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8')) as {
      starting_sha: string;
    };
    assert.equal(updatedContract.starting_sha, headSha);
  } finally {
    repo.cleanup();
  }
});

test('v0.4.4: writable tmpdir resolution, Codex TSX_DISABLE_CACHE=1 & secret isolation, and safe brace globs', () => {
  // 1. resolveWritableTmpDir skips unusable candidates and selects first writable directory
  const scratchDir = fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'dp-v044-tmp-'));
  try {
    const resolved = resolveWritableTmpDir(['/nonexistent-diffpact-tmp-dir', scratchDir]);
    assert.equal(resolved, scratchDir);

    // Crush dataDir uses a writable temp root
    const builtCrush = buildHarnessCommand({
      harness: 'crush',
      repoRoot: scratchDir,
      prompt: 'Check tmpdir',
      doctorReport: {
        ok: true,
        nodeVersion: process.version,
        gitAvailable: true,
        insideGitRepo: false,
        runningAsRoot: false,
        harnesses: [],
        warnings: []
      }
    });
    assert.ok(builtCrush.dataDir);
    assert.doesNotThrow(() => fs.accessSync(path.dirname(builtCrush.dataDir!), fs.constants.W_OK));
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }

  // 2. doctor warns about TSX_DISABLE_CACHE=1 for read-only Codex reviewers
  const fakeBinDir = fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'dp-v044-bin-'));
  try {
    const codexBin = path.join(fakeBinDir, 'codex');
    fs.writeFileSync(codexBin, '#!/bin/sh\necho "codex-cli 0.172.0"\n', { mode: 0o755 });
    const doc = runDoctor({ env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` }, isRoot: false });
    assert.ok(doc.warnings.some((w) => /TSX_DISABLE_CACHE=1/.test(w)));
  } finally {
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }

  // 3. runWrappedCodexReview defaults TSX_DISABLE_CACHE=1 and strips DIFFPACT_REVIEWER_SECRET in child env
  const repo = makeTempRepo('dp-v044-codex-');
  const prevSecret = process.env.DIFFPACT_REVIEWER_SECRET;
  const prevTsx = process.env.TSX_DISABLE_CACHE;
  try {
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        'v044-codex-env',
        '--allow',
        'src/{a,b}.mjs',
        '--forbid',
        'db/{schema,migrations}.sql',
        '--check',
        'ok=node -e "process.exit(0)"',
        '--implementer',
        'author:s1:claude-code'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0, initProc.stderr);

    fs.writeFileSync(path.join(repo.dir, 'src/a.mjs'), 'export const a = 42;\n');
    execFileSync('git', ['add', 'src/a.mjs'], { cwd: repo.dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update a'], { cwd: repo.dir, stdio: 'ignore' });

    const ver = runVerify({ contractPath: '.diffpact/contract.json', cwd: repo.dir, writeReceipt: true });
    assert.equal(ver.exitCode, 0, JSON.stringify(ver.receipt?.violations));

    const mockReviewerScript = path.join(resolveWritableTmpDir(), `dp-v044-mock-codex-${process.pid}.mjs`);
    fs.writeFileSync(
      mockReviewerScript,
      [
        'if (process.env.TSX_DISABLE_CACHE !== "1") {',
        '  console.error("Expected TSX_DISABLE_CACHE=1");',
        '  process.exit(9);',
        '}',
        'if (process.env.DIFFPACT_REVIEWER_SECRET) {',
        '  console.error("DIFFPACT_REVIEWER_SECRET leaked into reviewer subprocess");',
        '  process.exit(10);',
        '}',
        'console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-v044-01" }));',
        'console.log(JSON.stringify({ type: "item.completed", item: { text: JSON.stringify({ verdict: "approve", summary: "Clean env & diff", findings: [] }) } }));'
      ].join('\n')
    );

    try {
      delete process.env.TSX_DISABLE_CACHE;
      process.env.DIFFPACT_REVIEWER_SECRET = 'top-secret-hmac-key';
      const wrapped = runWrappedCodexReview({
        contractPath: '.diffpact/contract.json',
        cwd: repo.dir,
        reviewerAgentId: 'codex-rev',
        commandArgs: [process.execPath, mockReviewerScript]
      });
      assert.equal(wrapped.exitCode, 0, wrapped.error);
      assert.ok(wrapped.reviewSha256);
    } finally {
      fs.rmSync(mockReviewerScript, { force: true });
    }

    // 4. Brace-glob expansion, literal {id} preservation, deny precedence, traversal/bomb rejection & delegation
    assert.deepEqual(expandBraceGlob('packages/minds/src/{presence-engine,index}.ts'), [
      'packages/minds/src/presence-engine.ts',
      'packages/minds/src/index.ts'
    ]);
    assert.deepEqual(expandBraceGlob('routes/{id}/page.ts'), ['routes/{id}/page.ts']);

    const braceContract = {
      allowed_paths: ['src/{a,b}.mjs', 'routes/{id}/page.ts'],
      read_only_paths: ['src/{ro1,ro2}.mjs'],
      forbidden_paths: ['src/{b,secret}.mjs']
    };
    assert.equal(evaluatePathBoundary('src/a.mjs', repo.dir, braceContract), null);
    assert.equal(evaluatePathBoundary('routes/{id}/page.ts', repo.dir, braceContract), null);
    assert.equal(evaluatePathBoundary('routes/123/page.ts', repo.dir, braceContract)?.code, 'OUTSIDE_ALLOWED_PATHS');
    assert.equal(evaluatePathBoundary('src/c.mjs', repo.dir, braceContract)?.code, 'OUTSIDE_ALLOWED_PATHS');
    assert.equal(evaluatePathBoundary('src/b.mjs', repo.dir, braceContract)?.code, 'FORBIDDEN_PATH');
    assert.equal(evaluatePathBoundary('src/ro1.mjs', repo.dir, braceContract)?.code, 'READ_ONLY_PATH');

    // Schema rejects hidden traversal inside brace group & combinatorial brace bombs (>64)
    const rawContract = JSON.parse(fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    assert.throws(
      () => validateContract({ ...rawContract, allowed_paths: ['src/{../db/schema.sql,a.mjs}'] }),
      /without "\.\." segments/
    );
    assert.throws(
      () =>
        validateContract({
          ...rawContract,
          allowed_paths: ['src/{a,b,c}{1,2,3}{x,y,z}{p,q,r}.ts']
        }),
      /maximum brace expansion limit/
    );

    // Delegation validates every expanded brace variant against parent boundaries
    const goodSub = createDelegatedSubcontract({
      parentContractPath: '.diffpact/contract.json',
      cwd: repo.dir,
      subtaskId: 'sub-brace-ok',
      mission: 'Narrow brace slice',
      allowedPaths: ['src/{a,b}.mjs'],
      implementer: { agent_id: 'sub-worker', session_id: 's-sub', harness: 'codex' }
    });
    assert.equal(goodSub.exitCode, 0, goodSub.error);

    const badSub = createDelegatedSubcontract({
      parentContractPath: '.diffpact/contract.json',
      cwd: repo.dir,
      subtaskId: 'sub-brace-escape',
      mission: 'Escape via second brace branch',
      allowedPaths: ['src/{a,c}.mjs'],
      implementer: { agent_id: 'sub-worker', session_id: 's-sub', harness: 'codex' }
    });
    assert.equal(badSub.exitCode, 1);
    assert.match(badSub.error ?? '', /escapes parent boundary/);
  } finally {
    if (prevSecret === undefined) delete process.env.DIFFPACT_REVIEWER_SECRET;
    else process.env.DIFFPACT_REVIEWER_SECRET = prevSecret;
    if (prevTsx === undefined) delete process.env.TSX_DISABLE_CACHE;
    else process.env.TSX_DISABLE_CACHE = prevTsx;
    repo.cleanup();
  }
});
