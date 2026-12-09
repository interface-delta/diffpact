import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { installHarnessHooks, runDoctor } from '../src/doctor.ts';
import { resolveWritableTmpDir } from '../src/runner.ts';

test('doctor probes synthetic harness binaries and installHarnessHooks merges idempotently without erasing user settings', () => {
  const baseTmp = resolveWritableTmpDir();
  const dir = fs.mkdtempSync(path.join(baseTmp, 'diffpact-doctor-'));
  const binDir = path.join(dir, 'mock-bin');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  try {
    for (const [name, ver] of [
      ['claude', '2.1.332'],
      ['codex', 'codex-cli 0.172.0'],
      ['agy', '1.5.18'],
      ['vb', 'board 0.56.1']
    ] as const) {
      const p = path.join(binDir, name);
      fs.writeFileSync(p, `#!/bin/sh\necho "${ver}"\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(binDir, 'agy-worker'), `#!/bin/sh\nexit 0\n`, { mode: 0o755 });

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'doc@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Doc'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    // Pre-populate .claude/settings.json with user's custom model & non-diffpact hook
    fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.claude/settings.json'),
      JSON.stringify(
        {
          model: 'sonnet',
          permissions: { allow: ['Read'] },
          hooks: {
            PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'echo custom' }] }]
          }
        },
        null,
        2
      )
    );

    const firstInstall = installHarnessHooks({
      target: 'claude-code',
      cwd: repoDir,
      excludeInGitInfo: true
    });
    assert.equal(firstInstall.merged, true);

    // Calling a second time must be idempotent (no duplicate diffpact entries)
    installHarnessHooks({ target: 'claude-code', cwd: repoDir, excludeInGitInfo: true });

    const parsedClaude = JSON.parse(fs.readFileSync(path.join(repoDir, '.claude/settings.json'), 'utf8'));
    assert.equal(parsedClaude.model, 'sonnet');
    assert.equal(parsedClaude.hooks.PreToolUse.length, 2);

    // Also test codex, gemini, agy creation
    for (const target of ['codex', 'gemini', 'agy'] as const) {
      const r = installHarnessHooks({ target, cwd: repoDir, excludeInGitInfo: true });
      assert.equal(r.created, true);
    }

    const doc = runDoctor({
      cwd: repoDir,
      env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` }
    });
    assert.equal(doc.ok, true);
    assert.equal(doc.insideGitRepo, true);
    assert.equal(doc.diffpactExcludedInGit, true);
    assert.equal(doc.harnesses.find((h) => h.id === 'claude-code')?.installed, true);
    assert.equal(doc.harnesses.find((h) => h.id === 'codex')?.installed, true);
    assert.equal(doc.harnesses.find((h) => h.id === 'agy')?.installed, true);
    assert.equal(doc.harnesses.find((h) => h.id === 'agy-worker')?.installed, true);
    assert.equal(doc.harnesses.find((h) => h.id === 'vercel-board')?.installed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
