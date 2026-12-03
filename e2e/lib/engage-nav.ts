// SPDX-License-Identifier: AGPL-3.0-only
// The Engage menu steps shared by the specs (lean nav F5, #4795). The menu is one list: Hội thoại, Liên hệ (the people; Công ty is its second tab), Cơ hội, Bài đăng (its updates are the second tab), and
// Lịch hẹn, Quảng cáo and Báo cáo in the collapsed "Thêm" group (open them with `openMoreItem` of finance-nav.ts).
import type { Page } from '@playwright/test';
import { openMenu, openTab } from './finance-nav.ts';

// Liên hệ: the menu item, opening on the people.
export async function openContacts(page: Page): Promise<void> {
  await openMenu(page, 'Liên hệ');
}

// Công ty: the second tab of Liên hệ.
export async function openCompanies(page: Page): Promise<void> {
  await openMenu(page, 'Liên hệ');
  await openTab(page, 'Công ty');
}
