import { link, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CHAT_ROOT, PR_REPO } from './config.mjs';
import { dependencySnapshot, loadPrDependencies } from './pr-readiness.mjs';

const stateDir = path.join(CHAT_ROOT, 'state');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;

async function fetchPublicationPr(number) {
  try {
    const url = new URL(boardUrl);
    url.searchParams.set('publication', number);
    const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (response.ok) return (await response.json()).pr;
  } catch { /* A later tick can retry when the dashboard is available. */ }
  return null;
}

function canPublish({ key, id, delivery, record, number, pr, dependencies }) {
  if (!delivery || delivery.id !== id) return false;
  if (!record.startsWith(`from: ${delivery.slug}\nkind: ${delivery.kind}\n`) || !record.endsWith(`\n\n${delivery.text}\n`)) return false;
  if (number === null) return true; // Local queue and backoff notices.
  const expected = delivery.pr;
  if (!expected?.owner || expected.repo !== PR_REPO || expected.number !== number) return false;
  if (!pr || pr.ownershipIncomplete || String(pr.number) !== number || pr.owner !== expected.owner || pr.draft !== false) return false;
  if (!expected.head || pr.sha !== expected.head) return false;
  if (key !== number) return true; // Review links carry the head on which the finding was verified.
  if (expected.authFailure) return false;
  if (!expected.baseRef || pr.baseRef !== expected.baseRef) return false;
  if (JSON.stringify(dependencies) !== JSON.stringify(expected.dependencies)) return false;
  if (expected.hold !== undefined && expected.hold !== pr.hold) return false;
  const checks = pr.checks;
  if (expected.ready === false) {
    // A CI-specific blocker needs the same known condition on this head.
    if (['FAILURE', 'ERROR'].includes(expected.ci)) return checks?.conclusion === 'failure';
    if (['PENDING', 'EXPECTED'].includes(expected.ci)) return checks?.conclusion === 'pending';
    if (expected.ci === 'none' && delivery.requireCi) {
      return checks?.checkRuns === 'none' && checks.commitStatus === 'none' && checks.total === 0;
    }
    return expected.ci === null || expected.ci === 'SUCCESS' || expected.ci === 'none';
  }
  if (expected.ready !== true || !Array.isArray(dependencies?.refs) || expected.hold !== '' || pr.hold !== '') return false;
  if (!checks || ![checks.checkRuns, checks.commitStatus].every((part) => part === 'success' || part === 'none')) return false;
  return delivery.requireCi === false || checks.total > 0 || checks.commitStatus === 'success';
}

// chat.sh holds the publication gate, so the pending ID is fixed while we
// collect the live PR snapshot. No further reads intervene between decision and append.
async function publish([key, id, prepared, destination]) {
  const number = ['queue', 'backoff', 'auth'].includes(key) ? null : key.split(':', 1)[0];
  const [state, record, pr] = await Promise.all([
    readFile(path.join(stateDir, 'coordinator-tick.json'), 'utf8').then(JSON.parse),
    readFile(prepared, 'utf8'),
    number === null ? null : fetchPublicationPr(number),
  ]);
  const dependencies = key === number ? dependencySnapshot(loadPrDependencies(), PR_REPO, number) : null;
  if (!canPublish({ key, id, delivery: state.deliveries?.[key], record, number, pr, dependencies })) return false;
  await link(prepared, destination);
  return true;
}

try {
  if (!await publish(process.argv.slice(2))) process.exitCode = 75;
} catch (error) {
  console.error(`coordinator publication: ${error.message}`);
  process.exitCode = 1;
}
