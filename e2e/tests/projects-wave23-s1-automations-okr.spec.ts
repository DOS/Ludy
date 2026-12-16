// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 23 Slice 1 (#9408, Refs #9407):
//   1) Project Automations Studio: task.due_soon (daysBefore 1..7 + NL draft + dry-run match) & custom_field.changed (fieldId selector)
//   2) TaskDetailWorkspace OKR Goal Alignment: hidden when projects_goals_enabled is false, inherited Project Goal badge + progressbar
//      when enabled, Popover search + 0ms attach/detach + persistence across reload
//   3) Desktop (1440px) & mobile (375px) light/dark WCAG 2.2 AA audit, zero horizontal overflow, >= 44px touch targets
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

function vnTomorrowDdMmYyyy(): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(new Date(Date.now() + 86_400_000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')}`;
}

async function applyThemeAndGoto(page: Page, path: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (metrics.scrollWidth > metrics.innerWidth + 1) {
    return [`${label}: horizontal overflow (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`];
  }
  return [];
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

test('Wave 23 Slice 1: due_soon & custom_field.changed automations + TaskDetailWorkspace OKR linker & WCAG 2.2 AA (#9408)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w23-s1'));
  const slug = await createOrg(page, 'Wave 23 S1 Co');

  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');

  // Create project + custom field + task due tomorrow
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Wave 23');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-settings-button').click();
  await page.getByTestId('open-custom-fields-settings-button').click();
  const cfDialog = page.getByTestId('project-custom-fields-dialog');
  await expect(cfDialog).toBeVisible();
  await cfDialog.getByTestId('custom-field-create-name').fill('Hợp đồng');
  await cfDialog.getByTestId('custom-field-create-type').selectOption('text');
  await cfDialog.getByTestId('custom-field-create-submit').click();
  await expect(cfDialog).toContainText('Hợp đồng');
  await page.keyboard.press('Escape');

  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Việc sắp đến hạn Wave 23');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  // Open TaskDetailPage, verify OKR section hidden while toggle OFF, and set due date = tomorrow
  await page.goto(`/${slug}/tasks`);
  await page.getByRole('link', { name: 'Việc sắp đến hạn Wave 23' }).first().click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/tasks/[0-9a-f-]+$`));
  const taskPath = new URL(page.url()).pathname;

  await expect(page.getByTestId('task-detail-workspace')).toBeVisible();
  await expect(page.getByTestId('task-detail-goals-section')).toHaveCount(0);

  const dueInput = page.getByTestId('task-detail-due-input');
  const tomorrowText = vnTomorrowDdMmYyyy();
  await dueInput.fill(tomorrowText);
  await dueInput.press('Tab');
  await page.waitForLoadState('networkidle');

  let krId = '';

  await test.step('Step 1: Automations Studio task.due_soon (NL + daysBefore + dry-run) and custom_field.changed (fieldId)', async () => {
    await page.goto(`${projectPath}?view=automations`);
    await page.waitForLoadState('networkidle');

    const studio = page.getByTestId('project-automation-studio');
    await expect(studio).toBeVisible({ timeout: 15_000 });
    await expect(studio.locator('[data-testid^="automation-template-card-"]')).toHaveCount(16);

    // NL deterministic fallback -> task.due_soon (daysBefore=3), tweak to daysBefore=2, dry-run matches task, save
    await studio.getByTestId('automations-vy-prompt-input').fill('Nhắc trước hạn 3 ngày thì báo chủ dự án');
    await studio.getByTestId('automations-vy-draft-btn').click();
    await expect(studio.getByTestId('automations-rule-trigger-select')).toHaveValue('task.due_soon', { timeout: 15_000 });
    const daysSelect = studio.getByTestId('automations-rule-days-before-select');
    await expect(daysSelect).toHaveValue('3');
    await daysSelect.selectOption('2');
    await expect(studio.getByTestId('automation-builder-live-preview-sentence')).toContainText('trước hạn 2 ngày');

    await studio.getByTestId('automation-dry-run-btn').click();
    const dryRunResults = studio.getByTestId('automation-dry-run-results');
    await expect(dryRunResults).toBeVisible({ timeout: 15_000 });
    await expect(dryRunResults).toContainText('Việc sắp đến hạn Wave 23');

    await studio.getByTestId('automations-rule-create-btn').click();
    await expect(studio.getByTestId('automations-rules-list')).toContainText('trước hạn 2 ngày', { timeout: 15_000 });

    // Create custom_field.changed rule with specific custom field "Hợp đồng"
    await studio.getByTestId('automations-rule-name-input').fill('Báo khi đổi trường Hợp đồng');
    await studio.getByTestId('automations-rule-trigger-select').selectOption('custom_field.changed');
    const cfSelect = studio.getByTestId('automations-rule-custom-field-select');
    await cfSelect.selectOption({ label: 'Hợp đồng' });
    await expect(studio.getByTestId('automation-builder-live-preview-sentence')).toContainText('trường "Hợp đồng" thay đổi');
    await studio.getByTestId('automations-rule-create-btn').click();
    await expect(studio.getByTestId('automations-rules-list')).toContainText('Báo khi đổi trường Hợp đồng', {
      timeout: 15_000,
    });

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(studio.getByTestId('automations-rules-list')).toContainText('trước hạn 2 ngày');
    await expect(studio.getByTestId('automations-rules-list')).toContainText('trường "Hợp đồng" thay đổi');
  });

  await test.step('Step 2: Enable OKRs, link project Objective + child KR, and attach/detach on TaskDetailWorkspace', async () => {
    await page.goto(`/${slug}/projects`);
    await page.waitForLoadState('networkidle');

    await page.getByTestId('projects-settings-popover-trigger').click();
    await page.getByTestId('projects-goals-toggle').click();
    await expect(page.getByTestId('projects-goals-toggle-state')).toContainText('Đang bật');
    await page.keyboard.press('Escape');

    await page.getByTestId('projects-goals-tab').click();
    await page.getByTestId('project-goal-create-open').click();
    await page.getByTestId('project-goal-title-input').fill('Mục tiêu Tăng trưởng W23');
    await page.getByTestId('project-goal-quarter-year').selectOption('2027');
    await page.getByTestId('project-goal-quarter-btn-Q2').click();
    await page.getByTestId('project-goal-submit').click();
    await expect(page.getByTestId('project-goal-dialog')).toBeHidden();

    const objCard = page.locator('[data-testid^="project-goal-card-"]', { hasText: 'Mục tiêu Tăng trưởng W23' });
    await expect(objCard).toBeVisible();
    await objCard.locator('[data-testid^="project-goal-link-toggle-"]').click();
    await objCard.locator('[data-testid^="project-goal-link-project-"]').selectOption({ label: 'Dự án Wave 23' });
    await objCard.locator('[data-testid^="project-goal-link-submit-"]').click();
    await expect(objCard).toContainText('Dự án Wave 23');

    await objCard.locator('[data-testid^="project-goal-add-kr-"]').click();
    await page.getByTestId('project-goal-title-input').fill('KR1: Khách hàng mới W23');
    await page.getByTestId('project-goal-target-value-input').fill('100');
    await page.getByTestId('project-goal-submit').click();
    await expect(page.getByTestId('project-goal-dialog')).toBeHidden();
    const krRow = objCard.locator('[data-testid^="project-goal-kr-row-"]', { hasText: 'KR1: Khách hàng mới W23' });
    await expect(krRow).toBeVisible();
    const krTestId = await krRow.getAttribute('data-testid');
    krId = krTestId!.replace('project-goal-kr-row-', '');

    // Open TaskDetailPage: inherited Project Objective visible; open Popover, search KR1, attach, reload, detach, re-attach
    await page.goto(taskPath);
    await page.waitForLoadState('networkidle');
    const goalsSection = page.getByTestId('task-detail-goals-section');
    await expect(goalsSection).toBeVisible();
    await expect(goalsSection).toContainText('Mục tiêu Tăng trưởng W23');
    await expect(goalsSection).toContainText('Kế thừa');

    await page.getByTestId('task-detail-goals-manage-btn').click();
    const popover = page.getByTestId('task-detail-goals-popover');
    await expect(popover).toBeVisible();
    await popover.getByTestId('task-detail-goals-search').fill('KR1');
    await popover.getByTestId(`task-detail-goal-option-${krId}`).click();
    await expect(page.getByTestId(`task-detail-goal-badge-direct-${krId}`)).toBeVisible();
    await expect(page.getByTestId(`task-detail-goal-progress-${krId}`)).toHaveAttribute('role', 'progressbar');
    await page.keyboard.press('Escape');

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId(`task-detail-goal-badge-direct-${krId}`)).toBeVisible();

    // Detach persists across reload
    await page.getByTestId(`task-detail-goal-unlink-${krId}`).click();
    await expect(page.getByTestId(`task-detail-goal-card-${krId}`)).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId(`task-detail-goal-card-${krId}`)).toHaveCount(0);

    // Re-attach KR1 so light/dark desktop & mobile WCAG audits exercise full OKR card + unlink controls
    await page.getByTestId('task-detail-goals-manage-btn').click();
    await page.getByTestId(`task-detail-goal-option-${krId}`).click();
    await expect(page.getByTestId(`task-detail-goal-badge-direct-${krId}`)).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('Step 3: Desktop (1440px) & mobile (375px) light/dark WCAG 2.2 AA audits & >= 44px touch targets', async () => {
    const problems: string[] = [];

    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, taskPath, theme);
      await expect(page.getByTestId('task-detail-goals-section')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}`, true)));
    }

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, taskPath, theme);
      await expect(page.getByTestId('task-detail-goals-section')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}`, true)));
    }

    const manageBox = await page.getByTestId('task-detail-goals-manage-btn').boundingBox();
    expect(manageBox && manageBox.height >= 44).toBe(true);
    const unlinkBtn = page.locator('[data-testid^="task-detail-goal-unlink-"]').first();
    const unlinkBox = await unlinkBtn.boundingBox();
    expect(unlinkBox && unlinkBox.height >= 44 && unlinkBox.width >= 44).toBe(true);

    // Also audit open OKR linker Popover on 375px dark mobile (>= 44px options, 0 overflow, 0 WCAG violations)
    await page.getByTestId('task-detail-goals-manage-btn').click();
    await expect(page.getByTestId('task-detail-goals-popover')).toBeVisible();
    const optionBox = await page.getByTestId(`task-detail-goal-option-${krId}`).boundingBox();
    expect(optionBox && optionBox.height >= 44).toBe(true);
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark-goals-popover')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark-goals-popover', false)));
    await page.keyboard.press('Escape');

    // Audit Automations Studio on 375px dark mobile too
    await page.goto(`${projectPath}?view=automations`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-automation-studio')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark-automations')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark-automations', true)));

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
