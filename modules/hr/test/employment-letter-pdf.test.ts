// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic bilingual Employment & Income Verification Letter PDFs (#6515 Stage 11C).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  employmentLetterPdfFilename,
  employmentLetterPdfTitle,
  employmentLetterRefNumber,
  renderEmploymentLetterPdf,
  type EmploymentLetterDocument,
} from '../src/employment-letter-pdf.ts';

describe('renderEmploymentLetterPdf (#6515 Stage 11C)', () => {
  const baseDoc: EmploymentLetterDocument = {
    requestId: '0195a1b2-c3d4-7e5f-8a9b-0123456789ab',
    letterKind: 'employment_verification',
    includeSalary: false,
    issuedOn: '2026-12-05',
    purpose: 'Bổ sung hồ sơ thị thực công tác',
    legalEntityName: 'Công ty TNHH Công nghệ Ludy',
    legalEntityTaxCode: '0312345678',
    legalEntityAddress: 'Quận 1, TP. Hồ Chí Minh',
    employeeName: 'Nguyễn Thị Minh Ánh',
    employeeCode: 'NV-0001',
    departmentName: 'Kỹ thuật phần mềm',
    jobTitle: 'Kỹ sư cao cấp',
    hireDate: '2024-03-01',
    contractTypeLabel: 'Hợp đồng lao động không xác định thời hạn',
    verifiedMonthlyGross: null,
    salarySourceLabel: null,
    includeSignTags: false,
  };

  it('produces valid deterministic PDF 1.7 bytes for employment verification', () => {
    const a = renderEmploymentLetterPdf(baseDoc);
    const b = renderEmploymentLetterPdf(baseDoc);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(createHash('sha256').update(a).digest('hex')).toBe(createHash('sha256').update(b).digest('hex'));

    const latin1 = new TextDecoder('latin1').decode(a);
    expect(latin1.startsWith('%PDF-1.7\n')).toBe(true);
    expect(latin1.endsWith('%%EOF\n')).toBe(true);
    expect(latin1).toContain('/Type /Pages');
    const xrefMatch = /startxref\n(\d+)\n%%EOF/.exec(latin1);
    expect(xrefMatch).not.toBeNull();
    expect(latin1.slice(Number(xrefMatch?.[1]), Number(xrefMatch?.[1]) + 5)).toBe('xref\n');
  });

  it('switches bytes deterministically for income verification with salary vs masked salary and includeSignTags', () => {
    const incomeWithSalary = renderEmploymentLetterPdf({
      ...baseDoc,
      letterKind: 'income_verification',
      includeSalary: true,
      verifiedMonthlyGross: '28500000.50',
      salarySourceLabel: 'Hợp đồng lao động đang hiệu lực / Active employment contract',
      includeSignTags: false,
    });
    const incomeWithoutSalary = renderEmploymentLetterPdf({
      ...baseDoc,
      letterKind: 'income_verification',
      includeSalary: false,
      verifiedMonthlyGross: '28500000.50',
      salarySourceLabel: 'Hợp đồng lao động đang hiệu lực / Active employment contract',
      includeSignTags: false,
    });
    const incomeForSign = renderEmploymentLetterPdf({
      ...baseDoc,
      letterKind: 'income_verification',
      includeSalary: true,
      verifiedMonthlyGross: '28500000.50',
      salarySourceLabel: 'Hợp đồng lao động đang hiệu lực / Active employment contract',
      includeSignTags: true,
    });

    expect(Buffer.from(incomeWithSalary).equals(Buffer.from(incomeWithoutSalary))).toBe(false);
    expect(Buffer.from(incomeWithSalary).equals(Buffer.from(incomeForSign))).toBe(false);
  });

  it('builds safe titles, reference numbers, filenames, and zero em/en dashes', () => {
    expect(employmentLetterRefNumber(baseDoc.requestId)).toBe('XN-0195A1B2');
    const title = employmentLetterPdfTitle('Nguyễn Văn An \u2014 Phòng KT\u2013TC', 'income_verification');
    expect(title).not.toContain('\u2014');
    expect(title).not.toContain('\u2013');
    expect(title).toContain('Giấy xác nhận thu nhập');
    expect(employmentLetterPdfFilename('Nguyễn Thị Minh Ánh', 'employment_verification', baseDoc.requestId)).toBe(
      'xac-nhan-cong-tac-nguyen-thi-minh-anh-0195a1b2.pdf',
    );
    expect(employmentLetterPdfFilename('Trần Bình', 'income_verification', baseDoc.requestId)).toBe(
      'xac-nhan-thu-nhap-tran-binh-0195a1b2.pdf',
    );

    const dashedPdf = renderEmploymentLetterPdf({
      ...baseDoc,
      purpose: 'Xác nhận \u2014 vay vốn \u2013 ngân hàng',
    });
    const dashedAscii = Buffer.from(dashedPdf).toString('latin1');
    expect(dashedAscii).not.toContain('2013');
    expect(dashedAscii).not.toContain('2014');
  });
});
