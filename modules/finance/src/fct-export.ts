// SPDX-License-Identifier: AGPL-3.0-only
// Streamed Excel export for Foreign Contractor Tax (Form 01/NTNN, Circular 103/2014/TT-BTC; issue #8573 FCT-1).
// Uses streamWorkbook + setTextCell ('@' Text format preventing formula injection) + setMoneyCell (exact decimals).
import { money } from '@ludy/l10n-vn';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import { FCT_DEEMED_RATES, type FctAssessmentStatus, type FctContractMode, type FctServiceCategory } from './domain/fct.ts';
import type { VatPeriod } from './domain/vat-return.ts';
import { pace, streamWorkbook } from './xlsx-stream.ts';

export interface FctExportRow {
  id: string;
  contractorName: string;
  contractorTaxCode: string | null;
  invoiceRef: string | null;
  contractMode: FctContractMode;
  serviceCategory: FctServiceCategory;
  currency: string;
  foreignAmount: string;
  exchangeRate: string;
  baseVnd: string;
  citRate: string;
  vatRate: string;
  citTaxableVnd: string;
  citAmountVnd: string;
  vatTaxableVnd: string;
  vatAmountVnd: string;
  totalTaxVnd: string;
  deductibleVat: boolean;
  status: FctAssessmentStatus;
}

export interface FctExportInput {
  period: VatPeriod;
  orgName: string;
  assessments: ReadonlyArray<FctExportRow>;
  totals: {
    count: number;
    draftCount: number;
    postedCount: number;
    baseVnd: string;
    citAmountVnd: string;
    vatAmountVnd: string;
    totalTaxVnd: string;
  };
}

const STATUS_LABELS: Readonly<Record<FctAssessmentStatus, string>> = {
  draft: 'Nháp',
  posted: 'Đã hạch toán (TK 33382)',
  voided: 'Đã hủy',
};

function rateLabel(fraction: string): string {
  return `${money(fraction).times(100).toFixed()}%`;
}

export async function buildFctWorkbook(input: FctExportInput, brand = 'Ludy'): Promise<Uint8Array> {
  return streamWorkbook(async (workbook) => {
    const activeRows = input.assessments.filter((r) => r.status !== 'voided');

    // Sheet 1: Summary
    const summary = workbook.addWorksheet('Tổng hợp 01-NTNN');
    summary.columns = [
      { key: 'label', width: 46 },
      { key: 'value', width: 28 },
    ];
    const title = summary.addRow([]);
    setText(title.getCell('label'), `BẢNG TÍNH THUẾ NHÀ THẦU NƯỚC NGOÀI (MẪU 01/NTNN - TT 103/2014/TT-BTC)`);
    title.font = { bold: true };
    title.commit();

    const meta = summary.addRow([]);
    setText(meta.getCell('label'), `Kỳ kê khai: ${input.period.period} (${input.period.from} đến ${input.period.to}) - ${input.orgName || brand}`);
    meta.commit();
    summary.addRow([]).commit();

    const head = summary.addRow([]);
    setText(head.getCell('label'), 'Chỉ tiêu');
    setText(head.getCell('value'), 'Giá trị (VND)');
    head.font = { bold: true };
    head.commit();

    const summaryRows: Array<[string, string, boolean]> = [
      ['Số lượng khoản tính thuế NTNN (không gồm bản hủy)', String(input.totals.count), false],
      ['Số lượng đã hạch toán vào TK 33382', String(input.totals.postedCount), false],
      ['Số lượng đang ở trạng thái nháp', String(input.totals.draftCount), false],
      ['Tổng giá trị hợp đồng quy đổi (VND)', input.totals.baseVnd, true],
      ['Tổng thuế TNDN nhà thầu phải nộp', input.totals.citAmountVnd, true],
      ['Tổng thuế GTGT nhà thầu phải nộp', input.totals.vatAmountVnd, true],
      ['Tổng thuế nhà thầu nước ngoài phải nộp (TK 33382)', input.totals.totalTaxVnd, true],
    ];
    for (const [label, val, isMoney] of summaryRows) {
      const row = summary.addRow([]);
      setText(row.getCell('label'), label);
      if (isMoney) setMoney(row.getCell('value'), val);
      else setText(row.getCell('value'), val);
      row.commit();
    }
    summary.commit();

    // Sheet 2: Detail table
    const detail = workbook.addWorksheet('Chi tiết nhà thầu', { views: [{ state: 'frozen', ySplit: 1 }] });
    detail.columns = [
      { key: 'no', width: 6 },
      { key: 'contractor', width: 32 },
      { key: 'taxCode', width: 16 },
      { key: 'invoice', width: 20 },
      { key: 'mode', width: 10 },
      { key: 'category', width: 36 },
      { key: 'currency', width: 10 },
      { key: 'foreignAmount', width: 18 },
      { key: 'exchangeRate', width: 16 },
      { key: 'baseVnd', width: 20 },
      { key: 'citRate', width: 12 },
      { key: 'citTaxable', width: 20 },
      { key: 'citAmount', width: 18 },
      { key: 'vatRate', width: 12 },
      { key: 'vatTaxable', width: 20 },
      { key: 'vatAmount', width: 18 },
      { key: 'deductible', width: 16 },
      { key: 'totalTax', width: 20 },
      { key: 'status', width: 24 },
    ];

    const headers: Array<[string, string]> = [
      ['no', 'STT'],
      ['contractor', 'Nhà thầu nước ngoài'],
      ['taxCode', 'Mã số thuế'],
      ['invoice', 'Chứng từ/Hóa đơn'],
      ['mode', 'Loại HĐ'],
      ['category', 'Nhóm dịch vụ (TT 103)'],
      ['currency', 'Nguyên tệ'],
      ['foreignAmount', 'Số tiền ngoại tệ'],
      ['exchangeRate', 'Tỷ giá'],
      ['baseVnd', 'Giá trị quy đổi (VND)'],
      ['citRate', 'Tỷ lệ TNDN'],
      ['citTaxable', 'DT tính thuế TNDN'],
      ['citAmount', 'Thuế TNDN'],
      ['vatRate', 'Tỷ lệ GTGT'],
      ['vatTaxable', 'DT tính thuế GTGT'],
      ['vatAmount', 'Thuế GTGT'],
      ['deductible', 'Khấu trừ GTGT'],
      ['totalTax', 'Tổng thuế NTNN'],
      ['status', 'Trạng thái'],
    ];
    const hRow = detail.addRow([]);
    for (const [k, label] of headers) setText(hRow.getCell(k), label);
    hRow.font = { bold: true };
    hRow.commit();

    let written = 0;
    for (let i = 0; i < activeRows.length; i += 1) {
      const item = activeRows[i] as FctExportRow;
      const row = detail.addRow([]);
      row.getCell('no').value = i + 1;
      setText(row.getCell('contractor'), item.contractorName);
      setText(row.getCell('taxCode'), item.contractorTaxCode ?? '');
      setText(row.getCell('invoice'), item.invoiceRef ?? '');
      setText(row.getCell('mode'), item.contractMode.toUpperCase());
      setText(row.getCell('category'), FCT_DEEMED_RATES[item.serviceCategory].labelVi);
      setText(row.getCell('currency'), item.currency);
      setMoney(row.getCell('foreignAmount'), item.foreignAmount);
      setMoney(row.getCell('exchangeRate'), item.exchangeRate);
      setMoney(row.getCell('baseVnd'), item.baseVnd);
      setText(row.getCell('citRate'), rateLabel(item.citRate));
      setMoney(row.getCell('citTaxable'), item.citTaxableVnd);
      setMoney(row.getCell('citAmount'), item.citAmountVnd);
      setText(row.getCell('vatRate'), rateLabel(item.vatRate));
      setMoney(row.getCell('vatTaxable'), item.vatTaxableVnd);
      setMoney(row.getCell('vatAmount'), item.vatAmountVnd);
      setText(row.getCell('deductible'), item.deductibleVat ? 'Có (TK 1331)' : 'Không');
      setMoney(row.getCell('totalTax'), item.totalTaxVnd);
      setText(row.getCell('status'), STATUS_LABELS[item.status]);
      row.commit();
      await pace(++written);
    }

    const totalRow = detail.addRow([]);
    setText(totalRow.getCell('contractor'), 'Tổng cộng');
    setMoney(totalRow.getCell('baseVnd'), input.totals.baseVnd);
    setMoney(totalRow.getCell('citAmount'), input.totals.citAmountVnd);
    setMoney(totalRow.getCell('vatAmount'), input.totals.vatAmountVnd);
    setMoney(totalRow.getCell('totalTax'), input.totals.totalTaxVnd);
    totalRow.font = { bold: true };
    totalRow.commit();
    detail.commit();
  });
}
