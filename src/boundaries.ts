import path from 'node:path';
import type { TaskContractV01, ViolationItem } from './types.ts';

/**
 * Converts a path to a safe repo-relative POSIX path (Unicode NFC normalized),
 * or returns a violation if the path escapes the repository root or uses ".." traversal.
 */
export function normalizeRepoRelativePath(
  inputPath: string,
  repoRoot: string
): { ok: true; relPath: string } | { ok: false; reason: string } {
  if (!inputPath || inputPath.includes('\0')) {
    return { ok: false, reason: 'Empty or NUL-containing path' };
  }
  const normalizedInput = inputPath.normalize('NFC');
  const rootResolved = path.resolve(repoRoot.normalize('NFC'));
  const candidateResolved = path.isAbsolute(normalizedInput)
    ? path.resolve(normalizedInput)
    : path.resolve(rootResolved, normalizedInput);

  const rel = path.relative(rootResolved, candidateResolved);
  if (rel === '') {
    return { ok: false, reason: 'Path resolves to repository root directory itself' };
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      reason: `Path "${inputPath}" escapes repository root "${rootResolved}"`
    };
  }
  return { ok: true, relPath: rel.split(path.sep).join('/').normalize('NFC') };
}

const MAX_BRACE_EXPANSIONS = 64;

/**
 * Expands balanced `{a,b}` brace-alternation globs (with at least one comma inside `{...}`)
 * into concrete glob patterns, bounded to `maxExpansions` to prevent combinatorial explosion.
 * Literal braces without commas (e.g. `routes/{id}/page.ts`) are preserved verbatim.
 */
export function expandBraceGlob(glob: string, maxExpansions = MAX_BRACE_EXPANSIONS): string[] {
  const norm = glob.normalize('NFC').replace(/\\/g, '/');
  if (!norm.includes('{')) return [norm];

  let results: string[] = [norm];
  let expandedAny = true;

  while (expandedAny) {
    expandedAny = false;
    const next: string[] = [];

    for (const current of results) {
      let openIdx = -1;
      let closeIdx = -1;
      let depth = 0;
      const parts: string[] = [];
      let partStart = -1;

      for (let i = 0; i < current.length; i++) {
        const ch = current[i];
        if (ch === '{') {
          if (depth === 0) {
            openIdx = i;
            partStart = i + 1;
            parts.length = 0;
          }
          depth++;
        } else if (ch === ',' && depth === 1) {
          parts.push(current.slice(partStart, i));
          partStart = i + 1;
        } else if (ch === '}' && depth > 0) {
          depth--;
          if (depth === 0) {
            parts.push(current.slice(partStart, i));
            if (parts.length >= 2) {
              closeIdx = i;
              break;
            }
            // No comma at depth 1 (e.g. `{id}`) — keep scanning for a later alternation group
            openIdx = -1;
            partStart = -1;
            parts.length = 0;
          }
        }
      }

      if (openIdx !== -1 && closeIdx !== -1 && parts.length >= 2) {
        expandedAny = true;
        const prefix = current.slice(0, openIdx);
        const suffix = current.slice(closeIdx + 1);
        for (const p of parts) {
          next.push(prefix + p + suffix);
          if (next.length > maxExpansions) {
            throw new Error(
              `Glob "${glob}" exceeds maximum brace expansion limit (${maxExpansions})`
            );
          }
        }
      } else {
        next.push(current);
      }
    }

    results = next;
  }

  return results;
}

function globToRegExp(glob: string): RegExp {
  const norm = glob.normalize('NFC').replace(/\\/g, '/');
  let pattern = '';
  let i = 0;
  while (i < norm.length) {
    if (norm.startsWith('**/', i)) {
      pattern += '(?:.+/)?';
      i += 3;
    } else if (norm.startsWith('/**', i) && i + 3 === norm.length) {
      pattern += '(?:/.*)?';
      i += 3;
    } else if (norm.startsWith('**', i)) {
      pattern += '.*';
      i += 2;
    } else if (norm[i] === '*') {
      pattern += '[^/]*';
      i += 1;
    } else if (norm[i] === '?') {
      pattern += '[^/]';
      i += 1;
    } else {
      pattern += norm[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp('^' + pattern + '$');
}

export function matchesAnyGlob(relPosixPath: string, globs: readonly string[] = []): boolean {
  const target = relPosixPath.normalize('NFC');
  return globs.some((g) => expandBraceGlob(g).some((expanded) => globToRegExp(expanded).test(target)));
}

/**
 * Deterministic boundary check with strict precedence:
 *   0. .git/ repository metadata & hooks are unconditionally forbidden regardless of allowed_paths.
 *   1. forbidden_paths (deny wins)
 *   2. read_only_paths (deny wins)
 *   3. Internal .diffpact/ metadata files are allowed by the harness itself unless listed in forbidden/read_only.
 *   4. allowed_paths (must match at least one; empty allowed_paths denies everything)
 */
export function evaluatePathBoundary(
  rawPath: string,
  repoRoot: string,
  contract: Pick<TaskContractV01, 'allowed_paths' | 'read_only_paths' | 'forbidden_paths'>
): ViolationItem | null {
  const norm = normalizeRepoRelativePath(rawPath, repoRoot);
  if (!norm.ok) {
    return {
      code: 'PATH_ESCAPE',
      path: rawPath,
      message: norm.reason
    };
  }
  const rel = norm.relPath;

  if (rel === '.git' || rel.startsWith('.git/')) {
    return {
      code: 'GIT_METADATA_FORBIDDEN',
      path: rel,
      message: `Direct modification of Git metadata or hooks path "${rel}" is strictly forbidden`
    };
  }

  if (
    /^(\.claude\/settings(?:\.local)?\.json|\.codex\/hooks\.json|\.gemini\/settings\.json|\.agents\/hooks\.json)$/.test(
      rel
    )
  ) {
    return {
      code: 'HARNESS_HOOK_TAMPERING_FORBIDDEN',
      path: rel,
      message: `Modification of active harness hook configuration "${rel}" is forbidden`
    };
  }

  if (matchesAnyGlob(rel, contract.forbidden_paths)) {
    return {
      code: 'FORBIDDEN_PATH',
      path: rel,
      message: `Path "${rel}" matches forbidden_paths`
    };
  }

  if (matchesAnyGlob(rel, contract.read_only_paths ?? [])) {
    return {
      code: 'READ_ONLY_PATH',
      path: rel,
      message: `Path "${rel}" matches read_only_paths`
    };
  }

  if (rel === '.diffpact' || rel.startsWith('.diffpact/')) {
    return null;
  }

  if (!matchesAnyGlob(rel, contract.allowed_paths)) {
    return {
      code: 'OUTSIDE_ALLOWED_PATHS',
      path: rel,
      message: `Path "${rel}" is outside allowed_paths`
    };
  }

  return null;
}

/**
 * Extracts all target file paths from a Codex `apply_patch` payload.
 */
export function extractCodexApplyPatchPaths(patchText: string): string[] {
  const paths: string[] = [];
  const lines = patchText.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s+(.+?)\s*$/);
    if (m && m[1]) {
      paths.push(m[1]);
    }
  }
  return paths;
}

/**
 * Parses a standard Git unified diff (e.g., from `agy-worker --diff` or `git diff`),
 * returning touched paths and detecting any symlink (`120000`) or submodule (`160000`) entries.
 */
export function inspectUnifiedDiff(diffText: string): {
  paths: string[];
  hasSymlinkMode: boolean;
  symlinkPaths: string[];
  hasSubmoduleMode: boolean;
  submodulePaths: string[];
} {
  const pathSet = new Set<string>();
  const symlinkPaths: string[] = [];
  const submodulePaths: string[] = [];
  let currentPath: string | null = null;

  for (const line of diffText.split(/\r?\n/)) {
    const gitHeader = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitHeader) {
      if (gitHeader[1]) pathSet.add(gitHeader[1]);
      if (gitHeader[2]) {
        pathSet.add(gitHeader[2]);
        currentPath = gitHeader[2];
      }
      continue;
    }
    const renameFrom = line.match(/^rename from (.+)$/);
    if (renameFrom?.[1]) pathSet.add(renameFrom[1]);
    const renameTo = line.match(/^rename to (.+)$/);
    if (renameTo?.[1]) {
      pathSet.add(renameTo[1]);
      currentPath = renameTo[1];
    }
    const plusHeader = line.match(/^\+\+\+ b\/(.+)$/);
    if (plusHeader?.[1] && plusHeader[1] !== '/dev/null') {
      pathSet.add(plusHeader[1]);
      currentPath = plusHeader[1];
    }
    const minusHeader = line.match(/^--- a\/(.+)$/);
    if (minusHeader?.[1] && minusHeader[1] !== '/dev/null') {
      pathSet.add(minusHeader[1]);
    }
    if (/^(?:new file mode|old mode|new mode) 120000\b/.test(line)) {
      symlinkPaths.push(currentPath ?? '<unknown-symlink>');
    }
    if (
      /^(?:new file mode|old mode|new mode) 160000\b/.test(line) ||
      /^[+-]?Subproject commit [0-9a-f]{40}\b/.test(line)
    ) {
      if (currentPath && !submodulePaths.includes(currentPath)) {
        submodulePaths.push(currentPath);
      } else if (!currentPath) {
        submodulePaths.push('<unknown-submodule>');
      }
    }
  }

  return {
    paths: [...pathSet],
    hasSymlinkMode: symlinkPaths.length > 0,
    symlinkPaths,
    hasSubmoduleMode: submodulePaths.length > 0,
    submodulePaths
  };
}

const DESTRUCTIVE_GIT_PATTERNS: Array<{ code: string; regex: RegExp; reason: string }> = [
  {
    code: 'FORBIDDEN_GIT_PUSH',
    regex: /(?:^|[;&|()\s])git\s+(?:\S+\s+)*push(?:\s|$)/,
    reason: 'Direct git push is forbidden inside a bounded worker session'
  },
  {
    code: 'FORBIDDEN_GIT_HISTORY_REWRITE',
    regex: /(?:^|[;&|()\s])git\s+(?:\S+\s+)*(?:rebase|reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+-f|submodule\s+add)(?:\s|$)/,
    reason: 'Destructive Git history/worktree rewrite or submodule add command is forbidden'
  },
  {
    code: 'GIT_METADATA_FORBIDDEN',
    regex: /(?:^|[\s'"=/])\.git\/(?:hooks|config|HEAD|info|objects|refs)\b/,
    reason: 'Shell commands may not target .git metadata or hooks'
  }
];

function extractStaticGlobPrefix(glob: string): string | null {
  const norm = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  const idx = norm.search(/[*?]/);
  if (idx === -1) return norm;
  const prefix = norm.slice(0, idx);
  return prefix.length >= 2 ? prefix : null;
}

function extractCandidatePathTokens(commandLine: string): string[] {
  return commandLine
    .split(/[\s;|&()'"`,=<>]+/)
    .map((t) => t.replace(/^\.\//, '').trim())
    .filter((t) => t.length > 0 && !t.startsWith('-'));
}

/**
 * Pre-flight defense-in-depth guard for agent shell commands
 * (Claude Code Bash, Codex Bash, Gemini/agy shell).
 * Authoritative enforcement always re-runs against Git tree & status in `runVerify`.
 */
export function evaluateShellCommand(
  commandLine: string,
  contract: Pick<TaskContractV01, 'allowed_paths' | 'read_only_paths' | 'forbidden_paths'>
): ViolationItem | null {
  for (const rule of DESTRUCTIVE_GIT_PATTERNS) {
    if (rule.regex.test(commandLine)) {
      return { code: rule.code, message: rule.reason };
    }
  }

  const mutatingOrInterpreter =
    /\b(?:rm|mv|cp|touch|truncate|chmod|chown|install|dd|patch|python[23]?|node|deno|bun|perl|ruby|php)\b|sed\s+-i|(?:^|[^0-9])>>?\s*\S|\btee\s+|\b(?:sh|bash|zsh)\s+-c\b/;

  if (mutatingOrInterpreter.test(commandLine)) {
    const isDiffpactCli = /^\s*(?:npx\s+)?diffpact\b/.test(commandLine);
    if (!isDiffpactCli && /(?:^|[\s'"=/])\.diffpact(?:\/|['"\s]|$)/.test(commandLine)) {
      return {
        code: 'FORBIDDEN_CONTRACT_TAMPERING',
        path: '.diffpact',
        message: 'Shell commands and inline scripts may not modify or tamper with .diffpact/ artifacts'
      };
    }

    const protectedGlobs = [...contract.forbidden_paths, ...(contract.read_only_paths ?? [])];
    if (protectedGlobs.length > 0) {
      const tokens = extractCandidatePathTokens(commandLine);
      for (const tok of tokens) {
        if (matchesAnyGlob(tok, protectedGlobs)) {
          return {
            code: 'SHELL_TARGETS_PROTECTED_PATH',
            path: tok,
            message: `Mutating shell or script command references protected path "${tok}"`
          };
        }
      }
      for (const g of protectedGlobs) {
        const prefix = extractStaticGlobPrefix(g);
        if (prefix && commandLine.includes(prefix)) {
          return {
            code: 'SHELL_TARGETS_PROTECTED_PATH',
            path: g,
            message: `Mutating shell or script command references protected prefix "${prefix}" (from "${g}")`
          };
        }
      }
    }
  }

  return null;
}
