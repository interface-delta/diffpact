import fs from 'node:fs';
import path from 'node:path';
import { canonicalSha256 } from './canonical-json.ts';
import { evaluatePathBoundary, expandBraceGlob } from './boundaries.ts';
import { resolveRepoRoot } from './git.ts';
import { validateContract } from './schema.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_VIOLATION,
  type ExitCode,
  type SessionIdentity,
  type TaskContractV01
} from './types.ts';

export interface DelegateOptions {
  parentContractPath: string;
  cwd?: string;
  subtaskId: string;
  mission: string;
  allowedPaths: string[];
  reservedBudgetUsd?: number;
  implementer: SessionIdentity;
  branch?: string;
  worktreePath?: string;
}

/**
 * Creates a monotonically narrowed child subcontract under `.diffpact/subcontracts/<subtaskId>.json`,
 * enforcing path subset containment, depth bounds, and shared root budget conservation.
 */
export function createDelegatedSubcontract(options: DelegateOptions): {
  exitCode: ExitCode;
  subcontractPath?: string;
  subcontract?: TaskContractV01;
  error?: string;
} {
  const baseDir = options.cwd ?? process.cwd();
  const parentAbs = path.resolve(baseDir, options.parentContractPath);
  if (!fs.existsSync(parentAbs)) {
    return { exitCode: EXIT_INCOMPLETE, error: `Parent contract not found: "${parentAbs}"` };
  }

  if (!/^[a-zA-Z0-9._-]+$/.test(options.subtaskId)) {
    return {
      exitCode: EXIT_VIOLATION,
      error: `Invalid subtaskId "${options.subtaskId}": must contain only alphanumeric, dot, underscore, or dash characters`
    };
  }

  let parent: TaskContractV01;
  try {
    parent = validateContract(JSON.parse(fs.readFileSync(parentAbs, 'utf8')));
  } catch (err) {
    return { exitCode: EXIT_INCOMPLETE, error: (err as Error).message };
  }

  const parentSha = canonicalSha256('diffpact/contract/v0.1', parent);
  const repoRoot = resolveRepoRoot(path.dirname(path.dirname(parentAbs)));

  const parentDepth = parent.budget?.delegation_depth ?? 0;
  const maxDepth = parent.budget?.max_delegation_depth ?? 1;
  const nextDepth = parentDepth + 1;
  if (nextDepth > maxDepth) {
    return {
      exitCode: EXIT_VIOLATION,
      error: `Delegation depth ${nextDepth} exceeds parent max_delegation_depth ${maxDepth}`
    };
  }

  // Verify every child allowed_path (including brace-expanded variants) fits strictly within parent boundaries
  for (const glob of options.allowedPaths) {
    let variants: string[];
    try {
      variants = expandBraceGlob(glob);
    } catch (err) {
      return {
        exitCode: EXIT_VIOLATION,
        error: `Invalid child allowed_path "${glob}": ${(err as Error).message}`
      };
    }
    for (const variant of variants) {
      const sample = variant.replace(/\*\*/g, 'sample_dir').replace(/\*/g, 'sample_item').replace(/\?/g, 'x');
      const v = evaluatePathBoundary(sample, repoRoot, parent);
      if (v) {
        return {
          exitCode: EXIT_VIOLATION,
          error: `Child allowed_path "${glob}" escapes parent boundary (${v.code}: ${v.message})`
        };
      }
    }
  }

  const subDir = path.join(path.dirname(parentAbs), 'subcontracts');
  fs.mkdirSync(subDir, { recursive: true });

  // Sum existing sibling reservations
  let existingReserved = 0;
  for (const file of fs.readdirSync(subDir).filter((f) => f.endsWith('.json'))) {
    if (file === `${options.subtaskId}.json`) continue;
    const sib = validateContract(JSON.parse(fs.readFileSync(path.join(subDir, file), 'utf8')));
    existingReserved += sib.budget?.reserved_budget_usd ?? sib.budget?.max_budget_usd ?? 0;
  }

  const requestedBudget = options.reservedBudgetUsd ?? 0;
  if (
    typeof parent.budget?.max_budget_usd === 'number' &&
    existingReserved + requestedBudget > parent.budget.max_budget_usd + 1e-9
  ) {
    return {
      exitCode: EXIT_VIOLATION,
      error: `Budget conservation violated: existing $${existingReserved.toFixed(2)} + requested $${requestedBudget.toFixed(2)} exceeds parent max_budget_usd $${parent.budget.max_budget_usd.toFixed(2)}`
    };
  }

  const childContract: TaskContractV01 = validateContract({
    schema_version: 'diffpact-contract-v0.1',
    task_id: options.subtaskId,
    task_type: parent.task_type,
    mission: options.mission,
    starting_sha: parent.starting_sha,
    worktree: {
      ...(options.branch ? { branch: options.branch } : {}),
      ...(options.worktreePath ? { path: options.worktreePath } : {}),
      require_clean_start: parent.worktree.require_clean_start ?? true,
      require_clean_end: parent.worktree.require_clean_end ?? true
    },
    allowed_paths: options.allowedPaths,
    read_only_paths: parent.read_only_paths ?? [],
    forbidden_paths: parent.forbidden_paths,
    ...(parent.version_assertions ? { version_assertions: parent.version_assertions } : {}),
    ...(parent.interfacedelta_lockfile !== undefined
      ? { interfacedelta_lockfile: parent.interfacedelta_lockfile }
      : {}),
    budget: {
      max_budget_usd: requestedBudget,
      reserved_budget_usd: requestedBudget,
      delegation_depth: nextDepth,
      max_delegation_depth: maxDepth,
      parent_contract_sha256: parentSha
    },
    required_checks: parent.required_checks,
    ...(parent.allow_no_checks !== undefined ? { allow_no_checks: parent.allow_no_checks } : {}),
    implementer_session: options.implementer,
    ...(parent.review_policy ? { review_policy: parent.review_policy } : {})
  });

  const outPath = path.join(subDir, `${options.subtaskId}.json`);
  fs.writeFileSync(outPath, JSON.stringify(childContract, null, 2) + '\n');
  return { exitCode: EXIT_PASS, subcontractPath: outPath, subcontract: childContract };
}
