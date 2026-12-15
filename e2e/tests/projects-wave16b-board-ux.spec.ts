// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 16B (#7977, Epic #7974):
//   1) Compact 2-tier header + inline search live filtering & clear + Vy quick menu (Weekly Status, AI-off)
//   2) Display popover: Group by priority/assignee on Board & List, Swimlanes on Board, property pills & completed toggle,
//      localStorage persistence across reload, and Reset to defaults
//   3) Inline click-to-edit Priority & Assignee directly from a Board card without opening the edit dialog, persisted in DB
//   4) Keyboard navigation: / search + Escape clear/blur, j/k active task ring, ? shortcuts dialog, c quick add, [ / ] column move
//   5) 360px mobile viewport (List default + Board snap view with mobile column pills): 0 overflow & 0 Axe WCAG 2.2 AA serious/critical issues in light & dark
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

async function createProjectViaUi(page: Page, slug: string, name: string): Promise<{ path: string; id: string }> {
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án', { exact: true }).fill(name);
  await createDialog.getByLabel('Tên dự án', { exact: true }).press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const path = new URL(page.url()).pathname;
  const id = path.split('/').at(-1) ?? '';
  return { path, id };
}

async function createTaskViaHeaderDialog(page: Page, title: string): Promise<void> {
  await page.getByTestId('project-header-add-task-button').click();
  const dialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(dialog);
  await dialog.getByTestId('project-header-add-task-title').fill(title);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 10_000 });
}

async function checkHorizontalOverflow(page: Page, label: string): Promise<string[]> {
  const problems: string[] = [];
  const docWidths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (docWidths.page > docWidths.view + 2) {
    problems.push(`${label}: page horizontal overflow (${docWidths.page}px > ${docWidths.view}px)`);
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

test('Wave 16B full flow: toolbar, display grouping/swimlanes, inline metadata popovers, keyboard nav & 360px WCAG 2.2 AA (#7977)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('projects-w16b');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 16B Projects Co');

  // Seed one active seat in the org so Step 3 exercises a real assignee mutation & DB persistence.
  exec(
    `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
     SELECT t.org_id, gen_random_uuid(), 'Trưởng nhóm kỹ thuật', 'kernel', 'member', u.id
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email },
  );
  const [{ id: techLeadSeatId }] = sql<{ id: string }>(
    `SELECT p.id
       FROM ludy_kernel.position p
       JOIN ludy_kernel.tenant t ON t.org_id = p.org_id
      WHERE t.slug = :'slug' AND p.title = 'Trưởng nhóm kỹ thuật'`,
    { slug },
  ) as [{ id: string }];
  expect(techLeadSeatId).toBeTruthy();

  const project = await createProjectViaUi(page, slug, 'Wave 16B UX Board');
  const taskAlpha = 'Alpha chuẩn bị báo giá Q4';
  const taskBeta = 'Beta kiểm tra nghiệm thu';

  await createTaskViaHeaderDialog(page, taskAlpha);
  await createTaskViaHeaderDialog(page, taskBeta);

  await test.step('Step 1: Compact 2-tier header, inline search live filter & clear, and Vy quick menu Weekly Status', async () => {
    await expect(page.getByTestId('project-detail-header')).toBeVisible();
    await expect(page.getByTestId('project-work-toolbar')).toBeVisible();
    await expect(page.getByTestId('project-board')).toBeVisible();

    const searchInput = page.getByTestId('project-inline-search');
    await searchInput.fill('Alpha');
    await expect(page.getByTestId('project-task-card').filter({ hasText: taskAlpha })).toBeVisible();
    await expect(page.getByTestId('project-task-card').filter({ hasText: taskBeta })).toHaveCount(0);

    await page.getByTestId('project-inline-search-clear').click();
    await expect(searchInput).toHaveValue('');
    await expect(page.getByTestId('project-task-card').filter({ hasText: taskBeta })).toBeVisible();

    // Open Vy quick menu -> Weekly Status (works with AI off).
    await page.getByTestId('project-vy-quick-menu').click();
    const vyMenu = page.getByTestId('project-vy-quick-menu-content');
    await waitOpacitySettled(vyMenu);
    await page.getByTestId('project-vy-weekly-status-item').click();
    await expect(page.getByTestId('project-weekly-status-card')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('project-weekly-status-close').click();
    await expect(page.getByTestId('project-weekly-status-card')).toBeHidden();
  });

  await test.step('Step 2: Display popover grouping, swimlanes, property pills, localStorage persistence & reset', async () => {
    await page.getByTestId('project-display-button').click();
    const popover = page.getByTestId('project-display-popover');
    await waitOpacitySettled(popover);

    // Switch Board Group by -> priority & assignee.
    await popover.getByTestId('display-group-by').selectOption('priority');
    await expect(page.locator('[data-testid="project-column"][data-group-key]').first()).toBeVisible();

    await popover.getByTestId('display-group-by').selectOption('assignee');
    await expect(page.locator('[data-testid="project-column"][data-group-key]').first()).toBeVisible();

    // Switch back to status and enable Swimlanes by priority on Board.
    await popover.getByTestId('display-group-by').selectOption('status');
    await popover.getByTestId('display-swimlane-by').selectOption('priority');
    await expect(page.locator('[data-testid^="board-swimlane-"]').first()).toBeVisible();

    // Toggle property pill (dueDate) and completed toggle.
    await popover.getByTestId('display-prop-dueDate').click();
    await popover.getByTestId('display-toggle-completed').click();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // Also verify List view respects grouping.
    await page.getByTestId('view-toggle-list').click();
    await expect(page.getByTestId('project-list')).toBeVisible();
    await page.getByTestId('project-display-button').click();
    await waitOpacitySettled(popover);
    await popover.getByTestId('display-group-by').selectOption('priority');
    await expect(page.locator('[data-testid^="list-group-"]').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // Reload and confirm localStorage persistence.
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-display-active-dot')).toBeVisible();

    await page.getByTestId('project-display-button').click();
    await waitOpacitySettled(popover);
    await expect(popover.getByTestId('display-group-by')).toHaveValue('priority');
    await expect(popover.getByTestId('display-prop-dueDate')).toHaveAttribute('aria-pressed', 'false');
    await expect(popover.getByTestId('display-toggle-completed')).toHaveAttribute('aria-checked', 'false');

    // Reset to defaults.
    await popover.getByTestId('project-display-reset').click();
    await expect(popover.getByTestId('display-group-by')).toHaveValue('status');
    await expect(popover.getByTestId('display-prop-dueDate')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(page.getByTestId('project-display-active-dot')).toHaveCount(0);

    // Switch back to Board and verify swimlanes also reset to none.
    await page.getByTestId('view-toggle-board').click();
    await page.getByTestId('project-display-button').click();
    await waitOpacitySettled(popover);
    await expect(popover.getByTestId('display-swimlane-by')).toHaveValue('none');
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
  });

  await test.step('Step 3: Inline click-to-edit Priority & Assignee directly from Board card and verify reload persistence', async () => {
    const alphaCard = page.getByTestId('project-task-card').filter({ hasText: taskAlpha }).first();
    await expect(alphaCard).toBeVisible();

    // Hover resting card so unset Priority pill becomes visible, then click inline trigger and choose "high".
    await alphaCard.hover();
    await alphaCard.getByTestId('task-priority-badge').click();
    const priorityPopover = page.getByTestId('inline-priority-popover');
    await waitOpacitySettled(priorityPopover);
    await priorityPopover.getByTestId('inline-priority-option-high').click();
    await expect(priorityPopover).toBeHidden();
    await expect(alphaCard.getByTestId('task-priority-badge')).toContainText('Cao');

    // Click assignee inline trigger and assign to the seeded seat (a real tasks.update mutation).
    await alphaCard.getByTestId('task-assignee-chip').click();
    const assigneePopover = page.getByTestId('inline-assignee-popover');
    await waitOpacitySettled(assigneePopover);
    await assigneePopover.getByTestId(`inline-assignee-option-${techLeadSeatId}`).click();
    await expect(assigneePopover).toBeHidden();
    await expect(alphaCard.getByTestId('task-assignee-chip')).toContainText('Trưởng nhóm kỹ thuật');

    // Reload and verify both priority and assignee persisted in DB.
    await page.reload();
    await page.waitForLoadState('networkidle');
    const reloadedCard = page.getByTestId('project-task-card').filter({ hasText: taskAlpha }).first();
    await expect(reloadedCard.getByTestId('task-priority-badge')).toContainText('Cao');
    await expect(reloadedCard.getByTestId('task-assignee-chip')).toContainText('Trưởng nhóm kỹ thuật');
  });

  await test.step('Step 4: Keyboard navigation (/, Escape, j/k, ?, c, [ and ])', async () => {
    // Ensure focus is on the page body before dispatching shortcuts.
    await page.locator('h1').click();

    // `/` focuses inline search; Escape clears & blurs.
    await page.keyboard.press('/');
    const searchInput = page.getByTestId('project-inline-search');
    await expect(searchInput).toBeFocused();
    await searchInput.fill('Alpha');
    await expect(searchInput).toHaveValue('Alpha');
    await page.keyboard.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(searchInput).not.toBeFocused();
    await expect(page.getByTestId('project-task-card')).toHaveCount(2);

    // `j` / `k` moves data-kbd-active="true" across visible cards.
    await page.keyboard.press('j');
    const firstActive = page.locator('[data-testid="project-task-card"][data-kbd-active="true"]');
    await expect(firstActive).toHaveCount(1);
    const firstTaskId = await firstActive.getAttribute('data-task-id');
    expect(firstTaskId).toBeTruthy();

    await page.keyboard.press('j');
    const secondActive = page.locator('[data-testid="project-task-card"][data-kbd-active="true"]');
    await expect(secondActive).toHaveCount(1);
    const secondTaskId = await secondActive.getAttribute('data-task-id');
    expect(secondTaskId).not.toBe(firstTaskId);

    await page.keyboard.press('k');
    await expect(page.locator(`[data-testid="project-task-card"][data-task-id="${firstTaskId}"][data-kbd-active="true"]`)).toHaveCount(1);

    // `]` moves active task from `todo` to `in_progress`, and `[` moves it back.
    await expect(
      page.locator(`[data-testid="project-task-card"][data-task-id="${firstTaskId}"]`),
    ).toHaveAttribute('data-task-status', 'todo');
    await page.keyboard.press(']');
    await expect(
      page.locator(`[data-testid="project-task-card"][data-task-id="${firstTaskId}"]`),
    ).toHaveAttribute('data-task-status', 'in_progress', { timeout: 10_000 });
    await page.keyboard.press('[');
    await expect(
      page.locator(`[data-testid="project-task-card"][data-task-id="${firstTaskId}"]`),
    ).toHaveAttribute('data-task-status', 'todo', { timeout: 10_000 });

    // `?` opens and closes the shortcuts legend dialog.
    await page.keyboard.press('?');
    const shortcutsDialog = page.getByTestId('project-shortcuts-dialog');
    await waitOpacitySettled(shortcutsDialog);
    await page.keyboard.press('?');
    await expect(shortcutsDialog).toBeHidden();

    // `c` opens Quick Add dialog, and Escape closes it.
    await page.keyboard.press('c');
    const quickAddDialog = page.getByTestId('project-header-add-task-dialog');
    await waitOpacitySettled(quickAddDialog);
    await page.keyboard.press('Escape');
    await expect(quickAddDialog).toBeHidden();
  });

  await test.step('Step 5: 360px mobile viewport (List default + Board snap view) overflow & Axe WCAG 2.2 AA in light and dark', async () => {
    const problems: string[] = [];

    await page.setViewportSize({ width: 360, height: 800 });

    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, project.path, theme);

      // Mobile default is List view.
      await expect(page.getByTestId('project-list')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-360 ${theme} list`)));
      problems.push(...(await runAxeAudit(page, `mobile-360 ${theme} list`, true)));

      // Switch explicitly to Board snap view with mobile column pills.
      await page.getByTestId('view-toggle-board').click();
      await expect(page.getByTestId('project-board')).toBeVisible();
      await expect(page.getByTestId('board-mobile-column-pills')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-360 ${theme} board`)));
      problems.push(...(await runAxeAudit(page, `mobile-360 ${theme} board`, true)));

      // Open shortcuts dialog on mobile and audit with settled opacity.
      await page.getByTestId('project-shortcuts-button').click();
      const shortcutsDialog = page.getByTestId('project-shortcuts-dialog');
      await waitOpacitySettled(shortcutsDialog);
      problems.push(...(await runAxeAudit(page, `mobile-360 ${theme} shortcuts-dialog`, false)));
      await page.keyboard.press('Escape');
      await expect(shortcutsDialog).toBeHidden();
    }

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
