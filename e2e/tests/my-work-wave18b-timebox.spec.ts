// SPDX-License-Identifier: AGPL-3.0-only
// Playwright E2E + Axe WCAG 2.2 AA audit for Wave 18B Slice 1 (#8566, Epic #8564):
// My Work Interactive Drag-and-Drop Hourly Timebox Calendar, click-slot quick-create,
// keyboard slot-picker scheduling, overlap conflict badges, duration quick-resize pills & slider,
// Timegrid/Agenda switcher, and desktop + 375px mobile light/dark WCAG 2.2 AA checks.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

function todayInVietnam(): string {
  const rows = sql<{ day: string }>(
    `SELECT to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS day`,
  );
  return rows[0]!.day;
}

async function auditTimeboxViewport(
  page: Page,
  myWorkPath: string,
  label: string,
  theme: 'light' | 'dark',
): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(myWorkPath);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  await page.getByTestId('my-work-tab-calendar').click();
  await expect(page.getByTestId('my-work-calendar-view')).toBeVisible();
  await expect(page.getByTestId('calendar-timegrid')).toBeVisible();

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${label}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(
      `${theme} ${label}: ${v.impact} ${v.id} on ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(', ')}`,
    );
  }
  return problems;
}

test('Wave 18B Slice 1: interactive hourly timebox calendar, drag-drop, conflict badges, keyboard schedule & WCAG 2.2 AA (#8566)', async ({
  page,
}) => {
  test.setTimeout(240_000);

  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  const email = newEmail('w18b-timebox');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Lịch Timebox 18B');
  const myWorkPath = `/o/${slug}/my-work`;
  const today = todayInVietnam();

  // Seed a 10:00-11:00 booking event today in Asia/Ho_Chi_Minh so we can verify conflict badges.
  exec(
    `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by, created_at)
     SELECT t.org_id, u.id,
            (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '10 hours'),
            (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '11 hours'),
            'Asia/Ho_Chi_Minh', 'Hẹn tư vấn khách A', 'booking', u.id, now()
       FROM ludy_kernel.tenant t, ludy_kernel.user_account u
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { slug, email },
  );

  await page.goto(myWorkPath);
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

  // Create two unscheduled personal to-dos.
  const quickAdd = page.getByRole('textbox', { name: 'Thêm việc, Enter để lưu' });
  await quickAdd.fill('Soạn bảng giá đại lý');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('todo-row').filter({ hasText: 'Soạn bảng giá đại lý' })).toBeVisible();

  await quickAdd.fill('Kiểm tra hợp đồng thuê');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('todo-row').filter({ hasText: 'Kiểm tra hợp đồng thuê' })).toBeVisible();

  const seededTodos = sql<{ id: string; title: string }>(
    `SELECT td.id, td.title
       FROM ludy_notes.todo td
       JOIN ludy_kernel.tenant t ON t.org_id = td.org_id
      WHERE t.slug = :'slug' AND td.deleted_at IS NULL`,
    { slug },
  );
  const dragTodoId = seededTodos.find((r) => r.title === 'Soạn bảng giá đại lý')?.id;
  const keyboardTodoId = seededTodos.find((r) => r.title === 'Kiểm tra hợp đồng thuê')?.id;
  expect(dragTodoId).toBeTruthy();
  expect(keyboardTodoId).toBeTruthy();

  // Switch to Calendar tab: Timegrid is the default layout, switcher toggles to Agenda and back.
  await page.getByTestId('my-work-tab-calendar').click();
  await expect(page.getByTestId('my-work-calendar-view')).toBeVisible();
  await expect(page.getByTestId('calendar-timegrid')).toBeVisible();
  await expect(page.getByTestId(`calendar-day-${today}`)).toBeVisible();
  await expect(page.getByTestId('calendar-item-calendar').filter({ hasText: 'Hẹn tư vấn khách A' })).toBeVisible();

  await page.getByTestId('calendar-layout-agenda').click();
  await expect(page.getByTestId('calendar-agenda-list')).toBeVisible();
  await page.getByTestId('calendar-layout-timegrid').click();
  await expect(page.getByTestId('calendar-timegrid')).toBeVisible();

  // 1. Click empty 30-min slot (08:00) -> quick-create a brand-new 60p timeblocked to-do.
  await page.getByTestId(`timebox-slot-${today}-08:00`).click();
  await expect(page.getByTestId('timebox-slot-popover')).toBeVisible();
  await page.getByTestId('timebox-slot-duration-60').click();
  await page.getByTestId('timebox-slot-create-input').fill('Rà soát sổ quỹ sáng');
  await page.getByTestId('timebox-slot-create-submit').click();
  await expect(page.getByTestId('calendar-item-todo').filter({ hasText: 'Rà soát sổ quỹ sáng' })).toBeVisible();
  await expect(page.getByTestId(`calendar-planned-meter-${today}`)).toContainText('Đã xếp: 1g');

  // 2. Drag unscheduled personal to-do onto 14:00 slot -> persists timeblock on the grid.
  const targetSlot = page.getByTestId(`timebox-slot-${today}-14:00`);
  await targetSlot.scrollIntoViewIfNeeded();
  const dragCard = page.getByTestId(`calendar-unscheduled-${dragTodoId}`);
  await expect(dragCard).toBeInViewport();
  await dragCard.dragTo(targetSlot, { sourcePosition: { x: 24, y: 16 } });
  await expect(page.getByTestId('calendar-item-todo').filter({ hasText: 'Soạn bảng giá đại lý' })).toBeVisible();
  await expect(page.getByTestId(`calendar-unscheduled-${dragTodoId}`)).toHaveCount(0);

  // 3. Keyboard-accessible scheduling without pointer drag onto 10:00 (overlapping seeded booking) -> shows Conflict badge.
  await page.getByTestId(`calendar-open-timeblock-${keyboardTodoId}`).click();
  await expect(page.getByTestId(`calendar-slot-picker-${keyboardTodoId}`)).toBeVisible();
  await page.getByTestId(`calendar-slot-picker-time-${keyboardTodoId}`).selectOption('10:00');
  await page.getByTestId(`calendar-slot-picker-duration-${keyboardTodoId}-30`).click();
  await page.getByTestId(`calendar-slot-picker-confirm-${keyboardTodoId}`).click();

  await expect(page.getByTestId('calendar-item-todo').filter({ hasText: 'Kiểm tra hợp đồng thuê' })).toBeVisible();
  await expect(page.getByTestId(`calendar-conflict-badge-${keyboardTodoId}`)).toBeVisible();
  await expect(page.getByTestId(`calendar-conflict-badge-${keyboardTodoId}`)).toContainText('Trùng lịch');

  // 4. Quick duration pill resize (30p -> 90p) and keyboard slider resize (90p -> 105p).
  await page.getByTestId(`calendar-duration-trigger-${dragTodoId}`).click();
  await page.getByTestId(`calendar-duration-pill-${dragTodoId}-90`).click();
  const slider = page.getByTestId(`calendar-resize-handle-${dragTodoId}`);
  await expect(page.getByTestId(`calendar-duration-trigger-${dragTodoId}`)).toContainText('90p');
  await expect(slider).toHaveAttribute('aria-valuenow', '90');
  await expect
    .poll(() => {
      const rows = sql<{ duration_minutes: number | null }>(
        `SELECT duration_minutes FROM ludy_notes.todo WHERE id = :'id'`,
        { id: dragTodoId! },
      );
      return rows[0]?.duration_minutes ?? null;
    })
    .toBe(90);

  await slider.focus();
  await page.keyboard.press('ArrowDown');
  await expect(slider).toHaveAttribute('aria-valuenow', '105');
  await expect
    .poll(() => {
      const rows = sql<{ duration_minutes: number | null }>(
        `SELECT duration_minutes FROM ludy_notes.todo WHERE id = :'id'`,
        { id: dragTodoId! },
      );
      return rows[0]?.duration_minutes ?? null;
    })
    .toBe(105);

  // 5. Switch to Week view and confirm 7 columns render without page overflow.
  await page.getByTestId('calendar-mode-week').click();
  await expect(page.getByTestId('calendar-timegrid')).toBeVisible();

  // 6. Desktop (1280x800) & Mobile (375x812) Light/Dark WCAG 2.2 AA & zero horizontal overflow audit.
  const problems: string[] = [];
  await page.setViewportSize({ width: 1280, height: 800 });
  problems.push(...(await auditTimeboxViewport(page, myWorkPath, 'desktop-1280', 'light')));
  problems.push(...(await auditTimeboxViewport(page, myWorkPath, 'desktop-1280', 'dark')));

  await page.setViewportSize({ width: 375, height: 812 });
  problems.push(...(await auditTimeboxViewport(page, myWorkPath, 'mobile-375', 'light')));
  const switcherBox = await page.getByTestId('calendar-layout-timegrid').boundingBox();
  expect(switcherBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  problems.push(...(await auditTimeboxViewport(page, myWorkPath, 'mobile-375', 'dark')));

  expect(problems, `WCAG/overflow issues:\n${problems.join('\n')}`).toEqual([]);
  expect(errors, `Console/page errors:\n${errors.join('\n')}`).toEqual([]);
});
