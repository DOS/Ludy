// SPDX-License-Identifier: AGPL-3.0-only
// CRM quotes, the whole slice end to end (#2699, docs/plan/crm-quotes.md section 9): a deal, a quote made from it with a priced line, the quote sent by link (the send
// panel inside the editor does not submit the editor's own save, #2825), the public page that link opens with no sign-in, the customer's yes recorded by a person,
// the order that makes, and "Lập hóa đơn" on that order making a draft in Kế toán (#2818, #2697). The Báo giá report then counts the accepted quote. It runs with no
// external account: nothing is mailed, nothing is issued to a provider, nothing is posted to the books (a draft is a working copy).
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test('a deal becomes a quote, is sent by link, opens on the public page, is accepted into an order, and the report counts it (#2699)', async ({ page, browser }) => {
  test.setTimeout(240_000);
  await page.goto('/');
  await signInNewUser(page, newEmail('quote-slice'));
  const slug = await createOrg(page, 'Công ty Cả Luồng Báo Giá');
  exec(`INSERT INTO ludy_kernel.party (org_id, name, kind) SELECT org_id, 'Khách hàng ABC', 'organization' FROM ludy_kernel.tenant WHERE slug = :'slug'`, { slug });
  const nav = page.getByRole('navigation', { name: 'Menu chính' });
  const dealCard = () => page.getByTestId('deal-card').filter({ hasText: 'Gói kế toán năm' });

  await test.step('a deal for the customer', async () => {
    await openApp(page, 'CRM');
    await nav.getByRole('link', { name: 'Cơ hội' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/deals$`));
    await page.getByRole('button', { name: 'Thêm cơ hội' }).click();
    const form = page.getByRole('form', { name: 'Thêm cơ hội' });
    await form.getByLabel('Tên cơ hội').fill('Gói kế toán năm');
    await form.getByRole('searchbox', { name: 'Khách hàng' }).fill('ABC');
    await page.getByRole('button', { name: 'Khách hàng ABC' }).click();
    await form.getByLabel('Số tiền (VND)').fill('1500000');
    await form.getByRole('button', { name: 'Thêm', exact: true }).click();
    await expect(dealCard()).toBeVisible();
  });

  await test.step('a quote from the deal in one click, a priced line, saved as a draft', async () => {
    await dealCard().getByTestId('deal-card-open').click();
    await page.getByTestId('deal-tab-quotes').click();
    await page.getByRole('button', { name: 'Tạo báo giá' }).click();
    const editor = page.getByTestId('quote-editor');
    await expect(editor).toBeVisible();
    await editor.getByRole('button', { name: 'Thêm dòng hàng' }).click();
    const line = editor.getByTestId('quote-line').first();
    await line.getByLabel('Dòng 1: mô tả').fill('Gói kế toán năm');
    await line.getByLabel('Đơn giá (trước thuế)').fill('1500000');
    // The totals are the server's rule, shown while typing: 1.500.000 + 10% VAT.
    await expect(editor.getByTestId('quote-totals')).toContainText('1.650.000');
    // #3645: closing an editor with unsaved changes asks first, and "Tiếp tục sửa" keeps them.
    await editor.getByRole('button', { name: 'Hủy', exact: true }).click();
    const discard = page.getByRole('dialog', { name: 'Bỏ thay đổi?' });
    await expect(discard).toBeVisible();
    await discard.getByRole('button', { name: 'Tiếp tục sửa' }).click();
    await expect(editor).toBeVisible();
    await expect(line.getByLabel('Đơn giá (trước thuế)')).toHaveValue('1500000');
    await editor.getByRole('button', { name: 'Lưu báo giá' }).click();
    await expect(page.getByTestId('quote-row')).toHaveCount(1);
  });

  let link = '';
  await test.step('sent by link: the send panel does not submit the editor, and the link shows', async () => {
    await page.getByTestId('quote-row').getByRole('button', { name: 'Sửa', exact: true }).click();
    const editor = page.getByTestId('quote-editor');
    await expect(editor.getByTestId('quote-send')).toBeVisible();
    await editor.getByTestId('quote-send').getByRole('button', { name: 'Tạo liên kết và đánh dấu đã gửi' }).click();
    await expect(page.getByTestId('quote-new-link')).toBeVisible();
    // #3645: the result says what happened: a link was made and the quote is marked sent; nothing says the customer received it.
    await expect(page.getByTestId('quote-new-link')).toContainText('Đã tạo liên kết. Báo giá chuyển sang Đã gửi; bạn dán liên kết vào Zalo hoặc email để khách nhận được.');
    link = await page.getByTestId('quote-new-link').getByLabel('Liên kết báo giá').inputValue();
    expect(link).toMatch(/^https?:\/\//);
    const scan = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
    expect(scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.impact} ${v.id}`)).toEqual([]);
  });

  await test.step('the coworker offers to move the deal to "Báo giá" and to set its amount to the quote total; each is one click (#3420)', async () => {
    const offers = page.getByTestId('quote-deal-offers');
    await expect(offers).toContainText('Chuyển sang Báo giá');
    await expect(offers).toContainText('Đặt giá trị cơ hội bằng tổng báo giá');
    // Nothing moved by itself: the deal still holds its own amount until the click.
    await offers.getByRole('button', { name: 'Chuyển sang Báo giá' }).click();
    await expect(page.getByTestId('quote-deal-offer-done')).toContainText('Đã chuyển cơ hội sang "Báo giá"');
    await expect(offers.getByTestId('quote-deal-offer-move')).toHaveCount(0);
    await offers.getByRole('button', { name: 'Đặt giá trị cơ hội bằng tổng báo giá' }).click();
    await expect(page.getByTestId('quote-deal-offer-done')).toContainText('1.650.000');
    await expect(page.getByTestId('quote-deal-offers')).toHaveCount(0);
  });

  await test.step('the link opens the quote on a public page with no sign-in', async () => {
    const stranger = await browser.newContext();
    try {
      const open = await stranger.newPage();
      await open.goto(link);
      await expect(open.getByText('Gói kế toán năm').first()).toBeVisible();
      await expect(open.getByText('1.650.000').first()).toBeVisible();
      // Nothing of the app around it: no menu, no sign-in.
      await expect(open.getByRole('navigation')).toHaveCount(0);
      // On a phone, at 360 and 390 (#3644): each line is a card with its amount in view, nothing scrolls sideways, the table is not the layout, the totals and the
      // seller's way of answering are on screen, and axe finds no serious or critical problem.
      for (const width of [360, 390]) {
        await open.setViewportSize({ width, height: 800 });
        const card = open.getByTestId('quote-line-card').first();
        await expect(card).toBeVisible();
        // The line's amount is before tax (1.500.000), the total with it (1.650.000): both are on screen.
        await expect(card.getByTestId('quote-line-amount')).toHaveText(/1\.500\.000/);
        await expect(card.getByTestId('quote-line-amount')).toBeInViewport({ ratio: 1 });
        await expect(open.getByTestId('quote-document-totals')).toContainText('1.650.000');
        await expect(open.getByRole('table')).toBeHidden();
        expect(await open.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `scrolls sideways at ${width}`).toBe(true);
        const scan = await new AxeBuilder({ page: open }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        expect(scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)).toEqual([]);
      }
      // Printed, the table is back, and the cards are not.
      await open.emulateMedia({ media: 'print' });
      await expect(open.getByRole('table')).toBeVisible();
      await expect(open.getByTestId('quote-line-cards')).toBeHidden();
      await open.emulateMedia({ media: 'screen' });
    } finally {
      await stranger.close();
    }
  });

  await test.step('the customer says yes: a person records it and the order is made', async () => {
    await page.goto(`/${slug}/deals`);
    await dealCard().getByTestId('deal-card-open').click();
    await page.getByTestId('deal-tab-quotes').click();
    await expect(page.getByTestId('quote-row')).toHaveCount(1);
    // #3645: a sent quote's row has one primary action, the customer's answer; the rest are in its menu.
    const row = page.getByTestId('quote-row');
    await expect(row.getByRole('button', { name: 'Ghi nhận khách đồng ý' })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Tải PDF' })).toHaveCount(0);
    await row.getByTestId('quote-row-menu').click();
    for (const name of ['Xem', 'Tải PDF', 'Ghi nhận khách từ chối', 'Tạo bản sửa đổi']) await expect(page.getByRole('menuitem', { name })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('quote-accept-open').click();
    const panel = page.getByTestId('quote-accept');
    await expect(panel).toBeVisible();
    await panel.getByRole('button', { name: 'Ghi nhận và tạo đơn hàng' }).click();
    const orders = page.getByTestId('deal-orders');
    await expect(orders.getByTestId('order-row')).toHaveCount(1);
    await expect(orders.getByTestId('order-row')).toContainText('Đã xác nhận');
    // "Lập hóa đơn" is on where Kế toán runs: one click makes a draft (not an issued invoice) and links to the sales invoices.
    await expect(orders.getByTestId('order-invoice')).toBeEnabled();
    await orders.getByTestId('order-invoice').click();
    await expect(orders.getByTestId('order-invoice-done')).toContainText('Đã tạo bản nháp hóa đơn');
    // The order screen then reads the draft from Kế toán (#3477): the line says "Đã lập nháp", no line is left for the button, and cancel is off with its reason.
    await expect(orders.getByTestId('order-invoice-line')).toContainText('Đã lập nháp');
    await expect(orders.getByTestId('order-invoice')).toHaveCount(0);
    await expect(orders.getByTestId('order-cancel-open')).toBeDisabled();
    await expect(orders.getByTestId('order-cancel-blocked')).toContainText('nút hủy đang tắt');
  });

  await test.step('after the acceptance the coworker offers "Thắng"; the order was made either way, and one click moves the deal (#3420)', async () => {
    const offers = page.getByTestId('quote-deal-offers');
    await expect(offers).toContainText('Khách đã đồng ý báo giá');
    // The amount already equals the quote total, so only the move is offered.
    await expect(offers).not.toContainText('Đặt giá trị cơ hội bằng tổng báo giá');
    await offers.getByRole('button', { name: 'Chuyển sang Thắng' }).click();
    await expect(page.getByTestId('quote-deal-offer-done')).toContainText('Đã chuyển cơ hội sang "Thắng"');
    await expect(page.getByTestId('quote-deal-offers')).toHaveCount(0);
    await expect(page.getByTestId('deal-orders').getByTestId('order-row')).toHaveCount(1);
  });

  await test.step('a second acceptance is not offered, and the Báo giá report counts the accepted quote', async () => {
    await expect(page.getByTestId('quote-accept-open')).toHaveCount(0);
    await page.goto(`/${slug}/reports?area=quotes`);
    await expect(page.getByRole('heading', { name: 'Báo giá theo trạng thái' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Đã chấp nhận', exact: true })).toBeVisible();
    await expect(page.getByText('1.650.000').first()).toBeVisible();
  });

  await test.step('the quote details are set once in Settings, not in each deal (#3645)', async () => {
    await page.goto(`/${slug}/deals`);
    await dealCard().getByTestId('deal-card-open').click();
    await page.getByTestId('deal-tab-quotes').click();
    await expect(page.getByTestId('deal-quotes').getByRole('button', { name: 'Thông tin trên báo giá' })).toHaveCount(0);
    await expect(page.getByTestId('quote-settings')).toHaveCount(0);
    await expect(page.getByTestId('quote-letterhead-hint')).toContainText('Chưa có logo và thông tin liên hệ trên báo giá.');
    await page.getByTestId('quote-letterhead-hint').getByRole('link', { name: 'Thiết lập' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/settings/sales#quote-settings$`));
    const settings = page.getByTestId('quote-settings');
    await expect(settings).toBeVisible();
    await settings.getByLabel('Điện thoại in trên báo giá').fill('0901 234 567');
    await settings.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(settings.getByText('Đã lưu.')).toBeVisible();
    // With a phone on the letterhead the hint is gone from the deal.
    await page.goto(`/${slug}/deals`);
    await dealCard().getByTestId('deal-card-open').click();
    await page.getByTestId('deal-tab-quotes').click();
    await expect(page.getByTestId('deal-quotes')).toBeVisible();
    await expect(page.getByTestId('quote-letterhead-hint')).toHaveCount(0);
  });
});
