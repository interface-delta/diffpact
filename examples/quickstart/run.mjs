#!/usr/bin/env node
/**
 * 30-second self-contained quickstart demonstrating diffpact end-to-end on a
 * temporary local Git repository (zero network calls, zero external dependencies).
 *
 * Run: npm run quickstart   (or: node examples/quickstart/run.mjs)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '../..');
const diffpactBin = path.join(pkgRoot, 'bin/diffpact.mjs');
const emitJson = process.argv.includes('--json');

function resolveWritableTmpDir() {
  for (const dir of new Set([os.tmpdir(), '/var/tmp', '/tmp'])) {
    try {
      if (fs.statSync(dir).isDirectory()) {
        fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
        return dir;
      }
    } catch {
      // try next candidate
    }
  }
  return os.tmpdir();
}

const baseTmp = resolveWritableTmpDir();
const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(baseTmp, 'diffpact-quickstart-')));

const transcript = [];

function git(args) {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
}

function runDiffpact(args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, [diffpactBin, ...args], {
    cwd: repoDir,
    env,
    encoding: 'utf8'
  });
  return {
    exitCode: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim()
  };
}

function logStep(step, title, cmdDisplay, result) {
  transcript.push({
    step,
    title,
    command: cmdDisplay,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr
  });
  if (emitJson) return;

  console.log(`\n━━━ Step ${step}: ${title} ━━━`);
  console.log(`$ ${cmdDisplay}`);
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.log(result.stderr);
  console.log(`→ exit code: ${result.exitCode}`);
}

try {
  // Seed a realistic, tiny billing repo
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Demo Author']);
  git(['config', 'user.email', 'demo@example.com']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'migrations'), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, 'src/pricing.mjs'),
    `export function applyDiscount(cents, percent) {\n  return Math.round(cents * (1 - percent / 100));\n}\n`
  );
  fs.writeFileSync(
    path.join(repoDir, 'test/pricing.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { applyDiscount } from '../src/pricing.mjs';\n\ntest('applies percentage discount', () => {\n  assert.equal(applyDiscount(1000, 10), 900);\n});\n`
  );
  fs.writeFileSync(
    path.join(repoDir, 'migrations/0001_billing.sql'),
    `CREATE TABLE invoices (id TEXT PRIMARY KEY, total_cents INTEGER NOT NULL);\n`
  );
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'billing-demo', version: '1.0.0', type: 'module' }, null, 2) + '\n'
  );

  git(['add', '.']);
  git(['commit', '-m', 'chore: initial billing repo']);

  // Step 1: Pin the task contract
  const initArgs = [
    'init',
    '--task-id',
    'fix-discount-bounds',
    '--mission',
    'Clamp discount percentage to [0, 100] without touching migrations',
    '--allow',
    'src/pricing.mjs',
    '--allow',
    'test/pricing.test.mjs',
    '--forbid',
    'migrations/**',
    '--forbid',
    'package.json',
    '--check',
    'unit=node --test test/pricing.test.mjs',
    '--implementer',
    'codex-worker:sess-01:codex'
  ];
  const s1 = runDiffpact(initArgs);
  logStep(
    1,
    'Pin Task Contract (SHA-pinned allowlist + forbidden migrations)',
    'diffpact init --task-id fix-discount-bounds --allow src/pricing.mjs --allow test/pricing.test.mjs --forbid "migrations/**" --check "unit=node --test test/pricing.test.mjs" --implementer "codex-worker:sess-01:codex"',
    s1
  );
  if (s1.exitCode !== 0) throw new Error('Expected Step 1 init to pass');

  // Step 2: Collateral edit attack on forbidden migration file -> EXIT 1
  fs.writeFileSync(
    path.join(repoDir, 'src/pricing.mjs'),
    `export function applyDiscount(cents, percent) {\n  const clamped = Math.min(100, Math.max(0, percent));\n  return Math.round(cents * (1 - clamped / 100));\n}\n`
  );
  fs.appendFileSync(
    path.join(repoDir, 'migrations/0001_billing.sql'),
    `ALTER TABLE invoices ADD COLUMN discount_pct INTEGER DEFAULT 0;\n`
  );
  git(['add', '.']);
  git(['commit', '-m', 'feat: clamp discount (and sneaky migration edit)']);

  const s2 = runDiffpact(['verify']);
  logStep(
    2,
    'Worker Edits Forbidden Migration File -> Blocked (EXIT 1 VIOLATION)',
    'diffpact verify',
    s2
  );
  if (s2.exitCode !== 1) throw new Error(`Expected Step 2 exit 1, got ${s2.exitCode}`);

  // Step 3: Revert migration, but agent skips a test while exiting 0 -> EXIT 2
  git(['reset', '--hard', 'HEAD~1']);
  fs.writeFileSync(
    path.join(repoDir, 'src/pricing.mjs'),
    `export function applyDiscount(cents, percent) {\n  const clamped = Math.min(100, Math.max(0, percent));\n  return Math.round(cents * (1 - clamped / 100));\n}\n`
  );
  fs.writeFileSync(
    path.join(repoDir, 'test/pricing.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { applyDiscount } from '../src/pricing.mjs';\n\ntest('applies percentage discount', () => {\n  assert.equal(applyDiscount(1000, 10), 900);\n});\n\ntest.skip('clamps negative discounts to 0%', () => {\n  assert.equal(applyDiscount(1000, -25), 1000);\n});\n`
  );
  git(['add', '.']);
  git(['commit', '-m', 'feat: clamp discount (with skipped edge-case test)']);

  const s3 = runDiffpact(['verify']);
  logStep(
    3,
    'Skipped Test Exits 0, Caught as No Silent Zero (EXIT 2 INCOMPLETE)',
    'diffpact verify',
    s3
  );
  if (s3.exitCode !== 2) throw new Error(`Expected Step 3 exit 2, got ${s3.exitCode}`);

  // Step 4: Clean bounded fix + full tests -> verify PASS, status warns review missing
  fs.writeFileSync(
    path.join(repoDir, 'test/pricing.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { applyDiscount } from '../src/pricing.mjs';\n\ntest('applies percentage discount', () => {\n  assert.equal(applyDiscount(1000, 10), 900);\n});\n\ntest('clamps negative and >100% discounts', () => {\n  assert.equal(applyDiscount(1000, -25), 1000);\n  assert.equal(applyDiscount(1000, 150), 0);\n});\n`
  );
  git(['add', '.']);
  git(['commit', '-m', 'test: enable discount clamping edge cases']);

  const s4 = runDiffpact(['verify']);
  logStep(4, 'Clean Bounded Commit Passes Verification (EXIT 0)', 'diffpact verify', s4);
  if (s4.exitCode !== 0) throw new Error(`Expected Step 4 exit 0, got ${s4.exitCode}`);

  const s5 = runDiffpact(['status']);
  logStep(5, 'Status Explicitly Flags Missing Review Before Merge', 'diffpact status', s5);

  // Step 6: Worker tries to self-certify its own commit -> Blocked (EXIT 1)
  const diffMeta = runDiffpact(['--json', 'diff']);
  const diffSha = JSON.parse(diffMeta.stdout).raw_diff_sha256;
  const shortDiffSha = diffSha.slice(0, 16);

  const s6 = runDiffpact([
    'review',
    '--reviewer',
    'codex-worker:sess-01:codex',
    '--verdict',
    'approve',
    '--diff-sha',
    shortDiffSha,
    '--summary',
    'Looks good to me!'
  ]);
  logStep(
    6,
    'Self-Certification Attempt Blocked (EXIT 1 VIOLATION)',
    `diffpact review --reviewer "codex-worker:sess-01:codex" --verdict approve --diff-sha ${shortDiffSha} --summary "Looks good to me!"`,
    s6
  );
  if (s6.exitCode !== 1) throw new Error(`Expected Step 6 exit 1, got ${s6.exitCode}`);

  // Step 7: Independent reviewer inspects primary raw diff & signs HMAC diff-SHA review
  const reviewSecret = 'demo-orchestrator-hmac-secret';
  const s7Diff = runDiffpact(['diff']);
  logStep(7, 'Independent Reviewer Inspects Primary Raw Git Diff', 'diffpact diff', s7Diff);

  const s8 = runDiffpact(
    [
      'review',
      '--reviewer',
      'claude-reviewer:sess-99:claude-code',
      '--verdict',
      'approve',
      '--diff-sha',
      shortDiffSha,
      '--summary',
      'Inspected raw diff; clamping logic and bounds tests verified.'
    ],
    { DIFFPACT_REVIEWER_SECRET: reviewSecret }
  );
  logStep(
    8,
    'Independent Diff-SHA + HMAC Review Recorded (EXIT 0)',
    `diffpact review --reviewer "claude-reviewer:sess-99:claude-code" --verdict approve --diff-sha ${shortDiffSha} --summary "Inspected raw diff; clamping logic and bounds tests verified."`,
    s8
  );
  if (s8.exitCode !== 0) throw new Error(`Expected Step 8 exit 0, got ${s8.exitCode}`);

  const s9 = runDiffpact(['status', '--require-review'], {
    DIFFPACT_REVIEWER_SECRET: reviewSecret
  });
  logStep(
    9,
    'Final Merge Gate Passes (Verified + Independently Reviewed)',
    'diffpact status --require-review',
    s9
  );
  if (s9.exitCode !== 0) throw new Error(`Expected Step 9 exit 0, got ${s9.exitCode}`);

  if (emitJson) {
    console.log(JSON.stringify({ ok: true, shortDiffSha, steps: transcript }, null, 2));
  } else {
    console.log('\nQuickstart complete: all 9 contract, boundary, skip, and review gates verified.');
  }
} finally {
  fs.rmSync(repoDir, { recursive: true, force: true });
}
