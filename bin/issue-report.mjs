import { reportTokens } from './issue-report-tokens.mjs';

const identifier = /^[A-Za-z_$][\w$.-]*$/;
const pathName = /^(?:[\w.-]+\/)*[\w.-]+$/;
const range = String.raw`(\d+)(?::\d+)?(?:[ \t]*[-–—][ \t]*L?(\d+)(?::\d+)?)?`;
const inlineReference = new RegExp(String.raw`^([^:#\s]+)(?::([A-Za-z_$][\w$.-]*))?(?:(?::|#L)[ \t]*${range})?$`);
const lineNote = new RegExp(String.raw`^[ \t]+(?:near[ \t]+)?lines?[ \t]+${range}(?=$|[\s),.;:])`, 'i');

function fileName(path) {
  if (!pathName.test(path)) return null;
  return path.replace(/^(?:\.\/)+/, '');
}

// Qualified paths identify themselves. For a bare root name the tree can
// establish presence, establish absence, or leave the question unanswered.
function fileEvidence(path, trackedPaths) {
  return /[./]/.test(path) || trackedPaths.has(path);
}

function record(file, symbol, line = null) {
  return { file, symbol, line };
}

// Resolve the optional symbol, line/range and column on each file atom before
// binding it. A column locates the same issue record as its line.
function citationTokens({ text, tokens }) {
  const result = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const match = token.kind === 'code' && inlineReference.exec(token.value);
    const file = match && fileName(match[1]);
    if (!file) {
      result.push(token);
      continue;
    }
    const note = lineNote.exec(text.slice(token.end));
    const [start, last] = match[3] ? match.slice(3) : note?.slice(1) ?? [];
    const line = last ? `${start}-${last}` : start ?? null;
    const end = token.end + (note?.[0].length ?? 0);
    while (i + 1 < tokens.length && tokens[i + 1].start < end) i++;
    result.push({ ...token, end, path: match[1], ref: record(file, match[2] ?? null, line) });
  }
  return result;
}

function fingerprintRecords(payload, trackedPaths) {
  const [path, symbols, detail] = payload.split(':');
  const file = path && fileName(path);
  if (!file || !symbols || !detail || fileEvidence(path, trackedPaths) !== true) return [];
  const names = symbols.split('+');
  // Explicit components are opaque names (including CSS selectors and custom properties).
  return names.includes('') ? [] : names.map((name) => record(file, name));
}

function symbolToken(token, trackedPaths, namedByPreposition = false) {
  if (token?.kind !== 'code' || !identifier.test(token.value)) return false;
  if (!token.ref) return true;
  if (token.ref.line !== null) return false;
  const tracked = trackedPaths.has(token.ref.file);
  // In "notify at file", the preposition explicitly identifies a plain symbol.
  // A dotted name could itself be a file and needs independent evidence.
  return tracked === false || (tracked === undefined && namedByPreposition && !token.value.includes('.'));
}

function paragraphRecords(block, tokens, trackedPaths, unverifiedFiles) {
  const bound = new Map();
  const consumed = new Set();
  const isSymbol = (token, namedByPreposition) => !consumed.has(token) && symbolToken(token, trackedPaths, namedByPreposition);
  const isFile = (token) => token?.ref?.symbol === null && !consumed.has(token) && fileEvidence(token.path, trackedPaths) === true;
  const orient = (left, right) => {
    const fileFirst = isFile(left) && isSymbol(right);
    const fileLast = isFile(right) && isSymbol(left);
    if (fileFirst === fileLast) return null;
    return fileFirst ? [left, right] : [right, left];
  };
  const bind = (file, symbols) => {
    bound.set(file, symbols.map((s) => record(file.ref.file, s.value, file.ref.line)));
    consumed.add(file);
    for (const symbol of symbols) consumed.add(symbol);
  };

  if (block.section === 'where') {
    // symbol (in | at) file takes precedence over punctuation between clauses.
    for (let i = 1; i + 1 < tokens.length; i++) {
      if (tokens[i].kind === 'word' && /^(in|at)$/i.test(tokens[i].value) &&
          isFile(tokens[i + 1]) && isSymbol(tokens[i - 1], true)) bind(tokens[i + 1], [tokens[i - 1]]);
    }

    // file (symbol, ...) or symbol (file). Some historical reports start a
    // parenthesized description with one symbol followed by ordinary prose.
    for (let i = 1; i + 1 < tokens.length; i++) {
      if (tokens[i].kind !== 'punct' || tokens[i].value !== '(') continue;
      const pair = orient(tokens[i - 1], tokens[i + 1]);
      if (!pair) continue;
      const [file, symbol] = pair;
      if (file === tokens[i + 1]) {
        bind(file, [symbol]);
        continue;
      }
      const symbols = [symbol];
      let j = i + 2;
      while (tokens[j]?.kind === 'punct' && tokens[j].value === ',' && isSymbol(tokens[j + 1])) {
        symbols.push(tokens[j + 1]);
        j += 2;
      }
      if (tokens[j]?.kind === 'punct' && tokens[j].value === ',') j++;
      if (tokens[j]?.kind === 'word' && /^and$/i.test(tokens[j].value) && isSymbol(tokens[j + 1])) {
        symbols.push(tokens[j + 1]);
        j += 2;
      }
      bind(file, tokens[j]?.kind === 'punct' && tokens[j].value === ')' ? symbols : [symbol]);
    }

    // Weaker adjacency applies only to two still-unbound atoms.
    for (let i = 0; i + 1 < tokens.length; i++) {
      const left = tokens[i];
      if (left.kind !== 'code') continue;
      const separator = tokens[i + 1];
      const right = separator.kind === 'punct' && /^[,:@–—]$/.test(separator.value) ? tokens[i + 2] : separator;
      if (right?.kind !== 'code') continue;
      const pair = orient(left, right);
      if (pair) bind(pair[0], [pair[1]]);
    }
  } else {
    // A grouped finding can label a line-backed citation with a bold name.
    const label = /^(?:\s*(?:[-+*]|\d+[.)])\s+)?\s*\*\*`?([^\s`]+)`?\s+[^(\r\n]*\($/;
    for (const token of tokens) {
      if (!token.ref?.line || token.ref.symbol || block.text[token.end] !== ')') continue;
      const name = label.exec(block.text.slice(0, token.start))?.[1];
      if (name && identifier.test(name) && isFile(token)) bound.set(token, [record(token.ref.file, name, token.ref.line)]);
    }
  }

  return tokens.flatMap((token) => {
    if (bound.has(token)) return bound.get(token);
    const ref = token.ref;
    if (!ref || consumed.has(token) || (block.section !== 'where' && ref.symbol === null)) return [];
    const evidence = fileEvidence(token.path, trackedPaths);
    if (evidence === true) return [ref];
    // An unresolved explicit Where citation can contradict a Summary command,
    // but cannot supply a confirmed file/symbol pair on its own.
    if (evidence === undefined && block.section === 'where' && (ref.line || ref.symbol)) unverifiedFiles.add(ref.file);
    return [];
  });
}

// Only the opening paragraph can identify a Summary command. Use visible prose
// tokens so a quoted example cannot supply evidence of failure.
function summaryEvidence(tokens, trackedPaths) {
  const index = tokens[0]?.kind === 'word' && /^running$/i.test(tokens[0].value) ? 1 : 0;
  const leading = tokens[index];
  if (leading?.kind !== 'code') return {};
  const words = leading.value.split(/\s+/);
  if (/^(bash|sh)$/.test(words[0])) words.shift();
  if (words.length < 2) return { subject: index === 0 ? leading : null };
  const file = fileName(words[0]);
  if (!file || !identifier.test(words[1]) || fileEvidence(words[0], trackedPaths) !== true) return {};
  const prose = tokens.slice(index + 1).map((t) => t.kind === 'code' ? ' ' : t.value).join(' ').toLowerCase();
  const failure = /^(?:(?:intermittently|sometimes|unexpectedly)\s+)?(?:fails?|crash(?:es)?|hangs?|times? out)\b/.test(prose);
  return { command: record(file, words[1]), failure, prose };
}

function supportsCommand({ command, failure, prose }, markers, where, unverifiedFiles) {
  if (markers.length && !markers.some((r) => r.file === command.file)) return false;
  const sameFile = where.filter((r) => r.file === command.file);
  if (!sameFile.length && (where.length || unverifiedFiles.size) && !unverifiedFiles.has(command.file)) return false;
  const name = command.symbol.toLowerCase();
  if (failure || sameFile.some((r) => r.symbol?.toLowerCase() === name)) return true;

  // A legacy marker can name the failing part of a command, e.g. new-marker.
  const names = new Set(markers.filter((r) => r.file === command.file).map((r) => r.symbol.toLowerCase()));
  if (!names.size) return false;
  const sentences = prose.split(/[.!?]/);
  const opening = new Set(sentences[0].match(/[\w$]+/g));
  return sentences.some((sentence) => {
    const loss = /\b(?:so|as a result)\s*,?\s+([\w -]+?)\s+(?:is|are|gets?)\s+(?:skipped|lost|dropped)\b/.exec(sentence);
    if (!loss || /\b(?:no|none|nothing|neither|not|never|zero)\b/.test(loss[1])) return false;
    const causes = sentence.slice(0, loss.index).match(/[\w$]+/g) ?? [];
    return causes.some((word) => opening.has(word) && names.has(`${name}-${word}`));
  });
}

export function issueRecords(body, trackedPaths = new Set()) {
  const markers = [];
  const where = [];
  const explicit = [];
  const unverifiedFiles = new Set();
  let summary;
  for (const block of reportTokens(body)) {
    if (block.fingerprint !== undefined) {
      markers.push(...fingerprintRecords(block.fingerprint, trackedPaths));
      continue;
    }
    const tokens = citationTokens(block);
    if (block.section === 'summary' && !summary) summary = summaryEvidence(tokens, trackedPaths);
    const records = paragraphRecords(block, tokens, trackedPaths, unverifiedFiles);
    if (block.section === 'where') where.push(...records);
    else explicit.push(...records.filter((r) => r.symbol));
  }

  const selected = [...markers];
  if (summary?.command && supportsCommand(summary, markers, where, unverifiedFiles)) selected.push(summary.command);
  if (!markers.length) selected.push(...explicit);
  selected.push(...where.filter((r) => r.symbol && (!markers.length || r.line !== null)));
  if (!selected.length && !unverifiedFiles.size && summary?.subject) {
    const files = new Set(where.map((r) => r.file));
    const [file] = files;
    if (files.size === 1 && file !== summary.subject.value && symbolToken(summary.subject, trackedPaths)) {
      selected.push(record(file, summary.subject.value));
    }
  }

  // Keep distinct line evidence. A line-backed spelling supersedes an
  // unlocated spelling of the same symbol without changing CLI match order.
  const groups = new Map();
  for (const r of selected) {
    const key = `${r.file}:${r.symbol.toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, new Map());
    const lines = groups.get(key);
    if (r.line === null && lines.size) continue;
    lines.delete(null);
    if (!lines.has(r.line)) lines.set(r.line, r);
  }
  return Array.from(groups.values()).flatMap((lines) => [...lines.values()]);
}
