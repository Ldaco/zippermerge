import { reportTokens } from './issue-report-tokens.mjs';

const identifier = /^[A-Za-z_$][\w$.-]*$/;
const symbolPattern = String.raw`(?:[A-Za-z_$][\w$.-]*|(?:[.#]|--)[\w-]+)`;
const symbolName = new RegExp(`^${symbolPattern}$`);
const range = String.raw`(\d+)(?::\d+)?(?:[ \t]*[-–—][ \t]*L?(\d+)(?::\d+)?)?`;
const coordinateSeparator = String.raw`(?:\s*,\s*(?:and\s+)?|\s+and\s+)`;
const coordinates = String.raw`${range}(?:${coordinateSeparator}${range})*`;
const inlineReference = new RegExp(String.raw`^([^:#\s]+)(?::(${symbolPattern}))?(?:(?::|#L)\s*(${coordinates}))?$`);
const abbreviation = new RegExp(String.raw`^(?::|#L)?(${coordinates})$`);
const lineNote = new RegExp(String.raw`^\s+(?:near\s+)?lines?\s+(${coordinates})(?=$|[\s),.;:])`, 'i');
const coordinateSplit = new RegExp(coordinateSeparator, 'i');
const bindingPunctuation = /^[,:@–—]$/;

function fileName(path) {
  // Route groups, dynamic segments and framework prefixes are ordinary path
  // characters. Keep the path field independent of the symbol-list syntax.
  const file = path.replace(/^(?:\.\/)+/, '');
  return /[\s\\:<>`]/.test(file) || file.split('/').some((part) => !part || part === '.' || part === '..') ? null : file;
}

export function isLinkedCitation(value, suffix, trackedPaths = new Set()) {
  const match = inlineReference.exec(value);
  if (!match || abbreviation.test(value) || !fileName(match[1])) return false;
  const [, path, symbol, position] = match;
  return Boolean(symbol || position || lineNote.test(suffix) || fileEvidence(path, trackedPaths));
}

// Qualified paths identify themselves. For a bare root name the tree can
// establish presence, establish absence, or leave the question unanswered.
function fileEvidence(path, trackedPaths, explicit = false) {
  return path.includes('/') || (explicit && path.includes('.')) || trackedPaths.has(path);
}

function citationEvidence(token, trackedPaths) {
  return fileEvidence(token.path, trackedPaths, token.ref.line !== null || token.ref.symbol !== null);
}

function record(file, symbol, line = null) {
  return { file, symbol, line };
}

function listSeparator(token) {
  return token?.kind === 'punct' && token.value === ',';
}

function conjunction(token) {
  return token?.kind === 'word' && /^and$/i.test(token.value);
}

// Both coordinate lists and symbol lists use commas and a final conjunction.
function listAfter(tokens, start, accepts) {
  const members = [tokens[start]];
  let end = start;
  while (end + 1 < tokens.length) {
    let next = end + 1;
    if (listSeparator(tokens[next])) next++;
    const final = conjunction(tokens[next]);
    if (final) next++;
    if (next === end + 1 || !accepts(tokens[next], next)) break;
    members.push(tokens[next]);
    end = next;
    if (final) break;
  }
  return { members, end };
}

const linePosition = new RegExp('^' + range + '$', 'i');
function linesOf(coordinates) {
  return coordinates.split(coordinateSplit).map((part) => {
    const [, first, last] = linePosition.exec(part.trim());
    return last ? `${first}-${last}` : first;
  });
}

// Resolve the optional symbol, line/range and column on each file atom before
// binding it. A column locates the same issue record as its line.
function citationTokens({ text, tokens }) {
  const result = [];
  let previousPath;
  const parentPaths = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const short = token.kind === 'code' && abbreviation.exec(token.value);
    const match = token.kind === 'code' && !short && inlineReference.exec(token.value);
    const path = short ? previousPath : match?.[1];
    const file = path && fileName(path);
    if (!file) {
      result.push(token);
      if (token.kind === 'punct' && token.value === '(') {
        parentPaths.push(previousPath);
        previousPath = undefined;
      } else if (token.kind === 'punct' && token.value === ')') previousPath = parentPaths.pop();
      else if (!listSeparator(token) && !conjunction(token) &&
          !(token.kind === 'word' && /^versus$/i.test(token.value))) previousPath = undefined;
      continue;
    }
    const note = lineNote.exec(text.slice(token.end));
    const symbol = match?.[2] ?? null;
    const positions = short?.[1] ?? match?.[3] ?? note?.[1];
    const lines = positions ? linesOf(positions) : [];
    const end = token.end + (note?.[0].length ?? 0);
    while (i + 1 < tokens.length && tokens[i + 1].start < end) i++;
    result.push({ ...token, end, path, ref: record(file, symbol, lines[0]), lines, abbreviated: Boolean(short) });
    previousPath = lines.length && !symbol ? path : undefined;
  }
  const grouped = [];
  for (let i = 0; i < result.length; i++) {
    const token = result[i];
    if (token.lines?.length && !token.ref.symbol) {
      const { members, end } = listAfter(result, i, (t) => t?.abbreviated && t.path === token.path);
      if (end > i) {
        grouped.push({ ...token, lines: members.flatMap((t) => t.lines), end: result[end].end });
        i = end;
        continue;
      }
    }
    grouped.push(token);
  }
  return grouped;
}

function fingerprintRecords(payload, trackedPaths) {
  const [path, symbols, detail] = payload.split(':');
  const file = path && fileName(path);
  if (!file || !symbols || !detail || fileEvidence(path, trackedPaths, true) !== true) return [];
  const names = symbols.split('+');
  // Explicit components are opaque names (including CSS selectors and custom properties).
  return names.includes('') ? [] : names.map((name) => record(file, name));
}

function symbolToken(token, trackedPaths, namedByPreposition = false) {
  if (token?.kind !== 'code' || !symbolName.test(token.value)) return false;
  if (!token.ref) return true;
  if (token.ref.line !== null) return false;
  const tracked = trackedPaths.has(token.ref.file);
  // In "notify at file", the preposition explicitly identifies a plain symbol.
  // A dotted name could itself be a file and needs independent evidence.
  return tracked === false || (tracked === undefined && namedByPreposition &&
    (token.value.startsWith('.') || !token.value.includes('.')));
}

const parentheticalLines = new RegExp(String.raw`^\s*\(\s*(?:~\s*|(?:near|around|about)\s+)?lines?\s+(${coordinates})\s*\)`, 'i');
// A subject's own predicate can locate it: "returns at line" or "is applied
// only at lines". An intervening object or subordinate clause ends this form.
const affirmativeVerb = String.raw`(?:(?:is|are|was|were)\s+)?(?!(?:not|never|no)\b)[a-z]+(?:\s+only)?`;
const locatedPredicate = new RegExp(String.raw`^\s+(?:${affirmativeVerb}\s+)?(?:at|on|near|around)\s+lines?\s+(${coordinates})(?=$|[\s),.;:])`, 'i');
const failingPredicate = /^\s+(?:(?:silently|sometimes|unexpectedly)\s+)?(?:(?:drops?|swallows?|suppresses?|ignores?|discards?|loses?)\s+(?:errors?|exceptions?|failures?)|fails?|crash(?:es)?|hangs?|times?\s+out)\b/i;
const nextMember = new RegExp('^' + coordinateSeparator, 'i');

// A Where paragraph may first cite a file, then name a second affected
// symbol in a sentence of its own. Never borrow the file's earlier line.
function passageRecords(text, tokens, trackedPaths) {
  const records = [];
  let file;
  let nextSubjectAt = -1;
  const sentenceStart = (i) => i === 0 || (tokens[i - 1]?.kind === 'punct' && /^[.!?;]$/.test(tokens[i - 1].value));
  for (const [i, token] of tokens.entries()) {
    if (token.kind !== 'code') continue;
    const previous = tokens[i - 1];
    const startsSentence = sentenceStart(i);
    const ref = token.ref;
    // Bare slash-containing values can be MIME types or expressions. Carry
    // an unlocated path forward only when the prose introduces it as a source.
    const namesSource = startsSentence || (previous?.kind === 'word' &&
      (/^(?:file|source|path|see)$/i.test(previous.value) ||
       (sentenceStart(i - 1) && /^(?:in|at|from)$/i.test(previous.value))));
    if (ref && (ref.line !== null || ref.symbol !== null || (namesSource && token.path.includes('/')) ||
        trackedPaths.has(ref.file) === true)) {
      file = citationEvidence(token, trackedPaths) === true ? ref.file : undefined;
      nextSubjectAt = -1;
      continue;
    }
    // "..., then name (lines ...)" identifies the next located step. An
    // incidental "then" or an unlocated step does not introduce a finding.
    const beforeThen = tokens[i - 2];
    const nextStep = previous?.kind === 'word' && /^then$/i.test(previous.value) &&
      (sentenceStart(i - 1) || listSeparator(beforeThen) || conjunction(beforeThen));
    if (!startsSentence && token.start !== nextSubjectAt && !nextStep) continue;
    const after = text.slice(token.end);
    const attached = parentheticalLines.exec(after);
    if (nextStep && !attached) continue;
    const location = attached ?? locatedPredicate.exec(after);
    if (file && symbolToken(token, trackedPaths, true) && (location || failingPredicate.test(after))) {
      for (const line of location ? linesOf(location[1]) : [null]) records.push(record(file, token.value, line));
      nextSubjectAt = -1;
      if (location) {
        const end = token.end + location[0].length;
        const separator = nextMember.exec(text.slice(end));
        if (separator) nextSubjectAt = end + separator[0].length;
      }
    }
  }
  return records;
}

function paragraphRecords(block, tokens, trackedPaths, unverifiedFiles, lineCited) {
  const bound = new Map();
  const consumed = new Set();
  const isSymbol = (token, namedByPreposition) => !consumed.has(token) && symbolToken(token, trackedPaths, namedByPreposition);
  const isFile = (token) => token?.ref?.symbol === null && !consumed.has(token) && citationEvidence(token, trackedPaths) === true;
  const pairedFile = (left, right) => {
    const fileFirst = isFile(left) && isSymbol(right);
    const fileLast = isFile(right) && isSymbol(left);
    if (fileFirst === fileLast) return null;
    return fileFirst ? left : right;
  };
  const bind = (file, symbols) => {
    // A single range applies to the whole group. Equal-length lists pair in
    // order. Otherwise the file is known but each symbol's exact line is not.
    const records = symbols.flatMap((s, index) => {
      const lines = file.lines;
      if (symbols.length === 1 && lines.length) return lines.map((line) => record(file.ref.file, s.value, line));
      const line = lines.length === symbols.length ? lines[index] : lines.length === 1 ? lines[0] : null;
      return [record(file.ref.file, s.value, line)];
    });
    if (file.lines.length) for (const r of records) lineCited.add(r);
    bound.set(file, records);
    consumed.add(file);
    for (const symbol of symbols) consumed.add(symbol);
  };
  // Read "one, two and three in file" back from the binding. Leave a
  // preceding file's explicitly attached symbol in its own clause.
  const symbolsBefore = (end, directed = false) => {
    const members = [tokens[end]];
    let start = end;
    while (start > 1) {
      let previous = start - 1;
      if (conjunction(tokens[previous])) previous--;
      if (listSeparator(tokens[previous])) previous--;
      if (previous === start - 1 || !isSymbol(tokens[previous], directed)) break;
      const separator = tokens[previous - 1];
      // "first and second, third and fourth" contains two complete lists.
      if (conjunction(separator) || isFile(separator) || (separator?.kind === 'punct' &&
          bindingPunctuation.test(separator.value) && isFile(tokens[previous - 2]))) break;
      members.push(tokens[previous]);
      start = previous;
    }
    return members.reverse();
  };

  // A located file followed by (expression in symbol) names the enclosing
  // function. A property expression such as items.length can resemble a path.
  const enclosingSymbol = (index) => {
    const file = tokens[index - 1];
    const open = tokens[index];
    if (open.kind !== 'punct' || open.value !== '(' || !isFile(file) || !file.lines.length) return null;
    const [expression, inWord, symbol, close] = tokens.slice(index + 1, index + 5);
    if (expression?.kind !== 'code' || inWord?.kind !== 'word' || !/^in$/i.test(inWord.value) ||
        close?.kind !== 'punct' || close.value !== ')') return null;
    const ref = expression.ref;
    if (ref && (ref.line !== null || ref.symbol !== null || expression.path.includes('/') || trackedPaths.has(ref.file) === true)) return null;
    return isSymbol(symbol, true) ? symbol : null;
  };

  if (block.section === 'where') {
    // Explicit bindings take precedence over punctuation between clauses.
    for (let i = 1; i + 1 < tokens.length; i++) {
      const left = tokens[i - 1];
      const separator = tokens[i];
      const right = tokens[i + 1];
      const enclosing = enclosingSymbol(i);
      if (enclosing) {
        bind(left, [enclosing]);
        consumed.add(right);
        continue;
      }
      const directed = separator.kind === 'word' && /^(in|at)$/i.test(separator.value);
      if ((directed || (separator.kind === 'punct' && separator.value === '@')) &&
          isFile(right) && isSymbol(left, directed)) bind(right, symbolsBefore(i - 1, directed));
    }

    // file (symbol, ...) or symbol (file). Some historical reports start a
    // parenthesized description with one symbol followed by ordinary prose.
    for (let i = 1; i + 1 < tokens.length; i++) {
      if (tokens[i].kind !== 'punct' || tokens[i].value !== '(') continue;
      const file = pairedFile(tokens[i - 1], tokens[i + 1]);
      if (!file) continue;
      if (file === tokens[i + 1]) {
        bind(file, symbolsBefore(i - 1));
        continue;
      }
      bind(file, listAfter(tokens, i + 1, (t) => isSymbol(t)).members);
    }

    // A member that opens its own binding ends the previous list, as in
    // "file: first, second @ other-file".
    const continuesList = (token, index) => {
      if (!isSymbol(token)) return false;
      const separator = tokens[index + 1];
      return !(separator?.kind === 'punct' && bindingPunctuation.test(separator.value) &&
        separator.value !== ',' && isFile(tokens[index + 2]));
    };
    // Weaker adjacency applies only to two still-unbound atoms.
    for (let i = 0; i + 1 < tokens.length; i++) {
      const left = tokens[i];
      if (left.kind !== 'code') continue;
      const separator = tokens[i + 1];
      const right = separator.kind === 'punct' && bindingPunctuation.test(separator.value) ? tokens[i + 2] : separator;
      if (right?.kind !== 'code') continue;
      const file = pairedFile(left, right);
      if (!file) continue;
      const start = right === separator ? i + 1 : i + 2;
      bind(file, file === left ? listAfter(tokens, start, continuesList).members : symbolsBefore(i));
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
    const evidence = citationEvidence(token, trackedPaths);
    if (evidence === true) return token.lines.length > 1
      ? token.lines.map((line) => record(ref.file, ref.symbol, line)) : [ref];
    // An unresolved explicit Where citation can contradict a Summary command,
    // but cannot supply a confirmed file/symbol pair on its own.
    if (evidence === undefined && block.section === 'where' && (ref.line || ref.symbol)) unverifiedFiles.add(ref.file);
    return [];
  });
}

// Only the opening paragraph can identify a Summary command. Use visible prose
// tokens so a quoted example cannot supply evidence of failure.
function summaryEvidence(text, tokens, trackedPaths) {
  const index = tokens.findIndex((token) => token.kind === 'code');
  const leading = tokens[index];
  if (!leading) return {};
  const prefix = text.slice(0, leading.start).trim();
  if (/^(?:since|after)\s+(?:(?:pr|issue|pull request)\s+)?#\d+\s*,?$/i.test(prefix)) return { subject: leading };
  if (prefix && !/^running$/i.test(prefix)) return {};
  const words = leading.value.split(/\s+/);
  if (/^(bash|sh)$/.test(words[0])) words.shift();
  if (words.length < 2) return { subject: index === 0 ? leading : null };
  const file = fileName(words[0]);
  if (!file || !identifier.test(words[1])) return {};
  const confirmedFile = fileEvidence(words[0], trackedPaths) === true;
  const prose = tokens.slice(index + 1).map((t) => t.kind === 'code' ? ' ' : t.value).join(' ').toLowerCase();
  const failure = /^(?:(?:intermittently|sometimes|unexpectedly)\s+)?(?:fails?|crash(?:es)?|hangs?|times? out)\b/.test(prose);
  return { command: record(file, words[1]), confirmedFile, failure, prose };
}

function supportsCommand({ command, confirmedFile, failure, prose }, markers, where, unverifiedFiles) {
  if (markers.length && !markers.some((r) => r.file === command.file)) return false;
  const sameFile = where.filter((r) => r.file === command.file);
  if (!confirmedFile && !sameFile.length && !markers.length) return false;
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
  const passage = [];
  const unverifiedFiles = new Set();
  const lineCited = new Set();
  let summary;
  const linkedCitation = (label, suffix) => isLinkedCitation(label, suffix, trackedPaths);
  for (const block of reportTokens(body, linkedCitation)) {
    if (block.fingerprint !== undefined) {
      markers.push(...fingerprintRecords(block.fingerprint, trackedPaths));
      continue;
    }
    const tokens = citationTokens(block);
    if (block.section === 'summary' && !summary) summary = summaryEvidence(block.text, tokens, trackedPaths);
    const records = paragraphRecords(block, tokens, trackedPaths, unverifiedFiles, lineCited);
    if (block.section === 'where') {
      where.push(...records);
      passage.push(...passageRecords(block.text, tokens, trackedPaths));
    }
    else explicit.push(...records.filter((r) => r.symbol));
  }

  const selected = [...markers];
  if (summary?.command && supportsCommand(summary, markers, where, unverifiedFiles)) selected.push(summary.command);
  if (!markers.length) selected.push(...explicit);
  selected.push(...where.filter((r) => r.symbol && (!markers.length || r.line !== null || lineCited.has(r))));
  if (!selected.length && !unverifiedFiles.size && summary?.subject) {
    const files = new Set(where.map((r) => r.file));
    const [file] = files;
    if (files.size === 1 && file !== summary.subject.value && symbolToken(summary.subject, trackedPaths)) {
      selected.push(record(file, summary.subject.value));
    }
  }
  selected.push(...passage);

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
