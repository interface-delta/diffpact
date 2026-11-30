import fs from 'node:fs';
import path from 'node:path';
import { canonicalSha256 } from './canonical-json.ts';
import { commitExists, resolveCommitSha, resolveRepoRoot } from './git.ts';
import { validateContract } from './schema.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_STALE,
  EXIT_VIOLATION,
  type ExitCode,
  type TaskContractV01
} from './types.ts';

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AMENDMENT_SCHEMA_VERSION = 'diffpact-amendment-v0.2' as const;
const AMENDMENT_HASH_DOMAIN = 'diffpact/amendment/v0.2';
const CONTRACT_HASH_DOMAIN = 'diffpact/contract/v0.1';

const ALLOWED_AMENDMENT_KEYS = new Set<string>([
  'schema_version',
  'sequence',
  'amended_at',
  'authorized_by',
  'reason',
  'previous_contract_sha256',
  'new_contract_sha256',
  'added_allowed_paths',
  'added_read_only_paths',
  'added_forbidden_paths',
  'previous_starting_sha',
  'new_starting_sha',
  'entry_sha256'
]);

export interface ContractAmendmentEntry {
  schema_version: 'diffpact-amendment-v0.2';
  sequence: number;
  amended_at: string;
  authorized_by: string;
  reason: string;
  previous_contract_sha256: string;
  new_contract_sha256: string;
  added_allowed_paths?: string[];
  added_read_only_paths?: string[];
  added_forbidden_paths?: string[];
  previous_starting_sha?: string;
  new_starting_sha?: string;
  entry_sha256: string;
}

export interface AmendContractOptions {
  contractPath: string;
  cwd?: string;
  authorizedBy: string;
  reason: string;
  addAllowedPaths?: string[];
  addReadOnlyPaths?: string[];
  addForbiddenPaths?: string[];
  updateStartingSha?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => isNonEmptySafeString(item));
}

function mergeUniquePaths(
  existing: readonly string[],
  additions: readonly string[]
): { merged: string[]; added: string[] } {
  const seen = new Set<string>(existing);
  const merged = [...existing];
  const added: string[] = [];

  for (const raw of additions) {
    if (typeof raw === 'string') {
      const normalized = raw.normalize('NFC').replace(/\\/g, '/');
      if (seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      merged.push(raw);
      added.push(normalized);
    } else {
      merged.push(raw as string);
    }
  }

  return { merged, added };
}

function parseAndValidateEntry(
  raw: unknown,
  expectedSequence: number,
  lineNumber: number
): { ok: true; entry: ContractAmendmentEntry } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: `Amendment line ${lineNumber} must be a JSON object` };
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_AMENDMENT_KEYS.has(key)) {
      return { ok: false, error: `Amendment line ${lineNumber} has unexpected property "${key}"` };
    }
  }

  if (raw.schema_version !== AMENDMENT_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Amendment line ${lineNumber} has unsupported schema_version "${String(raw.schema_version)}"`
    };
  }

  if (
    typeof raw.sequence !== 'number' ||
    !Number.isInteger(raw.sequence) ||
    raw.sequence !== expectedSequence
  ) {
    return {
      ok: false,
      error: `Amendment line ${lineNumber} has invalid sequence ${String(raw.sequence)} (expected ${expectedSequence})`
    };
  }

  if (!isNonEmptySafeString(raw.amended_at)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid amended_at` };
  }
  if (!isNonEmptySafeString(raw.authorized_by)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid authorized_by` };
  }
  if (!isNonEmptySafeString(raw.reason)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid reason` };
  }
  if (typeof raw.previous_contract_sha256 !== 'string' || !HEX64.test(raw.previous_contract_sha256)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid previous_contract_sha256` };
  }
  if (typeof raw.new_contract_sha256 !== 'string' || !HEX64.test(raw.new_contract_sha256)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid new_contract_sha256` };
  }
  if (typeof raw.entry_sha256 !== 'string' || !HEX64.test(raw.entry_sha256)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid entry_sha256` };
  }

  if (raw.added_allowed_paths !== undefined && !isNonEmptyStringArray(raw.added_allowed_paths)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid added_allowed_paths` };
  }
  if (raw.added_read_only_paths !== undefined && !isNonEmptyStringArray(raw.added_read_only_paths)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid added_read_only_paths` };
  }
  if (raw.added_forbidden_paths !== undefined && !isNonEmptyStringArray(raw.added_forbidden_paths)) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid added_forbidden_paths` };
  }
  if (
    raw.previous_starting_sha !== undefined &&
    (typeof raw.previous_starting_sha !== 'string' || !HEX40.test(raw.previous_starting_sha))
  ) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid previous_starting_sha` };
  }
  if (
    raw.new_starting_sha !== undefined &&
    (typeof raw.new_starting_sha !== 'string' || !HEX40.test(raw.new_starting_sha))
  ) {
    return { ok: false, error: `Amendment line ${lineNumber} has invalid new_starting_sha` };
  }

  const { entry_sha256: recordedEntrySha, ...bodyWithoutEntrySha } = raw;
  let expectedEntrySha: string;
  try {
    expectedEntrySha = canonicalSha256(AMENDMENT_HASH_DOMAIN, bodyWithoutEntrySha);
  } catch (err) {
    return {
      ok: false,
      error: `Amendment line ${lineNumber} cannot be canonicalized: ${(err as Error).message}`
    };
  }

  if (recordedEntrySha !== expectedEntrySha) {
    return {
      ok: false,
      error: `Amendment line ${lineNumber} entry_sha256 mismatch: expected ${expectedEntrySha}, got ${recordedEntrySha}`
    };
  }

  const entry: ContractAmendmentEntry = {
    schema_version: AMENDMENT_SCHEMA_VERSION,
    sequence: raw.sequence,
    amended_at: raw.amended_at,
    authorized_by: raw.authorized_by,
    reason: raw.reason,
    previous_contract_sha256: raw.previous_contract_sha256,
    new_contract_sha256: raw.new_contract_sha256,
    ...(raw.added_allowed_paths !== undefined ? { added_allowed_paths: raw.added_allowed_paths } : {}),
    ...(raw.added_read_only_paths !== undefined ? { added_read_only_paths: raw.added_read_only_paths } : {}),
    ...(raw.added_forbidden_paths !== undefined ? { added_forbidden_paths: raw.added_forbidden_paths } : {}),
    ...(raw.previous_starting_sha !== undefined ? { previous_starting_sha: raw.previous_starting_sha } : {}),
    ...(raw.new_starting_sha !== undefined ? { new_starting_sha: raw.new_starting_sha } : {}),
    entry_sha256: recordedEntrySha
  };

  return { ok: true, entry };
}

/**
 * Reads `<pactDir>/amendments.jsonl` and verifies each entry's schema, `entry_sha256`,
 * contiguous 1-based sequence numbers, and `previous_contract_sha256` hash chain.
 */
export function readAmendmentHistory(
  contractPath: string,
  cwd?: string
): { valid: boolean; entries: ContractAmendmentEntry[]; error?: string } {
  const contractAbs = path.resolve(cwd ?? process.cwd(), contractPath);
  const pactDir = path.dirname(contractAbs);
  const amendmentsPath = path.join(pactDir, 'amendments.jsonl');

  if (!fs.existsSync(amendmentsPath)) {
    return { valid: true, entries: [] };
  }

  let content: string;
  try {
    content = fs.readFileSync(amendmentsPath, 'utf8');
  } catch (err) {
    return {
      valid: false,
      entries: [],
      error: `Failed to read amendments.jsonl: ${(err as Error).message}`
    };
  }

  const rawLines = content.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const entries: ContractAmendmentEntry[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const lineNumber = i + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      return {
        valid: false,
        entries,
        error: `Invalid JSON on line ${lineNumber} of amendments.jsonl: ${(err as Error).message}`
      };
    }

    const validated = parseAndValidateEntry(parsed, lineNumber, lineNumber);
    if (!validated.ok) {
      return { valid: false, entries, error: validated.error };
    }

    const prev = entries[i - 1];
    if (prev && validated.entry.previous_contract_sha256 !== prev.new_contract_sha256) {
      return {
        valid: false,
        entries,
        error: `Amendment hash chain broken at sequence ${validated.entry.sequence}: previous_contract_sha256 (${validated.entry.previous_contract_sha256}) does not match prior new_contract_sha256 (${prev.new_contract_sha256})`
      };
    }

    entries.push(validated.entry);
  }

  return { valid: true, entries };
}

/**
 * Applies a validated, audited amendment to an existing task contract, invalidates
 * any stale `receipt.json`, and appends a hash-chained record to `amendments.jsonl`.
 */
export function amendContract(options: AmendContractOptions): {
  exitCode: ExitCode;
  contractSha256?: string;
  entry?: ContractAmendmentEntry;
  amendmentCount?: number;
  error?: string;
} {
  if (!isNonEmptySafeString(options.authorizedBy)) {
    return {
      exitCode: EXIT_VIOLATION,
      error: 'authorizedBy must be a non-empty string'
    };
  }
  if (!isNonEmptySafeString(options.reason)) {
    return {
      exitCode: EXIT_VIOLATION,
      error: 'reason must be a non-empty string'
    };
  }

  const authorizedBy = options.authorizedBy.trim();
  const reason = options.reason.trim();

  const rawAddAllowed = options.addAllowedPaths ?? [];
  const rawAddReadOnly = options.addReadOnlyPaths ?? [];
  const rawAddForbidden = options.addForbiddenPaths ?? [];
  const requestedStartingSha =
    options.updateStartingSha !== undefined ? options.updateStartingSha.trim() : undefined;
  const hasStartingShaRequest =
    requestedStartingSha !== undefined && requestedStartingSha.length > 0;

  if (
    rawAddAllowed.length === 0 &&
    rawAddReadOnly.length === 0 &&
    rawAddForbidden.length === 0 &&
    !hasStartingShaRequest
  ) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error:
        'At least one amendment mutation (addAllowedPaths, addReadOnlyPaths, addForbiddenPaths, or updateStartingSha) is required'
    };
  }

  const contractAbs = path.resolve(options.cwd ?? process.cwd(), options.contractPath);
  if (!fs.existsSync(contractAbs)) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Contract file not found: "${contractAbs}"`
    };
  }

  let contract: TaskContractV01;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Invalid existing contract: ${(err as Error).message}`
    };
  }

  const previousContractSha256 = canonicalSha256(CONTRACT_HASH_DOMAIN, contract);

  if (contract.task_type === 'research' && rawAddAllowed.length > 0) {
    return {
      exitCode: EXIT_VIOLATION,
      error: 'Research contracts cannot be granted write paths via addAllowedPaths'
    };
  }

  const history = readAmendmentHistory(contractAbs, options.cwd);
  if (!history.valid) {
    return {
      exitCode: EXIT_VIOLATION,
      error: history.error ?? 'Existing amendment history failed integrity verification'
    };
  }

  const lastEntry = history.entries[history.entries.length - 1];
  if (lastEntry && lastEntry.new_contract_sha256 !== previousContractSha256) {
    return {
      exitCode: EXIT_VIOLATION,
      error: `Contract hash mismatch with amendment log: latest amendment recorded ${lastEntry.new_contract_sha256}, but current contract hashes to ${previousContractSha256}`
    };
  }

  let resolvedUpdatedStartingSha: string | undefined;
  if (hasStartingShaRequest) {
    const workDir = options.cwd ?? path.dirname(contractAbs);
    let repoRoot: string;
    try {
      repoRoot = resolveRepoRoot(workDir);
    } catch (err) {
      return {
        exitCode: EXIT_INCOMPLETE,
        error: `Git repository unavailable at "${workDir}": ${(err as Error).message}`
      };
    }

    const fullSha = resolveCommitSha(repoRoot, requestedStartingSha);
    if (!fullSha || !commitExists(repoRoot, fullSha)) {
      return {
        exitCode: EXIT_STALE,
        error: `Commit "${requestedStartingSha}" does not exist in Git repository`
      };
    }
    resolvedUpdatedStartingSha = fullSha;
  }

  const allowedMerge = mergeUniquePaths(contract.allowed_paths, rawAddAllowed);
  const readOnlyMerge = mergeUniquePaths(contract.read_only_paths ?? [], rawAddReadOnly);
  const forbiddenMerge = mergeUniquePaths(contract.forbidden_paths, rawAddForbidden);

  const nextStartingSha =
    hasStartingShaRequest && resolvedUpdatedStartingSha
      ? resolvedUpdatedStartingSha
      : contract.starting_sha;
  const startingShaChanged = nextStartingSha !== contract.starting_sha;

  const candidate: Record<string, unknown> = {
    ...contract,
    starting_sha: nextStartingSha,
    allowed_paths: allowedMerge.merged,
    forbidden_paths: forbiddenMerge.merged,
    ...(contract.read_only_paths !== undefined || rawAddReadOnly.length > 0
      ? { read_only_paths: readOnlyMerge.merged }
      : {})
  };

  let updatedContract: TaskContractV01;
  try {
    updatedContract = validateContract(candidate);
  } catch (err) {
    return {
      exitCode: EXIT_VIOLATION,
      error: `Amended contract failed schema validation: ${(err as Error).message}`
    };
  }

  const newContractSha256 = canonicalSha256(CONTRACT_HASH_DOMAIN, updatedContract);

  if (
    allowedMerge.added.length === 0 &&
    readOnlyMerge.added.length === 0 &&
    forbiddenMerge.added.length === 0 &&
    !startingShaChanged
  ) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: 'Amendment produced no actual changes to the contract'
    };
  }

  const entryBody: Omit<ContractAmendmentEntry, 'entry_sha256'> = {
    schema_version: AMENDMENT_SCHEMA_VERSION,
    sequence: history.entries.length + 1,
    amended_at: new Date().toISOString(),
    authorized_by: authorizedBy,
    reason,
    previous_contract_sha256: previousContractSha256,
    new_contract_sha256: newContractSha256,
    ...(allowedMerge.added.length > 0 ? { added_allowed_paths: allowedMerge.added } : {}),
    ...(readOnlyMerge.added.length > 0 ? { added_read_only_paths: readOnlyMerge.added } : {}),
    ...(forbiddenMerge.added.length > 0 ? { added_forbidden_paths: forbiddenMerge.added } : {}),
    ...(startingShaChanged
      ? {
          previous_starting_sha: contract.starting_sha,
          new_starting_sha: updatedContract.starting_sha
        }
      : {})
  };

  const entrySha256 = canonicalSha256(AMENDMENT_HASH_DOMAIN, entryBody);
  const entry: ContractAmendmentEntry = {
    ...entryBody,
    entry_sha256: entrySha256
  };

  const pactDir = path.dirname(contractAbs);
  fs.writeFileSync(contractAbs, JSON.stringify(updatedContract, null, 2) + '\n', 'utf8');

  const receiptPath = path.join(pactDir, 'receipt.json');
  if (fs.existsSync(receiptPath)) {
    fs.rmSync(receiptPath, { force: true });
  }

  const amendmentsPath = path.join(pactDir, 'amendments.jsonl');
  fs.appendFileSync(amendmentsPath, JSON.stringify(entry) + '\n', 'utf8');

  return {
    exitCode: EXIT_PASS,
    contractSha256: newContractSha256,
    entry,
    amendmentCount: history.entries.length + 1
  };
}
