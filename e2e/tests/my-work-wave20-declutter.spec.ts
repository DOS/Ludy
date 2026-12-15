// SPDX-License-Identifier: AGPL-3.0-only
// Wave 20 Slice 1 (#9018, Refs #9017): Playwright E2E + Axe WCAG 2.2 AA verification for
// decluttered /my-work (2-row chrome, Streak popover, unified Filters popover & chips,
// overflow menu & live Focus pill, focus-revealed Quick Add hint, single borderless table,
// accessible hover/focus actions, 1440px & 375px mobile touch targets & zero overflow).
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const STRUCTURE_RULES = ['landmark-one-main', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitSettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function auditViewport(page: Page, label: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const problems: string[] = [];
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (overflow.scrollWidth > overflow.innerWidth + 1) {
    problems.push(`${label} (${theme}): horizontal overflow ${overflow.scrollWidth}px > ${overflow.innerWidth}px`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label} (${theme}): ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 2).join(', ')}`);
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label} (${theme}): ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 2).join(', ')}`);
  }

  return problems;
}

test('Wave 20 Slice 1: /my-work 2-row chrome, unified Filters, borderless table, hover actions & WCAG 2.2 AA (#9018)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto('/');
  await signInNewUser(page, newEmail('w20-declutter'));
  const slug = await createOrg(page, 'Wave 20 Declutter Co');
  const myWorkPath = `/${slug}/my-work`;

  await page.goto(myWorkPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

  // Seed a completed item for Streak, an overdue P1 item tagged #thue, and a normal today item.
  const quickAdd = page.getByTestId('todo-quick-add-input');
  await quickAdd.fill('Việc xong hôm nay');
  await quickAdd.press('Enter');
  const doneRow = page.getByTestId('todo-row').filter({ hasText: 'Việc xong hôm nay' });
  await expect(doneRow).toBeVisible();
  await doneRow.getByTestId('todo-priority-checkbox').click();
  await expect(doneRow).toHaveCount(0);

  await quickAdd.fill('Hóa đơn quá hạn !p1 #thue');
  await quickAdd.press('Enter');
  const overdueRow = page.getByTestId('todo-row').filter({ hasText: 'Hóa đơn quá hạn' });
  await expect(overdueRow).toBeVisible();
  await overdueRow.getByTestId('todo-title').click();
  const editor = page.getByTestId('todo-editor');
  await waitSettled(editor);
  await editor.getByRole('textbox', { name: 'Ngày đến hạn' }).fill('01/10/2025');
  await editor.getByRole('button', { name: 'Lưu', exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(page.getByTestId('todo-group-overdue')).toBeVisible();

  await quickAdd.fill('Kiểm tra kế hoạch tuần');
  await quickAdd.press('Enter');
  const plainRow = page.getByTestId('todo-row').filter({ hasText: 'Kiểm tra kế hoạch tuần' });
  await expect(plainRow).toBeVisible();

  await test.step('Desktop 1440px: 2-row chrome & progressive disclosure parity', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });

    // Decluttered regions removed from default open view.
    await expect(page.getByTestId('my-work-lists-sidebar')).toHaveCount(0);
    await expect(page.getByTestId('my-work-smart-filters-strip')).toHaveCount(0);
    await expect(page.getByTestId('my-work-streak-card')).toHaveCount(0);
    await expect(page.getByTestId('overdue-bulk-bar')).toHaveCount(0);
    await expect(page.getByTestId('todo-overdue-actions')).toHaveCount(0);
    await expect(page.getByTestId('my-work-day-strip')).toHaveCount(0);
    await expect(page.getByTestId('my-work-active-filter-chips')).toHaveCount(0);

    // Header row and Workbar row fit inside <= 2 horizontal chrome rows on 1440px desktop.
    const chromeMetrics = await page.evaluate(() => {
      const header = document.querySelector('[data-testid="my-work-header"]');
      const workbar = document.querySelector('[data-testid="my-work-workbar"]');
      const countRows = (el: Element | null) => {
        if (!el) return 0;
        const buttons = Array.from(el.querySelectorAll('h1, button, input'));
        const visibleTops = new Set(
          buttons
            .map((node) => node.getBoundingClientRect())
            .filter((r) => r.width > 0 && r.height > 0)
            .map((r) => Math.round(r.top / 16)),
        );
        return visibleTops.size;
      };
      return {
        headerTop: header?.getBoundingClientRect().top ?? 0,
        workbarTop: workbar?.getBoundingClientRect().top ?? 0,
        headerRows: countRows(header),
        workbarRows: countRows(workbar),
      };
    });
    expect(chromeMetrics.headerRows).toBeLessThanOrEqual(2);
    expect(chromeMetrics.workbarRows).toBeLessThanOrEqual(2);
    expect(chromeMetrics.workbarTop).toBeGreaterThan(chromeMetrics.headerTop);
  });

  await test.step('Streak pill popover + Shutdown modal streak + overflow menu + live Focus pill', async () => {
    await page.getByTestId('my-work-streak-pill').click();
    const streakPopover = page.getByTestId('my-work-streak-popover');
    await waitSettled(streakPopover);
    await expect(streakPopover.getByTestId('my-work-streak-card')).toBeVisible();
    await streakPopover.getByTestId('my-work-streak-shutdown-btn').click();
    const shutdownModal = page.getByTestId('my-work-shutdown-modal');
    await waitSettled(shutdownModal);
    await expect(shutdownModal.getByTestId('my-work-streak-card')).toBeVisible();
    await shutdownModal.getByTestId('shutdown-close-btn').click();
    await expect(shutdownModal).toBeHidden();

    // Overflow menu has Focus (idle), Shutdown, New List, Import CSV, ICS Feed, Shortcuts.
    await page.getByTestId('my-work-more-menu-trigger').click();
    const menu = page.getByTestId('my-work-more-menu');
    await waitSettled(menu);
    await expect(menu.getByTestId('my-work-shutdown-btn')).toBeVisible();
    await expect(menu.getByTestId('new-list-button')).toBeVisible();
    await expect(menu.getByTestId('my-work-import-csv-btn')).toBeVisible();
    await expect(menu.getByTestId('my-work-ics-feed-btn')).toBeVisible();
    await expect(menu.getByTestId('my-work-shortcuts-button')).toBeVisible();
    await menu.getByTestId('my-work-toolbar-focus-btn').click();

    // Active Focus session surfaces live pill in header & hides idle Focus item in overflow menu.
    await expect(page.locator('[data-testid="my-work-toolbar-focus-btn"][data-focus-live="true"]')).toBeVisible();
    await page.getByTestId('my-work-focus-bar').getByTestId('my-work-focus-close-btn').click();
    await expect(page.getByTestId('my-work-focus-bar')).toHaveCount(0);
  });

  await test.step('Unified Filters popover, inline active filter chips, and Quick Add focus-revealed hint', async () => {
    await page.getByTestId('my-work-filters-trigger').click();
    const filtersPopover = page.getByTestId('my-work-filters-popover');
    await waitSettled(filtersPopover);

    await filtersPopover.getByTestId('my-work-priority-filter').selectOption('1');
    await filtersPopover.getByTestId('tag-filter-thue').click();
    await page.keyboard.press('Escape');
    await expect(filtersPopover).toBeHidden();

    const chipsBar = page.getByTestId('my-work-active-filter-chips');
    await expect(chipsBar).toBeVisible();
    await expect(chipsBar.getByTestId('active-filter-chip-priority')).toContainText('P1');
    await expect(chipsBar.getByTestId('active-filter-chip-tag')).toContainText('#thue');
    await expect(page.getByTestId('todo-row')).toHaveCount(1);

    await chipsBar.getByTestId('clear-filters-button').click();
    await expect(page.getByTestId('my-work-active-filter-chips')).toHaveCount(0);
    await expect(page.getByTestId('todo-row')).toHaveCount(2);

    // Quick Add hint starts sr-only when blurred and reveals cleanly on focus.
    const hint = page.getByTestId('quick-add-hint');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
    const blurredHintBox = await hint.boundingBox();
    expect((blurredHintBox?.height ?? 0) <= 2).toBe(true);
    await quickAdd.focus();
    const focusedHintBox = await hint.boundingBox();
    expect((focusedHintBox?.height ?? 0) >= 12).toBe(true);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
  });

  await test.step('Single borderless sticky table & hover/focus-revealed row actions + Upcoming & Calendar tabs', async () => {
    await expect(page.getByTestId('my-work-table')).toHaveCount(1);
    await expect(page.getByTestId('my-work-table-header')).toHaveCount(1);
    await expect(page.getByTestId('my-work-workspace').locator('[data-slot="card"]')).toHaveCount(0);

    const rowActions = plainRow.getByTestId('todo-row-actions');
    await expect.poll(() => rowActions.evaluate((el) => getComputedStyle(el).opacity)).toBe('0');
    await plainRow.hover();
    await expect.poll(() => rowActions.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    await page.mouse.move(0, 0);
    await plainRow.getByTestId('todo-timeblock-trigger').focus();
    await expect.poll(() => rowActions.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');

    // Upcoming tab reveals MyWorkDayStrip cleanly; Calendar tab shows compact collapsed Sync badge.
    await page.getByTestId('my-work-tab-upcoming').click();
    await expect(page.getByTestId('my-work-day-strip')).toBeVisible();
    await page.getByTestId('my-work-tab-calendar').click();
    await expect(page.getByTestId('calendar-sync-status-trigger')).toBeVisible();
    await page.getByTestId('my-work-tab-open').click();
  });

  await test.step('1440px desktop & 375px mobile touch targets, 0 horizontal overflow, and 0 Axe WCAG 2.2 AA violations (light & dark)', async () => {
    const problems: string[] = [];

    await page.setViewportSize({ width: 1440, height: 900 });
    problems.push(...(await auditViewport(page, 'desktop-1440', 'light')));
    problems.push(...(await auditViewport(page, 'desktop-1440', 'dark')));

    await page.setViewportSize({ width: 375, height: 812 });
    problems.push(...(await auditViewport(page, 'mobile-375', 'light')));

    // Verify >=44px mobile touch targets, mobile list selector visible, and row actions always visible on <md touch screens.
    await expect(page.getByTestId('my-work-mobile-list-bar')).toBeVisible();
    for (const id of [
      'my-work-streak-pill',
      'my-work-display-trigger',
      'my-work-more-menu-trigger',
      'my-work-filters-trigger',
      'my-work-tab-open',
      'my-work-mobile-new-list-btn',
    ]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box?.height ?? 0, `mobile touch target ${id}`).toBeGreaterThanOrEqual(43.5);
    }
    const mobileRowActionsOpacity = await page
      .getByTestId('todo-row-actions')
      .first()
      .evaluate((el) => getComputedStyle(el).opacity);
    expect(mobileRowActionsOpacity).toBe('1');

    problems.push(...(await auditViewport(page, 'mobile-375', 'dark')));

    expect(problems, `Wave 20 audit issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
