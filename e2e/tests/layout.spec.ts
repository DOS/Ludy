// The desktop sidebar on a short window (#516): its footer (sign out, the account menu) and the app switcher's foot
// (Settings) stay in view, and the Social home at phone width (#1043). The sidebar sticks to the top at the window's
// height, so a footer below the fold could never be scrolled to. Each app's menu fits a 1366x768 laptop without
// scrolling, and a deep link opens with its app selected (#1528). The same session walks every screen of every app
// under Trusted Types (#681) and expects no CSP violation; it shares this spec's sign-up because every spec draws on
// one sign-up budget (auth-rate-limits.spec.ts).
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { collectCspViolations } from '../lib/csp.ts';
import { confirmUnverifiedSignature } from '../lib/inbox.ts';
import { createOrg, newEmail, signInNewUser, signUp } from '../lib/session.ts';
import { connectSandboxChannel } from '../lib/social-channels.ts';
import { nextTotp } from '../lib/totp.ts';

test.use({ viewport: { width: 1280, height: 600 } });

// The landmark and heading rules of axe (best-practice): one <main>, all content inside a landmark, landmarks told apart,
// one h1, and no heading that skips a level.
const STRUCTURE_RULES = ['landmark-one-main', 'region', 'landmark-unique', 'page-has-heading-one', 'heading-order'];

// The e-invoice the Inbox specs upload, and its parties (synthetic tax codes, checksum-invalid on purpose, #157).
const INVOICE = fileURLToPath(new URL('../../apps/extract/test/fixtures/einvoice-basic.xml', import.meta.url));
const SELLER_TAX_CODE = '0101234564';
const BUYER = 'CÔNG TY CỔ PHẦN NGƯỜI MUA MẪU';

test('the top bar and sidebar stay fixed without vertical icon shift, and each app has its own short menu', async ({ page }) => {
  const violations = await collectCspViolations(page);
  await signUp(page, newEmail('layout'));
  const slug = await createOrg(page, 'Công ty Màn hình nhỏ');
  const topBar = page.getByRole('banner');
  const sidebar = page.getByRole('complementary');
  const desktopSidebar = page.getByTestId('desktop-sidebar');
  const account = topBar.getByRole('button', { name: /^Tài khoản:/ });
  await expect(account).toBeInViewport();
  await expect(topBar.getByTestId('topbar-home-link')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-search-btn')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-vy-btn')).toBeInViewport();
  await expect(topBar.getByTestId('shell-quick-capture-btn')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-notifications-link')).toBeInViewport();
  await expect(topBar.getByTestId('topbar-settings-link')).toHaveCount(0);
  await expect(desktopSidebar.getByTestId('rail-settings-link')).toBeInViewport();
  // A new org opens on the overview with the unified 240px single-column sidebar (#7972).
  const sidebarWidth = () => desktopSidebar.boundingBox().then((box) => Math.round(box?.width ?? 0));
  await expect.poll(sidebarWidth).toBe(240);
  const toggleBtn = topBar.getByTestId('sidebar-toggle-btn');
  await expect(toggleBtn).toBeVisible();
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(sidebar.getByTestId('app-switcher-trigger')).toBeVisible();
  await expect(sidebar.getByRole('list', { name: 'Ứng dụng' })).toBeVisible();
  await expect(sidebar.getByRole('link', { name: 'Việc', exact: true })).toHaveCount(0);
  await expect(sidebar.getByRole('list', { name: 'Ứng dụng' }).locator('[aria-current="true"]')).toHaveCount(0);

  const switcherY = Math.round((await desktopSidebar.getByTestId('app-switcher-trigger').boundingBox())?.y ?? -1);
  const notificationsLinkX = Math.round((await topBar.getByTestId('topbar-notifications-link').boundingBox())?.x ?? -1);
  const railSettingsY = Math.round((await desktopSidebar.getByTestId('rail-settings-link').boundingBox())?.y ?? -1);

  // A deep link opens with its app selected in the App Switcher, keeping the exact 240px sidebar width and 0px chrome shift.
  await page.goto(`/o/${slug}/journal`);
  await expect(desktopSidebar.getByTestId('app-switcher-trigger')).toContainText('Tài chính');
  await expect.poll(sidebarWidth).toBe(240);
  expect(Math.round((await desktopSidebar.getByTestId('app-switcher-trigger').boundingBox())?.y ?? -1)).toBe(switcherY);
  expect(Math.round((await topBar.getByTestId('topbar-notifications-link').boundingBox())?.x ?? -1)).toBe(notificationsLinkX);
  expect(Math.round((await desktopSidebar.getByTestId('rail-settings-link').boundingBox())?.y ?? -1)).toBe(railSettingsY);
  await expect(sidebar.getByRole('link', { name: 'Sổ sách' })).toBeVisible();
  await expect(sidebar.getByRole('link', { name: 'Việc', exact: true })).toHaveCount(0);

  // Pressing `[` while focus sits inside the sidebar collapses to 0px and restores focus to sidebar-toggle-btn instead of dropping to body.
  const ledgerLink = sidebar.getByRole('link', { name: 'Sổ sách', exact: true });
  await ledgerLink.focus();
  await page.keyboard.press('[');
  await expect(sidebar.getByRole('link', { name: 'Sổ sách' })).toHaveCount(0);
  await expect.poll(sidebarWidth).toBe(0);
  await expect(toggleBtn).toBeFocused();
  await page.keyboard.press('[');
  await expect(ledgerLink).toBeVisible();
  await expect.poll(sidebarWidth).toBe(240);

  // Activating the collapse toggle keeps keyboard focus on the toggle button and persists across reload (#4519, #7972).
  await toggleBtn.focus();
  await page.keyboard.press('Enter');
  await expect(sidebar.getByRole('link', { name: 'Sổ sách' })).toHaveCount(0);
  await expect.poll(sidebarWidth).toBe(0);
  await expect(toggleBtn).toBeFocused();
  await page.reload();
  await expect.poll(sidebarWidth).toBe(0);
  // `[` inside an input field does not toggle the sidebar.
  await page.goto(`/o/${slug}/my-work`);
  const quickInput = page.getByRole('textbox', { name: 'Thêm việc, Enter để lưu' });
  await quickInput.focus();
  await page.keyboard.press('[');
  await expect(quickInput).toHaveValue('[');
  await expect.poll(sidebarWidth).toBe(0);
  await quickInput.evaluate((el) => (el as HTMLElement).blur());
  await page.keyboard.press('[');
  await expect(desktopSidebar.getByRole('link', { name: 'Việc', exact: true })).toBeVisible();
  await expect.poll(sidebarWidth).toBe(240);
  await page.goto(`/o/${slug}/journal`);

  // On a 1366x768 laptop no app's menu scrolls.
  await page.setViewportSize({ width: 1366, height: 768 });
  const menuScrolls = () => desktopSidebar.locator('.overflow-y-auto').evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(await menuScrolls()).toBe(false);

  // Every screen of every app, each opened from a fresh document so the listener sees its first render.
  const links = new Set<string>();
  const switcherTrigger = desktopSidebar.getByTestId('app-switcher-trigger');
  await switcherTrigger.click();
  const switcherPopover = page.getByTestId('app-switcher-popover');
  await expect(switcherPopover).toBeVisible();
  const appCount = await switcherPopover.getByRole('link').count();
  expect(appCount).toBeGreaterThan(1);
  await page.keyboard.press('Escape');
  for (let i = 0; i < appCount; i++) {
    await switcherTrigger.click();
    await expect(switcherPopover).toBeVisible();
    const link = switcherPopover.getByRole('link').nth(i);
    await link.click();
    await page.waitForLoadState('networkidle');
    await expect.poll(sidebarWidth).toBe(240);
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

  // Back to the home screen: some linked screens have their own layout without this sidebar.
  await page.goto('/');
  await account.click();
  await topBar.getByRole('button', { name: 'Đăng xuất', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
});

// An app's folded "Thêm" group (lean nav F2, #4792) holds screens too (Hàng hóa, Sổ sách): unfold it so the walk sees them.
async function unfoldMore(sidebar: Locator): Promise<void> {
  const more = sidebar.getByRole('button', { name: 'Thêm', exact: true });
  if ((await more.count()) > 0 && (await more.getAttribute('aria-expanded')) === 'false') await more.click();
}

// The paths of every app's menu, gathered at desktop width where the sidebar shows: the app's own screens only, since
// the sidebar also links out (the support address).
async function appScreens(page: Page): Promise<string[]> {
  const topBar = page.getByRole('banner');
  const sidebar = page.getByRole('complementary');
  const switcherTrigger = sidebar.getByTestId('app-switcher-trigger');
  const switcherPopover = page.getByTestId('app-switcher-popover');
  const links = new Set<string>();
  // The switcher fills once the org and its modules load: count only then, or a slow load counts none.
  await switcherTrigger.click();
  await expect(switcherPopover.getByRole('link').nth(1)).toBeVisible();
  const appCount = await switcherPopover.getByRole('link').count();
  expect(appCount).toBeGreaterThan(1);
  await page.keyboard.press('Escape');
  for (let i = 0; i < appCount; i++) {
    await switcherTrigger.click();
    await expect(switcherPopover).toBeVisible();
    await switcherPopover.getByRole('link').nth(i).click();
    await page.waitForLoadState('networkidle');
    await unfoldMore(sidebar);
    for (const container of [topBar, sidebar]) {
      const paths = await container
        .getByRole('link')
        .evaluateAll((anchors) => anchors.filter((a) => (a as HTMLAnchorElement).origin === location.origin).map((a) => (a as HTMLAnchorElement).pathname));
      for (const path of paths) links.add(path);
    }
  }
  expect(links.size).toBeGreaterThan(5);
  return [...links];
}

// Opens each path from a fresh document at 360px, in light and dark, and returns what fails (DESIGN.md §7 and §10): a
// page that scrolls sideways, a serious or critical violation of the WCAG 2.2 AA rules, and any landmark or heading
// order violation.
async function phoneWidthProblems(page: Page, paths: readonly string[]): Promise<string[]> {
  await page.setViewportSize({ width: 360, height: 780 });
  const problems: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    // The theme the app reads at load (lib/theme.ts), from this browser only.
    await page.evaluate((value) => localStorage.setItem('ludy-theme', value), theme);
    for (const path of paths) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
      const widths = await page.evaluate(() => ({ page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth }));
      if (widths.page > widths.view) problems.push(`${theme} ${path}: scrolls sideways (${widths.page}px in ${widths.view}px)`);
      const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
      for (const v of scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')) {
        problems.push(`${theme} ${path}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
      }
      // Landmarks and heading order (DESIGN.md §7, #1593): axe files these under best-practice, not WCAG, so they are
      // asked for by id, and any violation counts whatever its impact.
      const structure = await new AxeBuilder({ page }).withRules(STRUCTURE_RULES).analyze();
      for (const v of structure.violations) problems.push(`${theme} ${path}: ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`);
    }
  }
  return problems;
}

// Every sidebar screen at phone width, in both themes (#1517; DESIGN.md §7 and §10): the page never scrolls sideways,
// and axe finds no serious or critical violation of the WCAG 2.2 AA rules. Each screen is opened from a fresh document.
// Its own user, created confirmed without the sign-up form, so it draws nothing from the sign-up budget.
test('every sidebar screen fits 360px with no horizontal scroll and passes an axe scan, in light and dark (#1517)', async ({ page }) => {
  test.setTimeout(300_000);
  await signInNewUser(page, newEmail('layout-a11y'));
  await createOrg(page, 'Công ty Kiểm tra truy cập');
  expect(await phoneWidthProblems(page, await appScreens(page))).toEqual([]);
});

// The same walk on an org with data (#1572), so what a screen shows only then (table rows, badges, a proposal's detail,
// a post's channels) is scanned too. The data comes through the app, as a user makes it: an approved sale e-invoice,
// whose buyer becomes a customer, and a Social post waiting for review on the sandbox channel. Their detail pages join
// the sidebar's screens.
test('every sidebar screen and the detail pages pass the 360px and axe walk on an org with data (#1572)', async ({ page }) => {
  test.setTimeout(360_000);
  await signInNewUser(page, newEmail('layout-a11y-data'));
  const slug = await createOrg(page, 'Công ty Có dữ liệu');
  const details: string[] = [];
  const problems: string[] = [];

  await test.step('make the org the invoice seller, so the invoice is a sale and its buyer a customer', async () => {
    await page.getByRole('navigation').getByRole('link', { name: 'Cài đặt', exact: true }).click();
    await page.getByRole('button', { name: 'Nhập', exact: true }).click();
    const taxForm = page.getByRole('form', { name: 'Mã số thuế' });
    await taxForm.getByLabel('Mã số thuế').fill(SELLER_TAX_CODE);
    await taxForm.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('definition').getByText(SELLER_TAX_CODE, { exact: true })).toBeVisible();
  });

  await test.step('upload the e-invoice, walk the Inbox and the proposal while it waits, and approve it with a second factor', async () => {
    await page.goto(`/o/${slug}/inbox`);
    await page.locator('input[type=file]').setInputFiles(INVOICE);
    const proposal = page.getByRole('row').filter({ has: page.getByRole('link', { name: BUYER }) });
    await expect(proposal).toBeVisible({ timeout: 60_000 });
    await proposal.getByRole('link', { name: BUYER }).click();
    const detail = new URL(page.url()).pathname;
    details.push(detail);
    // Pending, the list has its row and the detail its checks and approve controls: walked now, before approving.
    problems.push(...(await phoneWidthProblems(page, [`/o/${slug}/inbox`, detail])));
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(detail);
    await confirmUnverifiedSignature(page);
    await page.getByRole('button', { name: 'Duyệt và ghi sổ' }).click();
    await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
    const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
    await page.getByLabel('Mã xác thực').fill((await nextTotp(secret)).code);
    await page.getByRole('button', { name: 'Xác nhận' }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/inbox$`));
    await expect(page.getByText('Không có đề xuất nào chờ duyệt')).toBeVisible();
    // Its buyer is now a customer.
    await page.goto(`/o/${slug}/customers`);
    await expect(page.getByRole('row').filter({ hasText: BUYER })).toBeVisible();
  });

  await test.step('connect the sandbox channel and submit a post for review', async () => {
    await page.goto(`/o/${slug}/social`);
    await page.getByRole('link', { name: 'Kết nối kênh' }).first().click();
    await connectSandboxChannel(page, 'Fanpage Kiểm tra');
    await page.getByRole('link', { name: 'Về Bài đăng' }).click();
    await page.getByRole('link', { name: 'Soạn bài' }).first().click();
    await page.getByLabel('Nội dung chung').fill('Khai trương chi nhánh mới, giảm 10% tuần đầu.');
    await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
    await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
    await expect(page.getByText('Chờ duyệt', { exact: true })).toBeVisible();
    details.push(new URL(page.url()).pathname);
  });

  // The approved proposal's tab, and the ledger and VAT screens on the invoice's month (September 2026): they open on
  // the month before today by default, which holds the invoice only while that is September.
  details.push(
    `/o/${slug}/inbox?status=executed`,
    // The activity log as the approved proposal's link opens it (#1445): the screen is not in the sidebar.
    `/o/${slug}/audit?targetId=${details[0]?.split('/').pop() ?? ''}`,
    `/o/${slug}/ledger?period=2026-09`,
    `/o/${slug}/ledger?period=2026-09&report=parties`,
    `/o/${slug}/vat?period=2026-09`,
  );
  await page.goto(`/o/${slug}/inbox`);
  problems.push(...(await phoneWidthProblems(page, [...(await appScreens(page)), ...details])));
  expect(problems).toEqual([]);
});

// The agents screen of an org with two legal entities (#1763): its owner gets the legal-entity pickers (the new
// position's and the next installed agent's, both open on the default entity's checkbox), and the screen still fits
// 360px and passes the axe scan, in light and dark.
test('the agents screen with its legal-entity pickers passes the 360px and axe walk (#1763)', async ({ page }) => {
  test.setTimeout(120_000);
  await signInNewUser(page, newEmail('layout-a11y-entities'));
  const slug = await createOrg(page, 'Công ty Hai pháp nhân');
  await page.getByRole('navigation').getByRole('link', { name: 'Cài đặt', exact: true }).click();
  await page.getByRole('button', { name: 'Thêm pháp nhân' }).click();
  const add = page.getByRole('form', { name: 'Thêm pháp nhân' });
  await add.getByLabel('Tên pháp nhân').fill('Chi nhánh Đà Nẵng');
  await add.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(page.getByRole('main').getByText('Chi nhánh Đà Nẵng').first()).toBeVisible();
  await page.goto(`/o/${slug}/agents`);
  await page.getByRole('tab', { name: 'Sơ đồ & Quyền hạn' }).click();
  // Add position is a dialog behind a button (#3608); its options hold the entity picker.
  await page.getByRole('main').getByRole('button', { name: 'Thêm vị trí' }).click();
  const addPosition = page.getByRole('dialog', { name: 'Thêm vị trí' });
  await addPosition.getByRole('button', { name: 'Tùy chọn khác' }).click();
  await expect(addPosition.getByRole('group', { name: 'Pháp nhân', exact: true })).toBeVisible();
  // Both pickers start on the default entity: the new branch is not chosen in either.
  const branch = page.getByRole('checkbox', { name: 'Chi nhánh Đà Nẵng' });
  await expect(branch.first()).toBeVisible();
  for (const box of await branch.all()) await expect(box).not.toBeChecked();
  expect(await phoneWidthProblems(page, [`/o/${slug}/agents`])).toEqual([]);
});

// The Social home's tabs at phone width (#1043): they wrap inside the screen, and the page never scrolls sideways.
// Its own user, created confirmed without the sign-up form, so it draws nothing from the sign-up budget.
test.describe('at phone width', () => {
  test.use({ viewport: { width: 360, height: 780 } });

  test('the Social home fits its tab row at 360px with no horizontal scroll (#1043)', async ({ page }) => {
    await signInNewUser(page, newEmail('layout-social'));
    const slug = await createOrg(page, 'Công ty Màn hình hẹp');
    await page.goto(`/o/${slug}/social/channels`);
    await connectSandboxChannel(page, 'Trang Màn Hình Hẹp');
    await page.goto(`/o/${slug}/social`);
    // Six status tabs and three views, not ten tabs (#3655); the photo library and the figures are in the tools menu.
    const tabs = page.getByRole('tab');
    await expect(tabs).toHaveCount(6);
    await expect(page.getByRole('button', { name: 'Công cụ' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Cách xem bài' }).getByRole('button')).toHaveCount(3);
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
    await expect(drawer.getByRole('link', { name: 'Tài chính', exact: true })).toBeVisible();
    await expect(drawer.getByRole('link', { name: 'Việc', exact: true })).toHaveCount(0);
    await drawer.getByRole('link', { name: 'Cộng tác', exact: true }).click();
    await expect(drawer.getByRole('region', { name: 'Ludy Cộng tác' }).getByRole('link', { name: 'Việc', exact: true })).toBeVisible();
    await drawer.getByTestId('app-switcher-trigger').click();
    await page.getByTestId('app-switcher-popover').getByRole('link', { name: 'Tài chính', exact: true }).click();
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
  });
});
