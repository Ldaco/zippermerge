const fingerprint = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s<>]+:[^:\s<>]+:[^\s<>]+)[\t ]*-->[\t ]*$/;
const underline = /^ {0,3}(?:=+|-+)[\t ]*$/;
const thematicBreak = /^ {0,3}(?:(?:-[\t ]*){3,}|(?:\*[\t ]*){3,}|(?:_[\t ]*){3,})$/;
const softWrap = /[\t ]*\n[\t ]*/g;

function escapedAt(text, index) {
  let start = index;
  while (text[start - 1] === '\\') start--;
  return (index - start) % 2 === 1;
}

function codeSpans(text) {
  const spans = new Map();
  const nextRun = new Map();
  for (const run of [...text.matchAll(/`+/g)].reverse()) {
    const length = run[0].length;
    // An escape quotes one opening tick. Inside code, every tick in a closing
    // run counts, even when the preceding character is a backslash.
    const start = run.index + (escapedAt(text, run.index) ? 1 : 0);
    const width = run.index + length - start;
    const close = nextRun.get(width);
    if (close !== undefined) spans.set(start, { width, end: close + width });
    nextRun.set(length, run.index);
  }
  return spans;
}

function linkEnd(text, i) {
  while (/\s/.test(text[i] ?? '')) i++;
  if (text[i] === '<') {
    const angle = /<(?:\\[^\n]|[^<>\\\n])*>/y;
    angle.lastIndex = i;
    if (!angle.test(text)) return;
    i = angle.lastIndex;
  } else {
    let depth = 0;
    while (i < text.length && !/\s/.test(text[i])) {
      if (text[i] === '\\' && /[()\\]/.test(text[i + 1] ?? '')) i++;
      else if (text[i] === '(') depth++;
      else if (text[i] === ')') {
        if (!depth) break;
        depth--;
      }
      i++;
    }
    if (depth) return;
  }
  const tail = /(?:\s+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?\s*\)/y;
  tail.lastIndex = i;
  if (tail.test(text)) return tail.lastIndex;
}

function linkBoundaries(text, spans, isLinkedCitation) {
  const boundaries = new Map();
  const openings = [];
  const syntax = /`|<!--|\[|\]/g;
  let match;
  while ((match = syntax.exec(text))) {
    const start = match.index;
    const span = spans.get(start);
    if (span) {
      syntax.lastIndex = span.end;
      continue;
    }
    if (escapedAt(text, start)) continue;
    if (match[0] === '<!--') {
      const close = text.indexOf('-->', syntax.lastIndex);
      if (close < 0) break;
      syntax.lastIndex = close + 3;
    } else if (match[0] === '[') {
      openings.push(start);
    } else if (match[0] === ']' && openings.length) {
      const open = openings.pop();
      if (text[start + 1] !== '(' || (text[open - 1] === '!' && !escapedAt(text, open - 1))) continue;
      const end = linkEnd(text, start + 2);
      if (end === undefined) continue;
      const label = text.slice(open + 1, start);
      if (isLinkedCitation(label, text.slice(end))) boundaries.set(open, { end, label });
      else {
        boundaries.set(open, { end: open + 1 });
        boundaries.set(start, { end });
      }
      // Inline links cannot contain another inline link.
      openings.length = 0;
      syntax.lastIndex = end;
    }
  }
  return boundaries;
}

function finishPart(state) {
  let text = '';
  const tokens = [];
  // Emit offsets as visible text is assembled. Hidden link destinations cannot
  // merge two adjacent code spans or turn punctuation into a new delimiter.
  function appendProse(raw) {
    const prose = (text ? raw : raw.trimStart()).replace(softWrap, ' ');
    for (const match of prose.matchAll(/([A-Za-z0-9_$]+)|[^\s]/gu)) {
      const start = text.length + match.index;
      tokens.push({ kind: match[1] ? 'word' : 'punct', value: match[0], start, end: start + match[0].length });
    }
    text += prose;
  }
  for (const { before, raw, width } of state.atoms) {
    appendProse(before);
    const start = text.length;
    const shown = raw.replace(softWrap, ' ');
    text += shown;
    tokens.push({ kind: 'code', value: shown.slice(width, shown.length - width).trim(), start, end: text.length });
  }
  appendProse(state.text);
  text = text.trimEnd();
  if (text) state.parts.push({ section: state.section, text, tokens });
  state.atoms = [];
  state.text = '';
}

function takeParagraph(state) {
  finishPart(state);
  const parts = state.parts;
  state.parts = [];
  return parts;
}

// Interpret indentation relative to the containing lists and quotes. Peeking at
// the next line must not change the current containers (it may be in a comment).
function blockLine(raw, parents, literal) {
  let content = raw.split('\t').reduce((prefix, part) => {
    const tabWidth = 4 - (prefix.length % 4);
    return prefix + ' '.repeat(tabWidth) + part;
  });
  const containers = [];
  for (const parent of parents) {
    const prefix = parent === '>' ? /^ {0,3}> ?/.exec(content)?.[0] : ' '.repeat(parent);
    if (!prefix || (!content.startsWith(prefix) && content.trim())) break;
    containers.push(parent);
    content = content.slice(prefix.length);
  }
  const left = containers.length < parents.length;
  let entered = false;
  if (!literal || left) {
    let marker;
    while (!thematicBreak.test(content) && !underline.test(content) &&
        (marker = /^ {0,3}(?:(>) ?|(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| ))/.exec(content))) {
      containers.push(marker[1] || marker[0].length);
      content = content.slice(marker[0].length);
      entered = true;
    }
  }
  const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
  const fence = delimiter && !(delimiter[1][0] === '`' && delimiter[2].includes('`')) ? delimiter : null;
  const pre = /^ {0,3}<pre(?=[\t >]|$)/i.test(content);
  const heading = /^ {0,3}#{1,6}(?:[\t ]+(.*)|$)/.exec(content);
  return {
    containers, left, entered, fence, pre, heading, blank: !content.trim(),
    underline: underline.test(content), thematicBreak: thematicBreak.test(content),
    indented: content.startsWith('    '), hardBreak: escapedAt(raw, raw.length) || / {2}$/.test(raw),
    text: content, marker: fingerprint.exec(raw)?.[1],
  };
}

// Scan a run of soft-wrapped lines together. A complete backtick span consumes
// everything inside it, including comment delimiters and whole metadata lines.
function* prose(rows, state) {
  const starts = new Map();
  const hardBreaks = new Set();
  let source = '';
  for (const row of rows) {
    starts.set(source.length, row);
    source += row.text + '\n';
    if (row.hardBreak) hardBreaks.add(source.length - 1);
  }
  const spans = codeSpans(source);
  const links = linkBoundaries(source, spans, state.isLinkedCitation);
  const inline = /<!--|[^`<\[\]\n]+|[\s\S]/yu;
  while (inline.lastIndex < source.length) {
    // Only an exposed newline ends a hard break. Inside code or a comment,
    // the inline token has already consumed it along with its surrounding text.
    if (hardBreaks.has(inline.lastIndex)) {
      if (state.text.endsWith('\\')) state.text = state.text.slice(0, -1);
      // Keep the complete Markdown paragraph available for a Setext underline.
      finishPart(state);
      inline.lastIndex++;
      continue;
    }
    const row = starts.get(inline.lastIndex);
    if (row?.indented && !state.parts.length && !state.atoms.length && !state.text.trim()) {
      inline.lastIndex += row.text.length + 1;
      continue;
    }
    if (row?.marker) {
      yield* takeParagraph(state);
      yield { fingerprint: row.marker };
      inline.lastIndex += row.text.length + 1;
      continue;
    }
    const span = spans.get(inline.lastIndex);
    const link = links.get(inline.lastIndex);
    if (span || link?.label) {
      const raw = span ? source.slice(inline.lastIndex, span.end) : link.label;
      state.atoms.push({ before: state.text, raw, width: span?.width ?? 0 });
      state.text = '';
    }
    if (span || link) {
      inline.lastIndex = (span || link).end;
      continue;
    }
    const match = inline.exec(source);
    if (match[0] !== '<!--' || escapedAt(source, match.index)) {
      state.text += match[0];
      continue;
    }
    const begin = source.lastIndexOf('\n', match.index - 1) + 1;
    const standalone = !source.slice(begin, match.index).trim();
    const close = source.indexOf('-->', inline.lastIndex);
    if (close < 0) {
      state.comment = standalone ? 'standalone' : 'inline';
      state.text += ' ';
      return;
    }
    inline.lastIndex = close + 3;
    const end = source.indexOf('\n', inline.lastIndex);
    if (standalone && !source.slice(inline.lastIndex, end).trim()) yield* takeParagraph(state);
    else state.text += ' ';
  }
}

export function* reportTokens(body, isLinkedCitation = () => false) {
  const lines = body.split(/\r\n?|\n/);
  const state = { section: '', text: '', comment: '', parts: [], atoms: [], isLinkedCitation };
  let containers = [];
  let literal = '';
  let i = 0;
  while (i < lines.length) {
    let raw = lines[i++];
    let row;
    if (state.comment) {
      const close = raw.indexOf('-->');
      if (close < 0) continue;
      raw = raw.slice(close + 3);
      if (state.comment === 'standalone' && !raw.trim()) yield* takeParagraph(state);
      state.comment = '';
      if (!raw.trim()) continue;
      // A suffix after --> is inline content on its original line.
      const { text, hardBreak } = blockLine(raw, [], false);
      row = { text, hardBreak };
    } else {
      row = blockLine(raw, containers, literal);
      containers = row.containers;
      if (row.left) literal = '';
      if (literal) {
        const closed = literal === 'pre' ? /<\/pre>/i.test(row.text)
          : row.fence?.[1].startsWith(literal) && !row.fence[2].trim();
        if (closed) literal = '';
        continue;
      }
      if (row.underline && !row.left && !row.entered && (state.parts.length || state.atoms.length || state.text.trim())) {
        state.section = takeParagraph(state).map(({ text }) => text).join(' ').toLowerCase();
        continue;
      }
      if (row.left || row.entered || row.fence || row.pre || row.blank || row.heading || row.thematicBreak) yield* takeParagraph(state);
      if (row.fence) literal = row.fence[1];
      if (row.pre && !/<\/pre>/i.test(row.text)) literal = 'pre';
      if (row.fence || row.pre || row.blank || row.thematicBreak) continue;
      if (row.heading) {
        yield* prose([{ text: row.heading[1] ?? '' }], state);
        state.section = takeParagraph(state).map(({ text }) => text).join(' ').replace(/(?:^|[\t ]+)#+$/, '').trim().toLowerCase();
        continue;
      }
    }

    const rows = [row];
    while (i < lines.length) {
      const next = blockLine(lines[i], containers, false);
      // Ordinary prose may lazily continue a list item or quote without its prefix.
      if (next.entered || next.fence || next.pre || next.blank || next.heading || next.underline || next.thematicBreak) break;
      rows.push(next);
      i++;
    }
    yield* prose(rows, state);
  }
  yield* takeParagraph(state);
}
