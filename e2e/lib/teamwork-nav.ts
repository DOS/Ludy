// SPDX-License-Identifier: AGPL-3.0-only
// The Cộng tác menu steps shared by the specs (lean nav F4, #4794). The menu has one item for the tasks, "Việc", with the member's own to-dos (Của tôi, the My work screen) and the team's (Cả nhóm) as tabs.
import type { Page } from '@playwright/test';

// Việc: the menu item of the tasks screen.
export async function openTasks(page: Page): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: 'Việc', exact: true }).click();
}

// Của tôi: the second tab of Việc, the member's own to-dos.
export async function openMyWork(page: Page): Promise<void> {
  await openTasks(page);
  await page.getByRole('list', { name: 'Các thẻ của màn hình' }).getByRole('link', { name: 'Của tôi', exact: true }).click();
}
