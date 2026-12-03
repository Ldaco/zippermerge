import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { issueRecords } from '../issue-report.mjs';

const fixtures = new URL('./fixtures/', import.meta.url);
const reports = readdirSync(fixtures)
  .filter((name) => /^issue-duplicates-.*\.json$/.test(name))
  .flatMap((name) => JSON.parse(readFileSync(new URL(name, fixtures), 'utf8')));

function record(file, symbol, line = null) {
  return { file, symbol, line };
}

const chat = (symbol, line) => record('chat.sh', symbol, line);
const dashboard = (symbol) => record('dashboard/index.html', symbol);
const workspace = (symbol) => record('dashboard/views/workspace.html', symbol);
const server = (symbol, line) => record('dashboard/server.mjs', symbol, line);

// Only locations usable for matching belong here. A bare line reference alone
// does not tell us which symbol to assign that line to.
const expected = new Map([
  [1, [chat('max_main_migration', '93-104'), chat('migration', '322'), chat('claim-number', '339')]],
  [2, [chat('claim-number', '337-343'), chat('max_claimed_migration', '106-115'), chat('migration', '323')]],
  [9, [chat('new'), chat('do_post', '71')]],
  [20, [chat('new')]],
  [21, [chat('break'), chat('unlock', '376-378')]],
  [24, [record('prompt.md', 'slug-placeholders')]],
  [36, [server('CI_RANK', '805-843'), server('landingRank', '805-843'), server('landingSuggestion', '805-843')]],
  [52, [dashboard('.tabs')]],
  [55, [dashboard('--text-3')]],
  [57, [dashboard('.modal')]],
  [69, [workspace('.back')]],
  [91, [dashboard('.bar')]],
  [94, [workspace('.tbl-th-button')]],
  [97, [workspace('.top'), workspace('.tbl-th')]],
  [100, [workspace('.app')]],
  [103, [workspace('addcapped'), workspace('mqqueuerow'), workspace('mqlandedbody')]],
  [111, [dashboard('.stage')]],
  [119, [chat('new-marker'), chat('new')]],
  [127, [chat('warn_overlaps', '122-138')]],
  [129, [chat('archive')]],
  [133, [record('bin/guard.mjs', 'MIG_RE', '14')]],
  [136, [chat('do_post', '140-155'), chat('new', '428-429')]],
  [159, [chat('excl_write', '273'), chat('archive', '576'), chat('board', '465')]],
]);

function sorted(records) {
  const key = ({ file, symbol, line }) => JSON.stringify([file, symbol, line]);
  return [...records].sort((a, b) => key(a).localeCompare(key(b)));
}

test('every historical report has exactly one set of expected records', () => {
  const numeric = (a, b) => a - b;
  assert.deepEqual(reports.map(({ number }) => number).sort(numeric), [...expected.keys()].sort(numeric));
});

test('replays every standalone marker in issue-fingerprint-history.json', () => {
  const history = JSON.parse(readFileSync(new URL('issue-fingerprint-history.json', fixtures), 'utf8'));
  const topics = new Set([114, 116]);
  assert.ok(history.length > 0);
  for (const [number, payload] of history) {
    const [file, group] = payload.split(':');
    const wanted = topics.has(number) ? [] : group.split('+').map((symbol) => record(file, symbol));
    const actual = issueRecords(`<!-- zm-fp: ${payload} -->`, new Set());
    assert.deepEqual(sorted(actual), sorted(wanted), `issue-fingerprint-history.json #${number}: ${payload}`);
  }
});

function* variants(body) {
  yield ['original', body];

  // Swap two complete sections, preserving any introductory text before them.
  const sections = body.split(/(?=^## )/m);
  const first = sections.findIndex((section) => section.startsWith('## '));
  if (first >= 0 && first + 1 < sections.length) {
    const second = sections[first + 1];
    sections[first + 1] = sections[first];
    sections[first] = second.trimEnd() + '\n\n';
    yield ['reordered sections', sections.join('')];
  }

  // Four backticks keep the triple-backtick reproduction in #20 inside the copy.
  yield ['fenced copy', [
    '````markdown',
    '<!-- zm-fp: examples/fence.mjs:fromFence:copied -->',
    body,
    '````',
    '',
    body,
  ].join('\n')];
  const indented = body.split('\n').map((line) => '    ' + line).join('\n');
  yield ['indented copy', indented + '\n\n' + body];
  yield ['HTML comment', [
    '<!-- Archived example',
    '## Where',
    '`examples/comment.mjs:40` (`fromComment`).',
    '-->',
    '',
    body,
  ].join('\n')];

  const colonLine = /`([\w./-]+):(\d+)(?:-(\d+))?`/g;
  const editor = body.replace(colonLine, (_, file, first, last) =>
    `\`${file}#L${first}${last ? `-L${last}` : ''}\``);
  if (editor !== body) yield ['editor line anchors', editor];
  const prose = body.replace(colonLine, (_, file, first, last) =>
    `\`${file}\` ${last ? `lines ${first}–${last}` : `line ${first}`}`);
  if (prose !== body) yield ['prose line numbers', prose];
}

for (const { number, body } of reports) {
  test(`historical location records for #${number}`, () => {
    const wanted = sorted(expected.get(number));
    for (const [label, variant] of variants(body)) {
      if (label !== 'original') assert.notEqual(variant, body, label);
      assert.deepEqual(sorted(issueRecords(variant)), wanted, label);
    }
  });
}

const grouped = '(`CI_RANK`, `landingRank`, `landingSuggestion`)';
for (const [number, label, before, after] of [
  [36, 'group order', grouped, '(`landingSuggestion`, `CI_RANK`, `landingRank`)'],
  [36, 'final conjunction', grouped, '(`CI_RANK`, `landingRank`, and `landingSuggestion`)'],
  [36, 'soft-wrapped group', grouped, '(`CI_RANK`,\n `landingRank`,\n `landingSuggestion`)'],
  [127, 'soft-wrapped citation', '`warn_overlaps`, `chat.sh:122-138`', '`warn_overlaps`,\n`chat.sh:122-138`'],
  [97, 'reordered CSS group', ':.top+.tbl-th:', ':.tbl-th+.top:'],
  [97, 'repeated CSS component', ':.top+.tbl-th:', ':.top+.tbl-th+.top:'],
]) {
  test(`#${number} keeps its records with a different ${label}`, () => {
    const { body } = reports.find((report) => report.number === number);
    assert.ok(body.includes(before), 'mutation must change the fixture');
    assert.deepEqual(sorted(issueRecords(body.replace(before, after))), sorted(expected.get(number)));
  });
}

test('#36 preserves distinct line evidence while coalescing repeated citations and the fingerprint', () => {
  const { body } = reports.find((report) => report.number === 36);
  const citation = '`dashboard/server.mjs:830` (`landingSuggestion`).';
  const variant = body.replace('## Where\n', `## Where\n${citation}\n${citation}\n`);
  const wanted = [...expected.get(36), server('landingSuggestion', '830')];
  assert.deepEqual(sorted(issueRecords(variant)), sorted(wanted));
});

test('a filename in Summary cannot become the symbol on a different Where file', () => {
  const body = '## Summary\n`CLAUDE.md` describes the command.\n\n## Where\n`chat.sh:55`';
  assert.deepEqual(issueRecords(body, new Set(['chat.sh', 'CLAUDE.md'])), []);
});

test('a fenced example in a list cannot contribute a marker or hide the following Where', () => {
  const body = '- ```markdown\n  <!-- zm-fp: fake.mjs:bogus:sample -->\n  ```\n\n## Where\n`real` in `chat.sh:8`';
  assert.deepEqual(issueRecords(body), [chat('real', '8')]);
});

test('an inline comment leaves the surrounding failure statement intact', () => {
  const body = '## Summary\n`tasks/run.sh queue` <!-- platform note --> fails.';
  assert.deepEqual(issueRecords(body), [record('tasks/run.sh', 'queue')]);
});

test('an editor position and a following prose range cannot form a synthetic range', () => {
  const body = '## Where\n`notify` at `lib/check.mjs:24:8` lines 10–14';
  assert.deepEqual(issueRecords(body), [record('lib/check.mjs', 'notify', '24')]);
});

const liveCitation = '`notify` at `lib/check.mjs:12`.';
const liveRecord = record('lib/check.mjs', 'notify', '12');

for (const [label, context, prefix] of [
  ['four spaces', [], '    '],
  ['tab', [], '\t'],
  ['list item', ['- Copied report', ''], '      '],
  ['blockquote', ['> Copied report', '>'], '>     '],
  ['list inside blockquote', ['> - Copied report', '>'], '>       '],
]) {
  test(`an indented code block contributes no locations (${label})`, () => {
    const example = [
      '<!-- zm-fp: examples/copied.mjs:fromExample:copy -->',
      '`fromExample` at `examples/copied.mjs:42`.',
      '## Summary',
    ];
    const body = ['## Where', '', ...context, ...example.map((line) => prefix + line), '', liveCitation];
    assert.deepEqual(issueRecords(body.join('\n')), [liveRecord]);
  });
}

for (const [label, lines] of [
  ['indented paragraph continuation', ['`notify` at', '    `lib/check.mjs:12`.']],
  ['tabbed paragraph continuation', ['`notify` at', '\t`lib/check.mjs:12`.']],
  ['a lazy continuation of a list paragraph', ['- `notify` at', '`lib/check.mjs:12`.']],
  ['a lazy continuation of a quoted paragraph', ['> `notify` at', '`lib/check.mjs:12`.']],
  ['comment opener before a soft wrap in code', ['The literal `<!-- starts', 'here`. ' + liveCitation]],
  ['comment opener after a soft wrap in code', ['The literal `starts', 'with <!-- here`. ' + liveCitation]],
  ['shorter backticks inside a multiline code span', [
    'The example ``names `examples/copied.mjs:bogus`',
    'and <!-- literally``. ' + liveCitation,
  ]],
  ['longer backticks inside a multiline code span', [
    'The example `contains ``double backticks``',
    'and <!-- literally`. ' + liveCitation,
  ]],
  ['a backslash line continuation inside a code span', [
    'The example ``printf %s \\', "'<!--'`` is literal. " + liveCitation,
  ]],
  ['two trailing spaces inside a code span', [
    'The example ``printf %s  ', "'<!--'`` is literal. " + liveCitation,
  ]],
  ['backticks inside a soft-wrapped inline comment', [
    '`notify` <!-- ``copied sample',
    '`examples/copied.mjs:bogus` --> at `lib/check.mjs:12`.',
  ]],
]) {
  test(`Where retains its citation with ${label}`, () => {
    assert.deepEqual(issueRecords(['## Where', ...lines].join('\n')), [liveRecord]);
  });
}

for (const [label, body, paths, wanted] of [
  ['tracked bare file', '## Where\n`Makefile` (`verify`)', ['Makefile'], [record('Makefile', 'verify')]],
  ['untracked bare file', '## Where\n`Makefile` (`verify`)', [], []],
  ['tracked compact citation', '## Where\n`Makefile:verify:7`', ['Makefile'], [record('Makefile', 'verify', '7')]],
  ['untracked compact citation', '## Where\n`Makefile:verify:7`', [], []],
  ['relative path', '## Where\n`./Makefile:7` (`verify`)', [], [record('Makefile', 'verify', '7')]],
  ['qualified path', '## Where\n`pkg/Makefile:7` (`verify`)', [], [record('pkg/Makefile', 'verify', '7')]],
  ['tracked marker', '<!-- zm-fp: Makefile:verify:recipe -->', ['Makefile'], [record('Makefile', 'verify')]],
  ['untracked marker', '<!-- zm-fp: Makefile:verify:recipe -->', [], []],
  ['tracked filename in symbol position', '## Where\n`chat.sh:7`, `Makefile`', ['Makefile'], []],
  ['tracked filename as Summary subject', '## Summary\n`Makefile` changed.\n\n## Where\n`chat.sh:7`', ['Makefile'], []],
]) {
  test(`extensionless location evidence with a ${label}`, () => {
    assert.deepEqual(issueRecords(body, new Set(paths)), wanted);
  });
}

for (const [components, symbols] of [
  ['.tabs+--text-3+onKey', ['.tabs', '--text-3', 'onKey']],
  ['#panel+[aria-expanded]', ['#panel', '[aria-expanded]']],
  ['+.tabs', []],
  ['.tabs++--text-3', []],
  ['.tabs+', []],
]) {
  test(`fingerprint group components ${components}`, () => {
    const body = `<!-- zm-fp: dashboard/index.html:${components}:detail -->`;
    assert.deepEqual(sorted(issueRecords(body)), sorted(symbols.map(dashboard)));
  });
}
