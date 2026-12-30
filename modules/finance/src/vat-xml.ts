// The HTKK XML of form 01/GTGT for a period's VAT working (issue #332, GET /api/export/vat-01gtgt.xml). The layout,
// the values and their sources are in domain/vat-01gtgt-xml.ts and docs/integrations/htkk-01gtgt-xml.md.
import { vietnamToday } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { addSideTotals, form01Indicators } from './domain/vat-return.ts';
import { HtkkAmountError, buildForm01Xml, type Vat01Values } from './domain/vat-01gtgt-xml.ts';
import type { VatDeclaration, VatInvoiceView, VatReport } from './vat.ts';

// Where [22] of the file comes from (#1400), for the export's audit row: the previous filed return's [43], an amount
// the accountant typed on the VAT screen, or 0 for want of a previous return.
export type XmlCarryForwardSource = 'previous' | 'edited' | 'none';

// Where [23a]/[24a] of the file come from (#13836): staged VNACCS customs totals, an explicit accountant override,
// or 'none' when there are no customs declarations and no override (#13707 no_data parity).
export type XmlCustomsIndicatorSource = 'customs' | 'edited' | 'none';

export interface Vat01XmlOptions extends Vat01Values {
  // Sequence number (soLan) when the period has supplementary items (#3541); defaults to 1.
  supplementaryCount?: number;
}

function validateWholeIndicator(code: '23a' | '24a', typed: string): string {
  if (!/^\d{1,14}$/.test(typed)) {
    throw new DomainError('INVALID', 422, `Chỉ tiêu [${code}] phải là số tiền nguyên, không âm, tối đa 14 chữ số`);
  }
  return BigInt(typed).toString();
}

/**
 * Resolves [23a] and [24a] of the HTKK 01/GTGT file (#13836): explicit accountant overrides (`typed23a`, `typed24a`)
 * always win over VNACCS customs auto-defaults (`customsDefaults`); when neither is provided, both stay '0' with
 * source 'none' (#13707 empty-org no_data parity).
 */
export function resolveXmlCustomsIndicators(
  customsDefaults: Vat01Values['customsDefaults'] | undefined,
  typed: { importedGoodsValue?: string; importedGoodsVat?: string } = {},
): {
  importedGoodsValue: string;
  importedGoodsVat: string;
  ct23aSource: XmlCustomsIndicatorSource;
  ct24aSource: XmlCustomsIndicatorSource;
} {
  const default23a = customsDefaults ? money(customsDefaults.importedGoodsValue).toDecimalPlaces(0).toFixed(0) : null;
  const default24a = customsDefaults ? money(customsDefaults.importedGoodsVat).toDecimalPlaces(0).toFixed(0) : null;

  let importedGoodsValue = default23a ?? '0';
  let ct23aSource: XmlCustomsIndicatorSource = default23a !== null ? 'customs' : 'none';
  if (typed.importedGoodsValue !== undefined) {
    importedGoodsValue = validateWholeIndicator('23a', typed.importedGoodsValue);
    ct23aSource = default23a !== null && importedGoodsValue === default23a ? 'customs' : importedGoodsValue === '0' && default23a === null ? 'none' : 'edited';
  }

  let importedGoodsVat = default24a ?? '0';
  let ct24aSource: XmlCustomsIndicatorSource = default24a !== null ? 'customs' : 'none';
  if (typed.importedGoodsVat !== undefined) {
    importedGoodsVat = validateWholeIndicator('24a', typed.importedGoodsVat);
    ct24aSource = default24a !== null && importedGoodsVat === default24a ? 'customs' : importedGoodsVat === '0' && default24a === null ? 'none' : 'edited';
  }

  return { importedGoodsValue, importedGoodsVat, ct23aSource, ct24aSource };
}

/**
 * [22] of the HTKK file: `typed` (the ?carried= of the route, a whole number of dong the accountant may have edited on
 * the VAT screen) when given, else the [43] of the return filed for the period before (report.carryForward), else 0.
 * Refuses anything but a whole, non-negative number of at most 14 digits.
 */
export function xmlCarryForward(report: Pick<VatReport, 'carryForward'>, typed: string | undefined): { amount: string; source: XmlCarryForwardSource } {
  const previous = report.carryForward;
  const fallback: XmlCarryForwardSource = previous.previous ? 'previous' : 'none';
  if (typed === undefined) return { amount: previous.amount, source: fallback };
  if (!/^\d{1,14}$/.test(typed)) {
    throw new DomainError('INVALID', 422, 'Chỉ tiêu [22] phải là số tiền nguyên, không âm, tối đa 14 chữ số');
  }
  const amount = BigInt(typed).toString();
  return { amount, source: amount === previous.amount ? fallback : 'edited' };
}

// Output invoices (main and supplementary) with VAT in the 'other' rate bucket, which no indicator includes (#8166).
export function invoicesWithOtherRateVat(report: Pick<VatReport, 'output' | 'supplementary'>): VatInvoiceView[] {
  return [...report.output.documents, ...report.supplementary.documents].filter((d) => d.rates.some((r) => r.rate === 'other' && !money(r.vat).isZero()));
}

const VND_GROUPS = /\B(?=(\d{3})+(?!\d))/g;
const otherVat = (d: VatInvoiceView) => d.rates.filter((r) => r.rate === 'other').reduce((sum, r) => sum.plus(money(r.vat)), money(0));
const invoiceLine = (d: VatInvoiceView) => {
  const [year, month, day] = d.issueDate.split('-');
  return `${d.series ? `${d.series}-` : ''}${d.number} (${day}/${month}/${year}, ${d.partyName}, thuế ${otherVat(d).toDecimalPlaces(0).toFixed(0).replace(VND_GROUPS, '.')} đồng)`;
};
const SHOWN_INVOICES = 10;

/**
 * Refuses the file while any output invoice has VAT in the 'other' bucket (#8166): [28] = [31] + [33] leaves it out, so
 * the return would under-declare output VAT without a word. Two causes, two messages: a rate Ludy cannot read (fixable
 * in Ludy) and a KHAC rate (valid on the invoice, but Ludy has no 01/GTGT indicator for it, so the accountant enters
 * it by hand in HTKK). The Excel working stays available.
 */
function assertNoOtherRateVat(report: Pick<VatReport, 'output' | 'supplementary'>): void {
  const invoices = invoicesWithOtherRateVat(report);
  if (invoices.length === 0) return;
  const shown = invoices.slice(0, SHOWN_INVOICES).map(invoiceLine).join('; ');
  const more = invoices.length > SHOWN_INVOICES ? ` và ${invoices.length - SHOWN_INVOICES} hóa đơn khác` : '';
  const khac = invoices.filter((d) => d.otherRate === 'khac');
  const unreadable = invoices.filter((d) => d.otherRate !== 'khac');
  const parts = [`Không xuất tệp XML vì thuế GTGT của ${invoices.length} hóa đơn bán ra không nằm trong chỉ tiêu nào và tờ khai sẽ khai thiếu: ${shown}${more}.`];
  if (unreadable.length > 0) {
    parts.push(
      `${unreadable.length} hóa đơn có thuế suất trống hoặc Ludy không đọc được: nếu hóa đơn còn là đề xuất chờ duyệt, sửa thuế suất ngay trong đề xuất; nếu đã ghi sổ, hủy bút toán rồi ghi lại hóa đơn với đúng thuế suất.`,
    );
  }
  if (khac.length > 0) {
    parts.push(
      `${khac.length} hóa đơn dùng thuế suất khác (KHAC): Ludy chưa biết đưa thuế suất này vào chỉ tiêu nào của tờ khai 01/GTGT. Hãy lập tờ khai trong HTKK và nhập tay các hóa đơn đó; bảng tính Excel của kỳ vẫn dùng được.`,
    );
  }
  throw new DomainError('OTHER_RATE_VAT', 422, parts.join(' '));
}

export function buildVat01Xml(declaration: VatDeclaration, today: string = vietnamToday(), values: Vat01XmlOptions = {}): string {
  // A return names the taxpayer; a blank name would write an empty <tenNNT/> that GDT may refuse, so refuse it here.
  if (declaration.taxpayer.name.replace(/\s+/g, ' ').trim() === '') {
    throw new DomainError('TAXPAYER_NAME_REQUIRED', 422, 'Tổ chức chưa có tên. Nhập tên tổ chức trong Cài đặt rồi xuất lại.');
  }
  const { report } = declaration;
  assertNoOtherRateVat(report);
  const hasSupplementary = report.supplementary.documents.length > 0;
  const indicators = hasSupplementary
    ? form01Indicators(report.input.totals, addSideTotals(report.output.totals, report.supplementary.totals))
    : report.indicators;
  try {
    return buildForm01Xml({ period: report.period, indicators }, declaration.taxpayer, {
      ...values,
      today,
      declarationKind: hasSupplementary ? 'B' : 'C',
    });
  } catch (error) {
    if (error instanceof HtkkAmountError) {
      throw new DomainError('INVALID', 422, `Chỉ tiêu [${error.code}] vượt quá 14 chữ số, mức HTKK nhận được; hãy kiểm tra lại các hóa đơn của kỳ này`);
    }
    throw error;
  }
}
