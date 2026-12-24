// SPDX-License-Identifier: AGPL-3.0-only
// Shared Playwright helpers for the 2-tab /social/channels screen (#6957):
// connecting a sandbox channel via the Connect Channel Dialog, opening a channel's Settings Sheet,
// and expanding org-wide publishing settings inside Tab 2.
import { expect, type Locator, type Page } from '@playwright/test';

// On /social/channels: connects one offline sandbox channel via the + Kết nối kênh Dialog.
export async function connectSandboxChannel(page: Page, name: string): Promise<void> {
  await page.getByTestId('add-channel-button').click();
  const dialog = page.getByTestId('connect-dialog');
  await expect(dialog).toBeVisible();
  const otherToggle = dialog.getByRole('button', { name: 'Nền tảng khác', exact: true });
  if ((await otherToggle.getAttribute('aria-expanded')) !== 'true') {
    await otherToggle.click();
  }
  await dialog.getByRole('button', { name: /Kênh thử/ }).click();
  await dialog.getByLabel('Tên kênh thử').fill(name);
  await dialog.getByRole('button', { name: 'Kết nối kênh thử' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(name).first()).toBeVisible();
}

// On /social/channels (Tab 1): opens the Settings slide-over Sheet for a connected channel.
export async function openChannelSettings(page: Page, channelName?: string): Promise<Locator> {
  const list = page.getByTestId('connected-channels-list');
  const scope = channelName ? list.locator('[data-slot="card"]').filter({ hasText: channelName }).first() : list;
  await scope.getByRole('button', { name: 'Cài đặt', exact: true }).first().click();
  const sheet = page.getByTestId('channel-settings-sheet');
  await expect(sheet).toBeVisible();
  return sheet;
}

// On /social/channels: switches to Tab 2 (Cài đặt đăng bài) and expands a disclosure row by title.
export async function openPublishingSetting(page: Page, title: string | RegExp): Promise<void> {
  await page.getByRole('tab', { name: 'Cài đặt đăng bài' }).click();
  const toggle = page.getByRole('button', { name: title }).first();
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }
}
