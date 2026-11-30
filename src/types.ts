export const EXIT_PASS = 0;
export const EXIT_VIOLATION = 1;
export const EXIT_INCOMPLETE = 2;
export const EXIT_STALE = 3;

export type ExitCode = 0 | 1 | 2 | 3;

export type HarnessKind =
  | 'claude-code'
  | 'codex'
  | 'crush'
  | 'gemini-cli'
  | 'agy'
  | 'vercel-board'
  | 'manual'
  | 'other';

export interface SessionIdentity {
  agent_id: string;
  session_id: string;
  harness: HarnessKind;
  model?: string;
}

export interface VersionAssertion {
  path: string;
  kind: 'sha256' | 'json_pointer' | 'regex_exact';
  key: string;
  expected: string;
}

export interface InterfaceDeltaLockfilePin {
  path: string;
  sha256: string;
  must_remain_unmodified?: boolean;
}

export interface RequiredCheck {
  id: string;
  command: string;
  cwd?: string;
  timeout_sec?: number;
  forbid_skipped?: boolean;
}

export interface WorktreePolicy {
  branch?: string;
  path?: string;
  require_clean_start?: boolean;
  require_clean_end?: boolean;
}

export interface BudgetPolicy {
  max_budget_usd?: number;
  reserved_budget_usd?: number;
  delegation_depth?: number;
  max_delegation_depth?: number;
  parent_contract_sha256?: string;
}

export interface ReviewPolicy {
  required_reviews?: number;
  require_non_self_certified?: boolean;
  require_distinct_harness?: boolean;
  require_raw_diff_inspection?: boolean;
  canonical_integrator_agent_id?: string;
}

export interface RoleSubstitutionGrant {
  substitute_agent_id: string;
  authorized_by: string;
  task_id: string;
  active: boolean;
  spent: boolean;
  reason?: string;
}

export interface TaskContractV01 {
  schema_version: 'diffpact-contract-v0.1';
  task_id: string;
  task_type: 'coding' | 'research';
  mission: string;
  starting_sha: string;
  candidate_sha?: string | null;
  worktree: WorktreePolicy;
  allowed_paths: string[];
  read_only_paths?: string[];
  forbidden_paths: string[];
  version_assertions?: VersionAssertion[];
  interfacedelta_lockfile?: InterfaceDeltaLockfilePin | null;
  budget?: BudgetPolicy;
  required_checks: RequiredCheck[];
  advisory_checks?: RequiredCheck[];
  allow_no_checks?: boolean;
  allow_no_commit?: boolean;
  implementer_session: SessionIdentity;
  review_policy?: ReviewPolicy;
  role_substitution?: RoleSubstitutionGrant | null;
}

export interface ViolationItem {
  code: string;
  message: string;
  path?: string;
}

export interface ChangedFileEntry {
  status: string;
  path: string;
  old_path?: string;
  is_symlink?: boolean;
  is_submodule?: boolean;
}

export interface CheckRunResult {
  id: string;
  command: string;
  exit_code: number;
  skipped_count: number;
  duration_ms: number;
  stdout_sha256: string;
  stderr_sha256: string;
  timed_out?: boolean;
  spawn_error_code?: string;
  spawn_error_message?: string;
}

export interface VerificationReceiptV01 {
  schema_version: 'diffpact-receipt-v0.1';
  receipt_sha256: string;
  contract_sha256: string;
  task_id: string;
  verified_at: string;
  starting_sha: string;
  candidate_sha: string;
  raw_diff_sha256: string;
  branch: string;
  worktree_path: string;
  working_tree_clean: boolean;
  status: 'pass' | 'violation' | 'incomplete' | 'stale';
  exit_code: ExitCode;
  diff_summary: {
    changed_files: ChangedFileEntry[];
    untracked_files: string[];
    out_of_bounds_files: string[];
  };
  version_assertions_ok: boolean;
  interfacedelta_lockfile_ok: boolean | null;
  subcontracts_checked: number;
  checks: CheckRunResult[];
  advisory_checks?: CheckRunResult[];
  violations: ViolationItem[];
}

export type ReviewAttestationMode =
  | 'wrapper-verified'
  | 'diff-sha-bound'
  | 'cli-explicit'
  | 'api';

export interface ReviewAttestationV01 {
  schema_version: 'diffpact-review-v0.1';
  review_sha256: string;
  contract_sha256: string;
  receipt_sha256: string;
  task_id: string;
  starting_sha: string;
  candidate_sha: string;
  raw_diff_sha256: string;
  evidence_lineage_id: string;
  inspected_raw_diff: boolean;
  attestation_mode?: ReviewAttestationMode;
  attestation_hmac_sha256?: string;
  implementer_session: SessionIdentity;
  reviewer_session: SessionIdentity;
  verdict: 'approve' | 'reject';
  findings: string[];
  summary: string;
  reviewed_at: string;
}

export interface MergeVerificationReceiptV01 {
  schema_version: 'diffpact-merge-receipt-v0.1';
  merge_receipt_sha256: string;
  verified_at: string;
  base_sha: string;
  merged_sha: string;
  raw_diff_sha256: string;
  branch: string;
  repo_root: string;
  working_tree_clean: boolean;
  status: 'pass' | 'violation' | 'incomplete' | 'stale';
  exit_code: ExitCode;
  source_contracts: Array<{
    path: string;
    task_id: string;
    contract_sha256: string;
    starting_sha: string;
  }>;
  merged_policy: {
    allowed_paths: string[];
    global_forbidden_paths: string[];
    integration_allowed_paths?: string[];
    integration_reason?: string;
    allow_untracked?: boolean;
    required_checks_count: number;
    advisory_checks_count: number;
  };
  diff_summary: {
    changed_files: ChangedFileEntry[];
    untracked_files: string[];
    ignored_untracked_files?: string[];
    out_of_bounds_files: string[];
  };
  version_assertions_ok: boolean;
  lockfiles_ok: boolean | null;
  checks: CheckRunResult[];
  advisory_checks?: CheckRunResult[];
  violations: ViolationItem[];
}
