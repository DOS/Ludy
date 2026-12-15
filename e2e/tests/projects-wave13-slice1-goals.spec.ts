// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 13 Slice 1 (#6619, ADR-0066):
// Org Goals toggle (default OFF), standalone Goal CRUD + deterministic auto_tasks rollup,
// Project Header & Milestone alignment link/unlink across light/dark themes and 360px mobile WCAG 2.2 AA audit.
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

test('org toggle, standalone goals progress rollup, and project/milestone alignment (#6619)', async ({ page }) => {
  test.setTimeout(180_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w13-goals'));
  const slug = await createOrg(page, 'Goals E2E Co');

  const projectsUrl = `/${slug}/projects`;
  await page.goto(projectsUrl);
  await page.waitForLoadState('networkidle');

  // 1. Default OFF: settings popover toggle badge reads "Đang tắt" and Goals tab is hidden
  await page.getByTestId('projects-settings-popover-trigger').click();
  await expect(page.getByTestId('projects-settings-popover')).toBeVisible();
  await expect(page.getByTestId('projects-goals-toggle')).toBeVisible();
  await expect(page.getByTestId('projects-goals-toggle-state')).toContainText('Đang tắt');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('projects-goals-tab')).toHaveCount(0);

  // Create a project and add 1 todo task + 1 done task
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Enterprise Launch');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Launch Checklist Pending');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await page.getByTestId('quick-add-done').click();
  const doneForm = page.getByTestId('quick-add-form-done');
  await doneForm.getByLabel('Tên việc').fill('Launch Checklist Done');
  await doneForm.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(doneForm).toBeHidden();

  // 2. Enable Goals toggle on Projects workspace
  await page.goto(projectsUrl);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('projects-settings-popover-trigger').click();
  await page.getByTestId('projects-goals-toggle').click();
  await expect(page.getByTestId('projects-goals-toggle-state')).toContainText('Đang bật');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('projects-goals-tab')).toBeVisible();

  // 3. Create Goal in Goals tab and link project
  await page.getByTestId('projects-goals-tab').click();
  await expect(page.getByTestId('project-goals-panel')).toBeVisible();

  await page.getByTestId('project-goal-create-open').click();
  await page.getByTestId('project-goal-title-input').fill('Enterprise Q2 Goal');
  await page.getByTestId('project-goal-quarter-year').selectOption('2027');
  await page.getByTestId('project-goal-quarter-btn-Q2').click();
  await page.getByTestId('project-goal-progress-mode-select').selectOption('auto_tasks');
  await page.getByTestId('project-goal-submit').click();
  await expect(page.getByTestId('project-goal-dialog')).toBeHidden();

  const goalCard = page.locator('[data-testid^="project-goal-card-"]', { hasText: 'Enterprise Q2 Goal' });
  await expect(goalCard).toBeVisible();
  await expect(goalCard).toContainText('2027-Q2');
  await expect(goalCard).toContainText('Đạt 0%');

  await goalCard.locator('[data-testid^="project-goal-link-toggle-"]').click();
  await goalCard.locator('[data-testid^="project-goal-link-project-"]').selectOption({ label: 'Enterprise Launch' });
  await goalCard.locator('[data-testid^="project-goal-link-submit-"]').click();

  await expect(goalCard).toContainText('Enterprise Launch');
  await expect(goalCard).toContainText('Đạt 50%');
  await expect(goalCard).toContainText('1/2 việc đã xong');

  // 4. Open Project detail -> verify Inspector Goal alignment + Milestone alignment panel
  await page.goto(projectPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('project-info-drawer-trigger').click();
  await expect(page.getByTestId('project-info-drawer')).toBeVisible();
  await expect(page.getByTestId('project-header-goal-alignment')).toContainText('Enterprise Q2 Goal');
  await expect(page.getByTestId('project-header-goal-alignment')).toContainText('50%');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-info-drawer')).toBeHidden();

  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-button')).toBeVisible();
  await page.getByTestId('project-milestones-button').click();
  await expect(page.getByTestId('project-milestones-dialog')).toBeVisible();
  await page.getByTestId('project-milestone-name-input').fill('Pilot Cutover');
  await page.getByTestId('project-milestone-create-submit').click();
  const msRow = page.locator('[data-testid^="project-milestone-row-"]', { hasText: 'Pilot Cutover' });
  await expect(msRow).toBeVisible();

  await msRow.locator('[data-testid^="milestone-goal-link-select-"]').selectOption({ label: '2027-Q2 · Enterprise Q2 Goal' });
  await msRow.locator('[data-testid^="milestone-goal-link-submit-"]').click();
  await expect(msRow.locator('[data-testid^="milestone-goal-badge-"]')).toContainText('Enterprise Q2 Goal');
  await expect(msRow.locator('[data-testid^="milestone-goal-unlink-"]')).toHaveCount(1);
  await page.keyboard.press('Escape');

  // 5. Light, dark, and 360px mobile accessibility audits + >= 44px touch targets
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, `${projectsUrl}?tab=goals`, 'light')));
  problems.push(...(await auditScreen(page, `${projectsUrl}?tab=goals`, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, `${projectsUrl}?tab=goals`, 'light')));

  const settingsTriggerBox = await page.getByTestId('projects-settings-popover-trigger').boundingBox();
  expect(settingsTriggerBox && settingsTriggerBox.height >= 44).toBe(true);
  await page.getByTestId('projects-settings-popover-trigger').click();
  await expect(page.getByTestId('projects-goals-toggle')).toBeVisible();
  const toggleBox = await page.getByTestId('projects-goals-toggle').boundingBox();
  await page.keyboard.press('Escape');
  const goalsTabBox = await page.getByTestId('projects-goals-tab').boundingBox();
  const createBtnBox = await page.getByTestId('project-goal-create-open').boundingBox();
  expect(toggleBox && toggleBox.height >= 44).toBe(true);
  expect(goalsTabBox && goalsTabBox.height >= 44).toBe(true);
  expect(createBtnBox && createBtnBox.height >= 44).toBe(true);

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
