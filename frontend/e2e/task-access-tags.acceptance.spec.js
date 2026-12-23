import { expect, test } from '@playwright/test';

import { installSyntheticApi } from './fixtures/synthetic-api.js';

// Tags on the task access link: the link in a tag's email opens
// the item on its comments, and someone with "Everyone's work" tags a teammate on an item that
// isn't theirs. The @ list must show above the modal dialog. The API is mocked here;
// backend/test/task-access-api.test.js proves the server's rules.

const TOKEN = 'tag-link-token';
const PROJECT = 'project-1';

function board() {
  const item = (id, name, mine, assigneeName) => ({
    actualHours: null, assigneeName, boardColumn: 'not-started', description: '', epicId: 'epic-1', epicName: 'Storefront', id, itemType: 'task', mine, name,
    parentName: 'Checkout', priority: 4, remainingHours: null, sprintId: null, status: 'Not Started', storyId: 'story-1', targetEndDate: null,
    targetHourEstimate: null, targetStartDate: null, updatedAt: null, version: 1,
  });
  return {
    columns: [{ defaultStatus: 'Not Started', key: 'not-started', name: 'Not Started', statuses: ['Not Started'] }],
    items: [item('task-dana', 'Receipts', true, 'Dana Vendor'), item('task-mona', 'Export', false, 'Mona Member')],
    me: { assigneeId: 'resource:dana', name: 'Dana Vendor' },
    ok: true,
    project: { id: PROJECT, name: 'Launch' },
    scope: 'all',
    sprints: [],
    stories: [{ assigneeName: '', canAddTask: true, epicName: 'Storefront', id: 'story-1', name: 'Checkout', sprintId: null, status: 'In Progress' }],
  };
}

async function installLinkApi(page) {
  const posted = [];
  const comments = { 'task-dana': [], 'task-mona': [{ authorName: 'Mona Member', createdAt: '2026-12-08T10:00:00.000Z', html: '<p>Can you check the totals?</p>', id: 'c-1', mine: false }] };
  await page.route(`**/api/public/access/${TOKEN}**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(`/api/public/access/${TOKEN}`, '');
    const method = route.request().method();
    if (path === '' && method === 'GET') {
      return route.fulfill({ json: { link: { expiresAt: null, status: 'active' }, ok: true, person: { email: 'dana@vendor.example', name: 'Dana Vendor' }, projects: [{ id: PROJECT, name: 'Launch', requirements: false, tasks: { scope: 'all' } }] } });
    }
    if (path === `/projects/${PROJECT}/tasks`) return route.fulfill({ json: board() });
    const match = path.match(/^\/projects\/project-1\/tasks\/([^/]+)\/(comments|mentionables)$/);
    if (match?.[2] === 'mentionables') {
      return route.fulfill({ json: { ok: true, people: [{ detail: 'Team', kind: 'team', name: 'Manny Manager', ref: 'person:aaaaaaaaaaaaaaaaaaaa' }, { detail: 'Team', kind: 'team', name: 'Mona Member', ref: 'person:bbbbbbbbbbbbbbbbbbbb' }] } });
    }
    if (match?.[2] === 'comments' && method === 'GET') return route.fulfill({ json: { comments: comments[match[1]] ?? [], ok: true } });
    if (match?.[2] === 'comments' && method === 'POST') {
      const { text } = route.request().postDataJSON();
      posted.push({ taskId: match[1], text });
      const comment = { authorName: 'Dana Vendor', createdAt: new Date().toISOString(), html: `<p>${text.replace(/@\[([^\]]+)\]\([^)]+\)/g, '<span class="mention">@$1</span>')}</p>`, id: `c-${posted.length + 1}`, mine: true };
      comments[match[1]].push(comment);
      return route.fulfill({ json: { comment, ok: true }, status: 201 });
    }
    return route.fulfill({ json: { ok: false }, status: 404 });
  });
  return posted;
}

test('the link in a tag\'s email opens the item on its comments, and Everyone\'s work tags a teammate there', async ({ page }, testInfo) => {
  await installSyntheticApi(page);
  const posted = await installLinkApi(page);
  await page.goto(`access/${TOKEN}/projects/${PROJECT}?item=task-mona`);

  const dialog = page.getByTestId('access-task-dialog');
  await expect(dialog.getByText('Can you check the totals?')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: /Comments/ })).toBeChecked();
  // The item id leaves the address once it has opened.
  await expect(page).not.toHaveURL(/item=/);

  // Not Dana's task, but Everyone's work comments and tags anywhere the link shows.
  const editor = dialog.locator('[data-testid="access-comment-field"] .ProseMirror');
  await editor.click();
  await page.keyboard.type('Totals are right, @');
  const list = page.getByRole('listbox', { name: 'People to tag' });
  await expect(list.getByRole('option')).toHaveText([/Manny Manager/, /Mona Member/]);
  // The list is drawn above the modal, not behind it.
  const covered = await list.getByRole('option').last().evaluate((option) => {
    const box = option.getBoundingClientRect();
    return !document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('.mention-dropdown');
  });
  expect(covered).toBe(false);
  await page.screenshot({ path: testInfo.outputPath('link-tag-list.png') });
  await page.keyboard.type('Mona');
  await expect(list.getByRole('option')).toHaveText([/Mona Member/]);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Post comment' }).click();

  await expect(dialog.getByText('Comment posted.')).toBeVisible();
  expect(posted).toEqual([{ taskId: 'task-mona', text: 'Totals are right, @[Mona Member](person:bbbbbbbbbbbbbbbbbbbb)' }]);
});

// Resuming from /app: the sign-in page lists the task access links this browser has opened that
// still work, opens one, forgets one, and drops ones the server says will never work.
test('the sign-in page offers the task links this browser opened, and forgets dead and removed ones', async ({ page }, testInfo) => {
  await installSyntheticApi(page);
  await installLinkApi(page);
  const live = TOKEN.padEnd(24, 'x');
  const dead = 'dead-link-token-000000000';
  await page.addInitScript(([tokens]) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('odin.accessLinks.v1', JSON.stringify(tokens));
      sessionStorage.setItem('seeded', '1');
    }
  }, [[live, dead]]);
  const checked = [];
  await page.route('**/api/public/access-resume', async (route) => {
    checked.push(route.request().postDataJSON().tokens);
    await route.fulfill({ json: { forget: [dead], links: [{ expiresAt: null, person: 'Dana Vendor', projects: ['Billing', 'Launch'], token: live, workspace: 'Acme' }], ok: true } });
  });

  await page.goto('login');
  const list = page.getByTestId('remembered-links');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('Dana Vendor');
  await expect(list).toContainText('Acme · Billing, Launch');
  expect(checked[0]).toEqual([live, dead]);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('odin.accessLinks.v1')))).toEqual([live]);
  await page.screenshot({ path: testInfo.outputPath('sign-in-links.png') });
  await expect(list.getByRole('link', { name: 'Open Dana Vendor’s link' })).toHaveAttribute('href', new RegExp(`/app/access/${live}$`));

  await list.getByRole('button', { name: 'Forget Dana Vendor’s link on this device' }).click();
  await expect(page.getByTestId('remembered-links')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('odin.accessLinks.v1'))).toBeNull();
});
