import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CHAT_ROOT, PR_REPO } from './config.mjs';
import { holdFor, ownershipState } from './pr-holds.mjs';
import { readPublicationPolicy } from './pr-assignment.mjs';
import { coordinatorRateLimit, freshPrInventory, readCoordinatorRateLimit } from './github-pr-pages.mjs';
import { ciBlocker } from './pr-ci.mjs';
import { currentNudgeReview, sameReviewRevision } from './pr-review-pages.mjs';
import { dependencySnapshot, freshReviewProof, loadPrDependencies } from './pr-readiness.mjs';
import { publishLogRecord } from './publish-log-record.mjs';

const stateDir = path.join(CHAT_ROOT, 'state');
const checkpoint = path.join(stateDir, 'coordinator-tick.json');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;

async function fetchPublicationPrs(numbers) {
  try {
    const url = new URL(boardUrl);
    url.searchParams.set('publication', numbers.join(','));
    const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (response.ok) {
      const snapshot = await response.json();
      if (Array.isArray(snapshot?.prs) && snapshot.prs.length === numbers.length) return snapshot;
    }
  } catch { /* A later tick can retry when the dashboard is available. */ }
  return null;
}

function currentReviewProof(proof, updatedAt) {
  return freshReviewProof(proof) && /^[a-f0-9]{64}$/.test(proof.digest) && sameReviewRevision(proof.updatedAt, updatedAt);
}

function canPublishPr(kind, expected, pr, dependencies, requireCi) {
  if (!expected?.owner || !expected.head) return false;
  if (!pr || ownershipState(pr, pr.ownershipIncomplete) !== 'assigned'
    || String(pr.number) !== String(expected.number) || pr.owner !== expected.owner || pr.sha !== expected.head) return false;
  if (typeof pr.draft !== 'boolean' || pr.draft !== (kind === 'nudge' ? expected.draft : false)) return false;
  if (!expected.baseRef || pr.baseRef !== expected.baseRef) return false;
  if (expected.hold !== undefined && expected.hold !== pr.hold) return false;
  if (kind === 'review') return currentReviewProof(expected.reviewProof, pr.updatedAt);
  const checks = pr.checks;
  if (kind === 'nudge') {
    const blocker = ciBlocker(checks)?.text ?? null;
    return typeof expected.hold === 'string' && typeof expected.ready === 'boolean'
      && currentNudgeReview(expected, pr.updatedAt)
      && Boolean(checks?.conclusion) && checks.conclusion === expected.ci && blocker === expected.ciBlocker
      && (!expected.ready || (!pr.draft && !pr.hold && !blocker));
  }
  if (expected.authFailure || JSON.stringify(dependencies) !== JSON.stringify(expected.dependencies)) return false;
  if (!currentReviewProof(expected.reviewProof, pr.updatedAt)) return false;
  if (expected.ready === false) {
    // A CI-specific blocker needs the same known condition on this head.
    if (['FAILURE', 'ERROR'].includes(expected.ci)) return checks?.conclusion === 'failure';
    if (['PENDING', 'EXPECTED'].includes(expected.ci)) return checks?.conclusion === 'pending';
    if (expected.ci === 'none' && requireCi) {
      return checks?.checkRuns === 'none' && checks.commitStatus === 'none' && checks.total === 0;
    }
    return expected.ci === null || expected.ci === 'SUCCESS' || expected.ci === 'none';
  }
  if (expected.ready !== true || !Array.isArray(dependencies?.refs) || expected.hold !== '' || pr.hold !== '') return false;
  if (!checks || ciBlocker(checks) || ![checks.conclusion, checks.checkRuns, checks.commitStatus].every((part) => part === 'success' || part === 'none')) return false;
  return requireCi === false || checks.total > 0 || checks.commitStatus === 'success';
}

function canPublishSnapshot(kind, rows, live, { dependencies, requireCi, state } = {}) {
  if (live?.inventoryStatus !== 200 || live.prs.length !== rows.length
    || !Number.isSafeInteger(live.rateLimitUntil) || live.rateLimitUntil < 0) return false;
  let policy, deadline;
  try {
    policy = readPublicationPolicy(CHAT_ROOT, PR_REPO);
    const persisted = state ? coordinatorRateLimit(state) : readCoordinatorRateLimit(checkpoint);
    deadline = Math.max(live.rateLimitUntil, persisted);
  } catch { return false; }
  if (!policy.rules) return false;
  const now = Date.now();
  return rows.every((row, index) => {
    const pr = live.prs[index];
    // A verified negative or review link can report a check that itself hit
    // the recorded backoff. A newly imposed deadline invalidates older work.
    if (deadline > now && (kind === 'nudge' || row.ready || deadline !== row.rateLimitUntil)) return false;
    return pr && freshPrInventory(pr.inventoryObservedAt, now) && policy.owners.get(Number(row.number)) === row.owner
      && pr.hold === holdFor(pr, policy.rules)
      && canPublishPr(kind, row, pr, dependencies, requireCi);
  });
}

async function canPublishNudge(prepared, rows) {
  if (!Array.isArray(rows) || !rows.length) return false;
  const owner = rows[0]?.owner;
  if (typeof owner !== 'string' || !/^[a-z0-9-]+$/.test(owner)) return false;
  if (!rows.every((r) => r?.owner === owner && Number.isInteger(r.number) && r.number > 0 && r.number <= 2147483647)) return false;
  const numbers = rows.map((row) => row.number);
  if (new Set(numbers).size !== rows.length) return false;
  const [record, live] = await Promise.all([readFile(prepared, 'utf8'), fetchPublicationPrs(numbers)]);
  return record.startsWith('from: chat\nkind: note\n') && record.split('\n\n', 2)[1]?.startsWith(`@${owner} `)
    && canPublishSnapshot('nudge', rows, live);
}

// chat.sh holds the publication gate, so the pending ID is fixed while we
// collect the live PR snapshot. No further reads intervene between decision and append.
async function canPublishDelivery(key, id, prepared) {
  const number = ['queue', 'backoff', 'auth'].includes(key) ? null : key.split(':', 1)[0];
  const [record, prs] = await Promise.all([
    readFile(prepared, 'utf8'),
    number === null ? null : fetchPublicationPrs([number]),
  ]);
  const state = JSON.parse(readFileSync(checkpoint, 'utf8'));
  const delivery = state.deliveries?.[key];
  if (!delivery || delivery.id !== id) return false;
  if (!record.startsWith(`from: ${delivery.slug}\nkind: ${delivery.kind}\n`) || !record.endsWith(`\n\n${delivery.text}\n`)) return false;
  if (number !== null) {
    if (delivery.pr?.repo !== PR_REPO || delivery.pr?.number !== number) return false;
    const verdict = key === number;
    if (!verdict && (!delivery.pr.reviewId || key !== `${number}:${delivery.pr.reviewId}`)) return false;
    const dependencies = verdict ? dependencySnapshot(loadPrDependencies(), PR_REPO, number) : null;
    if (!canPublishSnapshot(verdict ? 'verdict' : 'review', [delivery.pr], prs, { dependencies, requireCi: delivery.requireCi, state })) return false;
  }
  return true;
}

try {
  const [key, id, prepared, destination] = process.argv.slice(2);
  const rows = key === '--nudge' ? JSON.parse(readFileSync(0, 'utf8')) : null;
  const canAppend = key === '--nudge'
    ? () => canPublishNudge(prepared, rows)
    : () => canPublishDelivery(key, id, prepared);
  if (!await publishLogRecord(prepared, destination, canAppend)) process.exitCode = 75;
} catch (error) {
  console.error(`coordinator publication: ${error.message}`);
  process.exitCode = 1;
}
