// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 27 Slice 1 (#9636, Refs #9635):
//   1) Create a Company OKR Objective + Key Result in HR OKR
//   2) With projects_goals_enabled = false (default OFF), link a new Project directly to that Company OKR + KR
//      from CreateProjectDialog -> verify header badge and Inspector Company OKR section
//   3) Verify Company OKR badge & filter on Projects Cards view and Portfolio Table view
//   4) Update/unlink the Company OKR from ProjectSettingsDialog and confirm clean persistence
//   5) Desktop (1440px) light/dark + mobile (360px) Axe WCAG 2.2 AA audit, zero horizontal overflow, >= 44px touch targets.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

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
  if (widths.page > widths.view + 1) {
    problems.push(`${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('Wave 27 Slice 1: Direct Project <-> Company OKR link with goals OFF, badges, filters, and WCAG 2.2 AA (#9636)', async ({ page }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w27-okr'));
  const slug = await createOrg(page, 'Wave 27 Direct OKR Co');

  const okrTitle = 'Mở rộng 200 doanh nghiệp SME';
  const krTitle = 'Đạt 200 tổ chức hoạt động hàng tuần';
  const linkedProjectName = 'Triển khai gói SME Q2';
  const standaloneProjectName = 'Bảo trì nội bộ không gắn OKR';

  // 1. Create a Company OKR Objective + Key Result in HR OKR
  await page.goto(`/${slug}/hr/employees`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('hr-employees-tab-records').click();
  await expect(page.getByTestId('hr-okr-panel')).toBeVisible();

  await page.getByTestId('hr-okr-new-objective-btn').click();
  const createOkrForm = page.getByTestId('hr-okr-create-form');
  await expect(createOkrForm).toBeVisible();
  await createOkrForm.locator('#hr-okr-new-title').fill(okrTitle);
  await createOkrForm.getByRole('button', { name: 'Lưu mục tiêu' }).click();
  await expect(createOkrForm).toBeHidden();

  const objCard = page.locator('[data-testid^="hr-okr-objective-"]', { hasText: okrTitle });
  await expect(objCard).toBeVisible();
  await objCard.getByRole('button', { name: '+ Thêm kết quả then chốt' }).click();
  const addKrForm = objCard.getByTestId('hr-okr-add-kr-form');
  await expect(addKrForm).toBeVisible();
  await addKrForm.locator('input[id^="hr-okr-kr-title-"]').fill(krTitle);
  await addKrForm.getByRole('button', { name: 'Lưu kết quả then chốt' }).click();
  await expect(addKrForm).toBeHidden();
  await expect(objCard).toContainText(krTitle);

  // 2. Navigate to Projects (projects_goals_enabled remains default OFF) and create a linked project + unlinked project
  const projectsPath = `/${slug}/projects`;
  await page.goto(projectsPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('projects-goals-tab')).toHaveCount(0);

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel('Tên dự án').fill(linkedProjectName);

  const createObjSelect = createDialog.getByTestId('create-project-hr-okr-objective-select');
  await expect(createObjSelect).toBeVisible();
  const matchingObjVal = await createObjSelect.locator('option', { hasText: okrTitle }).getAttribute('value');
  expect(matchingObjVal).toBeTruthy();
  await createObjSelect.selectOption(matchingObjVal!);

  const createKrSelect = createDialog.getByTestId('create-project-hr-okr-kr-select');
  await expect(createKrSelect).toBeVisible();
  const matchingKrVal = await createKrSelect.locator('option', { hasText: krTitle }).getAttribute('value');
  expect(matchingKrVal).toBeTruthy();
  await createKrSelect.selectOption(matchingKrVal!);

  await createDialog.getByRole('button', { name: 'Tạo dự án' }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const linkedProjectPath = new URL(page.url()).pathname;

  // Verify Project detail header badge + Inspector section work with goals OFF
  await expect(page.getByTestId('project-detail-hr-okr-badge')).toContainText(okrTitle);
  await page.getByTestId('project-info-drawer-trigger').click();
  await expect(page.getByTestId('project-inspector-hr-okr-badge')).toContainText(okrTitle);
  await expect(page.getByTestId('project-inspector-hr-okr-badge')).toContainText(krTitle);
  await page.keyboard.press('Escape');

  // Create a second standalone project (no OKR) to verify filters
  await page.goto(projectsPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog2 = page.getByTestId('create-project-dialog');
  await createDialog2.getByLabel('Tên dự án').fill(standaloneProjectName);
  await createDialog2.getByRole('button', { name: 'Tạo dự án' }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  // 3. Verify Cards view badge & Company OKR filter
  await page.goto(projectsPath);
  await page.waitForLoadState('networkidle');
  const linkedCard = page.locator('[data-testid="project-card"]', { hasText: linkedProjectName });
  await expect(linkedCard).toContainText(okrTitle);

  const cardsOkrFilter = page.getByTestId('projects-hr-okr-filter');
  await expect(cardsOkrFilter).toBeVisible();
  await cardsOkrFilter.selectOption(matchingObjVal!);
  await expect(page.locator('[data-testid="project-card"]', { hasText: linkedProjectName })).toBeVisible();
  await expect(page.locator('[data-testid="project-card"]', { hasText: standaloneProjectName })).toHaveCount(0);

  // 4. Switch to Portfolio view -> verify Company OKR column badge & filter
  await page.getByTestId('projects-view-portfolio').click();
  await expect(page.getByTestId('portfolio-table')).toBeVisible();
  await expect(page.getByTestId('portfolio-table')).toContainText(linkedProjectName);
  await expect(page.getByTestId('portfolio-table')).toContainText(okrTitle);
  await expect(page.getByTestId('portfolio-table')).not.toContainText(standaloneProjectName);

  // Clear filter on Portfolio -> both projects appear
  await page.getByTestId('portfolio-hr-okr-filter').selectOption('');
  await expect(page.getByTestId('portfolio-table')).toContainText(standaloneProjectName);

  // 5. Light, dark, and 360px mobile accessibility audits + >= 44px touch targets
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, projectsPath, 'light')));
  problems.push(...(await auditScreen(page, `${projectsPath}?view=portfolio`, 'dark')));
  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, projectsPath, 'light')));

  const filterBox = await page.getByTestId('projects-hr-okr-filter').boundingBox();
  expect(filterBox && filterBox.height >= 44).toBe(true);

  // 6. Unlink Company OKR from ProjectSettingsDialog and verify clean clear
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(linkedProjectPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-settings-button').click();
  const settingsDialog = page.getByTestId('project-settings-dialog');
  await expect(settingsDialog).toBeVisible();

  const settingsObjSelect = settingsDialog.getByTestId('settings-project-hr-okr-objective-select');
  await expect(settingsObjSelect).toHaveValue(matchingObjVal!);
  await settingsObjSelect.selectOption('');
  await settingsDialog.getByTestId('project-settings-save-btn').click();
  await expect(page.getByTestId('project-detail-hr-okr-badge')).toHaveCount(0);

  expect(problems, problems.join('\n')).toEqual([]);
  expect(consoleErrors, consoleErrors.join('\n')).toEqual([]);
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});
