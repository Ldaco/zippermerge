#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CHAT_ROOT, HUMAN, PR_REPO } from './config.mjs';
import { isMissingStateFile } from './board-state.mjs';
import { githubAuthenticationFailure, parsePrRateLimitDeadline, PR_RATE_LIMIT_HEADER, readDashboardPrRateLimit, requestPrApi } from './github-pr-pages.mjs';
import { ownershipState, readLandingHold } from './pr-holds.mjs';
import { checkPrReadiness, dependencySnapshot, freshReviewProof, loadPrDependencies, PR_REPO_PATTERN, readPrFindings, reviewClearanceLookup } from './pr-readiness.mjs';

const run = promisify(execFile);
const chatScript = fileURLToPath(new URL('../chat.sh', import.meta.url)).replaceAll('\\', '/');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;
const stateDir = path.join(CHAT_ROOT, 'state');
const stateFile = path.join(stateDir, 'coordinator-tick.json');
const holdsFile = path.join(stateDir, 'pr-holds.json');
const slugPattern = /^[a-z0-9-]+$/;

async function loadState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch (error) {
    if (!isMissingStateFile(stateFile, error)) throw error;
    return { rateLimitUntil: 0, notices: {} };
  }
}

async function saveState(state) {
  await mkdir(stateDir, { recursive: true });
  const revision = randomUUID();
  const temporary = `${stateFile}.${revision}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ ...state, revision }), { encoding: 'utf8', flush: true });
    await chat('coordinator-checkpoint', path.basename(temporary), state.revision ?? 'initial');
    state.revision = revision;
  } finally {
    await rm(temporary, { force: true });
  }
}

function newDeliveryId() {
  return BigInt(`0x${randomUUID().replaceAll('-', '')}`).toString();
}

function rememberNotice(state, key, text, head) {
  state.notices[key] = text;
  if (head) {
    state.noticeHeads ??= {};
    state.noticeHeads[key] = head;
  }
}

async function restoreDeliveredNotices(state) {
  const pending = Object.entries(state.deliveries);
  if (!pending.length) return;
  // Under the publication gate, retire the IDs before inspecting the log.
  // Keep their nonces for retries. A publisher that acquired the gate first
  // has finished its append; a later one cannot append with a retired ID.
  const receipts = pending.map(([key, delivery]) => {
    const { slug, kind, text } = delivery;
    const id = delivery.id ?? delivery.retryId;
    const match = /^(?:\d{8}T\d{6}Z-)?(\d{1,39})$/.exec(id);
    if (!match || !slugPattern.test(slug) || !['note', 'alert'].includes(kind) || typeof text !== 'string') {
      throw new Error('invalid pending coordinator notice');
    }
    delivery.retryId = id;
    delete delivery.id;
    const nonce = match[1];
    const suffixes = [`_${slug}_${kind}-delivery-${nonce}.md`];
    // In the old format -1 through -9 could also be ordinary same-second posts.
    if (!/^[1-9]$/.test(nonce)) suffixes.push(`_${slug}_${kind}-${nonce}.md`);
    return { key, id, slug, kind, text, suffixes, head: delivery.pr?.head ?? delivery.readyFor?.head };
  });
  await saveState(state);
  let lastAppend = 0;
  for (const { key, id, slug, kind, text, suffixes, head } of receipts) {
    for (const directory of ['log', 'log/archive']) {
      let content;
      try {
        const folder = path.join(CHAT_ROOT, directory);
        const names = await readdir(folder);
        const file = suffixes.map((suffix) => names.find((name) => /^\d{8}T\d{6}Z_/.test(name) && name.slice(16) === suffix)).find(Boolean);
        if (!file) continue;
        content = await readFile(path.join(folder, file), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!content.startsWith(`from: ${slug}\nkind: ${kind}\n`) || !content.endsWith(`\n\n${text}\n`)) {
        throw new Error(`board log entry does not match pending notice ${id}`);
      }
      rememberNotice(state, key, text, head);
      delete state.deliveries[key];
      lastAppend = Math.max(lastAppend, Date.parse(/^at: (.*)$/m.exec(content)?.[1]) || 0);
      break;
    }
  }
  // chat new sorts records by their second-resolution filename, then nonce.
  // A correction must sort after a recovered receipt even with a smaller nonce.
  const now = Date.now();
  if (lastAppend === now - now % 1000) await delay(lastAppend + 1000 - now);
}

function forgetNotice(state, key) {
  delete state.notices[key];
  if (state.noticeHeads) delete state.noticeHeads[key];
  delete state.deliveries[key];
}

function chat(...args) {
  const bash = process.env.ZM_COORDINATOR_BASH || 'bash';
  return run(bash, [chatScript, ...args], {
    env: { ...process.env, CHAT_DIR: CHAT_ROOT.replaceAll('\\', '/') },
    windowsHide: true, timeout: 15000,
  });
}

async function post(key, { slug, kind, text, id }) {
  try {
    await chat('post', slug, kind, text, '--delivery-id', id, '--coordinator-key', key);
    return true;
  } catch (error) {
    if (error.code === 75) return false;
    throw error;
  }
}

function cpuTimes() {
  return cpus().reduce(({ total, idle }, { times }) => ({
    total: total + Object.values(times).reduce((sum, time) => sum + time, 0),
    idle: idle + times.idle,
  }), { total: 0, idle: 0 });
}

async function drainQueue(script, cap, notify) {
  const before = cpuTimes();
  await delay(1000);
  const after = cpuTimes();
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (total <= 0 || idle < 0 || idle > total) {
    await notify('queue', 'alert', 'Launch queue deferred because CPU usage could not be measured.');
    return 1;
  }
  if (100 * (total - idle) / total >= cap) {
    await notify('queue', 'note', `Launch queue deferred because the machine is at or above the ${cap}% CPU cap.`);
    return 0;
  }

  try {
    await run(process.execPath, [script], {
      cwd: CHAT_ROOT, env: { ...process.env, CHAT_DIR: CHAT_ROOT },
      windowsHide: true, timeout: 120000,
    });
  } catch (error) {
    console.error(`coordinator: queue drainer failed (${error.code ?? error.signal ?? 'unknown error'})`);
    await notify('queue', 'alert', 'Launch queue drain failed. Check the local scheduler history.');
    return 1;
  }
  await notify('queue', 'note', 'Launch queue drain completed. See the launcher’s board entries for launch details.');
  return 0;
}

async function fetchBoard() {
  for (let retries = 2; ; retries--) {
    try {
      return await fetch(boardUrl, { signal: AbortSignal.timeout(45000), redirect: 'error' });
    } catch (error) {
      if (!retries || error.cause?.code !== 'ECONNREFUSED') throw error;
      await delay(2000);
    }
  }
}

async function rememberBackoff(state, deadline, checkpoint) {
  if (Number.isSafeInteger(deadline) && deadline > Date.now() && deadline > state.rateLimitUntil) {
    state.rateLimitUntil = deadline;
    await checkpoint();
  }
}

async function pollPrs(state, notify, ciFlag, checkpoint) {
  if (!PR_REPO_PATTERN.test(PR_REPO)) {
    console.error('coordinator: ZM_PR_REPO must be a GitHub owner/repo');
    return 2;
  }
  if (state.rateLimitUntil > Date.now()) {
    console.log('coordinator: skipping during GitHub rate-limit backoff');
    return 0;
  }
  const response = await fetchBoard();
  if (!response.ok) throw new Error(`board returned HTTP ${response.status}`);
  const dashboardDeadline = parsePrRateLimitDeadline(response.headers.get(PR_RATE_LIMIT_HEADER));
  await rememberBackoff(state, dashboardDeadline, checkpoint);
  const dashboardBackoff = state.rateLimitUntil > Date.now();
  const { meta, prs } = dashboardBackoff ? {} : await response.json();
  if (dashboardBackoff || prs?.rateLimited) {
    console.log('coordinator: skipping during dashboard GitHub rate-limit backoff');
    return 0;
  }
  if (meta?.stale === true) {
    console.log('coordinator: waiting for a fresh dashboard snapshot');
    return 0;
  }
  // Older boards combine inventory and CI errors. Treat that diagnostic conservatively.
  const inventoryError = prs && Object.hasOwn(prs, 'inventoryError') ? prs.inventoryError : prs?.error;
  const authAlert = async (reason) => {
    console.error(`coordinator: GitHub authentication failed (${reason})`);
    await notify('auth', 'alert', 'GitHub authentication failed. Check the coordinator account credentials and rerun the tick.');
  };
  const inventoryAuth = githubAuthenticationFailure(prs?.inventoryStatus, inventoryError);
  if (inventoryAuth) {
    await authAlert(inventoryAuth);
    return 1;
  }
  if (!prs?.fetchedAt || inventoryError || !Array.isArray(prs.items)) throw new Error('board has no current pull request data');
  if (prs.ownershipIncomplete) {
    console.warn('coordinator: PR ownership scan is incomplete. Retaining delivery history until assignments can be verified.');
    return 1;
  }

  let dashboardUnavailable = false;
  let authReported = false;
  let authenticated = false;
  let exitCode = 0;
  const request = async (command, options) => {
    if (state.rateLimitUntil > Date.now()) return { ok: false, err: 'GitHub rate-limit backoff active' };
    const liveDeadline = await readDashboardPrRateLimit(boardUrl, options?.signal);
    if (options?.signal?.aborted) return { ok: false, err: 'publication review check timed out' };
    if (liveDeadline === null && dashboardDeadline !== null) {
      dashboardUnavailable = true;
      return { ok: false, err: 'dashboard backoff status is unavailable' };
    }
    await rememberBackoff(state, liveDeadline, checkpoint);
    if (state.rateLimitUntil > Date.now()) return { ok: false, err: 'dashboard is in GitHub rate-limit backoff' };
    const result = await requestPrApi(command, options);
    await rememberBackoff(state, result.rateLimitUntil, checkpoint);
    if (result.ok) authenticated = true;
    return result;
  };
  const owned = new Map();
  const uncertain = new Set();
  for (const pr of prs.items) {
    if (!pr || pr.draft || !Number.isInteger(pr.number) || pr.number <= 0 || pr.number > 2147483647) continue;
    const number = String(pr.number);
    const assignment = ownershipState(pr);
    if (assignment === 'assigned' && slugPattern.test(pr.owner)) owned.set(number, pr.owner);
    if (assignment === 'ambiguous' || assignment === 'incomplete') uncertain.add(number);
  }
  const activeNotices = new Set(owned.keys());
  const verifiedReviews = new Set();
  async function reportCheckError(number, result) {
    if (result.authFailure) {
      exitCode = 1;
      if (!authReported) await authAlert(result.authFailure);
      authReported = true;
    } else if (result.permissionDenied || (!result.head && !(state.rateLimitUntil > Date.now()) && !dashboardUnavailable)) {
      console.error(`coordinator: could not verify ${PR_REPO}#${number}: ${result.line}`);
      exitCode = 1;
    }
  }
  for (const [number, owner] of owned) {
    const dependencies = loadPrDependencies();
    const reviewOptions = { requireCi: Boolean(ciFlag), collectReviewProof: true,
      hasReviewClearance: reviewClearanceLookup(CHAT_ROOT, state.reviewClearances ?? []) };
    const checked = await checkPrReadiness(PR_REPO, number, {
      ...reviewOptions, request, dependencies,
      landingHold: (baseRef) => readLandingHold(holdsFile, { number, owner, baseRef }),
    });
    const { ready, line, findings, head, baseRef, ci, hold, authFailure, reviewClearances, reviewProof } = checked;
    if (reviewClearances.some((id) => !state.reviewClearances?.includes(id))) {
      state.reviewClearances = [...new Set([...(state.reviewClearances ?? []), ...reviewClearances])];
      await checkpoint();
    }
    const snapshot = { repo: PR_REPO, number, owner, head, ready, baseRef, ci, hold, authFailure, rateLimitUntil: state.rateLimitUntil,
      dependencies: dependencySnapshot(dependencies, PR_REPO, number) };
    const backingOff = state.rateLimitUntil > Date.now();
    await reportCheckError(number, checked);
    let latestFindings = checked;
    const confirmReview = async () => {
      if (!reviewProof) return false;
      // A diagnostic or a non-review blocker can use the recent observed
      // revision. During backoff no further GitHub read is possible.
      if (!ready && (!checked.reviewBlocked || backingOff || dashboardUnavailable)
        && freshReviewProof(reviewProof, backingOff || dashboardUnavailable ? 10000 : 5000)) {
        snapshot.reviewProof = reviewProof;
        return true;
      }
      if (backingOff || dashboardUnavailable) return false;
      // No publication lock is held while querying GitHub. All pages share
      // this deadline and the normal rate-limit and authentication handling.
      const signal = AbortSignal.timeout(5000);
      const fresh = await checkPrReadiness(PR_REPO, number, {
        ...reviewOptions, request: (command) => request(command, { signal }), dependencies: { byPr: new Map() },
      });
      await reportCheckError(number, fresh);
      // Share the latest verified review history with linked findings. A
      // dismissal seen here must also suppress the pending link for that ID.
      if (fresh.findings !== null || !(state.rateLimitUntil > Date.now())) latestFindings = fresh;
      if (signal.aborted || fresh.head !== head || fresh.baseRef !== baseRef || fresh.ci !== ci
        || fresh.reviewProof?.digest !== reviewProof.digest || (ready && (!fresh.ready || fresh.reviewProof.updatedAt !== reviewProof.updatedAt))) return false;
      snapshot.reviewProof = fresh.reviewProof;
      return true;
    };
    // Publish each completed result before starting another PR. A rate limit
    // during later readiness checks still allows verified findings to be sent.
    if (head && !authFailure && ((!backingOff && !dashboardUnavailable) || findings !== null)) {
      const text = ready ? line : `${line.slice(0, 700)} head=${head}`;
      await notify(number, 'note', `@${owner} ${text} https://github.com/${PR_REPO}/pull/${number}`, snapshot, confirmReview);
    }
    if (findings !== null) verifiedReviews.add(number);
    for (const { id, login, url, advisory } of findings ?? []) {
      const key = `${number}:${id}`;
      activeNotices.add(key);
      const label = advisory ? `Advisory review findings from ${login} (same GitHub login as PR author)` : `Review findings from ${login}`;
      const finding = { ...snapshot, reviewId: id };
      await notify(key, 'note', `@${owner} ${label} on ${PR_REPO}#${number} ${url}`, finding, async () => {
        if (!latestFindings?.findingsProof) return false;
        // A slow dependency or thread request can consume the original proof's
        // lifetime. Refresh just the review history, once for adjacent notices.
        const canRefresh = !authFailure && !dashboardUnavailable && !(state.rateLimitUntil > Date.now());
        if (canRefresh && !freshReviewProof(latestFindings.findingsProof, 5000)) {
          const signal = AbortSignal.timeout(5000);
          try {
            const fresh = await readPrFindings(PR_REPO, number, {
              hasReviewClearance: reviewOptions.hasReviewClearance, request: (command) => request(command, { signal }),
            });
            if (signal.aborted) throw new Error('publication review check timed out');
            latestFindings = fresh;
          } catch (error) {
            await reportCheckError(number, { authFailure: error.authFailure, permissionDenied: error.permissionDenied, line: error.message });
            if (!(state.rateLimitUntil > Date.now())) latestFindings = null;
          }
        }
        if (latestFindings?.head !== head || !freshReviewProof(latestFindings.findingsProof)
          || !latestFindings.findings.some((f) => f.id === id && f.login === login && f.url === url && f.advisory === advisory)) return false;
        finding.reviewProof = latestFindings.findingsProof;
        return true;
      });
    }
    if (dashboardUnavailable) throw new Error('dashboard backoff status is unavailable');
    if (state.rateLimitUntil > Date.now()) {
      await notify('backoff', 'note', 'Coordinator paused after a GitHub rate limit. It will retry after the backoff.');
      return exitCode;
    }
  }
  forgetNotice(state, 'backoff');
  if (authenticated && !exitCode) forgetNotice(state, 'auth');
  for (const key of new Set([...Object.keys(state.notices), ...Object.keys(state.deliveries)])) {
    const number = key.split(':', 1)[0];
    if (key === 'queue' || key === 'auth' || activeNotices.has(key) || uncertain.has(number)
      || (owned.has(number) && !verifiedReviews.has(number))) continue;
    forgetNotice(state, key);
  }
  return exitCode;
}

async function tick(args) {
  const [slug, ciFlag, extra] = args;
  const script = process.env.ZM_COORDINATOR_DRAIN_SCRIPT;
  const cap = Number(process.env.ZM_COORDINATOR_CPU_CAP);
  if (!slug || !slugPattern.test(slug) || slug === HUMAN || extra || (ciFlag && ciFlag !== '--require-ci') || !PR_REPO) {
    console.error('Usage: node bin/coordinator-tick.mjs <slug> [--require-ci] (requires ZM_PR_REPO)');
    return 2;
  }
  if (script && (!path.isAbsolute(script) || !(cap > 0 && cap <= 100))) {
    console.error('Set ZM_COORDINATOR_DRAIN_SCRIPT to an absolute Node script path and ZM_COORDINATOR_CPU_CAP to a percentage in (0, 100].');
    return 2;
  }

  const state = await loadState();
  state.deliveries ??= {};
  await restoreDeliveredNotices(state);
  let pendingCheckpoint = Promise.resolve();
  const checkpoint = () => {
    pendingCheckpoint = pendingCheckpoint.catch(() => {}).then(() => saveState(state));
    return pendingCheckpoint;
  };
  const notify = async (key, kind, text, pr = null, confirm = null) => {
    const pending = state.deliveries[key];
    const lastHead = state.noticeHeads?.[key];
    if (state.notices[key] === text && (!lastHead || lastHead === pr?.head)) {
      // Adopt a verified head for legacy notices that stored only their text.
      if (!lastHead && pr?.head) rememberNotice(state, key, text, pr.head);
      delete state.deliveries[key];
      return;
    }
    // Recovery retired the old ID before re-evaluation. Rebind an identical
    // message, including legacy pending records, only with the fresh proof.
    const pendingHead = pending?.pr?.head ?? pending?.readyFor?.head;
    const sameNotice = pending?.text === text && pending.kind === kind && pending.slug === slug
      && (!pendingHead || pendingHead === pr?.head);
    const id = sameNotice ? pending.retryId ?? pending.id : newDeliveryId();
    if (confirm && !await confirm()) {
      console.log(`coordinator: deferred notice ${key} because current review evidence could not confirm it`);
      return;
    }
    const delivery = { id, slug, kind, text, pr, requireCi: Boolean(ciFlag) };
    state.deliveries[key] = delivery;
    await checkpoint();
    if (await post(key, delivery)) rememberNotice(state, key, text, pr?.head);
    else console.log(`coordinator: skipped notice ${key} because it is no longer current`);
    delete state.deliveries[key];
    await checkpoint();
  };
  if (!script) forgetNotice(state, 'queue');
  try {
    const results = await Promise.allSettled([
      pollPrs(state, notify, ciFlag, checkpoint),
      script ? drainQueue(script, cap, notify) : 0,
    ]);
    let exitCode = 0;
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error(`coordinator: ${result.reason.message}`);
        exitCode = Math.max(exitCode, 1);
      } else {
        exitCode = Math.max(exitCode, result.value);
      }
    }
    return exitCode;
  } finally {
    await checkpoint();
  }
}

try {
  process.exitCode = await tick(process.argv.slice(2));
} catch (error) {
  console.error(`coordinator: ${error.message}`);
  process.exitCode = 1;
}
