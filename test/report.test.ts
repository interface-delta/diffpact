import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appendLedgerEvent, generateTaskReport, readLedgerEvents } from '../src/report.ts';
import type { LedgerEventKind } from '../src/report.ts';
import { canonicalSha256 } from '../src/canonical-json.ts';
import { validateContract } from '../src/schema.ts';
import { resolveWritableTmpDir } from '../src/runner.ts';
import type { ReviewAttestationV01, VerificationReceiptV01 } from '../src/types.ts';

function fixture(t: TestContext) {
  const cwd = fs.mkdtempSync(path.join(resolveWritableTmpDir(), 'diffpact-report-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const contractPath = '.diffpact/contract.json';
  const pactDir = path.join(cwd, '.diffpact');
  fs.mkdirSync(pactDir);
  const contract = validateContract({
    schema_version: 'diffpact-contract-v0.1', task_id: 'report-task', task_type: 'coding',
    mission: 'Report saved evidence', starting_sha: 'a'.repeat(40), worktree: {},
    allowed_paths: ['src/**'], forbidden_paths: [],
    required_checks: [{ id: 'unit', command: 'node --test' }],
    implementer_session: { agent_id: 'author', session_id: 'author-session', harness: 'codex' }
  });
  function write(name: string, value: unknown) {
    const file = path.join(pactDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  write('contract.json', contract);
  const receipt: VerificationReceiptV01 = {
    schema_version: 'diffpact-receipt-v0.1', receipt_sha256: 'b'.repeat(64),
    contract_sha256: canonicalSha256('diffpact/contract/v0.1', contract),
    task_id: contract.task_id, verified_at: '2026-01-01T00:00:00.000Z',
    starting_sha: contract.starting_sha, candidate_sha: 'c'.repeat(40), raw_diff_sha256: 'd'.repeat(64),
    branch: 'feature', worktree_path: cwd, working_tree_clean: true, status: 'pass', exit_code: 0,
    diff_summary: { changed_files: [{ status: 'M', path: 'src/report.ts' }], untracked_files: [], out_of_bounds_files: [] },
    version_assertions_ok: true, interfacedelta_lockfile_ok: null, subcontracts_checked: 0,
    checks: [{ id: 'unit', command: 'node --test', exit_code: 0, skipped_count: 0, duration_ms: 42,
      stdout_sha256: 'e'.repeat(64), stderr_sha256: 'f'.repeat(64) }], violations: []
  };
  const review: ReviewAttestationV01 = {
    schema_version: 'diffpact-review-v0.1', review_sha256: '1'.repeat(64),
    contract_sha256: receipt.contract_sha256, receipt_sha256: receipt.receipt_sha256,
    task_id: contract.task_id, starting_sha: contract.starting_sha, candidate_sha: receipt.candidate_sha,
    raw_diff_sha256: receipt.raw_diff_sha256, evidence_lineage_id: 'independent', inspected_raw_diff: true,
    implementer_session: contract.implementer_session,
    reviewer_session: { agent_id: 'reviewer', session_id: 'review-session', harness: 'claude-code' },
    verdict: 'approve', findings: [], summary: 'Reviewed', reviewed_at: receipt.verified_at
  };
  return { cwd, contractPath, pactDir, contract, receipt, review, write };
}

test('ledger round-trips every event kind, preserves timestamps and appends JSONL', (t) => {
  const f = fixture(t);
  assert.deepEqual(readLedgerEvents(f.contractPath, f.cwd), []);
  const kinds: LedgerEventKind[] = ['verify', 'review', 'amend', 'delegate', 'status'];
  const records = kinds.map((kind) => appendLedgerEvent(f.contractPath, {
    kind, task_id: f.contract.task_id, exit_code: 0, summary: 'line one\nline two',
    timestamp: '2026-01-01T00:00:00.000Z', artifact_sha256: 'a'.repeat(64)
  }, f.cwd));
  assert.deepEqual(readLedgerEvents(path.join(f.cwd, f.contractPath)), records);
  const bytes = fs.readFileSync(path.join(f.pactDir, 'ledger.jsonl'), 'utf8');
  assert.equal(bytes.trim().split('\n').length, 5);
  fs.writeFileSync(path.join(f.pactDir, 'ledger.jsonl'), bytes.trimEnd());
  const before = Date.now();
  const generated = appendLedgerEvent(f.contractPath, { kind: 'status', task_id: 'task', exit_code: 2, summary: '' }, f.cwd);
  assert.ok(Date.parse(generated.timestamp) >= before);
  assert.ok(Date.parse(generated.timestamp) <= Date.now());
  assert.equal(readLedgerEvents(f.contractPath, f.cwd).length, 6);
  assert.equal(generated.artifact_sha256, undefined);
});

test('ledger creates its directory and handles blank lines and malformed records', (t) => {
  const f = fixture(t);
  const nested = 'nested/pact/contract.json';
  appendLedgerEvent(nested, { kind: 'verify', task_id: 'task', exit_code: 1, summary: 'failed' }, f.cwd);
  assert.equal(readLedgerEvents(nested, f.cwd)[0]?.exit_code, 1);
  const ledger = path.join(f.pactDir, 'ledger.jsonl');
  fs.writeFileSync(ledger, '\r\n \n');
  assert.deepEqual(readLedgerEvents(f.contractPath, f.cwd), []);
  fs.appendFileSync(ledger, '{bad}\n');
  assert.throws(() => readLedgerEvents(f.contractPath, f.cwd), /ledger.jsonl:3: invalid JSON/);
  fs.writeFileSync(ledger, '{}\n');
  assert.throws(() => readLedgerEvents(f.contractPath, f.cwd), /Invalid ledger/);
  assert.throws(() => appendLedgerEvent(f.contractPath, {
    kind: 'status', task_id: 'task', exit_code: 0, summary: '', timestamp: 'invalid'
  }, f.cwd), /Invalid ledger/);
});

test('passing Markdown card includes receipt, required checks, reviews and amendment counts', (t) => {
  const f = fixture(t);
  f.write('receipt.json', f.receipt);
  f.write('reviews/reviewer.json', f.review);
  f.write('review.json', f.review);
  fs.writeFileSync(path.join(f.pactDir, 'amendments.jsonl'), '{"reason":"first"}\n\n{"reason":"second"}\n');
  const report = generateTaskReport({ ...f, format: 'markdown' });
  assert.equal(report.exitCode, 0);
  assert.equal(report.error, undefined);
  for (const value of ['![PASS]', 'report-task', f.contract.starting_sha, f.receipt.candidate_sha,
    f.receipt.contract_sha256, '**changed_files:** 1', 'src/report.ts', '**out_of_bounds_files:** 0',
    '| unit | 0 | 0 | 42 |', '| reviewer | claude-code | approve |', '**Amendments:** 2', 'None recorded.']) {
    assert.ok(report.output.includes(value), value);
  }
  assert.equal(report.output.split(f.review.review_sha256).length - 1, 1);
});

test('violating Markdown card reports paths and safely escapes table and prose values', (t) => {
  const f = fixture(t);
  f.receipt.status = 'violation';
  f.receipt.exit_code = 1;
  f.receipt.diff_summary.out_of_bounds_files = ['docs/secret.md'];
  f.receipt.violations = [{ code: 'OUT_OF_BOUNDS', message: '<script> | bad\nline', path: 'docs/secret.md' }];
  f.receipt.checks[0]!.exit_code = 1;
  f.receipt.checks[0]!.skipped_count = 2;
  f.review.reviewer_session.agent_id = 'a|b\nc';
  f.write('receipt.json', f.receipt);
  f.write('review.json', f.review);
  const report = generateTaskReport({ ...f, format: 'markdown' });
  assert.equal(report.exitCode, 1);
  assert.match(report.output, /!\[VIOLATION\]/);
  assert.match(report.output, /\*\*out_of_bounds_files:\*\* 1/);
  assert.match(report.output, /docs\/secret.md/);
  assert.match(report.output, /\| unit \| 1 \| 2 \| 42 \|/);
  assert.match(report.output, /a&#124;b c/);
  assert.match(report.output, /&lt;script&gt; &#124; bad line/);
  assert.ok(!report.output.includes('**Amendments:**'));
});

for (const [status, exitCode] of [['violation', 1], ['incomplete', 2], ['stale', 3]] as const) {
  test(`SARIF 2.1.0 maps ${status} violations to rules, levels and physical locations`, (t) => {
    const f = fixture(t);
    f.receipt.status = status;
    f.receipt.exit_code = exitCode;
    f.receipt.violations = [
      { code: 'BOUNDARY', message: 'Outside allowed paths', path: 'docs/a b#c.md' },
      { code: 'BOUNDARY', message: 'Another boundary issue' },
      { code: 'CHECK', message: 'Check failed' }
    ];
    f.write('receipt.json', f.receipt);
    const report = generateTaskReport({ ...f, format: 'sarif' });
    assert.equal(report.exitCode, exitCode);
    const sarif = JSON.parse(report.output);
    assert.equal(sarif.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs.length, 1);
    const run = sarif.runs[0];
    assert.deepEqual(run.tool.driver, { name: 'diffpact', version: '0.4.4', rules: [{ id: 'BOUNDARY' }, { id: 'CHECK' }] });
    assert.equal(run.results.length, 3);
    assert.equal(run.results[0].ruleId, 'BOUNDARY');
    assert.equal(run.results[0].level, exitCode === 1 ? 'error' : 'warning');
    assert.deepEqual(run.results[0].message, { text: 'Outside allowed paths' });
    assert.equal(run.results[0].locations[0].physicalLocation.artifactLocation.uri, 'docs/a%20b%23c.md');
    assert.equal(run.results[1].locations, undefined);
    assert.match(generateTaskReport({ ...f, format: 'markdown' }).output, new RegExp(`!\\[${status.toUpperCase()}\\]`));
  });
}

test('JSON combines deterministic digest, receipt, sorted reviews and counts', (t) => {
  const f = fixture(t);
  f.write('receipt.json', f.receipt);
  f.write('reviews/z.json', { ...f.review, review_sha256: '2'.repeat(64) });
  f.write('reviews/a.json', f.review);
  f.write('review.json', f.review);
  fs.writeFileSync(path.join(f.pactDir, 'amendments.jsonl'), '');
  appendLedgerEvent(f.contractPath, { kind: 'verify', task_id: 'report-task', summary: 'pass', exit_code: 0 }, f.cwd);
  const report = generateTaskReport({ ...f, format: 'json' });
  assert.equal(report.exitCode, 0);
  assert.equal(report.output, generateTaskReport({ ...f, format: 'json' }).output);
  const data = JSON.parse(report.output);
  assert.equal(data.contract_sha256, canonicalSha256('diffpact/contract/v0.1', f.contract));
  assert.equal(data.status, 'pass');
  assert.equal(data.exit_code, 0);
  assert.deepEqual(data.receipt, f.receipt);
  assert.deepEqual(data.reviews.map((r: ReviewAttestationV01) => r.review_sha256), ['1'.repeat(64), '2'.repeat(64)]);
  assert.equal(data.amendment_count, 0);
  assert.equal(data.ledger_event_count, 1);
  assert.deepEqual(JSON.parse(generateTaskReport({ ...f, format: 'sarif' }).output).runs[0].results, []);
});

test('missing optional evidence produces an INCOMPLETE report with pending checks', (t) => {
  const f = fixture(t);
  const report = generateTaskReport({ ...f, format: 'markdown' });
  assert.equal(report.exitCode, 2);
  assert.match(report.output, /!\[INCOMPLETE\]/);
  assert.match(report.output, /\| unit \| pending \|/);
  assert.match(report.output, /Missing verification receipt.json/);
  const data = JSON.parse(generateTaskReport({ ...f, format: 'json' }).output);
  assert.equal(data.receipt, null);
  assert.equal(data.candidate_sha, null);
  assert.equal(data.amendment_count, null);
  assert.equal(data.ledger_event_count, 0);
  assert.deepEqual(data.reviews, []);
});

test('legacy review fallback works even with an empty reviews directory', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.pactDir, 'reviews'));
  f.write('review.json', f.review);
  assert.deepEqual(JSON.parse(generateTaskReport({ ...f, format: 'json' }).output).reviews, [f.review]);
});

for (const file of ['contract.json', 'receipt.json', 'review.json', 'reviews/a.json', 'amendments.jsonl', 'ledger.jsonl']) {
  test(`malformed ${file} returns a diagnostic without throwing`, (t) => {
    const f = fixture(t);
    fs.mkdirSync(path.dirname(path.join(f.pactDir, file)), { recursive: true });
    fs.writeFileSync(path.join(f.pactDir, file), '{broken');
    const report = generateTaskReport({ ...f, format: 'json' });
    assert.equal(report.exitCode, 2);
    assert.equal(report.output, '');
    assert.ok(report.error?.includes(file));
  });
}

test('missing or schema-invalid contract returns INCOMPLETE and no output', (t) => {
  const f = fixture(t);
  for (const format of ['markdown', 'json', 'sarif'] as const) {
    f.write('contract.json', {});
    assert.equal(generateTaskReport({ ...f, format }).exitCode, 2);
    fs.unlinkSync(path.join(f.pactDir, 'contract.json'));
    const report = generateTaskReport({ ...f, format });
    assert.equal(report.exitCode, 2);
    assert.equal(report.output, '');
    assert.ok(report.error);
  }
});

test('basic receipt/review validation and inconsistent receipt status fail closed', (t) => {
  const f = fixture(t);
  for (const invalid of [{}, { ...f.receipt, receipt_sha256: 'invalid' }, { ...f.receipt, exit_code: 1 }]) {
    f.write('receipt.json', invalid);
    assert.equal(generateTaskReport({ ...f, format: 'json' }).exitCode, 2);
  }
  f.write('receipt.json', f.receipt);
  f.write('review.json', {});
  const report = generateTaskReport({ ...f, format: 'markdown' });
  assert.equal(report.exitCode, 2);
  assert.equal(report.output, '');
  assert.match(report.error ?? '', /Invalid diffpact review/);
});
