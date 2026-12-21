// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 27 Slice 2 (#9637, Refs #9635):
//   1) Create a Company OKR with two KRs (percent + currency) in HR OKR
//   2) Link Projects directly to that Company OKR + KRs (with projects_goals_enabled = false default) and add tasks (1 done, 1 todo -> 50%)
//   3) Return to HR OKR: verify clickable project chips (name, live %, done/total, slipping badge),
//      explicit 1-click "Cập nhật tiến độ KR từ dự án" metric-safe prefill (percent updates currentValue;
//      currency preserves currentValue untouched & prefills note) with explicit human Save
//   4) Open Org Overview: verify OverviewOkrCard Company OKR strip renders linked project health and clicks through to project detail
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

test('Wave 27 Slice 2: 2-Way HR OKR Linked Projects Rollup, Metric-Safe Prefill, Overview Strip & WCAG 2.2 AA (#9637)', async ({ page }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w27-s2'));
  const slug = await createOrg(page, 'Wave 27 Rollup Co');

  const hrEmployeesPath = `/${slug}/hr/employees`;
  const projectsPath = `/${slug}/projects`;
  const overviewPath = `/${slug}/overview`;

  const okrTitle = 'Mở rộng triển khai nền tảng SME';
  const krPercentTitle = 'Hoàn thành 100% kế hoạch ra mắt';
  const krCurrencyTitle = 'Đạt 500 triệu doanh thu gói SME';
  const projPercentName = 'Dự án Triển khai Gói SME';
  const projCurrencyName = 'Dự án Mở rộng Đối tác Bán hàng';

  // 1. Create Company OKR + 2 KRs (percent + currency) in HR OKR
  await page.goto(hrEmployeesPath);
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

  // Add KR 1 (percent)
  await objCard.getByRole('button', { name: '+ Thêm kết quả then chốt' }).click();
  const addKrForm = objCard.getByTestId('hr-okr-add-kr-form');
  await addKrForm.locator('input[id^="hr-okr-kr-title-"]').fill(krPercentTitle);
  await addKrForm.getByRole('button', { name: 'Lưu kết quả then chốt' }).click();
  await expect(addKrForm).toBeHidden();

  // Add KR 2 (currency) and record initial revenue = 125000000 via Check-in
  await objCard.getByRole('button', { name: '+ Thêm kết quả then chốt' }).click();
  const addKrForm2 = objCard.getByTestId('hr-okr-add-kr-form');
  await addKrForm2.locator('input[id^="hr-okr-kr-title-"]').fill(krCurrencyTitle);
  await addKrForm2.locator('select[id^="hr-okr-kr-metric-"]').selectOption('currency');
  await addKrForm2.locator('input[id^="hr-okr-kr-target-"]').fill('500000000');
  await addKrForm2.locator('input[id^="hr-okr-kr-unit-"]').fill('VND');
  await addKrForm2.getByRole('button', { name: 'Lưu kết quả then chốt' }).click();
  await expect(addKrForm2).toBeHidden();

  const krCurrencyRow = objCard.locator('[data-testid^="hr-okr-kr-"]', { hasText: krCurrencyTitle });
  await krCurrencyRow.locator('[data-testid^="hr-okr-checkin-open-"]').click();
  await krCurrencyRow.getByTestId('hr-okr-checkin-current-input').fill('125000000');
  await krCurrencyRow.getByTestId('hr-okr-checkin-note-input').fill('Doanh thu chốt đợt 1.');
  await krCurrencyRow.getByTestId('hr-okr-checkin-save-btn').click();
  await expect(krCurrencyRow).toContainText('125000000/500000000');

  // 2. Create 2 Projects directly linked to Company OKR + KRs (projects_goals_enabled remains default OFF)
  const createLinkedProject = async (projectName: string, krText: string) => {
    await page.goto(projectsPath);
    await page.waitForLoadState('networkidle');
    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await expect(createDialog).toBeVisible();
    await createDialog.getByLabel('Tên dự án').fill(projectName);

    const objSelect = createDialog.getByTestId('create-project-hr-okr-objective-select');
    const objVal = await objSelect.locator('option', { hasText: okrTitle }).getAttribute('value');
    expect(objVal).toBeTruthy();
    await objSelect.selectOption(objVal!);

    const krSelect = createDialog.getByTestId('create-project-hr-okr-kr-select');
    const krVal = await krSelect.locator('option', { hasText: krText }).getAttribute('value');
    expect(krVal).toBeTruthy();
    await krSelect.selectOption(krVal!);

    await createDialog.getByRole('button', { name: 'Tạo dự án' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
    return new URL(page.url()).pathname;
  };

  const projPercentPath = await createLinkedProject(projPercentName, krPercentTitle);
  const projPercentId = projPercentPath.split('/').pop()!;

  // Add 2 tasks to projPercentName: 1 todo (via header dialog) + 1 done (via quick-add-done) -> 50% (1/2)
  await page.getByTestId('project-header-add-task-button').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await expect(addDialog).toBeVisible();
  await addDialog.getByTestId('project-header-add-task-title').fill('Kiểm thử bản phát hành');
  await addDialog.locator('button[type="submit"]').click();
  await expect(addDialog).toBeHidden();
  await expect(page.getByText('Kiểm thử bản phát hành').first()).toBeVisible();

  await page.getByTestId('quick-add-done').click();
  const quickAddDone = page.getByTestId('quick-add-form-done');
  await expect(quickAddDone).toBeVisible();
  await quickAddDone.getByLabel('Tên việc').fill('Hoàn tất cấu hình triển khai');
  await quickAddDone.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(quickAddDone).toBeHidden();
  await expect(page.getByText('Hoàn tất cấu hình triển khai').first()).toBeVisible();

  await createLinkedProject(projCurrencyName, krCurrencyTitle);

  // 3. Open HR OKR screen: verify clickable project chips and metric-safe 1-click check-in prefill
  await page.goto(hrEmployeesPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('hr-employees-tab-records').click();
  const okrPanel = page.getByTestId('hr-okr-panel');
  await expect(okrPanel).toBeVisible();

  const reloadedObj = okrPanel.locator('[data-testid^="hr-okr-objective-"]', { hasText: okrTitle });
  await expect(reloadedObj).toContainText(projPercentName);
  await expect(reloadedObj).toContainText('50% (1/2)');

  // KR 1 (percent): click "Cập nhật tiến độ KR từ dự án" -> prefills 50, requires explicit Save
  const krPercentRow = reloadedObj.locator('[data-testid^="hr-okr-kr-"]', { hasText: krPercentTitle });
  const prefillPctBtn = krPercentRow.locator('[data-testid^="hr-okr-prefill-projects-"]');
  await expect(prefillPctBtn).toBeVisible();
  await prefillPctBtn.click();
  await expect(krPercentRow.getByTestId('hr-okr-checkin-prefill-banner')).toBeVisible();
  await expect(krPercentRow.getByTestId('hr-okr-checkin-current-input')).toHaveValue('50');
  await expect(krPercentRow.getByTestId('hr-okr-checkin-note-input')).toHaveValue(new RegExp(projPercentName));
  await krPercentRow.getByTestId('hr-okr-checkin-save-btn').click();
  await expect(krPercentRow.getByTestId('hr-okr-checkin-form')).toHaveCount(0);
  await expect(krPercentRow).toContainText('50/100 (50%)');

  // KR 2 (currency): click "Cập nhật tiến độ KR từ dự án" -> keeps 125000000 UNTOUCHED, prefills note
  const krCurrencyRow2 = reloadedObj.locator('[data-testid^="hr-okr-kr-"]', { hasText: krCurrencyTitle });
  await krCurrencyRow2.locator('[data-testid^="hr-okr-prefill-projects-"]').click();
  await expect(krCurrencyRow2.getByTestId('hr-okr-checkin-current-input')).toHaveValue('125000000');
  await expect(krCurrencyRow2.getByTestId('hr-okr-checkin-note-input')).toHaveValue(new RegExp(projCurrencyName));
  await krCurrencyRow2.getByTestId('hr-okr-checkin-save-btn').click();
  await expect(krCurrencyRow2).toContainText('125000000/500000000');

  // 4. Open Org Overview: verify Company OKR alignment strip renders even with goals OFF & links to project detail
  await page.goto(overviewPath);
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('overview-okr-card')).toBeVisible();
  const strip = page.getByTestId('overview-company-okr-strip');
  await expect(strip).toBeVisible();
  await expect(strip).toContainText(okrTitle);
  await expect(strip).toContainText(projPercentName);

  const overviewProjChip = strip.locator(`a[href="/${slug}/projects/${projPercentId}"]`).first();
  await expect(overviewProjChip).toBeVisible();
  await overviewProjChip.click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/${projPercentId}$`));

  // 5. Desktop (1440px) light/dark + mobile (360px) Axe WCAG 2.2 AA audits & >= 44px touch targets
  const problems: string[] = [];
  problems.push(...(await auditScreen(page, overviewPath, 'light')));
  problems.push(...(await auditScreen(page, overviewPath, 'dark')));

  await page.setViewportSize({ width: 360, height: 800 });
  problems.push(...(await auditScreen(page, overviewPath, 'light')));
  const mobileChipBox = await page
    .getByTestId('overview-company-okr-strip')
    .locator(`a[href="/${slug}/projects/${projPercentId}"]`)
    .first()
    .boundingBox();
  expect(mobileChipBox && mobileChipBox.height >= 44).toBe(true);

  await page.goto(hrEmployeesPath);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('hr-employees-tab-records').click();
  const mobilePrefillBtn = page.locator('[data-testid^="hr-okr-prefill-projects-"]').first();
  await expect(mobilePrefillBtn).toBeVisible();
  const mobilePrefillBox = await mobilePrefillBtn.boundingBox();
  expect(mobilePrefillBox && mobilePrefillBox.height >= 44).toBe(true);

  expect(problems, problems.join('\n')).toEqual([]);
  expect(consoleErrors, consoleErrors.join('\n')).toEqual([]);
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});
