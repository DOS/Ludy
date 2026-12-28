// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 66c custom Excel export templates & built-in presets (Refs #7990).
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_EXPORT_PRESETS,
  buildCustomExportWorkbook,
  buildPresetExportWorkbook,
  builtinPreset,
  resolveCashField,
  resolvePurchaseField,
  resolveSalesField,
  safeExportText,
} from '../src/export-templates.ts';
import {
  EMPTY_MISA_CATALOG_STORE,
  buildMisaCatalogCodeIndex,
  type MisaCatalogEntry,
} from '../src/domain/misa-catalog.ts';
import { cashRows, purchaseRows, salesRows, type CashVoucher, type PurchaseVoucher, type SalesVoucher } from '../src/misa.ts';

const SAMPLE_PURCHASE: PurchaseVoucher = {
  sourceId: '00000000-0000-7000-8000-000000000001',
  entryId: '00000000-0000-7000-8000-0000000000aa',
  entryDate: '2026-11-15',
  description: 'Mua dich vu phan mem',
  invoice: { series: '1C26TAA', number: '00001234', date: '2026-11-14' },
  vendor: { name: '=HYPERLINK("http://evil.example")', taxCode: '0312345678', address: '123 Le Loi, Q1' },
  vatAmount: '100000',
  lines: [
    {
      lineNo: 1,
      description: '+SUM(1,2) Dich vu cloud',
      unit: 'Thang',
      quantity: '2',
      unitPrice: '500000',
      amount: '1000000',
      vatRate: '10%',
      debitAccount: '6422',
    },
  ],
};

const SAMPLE_SALE: SalesVoucher = {
  sourceId: '00000000-0000-7000-8000-000000000002',
  entryId: '00000000-0000-7000-8000-0000000000bb',
  entryDate: '2026-11-16',
  description: 'Ban dich vu tu van',
  invoice: { series: '1C26TBB', number: '00000042', date: '2026-11-16' },
  customer: { name: 'Cong ty Khach Hang', taxCode: '0109998888', address: '456 Nguyen Hue' },
  receivableAccount: '131',
  vatAccount: '3331',
  vatAmount: '80000',
  lines: [
    {
      lineNo: 1,
      description: 'Tu van ke toan',
      unit: 'Goi',
      quantity: '1',
      unitPrice: '1000000',
      amount: '1000000',
      vatRate: '8%',
      revenueAccount: '5113',
    },
  ],
};

const SAMPLE_CASH: CashVoucher = {
  sourceId: '00000000-0000-7000-8000-000000000003',
  type: 'cash_receipt',
  code: 'PT00001',
  numberPeriod: '2026',
  date: '2026-11-17',
  cashAccount: '1111',
  party: { name: 'Cong ty A', taxCode: '0301112222', address: 'Ha Noi' },
  personName: 'Nguyen Van A',
  description: 'Thu tien khach hang',
  lines: [{ lineNo: 1, account: '131', amount: '2500000', memo: 'Thu cong no' }],
};

async function readWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as never);
  return wb;
}

describe('custom Excel export templates (Wave 66c)', () => {
  it('neutralizes Excel formula triggers with safeExportText', () => {
    expect(safeExportText('=CMD()')).toBe("'=CMD()");
    expect(safeExportText('+1+2')).toBe("'+1+2");
    expect(safeExportText('-100')).toBe("'-100");
    expect(safeExportText('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(safeExportText('Normal text')).toBe('Normal text');
  });

  it('ships built-in presets for misa_sme, fast_accounting, bravo, smart_pro, and easybooks across all 3 voucher kinds', () => {
    expect(BUILTIN_EXPORT_PRESETS).toHaveLength(15);
    expect(builtinPreset('misa_sme', 'purchase').columns.length).toBeGreaterThan(0);
    expect(builtinPreset('fast_accounting', 'sale').sheetName).toBe('Fast_Ban_Hang');
    expect(builtinPreset('bravo', 'cash').dateFormat).toBe('YYYY-MM-DD');
    expect(builtinPreset('smart_pro', 'purchase').sheetName).toBe('SmartPro_MuaHang');
    expect(builtinPreset('easybooks', 'sale').sheetName).toBe('EasyBooks_BanHang');
  });

  it('streams custom workbook with neutralized formula text, exact decimals, and configured date format', async () => {
    const rows = purchaseRows(SAMPLE_PURCHASE);
    const bytes = await buildCustomExportWorkbook(
      {
        sheetName: 'Custom_Mua',
        dateFormat: 'YYYY-MM-DD',
        columns: [
          { header: 'Ngay', fieldKey: 'entryDate' },
          { header: 'NCC', fieldKey: 'party.name' },
          { header: 'Dien giai', fieldKey: 'line.description' },
          { header: 'Tien hang', fieldKey: 'line.amount' },
          { header: 'Ghi chu', fieldKey: 'static', staticValue: 'Ludy' },
        ],
      },
      rows,
      resolvePurchaseField,
    );
    const wb = await readWorkbook(bytes);
    const sheet = wb.getWorksheet('Custom_Mua');
    expect(sheet).toBeDefined();
    const dataRow = sheet?.getRow(2);
    expect(dataRow?.getCell(1).numFmt).toBe('yyyy-mm-dd');
    expect(dataRow?.getCell(2).value).toBe("'=HYPERLINK(\"http://evil.example\")");
    expect(dataRow?.getCell(2).numFmt).toBe('@');
    expect(dataRow?.getCell(3).value).toBe("'+SUM(1,2) Dich vu cloud");
    expect(dataRow?.getCell(4).value).toBe(1000000);
    expect(dataRow?.getCell(5).value).toBe('Ludy');
  });

  it('delegates misa_sme preset directly and builds fast_accounting, bravo, smart_pro, and easybooks presets cleanly', async () => {
    const pBytes = await buildPresetExportWorkbook('misa_sme', 'purchase', purchaseRows(SAMPLE_PURCHASE));
    const pWb = await readWorkbook(pBytes);
    expect(pWb.getWorksheet('Chứng từ mua dịch vụ')).toBeDefined();

    const sBytes = await buildPresetExportWorkbook('fast_accounting', 'sale', salesRows(SAMPLE_SALE));
    const sWb = await readWorkbook(sBytes);
    expect(sWb.getWorksheet('Fast_Ban_Hang')).toBeDefined();

    const cBytes = await buildPresetExportWorkbook('bravo', 'cash', cashRows(SAMPLE_CASH));
    const cWb = await readWorkbook(cBytes);
    const cSheet = cWb.getWorksheet('Bravo_ThuChi');
    expect(cSheet).toBeDefined();
    expect(cSheet?.getRow(2).getCell(8).value).toBe(2500000);

    // Smart Pro: neutralizes formula text & writes exact decimals
    const spBytes = await buildPresetExportWorkbook('smart_pro', 'purchase', purchaseRows(SAMPLE_PURCHASE));
    const spWb = await readWorkbook(spBytes);
    const spSheet = spWb.getWorksheet('SmartPro_MuaHang');
    expect(spSheet).toBeDefined();
    expect(spSheet?.getRow(2).getCell(6).value).toBe("'=HYPERLINK(\"http://evil.example\")");
    expect(spSheet?.getRow(2).getCell(6).numFmt).toBe('@');
    expect(spSheet?.getRow(2).getCell(14).value).toBe(1000000);

    // EasyBooks: neutralizes formula text & writes exact decimals
    const ebBytes = await buildPresetExportWorkbook('easybooks', 'sale', salesRows(SAMPLE_SALE));
    const ebWb = await readWorkbook(ebBytes);
    const ebSheet = ebWb.getWorksheet('EasyBooks_BanHang');
    expect(ebSheet).toBeDefined();
    expect(ebSheet?.getRow(2).getCell(14).value).toBe(1000000);
    expect(ebSheet?.getRow(2).getCell(18).value).toBe(80000);
  });

  it('resolves sales and cash canonical fields accurately', () => {
    const sRow = salesRows(SAMPLE_SALE)[0];
    expect(sRow).toBeDefined();
    if (sRow) {
      expect(resolveSalesField(sRow, 'party.taxCode')).toEqual({ kind: 'text', value: '0109998888' });
      expect(resolveSalesField(sRow, 'line.debitAccount')).toEqual({ kind: 'text', value: '131' });
      expect(resolveSalesField(sRow, 'line.creditAccount')).toEqual({ kind: 'text', value: '5113' });
    }
    const cRow = cashRows(SAMPLE_CASH)[0];
    expect(cRow).toBeDefined();
    if (cRow) {
      expect(resolveCashField(cRow, 'personName')).toEqual({ kind: 'text', value: 'Nguyen Van A' });
      expect(resolveCashField(cRow, 'line.debitAccount')).toEqual({ kind: 'text', value: '1111' });
      expect(resolveCashField(cRow, 'line.creditAccount')).toEqual({ kind: 'text', value: '131' });
    }
  });

  it('resolves partner, item, and unit codes from MisaCatalogCodeIndex on Smart Pro, EasyBooks, Fast, Bravo, MISA SME, and custom templates', async () => {
    const entry = (code: string, overrides: Partial<MisaCatalogEntry> = {}): MisaCatalogEntry => ({
      entryKey: code.toLowerCase(),
      code,
      name: null,
      taxCode: null,
      address: null,
      unit: null,
      warehouseCode: null,
      stockAccount: null,
      parentCode: null,
      entryDate: null,
      voucherNo: null,
      debitAccount: null,
      creditAccount: null,
      amount: null,
      ...overrides,
    });
    const catalogIndex = buildMisaCatalogCodeIndex({
      ...EMPTY_MISA_CATALOG_STORE,
      partners: [
        entry('NCC01', { name: 'NCC Test', taxCode: '0312345678' }),
        entry('KH01', { name: 'Cong ty Khach Hang', taxCode: '0109998888' }),
      ],
      items: [
        entry('DV_CLOUD', { name: '+SUM(1,2) Dich vu cloud' }),
        entry('DV_TVKT', { name: 'Tu van ke toan' }),
      ],
      units: [
        entry('THANG_STD', { name: 'Thang' }),
        entry('GOI_STD', { name: 'Goi' }),
      ],
      accounts: [entry('6422'), entry('131'), entry('5113')],
    });

    const spBytes = await buildPresetExportWorkbook('smart_pro', 'purchase', purchaseRows(SAMPLE_PURCHASE), 'Ludy', catalogIndex);
    const spSheet = (await readWorkbook(spBytes)).getWorksheet('SmartPro_MuaHang')!;
    expect(spSheet.getRow(1).getCell(20).value).toBe('MA_DT');
    expect(spSheet.getRow(1).getCell(21).value).toBe('MA_HH');
    expect(spSheet.getRow(2).getCell(11).value).toBe('THANG_STD');
    expect(spSheet.getRow(2).getCell(20).value).toBe('NCC01');
    expect(spSheet.getRow(2).getCell(21).value).toBe('DV_CLOUD');

    const ebBytes = await buildPresetExportWorkbook('easybooks', 'sale', salesRows(SAMPLE_SALE), 'Ludy', catalogIndex);
    const ebSheet = (await readWorkbook(ebBytes)).getWorksheet('EasyBooks_BanHang')!;
    expect(ebSheet.getRow(2).getCell(11).value).toBe('GOI_STD');
    expect(ebSheet.getRow(2).getCell(20).value).toBe('KH01');
    expect(ebSheet.getRow(2).getCell(21).value).toBe('DV_TVKT');

    const fastBytes = await buildPresetExportWorkbook('fast_accounting', 'sale', salesRows(SAMPLE_SALE), 'Ludy', catalogIndex);
    const fastSheet = (await readWorkbook(fastBytes)).getWorksheet('Fast_Ban_Hang')!;
    expect(fastSheet.getRow(2).getCell(11).value).toBe('GOI_STD');
    expect(fastSheet.getRow(2).getCell(20).value).toBe('KH01');
    expect(fastSheet.getRow(2).getCell(21).value).toBe('DV_TVKT');

    const bravoBytes = await buildPresetExportWorkbook('bravo', 'purchase', purchaseRows(SAMPLE_PURCHASE), 'Ludy', catalogIndex);
    const bravoSheet = (await readWorkbook(bravoBytes)).getWorksheet('Bravo_MuaHang')!;
    expect(bravoSheet.getRow(2).getCell(10).value).toBe('THANG_STD');
    expect(bravoSheet.getRow(2).getCell(19).value).toBe('NCC01');
    expect(bravoSheet.getRow(2).getCell(20).value).toBe('DV_CLOUD');

    const misaBytes = await buildPresetExportWorkbook('misa_sme', 'sale', salesRows(SAMPLE_SALE), 'Ludy', catalogIndex);
    const misaSheet = (await readWorkbook(misaBytes)).getWorksheet('Chứng từ bán hàng')!;
    const headerRow = misaSheet.getRow(1);
    const colIndexByHeader = new Map<string, number>();
    headerRow.eachCell((cell, colNumber) => colIndexByHeader.set(String(cell.value), colNumber));
    expect(misaSheet.getRow(2).getCell(colIndexByHeader.get('Mã khách hàng')!).value).toBe('KH01');
    expect(misaSheet.getRow(2).getCell(colIndexByHeader.get('Mã hàng (*)')!).value).toBe('DV_TVKT');
    expect(misaSheet.getRow(2).getCell(colIndexByHeader.get('ĐVT')!).value).toBe('GOI_STD');

    const customBytes = await buildCustomExportWorkbook(
      {
        sheetName: 'Custom_Codes',
        dateFormat: 'DD/MM/YYYY',
        columns: [
          { header: 'PartnerCode', fieldKey: 'party.code' },
          { header: 'ItemCode', fieldKey: 'line.itemCode' },
          { header: 'Unit', fieldKey: 'line.unit' },
        ],
      },
      purchaseRows(SAMPLE_PURCHASE),
      resolvePurchaseField,
      'Ludy',
      catalogIndex,
    );
    const customSheet = (await readWorkbook(customBytes)).getWorksheet('Custom_Codes')!;
    expect(customSheet.getRow(2).getCell(1).value).toBe('NCC01');
    expect(customSheet.getRow(2).getCell(2).value).toBe('DV_CLOUD');
    expect(customSheet.getRow(2).getCell(3).value).toBe('THANG_STD');
  });
});
