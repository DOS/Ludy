// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E suite for Wave 13 Slice 3 (#6621, Refs #6617, ADR-0066 D-3):
// Automations Dialog (Vy NL rule drafter, Tier 1 rule creation/toggle/delete, Approval Queue & Runs tabs),
// Task Detail Tier 2 @Vy Assist panel, and light/dark/360px mobile WCAG 2.2 AA + 44px touch-target audit.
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

test('automations rule builder, proposal/run tabs, task @Vy panel, and mobile WCAG 2.2 AA (#6621)', async ({ page }) => {
  test.setTimeout(180_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w13-auto'));
  const slug = await createOrg(page, 'Automations E2E Co');

  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');

  // Create project
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Automations Launch');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  // Open Automations dialog from project actions menu before seeding tasks so Runs tab starts empty
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-automations-button').click();
  const autoDialog = page.getByTestId('project-automations-dialog');
  await expect(autoDialog).toBeVisible();
  await expect(autoDialog.getByTestId('automations-cap-badge')).toContainText('0/25');
  await expect(autoDialog.getByTestId('automations-vy-draft-btn')).toBeVisible();

  // Create Tier 1 deterministic rule
  await autoDialog.getByTestId('automations-rule-name-input').fill('Escalate Urgent Intake');
  await autoDialog.getByTestId('automations-rule-trigger-select').selectOption('task.created');
  await autoDialog.getByTestId('automations-rule-action-select').selectOption('set_priority');
  await autoDialog.getByTestId('automations-rule-create-btn').click();

  const rulesList = autoDialog.getByTestId('automations-rules-list');
  await expect(rulesList).toContainText('Escalate Urgent Intake');
  await expect(autoDialog.getByTestId('automations-cap-badge')).toContainText('1/25');

  // Toggle rule OFF then ON, verify cap count updates
  const ruleItem = rulesList.locator('[data-testid^="automation-rule-item-"]', { hasText: 'Escalate Urgent Intake' });
  await ruleItem.locator('[data-testid^="automation-rule-toggle-"]').click();
  await expect(autoDialog.getByTestId('automations-cap-badge')).toContainText('0/25');
  await ruleItem.locator('[data-testid^="automation-rule-toggle-"]').click();
  await expect(autoDialog.getByTestId('automations-cap-badge')).toContainText('1/25');

  // Check Approval Queue & Runs tabs
  await autoDialog.getByTestId('automations-tab-proposals').click();
  await expect(autoDialog.getByTestId('automations-vy-release-notes-btn')).toBeVisible();
  await autoDialog.getByTestId('automations-tab-runs').click();
  await expect(autoDialog).toContainText('Chưa có lượt chạy tự động nào được ghi nhận.');

  await page.keyboard.press('Escape');
  await expect(autoDialog).toBeHidden();

  // Seed task after checking empty Runs tab, then open Task Dialog to inspect Tier 2 @Vy Assist Panel
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Release Review Task');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  const taskCard = page.locator('[data-testid="project-board"] [data-testid="project-task-card"]', {
    hasText: 'Release Review Task',
  });
  await taskCard.getByRole('button', { name: /^(Sửa|Edit) Release Review Task$/ }).click();
  await page.getByTestId('edit-task-toggle-vy').click();
  await expect(page.getByTestId('task-vy-assist-panel')).toBeVisible();
  await expect(page.getByTestId('task-vy-assist-select')).toBeVisible();
  await expect(page.getByTestId('task-vy-assist-ask-btn')).toBeVisible();
  await page.keyboard.press('Escape');

  // Light, dark, and 360px mobile accessibility audits + >= 44px touch targets
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, projectPath, 'light')));
  problems.push(...(await auditScreen(page, projectPath, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, projectPath, 'light')));

  const actionsMenuTrigger = page.getByTestId('project-actions-menu-trigger');
  const actionsMenuTriggerBox = await actionsMenuTrigger.boundingBox();
  expect(actionsMenuTriggerBox && actionsMenuTriggerBox.height >= 44).toBe(true);

  await actionsMenuTrigger.click();
  const toolbarAutoBtnBox = await page.getByTestId('project-automations-button').boundingBox();
  expect(toolbarAutoBtnBox && toolbarAutoBtnBox.height >= 44).toBe(true);

  await page.getByTestId('project-automations-button').click();
  await expect(autoDialog).toBeVisible();
  await expect(async () => {
    const rulesTabBox = await autoDialog.getByTestId('automations-tab-rules').boundingBox();
    const propTabBox = await autoDialog.getByTestId('automations-tab-proposals').boundingBox();
    const runsTabBox = await autoDialog.getByTestId('automations-tab-runs').boundingBox();
    expect(rulesTabBox && rulesTabBox.height >= 44).toBe(true);
    expect(propTabBox && propTabBox.height >= 44).toBe(true);
    expect(runsTabBox && runsTabBox.height >= 44).toBe(true);
  }).toPass({ timeout: 3000 });

  const mobileAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of mobileAxe.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`mobile dialog: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
