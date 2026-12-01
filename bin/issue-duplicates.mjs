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

const symbolName = /^[A-Za-z_$][\w$.-]*$/;
const lineCitation = /(?::|#L)[\t ]*\d+(?:[\t ]*[-–—][\t ]*L?\d+)?$/;

function locationFile(file) {
  // Ignore topic fingerprints such as coordinator:loop:durability.
  if (!/[./]/.test(file) || !/^(?:[\w.-]+\/)*[\w.-]+$/.test(file)) return null;
  return file.replace(/^(?:\.\/)+/, '');
}

function citedFile(reference) {
  return locationFile(reference.replace(lineCitation, ''));
}

function codeSpans(markdown) {
  return Array.from(markdown.matchAll(/(?<!`)(`+)([^`\r\n]+)\1(?!`)/g), (match) => ({
    value: match[2].trim(),
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function reportSection(sections, name) {
  const heading = new RegExp(`^${name}(?:[\\t ]+#+)?[\\t ]*\\r?\\n`, 'i');
  return sections.find((section) => heading.test(section))?.replace(heading, '') ?? '';
}

function summaryCommand(summary, span) {
  if (!span) return null;
  const prefix = summary.slice(0, span.start).trim();
  const statesFailure = /^running$/i.test(prefix) &&
    /^[\t ]+(?:fails?|crashes?|hangs?)\b/i.test(summary.slice(span.end));
  if (prefix && !statesFailure) return null;

  const command = /^(?:(?:bash|sh)[\t ]+)?([^\s]+)[\t ]+([^\s]+)/.exec(span.value);
  if (!command || !symbolName.test(command[2])) return null;
  const file = locationFile(command[1]);
  return file ? { file, symbol: command[2] } : null;
}

function locations(body) {
  const locationsByKey = new Map();
  const add = (file, symbol) => {
    if (!file) return;
    const key = `${file}:${symbol.toLowerCase()}`;
    if (!locationsByKey.has(key)) locationsByKey.set(key, `${file}:${symbol}`);
  };

  const fingerprintFiles = new Set();
  const fingerprints = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s]+):([^:\s]+):\S+?[\t ]*-->[\t ]*\r?$/gm;
  for (const [, path, symbolList] of body.matchAll(fingerprints)) {
    const file = locationFile(path);
    if (!file) continue;
    fingerprintFiles.add(file);
    const symbols = symbolList.split('+');
    for (const symbol of symbols.includes('') ? [symbolList] : symbols) add(file, symbol);
  }
  const hasFingerprint = fingerprintFiles.size > 0;

  const sections = body.split(/^ {0,3}#{1,6}[\t ]+/m).slice(1);
  const summary = reportSection(sections, 'Summary');
  const where = reportSection(sections, 'Where');
  const leading = codeSpans(summary)[0];
  const whereSpans = codeSpans(where).map((span) => ({ ...span, file: citedFile(span.value) }));
  const whereFiles = new Set(whereSpans.map(({ file }) => file).filter(Boolean));

  const command = summaryCommand(summary, leading);
  if (command) {
    const { file, symbol } = command;
    const agreesWithFingerprint = !hasFingerprint || fingerprintFiles.has(file);
    const agreesWithWhere = whereFiles.size === 0 || whereFiles.has(file);
    if (agreesWithFingerprint && agreesWithWhere) add(file, symbol);
  }

  if (!hasFingerprint) {
    for (const { value } of codeSpans(body)) {
      const location = /^([^:\s]+):([^:\s]+)$/.exec(value);
      if (location && symbolName.test(location[2])) add(locationFile(location[1]), location[2]);
    }

    // Grouped reports can give each finding its own bold label and line citation.
    const labeledLocations = /^[\t ]*(?:(?:[-+*]|\d+[.)])[\t ]+)?\*\*`?([^\s`]+)`?[\t ]+[^\r\n(]*\(`([^`\r\n]+)`([\t ]+(?:near[\t ]+)?lines?[\t ]+\d+(?:[-–—]\d+)?)?\)/gm;
    for (const [, symbol, reference, lineNote] of body.matchAll(labeledLocations)) {
      if (symbolName.test(symbol) && (lineNote || lineCitation.test(reference))) add(citedFile(reference), symbol);
    }
  }

  // Neighboring code spans in Where give an explicit pair in either order.
  const adjacentReferences = /^(?:[\t ]+|[\t ]*[,:(@–—][\t ]*|[\t ]+(?:in|at)[\t ]+)$/i;
  for (let i = 1; i < whereSpans.length; i += 1) {
    const before = whereSpans[i - 1];
    const after = whereSpans[i];
    if (!adjacentReferences.test(where.slice(before.end, after.start))) continue;

    const symbolThenFile = symbolName.test(before.value) && Boolean(after.file);
    const fileThenSymbol = Boolean(before.file) && symbolName.test(after.value);
    if (symbolThenFile === fileThenSymbol) continue;

    const [fileSpan, symbolSpan] = symbolThenFile ? [after, before] : [before, after];
    if (!hasFingerprint || lineCitation.test(fileSpan.value)) add(fileSpan.file, symbolSpan.value);
  }

  // Infer the link across sections only when neither section names an explicit pair.
  if (locationsByKey.size === 0 && whereFiles.size === 1 && leading &&
      symbolName.test(leading.value) && !summary.slice(0, leading.start).trim()) {
    const [file] = whereFiles;
    if (file !== leading.value) add(file, leading.value);
  }
  return locationsByKey;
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
    for (const [key, location] of locations(body ?? '')) {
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
