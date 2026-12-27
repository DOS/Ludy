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
// On the 3-column Customer Inbox (>= 1280px, #12162, #13245, #13300), the CRM secondary sidebar is replaced by Col 1 `inbox-facets`
// and CRM section links (Hộp thư, Liên hệ, Deals, Lịch hẹn) sit inside the Col 1 `crm-inbox-switcher` popover (or inline top header on < xl).
export async function openMenu(page: Page, name: string): Promise<void> {
  const navLink = page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name, exact: true });
  const crmTopLink = page.getByTestId('crm-inbox-top-nav').getByRole('link', { name, exact: true });
  const crmSwitcher = page.getByTestId('crm-inbox-switcher');
  await expect(navLink.or(crmTopLink).or(crmSwitcher).first()).toBeVisible();
  if ((await navLink.count()) > 0 && (await navLink.isVisible())) {
    await navLink.click();
    return;
  }
  if ((await crmTopLink.count()) === 0 || !(await crmTopLink.isVisible())) {
    await crmSwitcher.click();
  }
  await expect(crmTopLink).toBeVisible();
  await crmTopLink.click();
}

// A menu item of the "Thêm" group: unfolds the group when it is folded (it is open on one of its own screens), then opens the item.
// If the current app has no "Thêm" fold (e.g. Engage grouped sections), opens the link directly.
export async function openMoreItem(page: Page, name: string): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'Menu chính' });
  const navLink = nav.getByRole('link', { name, exact: true });
  const toggle = nav.getByRole('button', { name: 'Thêm', exact: true });
  const crmTopLink = page.getByTestId('crm-inbox-top-nav').getByRole('link', { name, exact: true });
  const crmSwitcher = page.getByTestId('crm-inbox-switcher');
  await expect(navLink.or(toggle).or(crmTopLink).or(crmSwitcher).first()).toBeVisible();
  if ((await crmTopLink.count()) > 0 && (await crmTopLink.isVisible())) {
    await crmTopLink.click();
    return;
  }
  if ((await crmSwitcher.count()) > 0 && (await crmSwitcher.isVisible())) {
    await crmSwitcher.click();
    await expect(crmTopLink).toBeVisible();
    await crmTopLink.click();
    return;
  }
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
