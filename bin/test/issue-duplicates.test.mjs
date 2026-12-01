import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = 'acme/widgets';
const cli = fileURLToPath(new URL('../issue-duplicates.mjs', import.meta.url));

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
      const match = /^(.*)\/(\d+)\/comments(\?per_page=100)?$/.exec(resource);
      assert.equal(match?.[1], endpoint, 'only issue and issue comment endpoints are allowed');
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

test('finds #129 and #159 through their historical issue bodies', (t) => {
  const { run } = fixture(t, [[bsdHardening, macArchive]]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#159 possible duplicate of #129 (chat.sh:archive)');
});

test('reports each location but posts once per issue pair across repeated scans', (t) => {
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
      '#159 possible duplicate of #3 (chat.sh:excl_write)',
      '#159 possible duplicate of #129 (chat.sh:archive)',
      '#159 possible duplicate of #3 (chat.sh:board)',
      '#160 possible duplicate of #3 (chat.sh:board)',
    ]);
  }
  assert.deepEqual(posts(), [
    { number: 159, body: 'possible duplicate of #3' },
    { number: 159, body: 'possible duplicate of #129' },
    { number: 160, body: 'possible duplicate of #3' },
  ]);
});

test('posts one comment per newer issue and skips comments from previous scans', (t) => {
  const { run, posts } = fixture(t, [[markerSkips, suffixOrder, issue(25, 'chat.sh:new:third-report')]], {
    25: [[{ body: 'Thanks for the report.' }], [{ body: 'possible duplicate of #9' }]],
  });
  for (let i = 0; i < 2; i += 1) {
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /#20 possible duplicate of #9/);
    assert.match(result.stdout, /#25 possible duplicate of #9/);
  }
  assert.deepEqual(posts(), [{ number: 20, body: 'possible duplicate of #9' }]);
});
