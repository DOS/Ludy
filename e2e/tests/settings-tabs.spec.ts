// SPDX-License-Identifier: AGPL-3.0-only
// Settings in the left sidebar (ST-1, ST-8, #3589, #4499; merged to eight in lean nav F9, #4799): eight sub-pages in the secondary sidebar, each with its own address and under 1200 px at 1440 wide;
// no horizontal tab strip above the Settings header; an old link to the single page still lands on its card; and on a phone tapping Cài đặt keeps the drawer open
// to pick a sub-page with >= 44px touch targets.
import { expect, test } from '@playwright/test';
import { openSettingsSection, openSettingsTab, SETTINGS_TAB } from '../lib/settings.ts';
import { createOrg, newEmail, signUp } from '../lib/session.ts';

const TAB_PATHS = {
  general: '/general',
  notifications: '/notifications',
  security: '/security',
  about: '/about',
  org: '',
  members: '/members',
  sales: '/sales',
  accounting: '/accounting',
  connections: '/connections',
  data: '/data',
} as const;

test('every sub-page of Settings sits in the left sidebar, has its own address, and stays under 1200 px at 1440', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signUp(page, newEmail('settings-tabs'));
  const slug = await createOrg(page, 'Công ty chia thẻ');
  const railSettings = page.getByTestId('rail-settings-link');
  await expect(page.getByRole('banner').getByTestId('topbar-settings-link')).toHaveCount(0);
  await railSettings.click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings$`));

  await expect(page.getByRole('list', { name: 'Các thẻ của màn hình' })).toHaveCount(0);
  await expect(railSettings).toHaveAttribute('aria-current', 'true');
  const menu = page.getByRole('navigation', { name: 'Menu chính' }).getByRole('region', { name: 'Cài đặt', exact: true });
  await expect(menu.getByRole('link')).toHaveText(Object.values(SETTINGS_TAB));
  await expect(menu.getByRole('link', { name: SETTINGS_TAB.org, exact: true })).toHaveAttribute('aria-current', 'page');

  for (const tab of Object.keys(TAB_PATHS) as Array<keyof typeof TAB_PATHS>) {
    await openSettingsTab(page, tab);
    await expect(page).toHaveURL(new RegExp(`/${slug}/settings${TAB_PATHS[tab]}$`));
    await expect(railSettings).toHaveAttribute('aria-current', 'true');
    await expect(menu.getByRole('link', { name: SETTINGS_TAB[tab], exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(menu.locator('[aria-current="page"]')).toHaveCount(1);
    // One column of cards: the active sub-page heading, then the cards, no two-column grid (#7771).
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveText(SETTINGS_TAB[tab]);
    await page.waitForLoadState('networkidle');
    // The height of the sub-page itself, from its title to its last card.
    const grid = page.getByRole('main').locator('div.grid.max-w-4xl');
    const height = await grid.evaluate((el) => Math.round(el.getBoundingClientRect().bottom - (document.querySelector('main h1')?.getBoundingClientRect().top ?? 0)));
    const cards = await grid.locator('> *').evaluateAll((nodes) => nodes.map((n) => Math.round(n.getBoundingClientRect().height)));
    console.log(`settings tab ${tab}: ${height} px from title to last card, cards ${cards.join(' + ')}`);
    // Soft, so one run reports the height of every sub-page, not only the first that is too tall.
    expect.soft(height, `${tab} tab is ${height} px tall`).toBeLessThan(1200);
  }

  // One column: the cards of a section of the merged Bán hàng page sit under each other, not beside.
  await openSettingsTab(page, 'sales');
  await openSettingsSection(page, 'bookings');
  const hours = await page.locator('#booking-settings').boundingBox();
  const eventTypes = await page.locator('#booking-event-types').boundingBox();
  expect(Math.round(eventTypes?.x ?? -1)).toBe(Math.round(hours?.x ?? -2));
  expect(eventTypes?.y ?? 0).toBeGreaterThan((hours?.y ?? 0) + (hours?.height ?? 0) - 1);
});

test('an old link to a card of the single Settings page lands on the sub-page that holds it, with its fragment', async ({ page }) => {
  await signUp(page, newEmail('settings-links'));
  const slug = await createOrg(page, 'Công ty giữ liên kết cũ');
  await page.goto(`/${slug}/settings#booking-settings`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/sales#booking-settings$`));
  // The card sits in a collapsible section that is closed until the address names it: the link opens it.
  await expect(page.getByLabel('Giờ bắt đầu Thứ Hai')).toBeVisible();

  await page.goto(`/${slug}/settings#integrations`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/connections#integrations$`));
  await expect(page.getByRole('heading', { name: 'Tích hợp', exact: true })).toBeVisible();

  await page.goto(`/${slug}/settings?invite=ke.toan%40example.test`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/members\\?invite=`));
  await expect(page.getByPlaceholder('email@congty.vn')).toHaveValue('ke.toan@example.test');
});

// The three pages merged in lean nav F9 (#4799) keep their addresses: each lands on the page that holds its cards, with the card it held, and opens the section of that card.
test('the old addresses of the merged pages land on their card, with the section open and the search kept', async ({ page }) => {
  await signUp(page, newEmail('settings-merged'));
  const slug = await createOrg(page, 'Công ty trang gộp');

  await page.goto(`/${slug}/settings/bookings`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/sales#booking-settings$`));
  await expect(page.getByTestId('settings-section-bookings')).toHaveAttribute('data-open', '');
  await expect(page.getByTestId('settings-section-sales')).not.toHaveAttribute('data-open', '');
  await expect(page.getByLabel('Giờ bắt đầu Thứ Hai')).toBeVisible();

  await page.goto(`/${slug}/settings/quotes`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/sales#quote-settings$`));
  await expect(page.getByTestId('settings-section-quotes')).toHaveAttribute('data-open', '');
  await expect(page.getByTestId('quote-settings')).toBeVisible();

  await page.goto(`/${slug}/settings/notifications?todayMail=off`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/notifications\\?todayMail=off$`));
  await expect(page.getByTestId('notification-preferences')).toBeVisible();

  await page.goto(`/${slug}/settings/security?todayMail=off#daily-brief-mail`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/settings/notifications\\?todayMail=off#daily-brief-mail$`));
  await expect(page.getByTestId('notification-preferences')).toBeVisible();

  await page.goto(`/${slug}/settings/apps`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/apps\\?manage=1$`));
  await expect(page.getByTestId('apps-hub-manage-drawer')).toBeVisible();
});

test('a section of a merged page opens and closes from the keyboard, and keeps the focus on its summary', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signUp(page, newEmail('settings-sections'));
  const slug = await createOrg(page, 'Công ty phần gập');
  await page.goto(`/${slug}/settings/sales`);
  const quotes = page.getByTestId('settings-section-quotes');
  const summary = quotes.getByRole('button').first();
  await expect(quotes).not.toHaveAttribute('data-open', '');
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(quotes).toHaveAttribute('data-open', '');
  await expect(summary).toBeFocused();
  await page.keyboard.press('Space');
  await expect(quotes).not.toHaveAttribute('data-open', '');
  await expect(summary).toBeFocused();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('tapping Cài đặt keeps the drawer open, lists 44px sub-page links, and tapping one closes the drawer', async ({ page }) => {
    await signUp(page, newEmail('settings-phone'));
    const slug = await createOrg(page, 'Công ty điện thoại');
    const openMenu = page.getByRole('button', { name: 'Mở menu' });
    await openMenu.click();

    const drawer = page.getByRole('dialog', { name: 'Menu chính' });
    const railSettings = drawer.getByRole('link', { name: 'Cài đặt', exact: true });
    await railSettings.click();

    // Tapping Cài đặt in the rail keeps the drawer open so mobile users can pick among the Settings pages.
    await expect(drawer).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/${slug}/settings$`));
    await expect(railSettings).toHaveAttribute('aria-current', 'true');
    await expect(page.getByRole('list', { name: 'Các thẻ của màn hình' })).toHaveCount(0);

    const menu = drawer.getByRole('region', { name: 'Cài đặt', exact: true });
    await expect(menu.getByRole('link')).toHaveText(Object.values(SETTINGS_TAB));
    await expect(menu.getByRole('link', { name: SETTINGS_TAB.org, exact: true })).toHaveAttribute('aria-current', 'page');

    // Rail button and every Settings menu item keep >= 44px touch targets.
    expect((await railSettings.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    for (const link of await menu.getByRole('link').all()) {
      expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }

    // Tapping a Settings sub-page navigates and closes the drawer, with no horizontal overflow.
    const dataLink = menu.getByRole('link', { name: SETTINGS_TAB.data, exact: true });
    await dataLink.scrollIntoViewIfNeeded();
    await dataLink.click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/${slug}/settings/data$`));
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThan(3000);

    // Reopening the drawer highlights the active sub-page and lets the user switch cleanly.
    await openMenu.click();
    await expect(drawer).toBeVisible();
    await expect(railSettings).toHaveAttribute('aria-current', 'true');
    await expect(menu.getByRole('link', { name: SETTINGS_TAB.data, exact: true })).toHaveAttribute('aria-current', 'page');
    await menu.getByRole('link', { name: SETTINGS_TAB.members, exact: true }).click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`/${slug}/settings/members$`));
  });
});
