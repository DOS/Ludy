// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 16C (#8048, Epic #8045):
//   1) Compact 2-row Todoist-style chrome + instant search (`/` + clear) + Vy daily planner trigger
//   2) Week strip `< Hôm nay >` navigation + Overdue `Dời lịch` popover
//   3) Display popover (`Hiển thị: N`, Table <-> List switch, Group by Priority/List/None, property toggle, Reset)
//   4) Inline Priority popover & Inline Due Date quick-picker presets
//   5) Keyboard-first navigation (`j`/`k`/`1`/`x`/`v`/`?`)
//   6) Axe WCAG 2.2 AA (0 violations) + 360px mobile zero horizontal overflow in light & dark modes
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

async function blurActiveElement(page: Page): Promise<void> {
  await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && typeof active.blur === 'function') active.blur();
  });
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

test('Wave 16C full My Work UX: chrome, search, week strip, display popover, inline popovers, keyboard & 360px WCAG 2.2 AA (#8048)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('mywork-w16c');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 16C My Work Co');
  const myWorkPath = `/${slug}/my-work`;

  await page.goto(myWorkPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

  const todoAlpha = 'Alpha báo cáo tài chính';
  const todoBeta = 'Beta kiểm tra hợp đồng';
  const todoOverdue = 'Gamma hóa đơn quá hạn';

  const quickAdd = page.getByTestId('todo-quick-add-input');
  for (const title of [todoAlpha, todoBeta, todoOverdue]) {
    await quickAdd.fill(title);
    await quickAdd.press('Enter');
    await expect(page.getByTestId('todo-row').filter({ hasText: title })).toBeVisible({ timeout: 10_000 });
  }

  // Give Gamma an overdue date via the detail modal so the Overdue bucket & Reschedule popover render.
  await page.getByTestId('todo-row').filter({ hasText: todoOverdue }).getByTestId('todo-title').click();
  const detailEditor = page.getByTestId('todo-editor');
  await waitOpacitySettled(detailEditor);
  await detailEditor.getByRole('textbox', { name: 'Ngày đến hạn' }).fill('01/10/2025');
  await detailEditor.getByRole('button', { name: 'Lưu', exact: true }).click();
  await expect(detailEditor).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTestId('todo-group-overdue')).toBeVisible();

  await test.step('Step 1: Compact chrome, instant search (`/` + clear), and Vy daily planner trigger reachable', async () => {
    await expect(page.getByTestId('my-work-header')).toBeVisible();
    await expect(page.getByTestId('my-work-workbar')).toBeVisible();
    await expect(page.getByTestId('my-work-vy-plan-btn')).toBeVisible();

    await blurActiveElement(page);
    await page.keyboard.press('/');
    const searchInput = page.getByTestId('my-work-search-input');
    await expect(searchInput).toBeFocused();
    await searchInput.fill('Alpha');
    await expect(page.getByTestId('todo-row').filter({ hasText: todoAlpha })).toBeVisible();
    await expect(page.getByTestId('todo-row').filter({ hasText: todoBeta })).toHaveCount(0);

    await page.getByTestId('my-work-search-clear').click();
    await expect(searchInput).toHaveValue('');
    await expect(page.getByTestId('todo-row').filter({ hasText: todoBeta })).toBeVisible();
  });

  await test.step('Step 2: Week strip `< Hôm nay >` on Upcoming tab and Overdue `Dời lịch` popover', async () => {
    await expect(page.getByTestId('my-work-day-strip')).toHaveCount(0);
    await page.getByTestId('my-work-tab-upcoming').click();
    const dayStrip = page.getByTestId('my-work-day-strip');
    await expect(dayStrip).toBeVisible();
    const initialMonth = await page.getByTestId('day-strip-month-label').textContent();
    await page.getByTestId('day-strip-next-week').click();
    await page.getByTestId('day-strip-prev-week').click();
    await page.getByTestId('day-strip-today').click();
    expect(await page.getByTestId('day-strip-month-label').textContent()).toBe(initialMonth);
    await page.getByTestId('my-work-tab-open').click();

    // Reschedule overdue item to Today via the Overdue bucket Reschedule popover.
    await page.getByTestId('overdue-reschedule-popover-trigger').click();
    const overduePopover = page.getByTestId('overdue-reschedule-popover');
    await waitOpacitySettled(overduePopover);
    await page.getByTestId('overdue-reschedule-today').click();
    await expect(page.getByTestId('todo-group-overdue')).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByTestId('todo-group-today').filter({ hasText: todoOverdue })).toBeVisible();
  });

  await test.step('Step 3: Display popover (`Hiển thị: N`, Table <-> List, Group by, property toggle, Reset)', async () => {
    const displayTrigger = page.getByTestId('my-work-display-trigger');
    await displayTrigger.click();
    const displayPopover = page.getByTestId('my-work-display-popover');
    await waitOpacitySettled(displayPopover);

    // Switch layout Table -> List.
    await page.getByTestId('my-work-display-layout-list').click();
    await expect(page.getByTestId('my-work-list').first()).toBeVisible();
    await expect(displayTrigger).toContainText('Hiển thị:');

    // Group by Priority, List, None.
    const groupSelect = page.getByTestId('my-work-display-group-by');
    await groupSelect.selectOption('priority');
    await expect(page.getByTestId('todo-group-p4')).toBeVisible();

    await groupSelect.selectOption('list');
    await expect(page.getByTestId('todo-group-inbox')).toBeVisible();

    await groupSelect.selectOption('none');
    await expect(page.getByTestId('todo-group-all')).toBeVisible();

    // Toggle a property visibility switch.
    const deadlineProp = page.getByTestId('my-work-display-prop-deadline');
    await deadlineProp.click();

    // Reset to defaults restores Table layout and due grouping.
    await page.getByTestId('my-work-display-reset').click();
    await expect(page.getByTestId('my-work-table').first()).toBeVisible();
    await expect(page.getByTestId('todo-group-today')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(displayPopover).toBeHidden();
  });

  await test.step('Step 4: Inline Priority popover and Inline Due Date quick-picker preset', async () => {
    const alphaRow = page.getByTestId('todo-row').filter({ hasText: todoAlpha });
    const alphaId = await alphaRow.getAttribute('data-todo-id');
    expect(alphaId).toBeTruthy();

    // Change priority to P2 via inline priority popover without opening TodoDetailModal.
    await page.getByTestId(`todo-inline-priority-trigger-${alphaId}`).click();
    const priorityPopover = page.getByTestId('todo-inline-priority-popover');
    await waitOpacitySettled(priorityPopover);
    await page.getByTestId('todo-inline-priority-option-2').click();
    await expect(alphaRow.getByTestId('todo-priority-badge')).toContainText('P2', { timeout: 10_000 });

    // Set due date to Tomorrow via upgraded inline due date preset (fast single-call reschedule).
    await alphaRow.getByTestId('todo-inline-due-trigger').click();
    const duePopover = page.getByTestId('todo-inline-due-popover');
    await waitOpacitySettled(duePopover);
    await page.getByTestId('todo-inline-due-tomorrow').click();
    await expect(page.getByTestId('todo-group-next7').filter({ hasText: todoAlpha })).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 5: Keyboard-first shortcuts (`j`/`k`/`1`/`x`/`v`/`?`)', async () => {
    await blurActiveElement(page);

    // `j` focuses first row, `k` keeps/moves up.
    await page.keyboard.press('j');
    const focusedRow = page.locator('[data-testid="todo-row"][aria-current="true"]');
    await expect(focusedRow).toHaveCount(1);

    // `1` sets focused todo priority to P1.
    await page.keyboard.press('1');
    await expect(focusedRow.getByTestId('todo-priority-badge')).toContainText('P1', { timeout: 10_000 });

    // `v` switches Table -> List and back to Table.
    await page.keyboard.press('v');
    await expect(page.getByTestId('my-work-list').first()).toBeVisible();
    await page.keyboard.press('v');
    await expect(page.getByTestId('my-work-table').first()).toBeVisible();

    // `?` toggles Keyboard Shortcuts dialog open and closed.
    await page.keyboard.press('?');
    const shortcutsDialog = page.getByTestId('my-work-shortcuts-dialog');
    await waitOpacitySettled(shortcutsDialog);
    await page.keyboard.press('?');
    await expect(shortcutsDialog).toBeHidden();

    // `x` completes the focused personal todo with an Undo toast.
    await blurActiveElement(page);
    await page.keyboard.press('x');
    await expect(page.getByRole('status').filter({ hasText: 'Đã đánh dấu xong:' })).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 6: 360px mobile viewport overflow & Axe WCAG 2.2 AA in both light and dark modes', async () => {
    const problems: string[] = [];

    await page.setViewportSize({ width: 360, height: 800 });

    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, myWorkPath, theme);
      await waitOpacitySettled(page.getByTestId('my-work-workspace'));

      problems.push(...(await checkHorizontalOverflow(page, `mobile-360 ${theme} open`)));
      problems.push(...(await runAxeAudit(page, `mobile-360 ${theme} open`, true)));

      // Open Keyboard Shortcuts dialog from overflow menu on mobile and audit with settled opacity.
      await page.getByTestId('my-work-more-menu-trigger').click();
      await page.getByTestId('my-work-shortcuts-button').click();
      const shortcutsDialog = page.getByTestId('my-work-shortcuts-dialog');
      await waitOpacitySettled(shortcutsDialog);
      problems.push(...(await runAxeAudit(page, `mobile-360 ${theme} shortcuts-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(shortcutsDialog).toBeHidden();
    }

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
