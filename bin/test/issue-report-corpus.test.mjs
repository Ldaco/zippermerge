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
  [103, [workspace('addcapped'), workspace('mqqueuerow'), workspace('mqlandedbody')]],
  [119, [chat('new-marker'), chat('new')]],
  [127, [chat('warn_overlaps', '122-138')]],
  [133, [record('bin/guard.mjs', 'MIG_RE', '14')]],
  [136, [chat('do_post', '140-155'), chat('new', '428-429')]],
]);

function sorted(records) {
  const key = ({ file, symbol, line }) => JSON.stringify([file, symbol, line]);
  return [...records].sort((a, b) => key(a).localeCompare(key(b)));
}

test('every historical report has exactly one set of expected records', () => {
  const numeric = (a, b) => a - b;
  assert.deepEqual(reports.map(({ number }) => number).sort(numeric), [...expected.keys()].sort(numeric));
});

function* variants(body) {
  yield ['original', body];

  // These historical reports all open with Summary followed by Where.
  const sections = body.split(/(?=^## )/m);
  assert.match(sections[0], /^## Summary\n/);
  assert.match(sections[1], /^## Where\n/);
  yield ['Where before Summary', [sections[1], sections[0], ...sections.slice(2)].join('')];

  // Four backticks keep the triple-backtick reproduction in #20 inside the copy.
  yield ['fenced copy', [
    '````markdown',
    '<!-- zm-fp: examples/fence.mjs:fromFence:copied -->',
    body,
    '````',
    '',
    body,
  ].join('\n')];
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
      assert.deepEqual(sorted(issueRecords(variant)), wanted, label);
    }
  });
}

const grouped = '(`CI_RANK`, `landingRank`, `landingSuggestion`)';
for (const [number, label, before, after] of [
  [36, 'group order', grouped, '(`landingSuggestion`, `CI_RANK`, `landingRank`)'],
  [36, 'soft-wrapped group', grouped, '(`CI_RANK`,\n `landingRank`,\n `landingSuggestion`)'],
  [127, 'soft-wrapped citation', '`warn_overlaps`, `chat.sh:122-138`', '`warn_overlaps`,\n`chat.sh:122-138`'],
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
