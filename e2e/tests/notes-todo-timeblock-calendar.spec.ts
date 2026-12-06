// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end tests for Wave 14A Slice 2 (#6751): personal to-do timeblocking (15/30/60/120m presets + untimeblock),
// My Work "Lich" (Calendar) Day/Week view, opaque calendar_event title: null verification in Postgres,
// 360px mobile tap target (>= 44px) and overflow checks, light/dark themes, and WCAG 2.2 AA axe audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

async function auditCalendarScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);

  const tab = page.getByTestId('my-work-tab-calendar');
  await tab.click();
  await expect(page.getByTestId('my-work-calendar-view')).toBeVisible();

  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: document.documentElement.clientWidth,
  }));
  if (widths.page > widths.view) {
    problems.push(`${theme} ${path}: horizontal overflow (${widths.page}px > ${widths.view}px)`);
  }

  const wcag = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  for (const v of wcag.violations.filter((item) => item.impact === 'serious' || item.impact === 'critical')) {
    problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
  }
  return problems;
}

test('to-do timeblocking, My Work Calendar Day/Week view, and mobile WCAG checks (#6751)', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  const email = newEmail('todo-cal');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Lịch việc 14A');
  const myWorkPath = `/o/${slug}/my-work`;

  await page.goto(myWorkPath);
  await expect(page.getByRole('heading', { name: 'Việc của tôi', level: 1 })).toBeVisible();

  // 1. Add two to-dos without AI.
  const quickAdd = page.getByRole('textbox', { name: 'Thêm việc, Enter để lưu' });
  await quickAdd.fill('Lập báo cáo dòng tiền');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('todo-row').filter({ hasText: 'Lập báo cáo dòng tiền' })).toBeVisible();

  await quickAdd.fill('Gửi đối soát khách B');
  await quickAdd.press('Enter');
  await expect(page.getByTestId('todo-row').filter({ hasText: 'Gửi đối soát khách B' })).toBeVisible();

  // 2. Timeblock the first to-do with 60m preset from My Work row dialog.
  const firstRow = page.getByTestId('todo-row').filter({ hasText: 'Lập báo cáo dòng tiền' });
  await firstRow.getByTestId('todo-timeblock-trigger').click();
  await expect(page.getByTestId('timeblock-dialog')).toBeVisible();
  await page.getByTestId('timeblock-preset-60').click();
  await page.getByTestId('timeblock-save-btn').click();
  await expect(firstRow.getByTestId('todo-timeblock-badge')).toBeVisible();

  // Verify ADR-0037 privacy in Postgres: calendar_event has kind = 'todo' and title IS NULL.
  const dbRows = sql<{ id: string; kind: string; title: string | null; status: string }>(
    `SELECT e.id, e.kind, e.title, e.status
       FROM ludy_kernel.calendar_event e
       JOIN ludy_notes.todo td ON td.calendar_event_id = e.id AND td.org_id = e.org_id
       JOIN ludy_kernel.tenant t ON t.org_id = td.org_id
      WHERE t.slug = :'slug' AND td.title = :'title'`,
    { slug, title: 'Lập báo cáo dòng tiền' },
  );
  expect(dbRows).toHaveLength(1);
  expect(dbRows[0]?.kind).toBe('todo');
  expect(dbRows[0]?.title).toBeNull();
  expect(dbRows[0]?.status).toBe('active');

  // 3. Switch to Calendar ("Lịch") tab: Day & Week views show the scheduled to-do and unscheduled queue.
  await page.getByTestId('my-work-tab-calendar').click();
  await expect(page.getByTestId('my-work-calendar-view')).toBeVisible();
  await expect(page.getByTestId('calendar-item-todo').filter({ hasText: 'Lập báo cáo dòng tiền' })).toBeVisible();
  await expect(page.getByTestId('calendar-unscheduled-queue').getByText('Gửi đối soát khách B')).toBeVisible();

  await page.getByTestId('calendar-mode-week').click();
  const todoRowIds = sql<{ id: string }>(
    `SELECT td.id FROM ludy_notes.todo td
       JOIN ludy_kernel.tenant t ON t.org_id = td.org_id
      WHERE t.slug = :'slug' AND td.title = :'title'`,
    { slug, title: 'Gửi đối soát khách B' },
  );
  const secondId = todoRowIds[0]?.id;
  expect(secondId).toBeTruthy();

  // 1-click 30m preset in unscheduled queue places the second to-do onto the calendar.
  await page.getByTestId(`calendar-quick-preset-${secondId}-30`).click();
  await expect(page.getByTestId('calendar-item-todo').filter({ hasText: 'Gửi đối soát khách B' })).toBeVisible();

  // Untimeblock from the calendar card returns it cleanly to unscheduled and cancels the event.
  await page.getByTestId(`calendar-untimeblock-${secondId}`).click();
  await expect(page.getByTestId('calendar-unscheduled-queue').getByText('Gửi đối soát khách B')).toBeVisible();
  const secondCancelled = sql<{ calendar_event_id: string | null; duration_minutes: number | null }>(
    `SELECT calendar_event_id, duration_minutes FROM ludy_notes.todo WHERE id = :'id'`,
    { id: secondId! },
  );
  expect(secondCancelled[0]).toEqual({ calendar_event_id: null, duration_minutes: null });

  // 4. 360px mobile viewport: verify tap targets >= 44px, zero horizontal overflow, light/dark WCAG 2.2 AA.
  await page.setViewportSize({ width: 360, height: 780 });
  const problems: string[] = [];
  problems.push(...(await auditCalendarScreen(page, myWorkPath, 'light')));
  const tabBox = await page.getByTestId('my-work-tab-calendar').boundingBox();
  expect(tabBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  const weekBtnBox = await page.getByTestId('calendar-mode-week').boundingBox();
  expect(weekBtnBox?.height ?? 0).toBeGreaterThanOrEqual(44);

  problems.push(...(await auditCalendarScreen(page, myWorkPath, 'dark')));
  expect(problems).toEqual([]);
  expect(errors).toEqual([]);
});
