import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CHAT_ROOT, PR_REPO } from './config.mjs';
import { connectionPages, queryRepository } from './github-pr-pages.mjs';
import { sameReviewRevision } from './pr-review-pages.mjs';
import { prAssignment, readPrOwners } from './pr-assignment.mjs';
import { ownershipBlocker, readLandingHold } from './pr-holds.mjs';

export const PR_REPO_PATTERN = /^[a-z0-9_-]+\/[a-z0-9_.-]+$/i;
const USAGE = 'Usage: node bin/pr-ready.mjs [--require-ci] [owner/repo] <pr> [<pr>...]';
const REVIEW_DECISIONS = new Set([null, 'APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']);

const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
const THREADS = `
  ${PAGE_INFO}
  nodes {
    id isResolved
    comments(first: 1) { nodes { replyTo { id } pullRequestReview { id } } }
  }
`;
const REVIEWS = `
  ${PAGE_INFO}
  nodes { id url state body submittedAt author { login } commit { oid } }
`;

function pullRequestQuery(fields, paginated = false) {
  return `
    query ($owner: String!, $name: String!, $number: Int!${paginated ? ', $endCursor: String' : ''}) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { ${fields} }
      }
    }
  `;
}

const READINESS_QUERY = pullRequestQuery(`
  state isDraft mergeStateStatus headRefOid baseRefName updatedAt reviewDecision author { login }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
  reviewThreads(first: 100) { ${THREADS} }
  reviews(first: 100) { ${REVIEWS} }
`);
const THREADS_QUERY = pullRequestQuery(`headRefOid updatedAt reviewThreads(first: 100, after: $endCursor) { ${THREADS} }`, true);
const REVIEWS_QUERY = pullRequestQuery(`headRefOid updatedAt reviews(first: 100, after: $endCursor) { ${REVIEWS} }`, true);
const FINDINGS_QUERY = pullRequestQuery(`headRefOid updatedAt reviewDecision author { login } reviews(first: 100) { ${REVIEWS} }`);
const MERGED_QUERY = pullRequestQuery('merged');

class PrRevisionChangedError extends Error {}

function isPrNumber(value) {
  return /^[1-9][0-9]*$/.test(value) && Number(value) <= 2147483647;
}

function isPrRef(value) {
  if (typeof value !== 'string') return false;
  const [repo, number, extra] = value.split('#');
  return PR_REPO_PATTERN.test(repo) && isPrNumber(number) && extra === undefined;
}

function readDependencies(chatRoot) {
  let data;
  try {
    data = JSON.parse(readFileSync(path.join(chatRoot, 'deps.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw new Error(`cannot read deps.json: ${error.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('deps.json must be an object mapping PRs to arrays of dependencies');
  }
  const dependencies = new Map();
  for (const [pr, required] of Object.entries(data)) {
    const key = pr.toLowerCase();
    if (!isPrRef(pr) || !Array.isArray(required) || !required.every(isPrRef) || dependencies.has(key)) {
      throw new Error(`invalid or duplicate dependency entry in deps.json for ${pr}`);
    }
    dependencies.set(key, required);
  }
  return dependencies;
}

function errorReason(error) {
  return String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim() || 'GitHub check failed';
}

export function loadPrDependencies(chatRoot = CHAT_ROOT) {
  try {
    return { byPr: readDependencies(chatRoot), error: null };
  } catch (error) {
    return { byPr: new Map(), error: errorReason(error) };
  }
}

// A change to another PR, spelling, or list order does not change which
// prerequisites must have merged for this PR.
export function dependencySnapshot({ byPr, error }, repo, number) {
  if (error) return { error };
  const refs = byPr.get(`${repo.toLowerCase()}#${number}`) ?? [];
  return { refs: [...new Set(refs.map((ref) => ref.toLowerCase()))].sort() };
}

async function fetchPullRequest(repo, number, query, cursor, request) {
  const data = await queryRepository(repo, query, cursor, ['-F', `number=${number}`], request);
  if (!data.pullRequest) throw new Error(`GitHub returned no pull request for ${repo}#${number}`);
  return data.pullRequest;
}

function reviewHeadline(body) {
  const headline = body.split(/\r?\n/, 1)[0].replaceAll('*', '').replace(/^#+\s+/, '');
  const verdict = /(?:^|\s[-–—]\s+)verdict:\s*(findings|no findings|approve)[.!]?\s*$/i.exec(headline)?.[1].toLowerCase();
  const reviewedHead = /^codex review of\s+(.+?)\s+[-–—]\s+verdict:/i.exec(headline)?.[1].replace(/^`([^`]+)`$/, '$1');
  return { verdict, reviewedHead };
}

// The coordinator supplies the IDs from its current checkpoint. A CLI check
// reads that checkpoint only if a historical clearance could affect its verdict.
export function reviewClearanceLookup(chatRoot, observedIds) {
  const stateDir = path.join(chatRoot, 'state');
  let known;
  return (id) => {
    if (!known) {
      if (observedIds === undefined) {
        try {
          observedIds = JSON.parse(readFileSync(path.join(stateDir, 'coordinator-tick.json'), 'utf8')).reviewClearances;
        } catch { /* Missing or unreadable history cannot establish clearance. */ }
      }
      known = new Set(Array.isArray(observedIds) ? observedIds : []);
    }
    if (known.has(id)) return true;
    try {
      return statSync(path.join(stateDir, 'review-clearances', id)).isFile();
    } catch { return false; } // Earlier versions recorded each observation as an empty file.
  };
}

function activeFindings(findings, clearances, { repo, number, hasReviewClearance }) {
  const active = [];
  const observed = new Set();
  for (const finding of findings) {
    const eligible = clearances.filter((clearance) => finding.reviewer === clearance.reviewer && finding.submittedAt < clearance.submittedAt);
    const current = eligible.filter((clearance) => clearance.currentHead);
    const observationId = (clearance) => {
      const identity = [repo.toLowerCase(), String(number), finding.reviewer, finding.id, finding.submittedAt,
        clearance.id, clearance.commit, clearance.state, clearance.submittedAt];
      return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    };
    if (current.length) {
      for (const clearance of current) observed.add(observationId(clearance));
    } else if (!eligible.some((clearance) => hasReviewClearance(observationId(clearance)))) {
      active.push(finding);
    }
  }
  return { findings: active, reviewClearances: [...observed] };
}

async function summarizeReviews(reviewPages, head, prAuthor, history) {
  const decisions = new Map();
  const changesRequestedBy = new Set();
  const findingsById = new Map();
  const clearances = [];
  const inlineCandidates = new Set();
  let bodyReviews = 0;
  for await (const reviews of reviewPages) {
    for (const review of reviews) {
      const { state } = review;
      if (state === 'PENDING' || state === 'DISMISSED') continue;
      if (state !== 'APPROVED' && state !== 'COMMENTED' && state !== 'CHANGES_REQUESTED') {
        throw new Error('GitHub returned incomplete review state');
      }

      const login = review.author?.login;
      const reviewer = login?.toLowerCase();
      const advisory = reviewer === prAuthor;
      const body = review.body.trim();
      const { verdict, reviewedHead } = reviewHeadline(body);
      const commit = review.commit?.oid;
      // A Codex headline can identify a different commit than GitHub attached.
      // Agreement is required for clearance, review credit, and approving a change request.
      const matchesHeadline = reviewedHead === undefined || reviewedHead.toLowerCase() === commit?.toLowerCase();
      const currentHead = commit === head && matchesHeadline;
      const clearanceComment = state === 'COMMENTED' && (verdict === 'approve' || verdict === 'no findings');
      const submittedAt = Date.parse(review.submittedAt);
      const clearsFindings = reviewer && commit && matchesHeadline && (state === 'APPROVED' || clearanceComment);
      if (verdict === 'findings') {
        if (!review.id || !review.url || !Number.isFinite(submittedAt)) {
          throw new Error('GitHub returned incomplete review findings data');
        }
        findingsById.set(review.id, { id: review.id, url: review.url, login: login ?? 'unknown reviewer', reviewer, submittedAt, advisory });
      } else if (clearsFindings) {
        if (!Number.isFinite(submittedAt)) throw new Error(`GitHub returned no submission time for a review by ${login}`);
        if (!review.id) throw new Error(`GitHub returned no ID for a clearance review by ${login}`);
        clearances.push({ id: review.id, reviewer, commit, state, submittedAt, currentHead });
      }

      // A shared login can report findings, but cannot establish independent review.
      if (advisory) continue;
      if (!login) {
        if (state === 'CHANGES_REQUESTED') changesRequestedBy.add('unknown reviewer');
        continue;
      }
      if (currentHead && state !== 'CHANGES_REQUESTED' && verdict !== 'findings') {
        if (body) bodyReviews++;
        else inlineCandidates.add(review.id);
      }
      // A push or a comment doesn't supersede a reviewer's change request.
      if (state === 'COMMENTED' || (state === 'APPROVED' && !matchesHeadline)) continue;
      if (!Number.isFinite(submittedAt)) throw new Error(`GitHub returned no submission time for a review by ${login}`);
      const previous = decisions.get(reviewer);
      if (!previous || submittedAt > previous.submittedAt || (submittedAt === previous.submittedAt && state === 'CHANGES_REQUESTED')) {
        decisions.set(reviewer, { login, state, submittedAt });
      }
    }
  }
  for (const { login, state } of decisions.values()) {
    if (state === 'CHANGES_REQUESTED') changesRequestedBy.add(login);
  }
  const { findings, reviewClearances } = activeFindings(findingsById.values(), clearances, history);
  return { bodyReviews, inlineCandidates, changesRequestedBy: [...changesRequestedBy], findings, reviewClearances };
}

export function freshReviewProof(proof, maxAge = 10000) {
  if (!Number.isSafeInteger(proof?.checkedAt)) return false;
  const age = Date.now() - proof.checkedAt;
  return age >= 0 && age <= maxAge;
}

async function readReviewEvidence(repo, number, request, hasReviewClearance, collectReviewProof, firstQuery = READINESS_QUERY) {
  const fetchPage = (query, cursor) => fetchPullRequest(repo, number, query, cursor, request);
  const checkedAt = Date.now();
  const pr = await fetchPage(firstQuery);
  const author = pr.author?.login;
  if (!author) throw new Error('GitHub returned no PR author to verify independent review');
  const head = pr.headRefOid;
  if (!head) throw new Error('GitHub returned no head commit to verify reviews');

  const { updatedAt } = pr;
  if (!sameReviewRevision(updatedAt, updatedAt)) throw new PrRevisionChangedError('GitHub returned an invalid or missing PR review revision');
  const digest = collectReviewProof ? createHash('sha256').update(JSON.stringify([head, author, pr.reviewDecision])) : null;
  async function* pages(field, query) {
    const connection = connectionPages(pr[field], async (cursor) => {
      const page = await fetchPage(query, cursor);
      if (page.headRefOid !== head) throw new PrRevisionChangedError('PR head changed while reading GitHub data; rerun the check');
      if (page.updatedAt !== updatedAt) {
        throw new PrRevisionChangedError('PR review revision changed or is unavailable while reading GitHub data; rerun the check');
      }
      return page[field];
    });
    for await (const nodes of connection) {
      if (digest) {
        for (const node of nodes) digest.update(JSON.stringify([field, node]));
      }
      yield nodes;
    }
  }

  const reviews = await summarizeReviews(pages('reviews', REVIEWS_QUERY), head, author.toLowerCase(), { repo, number, hasReviewClearance });
  // Finding links depend on the completed review history, even if a later CI
  // or thread request fails. READY additionally covers every thread page.
  const findingsProof = digest && reviews.findings.length ? { updatedAt, digest: digest.copy().digest('hex'), checkedAt } : null;
  return { pr, head, reviews, findingsProof, threadPages: pages('reviewThreads', THREADS_QUERY),
    // Include the GitHub verdict or check error in the digest. The publisher
    // can then compare two scans independently of local holds and dependencies.
    reviewProof: (result) => digest ? { updatedAt, checkedAt, digest: digest.update(JSON.stringify(result)).digest('hex') } : null };
}

export async function readPrFindings(repo, number, { request, hasReviewClearance }) {
  const { head, reviews, findingsProof } = await readReviewEvidence(repo, number, request, hasReviewClearance, true, FINDINGS_QUERY);
  return { head, findings: reviews.findings, findingsProof };
}

async function checkReadiness({ pr, head, reviews, threadPages }, requireCi) {
  if (!REVIEW_DECISIONS.has(pr.reviewDecision)) throw new Error('GitHub returned incomplete review decision data');
  const commit = pr.commits?.nodes?.[0]?.commit;
  if (commit?.oid !== head) throw new Error('GitHub returned no matching head commit for CI');
  const rollup = commit.statusCheckRollup;
  if (rollup !== null && typeof rollup?.state !== 'string') throw new Error('GitHub returned incomplete CI data');
  const ci = rollup?.state ?? 'none';
  const { bodyReviews, inlineCandidates, changesRequestedBy, findings } = reviews;

  // Each thread starts with its top-level comment. Associate that comment with
  // its review ID so a separate review created for a reply gets no credit.
  let unresolved = 0;
  const inlineReviews = new Set();
  for await (const threads of threadPages) {
    for (const thread of threads) {
      if (typeof thread.isResolved !== 'boolean') throw new Error('GitHub returned incomplete review thread data');
      if (!thread.isResolved) unresolved++;
      const root = thread.comments?.nodes?.[0];
      const reviewId = root?.pullRequestReview?.id;
      if (root?.replyTo === null && reviewId && inlineCandidates.has(reviewId)) inlineReviews.add(reviewId);
    }
  }

  const realReviews = bodyReviews + inlineReviews.size;

  const reasons = [];
  const blockingReviewers = new Set(findings.filter(({ advisory }) => !advisory).map(({ login }) => login));
  if (blockingReviewers.size) reasons.push(`review findings from ${[...blockingReviewers].join(', ')}`);
  if (pr.state !== 'OPEN') reasons.push(`PR state ${pr.state ?? 'unknown'}`);
  if (pr.isDraft !== false) reasons.push(pr.isDraft === true ? 'draft' : 'draft status unknown');
  if (!realReviews) reasons.push('no real review on current head');
  if (changesRequestedBy.length) reasons.push(`changes requested by ${changesRequestedBy.join(', ')}`);
  if (pr.reviewDecision === 'CHANGES_REQUESTED') reasons.push('GitHub review decision CHANGES_REQUESTED');
  if (unresolved) reasons.push(`${unresolved} unresolved review thread(s), including outdated threads`);
  if (pr.mergeStateStatus !== 'CLEAN') reasons.push(`merge state ${pr.mergeStateStatus ?? 'unknown'}`);
  if (requireCi && rollup === null) reasons.push('CI has not reported any checks (--require-ci)');
  if (rollup !== null && ci !== 'SUCCESS') reasons.push(`CI ${ci}`);
  const reviewBlocked = Boolean(blockingReviewers.size || !realReviews || changesRequestedBy.length || pr.reviewDecision === 'CHANGES_REQUESTED' || unresolved);
  return { ci, realReviews, reasons, reviewBlocked };
}

// A null findings value means the review history could not be verified. An
// empty array means the history was verified and there are no active findings.
export async function checkPrReadiness(repo, number, { request, requireCi, dependencies, landingHold, hasReviewClearance = () => false, collectReviewProof = false }) {
  const ref = `${repo}#${number}`;
  const blockers = dependencies.error ? [dependencies.error] : [];
  let findings = null;
  let findingsProof = null;
  let evidence;
  let reviewProof = null;
  let reviewBlocked = false;
  let reviewClearances = [];
  let head = null;
  let baseRef = null;
  let ci = null;
  let hold;
  let authFailure = null;
  let permissionDenied = false;
  try {
    evidence = await readReviewEvidence(repo, number, request, hasReviewClearance, collectReviewProof);
    head = evidence.head;
    baseRef = evidence.pr.baseRefName;
    findings = evidence.reviews.findings;
    findingsProof = evidence.findingsProof;
    reviewClearances = evidence.reviews.reviewClearances;
    const { ci: rollup, realReviews, reasons, reviewBlocked: blocked } = await checkReadiness(evidence, requireCi);
    reviewBlocked = blocked;
    reviewProof = evidence.reviewProof(reasons);
    ci = rollup;
    blockers.push(...reasons);
    for (const dependency of dependencies.byPr.get(ref.toLowerCase()) ?? []) {
      const [dependencyRepo, dependencyNumber] = dependency.split('#');
      try {
        const dependencyPr = await fetchPullRequest(dependencyRepo, dependencyNumber, MERGED_QUERY, null, request);
        if (dependencyPr.merged !== true) blockers.push(`waits for ${dependency} to merge`);
      } catch (error) {
        if (!error?.permissionDenied) throw error;
        permissionDenied = true;
        blockers.push(`cannot check ${dependency}: ${errorReason(error)}`);
      }
    }
    if (landingHold) {
      hold = null; // Distinguish an unreadable rule file from an earlier check failing.
      hold = await landingHold(baseRef);
    }
    if (hold) blockers.push(errorReason(hold));
    if (!blockers.length) {
      return {
        ready: true, head, baseRef, ci, hold, reviewProof,
        line: `READY ${ref} head=${evidence.head.slice(0, 7)} realReviews=${realReviews} CI=${ci}`, findings, findingsProof, reviewClearances,
      };
    }
  } catch (error) {
    authFailure = error?.authFailure ?? null;
    permissionDenied ||= Boolean(error?.permissionDenied);
    if (error instanceof PrRevisionChangedError) {
      findings = null;
      findingsProof = null;
      reviewClearances = [];
    }
    // A failure after a verified first page can report the observed check
    // error. It supplies no conclusions about the missing pages.
    if (!reviewProof && evidence) reviewProof = evidence.reviewProof({ error: errorReason(error) });
    blockers.push(errorReason(error));
  }
  return { ready: false, head, baseRef, ci, hold, authFailure, permissionDenied, reviewProof, reviewBlocked,
    line: `NOT READY ${ref} - ${blockers.join('; ')}`, findings, findingsProof, reviewClearances };
}

async function cliLandingHold(chatRoot, repo, number, baseRef) {
  const owners = await readPrOwners(chatRoot, repo);
  const assignment = prAssignment(owners, Number(number), false);
  const blocker = ownershipBlocker(assignment.ownershipState);
  if (blocker) return blocker;
  return readLandingHold(path.join(chatRoot, 'state', 'pr-holds.json'), { number, owner: assignment.owner, baseRef });
}

export async function runPrReady(args, {
  repo = PR_REPO, chatRoot = CHAT_ROOT, request, stdout = console.log, stderr = console.error,
} = {}) {
  const requireCi = args[0] === '--require-ci';
  const positional = requireCi ? args.slice(1) : args;
  const [first, ...rest] = positional;
  const explicitRepo = first?.includes('/');
  const target = explicitRepo ? first : repo;
  const numbers = explicitRepo ? rest : positional;
  if (!PR_REPO_PATTERN.test(target) || !numbers.length || !numbers.every(isPrNumber)) {
    stderr(`${USAGE}\nUse ZM_PR_REPO to supply the default repository.`);
    return 2;
  }

  const dependencies = loadPrDependencies(chatRoot);
  const boardRepo = target.toLowerCase() === repo.toLowerCase();
  let exitCode = 0;
  for (const number of numbers) {
    const verdict = dependencies.error
      ? { ready: false, line: `NOT READY ${target}#${number} - ${dependencies.error}` }
      : await checkPrReadiness(target, number, {
        request, requireCi, dependencies, hasReviewClearance: reviewClearanceLookup(chatRoot),
        landingHold: boardRepo ? (baseRef) => cliLandingHold(chatRoot, repo, number, baseRef) : undefined,
      });
    stdout(verdict.line);
    if (!verdict.ready) exitCode = 1;
  }
  return exitCode;
}
