// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 18C Slice 3 (Refs #8596, Refs #8593):
//   1) Creates an org and project and opens the Automations tab with AI OFF
//   2) Types a Vietnamese SME SLA prompt -> verifies deterministic fallback preview + populated visual form (zero auto-write)
//   3) Explicitly clicks Save -> verifies persisted rule survives page reload
//   4) Clicks a Vietnamese SME example chip -> verifies preview + explicit Save persists second rule
//   5) Submits a gibberish prompt -> verifies clean notice and zero junk rule created
//   6) Runs desktop (1440px) & 375px mobile light/dark Axe WCAG 2.2 AA audit (0 serious/critical, 0 overflow, >=44px targets)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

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

async function runAxeAudit(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('deterministic Vietnamese NL rule builder (AI off), example chips, explicit save & WCAG 2.2 AA (#8596)', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w18c-nl'));
  const slug = await createOrg(page, 'Wave 18C NL Co');

  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');

  // Create project
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await createDialog.getByLabel('Tên dự án').fill('Dự án Quy tắc Tự động');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const projectPath = new URL(page.url()).pathname;
  const automationsPath = `${projectPath}?view=automations`;

  // Open Automations tab via More menu
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('view-toggle-automations')).toBeVisible();
  await page.getByTestId('view-toggle-automations').click();
  const studio = page.getByTestId('project-automation-studio');
  await expect(studio).toBeVisible({ timeout: 15_000 });
  await expect(studio.getByTestId('project-automation-nl-bar')).toBeVisible();
  await expect(studio.getByTestId('automations-cap-badge')).toContainText('0/25');

  // Step 1: Type a natural Vietnamese SME SLA prompt with AI OFF -> preview & visual builder populate, zero auto-write
  await test.step('Step 1: Type Vietnamese SLA prompt with AI off and save via visual builder', async () => {
    const promptInput = studio.getByTestId('automations-vy-prompt-input');
    const draftBtn = studio.getByTestId('automations-vy-draft-btn');
    await promptInput.fill('Khi công việc quá hạn 2 ngày thì nâng ưu tiên khẩn cấp và báo chủ dự án');
    await expect(draftBtn).toBeEnabled();
    await draftBtn.click();

    await expect(studio.getByTestId('automations-vy-draft-preview')).toBeVisible({ timeout: 15_000 });
    await expect(studio.getByTestId('automations-nl-mode-hint')).toContainText('Bản nháp tạo theo quy tắc khi tắt AI');
    await expect(studio.getByTestId('automations-nl-mode-badge')).toBeVisible();

    // Visual builder is populated for preview/tweaking, and zero rules were auto-created yet
    await expect(studio.getByTestId('automations-rule-trigger-select')).toHaveValue('task.overdue');
    await expect(studio.getByTestId('automations-rule-name-input')).toHaveValue(/quá hạn 2 ngày/i);
    await expect(studio.getByTestId('automations-cap-badge')).toContainText('0/25');

    // Explicit Save via the visual Rule Builder form
    await studio.getByTestId('automations-rule-create-btn').click();
    await expect(studio.getByTestId('automations-cap-badge')).toContainText('1/25', { timeout: 15_000 });
    await expect(studio.getByTestId('automations-rules-list')).toContainText(/quá hạn 2 ngày/i);
  });

  // Step 2: Click a Vietnamese SME example chip -> preview populates -> Save via preview button
  await test.step('Step 2: Click milestone handoff chip and explicitly save drafted rule', async () => {
    const chip = studio.getByTestId('automations-nl-chip-milestone_handoff');
    await expect(chip).toBeVisible();
    await chip.click();

    await expect(studio.getByTestId('automations-vy-draft-preview')).toBeVisible({ timeout: 15_000 });
    await expect(studio.getByTestId('automations-rule-trigger-select')).toHaveValue('milestone.completed');
    await expect(studio.getByTestId('automations-cap-badge')).toContainText('1/25');

    await studio.getByTestId('automations-vy-save-draft-btn').click();
    await expect(studio.getByTestId('automations-cap-badge')).toContainText('2/25', { timeout: 15_000 });
    await expect(studio.getByTestId('automations-rules-list')).toContainText(/cột mốc/i);
  });

  // Step 3: Gibberish prompt produces clean notice and zero junk rule
  await test.step('Step 3: Reject gibberish prompt without creating junk draft', async () => {
    await studio.getByTestId('automations-vy-prompt-input').fill('xyz abc 99999 random text');
    await studio.getByTestId('automations-vy-draft-btn').click();
    await expect(studio.getByTestId('automations-vy-ai-notice')).toBeVisible({ timeout: 15_000 });
    await expect(studio.getByTestId('automations-vy-draft-preview')).toBeHidden();
    await expect(studio.getByTestId('automations-cap-badge')).toContainText('2/25');
  });

  // Step 4: Verify persisted rules survive reload
  await test.step('Step 4: Reload page and verify persisted rules remain', async () => {
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(studio.getByTestId('automations-cap-badge')).toContainText('2/25', { timeout: 15_000 });
    await expect(studio.getByTestId('automations-rules-list')).toContainText(/quá hạn 2 ngày/i);
    await expect(studio.getByTestId('automations-rules-list')).toContainText(/cột mốc/i);
  });

  // Step 5: Desktop light/dark & 375px mobile light/dark Axe WCAG 2.2 AA audit + >=44px touch targets
  await test.step('Step 5: Desktop & 375px mobile light/dark WCAG 2.2 AA & touch targets', async () => {
    const problems: string[] = [];

    await applyThemeAndGoto(page, automationsPath, 'light');
    await expect(page.getByTestId('project-automation-nl-bar')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'desktop-1440-light')));
    problems.push(...(await runAxeAudit(page, 'desktop-1440-light')));

    await applyThemeAndGoto(page, automationsPath, 'dark');
    await expect(page.getByTestId('project-automation-nl-bar')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'desktop-1440-dark')));
    problems.push(...(await runAxeAudit(page, 'desktop-1440-dark')));

    await page.setViewportSize({ width: 375, height: 812 });

    await applyThemeAndGoto(page, automationsPath, 'light');
    await expect(page.getByTestId('project-automation-nl-bar')).toBeVisible({ timeout: 15_000 });
    const draftBtnBox = await page.getByTestId('automations-vy-draft-btn').boundingBox();
    const chipBox = await page.getByTestId('automations-nl-chip-sla_overdue').boundingBox();
    expect(draftBtnBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(chipBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-light')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-light')));

    await applyThemeAndGoto(page, automationsPath, 'dark');
    await expect(page.getByTestId('project-automation-nl-bar')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark')));

    expect(problems).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
