import assert from 'node:assert/strict';
import test from 'node:test';
import { issueRecords } from '../issue-report.mjs';

const atc = 'dashboard/views/atc.html';
const where = (text) => '## Where\n' + text;
const cite = (file, symbol, line = null) => ({ file, symbol, line });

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

test('a compact citation keeps every explicitly listed line', () => {
  assert.deepEqual(issueRecords(where('`ui.html:.tabs:2,5-7,9`')),
    ['2', '5-7', '9'].map((line) => cite('ui.html', '.tabs', line)));
});
