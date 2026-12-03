import { execFileSync } from 'node:child_process';
import { issueRecords } from './issue-report.mjs';

const pageSize = 100;
const maxBodyCharacters = 65_536;
// The extra code point lets the parser recognize a truncated last line. For
// comments it distinguishes a complete duplicate notice from a longer message.
const bodyPrefix = `(.body // "")[:${maxBodyCharacters + 1}]`;
const issueProjection = `map({number, state, body: ${bodyPrefix}, isPullRequest: has("pull_request")})`;
const commentProjection = `map(${bodyPrefix} | if length > ${maxBodyCharacters} then null else . end)`;
// A JSON-escaped supplementary character can occupy 12 bytes. Reserve space
// for 100 full bodies plus the few fields selected for each record.
const maxPageBytes = pageSize * (12 * maxBodyCharacters + 1024);

function github(...args) {
  return execFileSync('gh', ['api', ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: maxPageBytes, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function* list(endpoint, projection) {
  const separator = endpoint.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const items = JSON.parse(github(`${endpoint}${separator}per_page=${pageSize}&page=${page}`, '--jq', projection));
    yield* items;
    if (items.length < pageSize) return;
  }
}

function boundedBody(body) {
  if (body.length <= maxBodyCharacters) return body;
  let end = 0;
  let count = 0;
  for (const character of body) {
    if (count === maxBodyCharacters) break;
    end += character.length;
    count++;
  }
  if (end === body.length) return body;
  const prefix = body.slice(0, end);
  if (body[end] === '\n' || body[end] === '\r') return prefix;
  // A partial final line could turn a quoted or malformed marker into a valid one.
  return prefix.slice(0, Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1);
}

function repositoryPaths(repo) {
  let files;
  let complete = false;
  return {
    has(path) {
      if (!files) {
        try {
          const { tree, truncated } = JSON.parse(github(`repos/${repo}/git/trees/HEAD`));
          files = new Set(tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path));
          complete = truncated === false;
        } catch {
          // Issues access can be granted without permission to read repository contents.
          files = new Set();
        }
        if (!complete) console.warn(`Incomplete or unavailable root tree for ${repo}. Continuing with available citation evidence.`);
      }
      if (files.has(path)) return true;
      return complete ? false : undefined;
    },
  };
}

function scan(repo, comment) {
  const endpoint = `repos/${repo}/issues`;
  const issues = list(`${endpoint}?state=open&sort=created&direction=asc`, issueProjection);
  const trackedPaths = repositoryPaths(repo);
  // Retain only match records across pages. Sorting these preserves output and
  // comment order even when a later page contains an earlier issue number.
  const reports = new Map();
  for (const { number, body, state, isPullRequest } of issues) {
    if (state !== 'open' || isPullRequest || reports.has(number)) continue;
    const locations = new Map();
    for (const { file, symbol } of issueRecords(boundedBody(body ?? ''), trackedPaths)) {
      const key = `${file}:${symbol.toLowerCase()}`;
      if (!locations.has(key)) locations.set(key, `${file}:${symbol}`);
    }
    // Parsed filenames and symbols can be substrings backed by the full body.
    reports.set(number, locations.size ? structuredClone(locations) : locations);
  }
  const issuesByLocation = new Map();
  for (const [number, locations] of [...reports].sort(([a], [b]) => a - b)) {
    const matches = new Map();
    for (const [key, location] of locations) {
      const earlierIssues = issuesByLocation.get(key) ?? [];
      for (const earlier of earlierIssues) {
        const sharedLocations = matches.get(earlier) ?? [];
        sharedLocations.push(location);
        matches.set(earlier, sharedLocations);
      }
      earlierIssues.push(number);
      issuesByLocation.set(key, earlierIssues);
    }

    const messages = [];
    for (const [earlier, sharedLocations] of [...matches].sort(([a], [b]) => a - b)) {
      const message = `possible duplicate of #${earlier}`;
      console.log(`#${number} ${message} (${sharedLocations.join(', ')})`);
      messages.push(message);
    }

    if (!comment || messages.length === 0) continue;
    const comments = `${endpoint}/${number}/comments`;
    const missing = new Set(messages);
    for (const body of list(comments, commentProjection)) {
      missing.delete(body?.trim());
      if (!missing.size) break;
    }
    for (const message of missing) github(comments, '--method', 'POST', '-f', `body=${message}`);
  }
}

const [repo, ...options] = process.argv.slice(2);
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || options.length > 1 || (options.length && options[0] !== '--comment')) {
  console.error('Usage: node bin/issue-duplicates.mjs owner/repo [--comment]');
  process.exitCode = 2;
} else {
  try {
    scan(repo, options[0] === '--comment');
  } catch (error) {
    console.error(`Issue duplicate scan failed: ${error.stderr?.trim() || error.message}`);
    process.exitCode = 1;
  }
}
