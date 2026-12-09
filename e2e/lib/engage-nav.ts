// SPDX-License-Identifier: AGPL-3.0-only
// The Engage menu steps shared by the specs (Audit Wave 1C, #7772). The menu is grouped into four sections:
// Hộp thư (Hội thoại), CRM (Liên hệ, Cơ hội, Lịch hẹn), Marketing (Bài đăng, Quảng cáo, Email), and Báo cáo.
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
