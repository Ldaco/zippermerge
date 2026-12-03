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
const round11Reports = JSON.parse(
  readFileSync(new URL('fixtures/issue-duplicates-round11.json', import.meta.url), 'utf8'),
);
const round12Reports = JSON.parse(
  readFileSync(new URL('fixtures/issue-duplicates-round12.json', import.meta.url), 'utf8'),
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

function fixture(t, issues, comments = {}, {
  files = rootFiles, treeStatus = 'complete', bodyLength = 0, closeAfterPageOne, deleteCommentAfterPageOne, partialCommentsOn, failures = [], clock,
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'zm-issue-duplicates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state.json');
  const storedComments = Object.fromEntries(Object.entries(comments).map(([number, pages]) => {
    let id = 0;
    return [number, pages.map(page => page.map(comment => ({ id: ++id, ...comment })))];
  }));
  writeFileSync(state, JSON.stringify({ issues, comments: storedComments, failures, clock, posts: [], attempts: [], calls: [], treeLookups: 0, pages: [], issueStates: [] }));
  const readState = () => JSON.parse(readFileSync(state, 'utf8'));
  const emitter = path.join(dir, 'emit-issues.mjs');
  if (bodyLength) writeFileSync(emitter, `
    import { readFileSync } from 'node:fs';
    const rows = JSON.parse(readFileSync(0, 'utf8'));
    for (const row of rows.flat()) row.body = row.body.padStart(${bodyLength}, 'x');
    process.stdout.write(JSON.stringify(rows));
  `);
  const mock = path.join(dir, 'gh.mjs');
  writeFileSync(mock, String.raw`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';

    const state = ${JSON.stringify(state)};
    const endpoint = ${JSON.stringify(`repos/${repo}/issues`)};
    const execFile = childProcess.execFileSync;
    const continuations = new Map();
    const clock = JSON.parse(readFileSync(state, 'utf8')).clock;
    if (clock !== undefined) {
      globalThis.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [clock])); }
        static now() { return clock; }
      };
    }
    childProcess.execFileSync = (command, [api, ...args], options) => {
      assert.equal(command, 'gh');
      assert.equal(api, 'api');
      const data = JSON.parse(readFileSync(state, 'utf8'));
      const target = args[0];
      data.calls.push(target);
      writeFileSync(state, JSON.stringify(data));
      const include = args.includes('--include');
      const flags = args.slice(1).filter(arg => arg !== '--include');
      const cursor = continuations.get(target);
      if (target.startsWith('https://')) assert.ok(cursor, 'expected exactly the URL in Link rel="next"');
      const url = new URL(target, 'https://api.github.com/');
      const resource = cursor?.resource ?? url.pathname.slice(1);
      const params = url.searchParams;
      function response(body, link = '', status = '200 OK', extraHeaders = '') {
        const headers = ['HTTP/2.0 ' + status, 'Content-Type: application/json'];
        if (extraHeaders) headers.push(extraHeaders);
        if (link) headers.push('Link: <https://api.github.com/unused>; rel="first", <' + link + '>; rel="next"',
          'Link: <https://api.github.com/unused-last>; rel="last"');
        return (include ? headers.join('\r\n') + '\r\n\r\n' : '') + body;
      }
      function attempt(verb, number, value) {
        data.attempts.push([verb, number, value]);
        const failure = data.failures.find(f => f.verb === verb && f.number === number && f.value === value && f.remaining > 0);
        if (failure) {
          failure.remaining--;
          data.eventAt = data.calls.length;
        }
        writeFileSync(state, JSON.stringify(data));
        if (failure?.success) return failure;
        if (failure) throw Object.assign(new Error(failure.message), {
          status: 1, stderr: failure.message, stdout: include ? failure.headers ?? '' : '',
        });
      }
      function list(pages) {
        assert.equal(params.get('per_page'), '100');
        const page = Number(params.get('page') ?? 1);
        if (resource === endpoint) attempt('ISSUES', 0, page);
        const slurp = args.includes('--slurp');
        const projection = resource === endpoint
          ? 'map({number, state, body: (.body // "")[:65537], isPullRequest: has("pull_request")})'
          : 'map((.body // "")[:65537] | if length > 65536 then null else . end)';
        assert.deepEqual(flags, slurp ? ['--paginate', '--slurp'] : ['--jq', projection]);
        data.pages.push([resource, slurp ? 'all' : page]);
        let items = pages.flat();
        if (resource === endpoint) {
          const stateFilter = params.get('state');
          assert.ok(['open', 'all'].includes(stateFilter));
          data.issueStates.push(stateFilter);
          items = items.filter(row => stateFilter === 'all' || row.state === 'open');
          items.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''));
        }
        const start = cursor ? items.findIndex(row => row.number === cursor.anchor) + 1 : (page - 1) * 100;
        const batch = items.slice(start, start + 100);
        const rows = slurp ? Array.from({ length: Math.ceil(items.length / 100) }, (_, i) => items.slice(i * 100, (i + 1) * 100)) : batch.map(row => {
          const characters = Array.from(row.body ?? '').slice(0, 65_537);
          if (resource !== endpoint) return characters.length > 65_536 ? null : characters.join('');
          return { number: row.number, state: row.state, body: characters.join(''), isPullRequest: 'pull_request' in row };
        });
        let next = '';
        if (resource === endpoint && start + batch.length < items.length) {
          const anchor = batch.at(-1).number;
          next = 'https://api.github.com/repositories/123/issues?state=' + params.get('state') + '&sort=created&direction=asc&per_page=100&after=YXJy%2B' + anchor + '%2FZQ%3D%3D&page=' + (page + 1);
          continuations.set(next, { resource, anchor });
        }
        if (resource === endpoint && page === 1 && ${JSON.stringify(closeAfterPageOne ?? null)} !== null) {
          data.issues.flat().find(row => row.number === ${JSON.stringify(closeAfterPageOne ?? null)}).state = 'closed';
        }
        writeFileSync(state, JSON.stringify(data));
        if (resource === endpoint && ${JSON.stringify(bodyLength)} > 0) {
          // A real child's stdout exercises the exact maxBuffer the CLI passes to gh.
          const body = execFile(process.execPath, [${JSON.stringify(emitter)}], {
            ...options, stdio: ['pipe', 'pipe', 'pipe'], input: JSON.stringify(rows),
          });
          return response(body, next);
        }
        return response(JSON.stringify(rows), next);
      }
      if (resource === endpoint) {
        assert.equal(params.get('sort'), 'created');
        assert.equal(params.get('direction'), 'asc');
        return list(data.issues);
      }
      if (resource === ${JSON.stringify(`repos/${repo}/git/trees/HEAD`)}) {
        assert.deepEqual(flags, []);
        data.treeLookups++;
        writeFileSync(state, JSON.stringify(data));
        const status = ${JSON.stringify(treeStatus)};
        if (status === 'denied') {
          const message = 'gh: Resource not accessible by integration (HTTP 403)';
          throw Object.assign(new Error(message), { status: 1, stderr: message });
        }
        const files = ${JSON.stringify(files)};
        return response(JSON.stringify({ truncated: status === 'truncated', tree: files.map(path => ({ path, type: 'blob' })) }));
      }
      if (resource === 'graphql') {
        assert.ok(include, 'comment reads need rate-limit headers');
        const fields = Object.fromEntries(flags.filter(arg => /^(query|owner|name|number|cursor)=/.test(arg)).map(arg => {
          const equals = arg.indexOf('=');
          return [arg.slice(0, equals), arg.slice(equals + 1)];
        }));
        assert.equal(fields.owner + '/' + fields.name, ${JSON.stringify(repo)});
        assert.match(fields.query, /comments\s*\(\s*first\s*:\s*100/);
        for (const field of ['after', 'nodes', 'body', 'pageInfo', 'hasNextPage', 'endCursor']) assert.ok(fields.query.includes(field), field);
        assert.ok(flags.includes('--jq'));
        const projection = flags[flags.indexOf('--jq') + 1];
        for (const field of ['pageInfo', 'bodies', '65537']) assert.ok(projection.includes(field), field);
        const number = Number(fields.number);
        const targetIssue = data.issues.flat().find(row => row.number === number);
        const commentPages = data.comments[number] ?? [[]];
        const all = commentPages.flat();
        const prior = fields.cursor && continuations.get(fields.cursor);
        if (fields.cursor) assert.equal(prior?.issue, number, 'use the exact previous endCursor for this issue');
        const page = prior ? prior.page + 1 : 1;
        const event = attempt('GET', number, page);
        if (event?.closeIssue) targetIssue.state = 'closed';
        data.pages.push([endpoint + '/' + number + '/comments', page]);
        if (event?.responseBody) {
          writeFileSync(state, JSON.stringify(data));
          return response(JSON.stringify(event.responseBody), '', '200 OK', event.extraHeaders);
        }
        if (number === ${JSON.stringify(partialCommentsOn ?? null)}) {
          writeFileSync(state, JSON.stringify(data));
          return response(JSON.stringify({ errors: [{ message: 'Comments unavailable' }], pageInfo: null, bodies: [] }));
        }
        const start = prior ? all.findIndex(comment => comment.id === prior.anchor) + 1 : 0;
        const batch = all.slice(start, start + 100);
        const lastId = batch.at(-1)?.id;
        const endCursor = batch.length ? 'Y3Vyc29yLw==' + number + ':' + lastId : null;
        if (endCursor) continuations.set(endCursor, { issue: number, anchor: lastId, page });
        const bodies = batch.map(({ body }) => Array.from(body ?? '').length > 65_536 ? null : body);
        const hasNextPage = start + batch.length < all.length;
        const payload = { pageInfo: { hasNextPage, endCursor }, bodies };
        if (/\bstate\b/.test(fields.query) && /\bstate\b/.test(projection)) payload.state = targetIssue.state.toUpperCase();
        deleteFirstComment(number, page);
        writeFileSync(state, JSON.stringify(data));
        return response(JSON.stringify(payload), '', '200 OK', event?.extraHeaders);
      }
      function deleteFirstComment(number, page) {
        if (page === 1 && number === ${JSON.stringify(deleteCommentAfterPageOne ?? null)}) {
          for (const batch of data.comments[number]) {
            const index = batch.findIndex(comment => comment.id === 1);
            if (index !== -1) batch.splice(index, 1);
          }
        }
      }
      const issueMatch = /^(.*)\/(\d+)$/.exec(resource);
      if (issueMatch?.[1] === endpoint) {
        assert.ok(include, 'target-state reads need rate-limit headers');
        assert.deepEqual(flags, ['--jq', '{state}']);
        const number = Number(issueMatch[2]);
        const priorChecks = data.attempts.filter(([verb, target]) => verb === 'STATE' && target === number).length;
        const event = attempt('STATE', number, priorChecks + 1);
        const targetIssue = data.issues.flat().find(row => row.number === number);
        return response(JSON.stringify(event?.responseBody ?? { state: targetIssue.state }), '', '200 OK', event?.extraHeaders);
      }
      const match = /^(.*)\/(\d+)\/comments$/.exec(resource);
      assert.equal(match?.[1], endpoint, 'unexpected GitHub API endpoint: ' + resource);
      const number = Number(match[2]);
      if (url.search) {
        const page = Number(params.get('page') ?? 1);
        attempt('GET', number, page);
        const result = list(data.comments[number] ?? [[]]);
        deleteFirstComment(number, page);
        writeFileSync(state, JSON.stringify(data));
        return result;
      }
      const [method, verb, field, body] = args.slice(1).filter(arg => arg !== '--include');
      assert.deepEqual([method, verb, field], ['--method', 'POST', '-f']);
      assert.match(body, /^body=possible duplicate of #\d+$/);
      const event = attempt('POST', number, Number(body.split('#')[1]));
      const comment = { body: body.slice(5) };
      const batches = data.comments[number] ??= [[]];
      batches.at(-1).push({ ...comment, id: (batches.flat().at(-1)?.id ?? 0) + 1 });
      data.posts.push({ number, ...comment });
      if (event?.closeIssue) data.issues.flat().find(row => row.number === number).state = 'closed';
      writeFileSync(state, JSON.stringify(data));
      return response(JSON.stringify(comment), '', '201 Created', event?.extraHeaders);
    };
    syncBuiltinESMExports();
  `);
  return {
    run: (...args) => spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, cli, repo, ...args], {
      encoding: 'utf8', timeout: clock === undefined ? undefined : 10_000,
      env: { ...process.env, GH_HOST: 'github.com', ZM_ISSUE_DUPLICATES_STATE_DIR: path.join(dir, 'denials') },
    }),
    posts: () => readState().posts,
    treeLookups: () => readState().treeLookups,
    pages: () => readState().pages,
    issueStates: () => readState().issueStates,
    attempts: verb => readState().attempts.filter(([method]) => method === verb).map(([, number, value]) => [number, value]),
    calls: () => readState().calls,
    callsAfterSignal: () => { const data = readState(); return data.calls.slice(data.eventAt); },
    advance: ms => { const data = readState(); data.clock += ms; writeFileSync(state, JSON.stringify(data)); },
    reopen: number => {
      const data = readState();
      data.issues.flat().find(row => row.number === number).state = 'open';
      writeFileSync(state, JSON.stringify(data));
    },
    addComment: (number, body) => {
      const data = readState();
      const batches = data.comments[number] ??= [[]];
      batches.at(-1).push({ body, id: (batches.flat().at(-1)?.id ?? 0) + 1 });
      writeFileSync(state, JSON.stringify(data));
    },
  };
}

test('finds #9 and #20 by file and symbol across open-issue pages', (t) => {
  const otherIssues = Array.from({ length: 98 }, (_, i) => ({ number: 100 + i, state: 'open', body: null }));
  const { run, posts } = fixture(t, [
    [suffixOrder, issue(2, 'chat.sh:new:closed', { state: 'closed' }), issue(3, 'chat.sh:new:pr', { pull_request: {} }), ...otherIssues],
    [markerSkips, issue(21, 'other.sh:new:different-file'), issue(22, 'chat.sh:post:different-symbol'), issue(23, 'chat.sh:new')],
  ]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#20 possible duplicate of #9 (chat.sh:new)');
  assert.deepEqual(posts(), []);
});

test('closing an issue after page one cannot hide the open pair across pages', (t) => {
  const reports = Array.from({ length: 102 }, (_, i) => ({
    number: i + 1, state: 'open', body: '', created_at: new Date((i + 1) * 1000).toISOString(),
  }));
  for (const number of [100, 101, 102]) reports[number - 1].body = issue(number, `worker.mjs:drain:report-${number}`).body;
  reports[101].state = 'closed';
  const { run, posts, issueStates } = fixture(t, [reports.reverse()], {}, { closeAfterPageOne: 1 });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#101 possible duplicate of #100 (worker.mjs:drain)');
  assert.deepEqual(posts(), [{ number: 101, body: 'possible duplicate of #100' }]);
  assert.deepEqual(issueStates(), ['open', 'open']);
});

test('scans nine pages larger in aggregate than the former 32 MiB gh stdout limit', (t) => {
  const bodyLength = 40_000;
  const pageCount = 9;
  const pageSize = 100;
  assert.ok(bodyLength < 65_536 && bodyLength * pageCount * pageSize > 32 * 1024 * 1024);
  const reports = Array.from({ length: pageCount * pageSize }, (_, index) => ({
    number: index + 1, state: 'open', body: '',
  }));
  // Put the numerically earlier match on the final page. The emitter leaves the
  // fingerprint at the end of each 40,000-character body.
  reports[0] = issue(900, 'worker.mjs:drain:last');
  reports[899] = issue(1, 'worker.mjs:drain:first');
  const issuePages = Array.from({ length: pageCount }, (_, i) => reports.slice(i * pageSize, (i + 1) * pageSize));
  const { run, pages, posts } = fixture(t, issuePages, {}, { bodyLength });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#900 possible duplicate of #1 (worker.mjs:drain)');
  assert.deepEqual(posts(), [{ number: 900, body: 'possible duplicate of #1' }]);
  const requested = pages().filter(([resource]) => resource === `repos/${repo}/issues`).map(([, page]) => page);
  assert.deepEqual(requested, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('reads the last supported Unicode character and bounds parsing of an oversized report', (t) => {
  const limit = 65_536;
  const lastMarker = '\n<!-- zm-fp: worker.mjs:edge:last-character -->';
  const bodyAtLimit = '🧵'.repeat(limit - lastMarker.length) + lastMarker;
  const earlyMarker = '<!-- zm-fp: worker.mjs:prefix:in-range -->\n';
  const oversized = earlyMarker + 'x'.repeat(limit - earlyMarker.length) + '\n<!-- zm-fp: worker.mjs:past:out-of-range -->';
  const { run, posts } = fixture(t, [[
    issue(1, 'worker.mjs:edge:old'), issue(2, 'worker.mjs:prefix:old'), issue(3, 'worker.mjs:past:old'),
    issue(4, '', { body: bodyAtLimit }), issue(5, '', { body: oversized }),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#4 possible duplicate of #1 (worker.mjs:edge)',
    '#5 possible duplicate of #2 (worker.mjs:prefix)',
  ]);
  assert.deepEqual(posts(), [
    { number: 4, body: 'possible duplicate of #1' },
    { number: 5, body: 'possible duplicate of #2' },
  ]);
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

test('matches the CSS class fingerprint in historical #97', (t) => {
  const report = round11Reports.find(({ number }) => number === 97);
  assert.ok(report, 'missing original issue #97');
  const { run, posts } = fixture(t, [[report, issue(180, 'dashboard/views/workspace.html:.tbl-th:contrast')]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#180 possible duplicate of #97 (dashboard/views/workspace.html:.tbl-th)');
  assert.deepEqual(posts(), [{ number: 180, body: 'possible duplicate of #97' }]);
});

for (const [path, symbol] of [
  ['app/[slug]/page.tsx', 'Page'],
  ['app/(public)/[slug]/page.tsx', 'Page'],
  ['src/routes/+page.svelte', 'load'],
]) {
  test(`matches a route fingerprint to its Where citation for ${path}`, (t) => {
    const { run, posts } = fixture(t, [[
      issue(1, `${path}:${symbol}:first`),
      issue(2, '', { body: `## Where\n\`${symbol}\` in \`${path}:15\`.` }),
      issue(3, `${path}:${symbol}:different-detail`),
    ]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      `#2 possible duplicate of #1 (${path}:${symbol})`,
      `#3 possible duplicate of #1 (${path}:${symbol})`,
      `#3 possible duplicate of #2 (${path}:${symbol})`,
    ]);
    assert.deepEqual(posts(), [
      { number: 2, body: 'possible duplicate of #1' },
      { number: 3, body: 'possible duplicate of #1' },
      { number: 3, body: 'possible duplicate of #2' },
    ]);
  });
}

for (const [number, file, symbol] of [
  [97, 'dashboard/views/workspace.html', '.tbl-th'],
  [55, 'dashboard/index.html', '--text-3'],
]) {
  test(`matches the CSS symbol in historical #${number} to Markdown Where evidence`, (t) => {
    const original = round11Reports.find((r) => r.number === number);
    assert.ok(original, `missing original issue #${number}`);
    const { run, posts } = fixture(t, [[original, issue(180, '', { body: `## Where\n\`${file}:17\` (\`${symbol}\`).` })]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), `#180 possible duplicate of #${number} (${file}:${symbol})`);
    assert.deepEqual(posts(), [{ number: 180, body: `possible duplicate of #${number}` }]);
  });
}

test('binds both config names in #134 without importing a later prose reference', (t) => {
  const body = '## Where\n`bin/config.mjs:45-48`: `REPO` and `REPO_COMMON` default to `\'\'`. `bin/guard.mjs:240` and `bin/capture.mjs:704` return out of scope when `REPO_COMMON` is empty.';
  const { run, posts } = fixture(t, [[
    issue(134, '', { body }),
    issue(181, 'bin/config.mjs:REPO:first'),
    issue(182, 'bin/config.mjs:REPO_COMMON:second'),
    issue(183, 'bin/capture.mjs:REPO_COMMON:prose'),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#181 possible duplicate of #134 (bin/config.mjs:REPO)',
    '#182 possible duplicate of #134 (bin/config.mjs:REPO_COMMON)',
  ]);
  assert.deepEqual(posts(), [181, 182].map(number => ({ number, body: 'possible duplicate of #134' })));
});

test('matches #74 and #82 through symbols following abbreviated line ranges', (t) => {
  const file = 'dashboard/views/atc.html';
  const { run, posts } = fixture(t, [[
    issue(74, '', { body: '## Where\n`dashboard/views/atc.html:186`, `:292–323`, `:325–339` (`openPr`, `drawSequence`, `drawLanded`).' }),
    issue(82, '', { body: '## Where\n`dashboard/views/atc.html:155–157`, `:263–273`, `:305–309` (`riderCount`, `blip`, `drawSequence`).' }),
    issue(181, `${file}:drawLanded:specific-to-74`),
    issue(182, `${file}:blip:specific-to-82`),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    `#82 possible duplicate of #74 (${file}:drawSequence)`,
    `#181 possible duplicate of #74 (${file}:drawLanded)`,
    `#182 possible duplicate of #82 (${file}:blip)`,
  ]);
  assert.deepEqual(posts(), [
    { number: 82, body: 'possible duplicate of #74' },
    { number: 181, body: 'possible duplicate of #74' },
    { number: 182, body: 'possible duplicate of #82' },
  ]);
});

test('matches the nested shapeSectors citation in historical #7 and the Summary subject in #138 to #27', (t) => {
  const originals = round12Reports.filter(({ number }) => [7, 27, 138].includes(number)).map(row => ({ ...row, state: 'open' }));
  const { run, posts } = fixture(t, [[...originals, issue(180, 'dashboard/views/atc.html:shapeSectors:repeat')]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#138 possible duplicate of #27 (bin/capture.mjs:redact)',
    '#180 possible duplicate of #7 (dashboard/views/atc.html:shapeSectors)',
  ]);
  assert.deepEqual(posts(), [
    { number: 138, body: 'possible duplicate of #27' },
    { number: 180, body: 'possible duplicate of #7' },
  ]);
});

for (const symbols of [['shellSegments', 'extractChatSlug'], ['extractChatSlug', 'shellSegments']]) {
  test(`binds both coordinated symbols before the file with ${symbols[0]} first`, (t) => {
    const body = `## Where\n\`${symbols[0]}\` and \`${symbols[1]}\` in \`bin/capture.mjs:242-291\`.`;
    const { run, posts } = fixture(t, [[
      issue(1, 'bin/capture.mjs:shellSegments:a'), issue(2, 'bin/capture.mjs:extractChatSlug:b'), issue(3, '', { body }),
    ]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      '#3 possible duplicate of #1 (bin/capture.mjs:shellSegments)',
      '#3 possible duplicate of #2 (bin/capture.mjs:extractChatSlug)',
    ]);
    assert.deepEqual(posts(), [
      { number: 3, body: 'possible duplicate of #1' },
      { number: 3, body: 'possible duplicate of #2' },
    ]);
  });
}

test('an escaped literal backtick leaves the following Where code spans intact', (t) => {
  const body = '## Where\nA literal \\` precedes `render` at `lib/check.mjs:12`.';
  const { run, posts } = fixture(t, [[issue(1, 'lib/check.mjs:render:first'), issue(2, '', { body })]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#2 possible duplicate of #1 (lib/check.mjs:render)');
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }]);
});

for (const [description, example] of [
  ['raw pre block', '<pre>\n## Where\n`example.sh:fake`\n<!-- zm-fp: worker.mjs:fake:copied -->\n</pre>'],
  ['escaped comment opener', 'The literal opener \\<!-- is shown in the template.'],
]) {
  test(`keeps the real Where following a ${description}`, (t) => {
    const { run, posts } = fixture(t, [[
      issue(1, 'worker.mjs:fake:trap'), issue(2, 'example.sh:fake:trap'), issue(3, 'chat.sh:new:first'),
      issue(4, '', { body: '## Summary\n' + example + '\n\n## Where\n`chat.sh:new`' }),
    ]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '#4 possible duplicate of #3 (chat.sh:new)');
    assert.deepEqual(posts(), [{ number: 4, body: 'possible duplicate of #3' }]);
  });
}

test('matches tracked extensionless root fingerprints across path spellings and ignores untracked topics', (t) => {
  const { run, posts, treeLookups } = fixture(t, [[
    issue(1, 'Makefile:check:first'),
    issue(2, './Makefile:check:second'),
    issue(3, 'coordinator:loop:first'),
    issue(4, 'coordinator:loop:second'),
  ]], {}, { files: [...rootFiles, 'Makefile'] });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#2 possible duplicate of #1 (Makefile:check)');
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }]);
  assert.equal(treeLookups(), 1);
});

test('qualified fingerprints do not need a tree lookup for bare words in reproduction steps', (t) => {
  const body = '## Steps\nSet `DEBUG` to `true`.\n\n<!-- zm-fp: chat.sh:new:first -->';
  const { run, posts, treeLookups } = fixture(t, [[issue(1, '', { body }), markerSkips]], {}, { treeStatus: 'denied' });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(treeLookups(), 0);
  assert.deepEqual(posts(), [{ number: 9, body: 'possible duplicate of #1' }]);
});

test('unavailable file evidence cannot turn a bare filename into a symbol or hide a conflicting citation', (t) => {
  const { run, posts } = fixture(t, [[
    issue(1, '', { body: '## Where\n`chat.sh:55`, `Makefile`' }),
    issue(2, '', { body: '## Where\n`chat.sh:99`, `Makefile`' }),
    issue(3, 'tasks/run.sh:queue:first'),
    issue(4, '', { body: '## Summary\n`tasks/run.sh queue` fails.\n\n## Where\n`Makefile:55`' }),
  ]], {}, { treeStatus: 'denied' });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(posts(), []);
});

test('an explicit in binding to a qualified file still works without Contents access', (t) => {
  const { run, posts } = fixture(t, [[
    issue(1, '', { body: '## Where\n`notify` in `lib/check.mjs:55`' }),
    issue(2, 'lib/check.mjs:notify:drop'),
  ]], {}, { treeStatus: 'denied' });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }]);
});

for (const treeStatus of ['denied', 'truncated']) {
  test(`continues to historical #9 and #20 when root tree access is ${treeStatus}`, (t) => {
    const originals = historicalIssues.filter(({ number }) => number === 9 || number === 20);
    const { run, posts, treeLookups } = fixture(t, [[
      issue(1, '', { body: '## Where\n`worker.mjs:12`, `other.mjs`' }),
      issue(2, '', { body: '## Where\n`worker.mjs:48`, `other.mjs`' }),
      issue(3, 'coordinator:loop:first'),
      issue(4, 'coordinator:loop:second'),
      ...originals,
    ]], {}, { treeStatus, files: [] });
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '#20 possible duplicate of #9 (chat.sh:new)');
    assert.deepEqual(posts(), [{ number: 20, body: 'possible duplicate of #9' }]);
    assert.equal(treeLookups(), 1);
    const warnings = result.stderr.trim().split(/\r?\n/);
    assert.equal(warnings.length, 1, result.stderr);
    assert.match(warnings[0], /tree|contents|root path/i);
  });
}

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

for (const [description, indent] of [['four spaces', '    '], ['a tab', '\t']]) {
  test(`ignores a fingerprint in example code indented with ${description}`, (t) => {
    const { run, posts } = fixture(t, [[
      issue(1, 'chat.sh:new:old'),
      issue(2, 'other.mjs:fix:old'),
      issue(3, '', { body: [
        '## Summary',
        'Here is a template example.',
        '',
        indent + '<!-- zm-fp: chat.sh:new:sample -->',
        '',
        '## Where',
        '`other.mjs:fix`.',
      ].join('\n') }),
    ]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '#3 possible duplicate of #2 (other.mjs:fix)');
    assert.deepEqual(posts(), [{ number: 3, body: 'possible duplicate of #2' }]);
  });
}

test('keeps the real Where after a comment opener inside multiline inline code', (t) => {
  const { run, posts } = fixture(t, [[
    issue(1, 'chat.sh:new:old'),
    issue(2, '', { body: [
      '## Summary',
      'The documentation contains `the literal',
      'opener <!-- in this example`.',
      '',
      '## Where',
      '`chat.sh:new`.',
    ].join('\n') }),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#2 possible duplicate of #1 (chat.sh:new)');
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }]);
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
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ body: `Earlier comment ${i + 1}` }));
  const { run, posts, pages } = fixture(t, [[markerSkips, suffixOrder, issue(25, 'chat.sh:new:third-report')]], {
    25: [firstPage, [{ body: 'possible duplicate of #9' }]],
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
  const requested = pages().filter(([resource]) => resource.endsWith('/25/comments')).map(([, page]) => page);
  assert.deepEqual(requested, [1, 2, 1, 2]);
});

test('an oversized comment beginning with a duplicate notice does not suppress a new notice', (t) => {
  const oversized = 'possible duplicate of #9'.padEnd(65_537) + 'with a different outcome';
  const { run, posts } = fixture(t, [[markerSkips, suffixOrder]], { 20: [[{ body: oversized }]] });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(posts(), [{ number: 20, body: 'possible duplicate of #9' }]);
});

test('deleting comment 1 after page one does not hide the existing notice at comment 101', (t) => {
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ body: `Comment ${i + 1}` }));
  const { run, attempts, posts } = fixture(t, [[markerSkips, suffixOrder]], {
    20: [firstPage, [{ body: 'possible duplicate of #9' }]],
  }, { deleteCommentAfterPageOne: 20 });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#20 possible duplicate of #9 (chat.sh:new)');
  assert.deepEqual(attempts('GET'), [[20, 1], [20, 2]]);
  assert.deepEqual(posts(), []);
});

for (const wording of ['original', 'symbol first']) {
  test(`finds the shared Where symbol in #39 and #126 with the ${wording} wording`, (t) => {
    const originals = round12Reports.filter(({ number }) => [39, 126].includes(number)).map(row => ({ ...row, state: 'open' }));
    if (wording === 'symbol first') {
      const report = originals.find(row => row.number === 126);
      const before = 'The first error goes to `prState.error`';
      assert.ok(report.body.includes(before));
      report.body = report.body.replace(before, '`prState.error` holds the first error');
    }
    const { run, posts } = fixture(t, [originals]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '#126 possible duplicate of #39 (dashboard/server.mjs:refreshMqMerged)');
    assert.deepEqual(posts(), [{ number: 126, body: 'possible duplicate of #39' }]);
  });
}

const captureLink = '[`bin/capture.mjs:95-114`](https://github.com/acme/widgets/blob/main/bin/capture.mjs#L95-L114)';
for (const [order, citation] of [['file first', `${captureLink} (\`redact\`)`], ['symbol first', `\`redact\` in ${captureLink}`]]) {
  test(`matches historical #27 to the visible file in a Markdown link, ${order}`, (t) => {
    const original = round12Reports.find(row => row.number === 27);
    const otherLink = captureLink.replace('`bin/capture.mjs:95-114`', '`other.mjs:95-114`');
    const { run, posts } = fixture(t, [[
      { ...original, state: 'open' }, issue(180, '', { body: `## Where\n${citation}.` }),
      issue(181, '', { body: `## Where\n\`redact\` in ${otherLink}.` }),
    ]]);
    const result = run('--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '#180 possible duplicate of #27 (bin/capture.mjs:redact)');
    assert.deepEqual(posts(), [{ number: 180, body: 'possible duplicate of #27' }]);
  });
}

test('matches inferSlug at the parenthesized line range in original #124', (t) => {
  const original = round12Reports.find(row => row.number === 124);
  const { run, posts } = fixture(t, [[
    { ...original, state: 'open' }, issue(180, 'bin/guard.mjs:inferSlug:repeat'), issue(181, 'bin/capture.mjs:inferSlug:other-file'),
  ]]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#180 possible duplicate of #124 (bin/guard.mjs:inferSlug)');
  assert.deepEqual(posts(), [{ number: 180, body: 'possible duplicate of #124' }]);
});

test('matches #27 and #138 with setext Summary and Where headings', (t) => {
  const originals = round12Reports.filter(({ number }) => [27, 138].includes(number)).map(row => ({
    ...row, state: 'open', body: row.body.replace(/^## Summary$/gm, 'Summary\n=======').replace(/^## Where$/gm, 'Where\n-----'),
  }));
  const { run, posts } = fixture(t, [originals]);
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '#138 possible duplicate of #27 (bin/capture.mjs:redact)');
  assert.deepEqual(posts(), [{ number: 138, body: 'possible duplicate of #27' }]);
});

const twoPairs = [[
  issue(1, 'worker.mjs:drain:a'), issue(2, 'worker.mjs:drain:b'),
  issue(3, 'other.mjs:scan:c'), issue(4, 'other.mjs:scan:d'),
]];
const bothFindings = [
  '#2 possible duplicate of #1 (worker.mjs:drain)',
  '#4 possible duplicate of #3 (other.mjs:scan)',
];
const laterPost = { number: 4, body: 'possible duplicate of #3' };

test('an issue that closes between issue-list pages still appears in findings but receives no comment', (t) => {
  const others = Array.from({ length: 99 }, (_, i) => ({ number: i + 5, state: 'open', body: '' }));
  const { run, posts, attempts } = fixture(t, [[...twoPairs[0], ...others]], {}, { closeAfterPageOne: 2 });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), bothFindings);
  assert.deepEqual(posts(), [laterPost]);
  assert.deepEqual(attempts('POST'), [[4, 3]]);
});

test('a closed state on the second comment page stops posting to that issue', (t) => {
  const firstPage = Array.from({ length: 100 }, (_, i) => ({ body: `Comment ${i + 1}` }));
  const { run, posts, attempts } = fixture(t, twoPairs, { 2: [firstPage, [{ body: 'Last comment' }]] }, {
    failures: [{ verb: 'GET', number: 2, value: 2, remaining: 1, success: true, closeIssue: true }],
  });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), bothFindings);
  assert.deepEqual(attempts('GET'), [[2, 1], [2, 2], [4, 1]]);
  assert.deepEqual(attempts('STATE'), [[4, 1]]);
  assert.deepEqual(posts(), [laterPost]);
});

test('rechecks the target before each POST when the first successful notice is followed by closure', (t) => {
  const { run, calls, posts, attempts } = fixture(t, [[
    issue(1, 'worker.mjs:first:a'), issue(2, 'worker.mjs:second:b'), issue(3, 'other.mjs:scan:c'),
    issue(4, 'worker.mjs:first+second:both'), issue(5, 'other.mjs:scan:last'),
  ]], {}, { failures: [{ verb: 'POST', number: 4, value: 1, remaining: 1, success: true, closeIssue: true }] });
  const result = run('--comment');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    '#4 possible duplicate of #1 (worker.mjs:first)', '#4 possible duplicate of #2 (worker.mjs:second)',
    '#5 possible duplicate of #3 (other.mjs:scan)',
  ]);
  const target = `repos/${repo}/issues/4`;
  const requests = calls();
  assert.deepEqual(requests.filter(call => call === target || call === `${target}/comments`), [target, `${target}/comments`, target]);
  for (const [i, call] of requests.entries()) {
    if (call.endsWith('/comments')) assert.equal(requests[i - 1], call.replace(/\/comments$/, ''));
  }
  assert.deepEqual(attempts('POST'), [[4, 1], [5, 3]]);
  assert.deepEqual(posts(), [{ number: 4, body: 'possible duplicate of #1' }, { number: 5, body: 'possible duplicate of #3' }]);
});

for (const [description, event] of [
  ['a failed request', { message: 'gh: Service Unavailable (HTTP 503)' }],
  ['a missing state', { success: true, responseBody: {} }],
  ['an unknown state', { success: true, responseBody: { state: 'archived' } }],
]) {
  test(`a live target check with ${description} skips that write and continues with unrelated matches`, (t) => {
    const { run, attempts, posts } = fixture(t, twoPairs, {}, {
      failures: [{ verb: 'STATE', number: 2, value: 1, remaining: 1, ...event }],
    });
    const first = run('--comment');
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /#2\b/);
    assert.deepEqual(first.stdout.trim().split(/\r?\n/), bothFindings);
    assert.deepEqual(attempts('POST'), [[4, 3]]);
    assert.deepEqual(posts(), [laterPost]);
    const second = run('--comment');
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(posts(), [laterPost, { number: 2, body: 'possible duplicate of #1' }]);
  });
}

for (const [description, stateFields] of [['missing', {}], ['unknown', { state: 'ARCHIVED' }]]) {
  test(`a ${description} GraphQL issue state cannot authorize a target write`, (t) => {
    const responseBody = { ...stateFields, pageInfo: { hasNextPage: false, endCursor: null }, bodies: [] };
    const { run, posts, attempts } = fixture(t, twoPairs, {}, {
      failures: [{ verb: 'GET', number: 2, value: 1, remaining: 1, success: true, responseBody }],
    });
    const result = run('--comment');
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), bothFindings);
    assert.deepEqual(attempts('POST'), [[4, 3]]);
    assert.deepEqual(posts(), [laterPost]);
  });
}

test('partial GraphQL comment data cannot authorize a new comment on that issue', (t) => {
  const { run, posts } = fixture(t, twoPairs, {}, { partialCommentsOn: 2 });
  const result = run('--comment');
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), bothFindings);
  assert.deepEqual(posts(), [laterPost]);
});

for (const [code, message] of [
  [403, 'gh: This conversation has been locked (HTTP 403)'],
  [410, 'gh: Gone (HTTP 410)'],
]) {
  test(`a denied HTTP ${code} pair is reported, skipped on rerun, and acknowledged by a remote comment`, (t) => {
    const { run, posts, attempts, addComment } = fixture(t, twoPairs, {}, {
      failures: [{ verb: 'POST', number: 2, value: 1, message, remaining: 1 }],
    });
    const first = run('--comment');
    assert.notEqual(first.status, 0);
    assert.deepEqual(first.stdout.trim().split(/\r?\n/), bothFindings);
    assert.match(first.stderr, /#2\b/);
    assert.match(first.stderr, new RegExp(`\\b${code}\\b`));
    assert.deepEqual(attempts('POST'), [[2, 1], [4, 3]]);
    assert.deepEqual(posts(), [laterPost]);

    const second = run('--comment');
    assert.notEqual(second.status, 0);
    assert.deepEqual(second.stdout.trim().split(/\r?\n/), bothFindings);
    assert.match(second.stderr, /#2\b/);
    assert.deepEqual(attempts('POST'), [[2, 1], [4, 3]]);
    addComment(2, 'possible duplicate of #1');
    const acknowledged = run('--comment');
    assert.equal(acknowledged.status, 0, acknowledged.stderr);
    assert.deepEqual(attempts('POST'), [[2, 1], [4, 3]]);
    assert.deepEqual(posts(), [laterPost]);
  });
}

for (const [description, verb, message] of [
  ['timed-out POST', 'POST', 'spawnSync gh ETIMEDOUT'],
  ['denied GET of existing comments', 'GET', 'gh: Resource not accessible by integration (HTTP 403)'],
  ['transient GET of existing comments', 'GET', 'gh: Service Unavailable (HTTP 503)'],
]) {
  test(`a ${description} leaves the later pair usable and the failed pair eligible on rerun`, (t) => {
    const { run, posts, attempts } = fixture(t, twoPairs, {}, {
      failures: [{ verb, number: 2, value: 1, message, remaining: 1 }],
    });
    const first = run('--comment');
    assert.notEqual(first.status, 0);
    assert.deepEqual(first.stdout.trim().split(/\r?\n/), bothFindings);
    assert.match(first.stderr, /#2\b/);
    assert.deepEqual(posts(), [laterPost]);
    const initialPosts = verb === 'GET' ? [[4, 3]] : [[2, 1], [4, 3]];
    assert.deepEqual(attempts('POST'), initialPosts);
    const second = run('--comment');
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(second.stdout.trim().split(/\r?\n/), bothFindings);
    assert.deepEqual(attempts('POST'), [...initialPosts, [2, 1]]);
    assert.deepEqual(posts(), [laterPost, { number: 2, body: 'possible duplicate of #1' }]);
  });
}

const scanClock = Date.UTC(2030, 0, 1);
const primaryReset = scanClock / 1000 + 120;
for (const [description, verb, message, headers] of [
  ['rate-limit error text', 'POST', 'gh: API rate limit exceeded (HTTP 403)', ''],
  ['write Retry-After', 'POST', 'gh: Forbidden (HTTP 403)', 'HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\n\r\n{}'],
  ['colorized gh response', 'POST', 'gh: Forbidden (HTTP 403)',
    '\x1b[1mHTTP/2.0 403 Forbidden\x1b[0m\r\nRetry-After: 60\r\n\r\n{}'],
  ['read Retry-After', 'GET', 'gh: Too Many Requests (HTTP 429)', 'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 60\r\n\r\n{}'],
  ['live target-state Retry-After', 'STATE', 'gh: Too Many Requests (HTTP 429)', 'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 60\r\n\r\n{}'],
  ['exhausted primary quota', 'POST', 'gh: Forbidden (HTTP 403)', `HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${primaryReset}\r\n\r\n{}`],
  ['a secondary limit on a read', 'GET', 'gh: Forbidden (HTTP 403)',
    'HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 12\r\n\r\n{"message":"You have exceeded a secondary rate limit."}'],
]) {
  test(`${description} suspends all remaining GitHub work and preserves every finding`, (t) => {
    const { run, posts, attempts, callsAfterSignal, advance } = fixture(t, twoPairs, {}, {
      clock: scanClock, failures: [{ verb, number: 2, value: 1, message, headers, remaining: 1 }],
    });
    const first = run('--comment');
    assert.equal(first.status, 1, first.stderr);
    assert.deepEqual(first.stdout.trim().split(/\r?\n/), bothFindings);
    assert.match(first.stderr, /retry|cooldown|backoff|rate.limit/i);
    assert.deepEqual(callsAfterSignal(), []);
    assert.deepEqual(attempts('GET'), [[2, 1]]);
    assert.deepEqual(attempts('POST'), verb === 'POST' ? [[2, 1]] : []);
    assert.deepEqual(posts(), []);
    advance(24 * 60 * 60 * 1000);
    const later = run('--comment');
    assert.equal(later.status, 0, later.stderr);
    assert.deepEqual(later.stdout.trim().split(/\r?\n/), bothFindings);
    assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }, laterPost]);
  });
}

test('a successful POST that consumes the last request postpones the later pair', (t) => {
  const { run, posts, callsAfterSignal, advance } = fixture(t, twoPairs, {}, {
    clock: scanClock, failures: [{ verb: 'POST', number: 2, value: 1, remaining: 1, success: true,
      extraHeaders: `X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${primaryReset}` }],
  });
  const first = run('--comment');
  assert.equal(first.status, 1, first.stderr);
  assert.deepEqual(first.stdout.trim().split(/\r?\n/), bothFindings);
  assert.deepEqual(callsAfterSignal(), []);
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }]);
  advance(180_000);
  const later = run('--comment');
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }, laterPost]);
});

test('a zero Retry-After permits later work without remembering a denied pair', (t) => {
  const { run, posts } = fixture(t, twoPairs, {}, {
    clock: scanClock, failures: [{ verb: 'POST', number: 2, value: 1, remaining: 1,
      message: 'gh: Forbidden (HTTP 403)', headers: 'HTTP/2.0 403 Forbidden\r\nRetry-After: 0\r\n\r\n{}' }],
  });
  assert.equal(run('--comment').status, 1);
  assert.deepEqual(posts(), [laterPost]);
  const next = run('--comment');
  assert.equal(next.status, 0, next.stderr);
  assert.deepEqual(posts(), [laterPost, { number: 2, body: 'possible duplicate of #1' }]);
});

test('an HTTP 200 GraphQL RATE_LIMITED error pauses later requests', (t) => {
  const { run, posts, callsAfterSignal, advance } = fixture(t, twoPairs, {}, {
    clock: scanClock, failures: [{ verb: 'GET', number: 2, value: 1, remaining: 1, success: true,
      responseBody: { errors: [{ type: 'RATE_LIMITED', message: 'Request budget exhausted' }], pageInfo: null, bodies: [] } }],
  });
  const first = run('--comment');
  assert.equal(first.status, 1, first.stderr);
  assert.deepEqual(first.stdout.trim().split(/\r?\n/), bothFindings);
  assert.deepEqual(callsAfterSignal(), []);
  assert.deepEqual(posts(), []);
  advance(24 * 60 * 60 * 1000);
  const later = run('--comment');
  assert.equal(later.status, 0, later.stderr);
  assert.deepEqual(posts(), [{ number: 2, body: 'possible duplicate of #1' }, laterPost]);
});

test('a throttled issue continuation reports matches already known without posting from an incomplete scan', (t) => {
  const others = Array.from({ length: 99 }, (_, i) => ({ number: i + 3, state: 'open', body: '' }));
  const { run, posts, callsAfterSignal, attempts } = fixture(t, [[...twoPairs[0].slice(0, 2), ...others]], {}, {
    clock: scanClock, failures: [{ verb: 'ISSUES', number: 0, value: 2, remaining: 1,
      message: 'gh: Forbidden (HTTP 403)', headers: 'HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\n\r\n{}' }],
  });
  const result = run('--comment');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout.trim(), bothFindings[0]);
  assert.match(result.stderr, /retry|cooldown|backoff|rate.limit/i);
  assert.deepEqual(callsAfterSignal(), []);
  assert.deepEqual(attempts('POST'), []);
  assert.deepEqual(posts(), []);
});

test('a denied pair leaves other existing and newly opened matches on the same issue eligible', (t) => {
  const { run, posts, attempts, reopen } = fixture(t, [[
    issue(1, 'worker.mjs:first:a'), issue(2, 'worker.mjs:second:b'), issue(3, 'worker.mjs:third:c', { state: 'closed' }),
    issue(4, 'worker.mjs:first+second+third:all'),
  ]], {}, { failures: [{ verb: 'POST', number: 4, value: 1, message: 'gh: Gone (HTTP 410)', remaining: 1 }] });
  const first = run('--comment');
  assert.notEqual(first.status, 0);
  assert.deepEqual(attempts('POST'), [[4, 1], [4, 2]]);
  assert.deepEqual(posts(), [{ number: 4, body: 'possible duplicate of #2' }]);
  reopen(3);
  const second = run('--comment');
  assert.notEqual(second.status, 0);
  assert.match(second.stdout, /#4 possible duplicate of #3/);
  assert.deepEqual(attempts('POST'), [[4, 1], [4, 2], [4, 3]]);
  assert.deepEqual(posts(), [
    { number: 4, body: 'possible duplicate of #2' },
    { number: 4, body: 'possible duplicate of #3' },
  ]);
});
