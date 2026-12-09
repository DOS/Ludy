// SPDX-License-Identifier: AGPL-3.0-only
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { HR_DECLARATION_KINDS, zHrDeclarationDocument, zHrDeclarationExport, zHrDeclarationQuery, zHrLaborCheckAsk, hrDeclarationPeriodOk, type HrDeclarationDocument } from '@ludy/kernel-contract';
import { DECLARATION_KINDS, DECLARATION_LAYOUTS, build01Bhsb, build20Dkthtct, buildQuarterly, estimateBhxhBenefitReference } from '../src/declarations.ts';
import { CONTRACTOR_DECLARATION_KINDS, QTT_05_2_LAYOUT, buildQtt052 } from '../src/contractor-declarations.ts';
import { LABOR_REGISTER_KINDS } from '../src/labor-register.ts';
import { amountCell, buildDeclarationWorkbook } from '../src/declaration-xlsx.ts';

const INJECTIONS = ['=HYPERLINK("http://example.test","x")', '+84901234567', '-ABC', '@SUM(A1)', '\t=1+1'];

function documentWith(names: string[]): HrDeclarationDocument {
  const doc = buildQuarterly({
    quarter: '2026-Q3',
    employer: { name: INJECTIONS[0] as string, taxCode: '0100000000', address: null },
    persons: names.map((name, i) => ({ employeeId: String(i + 1), name, birthDate: null, taxCode: INJECTIONS[1] as string, insuranceNumber: null, identityNumber: INJECTIONS[3] as string, startedOn: '2025-01-01', endedOn: null, finalizationAuthorizedYears: [] })),
    lines: names.map((_, i) => ({
      month: '2026-07',
      employeeId: String(i + 1),
      kind: 'pay' as const,
      gross: '1234567890123456.78',
      employeeInsurance: '0',
      employerInsurance: '0',
      unionFee: '0',
      taxableIncome: '1000.5',
      pit: '100',
      breakdown: null,
    })),
    approvedMonths: ['2026-07'],
  });
  return zHrDeclarationDocument.parse({ ...doc, used: { months: ['2026-07'] } });
}

describe('the declaration workbook (#2533)', () => {
  it('writes every text cell as a string cell, never a formula, whatever the text starts with', async () => {
    const bytes = await buildDeclarationWorkbook(documentWith(INJECTIONS), 'Ludy');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    let checked = 0;
    for (const sheet of workbook.worksheets) {
      sheet.eachRow((row) =>
        row.eachCell((cell) => {
          expect(cell.formula, `${sheet.name} ${cell.address}`).toBeUndefined();
          expect(cell.type, `${sheet.name} ${cell.address}`).not.toBe(ExcelJS.ValueType.Formula);
          if (typeof cell.value === 'string') {
            expect(cell.type).toBe(ExcelJS.ValueType.String);
            checked += 1;
          }
        }),
      );
    }
    expect(checked).toBeGreaterThan(20);
    // The hostile names are in the file as text, byte for byte.
    const all = workbook.worksheets.flatMap((s) => {
      const out: string[] = [];
      s.eachRow((r) => r.eachCell((c) => out.push(String(c.value))));
      return out;
    });
    for (const text of INJECTIONS) expect(all).toContain(text);
  });

  it('says what the file is, which layout it has and that it is a draft, on every sheet', async () => {
    const bytes = await buildDeclarationWorkbook(documentWith(['An']), 'Ludy');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(workbook.worksheets.length).toBe(3);
    for (const sheet of workbook.worksheets) {
      const head = [1, 2, 3, 4].map((i) => String(sheet.getRow(i).getCell(1).value));
      expect(head[0]).toBe('BẢNG KÊ ĐỂ KHAI BÁO');
      expect(head.join(' ')).toContain(DECLARATION_LAYOUTS.kk.version);
      expect(head.join(' ')).toContain('BẢN NHÁP');
    }
    expect(workbook.creator).toBe('Ludy');
  });

  it('keeps an amount exact: a number cell only when Excel would show the same decimal, else the decimal as text', () => {
    expect(amountCell('1500000.00')).toEqual({ kind: 'number', value: 1500000, numFmt: '#,##0' });
    expect(amountCell('0.00')).toMatchObject({ kind: 'number', value: 0 });
    expect(amountCell('1234567890123456.78')).toEqual({ kind: 'text', value: '1234567890123456.78' });
    expect(amountCell('1000.50')).toMatchObject({ kind: 'number', value: 1000.5, numFmt: '#,##0.0' });
  });
});

describe('the declaration contract matches the module', () => {
  it('names the same kinds, and checks the period by kind', () => {
    expect([...HR_DECLARATION_KINDS]).toEqual([...DECLARATION_KINDS, ...LABOR_REGISTER_KINDS, ...CONTRACTOR_DECLARATION_KINDS]);
    expect(hrDeclarationPeriodOk('d02lt', '2026-09')).toBe(true);
    expect(hrDeclarationPeriodOk('d02lt', '2026-13')).toBe(false);
    expect(hrDeclarationPeriodOk('kk', '2026-Q4')).toBe(true);
    expect(hrDeclarationPeriodOk('kk', '2026-Q5')).toBe(false);
    expect(hrDeclarationPeriodOk('qtt', '2026')).toBe(true);
    expect(hrDeclarationPeriodOk('certificate', '2026-09')).toBe(false);
    expect(hrDeclarationPeriodOk('labor_register', '2026-06-30')).toBe(true);
    expect(hrDeclarationPeriodOk('labor_register', '2024-02-29')).toBe(true);
    expect(hrDeclarationPeriodOk('labor_register', '2026-02-29')).toBe(false);
    expect(hrDeclarationPeriodOk('labor_register', '2026-04-31')).toBe(false);
    expect(hrDeclarationPeriodOk('labor_register', '2019-12-31')).toBe(false);
    expect(hrDeclarationPeriodOk('01pli', '2026-H1')).toBe(true);
    expect(hrDeclarationPeriodOk('01pli', '2026-H2')).toBe(true);
    expect(hrDeclarationPeriodOk('01pli', '2026')).toBe(true);
    expect(hrDeclarationPeriodOk('01pli', '2026-H3')).toBe(false);
    expect(hrDeclarationPeriodOk('01pli', '2026-06-30')).toBe(false);
    expect(zHrDeclarationQuery.safeParse({ kind: 'kk', period: '2026-09' }).success).toBe(false);
    expect(zHrDeclarationQuery.safeParse({ kind: 'kk', period: '2026-Q3', extra: 1 }).success).toBe(false);
    expect(zHrDeclarationQuery.safeParse({ kind: 'labor_register', period: '2026-06-30' }).success).toBe(true);
    expect(zHrDeclarationQuery.safeParse({ kind: '01pli', period: '2026-H1' }).success).toBe(true);
    expect(zHrDeclarationExport.safeParse({ kind: '01pli', period: '2026-H1', rows: 2, months: [], via: 'xlsx' }).success).toBe(true);
    expect(zHrLaborCheckAsk.safeParse({ kind: 'labor_register', period: '2026-06-30', lang: 'vi' }).success).toBe(true);
    expect(zHrLaborCheckAsk.safeParse({ kind: 'labor_register', period: '2026-02-30' }).success).toBe(false);
    expect(hrDeclarationPeriodOk('01bhsb', '2027-04')).toBe(true);
    expect(hrDeclarationPeriodOk('01bhsb', '2027')).toBe(false);
    expect(hrDeclarationPeriodOk('20dkthtct', '2027')).toBe(true);
    expect(hrDeclarationPeriodOk('20dkthtct', '2027-04')).toBe(true);
    expect(hrDeclarationPeriodOk('20dkthtct', '2027-13')).toBe(false);
    expect(zHrLaborCheckAsk.safeParse({ kind: '01bhsb', period: '2027-04', lang: 'vi' }).success).toBe(true);
    expect(zHrLaborCheckAsk.safeParse({ kind: '20dkthtct', period: '2027', lang: 'vi' }).success).toBe(true);
  });

  it('builds draft 01B-HSB and 20-DK-TH-TCT workbooks with decimal.js benefit calculation and formula injection protection', async () => {
    // Sickness: 75% * (12,000,000 / 24) * 4 = 1,500,000; Maternity: 100% * (15,000,000 / 30) * 6 = 3,000,000
    expect(estimateBhxhBenefitReference('sickness_bhxh', '12000000', '4')).toBe('1500000');
    expect(estimateBhxhBenefitReference('maternity_bhxh', '15000000', '6')).toBe('3000000');
    expect(estimateBhxhBenefitReference('sickness_bhxh', null, '4')).toBe('0');

    const doc01b = build01Bhsb({
      month: '2027-04',
      employer: { name: INJECTIONS[0] as string, taxCode: '0100000000', address: null },
      priorApprovedMonth: '2027-03',
      claims: [
        {
          employeeId: 'e1',
          name: INJECTIONS[1] as string,
          erased: false,
          birthDate: '1992-05-10',
          identityNumber: '001092000001',
          insuranceNumber: null,
          claimKind: 'sickness_bhxh',
          startOn: '2027-04-02',
          endOn: '2027-04-05',
          days: '4',
          hospitalDischargeOn: null,
          bhxhCertificateNo: '=CMD|calc',
          insuredWage: '12000000',
          source: 'request',
        },
      ],
    });
    const parsed01b = zHrDeclarationDocument.parse({ ...doc01b, used: { months: ['2027-03'] } });
    expect(parsed01b.draft).toContain('BẢN NHÁP');
    expect(parsed01b.sheets[0]?.rows[0]?.estimatedBenefit).toBe('1500000.00');
    const bytes01b = await buildDeclarationWorkbook(parsed01b, 'Ludy');
    const wb01b = new ExcelJS.Workbook();
    await wb01b.xlsx.load(bytes01b.buffer.slice(bytes01b.byteOffset, bytes01b.byteOffset + bytes01b.byteLength) as ArrayBuffer);
    wb01b.worksheets.forEach((s) =>
      s.eachRow((r) =>
        r.eachCell((c) => {
          expect(c.formula).toBeUndefined();
          expect(c.type).not.toBe(ExcelJS.ValueType.Formula);
        }),
      ),
    );

    const doc20 = build20Dkthtct({
      period: '2027',
      employer: { name: 'Cong ty ABC', taxCode: '0100000000', address: null },
      pendingRequestCount: 2,
      dependents: [
        {
          employeeId: 'e1',
          employeeName: 'Nguyen Van An',
          employeeTaxCode: '8000000001',
          employeeIdentityNumber: '001090000001',
          dependentId: 'd1',
          dependentName: '=SUM(1,2)',
          relationship: 'child',
          birthDate: '2012-06-01',
          identityNumber: null,
          taxCode: null,
          registeredOn: '2027-01-01',
          endedOn: null,
          erased: false,
        },
      ],
    });
    const parsed20 = zHrDeclarationDocument.parse({ ...doc20, used: { months: [] } });
    expect(parsed20.draft).toContain('BẢN NHÁP');
    expect(parsed20.notes.some((n) => n.includes('2 yêu cầu đăng ký người phụ thuộc'))).toBe(true);
    const bytes20 = await buildDeclarationWorkbook(parsed20, 'Ludy');
    const wb20 = new ExcelJS.Workbook();
    await wb20.xlsx.load(bytes20.buffer.slice(bytes20.byteOffset, bytes20.byteOffset + bytes20.byteLength) as ArrayBuffer);
    expect(wb20.worksheets[0]?.name).toBe('20-DK-TH-TCT');

    const doc052 = buildQtt052({
      year: 2026,
      employer: { name: INJECTIONS[0] as string, taxCode: '0100000000', address: null },
      contractors: [
        {
          contractorId: 'c1',
          name: INJECTIONS[1] as string,
          erased: false,
          residencyStatus: 'resident',
          taxCode: INJECTIONS[3] as string,
          identityNumber: '079092000001',
          hasActiveCommitment08: false,
          payoutCount: 2,
          gross: '5000000',
          withheldBase: '5000000',
          pit: '500000',
          net: '4500000',
          splitWarningCount: 1,
        },
      ],
    });
    const parsed052 = zHrDeclarationDocument.parse({ ...doc052, used: { months: [] } });
    expect(parsed052.layout).toEqual(QTT_05_2_LAYOUT);
    expect(parsed052.draft).toContain('BẢN NHÁP');
    expect(parsed052.sheets[1]?.totals?.pit).toBe('500000.00');
    const bytes052 = await buildDeclarationWorkbook(parsed052, 'Ludy');
    const wb052 = new ExcelJS.Workbook();
    await wb052.xlsx.load(bytes052.buffer.slice(bytes052.byteOffset, bytes052.byteOffset + bytes052.byteLength) as ArrayBuffer);
    wb052.worksheets.forEach((s) =>
      s.eachRow((r) =>
        r.eachCell((c) => {
          expect(c.formula).toBeUndefined();
          expect(c.type).not.toBe(ExcelJS.ValueType.Formula);
        }),
      ),
    );
  });
});
