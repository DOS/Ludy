// The desktop sidebar on a short window (#516): its footer (sign out, the account menu) and the app switcher's foot
// (Settings) stay in view, and the Social home at phone width (#1043). The sidebar sticks to the top at the window's
// height, so a footer below the fold could never be scrolled to. Each app's menu fits a 1366x768 laptop without
// scrolling, and a deep link opens with its app selected (#1528). The same session walks every screen of every app
// under Trusted Types (#681) and expects no CSP violation; it shares this spec's sign-up because every spec draws on
// one sign-up budget (auth-rate-limits.spec.ts).
import { expect, test } from '@playwright/test';
import { collectCspViolations } from '../lib/csp.ts';
import { createOrg, newEmail, signInNewUser, signUp } from '../lib/session.ts';
import { connectSandboxChannel } from '../lib/social-channels.ts';

test.use({ viewport: { width: 1280, height: 600 } });


// The e-invoice the Inbox specs upload, and its parties (synthetic tax codes, checksum-invalid on purpose, #157).

import { collectAllAppEntryPaths, unfoldMore } from '../lib/layout-helpers.ts';

test('the top bar and sidebar stay fixed without vertical icon shift, and each app has its own short menu', async ({ page }) => {
  const violations = await collectCspViolations(page);
  await signUp(page, newEmail('layout'));
  const slug = await createOrg(page, 'Công ty Màn hình nhỏ');
  const topBar = page.getByRole('banner');
  const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
  const sidebar = page.getByRole('complementary');
  const desktopSidebar = page.getByTestId('desktop-sidebar');
  const account = appRail.getByRole('button', { name: /^Tài khoản:/ });
  expect(Math.round((await topBar.boundingBox())?.height ?? 0), 'slim 40px desktop top bar').toBe(40);
  await expect(account).toBeInViewport();
  await expect(topBar.getByTestId('topbar-home-link')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-search-btn')).toBeInViewport();
  // On /vy home, topbar-vy-btn is intentionally hidden (#10720, #10889); it appears on non-/vy screens below.
  await expect(topBar.getByTestId('topbar-vy-btn')).toHaveCount(0);
  await expect(topBar.getByTestId('shell-quick-capture-btn')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-notifications-link')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-settings-link')).toHaveCount(0);
  await expect(appRail.getByTestId('rail-notifications-link')).toHaveCount(0);
  await expect(appRail.getByTestId('rail-settings-link')).toBeInViewport();
  // On /overview, only the vertical AppRail appears on the left (no duplicate desktop secondary sidebar, #10087).
  const sidebarWidth = () => desktopSidebar.boundingBox().then((box) => Math.round(box?.width ?? 0));
  await expect(desktopSidebar).toHaveCount(0);
  const toggleBtn = topBar.getByTestId('sidebar-toggle-btn');
  await expect(toggleBtn).toHaveCount(0);
  await expect(appRail.getByRole('link', { name: 'Chat' })).toBeVisible();
  await expect(appRail.getByRole('link', { name: 'Công việc' })).toBeVisible();
  // Model B1 default rail (#13691): daily collaboration apps + owner auto-pinned Finance -> divider -> Apps & AI;
  // other Business Domain Suites (CRM, Marketing, HRM, eSign, Analytics) start unpinned in the Hub.
  await expect(appRail.getByTestId('rail-apps-hub-divider')).toBeVisible();
  await expect(appRail.getByRole('link', { name: 'Finance' })).toBeVisible();
  await expect(appRail.getByTestId('rail-app-link-crm')).toHaveCount(0);
  await expect(appRail.getByTestId('rail-app-link-marketing')).toHaveCount(0);

  const switcherY = Math.round((await appRail.getByRole('link', { name: 'Finance' }).boundingBox())?.y ?? -1);
  const quickCreateX = Math.round((await topBar.getByTestId('shell-quick-capture-btn').boundingBox())?.x ?? -1);
  const topbarNotificationsX = Math.round((await topBar.getByTestId('topbar-notifications-link').boundingBox())?.x ?? -1);
  expect(topbarNotificationsX).toBeGreaterThan(quickCreateX);
  const railSettingsY = Math.round((await appRail.getByTestId('rail-settings-link').boundingBox())?.y ?? -1);

  // A deep link opens with its app selected in AppRail and its 224px contextual sidebar (#11740, #12674, #14472), keeping 0px chrome shift and no desktop collapse toggle.
  await page.goto(`/${slug}/journal`);
  await expect(topBar.getByTestId('topbar-vy-btn')).toBeInViewport();
  await expect(appRail.getByRole('link', { name: 'Finance' })).toBeVisible();
  await expect(toggleBtn).toHaveCount(0);
  await expect.poll(sidebarWidth).toBe(224);
  expect(Math.round((await appRail.getByRole('link', { name: 'Finance' }).boundingBox())?.y ?? -1)).toBe(switcherY);
  expect(Math.round((await topBar.getByTestId('shell-quick-capture-btn').boundingBox())?.x ?? -1)).toBe(quickCreateX);
  expect(Math.round((await topBar.getByTestId('topbar-notifications-link').boundingBox())?.x ?? -1)).toBe(topbarNotificationsX);
  expect(Math.round((await appRail.getByTestId('rail-settings-link').boundingBox())?.y ?? -1)).toBe(railSettingsY);
  await expect(sidebar.getByRole('link', { name: 'Sổ sách' })).toBeVisible();
  await expect(sidebar.getByRole('link', { name: 'Việc', exact: true })).toHaveCount(0);

  // Desktop secondary sidebar resizes via keyboard separator handle within bounds, persists, and resets on double-click (#14472).
  const resizeHandle = desktopSidebar.getByTestId('sidebar-resize-handle-shell-secondary');
  await expect(resizeHandle).toBeVisible();
  await resizeHandle.focus();
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(sidebarWidth).toBe(256);
  await page.reload();
  await expect.poll(sidebarWidth).toBe(256);
  await resizeHandle.dblclick();
  await expect.poll(sidebarWidth).toBe(224);

  // Pressing `[` on non-Messenger routes does not collapse the desktop secondary sidebar (#14472).
  const ledgerLink = sidebar.getByRole('link', { name: 'Sổ sách', exact: true });
  await ledgerLink.focus();
  await page.keyboard.press('[');
  await expect(ledgerLink).toBeVisible();
  await expect.poll(sidebarWidth).toBe(224);

  // Chat/Messenger is the only app keeping a desktop collapse toggle, `[` shortcut, and focus restoration (#14472).
  await page.goto(`/${slug}/messenger`);
  await page.waitForLoadState('networkidle');
  const msgCollapseBtn = page.getByTestId('messenger-sidebar-collapse');
  const msgExpandBtn = page.getByTestId('messenger-sidebar-expand');
  const msgSidebar = page.getByTestId('messenger-channel-sidebar');
  await expect(msgCollapseBtn).toBeVisible();
  await msgCollapseBtn.focus();
  await page.keyboard.press('Enter');
  await expect(msgSidebar).toBeHidden();
  await expect(msgExpandBtn).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(msgSidebar).toBeVisible();
  await expect(msgCollapseBtn).toBeFocused();
  await page.keyboard.press('[');
  await expect(msgSidebar).toBeHidden();
  await expect(msgExpandBtn).toBeFocused();
  await page.keyboard.press('[');
  await expect(msgSidebar).toBeVisible();
  await expect(msgCollapseBtn).toBeFocused();
  const msgComposer = page.getByTestId('messenger-composer-input');
  if ((await msgComposer.count()) > 0 && (await msgComposer.isVisible())) {
    await msgComposer.focus();
    await page.keyboard.press('[');
    await expect(msgComposer).toHaveValue('[');
    await expect(msgSidebar).toBeVisible();
  }
  await page.goto(`/${slug}/journal`);

  // On a 1366x768 laptop no app's menu scrolls.
  await page.setViewportSize({ width: 1366, height: 768 });
  const menuScrolls = () => desktopSidebar.locator('.overflow-y-auto').evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(await menuScrolls()).toBe(false);

  // Every screen of every app (including unpinned Business Suites in Apps & AI Hub), each opened from a fresh document so the listener sees its first render.
  const originUrl = new URL(page.url()).origin;
  const entryPaths = await collectAllAppEntryPaths(page);
  const links = new Set<string>();
  for (const entryPath of entryPaths) {
    await page.goto(`${originUrl}${entryPath}`);
    await page.waitForLoadState('networkidle');
    const urlPath = new URL(page.url()).pathname;
    const isRailOnlyRoute =
      urlPath.endsWith('/overview') ||
      urlPath.endsWith('/messenger') ||
      urlPath.endsWith('/vy') ||
      urlPath.endsWith('/notifications') ||
      urlPath.endsWith('/mail') ||
      urlPath.endsWith('/calendar') ||
      urlPath.endsWith('/meetings') ||
      urlPath.endsWith('/notes') ||
      urlPath.endsWith('/analytics');
    if (isRailOnlyRoute) {
      await expect(desktopSidebar).toHaveCount(0);
      links.add(urlPath);
      continue;
    }
    await expect.poll(sidebarWidth).toBe(224);
    await unfoldMore(desktopSidebar);
    for (const container of [topBar, desktopSidebar]) {
      for (const path of await container
        .getByRole('link')
        .evaluateAll((anchors) => anchors.filter((a) => (a as HTMLAnchorElement).origin === location.origin).map((a) => (a as HTMLAnchorElement).pathname))) {
        links.add(path);
      }
    }
  }
  expect(links.size).toBeGreaterThan(5);
  await page.setViewportSize({ width: 1280, height: 600 });
  for (const path of links) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    expect(await violations(), path).toEqual([]);
  }

  // Messenger UX & Dialog zero-shift regression checks (#13119) on desktop 1440px.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/${slug}/messenger`);
  await page.waitForLoadState('networkidle');
  await expect(desktopSidebar).toHaveCount(0);

  // Opening Create Channel <Dialog> produces 0px horizontal shift on #root and the topbar quick-create button.
  const measureShellGeometry = () =>
    page.evaluate(() => ({
      rootWidth: document.getElementById('root')?.getBoundingClientRect().width ?? 0,
      quickCreateX: Math.round(document.querySelector('[data-testid="shell-quick-capture-btn"]')?.getBoundingClientRect().x ?? -1),
    }));
  const beforeDialog = await measureShellGeometry();
  await page.getByTestId('messenger-new-chat-btn').click();
  await page.getByTestId('messenger-create-channel-btn').click();
  await expect(page.getByTestId('messenger-create-channel-dialog')).toBeVisible();
  const duringDialog = await measureShellGeometry();
  expect(Math.abs(duringDialog.rootWidth - beforeDialog.rootWidth)).toBeLessThanOrEqual(0.5);
  expect(duringDialog.quickCreateX).toBe(beforeDialog.quickCreateX);

  // Modern channel naming: natural names ("BD", "Kế toán"), case-insensitive duplicate rejection, DingTalk Chat filter & unified Cmd+K search (#13119, #13395).
  await page.getByTestId('messenger-create-channel-name').fill('BD');
  await page.getByTestId('messenger-create-channel-submit').click();
  await expect(page.getByTestId('messenger-create-channel-dialog')).toBeHidden();
  await page.getByTestId('messenger-new-chat-btn').click();
  await page.getByTestId('messenger-create-channel-btn').click();
  await page.getByTestId('messenger-create-channel-name').fill('bd');
  await page.getByTestId('messenger-create-channel-submit').click();
  await expect(page.getByTestId('messenger-create-channel-dialog')).toContainText('đã tồn tại');
  await page.getByTestId('messenger-create-channel-name').fill('Kế toán');
  await page.getByTestId('messenger-create-channel-submit').click();
  await expect(page.getByTestId('messenger-create-channel-dialog')).toBeHidden();
  await expect(page.getByTestId('messenger-channel-search')).toHaveCount(0);
  await page.getByTestId('messenger-chat-filter-trigger').click();
  await page.getByTestId('messenger-filter-option-group').click();
  await expect(page.getByTestId('messenger-channel-sidebar')).toContainText('Kế toán');
  await page.getByTestId('messenger-chat-filter-trigger').click();
  await page.getByTestId('messenger-filter-option-all').click();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox').fill('ke toan');
  await expect(page.getByRole('listbox')).toContainText('#Kế toán');
  await page.keyboard.press('Escape');

  // AppRail uses right-edge drag-resize handle instead of bottom collapse toggle (#13395).
  const railResizeHandle = appRail.getByTestId('app-rail-resize-handle');
  await expect(railResizeHandle).toBeVisible();
  await expect(railResizeHandle).toHaveAttribute('role', 'separator');
  await expect(appRail.getByRole('button', { name: /Mở rộng thanh ứng dụng|Thu gọn thanh ứng dụng/ })).toHaveCount(0);

  // Secondary/admin channel actions live inside the clean `...` overflow menu rather than cluttering the toolbar.
  await expect(page.getByTestId('messenger-channel-webhooks-trigger')).toHaveCount(0);
  await expect(page.getByTestId('messenger-channel-vy-packager-trigger')).toHaveCount(0);
  const channelMenuBtn = page.getByTestId('messenger-channel-actions-menu-trigger');
  await expect(channelMenuBtn).toBeVisible();
  await channelMenuBtn.click();
  await expect(page.getByTestId('messenger-channel-vy-packager-trigger')).toContainText('Tóm tắt thành công việc');
  await expect(page.getByTestId('messenger-channel-save-note-trigger')).toBeVisible();
  await expect(page.getByTestId('messenger-channel-webhooks-trigger')).toBeVisible();
  await page.keyboard.press('Escape');

  // Unified Apps & AI Hub (#13388): single rail-app-link-ai opens full-page /$slug/apps with search, pin/unpin, and org controls.
  const appsHubTrigger = appRail.getByTestId('rail-app-link-ai');
  await expect(appsHubTrigger).toBeVisible();
  await expect(appRail.getByTestId('rail-workplace-trigger')).toHaveCount(0);
  await appsHubTrigger.click();
  await expect(page).toHaveURL(/\/apps$/);
  await expect(appsHubTrigger).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('apps-hub-category-collaboration')).toBeVisible();
  await expect(page.getByTestId('apps-hub-category-growth')).toBeVisible();
  await expect(page.getByTestId('apps-hub-category-operations')).toBeVisible();
  // Note: `apps-hub-category-intelligence` only renders when the optional Analytics app is enabled for the org.
  await expect(page.getByTestId('apps-hub-pinned-strip')).toHaveCount(0);
  await expect(page.getByTestId('apps-hub-open-agents')).toHaveCount(0);
  // Owner/admin Setup links and module switches live inside the Manage slide-over drawer (#13777).
  const manageBtn = page.getByTestId('apps-hub-manage-trigger');
  await expect(manageBtn).toBeVisible();
  await manageBtn.click();
  await expect(page.getByTestId('apps-hub-manage-drawer')).toBeVisible();
  await expect(page.getByTestId('apps-hub-setup-finance')).toBeVisible();
  await page.getByTestId('apps-hub-manage-done').click();
  await expect(page.getByTestId('apps-hub-manage-drawer')).toBeHidden();

  // Instant Vietnamese diacritic-insensitive search inside full-page Apps Hub.
  const hubSearch = page.getByTestId('apps-hub-search');
  await hubSearch.fill('tai chinh');
  await expect(page.getByTestId('apps-hub-card-finance')).toBeVisible();
  await expect(page.getByTestId('apps-hub-card-crm')).toHaveCount(0);

  // Unpin Finance from AppRail, persist across reload with stable rail geometry, and show transient active slot on visit.
  const financePinToggle = page.getByTestId('apps-hub-pin-finance');
  await expect(financePinToggle).toHaveAttribute('aria-pressed', 'true');
  await financePinToggle.click();
  await expect(financePinToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(appRail.getByTestId('rail-app-link-finance')).toHaveCount(0);

  // Launch unpinned Finance directly from Apps Hub -> renders transient active slot on AppRail.
  await page.getByTestId('apps-hub-open-finance').click();
  await expect(page).toHaveURL(/\/accounting$/);
  await expect(appRail.getByTestId('rail-app-transient-finance')).toBeVisible();

  // Full page reload keeps Finance unpinned with transient active slot preserved synchronously.
  await page.reload();
  await expect(appRail.getByTestId('rail-app-link-finance')).toHaveCount(0);
  await expect(appRail.getByTestId('rail-app-transient-finance')).toBeVisible();

  // Leaving Finance to Vy removes the transient slot cleanly.
  await appRail.getByTestId('rail-vy-link').click();
  await expect(page).toHaveURL(/\/vy$/);
  await expect(appRail.getByTestId('rail-app-transient-finance')).toHaveCount(0);

  // Reset default from Manage drawer restores Finance to AppRail.
  await appsHubTrigger.click();
  await expect(page).toHaveURL(/\/apps$/);
  await page.getByTestId('apps-hub-manage-trigger').click();
  await page.getByTestId('apps-hub-reset-rail').click();
  await expect(appRail.getByTestId('rail-app-link-finance')).toBeVisible();
  await page.getByTestId('apps-hub-manage-done').click();

  // Re-unpin one app right before logout so we verify clearShellChromeCache wipes rail prefs and preset markers on sign-out.
  await page.getByTestId('apps-hub-pin-finance').click();

  // Back to the home screen: some linked screens have their own layout without this sidebar.
  await page.goto('/');
  await account.click();
  await appRail.getByRole('button', { name: 'Đăng xuất', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  const remainingRailKeys = await page.evaluate(() =>
    Object.keys(window.localStorage).filter(
      (k) =>
        k.startsWith('ludy-app-rail-hidden:') ||
        k.startsWith('ludy-app-rail-v2-migrated:') ||
        k.startsWith('ludy-app-rail-b1-preset:'),
    ),
  );
  expect(remainingRailKeys).toEqual([]);
});


test.describe('at phone width', () => {
  test.use({ viewport: { width: 360, height: 780 } });

  test('the Social home fits its tab row at 360px with no horizontal scroll (#1043)', async ({ page }) => {
    await signInNewUser(page, newEmail('layout-social'));
    const slug = await createOrg(page, 'Công ty Màn hình hẹp');
    await page.goto(`/${slug}/social/channels`);
    await connectSandboxChannel(page, 'Trang Màn Hình Hẹp');
    await page.goto(`/${slug}/social`);
    // Six status tabs and three views, not ten tabs (#3655); the photo library and the figures are in the tools menu.
    const tabs = page.getByRole('tab');
    await expect(tabs).toHaveCount(6);
    await expect(page.getByRole('button', { name: 'Công cụ' })).toBeVisible();
    await expect(page.getByRole('radiogroup', { name: 'Cách xem bài' }).getByRole('radio')).toHaveCount(3);
    // The header is the tools menu and "Soạn bài", on one row at this width (#3655: no more than two rows on a phone).
    const header = await Promise.all([page.getByRole('button', { name: 'Công cụ' }), page.getByRole('link', { name: 'Soạn bài' }).first()].map((b) => b.evaluate((el) => el.getBoundingClientRect().top)));
    expect(Math.abs((header[0] ?? 0) - (header[1] ?? 0))).toBeLessThan(8);
    // Every tab lies inside the screen, without scrolling the page or the tab row.
    for (const box of await tabs.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as { left: number; right: number }))) {
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(360);
    }
    const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth, tabs: document.querySelector('[role="tablist"]')?.scrollWidth ?? 0 }));
    expect(widths.page).toBeLessThanOrEqual(widths.view);
    expect(widths.tabs).toBeLessThanOrEqual(widths.view);
  });

  // The phone's menu (#1245): a drawer with the app switcher (#1528) and the current app's menu, which stays open when
  // the app changes and closes after a screen's link, on Esc, and on its backdrop.
  test('the menu button opens a drawer with the app switcher, and it closes after navigating or on Esc (#1245)', async ({ page }) => {
    await signInNewUser(page, newEmail('layout-drawer'));
    await createOrg(page, 'Công ty Menu điện thoại');
    const open = page.getByRole('button', { name: 'Mở menu' });
    // The header (#3588): the menu button and the search are 44px, the search is an icon, and the org's name has room.
    for (const control of [open, page.getByTestId('phone-search')]) expect((await control.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByTestId('phone-search')).toHaveText('');
    await open.click();
    const drawer = page.getByRole('dialog', { name: 'Menu chính' });
    // The overview shows the rail and no app menu (#3588); the app's menu comes with the app.
    await expect(drawer.getByRole('link', { name: 'Finance', exact: true })).toBeVisible();
    await expect(drawer.getByRole('link', { name: 'Việc', exact: true })).toHaveCount(0);
    await drawer.getByRole('link', { name: 'Công việc', exact: true }).click();
    await expect(drawer.getByRole('region', { name: 'Ludy Công việc' }).getByRole('link', { name: 'Việc', exact: true })).toBeVisible();
    
    // Switch to Tài chính via the bottom AppRail
    
    await drawer.getByRole('link', { name: 'Finance', exact: false }).click();
    
    await expect(page).toHaveURL(/\/accounting$/);
    // Tài chính is one group of job-named items, with Hàng hóa and Sổ sách folded under "Thêm" (lean nav F2, #4792).
    const jobs = drawer.getByRole('region', { name: 'Ludy Tài chính' });
    await expect(jobs.getByRole('link', { name: 'Bán hàng', exact: true })).toBeVisible();
    await expect(jobs.getByRole('link', { name: 'Thuế', exact: true })).toBeVisible();
    const more = drawer.getByRole('button', { name: 'Thêm', exact: true });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    expect((await more.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    // The drawer scrolls as one column (#3588): the last item of Tài chính is reachable, and nothing scrolls inside the nav but the nav.
    const books = drawer.getByRole('link', { name: 'Sổ sách', exact: true });
    await books.scrollIntoViewIfNeeded();
    await expect(books).toBeInViewport();
    const nestedScrollers = await drawer.evaluate(
      (root) =>
        [...root.querySelectorAll('*')].filter((el) => {
          const overflow = getComputedStyle(el).overflowY;
          return (overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight + 1;
        }).length,
    );
    expect(nestedScrollers).toBeLessThanOrEqual(1);
    await expect(drawer.getByRole('button', { name: /^Tài khoản:/ })).toBeVisible();
    await books.click();
    await expect(page).toHaveURL(/\/journal$/);
    await expect(drawer).toBeHidden();

    await open.click();
    await expect(drawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(open).toBeFocused();

    // A tap beside the drawer, on the backdrop, closes it too.
    await open.click();
    await page.mouse.click(350, 400);
    await expect(drawer).toBeHidden();

    // Mobile Apps & AI Hub (#13388): navigates directly from NavDrawer rail-app-link-ai to /$slug/apps with >= 44px targets and zero horizontal overflow.
    await open.click();
    await expect(drawer).toBeVisible();
    const mobileAppsHubTrigger = drawer.getByTestId('rail-app-link-ai');
    await expect(mobileAppsHubTrigger).toBeVisible();
    expect((await mobileAppsHubTrigger.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await mobileAppsHubTrigger.click();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(/\/apps$/);
    for (const control of [
      page.getByTestId('apps-hub-search'),
      page.getByTestId('apps-hub-open-finance'),
      page.getByTestId('apps-hub-pin-finance'),
    ]) {
      expect((await control.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    );
    expect(mobileOverflow).toBe(true);
    await page.getByTestId('apps-hub-open-finance').click();
    await expect(page).toHaveURL(/\/accounting$/);
  });
});
