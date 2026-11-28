#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CHAT_ROOT, HUMAN, PR_REPO } from './config.mjs';
import { PR_RATE_LIMIT_HEADER, requestPrApi } from './github-pr-pages.mjs';
import { runPrReady } from './pr-readiness.mjs';

const run = promisify(execFile);
const chatScript = fileURLToPath(new URL('../chat.sh', import.meta.url)).replaceAll('\\', '/');
const boardUrl = process.env.BOARD_URL || `http://127.0.0.1:${process.env.PORT || 4747}/api/board`;
const stateDir = path.join(CHAT_ROOT, 'state');
const stateFile = path.join(stateDir, 'coordinator-tick.json');
const slugPattern = /^[a-z0-9-]+$/;

async function loadState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { rateLimitUntil: 0, notices: {} };
  }
}

async function saveState(state) {
  await mkdir(stateDir, { recursive: true });
  const temporary = `${stateFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), 'utf8');
    await rename(temporary, stateFile);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function post(slug, kind, text) {
  const bash = process.env.ZM_COORDINATOR_BASH || 'bash';
  await run(bash, [chatScript, 'post', slug, kind, text], {
    env: { ...process.env, CHAT_DIR: CHAT_ROOT.replaceAll('\\', '/') },
    windowsHide: true, timeout: 15000,
  });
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
  if (state.rateLimitUntil > Date.now()) {
    console.log('coordinator: skipping during GitHub rate-limit backoff');
    return 0;
  }
  const response = await fetch(boardUrl, { signal: AbortSignal.timeout(45000), redirect: 'error' });
  if (!response.ok) throw new Error(`board returned HTTP ${response.status}`);
  const { prs } = await response.json();
  if (prs?.rateLimited || Number(response.headers.get(PR_RATE_LIMIT_HEADER)) > Date.now()) {
    console.log('coordinator: skipping during dashboard GitHub rate-limit backoff');
    return 0;
  }
  if (!prs?.fetchedAt || prs.error || !Array.isArray(prs.items)) throw new Error('board has no current pull request data');

  const notify = async (key, kind, text) => {
    if (state.notices[key] === text) return;
    await post(slug, kind, text);
    state.notices[key] = text;
  };
  const request = async (command) => {
    if (state.rateLimitUntil > Date.now()) return { ok: false, err: 'GitHub rate-limit backoff active' };
    const result = await requestPrApi(command);
    state.rateLimitUntil = Math.max(state.rateLimitUntil, result.rateLimitUntil);
    return result;
  };
  const owned = new Map(prs.items
    .filter((pr) => pr && !pr.draft && typeof pr.owner === 'string' && slugPattern.test(pr.owner)
      && Number.isInteger(pr.number) && pr.number > 0 && pr.number <= 2147483647)
    .map((pr) => [String(pr.number), pr.owner]));
  const verdicts = [];
  try {
    if (owned.size) {
      const status = await runPrReady([...(ciFlag ? [ciFlag] : []), ...owned.keys()], {
        request, stdout: (line) => verdicts.push(line),
      });
      if (status === 2) return 2;
    }
    if (state.rateLimitUntil > Date.now()) {
      await notify('backoff', 'note', 'Coordinator paused after a GitHub rate limit. It will retry after the backoff.');
      return 0;
    }
    delete state.notices.backoff;
    for (const [index, [number, owner]] of [...owned].entries()) {
      const line = verdicts[index];
      await notify(number, 'note', `@${owner} ${line.slice(0, 700)} https://github.com/${PR_REPO}/pull/${number}`);
    }
    for (const key of Object.keys(state.notices)) {
      if (key !== 'queue' && !owned.has(key)) delete state.notices[key];
    }
    if (script) return await drainQueue(script, cap, notify);
    delete state.notices.queue;
    return 0;
  } finally {
    await saveState(state);
  }
}

try {
  process.exitCode = await tick(process.argv.slice(2));
} catch (error) {
  console.error(`coordinator: ${error.message}`);
  process.exitCode = 1;
}
