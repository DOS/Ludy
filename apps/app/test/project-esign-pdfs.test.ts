// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure-TS Change Order Addendum & Handover Acceptance PDF 1.4 generators (#10620).
import { describe, expect, it } from 'vitest';
import {
  buildChangeOrderAddendumFilename,
  buildChangeOrderAddendumPdfBytes,
  buildHandoverAcceptanceFilename,
  buildHandoverAcceptancePdfBytes,
  type ChangeOrderAddendumPdfInput,
  type HandoverAcceptancePdfInput,
} from '../src/lib/project-esign-pdfs.ts';

const decoder = new TextDecoder('latin1');

function decodePdf(bytes: Uint8Array): string {
  return decoder.decode(bytes).replace(/\\([()\\])/g, '$1');
}

function extractPageStreams(pdfText: string): string[] {
  const streams: string[] = [];
  const re = /stream\n([\s\S]*?)endstream/g;
  let match: RegExpExecArray | null = re.exec(pdfText);
  while (match) {
    streams.push(match[1] ?? '');
    match = re.exec(pdfText);
  }
  return streams;
}

describe('project-esign-pdfs (#10620)', () => {
  it('builds deterministic ASCII filenames for change order addenda and handover packs', () => {
    expect(buildChangeOrderAddendumFilename('CO-001', '2026-12-20', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toBe(
      'phu-luc-phat-sinh-co-001-2026-12-20-a1b2c3d4.pdf',
    );
    expect(buildChangeOrderAddendumFilename('Phụ lục #02', '2026-12-20')).toBe(
      'phu-luc-phat-sinh-phu-luc-02-2026-12-20.pdf',
    );
    expect(buildHandoverAcceptanceFilename('completion', '2026-12-20', '99887766-5544-3322-1100-aabbccddeeff')).toBe(
      'bien-ban-nghiem-thu-ban-giao-2026-12-20-99887766.pdf',
    );
    expect(buildHandoverAcceptanceFilename('retainer_end', '2026-12-31')).toBe(
      'bien-ban-ket-thuc-retainer-2026-12-31.pdf',
    );
  });

  it('generates valid VN & EN Change Order Addendum PDFs with exact decimal.js amounts, anchors, and tag neutralization', () => {
    const vnBytes = buildChangeOrderAddendumPdfBytes({
      locale: 'vi',
      code: 'CO-007',
      addendumDate: '2026-12-20',
      projectName: 'Nâng cấp Cổng Khách Hàng {{signature, r9}}',
      providerName: 'Công ty TNHH Phần mềm Minh Quang',
      recipientName: 'Công ty Cổ phần Thương mại Đại Phát',
      recipientEmail: 'khachhang@example.com',
      title: 'Bổ sung tích hợp hóa đơn điện tử',
      description: '## Phạm vi bổ sung\n- Kết nối ký số {{date, r9}}\n- Kiểm thử nghiệm thu toàn luồng',
      amountDelta: '0.20',
      currency: 'USD',
      currentBudgetAmount: '1000.10',
      hoursDeltaMinutes: 90,
      currentBudgetHours: '40.00',
      scheduleDeltaDays: 7,
      currentTargetOn: '2026-12-28',
    });

    const vnText = decodePdf(vnBytes);
    expect(vnText.startsWith('%PDF-1.4\n')).toBe(true);
    expect(vnText.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(vnText).toContain('PHU LUC DIEU CHINH PHAM VI VA PHAT SINH HOP DONG');
    expect(vnText).toContain('CO-007');
    // Exact decimal.js arithmetic: 1000.10 + 0.20 = 1,000.30 USD (zero IEEE-754 drift).
    expect(vnText).toContain('+0.20 USD (1,000.10 USD -> 1,000.30 USD)');
    expect(vnText).toContain('+1.50 gio (40.00 -> 41.50 gio)');
    expect(vnText).toContain('+7 ngay (2026-12-28 -> 2027-01-04)');
    expect(vnText).toContain('{{signature, r1}}');
    expect(vnText).toContain('{{date, r1}}');
    expect(vnText).toContain('{{signature, r2}}');
    // User-injected anchor tags must be neutralized.
    expect(vnText).not.toContain('{{signature, r9}}');
    expect(vnText).not.toContain('{{date, r9}}');

    // Negative VND delta in EN locale.
    const enBytes = buildChangeOrderAddendumPdfBytes({
      locale: 'en',
      code: 'CO-008',
      addendumDate: '2026-12-21',
      projectName: 'ERP Rollout',
      providerName: 'Acme Delivery Studio',
      recipientName: 'Northwind Retail',
      title: 'Descope legacy migration',
      amountDelta: '-2500000',
      currency: 'VND',
      currentBudgetAmount: '15000000',
      hoursDeltaMinutes: -120,
      currentBudgetHours: '100.00',
      scheduleDeltaDays: -3,
      currentTargetOn: '2026-12-20',
      legalClauses: ['Custom credit note clause applies on final settlement.'],
    });
    const enText = decodePdf(enBytes);
    expect(enText.startsWith('%PDF-1.4\n')).toBe(true);
    expect(enText.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(enText).toContain('CONTRACT CHANGE ORDER ADDENDUM');
    expect(enText).toContain('-2,500,000 VND (Budget: 15,000,000 VND -> 12,500,000 VND)');
    expect(enText).toContain('-2.00 hours (100.00 -> 98.00 hours)');
    expect(enText).toContain('-3 days (Target date: 2026-12-20 -> 2026-12-17)');
    expect(enText).toContain('Custom credit note clause applies on final settlement.');
    expect(enText).toContain('{{signature, r1}}');
    expect(enText).toContain('{{date, r1}}');
    expect(enText).toContain('{{signature, r2}}');
  });

  it('paginates long Change Order Addenda across multiple pages and keeps the signature block intact on the last page', () => {
    const longClauses = Array.from(
      { length: 40 },
      (_, idx) =>
        `Clause ${idx + 1}: Detailed amendment obligations and deliverable acceptance terms for phase ${idx + 1}.`,
    );
    const bytes = buildChangeOrderAddendumPdfBytes({
      locale: 'en',
      code: 'CO-099',
      addendumDate: '2026-12-20',
      projectName: 'Enterprise Integration',
      providerName: 'Studio Alpha',
      recipientName: 'Client Beta',
      title: 'Multi-phase scope expansion',
      amountDelta: '5000.00',
      currency: 'USD',
      legalClauses: longClauses,
    });

    const text = decodePdf(bytes);
    const streams = extractPageStreams(text);
    expect(streams.length).toBeGreaterThanOrEqual(2);
    expect(text).toContain(`/Count ${streams.length}`);
    const lastPage = streams[streams.length - 1] ?? '';
    expect(lastPage).toContain('{{signature, r1}}');
    expect(lastPage).toContain('{{date, r1}}');
    expect(lastPage).toContain('{{signature, r2}}');
  });

  it('generates valid VN & EN Handover Acceptance PDFs and strictly redacts internal margin, costs, and retro notes', () => {
    const unsafeExtraInput = {
      locale: 'vi' as const,
      kind: 'completion' as const,
      handoverDate: '2026-12-20',
      projectName: 'Triển khai Website Bán Hàng',
      projectBillingMode: 'fixed_fee',
      projectStartOn: '2026-10-01',
      projectTargetOn: '2026-12-20',
      providerName: 'Công ty Dịch vụ Số Hưng Thịnh',
      recipientName: 'Công ty Thời trang An Nhiên',
      recipientEmail: 'client@example.com',
      hours: {
        totalLoggedHours: '124.50',
        billableHours: '118.00',
        budgetHours: '120.00',
      },
      milestones: [
        {
          name: 'Giai đoạn 1: Thiết kế giao diện',
          status: 'completed',
          targetOn: '2026-11-01',
          acceptanceCertificateCode: 'CERT-MS-001',
        },
        {
          name: 'Giai đoạn 2: Nghiệm thu toàn bộ {{signature, r7}}',
          status: 'completed',
          targetOn: '2026-12-20',
          acceptanceCertificateCode: 'CERT-MS-002',
        },
      ],
      deliverables: [
        {
          title: 'Bộ mã nguồn và tài liệu vận hành',
          approvalStatus: 'approved',
          approvedByName: 'Nguyễn Minh Tuấn',
        },
      ],
      clientSummaryMd: '## Tổng kết bàn giao\n- Toàn bộ hạng mục đã hoàn tất đúng tiến độ.\n- Đã bàn giao tài liệu hướng dẫn.',
      warrantyClauses: ['Bảo hành kỹ thuật 90 ngày kể từ ngày ký biên bản nghiệm thu.'],
      // Inject forbidden internal-only fields via untyped cast to verify hard redaction invariant.
      internalMargin: {
        grossMarginAmount: 'SECRET-MARGIN-99887766',
        laborCostAmount: 'SECRET-LABOR-COST-554433',
        marginPercent: '67.89',
      },
      expenses: [{ title: 'SECRET-VENDOR-EXPENSE-112233' }],
      retroWhatWentWell: 'SECRET-RETRO-WENT-WELL',
      retroWhatToImprove: 'SECRET-RETRO-IMPROVE',
      retroActionItems: [{ title: 'SECRET-RETRO-ACTION' }],
    } as unknown as HandoverAcceptancePdfInput;

    const vnBytes = buildHandoverAcceptancePdfBytes(unsafeExtraInput);
    const vnText = decodePdf(vnBytes);
    expect(vnText.startsWith('%PDF-1.4\n')).toBe(true);
    expect(vnText.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(vnText).toContain('BIEN BAN NGHIEM THU VA BAN GIAO DU AN');
    expect(vnText).toContain('124.50 gio');
    expect(vnText).toContain('CERT-MS-001');
    expect(vnText).toContain('CERT-MS-002');
    expect(vnText).toContain('Bao hanh ky thuat 90 ngay');
    expect(vnText).toContain('{{signature, r1}}');
    expect(vnText).toContain('{{date, r1}}');
    expect(vnText).toContain('{{signature, r2}}');
    expect(vnText).not.toContain('{{signature, r7}}');
    // Hard redaction invariant: zero internal margin, labor cost, expenses, or retrospective notes.
    expect(vnText).not.toContain('SECRET-MARGIN-99887766');
    expect(vnText).not.toContain('SECRET-LABOR-COST-554433');
    expect(vnText).not.toContain('SECRET-VENDOR-EXPENSE-112233');
    expect(vnText).not.toContain('SECRET-RETRO-WENT-WELL');
    expect(vnText).not.toContain('SECRET-RETRO-IMPROVE');
    expect(vnText).not.toContain('SECRET-RETRO-ACTION');

    // Also verify CO addendum ignores injected internal margin/cost fields.
    const coWithForbiddenFields = {
      locale: 'en' as const,
      code: 'CO-010',
      addendumDate: '2026-12-20',
      projectName: 'Retainer Ops',
      providerName: 'Provider Inc',
      recipientName: 'Client Inc',
      title: 'Add reporting module',
      amountDelta: '1200.00',
      currency: 'USD',
      internalMargin: 'SECRET-CO-MARGIN-443322',
      laborCost: 'SECRET-CO-COST-110099',
    } as unknown as ChangeOrderAddendumPdfInput;
    const coText = decodePdf(buildChangeOrderAddendumPdfBytes(coWithForbiddenFields));
    expect(coText).not.toContain('SECRET-CO-MARGIN-443322');
    expect(coText).not.toContain('SECRET-CO-COST-110099');
  });

  it('renders retainer_end handover minutes in EN and paginates large deliverable lists cleanly', () => {
    const deliverables = Array.from({ length: 42 }, (_, idx) => ({
      title: `Deliverable ${idx + 1}: Monthly optimization batch and QA sign-off report`,
      approvalStatus: 'approved',
      approvedByName: 'Client Lead',
    }));
    const bytes = buildHandoverAcceptancePdfBytes({
      locale: 'en',
      kind: 'retainer_end',
      handoverDate: '2026-12-31',
      projectName: 'Growth Retainer Q4',
      providerName: 'Delivery Studio',
      recipientName: 'Contoso Ltd',
      retainer: {
        cycleLabel: '2026-12',
        monthlyHours: '40.00',
        usedHours: '38.50',
        carryoverHours: '2.00',
        rolloverHours: '3.50',
      },
      milestones: [],
      deliverables,
    });
    const text = decodePdf(bytes);
    const streams = extractPageStreams(text);
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('RETAINER PERIOD CLOSURE & HANDOVER MINUTES');
    expect(text).toContain('Retainer Cycle: 2026-12');
    expect(text).toContain('40.00 / 38.50 hours');
    expect(streams.length).toBeGreaterThanOrEqual(2);
    const lastPage = streams[streams.length - 1] ?? '';
    expect(lastPage).toContain('{{signature, r1}}');
    expect(lastPage).toContain('{{date, r1}}');
    expect(lastPage).toContain('{{signature, r2}}');
  });
});
