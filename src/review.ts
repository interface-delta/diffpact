import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalSha256 } from './canonical-json.ts';
import { collectRepoChanges, resolveHeadSha, resolveRepoRoot } from './git.ts';
import { validateContract, validateReceiptBasic, validateReviewBasic, validateSessionIdentity } from './schema.ts';
import {
  EXIT_INCOMPLETE,
  EXIT_PASS,
  EXIT_STALE,
  EXIT_VIOLATION,
  type ExitCode,
  type ReviewAttestationMode,
  type ReviewAttestationV01,
  type SessionIdentity
} from './types.ts';

function verifyReceiptIntegrity(receipt: ReturnType<typeof validateReceiptBasic>): boolean {
  const { receipt_sha256, ...body } = receipt;
  return canonicalSha256('diffpact/receipt/v0.1', body) === receipt_sha256;
}

function verifyReviewIntegrity(review: ReturnType<typeof validateReviewBasic>): boolean {
  const { review_sha256, attestation_hmac_sha256: _hmac, ...body } = review;
  return canonicalSha256('diffpact/review/v0.1', body) === review_sha256;
}

export function computeReviewHmac(reviewSha256: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`diffpact/review-hmac/v0.1\0${reviewSha256}`)
    .digest('hex');
}

function verifyReviewHmac(review: ReviewAttestationV01, secret: string): boolean {
  if (!review.attestation_hmac_sha256 || !/^[0-9a-f]{64}$/.test(review.attestation_hmac_sha256)) {
    return false;
  }
  const expected = computeReviewHmac(review.review_sha256, secret);
  return crypto.timingSafeEqual(
    Buffer.from(review.attestation_hmac_sha256, 'hex'),
    Buffer.from(expected, 'hex')
  );
}

export interface ReviewOptions {
  contractPath: string;
  cwd?: string;
  reviewer: SessionIdentity;
  verdict: 'approve' | 'reject';
  summary: string;
  findings?: string[];
  inspectedRawDiff?: boolean;
  expectedRawDiffSha256?: string;
  attestationMode?: ReviewAttestationMode;
  reviewerSecret?: string;
  evidenceLineageId?: string;
}

export function runReview(options: ReviewOptions): {
  exitCode: ExitCode;
  review?: ReviewAttestationV01;
  error?: string;
} {
  const baseDir = options.cwd ?? process.cwd();
  const contractAbs = path.resolve(baseDir, options.contractPath);
  const pactDir = path.dirname(contractAbs);
  const receiptAbs = path.join(pactDir, 'receipt.json');

  if (!fs.existsSync(contractAbs) || !fs.existsSync(receiptAbs)) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: 'Both contract.json and a passing receipt.json are required before review'
    };
  }

  let contract;
  let receipt;
  let reviewerSession: SessionIdentity;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
    receipt = validateReceiptBasic(JSON.parse(fs.readFileSync(receiptAbs, 'utf8')));
    reviewerSession = validateSessionIdentity(options.reviewer, 'reviewer');
  } catch (err) {
    return { exitCode: EXIT_INCOMPLETE, error: (err as Error).message };
  }

  if (!verifyReceiptIntegrity(receipt)) {
    return {
      exitCode: EXIT_VIOLATION,
      error: 'receipt.json failed cryptographic SHA-256 integrity verification'
    };
  }

  const contractSha256 = canonicalSha256('diffpact/contract/v0.1', contract);
  if (receipt.contract_sha256 !== contractSha256) {
    return {
      exitCode: EXIT_STALE,
      error: 'contract.json changed after receipt.json was generated'
    };
  }

  const repoRoot = resolveRepoRoot(path.dirname(pactDir));
  const headSha = resolveHeadSha(repoRoot);
  if (receipt.candidate_sha !== headSha) {
    return {
      exitCode: EXIT_STALE,
      error: `Git HEAD (${headSha}) moved after receipt candidate_sha (${receipt.candidate_sha})`
    };
  }

  const snap = collectRepoChanges(repoRoot, contract.starting_sha, headSha);
  if (snap.rawDiffSha256 !== receipt.raw_diff_sha256) {
    return {
      exitCode: EXIT_STALE,
      error: 'Repository raw diff drifted after verification receipt was generated'
    };
  }
  if (contract.worktree.require_clean_end !== false && !snap.workingTreeClean) {
    return {
      exitCode: EXIT_STALE,
      error: 'Working tree became dirty after verification receipt was generated'
    };
  }

  if (receipt.status !== 'pass' || receipt.exit_code !== EXIT_PASS) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: `Cannot attest review on non-passing receipt (status=${receipt.status}, exit=${receipt.exit_code})`
    };
  }

  // Enforce Anti-Self-Certification
  const impl = contract.implementer_session;
  if (contract.review_policy?.require_non_self_certified !== false) {
    if (
      reviewerSession.agent_id === impl.agent_id ||
      reviewerSession.session_id === impl.session_id
    ) {
      return {
        exitCode: EXIT_VIOLATION,
        error: `Self-certification forbidden: reviewer (${reviewerSession.agent_id}/${reviewerSession.session_id}) collides with implementer (${impl.agent_id}/${impl.session_id})`
      };
    }
    if (
      contract.review_policy?.require_distinct_harness &&
      reviewerSession.harness === impl.harness
    ) {
      return {
        exitCode: EXIT_VIOLATION,
        error: `Distinct harness required: reviewer harness "${reviewerSession.harness}" matches implementer`
      };
    }
  }

  // Enforce Raw-Diff Inspection + Optional Cryptographic Diff-SHA Challenge
  if (options.expectedRawDiffSha256 !== undefined) {
    const expected = options.expectedRawDiffSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{12,64}$/.test(expected) || !snap.rawDiffSha256.startsWith(expected)) {
      return {
        exitCode: EXIT_VIOLATION,
        error: `Provided --diff-sha "${options.expectedRawDiffSha256}" does not match live raw_diff_sha256 "${snap.rawDiffSha256}"`
      };
    }
  }

  const inspectedRawDiff =
    options.expectedRawDiffSha256 !== undefined ? true : (options.inspectedRawDiff ?? true);
  if (contract.review_policy?.require_raw_diff_inspection !== false && !inspectedRawDiff) {
    return {
      exitCode: EXIT_INCOMPLETE,
      error: 'Reviewer must inspect primary raw Git diff, not only prose handoff summaries'
    };
  }

  const attestationMode: ReviewAttestationMode =
    options.attestationMode ?? (options.expectedRawDiffSha256 ? 'diff-sha-bound' : 'api');

  const lineageId =
    options.evidenceLineageId ??
    `raw-diff:${snap.rawDiffSha256}:reviewer:${reviewerSession.agent_id}:${reviewerSession.session_id}`;

  const reviewBody = {
    schema_version: 'diffpact-review-v0.1' as const,
    contract_sha256: contractSha256,
    receipt_sha256: receipt.receipt_sha256,
    task_id: contract.task_id,
    starting_sha: contract.starting_sha,
    candidate_sha: headSha,
    raw_diff_sha256: snap.rawDiffSha256,
    evidence_lineage_id: lineageId,
    inspected_raw_diff: inspectedRawDiff,
    attestation_mode: attestationMode,
    implementer_session: impl,
    reviewer_session: reviewerSession,
    verdict: options.verdict,
    findings: options.findings ?? [],
    summary: options.summary,
    reviewed_at: new Date().toISOString()
  };

  const reviewSha256 = canonicalSha256('diffpact/review/v0.1', reviewBody);
  const secret = options.reviewerSecret ?? process.env.DIFFPACT_REVIEWER_SECRET;
  const attestationHmac = secret && secret.length > 0 ? computeReviewHmac(reviewSha256, secret) : undefined;
  const review: ReviewAttestationV01 = {
    review_sha256: reviewSha256,
    ...(attestationHmac ? { attestation_hmac_sha256: attestationHmac } : {}),
    ...reviewBody
  };

  const reviewsDir = path.join(pactDir, 'reviews');
  fs.mkdirSync(reviewsDir, { recursive: true });
  const safeAgentFile = reviewerSession.agent_id.replace(/[^a-zA-Z0-9._-]/g, '_');
  fs.writeFileSync(path.join(reviewsDir, `${safeAgentFile}.json`), JSON.stringify(review, null, 2) + '\n');
  fs.writeFileSync(path.join(pactDir, 'review.json'), JSON.stringify(review, null, 2) + '\n');

  if (options.verdict === 'reject') {
    return { exitCode: EXIT_VIOLATION, review, error: 'Reviewer rejected candidate' };
  }

  return { exitCode: EXIT_PASS, review };
}

export interface StatusCheckOptions {
  contractPath: string;
  cwd?: string;
  requireReview?: boolean;
  integratorAgentId?: string;
  reviewerSecret?: string;
}

export type ReviewStatusKind = 'approved' | 'missing' | 'stale' | 'rejected' | 'incomplete' | 'invalid';

export interface StatusReport {
  exit_code: ExitCode;
  status: 'pass' | 'violation' | 'incomplete' | 'stale';
  reason: string;
  task_id?: string;
  candidate_sha?: string;
  contract_sha256?: string;
  receipt_sha256?: string;
  review_sha256?: string;
  review_status?: ReviewStatusKind;
  required_reviews?: number;
  valid_reviews_count?: number;
}

/**
 * Fast, stateless read-only gate check against live Git HEAD, receipt, reviews,
 * and optional canonical integrator / role_substitution policy.
 */
export function checkStatus(options: StatusCheckOptions): StatusReport {
  const baseDir = options.cwd ?? process.cwd();
  const contractAbs = path.resolve(baseDir, options.contractPath);
  const pactDir = path.dirname(contractAbs);
  const receiptAbs = path.join(pactDir, 'receipt.json');

  if (!fs.existsSync(contractAbs)) {
    return { exit_code: EXIT_INCOMPLETE, status: 'incomplete', reason: 'Missing contract.json' };
  }

  let contract;
  try {
    contract = validateContract(JSON.parse(fs.readFileSync(contractAbs, 'utf8')));
  } catch (err) {
    return { exit_code: EXIT_INCOMPLETE, status: 'incomplete', reason: (err as Error).message };
  }

  const contractSha256 = canonicalSha256('diffpact/contract/v0.1', contract);
  const repoRoot = resolveRepoRoot(path.dirname(pactDir));
  const headSha = resolveHeadSha(repoRoot);

  if (!fs.existsSync(receiptAbs)) {
    return {
      exit_code: EXIT_INCOMPLETE,
      status: 'incomplete',
      reason: 'Missing verification receipt.json',
      task_id: contract.task_id,
      candidate_sha: headSha,
      contract_sha256: contractSha256
    };
  }

  let receipt;
  try {
    receipt = validateReceiptBasic(JSON.parse(fs.readFileSync(receiptAbs, 'utf8')));
  } catch (err) {
    return { exit_code: EXIT_INCOMPLETE, status: 'incomplete', reason: (err as Error).message };
  }

  if (!verifyReceiptIntegrity(receipt)) {
    return { exit_code: EXIT_VIOLATION, status: 'violation', reason: 'Tampered receipt.json SHA-256' };
  }
  if (receipt.contract_sha256 !== contractSha256) {
    return { exit_code: EXIT_STALE, status: 'stale', reason: 'Receipt contract_sha256 is stale' };
  }
  if (receipt.candidate_sha !== headSha) {
    return {
      exit_code: EXIT_STALE,
      status: 'stale',
      reason: `Receipt candidate_sha (${receipt.candidate_sha}) != HEAD (${headSha})`
    };
  }

  const snap = collectRepoChanges(repoRoot, contract.starting_sha, headSha);
  if (snap.rawDiffSha256 !== receipt.raw_diff_sha256) {
    return {
      exit_code: EXIT_STALE,
      status: 'stale',
      reason: 'Repository raw diff has drifted since verification receipt was issued'
    };
  }
  if (contract.worktree.require_clean_end !== false && !snap.workingTreeClean) {
    return { exit_code: EXIT_STALE, status: 'stale', reason: 'Working tree dirty since receipt' };
  }
  if (receipt.status !== 'pass' || receipt.exit_code !== EXIT_PASS) {
    return {
      exit_code: receipt.exit_code,
      status: receipt.status,
      reason: `Receipt status is "${receipt.status}"`
    };
  }

  let latestReviewSha: string | undefined;
  let validReviewsCount = 0;
  const requiredReviews = contract.review_policy?.required_reviews ?? 1;
  const reviewerSecret = options.reviewerSecret ?? process.env.DIFFPACT_REVIEWER_SECRET;

  const reviewFiles: string[] = [];
  const reviewsDir = path.join(pactDir, 'reviews');
  if (fs.existsSync(reviewsDir)) {
    for (const f of fs.readdirSync(reviewsDir).filter((x) => x.endsWith('.json')).sort()) {
      reviewFiles.push(path.join(reviewsDir, f));
    }
  } else if (fs.existsSync(path.join(pactDir, 'review.json'))) {
    reviewFiles.push(path.join(pactDir, 'review.json'));
  }

  let reviewStatus: ReviewStatusKind = 'missing';
  let reviewGateFailure: { exit_code: ExitCode; status: StatusReport['status']; reason: string } | null = null;

  if (reviewFiles.length === 0) {
    reviewStatus = 'missing';
    reviewGateFailure = {
      exit_code: EXIT_INCOMPLETE,
      status: 'incomplete',
      reason: 'Missing review attestation (--require-review)'
    };
  } else {
    const distinctAgents = new Set<string>();
    const distinctLineages = new Set<string>();
    let sawStaleReview = false;

    for (const rf of reviewFiles) {
      let rev: ReviewAttestationV01;
      try {
        rev = validateReviewBasic(JSON.parse(fs.readFileSync(rf, 'utf8')));
      } catch (err) {
        reviewStatus = 'invalid';
        reviewGateFailure = {
          exit_code: EXIT_VIOLATION,
          status: 'violation',
          reason: `Malformed review attestation: ${(err as Error).message}`
        };
        break;
      }
      if (!verifyReviewIntegrity(rev)) {
        reviewStatus = 'invalid';
        reviewGateFailure = {
          exit_code: EXIT_VIOLATION,
          status: 'violation',
          reason: 'Tampered review SHA-256'
        };
        break;
      }
      if (reviewerSecret && reviewerSecret.length > 0 && !verifyReviewHmac(rev, reviewerSecret)) {
        reviewStatus = 'invalid';
        reviewGateFailure = {
          exit_code: EXIT_VIOLATION,
          status: 'violation',
          reason: `Review "${rev.reviewer_session.agent_id}" failed DIFFPACT_REVIEWER_SECRET HMAC verification`
        };
        break;
      }
      if (
        rev.candidate_sha !== headSha ||
        rev.contract_sha256 !== contractSha256 ||
        rev.receipt_sha256 !== receipt.receipt_sha256 ||
        rev.raw_diff_sha256 !== snap.rawDiffSha256
      ) {
        sawStaleReview = true;
        continue;
      }
      if (rev.verdict === 'reject') {
        reviewStatus = 'rejected';
        reviewGateFailure = {
          exit_code: EXIT_VIOLATION,
          status: 'violation',
          reason: `Rejected by reviewer ${rev.reviewer_session.agent_id}`
        };
        break;
      }
      if (
        rev.reviewer_session.agent_id === contract.implementer_session.agent_id ||
        rev.reviewer_session.session_id === contract.implementer_session.session_id
      ) {
        reviewStatus = 'invalid';
        reviewGateFailure = {
          exit_code: EXIT_VIOLATION,
          status: 'violation',
          reason: 'Self-certified review detected'
        };
        break;
      }
      if (
        contract.review_policy?.require_distinct_harness &&
        rev.reviewer_session.harness === contract.implementer_session.harness
      ) {
        reviewStatus = 'invalid';
        reviewGateFailure = {
          exit_code: EXIT_VIOLATION,
          status: 'violation',
          reason: 'Reviewer harness collides with implementer harness'
        };
        break;
      }
      if (contract.review_policy?.require_raw_diff_inspection !== false && !rev.inspected_raw_diff) {
        continue;
      }
      distinctAgents.add(rev.reviewer_session.agent_id);
      distinctLineages.add(rev.evidence_lineage_id);
      latestReviewSha = rev.review_sha256;
    }

    if (!reviewGateFailure) {
      validReviewsCount = distinctAgents.size;
      if (distinctAgents.size === 0 && sawStaleReview) {
        reviewStatus = 'stale';
        reviewGateFailure = {
          exit_code: EXIT_STALE,
          status: 'stale',
          reason: 'Stale review attestation against current HEAD/receipt'
        };
      } else if (distinctAgents.size < requiredReviews) {
        reviewStatus = 'incomplete';
        reviewGateFailure = {
          exit_code: EXIT_INCOMPLETE,
          status: 'incomplete',
          reason: `Have ${distinctAgents.size}/${requiredReviews} independent review(s)`
        };
      } else if (distinctLineages.size < requiredReviews) {
        reviewStatus = 'incomplete';
        reviewGateFailure = {
          exit_code: EXIT_INCOMPLETE,
          status: 'incomplete',
          reason: `Echo-chamber lineage collision: ${distinctLineages.size} distinct evidence lineage(s) for ${requiredReviews} required reviews`
        };
      } else {
        reviewStatus = 'approved';
      }
    }
  }

  if (options.requireReview && reviewGateFailure) {
    return {
      ...reviewGateFailure,
      task_id: contract.task_id,
      candidate_sha: headSha,
      contract_sha256: contractSha256,
      receipt_sha256: receipt.receipt_sha256,
      review_status: reviewStatus,
      required_reviews: requiredReviews,
      valid_reviews_count: validReviewsCount
    };
  }

  // Optional Integrator / Role-Substitution Gate
  const canonicalIntegrator = contract.review_policy?.canonical_integrator_agent_id;
  if (options.integratorAgentId && canonicalIntegrator && options.integratorAgentId !== canonicalIntegrator) {
    const sub = contract.role_substitution;
    const validSub =
      sub &&
      sub.active &&
      !sub.spent &&
      sub.task_id === contract.task_id &&
      sub.substitute_agent_id === options.integratorAgentId &&
      options.integratorAgentId !== contract.implementer_session.agent_id;
    if (!validSub) {
      return {
        exit_code: EXIT_VIOLATION,
        status: 'violation',
        reason: `Integrator "${options.integratorAgentId}" lacks active unspent role_substitution or authored the candidate itself`
      };
    }
  }

  let passReason = 'Verified pass';
  if (options.requireReview) {
    passReason = `Verified pass (review: approved ${validReviewsCount}/${requiredReviews})`;
  } else if (reviewStatus === 'approved') {
    passReason = `Checks verified; review: approved (${validReviewsCount}/${requiredReviews})`;
  } else if (reviewStatus === 'missing') {
    passReason = `Checks verified; review: missing (0/${requiredReviews} — run \`diffpact status --require-review\` before merge)`;
  } else if (reviewStatus === 'stale') {
    passReason = 'Checks verified; review: stale (re-review required before merge)';
  } else if (reviewStatus === 'rejected') {
    passReason = 'Checks verified; review: rejected (run `diffpact status --require-review` to enforce)';
  } else if (reviewStatus === 'invalid') {
    passReason = 'Checks verified; review: invalid (run `diffpact status --require-review` for details)';
  } else {
    passReason = `Checks verified; review: incomplete (${validReviewsCount}/${requiredReviews} — run \`diffpact status --require-review\` before merge)`;
  }

  return {
    exit_code: EXIT_PASS,
    status: 'pass',
    reason: passReason,
    task_id: contract.task_id,
    candidate_sha: headSha,
    contract_sha256: contractSha256,
    receipt_sha256: receipt.receipt_sha256,
    ...(latestReviewSha ? { review_sha256: latestReviewSha } : {}),
    review_status: reviewStatus,
    required_reviews: requiredReviews,
    valid_reviews_count: validReviewsCount
  };
}
