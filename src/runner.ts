import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctor, type DoctorReport } from './doctor.ts';
import { runGitText } from './git.ts';

function isPathWithinOrEqual(candidate: string, parent: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Resolves a writable temporary directory, preferring `os.tmpdir()` (which honors `TMPDIR`/`TEMP`/`TMP`)
 * before checking `/var/tmp` and `/tmp`, so sandboxes/containers with a read-only `/var/tmp` do not fail with `EROFS`.
 */
export function resolveWritableTmpDir(candidates?: readonly string[]): string {
  const ordered = candidates
    ? [...candidates]
    : Array.from(new Set([os.tmpdir(), '/var/tmp', '/tmp']));

  for (const dir of ordered) {
    if (!dir) continue;
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) continue;
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
      return dir;
    } catch {
      // Try next candidate
    }
  }

  return os.tmpdir();
}

/**
 * Resolves external Git metadata directories (`--git-dir` and `--git-common-dir`) that live
 * outside `repoRoot` (e.g. linked Git worktrees) so sandboxed agents like Codex CLI can write
 * `index.lock`, objects, and branch refs cleanly during `git add && git commit`.
 */
export function resolveExternalGitAddDirs(repoRoot: string): string[] {
  const rootAbs = safeRealpath(repoRoot);
  const extras: string[] = [];
  const seen = new Set<string>([rootAbs]);

  for (const flag of ['--git-dir', '--git-common-dir'] as const) {
    try {
      const raw = runGitText(rootAbs, ['rev-parse', flag]).trim();
      if (!raw) continue;
      const resolved = safeRealpath(path.resolve(rootAbs, raw));
      if (!isPathWithinOrEqual(resolved, rootAbs) && !seen.has(resolved)) {
        seen.add(resolved);
        extras.push(resolved);
      }
    } catch {
      // Non-git directory or git unavailable; skip extra dirs
    }
  }

  return extras;
}

export type RunnableHarnessId = 'codex' | 'claude' | 'crush' | 'agy' | 'gemini';

export interface BuildHarnessCommandOptions {
  harness: RunnableHarnessId;
  repoRoot: string;
  prompt: string;
  model?: string;
  reasoningEffort?: string;
  dataDir?: string;
  isRoot?: boolean;
  doctorReport?: DoctorReport;
}

export interface BuiltHarnessCommand {
  harness: RunnableHarnessId;
  bin: string;
  args: string[];
  notes: string[];
  dataDir?: string;
}

/**
 * Generates a known-good, non-interactive command line for the target agent CLI,
 * accounting for root execution (Claude Code) and modern CLI flags (Codex 0.172+).
 */
export function buildHarnessCommand(options: BuildHarnessCommandOptions): BuiltHarnessCommand {
  const isRoot =
    options.isRoot ?? (typeof process.geteuid === 'function' ? process.geteuid() === 0 : false);
  const doctor = options.doctorReport ?? runDoctor({ cwd: options.repoRoot, isRoot });
  const notes: string[] = [];

  if (options.harness === 'claude') {
    const probed = doctor.harnesses.find((h) => h.id === 'claude-code');
    const bin = probed?.resolvedPath ?? 'claude';
    const args = [
      '-p',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Bash,Read,Edit,Write,Glob,Grep'
    ];
    if (options.model) {
      args.push('--model', options.model);
    }
    // Always terminate variadic --allowedTools with `--` before positional prompt
    args.push('--', options.prompt);
    if (isRoot) {
      notes.push('Root UID detected: omitted --dangerously-skip-permissions in favor of --permission-mode acceptEdits.');
    }
    return { harness: 'claude', bin, args, notes };
  }

  if (options.harness === 'codex') {
    const probed = doctor.harnesses.find((h) => h.id === 'codex');
    const bin = probed?.resolvedPath ?? 'codex';
    const externalGitDirs = resolveExternalGitAddDirs(options.repoRoot);
    const args = [
      'exec',
      '-s',
      'workspace-write',
      '--add-dir',
      options.repoRoot,
      ...externalGitDirs.flatMap((d) => ['--add-dir', d]),
      '--ephemeral'
    ];
    if (options.model) {
      args.push('-m', options.model);
    }
    args.push(options.prompt);
    notes.push(
      externalGitDirs.length > 0
        ? `Using modern Codex CLI flags with linked-worktree Git dirs granted (${externalGitDirs.join(', ')}) so git add/commit succeed inside workspace-write.`
        : 'Using modern Codex CLI flags (-s workspace-write --add-dir ... --ephemeral); host diffpact verify runs after exit.'
    );
    return { harness: 'codex', bin, args, notes };
  }

  if (options.harness === 'crush') {
    const probed = doctor.harnesses.find((h) => h.id === 'crush');
    const bin = probed?.resolvedPath ?? 'crush';
    const baseTmp = resolveWritableTmpDir();
    const safeSlug = path.basename(options.repoRoot).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'worktree';
    const dataDir = options.dataDir
      ? path.resolve(options.dataDir)
      : path.join(baseTmp, `diffpact-crush-${safeSlug}-${process.pid}`);
    const args = ['run', '--cwd', options.repoRoot, '--data-dir', dataDir, '--quiet'];
    if (options.model) {
      args.push('--model', options.model);
    }
    if (options.reasoningEffort) {
      args.push('--reasoning-effort', options.reasoningEffort);
    }
    args.push('--', options.prompt);
    notes.push(
      `Isolated Crush state to "${dataDir}" via --data-dir so .crush/ never pollutes the worktree.`
    );
    return { harness: 'crush', bin, args, notes, dataDir };
  }

  if (options.harness === 'agy') {
    const worker = doctor.harnesses.find((h) => h.id === 'agy-worker' && h.installed);
    const agyCli = doctor.harnesses.find((h) => h.id === 'agy' && h.installed);
    if (worker) {
      const args = ['--cwd', options.repoRoot];
      if (options.model) args.push('--model', options.model);
      args.push(options.prompt);
      return { harness: 'agy', bin: worker.resolvedPath ?? 'agy-worker', args, notes };
    }
    const args = ['--cwd', options.repoRoot];
    if (options.model) args.push('--model', options.model);
    args.push(options.prompt);
    return { harness: 'agy', bin: agyCli?.resolvedPath ?? 'agy', args, notes };
  }

  const gem = doctor.harnesses.find((h) => h.id === 'gemini-cli');
  const bin = gem?.resolvedPath ?? 'gemini';
  const args: string[] = [];
  if (options.model) args.push('-m', options.model);
  args.push('-p', options.prompt);
  return { harness: 'gemini', bin, args, notes };
}

export interface SpawnWithHeartbeatOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  heartbeatSec: number;
  label: string;
  onHeartbeat?: (message: string) => void;
}

export function spawnCommandWithHeartbeat(
  options: SpawnWithHeartbeatOptions
): Promise<{ status: number | null; signal: NodeJS.Signals | null; error?: Error; durationMs: number }> {
  return new Promise((resolve) => {
    const startMs = Date.now();
    let settled = false;
    const child = spawn(options.bin, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: 'inherit'
    });

    const hbTimer =
      options.heartbeatSec > 0
        ? setInterval(() => {
            const elapsedSec = Math.max(1, Math.round((Date.now() - startMs) / 1000));
            const msg = `[diffpact] running ${options.label} (pid=${child.pid ?? 'unknown'}, elapsed ${elapsedSec}s)...`;
            if (options.onHeartbeat) options.onHeartbeat(msg);
            else process.stderr.write(msg + '\n');
          }, options.heartbeatSec * 1000)
        : null;
    hbTimer?.unref?.();

    const done = (res: { status: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
      if (settled) return;
      settled = true;
      if (hbTimer) clearInterval(hbTimer);
      resolve({ ...res, durationMs: Date.now() - startMs });
    };

    child.on('error', (error) => done({ status: null, signal: null, error }));
    child.on('close', (status, signal) => done({ status, signal }));
  });
}
