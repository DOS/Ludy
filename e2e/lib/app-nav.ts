// SPDX-License-Identifier: AGPL-3.0-only
// Shared Playwright helper for switching Apps via AppRail (Model B1, #13691):
// daily Collaboration apps (plus auto-pinned Finance for owners/admins/solo) open directly from the rail;
// unpinned Business Domain Suites open via the Apps & AI Hub (/$slug/apps) and show transiently on the rail.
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

const APP_ID_BY_DISPLAY_NAME: Record<string, string> = {
  Chat: 'messenger',
  Mail: 'mail',
  'Lịch': 'calendar',
  Calendar: 'calendar',
  'Cuộc họp': 'meetings',
  Meetings: 'meetings',
  'Công việc': 'work',
  Work: 'work',
  'Ghi chú': 'notes',
  Notes: 'notes',
  Finance: 'finance',
  CRM: 'crm',
  Marketing: 'marketing',
  HRM: 'hr',
  eSign: 'sign',
  Analytics: 'analytics',
  'Phân tích': 'analytics',
};

export async function openApp(page: Page, name: string): Promise<void> {
  const targetName = APP_DISPLAY_NAME[name] ?? name;
  const nav = page.getByRole('navigation', { name: 'Ứng dụng' });
  await expect(nav.getByTestId('rail-app-link-ai')).toBeVisible();
  const link = nav.getByRole('link', { name: new RegExp('^' + targetName), exact: false });
  const appId = APP_ID_BY_DISPLAY_NAME[targetName];
  if ((await link.count()) > 0 && (await link.first().isVisible())) {
    let clicked = false;
    try {
      await link.first().click({ timeout: appId ? 2_000 : 10_000 });
      clicked = true;
    } catch (err) {
      // Model B1 preset hydration may hide an unpinned suite right between visibility check and click;
      // fall through to the Apps & AI Hub path if the link is no longer visible.
      if (!appId || ((await link.count()) > 0 && (await link.first().isVisible()))) {
        throw err;
      }
    }
    if (clicked) {
      // Wait for the route transition to complete so the sidebar is rendered before continuing.
      await expect(link.first()).toHaveAttribute('aria-current', 'page');
      return;
    }
  }

  // Unpinned Business Domain Suite (Model B1 default): open via the Apps & AI Hub.
  if (!appId) {
    await link.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    return;
  }
  await nav.getByTestId('rail-app-link-ai').click();
  await expect(page).toHaveURL(/\/apps$/);
  const hubOpen = page.getByTestId(`apps-hub-open-${appId}`);
  await expect(hubOpen).toBeVisible();
  await hubOpen.click();
  const activeLink = nav.getByRole('link', { name: new RegExp('^' + targetName), exact: false });
  await expect(activeLink.first()).toHaveAttribute('aria-current', 'page');
}
