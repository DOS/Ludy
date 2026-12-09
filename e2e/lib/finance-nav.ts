// SPDX-License-Identifier: AGPL-3.0-only
// The Tài chính menu steps shared by the specs (lean nav F2, #4792). The menu names the money jobs: Bán hàng opens the sales invoices (the customers and the payment reminders are its tabs), Mua hàng is the
// vendors, and Hàng hóa and Sổ sách (the journal; the ledger and the assets are its tabs) sit in the collapsed "Thêm" group. Every step starts from an open Tài chính menu.
import { expect, type Page } from '@playwright/test';

// The strip of tabs over a screen that is a tab of a menu item (not a navigation landmark: the menu stays the one place a test finds "the menu").
const tabStrip = (page: Page) => page.getByRole('list', { name: 'Các thẻ của màn hình' });

// A menu item of the first group, by the name the menu gives it.
export async function openMenu(page: Page, name: string): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name, exact: true }).click();
}

// A menu item of the "Thêm" group: unfolds the group when it is folded (it is open on one of its own screens), then opens the item.
// If the current app has no "Thêm" fold (e.g. Engage grouped sections), opens the link directly.
export async function openMoreItem(page: Page, name: string): Promise<void> {
  const nav = page.getByRole('navigation');
  const toggle = nav.getByRole('button', { name: 'Thêm', exact: true });
  if ((await toggle.count()) > 0) {
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }
  await nav.getByRole('link', { name, exact: true }).click();
}

// A tab of the current screen's strip.
export async function openTab(page: Page, name: string): Promise<void> {
  await tabStrip(page).getByRole('link', { name, exact: true }).click();
}

// Khách hàng: the second tab of Bán hàng.
export async function openCustomers(page: Page): Promise<void> {
  await openMenu(page, 'Bán hàng');
  await openTab(page, 'Khách hàng');
}

// Sổ sách (the ledger): the second tab of Sổ sách in "Thêm", after the journal.
export async function openLedger(page: Page): Promise<void> {
  await openMoreItem(page, 'Sổ sách');
  await openTab(page, 'Sổ sách');
}

// Phiếu thu chi: the third tab of Chứng từ (lean nav F3, #4793). The menu item carries the pending count, so its name is matched with or without it.
export async function openVouchers(page: Page): Promise<void> {
  await page.getByRole('navigation').getByRole('link', { name: /^Chứng từ(\s+\d+\+?)?$/ }).click();
  await openTab(page, 'Phiếu thu chi');
}
