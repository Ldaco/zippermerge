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

function isLocationFile(file) {
  // Ignore topic fingerprints such as coordinator:loop:durability.
  return /[./]/.test(file) && /^(?:[\w.-]+\/)*[\w.-]+$/.test(file);
}

function locations(body) {
  const keys = new Set();
  const add = (file, symbol) => {
    if (isLocationFile(file)) keys.add(`${file}:${symbol}`);
  };

  const fingerprints = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s]+):([^:\s]+):\S+?[\t ]*-->[\t ]*\r?$/gm;
  for (const [, file, symbolList] of body.matchAll(fingerprints)) {
    const symbols = symbolList.split('+');
    for (const symbol of symbols.includes('') ? [symbolList] : symbols) add(file, symbol);
  }
  if (keys.size) return keys;

  const inlineLocations = /`([\w./-]+):([A-Za-z_$][\w$.]*)`/g;
  for (const [, file, symbol] of body.matchAll(inlineLocations)) add(file, symbol);

  // Grouped reports can give each finding its own bold label and line citation.
  const labeledLocations = /^[\t ]*(?:(?:[-+*]|\d+[.)])[\t ]+)?\*\*`?([A-Za-z_$][\w$.]*)`?[\t ]+[^\r\n(]*\(`([\w./-]+)`[\t ]+(?:near[\t ]+)?line[\t ]+\d+\)/gm;
  for (const [, symbol, file] of body.matchAll(labeledLocations)) add(file, symbol);

  // Older reports can identify the symbol in Summary and cite its file in Where.
  const sections = body.split(/^#{1,6}[\t ]+/m);
  const summary = sections.find((section) => /^Summary[\t ]*\r?\n/.test(section));
  const where = sections.find((section) => /^Where[\t ]*\r?\n/.test(section));
  const symbol = /^Summary\s+`([A-Za-z_$][\w$.]*)`/.exec(summary ?? '')?.[1];
  if (symbol && where) {
    const files = new Set();
    for (const [, file] of where.matchAll(/`([\w./-]+):\d+`/g)) {
      if (isLocationFile(file)) files.add(file);
    }
    if (files.size === 1) add(files.values().next().value, symbol);
  }
  return keys;
}

function scan(repo, comment) {
  const endpoint = `repos/${repo}/issues`;
  const issues = list(`${endpoint}?state=open&sort=created&direction=asc&per_page=100`);
  const issuesByLocation = new Map();
  const seen = new Set();

  for (const issue of issues.sort((a, b) => a.number - b.number)) {
    const { number, body, state } = issue;
    if (state !== 'open' || 'pull_request' in issue || seen.has(number)) continue;
    seen.add(number);
    const matches = new Map();
    for (const key of locations(body ?? '')) {
      const earlierIssues = issuesByLocation.get(key) ?? [];
      for (const earlier of earlierIssues) {
        const sharedLocations = matches.get(earlier) ?? [];
        sharedLocations.push(key);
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
