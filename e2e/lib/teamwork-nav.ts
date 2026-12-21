// SPDX-License-Identifier: AGPL-3.0-only
// The Cộng tác menu steps shared by the specs (lean nav F4, #4794; Wave 5 #7972).
// Việc exposes Việc của nhóm (/tasks) and Việc của tôi (/my-work) inside its 2-level left sidebar submenu.
import { expect, type Page } from '@playwright/test';

// Việc: the menu item of the tasks screen.
export async function openTasks(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Việc', exact: true }).click();
}

// Việc của tôi: submenu item under Việc in the left sidebar.
export async function openMyWork(page: Page): Promise<void> {
  await openTasks(page);
  const myWorkLink = page.getByRole('navigation', { name: 'Menu chính' }).getByTestId('sidebar-tasks-my-work');
  await expect(myWorkLink).toBeVisible();
  await myWorkLink.click();
}
