// SPDX-License-Identifier: AGPL-3.0-only
// Shared Playwright helpers for connecting a sandbox ad account via AdsConnectDialog (#7073).
import { expect, type Locator, type Page } from '@playwright/test';

// Opens AdsConnectDialog and selects the Sandbox platform card, returning the focused form.
export async function openSandboxConnectForm(page: Page): Promise<Locator> {
  await page.getByTestId('ads-connect-button').click();
  const dialog = page.getByTestId('ads-connect-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByTestId('ads-connect-platform-sandbox').click();
  const form = dialog.getByRole('form', { name: 'Kết nối tài khoản quảng cáo thử' });
  await expect(form).toBeVisible();
  return form;
}

// Connects one offline sandbox ad account through AdsConnectDialog and waits for the dialog to close.
export async function connectSandboxAdAccount(page: Page, name: string, currency: 'VND' | 'USD' = 'VND'): Promise<void> {
  const form = await openSandboxConnectForm(page);
  await form.getByLabel('Tên tài khoản quảng cáo').fill(name);
  await form.getByLabel('Đơn vị tiền').selectOption(currency);
  await form.getByRole('button', { name: 'Kết nối tài khoản thử' }).click();
  await expect(page.getByTestId('ads-connect-dialog')).toBeHidden();
}
