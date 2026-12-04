// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Stage 10A (#2539 S10-1) link-only PDPL-safe payslip & 03/TNCN notification emails.
import { describe, expect, it } from 'vitest';
import {
  HR_PAYSLIP_EMAIL_TEMPLATE,
  payslipNotificationSubject,
  renderPayslipNotificationMail,
} from '@ludy/mod-hr';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';

describe('HR Stage 10A PDPL-safe link-only payslip notification email (#2539)', () => {
  const RUN_ID = '00000000-0000-7000-8000-000000000901';
  const basePayload = {
    orgSlug: 'cong-ty-thu-nghiem',
    orgName: 'Công ty TNHH Thử Nghiệm',
    month: '2026-11',
    runId: RUN_ID,
    noticeKind: 'payslip' as const,
  };

  it('registers hr.payslip_email template in MAIL_TEMPLATES', () => {
    expect(MAIL_TEMPLATES[HR_PAYSLIP_EMAIL_TEMPLATE]).toBeDefined();
  });

  it('renders period, company label, and /hr/my link with ZERO salary, PIT, BHXH, or bank numbers', async () => {
    const rendered = renderPayslipNotificationMail(basePayload, {
      publicUrl: 'https://app.ludy.vn/',
      brand: 'Ludy',
    });

    expect(rendered.subject).toBe('[Công ty TNHH Thử Nghiệm] Thông báo phiếu lương kỳ 2026-11');
    expect(rendered.text).toContain('2026-11');
    expect(rendered.text).toContain('Công ty TNHH Thử Nghiệm');
    expect(rendered.text).toContain(`https://app.ludy.vn/o/cong-ty-thu-nghiem/hr/my?runId=${RUN_ID}`);
    expect(rendered.html).toContain(`https://app.ludy.vn/o/cong-ty-thu-nghiem/hr/my?runId=${RUN_ID}`);

    // Strict PDPL regression check: never include money/salary/PIT/BHXH/bank numbers or em/en dashes.
    const combined = `${rendered.subject}\n${rendered.text}\n${rendered.html}`;
    expect(combined).not.toMatch(/\b(?:VND|₫|đồng)\b/i);
    expect(combined).not.toMatch(/\b\d{1,3}(?:[.,]\d{3})+\b/);
    expect(combined).not.toMatch(/[\u2013\u2014]/u);

    // Payload rejects any injected salary/bank/money fields via strictObject.
    expect(() =>
      renderPayslipNotificationMail(
        {
          ...basePayload,
          netPay: '18500000',
          grossPay: '22000000',
          pit: '850000',
          bhxh: '1600000',
          bankAccount: '19030001234567',
        },
        { publicUrl: 'https://app.ludy.vn', brand: 'Ludy' },
      ),
    ).toThrow();
  });

  it('renders 03/TNCN withholding notice subject & escapes HTML safely', () => {
    const subject = payslipNotificationSubject({
      orgName: 'Acme <Corp>',
      month: '2026-12',
      noticeKind: 'tax_03_tncn',
    });
    expect(subject).toBe('[Acme <Corp>] Thông báo chứng từ khấu trừ thuế 03/TNCN kỳ 2026-12');

    const rendered = renderPayslipNotificationMail(
      {
        ...basePayload,
        orgName: 'Acme <Corp>',
        month: '2026-12',
        noticeKind: 'tax_03_tncn',
      },
      { publicUrl: 'https://app.ludy.vn', brand: 'Ludy' },
    );
    expect(rendered.html).toContain('Acme &lt;Corp&gt;');
    expect(rendered.html).not.toContain('<Corp>');
    expect(rendered.text).toContain('03/TNCN');
  });
});
