// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 24 Slice 3 (#9478, Refs #9475):
//   1) Overview hides OverviewOkrCard cleanly when OKRs are disabled or empty
//   2) Overview prioritizes up to 4 goals (stale >7d first with >7 ngày chưa cập nhật pill, off_track, at_risk, active)
//   3) 1-click Check-in opens ProjectGoalCheckinDialog directly from Overview, supports @Vy draft + manual AI-off submit,
//      updates Overview immediately without reload, persists across reload, and links directly to Projects OKRs tab
//   4) Desktop (1440px) & mobile (375px) light/dark WCAG 2.2 AA audit, zero horizontal overflow, >= 44px touch targets
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec } from '../lib/db.ts';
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

async function createGoalViaModal(
  page: Page,
  opts: {
    title: string;
    status?: 'active' | 'achieved';
    health?: 'on_track' | 'at_risk' | 'off_track';
    progressMode?: 'manual' | 'metric';
    targetValue?: string;
    currentValue?: string;
    unit?: string;
  },
): Promise<string> {
  await page.getByTestId('project-goal-create-open').click();
  await expect(page.getByTestId('project-goal-dialog')).toBeVisible();
  await page.getByTestId('project-goal-title-input').fill(opts.title);
  if (opts.status) {
    await page.getByTestId('project-goal-status-select').selectOption(opts.status);
  }
  if (opts.health) {
    await page.getByTestId('project-goal-health-select').selectOption(opts.health);
  }
  if (opts.progressMode) {
    await page.getByTestId('project-goal-progress-mode-select').selectOption(opts.progressMode);
  }
  if (opts.progressMode === 'metric') {
    if (opts.targetValue) await page.getByTestId('project-goal-target-value-input').fill(opts.targetValue);
    if (opts.currentValue) await page.getByTestId('project-goal-current-value-input').fill(opts.currentValue);
    if (opts.unit) await page.getByTestId('project-goal-unit-input').fill(opts.unit);
  }
  await page.getByTestId('project-goal-submit').click();
  await expect(page.getByTestId('project-goal-dialog')).toBeHidden();
  const card = page.locator('[data-testid^="project-goal-card-"]', { hasText: opts.title });
  await expect(card).toBeVisible();
  const testId = await card.getAttribute('data-testid');
  return testId!.replace('project-goal-card-', '');
}

test('Wave 24 Slice 3: Overview OKR & weekly check-in nudge card + WCAG 2.2 AA (#9478)', async ({ page }) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await signInNewUser(page, newEmail('w24-s3'));
  const slug = await createOrg(page, 'Wave 24 S3 Co');

  const overviewPath = `/${slug}/overview`;
  const projectsPath = `/${slug}/projects`;

  await test.step('Step 1: Overview hides OKR card cleanly when OKRs are disabled or empty', async () => {
    await page.goto(overviewPath);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { name: 'Tổng quan', exact: true })).toBeVisible();
    await expect(page.getByTestId('overview-okr-card')).toHaveCount(0);
  });

  let staleGoalId = '';
  let offTrackGoalId = '';
  let atRiskGoalId = '';
  let activeGoalId = '';
  let achievedGoalId = '';

  await test.step('Step 2: Enable OKRs, create 5 goals across priority tiers, and backdate one goal >7 days', async () => {
    await page.goto(projectsPath);
    await page.waitForLoadState('networkidle');

    await page.getByTestId('projects-settings-popover-trigger').click();
    await page.getByTestId('projects-goals-toggle').click();
    await expect(page.getByTestId('projects-goals-toggle-state')).toContainText('Đang bật');
    await page.keyboard.press('Escape');

    // Enabled with 0 goals -> Overview still renders null cleanly
    await page.goto(overviewPath);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('overview-okr-card')).toHaveCount(0);

    await page.goto(`${projectsPath}?tab=goals`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-goals-panel')).toBeVisible();

    achievedGoalId = await createGoalViaModal(page, {
      title: 'Mục tiêu Đã Đạt 5',
      status: 'achieved',
      health: 'on_track',
      progressMode: 'manual',
    });
    activeGoalId = await createGoalViaModal(page, {
      title: 'Mục tiêu Đang Chạy 4',
      status: 'active',
      health: 'on_track',
      progressMode: 'manual',
    });
    atRiskGoalId = await createGoalViaModal(page, {
      title: 'Mục tiêu Có Rủi Ro 3',
      status: 'active',
      health: 'at_risk',
      progressMode: 'manual',
    });
    offTrackGoalId = await createGoalViaModal(page, {
      title: 'Mục tiêu Chậm Tiến Độ 2',
      status: 'active',
      health: 'off_track',
      progressMode: 'manual',
    });
    staleGoalId = await createGoalViaModal(page, {
      title: 'Mục tiêu Quá Hạn Check-in 1',
      status: 'active',
      health: 'at_risk',
      progressMode: 'metric',
      targetValue: '100',
      currentValue: '40',
      unit: 'đơn',
    });

    // Backdate created_at (>7 days) so staleCheckin = true deterministically
    exec(
      `UPDATE ludy_projects.project_goal
       SET created_at = now() - interval '9 days',
           updated_at = now() - interval '9 days',
           last_checkin_at = NULL
       WHERE id = :'goalId'::uuid`,
      { goalId: staleGoalId },
    );
  });

  await test.step('Step 3: Overview prioritizes stale > off_track > at_risk > active (max 4) and supports 1-click Check-in', async () => {
    await page.goto(overviewPath);
    await page.waitForLoadState('networkidle');

    const okrCard = page.getByTestId('overview-okr-card');
    await expect(okrCard).toBeVisible();
    await expect(okrCard.locator('[data-testid^="overview-okr-item-"]')).toHaveCount(4);
    await expect(page.getByTestId(`overview-okr-item-${achievedGoalId}`)).toHaveCount(0);
    await expect(page.getByTestId('overview-okr-more-hint')).toContainText('Đang hiển thị 4 trên 5 mục tiêu chưa lưu trữ.');

    const renderedOrder = await okrCard
      .locator('[data-testid^="overview-okr-item-"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')?.replace('overview-okr-item-', '') ?? ''));
    expect(renderedOrder).toEqual([staleGoalId, offTrackGoalId, atRiskGoalId, activeGoalId]);

    await expect(page.getByTestId(`overview-okr-stale-${staleGoalId}`)).toContainText('>7 ngày chưa cập nhật');
    await expect(page.getByTestId(`overview-okr-health-${offTrackGoalId}`)).toContainText('Chậm tiến độ');
    await expect(page.getByTestId(`overview-okr-health-${atRiskGoalId}`)).toContainText('Có rủi ro');

    // 1-click Check-in opens ProjectGoalCheckinDialog directly from Overview
    await page.getByTestId(`overview-okr-checkin-${staleGoalId}`).click();
    const dialog = page.getByTestId('project-goal-checkin-dialog');
    await expect(dialog).toBeVisible();

    // Test @Vy draft button (falls back deterministically when AI is off)
    await dialog.getByTestId('project-goal-checkin-vy-btn').click();
    await expect(dialog.getByTestId('project-goal-checkin-vy-disclosure')).toBeVisible({ timeout: 15_000 });
    await expect(dialog.getByTestId('project-goal-checkin-note')).not.toHaveValue('');

    // Override manually and submit
    await dialog.getByTestId('project-goal-checkin-health').selectOption('on_track');
    await dialog.getByTestId('project-goal-checkin-current-value').fill('75');
    await dialog.getByTestId('project-goal-checkin-note').fill('Đã chốt 75/100 đơn trong tuần này.');
    await dialog.getByTestId('project-goal-checkin-submit').click();
    await expect(dialog).toBeHidden();

    // Overview updates immediately without reload and persists after reload
    await expect(page.getByTestId(`overview-okr-stale-${staleGoalId}`)).toHaveCount(0);
    await expect(page.getByTestId(`overview-okr-health-${staleGoalId}`)).toContainText('Đúng tiến độ');
    await expect(page.getByTestId(`overview-okr-pct-${staleGoalId}`)).toContainText('Đạt 75%');

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId(`overview-okr-stale-${staleGoalId}`)).toHaveCount(0);
    await expect(page.getByTestId(`overview-okr-pct-${staleGoalId}`)).toContainText('Đạt 75%');

    // Link to Projects OKRs tab opens Goals panel directly
    await page.getByTestId('overview-okr-open-all').click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects\\?tab=goals$`));
    await expect(page.getByTestId('project-goals-panel')).toBeVisible();
  });

  await test.step('Step 4: Desktop (1440px) & mobile (375px) light/dark WCAG 2.2 AA audits & >= 44px touch targets', async () => {
    const problems: string[] = [];

    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, overviewPath, theme);
      await expect(page.getByTestId('overview-okr-card')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}`, true)));
    }

    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, overviewPath, theme);
      await expect(page.getByTestId('overview-okr-card')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}`, true)));
    }

    // Verify >= 44px touch targets on 375px mobile
    const openAllBox = await page.getByTestId('overview-okr-open-all').boundingBox();
    expect(openAllBox && openAllBox.height >= 44).toBe(true);
    const checkinBox = await page.getByTestId(`overview-okr-checkin-${offTrackGoalId}`).boundingBox();
    expect(checkinBox && checkinBox.height >= 44).toBe(true);
    const linkBox = await page.getByTestId(`overview-okr-link-${offTrackGoalId}`).boundingBox();
    expect(linkBox && linkBox.height >= 44).toBe(true);

    // Also audit open ProjectGoalCheckinDialog on 375px dark mobile
    await page.getByTestId(`overview-okr-checkin-${offTrackGoalId}`).click();
    await expect(page.getByTestId('project-goal-checkin-dialog')).toBeVisible();
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark-checkin-dialog')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark-checkin-dialog', false)));
    await page.keyboard.press('Escape');

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
