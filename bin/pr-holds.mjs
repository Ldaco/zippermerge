import { readFile } from 'node:fs/promises';

export async function readLandingHold(file, pr) {
  let rules;
  try {
    rules = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw new Error(`cannot read pr-holds.json: ${error.message}`);
  }
  return holdFor(pr, rules);
}

// Rules from state/pr-holds.json. Explicit PR holds take priority over
// exceptions to the owner rule, which only applies to non-main targets.
export function holdFor(pr, rules) {
  const number = String(pr.number);
  const byNumber = rules?.byNumber || {};
  if (Object.hasOwn(byNumber, number) && byNumber[number]) return `hold: ${byNumber[number]}`;
  if (Array.isArray(rules?.notHeld) && rules.notHeld.some((n) => String(n) === number)) return '';

  const byOwner = rules?.byOwnerNonMainBase || {};
  if (pr.owner && pr.baseRef && pr.baseRef !== 'main' && Object.hasOwn(byOwner, pr.owner) && byOwner[pr.owner]) {
    return `hold: ${byOwner[pr.owner]}`;
  }
  return '';
}
