// Match a complete code span with a closing backtick run of exactly the opening length.
const codeSpan = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/u;
const inlineToken = new RegExp(`${codeSpan.source}|([A-Za-z0-9_$]+)|[^\\s]`, 'gu');
const inlineComment = new RegExp(`${codeSpan.source}|<!--`, 'gu');
const fingerprint = /^[\t ]*<!--[\t ]*zm-fp:[\t ]*([^:\s<>]+:[^:\s<>]+:[^\s<>]+)[\t ]*-->[\t ]*$/;

function tokenize(text) {
  return Array.from(text.matchAll(inlineToken), ({ 0: raw, 2: code, 3: word, index: start }) => ({
    kind: code !== undefined ? 'code' : word !== undefined ? 'word' : 'punct',
    value: code !== undefined ? code.trim() : raw,
    start,
    end: start + raw.length,
  }));
}

// A list continuation supplies the item's marker width in spaces. A quote
// continuation supplies another '>'. Keep both when containers are nested.
function fencedLine(line, state) {
  let content = line.split('\t').reduce((prefix, part) => {
    const tabWidth = 4 - (prefix.length % 4);
    return prefix + ' '.repeat(tabWidth) + part;
  });
  const { containers } = state;
  for (const [i, indent] of containers.entries()) {
    const prefix = indent === '>' ? /^ {0,3}> ?/.exec(content)?.[0] : ' '.repeat(indent);
    if (!prefix || (!content.startsWith(prefix) && content.trim())) {
      containers.length = i;
      state.fence = '';
      break;
    }
    content = content.slice(prefix.length);
  }
  if (!state.fence) {
    let marker;
    while ((marker = /^ {0,3}(?:(>) ?|(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| ))/.exec(content))) {
      containers.push(marker[1] || marker[0].length);
      content = content.slice(marker[0].length);
    }
  }
  const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
  if (state.fence) {
    if (delimiter && delimiter[1].startsWith(state.fence) && !delimiter[2].trim()) state.fence = '';
    return true;
  }
  if (!delimiter || (delimiter[1][0] === '`' && delimiter[2].includes('`'))) return false;
  state.fence = delimiter[1];
  return true;
}

// Empty lines mark boundaries even when an entire intervening block is invisible.
function* visibleLines(body) {
  const state = { fence: '', containers: [] };
  let comment = false;
  let standalone = false;
  for (const line of body.split(/\r\n?|\n/)) {
    if (!comment) {
      if (fencedLine(line, state)) {
        yield '';
        continue;
      }
      const marker = fingerprint.exec(line);
      if (marker) {
        yield { fingerprint: marker[1] };
        continue;
      }
      if (!line.includes('<!--')) {
        yield line;
        continue;
      }
    }

    let start = 0;
    const fragments = [];
    while (start < line.length) {
      if (comment) {
        const close = line.indexOf('-->', start);
        if (close === -1) break;
        start = close + 3;
        comment = false;
      }
      inlineComment.lastIndex = start;
      let match;
      do {
        match = inlineComment.exec(line);
      } while (match && match[0] !== '<!--');
      if (!match) {
        fragments.push(line.slice(start));
        break;
      }
      fragments.push(line.slice(start, match.index));
      standalone = fragments.every((part) => !part.trim());
      start = match.index + 4;
      comment = true;
    }
    // Inline comments leave their surrounding prose in the same paragraph.
    const visible = fragments.join(' ');
    if (visible.trim()) yield comment || !fragments.at(-1) ? visible.trimEnd() : visible;
    else if (!comment && standalone) yield '';
  }
}

export function* reportTokens(body) {
  let section = '';
  const lines = [];
  function* flush() {
    if (lines.length) {
      const text = lines.join(' ');
      lines.length = 0;
      yield { section, text, tokens: tokenize(text) };
    }
  }

  for (const line of visibleLines(body)) {
    if (typeof line !== 'string') {
      yield* flush();
      yield line;
      continue;
    }
    const heading = /^ {0,3}#{1,6}(?:[\t ]+(.*)|$)/.exec(line);
    if (heading) {
      yield* flush();
      section = (heading[1] ?? '').replace(/(?:^|[\t ]+)#+[\t ]*$/, '').trim().toLowerCase();
      continue;
    }
    if (!line.trim()) {
      yield* flush();
      continue;
    }
    if (/^[\t ]*(?:[-*+]|\d{1,9}[.)])[\t ]+/.test(line)) yield* flush();
    const escapedBreak = /(?:^|[^\\])(?:\\\\)*\\$/.test(line);
    lines.push((escapedBreak ? line.slice(0, -1) : line).trim());
    if (escapedBreak || / {2}$/.test(line)) yield* flush();
  }
  yield* flush();
}
