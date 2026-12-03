import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { summarizeCi } from '../pr-ci.mjs';

const tick = fileURLToPath(new URL('../coordinator-tick.mjs', import.meta.url));
const chatScript = fileURLToPath(new URL('../../chat.sh', import.meta.url)).replaceAll('\\', '/');
const successfulRun = { status: 'completed', conclusion: 'success' };
const successfulChecks = summarizeCi([successfulRun]);

function scratchBoard(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'zm-coordinator-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mock = path.join(root, 'mock.mjs');
  writeFileSync(mock, `
    import childProcess from 'node:child_process';
    import fs from 'node:fs';
    import fsp from 'node:fs/promises';
    import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import os from 'node:os';
    import path from 'node:path';
    import { readLandingHold } from '${new URL('../pr-holds.mjs', import.meta.url).href}';

    const mode = process.env.TEST_COORDINATOR_MODE;
    const root = process.env.CHAT_DIR;
    const replay = JSON.parse(process.env.TEST_COORDINATOR_REPLAY || 'null');
    const publisher = process.argv[1]?.endsWith('coordinator-publication.mjs');
    if (publisher && replay?.holdsAfterLinkFailure) {
      fsp.link = async () => {
        writeFileSync(path.join(root, 'state', 'pr-holds.json'), replay.holdsAfterLinkFailure);
        throw Object.assign(new Error('unsupported hard links'), { code: 'ENOTSUP' });
      };
    }
    const scheduler = process.argv[1]?.endsWith('coordinator-tick.mjs');
    const fault = replay?.readFault;
    if (fault && (publisher || scheduler)) {
      for (const [module, method] of [[fs, 'readFileSync'], [fsp, 'readFile'], [fsp, 'readdir']]) {
        const original = module[method];
        module[method] = function(file, ...args) {
          const name = typeof file === 'string' ? path.basename(file) : '';
          const folder = typeof file === 'string' ? path.basename(path.dirname(file)) : '';
          if ((publisher && (fault === name || (fault === 'prepared record' && folder.startsWith('.post.'))))
            || (scheduler && method === 'readdir' && fault === name + ' listing')
            || (scheduler && folder + ' receipt' === fault && name.endsWith('.md'))) {
            throw Object.assign(new Error('injected I/O error: ' + fault), { code: replay.faultCode ?? 'EIO' });
          }
          return original.call(this, file, ...args);
        };
      }
    }
    if (replay?.noticeTime) {
      globalThis.Date = class extends Date {
        constructor(...args) { super(...(args.length ? args : [replay.noticeTime])); }
      };
    }
    if (replay?.now !== undefined) Date.now = () => replay.now;
    let headCalls = 0;
    globalThis.fetch = async (url, { method = 'GET' } = {}) => {
      const target = new URL(url);
      if (target.origin + target.pathname !== 'http://127.0.0.1:4747/api/board') throw new Error('unexpected request');
      const publication = target.searchParams.get('publication');
      if (publication && fault === 'dashboard') throw new Error('injected dashboard read failure');
      if (method === 'HEAD') {
        const headers = replay?.liveHeaders?.[headCalls++];
        return new Response(null, { headers });
      }
      if (replay) {
        const { prs } = replay.board;
        const posting = existsSync(path.join(root, 'posting'));
        const items = prs.items.map((pr) => ({
          ...pr,
          ...(publication && posting && 'ownerBeforePost' in replay && { owner: replay.ownerBeforePost }),
          ...(publication && posting && 'ownershipBeforePost' in replay && { ownershipState: replay.ownershipBeforePost }),
          ...(publication && posting && 'headBeforePost' in replay && { sha: replay.headBeforePost }),
          ...(publication && posting && 'baseBeforePost' in replay && { baseRef: replay.baseBeforePost }),
          ...(publication && posting && 'checksBeforePost' in replay && { checks: replay.checksBeforePost ?? undefined }),
        }));
        if (publication) {
          const prs = await Promise.all(publication.split(',').map(async (number) => {
            const pr = items.find((item) => String(item.number) === number);
            const hold = pr && await readLandingHold(path.join(root, 'state', 'pr-holds.json'), pr).catch(() => null);
            return pr ? { inventoryObservedAt: Date.now(), ...pr, hold } : null;
          }));
          if (replay.holdsAfterSnapshot !== undefined) {
            mkdirSync(path.join(root, 'state'), { recursive: true });
            writeFileSync(path.join(root, 'state', 'pr-holds.json'), replay.holdsAfterSnapshot);
          }
          for (const [file, contents] of Object.entries(replay.afterSnapshotFiles || {})) {
            writeFileSync(path.join(root, file), contents);
          }
          return Response.json({ inventoryStatus: 200, rateLimitUntil: 0, pr: prs[0], prs, ...replay.publicationMeta });
        }
        return Response.json({ ...replay.board, prs: { ...prs, items } }, { headers: replay.headers });
      }
      const startup = path.join(root, 'board-started');
      const starting = mode === 'board-starting' && !existsSync(startup);
      if (starting) writeFileSync(startup, '');
      if (mode === 'board-offline' || starting) {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      }
      const pr = {
        number: 123, owner: mode === 'stale-owner' ? 'former-agent' : 'agent', draft: false,
        sha: 'a'.repeat(40), baseRef: 'main', updatedAt: ${JSON.stringify(reviewUpdatedAt)}, checks: ${JSON.stringify(successfulChecks)},
      };
      if (publication) return Response.json({ inventoryStatus: 200, rateLimitUntil: 0,
        prs: [{ ...pr, inventoryObservedAt: Date.now(), hold: '' }] });
      return Response.json({ meta: { stale: mode === 'stale-owner' }, prs: {
        fetchedAt: new Date().toISOString(), rateLimited: mode === 'board-backoff',
        items: [pr],
      } });
    };
    const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
    const githubCalls = new Map();
    const execFile = childProcess.execFile;
    childProcess.execFile = (command, args, opts, callback) => {
      if (command !== 'gh') {
        if (replay?.interruptBeforeCheckpoint && args[1] === 'coordinator-checkpoint') {
          writeFileSync(path.join(root, 'interrupted-checkpoint.json'), JSON.stringify(args.slice(1)));
          process.exit(73);
        }
        if (args[1] === 'post' && (replay?.interruptBeforeAppend || replay?.interruptBeforeKey === args.at(-1))) {
          writeFileSync(path.join(root, 'interrupted-post.json'), JSON.stringify(args.slice(1)));
          process.exit(72);
        }
        if (args[1] === 'post') {
          writeFileSync(path.join(root, 'posting'), '');
          if (replay?.holdBeforePost && args[4].includes(' READY ')) writeFileSync(path.join(root, 'state', 'pr-holds.json'), JSON.stringify(replay.holdBeforePost));
          if (replay?.depsBeforePost !== undefined) writeFileSync(path.join(root, 'deps.json'), replay.depsBeforePost);
        }
        if (args[1] === 'post' && (replay?.advanceReader || replay?.lateDelivery)) {
          const chat = (...params) => {
            const result = childProcess.spawnSync(command, [args[0], ...params], { ...opts, encoding: 'utf8' });
            if (result.status !== 0) throw result.error || new Error(result.stderr);
            return result.stdout;
          };
          if (replay.advanceReader) {
            chat('post', 'another-agent', 'note', 'Board entry published during the delay');
            writeFileSync(path.join(root, 'early-read'), chat('new', 'agent'));
          }
          if (replay.lateDelivery) {
            chat(...replay.lateDelivery);
          }
        }
        if (replay?.interruptAfterAppend && args[1] === 'post') {
          return execFile(command, args, opts, (error, stdout, stderr) => {
            if (error) return callback(error, stdout, stderr);
            process.exit(71);
          });
        }
        return execFile(command, args, opts, callback);
      }
      if (replay) {
        if (args[0] !== 'api' || args[1] !== 'graphql') throw new Error('expected GitHub GraphQL');
        const field = (name) => args.find((arg) => arg.startsWith(name + '='))?.slice(name.length + 1);
        const number = field('number');
        const cursor = field('endCursor');
        const key = field('owner') + '/' + field('name') + '#' + number + (cursor ? ':' + cursor : '');
        appendFileSync(path.join(root, 'gh-calls'), key + '\\n');
        const fixture = replay.github?.[key];
        const index = githubCalls.get(key) ?? 0;
        githubCalls.set(key, index + 1);
        const reply = Array.isArray(fixture) ? fixture[index] : fixture;
        if (!reply) throw new Error('unexpected GitHub request for ' + key);
        if (reply.advanceClockMs) {
          replay.now += reply.advanceClockMs;
          process.env.TEST_COORDINATOR_REPLAY = JSON.stringify(replay);
        }
        if (reply.interrupt) process.exit(70);
        if (replay.publishDuringCheck) {
          const late = childProcess.spawnSync(process.env.ZM_COORDINATOR_BASH || 'bash', replay.publishDuringCheck, {
            env: { ...process.env, CHAT_DIR: root.split(path.sep).join('/') }, encoding: 'utf8', windowsHide: true,
          });
          if (![0, 75].includes(late.status)) throw late.error || new Error(late.stderr);
          writeFileSync(path.join(root, 'late-publisher-status'), String(late.status));
        }
        const { status = 200, headers = '', body = {} } = reply;
        const output = 'HTTP/2 ' + status + '\\r\\n' + headers + '\\r\\n' + JSON.stringify(body);
        return queueMicrotask(() => callback(status >= 400 ? new Error('HTTP ' + status) : null, output, ''));
      }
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
        state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'main', updatedAt: ${JSON.stringify(reviewUpdatedAt)},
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
  const nodeOptions = `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(mock).href}`.trim();
  function posts() {
    try {
      return readdirSync(log).filter((name) => name.endsWith('.md'))
        .map((name) => readFileSync(path.join(log, name), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }
  const fixtureClaims = new Set();
  function writeClaims(items) {
    const status = path.join(root, 'status');
    mkdirSync(status, { recursive: true });
    const claims = new Map();
    for (const { owner, number } of items) {
      if (!owner) continue;
      if (!claims.has(owner)) claims.set(owner, []);
      claims.get(owner).push('example/repo#' + number);
    }
    for (const owner of fixtureClaims) if (!claims.has(owner)) rmSync(path.join(status, owner + '.md'), { force: true });
    fixtureClaims.clear();
    for (const [owner, refs] of claims) {
      writeFileSync(path.join(status, owner + '.md'), '# ' + owner + '\nPRs: ' + refs.join(', ') + '\n');
      fixtureClaims.add(owner);
    }
  }
  function run(mode = '', env = {}, requireCi = true) {
    const input = JSON.parse(env.TEST_COORDINATOR_REPLAY || 'null');
    writeClaims(input?.board?.prs?.items ?? [{ number: 123, owner: 'agent' }]);
    const args = requireCi ? [tick, 'coordinator', '--require-ci'] : [tick, 'coordinator'];
    const result = spawnSync(process.execPath, args, {
      cwd: root, timeout: 20000, encoding: 'utf8', windowsHide: true,
      env: {
        ...process.env, CHAT_DIR: root, ZM_HUMAN: 'human', ZM_PR_REPO: 'example/repo',
        BOARD_URL: 'http://127.0.0.1:4747/api/board', TEST_COORDINATOR_MODE: mode,
        TEST_COORDINATOR_REPLAY: '',
        NODE_OPTIONS: nodeOptions,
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
  const replay = (input, requireCi) => run('', { TEST_COORDINATOR_REPLAY: JSON.stringify(input) }, requireCi);
  function runChat(args, input, stdin) {
    if (input?.board?.prs?.items) writeClaims(input.board.prs.items);
    const result = spawnSync('bash', [chatScript, ...args], {
      cwd: root, encoding: 'utf8', windowsHide: true, input: stdin,
      env: {
        ...process.env, CHAT_DIR: root.replaceAll('\\', '/'), ZM_HUMAN: 'human', ZM_PR_REPO: 'example/repo',
        ...(input && {
          BOARD_URL: 'http://127.0.0.1:4747/api/board', NODE_OPTIONS: nodeOptions,
          TEST_COORDINATOR_REPLAY: JSON.stringify(input),
        }),
      },
    });
    assert.ifError(result.error);
    return result;
  }
  function chat(...args) {
    const result = runChat(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function appendPending(delivery, input, candidate, destination, id = delivery.id) {
    return spawnSync(process.execPath, [fileURLToPath(new URL('../coordinator-publication.mjs', import.meta.url)),
      '123', id, candidate, destination], { cwd: root, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, CHAT_DIR: root, ZM_PR_REPO: 'example/repo', BOARD_URL: 'http://127.0.0.1:4747/api/board',
        TEST_COORDINATOR_REPLAY: JSON.stringify(input), NODE_OPTIONS: nodeOptions } });
  }
  return { root, drainer, ok, run, posts, replay, chat, runChat, appendPending };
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

test('an invalid PR repository does not stop an approved local drainer', (t) => {
  const { root, drainer, run } = scratchBoard(t);
  const result = run('', {
    ZM_PR_REPO: 'invalid', ZM_COORDINATOR_DRAIN_SCRIPT: drainer, ZM_COORDINATOR_CPU_CAP: '75',
  });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(readFileSync(path.join(root, 'drained'), 'utf8'), 'run\n');
  assert.throws(() => readFileSync(path.join(root, 'gh-calls')), { code: 'ENOENT' });
});

// Round-three scratch-board replays. Each child receives the board JSON and
// GitHub response envelopes for one tick, with the same state directory on restart.
const replayNow = Date.parse('2026-12-01T21:00:00Z');
const reviewLink = 'https://github.com/example/repo/pull/123#pullrequestreview-42';
const replayHead = '67c48ca4fb0046a15a4661b2a9d0a4ef69070e9a';
const reviewUpdatedAt = '2026-12-01T20:50:00Z';
function replayBoard(items = [{ number: 123, owner: 'agent' }], overrides = {}) {
  return { meta: { stale: false }, prs: {
    fetchedAt: new Date(replayNow).toISOString(),
    items: items.map((pr) => ({ draft: false, baseRef: 'main', sha: replayHead, updatedAt: reviewUpdatedAt, checks: successfulChecks, ...pr })), ...overrides,
  } };
}

function replayPullRequest({ findings = false, ...overrides } = {}) {
  const head = replayHead;
  const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
  const pullRequest = {
    state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: head, baseRefName: 'main', updatedAt: reviewUpdatedAt,
    author: { login: 'agent' }, reviewDecision: null,
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS' } } }] },
    reviewThreads: connection([]),
    reviews: connection([{
      id: 'review-42', url: reviewLink, state: 'COMMENTED', author: { login: 'reviewer' },
      body: `Codex review of ${head} - Verdict: ${findings ? 'findings\n\n1. Needs a fix.' : 'approve'}`,
      commit: { oid: head }, submittedAt: '2026-12-01T20:50:00Z',
    }]),
    ...overrides,
  };
  return { body: { data: { repository: { pullRequest } } } };
}

test('finding notice revision defers a paused link and rechecks each active ID after dismissal', (t) => {
  const { root, replay, runChat, posts } = scratchBoard(t);
  const key = 'example/repo#123';
  const input = { board: replayBoard(), github: { [key]: replayPullRequest({ findings: true }) }, now: replayNow };
  assert.equal(replay({ ...input, interruptBeforeKey: '123:review-42' }).status, 72);
  const post = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
  const updatedAt = '2026-12-01T21:00:01Z';
  const board = replayBoard([{ number: 123, owner: 'agent', updatedAt }]);
  const updated = replayPullRequest({ findings: true, updatedAt });
  const reviews = updated.body.data.repository.pullRequest.reviews.nodes;
  const activeLink = reviewLink.replace('-42', '-43');
  reviews.push({ ...reviews[0], id: 'review-43', url: activeLink, author: { login: 'active-reviewer' } });
  reviews[0].state = 'DISMISSED';
  reviews.push({ ...reviews[0], id: 'other-approval', state: 'APPROVED', body: 'Verified.', author: { login: 'another-reviewer' } });
  const next = { board, github: { [key]: updated }, now: replayNow + 1000 };
  for (const context of [next, { ...input, now: replayNow + 60000 }]) {
    const delayed = runChat(post, context);
    assert.equal(delayed.status, 75, delayed.stderr);
    assert.ok(!posts().some((p) => p.includes(reviewLink)));
  }
  const recovered = replay(next);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.ok(!posts().some((p) => p.includes(reviewLink)));
  assert.equal(posts().filter((p) => p.includes(activeLink)).length, 1);
});

test('finding notice revision requires a verified timestamp on the GitHub scan', (t) => {
  const { replay, posts } = scratchBoard(t);
  const reply = replayPullRequest({ findings: true, updatedAt: null });
  const result = replay({ board: replayBoard(), github: { 'example/repo#123': reply } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /review revision/i);
  assert.ok(!posts().some((p) => p.includes(reviewLink)));
});

for (const outcome of ['active', 'dismissed', 'unavailable', 'backoff']) {
  test(`finding proof after a slow dependency rechecks the ${outcome} review`, (t) => {
    const { root, replay, posts } = scratchBoard(t);
    const key = 'example/repo#123';
    const dep = 'example/dep#1';
    writeFileSync(path.join(root, 'deps.json'), JSON.stringify({ [key]: [dep] }));
    const updatedAt = '2026-12-01T21:00:12Z';
    const board = replayBoard([{ number: 123, owner: 'agent', updatedAt }]);
    const initial = replayPullRequest({ findings: true });
    const latest = replayPullRequest({ findings: true, updatedAt });
    if (outcome === 'dismissed') latest.body.data.repository.pullRequest.reviews.nodes[0].state = 'DISMISSED';
    const slow = { advanceClockMs: 12000, body: { data: { repository: { pullRequest: { merged: true } } } } };
    const github = {
      [key]: [initial, outcome === 'unavailable' ? { status: 503 } : latest],
      [dep]: outcome === 'backoff' ? { advanceClockMs: 12000, status: 429, headers: 'Retry-After: 1200\r\n' } : slow,
    };
    const result = replay({ board, github, now: replayNow });
    assert.equal(result.status, outcome === 'unavailable' ? 1 : 0, result.stderr);
    const calls = () => readFileSync(path.join(root, 'gh-calls'), 'utf8').trim().split('\n');
    assert.deepEqual(calls(), outcome === 'backoff' ? [key, dep] : [key, dep, key]);
    assert.equal(posts().filter((p) => p.includes(reviewLink)).length, outcome === 'active' ? 1 : 0);
    if (outcome === 'backoff') assert.match(posts().join('\n'), /paused after a GitHub rate limit/);
    if (outcome === 'active') {
      const next = replay({ board, github: { [key]: latest, [dep]: slow }, now: replayNow + 60000 });
      assert.equal(next.status, 0, next.stderr);
      assert.deepEqual(calls(), [key, dep, key, key, dep], 'a delivered finding needs no publication refresh');
      assert.equal(posts().filter((p) => p.includes(reviewLink)).length, 1);
    }
  });
}

test('final review proof rejects a paused READY after its review revision changes or its proof expires', (t) => {
  const { root, replay, runChat, posts } = scratchBoard(t);
  const number = 'example/repo#123';
  const input = { board: replayBoard(), github: { [number]: replayPullRequest() }, now: replayNow };
  const paused = replay({ ...input, interruptBeforeAppend: true });
  assert.equal(paused.status, 72, paused.stderr);
  const oldPost = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
  const changedAt = '2026-12-01T21:00:01Z';
  const board = replayBoard([{ number: 123, owner: 'agent', updatedAt: changedAt }]);
  const github = { [number]: replayPullRequest({ updatedAt: changedAt, reviewDecision: 'CHANGES_REQUESTED' }) };
  for (const current of [{ board, github, now: replayNow + 1000 }, { ...input, now: replayNow + 60000 }]) {
    const delayed = runChat(oldPost, current);
    assert.equal(delayed.status, 75, delayed.stderr);
    assert.deepEqual(posts(), []);
  }
  const next = replay({ board, github });
  assert.equal(next.status, 0, next.stderr);
  assert.match(posts().join('\n'), /NOT READY .*CHANGES_REQUESTED/);
});

for (const mixedCi of [false, true]) {
  test(`negative verdict review proof rejects a delayed ${mixedCi ? 'review and CI' : 'review-only'} blocker after approval`, (t) => {
    const { root, replay, runChat, posts } = scratchBoard(t);
    const key = 'example/repo#123';
    const ci = mixedCi ? { commits: { nodes: [{ commit: { oid: replayHead, statusCheckRollup: { state: 'FAILURE' } } }] } } : {};
    const checks = mixedCi ? summarizeCi([failedRun], 'none') : successfulChecks;
    const board = (updatedAt) => replayBoard([{ number: 123, owner: 'agent', checks, updatedAt }]);
    const input = { board: board(reviewUpdatedAt), github: { [key]: replayPullRequest({ findings: true, ...ci }) }, now: replayNow };
    const paused = replay({ ...input, interruptBeforeKey: '123' });
    assert.equal(paused.status, 72, paused.stderr);
    const post = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
    const updatedAt = '2026-12-01T21:00:01Z';
    const next = { board: board(updatedAt), github: { [key]: replayPullRequest({ updatedAt, ...ci }) }, now: replayNow + 1000 };
    for (const current of [next, { ...input, now: replayNow + 60000 }]) {
      const delayed = runChat(post, current);
      assert.equal(delayed.status, 75, delayed.stderr);
      assert.deepEqual(posts(), []);
    }
    const recovered = replay(next);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.match(posts().join('\n'), mixedCi ? /@agent NOT READY .*CI FAILURE/ : /@agent READY/);
    assert.doesNotMatch(posts().join('\n'), /review findings from reviewer|no real review/i);
  });
}

test('negative verdict review proof rechecks cleared findings, changes requested and paginated threads', (t) => {
  const { replay, posts } = scratchBoard(t);
  const rows = [123, 124, 125, 126].map((number) => ({ number, owner: 'agent' }));
  const first = replayPullRequest({ findings: true });
  const changeRequest = replayPullRequest({ reviewDecision: 'CHANGES_REQUESTED' });
  const pagination = replayPullRequest({ reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'threads' } } });
  const threadPage = (isResolved) => replayPullRequest({ reviewThreads: { nodes: [{ id: 'thread', isResolved }], pageInfo: { hasNextPage: false } } });
  const github = {
    'example/repo#123': [first, replayPullRequest()],
    'example/repo#124': [changeRequest, replayPullRequest()],
    'example/repo#125': pagination, 'example/repo#125:threads': [threadPage(false), threadPage(true)],
    'example/repo#126': [first, { status: 503 }],
  };
  const result = replay({ board: replayBoard(rows), github, now: replayNow });
  assert.doesNotMatch(posts().join('\n'), /NOT READY|Review findings|unresolved review thread/i);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /example\/repo#126.*503/);
});

for (const change of ['change request', 'findings', 'reopened thread on page two', 'unreadable review page', 'different green review', 'missing revision']) {
  test(`final review proof withholds READY for ${change}`, (t) => {
    const { replay, posts } = scratchBoard(t);
    const key = 'example/repo#123';
    const latest = replayPullRequest({ findings: change === 'findings' });
    const pr = latest.body.data.repository.pullRequest;
    const github = { [key]: [replayPullRequest(), latest] };
    if (change === 'change request') pr.reviews.nodes[0].state = 'CHANGES_REQUESTED';
    if (change === 'reopened thread on page two') {
      pr.reviewThreads.pageInfo = { hasNextPage: true, endCursor: 'threads' };
      github[key + ':threads'] = replayPullRequest({ reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } } });
    }
    if (change === 'unreadable review page') {
      pr.reviews.pageInfo = { hasNextPage: true, endCursor: 'reviews' };
      github[key + ':reviews'] = { status: 503 };
    }
    if (change === 'different green review') pr.reviews.nodes[0].id = 'replacement-review';
    if (change === 'missing revision') delete pr.updatedAt;
    const result = replay({ board: replayBoard(), github });
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    assert.doesNotMatch(posts().join('\n'), /@agent READY/);
    const recovered = replay({ board: replayBoard(), github: { [key]: replayPullRequest() } });
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(posts().filter((post) => post.includes('@agent READY')).length, 1);
  });
}

for (const status of [401, 429]) {
  test(`final review proof preserves the GitHub HTTP ${status} incident`, (t) => {
    const { root, replay, posts } = scratchBoard(t);
    const key = 'example/repo#123';
    const github = { [key]: [replayPullRequest(), { status, headers: 'Retry-After: 1200\r\n' }] };
    const result = replay({ board: replayBoard(), github, now: replayNow });
    assert.doesNotMatch(posts().join('\n'), /@agent READY/);
    if (status === 401) {
      assert.equal(result.status, 1, result.stderr);
      assert.match(posts().join('\n'), /GitHub authentication failed/);
    } else {
      assert.match(posts().join('\n'), /paused after a GitHub rate limit/);
      const saved = JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8'));
      assert.equal(saved.rateLimitUntil, replayNow + 20 * 60 * 1000);
    }
  });
}

test('authentication errors across lookup types share one incident while other PRs stay checked', async (t) => {
  const { root, posts, replay } = scratchBoard(t);
  const board = replayBoard([{ number: 123, owner: 'alpha' }, { number: 124, owner: 'zeta' }]);
  const healthy = { 'example/repo#123': replayPullRequest(), 'example/repo#124': replayPullRequest() };
  const alerts = () => posts().filter((post) => /kind: alert/.test(post));
  assert.equal(replay({ board, github: healthy }).status, 0);
  assert.match(posts().join('\n'), /@alpha READY/);
  const calls = path.join(root, 'gh-calls');
  for (const lookup of ['PR', 'review page', 'dependency']) {
    const github = { ...healthy, 'example/repo#124': replayPullRequest({ mergeStateStatus: 'DIRTY' }) };
    if (lookup === 'review page') {
      github['example/repo#123'] = replayPullRequest({ reviews: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'page' } } });
      github['example/repo#123:page'] = { status: 401 };
    } else if (lookup === 'dependency') {
      writeFileSync(path.join(root, 'deps.json'), JSON.stringify({ 'example/repo#123': ['example/dep#1'] }));
      github['example/dep#1'] = { status: 401 };
    } else github['example/repo#123'] = { status: 401 };
    await t.test(lookup, () => {
      const before = readFileSync(calls, 'utf8').length;
      const result = replay({ board, github });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /authenticat.*401|401.*authenticat/i);
      assert.equal(alerts().length, 1);
      assert.match(alerts()[0], /GitHub authentication failed/i);
      assert.match(readFileSync(calls, 'utf8').slice(before), /example\/repo#124/);
    });
    assert.match(posts().join('\n'), /@zeta NOT READY .*DIRTY/);
    assert.ok(!posts().some((post) => post.includes('@alpha NOT READY') && post.includes('401')));
  }
  writeFileSync(path.join(root, 'deps.json'), '{}');
  assert.equal(replay({ board, github: healthy }).status, 0);
  assert.equal(replay({ board, github: { ...healthy, 'example/repo#123': { status: 401 } } }).status, 1);
  assert.equal(alerts().length, 2, 'a new incident after recovery must alert again');
});

test('an unverified PR lookup failure is visible to the scheduler and preserves the last verdict', (t) => {
  const { posts, replay } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
  assert.equal(replay(input).status, 0);
  const failed = replay({ board: input.board, github: { 'example/repo#123': { status: 503 } } });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /example\/repo#123.*503/);
  assert.equal(replay(input).status, 0);
  assert.equal(posts().filter((line) => line.includes('@agent READY')).length, 1);
});

for (const [label, response, rateLimited] of [
  ['denied access', { status: 403, headers: 'X-RateLimit-Remaining: 4999\r\n', body: { message: 'Resource not accessible by integration' } }, false],
  ['bare forbidden', { status: 403 }, false],
  ['unusable retry header', { status: 403, headers: 'Retry-After: unknown\r\n' }, false],
  ['GraphQL permission error', { body: { errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }] } }, false],
  ['primary quota exhausted', { status: 403, headers: 'X-RateLimit-Remaining: 0\r\n' }, true],
  ['secondary rate limit', { status: 403, headers: 'X-RateLimit-Remaining: 4999\r\n', body: { message: 'You have exceeded a secondary rate limit.' } }, true],
  ['retry header', { status: 403, headers: 'Retry-After: 1200\r\n' }, true],
]) {
  test(`a dependency response with ${label} has the correct scope`, (t) => {
    const { root, posts, replay } = scratchBoard(t);
    const board = replayBoard([{ number: 123, owner: 'alpha' }, { number: 124, owner: 'zeta' }]);
    writeFileSync(path.join(root, 'deps.json'), JSON.stringify({ 'example/repo#123': ['example/dep#1', 'example/dep#2'] }));
    const github = { 'example/repo#123': replayPullRequest(), 'example/dep#1': response,
      'example/dep#2': { body: { data: { repository: { pullRequest: { merged: true } } } } }, 'example/repo#124': replayPullRequest() };
    const result = replay({ board, github, now: replayNow });
    assert.equal(result.status, rateLimited ? 0 : 1, result.stderr);
    const calls = readFileSync(path.join(root, 'gh-calls'), 'utf8');
    assert.equal(calls.includes('example/repo#124'), !rateLimited);
    assert.equal(calls.includes('example/dep#2'), !rateLimited);
    const state = JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8'));
    assert.equal(state.rateLimitUntil > replayNow, rateLimited);
    if (!rateLimited) {
      assert.match(result.stderr, /example\/dep#1.*(?:403|forbidden|not accessible)/i);
      assert.match(posts().join('\n'), /@zeta READY/);
      assert.match(posts().join('\n'), /@alpha NOT READY/);
    }
  });
}

for (const cachedOwner of [null, 'alpha']) {
  test(`a temporary competing claim preserves delivery history with displayed owner ${cachedOwner}`, (t) => {
    const { root, replay, posts } = scratchBoard(t);
    const boardFor = (owner, ownershipState) => replayBoard([{ number: 123, owner, ownershipState }]);
    const github = { 'example/repo#123': replayPullRequest({ findings: true }) };
    const unique = { board: boardFor('alpha', 'assigned'), github };
    assert.equal(replay(unique).status, 0);
    const delivered = posts();
    assert.equal(delivered.length, 2);
    const calls = readFileSync(path.join(root, 'gh-calls'), 'utf8');
    assert.equal(replay({ board: boardFor(cachedOwner, 'ambiguous'), github }).status, 0);
    assert.equal(readFileSync(path.join(root, 'gh-calls'), 'utf8'), calls);
    assert.equal(replay(unique).status, 0);
    assert.deepEqual(posts(), delivered);
    if (cachedOwner === null) {
      const head = 'b'.repeat(40);
      const reply = replayPullRequest({ findings: true, headRefOid: head,
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS' } } }] } });
      const board = replayBoard([{ number: 123, owner: 'alpha', ownershipState: 'assigned', sha: head }]);
      assert.equal(replay({ board, github: { 'example/repo#123': reply } }).status, 0);
      assert.equal(posts().length, 4, 'a new head must have its own verdict and finding delivery');
    }
    assert.equal(replay({ board: boardFor('zeta', 'assigned'), github }).status, 0);
    assert.equal(posts().filter((post) => post.includes('@zeta ')).length, 2);
  });
}

test('the append snapshot validates every publication input after READY was evaluated', (t) => {
  const { root, replay, appendPending } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() }, now: replayNow };
  assert.equal(replay({ ...input, interruptBeforeAppend: true }).status, 72);
  const checkpoint = path.join(root, 'state', 'coordinator-tick.json');
  const saved = readFileSync(checkpoint, 'utf8');
  const state = JSON.parse(saved);
  const delivery = state.deliveries['123'];
  const candidate = path.join(root, 'prepared.md');
  const destination = path.join(root, 'published.md');
  writeFileSync(candidate, `from: ${delivery.slug}\nkind: ${delivery.kind}\nat: 2026-12-01T21:00:00Z\n\n${delivery.text}\n`);
  const claim = '# agent\nPRs: #123\n';
  const rows = [
    ['unchanged', {}, 0],
    ['dashboard owner', { row: { owner: 'bob' } }],
    ['local handoff after response', { files: { 'status/agent.md': '', 'status/bob.md': claim } }],
    ['new competing claimant', { files: { 'status/bob.md': claim } }],
    ['withdrawn claim', { files: { 'status/agent.md': '' } }],
    ['ownership unavailable', { readFault: 'agent.md' }],
    ['landing hold', { files: { 'state/pr-holds.json': '{"byNumber":{"123":"freeze"}}' } }],
    ['hold read unavailable', { readFault: 'pr-holds.json' }],
    ['hold entry still exists after ENOENT', { readFault: 'pr-holds.json', faultCode: 'ENOENT',
      files: { 'state/pr-holds.json': '{"byNumber":{"123":"freeze"}}' } }],
    ['PR identity', { row: { number: 124 } }],
    ['head SHA', { row: { sha: 'b'.repeat(40) } }],
    ['base branch', { row: { baseRef: 'release' } }],
    ['draft', { row: { draft: true } }],
    ['review revision', { row: { updatedAt: new Date(replayNow).toISOString() } }],
    ['review proof lifetime', { now: replayNow + 60000 }],
    ['failed runs', { row: { checks: summarizeCi([{ status: 'completed', conclusion: 'failure' }]) } }],
    ['pending status', { row: { checks: summarizeCi([successfulRun], 'pending') } }],
    ['missing CI', { row: { checks: null } }],
    ['new dependency', { files: { 'deps.json': '{"example/repo#123":["example/dep#9"]}' } }],
    ['unreadable dependency', { readFault: 'deps.json' }],
    ['expired inventory', { row: { inventoryObservedAt: replayNow - 300000 } }],
    ['future inventory', { row: { inventoryObservedAt: replayNow + 1 } }],
    ['unknown inventory freshness', { row: { inventoryObservedAt: null } }],
    ['inventory authentication', { publicationMeta: { inventoryStatus: 401 } }],
    ['unknown inventory status', { publicationMeta: { inventoryStatus: null } }],
    ['dashboard backoff', { publicationMeta: { rateLimitUntil: replayNow + 60000 } }],
    ['unknown deadline', { publicationMeta: { rateLimitUntil: null } }],
    ['coordinator backoff', { files: { 'state/coordinator-tick.json': JSON.stringify({ ...state, rateLimitUntil: replayNow + 60000 }) } }],
    ['replaced delivery', { files: { 'state/coordinator-tick.json': JSON.stringify({ ...state, deliveries: {} }) } }],
    ['unrelated claim', { files: { 'status/bob.md': '# bob\nPRs: #124\n' } }, 0],
  ];
  const differences = [];
  for (const [label, { row, files, ...changes }, expected = 75] of rows) {
    writeFileSync(checkpoint, saved);
    writeFileSync(path.join(root, 'status', 'agent.md'), claim);
    for (const file of ['deps.json', 'state/pr-holds.json', 'status/bob.md', 'published.md']) rmSync(path.join(root, file), { force: true });
    const context = { ...input, ...changes, afterSnapshotFiles: files, board: replayBoard([{ number: 123, owner: 'agent', ...row }]) };
    const result = appendPending(delivery, context, candidate, destination);
    assert.ifError(result.error);
    const appended = readdirSync(root).includes('published.md');
    if (result.status !== expected || appended !== (expected === 0)) differences.push({ label, status: result.status, appended });
  }
  assert.deepEqual(differences, []);
});

test('the publication snapshot defers an uncertain claim even when a cached slug still matches', (t) => {
  const { root, replay, runChat, posts } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
  const interrupted = replay({ ...input, interruptBeforeAppend: true });
  assert.equal(interrupted.status, 72);
  writeFileSync(path.join(root, 'posting'), '');
  const post = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
  for (const ownershipBeforePost of ['ambiguous', 'incomplete', 'unassigned', 'unrecognized']) {
    assert.equal(runChat(post, { ...input, ownershipBeforePost }).status, 75, ownershipBeforePost);
  }
  assert.deepEqual(posts(), []);
});

test('a grouped owner nudge checks every row at the board append', (t) => {
  const { root, runChat, posts } = scratchBoard(t);
  const item = { owner: 'alpha', ownershipState: 'assigned' };
  const rows = [123, 124].map((number) => ({ number, owner: 'alpha', head: replayHead, draft: false,
    baseRef: 'main', hold: '', ci: 'success', ciBlocker: null, ready: true,
    reviewDecision: 'APPROVED', unanswered: 0, reviewUpdatedAt }));
  const args = ['post', 'chat', 'note', '@alpha PR readiness: 2 of 2 ready to squash.', '--delivery-id', '123', '--nudge'];
  for (const [label, change] of [
    ['handoff', { owner: 'beta' }], ['ambiguous', { ownershipState: 'ambiguous' }],
    ['unknown head', { sha: null }], ['unknown draft', { draft: null }], ['rerun', { checks: summarizeCi(null) }],
  ]) {
    const board = replayBoard([{ ...item, number: 123 }, { ...item, number: 124, ...change }]);
    assert.equal(runChat(args, { board }, JSON.stringify(rows)).status, 75, label);
  }
  assert.deepEqual(posts(), []);
  const board = replayBoard([{ ...item, number: 123 }, { ...item, number: 124 }]);
  for (const rules of ['{"byNumber":{"124":"pause second PR"}}', '{']) {
    const attempt = runChat(args, { board, holdsAfterSnapshot: rules }, JSON.stringify(rows));
    assert.equal(attempt.status, 75, attempt.stderr);
    assert.deepEqual(posts(), []);
    writeFileSync(path.join(root, 'state', 'pr-holds.json'), '{}');
  }
  const confirmed = runChat(args, { board }, JSON.stringify(rows));
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(posts().length, 1);
});

test('a typed inventory 401 produces one scheduler alert across failing ticks', (t) => {
  const { root, posts, replay } = scratchBoard(t);
  const board = replayBoard(undefined, { inventoryStatus: 401, inventoryError: 'Requires authentication' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = replay({ board });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /authentication failed.*401/i);
  }
  assert.throws(() => readFileSync(path.join(root, 'gh-calls')), { code: 'ENOENT' });
  assert.equal(posts().length, 1);
  assert.match(posts()[0], /kind: alert[\s\S]*GitHub authentication failed/);
});

test('authentication errors reported by the dashboard and direct lookup share one incident', (t) => {
  const { posts, replay } = scratchBoard(t);
  const failedInventory = replay({ board: replayBoard(undefined, { inventoryError: 'HTTP 401: Bad credentials' }) });
  assert.equal(failedInventory.status, 1);
  assert.match(failedInventory.stderr, /authentication failed.*401/i);
  const direct = replay({ board: replayBoard(), github: { 'example/repo#123': { status: 401 } } });
  assert.equal(direct.status, 1);
  assert.equal(posts().length, 1);
  assert.match(posts()[0], /kind: alert/);
});

test('a pending delivery survives each failed publication read and appends after recovery', async (t) => {
  const { root, replay, runChat, posts } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
  assert.equal(replay({ ...input, interruptBeforeAppend: true }).status, 72);
  const post = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
  for (const readFault of ['coordinator-tick.json', 'prepared record', 'deps.json', 'pr-holds.json', 'dashboard']) {
    await t.test(readFault, () => {
      const failed = runChat(post, { ...input, readFault });
      const hardError = ['coordinator-tick.json', 'prepared record'].includes(readFault);
      assert.equal(failed.status, hardError ? 1 : 75, failed.stderr);
      assert.deepEqual(posts(), []);
    });
  }
  assert.equal(replay(input).status, 0);
  assert.equal(posts().length, 1);
});

for (const readFault of ['log listing', 'log receipt', 'archive listing', 'archive receipt']) {
  test(`an unavailable recovery input preserves the pending delivery: ${readFault}`, (t) => {
    const { root, replay } = scratchBoard(t);
    const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
    assert.equal(replay({ ...input, interruptAfterAppend: true }).status, 71);
    const log = path.join(root, 'log');
    const receipt = readdirSync(log).find((name) => name.endsWith('.md'));
    if (readFault.startsWith('archive')) renameSync(path.join(log, receipt), path.join(log, 'archive', receipt));
    const failed = replay({ ...input, readFault });
    assert.equal(failed.status, 1, failed.stderr);
    assert.match(failed.stderr, /injected I\/O error/);
    assert.equal(replay(input).status, 0);
    const files = [...readdirSync(log), ...readdirSync(path.join(log, 'archive'))].filter((name) => name.endsWith('.md'));
    assert.deepEqual(files, [receipt]);
  });
}

for (const [nonce, receipt] of [['1', false], ['9', false], ['10', true]]) {
  test(`recovery distinguishes an archived bare suffix ${nonce} from a delivery receipt`, (t) => {
    const { root, replay, posts } = scratchBoard(t);
    const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
    assert.equal(replay({ ...input, interruptBeforeAppend: true }).status, 72);
    const stateFile = path.join(root, 'state', 'coordinator-tick.json');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    const delivery = state.deliveries['123'];
    delivery.id = nonce;
    writeFileSync(stateFile, JSON.stringify(state));
    const original = `from: ${delivery.slug}\nkind: ${delivery.kind}\nat: 2000-01-01T00:00:00Z\n\n${delivery.text}\n`;
    writeFileSync(path.join(root, 'log', 'archive', `20000101T000000Z_coordinator_note-${nonce}.md`), original);
    assert.equal(replay(input).status, 0);
    assert.equal(posts().length, receipt ? 0 : 1);
    if (!receipt) assert.ok(readdirSync(path.join(root, 'log')).some((name) => name.endsWith(`-delivery-${nonce}.md`)));
  });
}

for (const cachedOwner of [null, 'alpha']) {
  test(`incomplete ownership preserves history across a restart with cached owner ${cachedOwner}`, (t) => {
    const { root, posts, replay } = scratchBoard(t);
    const input = { board: replayBoard([{ number: 123, owner: 'alpha' }]), github: { 'example/repo#123': replayPullRequest({ findings: true }) } };
    assert.equal(replay(input).status, 0);
    const initial = posts();
    assert.equal(initial.length, 2);
    const calls = readFileSync(path.join(root, 'gh-calls'), 'utf8');
    const board = replayBoard([{ number: 123, owner: cachedOwner }], { ownershipIncomplete: true });
    const incomplete = replay({ board });
    assert.match(incomplete.stderr, /ownership|assignment/i);
    assert.equal(readFileSync(path.join(root, 'gh-calls'), 'utf8'), calls);
    assert.equal(replay(input).status, 0);
    assert.deepEqual(posts(), initial);
    assert.equal(replay({ board: replayBoard([]) }).status, 0);
    assert.equal(replay(input).status, 0);
    assert.equal(posts().length, 4, 'a complete scan that removes the claim must retire its history');
  });
}

test('the tick checkpoints verified clearance for later heads without writing legacy markers', (t) => {
  const { root, posts, replay } = scratchBoard(t);
  const h1 = '1'.repeat(40), h2 = '2'.repeat(40), h3 = '3'.repeat(40);
  const finding = { id: 'finding', state: 'COMMENTED', body: 'Verdict: findings', url: reviewLink, author: { login: 'reviewer' },
    commit: { oid: h1 }, submittedAt: '2026-01-01T00:00:00Z' };
  const clearance = { ...finding, id: 'clearance', state: 'APPROVED', body: 'Fixed.', commit: { oid: h2 }, submittedAt: '2026-01-02T00:00:00Z' };
  const approval = { ...clearance, id: 'approval', author: { login: 'another-reviewer' }, commit: { oid: h3 }, submittedAt: '2026-01-03T00:00:00Z' };
  for (const [head, history, expected] of [[h1, [finding], 'NOT READY'], [h2, [finding, clearance], 'READY'], [h3, [finding, clearance, approval], 'READY']]) {
    const board = replayBoard([{ number: 123, owner: 'alpha', sha: head }]);
    const reply = replayPullRequest({ headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS' } } }] },
      reviews: { nodes: history, pageInfo: { hasNextPage: false } } });
    assert.equal(replay({ board, github: { 'example/repo#123': reply } }).status, 0);
    assert.ok(posts().some((post) => post.includes('@alpha ' + expected) && post.includes(head.slice(0, 7))));
    if (head !== h1) {
      const state = JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8'));
      assert.equal(state.reviewClearances?.length, 1);
      assert.ok(!readdirSync(path.join(root, 'state')).includes('review-clearances'));
    }
  }
});

test('replay: an unassigned PR check-runs 404 leaves refreshed ownership usable', (t) => {
  const { replay, posts, root } = scratchBoard(t);
  const board = replayBoard([
    { number: 999, owner: null }, { number: 123, owner: 'agent' },
  ], { error: 'HTTP 404', inventoryError: null, ciError: 'HTTP 404' });
  const result = replay({ board, github: { 'example/repo#123': replayPullRequest({ findings: true }) } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(posts().some((post) => post.includes(`@agent Review findings from reviewer on example/repo#123 ${reviewLink}`)));
  assert.equal(readFileSync(path.join(root, 'gh-calls'), 'utf8'), 'example/repo#123\n'.repeat(2));
});

test('replay: inventory errors still withhold notices for retained rows', (t) => {
  const { replay, posts, root } = scratchBoard(t);
  for (const errors of [{ inventoryError: 'HTTP 404' }, { error: 'HTTP 404' }]) {
    const result = replay({ board: replayBoard(undefined, errors) });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /no current pull request data/);
  }
  assert.deepEqual(posts(), []);
  assert.throws(() => readFileSync(path.join(root, 'gh-calls')), { code: 'ENOENT' });
});

test('replay: PR A stays READY when PR B hits HTTP 429 and PR C is not queried', (t) => {
  const { replay, posts, root } = scratchBoard(t);
  const board = replayBoard([{ number: 123, owner: 'agent-a' }, { number: 124, owner: 'agent-b' }, { number: 125, owner: 'agent-c' }]);
  const github = { 'example/repo#123': replayPullRequest(), 'example/repo#124': { status: 429, headers: 'Retry-After: 1200\r\n' } };
  const result = replay({ board, github, now: replayNow });
  assert.equal(result.status, 0, result.stderr);
  assert.match(posts().join('\n'), /@agent-a READY example\/repo#123/);
  assert.match(posts().join('\n'), /Coordinator paused after a GitHub rate limit/);
  assert.doesNotMatch(posts().join('\n'), /@agent-[bc]/);
  assert.equal(readFileSync(path.join(root, 'gh-calls'), 'utf8'), 'example/repo#123\nexample/repo#123\nexample/repo#124\n');
  const state = JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8'));
  assert.equal(state.rateLimitUntil, replayNow + 1200 * 1000);
});

for (const [name, deps, reason] of [
  ['truncated JSON', '{"example/repo#123": [', /cannot read deps\.json/],
  ['malformed entry', '{"example/repo#123": "example/dependency#456"}', /invalid or duplicate dependency entry/],
]) {
  test(`replay: ${name} in deps.json blocks readiness and still forwards the review link`, (t) => {
    const { replay, posts, root } = scratchBoard(t);
    writeFileSync(path.join(root, 'deps.json'), deps);
    const result = replay({ board: replayBoard(), github: { 'example/repo#123': replayPullRequest({ findings: true }) } });
    assert.equal(result.status, 0, result.stderr);
    const notices = posts().join('\n');
    assert.match(notices, /@agent NOT READY example\/repo#123/);
    assert.match(notices, reason);
    assert.ok(notices.includes(`@agent Review findings from reviewer on example/repo#123 ${reviewLink}`));
    assert.equal(readFileSync(path.join(root, 'gh-calls'), 'utf8'), 'example/repo#123\n'.repeat(2));
  });
}

test('replay: a dashboard deadline survives its restart and expires on time', (t) => {
  const { replay, root, posts } = scratchBoard(t);
  const deadline = replayNow + 20 * 60 * 1000;
  const headers = { 'X-Zippermerge-Rate-Limit-Until': String(deadline) };
  const first = replay({ board: replayBoard(undefined, { rateLimited: true }), headers, now: replayNow });
  assert.equal(first.status, 0, first.stderr);
  const state = JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8'));
  assert.equal(state.rateLimitUntil, deadline);

  const github = { 'example/repo#123': replayPullRequest() };
  const restarted = replay({ board: replayBoard(), github, now: deadline - 1 });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.throws(() => readFileSync(path.join(root, 'gh-calls')), { code: 'ENOENT' });
  const expired = replay({ board: replayBoard(), github, now: deadline });
  assert.equal(expired.status, 0, expired.stderr);
  assert.match(posts().join('\n'), /@agent READY example\/repo#123/);
});

test('replay: malformed deadline headers do not defer an otherwise fresh inventory', (t) => {
  const { replay, posts } = scratchBoard(t);
  const board = replayBoard();
  const github = { 'example/repo#123': replayPullRequest() };
  for (const value of ['Infinity', '1e15', '9007199254740992', `${replayNow + 1000}.5`]) {
    const result = replay({ board, github, headers: { 'X-Zippermerge-Rate-Limit-Until': value }, now: replayNow });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /skipping during dashboard GitHub rate-limit backoff/);
  }
  assert.match(posts().join('\n'), /@agent READY example\/repo#123/);
});

test('replay: incomplete CI data blocks readiness and still forwards verified review findings', (t) => {
  const { replay, posts } = scratchBoard(t);
  const reply = replayPullRequest({ findings: true });
  delete reply.body.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup;
  const result = replay({ board: replayBoard(), github: { 'example/repo#123': reply } });
  assert.equal(result.status, 0, result.stderr);
  const notices = posts().join('\n');
  assert.match(notices, /NOT READY .*incomplete CI data/);
  assert.ok(notices.includes(reviewLink));
});

test('replay: a later thread page failure does not hide completed review findings', (t) => {
  const { replay, posts } = scratchBoard(t);
  const reviewThreads = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'more-threads' } };
  const github = {
    'example/repo#123': replayPullRequest({ findings: true, reviewThreads }),
    'example/repo#123:more-threads': { status: 503 },
  };
  const result = replay({ board: replayBoard(), github });
  assert.equal(result.status, 0, result.stderr);
  const notices = posts().join('\n');
  assert.match(notices, /NOT READY .*HTTP 503/);
  assert.ok(notices.includes(reviewLink));
});

test('replay: a thread page for a new head invalidates findings from the previous head', (t) => {
  const { replay, posts } = scratchBoard(t);
  const reviewThreads = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'more-threads' } };
  const github = {
    'example/repo#123': replayPullRequest({ findings: true, reviewThreads }),
    'example/repo#123:more-threads': replayPullRequest({ headRefOid: 'b'.repeat(40) }),
  };
  const result = replay({ board: replayBoard(), github });
  assert.equal(result.status, 0, result.stderr);
  const notices = posts().join('\n');
  assert.match(notices, /NOT READY .*PR head changed/);
  assert.ok(!notices.includes(reviewLink), notices);
});

for (const independentReview of [false, true]) {
  test(`shared-login findings are advisory ${independentReview ? 'with' : 'without'} independent review`, (t) => {
    const { replay, posts } = scratchBoard(t);
    const reply = replayPullRequest({ findings: true, author: { login: 'Ldaco' } });
    const { reviews, headRefOid } = reply.body.data.repository.pullRequest;
    reviews.nodes[0].author.login = 'ldaco';
    reviews.nodes.push({
      id: 'approval', state: 'COMMENTED', body: 'Verified the fix.', commit: { oid: headRefOid },
      author: { login: independentReview ? 'other-reviewer' : 'Ldaco' }, submittedAt: '2026-12-01T20:51:00Z',
    });
    const input = { board: replayBoard(), github: { 'example/repo#123': reply } };
    const result = replay(input);
    assert.equal(result.status, 0, result.stderr);
    const notices = posts().join('\n');
    assert.match(notices, /@agent Advisory review findings from ldaco \(same GitHub login as PR author\)/);
    assert.ok(notices.includes(reviewLink));
    if (independentReview) assert.match(notices, /@agent READY example\/repo#123 .*realReviews=1/);
    else assert.match(notices, /@agent NOT READY example\/repo#123 - no real review on current head/);
    assert.equal(replay(input).status, 0);
    assert.equal(posts().join('\n'), notices);
  });
}

test('a live dashboard deadline between PRs preserves the first result and blocks later GitHub calls', (t) => {
  const { replay, posts, root } = scratchBoard(t);
  const header = 'X-Zippermerge-Rate-Limit-Until';
  const deadline = replayNow + 20 * 60 * 1000;
  const board = replayBoard([{ number: 123, owner: 'agent-a' }, { number: 124, owner: 'agent-b' }]);
  const github = { 'example/repo#123': replayPullRequest(), 'example/repo#124': replayPullRequest() };
  const first = replay({ board, github, now: replayNow, headers: { [header]: '0' }, liveHeaders: [
    { [header]: '0' }, { [header]: '0' }, { [header]: String(deadline) },
  ] });
  assert.equal(first.status, 0, first.stderr);
  assert.match(posts().join('\n'), /@agent-a READY example\/repo#123/);
  assert.doesNotMatch(posts().join('\n'), /@agent-b/);
  const calls = path.join(root, 'gh-calls');
  assert.equal(readFileSync(calls, 'utf8'), 'example/repo#123\n'.repeat(2));
  assert.equal(JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8')).rateLimitUntil, deadline);
  assert.equal(replay({ board, github, now: deadline - 1 }).status, 0);
  assert.equal(readFileSync(calls, 'utf8'), 'example/repo#123\n'.repeat(2));
});

test('a live dashboard deadline stops the next page within the same PR', (t) => {
  const { replay, posts, root } = scratchBoard(t);
  const header = 'X-Zippermerge-Rate-Limit-Until';
  const deadline = replayNow + 20 * 60 * 1000;
  const reply = replayPullRequest({ findings: true });
  reply.body.data.repository.pullRequest.reviewThreads.pageInfo = { hasNextPage: true, endCursor: 'threads' };
  const github = { 'example/repo#123': reply, 'example/repo#123:threads': replayPullRequest() };
  const result = replay({ board: replayBoard(), github, now: replayNow, headers: { [header]: '0' }, liveHeaders: [
    { [header]: '0' }, { [header]: String(deadline) },
  ] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(root, 'gh-calls'), 'utf8'), 'example/repo#123\n');
  assert.match(posts().join('\n'), /@agent NOT READY example\/repo#123 .*dashboard is in GitHub rate-limit backoff/);
  assert.ok(posts().join('\n').includes(reviewLink));
});

for (const interruptAfterAppend of [false, true]) {
  test(`an interrupted tick recovers a delivered notice ${interruptAfterAppend ? 'before its checkpoint' : 'while checking another PR'}`, (t) => {
    const { replay, posts } = scratchBoard(t);
    const board = replayBoard([{ number: 123, owner: 'agent-a' }, { number: 124, owner: 'agent-b' }]);
    const github = { 'example/repo#123': replayPullRequest(), 'example/repo#124': replayPullRequest() };
    const interrupted = replay({ board, interruptAfterAppend, github: { ...github, 'example/repo#124': { interrupt: true } } });
    assert.equal(interrupted.status, interruptAfterAppend ? 71 : 70, interrupted.stderr);
    assert.equal(posts().filter((entry) => entry.includes('@agent-a READY')).length, 1);
    const restarted = replay({ board, github });
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal(posts().filter((entry) => entry.includes('@agent-a READY')).length, 1);
    assert.equal(posts().filter((entry) => entry.includes('@agent-b READY')).length, 1);
  });
}

test('an undelivered notice is visible to a reader who advances their marker during the interruption', (t) => {
  const { replay, chat, root, posts } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
  const interrupted = replay({ ...input, noticeTime: '2026-12-01T18:00:00Z', interruptBeforeAppend: true });
  assert.equal(interrupted.status, 72, interrupted.stderr);
  assert.deepEqual(posts(), []);
  const checkpoint = JSON.parse(readFileSync(path.join(root, 'state', 'coordinator-tick.json'), 'utf8'));
  assert.match(checkpoint.deliveries['123'].id, /^\d{1,39}$/);

  chat('post', 'another-agent', 'note', 'A newer board entry', '--delivery-id', '20261201T180100Z-1');
  assert.match(chat('new', 'agent'), /A newer board entry/);
  const restarted = replay({ ...input, noticeTime: '2026-12-01T18:02:00Z' });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.match(chat('new', 'agent'), /@agent READY example\/repo#123/);
  assert.match(chat('new', 'agent'), /NOTHING NEW/);
});

test('a successful delayed publication stays unread after the reader sees a newer entry', (t) => {
  const { replay, chat, root } = scratchBoard(t);
  const result = replay({
    board: replayBoard(), github: { 'example/repo#123': replayPullRequest() },
    noticeTime: '2026-12-01T18:00:00Z', advanceReader: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const early = readFileSync(path.join(root, 'early-read'), 'utf8');
  assert.match(early, /Board entry published during the delay/);
  assert.doesNotMatch(early, /@agent READY/);
  assert.match(chat('new', 'agent'), /@agent READY example\/repo#123/);
  assert.match(chat('new', 'agent'), /NOTHING NEW/);
});

for (const legacy of [false, true]) {
  test(`an old publisher completing after recovery shares the ${legacy ? 'legacy' : 'current'} delivery ID`, (t) => {
    const { replay, chat, posts, root } = scratchBoard(t);
    const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
    const interrupted = replay({ ...input, noticeTime: '2026-12-01T18:00:00Z', interruptBeforeAppend: true });
    assert.equal(interrupted.status, 72, interrupted.stderr);
    const lateDelivery = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
    assert.deepEqual(posts(), []);
    if (legacy) {
      const stateFile = path.join(root, 'state', 'coordinator-tick.json');
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      delete state.revision;
      const delivery = state.deliveries['123'];
      const { number, owner, head, baseRef } = delivery.pr;
      delivery.readyFor = { number, owner, head, baseRef };
      delete delivery.pr;
      writeFileSync(stateFile, JSON.stringify(state));
    }

    // The first publisher resumes after the retry's checkpoint, just before its append.
    const restarted = replay({ ...input, noticeTime: '2026-12-01T18:02:00Z', lateDelivery });
    assert.equal(restarted.status, 0, restarted.stderr);
    const posted = posts().filter((entry) => entry.includes('@agent READY example/repo#123'));
    assert.equal(posted.length, 1);
    assert.match(chat('new', 'agent'), /@agent READY example\/repo#123/);
    assert.match(chat('new', 'agent'), /NOTHING NEW/);
  });
}

for (const timing of ['before recovery', 'during the reopened thread check', 'after the reopened thread check']) {
  test(`NOT READY stays current when an interrupted READY publisher resumes ${timing}`, (t) => {
    const { root, replay, runChat, chat, posts } = scratchBoard(t);
    const board = replayBoard();
    const reviewThreads = { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } };
    const reopened = { board, github: { 'example/repo#123': replayPullRequest({ reviewThreads }) } };
    const blocked = /@agent NOT READY .*1 unresolved review thread/;
    const first = replay(reopened);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(posts().length, 1);
    assert.match(posts()[0], blocked);
    assert.match(chat('new', 'agent'), blocked);

    const interrupted = replay({ board, github: { 'example/repo#123': replayPullRequest() }, interruptBeforeAppend: true });
    assert.equal(interrupted.status, 72, interrupted.stderr);
    const oldPost = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
    assert.match(oldPost[3], /@agent READY/);
    // A random pending ID can sort after the correction when both land in one second.
    const stateFile = path.join(root, 'state', 'coordinator-tick.json');
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    oldPost[5] = saved.deliveries['123'].id = '9'.repeat(39);
    writeFileSync(stateFile, JSON.stringify(saved));
    const earlyStatus = timing === 'before recovery' ? runChat(oldPost, reopened).status : null;
    const duringCheck = timing === 'during the reopened thread check';
    const recovered = replay(duringCheck ? { ...reopened, publishDuringCheck: [chatScript, ...oldPost] } : reopened);
    assert.equal(recovered.status, 0, recovered.stderr);
    const lateStatus = duringCheck
      ? Number(readFileSync(path.join(root, 'late-publisher-status'), 'utf8'))
      : earlyStatus ?? runChat(oldPost, reopened).status;
    if (lateStatus === 0) {
      // The old READY was visible before the check returned. The saved NOT READY needs a new announcement.
      assert.equal(posts().filter((post) => post.includes('@agent READY')).length, 1);
      assert.equal(posts().filter((post) => blocked.test(post)).length, 2, 'the reopened thread must follow READY on the board');
      const unread = chat('new', 'agent');
      assert.ok(unread.lastIndexOf('@agent NOT READY') > unread.lastIndexOf('@agent READY'), unread);
    } else {
      assert.equal(lateStatus, 75);
      assert.doesNotMatch(posts().join('\n'), /@agent READY/);
    }

    const afterRecovery = posts();
    const next = replay(reopened);
    assert.equal(next.status, 0, next.stderr);
    assert.deepEqual(posts(), afterRecovery);
  });
}

test('a superseded publisher cannot append READY after recovery announces a landing hold', (t) => {
  const { replay, runChat, posts, root } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest({ baseRefName: 'main' }) } };
  const interrupted = replay({ ...input, interruptBeforeAppend: true });
  assert.equal(interrupted.status, 72, interrupted.stderr);
  const oldPost = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
  const holdsFile = path.join(root, 'state', 'pr-holds.json');
  const hold = JSON.stringify({ byNumber: { 123: 'wait for release' } });
  writeFileSync(holdsFile, hold);

  const restarted = replay(input);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.match(posts().join('\n'), /@agent NOT READY .*hold: wait for release/);
  const resumed = runChat(oldPost, input);
  assert.doesNotMatch(posts().join('\n'), /@agent READY/);
  assert.equal(resumed.status, 75, resumed.stderr);
  writeFileSync(holdsFile, '{}');
  assert.equal(runChat(oldPost, input).status, 75, 'clearing the hold must not reauthorize a superseded ID');
  writeFileSync(holdsFile, hold);
  assert.equal(replay(input).status, 0);
  assert.equal(posts().length, 1);
});

test('publication rechecks a landing hold applied after READY was queued', (t) => {
  const { replay, posts } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest({ baseRefName: 'main' }) } };
  const result = replay({ ...input, holdBeforePost: { byNumber: { 123: 'wait for release' } } });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(posts().join('\n'), /@agent READY/);
  assert.equal(replay(input).status, 0);
  assert.match(posts().join('\n'), /@agent NOT READY .*hold: wait for release/);
});

test('the locked publisher checks holds again after receiving the dashboard snapshot', (t) => {
  const { root, replay, runChat, posts } = scratchBoard(t);
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
  assert.equal(replay({ ...input, interruptBeforeAppend: true }).status, 72);
  const args = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
  const holds = path.join(root, 'state', 'pr-holds.json');
  for (const [timing, rules, expected] of [
    ['holdsAfterSnapshot', '{"byNumber":{"123":"new freeze"}}', 75], ['holdsAfterSnapshot', '{', 75],
    ['holdsAfterLinkFailure', '{"byNumber":{"123":"freeze before rename"}}', 75],
    ['holdsAfterSnapshot', '{"byNumber":{"456":"other"}}', 0],
  ]) {
    writeFileSync(holds, '{}');
    const attempt = runChat(args, { ...input, [timing]: rules });
    assert.equal(attempt.status, expected, rules + ': ' + attempt.stderr);
    assert.equal(posts().length, expected === 0 ? 1 : 0);
  }
});

for (const [label, data, expected] of [
  ['READY', {}, [/READY/]],
  ['NOT READY and review link', { findings: true }, [/NOT READY/, /Review findings from reviewer/]],
  ['advisory review link', { findings: true, author: { login: 'reviewer' } }, [/NOT READY/, /Advisory review findings/]],
]) {
  test(`publication rechecks ownership for ${label} while the board still shows the former owner`, (t) => {
    const { replay, posts } = scratchBoard(t);
    const github = { 'example/repo#123': replayPullRequest(data) };
    const first = replay({ board: replayBoard(), github, ownerBeforePost: 'new-owner' });
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(posts(), []);
    const next = replay({ board: replayBoard([{ number: 123, owner: 'new-owner' }]), github });
    assert.equal(next.status, 0, next.stderr);
    assert.equal(posts().length, expected.length);
    for (const pattern of expected) assert.ok(posts().some((post) => post.includes('@new-owner ') && pattern.test(post)));
  });
}

const pendingRun = { status: 'in_progress', conclusion: null };
const failedRun = { status: 'completed', conclusion: 'failure' };

for (const [rollup, checks, message] of [
  ['FAILURE', summarizeCi([failedRun]), /CI FAILURE/],
  ['PENDING', summarizeCi([pendingRun]), /CI PENDING/],
  [null, summarizeCi([]), /CI has not reported any checks/],
]) {
  test(`a same-head rerun supersedes a queued CI blocker: ${rollup ?? 'no checks'}`, (t) => {
    const { replay, posts } = scratchBoard(t);
    const commit = { oid: replayHead, statusCheckRollup: rollup && { state: rollup } };
    const board = replayBoard([{ number: 123, owner: 'agent', checks }]);
    const github = { 'example/repo#123': replayPullRequest({ commits: { nodes: [{ commit }] } }) };
    assert.equal(replay({ board, github, checksBeforePost: successfulChecks }, true).status, 0);
    assert.deepEqual(posts(), []);
    assert.equal(replay({ board, github }, true).status, 0);
    assert.match(posts().join('\n'), message);
  });
}

test('a repaired landing hold file supersedes its queued read error', (t) => {
  const { root, posts, replay } = scratchBoard(t);
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'pr-holds.json'), '{');
  const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
  assert.equal(replay({ ...input, holdBeforePost: {} }).status, 0);
  assert.deepEqual(posts(), []);
  assert.equal(replay(input).status, 0);
  assert.match(posts().join('\n'), /@agent READY/);
});

for (const [change, current, blocked] of [
  ['added prerequisite', JSON.stringify({ 'example/repo#123': ['example/dep#9'] }), true],
  ['unreadable dependency list', '{', true],
  ['another PR changed', JSON.stringify({ 'example/repo#456': ['example/dep#9'] }), false],
]) {
  test(`publication revalidates the prerequisite list after the check: ${change}`, (t) => {
    const { root, posts, replay } = scratchBoard(t);
    const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
    const first = replay({ ...input, depsBeforePost: current });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(posts().some((p) => p.includes('@agent READY')), !blocked);
    const retry = replay({ ...input, github: { ...input.github, 'example/dep#9': { body: { data: { repository: { pullRequest: { merged: false } } } } } } });
    assert.equal(retry.status, 0, retry.stderr);
    if (blocked) assert.match(posts().join('\n'), /@agent NOT READY/);
    if (change === 'added prerequisite') assert.match(readFileSync(path.join(root, 'gh-calls'), 'utf8'), /example\/dep#9/);
  });
}

test('two PRs checked in one tick use their own current prerequisite sets', (t) => {
  const { root, posts, replay } = scratchBoard(t);
  const board = replayBoard([{ number: 123, owner: 'alpha' }, { number: 124, owner: 'zeta' }]);
  const mergedReply = (merged) => ({ body: { data: { repository: { pullRequest: { merged } } } } });
  const github = { 'example/repo#123': replayPullRequest(), 'example/repo#124': replayPullRequest(),
    'example/dep#3': mergedReply(true), 'example/dep#4': mergedReply(true), 'example/dep#5': mergedReply(false) };
  writeFileSync(path.join(root, 'deps.json'), JSON.stringify({ 'example/repo#123': ['example/dep#3', 'example/dep#4'] }));
  const depsBeforePost = JSON.stringify({
    'EXAMPLE/REPO#123': ['example/dep#4', 'EXAMPLE/DEP#3', 'example/dep#4'],
    'example/repo#124': ['example/dep#5'],
  });
  const result = replay({ board, github, depsBeforePost });
  assert.equal(result.status, 0, result.stderr);
  const notices = posts().join('\n');
  assert.match(notices, /@alpha READY/);
  assert.match(notices, /@zeta NOT READY .*waits for example\/dep#5 to merge/);
  assert.doesNotMatch(notices, /@zeta READY/);
});

for (const [label, evidence, expected] of [
  ['CI failure', { commits: { nodes: [{ commit: { oid: replayHead, statusCheckRollup: { state: 'FAILURE' } } }] } }, /CI FAILURE/],
  ['review blocker and link', { findings: true }, /#pullrequestreview-42/],
]) {
  test(`publication binds ${label} to the head that was evaluated`, (t) => {
    const { posts, replay } = scratchBoard(t);
    const checks = evidence.commits ? summarizeCi([failedRun], 'none') : successfulChecks;
    const input = { board: replayBoard([{ number: 123, owner: 'agent', checks }]), github: { 'example/repo#123': replayPullRequest(evidence) } };
    const changed = replay({ ...input, headBeforePost: 'b'.repeat(40), checksBeforePost: successfulChecks });
    assert.equal(changed.status, 0, changed.stderr);
    assert.deepEqual(posts(), []);
    const confirmed = replay(input);
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.match(posts().join('\n'), expected);
  });
}

const publicationCiCases = [
  ['failed check run with successful commit status', summarizeCi([failedRun], 'success'), true],
  ['successful check run with failed commit status', summarizeCi([successfulRun], 'failure'), true],
  ['pending check run with unknown commit status', summarizeCi([pendingRun], 'unknown'), true],
  ['successful check run with pending commit status', summarizeCi([successfulRun], 'pending'), true],
  ['unavailable check runs with pending commit status', summarizeCi(null, 'pending'), true],
  ['unavailable check runs with successful commit status', summarizeCi(null, 'success'), true],
  ['successful check run with unknown commit status', summarizeCi([successfulRun], 'unknown'), true],
  ['unavailable check runs and commit status', summarizeCi(null, 'unknown'), true],
  ['missing dashboard checks', null, true],
  ['no checks remaining when CI is required', summarizeCi([], 'none'), true],
  ['verified absence of optional CI', summarizeCi([], 'none'), false, false],
  ['unknown optional CI', summarizeCi(null, 'none'), true, false],
  ['a green summary without separate source evidence', { conclusion: 'success' }, true],
  ['successful check run', successfulChecks, false],
  ['successful commit status', summarizeCi([], 'success'), false],
];

for (const requireCi of [true, false]) {
  test(`a queued READY waits for fresh CI evidence with requireCi=${requireCi}`, async (t) => {
    const { root, replay, runChat, posts } = scratchBoard(t);
    const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() } };
    assert.equal(replay({ ...input, interruptBeforeAppend: true }, requireCi).status, 72);
    const post = JSON.parse(readFileSync(path.join(root, 'interrupted-post.json'), 'utf8'));
    writeFileSync(path.join(root, 'posting'), '');
    for (const [label, checks, blocked, required = true] of publicationCiCases) {
      if (!blocked || required !== requireCi) continue;
      await t.test(label, () => {
        const result = runChat(post, { ...input, checksBeforePost: checks });
        assert.equal(result.status, 75, result.stderr);
        assert.deepEqual(posts(), []);
      });
    }
    assert.equal(replay(input, requireCi).status, 0);
    assert.equal(posts().length, 1);
    assert.match(posts()[0], /@agent READY/);
  });
}

for (const [label, checks, blocked, requireCi = true] of publicationCiCases) {
  if (blocked) continue;
  test(`publication accepts ${label} after GitHub returned SUCCESS`, (t) => {
    const { replay, posts } = scratchBoard(t);
    const board = replayBoard();
    const input = { board, github: { 'example/repo#123': replayPullRequest() } };
    const result = replay({ ...input, checksBeforePost: checks }, requireCi);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(posts().length, 1);
    assert.equal(replay(input).status, 0);
    assert.equal(posts().length, 1);
    assert.match(posts()[0], /@agent READY/);
  });
}

for (const [caseName, rules, base, reason] of [
  ['an explicit PR hold', { byNumber: { 123: 'wait for the release' }, notHeld: [123] }, 'main', 'wait for the release'],
  ['the owner rule after a retarget', { byOwnerNonMainBase: { agent: 'land the integration branch first' } }, 'release', 'land the integration branch first'],
]) {
  test(`landing holds block READY for ${caseName} and preserve review links`, (t) => {
    const { replay, posts, root } = scratchBoard(t);
    mkdirSync(path.join(root, 'state'), { recursive: true });
    writeFileSync(path.join(root, 'state', 'pr-holds.json'), JSON.stringify(rules));
    const reply = replayPullRequest({ baseRefName: base });
    const { headRefOid, reviews } = reply.body.data.repository.pullRequest;
    reviews.nodes.push({
      id: 'shared-review', url: reviewLink, state: 'COMMENTED', body: 'Verdict: findings',
      author: { login: 'agent' }, commit: { oid: headRefOid }, submittedAt: '2026-12-01T20:51:00Z',
    });
    const board = replayBoard([{ number: 123, owner: 'agent', baseRef: 'main' }]);
    const result = replay({ board, baseBeforePost: base, github: { 'example/repo#123': reply } });
    assert.equal(result.status, 0, result.stderr);
    const notices = posts().join('\n');
    assert.match(notices, new RegExp(`@agent NOT READY example/repo#123 .*hold: ${reason}`));
    assert.doesNotMatch(notices, /@agent READY/);
    assert.ok(notices.includes(reviewLink));
  });
}

for (const outcome of ['NOT READY', 'dashboard backoff']) {
  test(`a delayed READY checkpoint cannot overwrite a recovered ${outcome}`, (t) => {
    const { root, replay, runChat, posts } = scratchBoard(t);
    const stateDir = path.join(root, 'state');
    const stateFile = path.join(stateDir, 'coordinator-tick.json');
    const previousNotice = 'A notice recorded by an earlier coordinator';
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ rateLimitUntil: 0, notices: { 123: previousNotice } }));

    const input = { board: replayBoard(), github: { 'example/repo#123': replayPullRequest() }, now: replayNow };
    const delayed = replay({ ...input, interruptBeforeCheckpoint: true });
    assert.equal(delayed.status, 73, delayed.stderr);
    const oldCheckpoint = JSON.parse(readFileSync(path.join(root, 'interrupted-checkpoint.json'), 'utf8'));
    const prepared = oldCheckpoint.find((arg) => arg.endsWith('.tmp'));
    const { id, slug, kind, text } = JSON.parse(readFileSync(path.join(stateDir, prepared), 'utf8')).deliveries['123'];
    assert.match(text, /@agent READY/);

    const deadline = replayNow + 20 * 60 * 1000;
    const recovery = outcome === 'NOT READY'
      ? { ...input, github: { 'example/repo#123': replayPullRequest({ mergeStateStatus: 'DIRTY' }) } }
      : { ...input, headers: { 'X-Zippermerge-Rate-Limit-Until': String(deadline) } };
    const recovered = replay(recovery);
    assert.equal(recovered.status, 0, recovered.stderr);
    const saved = readFileSync(stateFile, 'utf8');
    const state = JSON.parse(saved);
    if (outcome === 'NOT READY') {
      assert.match(state.notices['123'], /@agent NOT READY .*merge state DIRTY/);
      assert.equal(posts().length, 1);
    } else {
      assert.equal(state.rateLimitUntil, deadline);
      assert.equal(state.notices['123'], previousNotice);
      assert.deepEqual(posts(), []);
    }

    const resumed = runChat(oldCheckpoint, input);
    assert.notEqual(resumed.status, 0, resumed.stderr);
    assert.equal(readFileSync(stateFile, 'utf8'), saved);
    const oldPost = ['post', slug, kind, text, '--delivery-id', id, '--coordinator-key', '123'];
    assert.equal(runChat(oldPost, input).status, 75);
    assert.doesNotMatch(posts().join('\n'), /@agent READY/);
    const log = posts();
    const calls = path.join(root, 'gh-calls');
    const beforeRestart = readFileSync(calls, 'utf8');
    const restarted = replay(outcome === 'NOT READY' ? recovery : { ...input, now: deadline - 1 });
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.deepEqual(posts(), log);
    if (outcome === 'dashboard backoff') assert.equal(readFileSync(calls, 'utf8'), beforeRestart);
  });
}
