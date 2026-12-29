// SPDX-License-Identifier: AGPL-3.0-only
// Shared Playwright helper for switching Apps via the single-column 240px sidebar (#7972):
// on Overview/Notifications/Personal Data the direct App list is visible in the sidebar;
// inside any App or Settings, clicks `app-switcher-trigger` and selects from `app-switcher-popover`.
import { expect, type Page } from '@playwright/test';

// The rail shows the English product names in every language (#11989); specs may still ask for an app by its Vietnamese name.
const APP_DISPLAY_NAME: Record<string, string> = {
  'Tin nhắn': 'Chat',
  Messenger: 'Chat',
  'Cộng tác': 'Công việc',
  Teamwork: 'Công việc',
  'Tài chính': 'Finance',
  'Nhân sự': 'HRM',
  'Ludy AI': 'Ứng dụng & AI',
};

export async function openApp(page: Page, name: string): Promise<void> {
  const targetName = APP_DISPLAY_NAME[name] ?? name;
  const nav = page.getByRole('navigation', { name: 'Ứng dụng' });
  const link = nav.getByRole('link', { name: new RegExp('^' + targetName), exact: false });
  await link.click();
  // Wait for the route transition to complete so the sidebar is rendered before continuing
  await expect(link).toHaveAttribute('aria-current', 'page');
}
