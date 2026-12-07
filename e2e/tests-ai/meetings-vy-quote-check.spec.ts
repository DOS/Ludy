// SPDX-License-Identifier: AGPL-3.0-only
// Draft quote check against published deal meeting minutes (#6337, #6559) against the fake model:
// - QuoteMinutesCheck is visible inside QuoteEditor when the deal has linked published minutes;
// - editing the draft makes the form dirty and disables the check button with a hint until saved;
// - clicking runs Vy once (meetings.quote_check), shows the kept discrepancy and drops the ungrounded one (figure + URL), and renders the link to open the cited meeting;
// - when every discrepancy is ungrounded ([fake:bad]), the UI shows QUOTE_CHECK_UNGROUNDED cleanly without crashing.
import { expect, test } from '@playwright/test';
import { SCENARIO_TOKENS } from '../fake-model/fixtures.ts';
import { exec, sql } from '../lib/db.ts';
import { publishOutcome, runsOf, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('quote-check: dirty form disables button, Vy flags grounded discrepancy with meeting link, and ungrounded answer fails closed (#6337)', async ({ page }) => {
  test.setTimeout(180_000);
  const email = newEmail('meetings-quote-check');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Đối Chiếu Báo Giá');

  exec(`INSERT INTO ludy_kernel.party (org_id, name, kind) SELECT org_id, 'Khách hàng Minh', 'organization' FROM ludy_kernel.tenant WHERE slug = :'slug'`, { slug });
  const meetingId = seedMeeting(slug, email, 'Họp chốt giảm giá gói CRM', { visibility: 'org' });
  publishOutcome(meetingId, ['Chốt giảm giá 10% cho Gói CRM tiêu chuẩn.'], []);

  const nav = page.getByRole('navigation');
  await nav.getByRole('link', { name: 'Engage', exact: true }).click();
  await nav.getByRole('link', { name: 'Cơ hội' }).click();
  await expect(page).toHaveURL(new RegExp(`/o/${slug}/deals$`));

  await page.getByRole('button', { name: 'Thêm cơ hội' }).click();
  const dealForm = page.getByRole('form', { name: 'Thêm cơ hội' });
  await dealForm.getByLabel('Tên cơ hội').fill('Hợp đồng CRM tiêu chuẩn');
  await dealForm.getByRole('searchbox', { name: 'Khách hàng' }).fill('Minh');
  await page.getByRole('button', { name: 'Khách hàng Minh' }).click();
  await dealForm.getByLabel('Số tiền (VND)').fill('10000000');
  await dealForm.getByRole('button', { name: 'Thêm', exact: true }).click();

  const dealCard = page.getByTestId('deal-card').filter({ hasText: 'Hợp đồng CRM tiêu chuẩn' });
  await expect(dealCard).toBeVisible();
  const dealId = sql<{ id: string }>(
    `SELECT d.id FROM ludy_crm.deal d JOIN ludy_kernel.tenant t ON t.org_id = d.org_id WHERE t.slug = :'slug' AND d.title = 'Hợp đồng CRM tiêu chuẩn'`,
    { slug },
  )[0]?.id;
  expect(dealId).toBeTruthy();

  exec(
    `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by)
     SELECT m.org_id, gen_random_uuid(), m.id, :'deal_id'::uuid, m.recorder_user_id
       FROM ludy_meetings.meeting m WHERE m.id = :'meeting_id'::uuid`,
    { deal_id: dealId as string, meeting_id: meetingId },
  );

  await dealCard.getByTestId('deal-card-open').click();
  await page.getByTestId('deal-tab-quotes').click();
  await page.getByRole('button', { name: 'Tạo báo giá' }).click();
  const editor = page.getByTestId('quote-editor');
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: 'Thêm dòng hàng' }).click();
  const line = editor.getByTestId('quote-line').first();
  await line.getByLabel('Dòng 1: mô tả').fill('Gói CRM tiêu chuẩn');
  await line.getByLabel('Đơn giá (trước thuế)').fill('10000000');
  await editor.getByRole('button', { name: 'Lưu báo giá' }).click();
  await expect(page.getByTestId('quote-row')).toHaveCount(1);

  await page.getByTestId('quote-row').getByRole('button', { name: 'Sửa', exact: true }).click();
  await expect(editor).toBeVisible();

  const card = editor.getByTestId('quote-minutes-check');
  const button = card.getByTestId('quote-minutes-check-button');

  await test.step('clean draft enables the check button and starts zero runs before click', async () => {
    await expect(card).toBeVisible();
    await expect(card).toContainText('1 biên bản cuộc họp đã công bố của cơ hội');
    await expect(button).toBeEnabled();
    expect(runsOf(slug, 'meetings.quote_check')).toBe(0);
  });

  await test.step('editing the draft makes it dirty and disables the check button until saved', async () => {
    await editor.getByLabel('Ghi chú').fill('Giao trong 14 ngày');
    await expect(button).toBeDisabled();
    await expect(card.getByTestId('quote-minutes-dirty')).toContainText('Hãy lưu thay đổi của báo giá trước khi nhờ Vy đối chiếu.');
    expect(runsOf(slug, 'meetings.quote_check')).toBe(0);

    await editor.getByRole('button', { name: 'Lưu báo giá' }).click();
    await expect(card.getByTestId('quote-minutes-dirty')).toHaveCount(0);
    await expect(button).toBeEnabled();
  });

  await test.step('clicking runs Vy once, displays the kept discrepancy + meeting link, and drops the ungrounded one', async () => {
    await button.click();
    const results = card.getByTestId('quote-minutes-check-results');
    await expect(results).toBeVisible();
    await expect(results.getByTestId('quote-minutes-discrepancy')).toHaveCount(1);
    await expect(results).toContainText('Báo giá đang khác với quyết định đã chốt trong biên bản cuộc họp.');
    await expect(results).toContainText('Chốt giảm giá 10% cho Gói CRM tiêu chuẩn.');
    await expect(results).toContainText('Đã ẩn 1 mục chưa đủ căn cứ trích dẫn.');
    await expect(results).not.toContainText('999.000.000');
    await expect(results).not.toContainText('example.com');
    expect(runsOf(slug, 'meetings.quote_check')).toBe(1);

    const meetingLink = results.getByRole('link', { name: 'Mở cuộc họp' });
    await expect(meetingLink).toHaveAttribute('href', new RegExp(`/o/${slug}/meetings/${meetingId}$`));
  });

  await test.step('when every discrepancy fails grounding ([fake:bad]), the card reports QUOTE_CHECK_UNGROUNDED cleanly', async () => {
    exec(
      `UPDATE ludy_meetings.meeting_result
          SET decisions = :'decisions'::jsonb
        WHERE meeting_id = :'meeting_id'::uuid AND stage = 'published'`,
      { meeting_id: meetingId, decisions: JSON.stringify([`Chốt giảm giá 10% cho Gói CRM tiêu chuẩn ${SCENARIO_TOKENS.bad}`]) },
    );
    await editor.getByLabel('Ghi chú').fill('Giao trong 7 ngày');
    await editor.getByRole('button', { name: 'Lưu báo giá' }).click();
    await expect(button).toBeEnabled();
    await button.click();
    await expect(card).toContainText('Các điểm Vy nêu chưa đủ căn cứ trích dẫn từ báo giá và biên bản nên đã bị ẩn.');
    expect(runsOf(slug, 'meetings.quote_check')).toBe(2);
  });

  await test.step('clicking the meeting link navigates to the cited meeting page', async () => {
    exec(
      `UPDATE ludy_meetings.meeting_result
          SET decisions = :'decisions'::jsonb
        WHERE meeting_id = :'meeting_id'::uuid AND stage = 'published'`,
      { meeting_id: meetingId, decisions: JSON.stringify(['Chốt giảm giá 10% cho Gói CRM tiêu chuẩn.']) },
    );
    await editor.getByLabel('Ghi chú').fill('Giao trong 10 ngày');
    await editor.getByRole('button', { name: 'Lưu báo giá' }).click();
    await expect(button).toBeEnabled();
    await button.click();
    const meetingLink = card.getByTestId('quote-minutes-check-results').getByRole('link', { name: 'Mở cuộc họp' });
    await expect(meetingLink).toBeVisible();
    await meetingLink.click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/meetings/${meetingId}$`));
  });
});
