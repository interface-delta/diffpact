import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalSha256 } from '../canonical-json.ts';
import { checkStatus } from '../review.ts';
import { validateContract } from '../schema.ts';
import { EXIT_INCOMPLETE, EXIT_VIOLATION, type ExitCode } from '../types.ts';

function invokeVb(vbBin: string, args: string[], cwd: string): string {
  const parts = vbBin.trim().split(/\s+/);
  const bin = parts[0] ?? 'vb';
  const prefixArgs = parts.slice(1);
  return execFileSync(bin, [...prefixArgs, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });
}

export function boardPostContract(options: {
  contractPath: string;
  taskId: string;
  vbBin?: string;
  cwd?: string;
}): { exitCode: ExitCode; message: string } {
  const cwd = options.cwd ?? process.cwd();
  const vbBin = options.vbBin ?? process.env.DIFFPACT_VB_BIN ?? 'vb';
  const contractAbs = path.resolve(cwd, options.contractPath);
  if (!fs.existsSync(contractAbs)) {
    return { exitCode: EXIT_INCOMPLETE, message: `Missing contract at "${contractAbs}"` };
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return { exitCode: EXIT_INCOMPLETE, message: (err as Error).message };
  }

  const contractSha = canonicalSha256('diffpact/contract/v0.1', contract);
  const msg = [
    `[diffpact contract pinned] task_id=${contract.task_id}`,
    `contract_sha256=${contractSha}`,
    `starting_sha=${contract.starting_sha}`,
    `allowed_paths=${JSON.stringify(contract.allowed_paths)}`,
    `forbidden_paths=${JSON.stringify(contract.forbidden_paths)}`
  ].join(' | ');

  try {
    invokeVb(vbBin, ['post', options.taskId, msg], cwd);
    return { exitCode: 0, message: msg };
  } catch (err) {
    return {
      exitCode: EXIT_VIOLATION,
      message: `vb post failed: ${(err as Error).message}`
    };
  }
}

/**
 * Gates `@vercel/board` task completion (`vb tasks complete`):
 * - Exit 0 (pass + independent review): posts hashes and calls `vb tasks complete`.
 * - Exit 1 (boundary/test/review violation): posts failure details and calls `vb tasks fail`.
 * - Exit 2 or 3 (incomplete / awaiting review / stale): posts hold reason and refuses `complete`
 *   without burning the task as terminal `failed`.
 */
export function boardCompleteGate(options: {
  contractPath: string;
  taskId: string;
  requireReview?: boolean;
  reclaimIfExpired?: boolean;
  summaryMessage?: string;
  vbBin?: string;
  cwd?: string;
}): { exitCode: ExitCode; action: 'completed' | 'failed' | 'held'; detail: string } {
  const cwd = options.cwd ?? process.cwd();
  const vbBin = options.vbBin ?? process.env.DIFFPACT_VB_BIN ?? 'vb';

  function completeOrFailWithOptionalReclaim(subcmd: 'complete' | 'fail', msg: string): void {
    try {
      invokeVb(vbBin, ['tasks', subcmd, options.taskId, msg], cwd);
    } catch (err) {
      const errText = String((err as Error & { stderr?: string }).stderr ?? (err as Error).message);
      if (options.reclaimIfExpired !== false && /Lost the claim|claim on .* is over/i.test(errText)) {
        invokeVb(vbBin, ['tasks', 'claim', options.taskId], cwd);
        invokeVb(vbBin, ['tasks', subcmd, options.taskId, msg], cwd);
        return;
      }
      throw err;
    }
  }

  const status = checkStatus({
    contractPath: options.contractPath,
    cwd,
    requireReview: options.requireReview ?? true
  });

  if (status.exit_code === 0) {
    const summary =
      options.summaryMessage ??
      `diffpact PASS | candidate=${status.candidate_sha} | receipt=${status.receipt_sha256?.slice(0, 12)}${status.review_sha256 ? ` | review=${status.review_sha256.slice(0, 12)}` : ''}`;
    try {
      invokeVb(vbBin, ['post', options.taskId, summary], cwd);
      completeOrFailWithOptionalReclaim('complete', summary);
      return { exitCode: 0, action: 'completed', detail: summary };
    } catch (err) {
      return {
        exitCode: EXIT_VIOLATION,
        action: 'held',
        detail: `vb tasks complete failed: ${(err as Error).message}`
      };
    }
  }

  if (status.exit_code === 1) {
    const failMsg = `diffpact VIOLATION (exit 1): ${status.reason}`;
    try {
      invokeVb(vbBin, ['post', options.taskId, failMsg], cwd);
      completeOrFailWithOptionalReclaim('fail', failMsg);
      return { exitCode: 1, action: 'failed', detail: failMsg };
    } catch (err) {
      return {
        exitCode: 1,
        action: 'failed',
        detail: `${failMsg} (vb notification error: ${(err as Error).message})`
      };
    }
  }

  const holdMsg = `diffpact HOLD (exit ${status.exit_code}, ${status.status}): ${status.reason}`;
  try {
    invokeVb(vbBin, ['post', options.taskId, holdMsg], cwd);
  } catch {
    // preserve hold exit code
  }
  return { exitCode: status.exit_code, action: 'held', detail: holdMsg };
}
