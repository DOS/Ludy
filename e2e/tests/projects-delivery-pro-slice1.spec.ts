// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 12 Slice 1 (#6486, ADR-0065):
// Project-scoped Saved Views, multi-label + priority sort, Shift+click / Escape bulk multi-select & atomic bulk_update,
// across light/dark themes and 360px mobile viewport with WCAG 2.2 AA axe checks.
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

test('saved views, multi-label filter, priority sort, and atomic bulk update on Board and List (#6486)', async ({ page }) => {
  test.setTimeout(180_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-dp-s1'));
  const slug = await createOrg(page, 'Delivery Pro Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Delivery Sprint');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // Create 2 labels
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-labels-button').click();
  for (const labelName of ['Frontend', 'Backend']) {
    await page.getByTestId('project-label-name-input').fill(labelName);
    await page.getByTestId('project-label-create-submit').click();
    await expect(page.getByText(labelName)).toBeVisible();
  }
  await page.keyboard.press('Escape');

  // Add 3 tasks (first from empty onboarding canvas, next 2 via quick-add)
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Task Alpha');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  for (const title of ['Task Beta', 'Task Gamma']) {
    await page.getByTestId('quick-add-todo').click();
    const form = page.getByTestId('quick-add-form-todo');
    await form.getByLabel('Tên việc').fill(title);
    await form.getByRole('button', { name: 'Thêm', exact: true }).click();
    await expect(form).toBeHidden();
  }

  // Shift+click range selection across all 3 cards and atomic bulk update
  const checkboxes = page.locator('[data-testid="project-board"] [data-testid="task-bulk-select"]');
  await expect(checkboxes).toHaveCount(3);
  await checkboxes.first().click();
  await checkboxes.last().click({ modifiers: ['Shift'] });

  const bulkBar = page.getByTestId('project-bulk-action-bar');
  await expect(bulkBar).toBeVisible();
  await expect(page.getByTestId('project-bulk-selected-count')).toContainText('3');
  await page.getByTestId('bulk-priority-select').selectOption('urgent');
  await page.getByTestId('bulk-labels-trigger').click();
  await page.getByTestId('bulk-labels-popover').getByText('Frontend').first().click();
  await page.getByTestId('bulk-apply-button').click();
  await expect(bulkBar).toBeHidden();

  // Escape clears bulk selection on List view too
  await page.getByTestId('view-toggle-list').click();
  const listCheckbox = page.locator('[data-testid="project-list"] [data-testid="task-bulk-select"]').first();
  await listCheckbox.click();
  await expect(bulkBar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bulkBar).toBeHidden();

  const ensureFilterOpen = async () => {
    const popover = page.getByTestId('project-filter-popover');
    if (!(await popover.isVisible())) {
      await page.getByTestId('project-filter-button').click();
      await expect(popover).toBeVisible();
    }
  };
  const closeFilterIfOpen = async () => {
    const popover = page.getByTestId('project-filter-popover');
    if (await popover.isVisible()) {
      await page.keyboard.press('Escape');
      await expect(popover).toBeHidden();
    }
  };

  // Apply multi-label filter and priority sort, save as shared view, reload, and restore
  await ensureFilterOpen();
  await page.getByTestId('project-label-filter').click();
  await page.getByTestId('project-label-filter-popover').getByText('Frontend').click();
  await page.keyboard.press('Escape');
  await ensureFilterOpen();
  await page.getByTestId('task-filter-sort').selectOption('priority:desc');

  await page.getByTestId('project-saved-view-save').click();
  await page.getByTestId('project-saved-view-name-input').fill('Frontend Priority List');
  await page.getByTestId('project-saved-view-share-checkbox').check();
  await page.getByTestId('project-saved-view-submit').click();
  await expect(page.getByTestId('project-saved-views-bar')).toContainText('Frontend Priority List');

  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.getByTestId('view-toggle-board').click();
  await ensureFilterOpen();
  await page.getByTestId('project-saved-views-bar').getByRole('tab', { name: /Frontend Priority List/ }).click();
  await expect(page.getByTestId('view-toggle-list')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('task-filter-sort')).toHaveValue('priority:desc');

  // Reset to All and add a 4th task so we have distinct (priority, issueType) pairs for #6508
  await page.getByTestId('project-saved-view-all').click();
  await closeFilterIfOpen();
  await expect(page.getByTestId('project-board')).toBeVisible();
  await page.getByTestId('quick-add-todo').click();
  const deltaForm = page.getByTestId('quick-add-form-todo');
  await deltaForm.getByLabel('Tên việc').fill('Task Delta');
  await deltaForm.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(deltaForm).toBeHidden();

  const boardCard = (title: string) =>
    page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', { hasText: title });

  const setMetaViaBulk = async (
    title: string,
    priority: 'urgent' | 'high' | 'low',
    priorityLabel: string,
    issueType: 'bug' | 'feature' | 'improvement',
    issueTypeLabel: string,
  ) => {
    await boardCard(title).getByTestId('task-bulk-select').click();
    await expect(bulkBar).toBeVisible();
    await page.getByTestId('bulk-priority-select').selectOption(priority);
    await page.getByTestId('bulk-issue-type-select').selectOption(issueType);
    await page.getByTestId('bulk-apply-button').click();
    await expect(bulkBar).toBeHidden();
    await expect(boardCard(title).getByTestId('task-priority-badge')).toContainText(priorityLabel);
    await expect(boardCard(title).getByTestId('task-issue-type-badge')).toContainText(issueTypeLabel);
  };

  await setMetaViaBulk('Task Alpha', 'high', 'Cao', 'bug', 'Lỗi');
  await setMetaViaBulk('Task Beta', 'urgent', 'Khẩn cấp', 'feature', 'Tính năng');
  await setMetaViaBulk('Task Gamma', 'low', 'Thấp', 'improvement', 'Cải tiến');
  await setMetaViaBulk('Task Delta', 'high', 'Cao', 'improvement', 'Cải tiến');

  const boardCards = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]');
  await expect(boardCards).toHaveCount(4);

  // Single-value priority + issueType saved view continues to work with zero regression
  await ensureFilterOpen();
  await page.getByTestId('project-priority-filter').click();
  await page.getByTestId('project-priority-option-high').click();
  await page.keyboard.press('Escape');
  await ensureFilterOpen();
  await expect(page.getByTestId('project-priority-filter')).toContainText('Cao');

  await page.getByTestId('project-issue-type-filter').click();
  await page.getByTestId('project-issue-type-option-bug').click();
  await page.keyboard.press('Escape');
  await ensureFilterOpen();
  await expect(page.getByTestId('project-issue-type-filter')).toContainText('Lỗi');

  await expect(boardCards).toHaveCount(1);
  await expect(boardCards.first()).toContainText('Task Alpha');

  await page.getByTestId('project-saved-view-save').click();
  await page.getByTestId('project-saved-view-name-input').fill('Single High Bug');
  await page.getByTestId('project-saved-view-submit').click();
  await expect(page.getByTestId('project-saved-views-bar').getByRole('tab', { name: 'Single High Bug' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByTestId('project-saved-view-update')).toBeHidden();

  // Multi-value priorities (urgent, high) and issueTypes (bug, feature) filter + saved view round-trip (#6508)
  await page.getByTestId('project-saved-view-all').click();
  await expect(boardCards).toHaveCount(4);

  await ensureFilterOpen();
  await page.getByTestId('project-priority-filter').click();
  await page.getByTestId('project-priority-option-urgent').click();
  await page.getByTestId('project-priority-option-high').click();
  await page.keyboard.press('Escape');
  await ensureFilterOpen();
  await expect(page.getByTestId('project-priority-filter')).toContainText('Độ ưu tiên (2)');

  await page.getByTestId('project-issue-type-filter').click();
  await page.getByTestId('project-issue-type-option-bug').click();
  await page.getByTestId('project-issue-type-option-feature').click();
  await page.keyboard.press('Escape');
  await ensureFilterOpen();
  await expect(page.getByTestId('project-issue-type-filter')).toContainText('Loại việc (2)');

  await expect(boardCards).toHaveCount(2);
  await expect(boardCard('Task Alpha')).toBeVisible();
  await expect(boardCard('Task Beta')).toBeVisible();

  await page.getByTestId('project-saved-view-save').click();
  await page.getByTestId('project-saved-view-name-input').fill('Multi Priority Type');
  await page.getByTestId('project-saved-view-submit').click();
  const multiTab = page.getByTestId('project-saved-views-bar').getByRole('tab', { name: 'Multi Priority Type' });
  await expect(multiTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('project-saved-view-update')).toBeHidden();

  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(boardCards).toHaveCount(4);

  await ensureFilterOpen();
  await page.getByTestId('project-saved-views-bar').getByRole('tab', { name: 'Multi Priority Type' }).click();
  await expect(boardCards).toHaveCount(2);
  await expect(boardCard('Task Alpha')).toBeVisible();
  await expect(boardCard('Task Beta')).toBeVisible();
  await expect(page.getByTestId('project-priority-filter')).toContainText('Độ ưu tiên (2)');
  await expect(page.getByTestId('project-issue-type-filter')).toContainText('Loại việc (2)');
  await expect(page.getByTestId('project-saved-view-update')).toBeHidden();

  // Verify both priority checkboxes and both issue type checkboxes were losslessly restored
  await page.getByTestId('project-priority-filter').click();
  await expect(page.getByTestId('project-priority-option-urgent')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('project-priority-option-high')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('project-priority-option-low')).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');

  await ensureFilterOpen();
  await page.getByTestId('project-issue-type-filter').click();
  await expect(page.getByTestId('project-issue-type-option-bug')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('project-issue-type-option-feature')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('project-issue-type-option-improvement')).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');

  // Re-save after updating sort and confirm multi-value filters remain intact across reload
  await ensureFilterOpen();
  await page.getByTestId('task-filter-sort').selectOption('priority:desc');
  await expect(page.getByTestId('project-saved-view-update')).toBeVisible();
  await page.getByTestId('project-saved-view-update').click();
  await expect(page.getByTestId('project-saved-view-update')).toBeHidden();

  await page.reload();
  await page.waitForLoadState('networkidle');
  await ensureFilterOpen();
  await page.getByTestId('project-saved-views-bar').getByRole('tab', { name: 'Multi Priority Type' }).click();
  await expect(boardCards).toHaveCount(2);
  await expect(page.getByTestId('project-priority-filter')).toContainText('Độ ưu tiên (2)');
  await expect(page.getByTestId('project-issue-type-filter')).toContainText('Loại việc (2)');
  await expect(page.getByTestId('task-filter-sort')).toHaveValue('priority:desc');

  // Re-verify single-value saved view still restores cleanly too
  await page.getByTestId('project-saved-views-bar').getByRole('tab', { name: 'Single High Bug' }).click();
  await expect(boardCards).toHaveCount(1);
  await expect(page.getByTestId('project-priority-filter')).toContainText('Cao');
  await expect(page.getByTestId('project-issue-type-filter')).toContainText('Lỗi');
  await expect(page.getByTestId('project-saved-view-update')).toBeHidden();
  await closeFilterIfOpen();

  // Light, dark, and 360px mobile accessibility audits
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, projectPath, 'light')));
  problems.push(...(await auditScreen(page, projectPath, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, projectPath, 'light')));

  // Verify 360px mobile touch targets (>= 44px) and open filter popover WCAG/overflow compliance
  const filterBtn = page.getByTestId('project-filter-button');
  const filterBtnBox = await filterBtn.boundingBox();
  expect(filterBtnBox && filterBtnBox.height >= 44).toBe(true);
  await filterBtn.click();
  await expect(page.getByTestId('project-filter-popover')).toBeVisible();

  const priorityTrigger = page.getByTestId('project-priority-filter');
  const issueTypeTrigger = page.getByTestId('project-issue-type-filter');
  const priorityBox = await priorityTrigger.boundingBox();
  const issueTypeBox = await issueTypeTrigger.boundingBox();
  expect(priorityBox && priorityBox.height >= 44).toBe(true);
  expect(issueTypeBox && issueTypeBox.height >= 44).toBe(true);

  await priorityTrigger.click();
  const priorityPopover = page.getByTestId('project-priority-filter-popover');
  await expect(priorityPopover).toBeVisible();
  const optionRowBox = await priorityPopover.locator('label').first().boundingBox();
  expect(optionRowBox && optionRowBox.height >= 44).toBe(true);
  const mobileWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  expect(mobileWidths.page).toBeLessThanOrEqual(mobileWidths.view);
  const popoverWcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(popoverWcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')).toEqual([]);
  await page.keyboard.press('Escape');

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
