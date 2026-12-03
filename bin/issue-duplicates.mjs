import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { issueRecords } from './issue-report.mjs';
import { commentPages, github, maxBodyCharacters, openIssues, targetIsOpen } from './issue-scan-api.mjs';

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
          const { tree, truncated } = github(`repos/${repo}/git/trees/HEAD`).data;
          files = new Set(tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path));
          complete = truncated === false;
        } catch (error) {
          // Issues access can be granted without permission to read repository contents.
          if (error.retryAt) process.exitCode = 1;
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

function postMissingComments(repo, number, missing, directory) {
  const comments = `repos/${repo}/issues/${number}/comments`;
  try {
    for (const { open, items } of commentPages(repo, number)) {
      if (!open) return;
      for (const body of items) {
        missing.delete(body?.trim());
        if (!missing.size) return;
      }
    }
  } catch (error) {
    console.error(`Could not read comments on #${number}: ${error.message}`);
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
    // A target can close between two notices, even after the last comment page.
    try {
      if (!targetIsOpen(repo, number)) return;
    } catch (error) {
      console.error(`Could not verify state of #${number}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    try {
      github(comments, '--method', 'POST', '-f', `body=${message}`);
    } catch (error) {
      console.error(`Could not comment on #${number} for #${earlier}: ${error.message}`);
      process.exitCode = 1;
      if (error.denied) {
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
  const trackedPaths = repositoryPaths(repo);
  const directory = comment && denialDirectory(repo);
  // Retain only match records across pages. Sorting these preserves output and
  // comment order even when a later page contains an earlier issue number.
  const reports = new Map();
  try {
    for (const { number, body, state, isPullRequest } of openIssues(repo)) {
      if (state !== 'open' || isPullRequest || reports.has(number)) continue;
      const locations = new Map();
      for (const { file, symbol } of issueRecords(boundedBody(body ?? ''), trackedPaths)) {
        const key = `${file}:${symbol.toLowerCase()}`;
        if (!locations.has(key)) locations.set(key, `${file}:${symbol}`);
      }
      // Parsed filenames and symbols can be substrings backed by the full body.
      reports.set(number, locations.size ? structuredClone(locations) : locations);
    }
  } catch (error) {
    console.error(`Issue scan incomplete: ${error.message}`);
    process.exitCode = 1;
    comment = false;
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

    if (comment && messages.size) postMissingComments(repo, number, messages, directory);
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
    console.error(`Issue duplicate scan failed: ${error.message}`);
    process.exitCode = 1;
  }
}
