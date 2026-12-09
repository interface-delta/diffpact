import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { collectRepoChanges, ensureGitInfoExclude, resolveHeadSha, resolveRepoRoot } from './git.ts';
import { generateClaudeCodeConfig } from './adapters/claude-code.ts';
import { generateCodexConfig } from './adapters/codex.ts';
import { generateAgyConfig, generateGeminiCliConfig } from './adapters/gemini-agy.ts';

export type ProbedHarnessId =
  | 'claude-code'
  | 'codex'
  | 'crush'
  | 'agy'
  | 'agy-worker'
  | 'gemini-cli'
  | 'vercel-board'
  | 'vercel-cli';

export interface HarnessProbeResult {
  id: ProbedHarnessId;
  binary: string;
  installed: boolean;
  resolvedPath?: string;
  version?: string;
}

export interface DoctorReport {
  ok: boolean;
  nodeVersion: string;
  gitAvailable: boolean;
  insideGitRepo: boolean;
  repoRoot?: string;
  workingTreeClean?: boolean;
  diffpactExcludedInGit?: boolean;
  runningAsRoot: boolean;
  harnesses: HarnessProbeResult[];
  warnings: string[];
}

export interface InstallHooksOptions {
  target: 'claude-code' | 'codex' | 'gemini' | 'agy';
  contractPath?: string;
  cwd?: string;
  excludeInGitInfo?: boolean;
}

function findExecutableOnPath(binary: string, pathEnv: string): string | undefined {
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return undefined;
}

function readBinaryVersion(binPath: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const out = execFileSync(binPath, ['--version'], {
      env,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const versionLine = lines.find((l) => /(?:version|\bv?\d+\.\d+)/i.test(l));
    return versionLine ?? lines[0] ?? undefined;
  } catch {
    return undefined;
  }
}

export function runDoctor(options?: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isRoot?: boolean;
}): DoctorReport {
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;
  const pathEnv = env.PATH ?? '';

  let gitAvailable = false;
  try {
    execFileSync('git', ['--version'], { env, stdio: 'ignore' });
    gitAvailable = true;
  } catch {
    gitAvailable = false;
  }

  let insideGitRepo = false;
  let repoRoot: string | undefined;
  let workingTreeClean: boolean | undefined;
  let diffpactExcludedInGit: boolean | undefined;

  if (gitAvailable) {
    try {
      repoRoot = resolveRepoRoot(cwd);
      insideGitRepo = true;
      try {
        const head = resolveHeadSha(repoRoot);
        workingTreeClean = collectRepoChanges(repoRoot, head, head).workingTreeClean;
      } catch {
        workingTreeClean = undefined;
      }
      try {
        const rawExclude = execFileSync(
          'git',
          ['--no-optional-locks', '-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'],
          { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
        ).trim();
        const excludeAbs = path.resolve(repoRoot, rawExclude);
        if (fs.existsSync(excludeAbs)) {
          const lines = fs
            .readFileSync(excludeAbs, 'utf8')
            .split(/\r?\n/)
            .map((l) => l.trim());
          diffpactExcludedInGit = lines.includes('.diffpact/') || lines.includes('.diffpact');
        } else {
          diffpactExcludedInGit = false;
        }
      } catch {
        diffpactExcludedInGit = false;
      }
    } catch {
      insideGitRepo = false;
    }
  }

  const probes: Array<{ id: ProbedHarnessId; candidates: string[]; skipVersionFlag?: boolean }> = [
    { id: 'claude-code', candidates: ['claude'] },
    { id: 'codex', candidates: ['codex'] },
    { id: 'crush', candidates: ['crush'] },
    { id: 'agy', candidates: ['agy'] },
    { id: 'agy-worker', candidates: ['agy-worker'], skipVersionFlag: true },
    { id: 'gemini-cli', candidates: ['gemini'] },
    { id: 'vercel-board', candidates: ['vb', 'board'] },
    { id: 'vercel-cli', candidates: ['vercel'] }
  ];

  const harnesses: HarnessProbeResult[] = probes.map((p) => {
    for (const binName of p.candidates) {
      const resolvedPath = findExecutableOnPath(binName, pathEnv);
      if (resolvedPath) {
        const version = p.skipVersionFlag ? 'executable' : readBinaryVersion(resolvedPath, env);
        return {
          id: p.id,
          binary: binName,
          installed: true,
          resolvedPath,
          ...(version ? { version } : {})
        };
      }
    }
    return {
      id: p.id,
      binary: p.candidates[0]!,
      installed: false
    };
  });

  const runningAsRoot =
    options?.isRoot ?? (typeof process.geteuid === 'function' ? process.geteuid() === 0 : false);
  const warnings: string[] = [];

  const claudeInstalled = harnesses.some((h) => h.id === 'claude-code' && h.installed);
  if (runningAsRoot && claudeInstalled) {
    warnings.push(
      'Running as root with Claude Code installed: `--dangerously-skip-permissions` is rejected under root/sudo. Use `diffpact run --harness claude` (which passes `--permission-mode acceptEdits --allowedTools ... --`).'
    );
  }

  const codexInstalled = harnesses.some((h) => h.id === 'codex' && h.installed);
  if (codexInstalled) {
    warnings.push(
      'Codex CLI detected: nested `diffpact verify` subprocesses inside Codex `workspace-write` sandboxes may hit spawn restrictions (EPERM/EACCES). Run `diffpact verify` from the host orchestrator or `diffpact exec` / `diffpact run` wrapper. For read-only Codex reviewers running `tsx`/`vitest`, set `TSX_DISABLE_CACHE=1` to avoid `/tmp` cache write failures.'
    );
  }

  const crushInstalled = harnesses.some((h) => h.id === 'crush' && h.installed);
  if (crushInstalled) {
    warnings.push(
      'Crush CLI detected: `crush` creates a local `.crush/` directory inside the working tree unless `--data-dir <tempdir>` is passed. Use `diffpact run --harness crush` so `.crush/` stays outside the worktree.'
    );
  }

  return {
    ok: gitAvailable,
    nodeVersion: process.version,
    gitAvailable,
    insideGitRepo,
    ...(repoRoot ? { repoRoot } : {}),
    ...(workingTreeClean !== undefined ? { workingTreeClean } : {}),
    ...(diffpactExcludedInGit !== undefined ? { diffpactExcludedInGit } : {}),
    runningAsRoot,
    harnesses,
    warnings
  };
}

function mergeHookArraysIdempotently(existingArr: unknown, incomingArr: unknown[]): unknown[] {
  const base = Array.isArray(existingArr) ? [...existingArr] : [];
  const nonDiffpact = base.filter((item) => {
    const serialized = JSON.stringify(item);
    return !serialized.includes('diffpact ');
  });
  return [...nonDiffpact, ...incomingArr];
}

export function installHarnessHooks(options: InstallHooksOptions): {
  configPath: string;
  created: boolean;
  merged: boolean;
} {
  const cwd = options.cwd ?? process.cwd();
  const contractPath = options.contractPath ?? '.diffpact/contract.json';

  const relTargetMap: Record<InstallHooksOptions['target'], string> = {
    'claude-code': '.claude/settings.json',
    codex: '.codex/hooks.json',
    gemini: '.gemini/settings.json',
    agy: '.agents/hooks.json'
  };

  const generatedMap: Record<InstallHooksOptions['target'], string> = {
    'claude-code': generateClaudeCodeConfig(contractPath),
    codex: generateCodexConfig(contractPath),
    gemini: generateGeminiCliConfig(contractPath),
    agy: generateAgyConfig(contractPath)
  };

  const relConfigPath = relTargetMap[options.target];
  const configAbs = path.resolve(cwd, relConfigPath);
  const generatedObj = JSON.parse(generatedMap[options.target]) as Record<string, unknown>;

  fs.mkdirSync(path.dirname(configAbs), { recursive: true });

  let created = false;
  let merged = false;
  let finalObj: Record<string, unknown>;

  if (!fs.existsSync(configAbs)) {
    created = true;
    finalObj = generatedObj;
  } else {
    merged = true;
    const existingObj = JSON.parse(fs.readFileSync(configAbs, 'utf8')) as Record<string, unknown>;
    if (options.target === 'agy') {
      finalObj = {
        ...existingObj,
        'diffpact-guard': generatedObj['diffpact-guard']
      };
    } else {
      const existingHooks =
        typeof existingObj.hooks === 'object' && existingObj.hooks !== null && !Array.isArray(existingObj.hooks)
          ? (existingObj.hooks as Record<string, unknown>)
          : {};
      const incomingHooks = generatedObj.hooks as Record<string, unknown[]>;
      const mergedHooks: Record<string, unknown> = { ...existingHooks };
      for (const [eventKey, incomingList] of Object.entries(incomingHooks)) {
        mergedHooks[eventKey] = mergeHookArraysIdempotently(existingHooks[eventKey], incomingList);
      }
      finalObj = {
        ...existingObj,
        hooks: mergedHooks
      };
    }
  }

  fs.writeFileSync(configAbs, JSON.stringify(finalObj, null, 2) + '\n', 'utf8');

  if (options.excludeInGitInfo) {
    try {
      const repoRoot = resolveRepoRoot(cwd);
      ensureGitInfoExclude(repoRoot, '.diffpact/');
      ensureGitInfoExclude(repoRoot, relConfigPath);
    } catch {
      // ignore if outside git repo
    }
  }

  return {
    configPath: configAbs,
    created,
    merged
  };
}
