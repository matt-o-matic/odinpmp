import { expect, test } from '@playwright/test';

import { createChannelsWorld, installChannelsApi } from './fixtures/channels-api.js';
import { createChatWorld, installChatApi } from './fixtures/chat-api.js';
import { installEngagementsApi } from './fixtures/engagements-api.js';
import { installNotificationsApi, sampleNotification } from './fixtures/notifications-api.js';
import { authenticateSyntheticUser, installSyntheticApi } from './fixtures/synthetic-api.js';

test.describe.configure({ timeout: 60_000 });

async function signIn(page) {
  await installSyntheticApi(page);
  const channelsWorld = createChannelsWorld();
  await installChannelsApi(page, { world: channelsWorld });
  const world = createChatWorld({ channelsWorld });
  await installChatApi(page, { world });
  const bell = await installNotificationsApi(page, { notifications: [
    sampleNotification({ id: 'n-channel', channelId: 'channel-deal', title: 'Pat mentioned you in #Deal room',
      path: '/chat/channels/project-synthetic/channel-deal?post=post-deal-1' }),
    sampleNotification({ id: 'n-direct', channelId: null, conversationId: 'dm-pat', projectId: null,
      title: 'Pat sent you a direct message', kind: 'direct_message', path: '/chat/dm/dm-pat?post=dm-post-1' }),
  ] });
  await authenticateSyntheticUser(page);
  return { bell, world };
}

async function openAlert(page, name) {
  await page.locator('.notification-bell__button').click();
  await page.locator('.notification-bell__menu').getByRole('button', { name }).click();
}

test('the Odin bell opens the project channel and highlights the exact post', async ({ page }, info) => {
  const { bell } = await signIn(page);
  await openAlert(page, /Pat mentioned/);
  await expect(page).toHaveURL(/\/app\/projects\/project-synthetic\/channels\?/);
  await expect(page.locator('nav.navbar')).toBeVisible();
  await expect(page.locator('.channel-post--focused > #channel-post-post-deal-1')).toBeInViewport();
  expect(bell.state.reads).toContainEqual({ ids: ['n-channel'] });
  await page.screenshot({ path: info.outputPath('odin-channel.png') });
});

test('an engagement file alert opens its comments in the engagement Channels tab', async ({ page }) => {
  await installSyntheticApi(page);
  await installEngagementsApi(page);
  const world = createChannelsWorld({ projectId: 'eng-northwind' });
  world.files.push({ contentType: 'text/plain', createdAt: '2026-11-14T09:00:00.000Z', fileName: 'scope.txt',
    fileSize: 48, folderId: null, id: 'file-scope', targetId: 'channel-deal', updatedAt: '2026-11-14T10:00:00.000Z', version: 1 });
  await installChannelsApi(page, { world });
  await installNotificationsApi(page, { notifications: [
    sampleNotification({ channelId: 'channel-deal', projectId: world.projectId, title: 'Pat commented on scope.txt',
      path: '/chat/channels/eng-northwind/channel-deal?file=file-scope&tab=files' }),
  ] });
  await authenticateSyntheticUser(page);
  await openAlert(page, /Pat commented/);
  await expect(page).toHaveURL(/\/app\/engagements\/eng-northwind\/channels\?/);
  await expect(page.getByRole('textbox', { name: 'Comment on scope.txt' })).toBeVisible();
});

test('the Odin bell opens a direct post with the regular top bar and a working composer', async ({ page }, info) => {
  const { bell } = await signIn(page);
  await openAlert(page, /Pat sent you/);
  await expect(page).toHaveURL(/\/app\/messages\/dm-pat\?post=dm-post-1$/);
  await expect(page.locator('nav.navbar')).toBeVisible();
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', /\/manifest\.webmanifest$/);
  await expect(page.locator('.channel-post--focused > #channel-post-dm-post-1')).toBeInViewport();
  expect(bell.state.reads).toContainEqual({ ids: ['n-direct'] });
  const composer = page.getByRole('textbox', { name: 'Message Pat Seller' });
  await expect(composer).toBeInViewport();
  await composer.click();
  await page.keyboard.type('Yes, I can review it this afternoon.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.locator('.channel-post').filter({ hasText: 'this afternoon' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('odin-direct.png') });
  if (info.project.name === 'chromium-mobile') {
    await page.getByRole('link', { name: 'Back', exact: true }).click();
    await expect(page).toHaveURL(/\/app\/messages$/);
    await expect(page.getByRole('link', { name: /Pat Seller/ })).toBeVisible();
  }
  // The same conversation in Chat has the reply and no unread badge.
  await page.goto('/app/chat');
  await page.getByRole('navigation', { name: 'Conversations' }).getByRole('link', { name: 'Pat Seller', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/chat\/dm\/dm-pat$/);
  await expect(page.locator('.channel-post').filter({ hasText: 'this afternoon' })).toBeVisible();
});

test('an unavailable direct message leaves the member in Odin with a way back to their conversations', async ({ page }) => {
  const { world } = await signIn(page);
  world.conversations[0].members = ['user-pat', 'user-quinn'];
  await openAlert(page, /Pat sent you/);
  await expect(page.getByText(/This conversation is not here/)).toBeVisible();
  await expect(page.locator('.channel-post')).toHaveCount(0);
  await page.getByRole('link', { name: 'Direct messages', exact: true }).click();
  await expect(page.getByText('Start a new message to someone in your workspace.')).toBeVisible();
});

test('start a group conversation from the Odin top bar and reopen it from Direct messages', async ({ page }, info) => {
  const { world } = await signIn(page);
  const shortcut = page.getByRole('link', { name: 'Direct messages', exact: true });
  await shortcut.click();
  await expect(page).toHaveURL(/\/app\/messages$/);
  await expect(page.getByRole('link', { name: /Pat Seller/ })).toBeVisible();
  await page.getByRole('button', { name: 'New message', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New message' });
  await dialog.getByRole('button', { name: /Pat Seller/ }).click();
  await dialog.getByRole('button', { name: /Quinn Analyst/ }).click();
  await dialog.getByRole('button', { name: 'Open conversation' }).click();
  await expect(page).toHaveURL(/\/app\/messages\/dm-\d+$/);
  await expect(page.getByRole('heading', { name: 'Pat Seller, Quinn Analyst', exact: true })).toBeVisible();
  expect(world.calls.find((call) => call.path === '/conversations' && call.method === 'POST').body.memberIds).toEqual(['user-pat', 'user-quinn']);
  await shortcut.click();
  const search = page.getByRole('searchbox', { name: 'Find a conversation' });
  await search.fill('quinn');
  await expect(page.getByRole('link', { name: /Pat Seller/ })).toHaveCount(1);
  await search.clear();
  await expect(page.getByRole('link', { name: /Pat Seller/ })).toHaveCount(2);
  await page.screenshot({ path: info.outputPath('odin-inbox.png') });
  await page.getByRole('link', { name: /Pat Seller, Quinn Analyst/ }).click();
  await expect(page.getByRole('textbox', { name: /Message Pat Seller, Quinn Analyst/ })).toBeInViewport();
});

test('Odin Chat keeps channel and direct notifications in Chat', async ({ page }) => {
  await signIn(page);
  await page.goto('/app/chat');
  await openAlert(page, /Pat mentioned/);
  await expect(page).toHaveURL(/\/app\/chat\/channels\/project-synthetic\/channel-deal\?post=post-deal-1$/);
  await expect(page.locator('.channel-post--focused > #channel-post-post-deal-1')).toBeInViewport();
  await openAlert(page, /Pat sent you/);
  await expect(page).toHaveURL(/\/app\/chat\/dm\/dm-pat\?post=dm-post-1$/);
  await expect(page.locator('.channel-post--focused > #channel-post-dm-post-1')).toBeInViewport();
  await expect(page.locator('nav.navbar')).toHaveCount(0);
});
