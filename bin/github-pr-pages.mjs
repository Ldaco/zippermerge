import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { isMissingStateFile } from './board-state.mjs';

export const PR_RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;
export const PR_RATE_LIMIT_HEADER = 'X-Zippermerge-Rate-Limit-Until';
export const PR_INVENTORY_MAX_AGE_MS = 5 * 60000;

export function freshPrInventory(observedAt, now = Date.now()) {
  return Number.isSafeInteger(observedAt) && observedAt > 0 && now >= observedAt && now - observedAt < PR_INVENTORY_MAX_AGE_MS;
}
const RATE_LIMIT_RE = /\b(?:primary|secondary|api) rate[ -]limit\b|\brate[ -]limit(?:ed|ing| exceeded| reached)\b|\babuse detection\b/i;

export function githubAuthenticationFailure(status, message) {
  if (status === 401 || /\bHTTP 401\b/i.test(message)) return 'HTTP 401';
  if (/\bbad credentials\b|\bgh auth login\b/i.test(message)) return 'GitHub login required';
  return null;
}

export function parsePrRateLimitDeadline(header) {
  if (!/^\d+$/.test(header ?? '')) return null;
  const deadline = Number(header);
  return Number.isSafeInteger(deadline) ? deadline : null;
}

export function coordinatorRateLimit(state) {
  if (state && typeof state === 'object' && !Array.isArray(state)) {
    if (!Object.hasOwn(state, 'rateLimitUntil')) return 0;
    if (Number.isSafeInteger(state.rateLimitUntil) && state.rateLimitUntil >= 0) return state.rateLimitUntil;
  }
  throw new Error('invalid coordinator rate-limit state');
}

export function readCoordinatorRateLimit(stateFile) {
  try { return coordinatorRateLimit(JSON.parse(readFileSync(stateFile, 'utf8'))); }
  catch (error) {
    if (isMissingStateFile(stateFile, error)) return 0;
    throw error;
  }
}

export async function readDashboardPrRateLimit(boardUrl, signal = AbortSignal.timeout(5000)) {
  try {
    const response = await fetch(boardUrl, { method: 'HEAD', signal, redirect: 'error' });
    if (response.ok) return parsePrRateLimitDeadline(response.headers.get(PR_RATE_LIMIT_HEADER));
  } catch { /* no current rate-limit status */ }
  return null;
}

export function splitResponse(stdout) {
  const status = /^HTTP\/\S+ (\d{3})[^\r\n]*\r?\n/.exec(stdout);
  const boundary = status && /\r?\n\r?\n/.exec(stdout);
  const headers = new Map();
  if (!boundary) return { status: 0, headers, body: stdout };
  for (const line of stdout.slice(status[0].length, boundary.index).split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      const key = line.slice(0, colon).toLowerCase();
      const value = line.slice(colon + 1).trim();
      headers.set(key, key === 'link' && headers.has(key) ? headers.get(key) + ', ' + value : value);
    }
  }
  return { status: Number(status[1]), headers, body: stdout.slice(boundary.index + boundary[0].length) };
}

function retryDeadline(headers, now) {
  const retryAfter = headers.get('retry-after') || '';
  const retry = /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  return Number.isSafeInteger(retry) ? retry : null;
}

function rateLimitDeadline(headers, now, retry) {
  const reset = headers.get('x-ratelimit-remaining') === '0' ? Number(headers.get('x-ratelimit-reset')) * 1000 : 0;
  return Math.max(now + PR_RATE_LIMIT_BACKOFF_MS, retry ?? 0, Number.isSafeInteger(reset) ? reset : 0);
}

// Inspect only error metadata. A successful GraphQL response may contain
// arbitrary review or PR text mentioning permissions or rate limits.
function classifyPrFailure(status, headers, errors, message) {
  const types = errors.map((error) => error?.type || error?.extensions?.code);
  const authFailure = githubAuthenticationFailure(status, message);
  const forbidden = status === 403 || /\bHTTP 403\b/i.test(message)
    || types.includes('FORBIDDEN') || types.includes('INSUFFICIENT_SCOPES');
  const now = Date.now();
  const retry = retryDeadline(headers, now);
  const limited = !authFailure && (status === 429 || /\bHTTP 429\b/i.test(message)
    || types.includes('RATE_LIMITED') || RATE_LIMIT_RE.test(message)
    || (forbidden && (headers.get('x-ratelimit-remaining') === '0' || retry !== null)));
  return { authFailure, permissionDenied: forbidden && !authFailure && !limited, rateLimitUntil: limited ? rateLimitDeadline(headers, now, retry) : 0 };
}

// gh --include prints response headers even when the request fails or uses --jq.
export function requestPrApi(args, opts = {}) {
  return new Promise((resolve) => {
    execFile('gh', [...args, '--include'], { timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      const { status, headers, body } = splitResponse(stripVTControlCharacters(String(stdout || '')));
      let envelope;
      if (err || status >= 400 || (args[1] === 'graphql' && body.includes('"errors"'))) {
        try { envelope = JSON.parse(body); } catch { /* gh can return a non-JSON diagnostic. */ }
      }
      const errors = Array.isArray(envelope?.errors) ? envelope.errors : [];
      if (!err && status < 400 && !errors.length) {
        return resolve({ ok: true, out: body, err: '', status, rateLimitUntil: 0 });
      }
      const diagnostic = stripVTControlCharacters(String(stderr || err?.message || ''));
      const detail = [envelope?.message, ...errors.map((error) => error?.message)].filter(Boolean).join('; ');
      const message = detail || diagnostic || `HTTP ${status}`;
      resolve({ ok: false, out: body, err: message, status, ...classifyPrFailure(status, headers, errors, `${detail} ${diagnostic}`) });
    });
  });
}

export async function queryRepository(repo, query, cursor, fields = [], request = requestPrApi) {
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, ...fields];
  if (cursor) args.push('-f', `endCursor=${cursor}`);
  const { ok, out, err, status, authFailure, permissionDenied } = await request(args);
  if (!ok) throw Object.assign(new Error(err.trim()), { status, authFailure, permissionDenied });
  const { data, errors } = JSON.parse(out);
  if (errors?.length || !data?.repository) throw new Error(errors?.[0]?.message || 'missing GitHub repository data');
  return data.repository;
}

export async function* connectionPages(firstPage, nextPage) {
  const cursors = new Set();
  let page = firstPage;
  while (true) {
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== 'boolean' || page.nodes.some((node) => !node)) {
      throw new Error('incomplete GitHub connection page');
    }
    yield page.nodes;
    if (!page.pageInfo.hasNextPage) return;
    const cursor = page.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('invalid GitHub connection cursor');
    cursors.add(cursor);
    page = await nextPage(cursor);
  }
}

// Use creation order so activity on a PR cannot move it across the cursor.
export async function* openPullRequestPages(repo, fields, request) {
  const query = `
    query ($owner: String!, $name: String!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        pullRequests(states: OPEN, first: 60, after: $endCursor, orderBy: {field: CREATED_AT, direction: ASC}) {
          pageInfo { hasNextPage endCursor }
          nodes { number ${fields} }
        }
      }
    }
  `;
  const fetchPage = async (cursor) => (await queryRepository(repo, query, cursor, [], request)).pullRequests;
  const seen = new Set();
  for await (const nodes of connectionPages(await fetchPage(null), fetchPage)) {
    for (const p of nodes) {
      if (!Number.isSafeInteger(p.number) || seen.has(p.number)) throw new Error('invalid open PR list from GitHub');
      seen.add(p.number);
    }
    yield nodes;
  }
}
