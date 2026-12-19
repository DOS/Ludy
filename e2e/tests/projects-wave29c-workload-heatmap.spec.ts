// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 29C (Refs #10090):
//   - Cross-project team capacity heatmap (2 projects, 2 members with active seats), heat bands & quick filters
//   - Lazy heatmap cell drill-down drawer showing per-project breakdown across both projects
//   - Task reassignment from drill-down drawer to teammate seat + PostgreSQL persistence
//   - AI-off @Vy rebalancer deterministic fallback proposal + explicit human Apply clearing overload
//   - Mobile viewport (360x800) >=44px touch-target & Axe WCAG 2.2 AA verification across Projects, Notes & My Work.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { exec, sql } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const EXTRA_A11Y_RULES = ['definition-list', 'scrollable-region-focusable'];

// Statutory Vietnam public holidays matching packages/kernel-contract/src/holidays.ts.
const FIXED_HOLIDAY_MONTH_DAYS = new Set(['01-01', '04-30', '05-01', '09-02']);
const LUNAR_HOLIDAYS = new Set([
  '2026-02-16',
  '2026-02-17',
  '2026-02-18',
  '2026-02-19',
  '2026-02-20',
  '2026-04-26',
  '2027-02-05',
  '2027-02-06',
  '2027-02-07',
  '2027-02-08',
  '2027-02-09',
  '2027-04-16',
  '2028-01-25',
  '2028-01-26',
  '2028-01-27',
  '2028-01-28',
  '2028-01-29',
  '2028-04-04',
]);

test.use({ timezoneId: 'Asia/Ho_Chi_Minh', viewport: { width: 1440, height: 900 } });

function isVietnamHolidayIso(iso: string): boolean {
  return FIXED_HOLIDAY_MONTH_DAYS.has(iso.slice(5, 10)) || LUNAR_HOLIDAYS.has(iso);
}

function addIsoDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

function todayHoChiMinhIso(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')!.value;
  const m = parts.find((p) => p.type === 'month')!.value;
  const d = parts.find((p) => p.type === 'day')!.value;
  return `${y}-${m}-${d}`;
}

function currentIsoWeekMonday(todayIso: string): string {
  const [y, m, d] = todayIso.split('-').map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  const offset = dow === 0 ? -6 : 1 - dow;
  return addIsoDays(todayIso, offset);
}

function formatDateVi(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function pickNonHolidayWeekdayInWeek(weekMonday: string): string | null {
  for (let offset = 0; offset < 5; offset += 1) {
    const candidate = addIsoDays(weekMonday, offset);
    if (!isVietnamHolidayIso(candidate)) return candidate;
  }
  return null;
}

async function waitOpacitySettled(locator: Locator): Promise<void> {
  await expect(locator).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => locator.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
}

async function assertMinTouchTargets(page: Page, testIds: readonly string[], label: string): Promise<string[]> {
  const problems: string[] = [];
  for (const testId of testIds) {
    const locator = page.getByTestId(testId);
    await expect(locator, `${label}: ${testId} should be visible`).toBeVisible({ timeout: 15_000 });
    const box = await locator.boundingBox();
    const height = box?.height ?? 0;
    if (height < 43.5) {
      problems.push(`${label}: ${testId} height ${height.toFixed(1)}px < 44px`);
    }
  }
  return problems;
}

async function auditScreen(
  page: Page,
  path: string,
  theme: 'light' | 'dark',
  label: string,
  readyTestId: string,
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId(readyTestId)).toBeVisible({ timeout: 15_000 });
  await waitForMotionSettled(page);

  const problems: string[] = [];
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  if (metrics.scrollWidth > metrics.clientWidth + 1) {
    problems.push(`${label} ${theme}: horizontal overflow (${metrics.scrollWidth}px > ${metrics.clientWidth}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const extra = await new AxeBuilder({ page }).withRules(EXTRA_A11Y_RULES).analyze();
  for (const v of extra.violations) {
    problems.push(`${label} ${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(`${label} ${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('Wave 29C E2E: cross-project heatmap drill-down, task reassignment, AI-off @Vy rebalancer & 360px touch-target/WCAG audit (#10090)', async ({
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

  const ownerEmail = newEmail('proj-w29c-owner');
  const teammateEmail = newEmail('proj-w29c-member');

  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Wave 29C Heatmap Studio');

  // Add second member to the org so cross-member reassignment and heatmap comparison are exercised end-to-end.
  const colleaguePage = await signInColleague(browser, slug, teammateEmail, 'member');
  await colleaguePage.close();

  // Seed active seats for both members.
  exec(
    `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
     SELECT t.org_id, gen_random_uuid(), 'Trưởng nhóm dự án W29C', 'projects', 'projects.member', u.id
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: ownerEmail },
  );
  exec(
    `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id)
     SELECT t.org_id, gen_random_uuid(), 'Kỹ sư thực thi W29C', 'projects', 'projects.member', u.id
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email: teammateEmail },
  );

  const seats = sql<{ id: string; title: string; holder_user_id: string }>(
    `SELECT p.id, p.title, p.holder_user_id
       FROM ludy_kernel.position p
       JOIN ludy_kernel.tenant t ON t.org_id = p.org_id
      WHERE t.slug = :'slug'`,
    { slug },
  );
  const ownerSeat = seats.find((s) => s.title === 'Trưởng nhóm dự án W29C');
  const teammateSeat = seats.find((s) => s.title === 'Kỹ sư thực thi W29C');
  expect(ownerSeat).toBeTruthy();
  expect(teammateSeat).toBeTruthy();

  const ownerUserId = ownerSeat!.holder_user_id;
  const teammateUserId = teammateSeat!.holder_user_id;
  const ownerSeatId = ownerSeat!.id;
  const teammateSeatId = teammateSeat!.id;

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }

  // Create Project 1 with 1 task (20h = 1200m) and Project 2 with 2 tasks (25h + 20h = 2700m).
  // Total on Owner in Week 1 = 65h (>40h cap -> overloaded across 2 distinct projects).
  const taskP1Title = 'Thiết kế kiến trúc API W29C';
  const taskP2ATitle = 'Xây dựng giao diện mobile W29C';
  const taskP2BTitle = 'Tối ưu hiệu năng tải trang W29C';

  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  let createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Web W29C');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const project1Id = new URL(page.url()).pathname.split('/').pop()!;

  await page.getByTestId('empty-onboarding-add-task').click();
  let addDialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(addDialog);
  await addDialog.getByTestId('project-header-add-task-title').fill(taskP1Title);
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án App W29C');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));
  const project2Id = new URL(page.url()).pathname.split('/').pop()!;

  await page.getByTestId('empty-onboarding-add-task').click();
  addDialog = page.getByTestId('project-header-add-task-dialog');
  await waitOpacitySettled(addDialog);
  await addDialog.getByTestId('project-header-add-task-title').fill(taskP2ATitle);
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await page.getByTestId('quick-add-todo').click();
  const quickAddForm = page.getByTestId('quick-add-form-todo');
  await quickAddForm.getByLabel('Tên việc').fill(taskP2BTitle);
  await quickAddForm.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(quickAddForm).toBeHidden();

  const createdTasks = sql<{ id: string; title: string }>(
    `SELECT tk.id, tk.title
       FROM ludy_kernel.task tk
       JOIN ludy_kernel.tenant t ON t.org_id = tk.org_id
      WHERE t.slug = :'slug' AND tk.deleted_at IS NULL`,
    { slug },
  );
  const taskP1Id = createdTasks.find((t) => t.title === taskP1Title)?.id;
  const taskP2AId = createdTasks.find((t) => t.title === taskP2ATitle)?.id;
  const taskP2BId = createdTasks.find((t) => t.title === taskP2BTitle)?.id;
  expect(taskP1Id).toBeTruthy();
  expect(taskP2AId).toBeTruthy();
  expect(taskP2BId).toBeTruthy();

  // Choose a non-holiday weekday in Week 1 and Week 2 (shifting +2w if current window hits Tet holidays).
  const todayIso = todayHoChiMinhIso();
  const thisMonday = currentIsoWeekMonday(todayIso);
  let targetWeek1Monday = thisMonday;
  let needShiftWindow = false;
  let week1SafeDay = pickNonHolidayWeekdayInWeek(targetWeek1Monday);
  let week2SafeDay = pickNonHolidayWeekdayInWeek(addIsoDays(targetWeek1Monday, 7));
  if (!week1SafeDay || !week2SafeDay) {
    needShiftWindow = true;
    targetWeek1Monday = addIsoDays(thisMonday, 14);
    week1SafeDay = pickNonHolidayWeekdayInWeek(targetWeek1Monday)!;
    week2SafeDay = pickNonHolidayWeekdayInWeek(addIsoDays(targetWeek1Monday, 7))!;
  }
  const week1DisplayVi = formatDateVi(week1SafeDay);
  const workloadPath = `/${slug}/projects?tab=workload`;

  await test.step('Step 1: Schedule 3 cross-project tasks on Owner in Week 1 and verify heatmap bands', async () => {
    await page.goto(workloadPath);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-workload-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('workload-heatmap-container')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('workload-view-heatmap')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('workload-heatmap-legend')).toBeVisible();

    if (needShiftWindow) {
      await page.getByTestId('workload-next-week').click();
      await page.waitForLoadState('networkidle');
    }

    await page.getByTestId('workload-unscheduled-toggle').click();
    const unscheduledDrawer = page.getByTestId('workload-unscheduled-drawer');
    await expect(unscheduledDrawer).toBeVisible();

    const taskSpecs: Array<{ title: string; minutes: string }> = [
      { title: taskP1Title, minutes: '1200' }, // 20h
      { title: taskP2ATitle, minutes: '1500' }, // 25h
      { title: taskP2BTitle, minutes: '1200' }, // 20h
    ];

    for (const spec of taskSpecs) {
      await unscheduledDrawer.getByRole('button', { name: `Điều phối ${spec.title}` }).click();
      const dialog = page.getByTestId('workload-rebalance-dialog');
      await waitOpacitySettled(dialog);
      await dialog.getByTestId('workload-rebalance-seat').selectOption(ownerSeatId);
      await dialog.getByRole('textbox', { name: 'Hạn hoàn thành' }).fill(week1DisplayVi);
      await dialog.getByTestId('workload-rebalance-estimate').fill(spec.minutes);
      await dialog.getByTestId('workload-rebalance-save').click();
      await expect(dialog).toBeHidden({ timeout: 10_000 });
    }

    // Close unscheduled drawer cleanly.
    await page.getByTestId('workload-unscheduled-toggle').click();

    const ownerCell = page.getByTestId(`workload-heatmap-cell-${ownerUserId}-${targetWeek1Monday}`);
    const teammateCell = page.getByTestId(`workload-heatmap-cell-${teammateUserId}-${targetWeek1Monday}`);
    await expect(ownerCell).toHaveAttribute('data-heat-band', 'overloaded', { timeout: 15_000 });
    await expect(page.getByTestId(`workload-overloaded-badge-${ownerUserId}-${targetWeek1Monday}`)).toBeVisible();
    await expect(teammateCell).toHaveAttribute('data-heat-band', 'idle');

    // Quick filter "Quá tải" narrows heatmap to overloaded member only.
    await page.getByTestId('workload-filter-overloaded').click();
    await expect(page.getByTestId(`workload-member-row-${ownerUserId}`)).toBeVisible();
    await expect(page.getByTestId(`workload-member-row-${teammateUserId}`)).toHaveCount(0);
    await page.getByTestId('workload-filter-all').click();
    await expect(page.getByTestId(`workload-member-row-${teammateUserId}`)).toBeVisible();
  });

  await test.step('Step 2: Heatmap cell drill-down shows cross-project breakdown & reassigns Task 1 to teammate', async () => {
    const ownerCell = page.getByTestId(`workload-heatmap-cell-${ownerUserId}-${targetWeek1Monday}`);
    await ownerCell.click();
    await expect(ownerCell).toHaveAttribute('aria-pressed', 'true');

    const drilldown = page.getByTestId('workload-heatmap-drilldown-drawer');
    await expect(drilldown).toBeVisible({ timeout: 15_000 });
    await expect(drilldown.getByTestId('workload-drilldown-capacity-summary')).toBeVisible();
    await expect(drilldown.getByTestId(`workload-drilldown-project-${project1Id}`)).toBeVisible();
    await expect(drilldown.getByTestId(`workload-drilldown-project-${project2Id}`)).toBeVisible();
    await expect(drilldown.getByTestId(`workload-task-pill-${taskP1Id}`)).toBeVisible();
    await expect(drilldown.getByTestId(`workload-task-pill-${taskP2AId}`)).toBeVisible();

    // Reassign Project 1 task (20h) from Owner to Teammate via drill-down pill -> RebalanceTaskDialog.
    await drilldown.getByTestId(`workload-task-pill-${taskP1Id}`).click();
    const dialog = page.getByTestId('workload-rebalance-dialog');
    await waitOpacitySettled(dialog);
    await dialog.getByTestId('workload-rebalance-seat').selectOption(teammateSeatId);
    await dialog.getByTestId('workload-rebalance-save').click();
    await expect(dialog).toBeHidden({ timeout: 10_000 });

    // Teammate is now at 20h/40h (healthy); Owner remains at 45h/40h (overloaded -> ready for @Vy rebalancer).
    await expect(page.getByTestId(`workload-heatmap-cell-${teammateUserId}-${targetWeek1Monday}`)).toHaveAttribute(
      'data-heat-band',
      'healthy',
      { timeout: 15_000 },
    );
    await expect(page.getByTestId(`workload-heatmap-cell-${ownerUserId}-${targetWeek1Monday}`)).toHaveAttribute(
      'data-heat-band',
      'overloaded',
    );

    const reassignedRow = sql<{ assignee_position_id: string | null }>(
      `SELECT assignee_position_id FROM ludy_kernel.task WHERE id = :'id'::uuid`,
      { id: taskP1Id! },
    );
    expect(reassignedRow[0]?.assignee_position_id).toBe(teammateSeatId);

    await drilldown.getByTestId('workload-drilldown-close').click();
    await expect(drilldown).toBeHidden();
  });

  await test.step('Step 3: AI-off @Vy rebalancer deterministic fallback proposal & explicit human Apply', async () => {
    await page.getByTestId('workload-ai-propose').click();
    const assistPanel = page.getByTestId('workload-assist-panel');
    await expect(assistPanel).toBeVisible({ timeout: 15_000 });
    await expect(assistPanel.getByTestId('workload-assist-badge')).toContainText('Theo quy tắc');
    await expect(assistPanel.getByTestId('workload-assist-deterministic-banner')).toBeVisible();
    await expect(assistPanel.getByTestId('workload-assist-deterministic-off')).toBeVisible();

    const firstProposal = assistPanel.locator('[data-testid^="workload-assist-proposal-"]').first();
    await expect(firstProposal).toBeVisible();
    const propTestId = await firstProposal.getAttribute('data-testid');
    const proposedTaskId = propTestId!.replace('workload-assist-proposal-', '');
    expect(proposedTaskId).toBeTruthy();

    await assistPanel.getByTestId(`workload-assist-apply-${proposedTaskId}`).click();
    await expect(page.getByTestId('workload-assist-applied-notice')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid^="workload-overloaded-badge-"]')).toHaveCount(0, { timeout: 15_000 });
  });

  await test.step('Step 4: Mobile 360x800 >=44px touch-target & Axe WCAG 2.2 AA audit across Projects, Notes & My Work', async () => {
    await page.setViewportSize({ width: 360, height: 800 });
    const problems: string[] = [];

    // 1) Projects Workload Heatmap (360x800 light & dark + mobile cell drill-down + >=44px targets).
    problems.push(...(await auditScreen(page, workloadPath, 'light', 'mobile-360-projects-workload', 'project-workload-panel')));
    await expect(page.getByTestId('workload-mobile-cards')).toBeVisible();
    const mobileCellTestId = `workload-heatmap-mobile-cell-${ownerUserId}-${targetWeek1Monday}`;
    if (needShiftWindow) {
      await page.getByTestId('workload-next-week').click();
      await page.waitForLoadState('networkidle');
    }
    problems.push(
      ...(await assertMinTouchTargets(
        page,
        [
          'projects-workload-tab',
          'workload-view-heatmap',
          'workload-view-detail',
          'workload-horizon-2w',
          'workload-unscheduled-toggle',
          'workload-ai-propose',
          'workload-filter-all',
          'workload-filter-overloaded',
          mobileCellTestId,
        ],
        'mobile-360-projects-workload',
      )),
    );
    await page.getByTestId(mobileCellTestId).click();
    await expect(page.getByTestId('workload-heatmap-drilldown-drawer')).toBeVisible({ timeout: 10_000 });
    problems.push(
      ...(await assertMinTouchTargets(page, ['workload-drilldown-close'], 'mobile-360-projects-workload-drawer')),
    );
    await page.getByTestId('workload-drilldown-close').click();
    problems.push(...(await auditScreen(page, workloadPath, 'dark', 'mobile-360-projects-workload', 'project-workload-panel')));

    // 2) Notes (360x800 light & dark + >=44px header controls).
    const notesPath = `/${slug}/notes`;
    problems.push(...(await auditScreen(page, notesPath, 'light', 'mobile-360-notes', 'notes-new-menu-btn')));
    problems.push(
      ...(await assertMinTouchTargets(
        page,
        ['notes-ask-vy-btn', 'notes-new-menu-btn', 'notes-workspace-more-btn'],
        'mobile-360-notes',
      )),
    );
    problems.push(...(await auditScreen(page, notesPath, 'dark', 'mobile-360-notes', 'notes-new-menu-btn')));

    // 3) My Work (360x800 light & dark + >=44px toolbar & tab controls).
    const myWorkPath = `/${slug}/my-work`;
    problems.push(...(await auditScreen(page, myWorkPath, 'light', 'mobile-360-my-work', 'my-work-tab-open')));
    problems.push(
      ...(await assertMinTouchTargets(
        page,
        [
          'my-work-tab-open',
          'my-work-tab-calendar',
          'my-work-filters-trigger',
          'my-work-display-trigger',
          'my-work-more-menu-trigger',
        ],
        'mobile-360-my-work',
      )),
    );
    problems.push(...(await auditScreen(page, myWorkPath, 'dark', 'mobile-360-my-work', 'my-work-tab-open')));

    expect(problems, `Mobile 360x800 touch-target/WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  });

  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
