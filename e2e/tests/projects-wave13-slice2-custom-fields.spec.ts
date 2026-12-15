// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 13 Slice 2 (#6620, Refs #6617, ADR-0066 D-2):
// Project Settings -> Custom Fields manager, Task Detail typed inputs (money + safe URL validation),
// Kanban show_on_card pills, List columns, Saved Views filters.customFields persistence, atomic bulk update,
// Client Portal fail-closed show_in_portal isolation, and light/dark/360px mobile WCAG 2.2 AA audits.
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

test('custom fields end-to-end: settings, task detail, card pills, list columns, saved view, bulk, and client portal (#6620)', async ({ page, context }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w13-s2'));
  const slug = await createOrg(page, 'Custom Fields Studio');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Portal Delivery');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectPath = new URL(page.url()).pathname;

  // 1) Open Project Settings -> Custom Fields manager and create 2 custom fields
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-settings-button').click();
  await page.getByTestId('open-custom-fields-settings-button').click();
  const cfDialog = page.getByTestId('project-custom-fields-dialog');
  await expect(cfDialog).toBeVisible();

  // Field 1: Money field (showOnCard = true, showInPortal = true)
  await cfDialog.getByTestId('custom-field-create-name').fill('Ngân sách');
  await cfDialog.getByTestId('custom-field-create-type').selectOption('money');
  await cfDialog.getByTestId('custom-field-create-show-on-card').click();
  await cfDialog.getByTestId('custom-field-create-show-in-portal').click();
  await cfDialog.getByTestId('custom-field-create-submit').click();
  await expect(cfDialog).toContainText('Ngân sách');

  // Field 2: URL field (showOnCard = true, showInPortal = false -> internal only!)
  await cfDialog.getByTestId('custom-field-create-name').fill('Spec nội bộ');
  await cfDialog.getByTestId('custom-field-create-type').selectOption('url');
  await cfDialog.getByTestId('custom-field-create-show-on-card').click();
  await cfDialog.getByTestId('custom-field-create-submit').click();
  await expect(cfDialog).toContainText('Spec nội bộ');
  await page.keyboard.press('Escape');

  // 2) Add 2 tasks (1st from onboarding canvas, 2nd via inline quick-add)
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Deliverable One');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await page.getByTestId('quick-add-todo').click();
  const form = page.getByTestId('quick-add-form-todo');
  await form.getByLabel('Tên việc').fill('Deliverable Two');
  await form.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(form).toBeHidden();

  const boardCard = (title: string) =>
    page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', { hasText: title });

  // 3) Edit Deliverable One in Task Detail: verify javascript: URL is blocked, save safe URL + money decimal
  await boardCard('Deliverable One').getByRole('button', { name: 'Sửa Deliverable One', exact: true }).click();
  const editSection = page.getByTestId('edit-task-custom-fields');
  await expect(editSection).toBeVisible();
  const cfInputs = editSection.locator('[data-testid^="custom-field-input-"]');
  await expect(cfInputs).toHaveCount(2);

  await cfInputs.nth(0).fill('1500000');
  await cfInputs.nth(1).fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(editSection).toContainText('URL không hợp lệ');

  await cfInputs.nth(1).fill('https://ludy.vn/specs/alpha');
  await page.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
  await expect(editSection).toBeHidden();

  // Verify compact card pills rendered on Kanban card
  await expect(boardCard('Deliverable One')).toContainText('Ngân sách: 1,500,000 VND');
  await expect(boardCard('Deliverable One')).toContainText('Spec nội bộ: https://ludy.vn/specs/alpha');

  // 4) Switch to List view and verify custom field columns & values
  await page.getByTestId('view-toggle-list').click();
  await expect(page.getByTestId('list-custom-fields-header')).toContainText('Ngân sách');
  await expect(page.locator('[data-testid="project-list-row"]', { hasText: 'Deliverable One' })).toContainText('1,500,000 VND');
  await page.getByTestId('view-toggle-board').click();

  // 5) Filter by custom field + save view + reload + restore
  const ensureFilterOpen = async () => {
    const popover = page.getByTestId('project-filter-popover');
    if (!(await popover.isVisible())) {
      await page.getByTestId('project-filter-button').click();
      await expect(popover).toBeVisible();
    }
  };
  await ensureFilterOpen();
  await page.getByTestId('project-custom-fields-filter').click();
  await page.getByTestId('custom-field-filter-field-select').selectOption({ label: 'Ngân sách' });
  await page.getByTestId('custom-field-filter-op-select').selectOption('gte');
  await page.getByTestId('custom-field-filter-value-input').fill('1000000');
  await page.getByTestId('custom-field-filter-apply').click();
  await page.keyboard.press('Escape');

  const cards = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]');
  await expect(cards).toHaveCount(1);
  await expect(boardCard('Deliverable One')).toBeVisible();

  await ensureFilterOpen();
  await page.getByTestId('project-saved-view-save').click();
  await page.getByTestId('project-saved-view-name-input').fill('High Budget Items');
  await page.getByTestId('project-saved-view-submit').click();

  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(cards).toHaveCount(2);

  await ensureFilterOpen();
  await page.getByTestId('project-saved-views-bar').getByRole('tab', { name: 'High Budget Items' }).click();
  await expect(cards).toHaveCount(1);
  await expect(boardCard('Deliverable One')).toBeVisible();
  await page.getByTestId('project-saved-view-all').click();
  await expect(cards).toHaveCount(2);
  await page.keyboard.press('Escape');

  // 6) Atomic bulk update on both tasks
  const selectBoxes = page.locator('[data-testid="project-board"] [data-testid="task-bulk-select"]');
  await selectBoxes.first().click();
  await selectBoxes.last().click({ modifiers: ['Shift'] });
  await expect(page.getByTestId('project-bulk-action-bar')).toBeVisible();
  await page.getByTestId('bulk-custom-field-trigger').click();
  const bulkPopover = page.getByTestId('bulk-custom-field-popover');
  await bulkPopover.getByTestId('bulk-custom-field-select').selectOption({ label: 'Ngân sách' });
  await bulkPopover.locator('[data-testid^="custom-field-input-"]').fill('2200000');
  await bulkPopover.getByTestId('bulk-custom-field-stage-btn').click();
  await page.keyboard.press('Escape');
  await page.getByTestId('bulk-apply-button').click();
  await expect(page.getByTestId('project-bulk-action-bar')).toBeHidden();
  await expect(boardCard('Deliverable Two')).toContainText('2,200,000 VND');

  // 7) Create Client Portal link, curate Deliverable One, verify show_in_portal = true visible & show_in_portal = false hidden
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-portal')).toBeVisible();
  await page.getByTestId('view-toggle-portal').click();
  await page.getByTestId('portal-create-link-btn').click();
  await page.getByTestId('portal-create-label').fill('Acme Review');
  await page.getByRole('button', { name: 'Tạo liên kết', exact: true }).click();
  const portalUrl = await page.getByTestId('portal-one-time-url').inputValue();
  await page.keyboard.press('Escape');

  await page.getByTestId('portal-add-task-select').selectOption({ label: 'Deliverable One' });
  await page.getByTestId('portal-add-task-btn').click();
  await expect(page.getByTestId('portal-allowlist-items')).toContainText('Deliverable One');

  const portalPage = await context.newPage();
  await portalPage.goto(portalUrl);
  await portalPage.waitForLoadState('networkidle');
  await expect(portalPage.locator('body')).toContainText('Deliverable One');
  await expect(portalPage.locator('body')).toContainText('Ngân sách: 2,200,000 VND');
  await expect(portalPage.locator('body')).not.toContainText('Spec nội bộ');
  await expect(portalPage.locator('body')).not.toContainText('https://ludy.vn/specs/alpha');
  await portalPage.close();

  // 8) Accessibility audits (light, dark, 360px mobile)
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, projectPath, 'light')));
  problems.push(...(await auditScreen(page, projectPath, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, projectPath, 'light')));

  await page.getByTestId('project-filter-button').click();
  await expect(page.getByTestId('project-filter-popover')).toBeVisible();
  const filterBtnBox = await page.getByTestId('project-custom-fields-filter').boundingBox();
  expect(filterBtnBox && filterBtnBox.height >= 44).toBe(true);

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
