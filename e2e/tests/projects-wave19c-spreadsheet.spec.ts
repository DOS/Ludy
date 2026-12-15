// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 19C Slice 2 (#8919, Refs #8915):
//   1) Switch to Table view via toolbar button and `t` keyboard shortcut
//   2) Sort columns & toggle columns in Column Picker with localStorage persistence across reload + Reset
//   3) Inline edit Title, Status, Priority, Due Date, and Money Custom Field -> reload & verify DB persistence + decimal.js footer rollups
//   4) Create task via bottom inline quick-add row (+ Thêm công việc) & verify persistence
//   5) Row selection checkboxes wired into ProjectBulkActionBar
//   6) Save & restore a `table` saved view
//   7) Export CSV from toolbar button
//   8) Axe WCAG 2.2 AA (0 serious/critical), >=44px mobile touch targets, and 0 page horizontal overflow at 1440px & 375px in light & dark themes
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function createProjectViaUi(page: Page, slug: string, name: string): Promise<{ path: string; id: string }> {
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án', { exact: true }).fill(name);
  await createDialog.getByLabel('Tên dự án', { exact: true }).press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const path = new URL(page.url()).pathname;
  const id = path.split('/').at(-1) ?? '';
  return { path, id };
}

async function createTaskViaHeaderDialog(page: Page, title: string): Promise<void> {
  await page.getByTestId('project-header-add-task-button').click();
  const dialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(dialog);
  await dialog.getByTestId('project-header-add-task-title').fill(title);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 10_000 });
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view + 2) {
    problems.push(`${label}: page horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`);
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

test('Wave 19C Slice 2: Project Spreadsheet (Table) view E2E + WCAG 2.2 AA (#8919)', async ({ page }) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('projects-w19c-table');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 19C Spreadsheet Co');
  const project = await createProjectViaUi(page, slug, 'Kế hoạch quý IV');

  // Create a Money custom field so Table view exercises custom field column, inline edit, and decimal.js rollups.
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-settings-button').click();
  await page.getByTestId('open-custom-fields-settings-button').click();
  const cfDialog = page.getByTestId('project-custom-fields-dialog');
  await waitOpacitySettled(cfDialog);
  await cfDialog.getByTestId('custom-field-create-name').fill('Ngân sách');
  await cfDialog.getByTestId('custom-field-create-type').selectOption('money');
  await cfDialog.getByTestId('custom-field-create-submit').click();
  await expect(cfDialog).toContainText('Ngân sách');
  await page.keyboard.press('Escape');
  await expect(cfDialog).toBeHidden();

  const taskAlpha = 'Alpha báo giá khách hàng';
  const taskBeta = 'Beta chốt hợp đồng';
  await createTaskViaHeaderDialog(page, taskAlpha);
  await createTaskViaHeaderDialog(page, taskBeta);

  await test.step('Step 1: Switch to Table view via toolbar button and `t` shortcut', async () => {
    await page.getByTestId('view-toggle-table').click();
    await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();
    await expect(page).toHaveURL(/view=table/);

    // Switch back to Board with `b`, then to Table with `t`.
    await page.locator('h1').click();
    await page.keyboard.press('b');
    await expect(page.getByTestId('project-board')).toBeVisible();
    await page.keyboard.press('t');
    await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();
  });

  await test.step('Step 2: Sort columns & toggle Column Picker with localStorage persistence + Reset', async () => {
    // Sort by Title descending -> Beta comes before Alpha.
    const titleSortBtn = page.getByTestId('spreadsheet-sort-title');
    await titleSortBtn.click(); // asc
    await expect(page.getByTestId('spreadsheet-th-title')).toHaveAttribute('aria-sort', 'ascending');
    await titleSortBtn.click(); // desc
    await expect(page.getByTestId('spreadsheet-th-title')).toHaveAttribute('aria-sort', 'descending');
    const firstRowText = await page.locator('tbody tr[data-testid^="spreadsheet-row-"]').first().innerText();
    expect(firstRowText).toContain(taskBeta);

    // Clear sort.
    await page.getByTestId('spreadsheet-clear-sort').click();
    await expect(page.getByTestId('spreadsheet-th-title')).toHaveAttribute('aria-sort', 'none');

    // Toggle `key` column on and hide `milestone` via Display popover, reload and verify persistence.
    await page.getByTestId('project-display-button').click();
    const picker = page.getByTestId('spreadsheet-columns-picker');
    await waitOpacitySettled(picker);
    await picker.getByTestId('spreadsheet-col-toggle-key').click();
    await picker.getByTestId('spreadsheet-col-toggle-milestone').click();
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();

    await expect(page.getByTestId('spreadsheet-th-key')).toBeVisible();
    await expect(page.getByTestId('spreadsheet-th-milestone')).toHaveCount(0);

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();
    await expect(page.getByTestId('spreadsheet-th-key')).toBeVisible();
    await expect(page.getByTestId('spreadsheet-th-milestone')).toHaveCount(0);

    // Reset columns back to defaults inside Display popover.
    await page.getByTestId('project-display-button').click();
    await waitOpacitySettled(picker);
    await picker.getByTestId('spreadsheet-columns-reset').click();
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
    await expect(page.getByTestId('spreadsheet-th-key')).toHaveCount(0);
    await expect(page.getByTestId('spreadsheet-th-milestone')).toBeVisible();
  });

  await test.step('Step 3: Inline edit Status, Priority, Due Date, and Money Custom Field -> reload & verify persistence + rollups', async () => {
    const alphaRow = page.locator('tbody tr[data-testid^="spreadsheet-row-"]', { hasText: taskAlpha }).first();
    await expect(alphaRow).toBeVisible();
    const alphaId = await alphaRow.getAttribute('data-task-id');
    expect(alphaId).toBeTruthy();

    // Edit Status -> in_progress.
    await alphaRow.getByTestId(`spreadsheet-status-cell-${alphaId}`).click();
    const statusPopover = page.getByTestId(`spreadsheet-status-popover-${alphaId}`);
    await waitOpacitySettled(statusPopover);
    await statusPopover.locator('[data-status="in_progress"]').first().click();
    await expect(statusPopover).toBeHidden();
    await expect(alphaRow).toHaveAttribute('data-task-status', 'in_progress', { timeout: 10_000 });

    // Edit Priority -> high.
    await alphaRow.getByTestId('task-priority-badge').click();
    const priorityPopover = page.getByTestId('inline-priority-popover');
    await waitOpacitySettled(priorityPopover);
    await priorityPopover.getByTestId('inline-priority-option-high').click();
    await expect(priorityPopover).toBeHidden();
    await expect(alphaRow.getByTestId('task-priority-badge')).toContainText('Cao');

    // Edit Due Date -> 2027-06-15.
    await alphaRow.getByTestId('task-due-badge').click();
    const duePopover = page.getByTestId('inline-due-popover');
    await waitOpacitySettled(duePopover);
    await duePopover.getByTestId('inline-due-input').fill('2027-06-15');
    await duePopover.getByTestId('inline-due-save').click();
    await expect(duePopover).toBeHidden();
    await expect(alphaRow.getByTestId('task-due-badge')).not.toHaveAttribute('data-empty', 'true');

    // Edit Money custom field -> 1500000 VND.
    const cfCellTrigger = alphaRow.locator(`[data-testid^="spreadsheet-cf-cell-${alphaId}-"]`).first();
    await cfCellTrigger.click();
    const cfPopover = page.locator(`[data-testid^="spreadsheet-cf-popover-${alphaId}-"]`).first();
    await waitOpacitySettled(cfPopover);
    await cfPopover.locator('[data-testid^="custom-field-input-"]').fill('1500000');
    await cfPopover.locator(`[data-testid^="spreadsheet-cf-save-${alphaId}-"]`).click();
    await expect(cfPopover).toBeHidden();
    await expect(alphaRow).toContainText('1,500,000 VND');

    // Reload and verify all edits persisted in DB + footer rollup renders exact decimal total.
    await page.reload();
    await page.waitForLoadState('networkidle');
    const reloadedAlpha = page.locator(`tr[data-testid="spreadsheet-row-${alphaId}"]`);
    await expect(reloadedAlpha).toHaveAttribute('data-task-status', 'in_progress');
    await expect(reloadedAlpha.getByTestId('task-priority-badge')).toContainText('Cao');
    await expect(reloadedAlpha).toContainText('1,500,000 VND');
    await expect(page.getByTestId('spreadsheet-footer-summary')).toContainText('1,500,000 VND');
  });

  await test.step('Step 4: Quick-add row creates task inline & bulk selection opens ProjectBulkActionBar', async () => {
    const quickTitle = 'Gamma tạo trực tiếp từ bảng';
    const quickInput = page.getByTestId('spreadsheet-quick-add-input');
    await quickInput.fill(quickTitle);
    await quickInput.press('Enter');
    await expect(page.locator('tbody tr[data-testid^="spreadsheet-row-"]', { hasText: quickTitle })).toBeVisible({
      timeout: 10_000,
    });
    await expect(quickInput).toHaveValue('');

    // Select all visible tasks -> ProjectBulkActionBar appears -> clear selection.
    await page.getByTestId('spreadsheet-select-all').click();
    await expect(page.getByTestId('project-bulk-action-bar')).toBeVisible();
    await page.getByTestId('bulk-clear-button').click();
    await expect(page.getByTestId('project-bulk-action-bar')).toBeHidden();
  });

  await test.step('Step 5: Save and restore a `table` saved view & export CSV', async () => {
    await page.getByTestId('project-filter-button').click();
    const filterPopover = page.getByTestId('project-filter-popover');
    await waitOpacitySettled(filterPopover);
    await filterPopover.getByTestId('project-saved-view-save').click();
    await filterPopover.getByTestId('project-saved-view-name-input').fill('Bảng tổng hợp');
    await filterPopover.getByTestId('project-saved-view-submit').click();
    await expect(filterPopover.getByTestId('project-saved-views-bar')).toContainText('Bảng tổng hợp');
    await page.keyboard.press('Escape');
    await expect(filterPopover).toBeHidden();

    // Switch to Board, then click the saved view quick pill -> restores Table view!
    await page.getByTestId('view-toggle-board').click();
    await expect(page.getByTestId('project-board')).toBeVisible();
    await page.getByTestId('project-quick-saved-views').getByRole('button', { name: 'Bảng tổng hợp' }).click();
    await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();

    // Export CSV via toolbar button.
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('project-export-csv-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.csv$/);
  });

  await test.step('Step 6: Desktop (1440px) and Mobile (375px) Axe WCAG 2.2 AA, >=44px touch targets, and 0 overflow in light & dark', async () => {
    const problems: string[] = [];
    const tablePath = `${project.path}?view=table`;

    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await applyThemeAndGoto(page, tablePath, theme);
      await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}`, true)));

      await page.setViewportSize({ width: 375, height: 812 });
      await applyThemeAndGoto(page, tablePath, theme);
      await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}`, false)));

      // Verify >= 44px touch targets on key mobile controls.
      const displayBtnBox = await page.getByTestId('project-display-button').boundingBox();
      expect(displayBtnBox && displayBtnBox.height >= 44).toBe(true);
      await page.getByTestId('project-display-button').click();
      const mobilePicker = page.getByTestId('spreadsheet-columns-picker');
      await waitOpacitySettled(mobilePicker);
      const colToggleLabelBox = await mobilePicker
        .locator('label', { has: mobilePicker.getByTestId('spreadsheet-col-toggle-title') })
        .boundingBox();
      expect(colToggleLabelBox && colToggleLabelBox.height >= 44).toBe(true);
      await page.keyboard.press('Escape');
      const quickAddBox = await page.getByTestId('spreadsheet-quick-add-input').boundingBox();
      expect(quickAddBox && quickAddBox.height >= 44).toBe(true);
      const tableTabBox = await page.getByTestId('view-toggle-table').boundingBox();
      expect(tableTabBox && tableTabBox.height >= 44).toBe(true);
    }

    expect(problems).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
