import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

function denialDirectory(repo) {
  const stateRoot = process.env.ZM_ISSUE_DUPLICATES_STATE_DIR || join(
    process.env.XDG_STATE_HOME || process.env.LOCALAPPDATA || join(homedir(), '.local', 'state'),
    'zippermerge', 'issue-duplicates',
  );
  const host = process.env.GH_HOST || 'github.com';
  return join(stateRoot, encodeURIComponent(`${host}/${repo}`.toLowerCase()));
}

function failureMessage(error) {
  return error.stderr?.trim() || error.message;
}

function deniedPost(error) {
  const response = String(error.stdout ?? '');
  const [headers, ...body] = response.split(/\r?\n\r?\n/);
  const message = [failureMessage(error), ...body].join('\n');
  const status = /^HTTP\/\S+ (\d{3})\b/.exec(headers)?.[1] ?? /\bHTTP (\d{3})\b/.exec(message)?.[1];
  // GitHub also returns 403 for rate limits. An explicit retry signal takes
  // precedence over the status when deciding whether to remember this pair.
  if (/^(?:retry-after:|x-ratelimit-remaining:\s*0\s*$)/im.test(headers) ||
      /rate[ -]?limit|abuse detection|temporarily blocked/i.test(message)) return false;
  return status === '403' || status === '410' || status === '423' ||
    (status === '422' && /\blocked\b/i.test(message));
}

function postMissingComments(endpoint, number, missing, directory) {
  const comments = `${endpoint}/${number}/comments`;
  try {
    for (const body of list(comments, commentProjection)) {
      missing.delete(body?.trim());
      if (!missing.size) return;
    }
  } catch (error) {
    console.error(`Could not read comments on #${number}: ${failureMessage(error)}`);
    process.exitCode = 1;
    return;
  }

  for (const [message, earlier] of missing) {
    const marker = join(directory, `${number}-${earlier}.denied`);
    if (existsSync(marker)) {
      console.error(`Skipping comment on #${number} for #${earlier} after a previous denial. Remove ${marker} to retry.`);
      process.exitCode = 1;
      continue;
    }
    try {
      github(comments, '--method', 'POST', '-f', `body=${message}`, '--include');
    } catch (error) {
      console.error(`Could not comment on #${number} for #${earlier}: ${failureMessage(error)}`);
      process.exitCode = 1;
      if (deniedPost(error)) {
        try {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          // One empty file per pair avoids lost updates between scanner runs.
          writeFileSync(marker, '', { flag: 'a', mode: 0o600 });
          console.error(`Recorded denied pair. Remove ${marker} to retry.`);
        } catch (stateError) {
          console.error(`Could not record the denial for #${number} and #${earlier}: ${stateError.message}`);
        }
      }
    }
  }
}

function scan(repo, comment) {
  const endpoint = `repos/${repo}/issues`;
  // Closing or reopening an issue does not change its position in this list.
  // Apply the open-state filter after fetching each creation-ordered page.
  const issues = list(`${endpoint}?state=all&sort=created&direction=asc`, issueProjection);
  const trackedPaths = repositoryPaths(repo);
  const directory = comment && denialDirectory(repo);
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

    const messages = new Map();
    for (const [earlier, sharedLocations] of [...matches].sort(([a], [b]) => a - b)) {
      const message = `possible duplicate of #${earlier}`;
      console.log(`#${number} ${message} (${sharedLocations.join(', ')})`);
      messages.set(message, earlier);
    }

    if (comment && messages.size) postMissingComments(endpoint, number, messages, directory);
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
    console.error(`Issue duplicate scan failed: ${failureMessage(error)}`);
    process.exitCode = 1;
  }
}
