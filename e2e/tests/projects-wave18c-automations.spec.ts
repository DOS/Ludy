// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 18C Slice 2 (Refs #8595, Refs #8593):
//   1) Opens Project Automations Studio UX v2 and verifies 14 categorized SME recipes + ARIA category tablist keyboard nav
//   2) Filters recipes by category, loads a Vietnamese SME recipe into the builder, inspects the live KHI/NEU/THI preview, and saves
//   3) Activates a second Vietnamese SME recipe in 1 click ("Dùng công thức này") and verifies plain-Vietnamese KHI/NEU/THI summaries persist across reload
//   4) Runs desktop (1440px) + 375px mobile light/dark Axe WCAG 2.2 AA audit (0 serious/critical, 0 horizontal overflow, >= 44px touch targets)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (metrics.scrollWidth > metrics.innerWidth + 1) {
    problems.push(`${label}: horizontal overflow (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`);
  }
  return problems;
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

async function applyThemeAndGoto(page: Page, path: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

async function openAutomationsDialog(page: Page): Promise<Locator> {
  await page.getByTestId('project-actions-menu-trigger').click();
  await page.getByTestId('project-automations-button').click();
  const dialog = page.getByTestId('project-automations-dialog');
  await waitOpacitySettled(dialog);
  return dialog;
}

test('Wave 18C Slice 2 Vietnamese SME Recipe Library, live KHI/NEU/THI preview & 375px WCAG 2.2 AA (#8595)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('proj-w18c'));
  const slug = await createOrg(page, 'Wave 18C Automations Co');

  await page.goto(`/o/${slug}/projects`);
  await page.waitForLoadState('networkidle');

  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Tự động hóa 18C');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;

  await test.step('Step 1: Filter 14 recipes by category (keyboard & click), customize SME recipe, verify live KHI/NEU/THI preview and save', async () => {
    const autoDialog = await openAutomationsDialog(page);

    const gallery = autoDialog.getByTestId('automation-template-gallery');
    await expect(gallery).toBeVisible();
    await expect(gallery.locator('[data-testid^="automation-template-card-"]')).toHaveCount(14);

    // Keyboard navigation across ARIA role="tablist" categories
    const allTab = autoDialog.getByTestId('automation-recipe-category-tab-all');
    const slaTab = autoDialog.getByTestId('automation-recipe-category-tab-sla_alerts');
    const teamTab = autoDialog.getByTestId('automation-recipe-category-tab-team_milestones');

    await allTab.focus();
    await page.keyboard.press('ArrowRight');
    await expect(slaTab).toHaveAttribute('aria-selected', 'true');
    await expect(slaTab).toBeFocused();
    await expect(gallery.locator('[data-testid^="automation-template-card-"]')).toHaveCount(4);
    await expect(autoDialog.getByTestId('automation-template-card-overdue_2d_escalate')).toBeVisible();
    await expect(autoDialog.getByTestId('automation-template-card-urgent_unassigned_alert')).toBeVisible();

    // Load overdue_2d_escalate into builder and verify live KHI/NEU/THI preview
    await autoDialog.getByTestId('automation-template-load-overdue_2d_escalate').click();
    const livePreview = autoDialog.getByTestId('automation-builder-live-preview-sentence');
    await expect(livePreview).toContainText('KHI');
    await expect(livePreview).toContainText('công việc quá hạn');
    await expect(livePreview).toContainText('NẾU');
    await expect(livePreview).toContainText('Số ngày quá hạn >= 2 ngày');
    await expect(livePreview).toContainText('THÌ');
    await expect(livePreview).toContainText('đổi mức ưu tiên thành Cao, báo chủ dự án và đăng tin vào Thảo luận dự án');

    // Save customized rule and verify plain-Vietnamese summary renders on the saved rule card
    await autoDialog.getByTestId('automations-rule-create-btn').click();
    const rulesList = autoDialog.getByTestId('automations-rules-list');
    await expect(rulesList).toContainText('Leo thang việc quá hạn từ 2 ngày', { timeout: 15_000 });
    const overdueItem = rulesList.locator('[data-testid^="automation-rule-item-"]', {
      hasText: 'Leo thang việc quá hạn từ 2 ngày',
    });
    const overdueSummary = overdueItem.locator('[data-testid^="automation-rule-summary-"]');
    await expect(overdueSummary).toContainText('KHI');
    await expect(overdueSummary).toContainText('công việc quá hạn');
    await expect(overdueSummary).toContainText('NẾU');
    await expect(overdueSummary).toContainText('Số ngày quá hạn >= 2 ngày');
    await expect(overdueSummary).toContainText('THÌ');
    await expect(overdueSummary).toContainText('đổi mức ưu tiên thành Cao, báo chủ dự án và đăng tin vào Thảo luận dự án');

    // Switch category via click to team_milestones and activate acceptance handoff in 1 click
    await teamTab.click();
    await expect(teamTab).toHaveAttribute('aria-selected', 'true');
    const handoffBtn = autoDialog.getByTestId('automation-template-install-milestone_done_acceptance_handoff');
    await expect(handoffBtn).toContainText('Dùng công thức này');
    await handoffBtn.click();

    const handoffItem = rulesList.locator('[data-testid^="automation-rule-item-"]', {
      hasText: 'Hoàn thành cột mốc -> tạo việc nghiệm thu & ký eSign',
    });
    await expect(handoffItem).toBeVisible({ timeout: 15_000 });
    await expect(handoffItem.locator('[data-testid^="automation-rule-summary-"]')).toContainText(
      'Lập biên bản nghiệm thu & gửi khách ký eSign',
    );
    await expect(autoDialog.getByTestId('automations-cap-badge')).toContainText('2/25');

    // Desktop light Axe audit while Studio dialog is open
    expect(await runAxeAudit(page, 'desktop-light-automations-dialog', false)).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(autoDialog).toBeHidden();
  });

  await test.step('Step 2: Verify persisted plain-Vietnamese rules after reload + desktop dark & 375px mobile light/dark WCAG 2.2 AA', async () => {
    const problems: string[] = [];

    // Desktop dark audit on project page + open Automations dialog
    await applyThemeAndGoto(page, projectPath, 'dark');
    problems.push(...(await runAxeAudit(page, 'desktop-dark-project', true)));
    const darkDialog = await openAutomationsDialog(page);
    await expect(darkDialog.getByTestId('automations-rules-list')).toContainText('Leo thang việc quá hạn từ 2 ngày');
    await expect(darkDialog.getByTestId('automations-rules-list')).toContainText(
      'Lập biên bản nghiệm thu & gửi khách ký eSign',
    );
    problems.push(...(await runAxeAudit(page, 'desktop-dark-automations-dialog', false)));
    await page.keyboard.press('Escape');
    await expect(darkDialog).toBeHidden();

    // 375px mobile light + touch targets >= 44px + zero horizontal overflow
    await page.setViewportSize({ width: 375, height: 812 });
    await applyThemeAndGoto(page, projectPath, 'light');
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-light-project')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-light-project', true)));

    const mobileLightDialog = await openAutomationsDialog(page);
    const mobileSlaTab = mobileLightDialog.getByTestId('automation-recipe-category-tab-sla_alerts');
    await expect(async () => {
      const box = await mobileSlaTab.boundingBox();
      expect(box && box.height >= 44).toBe(true);
    }).toPass({ timeout: 3000 });
    await mobileSlaTab.click();
    const mobileInstallBtn = mobileLightDialog.getByTestId('automation-template-install-overdue_2d_escalate');
    await expect(async () => {
      const box = await mobileInstallBtn.boundingBox();
      expect(box && box.height >= 44).toBe(true);
    }).toPass({ timeout: 3000 });

    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-light-automations-dialog')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-light-automations-dialog', false)));
    await page.keyboard.press('Escape');
    await expect(mobileLightDialog).toBeHidden();

    // 375px mobile dark + zero horizontal overflow
    await applyThemeAndGoto(page, projectPath, 'dark');
    const mobileDarkDialog = await openAutomationsDialog(page);
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark-automations-dialog')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark-automations-dialog', false)));
    await page.keyboard.press('Escape');
    await expect(mobileDarkDialog).toBeHidden();

    expect(problems).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
