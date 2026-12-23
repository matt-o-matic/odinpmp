import { buildOperationLogContext, logBackendError } from '../../../lib/logging/backend-logger.js';

// The refresh endpoints start a forced run and answer at once. A run that settles within
// `waitMs` (too little input, no AI provider, or a quick model call) is reported as is.
// Otherwise the reply says the run is queued, and the stored run reaches the page through
// the summary live event.

export const SUMMARY_REFRESH_REPLY_WAIT_MS = 1500;
export const SUMMARY_REFRESH_QUEUED = Object.freeze({ status: 'queued' });

export async function startSummaryRefresh(engine, job, { waitMs = SUMMARY_REFRESH_REPLY_WAIT_MS } = {}) {
  const run = Promise.resolve(engine.refreshNow(job));
  run.catch((error) => {
    logBackendError({
      context: buildOperationLogContext('requirements.summary.refresh', { projectId: job.projectId, scopeId: job.scopeId, scopeType: job.scopeType, tenantId: job.tenantId }),
      error,
      level: 'warn',
      message: 'Odin summary refresh crashed.',
    });
  });
  let timer = null;
  const waited = new Promise((resolve) => {
    timer = setTimeout(() => resolve(SUMMARY_REFRESH_QUEUED), Math.max(0, waitMs));
    timer.unref?.();
  });
  try {
    return await Promise.race([run, waited]);
  } finally {
    clearTimeout(timer);
  }
}
