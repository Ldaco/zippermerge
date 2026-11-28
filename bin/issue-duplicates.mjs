import { execFileSync } from 'node:child_process';

function github(...args) {
  return execFileSync('gh', ['api', ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function list(endpoint) {
  return JSON.parse(github(endpoint, '--paginate', '--slurp')).flat();
}

function location(body) {
  const match = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s]+):([^:\s]+):\S+?[\t ]*-->[\t ]*\r?$/m.exec(body ?? '');
  if (!match) return null;
  const [, file, symbol] = match;
  // Ignore topic fingerprints such as coordinator:loop:durability.
  if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(file) || !/[./]/.test(file)) return null;
  return `${file}:${symbol}`;
}

function scan(repo, comment) {
  const endpoint = `repos/${repo}/issues`;
  const issues = list(`${endpoint}?state=open&sort=created&direction=asc&per_page=100`);
  const firstByLocation = new Map();
  const seen = new Set();

  for (const issue of issues.sort((a, b) => a.number - b.number)) {
    const { number, body, state } = issue;
    if (state !== 'open' || 'pull_request' in issue || seen.has(number)) continue;
    seen.add(number);
    const key = location(body);
    if (!key) continue;

    const first = firstByLocation.get(key);
    if (first === undefined) {
      firstByLocation.set(key, number);
      continue;
    }

    const message = `possible duplicate of #${first}`;
    console.log(`#${number} ${message} (${key})`);
    if (comment) {
      const comments = `${endpoint}/${number}/comments`;
      if (!list(`${comments}?per_page=100`).some(({ body }) => body?.trim() === message)) {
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
