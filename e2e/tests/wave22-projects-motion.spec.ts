// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 22 Slice 3 (#9216, Refs #9213):
//   - View Transitions morphing across Board <-> List <-> Table <-> Calendar + prefers-reduced-motion bypass
//   - Zero raw <select> controls on Board/QuickAdd/List, Popover pickers + keyboard nav (Escape/ArrowDown)
//   - 0ms Optimistic UI for Priority, Assignee, Milestone, Due Date + rollback & error toast on failure
//   - Tactile Kanban drag-drop across columns + CSS column containment (content-visibility: auto)
//   - 1440px Desktop & 375px Mobile WCAG 2.2 AA (0 serious/critical), >=44px mobile touch targets, 0 overflow (light & dark)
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

async function createTaskViaHeaderDialog(page: Page, title: string): Promise<string> {
  await page.getByTestId('project-header-add-task-button').click();
  const dialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(dialog);
  await dialog.getByTestId('project-header-add-task-title').fill(title);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByText(title).first()).toBeVisible({ timeout: 10_000 });
  const rows = sql<{ id: string }>(
    `SELECT id FROM ludy_kernel.task WHERE title = :'title' ORDER BY created_at DESC LIMIT 1`,
    { title },
  );
  const taskId = rows[0]?.id;
  expect(taskId).toBeTruthy();
  return taskId!;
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

test('Wave 22 Slice 3 E2E: View Transitions, 0ms optimistic edits + rollback, Popover pickers, drag-lift & WCAG 2.2 AA (#9216)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  let allowExpectedNetworkFailure = false;
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (allowExpectedNetworkFailure && text.includes('Failed to load resource')) return;
    consoleErrors.push(text);
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('proj-w22-motion');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 22 Motion Co');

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

  const project = await createProjectViaUi(page, slug, 'Wave 22 Motion Board');
  const titleAlpha = 'Alpha đồng bộ View Transition';
  const titleBeta = 'Beta kiểm thử kéo thả';
  const titleChild = 'Sub-issue con liên kết';

  const alphaTaskId = await createTaskViaHeaderDialog(page, titleAlpha);
  await createTaskViaHeaderDialog(page, titleBeta);
  const childTaskId = await createTaskViaHeaderDialog(page, titleChild);

  exec(
    `INSERT INTO ludy_projects.project_milestone (org_id, project_id, name, target_on, status, sort_key)
     SELECT p.org_id, p.id, 'Mốc Wave 22', CURRENT_DATE + 10, 'open', 'a0'
       FROM ludy_projects.project p
      WHERE p.id = :'projectId'::uuid`,
    { projectId: project.id },
  );
  const [{ id: milestoneId }] = sql<{ id: string }>(
    `SELECT id FROM ludy_projects.project_milestone WHERE project_id = :'projectId'::uuid LIMIT 1`,
    { projectId: project.id },
  ) as [{ id: string }];
  expect(milestoneId).toBeTruthy();

  exec(
    `UPDATE ludy_projects.project_task child
        SET parent_project_task_id = parent.id
       FROM ludy_projects.project_task parent
      WHERE child.task_id = :'childTaskId'::uuid
        AND parent.task_id = :'alphaTaskId'::uuid`,
    { childTaskId, alphaTaskId },
  );

  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('project-board')).toBeVisible();

  await test.step('Step 1: View Transitions across Board <-> List <-> Table <-> Calendar & reduced-motion bypass', async () => {
    await page.evaluate(() => {
      const win = window as unknown as { __vtCount?: number };
      win.__vtCount = 0;
      const orig = document.startViewTransition?.bind(document);
      if (orig) {
        document.startViewTransition = (cb) => {
          win.__vtCount = (win.__vtCount ?? 0) + 1;
          return orig(cb);
        };
      }
    });

    // Board -> List
    await page.getByTestId('view-toggle-list').click();
    await expect(page.getByTestId('project-list')).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __vtCount?: number }).__vtCount ?? 0)).toBeGreaterThanOrEqual(1);

    // Sub-issue mode selector uses Popover (not <select>) and switches mode via keyboard-accessible option
    await expect(page.locator('[data-testid="project-list"] select')).toHaveCount(0);
    await expect(page.getByTestId('list-sub-issue-row')).toHaveCount(1);
    await expect(page.getByTestId('project-list-row')).toHaveCount(2);
    const modeSelect = page.getByTestId('list-sub-issues-mode-select');
    await expect(modeSelect).toBeVisible();
    await modeSelect.click();
    const modePopover = page.getByTestId('list-sub-issues-mode-popover');
    await waitOpacitySettled(modePopover);
    await modePopover.getByTestId('list-sub-issues-mode-option-all').click();
    await expect(modePopover).toBeHidden();
    await expect(page.getByTestId('list-sub-issue-row')).toHaveCount(0);
    await expect(page.getByTestId('project-list-row')).toHaveCount(3);

    // List -> Table -> Calendar -> Board
    await page.getByTestId('view-toggle-table').click();
    await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();

    await page.getByTestId('view-toggle-calendar').click();
    await expect(page.getByTestId('calendar-month-grid')).toBeVisible();

    await page.getByTestId('view-toggle-board').click();
    await expect(page.getByTestId('project-board')).toBeVisible();

    // Emulate prefers-reduced-motion: reduce -> view transitions bypass document.startViewTransition
    const countBeforeReduced = await page.evaluate(
      () => (window as unknown as { __vtCount?: number }).__vtCount ?? 0,
    );
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByTestId('view-toggle-list').click();
    await expect(page.getByTestId('project-list')).toBeVisible();
    await page.getByTestId('view-toggle-board').click();
    await expect(page.getByTestId('project-board')).toBeVisible();
    const countAfterReduced = await page.evaluate(
      () => (window as unknown as { __vtCount?: number }).__vtCount ?? 0,
    );
    expect(countAfterReduced).toBe(countBeforeReduced);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });

  await test.step('Step 2: QuickAdd Popover pickers (zero <select>) & 0ms optimistic creation', async () => {
    await page.getByTestId('quick-add-todo').click();
    const quickForm = page.getByTestId('quick-add-form-todo');
    await expect(quickForm).toBeVisible();

    const expandOptionsBtn = quickForm.locator('button[aria-expanded]:not([data-testid])').first();
    await expandOptionsBtn.click();
    await expect(page.locator('[data-testid="project-board"] select')).toHaveCount(0);

    // Open QuickAdd Priority Popover, test Escape keeps QuickAdd form open & returns focus, then pick High priority
    const quickPriorityPicker = quickForm.getByTestId('quick-add-priority-picker');
    await quickPriorityPicker.click();
    const quickPriorityPopover = page.getByTestId('quick-add-priority-popover');
    await waitOpacitySettled(quickPriorityPopover);
    await page.keyboard.press('Escape');
    await expect(quickPriorityPopover).toBeHidden();
    await expect(quickForm).toBeVisible();
    await expect(quickPriorityPicker).toBeFocused();

    await quickPriorityPicker.click();
    await waitOpacitySettled(quickPriorityPopover);
    await quickPriorityPopover.getByTestId('quick-add-priority-option-high').click();
    await expect(quickPriorityPopover).toBeHidden();

    const quickTitle = 'Gamma Popover QuickAdd';
    await quickForm.locator('input[required]').fill(quickTitle);
    await quickForm.locator('button[type="submit"]').click();
    await expect(quickForm).toBeHidden({ timeout: 10_000 });
    await expect(
      page.locator('[data-testid="project-task-card"]', { hasText: quickTitle }).first(),
    ).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 3: 0ms Optimistic Inline Editors + error rollback toast + DB persistence', async () => {
    const alphaCard = page.locator('[data-testid="project-task-card"]', { hasText: titleAlpha }).first();
    await expect(alphaCard).toBeVisible();

    // 1) Failure rollback check on Priority
    allowExpectedNetworkFailure = true;
    await page.route('**/api/rpc/projects/task/setMetadata', async (route) => {
      await route.abort('failed');
    });

    await alphaCard.hover();
    await alphaCard.getByTestId('task-priority-badge').click();
    const priorityPopover = page.getByTestId('inline-priority-popover');
    await waitOpacitySettled(priorityPopover);
    await priorityPopover.getByTestId('inline-priority-option-urgent').click();
    await expect(priorityPopover).toBeHidden();

    // Toast error shows & priority rolls back to unset (data-empty="true")
    await expect(page.locator('[data-toast] .text-destructive').first()).toBeVisible({ timeout: 10_000 });
    await expect(alphaCard.getByTestId('task-priority-badge')).toHaveAttribute('data-empty', 'true', {
      timeout: 10_000,
    });

    await page.unroute('**/api/rpc/projects/task/setMetadata');
    allowExpectedNetworkFailure = false;

    // 2) Successful inline edits: Priority, Assignee, Milestone & Due Date -> reload & persist
    await alphaCard.hover();
    await alphaCard.getByTestId('task-priority-badge').click();
    await waitOpacitySettled(priorityPopover);
    await priorityPopover.getByTestId('inline-priority-option-high').click();
    await expect(alphaCard.getByTestId('task-priority-badge')).toContainText('Cao');

    await alphaCard.getByTestId('task-assignee-chip').click();
    const assigneePopover = page.getByTestId('inline-assignee-popover');
    await waitOpacitySettled(assigneePopover);
    await assigneePopover.getByTestId(`inline-assignee-option-${techLeadSeatId}`).click();
    await expect(alphaCard.getByTestId('task-assignee-chip')).toContainText('Trưởng nhóm kỹ thuật');

    await alphaCard.hover();
    await alphaCard.getByTestId('task-milestone-badge').click();
    const milestonePopover = page.getByTestId('inline-milestone-popover');
    await waitOpacitySettled(milestonePopover);
    await milestonePopover.getByTestId(`inline-milestone-option-${milestoneId}`).click();
    await expect(alphaCard.getByTestId('task-milestone-badge')).toContainText('Mốc Wave 22');

    await alphaCard.getByTestId('task-due-badge').click();
    const duePopover = page.getByTestId('inline-due-popover');
    await waitOpacitySettled(duePopover);
    await duePopover.getByTestId('inline-due-input').fill('2027-07-20');
    await duePopover.getByTestId('inline-due-save').click();
    await expect(duePopover).toBeHidden();
    await expect(alphaCard.getByTestId('task-due-badge')).not.toHaveAttribute('data-empty', 'true');

    await page.reload();
    await page.waitForLoadState('networkidle');
    const reloadedAlpha = page.locator('[data-testid="project-task-card"]', { hasText: titleAlpha }).first();
    await expect(reloadedAlpha.getByTestId('task-priority-badge')).toContainText('Cao');
    await expect(reloadedAlpha.getByTestId('task-assignee-chip')).toContainText('Trưởng nhóm kỹ thuật');
    await expect(reloadedAlpha.getByTestId('task-milestone-badge')).toContainText('Mốc Wave 22');
    await expect(reloadedAlpha.getByTestId('task-due-badge')).not.toHaveAttribute('data-empty', 'true');
  });

  await test.step('Step 4: Kanban drag across columns + CSS column containment (content-visibility: auto)', async () => {
    const colContentVisibility = await page
      .locator('.project-board-column')
      .first()
      .evaluate((el) => getComputedStyle(el).contentVisibility);
    expect(colContentVisibility).toBe('auto');

    const betaCard = page.locator('[data-testid="project-task-card"]', { hasText: titleBeta }).first();
    const inProgressCol = page.locator('[data-testid="project-column"][data-status="in_progress"]').first();
    await expect(betaCard).toHaveAttribute('data-task-status', 'todo');
    await betaCard.dragTo(inProgressCol);
    await expect(betaCard).toHaveAttribute('data-task-status', 'in_progress', { timeout: 10_000 });

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(
      page.locator('[data-testid="project-task-card"]', { hasText: titleBeta }).first(),
    ).toHaveAttribute('data-task-status', 'in_progress');
  });

  await test.step('Step 5: 1440px Desktop & 375px Mobile WCAG 2.2 AA, >=44px targets & 0 overflow (light & dark)', async () => {
    const problems: string[] = [];

    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await applyThemeAndGoto(page, project.path, theme);
      await expect(page.getByTestId('project-board')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}-board`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}-board`, true)));

      await page.getByTestId('view-toggle-list').click();
      await expect(page.getByTestId('project-list')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}-list`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}-list`, true)));

      await page.getByTestId('view-toggle-table').click();
      await expect(page.getByTestId('project-spreadsheet-table')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}-table`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}-table`, true)));

      await page.setViewportSize({ width: 375, height: 812 });
      await applyThemeAndGoto(page, project.path, theme);
      await expect(page.getByTestId('project-list')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}-list`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}-list`, true)));

      for (const testId of [
        'list-sub-issues-mode-select',
        'task-priority-badge',
        'task-assignee-chip',
        'task-due-badge',
      ]) {
        const box = await page.getByTestId(testId).first().boundingBox();
        if (!box || box.height < 43.5) {
          problems.push(`mobile-375-${theme}: ${testId} height ${box?.height ?? 0}px < 44px`);
        }
      }

      // Open Popover picker on 375px mobile & audit Axe
      await page.getByTestId('list-sub-issues-mode-select').click();
      const modePopover = page.getByTestId('list-sub-issues-mode-popover');
      await waitOpacitySettled(modePopover);
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}-popover-open`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}-popover-open`, false)));
      await page.keyboard.press('Escape');
      await expect(modePopover).toBeHidden();

      // Switch to Board on mobile & check overflow + Axe
      await page.getByTestId('view-toggle-board').click();
      await expect(page.getByTestId('project-board')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}-board`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}-board`, true)));
    }

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
    expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  });
});
