import { Router } from 'express';

import { renderOperationalPrometheusMetrics } from '../../lib/operations/operational-state.js';

// When this backend process started: the browser compares it after a lost connection to see
// that the backend restarted (frontend lib/app/app-status.js).
const STARTED_AT = new Date().toISOString();

export function createSystemRouter({ operationalState } = {}) {
  const router = Router();
  // Reachable through the /api/ proxy, so the browser can tell when the backend is back.
  router.get('/api/health', (_request, response) => {
    response.set('Cache-Control', 'no-store').json({ ok: true, service: 'odinpmp-backend', startedAt: STARTED_AT });
  });

  const live = (_request, response) => {
    response.json({
      ok: true,
      service: 'odinpmp-backend',
    });
  };
  router.get('/health', live);
  router.get('/health/live', live);
  router.get('/health/ready', async (_request, response) => { const readiness = operationalState ? await operationalState.readiness() : { checks: {}, draining: false, ok: true }; response.status(readiness.ok ? 200 : 503).json({ ...readiness, service: 'odinpmp-backend' }); });
  router.get('/health/slo', (_request, response) => { response.json({ ok: true, service: 'odinpmp-backend', telemetry: operationalState?.snapshot?.() ?? {} }); });
  router.get('/metrics', async (_request, response) => {
    const readiness = operationalState?.readiness ? await operationalState.readiness() : null;
    response.type('text/plain; version=0.0.4; charset=utf-8').send(
      renderOperationalPrometheusMetrics({ readiness, snapshot: operationalState?.snapshot?.() ?? {} }),
    );
  });

  router.get('/api', (_request, response) => {
    response.json({
      ok: true,
      name: 'OdinPMP API',
      status: 'initialized',
    });
  });

  return router;
}
