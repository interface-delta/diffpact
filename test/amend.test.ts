import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  amendContract,
  readAmendmentHistory,
  type ContractAmendmentEntry
} from '../src/amend.ts';
import { canonicalSha256 } from '../src/canonical-json.ts';
import { validateContract } from '../src/schema.ts';
import { resolveWritableTmpDir } from '../src/runner.ts';
import { runVerify } from '../src/verify.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_STALE,
  EXIT_VIOLATION
} from '../src/types.ts';

function createTempGitRepo(prefix = 'diffpact-amend-'): {
  dir: string;
  startingSha: string;
  cleanup: () => void;
} {
  const baseTmp = resolveWritableTmpDir();
  const dir = fs.mkdtempSync(path.join(baseTmp, prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test Runner'], { cwd: dir });

  fs.mkdirSync(path.join(dir, 'src/allowed'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src/extra'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src/shared'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'migrations'), { recursive: true });

  fs.writeFileSync(path.join(dir, 'src/allowed/app.ts'), 'export const app = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/extra/helper.ts'), 'export const helper = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/shared/types.ts'), 'export type Id = string;\n');
  fs.writeFileSync(path.join(dir, 'migrations/0001_init.sql'), '-- baseline\n');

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

function writeContract(
  repoDir: string,
  startingSha: string,
  overrides: Record<string, unknown> = {}
): string {
  const contract = validateContract({
    schema_version: 'diffpact-contract-v0.1',
    task_id: 'task-amend-01',
    task_type: 'coding',
    mission: 'Test contract amendments safely',
    starting_sha: startingSha,
    worktree: {
      path: fs.realpathSync(repoDir),
      require_clean_start: true,
      require_clean_end: true
    },
    allowed_paths: ['src/allowed/**'],
    read_only_paths: ['src/shared/**'],
    forbidden_paths: ['migrations/**'],
    required_checks: [
      {
        id: 'unit',
        command: `node -e "console.log('Tests 2 passed (2)')"`,
        forbid_skipped: true
      }
    ],
    implementer_session: {
      agent_id: 'worker-1',
      session_id: 'sess-1',
      harness: 'manual'
    },
    ...overrides
  });

  const contractPath = path.join(repoDir, '.diffpact/contract.json');
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2) + '\n', 'utf8');
  return contractPath;
}

test('Mid-task addAllowedPaths unlocks out-of-bounds file, removes stale receipt.json, and records hash-chained amendments.jsonl', () => {
  const repo = createTempGitRepo('diffpact-amend-allow-');
  try {
    const contractPath = writeContract(repo.dir, repo.startingSha);
    const pactDir = path.dirname(contractPath);
    const receiptPath = path.join(pactDir, 'receipt.json');
    const amendmentsPath = path.join(pactDir, 'amendments.jsonl');

    // Empty history before any amendments
    const emptyHistory = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(emptyHistory.valid, true);
    assert.deepEqual(emptyHistory.entries, []);

    const initialContract = validateContract(JSON.parse(fs.readFileSync(contractPath, 'utf8')));
    const initialSha = canonicalSha256('diffpact/contract/v0.1', initialContract);

    // Commit changes to both an allowed file and an out-of-bounds file
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/app.ts'), 'export const app = 2;\n');
    fs.writeFileSync(path.join(repo.dir, 'src/extra/helper.ts'), 'export const helper = 2;\n');
    execFileSync('git', ['commit', '-am', 'Edit allowed and extra helper'], { cwd: repo.dir });

    // Verification initially fails due to out-of-bounds file and writes receipt.json
    const preVerify = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(preVerify.exitCode, EXIT_VIOLATION);
    assert.ok(preVerify.receipt?.diff_summary.out_of_bounds_files.includes('src/extra/helper.ts'));
    assert.equal(fs.existsSync(receiptPath), true);

    // Amendment #1: add src/extra/** (with duplicates to verify deduplication)
    const amend1 = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'tech-lead',
      reason: 'Need to update helper module for API compatibility',
      addAllowedPaths: ['src/allowed/**', 'src/extra/**', 'src/extra/**']
    });

    assert.equal(amend1.exitCode, EXIT_PASS, amend1.error);
    assert.equal(amend1.amendmentCount, 1);
    assert.ok(amend1.entry);
    assert.equal(amend1.entry.schema_version, 'diffpact-amendment-v0.2');
    assert.equal(amend1.entry.sequence, 1);
    assert.equal(amend1.entry.authorized_by, 'tech-lead');
    assert.equal(amend1.entry.reason, 'Need to update helper module for API compatibility');
    assert.equal(amend1.entry.previous_contract_sha256, initialSha);
    assert.equal(amend1.entry.new_contract_sha256, amend1.contractSha256);
    assert.deepEqual(amend1.entry.added_allowed_paths, ['src/extra/**']);
    assert.equal(amend1.entry.added_read_only_paths, undefined);
    assert.equal(amend1.entry.added_forbidden_paths, undefined);

    // Stale receipt.json must be removed
    assert.equal(fs.existsSync(receiptPath), false);
    assert.equal(fs.existsSync(amendmentsPath), true);

    // Updated contract has deduplicated allowed_paths
    const updated1 = validateContract(JSON.parse(fs.readFileSync(contractPath, 'utf8')));
    assert.deepEqual(updated1.allowed_paths, ['src/allowed/**', 'src/extra/**']);
    assert.equal(canonicalSha256('diffpact/contract/v0.1', updated1), amend1.contractSha256);

    // Re-running verification now passes!
    const postVerify = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(postVerify.exitCode, EXIT_PASS);
    assert.equal(fs.existsSync(receiptPath), true);

    // Amendment #2: add read-only and forbidden paths to verify hash chaining across multiple entries
    const amend2 = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'security-reviewer',
      reason: 'Lock down docs and secrets directories',
      addReadOnlyPaths: ['docs/**', 'src/shared/**'],
      addForbiddenPaths: ['secrets/**', 'migrations/**']
    });

    assert.equal(amend2.exitCode, EXIT_PASS, amend2.error);
    assert.equal(amend2.amendmentCount, 2);
    assert.ok(amend2.entry);
    assert.equal(amend2.entry.sequence, 2);
    assert.equal(amend2.entry.previous_contract_sha256, amend1.contractSha256);
    assert.deepEqual(amend2.entry.added_read_only_paths, ['docs/**']);
    assert.deepEqual(amend2.entry.added_forbidden_paths, ['secrets/**']);
    assert.equal(fs.existsSync(receiptPath), false);

    // Verify full amendment history chain
    const history = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(history.valid, true, history.error);
    assert.equal(history.entries.length, 2);
    assert.equal(history.entries[0]?.sequence, 1);
    assert.equal(history.entries[1]?.sequence, 2);
    assert.equal(
      history.entries[1]?.previous_contract_sha256,
      history.entries[0]?.new_contract_sha256
    );
  } finally {
    repo.cleanup();
  }
});

test('Sequential worktree rebase updates starting_sha cleanly when main advances and returns EXIT_STALE for nonexistent SHA', () => {
  const repo = createTempGitRepo('diffpact-amend-rebase-');
  try {
    // Create feature branch from initial main
    execFileSync('git', ['checkout', '-b', 'feat/work'], { cwd: repo.dir });
    const contractPath = writeContract(repo.dir, repo.startingSha, {
      worktree: {
        branch: 'feat/work',
        path: fs.realpathSync(repo.dir),
        require_clean_start: true,
        require_clean_end: true
      }
    });

    // Make feature commit on feat/work
    fs.writeFileSync(path.join(repo.dir, 'src/allowed/app.ts'), 'export const app = 10;\n');
    execFileSync('git', ['commit', '-am', 'Feature work'], { cwd: repo.dir });
    assert.equal(runVerify({ contractPath, cwd: repo.dir }).exitCode, EXIT_PASS);

    // Advance main with a new unrelated commit
    execFileSync('git', ['checkout', 'main'], { cwd: repo.dir });
    fs.writeFileSync(path.join(repo.dir, 'migrations/0002_upstream.sql'), '-- upstream change\n');
    execFileSync('git', ['add', 'migrations/0002_upstream.sql'], { cwd: repo.dir });
    execFileSync('git', ['commit', '-m', 'Advance main'], { cwd: repo.dir });
    const newMainSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo.dir,
      encoding: 'utf8'
    }).trim();

    // Rebase feat/work onto updated main
    execFileSync('git', ['checkout', 'feat/work'], { cwd: repo.dir });
    execFileSync('git', ['rebase', 'main'], { cwd: repo.dir });

    // Before amending starting_sha, diff from old startingSha includes upstream migrations/ change
    const beforeAmend = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(beforeAmend.exitCode, EXIT_VIOLATION);

    // Attempting to update starting_sha to a nonexistent commit returns EXIT_STALE without mutating contract
    const contractBeforeStale = fs.readFileSync(contractPath, 'utf8');
    const staleRes = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'integrator',
      reason: 'Invalid rebase target',
      updateStartingSha: '0000000000000000000000000000000000000000'
    });
    assert.equal(staleRes.exitCode, EXIT_STALE);
    assert.equal(fs.readFileSync(contractPath, 'utf8'), contractBeforeStale);

    // Amend starting_sha to the new main SHA
    const rebaseAmend = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'integrator',
      reason: 'Rebased feat/work onto updated main',
      updateStartingSha: newMainSha
    });
    assert.equal(rebaseAmend.exitCode, EXIT_PASS, rebaseAmend.error);
    assert.equal(rebaseAmend.amendmentCount, 1);
    assert.equal(rebaseAmend.entry?.previous_starting_sha, repo.startingSha);
    assert.equal(rebaseAmend.entry?.new_starting_sha, newMainSha);

    // Verification now passes cleanly against the new starting_sha!
    const afterAmend = runVerify({ contractPath, cwd: repo.dir });
    assert.equal(afterAmend.exitCode, EXIT_PASS);

    const history = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(history.valid, true);
    assert.equal(history.entries.length, 1);
    assert.equal(history.entries[0]?.new_starting_sha, newMainSha);
  } finally {
    repo.cleanup();
  }
});

test('Rejects research-task write enlargement, path-traversal globs, missing metadata, no-op amendments, and detects tampered amendments.jsonl', () => {
  const repo = createTempGitRepo('diffpact-amend-guards-');
  try {
    // 1. Research contract cannot be granted allowed_paths
    const researchContractPath = writeContract(repo.dir, repo.startingSha, {
      task_id: 'task-research-01',
      task_type: 'research',
      allowed_paths: [],
      allow_no_checks: true,
      required_checks: []
    });

    const researchBefore = fs.readFileSync(researchContractPath, 'utf8');
    const researchRes = amendContract({
      contractPath: researchContractPath,
      cwd: repo.dir,
      authorizedBy: 'reviewer',
      reason: 'Attempt to grant write paths to research task',
      addAllowedPaths: ['src/allowed/**']
    });
    assert.equal(researchRes.exitCode, EXIT_VIOLATION);
    assert.equal(fs.readFileSync(researchContractPath, 'utf8'), researchBefore);

    // 2. Switch to a coding contract for remaining guard checks
    const contractPath = writeContract(repo.dir, repo.startingSha);
    const snapshot = fs.readFileSync(contractPath, 'utf8');

    // Missing/blank authorizedBy or reason -> EXIT_VIOLATION
    const missingAuth = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: '   ',
      reason: 'Valid reason',
      addAllowedPaths: ['src/extra/**']
    });
    assert.equal(missingAuth.exitCode, EXIT_VIOLATION);

    const missingReason = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: '',
      addAllowedPaths: ['src/extra/**']
    });
    assert.equal(missingReason.exitCode, EXIT_VIOLATION);

    // No mutation provided -> EXIT_INCOMPLETE
    const noMutation = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'Forgot to pass changes'
    });
    assert.equal(noMutation.exitCode, EXIT_INCOMPLETE);

    // Pure duplicate path / identical starting_sha -> EXIT_INCOMPLETE
    const noOpDuplicate = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'Duplicate path only',
      addAllowedPaths: ['src/allowed/**'],
      updateStartingSha: repo.startingSha
    });
    assert.equal(noOpDuplicate.exitCode, EXIT_INCOMPLETE);

    // Path traversal globs -> EXIT_VIOLATION and contract untouched
    const traversalAllowed = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'Attempt escape in allowed_paths',
      addAllowedPaths: ['../escape/**']
    });
    assert.equal(traversalAllowed.exitCode, EXIT_VIOLATION);

    const traversalForbidden = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'Attempt escape in forbidden_paths',
      addForbiddenPaths: ['a/../../outside']
    });
    assert.equal(traversalForbidden.exitCode, EXIT_VIOLATION);

    assert.equal(fs.readFileSync(contractPath, 'utf8'), snapshot);

    // 3. Create two valid amendments, then test tampering detection in readAmendmentHistory
    const ok1 = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'First valid amendment',
      addAllowedPaths: ['src/extra/**']
    });
    assert.equal(ok1.exitCode, EXIT_PASS);

    const ok2 = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'Second valid amendment',
      addForbiddenPaths: ['secrets/**']
    });
    assert.equal(ok2.exitCode, EXIT_PASS);

    const amendmentsPath = path.join(path.dirname(contractPath), 'amendments.jsonl');
    const originalLog = fs.readFileSync(amendmentsPath, 'utf8');
    const lines = originalLog.trim().split('\n');
    assert.equal(lines.length, 2);

    // 3a. Tamper with entry #1's reason without updating entry_sha256 -> entry_sha256 mismatch
    const entry1 = JSON.parse(lines[0]!) as ContractAmendmentEntry;
    const tamperedEntry1: ContractAmendmentEntry = { ...entry1, reason: 'Tampered reason' };
    fs.writeFileSync(
      amendmentsPath,
      [JSON.stringify(tamperedEntry1), lines[1]!].join('\n') + '\n',
      'utf8'
    );
    const tamperHashRes = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(tamperHashRes.valid, false);
    assert.match(tamperHashRes.error ?? '', /entry_sha256 mismatch/);

    // Attempting a new amendment against a tampered log is rejected with EXIT_VIOLATION
    const blockedAmend = amendContract({
      contractPath,
      cwd: repo.dir,
      authorizedBy: 'lead',
      reason: 'Should fail on tampered log',
      addAllowedPaths: ['src/more/**']
    });
    assert.equal(blockedAmend.exitCode, EXIT_VIOLATION);

    // 3b. Tamper with entry #2's previous_contract_sha256 AND recompute its entry_sha256 -> broken hash chain
    const entry2 = JSON.parse(lines[1]!) as ContractAmendmentEntry;
    const { entry_sha256: _ignored, ...entry2Body } = entry2;
    const forgedBody = {
      ...entry2Body,
      previous_contract_sha256: 'f'.repeat(64)
    };
    const forgedEntry2: ContractAmendmentEntry = {
      ...forgedBody,
      entry_sha256: canonicalSha256('diffpact/amendment/v0.2', forgedBody)
    };
    fs.writeFileSync(
      amendmentsPath,
      [lines[0]!, JSON.stringify(forgedEntry2)].join('\n') + '\n',
      'utf8'
    );
    const brokenChainRes = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(brokenChainRes.valid, false);
    assert.match(brokenChainRes.error ?? '', /hash chain broken/);

    // 3c. Delete first line so sequence starts at 2 -> invalid sequence detected
    fs.writeFileSync(amendmentsPath, lines[1]! + '\n', 'utf8');
    const deletedFirstRes = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(deletedFirstRes.valid, false);
    assert.match(deletedFirstRes.error ?? '', /invalid sequence/);

    // Restore original log and confirm history is valid again
    fs.writeFileSync(amendmentsPath, originalLog, 'utf8');
    const restoredRes = readAmendmentHistory(contractPath, repo.dir);
    assert.equal(restoredRes.valid, true);
    assert.equal(restoredRes.entries.length, 2);
  } finally {
    repo.cleanup();
  }
});
