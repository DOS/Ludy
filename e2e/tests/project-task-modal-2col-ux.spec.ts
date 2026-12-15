// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end Playwright test for #8820: 2-column Linear/Plane EditProjectTaskDialog UX,
// properties rail, collapsible '+' action strip, edit persistence, and WCAG 2.2 AA
// compliance across light/dark themes and desktop/375px mobile viewports.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ viewport: { width: 1440, height: 900 } });

// Responsive breakpoint matching apps/app/src/lib/projects.ts (defaultProjectView switches board <-> list).
const PHONE_BREAKPOINT_PX = 768;

async function openEditTaskDialog(page: Page, taskTitle: string): Promise<void> {
  const viewportWidth = page.viewportSize()?.width ?? 1440;
  const isPhone = viewportWidth < PHONE_BREAKPOINT_PX;
  // Wait for the responsive view transition before locating view-specific edit controls.
  await expect(
    page.getByRole('tab', { name: isPhone ? 'Danh sách' : 'Bảng', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  if (isPhone) {
    const listRow = page.locator('[data-testid="project-list-row"]', { hasText: taskTitle }).first();
    await expect(listRow).toBeVisible();
    await listRow.getByTestId('list-row-menu-trigger').click();
    await page.getByTestId('task-menu-edit-item').click();
    return;
  }
  const boardEditBtn = page.getByRole('button', { name: `Sửa ${taskTitle}`, exact: true }).first();
  await expect(boardEditBtn).toBeVisible();
  await boardEditBtn.click();
}

async function auditModalSurface(
  page: Page,
  projectUrl: string,
  taskTitle: string,
  viewport: { width: number; height: number },
  theme: 'light' | 'dark',
): Promise<string[]> {
  await page.setViewportSize(viewport);
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(projectUrl);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  await openEditTaskDialog(page, taskTitle);

  const dialog = page.getByTestId('edit-project-task-dialog');
  await expect(dialog).toBeVisible();

  const problems: string[] = [];
  const label = `${viewport.width}x${viewport.height} ${theme}`;

  const overflow = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
    const panel = document.querySelector<HTMLElement>('[data-testid="edit-project-task-dialog"]');
    const panelOverflow = panel ? panel.scrollWidth > panel.clientWidth + 1 : false;
    return {
      docOverflow,
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
      panelOverflow,
      panelScroll: panel?.scrollWidth ?? 0,
      panelClient: panel?.clientWidth ?? 0,
    };
  });
  if (overflow.docOverflow) {
    problems.push(`${label}: page horizontal overflow (${overflow.docScroll}px > ${overflow.docClient}px)`);
  }
  if (overflow.panelOverflow) {
    problems.push(`${label}: modal horizontal overflow (${overflow.panelScroll}px > ${overflow.panelClient}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  return problems;
}

test('project task modal renders 2-column layout, collapses empty sections behind +, saves edits, and passes WCAG 2.2 AA (#8820)', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await signInNewUser(page, newEmail('task-modal-2col'));
  const slug = await createOrg(page, 'Công ty 2 Cột Mẫu');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }
  await projectsNav.click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects$`));

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án UX 2 Cột');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const projectUrl = new URL(page.url()).pathname;

  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill('Thiết kế hộp thoại 2 cột');
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await test.step('verify desktop 2-column geometry, full-page link, and collapsed empty sections', async () => {
    await page.getByRole('button', { name: 'Sửa Thiết kế hộp thoại 2 cột', exact: true }).click();
    const dialog = page.getByTestId('edit-project-task-dialog');
    await expect(dialog).toBeVisible();

    const fullPageLink = dialog.getByTestId('edit-task-open-full-page');
    await expect(fullPageLink).toBeVisible();
    await expect(fullPageLink).toHaveText('Mở toàn trang');
    await expect(fullPageLink).toHaveAttribute('href', new RegExp(`/${slug}/tasks/[0-9a-f-]+$`));

    // Left main column sits strictly to the left of right properties rail on desktop.
    const mainBox = await dialog.getByTestId('edit-task-main-column').boundingBox();
    const railBox = await dialog.getByTestId('edit-task-properties-rail').boundingBox();
    expect(mainBox).not.toBeNull();
    expect(railBox).not.toBeNull();
    expect(railBox!.x).toBeGreaterThan(mainBox!.x + mainBox!.width - 4);
    expect(mainBox!.width).toBeGreaterThan(railBox!.width);

    // Empty optional sections stay collapsed behind compact '+' strip.
    await expect(dialog.getByTestId('edit-task-toggle-checklist')).toHaveAttribute('aria-expanded', 'false');
    await expect(dialog.getByTestId('edit-task-toggle-sub-issues')).toHaveAttribute('aria-expanded', 'false');
    await expect(dialog.getByTestId('edit-task-toggle-attachments')).toHaveAttribute('aria-expanded', 'false');
    await expect(dialog.getByTestId('edit-task-toggle-dependencies')).toHaveAttribute('aria-expanded', 'false');
    await expect(dialog.getByTestId('edit-task-toggle-vy')).toHaveAttribute('aria-expanded', 'false');

    await expect(dialog.getByTestId('edit-task-checklist-section')).toHaveCount(0);
    await expect(dialog.getByTestId('project-sub-issues-section')).toBeHidden();
    await expect(dialog.getByTestId('project-task-attachments-section')).toBeHidden();
    await expect(dialog.getByTestId('project-dependencies-section')).toHaveCount(0);
    await expect(dialog.getByTestId('edit-task-vy-section')).toBeHidden();
    await expect(dialog.getByTestId('edit-task-custom-fields')).toHaveCount(0);
  });

  await test.step('expand collapsed + sections, edit fields, save, and verify persistence', async () => {
    const dialog = page.getByTestId('edit-project-task-dialog');

    // Expand sub-issues, attachments, dependencies, and Vy assist on demand.
    await dialog.getByTestId('edit-task-toggle-sub-issues').click();
    await expect(dialog.getByTestId('project-sub-issues-section')).toBeVisible();

    await dialog.getByTestId('edit-task-toggle-attachments').click();
    await expect(dialog.getByTestId('project-task-attachments-section')).toBeVisible();

    await dialog.getByTestId('edit-task-toggle-dependencies').click();
    await expect(dialog.getByTestId('project-dependencies-section')).toBeVisible();

    await dialog.getByTestId('edit-task-toggle-vy').click();
    await expect(dialog.getByTestId('edit-task-vy-section')).toBeVisible();

    // Expand checklist, fill title/description/priority/step, and save.
    await dialog.getByTestId('edit-task-toggle-checklist').click();
    await expect(dialog.getByTestId('edit-task-checklist-section')).toBeVisible();

    await dialog.getByLabel('Tên việc').fill('Hộp thoại 2 cột đã lưu');
    await dialog.getByLabel('Mô tả').fill('Bố cục 2 cột gọn gàng với thanh thuộc tính bên phải.');
    await dialog.getByTestId('edit-task-priority-select').selectOption('high');
    await dialog.getByTestId('edit-task-checklist-section').getByRole('textbox').last().fill('Kiểm tra mobile 375px');

    await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // Reopen and confirm saved values + auto-expanded checklist.
    await page.getByRole('button', { name: 'Sửa Hộp thoại 2 cột đã lưu', exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByLabel('Tên việc')).toHaveValue('Hộp thoại 2 cột đã lưu');
    await expect(dialog.getByLabel('Mô tả')).toHaveValue('Bố cục 2 cột gọn gàng với thanh thuộc tính bên phải.');
    await expect(dialog.getByTestId('edit-task-priority-select')).toHaveValue('high');
    await expect(dialog.getByTestId('edit-task-toggle-checklist')).toHaveAttribute('aria-expanded', 'true');
    await expect(dialog.getByTestId('edit-task-checklist-section')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  await test.step('verify 375px mobile stack & 44px targets and light/dark WCAG 2.2 AA audits', async () => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openEditTaskDialog(page, 'Hộp thoại 2 cột đã lưu');
    const dialog = page.getByTestId('edit-project-task-dialog');
    await expect(dialog).toBeVisible();

    const mainBox = await dialog.getByTestId('edit-task-main-column').boundingBox();
    const railBox = await dialog.getByTestId('edit-task-properties-rail').boundingBox();
    expect(mainBox && railBox && railBox.y >= mainBox.y + mainBox.height - 4).toBe(true);

    const toggleBox = await dialog.getByTestId('edit-task-toggle-sub-issues').boundingBox();
    expect(toggleBox && toggleBox.height >= 44).toBe(true);
    const saveBox = await dialog.getByRole('button', { name: 'Lưu thay đổi', exact: true }).boundingBox();
    expect(saveBox && saveBox.height >= 44).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    const problems: string[] = [];
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 375, height: 812 },
    ]) {
      for (const theme of ['light', 'dark'] as const) {
        problems.push(...(await auditModalSurface(page, projectUrl, 'Hộp thoại 2 cột đã lưu', vp, theme)));
      }
    }
    expect(problems).toEqual([]);
  });
});
