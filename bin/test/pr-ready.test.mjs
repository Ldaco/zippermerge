import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkPrReadiness, runPrReady } from '../pr-readiness.mjs';

const REPO = 'acme/widgets';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const REVIEW_UPDATED_AT = '2026-01-01T00:05:00Z';

function connection(nodes, endCursor = null) {
  return { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } };
}

function review(overrides = {}) {
  return {
    id: 'review', state: 'COMMENTED', body: 'Looks good', commit: { oid: HEAD },
    author: { login: 'reviewer' }, submittedAt: '2026-01-01T00:00:00Z', ...overrides,
  };
}

function thread({ isResolved = true, isOutdated = false, reviewId, replyTo = null } = {}) {
  const nodes = reviewId ? [{ replyTo, pullRequestReview: { id: reviewId } }] : [];
  return { isResolved, isOutdated, comments: { nodes } };
}

function pullRequest(overrides = {}) {
  return {
    state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', headRefOid: HEAD, updatedAt: REVIEW_UPDATED_AT,
    author: { login: 'contributor' }, reviewDecision: null,
    commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state: 'SUCCESS' } } }] },
    reviewThreads: connection([]), reviews: connection([review()]), ...overrides,
  };
}

function response(pr, extra = {}) {
  return { ok: true, out: JSON.stringify({ data: { repository: { pullRequest: pr } }, ...extra }) };
}

function temporaryChat(t) {
  const chatRoot = mkdtempSync(path.join(tmpdir(), 'zm-pr-ready-'));
  t.after(() => rmSync(chatRoot, { recursive: true, force: true }));
  return chatRoot;
}

async function run(t, { args = [REPO, '123'], fixture = () => response(pullRequest()), deps, repo = '' } = {}) {
  const chatRoot = temporaryChat(t);
  if (deps !== undefined) writeFileSync(path.join(chatRoot, 'deps.json'), deps);
  const lines = [];
  const errors = [];
  const calls = [];
  const request = (command) => {
    // Capture the actual gh command, including its independent page cursors.
    const fields = Object.fromEntries(command.slice(2).filter((_, i) => i % 2).map((arg) => {
      const separator = arg.indexOf('=');
      return [arg.slice(0, separator), arg.slice(separator + 1)];
    }));
    calls.push({ method: command.slice(0, 2), ...fields });
    return fixture(fields);
  };
  const code = await runPrReady(args, {
    repo, chatRoot, request, stdout: (line) => lines.push(line), stderr: (line) => errors.push(line),
  });
  return { code, lines, errors, calls };
}

test('an empty reply-only review does not count even if its thread is resolved', async (t) => {
  const pr = pullRequest({
    reviews: connection([review({ id: 'old', commit: { oid: OLD_HEAD } }), review({ id: 'reply', body: '  \n ' })]),
    reviewThreads: connection([
      thread({ reviewId: 'old' }),
      thread({ reviewId: 'reply', replyTo: { id: 'original-comment' } }),
    ]),
  });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 1);
  assert.match(lines[0], /^NOT READY acme\/widgets#123 - no real review on current head$/);
});

test('a top-level inline comment qualifies a submitted current-head review with no body', async (t) => {
  const pr = pullRequest({ reviews: connection([review({ body: '' })]), reviewThreads: connection([thread({ reviewId: 'review' })]) });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 0);
  assert.match(lines[0], /^READY acme\/widgets#123 .*realReviews=1 CI=SUCCESS$/);
});

test('a review with a body on an older commit does not count', async (t) => {
  const pr = pullRequest({ reviews: connection([review({ commit: { oid: OLD_HEAD } })]) });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 1);
  assert.match(lines[0], /no real review on current head/);
});

test('a pending review with a body does not count', async (t) => {
  const pr = pullRequest({ reviews: connection([review({ state: 'PENDING' })]) });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 1);
  assert.match(lines[0], /no real review on current head/);
});

test('a dismissed review with a body or an inline comment does not count', async (t) => {
  const pr = pullRequest({
    reviews: connection([review({ state: 'DISMISSED' })]),
    reviewThreads: connection([thread({ reviewId: 'review' })]),
  });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 1);
  assert.match(lines[0], /no real review on current head/);
});

test('a current-head change request blocks even with another reviewer’s approval', async (t) => {
  const requestChanges = review({ id: 'request', state: 'CHANGES_REQUESTED', body: 'This is broken' });
  const approve = review({ id: 'approve', state: 'APPROVED', author: { login: 'other-reviewer' } });
  for (const reviews of [[requestChanges], [approve, requestChanges]]) {
    const { code, lines } = await run(t, { fixture: () => response(pullRequest({ reviews: connection(reviews) })) });
    assert.equal(code, 1);
    assert.match(lines[0], /changes requested by reviewer/);
  }
});

test('a later reply or general comment does not clear a change request', async (t) => {
  const requestChanges = review({ id: 'request', state: 'CHANGES_REQUESTED', body: '' });
  const reply = review({ id: 'reply', body: '', submittedAt: '2026-01-01T00:01:00Z' });
  const comment = review({ id: 'comment', body: 'Replied inline', submittedAt: '2026-01-01T00:02:00Z' });
  const { code, lines } = await run(t, { fixture: () => response(pullRequest({ reviews: connection([reply, requestChanges, comment]) })) });
  assert.equal(code, 1);
  assert.match(lines[0], /changes requested by reviewer/);
});

test('review findings survive a push and generic comments until the same reviewer clears them on the current head', async (t) => {
  const findings = review({
    id: 'findings', body: '**Verdict: findings**\n\n1. Needs a fix.', commit: { oid: OLD_HEAD },
    url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-123456',
  });
  const otherApproval = review({ id: 'other', state: 'APPROVED', author: { login: 'other-reviewer' } });
  const followUp = review({ id: 'follow-up', body: 'Thanks for the update', submittedAt: '2026-01-01T00:01:00Z' });
  const clear = { ...followUp, body: 'Verdict: no findings', submittedAt: '2026-01-01T00:02:00Z' };
  const fixture = (reviews) => () => response(pullRequest({ reviews: connection(reviews) }));
  for (const review of [followUp, { ...clear, commit: { oid: OLD_HEAD } }]) {
    const blocked = await run(t, { fixture: fixture([review, otherApproval, findings]) });
    assert.equal(blocked.code, 1, blocked.lines[0]);
    assert.match(blocked.lines[0], /review findings from reviewer/);
  }
  const ready = await run(t, { fixture: fixture([clear, otherApproval, findings]) });
  assert.equal(ready.code, 0, ready.lines[0]);
});

test('a Codex approval comment clears only the same reviewer’s findings and must identify the current head', async (t) => {
  const findings = review({
    id: 'findings', body: `Codex review of ${OLD_HEAD} - Verdict: findings\n\n1. Needs a fix.`,
    commit: { oid: OLD_HEAD }, url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-123456',
  });
  const approval = review({
    id: 'approval', body: `Codex review of ${HEAD} - Verdict: approve\n\nVerified the fix.`,
    submittedAt: '2026-01-01T00:01:00Z',
  });
  const check = (followUp) => run(t, {
    fixture: () => response(pullRequest({ reviews: connection([followUp, findings]) })),
  });
  const ready = await check(approval);
  assert.equal(ready.code, 0, ready.lines[0]);
  assert.match(ready.lines[0], /^READY .*realReviews=1/);

  for (const followUp of [
    { ...approval, body: `Codex review of ${OLD_HEAD} - Verdict: approve` },
    { ...approval, commit: { oid: OLD_HEAD } },
    { ...approval, author: { login: 'other-reviewer' } },
  ]) {
    const blocked = await check(followUp);
    assert.equal(blocked.code, 1, blocked.lines[0]);
    assert.match(blocked.lines[0], /review findings from reviewer/);
  }
});

for (const state of ['APPROVED', 'COMMENTED']) {
  const stale = review({
    id: 'stale', state, commit: { oid: HEAD },
    body: `Codex review of ${OLD_HEAD} - Verdict: approve\n\nVerified the fix.`,
    submittedAt: '2026-01-01T00:01:00Z',
  });
  const genuine = review({ id: 'independent', author: { login: 'another-reviewer' } });

  test(`stale Codex headline on a ${state} review earns no body or inline credit`, async (t) => {
    const check = (reviews, threads) => run(t, {
      fixture: () => response(pullRequest({ reviews: connection(reviews), reviewThreads: connection(threads) })),
    });
    const inline = thread({ reviewId: stale.id });
    for (const threads of [[], [inline]]) {
      const blocked = await check([stale], threads);
      assert.equal(blocked.code, 1, blocked.lines[0]);
      assert.match(blocked.lines[0], /no real review on current head/);
    }
    const ready = await check([stale, genuine], [inline]);
    assert.equal(ready.code, 0, ready.lines[0]);
    assert.match(ready.lines[0], /realReviews=1 /);
  });

  test(`stale Codex headline on a ${state} review preserves earlier findings and change requests`, async () => {
    const finding = review({
      id: 'finding', state: 'CHANGES_REQUESTED', body: 'Verdict: findings', commit: { oid: OLD_HEAD },
      url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-1',
    });
    const pr = pullRequest({ reviews: connection([finding, stale, genuine]) });
    const result = await checkPrReadiness(REPO, '123', {
      dependencies: { byPr: new Map() }, request: () => response(pr), hasReviewClearance: () => true,
    });
    assert.equal(result.ready, false, result.line);
    assert.match(result.line, /review findings from reviewer/);
    assert.match(result.line, /changes requested by reviewer/);
    assert.doesNotMatch(result.line, /no real review/);
    assert.deepEqual(result.findings.map(({ id }) => id), [finding.id]);
    assert.deepEqual(result.reviewClearances, []);
  });
}

test('a later approval from the same reviewer clears their current-head change request', async (t) => {
  const requestChanges = review({ id: 'request', state: 'CHANGES_REQUESTED' });
  const approve = review({ id: 'approve', state: 'APPROVED', submittedAt: '2026-01-01T00:01:00Z', author: { login: 'Reviewer' } });
  const { code, lines } = await run(t, { fixture: () => response(pullRequest({ reviews: connection([approve, requestChanges]) })) });
  assert.equal(code, 0);
  assert.match(lines[0], /^READY .*realReviews=1/);
});

for (const [by, login] of [['another reviewer', 'another-reviewer'], ['the same reviewer', 'reviewer']]) {
  test(`an older-head change request stays active after a push and a comment by ${by}`, async (t) => {
    const requestChanges = review({ id: 'request', state: 'CHANGES_REQUESTED', commit: { oid: OLD_HEAD } });
    const comment = review({ author: { login }, submittedAt: '2026-01-01T00:01:00Z' });
    const pr = pullRequest({ reviewDecision: null, reviews: connection([requestChanges, comment]) });
    const { code, lines } = await run(t, { fixture: () => response(pr) });
    assert.equal(code, 1, lines[0]);
    assert.match(lines[0], /changes requested by reviewer/);
  });
}

test('a later approval on an older head can clear a request but only a current-head review qualifies', async (t) => {
  const requestChanges = review({ id: 'request', state: 'CHANGES_REQUESTED', commit: { oid: OLD_HEAD } });
  const approve = review({ id: 'approve', state: 'APPROVED', commit: { oid: OLD_HEAD }, submittedAt: '2026-01-01T00:01:00Z' });
  const base = { reviewDecision: null, reviews: connection([approve, requestChanges]) };
  const comment = review({ author: { login: 'another-reviewer' } });
  const withCurrentReview = pullRequest({ ...base, reviews: connection([approve, requestChanges, comment]) });
  const fixture = ({ number }) => response(number === '123' ? withCurrentReview : pullRequest(base));
  const { lines } = await run(t, { args: [REPO, '123', '124'], fixture });
  assert.match(lines[0], /^READY .*realReviews=1/);
  assert.match(lines[1], /^NOT READY .* - no real review on current head$/);
});

test('a GitHub changes-requested decision blocks even with a qualifying review on the current head', async (t) => {
  const { code, lines } = await run(t, { fixture: () => response(pullRequest({ reviewDecision: 'CHANGES_REQUESTED' })) });
  assert.equal(code, 1);
  assert.match(lines[0], /GitHub review decision CHANGES_REQUESTED/);
});

test('self-review with a body or top-level inline comment does not count', async (t) => {
  const author = { login: 'Contributor' };
  const prWithBody = pullRequest({ reviews: connection([review({ author })]) });
  const prWithInlineComment = pullRequest({
    reviews: connection([review({ author, body: '' })]),
    reviewThreads: connection([thread({ reviewId: 'review' })]),
  });
  for (const pr of [prWithBody, prWithInlineComment]) {
    const { code, lines } = await run(t, { fixture: () => response(pr) });
    assert.equal(code, 1);
    assert.match(lines[0], /no real review on current head/);
  }
});

test('a review without an author cannot establish independent review', async (t) => {
  const pr = pullRequest({ reviews: connection([review({ author: null })]) });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 1);
  assert.match(lines[0], /no real review on current head/);
});

test('missing PR authorship fails closed even with a substantive review', async (t) => {
  const { code, lines } = await run(t, { fixture: () => response(pullRequest({ author: null })) });
  assert.equal(code, 1);
  assert.match(lines[0], /PR author/);
});

test('an outdated unresolved thread blocks an otherwise ready PR', async (t) => {
  const pr = pullRequest({ reviewThreads: connection([thread({ isResolved: false, isOutdated: true })]) });
  const { code, lines } = await run(t, { fixture: () => response(pr) });
  assert.equal(code, 1);
  assert.match(lines[0], /1 unresolved review thread/);
});

test('reads both connections beyond 100 and associates a late inline comment with its late review', async (t) => {
  const first = pullRequest({
    reviews: connection(Array.from({ length: 100 }, (_, i) => review({ id: `old-${i}`, commit: { oid: OLD_HEAD } })), 'review-100'),
    reviewThreads: connection(Array.from({ length: 100 }, () => thread()), 'thread-100'),
  });
  const fixture = ({ number, endCursor, query }) => {
    if (endCursor === 'thread-100') {
      assert.match(query, /reviewThreads\(first: 100, after: \$endCursor\)/);
      const lateThread = thread({ reviewId: 'review', isResolved: number === '123', isOutdated: true });
      return response({ headRefOid: HEAD, updatedAt: REVIEW_UPDATED_AT, reviewThreads: connection([lateThread]) });
    }
    if (endCursor === 'review-100') {
      assert.match(query, /reviews\(first: 100, after: \$endCursor\)/);
      return response({ headRefOid: HEAD, updatedAt: REVIEW_UPDATED_AT, reviews: connection([review({ body: '' })]) });
    }
    return response(first);
  };
  const { code, lines, calls } = await run(t, { args: [REPO, '123', '124'], fixture });
  assert.equal(code, 1);
  assert.match(lines[0], /^READY acme\/widgets#123 .*realReviews=1/);
  assert.match(lines[1], /^NOT READY acme\/widgets#124 - 1 unresolved review thread/);
  assert.deepEqual(calls.map(({ endCursor }) => endCursor), [undefined, 'review-100', 'thread-100', undefined, 'review-100', 'thread-100']);
  assert.ok(calls.every(({ method }) => method.join(' ') === 'api graphql'));
});

test('GraphQL errors take precedence over an otherwise ready partial response', async (t) => {
  const { code, lines } = await run(t, { fixture: () => response(pullRequest(), { errors: [{ message: 'API returned partial data' }] }) });
  assert.equal(code, 1);
  assert.deepEqual(lines, ['NOT READY acme/widgets#123 - API returned partial data']);
});

test('reports a rate limit on a later page in one line and continues with the next PR', async (t) => {
  const fixture = ({ number, endCursor }) => {
    if (number === '124') return response(pullRequest());
    if (endCursor) return { ok: false, err: 'gh: API rate limit exceeded\nTry again later' };
    return response(pullRequest({ reviews: connection([review()], 'more') }));
  };
  const { code, lines } = await run(t, { args: [REPO, '123', '124'], fixture });
  assert.equal(code, 1);
  assert.deepEqual(lines, [
    'NOT READY acme/widgets#123 - gh: API rate limit exceeded Try again later',
    'READY acme/widgets#124 head=aaaaaaa realReviews=1 CI=SUCCESS',
  ]);
});

test('fails closed if the head changes while loading another page', async (t) => {
  const fixture = ({ endCursor }) => endCursor
    ? response({ headRefOid: OLD_HEAD, reviews: connection([]) })
    : response(pullRequest({ reviews: connection([review()], 'more') }));
  const { code, lines } = await run(t, { fixture });
  assert.equal(code, 1);
  assert.match(lines[0], /PR head changed/);
});

test('a single-page review revision is required for readiness and clearance', async (t) => {
  const finding = review({ id: 'finding', body: 'Verdict: findings', url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-1' });
  const approval = review({ id: 'approval', state: 'APPROVED', submittedAt: '2026-01-01T00:01:00Z' });
  for (const updatedAt of [undefined, 'invalid', '123']) {
    const pr = pullRequest({ updatedAt, reviews: connection([finding, approval]) });
    const cli = await run(t, { fixture: () => response(pr) });
    assert.equal(cli.code, 1, cli.lines[0]);
    assert.match(cli.lines[0], /^NOT READY .*review revision/i);
    const result = await checkPrReadiness(REPO, '123', { dependencies: { byPr: new Map() }, request: () => response(pr) });
    assert.equal(result.findings, null);
    assert.deepEqual(result.reviewClearances, []);
  }
});

for (const field of ['reviews', 'reviewThreads']) {
  test(`paginated review revision must match before granting CLI readiness or clearance for ${field}`, async (t) => {
    const finding = review({ id: 'finding', body: 'Verdict: findings', url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-1' });
    const approval = review({ id: 'approval', state: 'APPROVED', submittedAt: '2026-01-01T00:01:00Z' });
    const first = pullRequest({ reviews: connection([finding, approval]) });
    first[field].pageInfo = { hasNextPage: true, endCursor: 'more' };
    for (const updatedAt of ['2026-01-01T00:06:00Z', undefined]) {
      const continuation = { headRefOid: HEAD, updatedAt, [field]: connection([]) };
      const cli = await run(t, { fixture: ({ endCursor }) => response(endCursor ? continuation : first) });
      assert.equal(cli.code, 1, cli.lines[0]);
      assert.match(cli.lines[0], /^NOT READY .*review revision/i);
      const result = await checkPrReadiness(REPO, '123', {
        dependencies: { byPr: new Map() }, request: (args) => response(args.includes('endCursor=more') ? continuation : first),
      });
      assert.equal(result.findings, null);
      assert.deepEqual(result.reviewClearances, []);
    }
  });
}

for (const [label, overrides, reason] of [
  ['draft', { isDraft: true }, 'draft'],
  ['closed', { state: 'CLOSED' }, 'PR state CLOSED'],
  ['dirty', { mergeStateStatus: 'DIRTY' }, 'merge state DIRTY'],
  ['unknown merge state', { mergeStateStatus: 'UNKNOWN' }, 'merge state UNKNOWN'],
  ...['FAILURE', 'PENDING'].map((state) => [
    `CI ${state}`, { commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: { state } } }] } }, `CI ${state}`,
  ]),
  ['missing CI data', { commits: { nodes: [{ commit: { oid: HEAD } }] } }, 'incomplete CI data'],
  ['CI for an older commit', { commits: { nodes: [{ commit: { oid: OLD_HEAD, statusCheckRollup: null } }] } }, 'no matching head commit'],
]) {
  test(`${label} blocks readiness`, async (t) => {
    const { code, lines } = await run(t, { fixture: () => response(pullRequest(overrides)) });
    assert.equal(code, 1);
    assert.ok(lines[0].includes(reason), lines[0]);
  });
}

test('null CI rollup is allowed and PR numbers can use the configured repository', async (t) => {
  const pr = pullRequest({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] } });
  const { code, lines, calls } = await run(t, { args: ['123', '124'], repo: REPO, fixture: () => response(pr) });
  assert.equal(code, 0);
  assert.deepEqual(lines, [
    'READY acme/widgets#123 head=aaaaaaa realReviews=1 CI=none',
    'READY acme/widgets#124 head=aaaaaaa realReviews=1 CI=none',
  ]);
  assert.deepEqual(calls.map(({ owner, name, number }) => [owner, name, number]), [['acme', 'widgets', '123'], ['acme', 'widgets', '124']]);
});

test('--require-ci blocks a null rollup while still allowing successful CI', async (t) => {
  const noCi = pullRequest({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] } });
  const { code, lines } = await run(t, {
    args: ['--require-ci', '123', '124'], repo: REPO,
    fixture: ({ number }) => response(number === '123' ? noCi : pullRequest()),
  });
  assert.equal(code, 1);
  assert.match(lines[0], /^NOT READY .*CI has not reported any checks/);
  assert.match(lines[1], /^READY .*CI=SUCCESS$/);
});

test('ordering dependencies block until merged, even across repositories', async (t) => {
  const deps = JSON.stringify({ 'Acme/Widgets#123': ['other/base#5'], 'acme/widgets#124': ['other/base#6'] });
  const fixture = ({ owner, name, number, query }) => {
    if (owner !== 'other') return response(pullRequest());
    assert.equal(name, 'base');
    assert.match(query, /\{ merged \}/);
    return response({ merged: number === '6' });
  };
  const { code, lines } = await run(t, { args: [REPO, '123', '124'], deps, fixture });
  assert.equal(code, 1);
  assert.match(lines[0], /^NOT READY .*waits for other\/base#5 to merge$/);
  assert.match(lines[1], /^READY acme\/widgets#124 /);
});

test('invalid dependency data blocks without querying GitHub', async (t) => {
  const { code, lines, calls } = await run(t, { deps: JSON.stringify({ 'acme/widgets#123': 'other/base#5' }) });
  assert.equal(code, 1);
  assert.match(lines[0], /invalid or duplicate dependency entry in deps.json/);
  assert.deepEqual(calls, []);
});

function cliFixture(t) {
  const chatRoot = temporaryChat(t);
  writeFileSync(path.join(chatRoot, 'config.env'), `ZM_PR_REPO=${REPO}\n`);
  const mockedGh = path.join(chatRoot, 'mock-gh.mjs');
  const replyFile = path.join(chatRoot, 'mock-pr.json');
  const setPullRequest = (pr) => writeFileSync(replyFile, response(pr).out);
  setPullRequest(pullRequest());
  const draft = response(pullRequest({ isDraft: true })).out;
  writeFileSync(mockedGh, `
    import childProcess from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    childProcess.execFile = (program, args, options, callback) => {
      if (program !== 'gh' || !args.includes('owner=acme') || !args.includes('name=widgets')) {
        throw new Error('Unexpected command: ' + program + ' ' + args.join(' '));
      }
      callback(null, args.includes('number=124') ? ${JSON.stringify(draft)} : readFileSync(${JSON.stringify(replyFile)}, 'utf8'), '');
    };
    syncBuiltinESMExports();
  `);
  const cli = fileURLToPath(new URL('../pr-ready.mjs', import.meta.url));
  const env = { ...process.env, CHAT_DIR: chatRoot };
  delete env.ZM_PR_REPO;
  const launch = (entry, ...args) => spawnSync(process.execPath, ['--import', pathToFileURL(mockedGh).href, entry, ...args], { encoding: 'utf8', env });
  return { chatRoot, cli, launch, setPullRequest };
}

function chatContents(directory) {
  return readdirSync(directory, { recursive: true }).sort().map((name) => {
    const file = path.join(directory, name);
    return [name, statSync(file).isFile() ? readFileSync(file, 'utf8') : null];
  });
}

test('standalone board readiness applies an owner hold to the current base and accepts a genuinely unassigned PR', (t) => {
  const { chatRoot, cli, launch, setPullRequest } = cliFixture(t);
  setPullRequest(pullRequest({ baseRefName: 'release' }));
  const status = path.join(chatRoot, 'status');
  mkdirSync(status);
  mkdirSync(path.join(chatRoot, 'state'));
  writeFileSync(path.join(chatRoot, 'state', 'pr-holds.json'), JSON.stringify({ byOwnerNonMainBase: { agent: 'release freeze' } }));
  const file = path.join(status, 'agent.md');
  writeFileSync(file, '# agent\nPRs: #99 (discuss #123)\nNext: assess #123\n');
  const unassigned = launch(cli, '123');
  assert.equal(unassigned.status, 0, unassigned.stdout + unassigned.stderr);
  writeFileSync(file, '# agent\nPRs: #99 (discuss #123)\nPRs: https://github.com/Acme/Widgets/pull/123\n');
  const before = chatContents(chatRoot);
  const held = launch(cli, REPO, '123');
  assert.equal(held.status, 1, held.stdout + held.stderr);
  assert.match(held.stdout, /hold: release freeze/);
  assert.deepEqual(chatContents(chatRoot), before);
  setPullRequest(pullRequest({ baseRefName: 'main' }));
  const onMain = launch(cli, '123');
  assert.equal(onMain.status, 0, onMain.stdout + onMain.stderr);
});

test('standalone board readiness fails closed on competing claims or an unreadable status directory', (t) => {
  const { chatRoot, cli, launch } = cliFixture(t);
  const status = path.join(chatRoot, 'status');
  mkdirSync(status);
  writeFileSync(path.join(status, 'one.md'), '# one\nPRs: #123\n');
  writeFileSync(path.join(status, 'two.md'), '# two\nPRs: #123\n');
  const ambiguous = launch(cli, '123');
  assert.equal(ambiguous.status, 1, ambiguous.stdout + ambiguous.stderr);
  assert.match(ambiguous.stdout, /PR ownership is ambiguous/);
  rmSync(status, { recursive: true });
  writeFileSync(status, 'the status directory cannot be listed');
  const unreadable = launch(cli, '123');
  assert.equal(unreadable.status, 1, unreadable.stdout + unreadable.stderr);
  assert.match(unreadable.stdout, /PR ownership is incomplete/);
});

test('standalone board readiness leaves another explicit repository independent of local assignments and holds', async (t) => {
  const chatRoot = temporaryChat(t);
  writeFileSync(path.join(chatRoot, 'status'), 'unreadable ownership');
  mkdirSync(path.join(chatRoot, 'state'));
  writeFileSync(path.join(chatRoot, 'state', 'pr-holds.json'), JSON.stringify({ byNumber: { 123: 'internal release' } }));
  const lines = [];
  const code = await runPrReady(['other/repo', '123'], {
    repo: REPO, chatRoot, request: () => response(pullRequest()), stdout: (line) => lines.push(line),
  });
  assert.equal(code, 0, lines.join('\n'));
  assert.match(lines[0], /^READY other\/repo#123 /);
});

for (const state of ['APPROVED', 'COMMENTED']) {
  test(`read-only CLI honors coordinator-verified finding clearance after a push for a ${state} review`, (t) => {
    const { chatRoot, cli, launch, setPullRequest } = cliFixture(t);
    const stateDir = path.join(chatRoot, 'state');
    const nextHead = 'c'.repeat(40);
    const finding = review({
      id: 'finding', body: 'Verdict: findings', commit: { oid: OLD_HEAD },
      url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-1',
    });
    const clearance = review({
      id: 'clear', state, body: state === 'APPROVED' ? 'Verified the fix.' : `Codex review of ${HEAD} - Verdict: no findings`,
      submittedAt: '2026-01-01T00:01:00Z',
    });
    const freshReview = review({
      id: 'fresh', author: { login: 'other-reviewer' }, commit: { oid: nextHead }, submittedAt: '2026-01-01T00:02:00Z',
    });
    function check(head, reviews, code, expected) {
      setPullRequest(pullRequest({
        headRefOid: head, commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: 'SUCCESS' } } }] },
        reviews: connection(reviews),
      }));
      const before = chatContents(chatRoot);
      const result = launch(cli, '123');
      assert.deepEqual(chatContents(chatRoot), before, 'the CLI must leave the coordination directory unchanged');
      assert.equal(result.status, code, result.stdout + result.stderr);
      assert.match(result.stdout.trim(), expected);
    }

    check(OLD_HEAD, [finding], 1, /review findings from reviewer/);
    // The CLI saw H2, but did not see this clearance until H3. A reference to H2 alone cannot verify it.
    check(HEAD, [finding], 1, /review findings from reviewer/);
    check(nextHead, [finding, clearance, freshReview], 1, /review findings from reviewer/);
    // Use a different review ID for the clearance actually observed on H2.
    const verified = { ...clearance, id: 'verified' };
    if (state === 'APPROVED') {
      // Limit the simulated I/O failure to review history. Landing hold policy remains readable.
      mkdirSync(stateDir);
      mkdirSync(path.join(stateDir, 'coordinator-tick.json'));
      writeFileSync(path.join(stateDir, 'review-clearances'), 'cannot list legacy markers');
      check(HEAD, [finding, verified], 0, /^READY /);
      check(nextHead, [finding, verified, freshReview], 1, /review findings from reviewer/);
      rmSync(stateDir, { recursive: true });
    }
    check(HEAD, [finding, verified], 0, /^READY /);
    check(nextHead, [finding, verified, freshReview], 1, /review findings from reviewer/);
    const identity = [REPO, '123', 'reviewer', finding.id, Date.parse(finding.submittedAt),
      verified.id, HEAD, state, Date.parse(verified.submittedAt)];
    const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    if (state === 'APPROVED') {
      mkdirSync(stateDir);
      const checkpoint = path.join(stateDir, 'coordinator-tick.json');
      writeFileSync(checkpoint, '{');
      check(nextHead, [finding, verified, freshReview], 1, /review findings from reviewer/);
      writeFileSync(checkpoint, JSON.stringify({ reviewClearances: [id] }));
    } else {
      const legacy = path.join(stateDir, 'review-clearances');
      mkdirSync(legacy, { recursive: true });
      writeFileSync(path.join(legacy, id), '');
    }
    check(nextHead, [finding, verified], 1, / - no real review on current head$/);
    check(nextHead, [finding, verified, freshReview], 0, /^READY .*realReviews=1/);

    const laterFinding = { ...finding, id: 'later', submittedAt: '2026-01-01T00:03:00Z', commit: { oid: nextHead } };
    check(nextHead, [finding, verified, freshReview, laterFinding], 1, /review findings from reviewer/);
    check(nextHead, [finding, { ...verified, state: 'DISMISSED' }, freshReview, clearance], 1, /review findings from reviewer/);
    check(nextHead, [finding, freshReview], 1, /review findings from reviewer/);
  });
}

test('readiness returns clearance observations without reading historical proof when a current clearance exists', async (t) => {
  const chatRoot = temporaryChat(t);
  const finding = review({ id: 'finding', body: 'Verdict: findings', url: 'https://github.com/acme/widgets/pull/123#pullrequestreview-1' });
  const stale = review({ id: 'stale', state: 'APPROVED', commit: { oid: OLD_HEAD }, submittedAt: '2026-01-01T00:01:00Z' });
  const current = review({ id: 'current', state: 'APPROVED', submittedAt: '2026-01-01T00:02:00Z' });
  const pr = pullRequest({ reviews: connection([finding, stale, current]), reviewThreads: connection([thread({ isResolved: false })]) });
  const before = chatContents(chatRoot);
  const result = await checkPrReadiness(REPO, '123', {
    chatRoot, dependencies: { byPr: new Map() }, request: () => response(pr),
    hasReviewClearance: () => assert.fail('current-head clearance must take precedence over reading historical proof'),
  });
  assert.match(result.line, /1 unresolved review thread/);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(chatContents(chatRoot), before);
  assert.equal(result.reviewClearances.length, 1);
  assert.match(result.reviewClearances[0], /^[a-f0-9]{64}$/);
});

test('the CLI exits 0, 1 or 2 and reads config.env when the repo is omitted', (t) => {
  const { cli, launch } = cliFixture(t);
  const readyRun = launch(cli, '123');
  assert.equal(readyRun.status, 0, readyRun.stderr);
  assert.match(readyRun.stdout, /^READY acme\/widgets#123 /);
  const mixedRun = launch(cli, REPO, '123', '124');
  assert.equal(mixedRun.status, 1, mixedRun.stderr);
  assert.match(mixedRun.stdout, /\nNOT READY acme\/widgets#124 - draft/);
  const usageRun = launch(cli, REPO, 'invalid');
  assert.equal(usageRun.status, 2, usageRun.stderr);
  assert.equal(usageRun.stdout, '');
  assert.match(usageRun.stderr, /^Usage:/);
});

test('the CLI reports a verdict and exits nonzero through a symlinked directory', (t) => {
  const { chatRoot, cli, launch } = cliFixture(t);
  const alias = path.join(chatRoot, 'bin-alias');
  symlinkSync(path.dirname(cli), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const runThroughAlias = launch(path.join(alias, path.basename(cli)), '124');
  assert.equal(runThroughAlias.status, 1, runThroughAlias.stderr);
  assert.match(runThroughAlias.stdout, /^NOT READY acme\/widgets#124 - draft/);
});
