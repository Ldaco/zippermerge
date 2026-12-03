import { connectionPages, openPullRequestPages, queryRepository } from './github-pr-pages.mjs';

const THREAD_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    isResolved
    comments(first: 1) { totalCount nodes { author { login __typename } } }
    last: comments(last: 1) { nodes { author { login } } }
  }
`;
const PR_THREADS_QUERY = `
  query ($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        headRefOid updatedAt reviewDecision
        reviewThreads(first: 100, after: $endCursor) { ${THREAD_FIELDS} }
      }
    }
  }
`;

export function openPrReviewPages(repo, request) {
  return openPullRequestPages(repo, `headRefOid updatedAt reviewDecision reviewThreads(first: 100) { ${THREAD_FIELDS} }`, request);
}

const reviewDecisions = new Set([null, 'APPROVED', 'REVIEW_REQUIRED', 'CHANGES_REQUESTED']);

export function sameReviewRevision(expected, actual) {
  return typeof expected === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(expected)
    && Number.isFinite(Date.parse(expected)) && expected === actual;
}

export function currentNudgeReview(row, updatedAt) {
  return sameReviewRevision(row.reviewUpdatedAt, updatedAt) && reviewDecisions.has(row.reviewDecision)
    && Number.isSafeInteger(row.unanswered) && row.unanswered >= 0
    && (!row.ready || (row.reviewDecision !== 'CHANGES_REQUESTED' && row.unanswered === 0));
}

export async function completeReviewThreads(repo, number, firstPage, request, expected) {
  if (expected && (!expected.headRefOid || !sameReviewRevision(expected.updatedAt, expected.updatedAt)
    || !reviewDecisions.has(expected.reviewDecision))) throw new Error('incomplete PR review revision');
  const nextPage = async (cursor) => {
    const data = await queryRepository(repo, PR_THREADS_QUERY, cursor, ['-F', `number=${number}`], request);
    if (expected && (data.pullRequest?.headRefOid !== expected.headRefOid || data.pullRequest.updatedAt !== expected.updatedAt
      || data.pullRequest.reviewDecision !== expected.reviewDecision)) throw new Error('PR review changed during pagination');
    return data.pullRequest?.reviewThreads;
  };
  const threads = [];
  for await (const nodes of connectionPages(firstPage, nextPage)) threads.push(...nodes);
  return threads;
}
