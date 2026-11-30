import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildHarnessCommand,
  classifyCheckProcessOutcome,
  createManagedWorktree,
  generateTaskReport,
  inspectDirtyTreeDiagnostics,
  removeManagedWorktree,
  resolveExternalGitAddDirs,
  runDoctor,
  runReview,
  runVerify,
  runVerifyAsync
} from '../src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(TEST_DIR, '../bin/diffpact.mjs');

function makeTempRepo(prefix: string): { dir: string; baseSha: string; cleanup: () => void } {
  const baseTmp = fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, prefix)));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'db'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(dir, 'src/app.ts'), 'export const v = 1;\n');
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

test('v0.3.0 #1: classifyCheckProcessOutcome distinguishes EPERM/ENOENT spawn errors from real ETIMEDOUT (124)', () => {
  const epermErr = Object.assign(new Error('spawn /bin/sh EPERM'), { code: 'EPERM' });
  const eperm = classifyCheckProcessOutcome({ error: epermErr, status: null, signal: null });
  assert.equal(eperm.exitCode, 126);
  assert.equal(eperm.timedOut, false);
  assert.equal(eperm.spawnErrorCode, 'EPERM');
  assert.match(eperm.spawnErrorMessage ?? '', /EPERM/);

  const enoentErr = Object.assign(new Error('spawn /nonexistent ENOENT'), { code: 'ENOENT' });
  const enoent = classifyCheckProcessOutcome({ error: enoentErr, status: null, signal: null });
  assert.equal(enoent.exitCode, 127);
  assert.equal(enoent.timedOut, false);
  assert.equal(enoent.spawnErrorCode, 'ENOENT');

  const etimedoutErr = Object.assign(new Error('spawnSync /bin/sh ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const timeout = classifyCheckProcessOutcome({ error: etimedoutErr, status: null, signal: 'SIGTERM' });
  assert.equal(timeout.exitCode, 124);
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.spawnErrorCode, undefined);

  const repo = makeTempRepo('dp-v03-spawn-');
  try {
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        'spawn-test',
        '--allow',
        'src/**',
        '--forbid',
        'db/**',
        '--check',
        'fast=echo ok'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0);

    fs.writeFileSync(path.join(repo.dir, 'src/app.ts'), 'export const v = 2;\n');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'update'], { cwd: repo.dir });

    // Real missing shell produces CHECK_SPAWN_ERROR (127), NEVER false 124 timeout!
    const badShellRes = runVerify({
      contractPath: '.diffpact/contract.json',
      cwd: repo.dir,
      shellPath: '/nonexistent/missing-shell-binary'
    });
    assert.equal(badShellRes.exitCode, 1);
    assert.equal(badShellRes.receipt?.checks[0]?.exit_code, 127);
    assert.equal(badShellRes.receipt?.checks[0]?.spawn_error_code, 'ENOENT');
    assert.equal(badShellRes.receipt?.checks[0]?.timed_out, undefined);
    assert.ok(badShellRes.receipt?.violations.some((v) => v.code === 'CHECK_SPAWN_ERROR'));
  } finally {
    repo.cleanup();
  }
});

test('v0.3.0 #2 & #3: exec --resume, dirty-path diagnostics, symlink .gitignore hint, and worktree --share-node-modules', () => {
  const repo = makeTempRepo('dp-v03-resume-');
  const wtParent = fs.realpathSync(fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'dp-v03-wt-')));
  try {
    // Create fake node_modules in main repo
    fs.mkdirSync(path.join(repo.dir, 'node_modules/pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'node_modules/pkg/index.js'), 'module.exports = 1;\n');

    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        'resume-test',
        '--allow',
        'src/**',
        '--forbid',
        'db/**',
        '--allow-no-checks'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0);

    // 1. In-scope untracked file fails default `exec` with clear Dirty paths + --resume hint
    fs.writeFileSync(path.join(repo.dir, 'src/wip.ts'), 'export const wip = true;\n');
    const strictExec = spawnSync(
      process.execPath,
      [CLI_BIN, 'exec', '--heartbeat-sec', '0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(strictExec.status, 1);
    assert.match(strictExec.stderr, /Dirty paths:.*\?\? src\/wip\.ts/);
    assert.match(strictExec.stderr, /--resume/);

    // 2. `exec --resume` accepts in-scope dirty file and lets worker commit it cleanly
    const resumeExec = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'exec',
        '--resume',
        '--heartbeat-sec',
        '0',
        '--',
        '/bin/sh',
        '-c',
        'git add src/wip.ts && git commit -m "finish resumed work"'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(resumeExec.status, 0, `Resume exec failed: ${resumeExec.stderr}`);

    // 3. `exec --resume` STILL blocks if any forbidden file is dirty!
    fs.writeFileSync(path.join(repo.dir, 'db/secret.sql'), 'DROP TABLE t;\n');
    const badResume = spawnSync(
      process.execPath,
      [CLI_BIN, 'exec', '--resume', '--heartbeat-sec', '0', '--', process.execPath, '-e', 'process.exit(0)'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(badResume.status, 1);
    assert.match(badResume.stderr, /FORBIDDEN_PATH/);
    fs.unlinkSync(path.join(repo.dir, 'db/secret.sql'));

    // 4. Raw symlink `node_modules` against `.gitignore` trailing-slash `node_modules/` emits symlink hint
    const rawWtDir = path.join(wtParent, 'raw-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/raw', rawWtDir], { cwd: repo.dir, stdio: 'ignore' });
    fs.symlinkSync(path.join(repo.dir, 'node_modules'), path.join(rawWtDir, 'node_modules'));
    const diag = inspectDirtyTreeDiagnostics(rawWtDir, {
      allowed_paths: ['src/**'],
      forbidden_paths: ['db/**']
    });
    assert.equal(diag.clean, false);
    assert.ok(diag.symlinkGitignoreHints.some((h) => h.includes('node_modules/')));

    // 5. `createManagedWorktree --share-node-modules` shares node_modules cleanly without dirty tree!
    const managedWtDir = path.join(wtParent, 'managed-wt');
    const created = createManagedWorktree({
      cwd: repo.dir,
      dir: managedWtDir,
      branch: 'feat/managed',
      shareNodeModules: true
    });
    assert.equal(created.sharedNodeModules, true);
    assert.equal(fs.lstatSync(path.join(created.worktreePath, 'node_modules')).isSymbolicLink(), true);
    const managedDiag = inspectDirtyTreeDiagnostics(created.worktreePath, {
      allowed_paths: ['src/**'],
      forbidden_paths: ['db/**']
    });
    assert.equal(managedDiag.clean, true);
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

test('v0.3.0 #4: harness-aware `diffpact run` command builder and `doctor` root/sandbox warnings', () => {
  const baseTmp = fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();
  const fakeBinDir = fs.mkdtempSync(path.join(baseTmp, 'dp-v03-bins-'));
  try {
    for (const name of ['claude', 'codex']) {
      const p = path.join(fakeBinDir, name);
      fs.writeFileSync(p, `#!/bin/sh\necho "${name} 1.0.0"\n`, { mode: 0o755 });
    }
    const env = { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` };
    const doc = runDoctor({ env, isRoot: true });
    assert.equal(doc.runningAsRoot, true);
    assert.ok(doc.warnings.some((w) => /root/i.test(w) && /claude/i.test(w)));
    assert.ok(doc.warnings.some((w) => /codex/i.test(w) && /sandbox/i.test(w)));

    const claudeBuilt = buildHarnessCommand({
      harness: 'claude',
      repoRoot: '/var/tmp/wt',
      prompt: 'Fix pricing bug',
      model: 'sonnet',
      isRoot: true,
      doctorReport: doc
    });
    assert.equal(claudeBuilt.args.includes('--dangerously-skip-permissions'), false);
    assert.ok(claudeBuilt.args.includes('--permission-mode'));
    assert.ok(claudeBuilt.args.includes('acceptEdits'));
    const ddIdx = claudeBuilt.args.indexOf('--');
    assert.ok(ddIdx > 0 && claudeBuilt.args[ddIdx + 1] === 'Fix pricing bug');

    const codexBuilt = buildHarnessCommand({
      harness: 'codex',
      repoRoot: '/var/tmp/wt',
      prompt: 'Fix pricing bug',
      model: 'gpt-6-astra',
      doctorReport: doc
    });
    assert.equal(codexBuilt.args.includes('--full-auto'), false);
    assert.deepEqual(codexBuilt.args.slice(0, 6), ['exec', '-s', 'workspace-write', '--add-dir', '/var/tmp/wt', '--ephemeral']);
  } finally {
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

test('v0.3.0 #5 & #6: --check-timeout, async heartbeat verify, and non-blocking --advisory-check', async () => {
  const repo = makeTempRepo('dp-v03-adv-');
  try {
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        'adv-test',
        '--allow',
        'src/**',
        '--forbid',
        'db/**',
        '--check',
        `slow=${process.execPath} -e "setTimeout(() => process.exit(0), 1200)"`,
        '--check-timeout',
        'slow=10',
        '--advisory-check',
        `cross-repo=${process.execPath} -e "console.error('baseline mismatch'); process.exit(1)"`
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0, initProc.stderr);

    const contract = JSON.parse(fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8'));
    assert.equal(contract.required_checks[0].timeout_sec, 10);
    assert.equal(contract.advisory_checks.length, 1);

    fs.writeFileSync(path.join(repo.dir, 'src/app.ts'), 'export const v = 99;\n');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'valid edit'], { cwd: repo.dir });

    const heartbeats: string[] = [];
    const res = await runVerifyAsync({
      contractPath: '.diffpact/contract.json',
      cwd: repo.dir,
      heartbeatSec: 1,
      onHeartbeat: (msg) => heartbeats.push(msg)
    });

    // Required check passed; failing advisory check is recorded WITHOUT failing verify!
    assert.equal(res.exitCode, 0);
    assert.equal(res.receipt?.status, 'pass');
    assert.equal(res.receipt?.advisory_checks?.length, 1);
    assert.equal(res.receipt?.advisory_checks?.[0]?.id, 'cross-repo');
    assert.equal(res.receipt?.advisory_checks?.[0]?.exit_code, 1);
    assert.ok(heartbeats.some((h) => h.includes('running check "slow"')));

    const mdReport = generateTaskReport({
      contractPath: '.diffpact/contract.json',
      cwd: repo.dir,
      format: 'markdown'
    });
    assert.equal(mdReport.exitCode, 0);
    assert.match(mdReport.output, /### Advisory checks \(non-blocking\)/);
    assert.match(mdReport.output, /cross-repo.*failed \(non-blocking\)/);
  } finally {
    repo.cleanup();
  }
});

test('v0.3.1: Codex linked-worktree --add-dir metadata resolution & `diffpact worktree remove` gate', () => {
  const repo = makeTempRepo('dp-v031-wt-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'dp-v031-linked-'))
  );
  try {
    // 1. Primary repo root does NOT need extra --add-dir entries beyond repoRoot itself
    assert.deepEqual(resolveExternalGitAddDirs(repo.dir), []);

    // 2. Linked Git worktree resolves BOTH --git-dir (<main>/.git/worktrees/<name>) and --git-common-dir (<main>/.git)
    const wtDir = path.join(wtParent, 'slice3-linked');
    const created = createManagedWorktree({
      cwd: repo.dir,
      dir: wtDir,
      branch: 'feat/s3-linked',
      shareNodeModules: false
    });

    const extraDirs = resolveExternalGitAddDirs(created.worktreePath);
    const expectedCommonGit = path.join(repo.dir, '.git');
    assert.equal(extraDirs.length, 2, `Expected [gitDir, gitCommonDir], got ${JSON.stringify(extraDirs)}`);
    assert.ok(extraDirs.some((d) => d.startsWith(path.join(expectedCommonGit, 'worktrees'))));
    assert.ok(extraDirs.includes(expectedCommonGit));

    const codexBuilt = buildHarnessCommand({
      harness: 'codex',
      repoRoot: created.worktreePath,
      prompt: 'Implement walktalk slice'
    });
    const addDirValues: string[] = [];
    for (let i = 0; i < codexBuilt.args.length; i++) {
      if (codexBuilt.args[i] === '--add-dir' && codexBuilt.args[i + 1]) {
        addDirValues.push(codexBuilt.args[i + 1]!);
      }
    }
    assert.ok(addDirValues.includes(created.worktreePath));
    assert.ok(addDirValues.includes(expectedCommonGit));
    assert.ok(addDirValues.some((d) => d.startsWith(path.join(expectedCommonGit, 'worktrees'))));

    // 3. `worktree remove --require-verified` blocks until verified + independently reviewed
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        's3-remove-test',
        '--implementer',
        'codex-worker:s3:codex',
        '--allow',
        'src/**',
        '--forbid',
        'db/**',
        '--allow-no-checks'
      ],
      { cwd: created.worktreePath, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0);

    const blockedRemove = removeManagedWorktree({
      cwd: repo.dir,
      dir: created.worktreePath,
      deleteBranch: true,
      requireVerified: true
    });
    assert.equal(blockedRemove.ok, false);
    assert.equal(blockedRemove.exitCode, 2);
    assert.equal(fs.existsSync(created.worktreePath), true);

    // Commit, verify, review, merge, then `worktree remove --require-verified --delete-branch` succeeds
    fs.writeFileSync(path.join(created.worktreePath, 'src/app.ts'), 'export const v = 3;\n');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: created.worktreePath });
    execFileSync('git', ['commit', '-m', 'feat: slice 3 change'], { cwd: created.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: created.worktreePath }).exitCode, 0);
    assert.equal(
      runReview({
        contractPath: '.diffpact/contract.json',
        cwd: created.worktreePath,
        reviewer: { agent_id: 'orch-reviewer', session_id: 'rev-s3', harness: 'agy' },
        verdict: 'approve',
        summary: 'Raw diff verified',
        inspectedRawDiff: true
      }).exitCode,
      0
    );

    // Merge branch into main so non-forced `git branch -d` succeeds cleanly
    execFileSync('git', ['merge', '--no-ff', 'feat/s3-linked', '-m', 'merge slice 3'], { cwd: repo.dir });

    const cleanRemove = spawnSync(
      process.execPath,
      [CLI_BIN, 'worktree', 'remove', created.worktreePath, '--require-verified', '--delete-branch'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(cleanRemove.status, 0, cleanRemove.stderr);
    assert.equal(fs.existsSync(created.worktreePath), false);
    const branches = execFileSync('git', ['branch', '--list', 'feat/s3-linked'], { cwd: repo.dir, encoding: 'utf8' }).trim();
    assert.equal(branches, '');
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

test('v0.3.2 #1: workspace-aware --share-node-modules isolates local npm/pnpm monorepo packages while sharing third-party deps', () => {
  const repo = makeTempRepo('dp-v032-mono-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'dp-v032-mono-wt-'))
  );
  try {
    // Configure an npm workspaces monorepo with two scoped packages under @wake/* plus an unscoped pkg
    fs.writeFileSync(
      path.join(repo.dir, 'package.json'),
      JSON.stringify({ name: 'mono-root', private: true, workspaces: ['packages/*'] }, null, 2) + '\n'
    );
    fs.mkdirSync(path.join(repo.dir, 'packages/minds'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, 'packages/minds/package.json'),
      JSON.stringify({ name: '@wake/minds', type: 'module', main: './index.js' }, null, 2) + '\n'
    );
    fs.writeFileSync(path.join(repo.dir, 'packages/minds/index.js'), 'export const version = "main-stale";\n');

    fs.mkdirSync(path.join(repo.dir, 'packages/server'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, 'packages/server/package.json'),
      JSON.stringify({ name: '@wake/server', type: 'module', main: './index.js' }, null, 2) + '\n'
    );
    fs.writeFileSync(
      path.join(repo.dir, 'packages/server/index.js'),
      'import { version } from "@wake/minds";\nimport { tag } from "third-party-lib";\nexport const summary = `${version}:${tag}`;\n'
    );

    execFileSync('git', ['add', '.'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'add monorepo workspaces'], { cwd: repo.dir });

    // Populate main checkout node_modules (third-party + stale main workspace links + mixed @wake third-party)
    fs.mkdirSync(path.join(repo.dir, 'node_modules/third-party-lib'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, 'node_modules/third-party-lib/package.json'),
      JSON.stringify({ name: 'third-party-lib', type: 'module', main: './index.js' })
    );
    fs.writeFileSync(path.join(repo.dir, 'node_modules/third-party-lib/index.js'), 'export const tag = "shared-ok";\n');

    fs.mkdirSync(path.join(repo.dir, 'node_modules/@other/dep'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'node_modules/@other/dep/index.js'), 'export const o = 1;\n');

    fs.mkdirSync(path.join(repo.dir, 'node_modules/@wake/external-sdk'), { recursive: true });
    fs.writeFileSync(path.join(repo.dir, 'node_modules/@wake/external-sdk/index.js'), 'export const ext = 1;\n');
    fs.symlinkSync(path.join(repo.dir, 'packages/minds'), path.join(repo.dir, 'node_modules/@wake/minds'));
    fs.symlinkSync(path.join(repo.dir, 'packages/server'), path.join(repo.dir, 'node_modules/@wake/server'));

    // Create worktree with workspace-aware --share-node-modules
    const wtDir = path.join(wtParent, 'wt-cross-pkg');
    const created = createManagedWorktree({
      cwd: repo.dir,
      dir: wtDir,
      branch: 'feat/cross-pkg',
      shareNodeModules: true
    });

    assert.equal(created.sharedNodeModules, true);
    assert.equal(created.workspaceMode, 'workspace-overlay');
    assert.deepEqual(created.workspacePackagesLinked, ['@wake/minds', '@wake/server']);

    // Root node_modules and @wake are real dirs; local workspaces point to worktree; third-party points to main
    assert.equal(fs.lstatSync(path.join(created.worktreePath, 'node_modules')).isDirectory(), true);
    assert.equal(fs.lstatSync(path.join(created.worktreePath, 'node_modules')).isSymbolicLink(), false);
    assert.equal(
      fs.realpathSync(path.join(created.worktreePath, 'node_modules/@wake/minds')),
      path.join(created.worktreePath, 'packages/minds')
    );
    assert.equal(
      fs.realpathSync(path.join(created.worktreePath, 'node_modules/@wake/server')),
      path.join(created.worktreePath, 'packages/server')
    );
    assert.equal(
      fs.realpathSync(path.join(created.worktreePath, 'node_modules/@wake/external-sdk')),
      path.join(repo.dir, 'node_modules/@wake/external-sdk')
    );
    assert.equal(
      fs.realpathSync(path.join(created.worktreePath, 'node_modules/third-party-lib')),
      path.join(repo.dir, 'node_modules/third-party-lib')
    );
    assert.equal(
      fs.realpathSync(path.join(created.worktreePath, 'node_modules/@other')),
      path.join(repo.dir, 'node_modules/@other')
    );

    // Git working tree remains 100% clean!
    const diag = inspectDirtyTreeDiagnostics(created.worktreePath, {
      allowed_paths: ['packages/**'],
      forbidden_paths: ['db/**']
    });
    assert.equal(diag.clean, true, `Expected clean worktree, got ${JSON.stringify(diag.dirtyEntries)}`);

    // Edit @wake/minds inside the worktree ONLY and verify @wake/server imports the worktree's edited value!
    fs.writeFileSync(
      path.join(created.worktreePath, 'packages/minds/index.js'),
      'export const version = "worktree-fresh";\n'
    );
    const resolvedOut = execFileSync(
      process.execPath,
      ['-e', 'import("@wake/server").then((m) => process.stdout.write(m.summary))'],
      { cwd: created.worktreePath, encoding: 'utf8' }
    );
    assert.equal(resolvedOut, 'worktree-fresh:shared-ok');

    // Also verify pnpm-workspace.yaml discovery works without package.json workspaces
    fs.writeFileSync(
      path.join(repo.dir, 'package.json'),
      JSON.stringify({ name: 'pnpm-root', private: true }, null, 2) + '\n'
    );
    fs.writeFileSync(path.join(repo.dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    execFileSync('git', ['add', 'package.json', 'pnpm-workspace.yaml'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'switch to pnpm-workspace.yaml'], { cwd: repo.dir });
    const pnpmWt = createManagedWorktree({
      cwd: repo.dir,
      dir: path.join(wtParent, 'wt-pnpm'),
      branch: 'feat/pnpm-ws',
      shareNodeModules: true
    });
    assert.equal(pnpmWt.workspaceMode, 'workspace-overlay');
    assert.deepEqual(pnpmWt.workspacePackagesLinked, ['@wake/minds', '@wake/server']);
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

test('v0.3.2 #2: first-class crush harness support (init, doctor ASCII-art version parsing, and isolated --data-dir runner)', () => {
  const repo = makeTempRepo('dp-v032-crush-');
  const baseTmp = fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();
  const fakeBinDir = fs.mkdtempSync(path.join(baseTmp, 'dp-v032-crush-bin-'));
  try {
    // 1. Fake `crush` binary mimicking Crush v0.96.1 ASCII art banner before version line
    const fakeCrush = path.join(fakeBinDir, 'crush');
    fs.writeFileSync(
      fakeCrush,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf "▄▄▄▄▄▄▄▄\\n█ CRUSH █\\ncrush version v0.96.1\\n"\n  exit 0\nfi\nexit 0\n',
      { mode: 0o755 }
    );
    const env = { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` };

    const doc = runDoctor({ cwd: repo.dir, env });
    const crushProbe = doc.harnesses.find((h) => h.id === 'crush');
    assert.equal(crushProbe?.installed, true);
    assert.equal(crushProbe?.version, 'crush version v0.96.1');
    assert.ok(doc.warnings.some((w) => /crush/i.test(w) && /--data-dir/.test(w)));

    // 2. `diffpact init --implementer "glm-worker:clip-qc:crush"` succeeds (exit 0)
    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        'clip-qc',
        '--implementer',
        'glm-worker:clip-qc:crush',
        '--allow',
        'src/**',
        '--forbid',
        'db/**',
        '--allow-no-checks'
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0, initProc.stderr);
    const contract = JSON.parse(fs.readFileSync(path.join(repo.dir, '.diffpact/contract.json'), 'utf8'));
    assert.equal(contract.implementer_session.harness, 'crush');

    // 3. `buildHarnessCommand` + `diffpact run --harness crush --dry-run` passes --data-dir outside repoRoot
    const built = buildHarnessCommand({
      harness: 'crush',
      repoRoot: repo.dir,
      prompt: 'Audit clip QC module',
      model: 'glm-5.3-flash',
      reasoningEffort: 'high',
      doctorReport: doc
    });
    assert.equal(built.bin, fakeCrush);
    assert.ok(built.dataDir && !built.dataDir.startsWith(repo.dir));
    assert.deepEqual(built.args, [
      'run',
      '--cwd',
      repo.dir,
      '--data-dir',
      built.dataDir,
      '--quiet',
      '--model',
      'glm-5.3-flash',
      '--reasoning-effort',
      'high',
      '--',
      'Audit clip QC module'
    ]);

    const dryRun = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        '--json',
        'run',
        '--harness',
        'crush',
        '--model',
        'glm-5.3-flash',
        '--reasoning-effort',
        'medium',
        '--data-dir',
        '/var/tmp/custom-crush-state',
        '--prompt',
        'Verify QC',
        '--dry-run'
      ],
      { cwd: repo.dir, env, encoding: 'utf8' }
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    const parsedDry = JSON.parse(dryRun.stdout);
    assert.equal(parsedDry.harness, 'crush');
    assert.equal(parsedDry.dataDir, '/var/tmp/custom-crush-state');
    assert.ok(parsedDry.args.includes('--reasoning-effort'));
    assert.ok(parsedDry.args.includes('medium'));
  } finally {
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    repo.cleanup();
  }
});

test('v0.3.2 #3: squash-merge branch cleanup in `worktree remove` (--require-verified --delete-branch and --force-delete-branch)', () => {
  const repo = makeTempRepo('dp-v032-squash-');
  const wtParent = fs.realpathSync(
    fs.mkdtempSync(path.join(fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir(), 'dp-v032-squash-wt-'))
  );
  try {
    // 1. Create a monorepo-style shared-node_modules worktree, commit, verify, review, and SQUASH-MERGE into main
    fs.writeFileSync(
      path.join(repo.dir, 'package.json'),
      JSON.stringify({ name: 'squash-mono', private: true, workspaces: ['packages/*'] }, null, 2) + '\n'
    );
    fs.mkdirSync(path.join(repo.dir, 'packages/core'), { recursive: true });
    fs.writeFileSync(
      path.join(repo.dir, 'packages/core/package.json'),
      JSON.stringify({ name: '@app/core', type: 'module' })
    );
    execFileSync('git', ['add', '.'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'add workspace'], { cwd: repo.dir });
    fs.mkdirSync(path.join(repo.dir, 'node_modules/lodash'), { recursive: true });

    const wt1 = createManagedWorktree({
      cwd: repo.dir,
      dir: path.join(wtParent, 'wt-squash-verified'),
      branch: 'feat/squash-verified',
      shareNodeModules: true
    });

    const initProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'init',
        '--task-id',
        'squash-task',
        '--implementer',
        'codex-worker:s4:codex',
        '--allow',
        'src/**',
        '--forbid',
        'db/**',
        '--allow-no-checks'
      ],
      { cwd: wt1.worktreePath, encoding: 'utf8' }
    );
    assert.equal(initProc.status, 0);

    fs.writeFileSync(path.join(wt1.worktreePath, 'src/app.ts'), 'export const v = 42;\n');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: wt1.worktreePath });
    execFileSync('git', ['commit', '-m', 'feat: squashed work'], { cwd: wt1.worktreePath });
    assert.equal(runVerify({ contractPath: '.diffpact/contract.json', cwd: wt1.worktreePath }).exitCode, 0);
    assert.equal(
      runReview({
        contractPath: '.diffpact/contract.json',
        cwd: wt1.worktreePath,
        reviewer: { agent_id: 'orch-reviewer', session_id: 'rev-s4', harness: 'agy' },
        verdict: 'approve',
        summary: 'Approved for squash merge',
        inspectedRawDiff: true
      }).exitCode,
      0
    );

    // Squash-merge into main (Git does NOT record feat/squash-verified as an ancestor of main!)
    execFileSync('git', ['merge', '--squash', 'feat/squash-verified'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'squash: feat/squash-verified'], { cwd: repo.dir });

    // `worktree remove <dir> --require-verified --delete-branch` succeeds using `git branch -D`!
    const removeSquashed = spawnSync(
      process.execPath,
      [CLI_BIN, '--json', 'worktree', 'remove', wt1.worktreePath, '--require-verified', '--delete-branch'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(removeSquashed.status, 0, removeSquashed.stderr);
    const parsed1 = JSON.parse(removeSquashed.stdout);
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.branchDeleted, true);
    assert.equal(parsed1.branchDeleteMode, '-D');
    assert.equal(fs.existsSync(wt1.worktreePath), false);
    assert.equal(
      execFileSync('git', ['branch', '--list', 'feat/squash-verified'], { cwd: repo.dir, encoding: 'utf8' }).trim(),
      ''
    );

    // 2. Unverified unmerged branch: `--delete-branch` alone still fails safely (`-d`), while `--force-delete-branch` succeeds (`-D`)
    const wt2 = createManagedWorktree({
      cwd: repo.dir,
      dir: path.join(wtParent, 'wt-unmerged'),
      branch: 'feat/unmerged-branch'
    });
    fs.writeFileSync(path.join(wt2.worktreePath, 'src/app.ts'), 'export const v = 99;\n');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: wt2.worktreePath });
    execFileSync('git', ['commit', '-m', 'unmerged commit'], { cwd: wt2.worktreePath });

    const safeRemove = removeManagedWorktree({
      cwd: repo.dir,
      dir: wt2.worktreePath,
      deleteBranch: true
    });
    assert.equal(safeRemove.ok, false);
    assert.equal(safeRemove.branchDeleted, false);
    assert.equal(
      execFileSync('git', ['branch', '--list', 'feat/unmerged-branch'], { cwd: repo.dir, encoding: 'utf8' }).trim(),
      'feat/unmerged-branch'
    );

    // Now test `--force-delete-branch` standalone on a second unmerged worktree
    const wt3 = createManagedWorktree({
      cwd: repo.dir,
      dir: path.join(wtParent, 'wt-force-branch'),
      branch: 'feat/force-del-branch'
    });
    fs.writeFileSync(path.join(wt3.worktreePath, 'src/app.ts'), 'export const v = 100;\n');
    execFileSync('git', ['add', 'src/app.ts'], { cwd: wt3.worktreePath });
    execFileSync('git', ['commit', '-m', 'unmerged commit 2'], { cwd: wt3.worktreePath });

    const forceBranchRemove = spawnSync(
      process.execPath,
      [CLI_BIN, '--json', 'worktree', 'remove', wt3.worktreePath, '--force-delete-branch'],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(forceBranchRemove.status, 0, forceBranchRemove.stderr);
    const parsed3 = JSON.parse(forceBranchRemove.stdout);
    assert.equal(parsed3.ok, true);
    assert.equal(parsed3.branchDeleted, true);
    assert.equal(parsed3.branchDeleteMode, '-D');
    assert.equal(
      execFileSync('git', ['branch', '--list', 'feat/force-del-branch'], { cwd: repo.dir, encoding: 'utf8' }).trim(),
      ''
    );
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
