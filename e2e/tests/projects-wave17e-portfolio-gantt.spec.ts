// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 17E (Refs #8341):
//   1) Creates 2 projects with dates, milestone, and health status
//   2) Verifies Portfolio Table & inline health edit on /$slug/projects
//   3) Verifies Multi-Project Roadmap Gantt (month & quarter zoom + milestone diamond)
//   4) Opens @Vy Monday Portfolio Executive Brief dialog (AI-off deterministic 5-bullet brief) and saves brief as Note
//   5) Runs desktop + 360px mobile light/dark Axe WCAG 2.2 AA audit (0 serious/critical, 0 definition-list, 0 scrollable-region-focusable, 0 overflow)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const EXTRA_A11Y_RULES = ['definition-list', 'scrollable-region-focusable'];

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
  await page.evaluate(() =>
    Promise.all(
      document.getAnimations().map((a) => {
        const timing = a.effect?.getComputedTiming();
        if (timing?.iterations !== Infinity) return a.finished.catch(() => {});
      })
    )
  );
  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  const extra = await new AxeBuilder({ page }).withRules(EXTRA_A11Y_RULES).analyze();
  for (const v of extra.violations) {
    problems.push(`${label}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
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
  const projectId = new URL(page.url()).pathname.split('/').pop()!;
  return projectId;
}

test('Wave 17E Portfolio Table + Roadmap Gantt + @Vy Monday Executive Brief + 360px WCAG 2.2 AA (#8341)', async ({
  page,
  context,
}) => {
  test.setTimeout(240_000);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.goto('/');
  await signInNewUser(page, newEmail('proj-w17e'));
  const slug = await createOrg(page, 'Wave 17E Portfolio Co');

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }

  const projectAName = 'Dự án Cổng ERP 17E';
  const projectBName = 'Dự án App Mobile 17E';
  const milestoneName = 'Cột mốc Go-Live 17E';

  // Use dates near current month so bars and milestone diamond appear cleanly in both Month and Quarter zoom.
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const startIso = `${yyyy}-${mm}-01`;
  const targetDate = new Date(Date.UTC(yyyy, now.getMonth() + 2, 15));
  const targetIso = targetDate.toISOString().slice(0, 10);
  const milestoneDate = new Date(Date.UTC(yyyy, now.getMonth() + 1, 10));
  const milestoneDisplayVi = `${String(milestoneDate.getUTCDate()).padStart(2, '0')}/${String(milestoneDate.getUTCMonth() + 1).padStart(2, '0')}/${milestoneDate.getUTCFullYear()}`;

  const projectAId = await createProjectFromList(page, slug, projectAName);

  // Add a dated milestone on Project A so the Multi-Project Gantt renders a milestone diamond.
  await page.getByTestId('project-tabs-more-trigger').click();
  await expect(page.getByTestId('project-milestones-button')).toBeVisible();
  await page.getByTestId('project-milestones-button').click();
  const msDialog = page.getByTestId('project-milestones-dialog');
  await waitOpacitySettled(msDialog);
  await msDialog.getByTestId('project-milestone-name-input').fill(milestoneName);
  await msDialog.getByRole('textbox', { name: 'Ngày mục tiêu (tùy chọn)' }).fill(milestoneDisplayVi);
  await msDialog.getByTestId('project-milestone-create-submit').click();
  await expect(msDialog.getByText(milestoneName)).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press('Escape');
  await expect(msDialog).toBeHidden({ timeout: 10_000 });

  const projectBId = await createProjectFromList(page, slug, projectBName);

  const portfolioPath = `/${slug}/projects?view=portfolio`;
  const ganttPath = `/${slug}/projects?view=gantt`;

  await test.step('Step 1: Portfolio Table, inline schedule dates & inline health edit', async () => {
    await page.goto(portfolioPath);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`portfolio-row-${projectAId}`)).toBeVisible();
    await expect(page.getByTestId(`portfolio-row-${projectBId}`)).toBeVisible();

    // Set explicit schedule dates on Project A via inline popover
    await page.getByTestId(`portfolio-schedule-trigger-${projectAId}`).click();
    const popoverA = page.getByTestId(`portfolio-schedule-popover-${projectAId}`);
    await expect(popoverA).toBeVisible({ timeout: 10_000 });
    await page.getByTestId(`portfolio-start-input-${projectAId}`).fill(startIso);
    await page.getByTestId(`portfolio-target-input-${projectAId}`).fill(targetIso);
    await page.getByTestId(`portfolio-dates-save-${projectAId}`).click();
    await expect(popoverA).toBeHidden({ timeout: 10_000 });

    // Edit health status inline for both projects
    const healthSelectA = page.getByTestId(`portfolio-health-select-${projectAId}`);
    await healthSelectA.selectOption('at_risk');
    await expect(healthSelectA).toHaveValue('at_risk');

    const healthSelectB = page.getByTestId(`portfolio-health-select-${projectBId}`);
    await healthSelectB.selectOption('on_track');
    await expect(healthSelectB).toHaveValue('on_track');

    // Desktop light Axe audit on Portfolio Table
    expect(await runAxeAudit(page, 'desktop-light-portfolio', true)).toEqual([]);
  });

  await test.step('Step 2: Multi-Project Roadmap Gantt (month & quarter zoom + milestone diamond)', async () => {
    await page.getByTestId('projects-view-gantt').click();
    await expect(page.getByTestId('projects-portfolio-gantt')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`gantt-bar-${projectAId}`)).toBeVisible();
    await expect(page.locator('[data-testid^="gantt-milestone-"]')).toHaveCount(1);

    await page.getByTestId('gantt-zoom-quarter').click();
    await expect(page.getByTestId('gantt-zoom-quarter')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId(`gantt-bar-${projectAId}`)).toBeVisible();

    await page.getByTestId('gantt-zoom-month').click();
    await expect(page.getByTestId('gantt-zoom-month')).toHaveAttribute('aria-pressed', 'true');

    // Desktop light Axe audit on Roadmap Gantt
    expect(await runAxeAudit(page, 'desktop-light-gantt', true)).toEqual([]);
  });

  await test.step('Step 3: @Vy Monday Portfolio Executive Brief (AI-off deterministic 5-bullet) & Save as Note', async () => {
    await page.getByTestId('projects-view-portfolio').click();
    await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('portfolio-vy-brief-trigger').click();
    const dialog = page.getByTestId('portfolio-brief-dialog');
    await waitOpacitySettled(dialog);

    const textarea = dialog.getByTestId('portfolio-brief-markdown-textarea');
    await expect(textarea).toHaveValue(/- .+\n- .+\n- .+\n- .+\n- .+/, { timeout: 15_000 });
    await expect(dialog.getByTestId('portfolio-brief-kpi-projects')).toContainText('2');

    // Toasts from earlier health updates might be fading out, which fails color contrast.
    await expect(page.locator('[data-toast]')).toHaveCount(0, { timeout: 10_000 }).catch(() => {});

    // Desktop light Axe audit on Brief dialog
    expect(await runAxeAudit(page, 'desktop-light-brief-dialog', false)).toEqual([]);

    // Save brief as Note (1 human click)
    await dialog.getByTestId('portfolio-brief-save-note-btn').click();
    await expect(dialog.getByTestId('portfolio-brief-saved-note-link')).toBeVisible({ timeout: 15_000 });

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden({ timeout: 10_000 });
  });

  await test.step('Step 4: Desktop dark + 360px mobile light/dark WCAG 2.2 AA & zero overflow', async () => {
    const problems: string[] = [];

    // Desktop dark on Portfolio and Gantt
    await applyThemeAndGoto(page, portfolioPath, 'dark');
    await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await runAxeAudit(page, 'desktop-dark-portfolio', true)));

    await applyThemeAndGoto(page, ganttPath, 'dark');
    await expect(page.getByTestId('projects-portfolio-gantt')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await runAxeAudit(page, 'desktop-dark-gantt', true)));

    // 360px mobile light & dark on Portfolio and Gantt
    await page.setViewportSize({ width: 360, height: 800 });

    await applyThemeAndGoto(page, portfolioPath, 'light');
    await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-360-light-portfolio')));
    problems.push(...(await runAxeAudit(page, 'mobile-360-light-portfolio', true)));

    await applyThemeAndGoto(page, portfolioPath, 'dark');
    await expect(page.getByTestId('projects-portfolio-view')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-360-dark-portfolio')));
    problems.push(...(await runAxeAudit(page, 'mobile-360-dark-portfolio', true)));

    await applyThemeAndGoto(page, ganttPath, 'light');
    await expect(page.getByTestId('projects-portfolio-gantt')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-360-light-gantt')));
    problems.push(...(await runAxeAudit(page, 'mobile-360-light-gantt', true)));

    await applyThemeAndGoto(page, ganttPath, 'dark');
    await expect(page.getByTestId('projects-portfolio-gantt')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-360-dark-gantt')));
    problems.push(...(await runAxeAudit(page, 'mobile-360-dark-gantt', true)));

    expect(problems).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
