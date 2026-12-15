// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 17C (#8351, Epic #8339):
//   1) Pomodoro Focus Bar start, countdown visibility, and clean exit
//   2) End-of-Day Shutdown Ritual modal: celebrate done, batch rollover to tomorrow,
//      tomorrow's Top 3 priorities, editable 2-line standup draft & clipboard copy status
//   3) Axe WCAG 2.2 AA (0 serious/critical violations) + 360px mobile zero horizontal overflow in light & dark modes
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (metrics.scrollWidth > metrics.innerWidth + 1) {
    problems.push(`${label}: horizontal overflow (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`);
  }
  return problems;
}

async function runAxeAudit(page: Page, label: string, includeStructure: boolean): Promise<string[]> {
  const problems: string[] = [];
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  if (includeStructure) {
    const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
    for (const v of structure.violations) {
      problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
    }
  }
  return problems;
}

async function applyThemeAndGoto(page: Page, path: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

test('Wave 17C Pomodoro Focus Bar + End-of-Day Shutdown Ritual + 360px WCAG 2.2 AA (#8351)', async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('mywork-w17c');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 17C Shutdown Co');
  const myWorkPath = `/${slug}/my-work`;

  await page.goto(myWorkPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

  const doneTitle = 'Hoàn tất gửi báo giá Q4';
  const overdueTitle = 'Đối soát hóa đơn tồn đọng';

  const quickAdd = page.getByTestId('todo-quick-add-input');
  for (const title of [doneTitle, overdueTitle]) {
    await quickAdd.fill(title);
    await quickAdd.press('Enter');
    await expect(page.getByTestId('todo-row').filter({ hasText: title })).toBeVisible({ timeout: 10_000 });
  }

  // Mark the first to-do complete today.
  await page
    .getByTestId('todo-row')
    .filter({ hasText: doneTitle })
    .getByTestId('todo-priority-checkbox')
    .click();
  await expect(page.getByTestId('todo-row').filter({ hasText: doneTitle })).toHaveCount(0, { timeout: 10_000 });

  // Give the second to-do an overdue due date so it shows up in Shutdown Ritual rollover.
  await page.getByTestId('todo-row').filter({ hasText: overdueTitle }).getByTestId('todo-title').click();
  const detailEditor = page.getByTestId('todo-editor');
  await waitOpacitySettled(detailEditor);
  await detailEditor.getByRole('textbox', { name: 'Ngày đến hạn' }).fill('01/10/2025');
  await detailEditor.getByRole('button', { name: 'Lưu', exact: true }).click();
  await expect(detailEditor).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTestId('todo-group-overdue')).toBeVisible();

  await test.step('Step 1: Start Wave 17C Pomodoro Focus Bar and exit cleanly', async () => {
    await page.getByTestId('my-work-more-menu-trigger').click();
    await page.getByTestId('my-work-toolbar-focus-btn').click();
    const focusBar = page.getByTestId('my-work-focus-bar');
    await expect(focusBar).toBeVisible({ timeout: 10_000 });
    await expect(focusBar).toContainText(/\d{2}:\d{2}/);
    await focusBar.getByTestId('my-work-focus-close-btn').click();
    await expect(focusBar).toHaveCount(0);
  });

  await test.step('Step 2: End-of-Day Shutdown Ritual - done summary, batch rollover, Top 3, standup copy & WCAG audit', async () => {
    await page.getByTestId('my-work-more-menu-trigger').click();
    await page.getByTestId('my-work-shutdown-btn').click();
    const modal = page.getByTestId('my-work-shutdown-modal');
    await waitOpacitySettled(modal);

    await expect(modal.getByTestId('shutdown-done-count')).toContainText('1');
    await expect(modal.getByTestId('shutdown-done-list')).toContainText(doneTitle);
    await expect(modal.getByTestId('shutdown-rollover-list')).toContainText(overdueTitle);
    await expect(modal.getByTestId('shutdown-top3-list')).toContainText(overdueTitle);

    const standupBox = modal.getByTestId('shutdown-standup-textarea');
    await expect(standupBox).toHaveValue(/Hôm nay:/);
    await modal.getByTestId('shutdown-copy-standup-btn').click();
    await expect(modal.getByTestId('shutdown-copy-status')).toBeVisible();

    const modalAxeProblems = await runAxeAudit(page, 'desktop-light-shutdown-modal', false);
    expect(modalAxeProblems).toEqual([]);

    await modal.getByTestId('shutdown-rollover-submit').click();
    await expect(modal.getByTestId('shutdown-rollover-applied-badge')).toBeVisible({ timeout: 10_000 });

    await modal.getByTestId('shutdown-close-btn').click();
    await expect(modal).toBeHidden({ timeout: 10_000 });
    await expect(page.getByTestId('todo-group-overdue')).toHaveCount(0, { timeout: 10_000 });
  });

  await test.step('Step 3: 360px mobile light/dark zero overflow and WCAG 2.2 AA audit', async () => {
    const problems: string[] = [];
    await page.setViewportSize({ width: 360, height: 800 });

    await applyThemeAndGoto(page, myWorkPath, 'light');
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-360-light')));
    problems.push(...(await runAxeAudit(page, 'mobile-360-light', true)));

    await applyThemeAndGoto(page, myWorkPath, 'dark');
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-360-dark')));
    problems.push(...(await runAxeAudit(page, 'mobile-360-dark', true)));

    expect(problems).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
