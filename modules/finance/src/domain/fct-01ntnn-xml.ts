// SPDX-License-Identifier: AGPL-3.0-only
// Pure HTKK Form 01/NTNN XML generator for Foreign Contractor Tax (Circular 103/2014/TT-BTC & Circular 80/2021/TT-BTC).
// Uses domain/xml.ts so every text and attribute value is XML-escaped and invalid XML 1.0 characters are stripped.
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { FCT_DEEMED_RATES, type FctContractMode, type FctServiceCategory } from './fct.ts';
import type { VatPeriod } from './vat-return.ts';
import { HtkkAmountError, HTKK_AMOUNT_LIMIT, type Vat01Taxpayer } from './vat-01gtgt-xml.ts';
import { el, serializeXml, type XmlElement } from './xml.ts';

export const HTKK_01NTNN = {
  namespace: 'http://kekhaithue.gdt.gov.vn/TKhaiThue',
  formCode: '01/NTNN',
  formName: 'TỜ KHAI THUẾ NHÀ THẦU NƯỚC NGOÀI (Mẫu số 01/NTNN)',
  formBasis: '(Ban hành kèm theo Thông tư số 80/2021/TT-BTC ngày 29 tháng 9 năm 2021 của Bộ trưởng Bộ Tài chính)',
  xmlVersion: '2.0.0',
  service: { code: 'LUDY', name: 'Ludy', version: '1.0' },
} as const;

export interface Fct01NtnnRow {
  id: string;
  contractorName: string;
  contractorTaxCode: string | null;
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
}

export interface Fct01NtnnInput {
  period: VatPeriod;
  rows: ReadonlyArray<Fct01NtnnRow>;
}

export interface Fct01NtnnOptions {
  today: string;
}

function wholeDong(value: string | DecimalValue, code: string): string {
  const v = money(value).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).plus(0);
  if (v.abs().greaterThan(HTKK_AMOUNT_LIMIT)) throw new HtkkAmountError(code, v.toFixed());
  return v.toFixed(0);
}

function ratePercent(fraction: string): string {
  return money(fraction).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed();
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function dayMonthYear(date: string): string {
  const [year, month, day] = date.split('-');
  return `${day}/${month}/${year}`;
}

function periodElements(period: VatPeriod): XmlElement[] {
  const [year, firstMonth] = period.from.split('-').map(Number) as [number, number];
  const lastMonth = Number(period.to.split('-')[1]);
  const quarter = period.kind === 'quarter';
  return [
    el('kieuKy', quarter ? 'Q' : 'M'),
    el('kyKKhai', quarter ? `${Math.ceil(firstMonth / 3)}/${year}` : `${pad2(firstMonth)}/${year}`),
    el('kyKKhaiTuNgay', dayMonthYear(period.from)),
    el('kyKKhaiDenNgay', dayMonthYear(period.to)),
    el('kyKKhaiTuThang', quarter ? `${pad2(firstMonth)}/${year}` : ''),
    el('kyKKhaiDenThang', quarter ? `${pad2(lastMonth)}/${year}` : ''),
  ];
}

/**
 * Serializes a period's Foreign Contractor Tax assessments as an escaped UTF-8 HTKK Form 01/NTNN XML document.
 */
export function buildForm01NtnnXml(input: Fct01NtnnInput, taxpayer: Vat01Taxpayer, options: Fct01NtnnOptions): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.today)) throw new Error(`not a date: ${JSON.stringify(options.today)}`);
  if (!/^(\d{10}(-\d{3})?|\d{12})$/.test(taxpayer.taxCode)) throw new Error('the taxpayer has no valid tax code');
  const token = (text: string) => text.replace(/\s+/g, ' ').trim();
  const name = token(taxpayer.name);
  if (!name) throw new Error('the taxpayer has no name');
  const address = token(taxpayer.address ?? '');
  const f = HTKK_01NTNN;

  let totalVatTaxable = money(0);
  let totalVat = money(0);
  let totalCitTaxable = money(0);
  let totalCit = money(0);

  const detailRows: XmlElement[] = input.rows.map((row, idx) => {
    const vatTaxable = money(row.vatTaxableVnd);
    const vatAmount = money(row.vatAmountVnd);
    const citTaxable = money(row.citTaxableVnd);
    const citAmount = money(row.citAmountVnd);
    const rowTotal = vatAmount.plus(citAmount);
    totalVatTaxable = totalVatTaxable.plus(vatTaxable);
    totalVat = totalVat.plus(vatAmount);
    totalCitTaxable = totalCitTaxable.plus(citTaxable);
    totalCit = totalCit.plus(citAmount);

    return el(
      'ChiTiet',
      [
        el('stt', String(idx + 1)),
        el('tenNhaThau', token(row.contractorName)),
        el('mstNhaThau', token(row.contractorTaxCode ?? '')),
        el('hinhThucHopDong', row.contractMode.toUpperCase()),
        el('noiDung', FCT_DEEMED_RATES[row.serviceCategory].labelVi),
        el('loaiTien', row.currency),
        el('soTienNguyenTe', money(row.foreignAmount).toFixed(2)),
        el('tyGia', money(row.exchangeRate).toFixed(6)),
        el('doanhThuTinhThueGTGT', wholeDong(vatTaxable, 'vatTaxableVnd')),
        el('tyLeThueGTGT', ratePercent(row.vatRate)),
        el('thueGTGTPhaiNop', wholeDong(vatAmount, 'vatAmountVnd')),
        el('doanhThuTinhThueTNDN', wholeDong(citTaxable, 'citTaxableVnd')),
        el('tyLeThueTNDN', ratePercent(row.citRate)),
        el('thueTNDNPhaiNop', wholeDong(citAmount, 'citAmountVnd')),
        el('tongThuePhaiNop', wholeDong(rowTotal, 'totalTaxVnd')),
      ],
      [['id', `ID_${idx + 1}`]],
    );
  });

  const totalTax = totalVat.plus(totalCit);

  const general = el('TTinChung', [
    el('TTinDVu', [
      el('maDVu', f.service.code),
      el('tenDVu', f.service.name),
      el('pbanDVu', f.service.version),
      el('ttinNhaCCapDVu', ''),
    ]),
    el('TTinTKhaiThue', [
      el('TKhaiThue', [
        el('maTKhai', f.formCode),
        el('tenTKhai', f.formName),
        el('moTaBMau', f.formBasis),
        el('pbanTKhaiXML', f.xmlVersion),
        el('loaiTKhai', 'C'),
        el('soLan', '0'),
        el('KyKKhaiThue', periodElements(input.period)),
        el('maCQTNoiNop', ''),
        el('tenCQTNoiNop', ''),
        el('ngayLapTKhai', options.today),
        el('nguoiKy', ''),
        el('ngayKy', options.today),
        el('nganhNgheKD', ''),
      ]),
      el('NNT', [
        el('mst', taxpayer.taxCode),
        el('tenNNT', name),
        el('dchiNNT', address),
        el('phuongXa', ''),
        el('maHuyenNNT', ''),
        el('tenHuyenNNT', ''),
        el('maTinhNNT', ''),
        el('tenTinhNNT', ''),
        el('dthoaiNNT', ''),
        el('faxNNT', ''),
        el('emailNNT', ''),
      ]),
    ]),
  ]);

  const body = el('CTieuTKhaiChinh', [
    el('BangKeChiTiet', detailRows),
    el('tongDoanhThuTinhThueGTGT', wholeDong(totalVatTaxable, 'totalVatTaxableVnd')),
    el('tongThueGTGTPhaiNop', wholeDong(totalVat, 'totalVatAmountVnd')),
    el('tongDoanhThuTinhThueTNDN', wholeDong(totalCitTaxable, 'totalCitTaxableVnd')),
    el('tongThueTNDNPhaiNop', wholeDong(totalCit, 'totalCitAmountVnd')),
    el('tongSoThuePhaiNop', wholeDong(totalTax, 'totalTaxVnd')),
  ]);

  const root = el('HSoThueDTu', [el('HSoKhaiThue', [general, body])], [
    ['xmlns', f.namespace],
    ['xmlns:xsi', 'http://www.w3.org/2001/XMLSchema-instance'],
  ]);
  return serializeXml(root);
}
