// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA suite for Wave 29A (Refs #10090):
//   - Multi-day capacity bar, weekly summary strip, off-day badges, and working-hours slot shading in /my-work
//   - 1-click smart free-slot discovery (conflict-free auto-place) and Split Calendar Rail capacity bar
//   - AI-off graceful @Vy Weekly Focus Planner (deterministic plan badge, inline duration edit, atomic batch create)
//   - Atomic batch timeblock reschedule verification via API + UI reload + PostgreSQL persistence (title IS NULL)
//   - Desktop (1440px) & mobile (360x800) light/dark WCAG 2.2 AA + >=44px touch-target & zero-overflow audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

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

function isoWeekday(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return dow === 0 ? 7 : dow; // 1=Mon .. 7=Sun
}

function weekMonday(iso: string): string {
  return addIsoDays(iso, -(isoWeekday(iso) - 1));
}

function todayInVietnam(): string {
  const rows = sql<{ day: string }>(
    `SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS day`,
  );
  return rows[0]!.day;
}

// Pick a future non-holiday weekday (>= tomorrow) in a week starting at `monday`, advancing weeks if needed.
function resolveFutureWorkWeek(todayIso: string): {
  shifts: number;
  monday: string;
  sunday: string;
  targetWorkDay: string;
} {
  const tomorrow = addIsoDays(todayIso, 1);
  let shifts = 0;
  let monday = weekMonday(todayIso);

  while (shifts < 4) {
    for (let offset = 0; offset < 5; offset += 1) {
      const candidate = addIsoDays(monday, offset);
      if (candidate >= tomorrow && !isVietnamHolidayIso(candidate)) {
        return {
          shifts,
          monday,
          sunday: addIsoDays(monday, 6),
          targetWorkDay: candidate,
        };
      }
    }
    shifts += 1;
    monday = addIsoDays(monday, 7);
  }

  const fallbackMonday = addIsoDays(weekMonday(todayIso), 7);
  return {
    shifts: 1,
    monday: fallbackMonday,
    sunday: addIsoDays(fallbackMonday, 6),
    targetWorkDay: fallbackMonday,
  };
}

async function assertMinTouchHeight(locator: Locator, minPx = 44): Promise<void> {
  await expect(locator).toBeVisible();
  await expect
    .poll(async () => (await locator.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(minPx - 0.5);
}

async function auditMyWorkCalendar(
  page: Page,
  myWorkPath: string,
  theme: 'light' | 'dark',
  label: string,
  shifts: number,
  layout: 'timegrid' | 'agenda',
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(myWorkPath);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  await page.getByTestId('my-work-tab-calendar').click();
  await expect(page.getByTestId('my-work-calendar-view')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('calendar-mode-week').click();
  await expect(page.getByTestId('calendar-week-capacity-strip')).toBeVisible({ timeout: 15_000 });
  if (layout === 'agenda') {
    await page.getByTestId('calendar-layout-agenda').click();
    await expect(page.getByTestId('calendar-agenda-list')).toBeVisible({ timeout: 15_000 });
  }
  for (let i = 0; i < shifts; i += 1) {
    await page.getByTestId('calendar-next').click();
  }
  await waitForMotionSettled(page);

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label} ${theme}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${label} ${theme}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }

  const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
  for (const v of structure.violations) {
    problems.push(
      `${label} ${theme}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

test('Wave 29A E2E: multi-day capacity bar, free-slot discovery, atomic batch timeblock & AI-off @Vy weekly planner (#10090)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  const email = newEmail('w29a-timebox');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Wave 29A Timebox Studio');
  const myWorkPath = `/${slug}/my-work`;

  const today = todayInVietnam();
  const { shifts, sunday, targetWorkDay } = resolveFutureWorkWeek(today);

  // Seed a 09:00-11:00 external booking on targetWorkDay so capacity meters show busy hours and smart slot skips it.
  exec(
    `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by, created_at)
     SELECT t.org_id, u.id,
            ((:'day'::date + time '09:00') AT TIME ZONE 'Asia/Ho_Chi_Minh'),
            ((:'day'::date + time '11:00') AT TIME ZONE 'Asia/Ho_Chi_Minh'),
            'Asia/Ho_Chi_Minh', 'Họp định kỳ khách hàng W29A', 'booking', u.id, now()
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email, day: targetWorkDay },
  );

  await page.goto(myWorkPath);
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible({ timeout: 15_000 });

  const todoSmartTitle = 'Rà soát hợp đồng W29A';
  const todoBatchOneTitle = 'Tổng hợp báo cáo tuần W29A';
  const todoBatchTwoTitle = 'Kiểm tra ngân sách quý W29A';

  const quickAdd = page.getByRole('textbox', { name: 'Thêm việc, Enter để lưu' });
  for (const title of [todoSmartTitle, todoBatchOneTitle, todoBatchTwoTitle]) {
    await quickAdd.fill(title);
    await quickAdd.press('Enter');
    await expect(page.getByTestId('todo-row').filter({ hasText: title })).toBeVisible({ timeout: 10_000 });
  }

  const seededTodos = sql<{ id: string; title: string }>(
    `SELECT td.id, td.title
       FROM ludy_notes.todo td
       JOIN ludy_kernel.tenant t ON t.org_id = td.org_id
      WHERE t.slug = :'slug' AND td.deleted_at IS NULL`,
    { slug },
  );
  const todoSmartId = seededTodos.find((r) => r.title === todoSmartTitle)?.id;
  const todoBatchOneId = seededTodos.find((r) => r.title === todoBatchOneTitle)?.id;
  const todoBatchTwoId = seededTodos.find((r) => r.title === todoBatchTwoTitle)?.id;
  expect(todoSmartId).toBeTruthy();
  expect(todoBatchOneId).toBeTruthy();
  expect(todoBatchTwoId).toBeTruthy();

  await test.step('Step 1: Week mode multi-day capacity strip, per-day bars & working-hour shading', async () => {
    await page.getByTestId('my-work-tab-calendar').click();
    await expect(page.getByTestId('my-work-calendar-view')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('calendar-mode-week').click();
    await expect(page.getByTestId('calendar-week-capacity-strip')).toBeVisible({ timeout: 15_000 });

    for (let i = 0; i < shifts; i += 1) {
      await page.getByTestId('calendar-next').click();
    }

    await expect(page.getByTestId(`calendar-day-header-${targetWorkDay}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('calendar-week-busy')).toContainText('2g');
    await expect(page.getByTestId('calendar-week-free')).toBeVisible();

    const dayMeter = page.getByTestId(`calendar-capacity-meter-${targetWorkDay}`);
    await expect(dayMeter).toBeVisible();
    await expect(dayMeter).toHaveAttribute('data-capacity-status', 'free');
    await expect(page.getByTestId(`calendar-capacity-ratio-${targetWorkDay}`)).toContainText('2g / 9g');
    await expect(page.getByTestId(`calendar-capacity-bar-${targetWorkDay}`)).toHaveAttribute('role', 'progressbar');

    // Sunday renders off-day badge instead of working capacity bar.
    await expect(page.getByTestId(`calendar-capacity-off-${sunday}`)).toBeVisible();

    // Working-hours slot shading: 07:00 is off-hours, 08:00 is within Mon-Fri 08:00-17:00 working hours.
    await expect(page.getByTestId(`timebox-slot-${targetWorkDay}-07:00`)).toHaveAttribute('data-working-hour', 'false');
    await expect(page.getByTestId(`timebox-slot-${targetWorkDay}-08:00`)).toHaveAttribute('data-working-hour', 'true');
  });

  await test.step('Step 2: 1-click smart free-slot discovery places todo without conflict', async () => {
    const smartBtn = page.getByTestId(`calendar-smart-schedule-todo-${todoSmartId}`);
    await expect(smartBtn).toBeVisible();
    await smartBtn.click();

    await expect(page.getByTestId(`calendar-unscheduled-${todoSmartId}`)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId('calendar-item-todo').filter({ hasText: todoSmartTitle })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId(`calendar-conflict-badge-${todoSmartId}`)).toHaveCount(0);

    await expect
      .poll(() => {
        const rows = sql<{
          due_on: string | null;
          due_at: string | null;
          duration_minutes: number | null;
          calendar_event_id: string | null;
          event_kind: string | null;
          event_title: string | null;
        }>(
          `SELECT to_char(td.due_on, 'YYYY-MM-DD') AS due_on,
                  td.due_at::text AS due_at,
                  td.duration_minutes,
                  td.calendar_event_id,
                  ce.kind AS event_kind,
                  ce.title AS event_title
             FROM ludy_notes.todo td
             LEFT JOIN ludy_kernel.calendar_event ce ON ce.id = td.calendar_event_id
            WHERE td.id = :'id'::uuid`,
          { id: todoSmartId! },
        );
        const r = rows[0];
        return Boolean(
          r && r.due_on && r.due_at && r.calendar_event_id && r.event_kind === 'todo' && r.event_title === null,
        );
      })
      .toBe(true);
  });

  await test.step('Step 3: Split Calendar Rail daily capacity bar renders on Open tab', async () => {
    await page.getByTestId('my-work-tab-open').click();
    await page.getByTestId('my-work-display-trigger').click();
    await expect(page.getByTestId('my-work-display-popover')).toBeVisible();
    await page.getByTestId('my-work-display-split-calendar').click();
    await page.keyboard.press('Escape');

    const rail = page.getByTestId('my-work-split-calendar-rail');
    await expect(rail).toBeVisible({ timeout: 15_000 });
    await expect(rail.getByTestId('split-rail-capacity')).toBeVisible({ timeout: 15_000 });

    // Advance split rail across weekends or multi-day VN holidays until an active working day renders.
    for (let step = 0; step < 10; step += 1) {
      await expect(rail.getByTestId('split-rail-capacity')).toBeVisible({ timeout: 10_000 });
      if ((await rail.getByTestId('split-rail-capacity-bar').count()) > 0) break;
      await rail.getByTestId('split-rail-next').click();
      await page.waitForLoadState('networkidle');
    }
    await expect(rail.getByTestId('split-rail-capacity-bar')).toBeVisible({ timeout: 10_000 });

    // Turn split calendar rail back off so subsequent audits stay deterministic.
    await page.getByTestId('my-work-display-trigger').click();
    await page.getByTestId('my-work-display-split-calendar').click();
    await page.keyboard.press('Escape');
  });

  await test.step('Step 4: AI-off @Vy Weekly Focus Planner deterministic fallback + atomic batch create', async () => {
    await page.getByTestId('my-work-tab-calendar').click();
    await page.getByTestId('calendar-mode-week').click();
    await expect(page.getByTestId('calendar-week-vy-planner')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('calendar-week-vy-planner').click();

    const planner = page.getByTestId('my-work-vy-planner');
    await expect(planner).toBeVisible({ timeout: 15_000 });
    await planner.getByTestId('my-work-vy-mode-weekly').click();
    await expect(planner.getByTestId('my-work-weekly-planner')).toBeVisible({ timeout: 15_000 });

    // AI is off in standard CI shards: deterministic attribution badge renders cleanly with zero errors.
    await expect(planner.getByTestId('my-work-vy-ai-off-badge')).toBeVisible({ timeout: 15_000 });
    await expect(planner.getByTestId('my-work-vy-ai-off-badge')).toContainText('AI tắt');
    await expect(planner.getByTestId('my-work-weekly-error')).toHaveCount(0);
    await expect(planner.getByTestId('my-work-weekly-summary')).toBeVisible();

    const blockOne = planner.getByTestId(`my-work-weekly-block-todo:${todoBatchOneId}`);
    const blockTwo = planner.getByTestId(`my-work-weekly-block-todo:${todoBatchTwoId}`);
    await expect(blockOne).toBeVisible({ timeout: 15_000 });
    await expect(blockTwo).toBeVisible({ timeout: 15_000 });
    await expect(planner.locator('[data-testid^="my-work-weekly-day-capacity-"]').first()).toBeVisible();

    // Adjust duration inline before atomic batch apply.
    await planner.getByTestId(`my-work-weekly-block-duration-todo:${todoBatchOneId}`).selectOption('60');

    // Verify Axe WCAG 2.2 AA while the Weekly Focus Planner sheet is open.
    await waitForMotionSettled(page);
    const sheetWcag = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
    expect(sheetWcag.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    // Click 1-click atomic batch apply.
    await planner.getByTestId('my-work-weekly-apply-batch').click();
    await expect(planner.getByTestId(`my-work-weekly-block-applied-todo:${todoBatchOneId}`)).toBeVisible({
      timeout: 15_000,
    });
    await expect(planner.getByTestId(`my-work-weekly-block-applied-todo:${todoBatchTwoId}`)).toBeVisible({
      timeout: 15_000,
    });

    await planner.getByTestId('my-work-vy-close-btn').click();
    await expect(planner).toBeHidden({ timeout: 10_000 });

    // Confirm both batch-applied todos persisted in DB with ADR-0037 title IS NULL privacy on calendar_event.
    const batchRows = sql<{
      id: string;
      duration_minutes: number | null;
      calendar_event_id: string | null;
      event_title: string | null;
    }>(
      `SELECT td.id, td.duration_minutes, td.calendar_event_id, ce.title AS event_title
         FROM ludy_notes.todo td
         JOIN ludy_kernel.calendar_event ce ON ce.id = td.calendar_event_id
        WHERE td.id IN (:'id1'::uuid, :'id2'::uuid)`,
      { id1: todoBatchOneId!, id2: todoBatchTwoId! },
    );
    expect(batchRows).toHaveLength(2);
    expect(batchRows.find((r) => r.id === todoBatchOneId)?.duration_minutes).toBe(60);
    for (const row of batchRows) {
      expect(row.calendar_event_id).toBeTruthy();
      expect(row.event_title).toBeNull();
    }
  });

  await test.step('Step 5: Atomic batch timeblock reschedule & weekCapacity free-slot discovery API + UI reload', async () => {
    const session = await storedSession(page);
    expect(session?.access_token).toBeTruthy();

    // Atomically reschedule both batch todos onto targetWorkDay (13:30-14:30 and 15:00-15:45), skipping 09:00-11:00 busy slot.
    const batchResult = await page.evaluate(
      async ({ accessToken, orgSlug, id1, id2, day }) => {
        const res = await fetch('/api/rpc/notes/todos/timeblockBatch', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
            'x-ludy-org': orgSlug,
          },
          body: JSON.stringify({
            json: {
              items: [
                { todoId: id1, dueOn: day, dueTime: '13:30', durationMinutes: 60, timeZone: 'Asia/Ho_Chi_Minh' },
                { todoId: id2, dueOn: day, dueTime: '15:00', durationMinutes: 45, timeZone: 'Asia/Ho_Chi_Minh' },
              ],
            },
          }),
        });
        return { status: res.status, body: await res.json() };
      },
      {
        accessToken: session!.access_token,
        orgSlug: slug,
        id1: todoBatchOneId!,
        id2: todoBatchTwoId!,
        day: targetWorkDay,
      },
    );
    expect(batchResult.status).toBe(200);
    expect(batchResult.body.json.applied).toHaveLength(2);
    expect(batchResult.body.json.skipped).toEqual([]);

    // Query weekCapacity to verify free-slot discovery reflects both external busy (120m) and rescheduled blocks.
    const capResult = await page.evaluate(
      async ({ accessToken, orgSlug, day }) => {
        const res = await fetch('/api/rpc/notes/todos/weekCapacity', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
            'x-ludy-org': orgSlug,
          },
          body: JSON.stringify({
            json: { fromDay: day, days: 1, timeZone: 'Asia/Ho_Chi_Minh', skipVietnamHolidays: true },
          }),
        });
        return { status: res.status, body: await res.json() };
      },
      { accessToken: session!.access_token, orgSlug: slug, day: targetWorkDay },
    );
    expect(capResult.status).toBe(200);
    const targetCap = capResult.body.json.days[0];
    expect(targetCap.day).toBe(targetWorkDay);
    expect(targetCap.externalBusyMinutes).toBe(120);
    expect(targetCap.plannedTodoMinutes).toBeGreaterThanOrEqual(105);
    expect(Array.isArray(targetCap.freeWindows)).toBe(true);
    expect(targetCap.freeWindows.length).toBeGreaterThan(0);

    // Reload Calendar Week view and confirm rescheduled items appear on targetWorkDay without conflicts.
    await page.reload();
    await page.waitForLoadState('networkidle');
    await page.getByTestId('my-work-tab-calendar').click();
    await page.getByTestId('calendar-mode-week').click();
    for (let i = 0; i < shifts; i += 1) {
      await page.getByTestId('calendar-next').click();
    }
    await expect(page.getByTestId('calendar-item-todo').filter({ hasText: todoBatchOneTitle })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('calendar-item-todo').filter({ hasText: todoBatchTwoTitle })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId(`calendar-conflict-badge-${todoBatchOneId}`)).toHaveCount(0);
    await expect(page.getByTestId(`calendar-conflict-badge-${todoBatchTwoId}`)).toHaveCount(0);
  });

  await test.step('Step 6: Desktop (1440px) & mobile (360x800) light/dark WCAG 2.2 AA & >=44px touch targets', async () => {
    const problems: string[] = [];
    await page.setViewportSize({ width: 1440, height: 900 });
    problems.push(...(await auditMyWorkCalendar(page, myWorkPath, 'light', 'desktop-my-work-29a', shifts, 'timegrid')));
    problems.push(...(await auditMyWorkCalendar(page, myWorkPath, 'dark', 'desktop-my-work-29a', shifts, 'timegrid')));

    await page.setViewportSize({ width: 360, height: 800 });
    problems.push(...(await auditMyWorkCalendar(page, myWorkPath, 'light', 'mobile-360-my-work-29a', shifts, 'agenda')));
    await assertMinTouchHeight(page.getByTestId('my-work-tab-calendar'));
    await assertMinTouchHeight(page.getByTestId('calendar-mode-week'));
    await assertMinTouchHeight(page.getByTestId('calendar-layout-timegrid'));
    await assertMinTouchHeight(page.getByTestId('calendar-layout-agenda'));
    await assertMinTouchHeight(page.getByTestId('calendar-week-vy-planner'));
    problems.push(...(await auditMyWorkCalendar(page, myWorkPath, 'dark', 'mobile-360-my-work-29a', shifts, 'agenda')));

    expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  });

  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
});
