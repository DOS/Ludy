// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 15G (#7719, Refs #7715):
//   - Async Project Comms workspace (?view=comms): create channel, create thread, post reply
//   - Emoji quick reaction toggle and 1-click convert message to task
//   - @Vy AI Thread Digest & Action-Task Extractor with human-approved task creation
//   - Cross-project Comms Inbox visibility on /$slug/projects
//   - Light, dark, and 360px mobile WCAG 2.2 AA accessibility & horizontal overflow checks
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('async project comms end-to-end: channel, thread, reply, react, convert-to-task, inbox, and @Vy digest (#7719)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w15g'));
  const slug = await createOrg(page, 'Comms Wave15G Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Comms 15G');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const commsUrl = `${projectPath}?view=comms`;

  // 1) Open ?view=comms workspace
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();

  // 2) Create a new channel
  await page.getByTestId('comms-new-channel-button').click();
  const channelDialog = page.getByTestId('comms-create-channel-dialog');
  await expect(channelDialog).toBeVisible();
  await channelDialog.getByTestId('comms-new-channel-name').fill('Thiết kế');
  await channelDialog.getByTestId('comms-create-channel-submit').click();
  await expect(channelDialog).toBeHidden();
  await expect(page.getByTestId('comms-channels-pane')).toContainText('Thiết kế');

  // 3) Create a new thread in the channel
  await page.getByTestId('comms-new-thread-button').click();
  const threadDialog = page.getByTestId('comms-new-thread-dialog');
  await expect(threadDialog).toBeVisible();
  await threadDialog.getByTestId('comms-new-thread-title').fill('Chốt trang chủ Q4');
  await threadDialog
    .getByTestId('comms-new-thread-body')
    .fill('Đã thống nhất bố cục trang chủ mới. Cần gửi bản thiết kế cho khách trước thứ 6.');
  await threadDialog.getByTestId('comms-create-thread-submit').click();
  await expect(threadDialog).toBeHidden();

  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chốt trang chủ Q4');

  // 4) Post a reply message
  await page
    .getByTestId('comms-reply-input')
    .fill('Khi nào nhóm kiểm thử giao diện trên điện thoại? Cần chuẩn bị danh sách kiểm thử sớm.');
  await page.getByTestId('comms-reply-submit').click();

  const messageArticles = page.locator('article[data-testid^="comms-message-"]');
  await expect(messageArticles).toHaveCount(2);

  // 5) Toggle 👍 quick reaction on the first message
  const firstMessage = messageArticles.nth(0);
  await firstMessage.hover();
  await firstMessage.locator('[data-testid^="comms-react-toggle-"]').click();
  await firstMessage.locator('[data-testid^="comms-quick-react-"][data-testid$="-👍"]').click();
  const thumbsReaction = firstMessage.locator('[data-testid^="comms-reaction-"][data-testid$="-👍"]');
  await expect(thumbsReaction).toBeVisible();
  await expect(thumbsReaction).toHaveAttribute('aria-pressed', 'true');

  // 6) 1-click convert first message to task
  await firstMessage.hover();
  await firstMessage.locator('[data-testid^="comms-convert-task-"]').click();
  await expect(page.getByTestId('comms-thread-linked-task')).toBeVisible();
  await expect(firstMessage.locator('[data-testid^="comms-message-linked-task-"]')).toBeVisible();

  // 7) Run @Vy Thread Digest & approve 1 suggested task
  await page.getByTestId('comms-vy-menu-trigger').click();
  await page.getByTestId('comms-thread-digest-button').click();
  const digestPanel = page.getByTestId('comms-digest-panel');
  await expect(digestPanel).toBeVisible();
  await expect(page.getByTestId('comms-digest-summary')).toContainText('Chốt trang chủ Q4');
  await expect(page.getByTestId('comms-digest-decisions')).toBeVisible();
  await expect(page.getByTestId('comms-digest-questions')).toBeVisible();

  const taskTitleInput = page.getByTestId('comms-digest-task-title-0');
  await expect(taskTitleInput).toBeVisible();
  await taskTitleInput.fill('Chuẩn bị danh sách kiểm thử di động');
  await page.getByTestId('comms-digest-create-task-0').click();
  await expect(page.getByTestId('comms-digest-created-badge-0')).toBeVisible();
  await expect(page.getByTestId('comms-digest-created-task-0')).toBeVisible();

  // 8) Verify thread appears in Cross-Project Comms Inbox
  await page.goto(`/${slug}/projects`);
  await page.getByTestId('projects-comms-inbox-tab').click();
  await expect(page.getByTestId('projects-comms-inbox-panel')).toBeVisible();
  await page.getByTestId('comms-inbox-filter-all').click();
  await expect(page.getByTestId('comms-inbox-list')).toContainText('Chốt trang chủ Q4');

  // 9) Accessibility & overflow checks on ?view=comms (light, dark, and 360px mobile)
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, commsUrl, 'light')));
  problems.push(...(await auditScreen(page, commsUrl, 'dark')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, commsUrl, 'light')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
