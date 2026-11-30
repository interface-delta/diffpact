import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ChangedFileEntry } from './types.ts';
import { sha256Hex } from './canonical-json.ts';

export function runGitBuffer(cwd: string, args: readonly string[]): Buffer {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

export function runGitText(cwd: string, args: readonly string[]): string {
  return runGitBuffer(cwd, args).toString('utf8');
}

export function resolveRepoRoot(cwd: string): string {
  return fs.realpathSync(runGitText(cwd, ['rev-parse', '--show-toplevel']).trim());
}

export function resolveHeadSha(cwd: string): string {
  return runGitText(cwd, ['rev-parse', 'HEAD']).trim();
}

export function resolveCurrentBranch(cwd: string): string {
  return runGitText(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
}

export function ensureGitInfoExclude(cwd: string, entry = '.diffpact/'): void {
  try {
    const rawExcludePath = runGitText(cwd, ['rev-parse', '--git-path', 'info/exclude']).trim();
    const excludeAbs = path.resolve(cwd, rawExcludePath);
    fs.mkdirSync(path.dirname(excludeAbs), { recursive: true });
    const existing = fs.existsSync(excludeAbs) ? fs.readFileSync(excludeAbs, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(entry) && !lines.includes(entry.replace(/\/$/, ''))) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludeAbs, `${prefix}${entry}\n`);
    }
  } catch {
    // Non-fatal if git info/exclude is read-only
  }
}

export function commitExists(cwd: string, sha: string): boolean {
  try {
    runGitBuffer(cwd, ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a full SHA, abbreviated short SHA (e.g. 7 chars), or Git ref (e.g. HEAD~1, main)
 * to its canonical 40-character lowercase commit SHA-1, or returns null if unresolvable.
 */
export function resolveCommitSha(cwd: string, refOrSha: string): string | null {
  const trimmed = refOrSha.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('-')) return null;
  try {
    const resolved = runGitText(cwd, ['rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`]).trim();
    return /^[0-9a-f]{40}$/.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export function isAncestor(cwd: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    runGitBuffer(cwd, ['merge-base', '--is-ancestor', ancestorSha, descendantSha]);
    return true;
  } catch {
    return false;
  }
}

function parseNameStatusZ(buf: Buffer): Array<{ status: string; path: string; old_path?: string }> {
  if (buf.length === 0) return [];
  const tokens = buf.toString('utf8').split('\0');
  if (tokens[tokens.length - 1] === '') tokens.pop();

  const entries: Array<{ status: string; path: string; old_path?: string }> = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i]!;
    i += 1;
    if (status.startsWith('R') || status.startsWith('C')) {
      const old_path = tokens[i] ?? '';
      const new_path = tokens[i + 1] ?? '';
      i += 2;
      entries.push({ status, path: new_path, old_path });
    } else {
      const p = tokens[i] ?? '';
      i += 1;
      entries.push({ status, path: p });
    }
  }
  return entries;
}

function isInternalArtifactPath(relPosixPath: string): boolean {
  return relPosixPath === '.diffpact' || relPosixPath.startsWith('.diffpact/');
}

function checkSymlinkInTreeOrDisk(repoRoot: string, relPosixPath: string, committedSymlinks: Set<string>): boolean {
  if (committedSymlinks.has(relPosixPath)) return true;
  const full = path.join(repoRoot, relPosixPath);
  try {
    return fs.lstatSync(full).isSymbolicLink();
  } catch {
    return false;
  }
}

function checkSubmoduleInTreeOrDisk(repoRoot: string, relPosixPath: string, specialSubmodules: Set<string>): boolean {
  if (specialSubmodules.has(relPosixPath)) return true;
  const full = path.join(repoRoot, relPosixPath);
  try {
    if (fs.lstatSync(full).isDirectory() && fs.existsSync(path.join(full, '.git'))) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function collectSpecialGitModes(repoRoot: string, ref: string): {
  symlinks: Set<string>;
  submodules: Set<string>;
} {
  const symlinks = new Set<string>();
  const submodules = new Set<string>();
  try {
    const out = runGitBuffer(repoRoot, ['ls-tree', '-r', '-z', ref]).toString('utf8');
    for (const record of out.split('\0')) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx);
      const filePath = record.slice(tabIdx + 1);
      if (meta.startsWith('120000 ')) symlinks.add(filePath);
      if (meta.startsWith('160000 ')) submodules.add(filePath);
    }
  } catch {
    // ignore unborn tree
  }
  try {
    const staged = runGitBuffer(repoRoot, ['ls-files', '--stage', '-z']).toString('utf8');
    for (const record of staged.split('\0')) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = record.slice(0, tabIdx);
      const filePath = record.slice(tabIdx + 1);
      if (meta.startsWith('120000 ')) symlinks.add(filePath);
      if (meta.startsWith('160000 ')) submodules.add(filePath);
    }
  } catch {
    // ignore
  }
  return { symlinks, submodules };
}

export interface RepoChangeSnapshot {
  changedFiles: ChangedFileEntry[];
  untrackedFiles: string[];
  workingTreeClean: boolean;
  trackedTreeClean: boolean;
  rawDiffSha256: string;
}

/**
 * Collects all file changes between `startingSha` and the current repository state
 * (`startingSha..HEAD`, staged changes, unstaged changes, and untracked files),
 * excluding internal `.diffpact/` state files from dirty-worktree accounting.
 */
export function collectRepoChanges(repoRoot: string, startingSha: string, headSha: string): RepoChangeSnapshot {
  const committedBuf = runGitBuffer(repoRoot, ['diff', '--name-status', '-M', '-z', `${startingSha}..${headSha}`]);
  const workingBuf = runGitBuffer(repoRoot, ['diff', '--name-status', '-M', '-z', 'HEAD']);
  const untrackedBuf = runGitBuffer(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);

  const committedEntries = parseNameStatusZ(committedBuf);
  const workingEntries = parseNameStatusZ(workingBuf).filter((e) => !isInternalArtifactPath(e.path));

  const untrackedAll = untrackedBuf
    .toString('utf8')
    .split('\0')
    .filter((p) => p.length > 0);
  const untrackedFiles = untrackedAll.filter((p) => !isInternalArtifactPath(p)).sort();

  const specialModes = collectSpecialGitModes(repoRoot, headSha);
  const byKey = new Map<string, ChangedFileEntry>();

  for (const e of [...committedEntries, ...workingEntries]) {
    if (isInternalArtifactPath(e.path) && (!e.old_path || isInternalArtifactPath(e.old_path))) {
      continue;
    }
    const is_symlink = checkSymlinkInTreeOrDisk(repoRoot, e.path, specialModes.symlinks);
    const is_submodule = checkSubmoduleInTreeOrDisk(repoRoot, e.path, specialModes.submodules);
    byKey.set(`${e.path}|${e.old_path ?? ''}`, {
      status: e.status,
      path: e.path,
      ...(e.old_path ? { old_path: e.old_path } : {}),
      ...(is_symlink ? { is_symlink: true } : {}),
      ...(is_submodule ? { is_submodule: true } : {})
    });
  }

  const changedFiles = [...byKey.values()].sort((a, b) => a.path.localeCompare(b.path));
  const trackedTreeClean = workingEntries.length === 0;
  const workingTreeClean = trackedTreeClean && untrackedFiles.length === 0;

  const rawDiffBuf = runGitBuffer(repoRoot, [
    'diff',
    '--binary',
    '--no-ext-diff',
    `${startingSha}..${headSha}`,
    '--',
    '.',
    ':(exclude).diffpact'
  ]);
  const rawDiffSha256 = sha256Hex(rawDiffBuf);

  return {
    changedFiles,
    untrackedFiles,
    workingTreeClean,
    trackedTreeClean,
    rawDiffSha256
  };
}
