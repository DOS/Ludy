// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end tests for Wave 14A Slice 4 (#6753): per-connection opt-in two-way calendar write-back toggles for
// personal timeblocked to-dos (default false, title disclosure, cascade reset on opt-out), 360px mobile tap target
// (>= 44px) and overflow checks, light/dark themes, and WCAG 2.2 AA axe audit.
import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

async function auditConnectionsScreen(page: Page, path: string, theme: 'light' | 'dark'): Promise<string[]> {
  await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
  await page.goto(path);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
  await expect(page.getByTestId('calendar-write-back-todos')).toBeVisible();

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

test('opt-in 2-way to-do calendar write-back toggles, DB persistence, and mobile WCAG checks (#6753)', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  const email = newEmail('todo-wb');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Lịch ngoài 14A');

  // Seed an active CalDAV connection with write scope for the signed-in user.
  const connId = randomUUID();
  exec(
    `INSERT INTO ludy_kernel.calendar_connection (
       org_id, id, user_id, provider, external_account, display_name, scopes, status
     )
     SELECT t.org_id, :'connId'::uuid, tm.user_id, 'caldav', :'email', 'Apple iCloud Test', ARRAY['caldav', 'caldav.write'], 'active'
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.tenant_member tm ON tm.org_id = t.org_id
       JOIN ludy_kernel.user_account u ON u.id = tm.user_id
      WHERE t.slug = :'slug' AND lower(u.email) = lower(:'email')`,
    { connId, slug, email },
  );

  const settingsPath = `/o/${slug}/settings/sales#booking-settings`;
  await page.goto(settingsPath);

  const wbToggle = page.getByTestId('calendar-write-back-todos');
  const titleToggle = page.getByTestId('calendar-todo-write-back-titles');
  const disclosure = page.getByTestId('calendar-todo-write-back-disclosure');

  await expect(wbToggle).toBeVisible();
  await expect(wbToggle).not.toBeChecked();
  await expect(titleToggle).toBeDisabled();
  await expect(disclosure).toBeVisible();

  // Enable writeBackTodos -> title toggle unlocks; DB reflects write_back_todos = true, todo_write_back_titles = false.
  await wbToggle.click();
  await expect(wbToggle).toBeChecked();
  await expect(titleToggle).toBeEnabled();
  const afterWbOn = sql<{ write_back_todos: boolean; todo_write_back_titles: boolean }>(
    `SELECT write_back_todos, todo_write_back_titles FROM ludy_kernel.calendar_connection WHERE id = :'connId'::uuid`,
    { connId },
  );
  expect(afterWbOn[0]).toEqual({ write_back_todos: true, todo_write_back_titles: false });

  // Enable real-title opt-in -> DB reflects both true.
  await titleToggle.click();
  await expect(titleToggle).toBeChecked();
  const afterTitleOn = sql<{ write_back_todos: boolean; todo_write_back_titles: boolean }>(
    `SELECT write_back_todos, todo_write_back_titles FROM ludy_kernel.calendar_connection WHERE id = :'connId'::uuid`,
    { connId },
  );
  expect(afterTitleOn[0]).toEqual({ write_back_todos: true, todo_write_back_titles: true });

  // Disabling writeBackTodos resets both columns to false.
  await wbToggle.click();
  await expect(wbToggle).not.toBeChecked();
  await expect(titleToggle).not.toBeChecked();
  await expect(titleToggle).toBeDisabled();
  const afterWbOff = sql<{ write_back_todos: boolean; todo_write_back_titles: boolean }>(
    `SELECT write_back_todos, todo_write_back_titles FROM ludy_kernel.calendar_connection WHERE id = :'connId'::uuid`,
    { connId },
  );
  expect(afterWbOff[0]).toEqual({ write_back_todos: false, todo_write_back_titles: false });

  // 360px mobile viewport: >= 44px tap target labels, zero overflow, light/dark WCAG 2.2 AA.
  await page.setViewportSize({ width: 360, height: 780 });
  const problems: string[] = [];
  problems.push(...(await auditConnectionsScreen(page, settingsPath, 'light')));
  const wbLabelBox = await wbToggle.locator('xpath=ancestor::label[1]').boundingBox();
  expect(wbLabelBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  const titleLabelBox = await titleToggle.locator('xpath=ancestor::label[1]').boundingBox();
  expect(titleLabelBox?.height ?? 0).toBeGreaterThanOrEqual(44);

  problems.push(...(await auditConnectionsScreen(page, settingsPath, 'dark')));
  expect(problems).toEqual([]);
  expect(errors).toEqual([]);
});
