import { reactive } from 'vue';

// Two things every open tab should know, whatever screen it shows:
// - The backend went away (a restart or a deploy): when a live stream drops, the tab asks
//   /api/health every few seconds instead of waiting out the streams' backoff, says so while the
//   backend is down, and when it answers, every live stream reconnects at once and screens fetch
//   what they missed (live-updates.js serverIsBack).
// - A newer frontend is live: each build writes /app/version.json, and a tab running an older
//   build shows a banner with Refresh. It checks when the backend comes back, when the tab is
//   shown again, and every few minutes.

export const appStatus = reactive({
  // The backend did not answer after a stream dropped.
  offline: false,
  // When it answered again after being offline (for a short "Reconnected" note).
  reconnectedAt: null,
  // A newer build is live: its id.
  newerBuild: null,
  // The person chose Later for this build.
  dismissedBuild: null,
});

/**
 * Watches the backend after a stream drops. `checkHealth()` resolves with { startedAt } when the
 * backend answers and rejects when it does not. `suspect()` starts a check unless one is running.
 * `onBack({ restarted })` runs once the backend answers after being down, or answers with a new
 * startedAt (it restarted between two streams).
 */
export function createConnectionMonitor({ checkHealth, delaysMs = [1000, 2000, 3000, 5000], onBack, onDown, timers = { clear: (id) => clearTimeout(id), set: (callback, delay) => setTimeout(callback, delay) } }) {
  let checking = false;
  let down = false;
  let attempts = 0;
  let timer = null;
  let startedAt = null;
  let stopped = false;

  async function check() {
    if (stopped) return;
    checking = true;
    try {
      const health = await checkHealth();
      const restarted = Boolean(startedAt && health?.startedAt && health.startedAt !== startedAt);
      startedAt = health?.startedAt ?? startedAt;
      checking = false;
      attempts = 0;
      if (down || restarted) {
        down = false;
        onBack({ restarted });
      }
    } catch {
      if (stopped) return;
      if (!down) {
        down = true;
        onDown();
      }
      const delay = delaysMs[Math.min(attempts, delaysMs.length - 1)];
      attempts += 1;
      timer = timers.set(() => { timer = null; void check(); }, delay);
    }
  }

  return {
    get down() { return down; },
    // Records which backend process is running now, so a later check can tell it restarted.
    async prime() {
      try { startedAt = (await checkHealth())?.startedAt ?? startedAt; } catch { /* checked again when a stream drops */ }
    },
    suspect() {
      if (stopped || checking || timer) return;
      void check();
    },
    stop() {
      stopped = true;
      timers.clear(timer);
    },
  };
}

/**
 * Compares this tab's build with the live one. `fetchLatest()` resolves with the live build id.
 * `check()` runs at most once per `minGapMs` unless forced; `onNewer(build)` gets a newer id.
 */
export function createVersionWatch({ current, fetchLatest, minGapMs = 60_000, now = () => Date.now(), onNewer }) {
  let last = 0;
  return {
    async check({ force = false } = {}) {
      if (!current || current === 'dev') return null;
      if (!force && now() - last < minGapMs) return null;
      last = now();
      try {
        const latest = await fetchLatest();
        if (latest && latest !== current) onNewer(latest);
        return latest;
      } catch {
        return null;
      }
    },
  };
}

/** Whether to show the update banner now. */
export function showsUpdateBanner(status) {
  return Boolean(status.newerBuild) && status.dismissedBuild !== status.newerBuild;
}
