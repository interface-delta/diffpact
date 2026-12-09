import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  evaluatePathBoundary,
  evaluateShellCommand,
  extractCodexApplyPatchPaths
} from '../boundaries.ts';
import { collectRepoChanges, resolveHeadSha, resolveRepoRoot } from '../git.ts';
import { checkStatus, runReview } from '../review.ts';
import { validateContract } from '../schema.ts';
import { EXIT_INCOMPLETE, EXIT_VIOLATION, type ExitCode } from '../types.ts';
import { evaluateBoundedStopGate, type HookResult } from './claude-code.ts';

export function handleCodexHook(
  payload: Record<string, unknown>,
  contractPath: string,
  cwdOverride?: string
): HookResult {
  const cwd = cwdOverride ?? (typeof payload.cwd === 'string' ? payload.cwd : process.cwd());
  const contractAbs = path.resolve(cwd, contractPath);
  if (!fs.existsSync(contractAbs)) {
    return { exitCode: 2, stderr: `diffpact [codex]: missing contract "${contractAbs}"` };
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return { exitCode: 2, stderr: `diffpact [codex]: ${(err as Error).message}` };
  }

  const repoRoot = resolveRepoRoot(cwd);
  const eventName = String(payload.hook_event_name ?? payload.event ?? 'PreToolUse');
  const toolName = String(payload.tool_name ?? '');
  const toolInput =
    typeof payload.tool_input === 'object' && payload.tool_input !== null
      ? (payload.tool_input as Record<string, unknown>)
      : {};

  if (eventName === 'PreToolUse') {
    if (toolName === 'apply_patch') {
      const patchText =
        typeof payload.tool_input === 'string'
          ? payload.tool_input
          : String(toolInput.patch ?? toolInput.input ?? toolInput.content ?? '');
      const targets = extractCodexApplyPatchPaths(patchText);
      if (targets.length === 0) {
        return {
          exitCode: 2,
          stderr: 'diffpact BLOCKED apply_patch: unable to extract target file headers'
        };
      }
      for (const t of targets) {
        const v = evaluatePathBoundary(t, repoRoot, contract);
        if (v) {
          return {
            exitCode: 2,
            stderr: `diffpact BLOCKED apply_patch (${v.code}): ${v.message}`
          };
        }
      }
      return { exitCode: 0 };
    }

    if (toolName === 'Bash' || toolName === 'shell' || toolName === 'exec_command') {
      const cmd =
        typeof payload.tool_input === 'string'
          ? payload.tool_input
          : String(toolInput.command ?? toolInput.cmd ?? '');
      const v = evaluateShellCommand(cmd, contract);
      if (v) {
        return {
          exitCode: 2,
          stderr: `diffpact BLOCKED ${toolName} (${v.code}): ${v.message}`
        };
      }
      return { exitCode: 0 };
    }
  }

  if (eventName === 'Stop' || eventName === 'SubagentStop') {
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : 'codex-default';
    const gate = evaluateBoundedStopGate({
      contractAbs,
      repoRoot,
      sessionId,
      isContinuation: payload.stop_hook_active === true
    });
    if (gate.action === 'pass') return { exitCode: 0 };
    if (gate.action === 'capped') {
      return {
        exitCode: 0,
        stderr: `diffpact [codex] WARNING: Stop hook block cap (${gate.maxBlocks}) reached; allowing exit without passing receipt.`
      };
    }
    return {
      exitCode: 2,
      stderr: `diffpact [codex] Stop gate failed (exit ${gate.exitCode}): ${gate.details}. Fix violations before finishing.`
    };
  }

  return { exitCode: 0 };
}

export function handleCodexNotify(
  payload: Record<string, unknown>,
  contractPath: string,
  cwdOverride?: string
): HookResult {
  const cwd = cwdOverride ?? (typeof payload.cwd === 'string' ? payload.cwd : process.cwd());
  const status = checkStatus({ contractPath, cwd, requireReview: false });
  if (status.exit_code === 0) {
    return {
      exitCode: 0,
      stderr: `diffpact [codex-notify]: PASS (candidate=${status.candidate_sha?.slice(0, 8)})`
    };
  }
  return {
    exitCode: status.exit_code,
    stderr: `diffpact [codex-notify]: ${status.status.toUpperCase()} (exit ${status.exit_code}) — ${status.reason}`
  };
}

function extractBalancedJsonVerdict(text: string): {
  verdict: 'approve' | 'reject';
  summary: string;
  findings: string[];
} | null {
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let end = start; end < text.length; end++) {
      const ch = text[end]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = text.slice(start, end + 1);
          if (candidate.includes('"verdict"')) {
            try {
              const parsed = JSON.parse(candidate) as Record<string, unknown>;
              if (parsed.verdict === 'approve' || parsed.verdict === 'reject') {
                return {
                  verdict: parsed.verdict,
                  summary: typeof parsed.summary === 'string' ? parsed.summary : 'Codex review completed',
                  findings: Array.isArray(parsed.findings) ? parsed.findings.map(String) : []
                };
              }
            } catch {
              // continue scanning
            }
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Parses `codex exec --json` JSONL output to extract the true `thread_id`
 * and structured review verdict (`{ verdict: "approve"|"reject", summary, findings }`).
 */
export function parseCodexJsonlReview(jsonlOutput: string): {
  threadId?: string;
  verdict?: 'approve' | 'reject';
  summary?: string;
  findings?: string[];
} {
  let threadId: string | undefined;
  const candidateTexts: string[] = [];

  for (const line of jsonlOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed) as Record<string, unknown>;
      if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
        threadId = ev.thread_id;
      }
      if (typeof ev['thread-id'] === 'string' && !threadId) {
        threadId = ev['thread-id'] as string;
      }
      if (ev.type === 'item.completed' && typeof ev.item === 'object' && ev.item !== null) {
        const item = ev.item as Record<string, unknown>;
        if (typeof item.text === 'string') {
          candidateTexts.push(item.text);
        }
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string') {
              candidateTexts.push((part as Record<string, unknown>).text as string);
            }
          }
        }
      }
      if (typeof ev.verdict === 'string' && (ev.verdict === 'approve' || ev.verdict === 'reject')) {
        return {
          threadId,
          verdict: ev.verdict,
          summary: typeof ev.summary === 'string' ? ev.summary : 'Codex review completed',
          findings: Array.isArray(ev.findings) ? ev.findings.map(String) : []
        };
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  for (let i = candidateTexts.length - 1; i >= 0; i--) {
    const found = extractBalancedJsonVerdict(candidateTexts[i]!);
    if (found) {
      return {
        threadId,
        ...found
      };
    }
  }

  return { threadId };
}

/**
 * Executes a wrapped Codex read-only reviewer command, verifies the worktree remained untouched,
 * extracts the Codex `thread_id` to guarantee session independence, and records `review.json`.
 */
export function runWrappedCodexReview(options: {
  contractPath: string;
  cwd?: string;
  reviewerAgentId: string;
  commandArgs: string[];
  inspectedRawDiff?: boolean;
  evidenceLineageId?: string;
}): { exitCode: ExitCode; error?: string; reviewSha256?: string } {
  const cwd = options.cwd ?? process.cwd();
  const contractAbs = path.resolve(cwd, options.contractPath);
  if (!fs.existsSync(contractAbs)) {
    return { exitCode: EXIT_INCOMPLETE, error: `Missing contract "${contractAbs}"` };
  }
  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return { exitCode: EXIT_INCOMPLETE, error: (err as Error).message };
  }

  const repoRoot = resolveRepoRoot(cwd);
  const headBefore = resolveHeadSha(repoRoot);

  const [bin, ...args] = options.commandArgs;
  if (!bin) {
    return { exitCode: EXIT_INCOMPLETE, error: 'Missing codex reviewer command' };
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.DIFFPACT_REVIEWER_SECRET;
  if (!childEnv.TSX_DISABLE_CACHE) {
    childEnv.TSX_DISABLE_CACHE = '1';
  }

  const proc = spawnSync(bin, args, {
    cwd: repoRoot,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024
  });

  if (proc.status !== 0) {
    return {
      exitCode: EXIT_VIOLATION,
      error: `Codex reviewer process failed (exit ${proc.status ?? 1}): ${proc.stderr || proc.stdout}`
    };
  }

  const headAfter = resolveHeadSha(repoRoot);
  const snapAfter = collectRepoChanges(repoRoot, contract.starting_sha, headAfter);
  if (headAfter !== headBefore || !snapAfter.workingTreeClean) {
    return {
      exitCode: EXIT_VIOLATION,
      error: 'Read-only Codex reviewer mutated HEAD or left dirty working tree files'
    };
  }

  const parsed = parseCodexJsonlReview(proc.stdout);
  if (!parsed.threadId || !parsed.verdict) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: 'Codex JSONL stream did not contain both thread_id and structured verdict ("approve"|"reject")'
    };
  }

  const revResult = runReview({
    contractPath: contractAbs,
    cwd: repoRoot,
    reviewer: {
      agent_id: options.reviewerAgentId,
      session_id: parsed.threadId,
      harness: 'codex'
    },
    verdict: parsed.verdict,
    summary: parsed.summary ?? 'Codex review',
    findings: parsed.findings ?? [],
    inspectedRawDiff: options.inspectedRawDiff ?? true,
    attestationMode: 'wrapper-verified',
    evidenceLineageId: options.evidenceLineageId
  });

  return {
    exitCode: revResult.exitCode,
    error: revResult.error,
    reviewSha256: revResult.review?.review_sha256
  };
}

export function generateCodexConfig(contractPath = '.diffpact/contract.json'): string {
  const cmd = `diffpact --contract ${contractPath} hook codex`;
  return JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|apply_patch',
            hooks: [
              {
                type: 'command',
                command: cmd,
                statusMessage: 'Checking diffpact task boundaries...'
              }
            ]
          }
        ],
        PostToolUse: [
          {
            matcher: 'Bash|apply_patch',
            hooks: [{ type: 'command', command: cmd }]
          }
        ],
        Stop: [{ hooks: [{ type: 'command', command: cmd }] }]
      }
    },
    null,
    2
  );
}
