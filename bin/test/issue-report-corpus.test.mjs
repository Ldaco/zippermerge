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
const dashboard = (symbol, line) => record('dashboard/index.html', symbol, line);
const workspace = (symbol) => record('dashboard/views/workspace.html', symbol);
const server = (symbol, line) => record('dashboard/server.mjs', symbol, line);
const atc = (symbol, line) => record('dashboard/views/atc.html', symbol, line);
const timeline = (symbol, line) => record('dashboard/views/timeline.html', symbol, line);
const graph = (symbol) => record('dashboard/views/graph.html', symbol);
const guard = (symbol, line) => record('bin/guard.mjs', symbol, line);
const capture = (symbol, line) => record('bin/capture.mjs', symbol, line);
const config = (symbol, line) => record('bin/config.mjs', symbol, line);
const nudge = (symbol) => record('bin/pr-nudge.mjs', symbol);

// Only locations usable for matching belong here. A bare line reference alone
// does not tell us which symbol to assign that line to.
const expected = new Map([
  [1, [chat('max_main_migration', '93-104'), chat('migration', '322'), chat('claim-number', '339')]],
  [2, [chat('claim-number', '337-343'), chat('max_claimed_migration', '106-115'), chat('migration', '323')]],
  [3, [chat('claim_body', '140-142')]],
  [4, [server('httphandler'), server('handlePost', '1262')]],
  [5, [server('handlepost')]],
  [6, [atc('sessioncolor')]],
  [7, [atc('drawscope'), atc('shapeSectors', '165'), atc('byOwner', '247-258')]],
  [8, [dashboard('onKey', '125-137')]],
  [9, [chat('new'), chat('do_post', '71')]],
  [10, [chat('new')]],
  [11, [guard('findcommit')]],
  [12, [guard('tokenize')]],
  [13, [guard('findcommit')]],
  [14, [guard('evaluate')]],
  [15, [chat('config-env-parse')]],
  [16, [guard('evaluate'), guard('reservationChecks', '173')]],
  [17, [guard('globToRegExp', '134'), server('globToRegex', '1196-1199')]],
  [18, [chat('lock-reserve'), chat('field', '49-57')]],
  [19, [chat('unlock')]],
  [20, [chat('new')]],
  [21, [chat('break'), chat('unlock', '376-378')]],
  [22, [config('REPO', '21'), ...['203', '260', '550', '553', '913'].map((line) => server('MAIN_REPO', line))]],
  [23, [server('computeTimeline', '509-517')]],
  [24, [record('prompt.md', 'slug-placeholders')]],
  [25, [timeline('mqlandedrow'), timeline('mqLocalHM', '241')]],
  [26, [server('buildlog'), timeline('answered', '352')]],
  [27, [capture('redact', '95-114')]],
  [28, [capture('tokensOf', '133-142'), capture('classifySegment', '148-200'), capture('segmentsOf', '128-130')]],
  [29, [capture('positionals', '144')]],
  [30, [capture('inferSlug', '216-234')]],
  [31, [capture('shellSegments', '242-291'), capture('extractChatSlug', '242-291'), capture('learnIdentity', '302-321')]],
  [32, [capture('tailLines', '338-345'), capture('collisionContext', '347-381')]],
  [33, [nudge('threadinfo')]],
  [34, [server('trialmerge')]],
  [35, [server('buildlandingorder')]],
  [36, [server('CI_RANK', '805-843'), server('landingRank', '805-843'), server('landingSuggestion', '805-843')]],
  [37, [server('buildmergequeue')]],
  [38, [server('refreshprs')]],
  [39, [server('refreshmqnudge'), server('MQ_NUDGE_EVERY_MS', '1340-1390'),
    server('MQ_MERGED_EVERY_MS', '1340-1390'), server('refreshMqMerged')]],
  [40, [nudge('main')]],
  [52, [dashboard('.tabs')]],
  [53, [dashboard('onkey')]],
  [54, [dashboard('opencomposer')]],
  [55, [dashboard('--text-3')]],
  [56, [graph('createg')]],
  [57, [dashboard('.modal')]],
  [58, [dashboard('shared-visual-tokens')]],
  [59, [graph('renderinspector')]],
  [60, [dashboard('color-scheme')]],
  [61, [dashboard('poll')]],
  [62, [graph('graphpane')]],
  [63, [dashboard('forced-colors')]],
  [64, [graph('enddrag')]],
  [65, [dashboard('toast')]],
  [66, [graph('poll')]],
  [67, [workspace('pallist')]],
  [68, [graph('chiptog')]],
  [69, [workspace('.back')]],
  [70, [graph('buildlegend')]],
  [71, [dashboard('cmpkind')]],
  [72, [graph('mergequeuesection')]],
  [73, [graph('renderchips')]],
  [74, [atc('openPr', '186'), atc('drawSequence', '292-323'), atc('drawLanded', '325-339')]],
  [75, [graph('mqsummary')]],
  // These reports list more symbols than ranges, or vice versa. The file is
  // explicit, but the author didn't assign a particular line to each name.
  [76, [atc('scope'), atc('#scope'), atc('shapeSectors'), atc('drawScope'), atc('blip')]],
  [77, [atc('drawscope'), atc('status_fill'), atc('.sectsub'), atc('blip')]],
  [78, [atc('grid'), atc('seq'), atc('#grid'), atc('#right')]],
  [79, [atc('pollstat'), atc('#pollstat'), atc('#loading'), atc('render'), atc('poll')]],
  [80, [atc('shapequeue')]],
  [81, [atc('drawScope', '225-257'), atc('blip', '270-273')]],
  [82, [atc('riderCount', '155-157'), atc('blip', '263-273'), atc('drawSequence', '305-309')]],
  [83, [timeline('rendertimeline')]],
  [84, [timeline('renderdetail')]],
  [85, [timeline('timeline-labels')]],
  [86, [timeline('rendertimeline')]],
  [87, [timeline('rendertimeline')]],
  [88, [timeline('bindmarkers')]],
  [89, [timeline('setpoll')]],
  [90, [timeline('lanelist')]],
  [91, [dashboard('.bar')]],
  [92, [workspace('attrow'), workspace('rich'), workspace('sessioncard')]],
  [93, [workspace('rendermain'), workspace('renderall')]],
  [94, [workspace('.tbl-th-button')]],
  [95, [workspace('worktreesview'), workspace('activityview')]],
  [96, [dashboard('poll')]],
  [97, [workspace('.top'), workspace('.tbl-th')]],
  [98, [dashboard('show')]],
  [99, [workspace('renderfoot'), workspace('activityview')]],
  [100, [workspace('.app')]],
  [101, [workspace('histogram')]],
  [102, [timeline('header')]],
  [103, [workspace('addcapped'), workspace('mqqueuerow'), workspace('mqlandedbody')]],
  [104, [dashboard('poll')]],
  [105, [workspace('renderside'), workspace('attrow')]],
  [106, [dashboard('poll')]],
  [107, [workspace('slugchip'), workspace('attrow')]],
  [108, [graph('renderall')]],
  [109, [workspace('prline'), workspace('mqqueuerow')]],
  [110, [dashboard('sendpost')]],
  [111, [dashboard('.stage')]],
  [112, []],
  [113, [record('bin/shell-parse.mjs', 'tokenizer')]],
  [114, []],
  [115, [record('bin/pr-ready.mjs', 'merge-readiness')]],
  [116, []],
  [117, [record('.github/pull_request_template.md', 'pr-template')]],
  [118, [capture('heavy-run-lock')]],
  [119, [chat('new-marker'), chat('new')]],
  [124, [guard('inferSlug', '203-204')]],
  [125, [capture('SLUG_RE', '294'), capture('SLUG_RE', '327')]],
  [126, [server('refreshMqMerged', '1347')]],
  [127, [chat('warn_overlaps', '122-138')]],
  [128, [chat('excl_write'), chat('migration', '325-329'), chat('claim-number', '343'), chat('lock', '358')]],
  [129, [chat('archive')]],
  [130, []],
  [131, [timeline('ask-reconcile')]],
  [133, [guard('MIG_RE', '14')]],
  [134, [config('REPO', '45-48'), config('REPO_COMMON', '45-48')]],
  [135, []],
  [136, [chat('do_post', '140-155'), chat('new', '428-429')]],
  [137, []],
  [138, [capture('redact')]],
  [149, []],
  [150, [record('bin/test/ux-foundation.test.mjs', 'dark-graph-bars')]],
  [156, []],
  [159, [chat('excl_write', '273'), chat('archive', '576'), chat('board', '465')]],
  [163, []],
  [164, []],
  [169, []],
  [173, []],
  [174, []],
  [175, []],
  [176, []],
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

function setextHeadings(body, underline) {
  return body.replace(/^## (Summary|Where)[ \t]*\r?$/gm, (_, title) => `\n${title}\n${underline}`);
}

function* variants(body) {
  yield ['original', body];
  const setext = setextHeadings(body, '---');
  if (setext !== body) yield ['Setext section headings', setext];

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

for (const [older, newer, shared] of [
  [27, 138, 'bin/capture.mjs:redact'],
  [39, 126, 'dashboard/server.mjs:refreshmqmerged'],
]) {
  test(`historical issues #${older} and #${newer} share ${shared}`, () => {
    const keys = (number, underline) => {
      const { body } = reports.find((r) => r.number === number);
      return issueRecords(underline ? setextHeadings(body, underline) : body)
        .map(({ file, symbol }) => `${file}:${symbol.toLowerCase()}`);
    };
    for (const underline of [null, '===', '---']) {
      const earlier = keys(older, underline);
      assert.deepEqual(keys(newer, underline).filter((key) => earlier.includes(key)), [shared], underline);
    }
  });
}

const grouped = '(`CI_RANK`, `landingRank`, `landingSuggestion`)';
const atcPositions = '`dashboard/views/atc.html:186`, `:292–323`, `:325–339` (`openPr`, `drawSequence`, `drawLanded`)';
const linkedCapture = '[`bin/capture.mjs:95-114`](https://example.org/src/capture.mjs#L95-L114)';
const originalProperty = 'The first error goes to `prState.error` (line 771).';
const reorderedProperty = '`prState.error` holds the first error (line 771).';
for (const [number, label, before, after] of [
  [27, 'linked filename first', '`bin/capture.mjs:95-114` (`redact`)', linkedCapture + ' (`redact`)'],
  [27, 'linked filename last', '`bin/capture.mjs:95-114` (`redact`)', '`redact` in ' + linkedCapture],
  [36, 'group order', grouped, '(`landingSuggestion`, `CI_RANK`, `landingRank`)'],
  [36, 'final conjunction', grouped, '(`CI_RANK`, `landingRank`, and `landingSuggestion`)'],
  [36, 'soft-wrapped group', grouped, '(`CI_RANK`,\n `landingRank`,\n `landingSuggestion`)'],
  [127, 'soft-wrapped citation', '`warn_overlaps`, `chat.sh:122-138`', '`warn_overlaps`,\n`chat.sh:122-138`'],
  [97, 'reordered CSS group', ':.top+.tbl-th:', ':.tbl-th+.top:'],
  [97, 'repeated CSS component', ':.top+.tbl-th:', ':.top+.tbl-th+.top:'],
  [74, 'positional range and symbol order', atcPositions,
    '`dashboard/views/atc.html:325–339`, `:186`, `:292–323` (`drawLanded`, `openPr`, `drawSequence`)'],
  [82, 'soft-wrapped range list', '`:263–273`, `:305–309`', '`:263–273`,\n`:305–309`'],
  [134, 'soft-wrapped conjunction', '`REPO` and `REPO_COMMON`', '`REPO` and\n`REPO_COMMON`'],
  [124, 'soft-wrapped then clause', 'then `inferSlug` (lines 203-204)', 'then\n`inferSlug` (lines 203–204)'],
  [126, 'sentence-initial property', originalProperty, reorderedProperty],
]) {
  test(`#${number} keeps its records with a different ${label}`, () => {
    const { body } = reports.find((report) => report.number === number);
    assert.ok(body.includes(before), 'mutation must change the fixture');
    assert.deepEqual(sorted(issueRecords(body.replace(before, after))), sorted(expected.get(number)));
  });
}

test('reordering the property sentence in #126 preserves the shared #39 location', () => {
  const older = reports.find((r) => r.number === 39).body;
  const newer = reports.find((r) => r.number === 126).body;
  assert.ok(newer.includes(originalProperty));
  const shared = (a, b) => a.file === b.file && a.symbol === b.symbol;
  for (const paths of [new Set(), { has: () => undefined }]) {
    const earlier = issueRecords(older, paths);
    for (const body of [newer, newer.replace(originalProperty, reorderedProperty)]) {
      assert.deepEqual(issueRecords(body, paths).filter((r) => earlier.some((other) => shared(r, other))),
        [server('refreshMqMerged', '1347')]);
    }
  }
});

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
    assert.deepEqual(sorted(issueRecords(body)), sorted(symbols.map((symbol) => dashboard(symbol))));
  });
}
