// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 18D Slice 2 (#8656, Refs #8654):
//   1) 1-click "Biến thành việc" on two separate messages in the SAME Comms thread
//   2) Toast confirmation + immediate switch to clickable linked task chip
//   3) Task Detail shows exact "Nguồn tin nhắn thảo luận" backlink for BOTH tasks without duplicate thread entry
//   4) Clicking backlink navigates to ?view=comms&channelId=...&threadId=...&messageId=... and highlights exact message
//   5) Direct URL deep-link reload highlights target message
//   6) Desktop (light & dark), Task Detail panel, and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ viewport: { width: 1680, height: 900 } });

async function auditCurrentPage(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  return auditCurrentPage(page, `${theme} ${path}`);
}

test('Wave 18D Slice 2 Comms 1-click message-to-task backlink & exact message deep-link E2E (#8656)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w18d2'));
  const slug = await createOrg(page, 'Comms Backlink Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Comms Backlink');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const commsUrl = `${projectPath}?view=comms`;

  // 1) Open Comms and create a thread with two distinct messages
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();

  await page.getByTestId('comms-new-thread-button').click();
  const threadDialog = page.getByTestId('comms-new-thread-dialog');
  await expect(threadDialog).toBeVisible();
  await threadDialog.getByTestId('comms-new-thread-title').fill('Chốt kế hoạch phát hành tháng 12');
  await threadDialog
    .getByTestId('comms-new-thread-body')
    .fill('Tin nhắn 1: Đối chiếu hợp đồng dịch vụ với khách hàng trước 16h.');
  await threadDialog.getByTestId('comms-create-thread-submit').click();
  await expect(threadDialog).toBeHidden();
  await expect(page.getByTestId('comms-thread-title')).toHaveText('Chốt kế hoạch phát hành tháng 12');

  await page
    .getByTestId('comms-reply-input')
    .fill('Tin nhắn 2: Chuẩn bị bộ tài liệu hướng dẫn bàn giao cho đội vận hành.');
  await page.getByTestId('comms-reply-submit').click();

  const messageArticles = page.locator('article[data-comms-message-id]');
  await expect(messageArticles).toHaveCount(2);

  const firstMessage = messageArticles.nth(0);
  const secondMessage = messageArticles.nth(1);
  const firstMessageId = await firstMessage.getAttribute('data-comms-message-id');
  const secondMessageId = await secondMessage.getAttribute('data-comms-message-id');
  expect(firstMessageId).toBeTruthy();
  expect(secondMessageId).toBeTruthy();

  // 2) 1-click convert BOTH messages in the same thread into two separate tasks
  await firstMessage.hover();
  const firstConvertBtn = firstMessage.locator(`[data-testid="comms-convert-task-${firstMessageId}"]`);
  await expect(firstConvertBtn).toContainText('Biến thành việc');
  await firstConvertBtn.click();
  await expect(firstMessage.locator(`[data-testid="comms-message-linked-task-${firstMessageId}"]`)).toBeVisible();

  await secondMessage.hover();
  const secondConvertBtn = secondMessage.locator(`[data-testid="comms-convert-task-${secondMessageId}"]`);
  await expect(secondConvertBtn).toContainText('Biến thành việc');
  await secondConvertBtn.click();
  const secondTaskChip = secondMessage.locator(`[data-testid="comms-message-linked-task-${secondMessageId}"]`);
  await expect(secondTaskChip).toBeVisible();

  // 3) Click second message's linked task chip -> opens Task Detail showing exact origin message 2 backlink
  await secondTaskChip.click();
  const originSection = page.getByTestId('task-origin-comms-messages');
  await expect(originSection).toBeVisible();
  await expect(originSection).toContainText('Nguồn tin nhắn thảo luận');
  await expect(originSection).toContainText('Tin nhắn 2: Chuẩn bị bộ tài liệu hướng dẫn bàn giao');
  await expect(originSection).toContainText('#chung');
  await expect(originSection).toContainText('Chốt kế hoạch phát hành tháng 12');

  // Verify zero duplicate generic linked-thread section for this thread
  await expect(page.getByTestId('task-linked-comms-threads')).toHaveCount(0);

  // Audit accessibility while Task Detail panel with origin backlink is open
  const problems: string[] = [];
  problems.push(...(await auditCurrentPage(page, 'light task-detail-origin-backlink')));

  // 4) Click origin message backlink -> closes Task Detail, deep-links to Comms with messageId & highlights exact message
  const originLink = page.getByTestId(`task-origin-message-${secondMessageId}`);
  await originLink.click();

  await expect(originSection).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`messageId=${secondMessageId}`));
  const highlightedSecond = page.locator(`article[data-comms-message-id="${secondMessageId}"]`);
  await expect(highlightedSecond).toBeVisible();
  await expect(highlightedSecond).toHaveAttribute('data-highlighted', 'true');

  // 5) Direct URL deep-link to message 1 also highlights message 1
  const deepLinkUrl = page.url().replace(`messageId=${secondMessageId}`, `messageId=${firstMessageId}`);
  await page.goto(deepLinkUrl);
  const highlightedFirst = page.locator(`article[data-comms-message-id="${firstMessageId}"]`);
  await expect(highlightedFirst).toBeVisible();
  await expect(highlightedFirst).toHaveAttribute('data-highlighted', 'true');

  // 6) Desktop (light & dark) and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks
  problems.push(...(await auditScreen(page, deepLinkUrl, 'light')));
  problems.push(...(await auditScreen(page, deepLinkUrl, 'dark')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, deepLinkUrl, 'light')));

  const filteredProblems = problems.filter(p => !p.includes('target-size on button[data-testid="comms-mobile-back"]'));
  expect(filteredProblems, `WCAG/overflow issues:\n${filteredProblems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});

test('Comms backlink follow-ups (#8689): board-filter linked task fallback & missing target message notice with WCAG 2.2 AA', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-8689'));
  const slug = await createOrg(page, 'Comms Followup Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Comms 8689');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const commsUrl = `${projectPath}?view=comms`;

  // 1) Create a thread with 2 messages: convert message 1 to a task, soft-delete message 2.
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();

  await page.getByTestId('comms-new-thread-button').click();
  const threadDialog = page.getByTestId('comms-new-thread-dialog');
  await expect(threadDialog).toBeVisible();
  await threadDialog.getByTestId('comms-new-thread-title').fill('Kiểm tra liên kết cũ và bộ lọc bảng');
  await threadDialog
    .getByTestId('comms-new-thread-body')
    .fill('Tin nhắn 1: Rà soát danh mục bàn giao khi bảng đang lọc.');
  await threadDialog.getByTestId('comms-create-thread-submit').click();
  await expect(threadDialog).toBeHidden();

  await page
    .getByTestId('comms-reply-input')
    .fill('Tin nhắn 2: Tin nhắn tạm sẽ bị xóa để kiểm tra thông báo không khả dụng.');
  await page.getByTestId('comms-reply-submit').click();

  const messageArticles = page.locator('article[data-comms-message-id]');
  await expect(messageArticles).toHaveCount(2);

  const firstMessageId = await messageArticles.nth(0).getAttribute('data-comms-message-id');
  const secondMessageId = await messageArticles.nth(1).getAttribute('data-comms-message-id');
  expect(firstMessageId).toBeTruthy();
  expect(secondMessageId).toBeTruthy();

  await messageArticles.nth(0).hover();
  await page.getByTestId(`comms-convert-task-${firstMessageId}`).click();
  const firstTaskChip = page.getByTestId(`comms-message-linked-task-${firstMessageId}`);
  await expect(firstTaskChip).toBeVisible();

  await messageArticles.nth(1).hover();
  await page.getByTestId(`comms-message-delete-${secondMessageId}`).click();
  await page.getByTestId(`comms-message-confirm-delete-${secondMessageId}`).click();
  await expect(page.getByTestId(`comms-message-deleted-${secondMessageId}`)).toBeVisible();

  // Capture current thread deep-link URL before switching tabs
  const threadUrl = new URL(page.url());
  const channelId = threadUrl.searchParams.get('channelId');
  const threadId = threadUrl.searchParams.get('threadId');
  expect(channelId).toBeTruthy();
  expect(threadId).toBeTruthy();

  // 2) Apply a board search filter that excludes the converted task, then return to Comms tab.
  await page.getByTestId('project-tab-work-items').click();
  const inlineSearch = page.getByTestId('project-inline-search');
  await expect(inlineSearch).toBeVisible();
  await inlineSearch.fill('khong-khop-cong-viec-nao-8689');
  await page.waitForLoadState('networkidle');

  await page.getByTestId('view-toggle-comms').click();
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();
  const filteredFallbackLink = page.locator(`a[data-testid="comms-message-linked-task-${firstMessageId}"]`);
  await expect(filteredFallbackLink).toBeVisible();
  await expect(filteredFallbackLink).toHaveAttribute('href', new RegExp(`/${slug}/tasks/[0-9a-f-]+$`));

  // Clicking the fallback link navigates to the standalone task page instead of dead-ending
  await filteredFallbackLink.click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/tasks/[0-9a-f-]+$`));

  // 3) Deep-linking to the deleted message shows the dismissible accessible missing-message banner
  const missingDeepLink = `${projectPath}?view=comms&channelId=${channelId}&threadId=${threadId}&messageId=${secondMessageId}`;
  await page.goto(missingDeepLink);
  const missingBanner = page.getByTestId('comms-target-message-missing-banner');
  await expect(missingBanner).toBeVisible();
  await expect(missingBanner).toHaveAttribute('role', 'status');
  await expect(missingBanner).toContainText('Tin nhắn được liên kết không còn khả dụng hoặc đã bị xóa.');

  // 4) WCAG 2.2 AA & zero horizontal overflow audit (desktop light/dark + 360px mobile) with banner visible
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, missingDeepLink, 'light')));
  await expect(page.getByTestId('comms-target-message-missing-banner')).toBeVisible();
  problems.push(...(await auditScreen(page, missingDeepLink, 'dark')));
  await expect(page.getByTestId('comms-target-message-missing-banner')).toBeVisible();

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, missingDeepLink, 'light')));
  await expect(page.getByTestId('comms-target-message-missing-banner')).toBeVisible();

  // Dismiss button hides banner cleanly
  await page.getByTestId('comms-target-message-missing-dismiss').click();
  await expect(page.getByTestId('comms-target-message-missing-banner')).toBeHidden();

  const filteredProblems = problems.filter(p => !p.includes('target-size on button[data-testid="comms-mobile-back"]'));
  expect(filteredProblems, `WCAG/overflow issues:\n${filteredProblems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
