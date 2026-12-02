import { link, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CHAT_ROOT } from './config.mjs';
import { ciBlocker } from './pr-ci.mjs';
import { readLandingHold } from './pr-holds.mjs';

const stateDir = path.join(CHAT_ROOT, 'state');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;

async function currentPrNotice(key, { owner, readyFor }) {
  if (key === 'queue' || key === 'backoff') return true;
  // An older pending notice is rebound to its owner on the next tick.
  if (!owner) return false;
  const number = key.split(':', 1)[0];
  try {
    const url = new URL(boardUrl);
    url.searchParams.set('publication', number);
    const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok) return false;
    const { pr } = await response.json();
    if (!pr || String(pr.number) !== number || pr.owner !== owner || pr.draft) return false;
    if (!readyFor) return true;
    const { head, baseRef } = readyFor;
    if (!head || !baseRef || pr.sha !== head || pr.baseRef !== baseRef) return false;
    // GitHub already verified CI for this head. A known rerun supersedes it.
    if (ciBlocker(pr.checks, { blockUnknown: false })) return false;
    return !await readLandingHold(path.join(stateDir, 'pr-holds.json'), pr);
  } catch { /* retry when the current assignment and publication conditions can be verified */ }
  return false;
}

// chat.sh holds the publication gate through this check and the final link.
async function publish([key, id, prepared, destination]) {
  const state = JSON.parse(await readFile(path.join(stateDir, 'coordinator-tick.json'), 'utf8'));
  const delivery = state.deliveries?.[key];
  if (!delivery || delivery.id !== id) return false;
  const record = await readFile(prepared, 'utf8');
  if (!record.startsWith(`from: ${delivery.slug}\nkind: ${delivery.kind}\n`) || !record.endsWith(`\n\n${delivery.text}\n`)) return false;
  if (!await currentPrNotice(key, delivery)) return false;
  await link(prepared, destination);
  return true;
}

try {
  if (!await publish(process.argv.slice(2))) process.exitCode = 75;
} catch (error) {
  console.error(`coordinator publication: ${error.message}`);
  process.exitCode = 1;
}
