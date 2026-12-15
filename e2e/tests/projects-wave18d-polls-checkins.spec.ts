// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 18D Slice 3 (#8657, Refs #8654):
//   1) Zero-setup Quick Poll creation -> live voting -> switch vote -> close & reopen poll
//   2) Multi-choice Quick Poll created inside active thread -> multi-option voting
//   3) Zero-setup 3-Question Async Check-in submission (blocked with blocker + weekly on_track)
//   4) Dedicated Check-in view: summary strip counters, mood filter, only-with-blockers filter, jump-to-thread highlight
//   5) Desktop (light & dark) and 360px mobile WCAG 2.2 AA & zero horizontal overflow checks on both Discussions and Check-ins views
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

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark', labelPrefix: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  return auditCurrentPage(page, `${labelPrefix} ${theme} ${path}`);
}

test('Wave 18D Slice 3 Comms Quick Polls & 3-Question Async Check-ins E2E (#8657)', async ({ page }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w18d3'));
  const slug = await createOrg(page, 'Comms Polls Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Bình chọn & Check-in');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;
  const commsUrl = `${projectPath}?view=comms`;

  // 1) Open Comms with zero prior channels/threads and create a Quick Poll
  await page.goto(commsUrl);
  await expect(page.getByTestId('project-comms-workspace')).toBeVisible();

  await page.getByTestId('comms-new-poll-button').click();
  const pollDialog = page.getByTestId('comms-new-poll-dialog');
  await expect(pollDialog).toBeVisible();
  await pollDialog.getByTestId('comms-poll-question-input').fill('Chốt thời gian họp nghiệm thu đợt 1?');
  await pollDialog.getByTestId('comms-poll-option-input-0').fill('Thứ Năm 09:00');
  await pollDialog.getByTestId('comms-poll-option-input-1').fill('Thứ Sáu 14:00');
  await pollDialog.getByTestId('comms-poll-add-option').click();
  await pollDialog.getByTestId('comms-poll-option-input-2').fill('Thứ Hai 10:00');
  await pollDialog.getByTestId('comms-poll-submit').click();
  await expect(pollDialog).toBeHidden();

  const pollArticle = page.locator('article[data-comms-message-id]').first();
  await expect(pollArticle).toBeVisible();
  const pollMessageId = await pollArticle.getAttribute('data-comms-message-id');
  expect(pollMessageId).toBeTruthy();

  // Structured poll messages must NOT expose text-edit button
  await expect(pollArticle.locator(`[data-testid="comms-message-edit-${pollMessageId}"]`)).toHaveCount(0);

  // Vote option 1 -> verify selected & 100%
  const opt1Btn = page.getByTestId(`comms-poll-option-${pollMessageId}-opt-1`);
  const opt2Btn = page.getByTestId(`comms-poll-option-${pollMessageId}-opt-2`);
  await opt1Btn.click();
  await expect(opt1Btn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId(`comms-poll-option-count-${pollMessageId}-opt-1`)).toContainText('1 phiếu (100%)');
  await expect(page.getByTestId(`comms-poll-total-${pollMessageId}`)).toContainText('1 người đã bình chọn');

  // Switch vote to option 2 -> option 1 clears, option 2 becomes 100%
  await opt2Btn.click();
  await expect(opt2Btn).toHaveAttribute('aria-pressed', 'true');
  await expect(opt1Btn).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId(`comms-poll-option-count-${pollMessageId}-opt-2`)).toContainText('1 phiếu (100%)');

  // Close poll -> closed badge shown & option buttons disabled
  const closeToggle = page.getByTestId(`comms-poll-close-toggle-${pollMessageId}`);
  await closeToggle.click();
  await expect(page.getByTestId(`comms-poll-closed-badge-${pollMessageId}`)).toBeVisible();
  await expect(opt1Btn).toBeDisabled();
  await expect(opt2Btn).toBeDisabled();

  // Reopen poll -> closed badge disappears & option buttons enabled again
  await closeToggle.click();
  await expect(page.getByTestId(`comms-poll-closed-badge-${pollMessageId}`)).toHaveCount(0);
  await expect(opt2Btn).toBeEnabled();

  // 2) Create a multi-choice Poll inside the active thread and vote on 2 options
  await page.getByTestId('comms-composer-plus-trigger').click();
  await page.getByTestId('comms-reply-poll-button').click();
  await expect(pollDialog).toBeVisible();
  await pollDialog.getByTestId('comms-poll-question-input').fill('Hạng mục nào cần rà soát kỹ trước khi giao?');
  await pollDialog.getByTestId('comms-poll-option-input-0').fill('Biên bản nghiệm thu');
  await pollDialog.getByTestId('comms-poll-option-input-1').fill('Tài liệu hướng dẫn');
  await pollDialog.getByTestId('comms-poll-allow-multiple').click();
  await pollDialog.getByTestId('comms-poll-submit').click();
  await expect(pollDialog).toBeHidden();

  const threadMessages = page.locator('article[data-comms-message-id]');
  await expect(threadMessages).toHaveCount(2);
  const multiPollMsgId = await threadMessages.nth(1).getAttribute('data-comms-message-id');
  expect(multiPollMsgId).toBeTruthy();

  const multiOpt1 = page.getByTestId(`comms-poll-option-${multiPollMsgId}-opt-1`);
  const multiOpt2 = page.getByTestId(`comms-poll-option-${multiPollMsgId}-opt-2`);
  const problems: string[] = [];

  await multiOpt1.click();
  await expect(multiOpt1).toHaveAttribute('aria-pressed', 'true');
  await multiOpt2.click();
  await expect(multiOpt1).toHaveAttribute('aria-pressed', 'true');
  await expect(multiOpt2).toHaveAttribute('aria-pressed', 'true');

  // Audit WCAG 2.2 AA & contrast while voted single-choice and multi-choice Poll cards are visible
  problems.push(...(await auditCurrentPage(page, 'desktop light poll-cards')));

  // 3) Submit two 3-question async Check-ins (one daily blocked with blocker, one weekly on_track)
  await page.getByTestId('comms-new-checkin-button').click();
  const checkinDialog = page.getByTestId('comms-new-checkin-dialog');
  await expect(checkinDialog).toBeVisible();
  await checkinDialog.getByTestId('comms-checkin-mood-select-blocked').click();
  await checkinDialog.getByTestId('comms-checkin-done-input').fill('Đã chốt bảng báo giá dịch vụ với đội kinh doanh.');
  await checkinDialog.getByTestId('comms-checkin-next-input').fill('Gửi bản hợp đồng hoàn chỉnh cho khách hàng.');
  await checkinDialog.getByTestId('comms-checkin-blocker-input').fill('Đang chờ kế toán duyệt điều khoản thanh toán đợt 2.');
  await checkinDialog.getByTestId('comms-checkin-submit').click();
  await expect(checkinDialog).toBeHidden();

  const blockedCheckinArticle = page
    .locator('article[data-comms-message-id]')
    .filter({ has: page.locator('[data-testid^="comms-checkin-card-"]') })
    .first();
  await expect(blockedCheckinArticle).toBeVisible();
  const blockedCheckinId = await blockedCheckinArticle.getAttribute('data-comms-message-id');
  expect(blockedCheckinId).toBeTruthy();
  await expect(page.getByTestId(`comms-checkin-card-${blockedCheckinId}`)).toBeVisible();
  await expect(blockedCheckinArticle.locator(`[data-testid="comms-message-edit-${blockedCheckinId}"]`)).toHaveCount(0);

  // Switch to dedicated Check-in view and post a weekly on-track check-in with no blockers
  await page.getByTestId('comms-tab-checkins').click();
  const checkinsPanel = page.getByTestId('comms-checkins-panel');
  await expect(checkinsPanel).toBeVisible();

  await page.getByTestId('comms-checkins-panel-compose').click();
  await expect(checkinDialog).toBeVisible();
  await checkinDialog.getByTestId('comms-checkin-cadence-weekly').click();
  await checkinDialog.getByTestId('comms-checkin-done-input').fill('Hoàn tất bàn giao toàn bộ tài liệu giai đoạn 1.');
  await checkinDialog.getByTestId('comms-checkin-next-input').fill('Khởi động giai đoạn 2 theo đúng tiến độ.');
  await checkinDialog.getByTestId('comms-checkin-submit').click();
  await expect(checkinDialog).toBeHidden();

  // Verify summary counters & list
  await expect(page.getByTestId('comms-checkins-summary-total')).toContainText('2');
  await expect(page.getByTestId('comms-checkins-summary-on-track')).toContainText('1');
  await expect(page.getByTestId('comms-checkins-summary-blocked')).toContainText('1');
  await expect(page.locator('[data-testid^="comms-checkin-list-item-"]')).toHaveCount(2);

  // Filter by mood = blocked
  await page.getByTestId('comms-checkins-filter-mood').selectOption('blocked');
  await expect(page.locator('[data-testid^="comms-checkin-list-item-"]')).toHaveCount(1);
  await expect(page.getByTestId(`comms-checkin-list-item-${blockedCheckinId}`)).toContainText(
    'Đang chờ kế toán duyệt điều khoản thanh toán đợt 2.',
  );

  // Clear filters and filter by onlyWithBlockers checkbox
  await page.getByTestId('comms-checkins-clear-filters').click();
  await expect(page.locator('[data-testid^="comms-checkin-list-item-"]')).toHaveCount(2);
  await page.getByTestId('comms-checkins-filter-blockers').click();
  await expect(page.locator('[data-testid^="comms-checkin-list-item-"]')).toHaveCount(1);

  // Audit Check-ins view on desktop light
  problems.push(...(await auditCurrentPage(page, 'desktop light checkins-panel')));

  // Jump from Check-in card to thread & verify message highlight
  await page.getByTestId(`comms-checkin-jump-${blockedCheckinId}`).click();
  const highlightedCheckin = page.locator(`article[data-comms-message-id="${blockedCheckinId}"]`);
  await expect(highlightedCheckin).toBeVisible();
  await expect(highlightedCheckin).toHaveAttribute('data-highlighted', 'true');

  const currentUrl = page.url();
  // 5) Desktop (light & dark) and 360px mobile WCAG 2.2 AA & zero overflow audits
  problems.push(...(await auditScreen(page, currentUrl, 'light', 'desktop')));
  problems.push(...(await auditScreen(page, currentUrl, 'dark', 'desktop')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, currentUrl, 'light', 'mobile-360')));

  // Also audit Check-ins view at 360px mobile
  await page.getByTestId('comms-tab-checkins').click();
  await expect(page.getByTestId('comms-checkins-panel')).toBeVisible();
  problems.push(...(await auditCurrentPage(page, 'mobile-360 light checkins-panel')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
