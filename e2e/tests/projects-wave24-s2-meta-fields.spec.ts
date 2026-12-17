// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 24 Slice 2 (#9477, Refs #9475):
//   1) Org owner manages Project Meta Fields: 1-click "Bộ mẫu Hợp đồng & Khách hàng" pack (idempotent) + @Vy ProposalSurface advisor
//   2) Project Settings typed meta field editing (Client, Contract code, Contract value in VND & USD)
//   3) Projects list cards metadata pills & currency-grouped decimal.js rollup bar
//   4) Portfolio table active meta columns, currency-grouped totals footer & formula-safe CSV export download
//   5) Non-admin org member gating (hides manage button & disables project meta edits)
//   6) 1440px & 375px light/dark Axe WCAG 2.2 AA audits, >= 44px touch targets, 0 horizontal overflow
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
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
  await page.evaluate(() =>
    Promise.all(
      document.getAnimations().map((a) => {
        const timing = a.effect?.getComputedTiming();
        if (timing?.iterations !== Infinity) return a.finished.catch(() => {});
      }),
    ),
  );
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

async function applyThemeAndGoto(page: Page, path: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

async function createProjectFromList(page: Page, slug: string, name: string): Promise<string> {
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill(name);
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  return new URL(page.url()).pathname.split('/').pop()!;
}

test('Wave 24 Slice 2: Org Project Meta Fields, VN SME Pack, @Vy ProposalSurface, Portfolio Totals & CSV (#9477)', async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w24-s2'));
  const slug = await createOrg(page, 'Wave 24 S2 Agency');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }

  const projectsPath = `/${slug}/projects`;
  const portfolioPath = `/${slug}/projects?view=portfolio`;

  let clientFieldId = '';
  let codeFieldId = '';
  let valueFieldId = '';

  await test.step('Step 1: Owner installs 1-click VN SME pack and reviews @Vy suggestions inside ProposalSurface', async () => {
    await page.goto(projectsPath);
    await page.waitForLoadState('networkidle');

    const manageBtn = page.getByTestId('projects-meta-fields-button');
    await expect(manageBtn).toBeVisible();
    await manageBtn.click();

    const dialog = page.getByTestId('project-meta-fields-dialog');
    await waitOpacitySettled(dialog);

    // 1-click VN SME pack ("Bộ mẫu Hợp đồng & Khách hàng")
    const packBtn = dialog.getByTestId('meta-fields-vn-pack-apply');
    await expect(packBtn).toContainText('Bộ mẫu Hợp đồng & Khách hàng');
    await packBtn.click();

    await expect(dialog.getByTestId('meta-fields-active-list')).toContainText('Khách hàng');
    await expect(dialog.getByTestId('meta-fields-active-list')).toContainText('Mã HĐ');
    await expect(dialog.getByTestId('meta-fields-active-list')).toContainText('Giá trị HĐ');
    await expect(dialog.getByTestId('meta-fields-cap-badge')).toContainText('3/15');
    await expect(packBtn).toBeDisabled();
    await expect(packBtn).toContainText('Đã có đủ');

    const rows = dialog.locator('[data-testid^="meta-field-row-"]');
    await expect(rows).toHaveCount(3);
    const clientRow = rows.filter({ hasText: 'Khách hàng' }).first();
    const codeRow = rows.filter({ hasText: 'Mã HĐ' }).first();
    const valueRow = rows.filter({ hasText: 'Giá trị HĐ' }).first();
    clientFieldId = (await clientRow.getAttribute('data-testid'))!.replace('meta-field-row-', '');
    codeFieldId = (await codeRow.getAttribute('data-testid'))!.replace('meta-field-row-', '');
    valueFieldId = (await valueRow.getAttribute('data-testid'))!.replace('meta-field-row-', '');

    // @Vy Schema Advisor inside ProposalSurface (works deterministically with AI off; never auto-writes)
    await dialog.getByTestId('meta-fields-vy-suggest-btn').click();
    const proposalSurface = dialog.getByTestId('meta-fields-vy-proposal-surface');
    await expect(proposalSurface).toBeVisible({ timeout: 15_000 });
    await expect(proposalSurface.getByTestId('meta-fields-vy-mode-badge')).toBeVisible();
    await expect(rows).toHaveCount(3);

    // Pick only 1 suggestion and approve explicitly
    const checkboxes = proposalSurface.locator('[data-testid^="meta-fields-vy-checkbox-"]');
    const suggestionCount = await checkboxes.count();
    expect(suggestionCount).toBeGreaterThan(0);
    for (let i = 1; i < suggestionCount; i += 1) {
      await checkboxes.nth(i).click();
    }
    await proposalSurface.getByTestId('meta-fields-vy-apply-btn').click();
    await expect(proposalSurface).toBeHidden({ timeout: 15_000 });
    await expect(rows).toHaveCount(4);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  let projectAId = '';
  let projectBId = '';

  await test.step('Step 2: Create 2 projects and save typed meta field values (VND + USD) in ProjectSettingsDialog', async () => {
    projectAId = await createProjectFromList(page, slug, 'Triển khai ERP Minh Phát');
    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-settings-button').click();
    const settingsA = page.getByTestId('project-settings-dialog');
    await waitOpacitySettled(settingsA);
    await expect(settingsA.getByTestId('project-settings-meta-fields-section')).toBeVisible();

    await settingsA.getByTestId(`project-meta-field-input-${clientFieldId}`).fill('Công ty Minh Phát');
    await settingsA.getByTestId(`project-meta-field-input-${codeFieldId}`).fill('HD-2026-01');
    await settingsA.getByTestId(`project-meta-field-input-${valueFieldId}`).fill('150000000');
    await expect(settingsA.getByTestId(`project-meta-field-preview-${valueFieldId}`)).toContainText('150.000.000');
    await settingsA.getByTestId('project-settings-save-btn').click();
    await expect(page.getByText('Đã lưu trường thông tin dự án.')).toBeVisible({ timeout: 15_000 });
    await expect(settingsA.getByTestId('project-settings-save-btn')).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(settingsA).toBeHidden();

    projectBId = await createProjectFromList(page, slug, 'App Bán Hàng An Bình');
    await page.getByTestId('project-actions-menu-trigger').click();
    await page.getByTestId('project-settings-button').click();
    const settingsB = page.getByTestId('project-settings-dialog');
    await waitOpacitySettled(settingsB);

    await settingsB.getByTestId(`project-meta-field-input-${clientFieldId}`).fill('=SUM(1,2)');
    await settingsB.getByTestId(`project-meta-field-input-${codeFieldId}`).fill('HD-2026-02');
    await settingsB.getByTestId(`project-meta-field-input-${valueFieldId}`).fill('5000.50');
    await settingsB.getByTestId(`project-meta-field-currency-${valueFieldId}`).selectOption('USD');
    await settingsB.getByTestId('project-settings-save-btn').click();
    await expect(page.getByText('Đã lưu trường thông tin dự án.')).toBeVisible({ timeout: 15_000 });
    await expect(settingsB.getByTestId('project-settings-save-btn')).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(settingsB).toBeHidden();
  });

  await test.step('Step 3: Projects list shows card pills and currency-grouped rollup summary bar', async () => {
    await page.goto(projectsPath);
    await page.waitForLoadState('networkidle');

    const rollupBar = page.getByTestId('projects-meta-rollup-bar');
    await expect(rollupBar).toBeVisible();
    await expect(rollupBar.getByTestId(`projects-meta-rollup-sum-${valueFieldId}-VND`)).toContainText('150.000.000');
    await expect(rollupBar.getByTestId(`projects-meta-rollup-sum-${valueFieldId}-USD`)).toContainText('5.000,5');

    const cardA = page.locator(`[data-testid="project-card"][data-project-id="${projectAId}"]`);
    await expect(cardA.getByTestId(`project-card-meta-pill-${clientFieldId}`)).toContainText('Công ty Minh Phát');
    await expect(cardA.getByTestId(`project-card-meta-pill-${valueFieldId}`)).toContainText('150.000.000');
  });

  await test.step('Step 4: Portfolio Table shows meta columns, currency-grouped totals footer, and formula-safe CSV export', async () => {
    await page.goto(portfolioPath);
    await page.waitForLoadState('networkidle');

    await expect(page.getByTestId(`portfolio-meta-head-${clientFieldId}`)).toContainText('Khách hàng');
    await expect(page.getByTestId(`portfolio-meta-head-${valueFieldId}`)).toContainText('Giá trị HĐ');
    await expect(page.getByTestId(`portfolio-meta-cell-${projectAId}-${clientFieldId}`)).toContainText('Công ty Minh Phát');
    await expect(page.getByTestId(`portfolio-meta-cell-${projectBId}-${valueFieldId}`)).toContainText('5.000,5');

    const footer = page.getByTestId('portfolio-totals-footer');
    await expect(footer).toBeVisible();
    await expect(footer.getByTestId(`portfolio-totals-currency-${valueFieldId}-VND`)).toContainText('150.000.000');
    await expect(footer.getByTestId(`portfolio-totals-currency-${valueFieldId}-USD`)).toContainText('5.000,5');

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('portfolio-export-csv').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.csv$/);
    const csvPath = await download.path();
    expect(csvPath).toBeTruthy();
    const csvText = readFileSync(csvPath!, 'utf8');
    expect(csvText.startsWith('\uFEFF')).toBe(true);
    expect(csvText).toContain('Khách hàng');
    expect(csvText).toContain('Giá trị HĐ');
    expect(csvText).toContain('150000000 VND');
    expect(csvText).toContain('5000.5 USD');
    // Leading '=' formula in Project B client value must be neutralized with leading apostrophe.
    expect(csvText).toContain(`"'=SUM(1,2)"`);
  });

  await test.step('Step 5: Non-admin org member sees no manage button and cannot edit project meta values', async () => {
    const memberPage = await signInColleague(browser, slug, newEmail('proj-w24-s2-mem'), 'member');
    try {
      await memberPage.goto(projectsPath);
      await memberPage.waitForLoadState('networkidle');
      await expect(memberPage.getByTestId('projects-list')).toBeVisible();
      await expect(memberPage.getByTestId('projects-meta-fields-button')).toHaveCount(0);

      await memberPage.goto(`/${slug}/projects/${projectAId}`);
      await memberPage.waitForLoadState('networkidle');
      await memberPage.getByTestId('project-actions-menu-trigger').click();
      await memberPage.getByTestId('project-settings-button').click();
      const memberSettings = memberPage.getByTestId('project-settings-dialog');
      await waitOpacitySettled(memberSettings);
      await expect(memberSettings.getByTestId(`project-meta-field-input-${clientFieldId}`)).toBeDisabled();
      await expect(memberSettings.getByTestId('project-settings-save-btn')).toHaveCount(0);
    } finally {
      await memberPage.close();
    }
  });

  await test.step('Step 6: 1440px & 375px light/dark Axe WCAG 2.2 AA, >= 44px mobile touch targets & 0 overflow', async () => {
    const problems: string[] = [];

    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await applyThemeAndGoto(page, projectsPath, theme);
      await expect(page.getByTestId('projects-meta-rollup-bar')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}-projects`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}-projects`, true)));

      await applyThemeAndGoto(page, portfolioPath, theme);
      await expect(page.getByTestId('portfolio-totals-footer')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}-portfolio`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}-portfolio`, true)));
    }

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, projectsPath, theme);
      await expect(page.getByTestId('projects-meta-rollup-bar')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}-projects`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}-projects`, true)));

      await applyThemeAndGoto(page, portfolioPath, theme);
      await expect(page.getByTestId('portfolio-totals-footer')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}-portfolio`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}-portfolio`, true)));
    }

    // Check >= 44px mobile touch targets and open dialog Axe in 375px dark mode
    await applyThemeAndGoto(page, projectsPath, 'dark');
    const manageBtn = page.getByTestId('projects-meta-fields-button');
    const manageBox = await manageBtn.boundingBox();
    expect(manageBox && manageBox.height >= 44).toBe(true);
    await manageBtn.click();
    const dialog = page.getByTestId('project-meta-fields-dialog');
    await waitOpacitySettled(dialog);
    const packBox = await dialog.getByTestId('meta-fields-vn-pack-apply').boundingBox();
    expect(packBox && packBox.height >= 44).toBe(true);
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark-meta-dialog')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark-meta-dialog', false)));
    await page.keyboard.press('Escape');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
