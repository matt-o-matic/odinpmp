import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

import { settleForAxe } from './fixtures/axe-settle.js';
import { createChannelsWorld, installChannelsApi } from './fixtures/channels-api.js';
import { createChatWorld, installChatApi } from './fixtures/chat-api.js';
import { authenticateSyntheticUser, installSyntheticApi } from './fixtures/synthetic-api.js';

// Odin Chat's sidebar on a wide screen: a long name ends in an ellipsis inside the sidebar, with
// no sideways scroll, and hovering it shows the whole name; a name that fits gets no hover text.
// The person drags the sidebar's edge or uses the arrow keys on it, and the width stays after a
// reload. A double-click puts the default width back.

const LONG = 'Northwind HR system to emergency alerts integration and rollout';
const at = (minutes) => new Date(Date.UTC(2026, 10, 14, 9, minutes)).toISOString();

async function openChat(page) {
  await installSyntheticApi(page);
  const channelsWorld = createChannelsWorld();
  channelsWorld.channels.push({ archivedAt: null, createdAt: at(2), description: '', id: 'channel-long', isGeneral: false, name: LONG });
  await installChannelsApi(page, { world: channelsWorld });
  await installChatApi(page, { world: createChatWorld({ channelsWorld }) });
  await authenticateSyntheticUser(page);
  await page.goto('chat');
}

const sidebarWidth = (page) => page.locator('.chat-layout__sidebar').evaluate((el) => el.getBoundingClientRect().width);

test('long sidebar names end in an ellipsis with the whole name on hover, and the sidebar resizes and keeps its width', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'chromium-mobile', 'On a phone the sidebar is the whole screen and does not resize.');
  await openChat(page);
  const sidebar = page.locator('.chat-layout__sidebar');
  const long = page.getByRole('navigation', { name: 'Conversations' }).getByRole('link', { name: LONG });
  await expect(long).toBeVisible();

  // Cut off inside the sidebar, never scrolled sideways.
  const name = long.locator('.chat-sidebar__name');
  expect(await name.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
  expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await sidebar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await long.evaluate((el, aside) => el.getBoundingClientRect().right <= aside.getBoundingClientRect().right + 0.5, await sidebar.elementHandle())).toBe(true);

  await long.hover();
  await expect(long).toHaveAttribute('title', LONG);
  const general = page.getByRole('navigation', { name: 'Conversations' }).getByRole('link', { name: /^General/ });
  await general.hover();
  await expect(general).not.toHaveAttribute('title', /.+/);
  await page.screenshot({ path: testInfo.outputPath('chat-sidebar-cut-off.png') });

  // Drag the edge wider.
  const handle = page.getByRole('separator', { name: 'Resize the sidebar' });
  await expect(handle).toHaveAttribute('aria-valuenow', '256');
  const start = await sidebarWidth(page);
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 240, box.y + 200, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => sidebarWidth(page)).toBeGreaterThan(start + 200);
  await expect(handle).toHaveAttribute('aria-valuenow', '496');
  await page.screenshot({ path: testInfo.outputPath('chat-sidebar-wide.png') });

  // The keys move it too, and the width stays after a reload.
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '480');
  await page.reload();
  await expect(page.getByRole('separator', { name: 'Resize the sidebar' })).toHaveAttribute('aria-valuenow', '480');
  expect(Math.round(await sidebarWidth(page))).toBe(480);

  // A double-click puts the default back.
  await page.getByRole('separator', { name: 'Resize the sidebar' }).dblclick();
  await expect(page.getByRole('separator', { name: 'Resize the sidebar' })).toHaveAttribute('aria-valuenow', '256');

  await settleForAxe(page);
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).include('.chat-layout__body').analyze();
  expect(results.violations.filter(({ impact }) => ['critical', 'serious'].includes(impact)).map(({ id }) => id)).toEqual([]);
});
