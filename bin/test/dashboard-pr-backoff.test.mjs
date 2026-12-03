import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ciBlocker } from '../pr-ci.mjs';

// Drive the dashboard's normal pollers without opening a port or contacting GitHub.
const harness = String.raw`
import cp from 'node:child_process';
import nativeFs, { mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const timeouts = new Map();
const intervals = new Map();
const timer = { unref() {} };
globalThis.setTimeout = (cb, ms) => { timeouts.set(ms, cb); return timer; };
globalThis.setInterval = (cb, ms) => { intervals.set(ms, cb); return timer; };
let handleRequest;
let serverListening;
http.createServer = (handler) => { handleRequest = handler; return { listen(port, host, cb) { serverListening = cb; } }; };

const minute = 60000;
let now = Math.floor(Date.now() / 1000) * 1000;
Date.now = () => now;
let limit = process.env.TEST_RATE_LIMIT_FROM;
const { CHAT_ROOT } = await import(new URL('../bin/config.mjs', process.env.TEST_DASHBOARD_URL));
const statusDir = path.join(CHAT_ROOT, 'status');
let pauseQueueRead;
if (limit === 'paged-inventory-queue-midbuild') {
  const read = fs.readFile;
  fs.readFile = async (file, ...args) => {
    if (pauseQueueRead && file === path.join(CHAT_ROOT, 'state', 'pr-nudge.json')) {
      pauseQueueRead.reads++;
      pauseQueueRead.started();
      await pauseQueueRead.until;
    }
    return read(file, ...args);
  };
}
let coldBuildStarted;
if (limit === 'saved-inventory') {
  coldBuildStarted = new Promise((resolve) => {
    const list = fs.readdir;
    fs.readdir = (target, ...args) => {
      if (target !== statusDir) return list(target, ...args);
      resolve();
      return new Promise(() => {}); // Keep the replacement build pending until the saved response is sampled.
    };
  });
}
const checkpoint = path.join(CHAT_ROOT, 'state', 'coordinator-tick.json');
let unresolvedFile;
let unresolvedReads = 0;
if (['persisted-read-errors', 'publication-owner'].includes(limit)) {
  for (const [module, method] of [[nativeFs, 'readFileSync'], [fs, 'readFile']]) {
    const read = module[method];
    module[method] = (file, ...args) => {
      if (file === unresolvedFile && (limit === 'persisted-read-errors' || method === 'readFile')) {
        unresolvedReads++;
        throw Object.assign(new Error('unresolved board state entry'), { code: 'ENOENT' });
      }
      return read(file, ...args);
    };
  }
}
const saveDeadline = (deadline) => {
  mkdirSync(path.dirname(checkpoint), { recursive: true });
  writeFileSync(checkpoint, JSON.stringify({ rateLimitUntil: deadline, notices: {} }));
};
if (limit === 'persisted-startup') saveDeadline(now + 60 * minute);
let unreadable = null;
const faults = [];
function failRead(method, target) {
  unreadable = { method, path: target, hits: 0 };
  faults.push(unreadable);
}
const ownershipWarnings = [];
let countPolicyReads = false;
let pauseHolds;
const policyReads = { sessions: 0, holds: 0 };
let statusPause;
if (limit === 'hold-after-scan') {
  const read = fs.readFile;
  fs.readFile = async (target, ...args) => {
    if (statusPause && target === path.join(statusDir, 'alice.md')) {
      statusPause.started();
      await statusPause.until;
    }
    if (statusPause && target === path.join(CHAT_ROOT, 'state', 'pr-holds.json')) {
      statusPause.holdRead = read(target, ...args);
      return statusPause.holdRead;
    }
    return read(target, ...args);
  };
}
if (['publication-batch', 'publication-handoff'].includes(limit)) {
  const read = fs.readFile;
  const list = fs.readdir;
  fs.readdir = async (target, ...args) => {
    if (countPolicyReads && target === statusDir) policyReads.sessions++;
    return list(target, ...args);
  };
  fs.readFile = async (target, ...args) => {
    if (countPolicyReads && target === path.join(CHAT_ROOT, 'state', 'pr-holds.json')) {
      policyReads.holds++;
      pauseHolds.started();
      await pauseHolds.until;
    }
    return read(target, ...args);
  };
}
if (limit === 'ownership-reads') {
  console.warn = (...args) => ownershipWarnings.push(args.join(' '));
  for (const method of ['readFile', 'stat', 'readdir']) {
    const read = fs[method];
    fs[method] = async (target, ...args) => {
      if (method === unreadable?.method && target === unreadable.path) {
        unreadable.hits++;
        throw Object.assign(new Error('EIO during ' + method + ' for ' + target), { code: 'EIO' });
      }
      return read(target, ...args);
    };
  }
}
const calls = [];
const checks = new Map();
const ciScenario = ['inflight-ci', 'inflight-inventory', 'mixed-errors', 'ci-enrichment-404', 'persisted-ci'].includes(limit);
let secondCiPass = false;
const slowSweep = limit.startsWith('slow-sweep-');
const pagedInventory = limit.startsWith('paged-inventory-');
const queueInventory = limit.startsWith('paged-inventory-queue-');
const reviewRevision = '2026-01-01T00:00:00Z';
let inventoryPage;
const pendingCi = [];
const timeoutBudgets = [];
let inventory;
let nudgeStderr;
let finishNudge;
const rateError = new Error('gh failed');
cp.execFile = (cmd, args, opts, cb) => {
  if (cmd === process.execPath && args[0]?.endsWith('pr-nudge.mjs')) {
    if (args[0] !== fileURLToPath(process.env.TEST_NUDGE_URL) || opts.env.CHAT_DIR !== CHAT_ROOT) {
      throw new Error('dashboard must run the installed nudge with the configured coordination folder');
    }
    calls.push('nudge');
    if (limit === 'nudge-live') {
      nudgeStderr = new PassThrough();
      finishNudge = () => { nudgeStderr.end(); cb(null, '', ''); };
      return { stderr: nudgeStderr };
    }
    if (limit === 'nudge-deadline') return cb(null, '', 'pr-nudge: skipping during GitHub rate-limit backoff until ' + (now + 20 * minute) + '\n');
    const error = limit === 'nudge' ? 'pr-nudge: skipping during GitHub rate-limit backoff\n' : '';
    return cb(null, '', error);
  }
  if (limit === 'publication-owner' && cmd === 'git' && args.includes('worktree') && args.includes('--porcelain')) {
    const listing = 'worktree ' + path.join(process.env.ZM_REPO, 'old-tree') + '\nbranch refs/heads/feature\n';
    return cb(null, listing, '');
  }
  if (cmd !== 'gh') return cb(null, '', '');
  const endpoint = args[1];
  const send = (body, status = 200, headers = '', stderr = '') => {
    const prefix = args.includes('--include') ? 'HTTP/2.0 ' + status + '\n' + headers + '\r\n' : '';
    cb(status >= 400 ? rateError : null, prefix + JSON.stringify(body), stderr);
  };
  if (endpoint.includes('state=open') || endpoint === 'graphql') {
    calls.push('open');
    if (pagedInventory) {
      inventoryPage = (nodes, cursor, status = 200) => send({ data: { repository: { pullRequests: {
        nodes, pageInfo: { hasNextPage: Boolean(cursor), endCursor: cursor },
      } } } }, status, '', status >= 400 ? 'HTTP ' + status : '');
      if (!secondCiPass) inventoryPage([1, 900].map((number) => ({
        number, headRefOid: 'sha' + number, baseRefName: 'main', updatedAt: reviewRevision,
      })), null);
      return;
    }
    if (slowSweep && secondCiPass && limit === 'slow-sweep-inventory-failure') return send({}, 502, '', 'HTTP 502');
    const nodes = slowSweep ? Array.from({ length: 60 }, (_, i) => ({ number: 60 - i, headRefOid: 'sha' + (60 - i) }))
      : ['ci-budget', 'ci-large'].includes(limit) ? [{ number: 1, headRefOid: 'sha1' }, { number: 2, headRefOid: 'sha2' }]
      : ['publication-ci', 'ci-board-live', 'publication-batch', 'ownership-lists', 'ownership-reads'].includes(limit) ? [1, 2, 3].map((number) => ({
        number, headRefOid: 'sha' + number, baseRefName: 'main',
        updatedAt: limit === 'ci-board-live' && secondCiPass && number !== 1 ? '2026-01-01T01:00:00Z' : '2026-01-01T00:00:00Z',
      }))
      : ['publication-owner', 'hold-after-scan', 'publication-handoff'].includes(limit) ? [{ number: 1, headRefName: 'feature', headRefOid: 'sha1', baseRefName: 'release', isDraft: false }]
      : limit === 'ci-handoff' ? [{ number: 1, headRefOid: secondCiPass ? 'sha4' : 'sha1' }]
      : limit === 'ci-refresh' ? [1, 2, 3].map((number) => ({ number, headRefOid: 'sha' + (secondCiPass && number === 3 ? 4 : number) }))
      : ciScenario ? Array.from({ length: 7 }, (_, i) => ({ number: 7 - i, headRefOid: 'sha' + (7 - i) })) : [];
    const body = { data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } } };
    if (limit === 'open') return send({}, 429, '', 'gh: Too Many Requests (HTTP 429)');
    if (limit === 'inventory-502') return send({}, 502, '', 'HTTP 502');
    if (limit === 'typed-inventory-auth') return send({ message: 'Requires authentication' }, 401);
    if (limit === 'inflight-inventory') { inventory = () => send(body); return; }
    return send(body);
  }
  if (endpoint.includes('state=closed')) {
    calls.push('merged');
    if (limit === 'merged') return send({}, 429, '', 'gh: Too Many Requests (HTTP 429)');
    if (limit === 'inflight-inventory' || limit === 'cached') return send({}, 403, '', 'secondary rate limit (HTTP 403)');
    if (['retry-after', 'persisted-maximum'].includes(limit)) return send({}, 429, 'Retry-After: 1200\r\n', 'HTTP 429');
    if (limit === 'colored-retry-after') return send({}, 429, '\x1b[1;34mRetry-After\x1b[m: 1200\r\n', 'HTTP 429');
    if (limit === 'head') return send({}, 403, '', 'secondary rate limit (HTTP 403)');
    if (limit === 'reset') {
      const reset = (now + 30 * minute) / 1000;
      return send({}, 403, 'X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ' + reset + '\r\n', 'HTTP 403');
    }
    const mergedAt = new Date().toISOString();
    const rows = limit === 'detail' ? [11, 12].map((number) => ({ number, mergedAt })) : [];
    return send(rows);
  }
  if (endpoint.includes('/commits/')) {
    const [, sha, kind] = /commits\/sha(\d+)\/([^?]+)/.exec(endpoint);
    calls.push(kind + ':' + sha);
    if (queueInventory && kind === 'status' && sha === '1') return send({ state: 'success', total_count: 1 });
    if (limit === 'ci-handoff' && kind === 'status') {
      if (sha === '1') { checks.set('old-status', () => send({}, 502, '', 'stale head HTTP 502')); return; }
      return send({ state: 'success', total_count: 1 });
    }
    if (slowSweep) {
      const body = kind === 'status' ? { state: 'success', total_count: 1 } : { total_count: 0, check_runs: [] };
      pendingCi.push(() => send(body));
      return;
    }
    if (['ci-budget', 'ci-large'].includes(limit) && sha === '1') {
      timeoutBudgets.push(opts.timeout);
      const total = limit === 'ci-budget' ? 501 : 201;
      const delay = limit === 'ci-budget' ? 19000 : 11000;
      if (kind === 'status' && limit === 'ci-large' && opts.timeout >= delay) return send({ total_count: 1, state: 'success' });
      if (kind === 'status') return cb(new Error('simulated status timeout'), '', 'status timeout');
      const offset = (Number(new URLSearchParams(endpoint.split('?')[1]).get('page')) - 1) * 100;
      const runs = Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({ id: i + offset, status: 'completed', conclusion: 'success' }));
      now += delay;
      return send({ total_count: total, check_runs: runs });
    }
    if (limit === 'publication-batch' && kind === 'check-runs') {
      const conclusion = secondCiPass && sha === '1' ? 'failure' : 'success';
      return send({ total_count: 1, check_runs: [{ id: Number(sha), status: 'completed', conclusion }] });
    }
    if (limit === 'publication-ci' || limit === 'ci-board-live') {
      if (kind === 'status') {
        const body = { state: 'success', total_count: 1 };
        if (secondCiPass) { checks.set('status-' + sha, () => send(body)); return; }
        return send(body);
      }
      if (secondCiPass && sha === '1') {
        if (endpoint.endsWith('&page=2')) {
          checks.set('page-2', () => send({}, 502, '', 'HTTP 502'));
          return;
        }
        const page = Array.from({ length: 100 }, (_, i) => ({
          id: i + 1, status: 'completed', conclusion: i === 0 ? 'failure' : 'success',
        }));
        checks.set('runs-1', () => send({ total_count: 101, check_runs: page }));
        return;
      }
      const conclusion = secondCiPass && sha === '2' ? null : 'success';
      const run = { id: Number(sha), status: conclusion ? 'completed' : 'in_progress', conclusion };
      const reply = () => send({ total_count: 1, check_runs: [run] });
      if (secondCiPass) { checks.set('runs-' + sha, reply); return; }
      return reply();
    }
    if (kind === 'status') {
      const body = limit === 'ci-refresh' ? { state: 'success', total_count: 1 } : { state: 'pending', total_count: 0 };
      if (limit === 'ci-refresh' && secondCiPass && sha === '1') { checks.set('status-1', () => send(body)); return; }
      return send(body);
    }
    if (limit === 'ci-refresh' && secondCiPass) {
      checks.set(sha, (status) => send({ total_count: 0, check_runs: [] }, status, '', 'HTTP ' + status));
      return;
    }
    if (['inflight-ci', 'persisted-ci'].includes(limit) && Number(sha) <= 4) {
      checks.set(sha, (status) => send({ total_count: 0, check_runs: [] }, status, '', 'secondary rate limit (HTTP ' + status + ')'));
      return;
    }
    if (limit === 'mixed-errors' && sha === '1') return send({}, 502, '', 'HTTP 502');
    if (limit === 'mixed-errors' && sha === '2') return send({}, 403, '', 'secondary rate limit (HTTP 403)');
    if (limit === 'ci-enrichment-404' && sha === '1') return send({}, 404, '', 'HTTP 404');
    return send({ total_count: 0, check_runs: [] });
  }
  calls.push('detail:' + endpoint.split('/').at(-1));
  send({}, 429, '', 'gh: Too Many Requests (HTTP 429)');
};
syncBuiltinESMExports();
await import(process.env.TEST_DASHBOARD_URL);

const ordered = { open: 3000, merged: 5000, nudge: 20000 };
const fire = async (cb) => { cb?.(); await new Promise(setImmediate); };
const startup = (name) => fire(timeouts.get(ordered[name]));
async function boardResponse(method, url = '/api/board') {
  let response;
  await handleRequest({ method, url, headers: { host: '127.0.0.1:4747' } }, {
    writeHead(status, headers) { response = { status, headers }; }, end(body) { response.body = body; },
  });
  return response;
}
const readBoard = async () => JSON.parse((await boardResponse('GET')).body).prs;
const readPublication = async (number) => JSON.parse((await boardResponse('GET', '/api/board?publication=' + number)).body).pr;

let result;
if (limit.startsWith('persisted-') || limit === 'typed-inventory-auth') {
  const snapshot = async () => {
    const head = await boardResponse('HEAD');
    const board = await boardResponse('GET');
    const batch = await boardResponse('GET', '/api/board?publication=1,2');
    const publication = JSON.parse(batch.body);
    return {
      codes: [head.status, board.status, batch.status],
      deadlines: [head.headers['X-Zippermerge-Rate-Limit-Until'], board.headers['X-Zippermerge-Rate-Limit-Until']].map(Number),
      prs: JSON.parse(board.body).prs, publication,
    };
  };
  const poll = async () => { for (const name of Object.keys(ordered)) await startup(name); };
  if (limit === 'persisted-startup') {
    await poll();
    result = { during: calls.splice(0), snapshot: await snapshot(), deadline: now + 60 * minute };
    now = result.deadline;
    await fire(timeouts.get(60 * minute) || timeouts.get(15 * minute) || timeouts.get(4 * minute));
    await fire(intervals.get(3 * minute));
    await fire(intervals.get(5 * minute));
    result.after = calls;
  } else if (limit === 'persisted-maximum') {
    await startup('open');
    await startup('merged');
    result = [];
    for (const saved of [5, 60]) {
      saveDeadline(now + saved * minute);
      result.push({ snapshot: await snapshot(), expected: now + Math.max(saved, 20) * minute });
    }
  } else if (limit === 'persisted-ci') {
    await startup('open');
    const before = calls.splice(0);
    saveDeadline(now + 60 * minute);
    await fire(() => { for (const finish of checks.values()) finish(200); });
    await startup('merged');
    await startup('nudge');
    result = { before, after: calls, snapshot: await snapshot(), deadline: now + 60 * minute };
  } else if (limit === 'persisted-read-errors') {
    result = [];
    for (const fault of ['unreadable', 'malformed', 'invalid deadline', 'ENOENT with a checkpoint entry']) {
      if (fault === 'unreadable') mkdirSync(checkpoint, { recursive: true });
      if (fault === 'malformed') writeFileSync(checkpoint, '{');
      if (fault === 'invalid deadline') saveDeadline('unparseable');
      if (fault === 'ENOENT with a checkpoint entry') {
        saveDeadline(now + 60 * minute);
        unresolvedFile = checkpoint;
      }
      await poll();
      result.push({ fault, calls: calls.splice(0), codes: (await snapshot()).codes });
      unresolvedFile = undefined;
      await fs.rm(checkpoint, { recursive: true, force: true });
    }
    // A board without a checkpoint is a legitimate first run.
    await poll();
    result.push({ calls, codes: (await snapshot()).codes });
  } else {
    await startup('open');
    result = await snapshot();
  }
} else if (slowSweep) {
  await startup('open');
  const first = (await readPublication(60))?.checks.conclusion;
  const start = now;
  for (let step = 1; step <= 30; step++) {
    now = start + step * 11000;
    if (step === 22) {
      secondCiPass = true;
      await fire(timeouts.get(4 * minute));
    }
    await fire(() => pendingCi.splice(0).forEach((finish) => finish()));
  }
  result = { first, last: (await readPublication(60))?.checks.conclusion ?? null,
    inventories: calls.filter((call) => call === 'open').length, error: (await readBoard()).inventoryError };
} else if (limit === 'ci-handoff') {
  await startup('open');
  secondCiPass = true;
  now += 4 * minute;
  await fire(timeouts.get(4 * minute));
  await fire(checks.get('old-status'));
  const current = await readPublication(1);
  result = { sha: current?.sha, checks: current?.checks.conclusion, ciError: (await readBoard()).ciError };
} else if (['ci-budget', 'ci-large'].includes(limit)) {
  await startup('open');
  result = { timeoutBudgets, first: (await readPublication(1))?.checks.commitStatus,
    other: (await readPublication(2))?.checks.conclusion, error: (await readBoard()).ciError };
} else if (limit === 'inflight-ci') {
  await startup('open');
  const availableBeforeCi = Boolean((await readBoard()).fetchedAt);
  await fire(() => checks.get('1')(403));
  await startup('merged');
  await startup('nudge');
  result = { calls, availableBeforeCi, rateLimited: (await readBoard()).rateLimited };
} else if (limit === 'inflight-inventory') {
  await startup('open');
  await startup('merged');
  await fire(inventory);
  result = { calls, rateLimited: (await readBoard()).rateLimited };
} else if (limit === 'mixed-errors') {
  await startup('open');
  const { error, rateLimited } = await readBoard();
  result = { error, rateLimited };
} else if (['ci-enrichment-404', 'inventory-502'].includes(limit)) {
  await startup('open');
  result = { prs: await readBoard(), nextInventoryIn: [4, 15].find((delay) => timeouts.has(delay * minute)) };
} else if (limit === 'ci-refresh') {
  const readChecks = async () => (await readBoard()).items.sort((a, b) => a.number - b.number).map(({ checks }) => checks.conclusion);
  await startup('open');
  const before = await readChecks();
  secondCiPass = true;
  now += 4 * minute;
  await fire(timeouts.get(4 * minute));
  const during = await readChecks();
  await fire(() => checks.get('1')(404));
  now += 3000;
  const afterFailure = await readChecks();
  await fire(() => { checks.get('status-1')(); checks.get('2')(200); checks.get('4')(200); });
  now += 3000;
  result = { before, during, afterFailure, completed: await readChecks() };
} else if (limit === 'hold-after-scan') {
  writeFileSync(path.join(statusDir, 'alice.md'), '# alice\nPRs: #1\n');
  const state = path.join(CHAT_ROOT, 'state');
  mkdirSync(state, { recursive: true });
  const holds = path.join(state, 'pr-holds.json');
  await startup('open');
  result = [];
  for (const update of ['{"byNumber":{"1":"freeze"}}', '{"byOwnerNonMainBase":{"alice":"release"}}', '{', '{"byNumber":{"2":"other"}}']) {
    writeFileSync(holds, '{}');
    let started, resume;
    const waiting = new Promise((resolve) => { started = resolve; });
    statusPause = { started, until: new Promise((resolve) => { resume = resolve; }) };
    const response = readPublication(1);
    await waiting;
    if (statusPause.holdRead) await statusPause.holdRead;
    writeFileSync(holds, update);
    resume();
    const row = await response;
    result.push([row.owner, row.hold]);
    statusPause = null;
  }
} else if (limit === 'publication-handoff') {
  await startup('open');
  result = [];
  const claim = (slug, field) => writeFileSync(path.join(statusDir, slug + '.md'), '# ' + slug + '\nPRs: ' + field + '\n');
  for (const [alice, bob] of [['', '#1'], ['#1', '#1'], ['', ''], ['#1', '#2']]) {
    claim('alice', '#1');
    claim('bob', '');
    let started, resume;
    const waiting = new Promise((resolve) => { started = resolve; });
    pauseHolds = { started, until: new Promise((resolve) => { resume = resolve; }) };
    countPolicyReads = true;
    const response = readPublication(1);
    await waiting;
    claim('alice', alice);
    claim('bob', bob);
    countPolicyReads = false;
    resume();
    const row = await response;
    result.push(row?.owner ?? null);
  }
} else if (limit === 'publication-batch') {
  writeFileSync(path.join(statusDir, 'alice.md'), '# alice\nPRs: #1, #2\n');
  await startup('open');
  const batch = async (numbers) => JSON.parse((await boardResponse('GET', '/api/board?publication=' + numbers)).body).prs;
  const before = await batch('1,2');
  let started;
  let release;
  const waiting = new Promise((resolve) => { started = resolve; });
  pauseHolds = { started, until: new Promise((resolve) => { release = resolve; }) };
  countPolicyReads = true;
  const pending = batch('1,2');
  await waiting;
  // Both rows were green when the request began. The first fails during the shared policy read.
  secondCiPass = true;
  now += 4 * minute;
  await fire(timeouts.get(4 * minute));
  release();
  const after = await pending;
  countPolicyReads = false;
  const missing = await batch('2,999,1');
  now += 5 * minute;
  result = { before, after, missing, expired: await batch('1,2'), policyReads };
} else if (limit === 'ci-board-live') {
  const stateDir = path.join(CHAT_ROOT, 'state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, 'pr-holds.json'), JSON.stringify({ byNumber: { 3: 'freeze' } }));
  const numbers = [1, 2, 3];
  const rows = numbers.map((number) => ({ number, owner: null, headSha: 'sha' + number, base: 'main',
    draft: false, ready: number === 1, reviewUpdatedAt: reviewRevision, unanswered: 0,
    reviewDecision: number === 2 ? 'CHANGES_REQUESTED' : 'APPROVED',
    blockers: number === 1 ? [] : number === 2 ? ['changes requested'] : ['hold: freeze'] }));
  writeFileSync(path.join(stateDir, 'pr-nudge.json'), JSON.stringify({ rows }));
  async function sample() {
    const { prs, mergeQueue } = JSON.parse((await boardResponse('GET')).body);
    const live = (await readPublication(1)).checks.conclusion;
    const queue = new Map(mergeQueue.queue.map((r) => [r.number, r]));
    return { board: prs.items.find((r) => r.number === 1).checks.conclusion, live, status: queue.get(1).status,
      staleReview: queue.get(2).blockers.includes('changes requested'), hold: queue.get(3).blockers.includes('hold: freeze') };
  }
  await startup('open');
  const before = await sample();
  secondCiPass = true;
  now += 4 * minute;
  await fire(timeouts.get(4 * minute));
  const awaiting = await sample();
  await fire(checks.get('runs-1')); // A failed check is now known, with the next page still pending.
  const immediate = await sample(); // Same fake millisecond, inside the shared-board cache window.
  result = { before, awaiting, immediate };
} else if (limit === 'publication-ci') {
  const numbers = [1, 2, 3];
  const readChecks = () => Promise.all(numbers.map(async (number) => (await readPublication(number)).checks));
  const finish = (lookup) => fire(() => numbers.forEach((number) => checks.get(lookup + '-' + number)()));
  await startup('open');
  const before = await readChecks();
  secondCiPass = true;
  now += 4 * minute;
  await fire(timeouts.get(4 * minute));
  const beforeRuns = await readChecks();
  await finish('runs');
  const whilePageOpen = (await readPublication(1)).checks;
  await fire(checks.get('page-2'));
  const beforeStatus = await readChecks();
  await finish('status');
  result = { before, beforeRuns, whilePageOpen, beforeStatus, after: await readChecks() };
} else if (limit === 'ownership-lists' || limit === 'ownership-reads') {
  const decisions = [];
  function claims(slug, value) {
    writeFileSync(path.join(statusDir, slug + '.md'), '# ' + slug + '\nPRs: ' + value + '\n');
  }
  async function snapshot() {
    now += 3000;
    const { prs, mergeQueue } = JSON.parse((await boardResponse('GET')).body);
    const owners = prs.items.sort((a, b) => a.number - b.number).map((pr) => pr.owner);
    decisions.push(prs.items.map((pr) => {
      const row = mergeQueue.queue.find((r) => r.number === pr.number);
      return { ownershipState: pr.ownershipState, status: row.status, blockers: row.blockers };
    }));
    return { owners, incomplete: prs.ownershipIncomplete };
  }
  if (limit === 'ownership-lists') {
    claims('alice', '#1 (open), #2 and #3');
    await startup('open');
    const unique = await snapshot();
    claims('bob', 'reviewing #1 for alice\nPRs: #2 (open)\nPRs: #10, and test/repo#3');
    const competing = await snapshot();
    result = { unique, competing, publication: (await readPublication(3))?.owner };
  } else {
    const stateDir = path.join(CHAT_ROOT, 'state');
    const locksDir = path.join(CHAT_ROOT, 'locks');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(locksDir, { recursive: true });
    writeFileSync(path.join(locksDir, 'main-freeze.md'), 'owner: alice\nwhy: landing #1\n');
    const cachedRows = [1, 2, 3].map((number) => ({
      number, owner: ['alice', 'bob', null][number - 1], headSha: 'sha' + number, base: 'main', draft: false, ready: true, blockers: [],
      reviewUpdatedAt: '2026-01-01T00:00:00Z', reviewDecision: null, unanswered: 0,
    }));
    writeFileSync(path.join(stateDir, 'pr-nudge.json'), JSON.stringify({ rows: cachedRows }));
    claims('alice', '#1');
    claims('bob', '#2');
    failRead('readdir', statusDir);
    await startup('open');
    const coldDirectory = await snapshot();
    const unavailable = [await readPublication(1)];
    failRead('readFile', path.join(statusDir, 'bob.md'));
    const coldFile = await snapshot();
    unavailable.push(await readPublication(1));
    unreadable = null;
    const warm = await snapshot();
    claims('alice', '#1 #3');
    claims('bob', '#1 #2');
    failRead('readFile', path.join(statusDir, 'bob.md'));
    const warmFile = await snapshot();
    unavailable.push(await readPublication(1));
    failRead('stat', path.join(statusDir, 'bob.md'));
    const warmStat = await snapshot();
    unavailable.push(await readPublication(1));
    failRead('readdir', statusDir);
    const warmDirectory = await snapshot();
    unavailable.push(await readPublication(1));
    unreadable = null;
    const recovered = await snapshot();
    writeFileSync(path.join(stateDir, 'pr-holds.json'), '{"byNumber":[]}');
    await snapshot();
    result = { coldDirectory, coldFile, warm, warmFile, warmStat, warmDirectory, recovered, unavailable, warnings: ownershipWarnings,
      decisions, faults, aliased: CHAT_ROOT !== process.env.CHAT_DIR };
  }
} else if (limit === 'publication-owner') {
  function writeStatus(owner, fields) {
    writeFileSync(path.join(statusDir, owner + '.md'), '# ' + owner + '\n' + fields + '\n');
  }
  writeStatus('old-owner', 'Worktrees/branches: old-tree -> feature\nPRs: #1 (open)');
  writeStatus('new-owner', 'Worktrees/branches: new-tree');
  await startup('open');
  const before = (await readBoard()).items[0].owner;
  const state = path.join(CHAT_ROOT, 'state');
  mkdirSync(state, { recursive: true });
  const holds = path.join(state, 'pr-holds.json');
  writeFileSync(holds, JSON.stringify({ byOwnerNonMainBase: { 'new-owner': 'wait on release' } }));
  writeStatus('old-owner', 'Worktrees/branches: old-tree -> feature\nCurrent: reviewing #1\nPRs: #10 (waiting for #1)');
  writeStatus('new-owner', 'PRs:\n- test/repo#1 (open)');
  const cached = (await readBoard()).items[0].owner;
  const handedOff = await readPublication(1);
  now += 3000;
  const refreshed = (await readBoard()).items[0].owner;
  writeStatus('triage', 'PRs: #10 (blocked on CI (Windows)) https://github.com/test/repo/pull/1');
  const competing = await readPublication(1);
  writeStatus('new-owner', 'PRs: other/repo#1');
  writeStatus('triage', 'PRs: https://github.com/other/repo/pull/1\nHot files: #1');
  const unclaimed = await readPublication(1);
  writeStatus('triage', 'PRs: https://github.com/test/repo/pull/1');
  writeFileSync(holds, JSON.stringify({ byNumber: { 1: 'waiting for release' } }));
  const byUrl = await readPublication(1);
  const unknownHolds = [];
  for (const invalid of ['{', '{"byNumber":[]}']) {
    writeFileSync(holds, invalid);
    unknownHolds.push((await readPublication(1)).hold);
  }
  writeFileSync(holds, '{}');
  unresolvedFile = holds;
  unknownHolds.push((await readPublication(1)).hold);
  unresolvedFile = undefined;
  writeFileSync(holds, '{}');
  now += 5 * minute;
  const expired = await readPublication(1);
  result = { before, cached, handedOff, refreshed, competing, unclaimed, byUrl, unknownHolds, unresolvedReads, expired };
} else if (limit === 'cached') {
  const before = (await readBoard()).rateLimited;
  now += 1000;
  await startup('merged');
  const after = (await readBoard()).rateLimited;
  globalThis.fetch = async (_url, { method = 'GET' } = {}) => {
    const response = await boardResponse(method);
    return { ok: response.status === 200, headers: new Headers(response.headers), json: async () => JSON.parse(response.body) };
  };
  const log = console.log;
  const nudgeOutput = [];
  console.log = (line) => nudgeOutput.push(line);
  try {
    await import(process.env.TEST_NUDGE_URL);
    await fire();
  } finally { console.log = log; }
  now += 15 * minute - 1000;
  const nearEnd = (await readBoard()).rateLimited;
  now += 1000;
  result = { before, after, nearEnd, expired: (await readBoard()).rateLimited, calls, nudgeOutput };
} else if (limit === 'head') {
  const header = 'X-Zippermerge-Rate-Limit-Until';
  const get = await boardResponse('GET');
  await startup('merged');
  const head = await boardResponse('HEAD');
  result = { initial: get.headers[header], status: head.status, deadline: head.headers[header], body: head.body, expected: String(now + 15 * minute) };
} else if (limit === 'nudge-live') {
  await startup('nudge');
  const deadline = now + 20 * minute;
  nudgeStderr.write('pr-nudge: skipping during GitHub rate-');
  nudgeStderr.write('limit backoff until ' + deadline + '\r\n');
  await fire();
  const immediate = (await readBoard()).rateLimited;
  await startup('open');
  await startup('merged');
  const later = now + 30 * minute;
  nudgeStderr.write('pr-nudge: skipping during GitHub rate-limit backoff until ' + later + '\n');
  const observed = (await boardResponse('HEAD')).headers['X-Zippermerge-Rate-Limit-Until'];
  result = { immediate, observed, expected: String(later), calls };
  finishNudge();
} else if (limit === 'saved-inventory') {
  const saved = { prs: { items: [{ number: 1, sha: 'sha1' }] },
    mergeQueue: { queue: [{ number: 1, status: 'ready', blockers: [] }], counts: { ready: 1, landing: 0 } },
    landingOrder: [{ file: 'shared.mjs', first: 'alice', suggestion: 'Land it first.',
      sessions: [{ slug: 'alice', pr: 1, prState: 'ready', ci: 'success' }] }] };
  writeFileSync(process.env.BOARD_CACHE_FILE, JSON.stringify({ cachedAt: new Date(now - 24 * minute).toISOString(), board: saved }));
  const log = console.log;
  console.log = () => {};
  serverListening();
  console.log = log;
  await coldBuildStarted;
  const response = JSON.parse((await boardResponse('GET')).body);
  result = { historical: response.meta.stale, numbers: response.prs.items.map((pr) => pr.number),
    ready: response.mergeQueue.counts.ready, status: response.mergeQueue.queue[0].status,
    blockers: response.mergeQueue.queue[0].blockers, first: response.landingOrder[0].first };
} else if (pagedInventory) {
  function cacheReady(pairs) {
    const stateDir = path.join(CHAT_ROOT, 'state');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, 'pr-nudge.json'), JSON.stringify({ rows: pairs.map(([number, headSha]) => ({
      number, headSha, base: 'main', draft: false, owner: number === 1 ? 'alice' : number === 900 ? 'bob' : null, ready: true, blockers: [],
      reviewUpdatedAt: reviewRevision, reviewDecision: 'APPROVED', unanswered: 0,
    })) }));
  }
  async function queueSnapshot(numbers) {
    const { mergeQueue, prs, landingOrder } = JSON.parse((await boardResponse('GET')).body);
    const rows = numbers.map((number) => mergeQueue.queue.find((pr) => pr.number === number));
    return { states: rows.map((row) => row?.status ?? null), blockers: rows.map((row) => row?.blockers ?? null),
      ready: mergeQueue.counts.ready, error: prs.inventoryError, firstToLand: landingOrder.find((row) => row.file === 'shared.mjs')?.first };
  }
  if (queueInventory) {
    for (const [owner, number] of [['alice', 1], ['bob', 900]]) {
      writeFileSync(path.join(statusDir, owner + '.md'), '# ' + owner + '\nPRs: #' + number + '\nHot files: shared.mjs\n');
    }
    cacheReady([[1, 'sha1'], [900, 'sha900']]);
  }
  await startup('open');
  const healthyQueue = queueInventory && await queueSnapshot([1, 900]);
  secondCiPass = true;
  now += 4 * minute;
  await fire(timeouts.get(4 * minute));
  if (limit === 'paged-inventory-queue-midbuild') {
    let release;
    let started;
    const holding = new Promise((resolve) => { started = resolve; });
    const until = new Promise((resolve) => { release = resolve; });
    pauseQueueRead = { started, until, reads: 0 };
    const inFlight = queueSnapshot([1, 900]);
    await holding;
    await fire(() => inventoryPage([{ number: 1, headRefOid: 'sha1001', baseRefName: 'main', updatedAt: reviewRevision }], 'next'));
    release();
    const returned = await inFlight;
    const reads = pauseQueueRead.reads;
    pauseQueueRead = null;
    result = { returned, reads, next: (await readBoard()).items.find((pr) => pr.number === 1).sha };
  } else if (limit === 'paged-inventory-queue-outage') {
    const beforeFailure = await queueSnapshot([1, 900]);
    await fire(() => inventoryPage([], null, 502));
    const afterFailure = await queueSnapshot([1, 900]);
    now += 20 * minute;
    const afterExpiry = await queueSnapshot([1, 900]);
    const withheld = [await readPublication(1), await readPublication(900)];
    await fire(timeouts.get(15 * minute));
    await fire(() => inventoryPage([1, 900].map((number) => ({ number, headRefOid: 'sha' + number,
      baseRefName: 'main', updatedAt: reviewRevision })), null));
    const recovered = await queueSnapshot([1, 900]);
    result = { healthyQueue, beforeFailure, afterFailure, afterExpiry, withheld, recovered };
  } else {
    const snapshot = async (numbers) => {
      const { prs } = JSON.parse((await boardResponse('GET', '/api/board?publication=' + numbers.join(','))).body);
      return prs.map((pr) => pr && [pr.sha, pr.checks.conclusion]);
    };
    const nodes = (page) => Array.from({ length: 60 }, (_, i) => {
      const number = (page - 1) * 60 + i + 1;
      return { number, headRefOid: 'sha' + (number === 1 ? 1001 : number), baseRefName: 'main', updatedAt: reviewRevision };
    });
    now += 26000;
    await fire(() => inventoryPage(nodes(1), 'page1'));
    const early = await snapshot([1, 60]);
    const changedHead = queueInventory && await queueSnapshot([1, 900]);
    if (queueInventory) cacheReady([[1, 'sha1001'], [720, 'sha720'], [721, 'sha721'], [900, 'sha900']]);
    for (let page = 2; page <= 12; page++) {
      now += 26000;
      await fire(() => inventoryPage(nodes(page), 'page' + page));
    }
    const whileOpen = await snapshot([1, 720, 900]);
    now += 26000;
    const duplicate = limit === 'paged-inventory-duplicate';
    const failed = limit === 'paged-inventory-error';
    await fire(() => inventoryPage([{ number: duplicate ? 1 : 721, headRefOid: duplicate ? 'sha8000' : 'sha721',
      baseRefName: 'main', updatedAt: reviewRevision }], null, failed ? 502 : 200));
    const final = await snapshot([1, 720, 721, 900]);
    const board = await readBoard();
    result = { early, whileOpen, final, firstBoardRow: board.items[0]?.number, size: board.items.length,
      error: board.inventoryError, newHeadRequests: calls.filter((c) => c === 'check-runs:1001').length,
      duplicateRequests: calls.filter((c) => c === 'check-runs:8000').length };
    if (queueInventory) result = { healthyQueue, changedHead, final: await queueSnapshot([1, 720, 721]), published: final };
  }
} else {
  const first = ['detail', 'retry-after', 'colored-retry-after', 'reset'].includes(limit) ? 'merged' : limit === 'nudge-deadline' ? 'nudge' : limit;
  await startup(first);
  for (const name of Object.keys(ordered)) {
    if (name !== first) await startup(name);
  }
  const during = calls.splice(0);
  const minutes = limit === 'reset' ? 30 : ['retry-after', 'colored-retry-after', 'nudge-deadline'].includes(limit) ? 20 : 15;
  limit = '';
  now += 15 * minute;
  await fire(timeouts.get(15 * minute));
  if (minutes > 15) {
    await fire(intervals.get(3 * minute));
    await fire(intervals.get(5 * minute));
  }
  const atFallback = calls.splice(0);
  if (minutes > 15) {
    now += (minutes - 15) * minute;
    await fire(timeouts.get(minutes * minute) || timeouts.get((minutes - 15) * minute));
  }
  await fire(intervals.get(3 * minute));
  await fire(intervals.get(5 * minute));
  result = { during, atFallback, after: calls };
}
console.log(JSON.stringify(result));
`;

function runScenario(t, source) {
  const root = mkdtempSync(path.join(tmpdir(), 'zippermerge-pr-backoff-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chat = path.join(root, 'chat');
  const repo = path.join(root, 'repo');
  mkdirSync(path.join(chat, 'status'), { recursive: true });
  let chatDir = chat;
  if (['ownership-reads', 'publication-owner'].includes(source) && process.platform === 'win32') {
    // A hosted runner's temporary directory can have a different canonical path.
    chatDir = path.join(root, 'chat-junction');
    symlinkSync(chat, chatDir, 'junction');
  }
  const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    input: harness,
    encoding: 'utf8',
    env: {
      ...process.env, CHAT_DIR: chatDir, ZM_REPO: repo, ZM_PR_REPO: 'test/repo',
      BOARD_CACHE_FILE: path.join(chat, 'board-cache.json'),
      TEST_DASHBOARD_URL: new URL('../../dashboard/server.mjs', import.meta.url).href,
      TEST_NUDGE_URL: new URL('../pr-nudge.mjs', import.meta.url).href,
      PORT: '4747', TEST_RATE_LIMIT_FROM: source,
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function assertDashboardDeadline(snapshot, expected) {
  assert.deepEqual(snapshot.codes, [200, 200, 200]);
  assert.deepEqual(snapshot.deadlines, [expected, expected]);
  assert.equal(snapshot.prs.rateLimited, true);
  assert.equal(snapshot.publication.rateLimitUntil, expected);
}

test('a persisted coordinator deadline survives a dashboard restart and expires normally', (t) => {
  const { during, after, snapshot, deadline } = runScenario(t, 'persisted-startup');
  assert.deepEqual(during, []);
  assertDashboardDeadline(snapshot, deadline);
  assert.deepEqual(after, ['open', 'merged', 'nudge']);
});

test('a persisted coordinator deadline and the in-memory deadline use their maximum', (t) => {
  for (const { snapshot, expected } of runScenario(t, 'persisted-maximum')) {
    assertDashboardDeadline(snapshot, expected);
    assert.equal(snapshot.publication.inventoryStatus, 200);
  }
});

test('a persisted coordinator deadline stops queued and in-flight CI follow-ups', (t) => {
  const { before, after, snapshot, deadline } = runScenario(t, 'persisted-ci');
  assert.deepEqual(before, ['open', 'check-runs:1', 'check-runs:2', 'check-runs:3', 'check-runs:4']);
  assert.deepEqual(after, []);
  assertDashboardDeadline(snapshot, deadline);
});

test('persisted coordinator deadline read errors block requests and board status until recovery', (t) => {
  const rows = runScenario(t, 'persisted-read-errors');
  const recovered = rows.pop();
  for (const { fault, calls, codes } of rows) {
    assert.deepEqual(calls, [], fault);
    assert.ok(codes.every((code) => code >= 500), fault + ': ' + codes);
  }
  assert.deepEqual(recovered, { calls: ['open', 'merged', 'nudge'], codes: [200, 200, 200] });
});

test('a typed inventory 401 survives generic GitHub text in board and publication responses', (t) => {
  const { prs, publication } = runScenario(t, 'typed-inventory-auth');
  assert.equal(prs.inventoryError, 'Requires authentication');
  assert.equal(prs.inventoryStatus, 401);
  assert.equal(publication.inventoryStatus, 401);
  assert.equal(publication.rateLimitUntil, 0);
});

for (const [source, expected] of [
  ['open', ['open']],
  ['merged', ['merged']],
  ['detail', ['merged', 'detail:11']],
  ['nudge', ['nudge']],
]) {
  test(`all dashboard pollers back off after a rate limit from ${source}`, (t) => {
    const { during, atFallback, after } = runScenario(t, source);
    assert.deepEqual(during, expected);
    assert.deepEqual([...atFallback, ...after], ['open', 'merged', 'nudge']);
  });
}

test('a rate-limited CI request stops new work before the refresh settles', (t) => {
  const { calls, availableBeforeCi, rateLimited } = runScenario(t, 'inflight-ci');
  assert.deepEqual(calls, ['open', 'check-runs:1', 'check-runs:2', 'check-runs:3', 'check-runs:4']);
  assert.equal(availableBeforeCi, true);
  assert.equal(rateLimited, true);
});

test('an inventory response cannot start CI work during another poller’s backoff', (t) => {
  const { calls, rateLimited } = runScenario(t, 'inflight-inventory');
  assert.deepEqual(calls, ['open', 'merged']);
  assert.equal(rateLimited, true);
});

test('the refresh preserves its first diagnostic when a later check hits the limit', (t) => {
  assert.deepEqual(runScenario(t, 'mixed-errors'), { error: 'HTTP 502', rateLimited: true });
});

test('a check-runs 404 is a CI diagnostic alongside the successfully refreshed inventory', (t) => {
  const { prs, nextInventoryIn } = runScenario(t, 'ci-enrichment-404');
  assert.ok(prs.fetchedAt);
  assert.equal(prs.inventoryError, null);
  assert.equal(prs.ciError, 'HTTP 404');
  assert.equal(prs.error, 'HTTP 404');
  assert.equal(prs.items.length, 7);
  assert.equal(prs.items.find(({ number }) => number === 1).checks.conclusion, 'unknown');
  assert.equal(nextInventoryIn, 4);
});

test('a failed inventory refresh exposes an inventory error separately from CI', (t) => {
  const { prs, nextInventoryIn } = runScenario(t, 'inventory-502');
  assert.equal(prs.fetchedAt, null);
  assert.equal(prs.inventoryError, 'HTTP 502');
  assert.equal(prs.ciError, null);
  assert.equal(prs.error, 'HTTP 502');
  assert.deepEqual(prs.items, []);
  assert.equal(nextInventoryIn, 15);
});

test('CI refresh marks each lookup unknown until current checks arrive', (t) => {
  assert.deepEqual(runScenario(t, 'ci-refresh'), {
    before: ['success', 'success', 'success'],
    during: ['unknown', 'unknown', 'unknown'],
    afterFailure: ['unknown', 'unknown', 'unknown'],
    completed: ['unknown', 'success', 'success'],
  });
});

for (const [scenario, last, error] of [['success', 'success', null], ['inventory-failure', null, 'HTTP 502']]) {
  test('a slow CI sweep refreshes inventory independently: ' + scenario, (t) => {
    assert.deepEqual(runScenario(t, 'slow-sweep-' + scenario), { first: 'unknown', last, inventories: 2, error });
  });
}

test('CI pagination and status share one bounded per-PR timeout', (t) => {
  const { timeoutBudgets, first, other, error } = runScenario(t, 'ci-budget');
  assert.equal(timeoutBudgets.length, 7);
  assert.ok(timeoutBudgets.at(-1) > 0 && timeoutBudgets.at(-1) < timeoutBudgets[0], JSON.stringify(timeoutBudgets));
  assert.equal(first, 'unknown');
  assert.equal(other, 'none');
  assert.equal(error, 'status timeout');
});

test('healthy CI with 201 checks can finish its three pages and its status lookup', (t) => {
  const { first, other, error } = runScenario(t, 'ci-large');
  assert.deepEqual({ first, other, error }, { first: 'success', other: 'none', error: null });
});

test('a late CI failure on a replaced head leaves the new inventory and diagnostics intact', (t) => {
  assert.deepEqual(runScenario(t, 'ci-handoff'), { sha: 'sha4', checks: 'success', ciError: null });
});

test('a cached board response exposes the current backoff when it starts and expires', (t) => {
  const { calls, nudgeOutput, ...flags } = runScenario(t, 'cached');
  assert.deepEqual(flags, { before: false, after: true, nearEnd: true, expired: false });
  assert.deepEqual(calls, ['merged']);
  assert.match(nudgeOutput.join('\n'), /skipping during GitHub rate-limit backoff/);
});

test('explicit PRs lists count unique and competing claims after a comma or conjunction', (t) => {
  const { unique, competing, publication } = runScenario(t, 'ownership-lists');
  assert.deepEqual(unique.owners, ['alice', 'alice', 'alice']);
  assert.deepEqual(competing.owners, ['alice', null, null]);
  assert.equal(publication, null);
});

test('incomplete ownership scans retain readable and cached claims and withhold publication', (t) => {
  const { coldDirectory, coldFile, warm, warmFile, warmStat, warmDirectory, recovered, unavailable, warnings, faults, aliased } = runScenario(t, 'ownership-reads');
  if (process.platform === 'win32') assert.equal(aliased, true, 'expected CHAT_DIR to be a junction alias');
  assert.deepEqual(faults.map((fault) => fault.method), ['readdir', 'readFile', 'readFile', 'stat', 'readdir']);
  for (const fault of faults) assert.ok(fault.hits >= 2, 'expected the board and publication reads to encounter ' + JSON.stringify(fault));
  assert.deepEqual(coldFile.owners, ['alice', null, null], 'a first-scan file EIO must not erase healthy sessions');
  assert.deepEqual(coldDirectory, { owners: [null, null, null], incomplete: true });
  assert.equal(coldFile.incomplete, true);
  assert.deepEqual(warm, { owners: ['alice', 'bob', null], incomplete: false });
  assert.deepEqual(warmFile, { owners: ['alice', 'bob', 'alice'], incomplete: true });
  assert.deepEqual(warmStat, warmFile, 'a file stat EIO must retain the last readable claim');
  assert.deepEqual(warmDirectory, warmFile, 'a directory EIO cannot discard prior claims');
  assert.deepEqual(unavailable, [null, null, null, null, null], 'an unreadable session could introduce a competing claim');
  assert.deepEqual(recovered, { owners: [null, 'bob', 'alice'], incomplete: false });
  for (const method of ['readFile', 'stat']) {
    assert.ok(warnings.some((line) => line.includes('bob.md') && line.includes('EIO during ' + method)), warnings.join('\n'));
  }
  assert.ok(warnings.some((line) => line.includes('status') && !line.includes('bob.md') && line.includes('EIO')), warnings.join('\n'));
});

test('merge queue withholds cached green and landing for ambiguous or incomplete ownership', (t) => {
  const { decisions } = runScenario(t, 'ownership-reads');
  const [, , warm, partial, , , recovered, malformedHolds] = decisions;
  assert.deepEqual(warm.map((row) => row.status), ['landing', 'ready', 'ready']);
  assert.deepEqual(partial.map((row) => row.status), ['needs-work', 'needs-work', 'needs-work']);
  assert.equal(recovered[0].status, 'needs-work');
  assert.deepEqual(warm.map((row) => row.ownershipState), ['assigned', 'assigned', 'unassigned']);
  assert.deepEqual(partial.map((row) => row.ownershipState), ['incomplete', 'incomplete', 'incomplete']);
  assert.match(partial[0].blockers.join(' '), /ownership.*incomplete/i);
  assert.equal(recovered[0].ownershipState, 'ambiguous');
  assert.match(recovered[0].blockers.join(' '), /ownership.*ambiguous/i);
  assert.equal(malformedHolds[1].status, 'needs-work');
  assert.match(malformedHolds[1].blockers.join(' '), /holds unknown/i);
});

test('publication uses the unique explicit PRs claimant and that owner’s landing hold while the board is cached', (t) => {
  const { before, cached, handedOff, refreshed, competing, unclaimed, byUrl, unknownHolds, unresolvedReads, expired } = runScenario(t, 'publication-owner');
  assert.equal(before, 'old-owner');
  assert.equal(cached, 'old-owner');
  assert.deepEqual([handedOff?.owner, handedOff?.hold], ['new-owner', 'hold: wait on release']);
  assert.equal(refreshed, 'new-owner', 'the ordinary board must also use the explicit PRs claim');
  assert.equal(competing?.owner, null, 'a competing PRs claim after a nested status annotation must defer assignment');
  assert.equal(unclaimed?.owner, null, 'a checkout, incidental mentions, and other-repository claims cannot assign this PR');
  assert.equal(byUrl?.owner, 'triage');
  assert.equal(byUrl.hold, 'hold: waiting for release');
  assert.ok(unresolvedReads > 0, 'the dashboard must exercise the injected hold-file read error');
  assert.deepEqual(unknownHolds, [null, null, null], 'malformed or unreadable hold rules cannot confirm that the PR is free to land');
  assert.equal(expired, null, 'publication must withhold an expired inventory row');
});

test('publication sees failed and pending same-head reruns before combined status completes', (t) => {
  const { before, beforeRuns, whilePageOpen, beforeStatus, after } = runScenario(t, 'publication-ci');
  const conclusions = (rows) => rows.map((checks) => checks.conclusion);
  const blockers = (rows) => rows.map((checks) => ciBlocker(checks, { blockUnknown: false })?.state ?? null);
  assert.deepEqual(conclusions(before), ['success', 'success', 'success']);
  assert.equal(whilePageOpen.conclusion, 'failure', 'publication must report a failed run before the next page arrives');
  assert.deepEqual(blockers(beforeStatus).slice(0, 2), ['failure', 'pending']);
  assert.deepEqual(beforeStatus.map((checks) => checks.commitStatus), ['unknown', 'unknown', 'unknown']);
  assert.deepEqual(beforeStatus.map((checks) => checks.checkRuns), ['failure', 'pending', 'success']);
  assert.equal(beforeStatus[2].conclusion, 'unknown', 'green runs alone cannot confirm the combined status');
  assert.deepEqual(conclusions(beforeRuns), ['unknown', 'unknown', 'unknown'], 'the previous pass cannot confirm a rerun');
  assert.deepEqual(conclusions(after), ['failure', 'pending', 'success']);
});

test('ordinary board and publication agree during a held same-head CI refresh', (t) => {
  const { before, awaiting, immediate } = runScenario(t, 'ci-board-live');
  assert.deepEqual(before, { board: 'success', live: 'success', status: 'ready', staleReview: true, hold: true });
  assert.deepEqual([awaiting, immediate], [
    { board: 'unknown', live: 'unknown', status: 'needs-work', staleReview: false, hold: true },
    { board: 'failure', live: 'failure', status: 'needs-work', staleReview: false, hold: true },
  ]);
});

test('publication samples the current explicit owner after a paused hold read', (t) => {
  assert.deepEqual(runScenario(t, 'publication-handoff'), ['bob', null, null, 'alice']);
});

test('publication sees hold rules changed while the ownership scan is paused', (t) => {
  assert.deepEqual(runScenario(t, 'hold-after-scan'), [
    ['alice', 'hold: freeze'], ['alice', 'hold: release'], ['alice', null], ['alice', ''],
  ]);
});

test('group publication samples every PR after the last policy read and preserves request order', (t) => {
  const { before, after, missing, expired, policyReads } = runScenario(t, 'publication-batch');
  const state = (rows) => rows.map((row) => row && [row.number, row.owner, row.checks.conclusion]);
  assert.deepEqual(state(before), [[1, 'alice', 'success'], [2, 'alice', 'success']]);
  assert.deepEqual(state(after), [[1, 'alice', 'failure'], [2, 'alice', 'success']]);
  assert.deepEqual(policyReads, { sessions: 1, holds: 1 });
  assert.deepEqual(state(missing), [[2, 'alice', 'success'], null, [1, 'alice', 'failure']]);
  assert.deepEqual(expired, [null, null]);
});

test('HEAD reads the live board backoff without a snapshot body', (t) => {
  const { initial, status, deadline, body, expected } = runScenario(t, 'head');
  assert.equal(initial, '0');
  assert.equal(status, 200);
  assert.equal(deadline, expected);
  assert.equal(body, '');
});

for (const [ending, error] of [['complete', null], ['error', 'HTTP 502'], ['duplicate', 'invalid open PR list from GitHub']]) {
  test('slow paginated inventory publishes fresh pages and reconciles ' + ending, (t) => {
    const actual = runScenario(t, 'paged-inventory-' + ending);
    assert.deepEqual(actual.early, [['sha1001', 'none'], ['sha60', 'none']], 'a verified page supersedes the previous head and starts CI');
    assert.deepEqual(actual.whileOpen, [null, ['sha720', 'none'], null], 'only individually fresh pages can authorize publication');
    assert.deepEqual(actual.final, error ? [null, null, null, null] : [null, ['sha720', 'none'], ['sha721', 'none'], null]);
    assert.equal(actual.error, error);
    assert.deepEqual([actual.firstBoardRow, actual.size], error ? [900, 2] : [721, 721]);
    assert.deepEqual([actual.newHeadRequests, actual.duplicateRequests], [1, 0]);
  });
}

test('nudge stderr pauses the dashboard and extends the deadline while the child is running', (t) => {
  const { immediate, observed, expected, calls } = runScenario(t, 'nudge-live');
  assert.equal(immediate, true);
  assert.deepEqual(calls, ['nudge']);
  assert.equal(observed, expected);
});

test('cached queue READY withholds retained rows on inventory failure until recovery', (t) => {
  const { healthyQueue, beforeFailure, afterFailure, afterExpiry, withheld, recovered } = runScenario(t, 'paged-inventory-queue-outage');
  for (const good of [healthyQueue, beforeFailure, recovered]) {
    assert.deepEqual(good.states, ['ready', 'ready']);
    assert.equal(good.ready, 2);
    assert.equal(good.firstToLand, 'alice');
  }
  for (const stale of [afterFailure, afterExpiry]) {
    assert.deepEqual(stale.states, ['needs-work', 'needs-work']);
    assert.equal(stale.ready, 0);
    assert.equal(stale.error, 'HTTP 502');
    assert.equal(stale.firstToLand, null);
    for (const blockers of stale.blockers) assert.match(blockers.join(' '), /inventory.*(unverified|unavailable|stale)/i);
  }
  assert.deepEqual(withheld, [null, null]);
});

test('cached queue READY checks each inventory page and staged replacement head', (t) => {
  const { healthyQueue, changedHead, final, published } = runScenario(t, 'paged-inventory-queue-slow');
  assert.deepEqual(healthyQueue.states, ['ready', 'ready']);
  assert.deepEqual(changedHead.states, ['needs-work', 'ready']);
  assert.deepEqual(final.states, ['needs-work', 'ready', 'ready']);
  assert.equal(final.ready, 2);
  assert.match(final.blockers[0].join(' '), /inventory.*(unverified|unavailable|stale)/i);
  assert.deepEqual(published, [null, ['sha720', 'none'], ['sha721', 'none'], null]);
});

test('saved queue READY waits for live inventory after a dashboard restart', (t) => {
  const { historical, numbers, ready, status, blockers, first } = runScenario(t, 'saved-inventory');
  assert.equal(historical, true);
  assert.deepEqual(numbers, [1]);
  assert.equal(ready, 0);
  assert.equal(status, 'needs-work');
  assert.match(blockers.join(' '), /inventory.*(unavailable|unverified|stale)/i);
  assert.equal(first, null);
});

test('a moving inventory returns one ordinary board build with unaffected READY rows', (t) => {
  const { returned, reads, next } = runScenario(t, 'paged-inventory-queue-midbuild');
  assert.equal(reads, 1, 'a new inventory page cannot restart the full filesystem build');
  assert.deepEqual(returned.states, ['needs-work', 'ready']);
  assert.equal(returned.ready, 1);
  assert.equal(returned.firstToLand, null);
  assert.equal(next, 'sha1001');
});

for (const [source, first] of [['retry-after', 'merged'], ['colored-retry-after', 'merged'], ['reset', 'merged'], ['nudge-deadline', 'nudge']]) {
  test(`a deadline from ${source} extends backoff beyond the fallback`, (t) => {
    const { during, atFallback, after } = runScenario(t, source);
    assert.deepEqual(during, [first]);
    assert.deepEqual(atFallback, []);
    assert.deepEqual(after, ['open', 'merged', 'nudge']);
  });
}
