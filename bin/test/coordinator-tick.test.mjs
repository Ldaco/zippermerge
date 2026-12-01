import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const tick = fileURLToPath(new URL('../coordinator-tick.mjs', import.meta.url));

function scratchBoard(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'zm-coordinator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mock = path.join(root, 'mock.mjs');
  writeFileSync(mock, `
    import childProcess from 'node:child_process';
    import { appendFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import os from 'node:os';
    import path from 'node:path';

    const mode = process.env.TEST_COORDINATOR_MODE;
    const root = process.env.CHAT_DIR;
    let boardCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url) !== 'http://127.0.0.1:4747/api/board') throw new Error('unexpected request');
      boardCalls++;
      if (mode === 'board-offline' || (mode === 'board-starting' && boardCalls === 1)) {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      }
      return Response.json({ meta: { stale: mode === 'stale-owner' }, prs: {
        fetchedAt: new Date().toISOString(), rateLimited: mode === 'board-backoff',
        items: [{ number: 123, owner: mode === 'stale-owner' ? 'former-agent' : 'agent', draft: false }],
      } });
    };
    const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
    const execFile = childProcess.execFile;
    childProcess.execFile = (command, args, opts, callback) => {
      if (command !== 'gh') return execFile(command, args, opts, callback);
      const dependencyError = /^dependency-(404|429)$/.exec(mode);
      if (dependencyError && args.includes('number=456') && args.includes('name=dependency')) {
        const status = dependencyError[1];
        return queueMicrotask(() => callback(new Error('HTTP ' + status), 'HTTP/2 ' + status + '\\n\\n', ''));
      }
      if (args[0] !== 'api' || args[1] !== 'graphql' || !args.includes('number=123')) {
        throw new Error('unexpected GitHub command: ' + args.join(' '));
      }
      appendFileSync(path.join(root, 'gh-calls'), 'check\\n');
      if (mode === 'rate-limit') {
        return queueMicrotask(() => callback(new Error('HTTP 429'), 'HTTP/2 429 Too Many Requests\\n\\n', ''));
      }
      const head = 'a'.repeat(40);
      const hasFindings = mode === 'findings' || dependencyError;
      const pullRequest = {
        state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head,
        author: { login: 'agent' }, reviewDecision: null,
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS' } } }] },
        reviewThreads: connection(mode === 'review' ? [{ isResolved: false }] : []),
        reviews: connection([{
          id: 'review', state: hasFindings ? 'COMMENTED' : 'APPROVED',
          body: hasFindings ? 'Codex review of ' + head + ' - Verdict: findings\\n\\n1. Needs a fix.' : 'Looks good',
          url: 'https://github.com/example/repo/pull/123#pullrequestreview-42', author: { login: 'reviewer' },
          commit: { oid: head }, submittedAt: '2026-01-01T00:00:00Z',
        }]),
      };
      const data = { repository: { pullRequest } };
      return queueMicrotask(() => callback(null, JSON.stringify({ data }), ''));
    };
    let total = 0;
    os.cpus = () => {
      total += 100;
      return [{ times: { user: mode === 'busy' ? total : 0, idle: mode === 'busy' ? 0 : total } }];
    };
    syncBuiltinESMExports();
  `);
  const drainer = path.join(root, 'queue drainer.mjs');
  writeFileSync(drainer, `
    import { appendFileSync } from 'node:fs';
    import path from 'node:path';
    appendFileSync(path.join(process.env.CHAT_DIR, 'drained'), 'run\\n');
  `);

  const log = path.join(root, 'log');
  function posts() {
    try {
      return readdirSync(log).filter((name) => name.endsWith('.md'))
        .map((name) => readFileSync(path.join(log, name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  function run(mode = '', env = {}) {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, tick, 'coordinator', '--require-ci'], {
      cwd: root, timeout: 20000, encoding: 'utf8', windowsHide: true,
      env: {
        ...process.env, CHAT_DIR: root, ZM_HUMAN: 'human', ZM_PR_REPO: 'example/repo',
        BOARD_URL: 'http://127.0.0.1:4747/api/board', TEST_COORDINATOR_MODE: mode,
        ZM_COORDINATOR_DRAIN_SCRIPT: '', ZM_COORDINATOR_CPU_CAP: '', ...env,
      },
    });
    assert.ifError(result.error);
    return result;
  }
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result;
  }
  return { root, drainer, ok, run, posts };
}

test('independent coordinator runs forward changed readiness and review blockers to the board', (t) => {
  const { root, ok, posts } = scratchBoard(t);
  ok('review');
  assert.equal(posts().length, 1);
  assert.match(posts()[0], /@agent .*NOT READY example\/repo#123.*1 unresolved review thread/);
  ok('review');
  assert.equal(posts().length, 1, 'a fresh process must remember what was already posted');
  ok();
  assert.equal(posts().length, 2);
  assert.ok(posts().some((post) => /@agent READY example\/repo#123 .*CI=SUCCESS/.test(post)));
  assert.throws(() => readFileSync(path.join(root, 'drained')), { code: 'ENOENT' });
});

test('queue draining requires an explicit cap and defers while the machine is busy', (t) => {
  const { root, drainer, run, ok, posts } = scratchBoard(t);
  const config = { ZM_COORDINATOR_DRAIN_SCRIPT: drainer };
  const drained = path.join(root, 'drained');
  assert.equal(run('', config).status, 2);
  config.ZM_COORDINATOR_CPU_CAP = '75';
  ok('busy', config);
  assert.throws(() => readFileSync(drained), { code: 'ENOENT' });
  assert.ok(posts().some((post) => /Launch queue deferred.*CPU cap/.test(post)));
  ok('', config);
  assert.equal(readFileSync(drained, 'utf8'), 'run\n');
  assert.ok(posts().some((post) => /Launch queue drain completed/.test(post)));
});

test('coordinator respects board backoff and persists a GitHub rate-limit deadline across runs', (t) => {
  const { root, ok } = scratchBoard(t);
  const calls = path.join(root, 'gh-calls');
  ok('board-backoff');
  assert.throws(() => readFileSync(calls), { code: 'ENOENT' });
  ok('rate-limit');
  assert.equal(readFileSync(calls, 'utf8'), 'check\n');
  ok();
  assert.equal(readFileSync(calls, 'utf8'), 'check\n');
});

test('coordinator retries a dashboard that has not started listening yet', (t) => {
  const { ok, posts } = scratchBoard(t);
  ok('board-starting');
  assert.ok(posts().some((post) => /@agent READY example\/repo#123/.test(post)));
});

test('coordinator forwards a findings-only review link and withholds READY', (t) => {
  const { ok, posts } = scratchBoard(t);
  ok('findings');
  const notices = posts();
  assert.ok(notices.some((post) => /@agent .*NOT READY example\/repo#123/.test(post)), notices.join('\n'));
  assert.ok(notices.some((post) => post.includes('https://github.com/example/repo/pull/123#pullrequestreview-42')));
  ok('findings');
  assert.deepEqual(posts(), notices);
});

for (const status of [404, 429]) {
  test(`coordinator forwards verified review links when a dependency lookup fails with HTTP ${status}`, (t) => {
    const { root, ok, posts } = scratchBoard(t);
    writeFileSync(path.join(root, 'deps.json'), JSON.stringify({ 'example/repo#123': ['example/dependency#456'] }));
    ok(`dependency-${status}`);
    const notices = posts().join('\n');
    assert.match(notices, /@agent Review findings from reviewer .*#pullrequestreview-42/);
    assert.match(notices, new RegExp(`@agent NOT READY example/repo#123 .*HTTP ${status}`));
    assert.doesNotMatch(notices, /@agent READY/);
    ok(`dependency-${status}`);
    assert.equal(posts().join('\n'), notices);
  });
}

test('coordinator avoids stale ownership while waiting for a fresh dashboard snapshot', (t) => {
  const { root, ok, posts } = scratchBoard(t);
  ok('stale-owner');
  assert.deepEqual(posts(), []);
  assert.throws(() => readFileSync(path.join(root, 'gh-calls')), { code: 'ENOENT' });
  ok();
  assert.equal(posts().length, 1);
  assert.match(posts()[0], /@agent READY example\/repo#123/);
});

test('the opted-in local queue keeps running through GitHub backoff and dashboard failure', (t) => {
  const { root, drainer, ok, run } = scratchBoard(t);
  const config = { ZM_COORDINATOR_DRAIN_SCRIPT: drainer, ZM_COORDINATOR_CPU_CAP: '75' };
  const drained = path.join(root, 'drained');
  const calls = path.join(root, 'gh-calls');
  ok('board-backoff', config);
  assert.equal(readFileSync(drained, 'utf8'), 'run\n');
  assert.throws(() => readFileSync(calls), { code: 'ENOENT' });
  const offline = run('board-offline', config);
  assert.equal(offline.status, 1, offline.stderr);
  assert.equal(readFileSync(drained, 'utf8'), 'run\n'.repeat(2));
  ok('rate-limit', config);
  ok('', config);
  assert.equal(readFileSync(drained, 'utf8'), 'run\n'.repeat(4));
  assert.equal(readFileSync(calls, 'utf8'), 'check\n');
});
