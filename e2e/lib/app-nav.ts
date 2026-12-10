// SPDX-License-Identifier: AGPL-3.0-only
// Shared Playwright helper for switching Apps via the single-column 240px sidebar (#7972):
// on Overview/Notifications/Personal Data the direct App list is visible in the sidebar;
// inside any App or Settings, clicks `app-switcher-trigger` and selects from `app-switcher-popover`.
import { expect, type Page } from '@playwright/test';

const APP_DISPLAY_NAME: Record<string, string> = {
  eSign: 'Ludy eSign',
};

export async function openApp(page: Page, name: string): Promise<void> {
  const targetName = APP_DISPLAY_NAME[name] ?? name;
  const nav = page.getByRole('navigation');
  const directList = nav.getByRole('list', { name: 'Ứng dụng' });
  if ((await directList.count()) > 0 && (await directList.isVisible())) {
    await directList.getByRole('link', { name: targetName, exact: true }).click();
    return;
  }
  await nav.getByTestId('app-switcher-trigger').click();
  const popover = page.getByTestId('app-switcher-popover');
  await expect(popover).toBeVisible();
  await popover.getByRole('link', { name: targetName, exact: true }).click();
}
