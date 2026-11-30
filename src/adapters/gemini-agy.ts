import fs from 'node:fs';
import path from 'node:path';
import {
  evaluatePathBoundary,
  evaluateShellCommand,
  inspectUnifiedDiff
} from '../boundaries.ts';
import { resolveRepoRoot } from '../git.ts';
import { validateContract } from '../schema.ts';
import { EXIT_INCOMPLETE, EXIT_PASS, EXIT_VIOLATION, type ExitCode } from '../types.ts';
import { evaluateBoundedStopGate, type HookResult } from './claude-code.ts';

function formatAgyErrorEnvelope(eventLower: string, payload: Record<string, unknown>, reason: string): HookResult {
  if (eventLower === 'sessionstart') {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: reason } }]
      })
    };
  }
  if (eventLower === 'posttooluse') {
    return { exitCode: 0, stdout: '{}' };
  }
  if (eventLower === 'stop') {
    const term = String(payload.terminationReason ?? '');
    if (payload.continuationActive === true || term === 'USER_CANCELED' || term === 'MAX_INVOCATIONS') {
      return { exitCode: 0, stdout: '{}' };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: 'continue', reason })
    };
  }
  return {
    exitCode: 0,
    stdout: JSON.stringify({ decision: 'deny', reason })
  };
}

/**
 * Antigravity (`agy`) `.agents/hooks.json` protocol handler (camelCase/PascalCase JSON I/O).
 */
export function handleAgyHook(
  payload: Record<string, unknown>,
  contractPath: string,
  cwdOverride?: string
): HookResult {
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const cwd =
    cwdOverride ??
    (typeof workspacePaths[0] === 'string' ? workspacePaths[0] : process.cwd());
  const contractAbs = path.resolve(cwd, contractPath);
  const eventLower = String(payload.hookEventName ?? '').toLowerCase();

  if (!fs.existsSync(contractAbs)) {
    return formatAgyErrorEnvelope(
      eventLower,
      payload,
      `diffpact [agy]: missing contract at "${contractAbs}"`
    );
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return formatAgyErrorEnvelope(eventLower, payload, `diffpact [agy]: ${(err as Error).message}`);
  }

  const repoRoot = resolveRepoRoot(cwd);

  if (eventLower === 'sessionstart') {
    const msg = `Active diffpact contract "${contract.task_id}": starting_sha=${contract.starting_sha}, allowed_paths=${JSON.stringify(contract.allowed_paths)}, forbidden_paths=${JSON.stringify(contract.forbidden_paths)}.`;
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: msg } }]
      })
    };
  }

  if (eventLower === 'pretooluse') {
    const toolCall =
      typeof payload.toolCall === 'object' && payload.toolCall !== null
        ? (payload.toolCall as Record<string, unknown>)
        : {};
    const toolName = String(toolCall.name ?? '').toLowerCase();
    const args =
      typeof toolCall.args === 'object' && toolCall.args !== null
        ? (toolCall.args as Record<string, unknown>)
        : {};

    if (
      toolName === 'write_to_file' ||
      toolName === 'replace_file_content' ||
      toolName === 'multi_replace_file_content' ||
      toolName === 'write_file' ||
      toolName === 'edit_file'
    ) {
      const target = String(
        args.TargetFile ?? args.AbsolutePath ?? args.Path ?? args.file_path ?? ''
      );
      const v = evaluatePathBoundary(target, repoRoot, contract);
      if (v) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'deny',
            reason: `diffpact boundary violation (${v.code}): ${v.message}`
          })
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
    }

    if (toolName === 'run_command') {
      const cmd = String(args.CommandLine ?? args.command ?? '');
      const v = evaluateShellCommand(cmd, contract);
      if (v) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'deny',
            reason: `diffpact command policy (${v.code}): ${v.message}`
          })
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
    }

    return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
  }

  if (eventLower === 'posttooluse') {
    return { exitCode: 0, stdout: '{}' };
  }

  if (eventLower === 'stop') {
    const term = String(payload.terminationReason ?? '');
    if (term === 'USER_CANCELED' || term === 'MAX_INVOCATIONS') {
      return { exitCode: 0, stdout: '{}' };
    }
    const sessionId = typeof payload.conversationId === 'string' ? payload.conversationId : 'agy-default';
    const gate = evaluateBoundedStopGate({
      contractAbs,
      repoRoot,
      sessionId,
      isContinuation: payload.continuationActive === true
    });
    if (gate.action === 'pass' || gate.action === 'capped') {
      return { exitCode: 0, stdout: '{}' };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'continue',
        reason: `diffpact verify failed (exit ${gate.exitCode}): ${gate.details}`
      })
    };
  }

  return { exitCode: 0, stdout: '{}' };
}

/**
 * Gemini CLI `.gemini/settings.json` protocol handler (snake_case I/O, strict JSON-only stdout).
 */
export function handleGeminiCliHook(
  payload: Record<string, unknown>,
  contractPath: string,
  cwdOverride?: string
): HookResult {
  const cwd = cwdOverride ?? (typeof payload.cwd === 'string' ? payload.cwd : process.cwd());
  const contractAbs = path.resolve(cwd, contractPath);
  if (!fs.existsSync(contractAbs)) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'deny',
        reason: `Missing diffpact contract at "${contractAbs}"`,
        systemMessage: 'Blocked by diffpact: missing contract.json'
      })
    };
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'deny',
        reason: (err as Error).message,
        systemMessage: 'Blocked by diffpact: invalid contract.json'
      })
    };
  }

  const repoRoot = resolveRepoRoot(cwd);
  const eventName = String(payload.hook_event_name ?? '');
  const toolName = String(payload.tool_name ?? '');
  const toolInput =
    typeof payload.tool_input === 'object' && payload.tool_input !== null
      ? (payload.tool_input as Record<string, unknown>)
      : {};

  if (eventName === 'BeforeTool') {
    if (toolName === 'write_file' || toolName === 'replace') {
      const target = String(toolInput.file_path ?? toolInput.path ?? '');
      const v = evaluatePathBoundary(target, repoRoot, contract);
      if (v) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'deny',
            reason: `diffpact (${v.code}): ${v.message}`,
            systemMessage: `Blocked by diffpact: ${v.message}`
          })
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
    }

    if (toolName === 'run_shell_command') {
      const cmd = String(toolInput.command ?? '');
      const v = evaluateShellCommand(cmd, contract);
      if (v) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            decision: 'deny',
            reason: `diffpact (${v.code}): ${v.message}`,
            systemMessage: `Blocked by diffpact: ${v.message}`
          })
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
    }

    return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
  }

  if (eventName === 'AfterTool') {
    return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
  }

  if (eventName === 'AfterAgent') {
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : 'gemini-default';
    const gate = evaluateBoundedStopGate({
      contractAbs,
      repoRoot,
      sessionId,
      isContinuation: payload.stop_hook_active === true
    });
    if (gate.action === 'pass') {
      return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
    }
    if (gate.action === 'capped') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: 'allow',
          systemMessage: `diffpact WARNING: AfterAgent block cap (${gate.maxBlocks}) reached without passing receipt.`
        })
      };
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        decision: 'deny',
        reason: `diffpact verify failed (exit ${gate.exitCode}): ${gate.details}`
      })
    };
  }

  return { exitCode: 0, stdout: JSON.stringify({ decision: 'allow' }) };
}

function unquoteGitShortStatusPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

/**
 * Verifies an unattended `agy-worker --diff` output (which prints `git status --short`
 * followed by `git diff HEAD`) BEFORE the integrator runs `git apply`.
 */
export function verifyAgyWorkerPatch(options: {
  contractPath: string;
  patchPath: string;
  cwd?: string;
  allowEmpty?: boolean;
}): { exitCode: ExitCode; paths: string[]; violations: string[] } {
  const cwd = options.cwd ?? process.cwd();
  const contractAbs = path.resolve(cwd, options.contractPath);
  const patchAbs = path.resolve(cwd, options.patchPath);

  if (!fs.existsSync(contractAbs) || !fs.existsSync(patchAbs)) {
    return {
      exitCode: EXIT_INCOMPLETE,
      paths: [],
      violations: ['Missing contract.json or patch file']
    };
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return {
      exitCode: EXIT_INCOMPLETE,
      paths: [],
      violations: [`Invalid contract.json: ${(err as Error).message}`]
    };
  }

  const repoRoot = resolveRepoRoot(cwd);
  const rawText = fs.readFileSync(patchAbs, 'utf8');

  const diffInfo = inspectUnifiedDiff(rawText);
  const allPaths = new Set<string>(diffInfo.paths);

  for (const line of rawText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) break;
    const statusMatch = line.match(/^[ MADRCU?!]{2}\s+(.+?)\s*$/);
    if (statusMatch?.[1]) {
      const targetPart = statusMatch[1];
      if (targetPart.includes(' -> ')) {
        for (const piece of targetPart.split(' -> ')) {
          allPaths.add(unquoteGitShortStatusPath(piece));
        }
      } else {
        allPaths.add(unquoteGitShortStatusPath(targetPart));
      }
    }
  }

  const paths = [...allPaths].sort();
  if (paths.length === 0 && !options.allowEmpty) {
    return {
      exitCode: EXIT_INCOMPLETE,
      paths: [],
      violations: ['Patch contains zero touched files (No Silent Zero)']
    };
  }

  const violations: string[] = [];
  if (diffInfo.hasSymlinkMode) {
    violations.push(`Symlink mode 120000 forbidden in patch: ${diffInfo.symlinkPaths.join(', ')}`);
  }
  if (diffInfo.hasSubmoduleMode) {
    violations.push(`Submodule mode 160000 forbidden in patch: ${diffInfo.submodulePaths.join(', ')}`);
  }

  for (const p of paths) {
    const v = evaluatePathBoundary(p, repoRoot, contract);
    if (v) {
      violations.push(`[${v.code}] ${v.message}`);
    }
  }

  return {
    exitCode: violations.length > 0 ? EXIT_VIOLATION : EXIT_PASS,
    paths,
    violations
  };
}

export function generateAgyConfig(contractPath = '.diffpact/contract.json'): string {
  const cmd = `diffpact --contract ${contractPath} hook agy`;
  return JSON.stringify(
    {
      'diffpact-guard': {
        enabled: true,
        SessionStart: [{ type: 'command', command: cmd, timeout: 10 }],
        PreToolUse: [
          {
            matcher: 'run_command|write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file',
            hooks: [{ type: 'command', command: cmd, timeout: 15 }]
          }
        ],
        PostToolUse: [
          {
            matcher: 'run_command|write_to_file|replace_file_content|multi_replace_file_content|write_file|edit_file',
            hooks: [{ type: 'command', command: cmd, timeout: 15 }]
          }
        ],
        Stop: [{ type: 'command', command: cmd, timeout: 180 }]
      }
    },
    null,
    2
  );
}

export function generateGeminiCliConfig(contractPath = '.diffpact/contract.json'): string {
  const cmd = `diffpact --contract ${contractPath} hook gemini`;
  return JSON.stringify(
    {
      hooks: {
        BeforeTool: [
          {
            matcher: 'write_file|replace|run_shell_command',
            hooks: [{ name: 'diffpact-before-tool', type: 'command', command: cmd }]
          }
        ],
        AfterTool: [
          {
            matcher: '*',
            hooks: [{ name: 'diffpact-after-tool', type: 'command', command: cmd }]
          }
        ],
        AfterAgent: [
          {
            matcher: '*',
            hooks: [{ name: 'diffpact-after-agent', type: 'command', command: cmd }]
          }
        ]
      }
    },
    null,
    2
  );
}
