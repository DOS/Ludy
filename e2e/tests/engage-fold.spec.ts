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

  await test.step('CRM holds flat Hộp thư and CRM groups with standard sidebar on Inbox, bottom-pinned settings, and horizontal RouteTabStrip', async () => {
    await openApp(page, 'CRM');
    // CRM home lands on the Customer Inbox inside the standard CRM secondary sidebar with a flat split workspace (#13449).
    await expect(page).toHaveURL(new RegExp(`/${slug}/social/inbox(\\?.*)?$`));
    await expect(page.getByTestId('desktop-sidebar')).toBeVisible();
    for (const name of ['Hộp thư', 'CRM']) {
      await expect(nav.getByRole('region', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Hội thoại', 'Trợ giúp', 'Liên hệ', 'Deals', 'Lịch hẹn']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await expect(nav.getByRole('link', { name: 'Hội thoại', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByTestId('sidebar-app-settings-link')).toBeVisible();

    // Flat split workspace: unified Hộp thư filter header, no separate InboxFacetRail, no CRM switcher dropdown, and no duplicate inline search (#13449).
    await expect(page.locator('[data-inbox-intro]')).toHaveCount(0);
    await expect(page.getByTestId('inbox-facets')).toHaveCount(0);
    await expect(page.getByTestId('crm-inbox-switcher')).toHaveCount(0);
    await expect(page.getByTestId('crm-inbox-top-nav')).toHaveCount(0);
    await expect(page.locator('#inbox-search')).toHaveCount(0);
    const listHeader = page.getByTestId('inbox-list-header');
    await expect(listHeader.getByRole('heading', { name: 'Hộp thư', exact: true })).toBeVisible();
    await expect(listHeader.getByTestId('inbox-settings-trigger')).toBeVisible();
    const filterTrigger = listHeader.getByTestId('inbox-filter-trigger');
    await expect(filterTrigger).toBeVisible();
    await filterTrigger.click();
    const filterMenu = page.getByTestId('inbox-filter-menu');
    await expect(filterMenu).toBeVisible();
    await expect(filterMenu.getByTestId('inbox-facet-view-all')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(filterMenu).toHaveCount(0);

    // Responsive hygiene on desktop 1440px and mobile 375px (#13245, #13300, #13449) + compact non-overlapping Vy dock (#13287).
    const originalViewport = page.viewportSize();
    await page.route('**/api/rpc/ai/meter', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          json: {
            aiOn: true,
            state: 'ok',
            percent: 12,
            scope: 'org',
            resetAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      });
    });
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.reload();
      await expect(page.locator('[data-inbox-intro]')).toHaveCount(0);
      await expect(page.getByTestId('desktop-sidebar')).toBeVisible();
      await expect(filterTrigger).toBeVisible();
      const compactTrigger = page.getByTestId('vy-floating-dock-expand');
      await expect(compactTrigger).toBeVisible();
      await expect(compactTrigger).toHaveAttribute('data-compact', 'true');
      await expect(page.getByTestId('vy-floating-dock')).toHaveCount(0);

      const desktopMetrics = await page.evaluate(() => {
        const horizontalOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        const triggerRect = document.querySelector('[data-testid="vy-floating-dock-expand"]')?.getBoundingClientRect();
        const readingRect = document.querySelector('[data-testid="inbox-reading"]')?.getBoundingClientRect();
        const listRect = document.querySelector('[data-testid="inbox-list"]')?.getBoundingClientRect();
        const overlaps = (a: DOMRect | undefined, b: DOMRect | undefined) => {
          if (!a || !b) return true;
          return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        };
        return {
          horizontalOverflow,
          triggerHeight: triggerRect?.height ?? 0,
          triggerWidth: triggerRect?.width ?? 0,
          overlapsReading: overlaps(triggerRect, readingRect),
          overlapsList: overlaps(triggerRect, listRect),
        };
      });
      expect(desktopMetrics.horizontalOverflow).toBe(false);
      expect(desktopMetrics.triggerHeight).toBeGreaterThanOrEqual(44);
      expect(desktopMetrics.triggerWidth).toBeGreaterThanOrEqual(44);
      expect(desktopMetrics.overlapsReading).toBe(false);
      expect(desktopMetrics.overlapsList).toBe(false);

      // Clicking compact trigger opens the standard Vy floating dock composer with CRM suggestions; Escape collapses it cleanly.
      await compactTrigger.click();
      await expect(page.getByTestId('vy-floating-dock')).toBeVisible();
      await expect(page.getByTestId('vy-floating-dock-suggestions')).toBeVisible();
      await expect(page.getByTestId('vy-floating-dock-chip-crmPipeline')).toBeVisible();
      await expect(page.getByTestId('vy-floating-dock-chip-crmFollowUps')).toBeVisible();
      await expect(page.getByTestId('vy-floating-dock-chip-crmQuotes')).toBeVisible();
      await expect(page.getByTestId('vy-floating-dock-input')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('vy-floating-dock')).toHaveCount(0);
      await expect(compactTrigger).toBeVisible();
      await expect(compactTrigger).toBeFocused();

      await page.setViewportSize({ width: 375, height: 812 });
      await expect(page.locator('[data-inbox-intro]')).toBeVisible();
      await expect(page.getByTestId('crm-inbox-top-nav')).toHaveCount(0);
      await expect(compactTrigger).toBeHidden();
      await expect(page.getByTestId('phone-vy-btn')).toBeVisible();
      const mobileMetrics = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
        const settingsBtn = document.querySelector('[data-inbox-intro] [data-testid="inbox-settings-trigger"]');
        return { overflow, settingsHeight: settingsBtn?.getBoundingClientRect().height ?? 0 };
      });
      expect(mobileMetrics.overflow).toBe(false);
      expect(mobileMetrics.settingsHeight).toBeGreaterThanOrEqual(44);
    } finally {
      await page.unroute('**/api/rpc/ai/meter');
      if (originalViewport) await page.setViewportSize(originalViewport);
    }

    // Navigate directly to Contacts via the standard CRM sidebar and verify flat 1-level CRM sidebar and RouteTabStrip (#13301, #13449).
    await nav.getByRole('link', { name: 'Liên hệ', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/contacts$`));
    for (const name of ['Hộp thư', 'CRM']) {
      await expect(nav.getByRole('region', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Hội thoại', 'Trợ giúp', 'Liên hệ', 'Deals', 'Lịch hẹn']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await expect(nav.getByTestId('sidebar-app-settings-link')).toBeVisible();
    await expect(nav.locator('[data-testid^="sidebar-engage-"]')).toHaveCount(0);
    await expect(nav.getByRole('button', { name: 'Thêm', exact: true })).toHaveCount(0);
    const contactsTabStrip = page.getByTestId('route-tab-strip');
    await expect(contactsTabStrip.getByTestId('route-tab-contacts')).toBeVisible();
    await expect(contactsTabStrip.getByTestId('route-tab-companies')).toBeVisible();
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
    await expect(page.getByTestId('desktop-sidebar')).toBeVisible();
    await expect(page.getByTestId('inbox-filter-trigger')).toBeVisible();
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

  await test.step('Marketing holds flat Marketing and Báo cáo groups, RouteTabStrip, bottom-pinned settings popover, and reports tabs', async () => {
    await openApp(page, 'Marketing');
    for (const name of ['Marketing', 'Báo cáo']) {
      await expect(nav.getByRole('region', { name, exact: true }), name).toBeVisible();
    }
    for (const name of ['Bài đăng', 'Quảng cáo', 'Báo cáo']) {
      await expect(nav.getByRole('link', { name, exact: true }), name).toBeVisible();
    }
    await expect(nav.locator('[data-testid^="sidebar-engage-"]')).toHaveCount(0);
    await expect(nav.getByTestId('sidebar-marketing-settings-trigger')).toBeVisible();
    await expect(nav.getByRole('button', { name: 'Thêm', exact: true })).toHaveCount(0);
    const socialStrip = page.getByTestId('route-tab-strip');
    await expect(socialStrip.getByTestId('route-tab-social')).toBeVisible();
    await expect(socialStrip.getByTestId('route-tab-social-notifications')).toBeVisible();
    await expect(socialStrip.getByTestId('route-tab-strip-more')).toBeVisible();

    for (const [name, path] of [
      ['Bài đăng', 'social'],
      ['Quảng cáo', 'ads'],
    ] as const) {
      await nav.getByRole('link', { name, exact: true }).click();
      await expect(page, `${name}`).toHaveURL(new RegExp(`/${slug}/${path}(\\?.*)?$`));
    }
    await expect(page.getByTestId('route-tab-strip').getByTestId('route-tab-ads-campaigns')).toBeVisible();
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
