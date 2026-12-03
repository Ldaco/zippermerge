const fingerprint = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s<>]+:[^:\s<>]+:[^\s<>]+)[\t ]*-->[\t ]*$/;
const underline = /^ {0,3}(?:=+|-+)[\t ]*$/;
const thematicBreak = /^ {0,3}(?:(?:-[\t ]*){3,}|(?:\*[\t ]*){3,}|(?:_[\t ]*){3,})$/;

function normalize(text) {
  return text.trim().replace(/[\t ]*\n[\t ]*/g, ' ');
}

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

function takeParagraph(state) {
  const text = normalize(state.text);
  const parts = state.parts;
  if (text) parts.push(text);
  state.text = '';
  state.parts = [];
  return parts;
}

function tokensOf(text) {
  const tokens = [];
  const spans = codeSpans(text);
  const plain = /([A-Za-z0-9_$]+)|(\s+)|[^\s]/yu;
  while (plain.lastIndex < text.length) {
    const start = plain.lastIndex;
    const span = spans.get(start);
    if (span) {
      const value = text.slice(start + span.width, span.end - span.width).trim();
      tokens.push({ kind: 'code', value, start, end: span.end });
      plain.lastIndex = span.end;
    } else {
      const [value, word, space] = plain.exec(text);
      if (!space) tokens.push({ kind: word ? 'word' : 'punct', value, start, end: plain.lastIndex });
    }
  }
  return tokens;
}

function* flush(state) {
  for (const text of takeParagraph(state)) yield { section: state.section, text, tokens: tokensOf(text) };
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
  const inline = /<!--|[^`<\n]+|[\s\S]/yu;
  while (inline.lastIndex < source.length) {
    // Only an exposed newline ends a hard break. Inside code or a comment,
    // the inline token has already consumed it along with its surrounding text.
    if (hardBreaks.has(inline.lastIndex)) {
      if (state.text.endsWith('\\')) state.text = state.text.slice(0, -1);
      // Keep the complete Markdown paragraph available for a Setext underline.
      const text = normalize(state.text);
      if (text) state.parts.push(text);
      state.text = '';
      inline.lastIndex++;
      continue;
    }
    const row = starts.get(inline.lastIndex);
    if (row?.indented && !state.parts.length && !state.text.trim()) {
      inline.lastIndex += row.text.length + 1;
      continue;
    }
    if (row?.marker) {
      yield* flush(state);
      yield { fingerprint: row.marker };
      inline.lastIndex += row.text.length + 1;
      continue;
    }
    const span = spans.get(inline.lastIndex);
    if (span) {
      state.text += source.slice(inline.lastIndex, span.end);
      inline.lastIndex = span.end;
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
    if (standalone && !source.slice(inline.lastIndex, end).trim()) yield* flush(state);
    else state.text += ' ';
  }
}

export function* reportTokens(body) {
  const lines = body.split(/\r\n?|\n/);
  const state = { section: '', text: '', comment: '', parts: [] };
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
      if (state.comment === 'standalone' && !raw.trim()) yield* flush(state);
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
      if (row.underline && !row.left && !row.entered && (state.parts.length || state.text.trim())) {
        state.section = takeParagraph(state).join(' ').toLowerCase();
        continue;
      }
      if (row.left || row.entered || row.fence || row.pre || row.blank || row.heading || row.thematicBreak) yield* flush(state);
      if (row.fence) literal = row.fence[1];
      if (row.pre && !/<\/pre>/i.test(row.text)) literal = 'pre';
      if (row.fence || row.pre || row.blank || row.thematicBreak) continue;
      if (row.heading) {
        yield* prose([{ text: row.heading[1] ?? '' }], state);
        state.section = normalize(state.text).replace(/(?:^|[\t ]+)#+$/, '').trim().toLowerCase();
        state.text = '';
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
  yield* flush(state);
}
