// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 19C Slice 3 (#8920, Refs #8915):
//   1) Switch to Calendar view, toggle Month/Week, navigate < Today >, verify milestone chip on targetOn cell
//   2) Reschedule a scheduled task via quick-move popover & reload to verify DB persistence
//   3) Open Unscheduled panel, schedule an unscheduled task onto Today
//   4) Create a new task on a specific date via quick "+" popover
//   5) Save & restore a 'calendar' saved view
//   6) Open @Vy schedule & deadline risk panel with AI off -> verify deterministic suggestions -> click Apply -> verify DB date updated
//   7) Desktop 1440px & Mobile 375px in light & dark themes: 0 page horizontal overflow, >=44px mobile touch targets, 0 Axe WCAG 2.2 AA serious/critical issues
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

function shiftDateYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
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

async function checkMobileTouchTargets(page: Page, label: string): Promise<string[]> {
  const smallTargets = await page.evaluate(() => {
    const root = document.querySelector('[data-testid="project-calendar-view"]');
    if (!root) return ['calendar root missing'];
    const bad: string[] = [];
    const controls = root.querySelectorAll<HTMLElement>('button, a, input, select');
    for (const el of controls) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.height < 43.5) {
        const id = el.getAttribute('data-testid') || el.getAttribute('aria-label') || el.textContent?.trim() || el.tagName;
        bad.push(`${id}: height=${Math.round(rect.height)}px`);
      }
    }
    return bad;
  });
  return smallTargets.map((item) => `${label}: small mobile touch target (${item})`);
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

async function applyThemeAndGoto(page: Page, url: string, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(url);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
}

test('Wave 19C Slice 3: Project Calendar View (Month/Week), reschedule, unscheduled, quick create, saved view, @Vy schedule assist & WCAG 2.2 AA (#8920)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('projects-w19c-cal');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 19C Calendar Co');

  const project = await createProjectViaUi(page, slug, 'Dự án Lịch Q4');

  // Create 3 tasks: one scheduled (today), one unscheduled, and one overdue for @Vy schedule assist.
  const scheduledTitle = 'Rà soát báo giá hợp đồng';
  const unscheduledTitle = 'Chuẩn bị tài liệu bàn giao';
  const overdueTitle = 'Chốt hồ sơ nghiệm thu gấp';

  const scheduledTaskId = await createTaskViaHeaderDialog(page, scheduledTitle);
  const unscheduledTaskId = await createTaskViaHeaderDialog(page, unscheduledTitle);
  const overdueTaskId = await createTaskViaHeaderDialog(page, overdueTitle);

  // Switch to Calendar view first to read the exact browser-local "today" date.
  await page.getByTestId('view-toggle-calendar').click();
  await expect(page.getByTestId('project-calendar-view')).toBeVisible();
  await expect(page.getByTestId('calendar-month-grid')).toBeVisible();

  const todayCell = page.locator('[data-testid^="calendar-day-"][data-today="true"]').first();
  await expect(todayCell).toBeVisible();
  const todayYmd = await todayCell.getAttribute('data-date');
  expect(todayYmd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const today = todayYmd!;
  const tomorrow = shiftDateYmd(today, 1);
  const overdueDay = shiftDateYmd(today, -3);
  const quickCreateDay = shiftDateYmd(today, 2);

  // Seed due dates & milestone cleanly in DB (preserving timezone safety by setting midday UTC).
  exec(
    `UPDATE ludy_kernel.task SET due = (:'today' || 'T12:00:00Z')::timestamptz WHERE id = :'scheduledTaskId'::uuid`,
    { today, scheduledTaskId },
  );
  exec(
    `UPDATE ludy_kernel.task SET due = (:'overdueDay' || 'T12:00:00Z')::timestamptz WHERE id = :'overdueTaskId'::uuid`,
    { overdueDay, overdueTaskId },
  );
  exec(
    `UPDATE ludy_projects.project_task SET priority = 'urgent' WHERE task_id = :'overdueTaskId'::uuid`,
    { overdueTaskId },
  );
  exec(
    `INSERT INTO ludy_projects.project_milestone (org_id, project_id, name, target_on, status, sort_key)
     SELECT p.org_id, p.id, 'Cột mốc phát hành beta', :'tomorrow'::date, 'open', 'a0'
       FROM ludy_projects.project p
      WHERE p.id = :'projectId'::uuid`,
    { projectId: project.id, tomorrow },
  );

  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.getByTestId('calendar-month-grid')).toBeVisible();

  await test.step('Step 1: Month/Week toggle, < Today > navigation & milestone chip', async () => {
    const initialRange = await page.getByTestId('calendar-range-label').textContent();
    expect(initialRange).toBeTruthy();

    await expect(page.getByTestId(`calendar-day-${tomorrow}`).getByText('Cột mốc phát hành beta')).toBeVisible();
    await expect(page.getByTestId(`calendar-day-${today}`).getByTestId(`calendar-task-${scheduledTaskId}`)).toBeVisible();

    // Navigate next & prev & today
    await page.getByTestId('calendar-nav-next').click();
    await expect(page.getByTestId('calendar-range-label')).not.toHaveText(initialRange!);
    await page.getByTestId('calendar-nav-today').click();
    await expect(page.getByTestId('calendar-range-label')).toHaveText(initialRange!);

    // Switch to Week mode and back to Month mode
    await page.getByTestId('calendar-mode-week').click();
    await expect(page.getByTestId('calendar-week-grid')).toBeVisible();
    await expect(page.getByTestId(`calendar-task-${scheduledTaskId}`)).toBeVisible();

    await page.getByTestId('calendar-mode-month').click();
    await expect(page.getByTestId('calendar-month-grid')).toBeVisible();
  });

  await test.step('Step 2: Accessible quick-reschedule popover & persistence after reload', async () => {
    await page.getByTestId(`calendar-reschedule-trigger-${scheduledTaskId}`).click();
    const popover = page.getByTestId(`calendar-reschedule-popover-${scheduledTaskId}`);
    await waitOpacitySettled(popover);
    await popover.getByTestId('calendar-quick-date-tomorrow').click();
    await expect(popover).toBeHidden({ timeout: 10_000 });

    await expect(
      page.getByTestId(`calendar-day-${tomorrow}`).getByTestId(`calendar-task-${scheduledTaskId}`),
    ).toBeVisible({ timeout: 10_000 });

    // Reload and confirm persistence in DB & UI
    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(
      page.getByTestId(`calendar-day-${tomorrow}`).getByTestId(`calendar-task-${scheduledTaskId}`),
    ).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 3: Unscheduled panel -> schedule task onto Today', async () => {
    await page.getByTestId('calendar-unscheduled-toggle').click();
    const unschedPanel = page.getByTestId('calendar-unscheduled-panel');
    await expect(unschedPanel).toBeVisible();
    await expect(unschedPanel.getByTestId(`calendar-unscheduled-task-${unscheduledTaskId}`)).toBeVisible();

    await unschedPanel.getByTestId(`calendar-schedule-trigger-${unscheduledTaskId}`).click();
    const popover = page.getByTestId(`calendar-reschedule-popover-${unscheduledTaskId}`);
    await waitOpacitySettled(popover);
    await popover.getByTestId('calendar-quick-date-today').click();
    await expect(popover).toBeHidden({ timeout: 10_000 });

    await expect(
      page.getByTestId(`calendar-day-${today}`).getByTestId(`calendar-task-${unscheduledTaskId}`),
    ).toBeVisible({ timeout: 10_000 });
  });

  await test.step('Step 4: Quick "+" date create popover', async () => {
    const createdTitle = 'Gửi biên bản nghiệm thu ngày mới';
    await page.getByTestId(`calendar-add-task-${quickCreateDay}`).click();
    const popover = page.getByTestId('calendar-quick-create-popover');
    await waitOpacitySettled(popover);
    await popover.getByTestId('calendar-quick-create-title').fill(createdTitle);
    await popover.getByTestId('calendar-quick-create-submit').click();
    await expect(popover).toBeHidden({ timeout: 10_000 });

    await expect(page.getByTestId(`calendar-day-${quickCreateDay}`).getByText(createdTitle)).toBeVisible({
      timeout: 10_000,
    });
  });

  await test.step('Step 5: Save & restore a calendar saved view', async () => {
    await page.getByTestId('project-filter-button').click();
    await page.getByTestId('project-saved-view-save').click();
    const nameInput = page.getByTestId('project-saved-view-name-input');
    await expect(nameInput).toBeVisible();
    await nameInput.fill('Lịch tuần này');
    await page.getByTestId('project-saved-view-form').locator('button[type="submit"]').click();
    await expect(page.getByTestId('project-saved-view-form')).toBeHidden({ timeout: 10_000 });
    // Close filter popover
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('project-saved-view-save')).toBeHidden({ timeout: 5_000 });

    // Switch back to Board, then click the saved view pill to restore Calendar
    await page.getByTestId('view-toggle-board').click();
    await expect(page.getByTestId('project-board')).toBeVisible();

    const quickPill = page.getByTestId('project-quick-saved-views').getByRole('button', { name: /Lịch tuần này/ });
    await expect(quickPill).toBeVisible();
    await quickPill.click();
    await expect(page.getByTestId('project-calendar-view')).toBeVisible();
  });

  await test.step('Step 6: @Vy schedule risk assist (AI off deterministic fallback) & human-clicked Apply', async () => {
    await page.getByTestId('project-vy-quick-menu').click();
    await expect(page.getByTestId('project-vy-schedule-item')).toBeVisible();
    await page.getByTestId('project-vy-schedule-item').click();
    const panel = page.getByTestId('project-schedule-assist-panel');
    await expect(panel).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByTestId('schedule-assist-deterministic-notice')).toBeVisible({ timeout: 10_000 });
    await expect(panel.getByTestId('schedule-assist-counts')).toBeVisible();

    const applyBtn = panel.getByTestId(`schedule-assist-apply-${overdueTaskId}`);
    await expect(applyBtn).toBeVisible({ timeout: 10_000 });
    await expect(applyBtn).toBeEnabled();
    await applyBtn.click();

    // Confirm the overdue task's due date was updated in DB (no longer overdueDay).
    await expect
      .poll(async () => {
        const rows = sql<{ due_day: string | null }>(
          `SELECT to_char(due AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS due_day FROM ludy_kernel.task WHERE id = :'overdueTaskId'::uuid`,
          { overdueTaskId },
        );
        return rows[0]?.due_day ?? null;
      })
      .not.toBe(overdueDay);
  });

  await test.step('Step 7: Desktop 1440px & Mobile 375px WCAG 2.2 AA, overflow & touch targets (light & dark)', async () => {
    const calendarUrl = `${project.path}?view=calendar`;
    const problems: string[] = [];

    // Desktop 1440px light & dark
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, calendarUrl, theme);
      await expect(page.getByTestId('calendar-month-grid')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `desktop-1440-${theme}`)));
      problems.push(...(await runAxeAudit(page, `desktop-1440-${theme}`, true)));
    }

    // Mobile 375px light & dark
    await page.setViewportSize({ width: 375, height: 812 });
    for (const theme of ['light', 'dark'] as const) {
      await applyThemeAndGoto(page, calendarUrl, theme);
      await expect(page.getByTestId('calendar-mobile-agenda')).toBeVisible();
      problems.push(...(await checkHorizontalOverflow(page, `mobile-375-${theme}`)));
      problems.push(...(await checkMobileTouchTargets(page, `mobile-375-${theme}`)));
      problems.push(...(await runAxeAudit(page, `mobile-375-${theme}`, false)));
    }

    expect(problems).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
