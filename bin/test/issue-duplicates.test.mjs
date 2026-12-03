import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = 'acme/widgets';
const cli = fileURLToPath(new URL('../issue-duplicates.mjs', import.meta.url));
const historicalIssues = JSON.parse(readFileSync(new URL('fixtures/issue-duplicates-round3.json', import.meta.url), 'utf8'));
const [workspaceDisclosures, strayLogFile] = JSON.parse(
  readFileSync(new URL('fixtures/issue-duplicates-round4.json', import.meta.url), 'utf8'),
);
const [lockRace, promptPlaceholders] = JSON.parse(
  readFileSync(new URL('fixtures/issue-duplicates-round5.json', import.meta.url), 'utf8'),
);
const migrationReports = JSON.parse(
  readFileSync(new URL('fixtures/issue-duplicates-round6.json', import.meta.url), 'utf8'),
);
const [landingSuggestion] = JSON.parse(
  readFileSync(new URL('fixtures/issue-duplicates-round10.json', import.meta.url), 'utf8'),
);

const rootFiles = ['CLAUDE.md', 'PROMPT.md', 'chat.sh', 'entry.sh', 'example.sh', 'other.mjs', 'other.sh', 'secondary.sh', 'worker.mjs'];

function issue(number, fingerprint, fields = {}) {
  return { number, state: 'open', body: `## Summary\n\n<!-- zm-fp: ${fingerprint} -->\n`, ...fields };
}

// Historical #9 and #20 had different titles and full fingerprints.
const markerSkips = issue(9, 'chat.sh:new:marker-skips-entries', {
  title: 'Entry posted after a read but sorting below the marker is never shown',
});
const suffixOrder = issue(20, 'chat.sh:new:marker-suffix-order', {
  title: 'Same-second -N log entries sort before the read marker and are never shown',
});

// Relevant excerpts from the historical reports, treated as open for the scan.
const macArchive = {
  number: 129,
  state: 'open',
  body: [
    '## Summary',
    '`archive` computes its cutoff with GNU `date -d`.',
    '',
    '## Where',
    "`chat.sh:399`: `cutoff=$(date -u -d '3 days ago' +%Y%m%dT%H%M%SZ)`, under `set -euo pipefail` (line 5).",
    '',
    '## Steps to reproduce',
    '1. On macOS, run `bash chat.sh archive`.',
  ].join('\n'),
};
const bsdHardening = issue(159, '', {
  body: [
    '## Summary',
    'Non-blocking hardening notes from the independent review of PR #154 (merged), all in `chat.sh`:',
    '',
    '1. **excl_write depends on English error text (`chat.sh` near line 273).** The message varies by locale.',
    '2. **`archive` on BSD (`chat.sh` near line 576).** On macOS `date -d` is the daylight-saving flag.',
    '3. **`board` on BSD (`chat.sh` near line 465).** `date -u -r "$f"` takes seconds on BSD.',
    '',
    '<!-- zm-fp: chat.sh:excl_write-locale-bsd-date -->',
  ].join('\r\n'),
});

function fixture(t, issues, comments = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'zm-issue-duplicates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state.json');
  writeFileSync(state, JSON.stringify({ issues, comments, posts: [] }));
  const mock = path.join(dir, 'gh.mjs');
  writeFileSync(mock, String.raw`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';

    const state = ${JSON.stringify(state)};
    const endpoint = ${JSON.stringify(`repos/${repo}/issues`)};
    childProcess.execFileSync = (command, [api, ...args]) => {
      assert.equal(command, 'gh');
      assert.equal(api, 'api');
      const data = JSON.parse(readFileSync(state, 'utf8'));
      const resource = args[0];
      if (resource === endpoint + '?state=open&sort=created&direction=asc&per_page=100') {
        assert.deepEqual(args.slice(1), ['--paginate', '--slurp']);
        return JSON.stringify(data.issues);
      }
      if (resource === ${JSON.stringify(`repos/${repo}/git/trees/HEAD`)}) {
        assert.deepEqual(args.slice(1), []);
        const files = ${JSON.stringify(rootFiles)};
        return JSON.stringify({ truncated: false, tree: files.map(path => ({ path, type: 'blob' })) });
      }
      const match = /^(.*)\/(\d+)\/comments(\?per_page=100)?$/.exec(resource);
      assert.equal(match?.[1], endpoint, 'unexpected GitHub API endpoint: ' + resource);
      const number = Number(match[2]);
      if (match[3]) {
        assert.deepEqual(args.slice(1), ['--paginate', '--slurp']);
        return JSON.stringify(data.comments[number] ?? [[]]);
      }
      const [method, verb, field, body] = args.slice(1);
      assert.deepEqual([method, verb, field], ['--method', 'POST', '-f']);
      assert.match(body, /^body=possible duplicate of #\d+$/);
      const comment = { body: body.slice(5) };
      (data.comments[number] ??= [[]])[0].push(comment);
      data.posts.push({ number, ...comment });
      writeFileSync(state, JSON.stringify(data));
      return JSON.stringify(comment);
    };
    syncBuiltinESMExports();
  `);
  return {
    run: (...args) => spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, cli, repo, ...args], { encoding: 'utf8' }),
    posts: () => JSON.parse(readFileSync(state, 'utf8')).posts,
  };
}

test('finds #9 and #20 by file and symbol across open-issue pages', (t) => {
  const { run, posts } = fixture(t, [
    [suffixOrder, issue(2, 'chat.sh:new:closed', { state: 'closed' }), issue(3, 'chat.sh:new:pr', { pull_request: {} })],
    [markerSkips, issue(21, 'other.sh:new:different-file'), issue(22, 'chat.sh:post:different-symbol'), issue(23, 'chat.sh:new')],
  ]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#20 possible duplicate of #9 (chat.sh:new)');
  assert.deepEqual(posts(), []);
});

test('finds #103 and #109 through a shared symbol in grouped fingerprints', (t) => {
  const { run } = fixture(t, [[
    issue(109, 'dashboard/views/workspace.html:prline+mqqueuerow:visual-hierarchy'),
    issue(103, 'dashboard/views/workspace.html:addcapped+mqqueuerow+mqlandedbody:disclosure-state'),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#109 possible duplicate of #103 (dashboard/views/workspace.html:mqqueuerow)');
});

test('keeps #10 as a candidate even when #9 shares the location', (t) => {
  const truncatedEntry = issue(10, 'chat.sh:new:head-truncation', {
    title: 'chat.sh new: entries truncated to 25 lines with no notice, marker advances',
  });
  const repeatTruncation = issue(11, 'chat.sh:new:message-truncated', {
    title: 'Long posts lose their last lines after chat.sh new',
  });
  const { run, posts } = fixture(t, [[repeatTruncation, markerSkips], [truncatedEntry]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#10 possible duplicate of #9 (chat.sh:new)',
    '#11 possible duplicate of #9 (chat.sh:new)',
    '#11 possible duplicate of #10 (chat.sh:new)',
  ]);
  assert.deepEqual(posts(), [
    { number: 10, body: 'possible duplicate of #9' },
    { number: 11, body: 'possible duplicate of #9' },
    { number: 11, body: 'possible duplicate of #10' },
  ]);
});

test('finds #129 and #159 through their historical issue bodies', (t) => {
  const { run } = fixture(t, [[bsdHardening, macArchive]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#159 possible duplicate of #129 (chat.sh:archive)');
});

test('replays original #9, #20, #127 and #136 bodies as open issues', (t) => {
  const overlap = issue(180, 'chat.sh:warn_overlaps:middle-glob-missed');
  const reserveCommand = issue(181, 'chat.sh:reserve:unrelated-command');
  const { run } = fixture(t, [historicalIssues, [overlap, reserveCommand]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#20 possible duplicate of #9 (chat.sh:new)',
    '#136 possible duplicate of #9 (chat.sh:new, chat.sh:do_post)',
    '#136 possible duplicate of #20 (chat.sh:new)',
    '#180 possible duplicate of #127 (chat.sh:warn_overlaps)',
  ]);
});

test('ignores the quoted setup command in #24 with or without a fingerprint', (t) => {
  const issue9 = historicalIssues.find(({ number }) => number === 9);
  const withoutFingerprint = {
    ...promptPlaceholders,
    body: promptPlaceholders.body.replace(/^<!-- zm-fp:.*-->\r?\n/m, ''),
  };
  for (const report of [promptPlaceholders, withoutFingerprint]) {
    const { run, posts } = fixture(t, [[issue9, report, issue(180, 'PROMPT.md:PROMPT.md:irrelevant')]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(posts(), []);
    assert.equal(result.stdout.trim(), '');
  }
});

const [firstMigration, secondMigration, fourDigitMigration] = migrationReports;
const reorderedSummary = '## Summary\n`chat.sh migration` correctly issues numbers of 1000 and up. The guard and the dashboard ignore those four-digit files.\n\n';
for (const [label, report] of [
  ['original', fourDigitMigration],
  ['reordered', { ...fourDigitMigration, body: reorderedSummary + fourDigitMigration.body.slice(fourDigitMigration.body.indexOf('## Where')) }],
]) {
  test(`retains #119 and #136 without posting on ${label} #133`, (t) => {
    const logReport = historicalIssues.find(({ number }) => number === 136);
    const { run, posts } = fixture(t, [[firstMigration, secondMigration, strayLogFile, report, logReport]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(posts(), [
      { number: 2, body: 'possible duplicate of #1' },
      { number: 136, body: 'possible duplicate of #119' },
    ]);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      '#2 possible duplicate of #1 (chat.sh:claim-number, chat.sh:migration)',
      '#136 possible duplicate of #119 (chat.sh:new)',
    ]);
  });
}

for (const [label, summary, where, marker, matches] of [
  ['direct failure', '`tasks/run.sh queue` crashes.', '', '', true],
  ['soft-wrapped direct failure', '`tasks/run.sh queue`\ncrashes.', '', '', true],
  ['failure in a separate paragraph', '`tasks/run.sh queue`\n\ncrashes.', '', '', false],
  ['running command', 'Running `sh ./tasks/run.sh queue` hangs.', '', '', true],
  ['different affected file by line', '`tasks/run.sh queue` fails.', '`other.sh:5`', '', false],
  ['different affected file by line and column', '`tasks/run.sh queue` fails.', '`other.sh:5:8`', '', false],
  ['different affected file by symbol', '`tasks/run.sh queue` fails.', '`other.sh:drain`', '', false],
  ['setup alone', '`tasks/run.sh queue` populates the queue.', '', '', false],
  ['failure of another subject', '`tasks/run.sh queue` succeeds but the consumer crashes.', '`tasks/run.sh:5`', '', false],
  ['other symbol in the same file', '`tasks/run.sh queue` prints entries.', '`drain` in `tasks/run.sh:5`', '', false],
  ['symbol belongs to another file', '`tasks/run.sh queue` prints entries.', '`tasks/run.sh:5`. `queue` in `other.sh:7`', '', false],
  ['corroborated command', '`tasks/run.sh queue` prints entries.', '`queue` in `tasks/run.sh`', 'tasks/run.sh:poll:old', true],
  ['neutral legacy name', '`tasks/run.sh queue` prints entries.', '`tasks/run.sh:5`', 'tasks/run.sh:queue-marker:old', false],
  ['legacy name and failure outcome', '`tasks/run.sh queue` updates a cursor, so pending items are skipped.', '`tasks/run.sh:5`', 'tasks/run.sh:queue-cursor:old', true],
  ['negated outcome', '`tasks/run.sh queue` updates a cursor, so no pending items are skipped.', '`tasks/run.sh:5`', 'tasks/run.sh:queue-cursor:old', false],
  ['unrelated outcome', '`tasks/run.sh queue` updates a cursor. The consumer crashes, so pending items are dropped.', '`tasks/run.sh:5`', 'tasks/run.sh:queue-cursor:old', false],
  ['compact Where pair', '`tasks/run.sh queue` prints entries.', '`tasks/run.sh:queue`', 'tasks/run.sh:poll:old', true],
  ['partial legacy name', '`tasks/run.sh queue` updates a cursor, so pending items are skipped.', '`tasks/run.sh:5`', 'tasks/run.sh:queued-cursor:old', false],
]) {
  test(`leading Summary command evidence: ${label}`, (t) => {
    const body = [`## Summary\n${summary}`, `## Where\n${where}`, marker && `<!-- zm-fp: ${marker} -->`].join('\n\n');
    const { run, posts } = fixture(t, [[issue(1, 'tasks/run.sh:queue:old'), issue(2, '', { body })]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(posts(), matches ? [{ number: 2, body: 'possible duplicate of #1' }] : []);
  });
}

test('retains both the break fingerprint and line-backed unlock location from #21', (t) => {
  const { run, posts } = fixture(t, [[
    lockRace,
    issue(180, 'chat.sh:unlock:check-then-move'),
    issue(181, 'chat.sh:break:check-then-move'),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(posts(), [
    { number: 180, body: 'possible duplicate of #21' },
    { number: 181, body: 'possible duplicate of #21' },
  ]);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#180 possible duplicate of #21 (chat.sh:unlock)',
    '#181 possible duplicate of #21 (chat.sh:break)',
  ]);
});

test('adds other files to a fingerprinted report through line-backed locations', (t) => {
  const { run } = fixture(t, [[
    issue(1, '', { body: [
      '## Summary',
      '`secondary.sh check` and `example.sh sample`.',
      '## Where',
      '`check` (`secondary.sh:13`)',
      '`sample` (`example.sh`)',
      '<!-- zm-fp: entry.sh:run:old -->',
    ].join('\n') }),
    issue(2, 'secondary.sh:check:old'),
    issue(3, 'example.sh:sample:old'),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#2 possible duplicate of #1 (secondary.sh:check)');
});

for (const [citation, matches] of [
  ['`notify` at `lib/check.mjs:12-15`', true],
  ['`notify` at `lib/check.mjs:12:8`', true],
  ['`notify` at `lib/check.mjs` lines 12–15', true],
  ['`./lib/check.mjs#L12-L15` (`notify`)', true],
  ['`lib/check.mjs` near line 12 (`notify`)', true],
  ['`lib/check.mjs:notify` lines 12-15', true],
  ['`notify` at `lib/check.mjs`', false],
  ['`lib/check.mjs:notify`', false],
  ['`notify` at `lib/check.mjs`. See lines 12-15.', false],
  ['`notify` at `lib/check.mjs`\nlines 12-15', true],
  ['`notify` at `lib/check.mjs`\n\nlines 12-15', false],
  ['`notify` at `lib/check.mjs`  \nlines 12-15', false],
]) {
  test(`line evidence for a fingerprinted secondary location: ${citation}`, (t) => {
    const body = `## Where\n${citation}\n\n<!-- zm-fp: entry.sh:run:old -->`;
    const { run, posts } = fixture(t, [[issue(1, '', { body }), issue(2, 'lib/check.mjs:notify:drop')]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(posts(), matches ? [{ number: 2, body: 'possible duplicate of #1' }] : []);
  });
}

test('retains both the fingerprint and the explicit Summary command from #119', (t) => {
  const { run } = fixture(t, [[
    strayLogFile,
    issue(180, 'chat.sh:new:non-log-file'),
    issue(181, 'chat.sh:new-marker:stray-file'),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#180 possible duplicate of #119 (chat.sh:new)',
    '#181 possible duplicate of #119 (chat.sh:new-marker)',
  ]);
});

test('matches source-cased Markdown to grouped lowercase fingerprints from #103', (t) => {
  const { run } = fixture(t, [[
    workspaceDisclosures,
    issue(180, '', { body: '## Where\n`mqQueueRow`, `dashboard/views/workspace.html:500`.' }),
    issue(181, '', { body: '## Where\n`mqQueueRow`, `Dashboard/views/workspace.html:500`.' }),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#180 possible duplicate of #103 (dashboard/views/workspace.html:mqQueueRow)');
});

test('distinguishes a bare filename from a dotted symbol in Where', (t) => {
  const { run } = fixture(t, [[
    issue(1, 'worker.mjs:Queue.drain:old'),
    issue(2, '', { body: '## Where\n`worker.mjs` (`Queue.drain`)' }),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#2 possible duplicate of #1 (worker.mjs:Queue.drain)');
});

for (const reference of ['`worker.mjs:5-6`', '`worker.mjs` lines 5–6']) {
  test(`binds the dotted symbol to the line-backed file in ${reference}`, (t) => {
    const body = `## Where\n${reference} (\`Queue.drain\`)\n\n<!-- zm-fp: entry.sh:run:old -->`;
    const { run, posts } = fixture(t, [[issue(1, '', { body }), issue(2, 'worker.mjs:Queue.drain:drop')]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }]);
  });
}

test('treats two file citations in Where as files', (t) => {
  const { run, posts } = fixture(t, [[
    issue(1, '', { body: '## Where\n`chat.sh:55`, `CLAUDE.md`' }),
    issue(2, '', { body: '## Where\n`chat.sh:110`, `CLAUDE.md`' }),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(posts(), []);
});

test('keeps two line-backed dotted filenames from forming a symbol pair', (t) => {
  const { run, posts } = fixture(t, [[
    issue(1, '', { body: '## Where\n`worker.mjs:12`, `other.mjs` line 7' }),
    issue(2, '', { body: '## Where\n`worker.mjs:83`, `other.mjs` line 39' }),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '');
  assert.deepEqual(posts(), []);
});

for (const [description, fence, exampleLine, close] of [
  ['backticks', '```markdown', 'example text', '```'],
  ['four backticks enclosing three', '````markdown', '```', '````'],
  ['tildes', '~~~markdown', '```', '~~~'],
]) {
  test(`ignores example headings, locations and fingerprints fenced with ${description}`, (t) => {
    const { run, posts } = fixture(t, [[
      issue(1, 'worker.mjs:fakeFingerprint:old'),
      issue(2, 'other.mjs:fakeLocation:old'),
      issue(3, 'chat.sh:archive:old'),
      issue(4, '', { body: [
        '## Summary',
        'The report contains this example.',
        '',
        fence,
        exampleLine,
        '## Where',
        '`other.mjs:fakeLocation`',
        '<!-- zm-fp: worker.mjs:fakeFingerprint:sample -->',
        close,
        '',
        '## Where',
        '`archive` in `chat.sh`.',
      ].join('\n') }),
    ]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '#4 possible duplicate of #3 (chat.sh:archive)');
    assert.deepEqual(posts(), [{ number: 4, body: 'possible duplicate of #3' }]);
  });
}

test('binds each Where symbol to the file in its own pair', (t) => {
  const { run, posts } = fixture(t, [[
    issue(1, 'chat.sh:archive:old'),
    issue(2, 'bin/issue-duplicates.mjs:scan:old'),
    issue(3, 'chat.sh:scan:wrong-file'),
    issue(4, 'bin/issue-duplicates.mjs:archive:wrong-file'),
    issue(5, '', { body: '## Where\n`archive` in `chat.sh:55`, `scan` in `bin/issue-duplicates.mjs:110`.' }),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#5 possible duplicate of #1 (chat.sh:archive)',
    '#5 possible duplicate of #2 (bin/issue-duplicates.mjs:scan)',
  ]);
  assert.deepEqual(posts(), [
    { number: 5, body: 'possible duplicate of #1' },
    { number: 5, body: 'possible duplicate of #2' },
  ]);
});

test('retains every parenthesized Where symbol in historical #36', (t) => {
  const { run, posts } = fixture(t, [[
    landingSuggestion,
    issue(180, 'dashboard/server.mjs:CI_RANK:another-report'),
    issue(181, 'dashboard/server.mjs:landingRank:another-report'),
    issue(182, 'dashboard/server.mjs:landingSuggestion:another-report'),
    issue(183, 'dashboard/server.mjs:first:prose-only'),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#180 possible duplicate of #36 (dashboard/server.mjs:CI_RANK)',
    '#181 possible duplicate of #36 (dashboard/server.mjs:landingRank)',
    '#182 possible duplicate of #36 (dashboard/server.mjs:landingSuggestion)',
  ]);
  assert.deepEqual(posts(), [180, 181, 182].map(number => ({ number, body: 'possible duplicate of #36' })));
});

test('pairs adjacent Where references in either order and accepts line ranges', (t) => {
  const { run } = fixture(t, [[
    issue(1, 'src/worker.mjs:Queue.drain:old'),
    issue(2, 'bin/board.sh:refresh:old'),
    issue(3, 'lib/check.mjs:notify:old'),
    issue(4, 'lib/queue.mjs:requeue:old'),
    issue(5, '', { body: [
      '### Where',
      '- `src/worker.mjs:30–40` (`Queue.drain`)',
      '- `refresh` in `./bin/board.sh#L10-L20`',
      '- `notify` at `lib/check.mjs` lines 12–15.',
    ].join('\r\n') }),
    issue(6, '', { body: '## Summary\n`requeue` drops jobs.\n\n## Where\n`lib/queue.mjs:34-45` and `lib/queue.mjs:50–55`.' }),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#5 possible duplicate of #1 (src/worker.mjs:Queue.drain)',
    '#5 possible duplicate of #2 (bin/board.sh:refresh)',
    '#5 possible duplicate of #3 (lib/check.mjs:notify)',
    '#6 possible duplicate of #4 (lib/queue.mjs:requeue)',
  ]);
});

test('reads file commands in Summary without pairing ambiguous citations', (t) => {
  const { run } = fixture(t, [[
    issue(1, 'tasks/run.sh:queue:old'),
    issue(2, 'tasks/run.sh:looseSymbol:old'),
    issue(3, 'tasks/misc.sh:queue:old'),
    issue(4, '', { body: [
      '## Summary',
      'Running `bash ./tasks/run.sh queue --dry-run` fails, like `tasks/run.sh queue`.',
      '',
      '## Where',
      '`looseSymbol` is called much later from `tasks/run.sh:10-20`.',
      '`tasks/misc.sh:40-50`.',
    ].join('\n') }),
    issue(5, '', { body: [
      '## Summary',
      '`queue` fails.',
      '',
      '## Where',
      '`tasks/misc.sh:1-10` and `tasks/run.sh:10-20`.',
      '',
      '## Steps',
      'Run `tasks/misc.sh queue` just to verify the setup.',
    ].join('\n') }),
  ]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#4 possible duplicate of #1 (tasks/run.sh:queue)');
});

test('lists all shared locations on one line and posts once per issue pair', (t) => {
  const { run, posts } = fixture(t, [[
    issue(3, '', { body: 'See `chat.sh:excl_write` and `chat.sh:board` for details.' }),
    macArchive,
    bsdHardening,
    issue(160, 'chat.sh:board:another-bug', { body: [
      '<!-- zm-fp: chat.sh:board:another-bug -->',
      'Compare with `chat.sh:archive`.',
    ].join('\n') }),
    issue(161, 'coordinator:loop:durability'),
    issue(162, 'coordinator:loop:retries', { body: [
      '<!-- zm-fp: coordinator:loop:retries -->',
      'See `chat.sh:465` and `chat.sh:excl_write-locale-bsd-date`.',
    ].join('\n') }),
  ]]);
  for (let i = 0; i < 2; i += 1) {
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      '#159 possible duplicate of #3 (chat.sh:excl_write, chat.sh:board)',
      '#159 possible duplicate of #129 (chat.sh:archive)',
      '#160 possible duplicate of #3 (chat.sh:board)',
      '#160 possible duplicate of #159 (chat.sh:board)',
    ]);
  }
  assert.deepEqual(posts(), [
    { number: 159, body: 'possible duplicate of #3' },
    { number: 159, body: 'possible duplicate of #129' },
    { number: 160, body: 'possible duplicate of #3' },
    { number: 160, body: 'possible duplicate of #159' },
  ]);
});

test('posts missing pair comments and skips comments from previous scans', (t) => {
  const { run, posts } = fixture(t, [[markerSkips, suffixOrder, issue(25, 'chat.sh:new:third-report')]], {
    25: [[{ body: 'Thanks for the report.' }], [{ body: 'possible duplicate of #9' }]],
  });
  for (let i = 0; i < 2; i += 1) {
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /#20 possible duplicate of #9/);
    assert.match(result.stdout, /#25 possible duplicate of #9/);
    assert.match(result.stdout, /#25 possible duplicate of #20/);
  }
  assert.deepEqual(posts(), [
    { number: 20, body: 'possible duplicate of #9' },
    { number: 25, body: 'possible duplicate of #20' },
  ]);
});
