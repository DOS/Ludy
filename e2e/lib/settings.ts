// SPDX-License-Identifier: AGPL-3.0-only
// Settings has eight sub-pages, each with its own address (ST-1, #3589; moved into the left sidebar in #4499; merged from eleven in lean nav F9, #4799): a spec that opens a card clicks the Settings item in the sidebar.
import { expect, type Page } from '@playwright/test';

export const SETTINGS_TAB = {
  security: 'Tài khoản của tôi',
  org: 'Tổ chức',
  members: 'Thành viên và quyền',
  apps: 'Ứng dụng',
  sales: 'Bán hàng',
  accounting: 'Kế toán và thuế',
  connections: 'Kết nối',
  data: 'Dữ liệu và xóa tổ chức',
} as const;

// Clicks a Settings sub-page link in the left sidebar (on desktop after opening Settings, or inside an open mobile drawer).
export async function openSettingsTab(page: Page, tab: keyof typeof SETTINGS_TAB): Promise<void> {
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('region', { name: 'Cài đặt', exact: true }).getByRole('link', { name: SETTINGS_TAB[tab], exact: true }).click();
}

// A collapsible section of a merged page (lean nav F9, #4799): Bán hàng holds `sales`, `quotes` and `bookings`; Tài khoản của tôi holds `security` and `notifications`. Opens the section when it is closed (the first one of a page
// starts open, and an address that names one of its cards opens it).
export async function openSettingsSection(page: Page, id: 'sales' | 'quotes' | 'bookings' | 'security' | 'notifications'): Promise<void> {
  const section = page.getByTestId(`settings-section-${id}`);
  if ((await section.getAttribute('data-open')) === null) await section.getByRole('button').first().click();
  await expect(section).toHaveAttribute('data-open', '');
}
