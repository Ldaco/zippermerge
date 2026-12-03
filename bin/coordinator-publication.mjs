import { link, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CHAT_ROOT } from './config.mjs';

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

function canPublish({ id, delivery, record, number, pr }) {
  if (!delivery || delivery.id !== id) return false;
  if (!record.startsWith(`from: ${delivery.slug}\nkind: ${delivery.kind}\n`) || !record.endsWith(`\n\n${delivery.text}\n`)) return false;
  if (number === null) return true; // Local queue and backoff notices.
  if (!delivery.owner || !pr || String(pr.number) !== number || pr.owner !== delivery.owner || pr.draft !== false) return false;
  const { readyFor } = delivery;
  if (!readyFor) return true; // Blocker and review notices still go to the verified owner.
  if (readyFor.number !== number || readyFor.owner !== pr.owner) return false;
  if (!readyFor.head || pr.sha !== readyFor.head || !readyFor.baseRef || pr.baseRef !== readyFor.baseRef || pr.hold !== '') return false;
  const checks = pr.checks;
  if (!checks || ![checks.checkRuns, checks.commitStatus].every((part) => part === 'success' || part === 'none')) return false;
  return delivery.requireCi === false || checks.total > 0 || checks.commitStatus === 'success';
}

// chat.sh holds the publication gate, so the pending ID is fixed while we
// collect the live PR snapshot. No further reads intervene between decision and append.
async function publish([key, id, prepared, destination]) {
  const number = key === 'queue' || key === 'backoff' ? null : key.split(':', 1)[0];
  const [state, record, pr] = await Promise.all([
    readFile(path.join(stateDir, 'coordinator-tick.json'), 'utf8').then(JSON.parse),
    readFile(prepared, 'utf8'),
    number === null ? null : fetchPublicationPr(number),
  ]);
  if (!canPublish({ id, delivery: state.deliveries?.[key], record, number, pr })) return false;
  await link(prepared, destination);
  return true;
}

try {
  if (!await publish(process.argv.slice(2))) process.exitCode = 75;
} catch (error) {
  console.error(`coordinator publication: ${error.message}`);
  process.exitCode = 1;
}
