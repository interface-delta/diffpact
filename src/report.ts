import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, canonicalSha256 } from './canonical-json.ts';
import { validateContract, validateReceiptBasic, validateReviewBasic } from './schema.ts';
import { EXIT_INCOMPLETE } from './types.ts';
import type { ExitCode, ReviewAttestationV01 } from './types.ts';

export type LedgerEventKind = 'verify' | 'review' | 'amend' | 'delegate' | 'status';

export interface LedgerEventRecord {
  timestamp: string;
  kind: LedgerEventKind;
  task_id: string;
  exit_code: ExitCode;
  summary: string;
  artifact_sha256?: string;
}

export interface ReportOptions {
  contractPath: string;
  cwd?: string;
  format: 'markdown' | 'json' | 'sarif';
}

function pactDirectory(contractPath: string, cwd = process.cwd()): string {
  return path.dirname(path.resolve(cwd, contractPath));
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

function readJsonLines(file: string): unknown[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      throw new Error(`${file}:${index + 1}: invalid JSON`);
    }
  });
}

function validateLedgerEvent(raw: unknown): LedgerEventRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid ledger event');
  }
  const event = raw as Record<string, unknown>;
  if (
    typeof event.timestamp !== 'string' || !Number.isFinite(Date.parse(event.timestamp)) ||
    !['verify', 'review', 'amend', 'delegate', 'status'].includes(String(event.kind)) ||
    typeof event.task_id !== 'string' || !event.task_id.trim() ||
    ![0, 1, 2, 3].includes(event.exit_code as number) ||
    typeof event.summary !== 'string' ||
    (event.artifact_sha256 !== undefined &&
      (typeof event.artifact_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(event.artifact_sha256)))
  ) {
    throw new Error('Invalid ledger event fields');
  }
  return raw as LedgerEventRecord;
}

export function appendLedgerEvent(
  contractPath: string,
  event: Omit<LedgerEventRecord, 'timestamp'> & { timestamp?: string },
  cwd?: string
): LedgerEventRecord {
  const record = validateLedgerEvent({ ...event, timestamp: event.timestamp ?? new Date().toISOString() });
  const pactDir = pactDirectory(contractPath, cwd);
  fs.mkdirSync(pactDir, { recursive: true });
  const file = path.join(pactDir, 'ledger.jsonl');
  // Preserve a valid final record even when an external writer omitted its newline.
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, separator + canonicalJson(record) + '\n');
  return record;
}

export function readLedgerEvents(contractPath: string, cwd?: string): LedgerEventRecord[] {
  return readJsonLines(path.join(pactDirectory(contractPath, cwd), 'ledger.jsonl')).map(validateLedgerEvent);
}

function markdown(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\\/g, '&#92;').replace(/\|/g, '&#124;').replace(/`/g, '&#96;')
    .replace(/\*/g, '&#42;').replace(/_/g, '&#95;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;')
    .replace(/[\r\n]+/g, ' ');
}

/** Summarize persisted evidence; this does not rerun verification or the live Git status gate. */
export function generateTaskReport(options: ReportOptions): { exitCode: ExitCode; output: string; error?: string } {
  try {
    const contractAbs = path.resolve(options.cwd ?? process.cwd(), options.contractPath);
    const pactDir = path.dirname(contractAbs);
    const contract = validateContract(readJson(contractAbs));
    const contractSha256 = canonicalSha256('diffpact/contract/v0.1', contract);
    const receiptPath = path.join(pactDir, 'receipt.json');
    const receipt = fs.existsSync(receiptPath) ? validateReceiptBasic(readJson(receiptPath)) : null;
    const statuses = ['pass', 'violation', 'incomplete', 'stale'] as const;
    if (receipt && (!statuses.includes(receipt.status) || statuses[receipt.exit_code] !== receipt.status)) {
      throw new Error('Invalid receipt status or exit_code');
    }
    const exitCode = receipt?.exit_code ?? EXIT_INCOMPLETE;
    const status = receipt?.status ?? 'incomplete';
    const reviewsDir = path.join(pactDir, 'reviews');
    const reviewPaths = fs.existsSync(reviewsDir)
      ? fs.readdirSync(reviewsDir).filter((file) => file.endsWith('.json')).sort().map((file) => path.join(reviewsDir, file))
      : [];
    const legacyReview = path.join(pactDir, 'review.json');
    if (reviewPaths.length === 0 && fs.existsSync(legacyReview)) reviewPaths.push(legacyReview);
    const reviews: ReviewAttestationV01[] = [];
    const seen = new Set<string>();
    for (const file of reviewPaths) {
      const review = validateReviewBasic(readJson(file));
      if (!seen.has(review.review_sha256)) reviews.push(review);
      seen.add(review.review_sha256);
    }
    const amendmentsPath = path.join(pactDir, 'amendments.jsonl');
    const amendmentCount = fs.existsSync(amendmentsPath) ? readJsonLines(amendmentsPath).length : null;
    const ledgerCount = readLedgerEvents(options.contractPath, options.cwd).length;
    const violations = receipt?.violations ?? [];
    const summary = {
      task_id: contract.task_id,
      starting_sha: contract.starting_sha,
      candidate_sha: receipt?.candidate_sha ?? contract.candidate_sha ?? null,
      contract_sha256: contractSha256,
      status,
      exit_code: exitCode,
      receipt,
      reviews,
      amendment_count: amendmentCount,
      ledger_event_count: ledgerCount
    };

    if (options.format === 'json') {
      return { exitCode, output: canonicalJson(summary) + '\n' };
    }
    if (options.format === 'sarif') {
      const ruleIds = [...new Set(violations.map((v) => v.code))].sort();
      return {
        exitCode,
        output: canonicalJson({
          $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
          version: '2.1.0',
          runs: [{
            tool: { driver: { name: 'diffpact', version: '0.4.3', rules: ruleIds.map((id) => ({ id })) } },
            results: violations.map((v) => ({
              ruleId: v.code,
              level: exitCode === 1 ? 'error' : 'warning',
              message: { text: v.message },
              ...(v.path ? { locations: [{ physicalLocation: { artifactLocation: {
                uri: v.path.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/')
              } } }] } : {})
            }))
          }]
        }) + '\n'
      };
    }
    const colors = { pass: 'brightgreen', violation: 'red', incomplete: 'yellow', stale: 'orange' };
    const lines = [
      `## diffpact ![${status.toUpperCase()}](https://img.shields.io/badge/diffpact-${status.toUpperCase()}-${colors[status]}) — ${markdown(contract.task_id)}`,
      '',
      `**starting_sha → candidate_sha:** ${markdown(contract.starting_sha)} → ${markdown(summary.candidate_sha ?? 'pending')}`,
      '',
      `**contract_sha256:** ${contractSha256}`,
      '',
      '### Touched files',
      '',
      `**changed_files:** ${receipt?.diff_summary.changed_files.length ?? 0}`,
      ...(receipt?.diff_summary.changed_files.map((file) => `- ${markdown(file.status)}: ${markdown(file.path)}${file.old_path ? ` (from ${markdown(file.old_path)})` : ''}`) ?? []),
      '',
      `**out_of_bounds_files:** ${receipt?.diff_summary.out_of_bounds_files.length ?? 0}`,
      ...(receipt?.diff_summary.out_of_bounds_files.map((file) => `- ${markdown(file)}`) ?? []),
      '',
      '### Required checks',
      '',
      '| id | exit_code | skipped_count | duration_ms |',
      '| --- | --- | --- | --- |'
    ];
    for (const required of contract.required_checks) {
      const check = receipt?.checks.find((item) => item.id === required.id);
      lines.push(`| ${markdown(required.id)} | ${check?.exit_code ?? 'pending'} | ${check?.skipped_count ?? '—'} | ${check?.duration_ms ?? '—'} |`);
    }
    if ((contract.advisory_checks?.length ?? 0) > 0 || (receipt?.advisory_checks?.length ?? 0) > 0) {
      lines.push('', '### Advisory checks (non-blocking)', '', '| id | exit_code | skipped_count | duration_ms | note |', '| --- | --- | --- | --- | --- |');
      const advisoryDefs = contract.advisory_checks ?? [];
      for (const adv of advisoryDefs) {
        const res = receipt?.advisory_checks?.find((item) => item.id === adv.id);
        const note = res?.spawn_error_code
          ? `spawn error (${res.spawn_error_code})`
          : res?.timed_out
            ? 'timed out'
            : res
              ? res.exit_code === 0
                ? 'ok'
                : 'failed (non-blocking)'
              : 'pending';
        lines.push(`| ${markdown(adv.id)} | ${res?.exit_code ?? 'pending'} | ${res?.skipped_count ?? '—'} | ${res?.duration_ms ?? '—'} | ${markdown(note)} |`);
      }
    }
    lines.push('', '### Independent reviews', '', '| agent_id | harness | verdict | review_sha256 |', '| --- | --- | --- | --- |');
    for (const review of reviews) {
      lines.push(`| ${markdown(review.reviewer_session.agent_id)} | ${markdown(review.reviewer_session.harness)} | ${markdown(review.verdict)} | ${markdown(review.review_sha256)} |`);
    }
    if (reviews.length === 0) lines.push('', 'No reviews recorded.');
    if (amendmentCount !== null) lines.push('', `**Amendments:** ${amendmentCount}`);
    lines.push('', `**Ledger events:** ${ledgerCount}`, '', '### Violations', '');
    lines.push(...(violations.length ? violations.map((v) => `- **${markdown(v.code)}**: ${markdown(v.message)}${v.path ? ` (${markdown(v.path)})` : ''}`) : ['None recorded.']));
    if (!receipt) lines.push('', 'Missing verification receipt.json.');
    return { exitCode, output: lines.join('\n') + '\n' };
  } catch (err) {
    return { exitCode: EXIT_INCOMPLETE, output: '', error: (err as Error).message };
  }
}
