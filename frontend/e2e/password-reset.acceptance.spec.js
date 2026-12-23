import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { installAdminScreensApi } from './fixtures/admin-screens-api.js';
import { settleForAxe } from './fixtures/axe-settle.js';
import { authenticateSyntheticUser, installSyntheticApi, syntheticUser } from './fixtures/synthetic-api.js';

// Password resets: "Forgot your password?" on the sign-in page asks for an emailed link, the link
// opens a page to set a new password, and a workspace admin can send a member a reset.

const API = 'http://localhost:3001';

// Checks the page in light and dark mode, and keeps a screenshot of each.
async function expectAccessibleInBothModes(page, testInfo, name) {
  for (const mode of ['light', 'dark']) {
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), mode === 'dark');
    await settleForAxe(page);
    const results = await new AxeBuilder({ page }).include('#main-content').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
    await page.screenshot({ fullPage: true, path: testInfo.outputPath(`${name}-${mode}.png`) });
    expect(results.violations, `${name} (${mode}): ${results.violations.map((violation) => violation.id).join(', ')}`).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
}

test('the sign-in page leads to a reset request that says where the link went', async ({ page }, testInfo) => {
  const api = await installSyntheticApi(page);
  const requests = [];
  await page.route(`${API}/api/auth/password-reset/request`, (route) => {
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true }, status: 202 });
  });
  await page.goto('login');
  await page.getByLabel('Work email').fill('grace@example.com');
  await page.getByRole('link', { name: 'Forgot your password?' }).click();

  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await expect(page.getByLabel('Work email')).toHaveValue('grace@example.com');
  await expectAccessibleInBothModes(page, testInfo, 'forgot-password');
  await page.getByRole('button', { name: 'Email me a reset link' }).click();
  await expect(page.getByRole('status')).toContainText('If grace@example.com has an OdinPMP account, we sent it a link');
  expect(requests).toEqual([{ email: 'grace@example.com' }]);
  await page.getByRole('link', { name: 'Back to sign in' }).click();
  await expect(page.getByLabel('Work email')).toHaveValue('grace@example.com');
  api.assertNoUnexpectedRequests();
});

test('the emailed link sets a new password after both entries match', async ({ page }, testInfo) => {
  const api = await installSyntheticApi(page);
  const checks = [];
  const completions = [];
  await page.route(`${API}/api/auth/password-reset/check`, (route) => {
    checks.push(route.request().postDataJSON());
    return route.fulfill({ json: { email: 'grace@example.com', ok: true } });
  });
  await page.route(`${API}/api/auth/password-reset/complete`, (route) => {
    completions.push(route.request().postDataJSON());
    return route.fulfill({ json: { email: 'grace@example.com', ok: true } });
  });
  await page.goto('reset-password#emailed-token-0123456789abcdef');

  await expect(page.getByText('For grace@example.com.')).toBeVisible();
  expect(checks).toEqual([{ token: 'emailed-token-0123456789abcdef' }]);
  await page.getByLabel('New password', { exact: true }).fill('NewSecret456!');
  await page.getByLabel('Type it again').fill('NewSecret457!');
  await expect(page.getByText('The two passwords don’t match.')).toBeVisible();
  await expectAccessibleInBothModes(page, testInfo, 'reset-password');
  await page.getByRole('button', { name: 'Set new password' }).click();
  expect(completions).toEqual([]);

  await page.getByLabel('Type it again').fill('NewSecret456!');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page.getByRole('status')).toContainText('Your password is changed');
  expect(completions).toEqual([{ password: 'NewSecret456!', token: 'emailed-token-0123456789abcdef' }]);
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page.getByLabel('Work email')).toHaveValue('grace@example.com');
  api.assertNoUnexpectedRequests();
});

test('a used or expired link offers a new one', async ({ page }) => {
  const api = await installSyntheticApi(page);
  await page.route(`${API}/api/auth/password-reset/check`, (route) => route.fulfill({
    json: { error: 'This link has expired or was already used. Ask for a new one from the sign-in page.', ok: false },
    status: 410,
  }));
  await page.goto('reset-password#used-token-0123456789abcdef');
  await expect(page.getByRole('alert')).toContainText('This link has expired or was already used.');
  await page.getByRole('link', { name: 'Get a new link' }).click();
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  api.assertNoUnexpectedRequests();
});

test('a workspace admin sends a member a password reset from the users list', async ({ page }) => {
  await installSyntheticApi(page, { admin: true });
  await installAdminScreensApi(page);
  const sent = [];
  await page.route(`${API}/api/tenants/existing-users`, (route) => route.fulfill({
    json: {
      ok: true,
      users: [
        { authMethod: 'basic', email: syntheticUser.email, id: syntheticUser.id, name: syntheticUser.name, role: 'admin', twoFA: false },
        { authMethod: 'basic', email: 'casey@example.com', id: 'user-casey', name: 'Casey Member', role: 'user', twoFA: false },
        { authMethod: 'google', email: 'gil@example.com', id: 'user-gil', name: 'Gil Google', role: 'user', twoFA: false },
      ],
    },
  }));
  await page.route(`${API}/api/tenants/invites`, (route) => route.fulfill({ json: { invites: [], ok: true } }));
  await page.route(`${API}/api/tenants/password-resets`, (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ json: { email: 'casey@example.com', expiresAt: '2026-12-02T12:00:00.000Z', name: 'Casey Member', ok: true, userId: 'user-casey' }, status: 202 });
  });
  await authenticateSyntheticUser(page);
  await page.goto('admin?section=user-management');

  const casey = page.getByRole('row').filter({ hasText: 'casey@example.com' });
  const gil = page.getByRole('row').filter({ hasText: 'gil@example.com' });
  await expect(casey).toBeVisible();
  await expect(gil.getByRole('button', { name: 'Send password reset' })).toHaveCount(0);
  await casey.getByRole('button', { name: 'Send password reset' }).click();
  await expect(page.getByText('Password reset email sent to casey@example.com. The link works for 24 hours.')).toBeVisible();
  expect(sent).toEqual([{ userId: 'user-casey' }]);
});
