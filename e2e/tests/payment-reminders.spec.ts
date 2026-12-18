// SPDX-License-Identifier: AGPL-3.0-only
// Customer payment reminders (#2488), end to end: an approved sales invoice past its 30 day terms -> its customer is on "Nhắc thu nợ" with its notice
// level -> the owner adds the customer's email -> opens the draft, edits the opening words and sends -> the mail reaches the customer's inbox (Mailpit)
// with the invoice, the amount and the total built from the books, whatever the edit says -> a second send of the same level asks to be confirmed.
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { confirmUnverifiedSignature } from '../lib/inbox.ts';
import { MAILPIT_URL } from '../lib/mail.ts';
import { createOrg, newEmail, signUp } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';
import { openCustomers } from '../lib/finance-nav.ts';
import { openApp } from '../lib/app-nav.ts';

const INVOICE = fileURLToPath(new URL('../../apps/extract/test/fixtures/einvoice-basic.xml', import.meta.url));
// The fixture's synthetic tax codes: checksum-invalid on purpose (#157). The org is the fixture's seller here.
const SELLER_TAX_CODE = '0101234564';
const BUYER = 'CÔNG TY CỔ PHẦN NGƯỜI MUA MẪU';
const BUYER_EMAIL = `ketoan-${Date.now().toString(36)}@nguoimua.test`;

// The fixture sale is dated 15/09/2026 and falls due 30 days later; its notice level is the one for today's days late (the clock is the stack's).
const DUE = Date.UTC(2026, 9, 15);
const DAYS_LATE = Math.floor((Date.now() + 7 * 3_600_000 - DUE) / 86_400_000);
const NOTICE = DAYS_LATE >= 30 ? 'Thông báo cuối' : DAYS_LATE >= 15 ? 'Nhắc lần hai' : 'Nhắc lần đầu';
const SUBJECT = DAYS_LATE >= 30 ? /Thông báo cuối/ : DAYS_LATE >= 15 ? /Nhắc lần hai/ : /Nhắc thanh toán/;
// The template's opening words for that level: the final notice drops the "Theo ghi nhận" sentence of the first two.
const OPENING = DAYS_LATE >= 30 ? /Đây là thông báo cuối cùng của chúng tôi/ : /Theo ghi nhận của chúng tôi/;

interface Summary {
  ID: string;
}

async function mailTo(to: string): Promise<{ Subject: string; Text: string; HTML: string } | null> {
  const found = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
  if (!found.ok) throw new Error(`Mailpit search: ${found.status}`);
  const { messages } = (await found.json()) as { messages: Summary[] | null };
  const first = messages?.[0];
  if (!first) return null;
  const message = await fetch(`${MAILPIT_URL}/api/v1/message/${first.ID}`);
  if (!message.ok) throw new Error(`Mailpit message: ${message.status}`);
  return (await message.json()) as { Subject: string; Text: string; HTML: string };
}

async function closeReviewSheet(page: Page): Promise<void> {
  const sheet = page.getByTestId('reminder-review-sheet');
  await sheet.getByRole('button', { name: 'Đóng' }).first().click();
  await expect(sheet).toBeHidden();
}

test('lists an overdue customer, drafts the reminder, sends it on a click with the facts from the books, and asks before a repeat', async ({ page }) => {
  await page.goto('/');
  await signUp(page, newEmail('reminders'));
  const slug = await createOrg(page, 'Công ty Nhắc nợ E2E');
  const nav = page.getByRole('navigation', { name: 'Menu chính' });

  await test.step('the org tax code, so the invoice is read as a sale', async () => {
    await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Cài đặt', exact: true }).click();
    await page.getByRole('button', { name: 'Nhập', exact: true }).click();
    const taxForm = page.getByRole('form', { name: 'Mã số thuế' });
    await taxForm.getByLabel('Mã số thuế').fill(SELLER_TAX_CODE);
    await taxForm.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByRole('definition').getByText(SELLER_TAX_CODE, { exact: true })).toBeVisible();
  });

  await test.step('nothing is overdue before a sale is booked', async () => {
    await openApp(page, 'Tài chính');
    await openCustomers(page);
    await page.getByRole('link', { name: 'Nhắc thu nợ' }).click();
    await expect(page.getByRole('heading', { name: 'Nhắc thu nợ' })).toBeVisible();
    await expect(page.getByText('Không có khách hàng nào cần nhắc thanh toán.')).toBeVisible();
  });

  await test.step('book the sale (dated 15/09/2026) with a second factor', async () => {
    await openApp(page, 'Tài chính');
    await nav.getByRole('link', { name: /^Chứng từ(\s+\d+\+?)?$/ }).click();
    await page.locator('input[type=file]').setInputFiles(INVOICE);
    const proposal = page.getByRole('row').filter({ has: page.getByRole('link', { name: BUYER }) });
    await expect(proposal).toBeVisible({ timeout: 60_000 });
    await proposal.getByRole('link', { name: BUYER }).click();
    await confirmUnverifiedSignature(page);
    await page.getByRole('button', { name: 'Duyệt và ghi sổ' }).click();
    await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
    const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
    await page.getByLabel('Mã xác thực').fill((await nextTotp(secret)).code);
    await page.getByRole('button', { name: 'Xác nhận' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/inbox$`));
  });

  await test.step('the customer has no email yet: the reminder cannot be sent', async () => {
    await openApp(page, 'Tài chính');
    await openCustomers(page);
    await page.getByRole('link', { name: 'Nhắc thu nợ' }).click();
    const row = page.getByTestId('reminder-row').filter({ hasText: BUYER });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Chưa có email');
    await expect(row).toContainText(NOTICE);
    await expect(row).toContainText('1.980.000');
    await row.getByRole('button', { name: `Xem và gửi nhắc nhở cho ${BUYER}` }).click();
    const draft = page.getByTestId('reminder-draft');
    await expect(draft.getByText('Khách hàng này chưa có email nên chưa gửi được qua Email.')).toBeVisible();
    await expect(page.getByTestId('reminder-send')).toBeDisabled();
    await closeReviewSheet(page);
  });

  await test.step('the owner adds the email in the customers screen', async () => {
    await openCustomers(page);
    const customer = page.getByRole('row').filter({ hasText: BUYER });
    await customer.getByRole('button', { name: `Sửa thông tin của ${BUYER}` }).click();
    const form = page.getByRole('form', { name: `Sửa thông tin của ${BUYER}` });
    await form.getByLabel('Email').fill(BUYER_EMAIL);
    await form.getByRole('button', { name: 'Lưu' }).click();
    await expect(form).toBeHidden();
  });

  await test.step('review the draft, edit the opening words and send', async () => {
    await openCustomers(page);
    await page.getByRole('link', { name: 'Nhắc thu nợ' }).click();
    const row = page.getByTestId('reminder-row').filter({ hasText: BUYER });
    await row.getByRole('button', { name: `Xem và gửi nhắc nhở cho ${BUYER}` }).click();
    const draft = page.getByTestId('reminder-draft');
    await expect(draft.getByLabel('Tiêu đề')).toHaveValue(SUBJECT);
    await expect(draft.getByText('Số 1', { exact: false }).first()).toBeVisible();
    // The deployment has no model: useAiAvailability('finance') disables Ly drafting and shows the fallback notice while template words stay.
    await expect(draft.getByTestId('reminder-wording')).toBeDisabled();
    await expect(draft.getByTestId('reminder-ai-off')).toContainText('AI đang tắt');
    await expect(draft.getByLabel('Mở đầu')).toHaveValue(OPENING);
    // Anti-BEC guard (#8256): digits and bank accounts in manual wording are refused and the invalid field is marked.
    await draft.getByLabel('Mở đầu').fill('Kính nhờ Quý khách chuyển sang STK 1903555666777.');
    await page.getByTestId('reminder-send').click();
    await expect(draft.getByLabel('Mở đầu')).toHaveAttribute('aria-invalid', 'true');
    // Clean plain-language manual wording succeeds while the facts block is still built strictly from the books.
    await draft.getByLabel('Mở đầu').fill('Kính nhờ Quý khách kiểm tra giúp các hóa đơn dưới đây. Xin cảm ơn Quý khách đã đồng hành cùng chúng tôi.');
    await page.getByTestId('reminder-send').click();
    await expect(page.getByTestId('reminder-sent')).toBeVisible();
    await closeReviewSheet(page);
  });

  await test.step('the mail is in the customer inbox with the facts from the books', async () => {
    const found: { mail: Awaited<ReturnType<typeof mailTo>> } = { mail: null };
    await expect.poll(async () => (found.mail = await mailTo(BUYER_EMAIL)), { message: `mail to ${BUYER_EMAIL}`, timeout: 60_000 }).not.toBeNull();
    const mail = found.mail;
    expect(mail?.Subject).toMatch(SUBJECT);
    expect(mail?.Text).toContain('Kính nhờ Quý khách kiểm tra giúp các hóa đơn dưới đây.');
    expect(mail?.Text).toContain('1.980.000 đồng');
    expect(mail?.Text).toContain('Tổng cộng: 1.980.000 đồng');
    expect(mail?.Text).not.toContain('1903555666777');
  });

  await test.step('the list shows the reminder, and a second send of the level asks to be confirmed', async () => {
    const row = page.getByTestId('reminder-row').filter({ hasText: BUYER });
    await expect(row).toContainText(NOTICE);
    await row.getByRole('button', { name: `Xem và gửi nhắc nhở cho ${BUYER}` }).click();
    await page.getByTestId('reminder-send').click();
    await expect(page.getByText(/đã được nhắc ở mức này trong 3 ngày qua/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Gửi lại, tôi xác nhận' })).toBeVisible();
  });

  await test.step('pausing the customer takes it out of the list, lists it apart, and lifting the pause brings it back', async () => {
    const draft = page.getByTestId('reminder-draft');
    await draft.getByText('Hạn thanh toán riêng và tạm dừng nhắc khách này').click();
    // Five days from today in Vietnam, typed as dd/mm/yyyy.
    const day = new Date(Date.now() + 7 * 3_600_000 + 5 * 86_400_000).toISOString().slice(0, 10).split('-');
    await draft.getByLabel('Tạm dừng nhắc đến hết ngày').fill(`${day[2]}/${day[1]}/${day[0]}`);
    await draft.getByTestId('reminder-customer-save').click();
    const paused = page.getByTestId('reminder-paused');
    await expect(paused).toContainText(BUYER);
    await closeReviewSheet(page);
    await expect(page.getByTestId('reminder-row').filter({ hasText: BUYER })).toHaveCount(0);
    await paused.getByRole('button', { name: `Bỏ tạm dừng nhắc ${BUYER}` }).click();
    await expect(page.getByTestId('reminder-row').filter({ hasText: BUYER })).toBeVisible();
    await expect(page.getByTestId('reminder-paused')).toHaveCount(0);
  });

  await test.step('the org\'s payment terms move every due date: with long terms nobody is overdue, and the list returns with the terms back', async () => {
    const settings = page.getByTestId('reminder-settings');
    await settings.getByLabel('Hạn thanh toán (ngày)').fill('365');
    await settings.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByText('Không có khách hàng nào cần nhắc thanh toán.')).toBeVisible();
    await settings.getByLabel('Hạn thanh toán (ngày)').fill('30');
    await settings.getByRole('button', { name: 'Lưu' }).click();
    await expect(page.getByTestId('reminder-row').filter({ hasText: BUYER })).toBeVisible();
  });

  await test.step('raising a customer\'s own terms removes it from overdue reminders, lists it under own terms, and editing or clearing returns it (#2544)', async () => {
    const row = page.getByTestId('reminder-row').filter({ hasText: BUYER });
    await row.getByRole('button', { name: `Xem và gửi nhắc nhở cho ${BUYER}` }).click();
    const draft = page.getByTestId('reminder-draft');
    await draft.getByText('Hạn thanh toán riêng và tạm dừng nhắc khách này').click();
    await draft.getByLabel('Hạn thanh toán riêng của khách (ngày)').fill('365');
    await draft.getByTestId('reminder-customer-save').click();

    const customTerms = page.getByTestId('reminder-custom-terms');
    await expect(customTerms).toContainText(BUYER);
    await expect(customTerms).toContainText('365 ngày');
    await closeReviewSheet(page);

    await expect(page.getByText('Không có khách hàng nào cần nhắc thanh toán.')).toBeVisible();
    await expect(page.getByTestId('reminder-row').filter({ hasText: BUYER })).toHaveCount(0);

    await customTerms.getByRole('button', { name: `Sửa hạn thanh toán riêng của ${BUYER}` }).click();
    const editForm = customTerms.getByRole('form', { name: `Sửa hạn riêng cho ${BUYER}` });
    await editForm.getByLabel('Hạn thanh toán riêng của khách (ngày)').fill('20');
    await editForm.getByRole('button', { name: 'Lưu' }).click();
    await expect(editForm).toBeHidden();
    await expect(customTerms).toContainText('20 ngày');
    await expect(page.getByTestId('reminder-row').filter({ hasText: BUYER })).toBeVisible();

    await customTerms.getByRole('button', { name: `Bỏ hạn thanh toán riêng của ${BUYER}` }).click();
    await expect(customTerms).toHaveCount(0);
    await expect(page.getByTestId('reminder-row').filter({ hasText: BUYER })).toBeVisible();
  });
});
