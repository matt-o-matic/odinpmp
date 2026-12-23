import { expect, test } from '@playwright/test';

import { authenticateSyntheticUser, installSyntheticApi } from './fixtures/synthetic-api.js';

// The connection watch (src/lib/app/app-status.js): when a live stream drops and the backend does
// not answer, the top of the page says Odin is reconnecting; when it answers, it says so briefly
// and the streams reconnect at once.

test('a dropped connection shows Reconnecting until the backend answers, then Reconnected', async ({ page }) => {
  await installSyntheticApi(page);
  let failures = 2;
  let healthChecks = 0;
  await page.route('http://localhost:3001/api/health', (route) => {
    healthChecks += 1;
    if (failures > 0) {
      failures -= 1;
      return route.fulfill({ body: 'Service Unavailable', status: 503 });
    }
    return route.fulfill({ json: { ok: true, startedAt: '2026-12-02T16:00:00.000Z' } });
  });
  // The workspace stream answers with nothing and closes, as during a restart.
  await page.route('http://localhost:3001/api/workspace/events*', (route) => route.fulfill({ body: '', contentType: 'text/event-stream', status: 200 }));
  await authenticateSyntheticUser(page);
  await page.goto('projects');

  await expect(page.getByRole('status').filter({ hasText: 'Reconnecting' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Reconnected' })).toBeVisible({ timeout: 15_000 });
  expect(healthChecks).toBeGreaterThanOrEqual(3);
  await expect(page.getByRole('status').filter({ hasText: 'Reconnected' })).toBeHidden({ timeout: 10_000 });
});
