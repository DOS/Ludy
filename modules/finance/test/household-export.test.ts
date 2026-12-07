// SPDX-License-Identifier: AGPL-3.0-only
// The S1a-HKD workbook (#2517), the 01/CNKD worksheet workbook (#2518) and the 02/CNKD-TNCN-QTT annual worksheet workbook (#5285): the household's name and tax code, the book's title, the period and the day the books were opened, the rows with exact amounts, a total and a place for the
// signature; text is never read as a formula; the note about the unchecked layout shows while the book's row is `commentary`.
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import type { HouseholdCnkd, HouseholdQtt, HouseholdS1a, HouseholdYearToDate } from '@ludy/kernel-contract';
import { HOUSEHOLD_PROVISIONAL_LABEL } from '@ludy/kernel-contract';
import { buildCnkdWorkbook, buildQttWorkbook, buildS1aWorkbook } from '../src/household-export.ts';

const book = (over: Partial<HouseholdS1a> = {}): HouseholdS1a => ({
  period: { period: '2026-09', from: '2026-09-01', to: '2026-09-30' },
  household: { name: 'Hộ kinh doanh Nguyễn Văn A', taxCode: '001234567890', representativeName: 'Nguyễn Văn A', openedOn: '2026-01-01' },
  form: { book: 'S1a', version: '2026.1', name: 'Sổ doanh thu bán hàng hóa, dịch vụ (S1a-HKD)', status: 'commentary' },
  rows: [
    { entryId: '00000000-0000-4000-8000-000000000001', date: '2026-09-05', reference: '1C26TAA-00000042', description: 'Bán có hóa đơn', amount: '100000', reversal: false },
    { entryId: '00000000-0000-4000-8000-000000000002', date: '2026-09-20', reference: null, description: '=HYPERLINK("http://evil")', amount: '1234567890123456.5', reversal: false },
    { entryId: '00000000-0000-4000-8000-000000000003', date: '2026-09-25', reference: null, description: 'Đảo bán hàng lẻ', amount: '-60000', reversal: true },
  ],
  total: '1234567890163456.5',
  ...over,
});

async function sheetOf(b: HouseholdS1a): Promise<ExcelJS.Worksheet> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await buildS1aWorkbook(b)) as unknown as ArrayBuffer);
  const sheet = workbook.getWorksheet('S1a-HKD');
  if (!sheet) throw new Error('no sheet');
  return sheet;
}
const texts = (sheet: ExcelJS.Worksheet) => {
  const out: string[] = [];
  sheet.eachRow((row) => row.eachCell((cell) => out.push(String(cell.value))));
  return out;
};

describe('the S1a-HKD workbook', () => {
  it('heads the book with the household, the title, the period and the day it was opened, and ends with a signature place', async () => {
    const all = texts(await sheetOf(book()));
    expect(all).toContain('HỘ, CÁ NHÂN KINH DOANH: Hộ kinh doanh Nguyễn Văn A');
    expect(all).toContain('Mã số thuế: 001234567890');
    expect(all).toContain('SỔ DOANH THU BÁN HÀNG HÓA, DỊCH VỤ (S1A-HKD)');
    expect(all).toContain('Kỳ: từ 01/09/2026 đến 30/09/2026');
    expect(all).toContain('Ngày mở sổ: 01/01/2026');
    expect(all).toContain('Người đại diện hộ kinh doanh');
    expect(all).toContain('(Ký, họ tên)');
    expect(all).toContain('Nguyễn Văn A');
  });

  it('writes each row with its date, document, description and exact amount, and the total', async () => {
    const sheet = await sheetOf(book());
    const rows = new Map<string, ExcelJS.Row>();
    sheet.eachRow((row) => rows.set(String(row.getCell(3).value), row));
    const first = rows.get('Bán có hóa đơn');
    expect([first?.getCell(1).value, first?.getCell(2).value, first?.getCell(4).value]).toEqual(['05/09/2026', '1C26TAA-00000042', 100000]);
    // A reversal is marked and negative; an amount Excel cannot hold exactly stays exact text.
    expect(rows.get('Đảo bán hàng lẻ (bút toán đảo)')?.getCell(4).value).toBe(-60000);
    expect(rows.get('=HYPERLINK("http://evil")')?.getCell(4).value).toBe('1234567890123456.5');
    expect(rows.get('Cộng')?.getCell(4).value).toBe('1234567890163456.5');
  });

  it('never reads a description as a formula', async () => {
    const sheet = await sheetOf(book());
    let found = false;
    sheet.eachRow((row) => {
      const cell = row.getCell(3);
      if (cell.value === '=HYPERLINK("http://evil")') {
        found = true;
        expect(cell.type).toBe(ExcelJS.ValueType.String);
        expect(cell.numFmt).toBe('@');
      }
    });
    expect(found).toBe(true);
  });

  it('says the layout is waiting for the accountant while the row is commentary, and not once it is confirmed', async () => {
    expect(texts(await sheetOf(book())).some((t) => t.startsWith('Ghi chú: bố cục sổ đang chờ kế toán'))).toBe(true);
    expect(texts(await sheetOf(book({ form: { book: 'S1a', version: '2026.1', name: 'Sổ', status: 'confirmed' } }))).some((t) => t.startsWith('Ghi chú'))).toBe(false);
  });
});

const sheetData = (over: Partial<HouseholdCnkd> = {}): HouseholdCnkd => ({
  period: { year: 2026, quarter: 4, from: '2026-10-01', to: '2026-12-31' },
  household: { name: 'Hộ kinh doanh Nguyễn Văn A', taxCode: '001234567890', representativeName: 'Nguyễn Văn A' },
  form: { form: '01/CNKD', version: '2026.2', name: 'Tờ khai thuế đối với hộ kinh doanh (01/CNKD)', status: 'confirmed' },
  revenue: '1600000',
  lines: [
    { trade: 'goods', revenue: '1000000', vatPercent: '1', pitPercent: '0.5', vat: '10000', pit: '5000' },
    { trade: 'services', revenue: '600000', vatPercent: '5', pitPercent: '2', vat: '30000', pit: '12000' },
  ],
  unassigned: '0',
  totals: { revenue: '1600000', vat: '40000', pit: '17000', tax: '57000' },
  vatCut: { answer: 'no', percent: '20.0000', applied: false, lines: [{ trade: 'goods', cut: '0', vatPayable: '10000' }, { trade: 'services', cut: '0', vatPayable: '30000' }], total: { cut: '0', vatPayable: '40000' }, ifEligible: null },
  yearToDate: { year: 2026, revenueToDate: '1500000', revenueBefore: '0', threshold: { amount: '1000000000', effectiveFrom: '2026-01-01', status: 'confirmed' }, crossed: false, deductionTrade: null, deductionAllocation: [], deductionMode: null, deductionNeeded: false, deductionShort: false, payable: { vatBefore: '0', vatCut: '0', vat: '0', pitBefore: '0', pitCut: '0', pit: '0' }, pitCut: null },
  withheld: { total: '4200', settlements: [{ id: '00000000-0000-4000-8000-0000000000a1', platform: 'shopee', periodStart: '2026-10-01', periodEnd: '2026-10-15', taxWithheld: '4200' }] },
  platformWithheldRevenue: '0',
  exempt: '0',
  due: '52800',
  overpaid: '0',
  unconfirmed: [],
  commentary: false,
  ...over,
});

async function cnkdSheet(d: HouseholdCnkd): Promise<ExcelJS.Worksheet> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await buildCnkdWorkbook(d)) as unknown as ArrayBuffer);
  const sheet = workbook.getWorksheet('01-CNKD');
  if (!sheet) throw new Error('no sheet');
  return sheet;
}

describe('the 01/CNKD worksheet workbook', () => {
  it('heads the worksheet with the household, the form and the quarter, and says it is a worksheet that Ludy does not file', async () => {
    const all = texts(await cnkdSheet(sheetData()));
    expect(all).toContain('HỘ, CÁ NHÂN KINH DOANH: Hộ kinh doanh Nguyễn Văn A');
    expect(all).toContain('Mã số thuế: 001234567890');
    expect(all).toContain('BẢNG TÍNH TỜ KHAI THUẾ ĐỐI VỚI HỘ KINH DOANH (01/CNKD)');
    // The form's own name already begins with "Tờ khai": the title does not say it twice.
    expect(all.some((t) => t.includes('TỜ KHAI TỜ KHAI'))).toBe(false);
    expect(all).toContain('Phiên bản mẫu: 2026.2');
    expect(all).toContain('Kỳ tính thuế: quý 4 năm 2026 (từ 01/10/2026 đến 31/12/2026)');
    expect(all.some((t) => t.includes('Ludy không nộp tờ khai'))).toBe(true);
    expect(all).toContain('(Ký, họ tên)');
    // The file notes that the threshold deduction is worked out in the yearly section.
    expect(all.some((t) => t.includes('được tính ở mục thuế theo doanh thu cả năm'))).toBe(true);
  });

  it('writes revenue, percentages and tax by trade, the totals, the withheld tax and what is left to pay', async () => {
    const sheet = await cnkdSheet(sheetData());
    const rows = new Map<string, ExcelJS.Row>();
    sheet.eachRow((row) => rows.set(String(row.getCell(1).value), row));
    const goods = rows.get('Phân phối, cung cấp hàng hóa');
    expect([goods?.getCell(2).value, goods?.getCell(3).value, goods?.getCell(4).value, goods?.getCell(5).value, goods?.getCell(6).value]).toEqual([1000000, '1', 10000, '0.5', 5000]);
    const services = rows.get('Dịch vụ');
    expect([services?.getCell(2).value, services?.getCell(4).value, services?.getCell(6).value]).toEqual([600000, 30000, 12000]);
    const total = rows.get('Cộng');
    expect([total?.getCell(2).value, total?.getCell(4).value, total?.getCell(6).value]).toEqual([1600000, 40000, 17000]);
    expect(rows.get('Tổng thuế GTGT và TNCN theo tỷ lệ trên doanh thu của kỳ, chưa xét ngưỡng năm')?.getCell(2).value).toBe(57000);
    expect(rows.get('  shopee, 01/10/2026 - 15/10/2026')?.getCell(2).value).toBe(4200);
    expect(rows.get('Cộng thuế đã khấu trừ')?.getCell(2).value).toBe(4200);
    expect(rows.get('Số thuế còn phải nộp')?.getCell(2).value).toBe(52800);
    expect(rows.has('Số thuế đã khấu trừ vượt số phải nộp')).toBe(false);
  });

  it('carries no label once every row is confirmed', async () => {
    const sheet = await cnkdSheet(sheetData());
    expect(texts(sheet).some((t) => t.toLowerCase().includes('số liệu tạm'))).toBe(false);
    expect(sheet.getRow(8).getCell(7).value).toBeNull();
  });

  it('says on top that the figures are provisional, lists the rows still waiting, and labels every figure that depends on them while a row is commentary (#2518)', async () => {
    const sheet = await cnkdSheet(
      sheetData({
        commentary: true,
        form: { form: '01/CNKD', version: '2026.1', name: 'Tờ khai thuế đối với hộ kinh doanh (01/CNKD)', status: 'commentary' },
        unconfirmed: [
          { kind: 'form', key: '01/CNKD 2026.1', effectiveFrom: '2026-01-01' },
          { kind: 'rate', key: 'goods', effectiveFrom: '2026-01-01' },
        ],
        overpaid: '3500',
        due: '0',
      }),
    );
    const all = texts(sheet);
    // On top, the label in capitals, then the rows that wait for the accountant; the file still says Ludy files nothing.
    expect(HOUSEHOLD_PROVISIONAL_LABEL).toBe('Số liệu tạm, kế toán chưa xác nhận tỷ lệ');
    expect(all).toContain(HOUSEHOLD_PROVISIONAL_LABEL.toUpperCase());
    expect(all).toContain('  Chưa xác nhận: mẫu 01/CNKD 2026.1, hiệu lực từ 01/01/2026');
    expect(all).toContain('  Chưa xác nhận: tỷ lệ thuế của ngành "Phân phối, cung cấp hàng hóa", từ 01/01/2026');
    expect(all.some((t) => t.includes('Ludy không nộp tờ khai'))).toBe(true);
    // The label sits in the note column of each figure that depends on a rule, and not on the tax the platforms withheld (a settlement fact).
    const rows = new Map<string, ExcelJS.Row>();
    sheet.eachRow((row) => rows.set(String(row.getCell(1).value), row));
    const note = (label: string) => rows.get(label)?.getCell(7).value;
    expect(note('Ngành nghề')).toBe('Ghi chú');
    for (const label of ['Phân phối, cung cấp hàng hóa', 'Dịch vụ', 'Cộng', 'Tổng thuế GTGT và TNCN theo tỷ lệ trên doanh thu của kỳ, chưa xét ngưỡng năm', 'Số thuế còn phải nộp', 'Số thuế đã khấu trừ vượt số phải nộp']) {
      expect(note(label), label).toBe(HOUSEHOLD_PROVISIONAL_LABEL);
    }
    expect(note('  shopee, 01/10/2026 - 15/10/2026') ?? null).toBeNull();
    expect(note('Cộng thuế đã khấu trừ') ?? null).toBeNull();
    // The figures themselves are the same as in a confirmed file.
    expect(rows.get('Số thuế đã khấu trừ vượt số phải nộp')?.getCell(2).value).toBe(3500);
  });

  it('shows the overpaid line only when more was withheld than owed, and never reads a name as a formula', async () => {
    const sheet = await cnkdSheet(sheetData({ due: '0', overpaid: '3500', household: { name: '=HYPERLINK("http://evil")', taxCode: null, representativeName: null } }));
    const rows = new Map<string, ExcelJS.Row>();
    sheet.eachRow((row) => rows.set(String(row.getCell(1).value), row));
    expect(rows.get('Số thuế đã khấu trừ vượt số phải nộp')?.getCell(2).value).toBe(3500);
    const first = sheet.getRow(1).getCell(1);
    expect(typeof first.value).toBe('string');
    expect(first.value).toBe('HỘ, CÁ NHÂN KINH DOANH: =HYPERLINK("http://evil")');
  });
});

describe('the 01/CNKD worksheet and the Decree 174 VAT cut (#3710)', () => {
  const rowsOf = async (d: HouseholdCnkd) => {
    const rows = new Map<string, ExcelJS.Row>();
    (await cnkdSheet(d)).eachRow((row) => rows.set(String(row.getCell(1).value), row));
    return rows;
  };

  it('writes the cut and the tax after it when the profile answered yes', async () => {
    const rows = await rowsOf(
      sheetData({
        vatCut: { answer: 'yes', percent: '20.0000', applied: true, lines: [{ trade: 'goods', cut: '2000', vatPayable: '8000' }, { trade: 'services', cut: '6000', vatPayable: '24000' }], total: { cut: '8000', vatPayable: '32000' }, ifEligible: null },
        due: '44800',
      }),
    );
    expect(rows.get('Giảm thuế GTGT 20.0000% theo Nghị định 174 (theo tỷ lệ của kỳ, tham khảo)')?.getCell(2).value).toBe(8000);
    // VAT payable 32000 plus the PIT 17000.
    expect(rows.get('Tổng thuế GTGT và TNCN sau giảm, theo tỷ lệ trên doanh thu của kỳ, chưa xét ngưỡng năm')?.getCell(2).value).toBe(49000);
    expect(rows.get('Số thuế còn phải nộp')?.getCell(2).value).toBe(44800);
  });

  it('says what the VAT would be if eligible when the profile has no answer, and writes no cut row', async () => {
    const d = sheetData({
      vatCut: { answer: null, percent: '20.0000', applied: false, lines: [{ trade: 'goods', cut: '0', vatPayable: '10000' }, { trade: 'services', cut: '0', vatPayable: '30000' }], total: { cut: '0', vatPayable: '40000' }, ifEligible: { cut: '8000', vatPayable: '32000' } },
    });
    expect(texts(await cnkdSheet(d)).some((t) => t.includes('nếu thuộc diện được giảm, thuế GTGT sẽ là 32000 đồng (giảm 8000 đồng)'))).toBe(true);
    expect((await rowsOf(d)).has('Tổng thuế GTGT và TNCN sau giảm, theo tỷ lệ trên doanh thu của kỳ, chưa xét ngưỡng năm')).toBe(false);
  });

  it('writes nothing about the cut when the answer is no', async () => {
    expect(texts(await cnkdSheet(sheetData())).some((t) => t.includes('Nghị định 174'))).toBe(false);
  });
});


describe('the 01/CNKD worksheet and the yearly rule (#3710 slice 3)', () => {
  const allText = async (d: HouseholdCnkd) => texts(await cnkdSheet(d));
  const amountOf = async (d: HouseholdCnkd, label: string) => {
    let value: ExcelJS.CellValue | undefined;
    (await cnkdSheet(d)).eachRow((row) => {
      if (row.getCell(1).value === label) value = row.getCell(2).value;
    });
    return value;
  };
  const YT: HouseholdYearToDate = { year: 2026, revenueToDate: '1500000000', revenueBefore: '1000000000', threshold: { amount: '1000000000', effectiveFrom: '2026-01-01', status: 'confirmed' }, crossed: true, deductionTrade: 'goods', deductionAllocation: [{ trade: 'goods', amount: '1000000000' }], deductionMode: 'default', deductionNeeded: false, deductionShort: false, payable: { vatBefore: '12000000', vatCut: '2400000', vat: '9600000', pitBefore: '1000000', pitCut: '300000', pit: '700000' }, pitCut: { percent: '30', ceiling: '3000000000', applied: true } };
  it('says nothing is owed yet below the threshold', async () => {
    const d = sheetData();
    expect((await allText(d)).some((t) => t.includes('chưa vượt ngưỡng nên chưa phải nộp thuế'))).toBe(true);
    expect(await amountOf(d, 'Doanh thu lũy kế từ đầu năm')).toBe(1500000);
    expect(await amountOf(d, 'Ngưỡng doanh thu năm 2026 (từ 01/01/2026): chưa vượt')).toBe(1000000000);
  });

  it('writes each amount of the period when the threshold is crossed', async () => {
    const d = sheetData({ yearToDate: YT });
    expect(await amountOf(d, 'Doanh thu lũy kế từ đầu năm')).toBe(1500000000);
    expect(await amountOf(d, 'Ngưỡng doanh thu năm 2026 (từ 01/01/2026): đã vượt')).toBe(1000000000);
    expect((await allText(d)).some((t) => t.includes('chưa vượt ngưỡng'))).toBe(false);
    expect(await amountOf(d, 'Thuế GTGT của kỳ theo doanh thu cả năm (trước giảm)')).toBe(12000000);
    expect(await amountOf(d, 'Giảm thuế GTGT theo Nghị định 174')).toBe(2400000);
    expect(await amountOf(d, 'Thuế GTGT phải nộp của kỳ')).toBe(9600000);
    // On 01/CNKD (#6781): PIT stays before the Decree 398 cut, and the 30% cut is shown on its own separate line naming the Decree 398 form.
    expect(await amountOf(d, '  Mức trừ ngành Phân phối, cung cấp hàng hóa')).toBe(1000000000);
    expect(await amountOf(d, 'Thuế TNCN phải nộp của kỳ trên 01/CNKD (trước giảm Nghị định 398)')).toBe(1000000);
    expect(await amountOf(d, 'Giảm thuế TNCN 30% khai riêng theo mẫu Nghị định 398/2026 (không trừ vào 01/CNKD)')).toBe(300000);
    expect(await amountOf(d, 'Thuế TNCN phải nộp của kỳ')).toBeUndefined();
  });

  it('uses the updated 3%/1.5% label without naming food and drink, names the two new trade groups, and writes the 50,000 VND exemption row when exempt (#6781)', async () => {
    const d = sheetData({
      lines: [
        { trade: 'catering', revenue: '1000000', vatPercent: '3', pitPercent: '1.5', vat: '30000', pit: '15000' },
        { trade: 'asset_rental_agents', revenue: '200000', vatPercent: '5', pitPercent: '5', vat: '10000', pit: '10000' },
        { trade: 'property_rental', revenue: '200000', vatPercent: '5', pitPercent: '5', vat: '10000', pit: '10000' },
      ],
      exempt: '50000',
      due: '0',
    });
    const all = await allText(d);
    expect(all).toContain('Sản xuất, vận tải, dịch vụ gắn với hàng hóa, xây dựng có bao thầu nguyên vật liệu');
    expect(all.some((t) => t.toLowerCase().includes('ăn uống'))).toBe(false);
    expect(all).toContain('Cho thuê tài sản, đại lý bảo hiểm, xổ số, bán hàng đa cấp');
    expect(all).toContain('Cho thuê bất động sản (trừ hoạt động lưu trú)');
    expect(await amountOf(d, 'Số thuế được miễn (từ 50.000 đồng trở xuống theo Nghị định 252)')).toBe(50000);
    expect(await amountOf(d, 'Số thuế còn phải nộp')).toBe(0);
    // When nothing is exempt (e.g. 50,001 VND payable), the exemption row is omitted.
    expect(await amountOf(sheetData({ exempt: '0', due: '50001' }), 'Số thuế được miễn (từ 50.000 đồng trở xuống theo Nghị định 252)')).toBeUndefined();
  });

  it('writes a separate platform-withheld revenue memo line on 01/CNKD when non-zero and omits it when zero (#6785)', async () => {
    const memoLabel = 'Doanh thu qua sàn thương mại điện tử đã khấu trừ thuế (dòng ghi chú, mẫu 01/CNKD chưa có chỉ tiêu riêng)';
    expect(await amountOf(sheetData({ platformWithheldRevenue: '280000' }), memoLabel)).toBe(280000);
    expect(await amountOf(sheetData({ platformWithheldRevenue: '0' }), memoLabel)).toBeUndefined();
  });

  it('asks the household to choose the trade that takes the deduction and writes no PIT figure', async () => {
    const d = sheetData({ yearToDate: { ...YT, deductionTrade: null, deductionNeeded: true, deductionShort: false, payable: null } });
    expect((await allText(d)).some((t) => t.includes('hãy chọn ngành nghề được trừ'))).toBe(true);
    expect(await amountOf(d, 'Thuế TNCN phải nộp của kỳ')).toBeUndefined();
    expect(await amountOf(d, 'Thuế GTGT phải nộp của kỳ')).toBeUndefined();
  });

  it('says the PIT is held back for the accountant when no trade reaches the threshold', async () => {
    const d = sheetData({ yearToDate: { ...YT, deductionTrade: null, deductionNeeded: false, deductionShort: true, payable: null, pitCut: null } });
    expect((await allText(d)).some((t) => t.includes('Chưa ngành nghề nào có doanh thu đạt ngưỡng') && t.includes('chờ kế toán xác nhận'))).toBe(true);
    expect((await allText(d)).some((t) => t.includes('hãy chọn ngành nghề'))).toBe(false);
    expect(await amountOf(d, 'Thuế TNCN phải nộp của kỳ')).toBeUndefined();
  });

  it('says the revenue is not all on a trade when the payable is null', async () => {
    const d = sheetData({ yearToDate: { ...YT, payable: null } });
    expect((await allText(d)).some((t) => t.includes('chưa được gán hết cho ngành nghề'))).toBe(true);
    expect(await amountOf(d, 'Thuế GTGT phải nộp của kỳ')).toBeUndefined();
  });

  it('names the unconfirmed threshold and the PIT cut', async () => {
    const d = sheetData({ commentary: true, unconfirmed: [{ kind: 'threshold', key: 'no_tax_revenue', effectiveFrom: '2026-01-01' }, { kind: 'reduction', key: 'pit', effectiveFrom: '2026-07-01' }] });
    const all = await allText(d);
    expect(all).toContain('  Chưa xác nhận: ngưỡng doanh thu năm, từ 01/01/2026');
    expect(all).toContain('  Chưa xác nhận: mức giảm thuế TNCN theo Nghị định 398, từ 01/07/2026');
  });
});

const QTT_LABELS: Record<string, string> = {
  '09': 'Doanh thu',
  '10': 'Các khoản chi được trừ',
  '11': 'Thu nhập tính thuế',
  '12': 'Thuế suất',
  '13': 'Số thuế phát sinh',
  '14': 'Thuế đã khấu trừ',
  '15': 'Thuế đã tạm nộp',
  '17': 'Tổng số thuế còn phải nộp',
  '19': 'Còn phải nộp sau miễn',
};
const QTT_AMOUNTS: Record<string, string> = { '09': String(1_800_000_000), '10': '870000000', '11': '930000000', '12': '15', '13': '139500000', '14': '10000000', '15': '50000000', '17': '79500000', '19': '79500000' };
const qttData = (over: Partial<HouseholdQtt> = {}): HouseholdQtt => ({
  period: { year: 2026, from: '2026-01-01', to: '2026-12-31', ended: true },
  household: { name: 'Hộ kinh doanh Nguyễn Văn A', taxCode: '001234567890', representativeName: 'Nguyễn Văn A' },
  form: { form: '02/CNKD-TNCN-QTT', version: '2026.1', name: 'Tờ khai quyết toán thuế thu nhập cá nhân (02/CNKD-TNCN-QTT)', status: 'confirmed' },
  lines: Object.keys(QTT_LABELS).map((code) => ({ code, label: QTT_LABELS[code] ?? code, amount: QTT_AMOUNTS[code] ?? '0' })),
  rate: { revenueOver: '0', percent: '15', effectiveFrom: '2026-01-01', status: 'confirmed' },
  threshold: '1000000000',
  unmappedCosts: '0',
  flaggedExpenses: [],
  excludedExpensesTotal: '0',
  holds: [],
  notes: ['costs_not_checked', 'reduction_not_in_form'],
  entered: { withheld: '10000000', prepaid: '50000000', noPaymentRevenue: '0' },
  reduction: {
    percent: '30',
    ceiling: '10000000000',
    applies: true,
    cut: '41850000',
    before: { tax: '139500000', payable: '79500000', exempt: '0', due: '79500000', overpaid: '0' },
    after: { tax: '97650000', payable: '37650000', exempt: '0', due: '37650000', overpaid: '0' },
    effectiveFrom: '2026-01-01',
    status: 'confirmed',
  },
  unconfirmed: [],
  commentary: false,
  ...over,
});

async function qttSheet(d: HouseholdQtt, brand?: string): Promise<ExcelJS.Worksheet> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await buildQttWorkbook(d, brand)) as unknown as ArrayBuffer);
  const sheet = workbook.getWorksheet('02-CNKD-TNCN-QTT');
  if (!sheet) throw new Error('no sheet');
  return sheet;
}
// The row of a line by its code, as the file prints it ("[13]").
const qttRows = (sheet: ExcelJS.Worksheet) => {
  const rows = new Map<string, ExcelJS.Row>();
  sheet.eachRow((row) => rows.set(String(row.getCell(1).value), row));
  return rows;
};

describe('the 02/CNKD-TNCN-QTT annual worksheet workbook', () => {
  it('heads the worksheet with the household, the form and the year, and says it is a worksheet that Ludy does not file', async () => {
    const all = texts(await qttSheet(qttData()));
    expect(all).toContain('HỘ, CÁ NHÂN KINH DOANH: Hộ kinh doanh Nguyễn Văn A');
    expect(all).toContain('Mã số thuế: 001234567890');
    expect(all).toContain('BẢNG TÍNH TỜ KHAI QUYẾT TOÁN THUẾ THU NHẬP CÁ NHÂN (02/CNKD-TNCN-QTT)');
    expect(all.some((t) => t.includes('TỜ KHAI TỜ KHAI'))).toBe(false);
    expect(all).toContain('Phiên bản mẫu: 2026.1');
    expect(all).toContain('Kỳ tính thuế: năm 2026 (từ 01/01/2026 đến 31/12/2026)');
    expect(all.some((t) => t.includes('Ludy không nộp tờ khai'))).toBe(true);
    expect(all).toContain('(Ký, họ tên)');
  });

  it('names the product by the brand it is given in every line that speaks for it, never a fixed name', async () => {
    const all = texts(await qttSheet(qttData(), 'Acme'));
    expect(all.some((t) => t.includes('Acme không nộp tờ khai và không gửi dữ liệu'))).toBe(true);
    expect(all).toContain('Ghi chú: Acme chưa kiểm tra khoản chi nào có được trừ hay không; kế toán cần xem lại từng khoản.');
    expect(all).toContain('Acme không nộp tờ khai thay hộ kinh doanh.');
    expect(all.some((t) => t.includes('Ludy'))).toBe(false);
    // Without a brand the default product name is used, as in the other workbooks.
    expect(texts(await qttSheet(qttData())).some((t) => t.includes('Ludy không nộp tờ khai thay hộ kinh doanh.'))).toBe(true);
  });

  it('writes every line with its code and label, money as exact numbers and the rate as a percentage', async () => {
    const rows = qttRows(await qttSheet(qttData()));
    expect([rows.get('[09]')?.getCell(2).value, rows.get('[09]')?.getCell(3).value]).toEqual(['Doanh thu', 1_800_000_000]);
    expect(rows.get('[11]')?.getCell(3).value).toBe(930000000);
    expect(rows.get('[12]')?.getCell(3).value).toBe('15%');
    expect(rows.get('[13]')?.getCell(3).value).toBe(139500000);
    expect(rows.get('[17]')?.getCell(3).value).toBe(79500000);
    expect(rows.get('[19]')?.getCell(3).value).toBe(79500000);
  });

  it('gives the 30% cut before and after, says the lines are before it, and does not repeat the note about it', async () => {
    const sheet = await qttSheet(qttData());
    const all = texts(sheet);
    expect(all).toContain('Giảm 30% thuế thu nhập cá nhân (Nghị định 398/2026): số trước và sau khi giảm');
    expect(all.some((t) => t.includes('các dòng [13] đến [20] ở trên là số TRƯỚC khi giảm'))).toBe(true);
    const memo = new Map<string, ExcelJS.Row>();
    sheet.eachRow((row) => memo.set(String(row.getCell(2).value), row));
    expect([memo.get('Thuế phát sinh [13]')?.getCell(3).value, memo.get('Thuế phát sinh [13]')?.getCell(4).value]).toEqual([139500000, 97650000]);
    expect([memo.get('Số được giảm')?.getCell(3).value, memo.get('Số được giảm')?.getCell(4).value]).toEqual([0, 41850000]);
    expect([memo.get('Còn phải nộp [17]')?.getCell(3).value, memo.get('Còn phải nộp [17]')?.getCell(4).value]).toEqual([79500000, 37650000]);
    expect(all).not.toContain('Ghi chú: Tờ khai không có dòng cho khoản giảm thuế; các dòng [13] đến [20] là số trước khi giảm.');
    expect(all).toContain('Ghi chú: Ludy chưa kiểm tra khoản chi nào có được trừ hay không; kế toán cần xem lại từng khoản.');
  });

  it('says there is no cut above the ceiling, and keeps the note about the cut when there is no memo', async () => {
    const above = texts(await qttSheet(qttData({ reduction: { ...qttData().reduction!, applies: false, cut: '0', after: qttData().reduction!.before } })));
    expect(above).toContain('Doanh thu năm vượt 10000000000 đồng nên không được giảm.');
    const none = texts(await qttSheet(qttData({ reduction: null })));
    expect(none).not.toContain('Giảm 30% thuế thu nhập cá nhân (Nghị định 398/2026): số trước và sau khi giảm');
    expect(none).toContain('Ghi chú: Tờ khai không có dòng cho khoản giảm thuế; các dòng [13] đến [20] là số trước khi giảm.');
  });

  it('carries no provisional label when every row is confirmed, and labels the lines that depend on a rule while one is not', async () => {
    const confirmed = qttData();
    expect(texts(await qttSheet(confirmed))).not.toContain(HOUSEHOLD_PROVISIONAL_LABEL);
    const d = qttData({
      commentary: true,
      unconfirmed: [
        { kind: 'form', key: '02/CNKD-TNCN-QTT 2026.1', effectiveFrom: '2026-07-01' },
        { kind: 'rate', key: '15%', effectiveFrom: '2026-01-01' },
        { kind: 'group', key: '632', effectiveFrom: '2026-01-01' },
        { kind: 'reduction', key: 'pit', effectiveFrom: '2026-01-01' },
      ],
    });
    const sheet = await qttSheet(d);
    const all = texts(sheet);
    expect(all).toContain(HOUSEHOLD_PROVISIONAL_LABEL.toUpperCase());
    expect(all).toContain('  Chưa xác nhận: mẫu 02/CNKD-TNCN-QTT 2026.1, hiệu lực từ 01/07/2026');
    expect(all).toContain('  Chưa xác nhận: thuế suất 15% của bậc doanh thu, từ 01/01/2026');
    expect(all).toContain('  Chưa xác nhận: nhóm chi phí của tài khoản 632, từ 01/01/2026');
    expect(all).toContain('  Chưa xác nhận: mức giảm thuế TNCN theo Nghị định 398, từ 01/01/2026');
    // The memo table of the 30% cut is headed "Ghi chú" too, since its rows carry the label; the confirmed file has no such column header there.
    const memoHeadOf = (target: ExcelJS.Worksheet) => {
      const heads: ExcelJS.Row[] = [];
      target.eachRow((row) => {
        if (row.getCell(2).value === 'Khoản') heads.push(row);
      });
      return heads[0];
    };
    expect(memoHeadOf(sheet)?.getCell(5).value).toBe('Ghi chú');
    expect(memoHeadOf(sheet)?.getCell(3).value).toBe('Trước khi giảm');
    expect(memoHeadOf(await qttSheet(confirmed))?.getCell(5).value ?? null).toBeNull();
    const rows = qttRows(sheet);
    // The revenue [09] is the ledger's own movement of 511 and depends on no rule: no label. The tax [13] and what is left to pay [17] do.
    expect(rows.get('[09]')?.getCell(5).value ?? null).toBeNull();
    expect(rows.get('[13]')?.getCell(5).value).toBe(HOUSEHOLD_PROVISIONAL_LABEL);
    expect(rows.get('[17]')?.getCell(5).value).toBe(HOUSEHOLD_PROVISIONAL_LABEL);
  });

  it('never reads a household name as a formula', async () => {
    const sheet = await qttSheet(qttData({ household: { name: '=HYPERLINK("http://evil")', taxCode: null, representativeName: null } }));
    let found = false;
    sheet.eachRow((row) => {
      const cell = row.getCell(1);
      if (typeof cell.value === 'string' && cell.value.includes('=HYPERLINK')) {
        found = true;
        expect(cell.type).toBe(ExcelJS.ValueType.String);
        expect(cell.numFmt).toBe('@');
      }
    });
    expect(found).toBe(true);
  });
});
