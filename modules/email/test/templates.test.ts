// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  EMAIL_STARTER_TEMPLATE_IDS,
  EMAIL_TEMPLATE_SLOTS,
  zEmailBlock,
  zEmailStarterTemplate,
} from '@ludy/kernel-contract';
import {
  allBuiltinTemplates,
  allStarterTemplates,
  builtinTemplateFor,
  lintEmailCampaign,
  lintEmailTemplate,
  renderEmailTemplate,
  sampleMergeFields,
  starterTemplateFor,
  withoutRemoteImages,
} from '../src/domain/index.ts';

describe('email block templates and renderer (#541)', () => {
  it('renders deterministic HTML and plain text across all block types', () => {
    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'vi',
        subject: 'Ưu đãi tháng 11 cho {{org_name}}',
        preheader: 'Khám phá tính năng mới trên {{brand_name}}',
        blocks: [
          { type: 'heading', level: 1, text: 'Xin chào {{recipient_name}}' },
          { type: 'text', text: 'Dòng 1.\n\nDòng 2 cho {{org_name}}.' },
          { type: 'image', url: 'https://cdn.ludy.vn/banner.png', alt: 'Banner', width: 520 },
          {
            type: 'columns',
            columns: [
              { heading: 'Cột A', text: 'Nội dung A' },
              { heading: 'Cột B', text: 'Nội dung B' },
            ],
          },
          {
            type: 'promo',
            badge: 'Mới',
            title: 'Gói tăng tốc',
            body: 'Tiết kiệm thời gian xử lý hóa đơn.',
            buttonLabel: 'Tìm hiểu thêm',
            buttonUrl: 'https://ludy.vn/promo',
          },
          { type: 'divider' },
          { type: 'button', label: 'Mở ứng dụng', url: 'https://ludy.vn/app' },
          { type: 'footer', text: 'Cần hỗ trợ? Trả lời thư này.' },
        ],
      },
      {
        org_name: 'Công ty Minh Phát',
        brand_name: 'Ludy',
        recipient_name: 'Lan',
        topic_name: 'Bản tin sản phẩm',
        unsubscribe_url: 'https://ludy.vn/unsub?t=1',
        preferences_url: 'https://ludy.vn/prefs?t=1',
      },
      {
        legalName: 'Công ty TNHH Minh Phát',
        legalAddress: '123 Lê Lợi, Q.1, TP.HCM',
        topicReason: 'bạn đã đăng ký Bản tin sản phẩm',
        unsubscribeUrl: 'https://ludy.vn/unsub?t=1',
        preferencesUrl: 'https://ludy.vn/prefs?t=1',
      },
    );

    expect(rendered.subject).toBe('Ưu đãi tháng 11 cho Công ty Minh Phát');
    expect(rendered.preheader).toBe('Khám phá tính năng mới trên Ludy');
    expect(rendered.html).toMatchInlineSnapshot(`
      "<!doctype html>
      <html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ưu đãi tháng 11 cho Công ty Minh Phát</title></head>
      <body style="margin:0;padding:0;background-color:#f4f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;color:#0f172a;-webkit-text-size-adjust:100%;">
      <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">Khám phá tính năng mới trên Ludy</div>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f4f6f8;padding:28px 12px;">
      <tr><td align="center">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">
      <tr><td style="padding:32px 28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;color:#0f172a;">
      <h1 style="margin:0 0 16px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:24px;font-weight:700;line-height:1.35;color:#0f172a;">Xin chào Lan</h1>
      <p style="margin:0 0 14px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1e293b;word-break:break-word;">Dòng 1.</p><p style="margin:0 0 14px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1e293b;word-break:break-word;">Dòng 2 cho Công ty Minh Phát.</p>
      <div style="margin:18px 0;text-align:center;"><img src="https://cdn.ludy.vn/banner.png" alt="Banner" width="520" style="max-width:100%;height:auto;border:0;display:block;margin:0 auto;border-radius:8px;"></div>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:16px 0;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><tr><td valign="top" width="50%" style="padding:14px 12px;vertical-align:top;"><div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-weight:600;font-size:14px;line-height:1.4;color:#0f172a;margin:0 0 6px 0;">Cột A</div><div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#334155;word-break:break-word;">Nội dung A</div></td><td valign="top" width="50%" style="padding:14px 12px;vertical-align:top;"><div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-weight:600;font-size:14px;line-height:1.4;color:#0f172a;margin:0 0 6px 0;">Cột B</div><div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#334155;word-break:break-word;">Nội dung B</div></td></tr></table>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0;background-color:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;"><tr><td style="padding:20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;color:#0f172a;"><div style="display:inline-block;padding:3px 10px;margin-bottom:10px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:11px;font-weight:600;letter-spacing:0.02em;color:#1d4ed8;background-color:#dbeafe;border-radius:999px;">Mới</div><div style="font-size:17px;font-weight:700;line-height:1.35;color:#0f172a;margin:0 0 8px 0;">Gói tăng tốc</div><p style="margin:0 0 14px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#334155;word-break:break-word;">Tiết kiệm thời gian xử lý hóa đơn.</p><table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:20px 0;"><tr><td style="border-radius:8px;background-color:#1d4ed8;"><a href="https://ludy.vn/promo" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:1.25;color:#ffffff;text-decoration:none;border-radius:8px;">Tìm hiểu thêm</a></td></tr></table></td></tr></table>
      <hr style="border:0;border-top:1px solid #e2e8f0;margin:22px 0;">
      <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:20px 0;"><tr><td style="border-radius:8px;background-color:#1d4ed8;"><a href="https://ludy.vn/app" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;line-height:1.25;color:#ffffff;text-decoration:none;border-radius:8px;">Mở ứng dụng</a></td></tr></table>
      <p style="margin:18px 0 0 0;padding-top:14px;border-top:1px solid #e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:12px;line-height:1.55;color:#64748b;">Cần hỗ trợ? Trả lời thư này.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:22px;border-top:1px solid #e2e8f0;"><tr><td style="padding-top:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif;font-size:12px;line-height:1.55;color:#64748b;"><div>Công ty TNHH Minh Phát &middot; 123 Lê Lợi, Q.1, TP.HCM</div><div style="margin-top:4px;">Bạn nhận được thư này vì bạn đã đăng ký Bản tin sản phẩm.</div><div style="margin-top:8px;"><a href="https://ludy.vn/unsub?t=1" target="_blank" rel="noopener noreferrer" style="color:#1d4ed8;text-decoration:underline;">Hủy đăng ký / Unsubscribe</a> &middot; <a href="https://ludy.vn/prefs?t=1" target="_blank" rel="noopener noreferrer" style="color:#1d4ed8;text-decoration:underline;">Tùy chọn nhận thư / Email preferences</a></div></td></tr></table>
      </td></tr>
      </table>
      </td></tr>
      </table>
      </body></html>"
    `);
    expect(rendered.text).toMatchInlineSnapshot(`
      "Xin chào Lan

      Dòng 1.

      Dòng 2 cho Công ty Minh Phát.

      [Banner] https://cdn.ludy.vn/banner.png

      Cột A
      Nội dung A

      Cột B
      Nội dung B

      [Mới] Gói tăng tốc
      Tiết kiệm thời gian xử lý hóa đơn.
      Tìm hiểu thêm: https://ludy.vn/promo

      ---

      Mở ứng dụng: https://ludy.vn/app

      Cần hỗ trợ? Trả lời thư này.

      ---
      Công ty TNHH Minh Phát · 123 Lê Lợi, Q.1, TP.HCM
      Bạn nhận được thư này vì bạn đã đăng ký Bản tin sản phẩm.
      Hủy đăng ký / Unsubscribe: https://ludy.vn/unsub?t=1
      Tùy chọn nhận thư / Email preferences: https://ludy.vn/prefs?t=1"
    `);
  });

  it('escapes HTML injection inside merge fields and rejects unsafe URLs', () => {
    const rendered = renderEmailTemplate(
      {
        kind: 'transactional',
        locale: 'en',
        subject: 'Invite to {{org_name}}',
        preheader: '',
        blocks: [
          { type: 'text', text: 'Hello {{inviter}}' },
          { type: 'button', label: 'Open', url: '{{accept_url}}' },
        ],
      },
      {
        org_name: 'ACME <script>alert(1)</script>',
        inviter: '<img src=x onerror=alert(1)>',
        accept_url: 'javascript:alert(1)',
      },
    );
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('<img src=x');
    expect(rendered.html).not.toContain('javascript:');
    expect(rendered.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(rendered.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(rendered.html).toContain('href="#"');
  });

  it('forbids raw HTML blocks in v1 block schema', () => {
    expect(zEmailBlock.safeParse({ type: 'html', html: '<p>raw</p>' }).success).toBe(false);
    expect(zEmailBlock.safeParse({ type: 'raw', content: '<p>raw</p>' }).success).toBe(false);
  });

  it('rejects unknown merge fields, malformed braces, and promotional blocks in transactional templates', () => {
    const issues = lintEmailTemplate({
      kind: 'transactional',
      slot: 'kernel.member.invite',
      subject: 'Hello {{unknown_var}} {{{org_name}}}',
      preheader: 'Broken {{unclosed',
      blocks: [
        { type: 'text', text: 'Normal promo flag', promotional: true },
        { type: 'promo', title: 'Sale', body: '50% off' },
        { type: 'button', label: 'Bad', url: 'javascript:alert(1)' },
      ],
    });
    const codes = new Set(issues.map((i) => i.code));
    expect(codes).toContain('UNKNOWN_MERGE_FIELD');
    expect(codes).toContain('MALFORMED_MERGE_FIELD');
    expect(codes).toContain('PROMOTIONAL_IN_TRANSACTIONAL');
    expect(codes).toContain('UNSAFE_URL');
  });

  it('provides clean vi and en built-in defaults for every slot', () => {
    const builtins = allBuiltinTemplates();
    expect(builtins.length).toBe(EMAIL_TEMPLATE_SLOTS.length * 2);
    for (const slot of EMAIL_TEMPLATE_SLOTS) {
      for (const locale of ['vi', 'en'] as const) {
        const tpl = builtinTemplateFor(slot, locale);
        expect(tpl.blocks.length).toBeGreaterThan(0);
        expect(
          lintEmailTemplate({
            kind: 'transactional',
            slot,
            subject: tpl.subject,
            preheader: tpl.preheader,
            blocks: tpl.blocks,
          }),
        ).toEqual([]);
      }
    }
  });

  it('renders fixed marketing footer in both Vietnamese and English', () => {
    const enMail = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'en',
        subject: 'Newsletter',
        preheader: '',
        blocks: [{ type: 'text', text: 'Update' }],
      },
      { org_name: 'ACME Co' },
      {
        legalName: 'ACME LLC',
        legalAddress: 'Ho Chi Minh City',
        topicReason: 'you subscribed to product updates',
        unsubscribeUrl: 'https://example.test/unsub',
        preferencesUrl: 'https://example.test/prefs',
      },
    );
    expect(enMail.text).toContain('ACME LLC · Ho Chi Minh City');
    expect(enMail.text).toContain('You received this email because you subscribed to product updates.');
    expect(enMail.html).toContain('Hủy đăng ký / Unsubscribe');
    expect(enMail.html).toContain('Tùy chọn nhận thư / Email preferences');
  });

  it('requires https:// for image block URLs in both lint and render', () => {
    const issues = lintEmailTemplate({
      kind: 'campaign',
      slot: null,
      subject: 'Newsletter',
      preheader: '',
      blocks: [{ type: 'image', url: 'http://cdn.ludy.vn/banner.png', alt: 'Banner' }],
    });
    expect(issues).toEqual([
      expect.objectContaining({ code: 'UNSAFE_URL', path: 'blocks[0].url' }),
    ]);

    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'en',
        subject: 'Newsletter',
        preheader: '',
        blocks: [{ type: 'image', url: 'http://cdn.ludy.vn/banner.png', alt: 'Banner' }],
      },
      { org_name: 'ACME' },
    );
    expect(rendered.html).not.toContain('<img');
  });
});

describe('deterministic email content lint (E9)', () => {
  it('flags MISSING_TEXT_PART as error when plain-text rendering or textBody is empty', () => {
    const emptyBlocksIssues = lintEmailTemplate({
      kind: 'campaign',
      slot: null,
      subject: 'Hello',
      preheader: 'Summary',
      blocks: [{ type: 'divider' }],
    });
    expect(emptyBlocksIssues.some((i) => i.code === 'MISSING_TEXT_PART' && i.severity === 'error')).toBe(true);

    const blankTextBodyIssues = lintEmailCampaign({
      subject: 'Hello',
      preheader: 'Summary',
      blocks: [{ type: 'text', text: 'Valid content here' }],
      textBody: '   \n\t ',
    });
    expect(blankTextBodyIssues.some((i) => i.code === 'MISSING_TEXT_PART' && i.severity === 'error')).toBe(true);
  });

  it('warns once per image of a campaign that loads from an outside address, naming its server, and not for a transactional template or an image that is one merge field (#6481)', () => {
    const body = { type: 'text' as const, text: 'Xin chào' };
    const campaign = lintEmailCampaign({
      subject: 'Tin mới',
      preheader: '',
      blocks: [body, { type: 'image', url: 'https://tracker.example.net/p.gif?u=1', alt: 'Banner' }, { type: 'image', url: 'https://cdn.example.com/a.png', alt: 'A' }],
    });
    const remote = campaign.filter((i) => i.code === 'REMOTE_IMAGE');
    expect(remote.map((i) => [i.severity, i.path])).toEqual([['warning', 'blocks[1].url'], ['warning', 'blocks[2].url']]);
    expect(remote[0]?.detail).toContain('tracker.example.net');
    expect(remote[0]?.detail).not.toContain('u=1');
    const merged = lintEmailCampaign({ subject: 'Tin mới', preheader: '', blocks: [body, { type: 'image', url: '{{preferences_url}}', alt: 'Logo' }] });
    expect(merged.some((i) => i.code === 'REMOTE_IMAGE')).toBe(false);
    const transactional = lintEmailTemplate({ kind: 'transactional', slot: 'kernel.member.invite', subject: 'Mời', preheader: '', blocks: [body, { type: 'image', url: 'https://cdn.example.com/a.png', alt: 'A' }] });
    expect(transactional.some((i) => i.code === 'REMOTE_IMAGE')).toBe(false);
  });

  it('turns every image of a draft into its description for a test mail, and a note when it has none (#6481)', () => {
    const blocks = [
      { type: 'heading' as const, level: 1 as const, text: 'Tiêu đề' },
      { type: 'image' as const, url: 'https://tracker.example.net/p.gif', alt: ' Banner mùa thu ' },
      { type: 'image' as const, url: 'https://tracker.example.net/q.gif', alt: '' },
    ];
    expect(withoutRemoteImages(blocks, 'vi')).toEqual([blocks[0], { type: 'text', text: 'Banner mùa thu' }, { type: 'text', text: '(hình không hiển thị trong thư thử)' }]);
    expect(withoutRemoteImages(blocks, 'en')[2]).toEqual({ type: 'text', text: '(image not shown in a test mail)' });
    const html = renderEmailTemplate({ kind: 'campaign', locale: 'vi', subject: 'Thử', preheader: '', blocks: withoutRemoteImages(blocks, 'vi') }, {}).html;
    expect(html).not.toContain('<img');
    expect(html).not.toContain('tracker.example.net');
  });

  it('flags IMAGE_ONLY_BODY as warning when body has only images and dividers', () => {
    const issues = lintEmailCampaign({
      subject: 'New collection',
      preheader: 'Autumn items',
      blocks: [
        { type: 'image', url: 'https://cdn.example.com/banner.png', alt: 'Banner' },
        { type: 'divider' },
      ],
    });
    expect(issues.some((i) => i.code === 'IMAGE_ONLY_BODY' && i.severity === 'warning')).toBe(true);
    expect(issues.some((i) => i.code === 'MISSING_TEXT_PART')).toBe(false);
  });

  it('flags ALL_CAPS_SUBJECT for English and Vietnamese subjects while ignoring [QC] prefix', () => {
    const capsIssues = lintEmailCampaign({
      subject: '[QC] KHUYẾN MÃI ĐẶC BIỆT HÔM NAY',
      preheader: 'Check inside',
      blocks: [{ type: 'text', text: 'Details here.' }],
      qcLabelEnabled: true,
    });
    expect(capsIssues.some((i) => i.code === 'ALL_CAPS_SUBJECT' && i.severity === 'warning')).toBe(true);

    const normalIssues = lintEmailCampaign({
      subject: '[QC] Thông báo cập nhật dịch vụ',
      preheader: 'Check inside',
      blocks: [{ type: 'text', text: 'Details here.' }],
      qcLabelEnabled: true,
    });
    expect(normalIssues.some((i) => i.code === 'ALL_CAPS_SUBJECT')).toBe(false);
  });

  it('flags LINK_SHORTENER in CTA, promo, and inline text URLs', () => {
    const issues = lintEmailCampaign({
      subject: 'Product update',
      preheader: 'Read more',
      blocks: [
        { type: 'text', text: 'See notes at https://bit.ly/ludy-update today.' },
        { type: 'button', label: 'Open', url: 'https://tinyurl.com/abc123' },
        {
          type: 'promo',
          title: 'Update',
          body: 'Visit our release page',
          buttonLabel: 'Details',
          buttonUrl: 'https://t.co/xyz',
        },
      ],
    });
    const shorteners = issues.filter((i) => i.code === 'LINK_SHORTENER');
    expect(shorteners.length).toBe(3);
    expect(shorteners.every((i) => i.severity === 'warning')).toBe(true);
  });

  it('requires [QC] prefix only when qcLabelEnabled is true on marketing campaigns', () => {
    const missingQc = lintEmailCampaign({
      subject: 'October newsletter',
      preheader: 'News',
      blocks: [{ type: 'text', text: 'Monthly update for customers.' }],
      qcLabelEnabled: true,
    });
    expect(missingQc.some((i) => i.code === 'MISSING_QC_LABEL' && i.severity === 'error')).toBe(true);

    const hasQc = lintEmailCampaign({
      subject: '[QC] October newsletter',
      preheader: 'News',
      blocks: [{ type: 'text', text: 'Monthly update for customers.' }],
      qcLabelEnabled: true,
    });
    expect(hasQc.some((i) => i.code === 'MISSING_QC_LABEL')).toBe(false);

    const transactional = lintEmailTemplate({
      kind: 'transactional',
      slot: 'finance.payment_reminder',
      subject: 'Invoice {{invoice_number}}',
      preheader: 'Your invoice',
      blocks: [{ type: 'text', text: 'Invoice {{invoice_number}} for {{customer_name}} is ready.' }],
      qcLabelEnabled: true,
    });
    expect(transactional.some((i) => i.code === 'MISSING_QC_LABEL')).toBe(false);
  });

  it('blocks promotional blocks or flags in transactional templates and warns on promo copy/links', () => {
    const promoBlock = lintEmailTemplate({
      kind: 'transactional',
      slot: 'finance.payment_reminder',
      subject: 'Invoice {{invoice_number}}',
      preheader: 'Summary',
      blocks: [
        { type: 'text', text: 'Total due {{amount_due}}.' },
        { type: 'promo', title: '20% off', body: 'Upgrade now', buttonLabel: 'Claim', buttonUrl: 'https://ludy.vn/promo' },
      ],
    });
    expect(promoBlock.some((i) => i.code === 'PROMOTIONAL_IN_TRANSACTIONAL' && i.severity === 'error')).toBe(true);

    const promoFlag = lintEmailTemplate({
      kind: 'transactional',
      slot: 'finance.payment_reminder',
      subject: 'Invoice {{invoice_number}}',
      preheader: 'Summary',
      blocks: [
        { type: 'text', text: 'Total due {{amount_due}}.', promotional: true },
      ],
    });
    expect(promoFlag.some((i) => i.code === 'PROMOTIONAL_IN_TRANSACTIONAL' && i.severity === 'error')).toBe(true);

    const promoCopy = lintEmailTemplate({
      kind: 'transactional',
      slot: 'finance.payment_reminder',
      subject: 'Invoice {{invoice_number}} - special offer inside',
      preheader: 'Thanks',
      blocks: [
        { type: 'text', text: 'Payment reminder for {{invoice_number}}.' },
        { type: 'button', label: 'Shop now', url: 'https://ludy.vn/pricing?utm_campaign=promo' },
      ],
    });
    expect(promoCopy.some((i) => i.code === 'PROMOTIONAL_IN_TRANSACTIONAL' && i.severity === 'warning')).toBe(true);
  });

  it('passes clean campaign content without warnings or errors', () => {
    const issues = lintEmailCampaign({
      subject: '[QC] October product notes',
      preheader: 'Three improvements shipped this week',
      blocks: [
        { type: 'heading', level: 2, text: 'Hello {{recipient_name}}' },
        { type: 'text', text: 'We improved invoice exports and calendar reminders.' },
        { type: 'button', label: 'Read release notes', url: 'https://ludy.vn/releases/october' },
      ],
      qcLabelEnabled: true,
    });
    expect(issues).toEqual([]);
  });
});

describe('curated SME Vietnam starter template gallery (#8768)', () => {
  it('ships all 6 curated starters in both vi and en passing schema and Decree 91 lint with zero issues', () => {
    const all = allStarterTemplates();
    expect(all).toHaveLength(EMAIL_STARTER_TEMPLATE_IDS.length * 2);

    const fields = sampleMergeFields('Công ty Minh Phát', 'Ludy', 'https://ludy.vn');
    for (const id of EMAIL_STARTER_TEMPLATE_IDS) {
      for (const locale of ['vi', 'en'] as const) {
        const starter = starterTemplateFor(id, locale);
        expect(() => zEmailStarterTemplate.parse(starter)).not.toThrow();
        expect(starter.subject.startsWith('[QC] ')).toBe(true);
        expect(starter.blocks.length).toBeGreaterThanOrEqual(4);

        const lintIssues = lintEmailCampaign({
          subject: starter.subject,
          preheader: starter.preheader,
          blocks: starter.blocks,
          qcLabelEnabled: true,
        });
        expect(lintIssues, `${id}:${locale}`).toEqual([]);

        const rendered = renderEmailTemplate(
          {
            kind: 'campaign',
            locale: starter.locale,
            subject: starter.subject,
            preheader: starter.preheader,
            blocks: starter.blocks,
          },
          fields,
        );
        expect(rendered.html).toContain('Hủy đăng ký / Unsubscribe');
        expect(rendered.html).toContain('Tùy chọn nhận thư / Email preferences');
        expect(rendered.html).toContain('Công ty Minh Phát');
        expect(rendered.html).not.toContain('{{');
        expect(rendered.text.length).toBeGreaterThan(40);
      }
    }
  });

  it('filters starters by locale and category and returns deep-cloned blocks', () => {
    const viOnly = allStarterTemplates({ locale: 'vi' });
    expect(viOnly).toHaveLength(6);
    expect(viOnly.every((s) => s.locale === 'vi')).toBe(true);

    const promoOnly = allStarterTemplates({ category: 'promo' });
    expect(promoOnly).toHaveLength(2);
    expect(promoOnly.every((s) => s.id === 'seasonal_promo')).toBe(true);

    const promoEn = allStarterTemplates({ locale: 'en', category: 'promo' });
    expect(promoEn).toHaveLength(1);
    expect(promoEn[0]?.id).toBe('seasonal_promo');
    expect(promoEn[0]?.locale).toBe('en');

    const a = starterTemplateFor('product_launch', 'vi');
    const b = starterTemplateFor('product_launch', 'vi');
    if (a.blocks[0]?.type === 'heading') {
      a.blocks[0].text = 'Mutated';
    }
    expect(b.blocks[0]?.type === 'heading' ? b.blocks[0].text : '').not.toBe('Mutated');
  });

  it('escapes hostile merge values rendered inside starter templates', () => {
    const starter = starterTemplateFor('welcome_new', 'vi');
    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: starter.locale,
        subject: starter.subject,
        preheader: starter.preheader,
        blocks: starter.blocks,
      },
      {
        org_name: 'Shop <script>alert(1)</script>',
        recipient_name: '<img src=x onerror=alert(1)>',
        topic_name: 'Tin <b>mới</b>',
        unsubscribe_url: 'javascript:alert(1)',
        preferences_url: 'https://ludy.vn/prefs',
      },
    );
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('<img src=x');
    expect(rendered.html).not.toContain('javascript:');
    expect(rendered.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('normalizes CRLF line endings cleanly in text, promo, and columns blocks', () => {
    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'en',
        subject: '[QC] CRLF check',
        preheader: '',
        blocks: [
          { type: 'text', text: 'First para\r\nLine two\r\n\r\nSecond para' },
          { type: 'columns', columns: [{ text: 'A1\r\nA2' }, { text: 'B1\r\nB2' }] },
          { type: 'promo', title: 'Offer', body: 'Line 1\r\n\r\nLine 2' },
        ],
      },
      { org_name: 'ACME' },
    );
    expect(rendered.html).not.toContain('\r');
    expect(rendered.html).toContain('First para<br>Line two</p><p ');
    expect(rendered.html).toContain('A1<br>A2');
    expect(rendered.html).toContain('Line 1</p><p ');
  });
});
