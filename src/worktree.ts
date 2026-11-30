import fs from 'node:fs';
import path from 'node:path';
import { evaluatePathBoundary } from './boundaries.ts';
import {
  collectRepoChanges,
  ensureGitInfoExclude,
  resolveCurrentBranch,
  resolveHeadSha,
  resolveRepoRoot,
  runGitText
} from './git.ts';
import { checkStatus } from './review.ts';
import { generateTaskReport } from './report.ts';
import type { ExitCode, TaskContractV01, ViolationItem } from './types.ts';

export interface DirtyTreeDiagnostics {
  clean: boolean;
  dirtyEntries: Array<{ status: string; path: string; isSymlink: boolean }>;
  outOfBoundsViolations: ViolationItem[];
  symlinkGitignoreHints: string[];
}

function readTrailingSlashGitignoreEntries(repoRoot: string): Set<string> {
  const entries = new Set<string>();
  const giPath = path.join(repoRoot, '.gitignore');
  if (!fs.existsSync(giPath)) return entries;
  try {
    const raw = fs.readFileSync(giPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
      if (trimmed.endsWith('/')) {
        entries.add(trimmed.replace(/^\/+/, '').replace(/\/+$/, ''));
      }
    }
  } catch {
    // ignore read errors
  }
  return entries;
}

/**
 * Inspects dirty/untracked paths in `repoRoot` against `contract`, producing:
 * - Human-readable dirty file entries (`?? path`, `M path`, etc.)
 * - Out-of-bounds violations for `--resume` pre-flight validation
 * - Actionable hints when an untracked symlink matches a trailing-slash `.gitignore` pattern
 *   (e.g. `ln -s .../node_modules node_modules` vs `.gitignore` containing `node_modules/`).
 */
export function inspectDirtyTreeDiagnostics(
  repoRoot: string,
  contract: Pick<TaskContractV01, 'allowed_paths' | 'read_only_paths' | 'forbidden_paths'>
): DirtyTreeDiagnostics {
  const head = resolveHeadSha(repoRoot);
  const snap = collectRepoChanges(repoRoot, head, head);
  const dirtyEntries: Array<{ status: string; path: string; isSymlink: boolean }> = [];
  const outOfBoundsViolations: ViolationItem[] = [];
  const symlinkGitignoreHints: string[] = [];

  const trailingSlashIgnores = readTrailingSlashGitignoreEntries(repoRoot);

  for (const ch of snap.changedFiles) {
    const isSym = Boolean(ch.is_symlink);
    dirtyEntries.push({ status: ch.status, path: ch.path, isSymlink: isSym });
    const v = evaluatePathBoundary(ch.path, repoRoot, contract);
    if (v) outOfBoundsViolations.push(v);
  }

  for (const u of snap.untrackedFiles) {
    let isSym = false;
    try {
      isSym = fs.lstatSync(path.join(repoRoot, u)).isSymbolicLink();
    } catch {
      isSym = false;
    }
    dirtyEntries.push({ status: '??', path: u, isSymlink: isSym });
    const v = evaluatePathBoundary(u, repoRoot, contract);
    if (v) outOfBoundsViolations.push(v);

    if (isSym) {
      const norm = u.replace(/^\/+/, '').replace(/\/+$/, '');
      if (trailingSlashIgnores.has(norm) || trailingSlashIgnores.has(path.basename(norm))) {
        symlinkGitignoreHints.push(
          `Untracked symlink "${u}" matches trailing-slash ".gitignore" entry "${norm}/" (Git only ignores directories for trailing-slash rules). Add "${norm}" (without trailing slash) to ".git/info/exclude" or create worktrees with "diffpact worktree create --share-node-modules".`
        );
      }
    }
  }

  return {
    clean: snap.workingTreeClean,
    dirtyEntries,
    outOfBoundsViolations,
    symlinkGitignoreHints
  };
}

export interface CreateWorktreeOptions {
  cwd?: string;
  dir: string;
  branch: string;
  fromRef?: string;
  shareNodeModules?: boolean;
  nodeModulesDirs?: string[];
}

export interface CreateWorktreeResult {
  worktreePath: string;
  branch: string;
  sharedNodeModules: boolean;
  nodeModulesTarget?: string;
  sharedNodeModulesPaths?: string[];
  workspaceMode?: 'symlink' | 'workspace-overlay';
  workspacePackagesLinked?: string[];
  nodeModulesNote?: string;
}

function parsePnpmWorkspacePatterns(yamlText: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, '');
    const trimmed = noComment.trim();
    if (!trimmed) continue;
    if (/^packages\s*:/.test(trimmed)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!/^\s+/.test(noComment) && !trimmed.startsWith('-')) {
        inPackages = false;
        continue;
      }
      const itemMatch = trimmed.match(/^-\s+(.+)$/);
      if (itemMatch && itemMatch[1]) {
        const val = itemMatch[1].trim().replace(/^['"]|['"]$/g, '');
        if (val) patterns.push(val);
      }
    }
  }
  return patterns;
}

function readWorkspacePatterns(repoDir: string): string[] {
  const patterns: string[] = [];
  const pkgPath = path.join(repoDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        workspaces?: unknown;
      };
      if (Array.isArray(pkg.workspaces)) {
        for (const item of pkg.workspaces) {
          if (typeof item === 'string' && item.trim()) patterns.push(item.trim());
        }
      } else if (
        pkg.workspaces &&
        typeof pkg.workspaces === 'object' &&
        Array.isArray((pkg.workspaces as { packages?: unknown }).packages)
      ) {
        for (const item of (pkg.workspaces as { packages: unknown[] }).packages) {
          if (typeof item === 'string' && item.trim()) patterns.push(item.trim());
        }
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const pnpmPath = path.join(repoDir, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmPath)) {
    try {
      patterns.push(...parsePnpmWorkspacePatterns(fs.readFileSync(pnpmPath, 'utf8')));
    } catch {
      // ignore unreadable pnpm-workspace.yaml
    }
  }

  return patterns;
}

function globSegmentToRegex(segment: string): RegExp {
  const escaped = segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${escaped}$`);
}

function listSubdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'node_modules' && d.name !== '.git')
      .map((d) => d.name);
  } catch {
    return [];
  }
}

function expandWorkspacePattern(rootDir: string, rawPattern: string): string[] {
  const norm = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm) return [];
  const segments = norm.split('/').filter(Boolean);
  let currentDirs = [rootDir];

  for (const seg of segments) {
    const nextDirs: string[] = [];
    for (const cur of currentDirs) {
      if (seg === '**') {
        const stack = [cur];
        while (stack.length > 0) {
          const d = stack.pop()!;
          nextDirs.push(d);
          for (const sub of listSubdirs(d)) {
            stack.push(path.join(d, sub));
          }
        }
      } else if (seg.includes('*') || seg.includes('?')) {
        const rx = globSegmentToRegex(seg);
        for (const sub of listSubdirs(cur)) {
          if (rx.test(sub)) nextDirs.push(path.join(cur, sub));
        }
      } else {
        const candidate = path.join(cur, seg);
        try {
          if (fs.statSync(candidate).isDirectory()) nextDirs.push(candidate);
        } catch {
          // ignore missing path
        }
      }
    }
    currentDirs = nextDirs;
    if (currentDirs.length === 0) break;
  }

  return currentDirs;
}

/**
 * Discovers local npm/pnpm workspace packages inside `worktreeRoot`, returning
 * a map of `<package-name>` -> `<absolute path inside worktreeRoot>`.
 */
export function discoverLocalWorkspaces(worktreeRoot: string): Map<string, string> {
  const rawPatterns = readWorkspacePatterns(worktreeRoot);
  const included = new Set<string>();
  const excluded = new Set<string>();

  for (const pat of rawPatterns) {
    if (pat.startsWith('!')) {
      for (const dir of expandWorkspacePattern(worktreeRoot, pat.slice(1))) {
        excluded.add(path.resolve(dir));
      }
    } else {
      for (const dir of expandWorkspacePattern(worktreeRoot, pat)) {
        included.add(path.resolve(dir));
      }
    }
  }

  const packages = new Map<string, string>();
  for (const dir of included) {
    if (excluded.has(dir)) continue;
    const pkgJsonPath = path.join(dir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as { name?: unknown };
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        packages.set(parsed.name.trim(), dir);
      }
    } catch {
      // ignore invalid workspace package.json
    }
  }
  return packages;
}

function setupWorkspaceAwareNodeModules(
  mainNodeModules: string,
  worktreeRoot: string,
  localWorkspaces: Map<string, string>
): string[] {
  const wtNodeModules = path.join(worktreeRoot, 'node_modules');
  fs.mkdirSync(wtNodeModules, { recursive: true });

  const localScopes = new Set<string>();
  for (const pkgName of localWorkspaces.keys()) {
    if (pkgName.startsWith('@') && pkgName.includes('/')) {
      localScopes.add(pkgName.split('/')[0]!);
    }
  }

  for (const entry of fs.readdirSync(mainNodeModules)) {
    const srcEntry = path.join(mainNodeModules, entry);
    const dstEntry = path.join(wtNodeModules, entry);

    if (localWorkspaces.has(entry)) {
      continue;
    }

    if (entry.startsWith('@') && localScopes.has(entry)) {
      fs.mkdirSync(dstEntry, { recursive: true });
      try {
        if (fs.statSync(srcEntry).isDirectory()) {
          for (const subEntry of fs.readdirSync(srcEntry)) {
            const fullName = `${entry}/${subEntry}`;
            if (localWorkspaces.has(fullName)) continue;
            const subDst = path.join(dstEntry, subEntry);
            if (!fs.existsSync(subDst)) {
              fs.symlinkSync(path.join(srcEntry, subEntry), subDst);
            }
          }
        }
      } catch {
        // ignore broken scope directory
      }
      continue;
    }

    if (!fs.existsSync(dstEntry)) {
      fs.symlinkSync(srcEntry, dstEntry);
    }
  }

  const linkedNames: string[] = [];
  for (const [pkgName, localDir] of localWorkspaces.entries()) {
    if (pkgName.startsWith('@') && pkgName.includes('/')) {
      const [scope, subName] = pkgName.split('/');
      const scopeDir = path.join(wtNodeModules, scope!);
      fs.mkdirSync(scopeDir, { recursive: true });
      const linkDst = path.join(scopeDir, subName!);
      if (!fs.existsSync(linkDst)) {
        fs.symlinkSync(localDir, linkDst);
      }
    } else {
      const linkDst = path.join(wtNodeModules, pkgName);
      if (!fs.existsSync(linkDst)) {
        fs.symlinkSync(localDir, linkDst);
      }
    }
    linkedNames.push(pkgName);
  }

  return linkedNames.sort();
}

function resolveMainRepoRoot(repoRoot: string): string {
  try {
    const commonDirRaw = runGitText(repoRoot, ['rev-parse', '--git-common-dir']).trim();
    const commonAbs = path.resolve(repoRoot, commonDirRaw);
    if (path.basename(commonAbs) === '.git') {
      return path.dirname(commonAbs);
    }
  } catch {
    // fallback
  }
  return repoRoot;
}

const SKIP_NM_SCAN_DIRS = new Set([
  '.git',
  '.diffpact',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo'
]);

function discoverNodeModulesPackageDirs(mainRepoRoot: string, explicitDirs?: string[]): string[] {
  if (explicitDirs && explicitDirs.length > 0) {
    return explicitDirs.map((d) => d.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''));
  }

  if (fs.existsSync(path.join(mainRepoRoot, 'node_modules'))) {
    return [''];
  }

  const found: string[] = [];
  const scan = (relPrefix: string, depth: number): void => {
    if (depth > 2) return;
    const absDir = relPrefix ? path.join(mainRepoRoot, relPrefix) : mainRepoRoot;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || SKIP_NM_SCAN_DIRS.has(ent.name)) continue;
      const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const childAbs = path.join(mainRepoRoot, childRel);
      const hasPkg = fs.existsSync(path.join(childAbs, 'package.json'));
      const hasNm = fs.existsSync(path.join(childAbs, 'node_modules'));
      if (hasPkg && hasNm) {
        found.push(childRel);
      } else if (depth < 2) {
        scan(childRel, depth + 1);
      }
    }
  };
  scan('', 1);
  return found.sort();
}

function copyDirectoryRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name === 'archive') continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyDirectoryRecursive(srcPath, dstPath);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function archiveWorktreeEvidence(options: {
  mainRepoRoot: string;
  worktreeRoot: string;
  contractPath: string;
  branch?: string;
  archiveDirOverride?: string;
}): string | undefined {
  const contractAbs = path.resolve(options.worktreeRoot, options.contractPath);
  const pactDir = path.dirname(contractAbs);
  if (!fs.existsSync(pactDir)) return undefined;

  let taskSlug = options.branch ?? path.basename(options.worktreeRoot);
  let shortSha = 'unknown';

  try {
    if (fs.existsSync(contractAbs)) {
      const c = JSON.parse(fs.readFileSync(contractAbs, 'utf8')) as { task_id?: string };
      if (typeof c.task_id === 'string' && c.task_id.trim()) taskSlug = c.task_id.trim();
    }
  } catch {
    // keep fallback
  }

  try {
    const receiptPath = path.join(pactDir, 'receipt.json');
    if (fs.existsSync(receiptPath)) {
      const r = JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as { candidate_sha?: string };
      if (typeof r.candidate_sha === 'string' && r.candidate_sha.length >= 7) {
        shortSha = r.candidate_sha.slice(0, 8);
      }
    } else {
      shortSha = resolveHeadSha(options.worktreeRoot).slice(0, 8);
    }
  } catch {
    // keep fallback
  }

  const safeSlug = taskSlug.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'task';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destDir = options.archiveDirOverride
    ? path.resolve(options.mainRepoRoot, options.archiveDirOverride)
    : path.join(options.mainRepoRoot, '.diffpact', 'archive', `${stamp}-${safeSlug}-${shortSha}`);

  copyDirectoryRecursive(pactDir, destDir);

  // Also export durable Markdown + JSON reports alongside raw contract/receipt/reviews
  if (fs.existsSync(contractAbs)) {
    const md = generateTaskReport({ contractPath: options.contractPath, cwd: options.worktreeRoot, format: 'markdown' });
    if (md.output) fs.writeFileSync(path.join(destDir, 'report.md'), md.output, 'utf8');
    const js = generateTaskReport({ contractPath: options.contractPath, cwd: options.worktreeRoot, format: 'json' });
    if (js.output) fs.writeFileSync(path.join(destDir, 'report.json'), js.output, 'utf8');
  }

  // Ensure main repo ignores .diffpact/ so durable archives never dirty git status
  try {
    ensureGitInfoExclude(options.mainRepoRoot, '.diffpact/');
  } catch {
    // ignore if non-git
  }

  return destDir;
}

/**
 * Creates a linked Git worktree with `.diffpact/` pre-excluded and optional clean
 * `node_modules` sharing:
 * - For standard repos: symlinks `<main>/node_modules` and excludes `node_modules` in `.git/info/exclude`.
 * - For npm/pnpm workspace monorepos: creates a real `<worktree>/node_modules` directory that
 *   symlinks third-party dependencies from `<main>/node_modules` while pointing every local
 *   workspace package (`@scope/pkg` or unscoped) to the worktree's own directory.
 * - For subdirectory apps (e.g. `site/package.json` + `site/node_modules`): auto-discovers
 *   depth 1-2 package subdirectories or honors explicit `nodeModulesDirs` (`--node-modules-dir`).
 */
export function createManagedWorktree(options: CreateWorktreeOptions): CreateWorktreeResult {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = resolveRepoRoot(cwd);
  const targetAbs = path.resolve(cwd, options.dir);

  const addArgs = ['worktree', 'add', '-b', options.branch, targetAbs];
  if (options.fromRef) addArgs.push(options.fromRef);
  runGitText(repoRoot, addArgs);

  const resolvedWt = fs.realpathSync(targetAbs);
  ensureGitInfoExclude(resolvedWt, '.diffpact/');

  let sharedNodeModules = false;
  let nodeModulesTarget: string | undefined;
  const sharedNodeModulesPaths: string[] = [];
  let workspaceMode: 'symlink' | 'workspace-overlay' | undefined;
  let workspacePackagesLinked: string[] | undefined;
  let nodeModulesNote: string | undefined;

  if (options.shareNodeModules || (options.nodeModulesDirs && options.nodeModulesDirs.length > 0)) {
    const mainRepoRoot = resolveMainRepoRoot(repoRoot);
    const pkgDirs = discoverNodeModulesPackageDirs(mainRepoRoot, options.nodeModulesDirs);

    for (const relPkgDir of pkgDirs) {
      const mainPkgRoot = relPkgDir ? path.join(mainRepoRoot, relPkgDir) : mainRepoRoot;
      const wtPkgRoot = relPkgDir ? path.join(resolvedWt, relPkgDir) : resolvedWt;
      const candidateNm = path.join(mainPkgRoot, 'node_modules');
      const linkPath = path.join(wtPkgRoot, 'node_modules');
      const relNmPath = relPkgDir ? `${relPkgDir}/node_modules` : 'node_modules';

      if (!fs.existsSync(candidateNm)) {
        if (options.nodeModulesDirs && options.nodeModulesDirs.length > 0) {
          nodeModulesNote = `Requested node_modules directory "${relNmPath}" does not exist in main checkout "${mainRepoRoot}".`;
        }
        continue;
      }
      if (!fs.existsSync(wtPkgRoot) || fs.existsSync(linkPath)) {
        continue;
      }

      const localWorkspaces = discoverLocalWorkspaces(wtPkgRoot);
      if (localWorkspaces.size > 0) {
        const linked = setupWorkspaceAwareNodeModules(candidateNm, wtPkgRoot, localWorkspaces);
        workspacePackagesLinked = [...(workspacePackagesLinked ?? []), ...linked].sort();
        ensureGitInfoExclude(resolvedWt, `${relNmPath}/`);
        ensureGitInfoExclude(resolvedWt, relNmPath);
        workspaceMode = 'workspace-overlay';
      } else {
        fs.symlinkSync(candidateNm, linkPath);
        ensureGitInfoExclude(resolvedWt, relNmPath);
        if (!workspaceMode) workspaceMode = 'symlink';
      }
      sharedNodeModules = true;
      if (!nodeModulesTarget) nodeModulesTarget = candidateNm;
      sharedNodeModulesPaths.push(relNmPath);
    }

    if (!sharedNodeModules && !nodeModulesNote) {
      nodeModulesNote =
        'No node_modules directory found at repo root or depth 1-2 package subdirectories (run `npm install` in main checkout or pass `--node-modules-dir <subdir>`).';
    }
  }

  return {
    worktreePath: resolvedWt,
    branch: options.branch,
    sharedNodeModules,
    ...(nodeModulesTarget ? { nodeModulesTarget } : {}),
    ...(sharedNodeModulesPaths.length > 0 ? { sharedNodeModulesPaths } : {}),
    ...(workspaceMode ? { workspaceMode } : {}),
    ...(workspacePackagesLinked ? { workspacePackagesLinked } : {}),
    ...(nodeModulesNote ? { nodeModulesNote } : {})
  };
}

export interface RemoveWorktreeOptions {
  cwd?: string;
  dir: string;
  deleteBranch?: boolean;
  forceDeleteBranch?: boolean;
  force?: boolean;
  requireVerified?: boolean;
  contractPath?: string;
  archiveDir?: string;
  noArchive?: boolean;
}

export interface RemoveWorktreeResult {
  ok: boolean;
  exitCode: ExitCode;
  worktreePath: string;
  branch?: string;
  branchDeleted: boolean;
  branchDeleteMode?: '-d' | '-D';
  archivedTo?: string;
  error?: string;
}

/**
 * Removes a linked Git worktree cleanly (companion to `createManagedWorktree`),
 * archiving `.diffpact/` evidence (contract, receipt, reviews, amendments, ledger, and reports)
 * into `<main>/.diffpact/archive/` by default before removal, optionally verifying
 * `diffpact status --require-review` passes first and deleting the worktree's feature branch
 * (never deleting `main` or `master`).
 */
export function removeManagedWorktree(options: RemoveWorktreeOptions): RemoveWorktreeResult {
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = resolveRepoRoot(cwd);
  const mainRepoRoot = resolveMainRepoRoot(repoRoot);
  const targetAbs = fs.existsSync(path.resolve(cwd, options.dir))
    ? fs.realpathSync(path.resolve(cwd, options.dir))
    : path.resolve(cwd, options.dir);

  if (targetAbs === repoRoot || targetAbs === mainRepoRoot) {
    return {
      ok: false,
      exitCode: 1,
      worktreePath: targetAbs,
      branchDeleted: false,
      error: 'Refusing to remove the primary repository root as a linked worktree'
    };
  }

  const contractPath = options.contractPath ?? '.diffpact/contract.json';

  if (options.requireVerified && !options.force) {
    const st = checkStatus({
      contractPath,
      cwd: targetAbs,
      requireReview: true
    });
    if (st.exit_code !== 0) {
      return {
        ok: false,
        exitCode: st.exit_code,
        worktreePath: targetAbs,
        branchDeleted: false,
        error: `Worktree has not passed diffpact status --require-review (exit ${st.exit_code}: ${st.reason}). Pass --force to remove anyway.`
      };
    }
  }

  let branch: string | undefined;
  try {
    const b = resolveCurrentBranch(targetAbs);
    if (b && b !== 'HEAD') branch = b;
  } catch {
    branch = undefined;
  }

  // Durably archive .diffpact/ evidence before deleting the worktree (unless --no-archive)
  let archivedTo: string | undefined;
  if (!options.noArchive) {
    try {
      archivedTo = archiveWorktreeEvidence({
        mainRepoRoot,
        worktreeRoot: targetAbs,
        contractPath,
        branch,
        archiveDirOverride: options.archiveDir
      });
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        worktreePath: targetAbs,
        ...(branch ? { branch } : {}),
        branchDeleted: false,
        error: `Failed to archive .diffpact evidence before worktree removal: ${(err as Error).message}`
      };
    }
  }

  const removeArgs = ['worktree', 'remove'];
  if (options.force) removeArgs.push('--force');
  removeArgs.push(targetAbs);

  try {
    runGitText(repoRoot, removeArgs);
    runGitText(repoRoot, ['worktree', 'prune']);
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      worktreePath: targetAbs,
      ...(branch ? { branch } : {}),
      ...(archivedTo ? { archivedTo } : {}),
      branchDeleted: false,
      error: (err as Error).message
    };
  }

  let branchDeleted = false;
  let branchDeleteMode: '-d' | '-D' | undefined;
  const shouldDeleteBranch = Boolean(options.deleteBranch || options.forceDeleteBranch);
  if (shouldDeleteBranch && branch && branch !== 'main' && branch !== 'master') {
    const deleteFlag: '-d' | '-D' =
      options.force || options.forceDeleteBranch || options.requireVerified ? '-D' : '-d';
    try {
      runGitText(repoRoot, ['branch', deleteFlag, branch]);
      branchDeleted = true;
      branchDeleteMode = deleteFlag;
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        worktreePath: targetAbs,
        branch,
        ...(archivedTo ? { archivedTo } : {}),
        branchDeleted: false,
        error: `Worktree removed, but deleting branch "${branch}" failed: ${(err as Error).message}`
      };
    }
  }

  return {
    ok: true,
    exitCode: 0,
    worktreePath: targetAbs,
    ...(branch ? { branch } : {}),
    branchDeleted,
    ...(branchDeleteMode ? { branchDeleteMode } : {}),
    ...(archivedTo ? { archivedTo } : {})
  };
}

