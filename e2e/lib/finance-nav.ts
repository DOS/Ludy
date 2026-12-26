// SPDX-License-Identifier: AGPL-3.0-only
// The Tài chính menu steps shared by the specs (lean nav F2, #4792; Wave 5 #7972).
// Horizontal <ScreenTabs> above <main> are retired: every sub-screen lives in the left sidebar's 2-level AppSidebarTree.
import { expect, type Page } from '@playwright/test';

const SIDEBAR_TAB_TESTID: Record<string, string> = {
  'Chờ duyệt': 'sidebar-finance-documents-inbox',
  'Tất cả chứng từ': 'sidebar-finance-documents-all',
  'Phiếu thu chi': 'sidebar-finance-documents-vouchers',
  'Hóa đơn bán ra': 'sidebar-finance-sales-invoices',
  'Khách hàng': 'sidebar-finance-sales-customers',
  'Nhắc thu nợ': 'sidebar-finance-sales-reminders',
  'Bút toán': 'sidebar-finance-books-journal',
  'Sổ sách': 'sidebar-finance-books-ledger',
  'Sổ cái': 'sidebar-finance-books-ledger',
  'Tài sản': 'sidebar-finance-books-fixed-assets',
  'Tài sản cố định': 'sidebar-finance-books-fixed-assets',
  'Tồn kho': 'sidebar-finance-stock-levels',
  'Sàn': 'sidebar-finance-stock-marketplace',
  'Sàn TMĐT': 'sidebar-finance-stock-marketplace',
  'Tờ khai GTGT': 'sidebar-finance-tax-vat',
  'Thuế GTGT': 'sidebar-finance-tax-vat',
  'Đối chiếu cổng thuế': 'sidebar-finance-tax-portal',
  'Hóa đơn Cổng thuế': 'sidebar-finance-tax-portal',
  'Hộ kinh doanh': 'sidebar-finance-tax-household',
  'Công ty': 'sidebar-engage-contacts-companies',
  'Cập nhật bài đăng': 'sidebar-engage-social-notifications',
  'Thông báo bài đăng': 'sidebar-engage-social-notifications',
  'Chiến dịch': 'sidebar-engage-ads-campaigns',
  'Chiến dịch QC': 'sidebar-engage-ads-campaigns',
  'Bảng kê khai báo': 'sidebar-hr-payroll-declarations',
  'Tờ khai BHXH/TNCN': 'sidebar-hr-payroll-declarations',
  'Mẫu file lương': 'sidebar-hr-payroll-bank-templates',
  'Mẫu ngân hàng': 'sidebar-hr-payroll-bank-templates',
};


// A menu item of the first group, by the name the menu gives it.
// On the 3-column Customer Inbox (>= 1280px, #12162), the CRM secondary sidebar is replaced by `inbox-facets`,
// which holds the compact CRM quick links (Liên hệ, Deals, Lịch hẹn).
export async function openMenu(page: Page, name: string): Promise<void> {
  const navLink = page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name, exact: true });
  const facetLink = page.getByTestId('inbox-facets').getByRole('link', { name, exact: true });
  const target = navLink.or(facetLink).first();
  await expect(target).toBeVisible();
  await target.click();
}

// A menu item of the "Thêm" group: unfolds the group when it is folded (it is open on one of its own screens), then opens the item.
// If the current app has no "Thêm" fold (e.g. Engage grouped sections), opens the link directly.
export async function openMoreItem(page: Page, name: string): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Menu chính' });
  const navLink = nav.getByRole('link', { name, exact: true });
  const toggle = nav.getByRole('button', { name: 'Thêm', exact: true });
  const facetLink = page.getByTestId('inbox-facets').getByRole('link', { name, exact: true });
  await expect(navLink.or(toggle).or(facetLink).first()).toBeVisible();
  if ((await facetLink.count()) > 0 && (await facetLink.isVisible())) {
    await facetLink.click();
    return;
  }
  if ((await toggle.count()) > 0 && (await toggle.isVisible())) {
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  }
  await navLink.click();
}

// A 2-level submenu item inside the left sidebar (formerly horizontal <ScreenTabs>, #7972).
export async function openTab(page: Page, name: string): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Menu chính' });
  const testId = SIDEBAR_TAB_TESTID[name];
  if (testId) {
    const link = nav.getByTestId(testId);
    await expect(link).toBeVisible();
    await link.click();
    return;
  }
  await nav.getByRole('link', { name, exact: true }).click();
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
