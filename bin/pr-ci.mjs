const FAILURES = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);

// Keep check-run counts separate from the combined commit status, which is one
// result for all status contexts rather than a count of failed checks.
export function summarizeCi(runs, commitStatus = 'none', complete = Array.isArray(runs)) {
  const c = { total: runs?.length || 0, success: 0, failure: 0, pending: 0, skipped: 0 };
  let unknown = !complete;
  for (const r of runs || []) {
    const k = r.conclusion;
    if (FAILURES.has(k)) c.failure++;
    else if (r.status !== 'completed') c.pending++;
    else if (k === 'success') c.success++;
    else if (k === 'skipped' || k === 'neutral') c.skipped++;
    else unknown = true; // Stale, missing, or unrecognized completed result.
  }
  let checkRuns = 'none';
  if (c.failure) checkRuns = 'failure';
  else if (c.pending) checkRuns = 'pending';
  else if (unknown) checkRuns = 'unknown';
  else if (c.success) checkRuns = 'success';
  if (!['failure', 'pending', 'success', 'none'].includes(commitStatus)) commitStatus = 'unknown';
  const conclusion = ['failure', 'pending', 'unknown', 'success', 'none']
    .find((state) => state === checkRuns || state === commitStatus);
  return { ...c, checkRuns, commitStatus, conclusion };
}

export function ciBlocker(checks, { blockUnknown = true } = {}) {
  if (!checks) return null;
  if (Number(checks.failure) > 0 || checks.conclusion === 'failure') {
    const text = Number(checks.failure) > 0 ? `CI failing (${checks.failure})` : 'CI failing (commit status)';
    return { state: 'failure', text };
  }
  if (blockUnknown && checks.conclusion === 'unknown') return { state: 'unknown', text: 'CI checks unknown' };
  if (Number(checks.pending) > 0 || checks.conclusion === 'pending') return { state: 'pending', text: 'CI still running' };
  return null;
}
