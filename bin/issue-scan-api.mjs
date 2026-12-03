import { execFileSync } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { splitResponse } from './github-pr-pages.mjs';

const pageSize = 100;
export const maxBodyCharacters = 65_536;
const bodyPrefix = `(.body // "")[:${maxBodyCharacters + 1}]`;
const issueProjection = `map({number, state, body: ${bodyPrefix}, isPullRequest: has("pull_request")})`;
// Reserve room for 100 bodies of JSON-escaped supplementary characters, plus headers and fields.
const maxPageBytes = pageSize * (12 * maxBodyCharacters + 1024);
let retryAt = 0;

function retryDeadline(headers, status, errorText) {
  const retry = headers.get('retry-after');
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  if (retry === undefined && !exhausted && status !== 429 &&
      !/rate[ _-]?limit|abuse detection|temporarily blocked/i.test(errorText)) return null;
  const now = Date.now();
  const retryTime = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  const reset = headers.get('x-ratelimit-reset');
  const resetTime = exhausted && /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
  const times = [retryTime, resetTime].filter((t) => Number.isFinite(new Date(t).getTime()));
  return times.length ? Math.max(...times) : now + 60_000;
}

function deferred() {
  return Object.assign(new Error(`GitHub requests deferred. Retry after ${new Date(retryAt).toISOString()}.`), { retryAt });
}

// Every read and write observes the same deadline, including optional tree reads.
export function github(endpoint, ...args) {
  if (Date.now() < retryAt) throw deferred();
  let stdout;
  let failure;
  try {
    stdout = execFileSync('gh', ['api', endpoint, ...args, '--include'], {
      encoding: 'utf8', timeout: 60_000, maxBuffer: maxPageBytes, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    stdout = String(error.stdout ?? '');
    failure = error.stderr?.trim() || error.message;
  }
  const { headers, status, body } = splitResponse(stripVTControlCharacters(stdout));
  const httpStatus = status || Number(/\bHTTP (\d{3})\b/.exec(failure)?.[1] ?? 0);
  let data;
  if (!failure && httpStatus < 400) {
    try {
      data = body.trim() ? JSON.parse(body) : null;
    } catch {
      failure = 'Invalid JSON in GitHub response';
    }
    if (endpoint === 'graphql' && data?.errors?.length) {
      failure = data.errors.map((e) => [e.type, e.message].filter(Boolean).join(' ')).join('; ');
    }
  }
  const errorText = (failure || httpStatus >= 400) ? `${failure || ''}\n${body}` : '';
  const deadline = retryDeadline(headers, httpStatus, errorText);
  if (deadline !== null && deadline > Date.now()) {
    retryAt = deadline;
    console.error(deferred().message);
  }
  if (errorText) {
    const error = new Error(failure || `GitHub HTTP ${httpStatus}`);
    error.retryAt = deadline;
    error.denied = deadline === null && ([403, 410, 423].includes(httpStatus) ||
      (httpStatus === 422 && /\blocked\b/i.test(errorText)));
    throw error;
  }
  return { headers, data };
}

function* pages(cursor, fetchPage) {
  const visited = new Set();
  do {
    if (visited.has(cursor)) throw new Error('Repeated GitHub pagination cursor');
    visited.add(cursor);
    const page = fetchPage(cursor);
    const { items, next } = page;
    if (!Array.isArray(items) || (next !== null && (typeof next !== 'string' || !next))) {
      throw new Error('Incomplete GitHub page');
    }
    yield page;
    cursor = next;
  } while (cursor !== null);
}

export function* openIssues(repo) {
  const first = `repos/${repo}/issues?state=open&sort=created&direction=asc&per_page=${pageSize}`;
  const listing = pages(first, (url) => {
    const { headers, data } = github(url, '--jq', issueProjection);
    const links = (headers.get('link') || '').matchAll(/<([^>]+)>([^<]*)/g);
    for (const [, target, parameters] of links) {
      if (/;\s*rel\s*=\s*"next"/i.test(parameters)) return { items: data, next: target };
    }
    return { items: data, next: null };
  });
  for (const { items } of listing) yield* items;
}

const commentQuery = `query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$name) { issue(number:$number) {
    state
    comments(first:100, after:$cursor) { pageInfo { hasNextPage endCursor } nodes { body } }
  } }
}`;
const commentProjection = `if (.errors | length) > 0 then {errors}
  else .data.repository.issue | .state as $state | .comments |
    if (.nodes | type) == "array" and all(.nodes[]; (.body | type) == "string") then
      {state: $state, pageInfo, bodies: [.nodes[] | ${bodyPrefix} | if length > ${maxBodyCharacters} then null else . end]}
    else null end end`;

// The REST comment list advertises offsets. Use the connection's stable cursor
// so deleting an earlier comment cannot move an existing notice past a reader.
export function commentPages(repo, number) {
  const [owner, name] = repo.split('/');
  const fields = ['-f', `query=${commentQuery}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
  return pages(null, (cursor) => {
    const after = cursor ? ['-f', `cursor=${cursor}`] : [];
    const { data } = github('graphql', ...fields, ...after, '--jq', commentProjection);
    if (typeof data?.pageInfo?.hasNextPage !== 'boolean' || (data.pageInfo.hasNextPage && !data.pageInfo.endCursor)) {
      throw new Error('Incomplete GitHub comment connection');
    }
    return { open: isOpen(data.state), items: data.bodies, next: data.pageInfo.hasNextPage ? data.pageInfo.endCursor : null };
  });
}

// REST uses lowercase state names and GraphQL uses uppercase.
function isOpen(state) {
  if (state === 'open' || state === 'OPEN') return true;
  if (state === 'closed' || state === 'CLOSED') return false;
  throw new Error('Missing or invalid GitHub issue state');
}

export function targetIsOpen(repo, number) {
  const { data } = github(`repos/${repo}/issues/${number}`, '--jq', '{state}');
  return isOpen(data?.state);
}
