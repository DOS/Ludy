// SPDX-License-Identifier: AGPL-3.0-only
// The Ludy AI menu steps shared by the specs (lean nav F8, #4798). The menu has one item, "Đội ngũ AI"; the monthly budget, "Ngân sách AI", is its second tab (owners and admins only).
import type { Page } from '@playwright/test';
import { openMenu, openTab } from './finance-nav.ts';

// Ngân sách AI: the second tab of Đội ngũ AI.
export async function openAiBudget(page: Page): Promise<void> {
  await openMenu(page, 'Đội ngũ AI');
  await openTab(page, 'Ngân sách AI');
}
