// SPDX-License-Identifier: AGPL-3.0-only
// Settings has ten sub-pages split into Personal and Organization (Lark/DingTalk redesign, #14097): a spec that opens a card clicks the Settings item in the sidebar.
import { expect, type Page } from '@playwright/test';

export const SETTINGS_TAB = {
  general: 'Chung & Giao diện',
  notifications: 'Thông báo',
  security: 'Bảo mật & Thiết bị',
  about: 'Phím tắt & Giới thiệu',
  org: 'Tổ chức',
  members: 'Thành viên & quyền',
  sales: 'Bán hàng',
  accounting: 'Kế toán & thuế',
  connections: 'Kết nối',
  data: 'Dữ liệu & quyền riêng tư',
} as const;

// Clicks a Settings sub-page link in the left sidebar (on desktop after opening Settings, or inside an open mobile drawer).
export async function openSettingsTab(page: Page, tab: keyof typeof SETTINGS_TAB): Promise<void> {
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('region', { name: 'Cài đặt', exact: true }).getByRole('link', { name: SETTINGS_TAB[tab], exact: true }).click();
}

// A collapsible section of a merged page: Bán hàng holds `sales`, `quotes` and `bookings`; Bảo mật & Thiết bị holds `devices`. Opens the section when it is closed (an address that names one of its cards opens it).
export async function openSettingsSection(page: Page, id: 'sales' | 'quotes' | 'bookings' | 'devices'): Promise<void> {
  const section = page.getByTestId(`settings-section-${id}`);
  if ((await section.getAttribute('data-open')) === null) await section.getByRole('button').first().click();
  await expect(section).toHaveAttribute('data-open', '');
}
