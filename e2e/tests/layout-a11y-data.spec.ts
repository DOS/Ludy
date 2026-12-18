// SPDX-License-Identifier: AGPL-3.0-only
// The desktop sidebar on a short window (#516): its footer (sign out, the account menu) and the app switcher's foot
// (Settings) stay in view, and the Social home at phone width (#1043). The sidebar sticks to the top at the window's
// height, so a footer below the fold could never be scrolled to. Each app's menu fits a 1366x768 laptop without
// scrolling, and a deep link opens with its app selected (#1528). The same session walks every screen of every app
// under Trusted Types (#681) and expects no CSP violation; it shares this spec's sign-up because every spec draws on
// one sign-up budget (auth-rate-limits.spec.ts).
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { confirmUnverifiedSignature } from '../lib/inbox.ts';
import { connectSandboxChannel } from '../lib/social-channels.ts';
import { nextTotp } from '../lib/totp.ts';

test.use({ viewport: { width: 1280, height: 600 } });


// The e-invoice the Inbox specs upload, and its parties (synthetic tax codes, checksum-invalid on purpose, #157).
const INVOICE = fileURLToPath(new URL('../../apps/extract/test/fixtures/einvoice-basic.xml', import.meta.url));
const SELLER_TAX_CODE = '0101234564';
const BUYER = 'CÔNG TY CỔ PHẦN NGƯỜI MUA MẪU';

import { appScreens, phoneWidthProblems } from '../lib/layout-helpers.ts';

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
    await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Cài đặt', exact: true }).click();
    await page.getByRole('button', { name: 'Nhập', exact: true }).click();
    const taxForm = page.getByRole('form', { name: 'Mã số thuế' });
    await taxForm.getByLabel('Mã số thuế').fill(SELLER_TAX_CODE);
    await taxForm.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('definition').getByText(SELLER_TAX_CODE, { exact: true })).toBeVisible();
  });

  await test.step('upload the e-invoice, walk the Inbox and the proposal while it waits, and approve it with a second factor', async () => {
    await page.goto(`/${slug}/inbox`);
    await page.locator('input[type=file]').setInputFiles(INVOICE);
    const proposal = page.getByRole('row').filter({ has: page.getByRole('link', { name: BUYER }) });
    await expect(proposal).toBeVisible({ timeout: 60_000 });
    await proposal.getByRole('link', { name: BUYER }).click();
    const detail = new URL(page.url()).pathname;
    details.push(detail);
    // Pending, the list has its row and the detail its checks and approve controls: walked now, before approving.
    problems.push(...(await phoneWidthProblems(page, [`/${slug}/inbox`, detail])));
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(detail);
    await confirmUnverifiedSignature(page);
    await page.getByRole('button', { name: 'Duyệt và ghi sổ' }).click();
    await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
    const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
    await page.getByLabel('Mã xác thực').fill((await nextTotp(secret)).code);
    await page.getByRole('button', { name: 'Xác nhận' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/inbox$`));
    await expect(page.getByText('Không có đề xuất nào chờ duyệt')).toBeVisible();
    // Its buyer is now a customer.
    await page.goto(`/${slug}/customers`);
    await expect(page.getByRole('row').filter({ hasText: BUYER })).toBeVisible();
  });

  await test.step('connect the sandbox channel and submit a post for review', async () => {
    await page.goto(`/${slug}/social`);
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
    `/${slug}/inbox?status=executed`,
    // The activity log as the approved proposal's link opens it (#1445): the screen is not in the sidebar.
    `/${slug}/audit?targetId=${details[0]?.split('/').pop() ?? ''}`,
    `/${slug}/ledger?period=2026-09`,
    `/${slug}/ledger?period=2026-09&report=parties`,
    `/${slug}/vat?period=2026-09`,
  );
  await page.goto(`/${slug}/inbox`);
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
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Cài đặt', exact: true }).click();
  await page.getByRole('button', { name: 'Thêm pháp nhân' }).click();
  const add = page.getByRole('form', { name: 'Thêm pháp nhân' });
  await add.getByLabel('Tên pháp nhân').fill('Chi nhánh Đà Nẵng');
  await add.getByRole('button', { name: 'Thêm', exact: true }).click();
  await expect(page.getByRole('main').getByText('Chi nhánh Đà Nẵng').first()).toBeVisible();
  await page.goto(`/${slug}/agents`);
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
  expect(await phoneWidthProblems(page, [`/${slug}/agents`])).toEqual([]);
});

// The Social home's tabs at phone width (#1043): they wrap inside the screen, and the page never scrolls sideways.
// Its own user, created confirmed without the sign-up form, so it draws nothing from the sign-up budget.
