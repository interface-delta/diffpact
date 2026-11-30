import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');

function resolveMainRepoRootFromWorktree() {
  try {
    const commonDirRaw = execFileSync(
      'git',
      ['--no-optional-locks', '-C', pkgRoot, 'rev-parse', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
    const commonDirAbs = path.resolve(pkgRoot, commonDirRaw);
    if (path.basename(commonDirAbs) === '.git') {
      return path.dirname(commonDirAbs);
    }
  } catch {
    // Not inside a git worktree
  }
  return null;
}

function findSiblingNodeModules(subpath) {
  const mainRepoRoot = resolveMainRepoRootFromWorktree();
  const rootsToScan = [
    path.resolve(pkgRoot, '../..'),
    path.resolve(pkgRoot, '../../..'),
    ...(mainRepoRoot ? [mainRepoRoot, path.resolve(mainRepoRoot, '..')] : [])
  ];
  const matches = [];
  const seenRoots = new Set();
  for (const scanRoot of rootsToScan) {
    if (seenRoots.has(scanRoot) || !fs.existsSync(scanRoot)) continue;
    seenRoots.add(scanRoot);
    const directCandidate = path.join(scanRoot, 'node_modules', subpath);
    if (fs.existsSync(directCandidate)) matches.push(directCandidate);
    let entries = [];
    try {
      entries = fs.readdirSync(scanRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const candidate = path.join(scanRoot, entry.name, 'node_modules', subpath);
      if (fs.existsSync(candidate)) matches.push(candidate);
    }
  }
  return matches;
}

const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
const candidateTscPaths = [
  ...(process.env.TSC_BIN ? [process.env.TSC_BIN] : []),
  path.join(pkgRoot, 'node_modules/.bin/tsc'),
  ...pathDirs.map((d) => path.join(d, 'tsc')),
  ...findSiblingNodeModules('.bin/tsc')
];

const tscBin = candidateTscPaths.find((p) => fs.existsSync(p));
if (!tscBin) {
  console.error('No TypeScript compiler binary found. Install devDependencies or set TSC_BIN.');
  process.exit(1);
}

const localNodeTypes = path.join(pkgRoot, 'node_modules/@types/node');
const extraArgs = [];
if (!fs.existsSync(localNodeTypes)) {
  const siblingTypesRoots = [
    ...(process.env.NODE_TYPES_ROOT ? [process.env.NODE_TYPES_ROOT] : []),
    ...findSiblingNodeModules('@types').filter((p) => fs.existsSync(path.join(p, 'node')))
  ];
  if (siblingTypesRoots[0]) {
    extraArgs.push('--typeRoots', siblingTypesRoots[0], '--types', 'node');
  }
}

execFileSync(tscBin, ['-p', path.join(pkgRoot, 'tsconfig.json'), ...extraArgs], {
  cwd: pkgRoot,
  stdio: 'inherit'
});
console.log('diffpact typecheck: PASS (0 errors)');
