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
const lineRange = String.raw`(\d+)(?:[\t ]*[-–—][\t ]*L?(\d+))?`;
const inlineLine = new RegExp(String.raw`(?::|#L)[\t ]*${lineRange}$`);
const followingLine = new RegExp(String.raw`^[\t ]+(?:near[\t ]+)?lines?[\t ]+${lineRange}(?=$|[\s),.;:])`, 'i');

function locationFile(file) {
  // Ignore topic fingerprints such as coordinator:loop:durability.
  if (!/[./]/.test(file) || !/^(?:[\w.-]+\/)*[\w.-]+$/.test(file)) return null;
  return file.replace(/^(?:\.\/)+/, '');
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

function parseCitations(markdown, section) {
  const spans = codeSpans(markdown);
  const citations = [];
  for (const span of spans) {
    const inline = inlineLine.exec(span.value);
    const reference = inline ? span.value.slice(0, inline.index) : span.value;
    const [path, symbol = null, ...extra] = reference.split(':');
    const file = locationFile(path);
    if (!file || extra.length || (symbol !== null && !symbolName.test(symbol))) continue;

    const following = followingLine.exec(markdown.slice(span.end));
    if (following) span.end += following[0].length;
    const range = inline ?? following;
    const line = range ? range.slice(1).filter(Boolean).join('-') : null;
    span.citation = { file, symbol, line };
    citations.push(span.citation);
  }

  if (section === 'body') {
    // Grouped reports can give each finding its own bold label and parenthesized file citation.
    const labelBeforeFile = /^[\t ]*(?:(?:[-+*]|\d+[.)])[\t ]+)?\*\*`?([^\s`]+)`?[\t ]+[^\r\n(]*\($/;
    for (const { start, end, citation } of spans) {
      if (!citation?.line || citation.symbol || markdown[end] !== ')') continue;
      const lineStart = markdown.lastIndexOf('\n', start - 1) + 1;
      const label = labelBeforeFile.exec(markdown.slice(lineStart, start));
      if (label && symbolName.test(label[1])) citations.push({ ...citation, symbol: label[1] });
    }
    return citations;
  }

  // In Where, a neighboring code span can supply the symbol for a file citation.
  const adjacentReferences = /^(?:[\t ]+|[\t ]*[,:(@–—][\t ]*|[\t ]+(?:in|at)[\t ]+)$/i;
  for (let i = 1; i < spans.length; i += 1) {
    const before = spans[i - 1];
    const after = spans[i];
    if (!adjacentReferences.test(markdown.slice(before.end, after.start))) continue;

    const symbolThenFile = symbolName.test(before.value) && after.citation?.symbol === null;
    const fileThenSymbol = before.citation?.symbol === null && symbolName.test(after.value);
    if (symbolThenFile === fileThenSymbol) continue;

    const [fileSpan, symbolSpan] = symbolThenFile ? [after, before] : [before, after];
    citations.push({ ...fileSpan.citation, symbol: symbolSpan.value });
  }
  return citations;
}

function summaryCommand(summary, span, pairs, fingerprints, whereFiles) {
  if (!span) return null;
  const prefix = summary.slice(0, span.start).trim();
  if (prefix && !/^running$/i.test(prefix)) return null;

  const command = /^(?:(?:bash|sh)[\t ]+)?([^\s]+)[\t ]+([^\s]+)/.exec(span.value);
  if (!command || !symbolName.test(command[2])) return null;
  const file = locationFile(command[1]);
  if (!file || (fingerprints.size && !fingerprints.has(file))) return null;
  const symbol = command[2];
  const normalized = symbol.toLowerCase();
  if (pairs.some((pair) => pair.file === file && pair.symbol.toLowerCase() === normalized)) return { file, symbol };
  if (whereFiles.size && !whereFiles.has(file)) return null;

  const paragraph = summary.slice(span.end).split(/\r?\n[\t ]*\r?\n/, 1)[0];
  const directFailure = /^[\t ]+(?:(?:intermittently|sometimes|unexpectedly)[\t ]+)?(?:fails?|crash(?:es)?|hangs?|times? out)\b/i;
  if (directFailure.test(paragraph)) return { file, symbol };

  // A legacy fingerprint like new-marker names a part of the command. Tie the
  // reported consequence to that part before treating the command as an alias.
  const names = fingerprints.get(file);
  if (!names) return null;
  const sentences = paragraph.replace(/`+[^`\r\n]+`+/g, ' ').toLowerCase().split(/[.!?](?:\s+|$)/);
  const openingWords = new Set(sentences[0].match(/[\w$]+/g));
  for (const sentence of sentences) {
    const loss = /\b(?:so|as a result),?\s+([\w -]+?)\s+(?:is|are|gets?)\s+(?:skipped|lost|dropped)\b/.exec(sentence);
    if (!loss || /\b(?:no|none|nothing|neither|not|never|zero)\b/.test(loss[1])) continue;
    const causeWords = sentence.slice(0, loss.index).match(/[\w$]+/g) ?? [];
    if (causeWords.some((word) => openingWords.has(word) && names.has(`${normalized}-${word}`))) return { file, symbol };
  }
  return null;
}

function locations(body) {
  const locationsByKey = new Map();
  const add = (file, symbol) => {
    if (!file) return;
    const key = `${file}:${symbol.toLowerCase()}`;
    if (!locationsByKey.has(key)) locationsByKey.set(key, `${file}:${symbol}`);
  };

  const fingerprintSymbols = new Map();
  const fingerprints = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s]+):([^:\s]+):\S+?[\t ]*-->[\t ]*\r?$/gm;
  for (const [, path, symbolList] of body.matchAll(fingerprints)) {
    const file = locationFile(path);
    if (!file) continue;
    const symbols = symbolList.split('+');
    const names = fingerprintSymbols.get(file) ?? new Set();
    for (const symbol of symbols.includes('') ? [symbolList] : symbols) {
      add(file, symbol);
      names.add(symbol.toLowerCase());
    }
    fingerprintSymbols.set(file, names);
  }
  const hasFingerprint = fingerprintSymbols.size > 0;

  const sections = body.split(/^ {0,3}#{1,6}[\t ]+/m).slice(1);
  const summary = reportSection(sections, 'Summary');
  const where = reportSection(sections, 'Where');
  const leading = codeSpans(summary)[0];
  const whereCitations = parseCitations(where, 'where');
  const whereFiles = new Set(whereCitations.map(({ file }) => file));
  const pairs = whereCitations.filter(({ symbol }) => symbol !== null);
  const command = summaryCommand(summary, leading, pairs, fingerprintSymbols, whereFiles);
  if (command) add(command.file, command.symbol);

  if (!hasFingerprint) {
    for (const { file, symbol } of parseCitations(body, 'body')) {
      if (symbol !== null) add(file, symbol);
    }
  }

  for (const { file, symbol, line } of pairs) {
    if (!hasFingerprint || line !== null) add(file, symbol);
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
