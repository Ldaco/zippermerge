import { execFileSync } from 'node:child_process';
import { issueRecords } from './issue-report.mjs';

function github(...args) {
  return execFileSync('gh', ['api', ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function list(endpoint) {
  return JSON.parse(github(endpoint, '--paginate', '--slurp')).flat();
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
  const issues = list(`${endpoint}?state=open&sort=created&direction=asc&per_page=100`);
  const trackedPaths = repositoryPaths(repo);
  const issuesByLocation = new Map();
  const seen = new Set();

  for (const issue of issues.sort((a, b) => a.number - b.number)) {
    const { number, body, state } = issue;
    if (state !== 'open' || 'pull_request' in issue || seen.has(number)) continue;
    seen.add(number);
    const matches = new Map();
    const seenLocations = new Set();
    for (const { file, symbol } of issueRecords(body ?? '', trackedPaths)) {
      const key = `${file}:${symbol.toLowerCase()}`;
      if (seenLocations.has(key)) continue;
      seenLocations.add(key);
      const location = `${file}:${symbol}`;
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
    const posted = new Set(list(`${comments}?per_page=100`).map(({ body }) => body?.trim()));
    for (const message of messages) {
      if (!posted.has(message)) {
        github(comments, '--method', 'POST', '-f', `body=${message}`);
      }
    }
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
