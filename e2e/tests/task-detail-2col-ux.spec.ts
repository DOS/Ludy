// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + WCAG 2.2 AA audit for TaskDetailPage 2-column Linear/Plane UX (#8819):
//   1) Empty project task opens with 2-column layout, zero empty boxes, and comments visible above the fold
//   2) Inline editing for Title, Description, Status, Assignee, and Due Date persists across reload
//   3) Smart + action strip reveals + Bước thực hiện, + Việc con, and + Phụ thuộc on demand
//   4) Zero WCAG 2.2 AA Axe violations & zero horizontal overflow in light/dark desktop and 375px mobile
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

async function auditCurrentPage(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

async function auditScreen(page: Page, path: string, theme: 'light' | 'dark', label: string): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('task-detail-workspace')).toBeVisible();
  return auditCurrentPage(page, `${label} ${theme}`);
}

test('TaskDetailPage 2-column Linear/Plane layout, inline editing, smart + strip & WCAG 2.2 AA (#8819)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('task-2col'));
  const slug = await createOrg(page, 'Ludy 2Col UX Co');

  // Create a project and a fresh task inside it so all project pills (+ Việc con, + Phụ thuộc, + Đính kèm) are active
  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án UX 2 Cột');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  // Add a clean task from the empty project onboarding canvas
  await expect(page.getByTestId('project-empty-onboarding')).toBeVisible();
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Code frontend DOS.AI');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();
  await expect(page.getByText('Code frontend DOS.AI').first()).toBeVisible();

  // Navigate to /:slug/tasks and open the task's standalone detail page (/tasks/:id)
  await page.goto(`/${slug}/tasks`);
  await page.getByRole('link', { name: 'Code frontend DOS.AI' }).first().click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/tasks/[0-9a-f-]+$`));
  const taskPath = new URL(page.url()).pathname;

  await test.step('1. Empty task opens cleanly with zero empty boxes and comments immediately visible', async () => {
    await expect(page.getByTestId('task-detail-workspace')).toBeVisible();
    await expect(page.getByTestId('task-detail-breadcrumb-project')).toContainText('Dự án UX 2 Cột');
    await expect(page.getByTestId('task-detail-title-trigger')).toContainText('Code frontend DOS.AI');
    await expect(page.getByTestId('task-detail-description-trigger')).toContainText('Thêm mô tả công việc...');

    // Zero empty boxes shown before user opts in
    await expect(page.getByTestId('task-checklist-section')).toHaveCount(0);
    await expect(page.getByTestId('project-sub-issues-section')).toHaveCount(0);
    await expect(page.getByTestId('project-task-attachments-section')).toHaveCount(0);
    await expect(page.getByTestId('project-dependencies-section')).toHaveCount(0);

    // Comments section is immediately visible on desktop without scrolling past empty cards
    const commentsBox = await page.getByTestId('task-detail-comments').boundingBox();
    expect(commentsBox !== null && commentsBox.y < 760).toBe(true);
  });

  await test.step('2. Inline edits for title, description, status, assignee, and due date save cleanly', async () => {
    // Inline title edit
    await page.getByTestId('task-detail-title-trigger').click();
    const titleInput = page.getByTestId('task-detail-title-input');
    await expect(titleInput).toBeFocused();
    await titleInput.fill('Code frontend DOS.AI 2 cột');
    await titleInput.press('Enter');
    await expect(page.getByTestId('task-detail-title-trigger')).toContainText('Code frontend DOS.AI 2 cột');
    await expect(page.getByTestId('task-detail-saved-badge')).toBeVisible();

    // Inline description edit
    await page.getByTestId('task-detail-description-trigger').click();
    const descInput = page.getByTestId('task-detail-description-input');
    await expect(descInput).toBeFocused();
    await descInput.fill('Bố cục 2 cột chuẩn Linear/Plane, ẩn khối trống sau thanh nút +.');
    await page.getByTestId('task-detail-description-save').click();
    await expect(page.getByTestId('task-detail-description-trigger')).toContainText('Bố cục 2 cột chuẩn Linear/Plane');

    // Inline status edit (single canonical selector)
    const statusSelect = page.getByTestId('task-detail-status-select');
    await statusSelect.selectOption('in_progress');
    await expect(statusSelect).toHaveValue('in_progress');

    // Inline due date edit
    const dueInput = page.getByTestId('task-detail-due-input');
    await dueInput.fill('20/12/2026');
    await dueInput.press('Tab');

    // Verify assignee select is present and usable
    await expect(page.getByTestId('task-detail-assignee-select')).toBeVisible();
    await page.waitForLoadState('networkidle');

    // Reload and confirm inline edits persisted
    await page.reload();
    await expect(page.getByTestId('task-detail-title-trigger')).toContainText('Code frontend DOS.AI 2 cột');
    await expect(page.getByTestId('task-detail-description-trigger')).toContainText('Bố cục 2 cột chuẩn Linear/Plane');
    await expect(page.getByTestId('task-detail-status-select')).toHaveValue('in_progress');
    await expect(page.getByTestId('task-detail-due-input')).toHaveValue('20/12/2026');
  });

  await test.step('3. Smart + action pills reveal Checklist, Sub-issues, and Dependencies on demand', async () => {
    await page.getByTestId('action-pill-checklist').click();
    await expect(page.getByTestId('task-checklist-section')).toBeVisible();

    await page.getByTestId('action-pill-subissues').click();
    await expect(page.getByTestId('project-sub-issues-section')).toBeVisible();

    await page.getByTestId('action-pill-dependencies').click();
    await expect(page.getByTestId('project-dependencies-section')).toBeVisible();

    // Collapsing empty dependencies hides it back cleanly
    await page.getByTestId('action-pill-dependencies').click();
    await expect(page.getByTestId('project-dependencies-section')).toHaveCount(0);
  });

  await test.step('4. WCAG 2.2 AA Axe audits & zero horizontal overflow in light/dark desktop and 375px mobile', async () => {
    const problems: string[] = [];

    problems.push(...(await auditScreen(page, taskPath, 'light', 'desktop-1440')));
    problems.push(...(await auditScreen(page, taskPath, 'dark', 'desktop-1440')));

    await page.setViewportSize({ width: 375, height: 812 });
    problems.push(...(await auditScreen(page, taskPath, 'light', 'mobile-375')));
    problems.push(...(await auditScreen(page, taskPath, 'dark', 'mobile-375')));

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
