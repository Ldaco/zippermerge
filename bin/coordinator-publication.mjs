import { link, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CHAT_ROOT, PR_REPO } from './config.mjs';
import { ownershipState } from './pr-holds.mjs';
import { ciBlocker } from './pr-ci.mjs';
import { dependencySnapshot, loadPrDependencies } from './pr-readiness.mjs';

const stateDir = path.join(CHAT_ROOT, 'state');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;

async function fetchPublicationPrs(numbers) {
  try {
    const url = new URL(boardUrl);
    url.searchParams.set('publication', numbers.join(','));
    const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (response.ok) {
      const { prs, pr } = await response.json();
      if (Array.isArray(prs) && prs.length === numbers.length) return prs;
      if (prs === undefined && numbers.length === 1) return [pr];
    }
  } catch { /* A later tick can retry when the dashboard is available. */ }
  return null;
}

function canPublishPr(kind, expected, pr, dependencies, requireCi) {
  if (!expected?.owner || !expected.head) return false;
  if (!pr || ownershipState(pr, pr.ownershipIncomplete) !== 'assigned'
    || String(pr.number) !== String(expected.number) || pr.owner !== expected.owner || pr.sha !== expected.head) return false;
  if (typeof pr.draft !== 'boolean' || pr.draft !== (kind === 'nudge' ? expected.draft : false)) return false;
  if (kind === 'review') return true;
  if (!expected.baseRef || pr.baseRef !== expected.baseRef) return false;
  if (expected.hold !== undefined && expected.hold !== pr.hold) return false;
  const checks = pr.checks;
  if (kind === 'nudge') {
    const blocker = ciBlocker(checks)?.text ?? null;
    return typeof expected.hold === 'string' && typeof expected.ready === 'boolean'
      && Boolean(checks?.conclusion) && checks.conclusion === expected.ci && blocker === expected.ciBlocker
      && (!expected.ready || (!pr.draft && !pr.hold && !blocker));
  }
  if (expected.authFailure || JSON.stringify(dependencies) !== JSON.stringify(expected.dependencies)) return false;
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
  const proof = expected.reviewProof;
  if (!proof || !/^[a-f0-9]{64}$/.test(proof.digest) || !proof.updatedAt || pr.updatedAt !== proof.updatedAt
    || !Number.isSafeInteger(proof.checkedAt)) return false;
  const age = Date.now() - proof.checkedAt;
  if (age < 0 || age > 10000) return false;
  if (!checks || ![checks.checkRuns, checks.commitStatus].every((part) => part === 'success' || part === 'none')) return false;
  return requireCi === false || checks.total > 0 || checks.commitStatus === 'success';
}

async function canPublishNudge(prepared) {
  const rows = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(rows) || !rows.length) return false;
  const owner = rows[0]?.owner;
  if (typeof owner !== 'string' || !/^[a-z0-9-]+$/.test(owner)) return false;
  if (!rows.every((r) => r?.owner === owner && Number.isInteger(r.number) && r.number > 0 && r.number <= 2147483647)) return false;
  const numbers = rows.map((row) => row.number);
  if (new Set(numbers).size !== rows.length) return false;
  const [record, live] = await Promise.all([readFile(prepared, 'utf8'), fetchPublicationPrs(numbers)]);
  return record.startsWith('from: chat\nkind: note\n') && record.split('\n\n', 2)[1]?.startsWith(`@${owner} `)
    && live && rows.every((row, index) => canPublishPr('nudge', row, live[index]));
}

// chat.sh holds the publication gate, so the pending ID is fixed while we
// collect the live PR snapshot. No further reads intervene between decision and append.
async function publish([key, id, prepared, destination]) {
  if (key === '--nudge') {
    if (!await canPublishNudge(prepared)) return false;
    await link(prepared, destination);
    return true;
  }
  const number = ['queue', 'backoff', 'auth'].includes(key) ? null : key.split(':', 1)[0];
  const [state, record, prs] = await Promise.all([
    readFile(path.join(stateDir, 'coordinator-tick.json'), 'utf8').then(JSON.parse),
    readFile(prepared, 'utf8'),
    number === null ? null : fetchPublicationPrs([number]),
  ]);
  const delivery = state.deliveries?.[key];
  if (!delivery || delivery.id !== id) return false;
  if (!record.startsWith(`from: ${delivery.slug}\nkind: ${delivery.kind}\n`) || !record.endsWith(`\n\n${delivery.text}\n`)) return false;
  if (number !== null) {
    if (delivery.pr?.repo !== PR_REPO || delivery.pr?.number !== number) return false;
    const verdict = key === number;
    const dependencies = verdict ? dependencySnapshot(loadPrDependencies(), PR_REPO, number) : null;
    if (!canPublishPr(verdict ? 'verdict' : 'review', delivery.pr, prs?.[0], dependencies, delivery.requireCi)) return false;
  }
  await link(prepared, destination);
  return true;
}

try {
  if (!await publish(process.argv.slice(2))) process.exitCode = 75;
} catch (error) {
  console.error(`coordinator publication: ${error.message}`);
  process.exitCode = 1;
}
