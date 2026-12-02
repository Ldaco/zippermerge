import { link, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CHAT_ROOT } from './config.mjs';
import { readLandingHold } from './pr-holds.mjs';

const stateDir = path.join(CHAT_ROOT, 'state');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;

async function stillReady({ number, owner, head, baseRef }) {
  if (!head || !baseRef) return false;
  try {
    const response = await fetch(boardUrl, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok) return false;
    const { meta, prs } = await response.json();
    if (meta?.stale === true || !prs?.fetchedAt || !Array.isArray(prs.items)) return false;
    const inventoryError = Object.hasOwn(prs, 'inventoryError') ? prs.inventoryError : prs.error;
    if (inventoryError) return false;
    const pr = prs.items.find((item) => item && String(item.number) === number);
    if (!pr || pr.owner !== owner || pr.draft || pr.sha !== head || pr.baseRef !== baseRef) return false;
    return !await readLandingHold(path.join(stateDir, 'pr-holds.json'), pr);
  } catch { /* cannot confirm that the READY decision still applies */ }
  return false;
}

// chat.sh holds the publication gate through this check and the final link.
async function publish([key, id, prepared, destination]) {
  const state = JSON.parse(await readFile(path.join(stateDir, 'coordinator-tick.json'), 'utf8'));
  const delivery = state.deliveries?.[key];
  if (!delivery || delivery.id !== id) return false;
  const record = await readFile(prepared, 'utf8');
  if (!record.startsWith(`from: ${delivery.slug}\nkind: ${delivery.kind}\n`) || !record.endsWith(`\n\n${delivery.text}\n`)) return false;
  if (delivery.readyFor && !await stillReady(delivery.readyFor)) return false;
  await link(prepared, destination);
  return true;
}

try {
  if (!await publish(process.argv.slice(2))) process.exitCode = 75;
} catch (error) {
  console.error(`coordinator publication: ${error.message}`);
  process.exitCode = 1;
}
