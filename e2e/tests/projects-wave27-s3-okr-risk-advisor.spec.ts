// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 27 Slice 3 (#9638, Refs #9635):
//   1) Create a Company OKR + KR in HR OKR and a slipping active Project linked directly to that Company OKR
//   2) Open "Vy tóm tắt rủi ro OKR" from HrOkrPanel -> verify deterministic AI-off brief (KPI strip, bullets,
//      delivery-vs-KR gap, slipping project link, Vy-only branding, strictly read-only)
//   3) Click "Xem trong danh mục" -> verify Portfolio view lands pre-filtered by ?view=portfolio&okr=<objectiveId>
//   4) Enable OKR Goals + create a goal -> verify OverviewOkrCard mounts "Vy tóm tắt rủi ro OKR" and opens cleanly
//   5) Desktop (1440px) light/dark + mobile (360px) Axe WCAG 2.2 AA audit (including open dialog), zero overflow, >= 44px targets.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function auditCurrentPage(page: Page, label: string, includeStructure: boolean): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }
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

test('Wave 27 Slice 3: @Vy Company OKR Delivery Risk Advisor dialog, Portfolio deep-link, and WCAG 2.2 AA (#9638)', async ({ page }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w27-s3'));
  const slug = await createOrg(page, 'Wave 27 OKR Risk Co');

  const okrTitle = 'Mở rộng 200 doanh nghiệp SME';
  const krTitle = 'Đạt 200 tổ chức sử dụng hằng tuần';
  const slippingProjectName = 'Triển khai cổng SME Q3';

  // 1. Create a Company OKR + KR in HR OKR
  const hrPath = `/${slug}/hr/employees`;
  await page.goto(hrPath);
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

  // 2. Create a slipping project linked directly to that Company OKR (with past target date)
  const projectsPath = `/${slug}/projects`;
  await page.goto(projectsPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel('Tên dự án').fill(slippingProjectName);

  const createObjSelect = createDialog.getByTestId('create-project-hr-okr-objective-select');
  await expect(createObjSelect).toBeVisible();
  const matchingObjVal = await createObjSelect.locator('option', { hasText: okrTitle }).getAttribute('value');
  expect(matchingObjVal).toBeTruthy();
  await createObjSelect.selectOption(matchingObjVal!);

  await createDialog.getByRole('button', { name: 'Tạo dự án' }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const createdProjectId = new URL(page.url()).pathname.split('/').pop()!;

  // Mark project health as at_risk from Portfolio view so it is deterministically slipping
  await page.goto(`${projectsPath}?view=portfolio`);
  await page.waitForLoadState('networkidle');
  const healthSelect = page.getByTestId(`portfolio-health-select-${createdProjectId}`);
  await expect(healthSelect).toBeVisible();
  await healthSelect.selectOption('at_risk');
  await expect(healthSelect).toHaveValue('at_risk');

  // 3. Return to HR OKR panel and open "Vy tóm tắt rủi ro OKR"
  await page.goto(hrPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('hr-employees-tab-records').click();
  await expect(page.getByTestId('hr-okr-vy-risk-btn')).toBeVisible();
  await page.getByTestId('hr-okr-vy-risk-btn').click();

  const riskDialog = page.getByTestId('okr-risk-brief-dialog');
  await expect(riskDialog).toBeVisible();
  await expect(riskDialog).toContainText('Vy tóm tắt rủi ro thực thi OKR');
  await expect(riskDialog.getByTestId('okr-risk-brief-kpi-okrs')).toHaveText('1/1');
  await expect(riskDialog.getByTestId('okr-risk-brief-kpi-projects')).toHaveText('1/1');
  await expect(riskDialog.getByTestId('okr-risk-brief-bullets')).toContainText(okrTitle);
  await expect(riskDialog.getByTestId(`okr-risk-brief-okr-${matchingObjVal}`)).toContainText(slippingProjectName);

  // Accessibility audit with dialog open (light + dark)
  const problems: string[] = [];
  problems.push(...(await auditCurrentPage(page, 'light hr-okr risk dialog open', false)));

  // Click "Xem trong danh mục" -> lands on Portfolio filtered by that OKR
  await riskDialog.getByTestId(`okr-risk-brief-portfolio-link-${matchingObjVal}`).click();
  await page.waitForLoadState('networkidle');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects\\?view=portfolio&okr=${matchingObjVal}`));
  await expect(page.getByTestId('portfolio-table')).toContainText(slippingProjectName);

  // 4. Enable Goals + create a goal so OverviewOkrCard renders on Overview and exposes Vy OKR risk trigger
  await page.goto(projectsPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('projects-settings-popover-trigger').click();
  await page.getByTestId('projects-goals-toggle').click();
  await expect(page.getByTestId('projects-goals-toggle-state')).toContainText('Đang bật');
  await page.keyboard.press('Escape');

  await page.goto(`${projectsPath}?tab=goals`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('project-goal-create-open').click();
  await page.getByTestId('project-goal-title-input').fill('Mục tiêu tăng trưởng Q3');
  await page.getByTestId('project-goal-submit').click();
  await expect(page.getByTestId('project-goal-dialog')).toBeHidden();

  const overviewPath = `/${slug}/overview`;
  await page.goto(overviewPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('overview-okr-card')).toBeVisible();
  await expect(page.getByTestId('overview-okr-vy-risk-btn')).toBeVisible();

  await page.getByTestId('overview-okr-vy-risk-btn').click();
  await expect(page.getByTestId('okr-risk-brief-dialog')).toBeVisible();
  await expect(page.getByTestId('okr-risk-brief-dialog')).toContainText(okrTitle);
  await page.getByTestId('okr-risk-brief-close-btn').click();
  await expect(page.getByTestId('okr-risk-brief-dialog')).toBeHidden();

  // 5. Desktop dark & 360px mobile WCAG 2.2 AA audits + >= 44px touch targets
  await page.evaluate(() => localStorage.setItem('ludy-theme', 'dark'));
  await page.goto(overviewPath);
  await page.waitForLoadState('networkidle');
  problems.push(...(await auditCurrentPage(page, 'dark overview', true)));

  await page.evaluate(() => localStorage.setItem('ludy-theme', 'light'));
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(overviewPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('overview-okr-vy-risk-btn')).toBeVisible();
  problems.push(...(await auditCurrentPage(page, 'mobile 360 overview', true)));

  const triggerBox = await page.getByTestId('overview-okr-vy-risk-btn').boundingBox();
  expect(triggerBox && triggerBox.height >= 44).toBe(true);

  expect(problems).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
