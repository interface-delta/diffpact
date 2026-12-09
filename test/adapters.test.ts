import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  handleClaudeCodeHook,
  handleCodexHook,
  handleAgyHook,
  handleGeminiCliHook,
  verifyAgyWorkerPatch,
  boardPostContract,
  boardCompleteGate,
  runVerify,
  runReview,
  validateContract,
  resolveWritableTmpDir
} from '../src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const CLI_BIN = path.resolve(PKG_ROOT, 'bin/diffpact.mjs');

function setupAdapterRepo(): { dir: string; contractPath: string; cleanup: () => void } {
  const baseTmp = resolveWritableTmpDir();
  const dir = fs.mkdtempSync(path.join(baseTmp, 'diffpact-adapters-'));
  execFileSync('git', ['init', '-b', 'feat/adapters'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Adapter Test'], { cwd: dir });

  fs.mkdirSync(path.join(dir, 'src/allowed'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/allowed/index.ts'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'migrations/001.sql'), '-- locked\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"t"}\n');

  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'Baseline'], { cwd: dir });
  const startingSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

  const contract = validateContract({
    schema_version: 'diffpact-contract-v0.1',
    task_id: 'adapter-01',
    task_type: 'coding',
    mission: 'Test four cross-harness adapters',
    starting_sha: startingSha,
    worktree: {
      branch: 'feat/adapters',
      path: fs.realpathSync(dir),
      require_clean_start: true,
      require_clean_end: true
    },
    allowed_paths: ['src/allowed/**'],
    forbidden_paths: ['migrations/**', 'package.json'],
    required_checks: [{ id: 'ok', command: `node -e "console.log('1 passed')"`, forbid_skipped: true }],
    implementer_session: {
      agent_id: 'worker-1',
      session_id: 'sess-impl-1',
      harness: 'claude-code'
    }
  });

  const contractPath = path.join(dir, '.diffpact/contract.json');
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + '\n');

  return {
    dir,
    contractPath,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('Adapter 1 (@vercel/board): pins contract, holds when unreviewed, fails on violation, completes on verified review', () => {
  const repo = setupAdapterRepo();
  try {
    const logFile = path.join(repo.dir, '.diffpact/vb-calls.log');
    const mockVb = path.join(repo.dir, '.diffpact/mock-vb.sh');
    fs.writeFileSync(
      mockVb,
      `#!/bin/sh\necho "$@" >> "${logFile}"\n`,
      { mode: 0o755 }
    );

    // 1. Post contract
    const postRes = boardPostContract({
      contractPath: repo.contractPath,
      taskId: 'thread-101',
      vbBin: mockVb,
      cwd: repo.dir
    });
    assert.equal(postRes.exitCode, 0);

    // 2. Before commit/verify -> HOLD (exit 2), does NOT call `tasks complete` or `tasks fail`
    const holdRes = boardCompleteGate({
      contractPath: repo.contractPath,
      taskId: 'thread-101',
      vbBin: mockVb,
      cwd: repo.dir
    });
    assert.equal(holdRes.exitCode, 2);
    assert.equal(holdRes.action, 'held');

    // 3. Commit forbidden file -> verify records violation -> board complete calls `tasks fail` (exit 1)
    fs.writeFileSync(path.join(repo.dir, 'migrations/002_bad.sql'), 'DROP TABLE x;\n');
    execFileSync('git', ['add', 'migrations/002_bad.sql'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Bad migration'], { cwd: repo.dir });
    runVerify({ contractPath: repo.contractPath, cwd: repo.dir });

    const failRes = boardCompleteGate({
      contractPath: repo.contractPath,
      taskId: 'thread-101',
      vbBin: mockVb,
      cwd: repo.dir
    });
    assert.equal(failRes.exitCode, 1);
    assert.equal(failRes.action, 'failed');

    // 4. Reset to clean baseline, commit allowed change, verify + independent review -> `tasks complete` (exit 0)
    execFileSync('git', ['reset', '--hard', 'HEAD~1'], { cwd: repo.dir });
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/good.ts'), 'export const good = true;\n');
    execFileSync('git', ['add', 'src/allowed/good.ts'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Good slice'], { cwd: repo.dir });
    assert.equal(runVerify({ contractPath: repo.contractPath, cwd: repo.dir }).exitCode, 0);
    assert.equal(
      runReview({
        contractPath: repo.contractPath,
        cwd: repo.dir,
        reviewer: { agent_id: 'codex-rev', session_id: 'thr-2', harness: 'codex' },
        verdict: 'approve',
        summary: 'Clean'
      }).exitCode,
      0
    );

    const compRes = boardCompleteGate({
      contractPath: repo.contractPath,
      taskId: 'thread-101',
      vbBin: mockVb,
      cwd: repo.dir
    });
    assert.equal(compRes.exitCode, 0);
    assert.equal(compRes.action, 'completed');

    const vbLog = fs.readFileSync(logFile, 'utf8');
    assert.match(vbLog, /tasks fail thread-101/);
    assert.match(vbLog, /tasks complete thread-101/);
  } finally {
    repo.cleanup();
  }
});

test('Adapter 2 (Claude Code): PreToolUse blocks forbidden Write & Bash via exit 2; Stop enforces verify with loop cap', () => {
  const repo = setupAdapterRepo();
  try {
    const denyWrite = handleClaudeCodeHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Write',
        tool_input: { file_path: 'migrations/009.sql' },
        cwd: repo.dir
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(denyWrite.exitCode, 2);
    assert.match(denyWrite.stderr ?? '', /FORBIDDEN_PATH/);

    const allowWrite = handleClaudeCodeHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Edit',
        tool_input: { file_path: 'src/allowed/index.ts' },
        cwd: repo.dir
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(allowWrite.exitCode, 0);

    const denyPush = handleClaudeCodeHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git status && git push origin main' },
        cwd: repo.dir
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(denyPush.exitCode, 2);

    // Stop hook blocks unverified turn 3 times, then caps on 4th stop_hook_active=true to prevent infinite billing loop
    for (let attempt = 1; attempt <= 3; attempt++) {
      const stopBlock = handleClaudeCodeHook(
        {
          hook_event_name: 'Stop',
          session_id: 'sess-loop',
          stop_hook_active: attempt > 1,
          cwd: repo.dir
        },
        repo.contractPath,
        repo.dir
      );
      assert.equal(stopBlock.exitCode, 2);
    }
    const cappedStop = handleClaudeCodeHook(
      {
        hook_event_name: 'Stop',
        session_id: 'sess-loop',
        stop_hook_active: true,
        cwd: repo.dir
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(cappedStop.exitCode, 0);
    assert.match(cappedStop.stderr ?? '', /block cap/);
  } finally {
    repo.cleanup();
  }
});

test('Adapter 3 (Codex CLI): blocks out-of-bounds apply_patch headers & runs wrapped JSONL read-only reviewer', () => {
  const repo = setupAdapterRepo();
  try {
    const badPatch = [
      '*** Begin Patch',
      '*** Update File: src/allowed/index.ts',
      '@@',
      '-export const v = 1;',
      '+export const v = 2;',
      '*** Add File: migrations/009_sneaky.sql',
      '+SELECT 1;',
      '*** End Patch'
    ].join('\n');

    const blockedPatch = handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'apply_patch',
        tool_input: { patch: badPatch },
        cwd: repo.dir
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(blockedPatch.exitCode, 2);
    assert.match(blockedPatch.stderr ?? '', /FORBIDDEN_PATH/);

    // Commit valid slice & verify, then test wrapped Codex JSONL reviewer via CLI
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/index.ts'), 'export const v = 2;\n');
    execFileSync('git', ['commit', '-am', 'Valid update'], { cwd: repo.dir });
    assert.equal(runVerify({ contractPath: repo.contractPath, cwd: repo.dir }).exitCode, 0);

    const mockCodex = path.join(repo.dir, '.diffpact/mock-codex.mjs');
    fs.writeFileSync(
      mockCodex,
      [
        `#!/usr/bin/env node`,
        `console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-codex-777' }));`,
        `console.log(JSON.stringify({ type: 'item.completed', item: { text: JSON.stringify({ verdict: 'approve', summary: 'LGTM from Codex', findings: [] }) } }));`
      ].join('\n'),
      { mode: 0o755 }
    );

    const proc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        '--contract',
        repo.contractPath,
        '--json',
        'review',
        '--reviewer',
        'codex-reviewer:placeholder:codex',
        '--adapter',
        'codex',
        '--',
        mockCodex
      ],
      { cwd: repo.dir, encoding: 'utf8' }
    );
    assert.equal(proc.status, 0, proc.stderr);
    const reviewSaved = JSON.parse(fs.readFileSync(path.join(repo.dir, '.diffpact/review.json'), 'utf8'));
    assert.equal(reviewSaved.reviewer_session.session_id, 'thread-codex-777');
  } finally {
    repo.cleanup();
  }
});

test('Adapter 4 (Gemini CLI, Antigravity agy, and agy-worker patch gate): strict JSON stdout & symlink/path patch checks', () => {
  const repo = setupAdapterRepo();
  try {
    // 4A. Antigravity (agy) camelCase hooks
    const agyStart = handleAgyHook(
      { hookEventName: 'SessionStart', workspacePaths: [repo.dir] },
      repo.contractPath,
      repo.dir
    );
    assert.equal(agyStart.exitCode, 0);
    assert.ok(JSON.parse(agyStart.stdout ?? '{}').injectSteps);

    const agyDeny = handleAgyHook(
      {
        hookEventName: 'PreToolUse',
        workspacePaths: [repo.dir],
        toolCall: { name: 'write_to_file', args: { TargetFile: 'package.json' } }
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(JSON.parse(agyDeny.stdout ?? '{}').decision, 'deny');

    const agyStopContinue = handleAgyHook(
      {
        hookEventName: 'Stop',
        workspacePaths: [repo.dir],
        continuationActive: false,
        terminationReason: 'NO_TOOL_CALL'
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(JSON.parse(agyStopContinue.stdout ?? '{}').decision, 'continue');

    // 4B. Gemini CLI snake_case hooks (stdout must ALWAYS parse as clean JSON)
    const gemDeny = handleGeminiCliHook(
      {
        hook_event_name: 'BeforeTool',
        tool_name: 'write_file',
        tool_input: { file_path: 'migrations/003.sql' },
        cwd: repo.dir
      },
      repo.contractPath,
      repo.dir
    );
    assert.equal(gemDeny.exitCode, 0);
    assert.equal(JSON.parse(gemDeny.stdout ?? '{}').decision, 'deny');

    // 4C. Auto-detection via CLI (`diffpact hook auto`)
    const autoProc = spawnSync(
      process.execPath,
      [CLI_BIN, '--contract', repo.contractPath, 'hook', 'auto'],
      {
        cwd: repo.dir,
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          workspacePaths: [repo.dir],
          toolCall: { name: 'write_to_file', args: { TargetFile: 'src/allowed/ok.ts' } }
        }),
        encoding: 'utf8'
      }
    );
    assert.equal(autoProc.status, 0);
    assert.equal(JSON.parse(autoProc.stdout).decision, 'allow');

    // 4D. Unattended agy-worker --diff verification
    const emptyPatchFile = path.join(repo.dir, '.diffpact/empty-agy.diff');
    fs.writeFileSync(emptyPatchFile, '\n');
    assert.equal(
      verifyAgyWorkerPatch({ contractPath: repo.contractPath, patchPath: emptyPatchFile, cwd: repo.dir }).exitCode,
      2
    );

    const goodPatchFile = path.join(repo.dir, '.diffpact/good-agy.diff');
    fs.writeFileSync(
      goodPatchFile,
      [
        'AD src/allowed/index.ts',
        'diff --git a/src/allowed/index.ts b/src/allowed/index.ts',
        '--- a/src/allowed/index.ts',
        '+++ b/src/allowed/index.ts',
        '@@ -1 +1 @@',
        '-export const v = 1;',
        '+export const v = 3;'
      ].join('\n')
    );
    assert.equal(
      verifyAgyWorkerPatch({ contractPath: repo.contractPath, patchPath: goodPatchFile, cwd: repo.dir }).exitCode,
      0
    );

    const symlinkPatchFile = path.join(repo.dir, '.diffpact/sym-agy.diff');
    fs.writeFileSync(
      symlinkPatchFile,
      [
        'A  src/allowed/sym',
        'diff --git a/src/allowed/sym b/src/allowed/sym',
        'new file mode 120000',
        '--- /dev/null',
        '+++ b/src/allowed/sym',
        '@@ -0,0 +1 @@',
        '+/etc/shadow'
      ].join('\n')
    );
    const symCheck = verifyAgyWorkerPatch({
      contractPath: repo.contractPath,
      patchPath: symlinkPatchFile,
      cwd: repo.dir
    });
    assert.equal(symCheck.exitCode, 1);

    const submodPatchFile = path.join(repo.dir, '.diffpact/submod-agy.diff');
    fs.writeFileSync(
      submodPatchFile,
      [
        'diff --git a/src/allowed/ext b/src/allowed/ext',
        'new file mode 160000',
        '--- /dev/null',
        '+++ b/src/allowed/ext',
        '@@ -0,0 +1 @@',
        '+Subproject commit ' + 'b'.repeat(40)
      ].join('\n')
    );
    assert.equal(
      verifyAgyWorkerPatch({ contractPath: repo.contractPath, patchPath: submodPatchFile, cwd: repo.dir }).exitCode,
      1
    );
  } finally {
    repo.cleanup();
  }
});

test('Adapter security & protocol regressions: inline script/glob shell guards, NotebookEdit, Codex Stop & dirty reviewer, agy error envelopes, and print-config', () => {
  const repo = setupAdapterRepo();
  try {
    // 1. HIGH-02 & H3: Inline python/node scripts & glob prefix rm + .diffpact tampering blocked in PreToolUse
    for (const badCmd of [
      `python3 -c "open('migrations/001.sql', 'w').write('x')"`,
      `node -e "require('fs').writeFileSync('package.json', '{}')"`,
      `rm migrations/001.sql`,
      `rm -rf .diffpact/reviews`,
      `echo '#!/bin/sh' > .git/hooks/pre-commit`
    ]) {
      const res = handleClaudeCodeHook(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: badCmd }, cwd: repo.dir },
        repo.contractPath,
        repo.dir
      );
      assert.equal(res.exitCode, 2, `Expected Bash command to be blocked: ${badCmd}`);
    }

    // Read-only test runners (`node --test`) are NOT false-positived
    const safeCmd = handleClaudeCodeHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'node --test src/allowed/index.ts' }, cwd: repo.dir },
      repo.contractPath,
      repo.dir
    );
    assert.equal(safeCmd.exitCode, 0);

    // 2. H2: Claude NotebookEdit blocked on forbidden path
    const nbDeny = handleClaudeCodeHook(
      { hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: 'migrations/bad.ipynb' }, cwd: repo.dir },
      repo.contractPath,
      repo.dir
    );
    assert.equal(nbDeny.exitCode, 2);

    // 3. M1: Interrupted Stop turn (2 blocks) resets cleanly when a fresh turn starts (stop_hook_active=false)
    for (let i = 1; i <= 2; i++) {
      assert.equal(
        handleClaudeCodeHook(
          { hook_event_name: 'Stop', session_id: 'sess-reset', stop_hook_active: i > 1, cwd: repo.dir },
          repo.contractPath,
          repo.dir
        ).exitCode,
        2
      );
    }
    // Fresh turn (`stop_hook_active: false`) + 2 continuations still all block (3 full blocks before cap)
    for (let i = 1; i <= 3; i++) {
      assert.equal(
        handleClaudeCodeHook(
          { hook_event_name: 'Stop', session_id: 'sess-reset', stop_hook_active: i > 1, cwd: repo.dir },
          repo.contractPath,
          repo.dir
        ).exitCode,
        2
      );
    }

    // 4. H1 & M2: Codex Stop hook blocks unverified repo; string tool_input & Move to header checked
    assert.equal(
      handleCodexHook({ hook_event_name: 'Stop', session_id: 'codex-s1', cwd: repo.dir }, repo.contractPath, repo.dir).exitCode,
      2
    );
    const movePatch = '*** Begin Patch\n*** Update File: src/allowed/index.ts\n*** Move to: migrations/sneak.ts\n*** End Patch';
    assert.equal(
      handleCodexHook({ hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: movePatch, cwd: repo.dir }, repo.contractPath, repo.dir).exitCode,
      2
    );

    // 5. H6: Antigravity agy missing-contract error envelopes match per-event schema (`Stop` -> `continue`, `SessionStart` -> `injectSteps`)
    const missingContract = path.join(repo.dir, '.diffpact/nonexistent.json');
    const agyMissingStop = handleAgyHook({ hookEventName: 'stop', workspacePaths: [repo.dir] }, missingContract, repo.dir);
    assert.equal(JSON.parse(agyMissingStop.stdout ?? '{}').decision, 'continue');
    const agyMissingStart = handleAgyHook({ hookEventName: 'sessionStart', workspacePaths: [repo.dir] }, missingContract, repo.dir);
    assert.ok(JSON.parse(agyMissingStart.stdout ?? '{}').injectSteps);

    // 6. CLI `print-config` outputs valid JSON for all 4 targets
    for (const target of ['claude-code', 'codex', 'gemini', 'agy']) {
      const cfgProc = spawnSync(process.execPath, [CLI_BIN, 'print-config', target], { cwd: repo.dir, encoding: 'utf8' });
      assert.equal(cfgProc.status, 0);
      assert.ok(JSON.parse(cfgProc.stdout));
    }
  } finally {
    repo.cleanup();
  }
});

