import { expandBraceGlob } from './boundaries.ts';
import type {
  BudgetPolicy,
  HarnessKind,
  ReviewPolicy,
  RoleSubstitutionGrant,
  SessionIdentity,
  TaskContractV01,
  VerificationReceiptV01,
  ReviewAttestationV01,
  VersionAssertion
} from './types.ts';

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const VALID_HARNESSES = new Set<HarnessKind>([
  'claude-code',
  'codex',
  'crush',
  'gemini-cli',
  'agy',
  'vercel-board',
  'manual',
  'other'
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], ctx: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${ctx}: unexpected property "${key}"`);
    }
  }
}

function assertNonEmptyString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  if (v.includes('\0')) {
    throw new Error(`${field} must not contain NUL bytes`);
  }
  return v;
}

export function assertSafeRelativePath(v: unknown, field: string): string {
  const s = assertNonEmptyString(v, field).normalize('NFC');
  const norm = s.replace(/\\/g, '/');
  const segments = norm.split('/');
  if (norm.startsWith('/') || segments.includes('..') || segments.includes('') && norm.endsWith('/')) {
    throw new Error(`${field} must be a clean repo-relative path without leading "/" or ".." segments: "${s}"`);
  }
  if (segments.includes('.git')) {
    throw new Error(`${field} must not target .git metadata: "${s}"`);
  }
  return norm;
}

function assertSafeGlobList(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) {
    throw new Error(`${field} must be an array of path globs`);
  }
  return v.map((item, idx) => {
    const s = assertNonEmptyString(item, `${field}[${idx}]`).normalize('NFC');
    const norm = s.replace(/\\/g, '/');
    const expanded = expandBraceGlob(norm);
    for (const variant of expanded) {
      if (!variant.trim() || variant.startsWith('/') || variant.split('/').includes('..')) {
        throw new Error(`${field}[${idx}] must be a repo-relative path glob without ".." segments: "${s}"`);
      }
    }
    return norm;
  });
}

function assertFiniteNonNegativeNumber(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(`${field} must be a finite non-negative number`);
  }
  return v;
}

export function validateSessionIdentity(v: unknown, ctx: string): SessionIdentity {
  if (!isPlainObject(v)) throw new Error(`${ctx} must be an object`);
  assertAllowedKeys(v, ['agent_id', 'session_id', 'harness', 'model'], ctx);
  const agent_id = assertNonEmptyString(v.agent_id, `${ctx}.agent_id`);
  const session_id = assertNonEmptyString(v.session_id, `${ctx}.session_id`);
  const harness = assertNonEmptyString(v.harness, `${ctx}.harness`) as HarnessKind;
  if (!VALID_HARNESSES.has(harness)) {
    throw new Error(`${ctx}.harness invalid: "${harness}"`);
  }
  const out: SessionIdentity = { agent_id, session_id, harness };
  if (v.model !== undefined) {
    out.model = assertNonEmptyString(v.model, `${ctx}.model`);
  }
  return out;
}

export function validateContract(raw: unknown): TaskContractV01 {
  if (!isPlainObject(raw)) {
    throw new Error('Contract must be a JSON object');
  }
  assertAllowedKeys(
    raw,
    [
      'schema_version',
      'task_id',
      'task_type',
      'mission',
      'starting_sha',
      'candidate_sha',
      'worktree',
      'allowed_paths',
      'read_only_paths',
      'forbidden_paths',
      'version_assertions',
      'interfacedelta_lockfile',
      'budget',
      'required_checks',
      'advisory_checks',
      'allow_no_checks',
      'allow_no_commit',
      'implementer_session',
      'review_policy',
      'role_substitution'
    ],
    'contract'
  );

  if (raw.schema_version !== 'diffpact-contract-v0.1') {
    throw new Error(`Unsupported contract schema_version: "${String(raw.schema_version)}"`);
  }
  const task_id = assertNonEmptyString(raw.task_id, 'contract.task_id');
  if (raw.task_type !== 'coding' && raw.task_type !== 'research') {
    throw new Error('contract.task_type must be "coding" or "research"');
  }
  const mission = assertNonEmptyString(raw.mission, 'contract.mission');
  const starting_sha = assertNonEmptyString(raw.starting_sha, 'contract.starting_sha');
  if (!HEX40.test(starting_sha)) {
    throw new Error('contract.starting_sha must be a 40-character lowercase hex SHA-1');
  }

  let candidate_sha: string | null | undefined = undefined;
  if (raw.candidate_sha !== undefined && raw.candidate_sha !== null) {
    candidate_sha = assertNonEmptyString(raw.candidate_sha, 'contract.candidate_sha');
    if (!HEX40.test(candidate_sha)) {
      throw new Error('contract.candidate_sha must be a 40-character lowercase hex SHA-1');
    }
  } else if (raw.candidate_sha === null) {
    candidate_sha = null;
  }

  if (!isPlainObject(raw.worktree)) {
    throw new Error('contract.worktree must be an object');
  }
  assertAllowedKeys(
    raw.worktree,
    ['branch', 'path', 'require_clean_start', 'require_clean_end'],
    'contract.worktree'
  );
  const worktree = {
    ...(raw.worktree.branch !== undefined
      ? { branch: assertNonEmptyString(raw.worktree.branch, 'contract.worktree.branch') }
      : {}),
    ...(raw.worktree.path !== undefined
      ? { path: assertNonEmptyString(raw.worktree.path, 'contract.worktree.path') }
      : {}),
    ...(raw.worktree.require_clean_start !== undefined
      ? { require_clean_start: Boolean(raw.worktree.require_clean_start) }
      : {}),
    ...(raw.worktree.require_clean_end !== undefined
      ? { require_clean_end: Boolean(raw.worktree.require_clean_end) }
      : {})
  };

  const allowed_paths = assertSafeGlobList(raw.allowed_paths, 'contract.allowed_paths');
  if (raw.task_type === 'research' && allowed_paths.length > 0) {
    throw new Error('Research task contracts must have an empty allowed_paths array');
  }
  const read_only_paths =
    raw.read_only_paths !== undefined
      ? assertSafeGlobList(raw.read_only_paths, 'contract.read_only_paths')
      : undefined;
  const forbidden_paths = assertSafeGlobList(raw.forbidden_paths, 'contract.forbidden_paths');

  let version_assertions: VersionAssertion[] | undefined = undefined;
  if (raw.version_assertions !== undefined) {
    if (!Array.isArray(raw.version_assertions)) {
      throw new Error('contract.version_assertions must be an array');
    }
    version_assertions = raw.version_assertions.map((va, idx) => {
      if (!isPlainObject(va)) throw new Error(`contract.version_assertions[${idx}] must be an object`);
      assertAllowedKeys(va, ['path', 'kind', 'key', 'expected'], `contract.version_assertions[${idx}]`);
      const p = assertSafeRelativePath(va.path, `contract.version_assertions[${idx}].path`);
      if (va.kind !== 'sha256' && va.kind !== 'json_pointer' && va.kind !== 'regex_exact') {
        throw new Error(`contract.version_assertions[${idx}].kind invalid: "${String(va.kind)}"`);
      }
      return {
        path: p,
        kind: va.kind,
        key: typeof va.key === 'string' ? va.key : assertNonEmptyString(va.key, `contract.version_assertions[${idx}].key`),
        expected: assertNonEmptyString(va.expected, `contract.version_assertions[${idx}].expected`)
      };
    });
  }

  const parseCheckArray = (list: unknown, fieldPath: string) => {
    if (!Array.isArray(list)) {
      throw new Error(`${fieldPath} must be an array`);
    }
    return list.map((chk, i) => {
      if (!isPlainObject(chk)) throw new Error(`${fieldPath}[${i}] must be an object`);
      assertAllowedKeys(
        chk,
        ['id', 'command', 'cwd', 'timeout_sec', 'forbid_skipped'],
        `${fieldPath}[${i}]`
      );
      return {
        id: assertNonEmptyString(chk.id, `${fieldPath}[${i}].id`),
        command: assertNonEmptyString(chk.command, `${fieldPath}[${i}].command`),
        ...(chk.cwd !== undefined
          ? { cwd: chk.cwd === '.' ? '.' : assertSafeRelativePath(chk.cwd, `${fieldPath}[${i}].cwd`) }
          : {}),
        ...(chk.timeout_sec !== undefined
          ? { timeout_sec: assertFiniteNonNegativeNumber(chk.timeout_sec, `${fieldPath}[${i}].timeout_sec`) }
          : {}),
        ...(chk.forbid_skipped !== undefined ? { forbid_skipped: Boolean(chk.forbid_skipped) } : {})
      };
    });
  };

  const required_checks = parseCheckArray(raw.required_checks, 'contract.required_checks');
  const advisory_checks =
    raw.advisory_checks !== undefined
      ? parseCheckArray(raw.advisory_checks, 'contract.advisory_checks')
      : undefined;

  let interfacedelta_lockfile: TaskContractV01['interfacedelta_lockfile'] = undefined;
  if (raw.interfacedelta_lockfile !== undefined && raw.interfacedelta_lockfile !== null) {
    if (!isPlainObject(raw.interfacedelta_lockfile)) {
      throw new Error('contract.interfacedelta_lockfile must be an object or null');
    }
    assertAllowedKeys(
      raw.interfacedelta_lockfile,
      ['path', 'sha256', 'must_remain_unmodified'],
      'contract.interfacedelta_lockfile'
    );
    const lpath = assertSafeRelativePath(raw.interfacedelta_lockfile.path, 'contract.interfacedelta_lockfile.path');
    const lsha = assertNonEmptyString(raw.interfacedelta_lockfile.sha256, 'contract.interfacedelta_lockfile.sha256');
    if (!HEX64.test(lsha)) {
      throw new Error('contract.interfacedelta_lockfile.sha256 must be 64 lowercase hex chars');
    }
    interfacedelta_lockfile = {
      path: lpath,
      sha256: lsha,
      ...(raw.interfacedelta_lockfile.must_remain_unmodified !== undefined
        ? { must_remain_unmodified: Boolean(raw.interfacedelta_lockfile.must_remain_unmodified) }
        : {})
    };
  } else if (raw.interfacedelta_lockfile === null) {
    interfacedelta_lockfile = null;
  }

  let budget: BudgetPolicy | undefined = undefined;
  if (raw.budget !== undefined) {
    if (!isPlainObject(raw.budget)) throw new Error('contract.budget must be an object');
    assertAllowedKeys(
      raw.budget,
      [
        'max_budget_usd',
        'reserved_budget_usd',
        'delegation_depth',
        'max_delegation_depth',
        'parent_contract_sha256'
      ],
      'contract.budget'
    );
    if (
      raw.budget.parent_contract_sha256 !== undefined &&
      (typeof raw.budget.parent_contract_sha256 !== 'string' || !HEX64.test(raw.budget.parent_contract_sha256))
    ) {
      throw new Error('contract.budget.parent_contract_sha256 must be 64 lowercase hex chars');
    }
    budget = {
      ...(raw.budget.max_budget_usd !== undefined
        ? { max_budget_usd: assertFiniteNonNegativeNumber(raw.budget.max_budget_usd, 'contract.budget.max_budget_usd') }
        : {}),
      ...(raw.budget.reserved_budget_usd !== undefined
        ? { reserved_budget_usd: assertFiniteNonNegativeNumber(raw.budget.reserved_budget_usd, 'contract.budget.reserved_budget_usd') }
        : {}),
      ...(raw.budget.delegation_depth !== undefined
        ? { delegation_depth: assertFiniteNonNegativeNumber(raw.budget.delegation_depth, 'contract.budget.delegation_depth') }
        : {}),
      ...(raw.budget.max_delegation_depth !== undefined
        ? { max_delegation_depth: assertFiniteNonNegativeNumber(raw.budget.max_delegation_depth, 'contract.budget.max_delegation_depth') }
        : {}),
      ...(raw.budget.parent_contract_sha256 !== undefined
        ? { parent_contract_sha256: raw.budget.parent_contract_sha256 as string }
        : {})
    };
  }

  let review_policy: ReviewPolicy | undefined = undefined;
  if (raw.review_policy !== undefined) {
    if (!isPlainObject(raw.review_policy)) throw new Error('contract.review_policy must be an object');
    assertAllowedKeys(
      raw.review_policy,
      [
        'required_reviews',
        'require_non_self_certified',
        'require_distinct_harness',
        'require_raw_diff_inspection',
        'canonical_integrator_agent_id'
      ],
      'contract.review_policy'
    );
    review_policy = {
      ...(raw.review_policy.required_reviews !== undefined
        ? { required_reviews: assertFiniteNonNegativeNumber(raw.review_policy.required_reviews, 'contract.review_policy.required_reviews') }
        : {}),
      ...(raw.review_policy.require_non_self_certified !== undefined
        ? { require_non_self_certified: Boolean(raw.review_policy.require_non_self_certified) }
        : {}),
      ...(raw.review_policy.require_distinct_harness !== undefined
        ? { require_distinct_harness: Boolean(raw.review_policy.require_distinct_harness) }
        : {}),
      ...(raw.review_policy.require_raw_diff_inspection !== undefined
        ? { require_raw_diff_inspection: Boolean(raw.review_policy.require_raw_diff_inspection) }
        : {}),
      ...(raw.review_policy.canonical_integrator_agent_id !== undefined
        ? {
            canonical_integrator_agent_id: assertNonEmptyString(
              raw.review_policy.canonical_integrator_agent_id,
              'contract.review_policy.canonical_integrator_agent_id'
            )
          }
        : {})
    };
  }

  let role_substitution: RoleSubstitutionGrant | null | undefined = undefined;
  if (raw.role_substitution !== undefined && raw.role_substitution !== null) {
    if (!isPlainObject(raw.role_substitution)) throw new Error('contract.role_substitution must be an object or null');
    assertAllowedKeys(
      raw.role_substitution,
      ['substitute_agent_id', 'authorized_by', 'task_id', 'active', 'spent', 'reason'],
      'contract.role_substitution'
    );
    role_substitution = {
      substitute_agent_id: assertNonEmptyString(
        raw.role_substitution.substitute_agent_id,
        'contract.role_substitution.substitute_agent_id'
      ),
      authorized_by: assertNonEmptyString(raw.role_substitution.authorized_by, 'contract.role_substitution.authorized_by'),
      task_id: assertNonEmptyString(raw.role_substitution.task_id, 'contract.role_substitution.task_id'),
      active: Boolean(raw.role_substitution.active),
      spent: Boolean(raw.role_substitution.spent),
      ...(raw.role_substitution.reason !== undefined
        ? { reason: assertNonEmptyString(raw.role_substitution.reason, 'contract.role_substitution.reason') }
        : {})
    };
  } else if (raw.role_substitution === null) {
    role_substitution = null;
  }

  const implementer_session = validateSessionIdentity(
    raw.implementer_session,
    'contract.implementer_session'
  );

  return {
    schema_version: 'diffpact-contract-v0.1',
    task_id,
    task_type: raw.task_type,
    mission,
    starting_sha,
    ...(candidate_sha !== undefined ? { candidate_sha } : {}),
    worktree,
    allowed_paths,
    ...(read_only_paths !== undefined ? { read_only_paths } : {}),
    forbidden_paths,
    ...(version_assertions !== undefined ? { version_assertions } : {}),
    ...(interfacedelta_lockfile !== undefined ? { interfacedelta_lockfile } : {}),
    ...(budget !== undefined ? { budget } : {}),
    required_checks,
    ...(advisory_checks !== undefined ? { advisory_checks } : {}),
    ...(raw.allow_no_checks !== undefined ? { allow_no_checks: Boolean(raw.allow_no_checks) } : {}),
    ...(raw.allow_no_commit !== undefined ? { allow_no_commit: Boolean(raw.allow_no_commit) } : {}),
    implementer_session,
    ...(review_policy !== undefined ? { review_policy } : {}),
    ...(role_substitution !== undefined ? { role_substitution } : {})
  };
}

export function validateReceiptBasic(raw: unknown): VerificationReceiptV01 {
  if (!isPlainObject(raw) || raw.schema_version !== 'diffpact-receipt-v0.1') {
    throw new Error('Invalid diffpact receipt');
  }
  if (typeof raw.receipt_sha256 !== 'string' || !HEX64.test(raw.receipt_sha256)) {
    throw new Error('Invalid receipt_sha256');
  }
  if (typeof raw.contract_sha256 !== 'string' || !HEX64.test(raw.contract_sha256)) {
    throw new Error('Invalid contract_sha256 in receipt');
  }
  if (typeof raw.candidate_sha !== 'string' || !HEX40.test(raw.candidate_sha)) {
    throw new Error('Invalid candidate_sha in receipt');
  }
  if (typeof raw.raw_diff_sha256 !== 'string' || !HEX64.test(raw.raw_diff_sha256)) {
    throw new Error('Invalid raw_diff_sha256 in receipt');
  }
  return raw as unknown as VerificationReceiptV01;
}

export function validateReviewBasic(raw: unknown): ReviewAttestationV01 {
  if (!isPlainObject(raw) || raw.schema_version !== 'diffpact-review-v0.1') {
    throw new Error('Invalid diffpact review attestation');
  }
  if (typeof raw.review_sha256 !== 'string' || !HEX64.test(raw.review_sha256)) {
    throw new Error('Invalid review_sha256');
  }
  validateSessionIdentity(raw.implementer_session, 'review.implementer_session');
  validateSessionIdentity(raw.reviewer_session, 'review.reviewer_session');
  return raw as unknown as ReviewAttestationV01;
}
