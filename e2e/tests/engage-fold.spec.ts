// SPDX-License-Identifier: AGPL-3.0-only
// The CRM folded into the one Engage app (#2435), end to end on the stack with every module on: the rail has the one app and no CRM app, its three
// groups (Hộp thư, CRM, Marketing) and the Báo cáo item open their screens, an old `crm/...` address opens the screen in the
// app with its search, and the reports have a tab for each area. Which groups and tabs show for which modules is checked by the unit tests
// (apps/app/test/apps.test.ts, module-screens.test.ts and reports.test.ts); a stack with some module off is not started here.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openCompanies } from '../lib/engage-nav.ts';
import { openMoreItem, openTab } from '../lib/finance-nav.ts';

test('the Engage app holds the CRM screens in its groups, an old CRM link opens them and the reports have a tab for each area', async ({ page }) => {
  await page.goto('/');
  await signInNewUser(page, newEmail('engage-fold'));
  const slug = await createOrg(page, 'Công ty Gộp Ứng Dụng');
  const nav = page.getByRole('navigation');

  await test.step('the rail has the one Engage app and no CRM app, with collapsible nested Engage groups and "Thêm" folded', async () => {
    await expect(nav.getByRole('link', { name: 'CRM', exact: true })).toHaveCount(0);
    await nav.getByRole('link', { name: 'Engage', exact: true }).click();
    const list = nav.getByRole('region', { name: 'Ludy Engage' });
    for (const name of ['Hội thoại', 'Liên hệ', 'Cơ hội', 'Bài đăng']) await expect(list.getByRole('link', { name, exact: true })).toBeVisible();
    // Nested collapsible tree items under Hội thoại, Liên hệ, and Bài đăng (#7366).
    for (const name of ['Mới', 'Đang chờ', 'Đã xong', 'Khách hàng', 'Công ty', 'Lịch đăng', 'Kênh đã kết nối', 'Ý tưởng', 'Trang bio', 'Nguồn tin']) {
      await expect(list.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    // No group headings and no item named like the app; post notifications stays on its tab, not in the menu.
    for (const name of ['Hộp thư', 'CRM', 'Marketing', 'Engage', 'Người liên hệ', 'Công ty', 'Cập nhật bài đăng']) await expect(nav.getByRole('region', { name, exact: true }), name).toHaveCount(0);
    for (const name of ['Engage', 'Người liên hệ', 'Cập nhật bài đăng']) await expect(list.getByRole('link', { name, exact: true }), name).toHaveCount(0);
    const more = nav.getByRole('button', { name: 'Thêm', exact: true });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await more.click();
    for (const name of ['Lịch hẹn', 'Quảng cáo', 'Báo cáo']) await expect(nav.getByRole('region', { name: 'Thêm' }).getByRole('link', { name, exact: true })).toBeVisible();
  });

  await test.step('each item opens its screens, the tabs open the rest, and the Engage menu stays on', async () => {
    const list = nav.getByRole('region', { name: 'Ludy Engage' });
    for (const [name, path] of [
      ['Hội thoại', 'social/inbox'],
      ['Liên hệ', 'contacts'],
      ['Cơ hội', 'deals'],
      ['Bài đăng', 'social'],
    ] as const) {
      await list.getByRole('link', { name, exact: true }).click();
      await expect(page, `${name}`).toHaveURL(new RegExp(`/o/${slug}/${path}(\\?.*)?$`));
      await expect(list, `${name}`).toBeVisible();
    }
    await openCompanies(page);
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/companies$`));
    await expect(nav.getByRole('link', { name: 'Liên hệ', exact: true })).toHaveAttribute('aria-current', 'page');
    await nav.getByRole('link', { name: 'Bài đăng', exact: true }).click();
    await openTab(page, 'Cập nhật bài đăng');
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/social/notifications$`));
    await expect(nav.getByRole('link', { name: 'Bài đăng', exact: true })).toHaveAttribute('aria-current', 'page');
    for (const [name, path] of [
      ['Lịch hẹn', 'bookings'],
      ['Quảng cáo', 'ads'],
    ] as const) {
      await openMoreItem(page, name);
      await expect(page, `${name}`).toHaveURL(new RegExp(`/o/${slug}/${path}(\\?.*)?$`));
      await expect(list, `${name}`).toBeVisible();
    }
  });

  await test.step('an old CRM address opens the screen in the app, with its search', async () => {
    await page.goto(`/o/${slug}/crm/deals?tab=next`);
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/deals\\?tab=next$`));
    await expect(nav.getByRole('region', { name: 'Ludy Engage' })).toBeVisible();
    for (const [old, now] of [
      ['crm/contacts', 'contacts'],
      ['crm/bookings', 'bookings'],
      ['crm', 'bookings'],
    ] as const) {
      await page.goto(`/o/${slug}/${old}`);
      await expect(page, old).toHaveURL(new RegExp(`/o/${slug}/${now}$`));
    }
  });

  await test.step('the reports have a tab for each area, and each opens', async () => {
    await openMoreItem(page, 'Báo cáo');
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/reports$`));
    const tabs = page.getByRole('tablist', { name: 'Mảng báo cáo' });
    await expect(tabs.getByRole('tab')).toHaveText(['Hội thoại', 'Bán hàng', 'Báo giá', 'Bài đăng', 'Quảng cáo']);
    await expect(page.getByRole('region', { name: 'Hội thoại hiện tại' })).toBeVisible();
    for (const [tab, area, panel] of [
      ['Bán hàng', 'sales', 'Cơ hội theo giai đoạn'],
      ['Bài đăng', 'posts', 'Kết quả bài đăng'],
      ['Quảng cáo', 'ads', 'Quảng cáo tháng này'],
    ] as const) {
      await tabs.getByRole('tab', { name: tab }).click();
      await expect(page, tab).toHaveURL(new RegExp(`/o/${slug}/reports\\?area=${area}$`));
      await expect(page.getByRole('region', { name: panel }), tab).toBeVisible();
    }
  });
});
