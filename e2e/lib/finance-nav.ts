// SPDX-License-Identifier: AGPL-3.0-only
// The Tài chính menu steps shared by the specs (lean nav F2, #4792; Nav & Shell v2 Slice 2, #13301).
// Sub-views of a workflow live in the horizontal <RouteTabStrip> above <main> (with secondary tabs in its overflow dropdown).
import { expect, type Page } from '@playwright/test';

const ROUTE_TAB_TESTID: Record<string, string> = {
  'Chờ duyệt': 'route-tab-inbox',
  'Tất cả chứng từ': 'route-tab-documents',
  'Phiếu thu chi': 'route-tab-vouchers',
  'Hóa đơn bán ra': 'route-tab-sales-invoices',
  'Khách hàng': 'route-tab-customers',
  'Nhắc thu nợ': 'route-tab-payment-reminders',
  'Bút toán': 'route-tab-journal',
  'Sổ sách': 'route-tab-ledger',
  'Sổ cái': 'route-tab-ledger',
  'Tài sản': 'route-tab-fixed-assets',
  'Tài sản cố định': 'route-tab-fixed-assets',
  'Tồn kho': 'route-tab-stock',
  'Sàn': 'route-tab-marketplace',
  'Sàn TMĐT': 'route-tab-marketplace',
  'Tờ khai GTGT': 'route-tab-vat',
  'Thuế GTGT': 'route-tab-vat',
  'Đối chiếu cổng thuế': 'route-tab-portal-invoices',
  'Hóa đơn Cổng thuế': 'route-tab-portal-invoices',
  'Hộ kinh doanh': 'route-tab-household',
  'Công ty': 'route-tab-companies',
  'Ý tưởng': 'route-tab-social-ideas',
  'Ý tưởng bài đăng': 'route-tab-social-ideas',
  'Cập nhật bài đăng': 'route-tab-social-notifications',
  'Thông báo bài đăng': 'route-tab-social-notifications',
  'Chiến dịch': 'route-tab-ads-campaigns',
  'Chiến dịch QC': 'route-tab-ads-campaigns',
  'Bảng kê khai báo': 'route-tab-hr-declarations',
  'Tờ khai BHXH/TNCN': 'route-tab-hr-declarations',
  'Mẫu file lương': 'route-tab-hr-bank-templates',
  'Mẫu ngân hàng': 'route-tab-hr-bank-templates',
};


// A menu item of the first group, by the name the menu gives it.
export async function openMenu(page: Page, name: string): Promise<void> {
  const navLink = page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name, exact: true });
  await expect(navLink).toBeVisible();
  await navLink.click();
}

// A menu item of the "Thêm" group: unfolds the group when it is folded (it is open on one of its own screens), then opens the item.
// If the current app has no "Thêm" fold (e.g. Engage grouped sections), opens the link directly.
export async function openMoreItem(page: Page, name: string): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Menu chính' });
  const navLink = nav.getByRole('link', { name, exact: true });
  const toggle = nav.getByRole('button', { name: 'Thêm', exact: true });
  await expect(navLink.or(toggle).first()).toBeVisible();
  if ((await toggle.count()) > 0 && (await toggle.isVisible())) {
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }
  await navLink.click();
}

// A horizontal workflow tab inside <RouteTabStrip> above <main> (or inside its overflow dropdown, #13301).
export async function openTab(page: Page, name: string): Promise<void> {
  const strip = page.getByTestId('route-tab-strip');
  await expect(strip).toBeVisible();
  const testId = ROUTE_TAB_TESTID[name];
  if (testId) {
    const direct = strip.getByTestId(testId);
    if ((await direct.count()) > 0 && (await direct.isVisible())) {
      await direct.click();
      return;
    }
    const moreBtn = strip.getByTestId('route-tab-strip-more');
    if ((await moreBtn.count()) > 0 && (await moreBtn.isVisible())) {
      await moreBtn.click();
      const overflowItem = page.getByTestId(testId);
      await expect(overflowItem).toBeVisible();
      await overflowItem.click();
      return;
    }
    await expect(direct).toBeVisible();
    await direct.click();
    return;
  }
  const directByName = strip.getByRole('link', { name, exact: true });
  if ((await directByName.count()) > 0 && (await directByName.isVisible())) {
    await directByName.click();
    return;
  }
  const moreBtn = strip.getByTestId('route-tab-strip-more');
  if ((await moreBtn.count()) > 0 && (await moreBtn.isVisible())) {
    await moreBtn.click();
    const overflowByName = page.getByRole('menuitem', { name, exact: true }).or(page.getByRole('link', { name, exact: true }));
    await expect(overflowByName.first()).toBeVisible();
    await overflowByName.first().click();
    return;
  }
  await expect(directByName).toBeVisible();
  await directByName.click();
}

// Hóa đơn Cổng thuế (the portal list reconciliation, under Thuế), waiting until its own screen is shown (#9350). The
// sidebar link changes the URL at once, but the screen behind it is a lazy route: until it renders, the Thuế GTGT screen
// stays on show with the same "Tháng" and "Năm" pickers, and choosing a period there navigates back to /vat, cancelling
// the pending move to the portal list.
export async function openPortalList(page: Page): Promise<void> {
  await openTab(page, 'Hóa đơn Cổng thuế');
  await expect(page.getByRole('heading', { level: 1, name: 'Đối chiếu hóa đơn mua vào với cổng thuế' })).toBeVisible({ timeout: 30_000 });
}

// Khách hàng: submenu item under Bán hàng.
export async function openCustomers(page: Page): Promise<void> {
  await openMenu(page, 'Bán hàng');
  await openTab(page, 'Khách hàng');
}

// Sổ cái (the ledger): submenu item under Sổ sách in "Thêm", after the journal.
export async function openLedger(page: Page): Promise<void> {
  await openMoreItem(page, 'Sổ sách');
  await openTab(page, 'Sổ cái');
}

// Phiếu thu chi: submenu item under Chứng từ (lean nav F3, #4793; Wave 5 #7972).
export async function openVouchers(page: Page): Promise<void> {
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: /^Chứng từ(\s+\d+\+?)?$/ }).click();
  await openTab(page, 'Phiếu thu chi');
}
