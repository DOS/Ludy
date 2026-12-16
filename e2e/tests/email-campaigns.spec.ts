// SPDX-License-Identifier: AGPL-3.0-only
// Email E7 end-to-end journey (#544): compose marketing campaign with locked [QC] prefix, approve (R2),
// schedule immediate throttled delivery, receive in Mailpit with verified domain From + List-Id +
// Feedback-ID + List-Unsubscribe headers, open the /-/u/:token link, and unsubscribe.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { MAILPIT_URL } from '../lib/mail.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

interface MailpitSummary {
  ID: string;
  Subject: string;
}

interface MailpitDetail {
  ID: string;
  Subject: string;
  From: { Address: string; Name: string };
  HTML: string;
  Headers: Record<string, string[]>;
}

async function waitForCampaignMail(to: string, subjectPart: string): Promise<MailpitDetail> {
  let detail: MailpitDetail | null = null;
  await expect
    .poll(
      async () => {
        const res = await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
        if (!res.ok) return '';
        const body = (await res.json()) as { messages: MailpitSummary[] };
        const match = body.messages.find((m) => m.Subject.includes(subjectPart));
        if (!match) return '';
        const [msgRes, hdrRes] = await Promise.all([
          fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`),
          fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}/headers`),
        ]);
        if (!msgRes.ok || !hdrRes.ok) return '';
        const msg = (await msgRes.json()) as Omit<MailpitDetail, 'Headers'>;
        const headers = (await hdrRes.json()) as Record<string, string[]>;
        detail = { ...msg, Headers: headers };
        return detail.ID;
      },
      { message: `campaign email to ${to} matching ${subjectPart}`, timeout: 45_000 },
    )
    .not.toBe('');
  if (!detail) throw new Error(`Missing Mailpit campaign email for ${to}`);
  return detail;
}

test('an owner composes, approves, sends a marketing campaign to Mailpit, and the recipient unsubscribes', async ({ page }) => {
  const ownerEmail = newEmail('e7-owner');
  const recipientEmail = newEmail('e7-reader');
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Chiến Dịch E7');

  // Seed a verified, DMARC-aligned sender domain so marketing campaigns may send from @e7-e2e.example.com.
  exec(
    `INSERT INTO ludy_email.sender_domain (
       org_id, domain, status, verify_token, dkim_selector, dkim_public_key, created_by
     )
     SELECT t.org_id, 'e7-e2e.example.com', 'pending', md5('e2e-verify-token'), 'ludy202611', repeat('A', 120),
            t.created_by
       FROM ludy_kernel.tenant t
      WHERE t.slug = :'slug';
     ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard;
     UPDATE ludy_email.sender_domain d
        SET status = 'verified',
            txt_ok = true,
            spf_ok = true,
            dkim_ok = true,
            dmarc_present = true,
            verified_at = now(),
            next_check_at = now() + interval '1 day'
       FROM ludy_kernel.tenant t
      WHERE d.org_id = t.org_id
        AND t.slug = :'slug'
        AND d.domain = 'e7-e2e.example.com';
     ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard;`,
    { slug },
  );

  await page.goto(`/${slug}/email`);
  await expect(page.getByRole('tab', { name: 'Chiến dịch' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Chuỗi tự động' })).toBeVisible();

  await test.step('create a marketing topic and a subscribed contact', async () => {
    await page.getByTestId('sidebar-engage-email-topics').click();
    await page.getByLabel('Tên chủ đề').fill('Bản tin tháng');
    await page.getByLabel('Mô tả cho trang tùy chọn người nhận').fill('Tin cập nhật sản phẩm định kỳ');
    await page.getByRole('button', { name: 'Tạo chủ đề' }).click();
    await expect(page.getByText('Đã tạo chủ đề mới.')).toBeVisible();

    await page.getByTestId('sidebar-engage-email-audiences').click();
    await page.getByRole('tab', { name: 'Liên hệ & Đồng ý' }).click();
    await page.getByRole('button', { name: '+ Thêm liên hệ' }).click();
    const addContactSheet = page.getByTestId('email-contact-add-sheet');
    await expect(addContactSheet).toBeVisible();
    await addContactSheet.getByLabel('Họ tên (không bắt buộc)').fill('Khách Hàng E7');
    await addContactSheet.getByLabel('Địa chỉ email').fill(recipientEmail);
    const topicCheckbox = addContactSheet.getByRole('checkbox', { name: /Bản tin tháng/ });
    if (!(await topicCheckbox.isChecked())) {
      await topicCheckbox.check();
    }
    await addContactSheet.getByRole('button', { name: 'Lưu liên hệ' }).click();
    await expect(page.getByText('Đã lưu liên hệ và nhật ký đồng ý.')).toBeVisible();
    await expect(page.getByTestId('email-contact-row').filter({ hasText: recipientEmail })).toBeVisible();
  });

  await test.step('create a static audience and add the subscribed contact', async () => {
    await page.getByRole('tab', { name: 'Tệp người nhận' }).click();
    await page.getByRole('button', { name: '+ Tạo tệp' }).click();
    const createAudienceSheet = page.getByTestId('email-audience-create-sheet');
    await expect(createAudienceSheet).toBeVisible();
    await createAudienceSheet.getByLabel('Tên tệp người nhận').fill('Danh sách E7');
    await createAudienceSheet.getByRole('button', { name: 'Tạo tệp người nhận' }).click();
    await expect(page.getByText('Đã tạo tệp người nhận')).toBeVisible();

    await page.getByRole('button', { name: 'Xem chi tiết' }).first().click();
    const detail = page.getByTestId('email-audience-detail');
    await expect(detail).toBeVisible();
    await detail.getByRole('checkbox', { name: new RegExp(recipientEmail, 'i') }).check();
    await detail.getByRole('button', { name: 'Thêm các liên hệ đã chọn' }).click();
    await expect(detail.getByText(recipientEmail)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
  });

  await test.step('compose campaign with [QC] prefix, submit, approve R2, and send immediately', async () => {
    await page.getByTestId('sidebar-engage-email-campaigns').click();
    await expect(page.getByRole('tab', { name: 'Chiến dịch' })).toBeVisible();
    const guardCard = page.getByTestId('email-marketing-guard-card');
    const clickToggle = guardCard.getByRole('checkbox', { name: /Đếm lượt nhấp liên kết/ });
    await expect(clickToggle).not.toBeChecked();
    await expect(guardCard.getByText(/PDPL/)).toBeVisible();

    await page.getByRole('button', { name: '+ Tạo chiến dịch' }).click();
    const composer = page.getByTestId('email-campaign-composer-sheet');
    await expect(composer).toBeVisible();
    await expect(composer.getByTestId('qc-locked-prefix')).toHaveText('[QC]');
    await expect(composer.getByTestId('email-campaign-ai-coworker')).toBeVisible();
    await expect(composer.getByTestId('email-campaign-lint-checklist')).toBeVisible();

    await composer.getByLabel('Tên chiến dịch').fill('Ưu đãi cuối năm');
    await composer.getByLabel('Chủ đề tiếp thị').selectOption({ label: 'Bản tin tháng' });
    const audienceValue = await composer
      .getByLabel('Tệp người nhận')
      .locator('option', { hasText: 'Danh sách E7' })
      .getAttribute('value');
    expect(audienceValue).toBeTruthy();
    await composer.getByLabel('Tệp người nhận').selectOption(audienceValue!);
    await composer.getByLabel('Tiêu đề email').fill('Khuyến mãi E7');
    await composer.getByRole('button', { name: 'Lưu bản nháp' }).click();
    await expect(page.getByText('Đã lưu bản nháp chiến dịch')).toBeVisible();

    const campaignDetail = page.getByTestId('email-campaign-detail');
    await expect(campaignDetail).toBeVisible();
    await expect(campaignDetail.getByTestId('email-campaign-analytics')).toBeVisible();
    await expect(campaignDetail.getByText(/Đang tắt đếm lượt nhấp và lượt mở/)).toBeVisible();

    await campaignDetail.getByRole('button', { name: 'Gửi duyệt' }).click();
    await expect(page.getByText('Đã gửi chiến dịch chờ duyệt')).toBeVisible();

    await campaignDetail.getByRole('button', { name: 'Duyệt chiến dịch' }).click();
    await page.getByRole('dialog', { name: /Phê duyệt chiến dịch/ }).getByRole('button', { name: 'Duyệt chiến dịch' }).click();
    await expect(page.getByText('Đã duyệt chiến dịch')).toBeVisible();

    await campaignDetail.getByRole('button', { name: 'Gửi ngay' }).click();
    await page.getByRole('dialog', { name: /Lên lịch gửi chiến dịch/ }).getByRole('button', { name: 'Gửi ngay' }).click();
    await expect(page.getByText('Đã lên lịch gửi chiến dịch')).toBeVisible();
  });

  await test.step('verify Mailpit message headers and complete one-click preference unsubscribe', async () => {
    const delivered = await waitForCampaignMail(recipientEmail, '[QC] Khuyến mãi E7');
    expect(delivered.Subject).toBe('[QC] Khuyến mãi E7');
    expect(delivered.From.Address).toBe('no-reply@e7-e2e.example.com');

    const headersLower = Object.fromEntries(
      Object.entries(delivered.Headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    expect(headersLower['list-id']?.[0]).toMatch(/^<[^>]+>$/);
    expect(headersLower['feedback-id']?.[0]).toContain(':marketing:ludy');
    expect(headersLower['list-unsubscribe']?.[0]).toContain('/-/u/');
    expect(headersLower['list-unsubscribe-post']?.[0]).toBe('List-Unsubscribe=One-Click');

    const unsubMatch = /href="([^"]*\/-\/u\/[^"]+)"/.exec(delivered.HTML);
    expect(unsubMatch?.[1]).toBeTruthy();
    const unsubHref = unsubMatch![1]!.replaceAll('&amp;', '&');

    await page.goto(unsubHref);
    await page.getByRole('button', { name: /Hủy đăng ký chủ đề/ }).click();
    await expect(page.getByRole('status').filter({ hasText: /Bạn đã hủy đăng ký chủ đề/ })).toBeVisible();

    const subRows = sql<{ status: string }>(
      `SELECT s.status
         FROM ludy_email.subscription s
         JOIN ludy_kernel.contact_point cp ON cp.org_id = s.org_id AND cp.id = s.contact_point_id
         JOIN ludy_kernel.tenant t ON t.org_id = s.org_id
        WHERE t.slug = :'slug'
          AND cp.value_norm = :'email'`,
      { slug, email: recipientEmail },
    );
    expect(subRows[0]?.status).toBe('unsubscribed');
  });
});
