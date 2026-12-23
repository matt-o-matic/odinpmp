import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { settleForAxe } from './fixtures/axe-settle.js';
import { createChannelsWorld, installChannelsApi } from './fixtures/channels-api.js';
import { createChatWorld, installChatApi } from './fixtures/chat-api.js';
import { authenticateSyntheticUser, installSyntheticApi } from './fixtures/synthetic-api.js';

// Odin Chat's files and navigation: a project whose
// only channel is General is one sidebar row; the channel header is one line with icon buttons; the
// Files tab is one list with folders first; Post in conversation and Choose from files put files
// in a message, and the box warns when guests will not see a file linked from elsewhere.

const at = (minutes) => new Date(Date.UTC(2026, 10, 14, 9, minutes)).toISOString();

async function openChat(page, { setup = () => {} } = {}) {
  await installSyntheticApi(page);
  const channelsWorld = createChannelsWorld();
  channelsWorld.folders.push({ channelId: 'channel-deal', createdAt: at(1), id: 'folder-req', name: '01 Requirements', parentId: null });
  channelsWorld.files.push(
    { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', createdAt: at(2), fileName: 'Scoring matrix.xlsx', fileSize: 86_000, folderId: 'folder-req', id: 'file-matrix', targetId: 'channel-deal', updatedAt: at(20), version: 4 },
    { contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', createdAt: at(3), fileName: 'Kickoff deck.pptx', fileSize: 6_200_000, folderId: null, id: 'file-deck', targetId: 'channel-deal', updatedAt: at(10), version: 1 },
    { contentType: 'application/pdf', createdAt: at(4), fileName: 'Security notes.pdf', fileSize: 1_400_000, folderId: null, id: 'file-notes', targetId: 'channel-general', updatedAt: at(12), version: 1 },
  );
  setup(channelsWorld);
  await installChannelsApi(page, { world: channelsWorld });
  await installChatApi(page, { world: createChatWorld({ channelsWorld }) });
  await authenticateSyntheticUser(page);
  return channelsWorld;
}

async function expectAccessible(page, testInfo, name) {
  for (const dark of [false, true]) {
    await page.evaluate((on) => document.documentElement.classList.toggle('dark', on), dark);
    await settleForAxe(page);
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).include('.chat-channel').analyze();
    await page.screenshot({ fullPage: false, path: testInfo.outputPath(`${name}-${dark ? 'dark' : 'light'}.png`) });
    expect(results.violations.map(({ id, nodes }) => `${id}: ${nodes.map((node) => node.target.join(' ')).join(', ')}`), `${name} ${dark ? 'dark' : 'light'}`).toEqual([]);
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
}

const sidebarOf = (page) => page.getByRole('navigation', { name: 'Conversations' });

test('a project whose only channel is General is one row that opens it, named once in the channel header', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'chromium-mobile', 'The phone opens on the sidebar; the header is checked on desktop.');
  await openChat(page, { setup: (world) => { world.channels.find((channel) => channel.id === 'channel-deal').archivedAt = at(30); } });
  await page.goto('chat');
  const row = sidebarOf(page).getByRole('link', { name: /^Synthetic Delivery Plan/ });
  await expect(row).toBeVisible();
  await expect(sidebarOf(page).getByRole('button', { name: /Synthetic Delivery Plan/ })).toHaveCount(0);
  await row.click();
  await expect(page).toHaveURL(/channel-general/);
  await expect(page.getByRole('heading', { exact: true, level: 3, name: 'General' })).toBeVisible();
  await expect(page.locator('.chat-channel').getByRole('link', { name: 'Synthetic Delivery Plan' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Channel settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Notifications for #General/ })).toBeVisible();
});

test('a project with several channels collapses and still shows its unread count', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'chromium-mobile', 'The phone opens on the sidebar; checked on desktop.');
  await openChat(page);
  await page.goto('chat');
  const group = sidebarOf(page).getByRole('button', { name: /^Synthetic Delivery Plan/ });
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await expect(sidebarOf(page).getByRole('link', { name: /^Deal room/ })).toBeVisible();
  await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(group).toHaveAccessibleName(/Synthetic Delivery Plan ?, 2 unread/);
  await expect(group).toContainText('2');
});

test('the Files tab lists folders with what they hold and files in one list, searches every folder, and posts a file', async ({ page }, testInfo) => {
  const world = await openChat(page);
  await page.goto('chat/channels/project-synthetic/channel-deal?tab=files');
  const tabs = page.getByRole('navigation', { name: 'Deal room sections' });
  await expect(tabs.getByRole('button', { name: /^Files/ })).toContainText('2');
  await expect(page.getByRole('navigation', { name: 'Folder' })).toContainText('Files');
  const folder = page.getByRole('list', { name: 'Folders' }).getByRole('button', { name: /01 Requirements/ });
  await expect(folder).toContainText('1 file');
  const files = page.getByRole('list', { name: 'Files' });
  await expect(files).toContainText('Kickoff deck.pptx');
  await expect(files).not.toContainText('Scoring matrix.xlsx');
  if (testInfo.project.name !== 'chromium-mobile') await expectAccessible(page, testInfo, 'files-tab');

  // A search looks in every folder, and says where each file is.
  await page.getByLabel('Search files in Deal room').fill('matrix');
  await expect(files).toContainText('Scoring matrix.xlsx');
  await expect(files).toContainText('In 01 Requirements');
  await expect(page.getByRole('list', { name: 'Folders' })).toHaveCount(0);
  await page.getByLabel('Search files in Deal room').fill('');

  // The folder opens; its trail leads back.
  await folder.click();
  await expect(page).toHaveURL(/folder=folder-req/);
  await expect(files).toContainText('Scoring matrix.xlsx');
  await page.getByRole('navigation', { name: 'Folder' }).getByRole('button', { name: 'Files' }).click();

  // Post in conversation: the conversation opens with the file in its box.
  await page.getByRole('button', { name: 'Post Kickoff deck.pptx in the conversation' }).click();
  await expect(page).not.toHaveURL(/tab=files/);
  const tray = page.getByRole('list', { name: 'Files to attach' });
  await expect(tray).toContainText('Kickoff deck.pptx');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(tray).toHaveCount(0);
  const sent = world.calls.filter((call) => call.method === 'POST' && call.path === '/channels/channel-deal/posts').at(-1);
  expect(sent.body.fileIds).toEqual(['file-deck']);
});

test('Choose from files links a file from another channel, and the box says guests here will not see it', async ({ page }, testInfo) => {
  const world = await openChat(page, { setup: (channels) => { channels.guests = { 'channel-deal': [{ email: 'gina@client.example', id: 'guest-gina', name: 'Gina Client' }] }; } });
  await page.goto('chat/channels/project-synthetic/channel-deal');
  await page.getByRole('button', { name: 'Attach', exact: true }).click();
  await page.getByRole('button', { name: 'Choose from files' }).click();
  const dialog = page.getByRole('dialog', { name: 'Choose files' });
  await expect(dialog.getByRole('list', { name: 'Files in #Deal room' })).toContainText('Kickoff deck.pptx');
  await dialog.getByLabel('The whole project').check();
  await dialog.getByLabel('Search').fill('security');
  await dialog.getByRole('checkbox').first().check();
  if (testInfo.project.name === 'chromium-desktop') await page.screenshot({ path: testInfo.outputPath('choose-files.png') });
  await dialog.getByRole('button', { name: 'Add file' }).click();
  await expect(dialog).toBeHidden();

  const tray = page.getByRole('list', { name: 'Files to attach' });
  await expect(tray).toContainText('Security notes.pdf');
  await expect(tray).toContainText('#General');
  await expect(page.getByText('Guests in #Deal room won’t see Security notes.pdf.')).toBeVisible();
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(tray).toHaveCount(0);
  const sent = world.calls.filter((call) => call.method === 'POST' && call.path === '/channels/channel-deal/posts').at(-1);
  expect(sent.body.fileIds).toEqual(['file-notes']);
});

test('a file comment links another file from the project', async ({ page }) => {
  const world = await openChat(page);
  await page.goto('chat/channels/project-synthetic/channel-deal?tab=files');
  await page.getByRole('button', { name: 'Show versions, comments and more for Kickoff deck.pptx' }).click();
  await page.getByRole('button', { name: 'Link files' }).click();
  const dialog = page.getByRole('dialog', { name: 'Choose files' });
  await dialog.getByLabel('Search').fill('matrix');
  await dialog.getByRole('checkbox').first().check();
  await dialog.getByRole('button', { name: 'Add file' }).click();
  await expect(page.getByRole('list', { name: 'Files to attach' })).toContainText('Scoring matrix.xlsx');
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect(page.getByRole('list', { name: 'Comments on Kickoff deck.pptx' })).toContainText('Scoring matrix.xlsx');
  const sent = world.calls.filter((call) => call.method === 'POST' && call.path === '/files/file-deck/comments').at(-1);
  expect(sent.body.fileIds).toEqual(['file-matrix']);
});
