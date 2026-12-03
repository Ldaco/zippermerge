import assert from 'node:assert/strict';
import test from 'node:test';
import { issueRecords } from '../issue-report.mjs';

const atc = 'dashboard/views/atc.html';
const where = (text) => '## Where\n' + text;
const cite = (file, symbol, line = null) => ({ file, symbol, line });

for (const [label, text, expected] of [
  ['qualified file before symbol', '[src/ui.mjs](elsewhere) (`draw`)', [cite('src/ui.mjs', 'draw')]],
  ['tracked root file after symbol', '`draw` in [ui.mjs](elsewhere)', [cite('ui.mjs', 'draw')]],
  ['compact citation', '[src/ui.mjs:draw](elsewhere)', [cite('src/ui.mjs', 'draw')]],
  ['property with a filename in the destination', '[prState.error](ui.mjs) (`draw`)', []],
]) {
  test(`plain Markdown link label with a ${label}`, () => {
    assert.deepEqual(issueRecords(where(text), new Set(['ui.mjs'])), expected);
  });
}

for (const [name, text, expected] of [
  ['positional abbreviated ranges', '`src/ui.mjs:12:3`, `:22–24`, and `:31` (`open`, `draw`, `close`).',
    [cite('src/ui.mjs', 'open', '12'), cite('src/ui.mjs', 'draw', '22-24'), cite('src/ui.mjs', 'close', '31')]],
  ['separate parenthesized bindings', '`src/ui.mjs:12` (`open`), `22-24` (`draw` and `render`).',
    [cite('src/ui.mjs', 'open', '12'), cite('src/ui.mjs', 'draw', '22-24'), cite('src/ui.mjs', 'render', '22-24')]],
  ['several ranges for one symbol', '`src/ui.mjs:2,5-7,9` (`draw` returns a result).',
    [cite('src/ui.mjs', 'draw', '2'), cite('src/ui.mjs', 'draw', '5-7'), cite('src/ui.mjs', 'draw', '9')]],
  ['prose coordinate list', '`ui.mjs` lines 5, 7–9 and 15 (`open`, `draw`, and `close`).',
    [cite('ui.mjs', 'open', '5'), cite('ui.mjs', 'draw', '7-9'), cite('ui.mjs', 'close', '15')]],
  ['mixed-case line annotation', '`ui.mjs` LINES 2-l5 (`draw`).', [cite('ui.mjs', 'draw', '2-5')]],
  ['ranges of unequal cardinality', '`ui.mjs:1`, `:2` (`open`, `draw`, `close`).',
    ['open', 'draw', 'close'].map((s) => cite('ui.mjs', s))],
  ['sentence boundary', '`ui.mjs:5` (`draw`). `:8` (`wrong`).', [cite('ui.mjs', 'draw', '5')]],
  ['numeric examples in a description', '`ui.mjs:1` (the example returns `2` (`fallback`)).', []],
  ['file substitution', '`a.mjs:1` (`first`), `b.mjs:2` (`second`), `:3` (`third`).',
    [cite('a.mjs', 'first', '1'), cite('b.mjs', 'second', '2'), cite('b.mjs', 'third', '3')]],
  ['coordinated prefix before prose', '`bin/config.mjs:45-48`: `REPO`, `ROOT`, and `REPO_COMMON` default to `empty`.',
    ['REPO', 'ROOT', 'REPO_COMMON'].map((s) => cite('bin/config.mjs', s, '45-48'))],
  ['adjacent oriented pairs', '`a.mjs:1`: `first`, `second` @ `b.mjs:2`.',
    [cite('a.mjs', 'first', '1'), cite('b.mjs', 'second', '2')]],
  ['coordinated symbols before in', '`first` and `second` in `a.mjs:8`.',
    [cite('a.mjs', 'first', '8'), cite('a.mjs', 'second', '8')]],
  ['coordinated symbols before at', '`second`, `first`, and\n`third` at `a.mjs:8,12,20`.',
    [cite('a.mjs', 'second', '8'), cite('a.mjs', 'first', '12'), cite('a.mjs', 'third', '20')]],
  ['coordinated symbols before parentheses', '`first`, `second` (`a.mjs:8`).',
    [cite('a.mjs', 'first', '8'), cite('a.mjs', 'second', '8')]],
  ['adjacent groups in opposite orientations', '`a.mjs:1`: `first`, `second` and `third` @ `b.mjs:2`.',
    [cite('a.mjs', 'first', '1'), cite('b.mjs', 'second', '2'), cite('b.mjs', 'third', '2')]],
  ['completed groups in opposite orientations', '`a.mjs:1`: `first` and `second`, `third` and `fourth` in `b.mjs:2`.',
    [cite('a.mjs', 'first', '1'), cite('a.mjs', 'second', '1'), cite('b.mjs', 'third', '2'), cite('b.mjs', 'fourth', '2')]],
  ['comma attaches the first symbol to the preceding file', '`a.mjs:1`, `first`, `second` and `third` in `b.mjs:2`.',
    [cite('a.mjs', 'first', '1'), cite('b.mjs', 'second', '2'), cite('b.mjs', 'third', '2')]],
  ['forward list ends at its conjunction', '`a.mjs:1`: `first` and `second`, `sample` is just an example.',
    [cite('a.mjs', 'first', '1'), cite('a.mjs', 'second', '1')]],
  ['separate preposed groups', '`one` and `two` in `a.mjs:1`; `three` and `four` in `b.mjs:2`.',
    [cite('a.mjs', 'one', '1'), cite('a.mjs', 'two', '1'), cite('b.mjs', 'three', '2'), cite('b.mjs', 'four', '2')]],
  ['prose interrupts a preposed list', '`first` is mentioned elsewhere. `second` in `b.mjs:2`.',
    [cite('b.mjs', 'second', '2')]],
  ['enclosing function around a quoted expression', '`a.mjs:11` (`items.slice(0, 6)` in `shapeItems`).',
    [cite('a.mjs', 'shapeItems', '11')]],
  ['enclosing function after a soft wrap', '`a.mjs:11` (`items.slice(0, 6)`\nin `shapeItems`).',
    [cite('a.mjs', 'shapeItems', '11')]],
  ['property belongs to enclosing function', '`a.mjs:11` (`items.length` in `shapeItems`).',
    [cite('a.mjs', 'shapeItems', '11')]],
  ['indexed property belongs to enclosing function', '`a.mjs:11` (`items[0].name` in `shapeItems`).',
    [cite('a.mjs', 'shapeItems', '11')]],
  ['enclosing-function evidence requires a located outer file', '`pkg/a.mjs` (`items.slice(0, 6)` in `shapeItems`).', []],
  ['a located file inside parentheses is a file', '`a.mjs:11` (`b.mjs:3` in `shapeItems`).', []],
  ['unrelated discussion in parentheses', '`a.mjs:11` (`items.slice(0, 6)` is compared with `shapeItems`).', []],
  ['a second file is not an enclosing symbol', '`a.mjs:11` (`items.slice(0, 6)` in `lib/b.mjs:12`).', []],
  ['trailing description in parentheses', '`ui.mjs:12` (`open`, `draw`; see `other` for details).',
    ['open', 'draw'].map((s) => cite('ui.mjs', s, '12'))],
  ['CSS class', '`.tbl-th` in `dashboard/views/atc.html:208`', [cite(atc, '.tbl-th', '208')]],
  ['custom property', '`--text-3` at `dashboard/views/atc.html:12`', [cite(atc, '--text-3', '12')]],
  ['selector list', '`dashboard/views/atc.html:20` (`#scope`, `.bar`, and `--text-3`)',
    ['#scope', '.bar', '--text-3'].map((s) => cite(atc, s, '20'))],
]) {
  test(name, () => assert.deepEqual(issueRecords(where(text)), expected));
}

for (const file of ['app/[slug]/page.tsx', 'app/(docs)/[...parts]/page.tsx', 'src/routes/+page.svelte']) {
  test(`route citations and fingerprints agree for ${file}`, () => {
    const marker = `<!-- zm-fp: ${file}:Page+load:report -->`;
    assert.deepEqual(issueRecords(marker), [cite(file, 'Page'), cite(file, 'load')]);
    assert.deepEqual(issueRecords(where(`\`${file}:3\` (\`Page\`, \`load\`)`)),
      [cite(file, 'Page', '3'), cite(file, 'load', '3')]);
  });
}

test('a directed CSS citation can name a class even when the tree is unavailable', () => {
  assert.deepEqual(issueRecords(where('`.tbl-th` in `ui.html:5`'), { has: () => undefined }),
    [cite('ui.html', '.tbl-th', '5')]);
});

test('a tracked root file inside parentheses is a file', () => {
  const body = where('`a.mjs:11` (`items.length` in `shapeItems`).');
  assert.deepEqual(issueRecords(body, new Set(['items.length'])), []);
});

test('a compact citation keeps every explicitly listed line', () => {
  assert.deepEqual(issueRecords(where('`ui.html:.tabs:2,5-7,9`')),
    ['2', '5-7', '9'].map((line) => cite('ui.html', '.tabs', line)));
});

for (const [label, summary, files, expected] of [
  ['Since an issue', 'Since #50, `render` stalls.', '`src/ui.mjs:12`', [cite('src/ui.mjs', 'render')]],
  ['After an issue without a comma', 'After #50 `render` stalls.', '`src/ui.mjs:12`', [cite('src/ui.mjs', 'render')]],
  ['After a PR', 'After PR #50,\n`render` stalls.', '`src/ui.mjs:12`', [cite('src/ui.mjs', 'render')]],
  ['two Where files', 'Since #50, `render` stalls.', '`a.mjs:1` and `b.mjs:2`', []],
  ['an earlier sentence', 'We tested the fix. Since #50, `render` stalls.', '`src/ui.mjs:12`', []],
  ['an incidental citation', 'Since #50, the logs mention `render`.', '`src/ui.mjs:12`', []],
  ['unrelated opening prose', 'Since the examples mention `render`, startup stalls.', '`src/ui.mjs:12`', []],
  ['a setup command', 'Since #50, `src/ui.mjs render` loads the example.', '`src/ui.mjs:12`', []],
]) {
  test(`Summary subject after a reference (${label})`, () => {
    assert.deepEqual(issueRecords(`## Summary\n${summary}\n\n## Where\n${files}`), expected);
  });
}

for (const [label, passage, expected] of [
  ['named failure after a file', '`src/queue.mjs:40–50` handles retries. `refresh` drops errors.',
    [cite('src/queue.mjs', 'refresh')]],
  ['named failure after a cited symbol', '`src/queue.mjs:40` (`schedule`). `refresh` swallows errors.',
    [cite('src/queue.mjs', 'schedule', '40'), cite('src/queue.mjs', 'refresh')]],
  ['explicit local line', '`src/queue.mjs:40` handles retries. `refresh` returns at line 53 on error.',
    [cite('src/queue.mjs', 'refresh', '53')]],
  ['approximate parenthetical line after a named path', '`src/router.mjs` receives requests. `check` (~line 15) checks hosts.',
    [cite('src/router.mjs', 'check', '15')]],
  ['passive predicate with explicit lines', '`src/queue.mjs:40` handles retries. `VALID` is applied only at lines 3 and 12.',
    [cite('src/queue.mjs', 'VALID', '3'), cite('src/queue.mjs', 'VALID', '12')]],
  ['coordinated subjects with their own lines', '`src/queue.mjs:40` handles retries. `start` (line 8) and `stop` (lines 16–18) report the status.',
    [cite('src/queue.mjs', 'start', '8'), cite('src/queue.mjs', 'stop', '16-18')]],
  ['soft-wrapped local range', '`src/queue.mjs:40` handles retries. `finish` exits at\nlines 51–53.',
    [cite('src/queue.mjs', 'finish', '51-53')]],
  ['next file takes over', '`a.mjs:4` handles input. `read` drops errors. `b.mjs:8` handles output. `write` returns at line 12.',
    [cite('a.mjs', 'read'), cite('b.mjs', 'write', '12')]],
  ['named source path takes over', '`a.mjs:4` handles input. In `pkg/b.mjs`, the worker waits. `write` drops errors.',
    [cite('pkg/b.mjs', 'write')]],
  ['MIME type stays in the description', '`a.mjs:4` emits `application/json`. `write` drops errors.',
    [cite('a.mjs', 'write')]],
  ['URL and code stay in the description', '`a.mjs:4` logs `https://example.org/path` and calls `format(req/body)`. `write` drops errors.',
    [cite('a.mjs', 'write')]],
  ['no file context', '`refresh` drops errors.', []],
  ['new paragraph', '`a.mjs:4` handles input.\n\n`refresh` drops errors.', []],
  ['new list item', '- `a.mjs:4` handles input.\n- `refresh` returns at line 12.', []],
  ['new section', '`a.mjs:4` handles input.\n## Examples\n`refresh` drops errors.', []],
  ['unrelated prose', '`a.mjs:4` handles input. Logs mention `refresh` when an unrelated process drops errors.', []],
  ['a quoted phrase', '`a.mjs:4` handles input. `refresh` prints `drops errors`.', []],
  ['negated failure', '`a.mjs:4` handles input. `refresh` never drops errors.', []],
  ['negated local line', '`a.mjs:4` handles input. `refresh` is not at line 12.', []],
  ['a line belonging to a new sentence', '`a.mjs:4` handles input. `refresh` runs. The error is at line 12.', []],
  ['incidental value', '`a.mjs:4` handles input. The result is `unknown` (line 12).', []],
  ['incidental line in the same sentence', '`a.mjs:4` handles input. `read` mentions a separate process that returns at line 12.', []],
  ['next step has its own local range', '`a.mjs:4` handles input, then `lookup` (lines 11–14) selects an owner.',
    [cite('a.mjs', 'lookup', '11-14')]],
  ['then begins a sentence', '`a.mjs:4` handles input. Then `lookup` (line 11) selects an owner.',
    [cite('a.mjs', 'lookup', '11')]],
  ['then with intervening words', '`a.mjs:4` handles input, then the log displays `value` (line 11).', []],
  ['then without the attached line', '`a.mjs:4` handles input, then `lookup` returns at line 11.', []],
  ['incidental then', '`a.mjs:4` handles input. Back then `value` (line 11) was optional.', []],
  ['quoted then', '`a.mjs:4` prints `then` before `value` (line 11).', []],
]) {
  test(`Where passage file context (${label})`, () => {
    assert.deepEqual(issueRecords(where(passage)), expected);
  });
}

test('passage additions retain a separately corroborated opening Summary subject', () => {
  const body = '## Summary\n`write` loses a record.\n\n## Where\n`a.mjs:4` handles input. `retry` (line 11) reports a failure.';
  assert.deepEqual(issueRecords(body), [cite('a.mjs', 'write'), cite('a.mjs', 'retry', '11')]);
});

const unknownTree = { has: () => undefined };
for (const [label, body, paths, expected] of [
  ['absent property preserves the file', where('`src/service.mjs:4` reads input. `state.error` stores details. `refresh` drops errors.'),
    new Set(), [cite('src/service.mjs', 'refresh')]],
  ['unknown property preserves the file', where('`src/service.mjs:4` reads input. `state.error` stores details. `refresh` drops errors.'),
    unknownTree, [cite('src/service.mjs', 'refresh')]],
  ['tracked dotted filename replaces the file', where('`src/service.mjs:4` reads input. `state.error` stores details. `refresh` drops errors.'),
    new Set(['state.error']), [cite('state.error', 'refresh')]],
  ['absent property cannot supply an adjacent file', where('`state.error` (`refresh`).'), new Set(), []],
  ['unknown property cannot supply an in-binding file', where('`refresh` in `state.error`.'), unknownTree, []],
  ['absent property cannot supply a Summary file', '## Summary\n`refresh` stalls.\n\n## Where\n`state.error` stores details.', new Set(), []],
  ['absent property does not add a second Summary file', '## Summary\n`refresh` stalls.\n\n## Where\n`src/service.mjs:4` reads `state.error`.',
    new Set(), [cite('src/service.mjs', 'refresh')]],
  ['absent property cannot invent a command file', '## Summary\n`state.error refresh` fails.', new Set(), []],
  ['bare command file corroborated by a citation', '## Summary\n`worker.mjs refresh` fails.\n\n## Where\n`worker.mjs:4`.',
    unknownTree, [cite('worker.mjs', 'refresh')]],
  ['explicit relative path supplies the file', where('`refresh` in `./state.error`.'), new Set(), [cite('state.error', 'refresh')]],
  ['line-backed dotted filename supplies the file', where('`refresh` in `state.error:12`.'), new Set(), [cite('state.error', 'refresh', '12')]],
  ['compact citation supplies the file', where('`state.error:refresh`.'), new Set(), [cite('state.error', 'refresh')]],
  ['explicit marker supplies the file', '<!-- zm-fp: state.error:refresh:details -->', new Set(), [cite('state.error', 'refresh')]],
]) {
  test(`bare dotted name (${label})`, () => {
    assert.deepEqual(issueRecords(body, paths), expected);
  });
}
