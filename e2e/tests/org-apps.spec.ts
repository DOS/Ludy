// SPDX-License-Identifier: AGPL-3.0-only
// Apps "Quản lý ứng dụng" drawer (#14097, moved from Settings -> Apps; ADR-0053, slice d of #3307): an owner starts with every app on, switches Social off after the confirmation, and its screen no longer opens
// (the address goes to the overview, as for an app the deployment leaves out); switching it back on opens it again. The AI coworker here: none acts, every change is a person's.
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signUp } from '../lib/session.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';

// The receiving tab's stream is up before the owner changes anything: a hint sent before it subscribed would never reach it.
const streamUp = (page: Page) => page.waitForResponse((r) => /\/api\/stream(\?|$)/.test(r.url()) && !r.url().includes('/tickets'));

test('an owner switches Social off and on again from Apps -> Manage', async ({ page }) => {
  await signUp(page, newEmail('org-apps'));
  const slug = await createOrg(page, 'Công ty chọn ứng dụng');
  await page.goto(`/${slug}/apps`);
  await page.getByTestId('apps-hub-manage-trigger').click();
  await expect(page.getByTestId('apps-hub-manage-drawer')).toBeVisible();

  const social = page.getByTestId('org-app-social');
  const socialSwitch = social.getByRole('switch', { name: 'Bật hoặc tắt Hộp thư & Bài đăng' });
  const financeSwitch = page.getByTestId('org-app-finance').getByRole('switch', { name: 'Bật hoặc tắt Finance' });
  await expect(social).toBeVisible();
  await expect(socialSwitch).toBeChecked();
  await expect(financeSwitch).toBeChecked();

  // Wait for the slide-in drawer transition (--motion-duration-sheet) to settle so sequential boundingBox() calls read the same frame.
  await waitForMotionSettled(page);

  // Separated app blocks, aligned right-column switches (#4508, #13691, #14097).
  const notesRowBox = await page.getByTestId('org-app-notes').boundingBox();
  const financeRowBox = await page.getByTestId('org-app-finance').boundingBox();
  const financeSwitchBox = await financeSwitch.boundingBox();
  const socialSwitchBox = await socialSwitch.boundingBox();
  expect(notesRowBox).not.toBeNull();
  expect(financeRowBox).not.toBeNull();
  expect(financeSwitchBox).not.toBeNull();
  expect(socialSwitchBox).not.toBeNull();
  expect(financeRowBox!.y).toBeGreaterThan(notesRowBox!.y + notesRowBox!.height);
  expect(Math.abs(financeSwitchBox!.x - socialSwitchBox!.x)).toBeLessThanOrEqual(1);

  // Turning off via keyboard asks first and says what is kept.
  await socialSwitch.focus();
  await page.keyboard.press('Space');
  const dialog = page.getByRole('dialog').filter({ hasText: 'Tắt Hộp thư & Bài đăng?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Dữ liệu được giữ nguyên')).toBeVisible();
  await dialog.getByRole('button', { name: 'Giữ nguyên' }).click();
  await expect(socialSwitch).toBeChecked();

  await socialSwitch.click();
  await page.getByRole('dialog').filter({ hasText: 'Tắt Hộp thư & Bài đăng?' }).getByRole('button', { name: 'Xác nhận tắt' }).click();
  await expect(page.getByRole('dialog').filter({ hasText: 'Tắt Hộp thư & Bài đăng?' })).toBeHidden();
  await expect(social.getByText('Đã tắt')).toBeVisible();
  await expect(socialSwitch).not.toBeChecked();

  // Wait for the confirm dialog close and switch thumb transition to settle before re-measuring the switch column.
  await waitForMotionSettled(page);

  // The status badge sits to the left of the switch without shifting the switch column (measure both together after dialog closes).
  const financeSwitchOffBox = await financeSwitch.boundingBox();
  const socialSwitchOffBox = await socialSwitch.boundingBox();
  expect(financeSwitchOffBox).not.toBeNull();
  expect(socialSwitchOffBox).not.toBeNull();
  expect(Math.abs(financeSwitchOffBox!.x - socialSwitchOffBox!.x)).toBeLessThanOrEqual(1);

  // On a phone viewport, switches meet the 44px touch target without horizontal overflow.
  const desktopViewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 780 });
  const mobileSwitchBox = await socialSwitch.boundingBox();
  expect(mobileSwitchBox).not.toBeNull();
  expect(mobileSwitchBox!.height).toBeGreaterThanOrEqual(44);
  expect(mobileSwitchBox!.width).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (desktopViewport) await page.setViewportSize(desktopViewport);

  // The screen does not open for anyone in the company: the address goes to the overview.
  await page.goto(`/${slug}/social`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/vy$`));

  // Back on via legacy /settings/apps redirect -> /apps?manage=1 drawer.
  await page.goto(`/${slug}/settings/apps`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/apps\\?manage=1$`));
  await page.getByTestId('org-app-social').getByRole('switch').click();
  await expect(page.getByTestId('org-app-social').getByRole('switch')).toBeChecked();
  await page.goto(`/${slug}/social`);
  await expect(page).toHaveURL(new RegExp(`/${slug}/social`));
  // The screen is there, not a loading or an error state: Marketing is active in the App Switcher and the Social page shows its own heading and (i) info trigger.
  await expect(page.getByRole('navigation', { name: 'Ứng dụng' }).getByRole('link', { name: /Marketing/ })).toBeVisible();
  await expect(page.getByRole('main').getByRole('heading', { name: 'Bài đăng' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'Bài đăng' })).toBeVisible();
});

// Another open tab of the same company follows within seconds, through the stream: a screen of the app that was switched off goes to the overview.
test('an open screen of an app goes to the overview when the owner switches the app off in another tab', async ({ page, context }) => {
  await signUp(page, newEmail('org-apps-live'));
  const slug = await createOrg(page, 'Công ty hai thẻ');
  const other = await context.newPage();
  const up = streamUp(other);
  await other.goto(`/${slug}/social`);
  await expect(other).toHaveURL(new RegExp(`/${slug}/social`));
  await up;

  await page.goto(`/${slug}/apps?manage=1`);
  await page.getByTestId('org-app-social').getByRole('switch').click();
  await page.getByRole('dialog').filter({ hasText: 'Tắt Hộp thư & Bài đăng?' }).getByRole('button', { name: 'Xác nhận tắt' }).click();
  await expect(page.getByTestId('org-app-social').getByText('Đã tắt')).toBeVisible();

  await expect(other).toHaveURL(new RegExp(`/${slug}/vy$`), { timeout: 15_000 });
});

// A screen that stays is rendered again, not rebuilt: what its user has typed is kept while its app list changes.
test('the Settings of another open tab drops the cards of an app that was switched off, and keeps what is typed in its own field', async ({ page, context }) => {
  await signUp(page, newEmail('org-apps-rerender'));
  const slug = await createOrg(page, 'Công ty giữ nội dung');
  const other = await context.newPage();
  const up = streamUp(other);
  // The members tab holds the approval rule, a finance card, and the invite form.
  await other.goto(`/${slug}/settings/members`);
  await expect(other.getByText('Nhắc duyệt đề xuất').first()).toBeVisible();
  // Typed into a field the screen itself owns (the invite form's email), not sent.
  await other.getByRole('button', { name: 'Mời thành viên' }).click();
  await other.getByPlaceholder('email@congty.vn').fill('dang-go-do@example.test');
  await up;

  await page.goto(`/${slug}/apps?manage=1`);
  await page.getByTestId('org-app-finance').getByRole('switch').click();
  await page.getByRole('dialog').filter({ hasText: 'Tắt Finance?' }).getByRole('button', { name: 'Xác nhận tắt' }).click();
  await expect(page.getByTestId('org-app-finance').getByText('Đã tắt')).toBeVisible();

  // Finance's cards (the approval rule with its reminders) are gone from the other tab, and the typed text is still there: the screen was rendered again, not rebuilt.
  await expect(other.getByText('Nhắc duyệt đề xuất')).toHaveCount(0, { timeout: 15_000 });
  await expect(other.getByPlaceholder('email@congty.vn')).toHaveValue('dang-go-do@example.test');
});
