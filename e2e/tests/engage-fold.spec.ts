// SPDX-License-Identifier: AGPL-3.0-only
// The CRM folded into the one Engage app (#2435), end to end on the stack with every module on: the rail has the one app and no CRM app, its three
// groups (Hộp thư, CRM, Marketing) and the Báo cáo item open their screens, an old `crm/...` address opens the screen in the
// app with its search, and the reports have a tab for each area. Which groups and tabs show for which modules is checked by the unit tests
// (apps/app/test/apps.test.ts, module-screens.test.ts and reports.test.ts); a stack with some module off is not started here.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openCompanies } from '../lib/engage-nav.ts';
import { openMoreItem, openTab } from '../lib/finance-nav.ts';
import { openApp } from '../lib/app-nav.ts';

test('CRM and Marketing hold their split groups, an old CRM link opens in CRM, and reports have a tab for each area (#8777)', async ({ page }) => {
  await page.goto('/');
  await signInNewUser(page, newEmail('engage-fold'));
  const slug = await createOrg(page, 'Công ty Gộp Ứng Dụng');
  const nav = page.getByRole('navigation', { name: 'Menu chính' });

  await test.step('CRM holds Hộp thư and CRM groups with nested collapsible sub-trees', async () => {
    await openApp(page, 'CRM');
    // CRM home lands on the 3-column Customer Inbox (which hides the secondary CRM sidebar on >= 1280px in favor of Col 1 facets, #12162).
    await expect(page).toHaveURL(new RegExp(`/${slug}/social/inbox(\\?.*)?$`));
    await expect(page.getByTestId('inbox-facets')).toBeVisible();
    // Navigate to Contacts to verify the full CRM secondary sidebar tree.
    await page.getByTestId('inbox-facets').getByRole('link', { name: 'Liên hệ', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/contacts$`));
    for (const name of ['Hộp thư', 'CRM']) {
      await expect(nav.getByRole('region', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Hội thoại', 'Liên hệ', 'Deals', 'Lịch hẹn']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Mới', 'Đang chờ', 'Đã xong', 'Người liên hệ', 'Công ty']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await expect(nav.getByRole('button', { name: 'Thêm', exact: true })).toHaveCount(0);
  });

  await test.step('each CRM item opens its screens and keeps the CRM menu active', async () => {
    const inboxRegion = nav.getByRole('region', { name: 'Hộp thư' });
    for (const [name, path] of [
      ['Liên hệ', 'contacts'],
      ['Deals', 'deals'],
      ['Lịch hẹn', 'bookings'],
    ] as const) {
      await nav.getByRole('link', { name, exact: true }).click();
      await expect(page, `${name}`).toHaveURL(new RegExp(`/${slug}/${path}(\\?.*)?$`));
      await expect(inboxRegion, `${name}`).toBeVisible();
    }
    await openCompanies(page);
    await expect(page).toHaveURL(new RegExp(`/${slug}/companies$`));
    await expect(nav.getByRole('link', { name: 'Liên hệ', exact: true })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('link', { name: 'Hội thoại', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/social/inbox(\\?.*)?$`));
    await expect(page.getByTestId('inbox-facets')).toBeVisible();
  });

  await test.step('an old CRM address opens the screen in CRM, with its search', async () => {
    await page.goto(`/${slug}/crm/deals?tab=next`);
    await expect(page).toHaveURL(new RegExp(`/${slug}/deals\\?tab=next$`));
    await expect(nav.getByRole('region', { name: 'CRM' })).toBeVisible();
    for (const [old, now] of [
      ['crm/contacts', 'contacts'],
      ['crm/bookings', 'bookings'],
      ['crm', 'bookings'],
    ] as const) {
      await page.goto(`/${slug}/${old}`);
      await expect(page, old).toHaveURL(new RegExp(`/${slug}/${now}$`));
    }
  });

  await test.step('Marketing holds Marketing and Báo cáo groups with nested sub-trees and reports tabs', async () => {
    await openApp(page, 'Marketing');
    for (const name of ['Marketing', 'Báo cáo']) {
      await expect(nav.getByRole('region', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Bài đăng', 'Quảng cáo', 'Báo cáo']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Lịch đăng', 'Thông báo bài đăng', 'Kênh đã kết nối', 'Ý tưởng', 'Trang bio', 'Nguồn tin', 'Số liệu QC', 'Chiến dịch QC']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await expect(nav.getByRole('button', { name: 'Thêm', exact: true })).toHaveCount(0);

    for (const [name, path] of [
      ['Bài đăng', 'social'],
      ['Quảng cáo', 'ads'],
    ] as const) {
      await nav.getByRole('link', { name, exact: true }).click();
      await expect(page, `${name}`).toHaveURL(new RegExp(`/${slug}/${path}(\\?.*)?$`));
    }
    await nav.getByRole('link', { name: 'Bài đăng', exact: true }).click();
    await openTab(page, 'Cập nhật bài đăng');
    await expect(page).toHaveURL(new RegExp(`/${slug}/social/notifications$`));
    await expect(nav.getByRole('link', { name: 'Bài đăng', exact: true })).toHaveAttribute('aria-current', 'page');

    await openMoreItem(page, 'Báo cáo');
    await expect(page).toHaveURL(new RegExp(`/${slug}/reports$`));
    const tabs = page.getByRole('tablist', { name: 'Mảng báo cáo' });
    await expect(tabs.getByRole('tab')).toHaveText(['Hội thoại', 'Bán hàng', 'Báo giá', 'Nguồn khách & ROI', 'Bài đăng', 'Quảng cáo']);
    await expect(page.getByRole('region', { name: 'Hội thoại hiện tại' })).toBeVisible();
    for (const [tab, area, panel] of [
      ['Bán hàng', 'sales', 'Deals theo giai đoạn'],
      ['Bài đăng', 'posts', 'Kết quả bài đăng'],
      ['Quảng cáo', 'ads', 'Quảng cáo tháng này'],
    ] as const) {
      await tabs.getByRole('tab', { name: tab }).click();
      await expect(page, tab).toHaveURL(new RegExp(`/${slug}/reports\\?area=${area}$`));
      await expect(page.getByRole('region', { name: panel }), tab).toBeVisible();
    }
  });
});
