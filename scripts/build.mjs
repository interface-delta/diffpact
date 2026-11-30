#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const srcDir = path.join(pkgRoot, 'src');
const distDir = path.join(pkgRoot, 'dist');

function rewriteTsSpecifiers(jsCode) {
  return jsCode
    .replace(
      /((?:from|import)\s*\(\s*['"]|(?:from|import)\s+['"])(\.[^'"]+?)\.ts(['"])/g,
      '$1$2.js$3'
    )
    .replace(/(new\s+URL\(\s*['"])(\.[^'"]+?)\.ts(['"])/g, '$1$2.js$3');
}

function transpileTree(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  let count = 0;
  for (const ent of fs.readdirSync(fromDir, { withFileTypes: true })) {
    const srcFull = path.join(fromDir, ent.name);
    const dstFull = path.join(toDir, ent.name);
    if (ent.isDirectory()) {
      count += transpileTree(srcFull, dstFull);
    } else if (ent.name.endsWith('.ts')) {
      const raw = fs.readFileSync(srcFull, 'utf8');
      const stripped = stripTypeScriptTypes(raw, { mode: 'strip' });
      const rewritten = rewriteTsSpecifiers(stripped);
      fs.writeFileSync(dstFull.replace(/\.ts$/, '.js'), rewritten, 'utf8');
      count += 1;
    } else {
      fs.copyFileSync(srcFull, dstFull);
    }
  }
  return count;
}

function findTscAndNodeTypes() {
  const roots = [pkgRoot, path.resolve(pkgRoot, '../..'), path.resolve(pkgRoot, '../../..')];
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const tscCandidates = [
    ...(process.env.TSC_BIN ? [process.env.TSC_BIN] : []),
    path.join(pkgRoot, 'node_modules/.bin/tsc'),
    ...pathDirs.map((d) => path.join(d, 'tsc'))
  ];
  const typesCandidates = [
    ...(process.env.NODE_TYPES_ROOT ? [process.env.NODE_TYPES_ROOT] : []),
    path.join(pkgRoot, 'node_modules/@types')
  ];

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const directTsc = path.join(root, 'node_modules/.bin/tsc');
    if (fs.existsSync(directTsc)) tscCandidates.push(directTsc);
    const directTypes = path.join(root, 'node_modules/@types');
    if (fs.existsSync(path.join(directTypes, 'node'))) typesCandidates.push(directTypes);
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const subTsc = path.join(root, ent.name, 'node_modules/.bin/tsc');
        if (fs.existsSync(subTsc)) tscCandidates.push(subTsc);
        const subTypes = path.join(root, ent.name, 'node_modules/@types');
        if (fs.existsSync(path.join(subTypes, 'node'))) typesCandidates.push(subTypes);
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  return {
    tscBin: tscCandidates.find((p) => fs.existsSync(p)) ?? null,
    typesRoot: typesCandidates.find((p) => fs.existsSync(path.join(p, 'node'))) ?? null
  };
}

const skipTypes = process.argv.includes('--skip-types');
const requireTypes = process.argv.includes('--require-types');
const { tscBin, typesRoot } = skipTypes ? { tscBin: null, typesRoot: null } : findTscAndNodeTypes();

if (tscBin || skipTypes) {
  fs.rmSync(distDir, { recursive: true, force: true });
} else {
  fs.mkdirSync(distDir, { recursive: true });
}
const jsCount = transpileTree(srcDir, distDir);

let emittedTypes = false;

if (!skipTypes) {
  if (tscBin) {
    const extraArgs =
      !fs.existsSync(path.join(pkgRoot, 'node_modules/@types/node')) && typesRoot
        ? ['--typeRoots', typesRoot, '--types', 'node']
        : [];
    execFileSync(tscBin, ['-p', path.join(pkgRoot, 'tsconfig.build.json'), ...extraArgs], {
      cwd: pkgRoot,
      stdio: 'inherit'
    });
    emittedTypes = true;
  } else if (requireTypes) {
    console.error('diffpact build: tsc not found for .d.ts emission');
    process.exit(1);
  }
}

console.error(
  `diffpact build: emitted ${jsCount} ESM JS modules${emittedTypes ? ' + .d.ts declarations' : ''} -> dist/`
);
