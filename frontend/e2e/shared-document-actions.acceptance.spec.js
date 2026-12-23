import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

import { createChannelsWorld, installChannelsApi } from './fixtures/channels-api.js';
import { createChatWorld, installChatApi } from './fixtures/chat-api.js';
import { createReviewWorld, installPortalApi, PORTAL_TOKENS } from './fixtures/requirements-portal-api.js';
import { authenticateSyntheticUser, installSyntheticApi } from './fixtures/synthetic-api.js';

test.describe.configure({ timeout: 60_000 });
const examples = [['Brief.docx', 'Word'], ['Budget.xlsx', 'Excel'], ['Launch.pptx', 'PowerPoint']];

async function sharedFiles(page, baseURL) {
  const channels = createChannelsWorld();
  const chat = createChatWorld({ channelsWorld: channels });
  const path = 'chat/channels/project-synthetic/channel-general';
  const href = new URL(path + '?tab=files&file=office-0', baseURL).href;
  const when = '2026-11-14T10:00:00.000Z';
  const requests = [];
  const files = examples.map(([fileName], i) => ({
    contentType: 'application/octet-stream', createdAt: when, fileName, fileSize: [36959, 5683, 29556][i], folderId: null, id: 'office-' + i,
    projectId: channels.projectId, targetId: 'channel-general', updatedAt: when, version: 1,
  }));
  channels.files.push(...files);
  channels.posts.push({ authorId: 'user-pat', body: 'Review ' + href + ' and [our budget](' + href.replace('office-0', 'office-1') + ').',
    targetId: 'channel-general', createdAt: when, fileIds: files.map((file) => file.id), parentId: null, id: 'post-shared' });
  await installSyntheticApi(page);
  await installChannelsApi(page, { world: channels });
  await installChatApi(page, { world: chat });
  await page.route('**/files/*/download-url?*', (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('disposition') !== 'office') return route.fallback();
    const file = files.find((entry) => url.pathname.endsWith('/' + entry.id + '/download-url'));
    return route.fulfill({ json: { ...file, url: '/api/file-transfers/files/test-signature/Document.' + file.fileName.split('.').at(-1) } });
  });
  await page.route('**/api/chat/link-titles', (route) => {
    const matches = route.request().postDataJSON().urls.map((value) => files.find((file) => file.id === new URL(value).searchParams.get('file')));
    return route.fulfill({ json: { files: matches, titles: matches.map((file) => file?.fileName) } });
  });
  await page.route('**/api/file-transfers/files/channel-download-office-*', async (route) => {
    const file = files[Number(route.request().url().at(-1))];
    const body = await readFile(new URL('./fixtures/office/' + file.fileName, import.meta.url));
    requests.push(file.id);
    return route.fulfill({ body, contentType: file.contentType, headers: {
      'Access-Control-Allow-Origin': '*', 'Content-Disposition': 'attachment; filename="' + file.fileName + '"',
    } });
  });
  // Stop the browser exactly where it would hand the URI to the OS.
  await page.addInitScript(() => {
    document.addEventListener('click', (event) => {
      const link = event.target.closest('a');
      if (!link?.protocol.startsWith('ms-')) return;
      event.preventDefault();
      window.officeHandoff = link.href;
    }, true);
  });
  await authenticateSyntheticUser(page);
  await page.goto(path);
  return { chat, files, href, requests };
}

for (const [i, [name, app]] of examples.entries()) {
  test('preview a shared ' + app + ' document and open the original in Office', async ({ page, baseURL }, info) => {
    await sharedFiles(page, baseURL);
    const signed = page.waitForRequest((request) => new URL(request.url()).pathname.endsWith('/office-' + i + '/download-url'));
    await page.getByRole('button', { name: 'Open ' + name, exact: true }).click();
    expect(new URL((await signed).url()).searchParams.get('disposition')).toBe('inline');
    const dialog = page.getByRole('dialog', { name });
    const viewer = dialog.locator('.office-preview');
    await expect(viewer.locator('canvas').first()).toBeVisible({ timeout: 20_000 });
    await expect(viewer.locator('.office-preview__status')).toHaveCount(0, { timeout: 20_000 });
    if (i === 1) {
      await expect(viewer.getByText('Launch budget', { exact: true })).toBeVisible();
      await dialog.evaluate((element) => {
        element.addEventListener('submit', () => { element.dataset.submitted = 'true'; });
      });
      await viewer.getByText('Staffing', { exact: true }).click();
      await expect(dialog).not.toHaveAttribute('data-submitted', 'true');
    } else {
      await expect(viewer).toContainText('1 of 2');
      await viewer.getByRole('button', { name: /^Next/ }).click();
      await expect(viewer).toContainText('2 of 2');
      await viewer.getByRole('button', { name: /^Previous/ }).click();
      await expect(viewer).toContainText('1 of 2');
    }
    await page.screenshot({ path: info.outputPath(app + '.png'), scale: 'css' });
    await dialog.getByRole('button', { name: 'Open in ' + app }).click();
    await expect.poll(() => page.evaluate(() => window.officeHandoff)).toBe(
      'ms-' + app.toLowerCase() + ':ofv|u|http://localhost:3001/api/file-transfers/files/test-signature/Document.' + name.split('.').at(-1));
  });
}

test('hover or tap the file shortcuts without changing what the original link does', async ({ page, baseURL }, info) => {
  const { href, requests } = await sharedFiles(page, baseURL);
  const link = page.getByRole('link', { name: 'Brief.docx', exact: true });
  await expect(link).toHaveAttribute('href', href);
  await expect(page.getByRole('link', { name: 'our budget' })).toHaveAttribute('href', href.replace('office-0', 'office-1'));
  if (info.project.name === 'chromium-mobile') await page.getByRole('button', { name: 'Actions for Brief.docx', exact: true }).click();
  else await link.hover();
  const group = page.getByRole('group', { name: 'Actions for Brief.docx' });
  await expect(group.getByText('Open in Word')).toBeVisible();
  expect(requests).toEqual([]);
  await page.screenshot({ path: info.outputPath('shortcuts.png'), scale: 'css' });
  // WebKit requests the signed attachment but does not emit download for a cross-origin route fixture.
  const download = info.project.name === 'webkit' ? null : page.waitForEvent('download');
  await group.getByRole('button', { name: 'Download' }).click();
  if (download) expect((await download).suggestedFilename()).toBe('Brief.docx');
  await expect.poll(() => requests).toContain('office-0');
  await link.focus();
  await page.keyboard.press('Tab');
  await expect(group.getByRole('button', { name: 'Preview' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Brief.docx' }).locator('canvas')).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Brief.docx' })).toHaveCount(0);
  await expect(link).toHaveAttribute('href', href);
  const card = page.getByRole('button', { name: 'Open Budget.xlsx', exact: true });
  await card.focus();
  await expect(page.getByRole('group', { name: 'Actions for Budget.xlsx' })).toBeVisible();
});

test('a file in the channel library offers its own actions', async ({ page, baseURL }) => {
  const { href } = await sharedFiles(page, baseURL);
  test.skip(!await page.evaluate(() => matchMedia('(any-hover: hover)').matches), 'Touch devices use the row buttons');
  await page.goto(href);
  await page.getByText('Brief.docx', { exact: true }).first().hover();
  await expect(page.getByRole('group', { name: 'Actions for Brief.docx' }).getByText('Open in Word')).toBeVisible();
});

test('a direct attachment and a pasted project link in one DM use their own file APIs', async ({ page, baseURL }) => {
  const { chat, files, href } = await sharedFiles(page, baseURL);
  chat.posts[0].body = href;
  chat.posts[0].attachments = [files[2]];
  await page.route('**/conversations/dm-pat/files/office-2/download-url*', (route) =>
    route.fulfill({ json: { ...files[2], url: '/api/file-transfers/files/channel-download-office-2' } }));
  await page.goto('messages/dm-pat');
  await page.getByRole('button', { name: 'Open Launch.pptx', exact: true }).click();
  await expect(page.getByRole('dialog').getByText('Slide 1 of 2')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('link', { name: 'Brief.docx' }).focus();
  await page.getByRole('group', { name: 'Actions for Brief.docx' }).getByText('Preview').click();
  await expect(page.getByRole('dialog').getByText('Page 1 of 2')).toBeVisible({ timeout: 20_000 });
});

test('a reader can check a pending conversion without closing the toolbar preview', async ({ page, baseURL }) => {
  await sharedFiles(page, baseURL);
  let prepared = false;
  await page.route('**/files/office-0/download-url*', (route) => route.fulfill({ json: { fileSize: 40 * 1024 * 1024, version: 1 } }));
  await page.route('**/files/office-0/preview-url*', (route) =>
    route.fulfill({ json: prepared ? { kind: 'pdf', version: 1, url: '/api/file-transfers/files/converted' } : { kind: 'preparing', version: 1 } }));
  await page.route('**/api/file-transfers/files/converted', (route) => route.fulfill({ body: '%PDF-1.4', contentType: 'application/pdf' }));
  await page.getByRole('link', { name: 'Brief.docx' }).focus();
  await page.getByRole('group', { name: 'Actions for Brief.docx' }).getByText('Preview').click();
  const dialog = page.getByRole('dialog', { name: 'Brief.docx' });
  await expect(dialog.getByText('Preparing preview')).toBeVisible();
  prepared = true;
  await dialog.getByRole('button', { name: 'Check again' }).click();
  await expect(dialog.locator('object[type="application/pdf"]')).toBeAttached();
});

test('the portal refuses a download if the document changed during preview', async ({ page }) => {
  const token = PORTAL_TOKENS.jamie;
  await installSyntheticApi(page);
  await installPortalApi(page, createReviewWorld(), { actor: 'jamie', token });
  const file = { fileName: 'Brief.docx', id: 'brief', version: 1 };
  await page.route(`**/api/public/requirements/${token}/documents`, (route) =>
    route.fulfill({ json: { documents: [file], requests: [] } }));
  await page.route(`**/api/public/requirements/${token}/documents/brief/download-url`, (route) =>
    route.fulfill({ json: { ...file, url: '/api/file-transfers/files/preview-brief' } }));
  await page.route('**/api/file-transfers/files/preview-brief', async (route) =>
    route.fulfill({ body: await readFile(new URL('./fixtures/office/Brief.docx', import.meta.url)), headers: { 'Access-Control-Allow-Origin': '*' } }));
  await page.goto(`requirements/${token}/documents`);
  await page.getByRole('button', { name: 'Preview Brief.docx' }).click();
  const dialog = page.getByRole('dialog', { name: 'Brief.docx' });
  await expect(dialog.getByText('Page 1 of 2')).toBeVisible({ timeout: 20_000 });
  file.version = 2;
  await dialog.getByRole('button', { name: 'Download' }).click();
  await expect(dialog.getByRole('alert')).toContainText('This file changed');
});

test('portal file actions keep the portal credential inside Odin', async ({ page, baseURL }) => {
  const token = PORTAL_TOKENS.jamie;
  await installSyntheticApi(page);
  await installPortalApi(page, createReviewWorld(), { actor: 'jamie', token });
  await page.route(`**/api/public/requirements/${token}/link-titles`, (route) => route.fulfill({
    json: { files: [{ id: 'brief', version: 1 }], titles: ['Brief.docx'] },
  }));
  await page.route(`**/api/public/requirements/${token}/documents/brief/download-url?disposition=office`, (route) =>
    route.fulfill({ json: { fileName: 'Brief.docx', version: 1, url: '/api/file-transfers/files/test-signature/Document.docx' } }));
  await page.route(`**/api/public/requirements/${token}/documents/brief/download-url`, (route) =>
    route.fulfill({ json: { fileName: 'Changed.docx', version: 2, url: '/api/file-transfers/files/version-two' } }));
  await page.route(`**/api/public/requirements/${token}/documents/brief/preview-url`, (route) =>
    route.fulfill({ json: { fileName: 'Changed.docx', version: 2, kind: 'pdf', url: '/api/file-transfers/files/version-two' } }));
  await page.goto(`requirements/${token}/questions/topic-price-calc`);
  await page.getByRole('textbox', { name: 'Add to the discussion' }).click();
  await page.keyboard.insertText(new URL('projects/example/files?file=brief', baseURL).href);
  await page.getByRole('button', { name: 'Post comment' }).click();
  await page.evaluate(() => document.addEventListener('click', (event) => {
    if (event.target.protocol !== 'ms-word:') return;
    event.preventDefault();
    window.officeHandoff = event.target.href;
  }, true));
  await page.getByRole('link', { name: 'Brief.docx' }).focus();
  await page.getByRole('button', { name: 'Open in Word' }).click();
  await expect.poll(() => page.evaluate(() => window.officeHandoff)).toBe(
    'ms-word:ofv|u|http://localhost:3001/api/file-transfers/files/test-signature/Document.docx');
  await page.getByRole('link', { name: 'Brief.docx' }).focus();
  await page.getByRole('group', { name: 'Actions for Brief.docx' }).getByText('Preview').click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('This file changed');
  await expect(page.getByRole('dialog').locator('object')).toHaveCount(0);
});
