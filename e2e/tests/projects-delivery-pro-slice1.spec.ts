// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 12 Slice 1 (#6486, ADR-0065):
// Project-scoped Saved Views, multi-label + priority sort, Shift+click / Escape bulk multi-select & atomic bulk_update,
// across light/dark themes and 360px mobile viewport with WCAG 2.2 AA axe checks.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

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
    await sidebar.getByRole('list', { name: 'Ứng dụng' }).getByRole('link', { name: 'Cộng tác', exact: true }).click();
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Delivery Sprint');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // Create 2 labels
  await page.getByTestId('project-labels-button').click();
  for (const labelName of ['Frontend', 'Backend']) {
    await page.getByTestId('project-label-name-input').fill(labelName);
    await page.getByTestId('project-label-create-submit').click();
    await expect(page.getByText(labelName)).toBeVisible();
  }
  await page.keyboard.press('Escape');

  // Quick-add 3 tasks
  for (const title of ['Task Alpha', 'Task Beta', 'Task Gamma']) {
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

  // Apply multi-label filter and priority sort, save as shared view, reload, and restore
  await page.getByTestId('project-label-filter').click();
  await page.getByTestId('project-label-filter-popover').getByText('Frontend').click();
  await page.keyboard.press('Escape');
  await page.getByTestId('task-filter-sort').selectOption('priority:desc');

  await page.getByTestId('project-saved-view-save').click();
  await page.getByTestId('project-saved-view-name-input').fill('Frontend Priority List');
  await page.getByTestId('project-saved-view-share-checkbox').check();
  await page.getByTestId('project-saved-view-submit').click();
  await expect(page.getByTestId('project-saved-views-bar')).toContainText('Frontend Priority List');

  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.getByTestId('view-toggle-board').click();
  await page.getByTestId('project-saved-views-bar').getByRole('tab', { name: /Frontend Priority List/ }).click();
  await expect(page.getByTestId('view-toggle-list')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('task-filter-sort')).toHaveValue('priority:desc');

  // Light, dark, and 360px mobile accessibility audits
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, projectPath, 'light')));
  problems.push(...(await auditScreen(page, projectPath, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, projectPath, 'light')));

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
