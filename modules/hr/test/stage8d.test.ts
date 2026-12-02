// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic Vietnamese Offboarding Handover Minutes PDF generation (#5425 Stage 8D).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  offboardingPdfFilename,
  offboardingPdfTitle,
  renderOffboardingMinutesPdf,
  type OffboardingMinutesDocument,
} from '../src/offboarding-pdf.ts';

describe('renderOffboardingMinutesPdf (#5425 Stage 8D)', () => {
  const sampleDoc: OffboardingMinutesDocument = {
    legalEntityName: 'Công ty TNHH Công nghệ Ludy Việt Nam',
    legalEntityTaxCode: '0312345678',
    employeeName: 'Nguyễn Minh Khôi',
    employeeCode: 'NV-0012',
    jobTitle: 'Chuyên viên Vận hành',
    departmentName: 'Phòng Vận hành',
    hireDate: '2023-02-01',
    endedOn: '2026-12-31',
    workspaceAccessRevoked: true,
    unusedLeaveDays: '4.5',
    estimatedLeavePayoutAmount: '3115384.62',
    severanceAmount: '7500000',
    totalEstimatedSettlementAmount: '10615384.62',
    assets: [
      {
        assetCode: 'TS-LAP-01',
        assetName: 'Laptop ThinkPad X1 Carbon',
        statusLabel: 'Đã trả',
        returnedOn: '2026-12-30',
      },
    ],
    tasks: [
      {
        title: 'Thu hồi tài sản: TS-LAP-01 - Laptop ThinkPad X1 Carbon',
        categoryLabel: 'Tài sản',
        statusLabel: 'Đã hoàn tất',
        settlementAmount: null,
        note: 'Bàn giao đủ sạc và túi chống sốc',
      },
      {
        title: 'Thanh toán phép năm chưa nghỉ (4.5 ngày)',
        categoryLabel: 'Thanh toán cuối kỳ',
        statusLabel: 'Đã hoàn tất',
        settlementAmount: '3115384.62',
        note: null,
      },
    ],
    includeSignTags: true,
  };

  it('produces valid deterministic PDF 1.7 bytes with identical SHA-256 hashes for identical input', () => {
    const first = renderOffboardingMinutesPdf(sampleDoc);
    const second = renderOffboardingMinutesPdf(sampleDoc);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);

    const hashFirst = createHash('sha256').update(first).digest('hex');
    const hashSecond = createHash('sha256').update(second).digest('hex');
    expect(hashFirst).toBe(hashSecond);

    const latin1 = new TextDecoder('latin1').decode(first);
    expect(latin1.startsWith('%PDF-1.7\n')).toBe(true);
    expect(latin1.endsWith('%%EOF\n')).toBe(true);
    expect(latin1).toContain('/Type /Pages');
  });

  it('sanitizes em/en dashes and builds ASCII-safe filenames', () => {
    const title = offboardingPdfTitle('Trần Thu Hà \u2014 Phòng Kế toán', '2026\u201312\u201331');
    expect(title).not.toContain('\u2014');
    expect(title).not.toContain('\u2013');
    expect(offboardingPdfFilename('Nguyễn Minh Khôi', '2026-12-31')).toBe(
      'bien-ban-nghi-viec-nguyen-minh-khoi-2026-12-31.pdf',
    );
  });

  it('paginates multi-item checklists and toggles Ludy Sign anchor tags deterministically', () => {
    const manyTasks = Array.from({ length: 28 }, (_, idx) => ({
      title: `Hạng mục bàn giao hồ sơ khách hàng số ${idx + 1}`,
      categoryLabel: 'Bàn giao công việc',
      statusLabel: 'Chờ xử lý',
      settlementAmount: null,
      note: 'Đối chiếu biên bản chi tiết cùng quản lý trực tiếp',
    }));
    const withoutSignTags = renderOffboardingMinutesPdf({
      ...sampleDoc,
      tasks: manyTasks,
      includeSignTags: false,
    });
    const withSignTags = renderOffboardingMinutesPdf({
      ...sampleDoc,
      tasks: manyTasks,
      includeSignTags: true,
    });
    expect(Buffer.from(withoutSignTags).equals(Buffer.from(withSignTags))).toBe(false);
    const rawLatin1 = Buffer.from(withSignTags).toString('latin1');
    expect(rawLatin1).toContain('/Count 2');
  });
});
