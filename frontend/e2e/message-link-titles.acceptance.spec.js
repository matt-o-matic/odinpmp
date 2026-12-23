import { expect, test } from '@playwright/test';

import { createChannelsWorld, installChannelsApi } from './fixtures/channels-api.js';
import { createChatWorld, installChatApi } from './fixtures/chat-api.js';
import { createGuestWorld, installGuestApi } from './fixtures/guests-api.js';
import { createReviewWorld, installPortalApi, PORTAL_TOKENS } from './fixtures/requirements-portal-api.js';
import { authenticateSyntheticUser, installSyntheticApi } from './fixtures/synthetic-api.js';

const pageUrl = 'https://docs.example.org/launch?week=3&team=design';
const ipv6Url = 'https://[2606:4700::1234]/';
const missing = 'https://example.org/untitled';
const title = 'Launch dates & milestones';

async function openChat(page, baseURL, options) {
  const channels = createChannelsWorld();
  const chat = createChatWorld({ channelsWorld: channels });
  const path = `chat/channels/${channels.projectId}/channel-general`;
  const file = new URL(`${path}?tab=files&file=brief&folder=design`, baseURL).href;
  const lookups = [];
  await installSyntheticApi(page, options);
  await installChannelsApi(page, { world: channels });
  await installChatApi(page, { world: chat });
  await page.route('**/api/chat/link-titles', (route) => {
    const { urls, web } = route.request().postDataJSON();
    expect(urls.every((value) => (new URL(value).origin === new URL(baseURL).origin) !== web)).toBe(true);
    lookups.push(...urls);
    const titles = urls.map((url) => url === file ? 'Design brief.pdf' : url === pageUrl ? title : url === ipv6Url ? 'Network guide' : null);
    return route.fulfill({ json: { ok: true, titles } });
  });
  await authenticateSyntheticUser(page);
  return { channels, chat, file, lookups, path };
}

async function pasteMessage(page, text) {
  const composer = page.getByRole('textbox', { name: 'Message General' });
  await composer.click();
  await composer.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, text);
  return composer;
}

test('a pasted IPv6 address keeps its destination and title after reopening a channel', async ({ page, baseURL }) => {
  const { path, lookups } = await openChat(page, baseURL);
  await page.goto(path);
  await pasteMessage(page, ipv6Url);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const link = page.getByRole('link', { name: 'Network guide' });
  await expect(link).toHaveAttribute('href', ipv6Url);
  await page.reload();
  await expect(link).toHaveAttribute('href', ipv6Url);
  expect(lookups).toEqual([ipv6Url]);
});

test('pasted links show the filename and page title after sending and reopening a channel', async ({ page, baseURL }, testInfo) => {
  const { channels, file, path, lookups } = await openChat(page, baseURL);
  await page.goto(path);
  const composer = await pasteMessage(page, `Please review ${file} and ${pageUrl}.`);
  await expect(composer).toContainText(file);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const post = page.locator('.channel-post__card').filter({ hasText: 'Please review' });
  await expect(post.getByRole('link', { name: 'Design brief.pdf' })).toHaveAttribute('href', file);
  await expect(post.getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  expect(channels.posts.at(-1).body).toContain(file);
  expect(channels.posts.at(-1).body).toContain('Launch dates');
  expect(channels.posts.at(-1).body).not.toContain('Design brief.pdf');
  await page.reload();
  await expect(post.locator('.channel-post__body')).toHaveText(`Please review Design brief.pdf and ${title}.`);
  await page.screenshot({ path: testInfo.outputPath('channel.png') });
  await post.getByRole('button', { name: /Edit your message/ }).click();
  await expect(post.getByRole('textbox').getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  expect(lookups.filter((url) => url === pageUrl)).toHaveLength(1);
});

test('direct messages and replies keep custom labels, code and unresolved addresses', async ({ page, baseURL }, testInfo) => {
  const { chat, file, lookups } = await openChat(page, baseURL);
  chat.posts[0].body = `See [the agenda](https://example.org/agenda) and ${file}.\n\n\`https://example.org/code\``;
  chat.posts.push({ ...chat.posts[0], body: missing, id: 'reply', parentId: chat.posts[0].id });
  await page.goto('chat/dm/dm-pat');
  const post = page.locator('#channel-post-dm-post-1');
  await expect(post.getByRole('link', { name: 'Design brief.pdf' })).toHaveAttribute('href', file);
  await expect(post.getByRole('link', { name: 'the agenda' })).toBeVisible();
  await expect(post.locator('code')).toHaveText('https://example.org/code');
  const reply = page.locator('#channel-post-reply');
  await expect(reply.getByRole('link', { name: missing })).toHaveAttribute('href', missing);
  await page.getByRole('textbox', { name: /^Message/ }).click();
  await page.keyboard.insertText(`More details at ${pageUrl}`);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  expect(lookups.sort()).toEqual([file, pageUrl].sort());
  await page.screenshot({ path: testInfo.outputPath('direct.png') });
});

test('a reply quote keeps code literal next to a saved web title', async ({ page, baseURL }) => {
  const { channels, path, lookups } = await openChat(page, baseURL);
  const parent = channels.posts.find((post) => post.id === 'post-welcome');
  const reply = { ...parent, id: 'example', parentId: parent.id, body: 'Write `&#64;` beside [Design &#38; delivery](<https://example.org/>)' };
  channels.posts.push(reply, { ...reply, id: 'answer', replyToId: reply.id, body: 'Agreed' });
  await page.goto(path);
  await expect(page.getByRole('button', { name: 'In reply to Pat Seller: Write &#64; beside Design & delivery. Show that message' })).toBeVisible();
  expect(lookups).toEqual([]);
});

test('a page title cannot insert a mention, redirect a link or add formatting to a post', async ({ page, baseURL }) => {
  const { channels, path } = await openChat(page, baseURL);
  const label = 'Office @Odin @[Pat](user:pat) **dates** [here](https://example.org/)';
  await page.route('**/api/chat/link-titles', (route) => route.fulfill({ json: { titles: [label] } }));
  await page.goto(path);
  await page.getByRole('textbox', { name: 'Message General' }).click();
  await page.keyboard.insertText(`See ${pageUrl}#dates`);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const link = page.getByRole('link', { exact: true, name: label });
  await expect(link).toHaveAttribute('href', `${pageUrl}#dates`);
  await expect(link.locator('*')).toHaveCount(0);
  expect(channels.posts.at(-1).body).not.toContain('@');
  const post = page.locator('.channel-post__card').filter({ hasText: label });
  await post.getByRole('button', { name: /Edit your message/ }).click();
  await post.getByRole('textbox').press('ControlOrMeta+Home');
  await page.keyboard.insertText('Update ');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => channels.posts.at(-1).body).toContain('Update');
  expect(channels.posts.at(-1).body).not.toContain('@Odin');
});

test('the titled link opens the file in its folder, where comments also show page titles', async ({ page, baseURL }, testInfo) => {
  const { channels, file, path } = await openChat(page, baseURL);
  const createdAt = '2026-11-14T10:02:00.000Z';
  channels.folders.push({ channelId: 'channel-general', createdAt, id: 'design', name: 'Design', parentId: null });
  channels.files.push({ contentType: 'application/pdf', createdAt, fileName: 'Design brief.pdf', fileSize: 2048, folderId: 'design', id: 'brief', targetId: 'channel-general', updatedAt: createdAt, version: 1 });
  channels.posts[0].body = file;
  await page.goto(path);
  const link = page.getByRole('link', { name: 'Design brief.pdf' });
  await expect(link).toHaveAttribute('target', '_blank');
  // Open the destination in this tab so the same synthetic account and API routes apply.
  await page.goto(await link.getAttribute('href'));
  await expect(page.getByRole('navigation', { name: 'Folder' })).toContainText('Design');
  await page.getByRole('textbox', { name: 'Comment on Design brief.pdf' }).click();
  await page.keyboard.insertText(pageUrl);
  await page.getByRole('button', { name: 'Post comment' }).click();
  const comments = page.getByRole('list', { name: 'Comments on Design brief.pdf' });
  await expect(comments.getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  await comments.screenshot({ path: testInfo.outputPath('file-comment.png') });
});

test('project comments link plain text, keep labels and show titles as text', async ({ page, baseURL }, testInfo) => {
  const { channels, lookups } = await openChat(page, baseURL);
  const unsafe = 'https://example.org/title';
  const comments = [{ author: { name: 'Pat Seller' }, comment: `<p><a href="${missing}">Notes</a> ${missing}</p>`, createdAt: '2026-11-14T10:02:00.000Z', id: 'sample' }];
  await page.route('**/api/projects/*/comments*', (route) => {
    if (route.request().method() === 'POST') comments.push({ ...comments[0], comment: route.request().postDataJSON().comment, id: 'sent' });
    return route.fulfill({ json: { comments } });
  });
  const literal = 'Help <img src=x onerror=alert(1)>';
  await page.route('**/api/chat/link-titles', (route) => {
    const { urls } = route.request().postDataJSON();
    lookups.push(...urls);
    return route.fulfill({ json: { titles: urls.map((url) => url === unsafe ? literal : title) } });
  });
  await page.goto(`projects/${channels.projectId}`);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: /Comments/ }).click();
  await expect(page.getByRole('link', { name: 'Notes', exact: true })).toHaveAttribute('href', missing);
  await page.locator('.ProseMirror:visible').first().click();
  await page.keyboard.insertText(`${pageUrl} and ${pageUrl} and ${unsafe}`);
  await page.getByRole('button', { name: 'Post comment' }).click();
  const body = page.locator('.comment-thread__body').filter({ hasText: title });
  await expect(body.getByRole('link', { name: title })).toHaveCount(2);
  await expect(body.getByRole('link', { name: literal })).toHaveAttribute('href', unsafe);
  await expect(body.locator('img')).toHaveCount(0);
  expect(lookups.sort()).toEqual([pageUrl, unsafe].sort());
  await body.screenshot({ path: testInfo.outputPath('project-comment.png') });
});

test('a guest uses the guest API and can still open an unresolved link', async ({ page }, testInfo) => {
  const guest = createGuestWorld({ signedIn: true });
  await installSyntheticApi(page);
  await installGuestApi(page, guest);
  await page.route('**/api/guest/link-titles', (route) => route.fulfill({ json: {
    titles: route.request().postDataJSON().urls.map((url) => url === pageUrl ? title : null),
  } }));
  await page.goto('guest/channels/channel-deal');
  await page.getByRole('textbox', { name: 'Message Deal room' }).click();
  await page.keyboard.insertText(`${pageUrl} and ${missing}.`);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const post = page.locator('.channel-post__card').filter({ hasText: title });
  await expect(post.getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  await expect(post.getByRole('link', { name: missing })).toHaveAttribute('href', missing);
  await post.screenshot({ path: testInfo.outputPath('guest.png') });
});

test('a client posts a page and reads a file with their portal link', async ({ page, baseURL }) => {
  const token = PORTAL_TOKENS.jamie;
  const file = new URL('projects/example/files?file=brief', baseURL).href;
  const calls = [];
  await installSyntheticApi(page);
  await installPortalApi(page, createReviewWorld(), { actor: 'jamie', token });
  await page.route(`**/api/public/requirements/${token}/link-titles`, (route) => {
    const input = route.request().postDataJSON();
    calls.push(input);
    return route.fulfill({ json: { titles: [input.web ? title : 'Design brief.pdf'] } });
  });
  await page.goto(`requirements/${token}/questions/topic-price-calc`);
  await page.getByRole('textbox', { name: 'Add to the discussion' }).click();
  await page.keyboard.insertText(`Please review ${file} and ${pageUrl}`);
  await page.getByRole('button', { name: 'Post comment' }).click();
  await expect(page.getByRole('link', { name: 'Design brief.pdf' })).toHaveAttribute('href', file);
  await expect(page.getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  expect(calls).toEqual([{ urls: [pageUrl], web: true }, { urls: [file], web: false }]);
});

test('a saved AI Workspace turn keeps the sender’s text and resolves a pasted address', async ({ page, baseURL }, testInfo) => {
  const createdAt = '2026-11-14T10:02:00.000Z';
  const quoted = '[notes](https://example.org/notes) `https://example.org/code`\n```\nhttps://example.org/fence\n```\n\n    https://example.org/indent'
    + '\n\n`read\nhttps://example.org/multiline\nnow` and ``show `this`\nhttps://example.org/backticks\nnow``';
  const { lookups } = await openChat(page, baseURL, { assistantChat: {
    createdAt, id: 'chat-review', title: 'Review dates', updatedAt: createdAt,
    messages: [
      { content: 'Monitor https://example.org/monitor', createdAt, fromComposer: false, id: 'monitor', role: 'user' },
      { content: `Review <draft> ${pageUrl}\n${quoted}`, createdAt, fromComposer: true, id: 'message-1', role: 'user' },
      { content: missing, createdAt, id: 'message-2', role: 'assistant' },
    ],
    pending: null, projectId: null, run: { id: 'run-1', status: 'completed' }, settings: {},
  } });
  await page.goto('chat/odin');
  const workspace = page.getByRole('region', { name: 'AI Workspace' });
  const menu = workspace.getByRole('button', { name: 'Show chats' });
  if (await menu.isVisible()) await menu.click();
  await workspace.getByRole('navigation', { name: 'Chats' }).getByRole('button', { name: /Review dates/ }).first().click();
  const message = workspace.getByRole('article', { name: 'Your message' }).filter({ hasText: 'Review <draft>' });
  await expect(message).toContainText('Review <draft>');
  await expect(message).toContainText(quoted);
  await expect(message.getByRole('link')).toHaveCount(1);
  await expect(message.getByRole('link', { name: title })).toHaveAttribute('href', pageUrl);
  await expect(workspace.getByRole('link', { name: missing })).toBeVisible();
  expect(lookups).toEqual([pageUrl]);
  await message.screenshot({ path: testInfo.outputPath('assistant.png') });
});

test('AI Workspace provides file actions on project attachments and reply links without public lookups', async ({ page, baseURL }) => {
  const createdAt = '2026-11-14T10:02:00.000Z';
  const projectId = 'project-synthetic';
  const vault = new URL('projects/project-synthetic?projectSettings=files&file=budget', baseURL).href;
  await openChat(page, baseURL, { assistantChat: {
    createdAt, id: 'chat-files', title: 'Files for review', updatedAt: createdAt,
    messages: [
      { content: 'Review the plan.', createdAt, id: 'ask', role: 'user', attachments: [{ name: 'Plan.docx', fileId: 'plan', projectId }] },
      { content: '[Budget](' + vault + ') and ' + missing, createdAt, id: 'answer', role: 'assistant' },
    ],
    pending: null, projectId, run: { id: 'run-1', status: 'completed' }, settings: {},
  } });
  const publicLookups = [];
  await page.route('**/api/chat/link-titles', (route) => {
    const { urls, web } = route.request().postDataJSON();
    if (web) publicLookups.push(...urls);
    const files = urls.map((url) => ({ id: new URL(url).searchParams.get('file'), projectId, version: 1 }));
    return route.fulfill({ json: { files, titles: files.map(({ id }) => id === 'plan' ? 'Plan.docx' : 'Budget.xlsx') } });
  });
  await page.goto('chat/odin');
  const workspace = page.getByRole('region', { name: 'AI Workspace' });
  const menu = workspace.getByRole('button', { name: 'Show chats' });
  if (await menu.isVisible()) await menu.click();
  await workspace.getByRole('navigation', { name: 'Chats' }).getByRole('button', { name: /Files for review/ }).first().click();
  for (const [name, app] of [['Plan.docx', 'Word'], ['Budget', 'Excel']]) {
    await workspace.getByRole('link', { name, exact: true }).focus();
    await expect(page.getByRole('button', { name: 'Open in ' + app })).toBeVisible();
  }
  expect(publicLookups).toEqual([]);
});

test('nine distinct web links resolve even when one address is also inside a code block', async ({ page, baseURL }) => {
  const { path } = await openChat(page, baseURL);
  const urls = Array.from({ length: 9 }, (_, i) => `https://example.org/guide-${i}`);
  await page.goto(path);
  // Exercise the submit formatter with the exact Markdown the editor emits for a fenced block.
  const result = await page.evaluate(async (urls) => {
    const { labelWebLinks } = await import('/app/src/lib/rich-content/message-links.js');
    const body = urls.join(' ') + '\n\n```\n' + urls[0] + '\n```';
    const groups = [];
    const saved = await labelWebLinks({ body }, async (group) => {
      groups.push(group);
      return { titles: group.map((url) => 'Guide ' + urls.indexOf(url)) };
    }, location.origin);
    return { groups, body: saved.body };
  }, urls);
  expect(result.groups).toEqual([urls.slice(0, 8), urls.slice(8)]);
  expect(result.body).toContain('[Guide 0]');
  expect(result.body).toContain('[Guide 8]');
  expect(result.body).toContain('```\n' + urls[0] + '\n```');
});
