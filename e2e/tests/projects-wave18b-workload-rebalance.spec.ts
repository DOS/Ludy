// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 18B Slice 3 (Refs #8568, Refs #8564):
//   1) Creates an org, active owner seat, project, and two estimated tasks overloading Week 1 (> 40h cap)
//   2) Opens Workload view (/$slug/projects?tab=workload) and clicks "Đề xuất" with AI off
//   3) Verifies deterministic AI-off fallback banner + concrete safe proposal card
//   4) Clicks explicit human "Áp dụng" and verifies persisted due date in UI reload + PostgreSQL DB
//   5) Runs desktop (1440px) & 375px mobile light/dark Axe WCAG 2.2 AA audit (0 serious/critical, 0 overflow, >=44px targets)
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from '../lib/app-nav.ts';
import { exec, sql } from '../lib/db.ts';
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

test('Wave 18B Workload AI-off deterministic rebalance proposal + explicit human Apply + 375px WCAG 2.2 AA (#8568)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('proj-w18b');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 18B Workload Co');

  // Seed one active seat for the owner so workload rebalance can assign and schedule tasks cleanly.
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

  const sidebar = page.getByRole('complementary');
  const projectsNav = sidebar.getByRole('link', { name: 'Dự án', exact: true });
  if ((await projectsNav.count()) === 0) {
    await openApp(page, 'Cộng tác');
  }

  // Create a project and two tasks via UI.
  await page.goto(`/${slug}/projects`);
  await page.waitForLoadState('networkidle');
  await page.getByTestId('new-project-button').click();
  const createDialog = page.getByTestId('create-project-dialog');
  await waitOpacitySettled(createDialog);
  await createDialog.getByLabel('Tên dự án').fill('Dự án Cân Bằng Tải 18B');
  await createDialog.getByLabel('Tên dự án').press('Control+Enter');
  await expect(page).toHaveURL(new RegExp(`/${slug}/projects/[0-9a-f-]+$`));

  const taskOneTitle = 'Đối soát chứng từ tháng 18B';
  const taskTwoTitle = 'Tổng hợp báo cáo tiến độ 18B';
  await page.getByTestId('empty-onboarding-add-task').click();
  const addDialog = page.getByTestId('project-header-add-task-dialog');
  await addDialog.getByTestId('project-header-add-task-title').fill(taskOneTitle);
  await addDialog.getByTestId('project-header-add-task-submit').click();
  await expect(addDialog).toBeHidden();

  await page.getByTestId('quick-add-todo').click();
  const form = page.getByTestId('quick-add-form-todo');
  await form.getByLabel('Tên việc').fill(taskTwoTitle);
  await form.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(form).toBeHidden();

  // Pick a non-holiday weekday in Week 1 (or shift forward by 2 weeks if the current week is all Tet holidays).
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
  const week2Monday = addIsoDays(targetWeek1Monday, 7);
  const week2Sunday = addIsoDays(targetWeek1Monday, 13);

  const workloadPath = `/${slug}/projects?tab=workload`;

  await test.step('Step 1: Schedule both 25h tasks in Week 1 so owner hits 50h/40h overload', async () => {
    await page.goto(workloadPath);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-workload-panel')).toBeVisible({ timeout: 15_000 });
    if (needShiftWindow) {
      await page.getByTestId('workload-next-week').click();
    }

    await page.getByTestId('workload-unscheduled-toggle').click();
    const drawer = page.getByTestId('workload-unscheduled-drawer');
    await expect(drawer).toBeVisible();

    for (const title of [taskOneTitle, taskTwoTitle]) {
      await drawer.getByRole('button', { name: `Điều phối ${title}` }).click();
      const dialog = page.getByTestId('workload-rebalance-dialog');
      await waitOpacitySettled(dialog);
      await dialog.getByTestId('workload-rebalance-seat').selectOption(ownerSeatId);
      await dialog.getByRole('textbox', { name: 'Hạn hoàn thành' }).fill(week1DisplayVi);
      await dialog.getByTestId('workload-rebalance-estimate').fill('1500');
      await dialog.getByTestId('workload-rebalance-save').click();
      await expect(dialog).toBeHidden({ timeout: 10_000 });
    }

    await expect(page.locator('[data-testid^="workload-overloaded-badge-"]').first()).toBeVisible({ timeout: 15_000 });
  });

  let appliedTaskId = '';

  await test.step('Step 2: Request AI-off deterministic rebalance proposal and explicitly Apply', async () => {
    const proposeBtn = page.getByTestId('workload-ai-propose');
    const proposeBox = await proposeBtn.boundingBox();
    expect(proposeBox?.height ?? 0).toBeGreaterThanOrEqual(44);

    await proposeBtn.click();
    const assistPanel = page.getByTestId('workload-assist-panel');
    await expect(assistPanel).toBeVisible({ timeout: 15_000 });
    await expect(assistPanel.getByTestId('workload-assist-deterministic-banner')).toBeVisible();
    await expect(assistPanel.getByTestId('workload-assist-deterministic-off')).toBeVisible();

    const firstProposal = assistPanel.locator('[data-testid^="workload-assist-proposal-"]').first();
    await expect(firstProposal).toBeVisible();
    const testIdAttr = await firstProposal.getAttribute('data-testid');
    appliedTaskId = testIdAttr!.replace('workload-assist-proposal-', '');
    expect(appliedTaskId).toBeTruthy();

    const applyBtn = assistPanel.getByTestId(`workload-assist-apply-${appliedTaskId}`);
    const applyBox = await applyBtn.boundingBox();
    expect(applyBox?.height ?? 0).toBeGreaterThanOrEqual(44);

    // Desktop light Axe audit while deterministic assist panel is open.
    expect(await runAxeAudit(page, 'desktop-light-workload-assist', true)).toEqual([]);

    await applyBtn.click();
    await expect(page.getByTestId('workload-assist-applied-notice')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid^="workload-overloaded-badge-"]')).toHaveCount(0, { timeout: 15_000 });
  });

  await test.step('Step 3: Verify persisted due date after reload and in PostgreSQL DB', async () => {
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('project-workload-panel')).toBeVisible({ timeout: 15_000 });
    if (needShiftWindow) {
      await page.getByTestId('workload-next-week').click();
      await page.waitForLoadState('networkidle');
    }
    await expect(page.locator('[data-testid^="workload-overloaded-badge-"]')).toHaveCount(0);

    const rows = sql<{ due_day: string; assignee_position_id: string | null }>(
      `SELECT to_char(t.due AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS due_day,
              t.assignee_position_id
         FROM ludy_kernel.task t
        WHERE t.id = :'taskId'::uuid`,
      { taskId: appliedTaskId },
    );
    expect(rows).toHaveLength(1);
    const persistedDue = rows[0]!.due_day;
    expect(persistedDue >= week2Monday && persistedDue <= week2Sunday).toBe(true);
    expect(isVietnamHolidayIso(persistedDue)).toBe(false);
    expect(rows[0]!.assignee_position_id).toBe(ownerSeatId);
  });

  await test.step('Step 4: Desktop dark + 375px mobile light/dark WCAG 2.2 AA & zero overflow', async () => {
    const problems: string[] = [];

    // Desktop dark
    await applyThemeAndGoto(page, workloadPath, 'dark');
    await expect(page.getByTestId('project-workload-panel')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await runAxeAudit(page, 'desktop-dark-workload', true)));

    // 375px mobile light & dark
    await page.setViewportSize({ width: 375, height: 812 });

    await applyThemeAndGoto(page, workloadPath, 'light');
    await expect(page.getByTestId('project-workload-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('workload-mobile-cards')).toBeVisible();
    const mobileProposeBox = await page.getByTestId('workload-ai-propose').boundingBox();
    expect(mobileProposeBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-light-workload')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-light-workload', true)));

    await applyThemeAndGoto(page, workloadPath, 'dark');
    await expect(page.getByTestId('project-workload-panel')).toBeVisible({ timeout: 15_000 });
    problems.push(...(await checkHorizontalOverflow(page, 'mobile-375-dark-workload')));
    problems.push(...(await runAxeAudit(page, 'mobile-375-dark-workload', true)));

    expect(problems).toEqual([]);
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
