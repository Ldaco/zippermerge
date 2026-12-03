import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const completeReview = {
  number: 7,
  headRefOid: 'board-head',
  updatedAt: '2026-01-01T00:00:00Z',
  reviewDecision: 'APPROVED',
  reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
};
const graph = (...nodes) => JSON.stringify({ data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } } });
const reviewWithMoreThreads = {
  ...completeReview,
  reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'thread-100' } },
};

const preload = String.raw`
import cp from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const mode = process.env.MOCK_GRAPH;
if (mode === 'deadline-limit' || mode === 'early-limit') Date.now = () => 1700000000000;
const midRun = mode === 'mid-run-limit';
const ownership = mode === 'ownership' ? JSON.parse(process.env.MOCK_NEXT_GRAPH) : null;
if (ownership?.now) Date.now = () => ownership.now;
const item = { number: 7, sha: 'board-head', inventoryObservedAt: Date.now(), updatedAt: '2026-01-01T00:00:00Z', baseRef: 'main', draft: false, hold: '',
  checks: { conclusion: 'success', checkRuns: 'success', commitStatus: 'none', total: 1 } };
const items = ownership ? (Array.isArray(ownership.board) ? ownership.board : [ownership.board]).map((row) => ({ ...item, ...row }))
  : mode.endsWith('-limit')
  ? Array.from({ length: 7 }, (_, i) => ({ number: 7 + i, owner: 'alpha', sha: 'board-head', baseRef: 'main' }))
  : [item];
let dashboardLimited = false;
const pending = [];
globalThis.fetch = async (url) => ({
  ok: true,
  headers: new Headers(midRun ? { 'X-Zippermerge-Rate-Limit-Until': dashboardLimited ? Date.now() + 900000 : '0' } : {}),
  json: async () => {
    if (ownership && new URL(url).searchParams.has('publication')) {
      const attempt = Number(process.env.MOCK_PUBLICATION_ATTEMPT);
      if (!attempt) throw new Error('only the guarded append may revalidate a nudge');
      if (ownership.publicationOffline) throw new Error('injected dashboard connection reset');
      const numbers = new URL(url).searchParams.get('publication').split(',').map(Number);
      const live = ownership.live?.[attempt - 1];
      const prs = numbers.map((number, i) => ({
        ...items.find((pr) => pr.number === number), ...(Array.isArray(live) ? live[i] : live),
      }));
      console.log('mock publication ' + attempt + ' for ' + numbers.join(','));
      return { inventoryStatus: 200, rateLimitUntil: 0, prs, ...(prs.length === 1 && { pr: prs[0] }) };
    }
    return { prs: { rateLimited: mode === 'backoff', ownershipIncomplete: ownership?.incomplete,
      inventoryStatus: ownership && 'inventoryStatus' in ownership ? ownership.inventoryStatus : 200,
      inventoryError: ownership?.inventoryError, items } };
  },
});
let postAttempts = 0;
const deliveries = new Map();
const execFile = cp.execFile;
cp.execFile = (cmd, args, opts, cb) => {
  if (cmd === 'bash') {
    const [script, verb, slug, kind, text, flag, nonce, guard] = args;
    if (verb !== 'post' || slug !== 'chat' || kind !== 'note' || flag !== '--delivery-id' || !/^\d{1,39}$/.test(nonce)
      || guard !== '--nudge') throw new Error('expected guarded nudge with a delivery ID');
    const attempt = ++postAttempts;
    if (!opts.env?.CHAT_DIR || realpathSync.native(opts.env.CHAT_DIR) !== realpathSync.native(process.env.ZM_DIR)
      || realpathSync.native(path.dirname(script)) !== realpathSync.native(process.env.MOCK_INSTALL_ROOT)) {
      throw new Error('chat must use the installed script and write under the configured coordination folder');
    }
    const log = path.join(opts.env.CHAT_DIR, 'log');
    mkdirSync(log, { recursive: true });
    const tmp = path.join(log, '.prepared-' + nonce);
    writeFileSync(tmp, 'from: chat\nkind: note\nat: 2026-01-01T00:00:00Z\n\n' + text + '\n');
    const destination = path.join(log, ownership?.retry && attempt === 1 ? 'missing' : '', '20260101T000000Z_chat_note-delivery-' + nonce + '.md');
    const helper = path.join(path.dirname(script), 'bin', 'coordinator-publication.mjs');
    const child = execFile(process.execPath, ['--import', import.meta.url, helper, '--nudge', nonce, tmp, destination],
      { ...opts, env: { ...opts.env, MOCK_PUBLICATION_ATTEMPT: String(attempt) } }, (error, out, err) => {
        process.stdout.write(out);
        if (!error && existsSync(destination)) console.log('mock owner note');
        if (error && error.code !== 75) console.log('mock post failed');
        cb(error, out, err);
      });
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = (payload) => {
      const prior = deliveries.get(text);
      if (prior && (prior.nonce !== nonce || prior.payload !== payload)) throw new Error('retry changed the delivery ID or expected rows');
      deliveries.set(text, { nonce, payload });
      return end(payload);
    };
    return child;
  }
  if (cmd !== 'gh') throw new Error('Unexpected command ' + cmd);
  if (mode === 'backoff') throw new Error('Unexpected GitHub call during backoff');
  if (mode.endsWith('-limit')) console.log('mock GitHub call');
  const graphql = args[1] === 'graphql';
  if (ownership && graphql) {
    const data = JSON.parse('${graph(completeReview)}');
    const prs = data.data.repository.pullRequests;
    prs.nodes = items.map((pr) => ({
      ...prs.nodes[0], number: pr.number, headRefOid: pr.sha, updatedAt: pr.updatedAt,
      reviewDecision: ownership.reviews?.[pr.number] ?? prs.nodes[0].reviewDecision,
      ...ownership.threadSnapshots?.[pr.number],
    }));
    if (ownership.reviewInventoryFault) {
      const next = args.includes('endCursor=inventory-next');
      if (ownership.reviewInventoryFault === 'thread-only') {
        if (args.includes('number=7')) return cb(new Error('gh failed'), '', 'connection reset');
        prs.nodes[0].reviewThreads = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'thread-seven' } };
      } else if (!next) {
        prs.nodes = [prs.nodes[0]];
        prs.pageInfo = { hasNextPage: true, endCursor: 'inventory-next' };
      } else if (ownership.reviewInventoryFault === 'duplicate') {
        prs.nodes = [{ ...prs.nodes[0], reviewDecision: 'CHANGES_REQUESTED' }, prs.nodes[1]];
      } else {
        prs.nodes = [prs.nodes[1]];
        prs.pageInfo = { hasNextPage: true, endCursor: 'inventory-next' };
      }
    }
    return cb(null, JSON.stringify(data), '');
  }
  if (mode === 'early-limit') {
    if (args[1].endsWith('/pulls/7')) {
      pending.unshift(() => cb(new Error('gh failed'), 'HTTP/2.0 429\nRetry-After: 1200\r\n\r\n', 'HTTP 429'));
    } else if (args[1].endsWith('/pulls/8')) {
      pending.push(() => cb(new Error('gh failed'), 'HTTP/2.0 403\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 1700001800\r\n\r\n', 'HTTP 403'));
    } else {
      pending.push(() => cb(null, graphql ? '${graph(completeReview)}' : '{}', ''));
    }
    if (pending.length === 4) {
      pending.shift()();
      setImmediate(() => {
        console.error('mock held requests complete');
        for (const complete of pending) complete();
      });
    }
    return;
  }
  if (midRun) {
    const response = graphql ? '${graph(reviewWithMoreThreads)}'
      : JSON.stringify({ state: 'open', mergeable: true, ms: 'clean', base: 'main', headSha: 'board-head' });
    if (dashboardLimited) return cb(null, response, '');
    pending.push(() => cb(null, response, ''));
    if (pending.length === 4) {
      dashboardLimited = true;
      for (const complete of pending) setImmediate(complete);
    }
    return;
  }
  if (mode === 'deadline-limit' && graphql) {
    const headers = args.includes('--include') ? 'HTTP/2.0 429\nRetry-After: 1200\r\n\r\n' : '';
    cb(new Error('gh failed'), headers, 'HTTP 429');
  } else if (mode === (graphql ? 'graph-limit' : 'rest-limit')) {
    setImmediate(() => cb(new Error('gh failed'), '', 'API rate limit exceeded (HTTP 403)'));
  } else if (graphql) {
    const later = args.includes('endCursor=thread-100');
    const response = later ? process.env.MOCK_NEXT_GRAPH : mode;
    if (response === 'error') cb(new Error('gh failed'), '', 'connection reset');
    else cb(null, mode === 'rest-limit' ? '${graph(completeReview)}' : response, '');
  } else {
    setImmediate(() => cb(null, JSON.stringify({ state: 'open', mergeable: true, ms: 'clean', base: process.env.MOCK_MERGE_BASE, headSha: process.env.MOCK_MERGE_HEAD }), ''));
  }
};
syncBuiltinESMExports();
`;

function fixture(t, separateCode = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'zippermerge-nudge-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chat = path.join(root, 'chat');
  const repo = path.join(root, 'repo');
  const stateDir = path.join(chat, 'state');
  const install = separateCode ? path.join(root, 'installation') : chat;
  const bin = path.join(install, 'bin');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(path.join(chat, 'status'));
  writeFileSync(path.join(chat, 'status', 'alice.md'), '# alice\nPRs: test/repo#7, test/repo#8\n');
  mkdirSync(bin, { recursive: true });
  for (const file of ['pr-nudge.mjs', 'pr-review-pages.mjs', 'github-pr-pages.mjs', 'pr-ci.mjs', 'pr-holds.mjs', 'board-state.mjs', 'config.mjs',
    'coordinator-publication.mjs', 'publish-log-record.mjs', 'pr-readiness.mjs', 'pr-assignment.mjs']) {
    copyFileSync(new URL(`../${file}`, import.meta.url), path.join(bin, file));
  }
  const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const mock = path.join(root, 'mock.mjs');
  writeFileSync(mock, preload);
  const state = path.join(stateDir, 'pr-nudge.json');
  return {
    state, install,
    run(response, next = '', mergeHead = 'board-head', mergeBase = 'main', ...args) {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, path.join(bin, 'pr-nudge.mjs'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, CHAT_DIR: separateCode ? '' : chat, ZM_DIR: chat, MOCK_INSTALL_ROOT: install,
          ZM_REPO: repo, ZM_PR_REPO: 'test/repo', MOCK_GRAPH: response, MOCK_NEXT_GRAPH: next, MOCK_MERGE_HEAD: mergeHead, MOCK_MERGE_BASE: mergeBase },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return result;
    },
    readState() {
      return JSON.parse(readFileSync(state, 'utf8'));
    },
  };
}

for (const [name, response] of [
  ['the review query fails', 'error'],
  ['the review query returns invalid JSON', '{'],
  ['the review query returns partial data with errors', JSON.stringify({
    ...JSON.parse(graph(completeReview)), errors: [{ message: 'review data unavailable' }],
  })],
  ['the PR is outside the query window', graph()],
  ['the review thread page is incomplete', graph({
    ...completeReview,
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } },
  })],
]) {
  test(`readiness is withheld when ${name}`, (t) => {
    const { run, readState } = fixture(t);
    run(response);
    const { rows: [row] } = readState();
    assert.equal(row.ready, false);
    assert.match(row.blockers.join(' '), /review threads unknown/i);
  });
}

test('a complete review can mark a clean PR ready', (t) => {
  const { run, readState } = fixture(t);
  run(graph(completeReview));
  const { rows: [row] } = readState();
  assert.equal(row.ready, true);
  assert.deepEqual(row.blockers, []);
});

test('nudge withholds readiness and owner notes for ambiguous or incomplete ownership', (t) => {
  const { run, readState } = fixture(t);
  for (const scenario of [
    { board: { owner: null, ownershipState: 'ambiguous' } },
    { board: { owner: 'alice', ownershipState: 'incomplete' } },
    { board: { owner: 'alice' }, incomplete: true },
  ]) {
    const { stdout } = run('ownership', JSON.stringify(scenario), 'board-head', 'main', '--post');
    const row = readState().rows[0];
    assert.equal(row.ready, false);
    assert.match(row.blockers.join(' '), /ownership.*(ambiguous|incomplete)/i);
    assert.doesNotMatch(stdout, /mock owner note/);
  }
});

test('nudge revalidates assigned ownership before an owner note and again before a retry', (t) => {
  const { run, readState } = fixture(t);
  const board = { owner: 'alice', ownershipState: 'assigned' };
  for (const live of [{ owner: 'bob', ownershipState: 'assigned' }, { owner: null, ownershipState: 'ambiguous' }]) {
    const { stdout } = run('ownership', JSON.stringify({ board, live: [live] }), 'board-head', 'main', '--post');
    assert.doesNotMatch(stdout, /mock owner note/);
    assert.equal(readState().posted.alice, undefined);
  }
  const retry = { board, live: [board, { owner: 'alice', ownershipState: 'incomplete' }], retry: true };
  const { stdout } = run('ownership', JSON.stringify(retry), 'board-head', 'main', '--post');
  assert.match(stdout, /mock post failed/);
  assert.match(stdout, /mock publication 2/);
  assert.doesNotMatch(stdout, /mock owner note/);
  assert.equal(readState().posted.alice, undefined);
  const delivered = run('ownership', JSON.stringify({ board, live: [board] }), 'board-head', 'main', '--post');
  assert.match(delivered.stdout, /mock owner note/);
  assert.ok(readState().posted.alice);
});

test('nudge defers a newly held or failing PR and retains only its delivery history', (t) => {
  const { state, run, readState } = fixture(t);
  const board = { owner: 'alice', ownershipState: 'assigned' };
  const previous = { rows: [{ number: 7, owner: 'alice', ready: false, blockers: ['draft'] }], posted: { alice: { at: 123, sig: 'previous' } } };
  writeFileSync(state, JSON.stringify(previous));
  for (const changed of [{ hold: 'hold: release freeze' }, { checks: { conclusion: 'failure', failure: 1 } }]) {
    const { stdout } = run('ownership', JSON.stringify({ board, live: [{ ...board, ...changed }] }), 'board-head', 'main', '--post');
    assert.doesNotMatch(stdout, /mock owner note/);
    const [row] = readState().rows;
    assert.equal(row.ready, false);
    assert.equal(row.headSha, 'board-head');
    assert.equal(row.draft, false);
    assert.doesNotMatch(row.blockers.join(' '), /draft/);
    assert.match(row.blockers.join(' '), /unverified/i);
    assert.deepEqual(readState().posted, previous.posted);
  }
});

for (const [name, patch, expectedBlocker] of [
  ['review', { reviews: { 7: 'CHANGES_REQUESTED' } }, 'changes requested'],
  ['draft', { draft: true }, 'draft'],
  ['hold', { hold: 'release freeze' }, 'hold: release freeze'],
  ['CI', { checks: { conclusion: 'failure', failure: 1 } }, 'CI failing (1)'],
  ['offline publication', { reviews: { 7: 'CHANGES_REQUESTED' }, publicationOffline: true }, 'changes requested'],
]) {
  test('deferred owner group retains current PR evidence for ' + name, (t) => {
    const { state, run, readState } = fixture(t);
    const board = [7, 8].map((number) => ({ number, owner: 'alice', ownershipState: 'assigned' }));
    const poll = (scenario) => run('ownership', JSON.stringify(scenario), 'board-head', 'main', '--post');
    assert.match(poll({ board }).stdout, /mock owner note/);
    const prior = readState();
    assert.deepEqual(prior.rows.map((row) => row.ready), [true, true]);
    if (patch.draft) board[0].draft = true;
    if (patch.checks) board[0].checks = patch.checks;
    if (patch.hold) writeFileSync(path.join(path.dirname(state), 'pr-holds.json'), JSON.stringify({ byNumber: { 7: patch.hold } }));
    const live = [[{ hold: patch.hold ? expectedBlocker : '' }, { owner: 'bob' }]];
    const { stdout } = poll({ board, live, reviews: patch.reviews, publicationOffline: patch.publicationOffline });
    assert.doesNotMatch(stdout, /mock owner note/);
    const next = readState();
    assert.deepEqual(next.posted, prior.posted);
    const byNumber = new Map(next.rows.map((row) => [row.number, row]));
    const blocked = byNumber.get(7);
    assert.equal(blocked.ready, false, 'a withheld group note cannot bring back the old green row');
    assert.ok(blocked.blockers.includes(expectedBlocker), JSON.stringify(blocked));
    assert.equal(blocked.draft, Boolean(patch.draft));
    assert.equal(blocked.ci, patch.checks?.conclusion ?? 'success');
    assert.equal(byNumber.get(8).ready, false);
    assert.match(byNumber.get(8).blockers.join(' '), /unverified/i);
  });
}

test('a grouped nudge goes through one guarded publication lookup for both rows', (t) => {
  const { run, readState } = fixture(t);
  const board = [7, 8].map((number) => ({ number, owner: 'alice', ownershipState: 'assigned' }));
  for (const current of [[{ hold: 'hold: release freeze' }, {}], [{}, {}]]) {
    const { stdout } = run('ownership', JSON.stringify({ board, live: [current] }), 'board-head', 'main', '--post');
    assert.match(stdout, /mock publication 1 for 7,8/);
    assert.equal(stdout.includes('mock owner note'), !current[0].hold);
    assert.equal(Boolean(readState().posted.alice), !current[0].hold);
  }
});

for (const [name, change] of [
  ['newer', { updatedAt: '2026-01-01T00:00:01Z' }], ['missing', { updatedAt: null }],
]) {
  test('grouped READY defers when the second PR has a ' + name + ' review revision at append', (t) => {
    const { state, run, readState } = fixture(t);
    const board = [7, 8].map((number) => ({ number, owner: 'alice' }));
    const posted = { alice: { at: 123, sig: 'previous' } };
    writeFileSync(state, JSON.stringify({ posted }));
    const poll = (scenario, ...args) => run('ownership', JSON.stringify(scenario), 'board-head', 'main', ...args);
    const { stdout } = poll({ board, live: [[{}, change]] }, '--post');
    assert.doesNotMatch(stdout, /mock owner note/);
    assert.deepEqual(readState().rows.map((row) => row.ready), [false, false]);
    assert.deepEqual(readState().posted, posted);
    if (change.updatedAt) {
      poll({ board: [board[0], { ...board[1], ...change }], reviews: { 8: 'CHANGES_REQUESTED' } });
      const next = readState().rows;
      assert.equal(next[0].ready, true);
      assert.deepEqual([next[1].headSha, next[1].ready, next[1].blockers], ['board-head', false, ['changes requested']]);
    }
  });
}

test('grouped READY requires head-bound review revisions from the initial thread scan', (t) => {
  const { run, readState } = fixture(t);
  const board = { number: 7, owner: 'alice' };
  for (const changed of [{ headRefOid: 'previous-head' }, { updatedAt: '2025-12-31T23:59:00Z' }, { updatedAt: null }]) {
    const { stdout } = run('ownership', JSON.stringify({ board, threadSnapshots: { 7: changed } }), 'board-head', 'main', '--post');
    assert.equal(readState().rows[0].ready, false, JSON.stringify(changed));
    assert.doesNotMatch(stdout, /mock owner note/);
    assert.equal(readState().posted.alice, undefined);
  }
});

for (const [fault, expected] of [['duplicate', [false, false]], ['repeated-cursor', [false, false]], ['thread-only', [false, true]]]) {
  test('nudge review inventory isolates a ' + fault + ' failure', (t) => {
    const { run, readState } = fixture(t);
    const board = [7, 8].map((number) => ({ number, owner: 'alice' }));
    run('ownership', JSON.stringify({ board, reviewInventoryFault: fault }), 'board-head', 'main');
    assert.deepEqual(readState().rows.map((r) => r.ready), expected);
    for (const row of readState().rows.filter((r) => !r.ready)) assert.ok(row.blockers.includes('review threads unknown'));
  });
}

test('nudge withholds readiness and posting when landing hold rules are malformed', (t) => {
  const { state, run, readState } = fixture(t);
  writeFileSync(path.join(path.dirname(state), 'pr-holds.json'), '{"byNumber":[]}');
  const board = { owner: 'alice', ownershipState: 'assigned' };
  const { stdout } = run('ownership', JSON.stringify({ board, live: [board] }), 'board-head', 'main', '--post');
  assert.equal(readState().rows[0].ready, false);
  assert.match(readState().rows[0].blockers.join(' '), /holds unknown/i);
  assert.doesNotMatch(stdout, /mock owner note/);
});

test('nudge cached READY withholds failed inventory and expired PR observations', (t) => {
  const { run, readState } = fixture(t);
  const now = Date.parse('2026-05-01T12:00:00Z');
  const board = [7, 8].map((number) => ({ number, owner: 'alice' }));
  const poll = (scenario) => {
    run('ownership', JSON.stringify({ now, ...scenario }), 'board-head', 'main');
    return readState().rows;
  };
  const retained = poll({ board, inventoryError: 'HTTP 502' });
  assert.deepEqual(retained.map((r) => r.ready), [false, false]);
  for (const row of retained) assert.match(row.blockers.join(' '), /inventory.*(unavailable|unverified|stale)/i);
  for (const inventoryStatus of [401, null]) {
    assert.deepEqual(poll({ board, inventoryStatus }).map((r) => r.ready), [false, false]);
  }
  const mixed = poll({ board: [{ ...board[0], inventoryObservedAt: now - 5 * 60000 }, board[1]] });
  assert.deepEqual(mixed.map((r) => r.ready), [false, true]);
  assert.match(mixed[0].blockers.join(' '), /inventory.*(unavailable|unverified|stale)/i);
  assert.deepEqual(poll({ board }).map((r) => r.ready), [true, true]);
});

test('nudge reads holds and posts from an installation separate from the configured coordination folder', (t) => {
  const { state, install, run, readState } = fixture(t, true);
  writeFileSync(path.join(path.dirname(state), 'pr-holds.json'), JSON.stringify({ byNumber: { 7: 'release freeze' } }));
  const board = { owner: 'alice', ownershipState: 'assigned' };
  const { stdout } = run('ownership', JSON.stringify({ board, live: [{ ...board, hold: 'hold: release freeze' }] }), 'board-head', 'main', '--post');
  assert.match(stdout, /mock owner note/);
  assert.equal(readState().rows[0].ready, false);
  assert.deepEqual(readState().rows[0].blockers, ['hold: release freeze']);
  assert.ok(readState().posted.alice);
  assert.equal(existsSync(path.join(install, 'state')), false);
  assert.equal(existsSync(path.join(install, 'log')), false);
});

test('a head change between the board and GitHub reads withholds readiness', (t) => {
  const { run, readState } = fixture(t);
  run(graph(completeReview), '', 'new-head');
  const { rows: [row] } = readState();
  assert.equal(row.ready, false);
  assert.equal(row.headSha, 'board-head');
  assert.match(row.blockers.join(' '), /PR head changed/);
});

test('a base retarget between the board and GitHub reads withholds readiness', (t) => {
  const { run, readState } = fixture(t);
  run(graph(completeReview), '', 'board-head', 'release');
  const { rows: [row] } = readState();
  assert.equal(row.base, 'release');
  assert.equal(row.ready, false);
  assert.match(row.blockers.join(' '), /PR base branch changed/);
});

const firstThreadPage = graph({
  ...completeReview,
  reviewThreads: {
    nodes: Array.from({ length: 100 }, () => ({ isResolved: true })),
    pageInfo: { hasNextPage: true, endCursor: 'thread-100' },
  },
});
const lastThreadPage = (thread, revision = {}) => JSON.stringify({
  data: { repository: { pullRequest: { headRefOid: completeReview.headRefOid, updatedAt: completeReview.updatedAt,
    reviewDecision: completeReview.reviewDecision, ...revision, reviewThreads: { nodes: [thread], pageInfo: { hasNextPage: false } } } } },
});

test('paginated nudge review requires a consistent revision, head and decision on every page', (t) => {
  const { run, readState } = fixture(t);
  for (const changed of [{ headRefOid: 'new-head' }, { updatedAt: '2026-01-02T00:00:00Z' },
    { updatedAt: null }, { reviewDecision: 'CHANGES_REQUESTED' }]) {
    run(firstThreadPage, lastThreadPage({ isResolved: true }, changed));
    assert.equal(readState().rows[0].ready, false, JSON.stringify(changed));
  }
});

test('readiness uses all review thread pages and withholds it if a later page fails', (t) => {
  const { run, readState } = fixture(t);
  run(firstThreadPage, lastThreadPage({ isResolved: true }));
  assert.equal(readState().rows[0].ready, true);
  run(firstThreadPage, lastThreadPage({ isResolved: false, comments: { totalCount: 1, nodes: [] }, last: { nodes: [] } }));
  assert.deepEqual(readState().rows[0].blockers, ['1 unanswered review thread']);
  run(firstThreadPage, 'error');
  assert.deepEqual(readState().rows[0].blockers, ['review threads unknown']);
});

test('a complete review retains known review blockers', (t) => {
  const { run, readState } = fixture(t);
  run(graph({
    ...completeReview,
    reviewDecision: 'CHANGES_REQUESTED',
    reviewThreads: {
      ...completeReview.reviewThreads,
      nodes: [{ isResolved: false, comments: { totalCount: 1, nodes: [] }, last: { nodes: [] } }],
    },
  }));
  assert.deepEqual(readState().rows[0].blockers, ['changes requested', '1 unanswered review thread']);
});

test('a truncated state file is replaced with fresh state', (t) => {
  const { state, run, readState } = fixture(t);
  writeFileSync(state, '{"at":"x","posted":{');
  run(graph(completeReview));
  assert.equal(readState().rows[0].ready, true);
  assert.deepEqual(readdirSync(path.dirname(state)), ['pr-nudge.json']);
});

test('replacing valid state preserves post history', (t) => {
  const { state, run, readState } = fixture(t);
  const posted = { alpha: { at: 123, sig: 'previous' } };
  writeFileSync(state, JSON.stringify({ posted }));
  run(graph(completeReview));
  assert.deepEqual(readState().posted, posted);
});

for (const posted of ['abc', [1, 2]]) {
  test(`a persisted ${typeof posted === 'string' ? 'string' : 'array'} becomes empty post history`, (t) => {
    const { state, run, readState } = fixture(t);
    writeFileSync(state, JSON.stringify({ posted }));
    run(graph(completeReview));
    assert.deepEqual(readState().posted, {});
  });
}

test('nudge skips GitHub calls and preserves state during board backoff', (t) => {
  const { state, run } = fixture(t);
  const previous = JSON.stringify({ posted: {} });
  writeFileSync(state, previous);
  run('backoff');
  assert.equal(readFileSync(state, 'utf8'), previous);
});

for (const [api, mode] of [['REST', 'rest-limit'], ['GraphQL', 'graph-limit']]) {
  test(`a ${api} rate limit preserves state and suppresses owner notes`, (t) => {
    const { state, run } = fixture(t);
    const previous = JSON.stringify({ posted: { alpha: { at: 123, sig: 'previous' } } });
    writeFileSync(state, previous);
    const { stdout, stderr } = run(mode, '', 'board-head', 'main', '--post');
    assert.doesNotMatch(stdout, /mock owner note/);
    assert.equal(readFileSync(state, 'utf8'), previous);
    assert.match(stdout + stderr, /skipping.*rate.limit/i);
    assert.ok((stdout.match(/mock GitHub call/g) || []).length < 8, stdout);
  });
}

test('nudge reports the server backoff deadline to its caller', (t) => {
  const { run } = fixture(t);
  const { stderr } = run('deadline-limit');
  assert.match(stderr, /GitHub rate-limit backoff until 1700001200000/);
});

test('nudge reports the rate limit before its other requests finish and reports a longer deadline', (t) => {
  const { run } = fixture(t);
  const { stderr } = run('early-limit');
  assert.match(stderr, /backoff until 1700001200000\r?\nmock held requests complete\r?\npr-nudge: skipping during GitHub rate-limit backoff until 1700001800000/);
});

test('nudge stops queued requests when the dashboard enters backoff mid-run', (t) => {
  const { state, run } = fixture(t);
  const previous = JSON.stringify({ posted: {} });
  writeFileSync(state, previous);
  const { stdout, stderr } = run('mid-run-limit', '', 'board-head', 'main', '--post');
  assert.equal(stdout.match(/mock GitHub call/g)?.length, 4, stdout + stderr);
  assert.doesNotMatch(stdout, /mock owner note/);
  assert.equal(readFileSync(state, 'utf8'), previous);
});
