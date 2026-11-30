import fs from 'node:fs';
import path from 'node:path';
import { evaluatePathBoundary, evaluateShellCommand } from '../boundaries.ts';
import { resolveRepoRoot } from '../git.ts';
import { validateContract } from '../schema.ts';
import { runVerify } from '../verify.ts';

export interface HookResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

export function readStopCount(pactDir: string, sessionId: string): number {
  const stateFile = path.join(pactDir, 'hook-stop-state.json');
  try {
    const data = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, number>;
    return data[sessionId] ?? 0;
  } catch {
    return 0;
  }
}

export function writeStopCount(pactDir: string, sessionId: string, count: number): void {
  const stateFile = path.join(pactDir, 'hook-stop-state.json');
  let data: Record<string, number> = {};
  try {
    data = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, number>;
  } catch {
    // ignore
  }
  data[sessionId] = count;
  fs.mkdirSync(pactDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(data, null, 2) + '\n');
}

export function evaluateBoundedStopGate(options: {
  contractAbs: string;
  repoRoot: string;
  sessionId: string;
  isContinuation: boolean;
  maxStopBlocks?: number;
}): { action: 'pass' | 'capped' | 'block'; exitCode: number; details?: string; maxBlocks: number } {
  const pactDir = path.dirname(options.contractAbs);
  const maxBlocks = options.maxStopBlocks ?? 3;
  const prev = options.isContinuation ? readStopCount(pactDir, options.sessionId) : 0;

  if (options.isContinuation && prev >= maxBlocks) {
    writeStopCount(pactDir, options.sessionId, 0);
    return { action: 'capped', exitCode: 0, maxBlocks };
  }

  const res = runVerify({ contractPath: options.contractAbs, cwd: options.repoRoot, writeReceipt: true });
  if (res.exitCode === 0) {
    writeStopCount(pactDir, options.sessionId, 0);
    return { action: 'pass', exitCode: 0, maxBlocks };
  }

  writeStopCount(pactDir, options.sessionId, prev + 1);
  const details =
    res.receipt?.violations.map((v) => `[${v.code}] ${v.message}`).join('; ') ??
    res.error ??
    'verification failed';
  return { action: 'block', exitCode: res.exitCode, details, maxBlocks };
}

export function handleClaudeCodeHook(
  payload: Record<string, unknown>,
  contractPath: string,
  cwdOverride?: string
): HookResult {
  const cwd = cwdOverride ?? (typeof payload.cwd === 'string' ? payload.cwd : process.cwd());
  const contractAbs = path.resolve(cwd, contractPath);
  if (!fs.existsSync(contractAbs)) {
    return {
      exitCode: 2,
      stderr: `diffpact [claude-code]: missing contract at "${contractAbs}"`
    };
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return { exitCode: 2, stderr: `diffpact [claude-code]: ${(err as Error).message}` };
  }

  const repoRoot = resolveRepoRoot(cwd);
  const eventName = String(payload.hook_event_name ?? '');
  const toolName = String(payload.tool_name ?? '');
  const toolInput =
    typeof payload.tool_input === 'object' && payload.tool_input !== null
      ? (payload.tool_input as Record<string, unknown>)
      : {};

  if (eventName === 'PreToolUse') {
    if (
      toolName === 'Write' ||
      toolName === 'Edit' ||
      toolName === 'MultiEdit' ||
      toolName === 'NotebookEdit'
    ) {
      const candidatePaths: string[] = [];
      if (typeof toolInput.file_path === 'string') candidatePaths.push(toolInput.file_path);
      if (typeof toolInput.path === 'string') candidatePaths.push(toolInput.path);
      if (typeof toolInput.notebook_path === 'string') candidatePaths.push(toolInput.notebook_path);
      if (candidatePaths.length === 0) {
        return { exitCode: 2, stderr: `diffpact [claude-code]: ${toolName} missing target file path` };
      }
      for (const p of candidatePaths) {
        const v = evaluatePathBoundary(p, repoRoot, contract);
        if (v) {
          return {
            exitCode: 2,
            stderr: `diffpact BLOCKED ${toolName} (${v.code}): ${v.message}`
          };
        }
      }
      return { exitCode: 0 };
    }

    if (toolName === 'Bash') {
      const cmd = typeof toolInput.command === 'string' ? toolInput.command : '';
      const v = evaluateShellCommand(cmd, contract);
      if (v) {
        return {
          exitCode: 2,
          stderr: `diffpact BLOCKED Bash (${v.code}): ${v.message}`
        };
      }
      return { exitCode: 0 };
    }

    return { exitCode: 0 };
  }

  if (eventName === 'PostToolUse') {
    return { exitCode: 0 };
  }

  if (eventName === 'Stop' || eventName === 'SubagentStop') {
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : 'default';
    const gate = evaluateBoundedStopGate({
      contractAbs,
      repoRoot,
      sessionId,
      isContinuation: payload.stop_hook_active === true
    });
    if (gate.action === 'pass') {
      return { exitCode: 0 };
    }
    if (gate.action === 'capped') {
      return {
        exitCode: 0,
        stderr: `diffpact WARNING: Stop hook block cap (${gate.maxBlocks}) reached; allowing turn exit without passing receipt.`
      };
    }
    return {
      exitCode: 2,
      stderr: `diffpact Stop gate failed (exit ${gate.exitCode}): ${gate.details}. Fix violations and commit/clean before finishing.`
    };
  }

  return { exitCode: 0 };
}

export function generateClaudeCodeConfig(contractPath = '.diffpact/contract.json'): string {
  const cmd = `diffpact --contract ${contractPath} hook claude-code`;
  return JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash',
            hooks: [{ type: 'command', command: cmd, timeout: 15 }]
          }
        ],
        PostToolUse: [
          {
            matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash',
            hooks: [{ type: 'command', command: cmd, timeout: 15 }]
          }
        ],
        Stop: [{ hooks: [{ type: 'command', command: cmd, timeout: 180 }] }],
        SubagentStop: [{ hooks: [{ type: 'command', command: cmd, timeout: 180 }] }]
      }
    },
    null,
    2
  );
}
