import assert from 'node:assert/strict';
import test from 'node:test';
import { isLinkedCitation } from '../issue-report.mjs';
import { reportTokens } from '../issue-report-tokens.mjs';

const sample = ['## Example', '`sample.mjs:fake`', '<!-- zm-fp: sample.mjs:fake:example -->'];
const real = ['## Where', '`live.mjs:fix`', '<!-- zm-fp: live.mjs:fix:real -->'];
const visible = ['where `live.mjs:fix`', 'live.mjs:fix:real'];

function evidence(lines) {
  return [...reportTokens(lines.join('\n'))].flatMap(({ fingerprint, section, tokens }) => {
    if (fingerprint) return [fingerprint];
    return tokens.filter(({ kind }) => kind === 'code').map(({ value }) => `${section} \`${value}\``);
  });
}

for (const [name, example] of [
  ['plain', ['<pre>', ...sample, '</pre>']],
  ['case, attributes and nested code tags', ['   <PrE class="sample"><code>', ...sample, '</code></pRE>']],
  ['opening tag continued on the next line', ['<PRE', 'class="sample">', ...sample, '</PRE>']],
  ['closing tag lookalike', ['<pre>', '</prelude>', ...sample, '</pre>']],
  ['ordered list', ['10. <pre>', ...sample.map(line => '    ' + line), '    </pre>']],
  ['blockquote containing a list', ['> - <pre>', ...sample.map(line => '>   ' + line), '>   </pre>']],
  ['unclosed list example followed by an outside heading', ['- <pre>', ...sample.map(line => '  ' + line)]],
  ['fence and comment delimiters inside raw HTML', ['<pre>', '~~~', '<!--', ...sample, '</pre>']],
]) {
  test(`excludes raw preformatted content: ${name}`, () => {
    assert.deepEqual(evidence([...example, ...real]), visible);
  });
}

for (const [name, prefix] of [
  ['tag-name lookalike', ['<prefix>']],
  ['inline tag in prose', ['The opening tag is <pre>.']],
  ['tag in a fence', ['~~~html', '<pre>', '~~~']],
  ['tag in an indented example', ['    <pre>']],
  ['tag in an ordinary HTML comment', ['<!--', '<pre>', '-->']],
]) {
  test(`retains the report after a pre tag literal: ${name}`, () => {
    assert.deepEqual(evidence([...prefix, ...real]), visible);
  });
}

for (const count of [0, 1, 2, 3, 4]) {
  test(`interprets a comment opener after ${count} backslashes`, () => {
    const opener = 'The template contains ' + '\\'.repeat(count) + '<!--';
    const lines = [opener, ...real.slice(0, 2), '-->', real[2]];
    assert.deepEqual(evidence(lines), count % 2 ? visible : visible.slice(1));
  });
}

for (const count of [0, 1, 2, 3, 4]) {
  test(`interprets a backtick opener after ${count} backslashes`, () => {
    const example = '\\'.repeat(count) + '`sample.mjs:fake`';
    assert.deepEqual(evidence(['## Where', example, '', ...real]),
      count % 2 ? visible : ['where `sample.mjs:fake`', ...visible]);
  });
}

for (const [name, text, values] of [
  ['escaping the first of two ticks leaves a one-tick opener', '\\``one`', ['one']],
  ['escaping the first of three ticks leaves a two-tick opener', '\\```two `literal` ticks``', ['two `literal` ticks']],
  ['remaining opener requires an equal-length closer', '\\``one``', []],
  ['even backslashes preserve the whole opening run', '\\\\``two `literal` ticks``', ['two `literal` ticks']],
  ['backslash inside code does not escape its closer', '`one\\` and `two`', ['one\\', 'two']],
  ['escaped opener exposes a comment containing a backtick', '\\`literal <!-- hidden\n` here --> `live.mjs:fix`', ['live.mjs:fix']],
  ['genuine span owns a comment opener after a soft wrap', '\\\\`literal\n<!-- inside code` then `live.mjs:fix`', ['literal <!-- inside code', 'live.mjs:fix']],
]) {
  test(name, () => {
    assert.deepEqual(evidence(['## Where', text]), values.map(value => 'where `' + value + '`'));
  });
}

for (const underline of ['=====', '---', '   ===  ']) {
  test(`reads report sections with Setext underline ${JSON.stringify(underline)}`, () => {
    assert.deepEqual(evidence([
      'Summary', underline, 'Since #50, `redact` is quadratic.', '',
      'Where', underline, '`bin/capture.mjs:153`.', '',
      'Suggested fix', underline, 'Anchor the `scheme`.',
    ]), ['summary `redact`', 'where `bin/capture.mjs:153`', 'suggested fix `scheme`']);
  });
}

for (const [name, lines, section] of [
  ['multiline title consumes its entire paragraph', ['Earlier text', 'Where', '---'], 'earlier text where'],
  ['blockquote heading', ['> Where', '> ---'], 'where'],
  ['list item heading', ['- Where', '  ==='], 'where'],
  ['unquoted underline after a quotation', ['> Where', '---'], 'actual'],
  ['unindented underline after a list item', ['- Where', '---'], 'actual'],
  ['thematic break after a blank line', ['Where', '', '---'], 'actual'],
  ['spaced thematic break', ['Where', '- - -'], 'actual'],
  ['asterisk thematic break', ['Where', '***'], 'actual'],
  ['indented underline', ['Where', '    ==='], 'actual'],
  ['fenced heading example', ['~~~', 'Where', '===', '~~~'], 'actual'],
  ['indented heading example', ['    Where', '    ---'], 'actual'],
  ['heading inside a comment', ['<!--', 'Where', '---', '-->'], 'actual'],
  ['comment separates title and underline', ['Where', '<!-- hidden -->', '---'], 'actual'],
  ['ATX heading has no pending Setext title', ['## Expected', '---'], 'expected'],
]) {
  test(`distinguishes Setext headings at the ${name} boundary`, () => {
    assert.deepEqual(evidence(['## Actual', ...lines, '`live.mjs:fix`']), [section + ' `live.mjs:fix`']);
  });
}

for (const [name, linked, shown] of [
  ['file before symbol', '[`src/a.mjs:12`](https://host/other.mjs#L80) (`render`)', '`src/a.mjs:12` (`render`)'],
  ['file after symbol and before external lines', '`render` in [`src/a.mjs`](tree/(group)/other) lines 12–15', '`render` in `src/a.mjs` lines 12–15'],
  ['link title and nested path brackets', '[`src/[slug]/a.mjs:12`](<other path> "ignore `bad.mjs:fake` )") (`run`)', '`src/[slug]/a.mjs:12` (`run`)'],
  ['escaped destination parenthesis', '[`render`](path/a\\)b) at `src/a.mjs:12`', '`render` at `src/a.mjs:12`'],
  ['plain prose label in a Summary prefix', 'Since [#50](elsewhere "`bad.mjs:fake`"), `render` stalls.', 'Since #50, `render` stalls.'],
  ['link title contains comment opener', '[docs](url "<!-- literal") and `real`', 'docs and `real`'],
  ['mixed prose and code in label', '[see `render`](other) here', 'see `render` here'],
]) {
  test(`source links retain visible offsets: ${name}`, () => {
    assert.deepEqual([...reportTokens(linked)], [...reportTokens(shown)]);
  });
}

test('a plain linked source coordinate remains one citation at its visible offsets', () => {
  const [block] = reportTokens('See [src/a.mjs#L12-L15](other.mjs#L80) (`render`)', isLinkedCitation);
  assert.equal(block.text, 'See src/a.mjs#L12-L15 (`render`)');
  assert.deepEqual(block.tokens.filter(({ kind }) => kind === 'code').map(({ value, start, end }) =>
    [value, block.text.slice(start, end)]), [
    ['src/a.mjs#L12-L15', 'src/a.mjs#L12-L15'], ['render', '`render`'],
  ]);
});

test('a plain linked source path can take its line range from after the destination', () => {
  const [block] = reportTokens('## Where\n<!-- template\n\nend --> `render` in [src/a.mjs](other.mjs) lines 12–15', isLinkedCitation);
  assert.equal(block.text, '`render` in src/a.mjs lines 12–15');
  const [symbol, file] = block.tokens.filter(({ kind }) => kind === 'code');
  assert.equal(symbol.value, 'render');
  assert.equal(file?.value, 'src/a.mjs');
  assert.equal(block.text.slice(file.end), ' lines 12–15');
});

test('a line annotation after a soft-wrapped plain source link stays adjacent', () => {
  const [block] = reportTokens('`render` in [src/a.mjs](other.mjs)\nlines 12–15', isLinkedCitation);
  const file = block.tokens.find(({ value }) => value === 'src/a.mjs');
  assert.equal(file?.kind, 'code');
  assert.equal(block.text.slice(file.end), ' lines 12–15');
});

test('adjacent linked code spans remain separate after hidden destinations are removed', () => {
  const [block] = reportTokens('[`one`](first)[`two`](second)');
  assert.deepEqual(block.tokens.map(({ kind, value, start, end }) => [kind, value, block.text.slice(start, end)]),
    [['code', 'one', '`one`'], ['code', 'two', '`two`']]);
});

for (const text of [
  '\\[`source`](other.mjs)', '[`source`](unclosed', '`[source](destination)`',
]) {
  test(`leaves literal or malformed link syntax intact: ${text}`, () => {
    assert.equal([...reportTokens(text)][0].text, text);
  });
}
