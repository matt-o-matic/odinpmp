import { apiClient } from '../auth/index.js';
import { serverIsBack, watchStreamTrouble } from '../live/live-updates.js';
import { appStatus, createConnectionMonitor, createVersionWatch } from './app-status.js';

const VERSION_CHECK_MS = 5 * 60_000;

/**
 * Starts the tab's connection watch and version check (app-status.js). The build id is baked in
 * by vite.config.js; a development server has none, so it never offers a refresh.
 */
export function startAppStatus({ base = import.meta.env.BASE_URL, build = typeof __ODIN_BUILD__ === 'undefined' ? 'dev' : __ODIN_BUILD__, doc = document, win = window } = {}) {
  const apiBase = String(apiClient.baseUrl ?? '').replace(/\/$/, '');
  const versions = createVersionWatch({
    current: build,
    async fetchLatest() {
      const response = await fetch(`${base}version.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`version.json answered ${response.status}`);
      return (await response.json())?.build ?? null;
    },
    onNewer(latest) {
      appStatus.newerBuild = latest;
    },
  });
  const monitor = createConnectionMonitor({
    async checkHealth() {
      const response = await fetch(`${apiBase}/api/health`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`health answered ${response.status}`);
      return response.json();
    },
    onBack() {
      appStatus.offline = false;
      appStatus.reconnectedAt = Date.now();
      serverIsBack();
      void versions.check({ force: true });
    },
    onDown() {
      appStatus.offline = true;
      appStatus.reconnectedAt = null;
    },
  });
  watchStreamTrouble(() => monitor.suspect());
  win.addEventListener('online', () => monitor.suspect());
  doc.addEventListener('visibilitychange', () => {
    if (!doc.hidden) void versions.check();
  });
  win.setInterval(() => void versions.check(), VERSION_CHECK_MS);
  return { monitor, versions };
}
