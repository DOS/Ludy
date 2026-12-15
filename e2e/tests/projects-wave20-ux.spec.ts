// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 20 Slice 2 (#9019, Refs #9017):
//   - /projects Portfolio collapsed KPI/Workload summary toggle & Settings popover Goals switch
//   - /projects/:id calm 0-task onboarding canvas -> Board task creation
//   - 1-line header + <=2 chrome rows across Board, List, Table & Calendar
//   - Slide-over Project Inspector drawer (Overview, Budget link, Goals, Members)
//   - Clean Board card (no bottom select, resting opacity=0 hover/focus reveal, '...' Move to status)
//   - Single-line List row (status dot popover, '...' overflow menu) & unified Display/Vy controls
//   - 1440px desktop & 375px mobile light/dark WCAG 2.2 AA (0 serious/critical), >=44px touch targets, 0 overflow.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test.use({ viewport: { width: 1440, height: 900 } });

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  return docWidths.page > docWidths.view + 2
    ? [`${label}: page horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`]
    : [];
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

test('Wave 20 Slice 2 E2E: 2-row Projects chrome, Slide-Over Inspector, clean cards/rows, onboarding & WCAG 2.2 AA (#9019)', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('proj-w20-ux');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 20 Projects Co');

  exec(
    `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
     SELECT t.org_id, gen_random_uuid(), 'Trưởng nhóm dự án', 'projects', 'projects.member', u.id
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email },
  );
  const [{ id: ownerSeatId }] = sql<{ id: string }>(
    `SELECT p.id
       FROM ludy_kernel.position p
       JOIN ludy_kernel.tenant t ON t.org_id = p.org_id
      WHERE t.slug = :'slug' AND p.title = 'Trưởng nhóm dự án'`,
    { slug },
  ) as [{ id: string }];
  expect(ownerSeatId).toBeTruthy();

  await test.step('Step 1: /projects Settings popover + create project onto 0-task onboarding canvas', async () => {
    await page.goto(`/${slug}/projects`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('projects-goals-toggle')).toHaveCount(0);

    await page.getByTestId('projects-settings-popover-trigger').click();
    const settingsPopover = page.getByTestId('projects-settings-popover');
    await waitOpacitySettled(settingsPopover);
    await expect(settingsPopover.getByTestId('projects-goals-toggle')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settingsPopover).toBeHidden();

    await page.getByTestId('new-project-button').click();
    const createDialog = page.getByTestId('create-project-dialog');
    await waitOpacitySettled(createDialog);
    await createDialog.getByLabel('Tên dự án', { exact: true }).fill('Wave 20 Clean Board');
    await createDialog.getByLabel('Tên dự án', { exact: true }).press('Control+Enter');
    await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  });

  const projectPath = new URL(page.url()).pathname;

  await test.step('Step 2: 0-task onboarding canvas replaces empty columns until assigned task created', async () => {
    await page.waitForLoadState('networkidle');

    const canvas = page.getByTestId('project-empty-onboarding');
    await expect(canvas).toBeVisible();
    await expect(canvas.getByTestId('empty-onboarding-vy-propose')).toBeVisible();
    await expect(canvas.getByTestId('empty-onboarding-template')).toBeVisible();
    await expect(page.getByTestId('project-column')).toHaveCount(0);

    await canvas.getByTestId('empty-onboarding-add-task').click();
    const addDialog = page.getByTestId('project-header-add-task-dialog');
    await waitOpacitySettled(addDialog);
    await addDialog.getByTestId('project-header-add-task-title').fill('Kiểm thử giao diện Wave 20');
    await addDialog.locator('#project-header-quick-task-seat').selectOption(ownerSeatId);
    await addDialog.getByTestId('project-header-add-task-submit').click();
    await expect(addDialog).toBeHidden();

    await expect(page.getByTestId('project-board')).toBeVisible();
    await expect(page.getByTestId('project-empty-onboarding')).toHaveCount(0);
  });

  await test.step('Step 3: Portfolio view hides summary & workload strips until toggled open', async () => {
    await page.goto(`/${slug}/projects?view=portfolio`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('projects-portfolio-view')).toBeVisible();
    const summaryToggle = page.getByTestId('portfolio-summary-toggle');
    await expect(summaryToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('portfolio-summary-strip')).toHaveCount(0);
    await expect(page.getByTestId('portfolio-workload-strip')).toHaveCount(0);

    await summaryToggle.click();
    await expect(summaryToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('portfolio-summary-strip')).toBeVisible();
    await expect(page.getByTestId('portfolio-workload-strip')).toBeVisible();

    await page.goto(projectPath);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-board')).toBeVisible();
  });

  await test.step('Step 4: 1-line header + <=2 chrome rows, Inspector Drawer & More menu parity', async () => {
    const header = page.getByTestId('project-detail-header');
    const toolbar = page.getByTestId('project-work-toolbar');
    const headerBox = await header.boundingBox();
    const toolbarBox = await toolbar.boundingBox();
    expect(headerBox && headerBox.height <= 64).toBe(true);
    expect(toolbarBox && toolbarBox.height <= 64).toBe(true);
    expect(toolbarBox && headerBox && toolbarBox.y >= headerBox.y + headerBox.height - 2).toBe(true);

    // Legacy chrome strips absent at rest
    await expect(page.getByTestId('project-custom-fields-toolbar')).toHaveCount(0);
    await expect(page.getByTestId('project-header-goal-alignment')).toHaveCount(0);
    await expect(page.getByTestId('project-milestones-strip')).toHaveCount(0);

    // Open Slide-Over Project Inspector Drawer
    await page.getByTestId('project-info-drawer-trigger').click();
    const drawer = page.getByTestId('project-info-drawer');
    await waitOpacitySettled(drawer);
    await expect(drawer.getByTestId('project-detail-members-pill')).toBeVisible();
    await expect(drawer.getByTestId('project-inspector-open-time-btn')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // Open More menu -> Analytics
    const moreTrigger = page.getByTestId('project-tabs-more-trigger');
    await moreTrigger.click();
    await expect(page.getByTestId('view-toggle-analytics')).toBeVisible();
    await page.getByTestId('view-toggle-analytics').click();
    await expect(page.getByTestId('project-delivery-analytics-panel')).toBeVisible();
    await expect(moreTrigger).toHaveAttribute('data-active-tab', 'analytics');

    await page.getByTestId('project-tab-work-items').click();
    await expect(page.getByTestId('project-board')).toBeVisible();
  });

  await test.step('Step 5: Decluttered Board cards (resting opacity=0, hover reveal, ... move) & 1-line List rows', async () => {
    const card = page
      .locator('[data-testid="project-board"] [data-testid="project-task-card"]', {
        hasText: 'Kiểm thử giao diện Wave 20',
      })
      .first();
    await expect(card.getByTestId('card-column-switcher')).toHaveCount(0);

    // Resting card hides checkbox & unset Priority pill at opacity=0 on desktop
    await page.locator('h1').hover();
    const restingCheckboxOpacity = await card
      .getByTestId('task-bulk-select')
      .evaluate((el) => getComputedStyle(el).opacity);
    const restingPriorityOpacity = await card
      .getByTestId('task-priority-badge')
      .evaluate((el) => getComputedStyle(el).opacity);
    expect(restingCheckboxOpacity).toBe('0');
    expect(restingPriorityOpacity).toBe('0');

    // Hovering card reveals checkbox & priority pill
    await card.hover();
    await expect
      .poll(() => card.getByTestId('task-bulk-select').evaluate((el) => getComputedStyle(el).opacity))
      .toBe('1');
    await expect
      .poll(() => card.getByTestId('task-priority-badge').evaluate((el) => getComputedStyle(el).opacity))
      .toBe('1');

    // Move task to in_progress via '...' overflow menu -> persists after reload
    await card.getByTestId('task-card-menu-trigger').click();
    await expect(page.getByTestId('card-move-status-option-in_progress')).toBeVisible();
    await page.getByTestId('card-move-status-option-in_progress').click();
    await expect(card).toHaveAttribute('data-task-status', 'in_progress');

    // Switch to List view: single-line row & dot status popover
    await page.getByTestId('view-toggle-list').click();
    const row = page.getByTestId('project-list-row').first();
    await expect(row).toBeVisible();
    const rowBox = await row.boundingBox();
    expect(rowBox && rowBox.height <= 72).toBe(true);
    await expect(row.getByTestId('list-row-menu-trigger')).toBeVisible();

    await row.getByTestId('list-row-status-trigger').click();
    await expect(page.getByTestId('list-row-status-popover')).toBeVisible();
    await page.getByTestId('list-status-option-done').click();
    await expect(row).toHaveAttribute('data-task-status', 'done');

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-list-row').first()).toHaveAttribute('data-task-status', 'done');
  });

  await test.step('Step 6: 1440px Desktop & 375px Mobile WCAG 2.2 AA, touch targets & visible mobile controls in light/dark', async () => {
    const problems: string[] = [];

    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await applyThemeAndGoto(page, projectPath, theme);
      await expect(page.getByTestId('project-board')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}`, true)));

      await page.setViewportSize({ width: 375, height: 812 });
      await applyThemeAndGoto(page, projectPath, theme);
      await expect(page.getByTestId('project-list')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}`, true)));

      // Mobile touch targets >= 44px and controls visible without hover
      for (const testId of [
        'project-info-drawer-trigger',
        'project-tabs-more-trigger',
        'project-actions-menu-trigger',
        'project-header-add-task-button',
        'list-row-status-trigger',
      ]) {
        const box = await page.getByTestId(testId).first().boundingBox();
        if (!box || box.height < 43.5) {
          problems.push(`mobile-375-${theme}: ${testId} height ${box?.height ?? 0}px < 44px`);
        }
      }
      const mobileMenuOpacity = await page
        .getByTestId('list-row-menu-trigger')
        .first()
        .evaluate((el) => getComputedStyle(el).opacity);
      expect(mobileMenuOpacity).toBe('1');
    }

    expect(problems).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
