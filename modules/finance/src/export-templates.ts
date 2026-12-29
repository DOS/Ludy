// SPDX-License-Identifier: AGPL-3.0-only
// Custom Excel export templates for Finance (Wave 66c, Refs #7990, #7895):
// - Canonical closed voucher field registry over PurchaseRow, SalesRow, and CashRow.
// - Read-only built-in presets: misa_sme, fast_accounting, bravo, smart_pro, easybooks.
// - Org-scoped custom profiles stored in ludy_finance.export_template (MANAGERS write, ALL read).
// - Streamed xlsx generation reusing decimalCell, inert textCell (Text format '@'), and streamWorkbook.
import { z } from 'zod';
import { PAYABLE_ACCOUNT } from '@ludy/l10n-vn';
import {
  EXPORT_TEMPLATE_BUILTIN_IDS,
  zExportTemplateColumn,
  zExportTemplateCreate,
  zExportTemplateDelete,
  zExportTemplateListInput,
  zExportTemplateUpdate,
  zId,
  type CanonicalVoucherFieldKey,
  type ExportTemplate,
  type ExportTemplateBuiltinId,
  type ExportTemplateColumn,
  type ExportTemplateDateFormat,
  type ExportTemplateListResult,
  type ExportTemplatePreset,
  type ExportTemplateVoucherKind,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { decimalCell, textCell } from './export.ts';
import {
  resolveCatalogItemCode,
  resolveCatalogPartnerCode,
  resolveCatalogUnitCode,
  type MisaCatalogCodeIndex,
} from './domain/misa-catalog.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import {
  MISA_SME_CASH_RECEIPT,
  MISA_SME_PURCHASE_SERVICE,
  MISA_SME_SALES,
  applyMisaCatalogToTemplate,
  buildMisaWorkbook,
  cashLineCreditAccount,
  cashLineDebitAccount,
  type CashRow,
  type PurchaseRow,
  type SalesRow,
} from './misa.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MAX_TEMPLATES_PER_ENTITY = 200;
const TEXT_FORMAT = '@';

// ---------------------------------------------------------------------------------------------------------------
// Canonical field resolution

export type ExportCellValue =
  | { kind: 'blank' }
  | { kind: 'text'; value: string }
  | { kind: 'decimal'; value: string }
  | { kind: 'date'; value: string };

const blank = (): ExportCellValue => ({ kind: 'blank' });
const textVal = (value: string | null | undefined): ExportCellValue => (value ? { kind: 'text', value } : blank());
const decimalVal = (value: string | null | undefined): ExportCellValue => (value ? { kind: 'decimal', value } : blank());
const dateVal = (value: string | null | undefined): ExportCellValue => (value ? { kind: 'date', value } : blank());

export function resolvePurchaseField(
  row: PurchaseRow,
  key: CanonicalVoucherFieldKey,
  staticValue?: string | undefined,
  catalogIndex?: MisaCatalogCodeIndex,
): ExportCellValue {
  switch (key) {
    case 'entryDate': return dateVal(row.voucher.entryDate);
    case 'voucherNo': return textVal(row.voucherNo);
    case 'description': return textVal(row.voucher.description);
    case 'invoice.series': return textVal(row.voucher.invoice.series);
    case 'invoice.number': return textVal(row.voucher.invoice.number);
    case 'invoice.date': return dateVal(row.voucher.invoice.date);
    case 'party.code': return textVal(resolveCatalogPartnerCode(catalogIndex, row.voucher.vendor));
    case 'party.name': return textVal(row.voucher.vendor.name);
    case 'party.taxCode': return textVal(row.voucher.vendor.taxCode);
    case 'party.address': return textVal(row.voucher.vendor.address);
    case 'personName': return blank();
    case 'line.lineNo': return textVal(String(row.line.lineNo));
    case 'line.itemCode': return textVal(resolveCatalogItemCode(catalogIndex, row.line.description));
    case 'line.description': return textVal(row.line.description);
    case 'line.unit': return textVal(resolveCatalogUnitCode(catalogIndex, row.line.unit) ?? row.line.unit);
    case 'line.quantity': return decimalVal(row.line.quantity);
    case 'line.unitPrice': return decimalVal(row.line.unitPrice);
    case 'line.amount': return decimalVal(row.line.amount);
    case 'line.debitAccount': return textVal(row.line.debitAccount);
    case 'line.creditAccount': return textVal(PAYABLE_ACCOUNT);
    case 'vat.code': return textVal(row.vat.code);
    case 'vat.otherRate': return decimalVal(row.vat.otherRate);
    case 'vatAmount': return decimalVal(row.vatAmount);
    case 'vatAccount': return textVal(row.vatAccount);
    case 'static': return textVal(staticValue);
  }
}

export function resolveSalesField(
  row: SalesRow,
  key: CanonicalVoucherFieldKey,
  staticValue?: string | undefined,
  catalogIndex?: MisaCatalogCodeIndex,
): ExportCellValue {
  switch (key) {
    case 'entryDate': return dateVal(row.voucher.entryDate);
    case 'voucherNo': return textVal(row.voucherNo);
    case 'description': return textVal(row.voucher.description);
    case 'invoice.series': return textVal(row.voucher.invoice.series);
    case 'invoice.number': return textVal(row.voucher.invoice.number);
    case 'invoice.date': return dateVal(row.voucher.invoice.date);
    case 'party.code': return textVal(resolveCatalogPartnerCode(catalogIndex, row.voucher.customer));
    case 'party.name': return textVal(row.voucher.customer.name);
    case 'party.taxCode': return textVal(row.voucher.customer.taxCode);
    case 'party.address': return textVal(row.voucher.customer.address);
    case 'personName': return blank();
    case 'line.lineNo': return textVal(String(row.line.lineNo));
    case 'line.itemCode': return textVal(resolveCatalogItemCode(catalogIndex, row.line.description));
    case 'line.description': return textVal(row.line.description);
    case 'line.unit': return textVal(resolveCatalogUnitCode(catalogIndex, row.line.unit) ?? row.line.unit);
    case 'line.quantity': return decimalVal(row.line.quantity);
    case 'line.unitPrice': return decimalVal(row.line.unitPrice);
    case 'line.amount': return decimalVal(row.line.amount);
    case 'line.debitAccount': return textVal(row.voucher.receivableAccount);
    case 'line.creditAccount': return textVal(row.line.revenueAccount);
    case 'vat.code': return textVal(row.vat.code);
    case 'vat.otherRate': return decimalVal(row.vat.otherRate);
    case 'vatAmount': return decimalVal(row.vatAmount);
    case 'vatAccount': return textVal(row.vatAccount);
    case 'static': return textVal(staticValue);
  }
}

export function resolveCashField(
  row: CashRow,
  key: CanonicalVoucherFieldKey,
  staticValue?: string | undefined,
  catalogIndex?: MisaCatalogCodeIndex,
): ExportCellValue {
  switch (key) {
    case 'entryDate': return dateVal(row.voucher.date);
    case 'voucherNo': return textVal(row.voucherNo);
    case 'description': return textVal(row.voucher.description);
    case 'invoice.series': return blank();
    case 'invoice.number': return blank();
    case 'invoice.date': return blank();
    case 'party.code': return textVal(resolveCatalogPartnerCode(catalogIndex, row.voucher.party));
    case 'party.name': return textVal(row.voucher.party?.name);
    case 'party.taxCode': return textVal(row.voucher.party?.taxCode);
    case 'party.address': return textVal(row.voucher.party?.address);
    case 'personName': return textVal(row.voucher.personName);
    case 'line.lineNo': return textVal(String(row.line.lineNo));
    case 'line.itemCode': return blank();
    case 'line.description': return textVal(row.line.memo || row.voucher.description);
    case 'line.unit': return blank();
    case 'line.quantity': return blank();
    case 'line.unitPrice': return blank();
    case 'line.amount': return decimalVal(row.line.amount);
    case 'line.debitAccount': return textVal(cashLineDebitAccount(row.voucher, row.line));
    case 'line.creditAccount': return textVal(cashLineCreditAccount(row.voucher, row.line));
    case 'vat.code': return blank();
    case 'vat.otherRate': return blank();
    case 'vatAmount': return blank();
    case 'vatAccount': return blank();
    case 'static': return textVal(staticValue);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Built-in presets (read-only, shipped in code)

const MISA_SME_PRESETS: readonly ExportTemplatePreset[] = [
  {
    id: 'misa_sme',
    name: 'MISA SME',
    voucherKind: 'purchase',
    sheetName: MISA_SME_PURCHASE_SERVICE.sheetName,
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' },
      { header: 'Số chứng từ (*)', fieldKey: 'voucherNo' },
      { header: 'Tên nhà cung cấp', fieldKey: 'party.name' },
      { header: 'Mã số thuế NCC', fieldKey: 'party.taxCode' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Tên dịch vụ', fieldKey: 'line.description' },
      { header: 'TK chi phí/TK kho', fieldKey: 'line.debitAccount' },
      { header: 'TK công nợ/TK tiền', fieldKey: 'line.creditAccount' },
      { header: 'Số lượng', fieldKey: 'line.quantity' },
      { header: 'Đơn giá', fieldKey: 'line.unitPrice' },
      { header: 'Thành tiền', fieldKey: 'line.amount' },
      { header: '% thuế GTGT', fieldKey: 'vat.code' },
      { header: 'Tiền thuế GTGT', fieldKey: 'vatAmount' },
      { header: 'TK thuế GTGT', fieldKey: 'vatAccount' },
      { header: 'Ký hiệu HĐ', fieldKey: 'invoice.series' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Ngày hóa đơn', fieldKey: 'invoice.date' },
    ],
  },
  {
    id: 'misa_sme',
    name: 'MISA SME',
    voucherKind: 'sale',
    sheetName: MISA_SME_SALES.sheetName,
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' },
      { header: 'Số chứng từ (*)', fieldKey: 'voucherNo' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Ngày hóa đơn', fieldKey: 'invoice.date' },
      { header: 'Tên khách hàng', fieldKey: 'party.name' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Tên hàng', fieldKey: 'line.description' },
      { header: 'TK Tiền/Chi phí/Nợ (*)', fieldKey: 'line.debitAccount' },
      { header: 'TK Doanh thu/Có (*)', fieldKey: 'line.creditAccount' },
      { header: 'Số lượng', fieldKey: 'line.quantity' },
      { header: 'Đơn giá', fieldKey: 'line.unitPrice' },
      { header: 'Thành tiền', fieldKey: 'line.amount' },
      { header: '% thuế GTGT', fieldKey: 'vat.code' },
      { header: 'Tiền thuế GTGT', fieldKey: 'vatAmount' },
      { header: 'TK thuế GTGT', fieldKey: 'vatAccount' },
    ],
  },
  {
    id: 'misa_sme',
    name: 'MISA SME',
    voucherKind: 'cash',
    sheetName: MISA_SME_CASH_RECEIPT.sheetName,
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' },
      { header: 'Số chứng từ (*)', fieldKey: 'voucherNo' },
      { header: 'Tên đối tượng', fieldKey: 'party.name' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Người nộp/nhận', fieldKey: 'personName' },
      { header: 'Diễn giải', fieldKey: 'line.description' },
      { header: 'TK Nợ (*)', fieldKey: 'line.debitAccount' },
      { header: 'TK Có (*)', fieldKey: 'line.creditAccount' },
      { header: 'Số tiền', fieldKey: 'line.amount' },
    ],
  },
];

const FAST_ACCOUNTING_PRESETS: readonly ExportTemplatePreset[] = [
  {
    id: 'fast_accounting',
    name: 'Fast Accounting',
    voucherKind: 'purchase',
    sheetName: 'Fast_Mua_Hang',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày chứng từ', fieldKey: 'entryDate' },
      { header: 'Số chứng từ', fieldKey: 'voucherNo' },
      { header: 'Ngày hóa đơn', fieldKey: 'invoice.date' },
      { header: 'Ký hiệu hóa đơn', fieldKey: 'invoice.series' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Tên nhà cung cấp', fieldKey: 'party.name' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Nội dung dòng', fieldKey: 'line.description' },
      { header: 'ĐVT', fieldKey: 'line.unit' },
      { header: 'Số lượng', fieldKey: 'line.quantity' },
      { header: 'Đơn giá', fieldKey: 'line.unitPrice' },
      { header: 'Tiền hàng', fieldKey: 'line.amount' },
      { header: 'TK Nợ', fieldKey: 'line.debitAccount' },
      { header: 'TK Có', fieldKey: 'line.creditAccount' },
      { header: 'Thuế suất', fieldKey: 'vat.code' },
      { header: 'Tiền thuế', fieldKey: 'vatAmount' },
      { header: 'TK thuế', fieldKey: 'vatAccount' },
      { header: 'Mã nhà cung cấp', fieldKey: 'party.code' },
      { header: 'Mã hàng hóa/dịch vụ', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'fast_accounting',
    name: 'Fast Accounting',
    voucherKind: 'sale',
    sheetName: 'Fast_Ban_Hang',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày chứng từ', fieldKey: 'entryDate' },
      { header: 'Số chứng từ', fieldKey: 'voucherNo' },
      { header: 'Ngày hóa đơn', fieldKey: 'invoice.date' },
      { header: 'Ký hiệu hóa đơn', fieldKey: 'invoice.series' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Tên khách hàng', fieldKey: 'party.name' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Tên hàng hóa/dịch vụ', fieldKey: 'line.description' },
      { header: 'ĐVT', fieldKey: 'line.unit' },
      { header: 'Số lượng', fieldKey: 'line.quantity' },
      { header: 'Đơn giá', fieldKey: 'line.unitPrice' },
      { header: 'Doanh thu', fieldKey: 'line.amount' },
      { header: 'TK Nợ', fieldKey: 'line.debitAccount' },
      { header: 'TK Có', fieldKey: 'line.creditAccount' },
      { header: 'Thuế suất', fieldKey: 'vat.code' },
      { header: 'Tiền thuế', fieldKey: 'vatAmount' },
      { header: 'TK thuế', fieldKey: 'vatAccount' },
      { header: 'Mã khách hàng', fieldKey: 'party.code' },
      { header: 'Mã hàng hóa/dịch vụ', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'fast_accounting',
    name: 'Fast Accounting',
    voucherKind: 'cash',
    sheetName: 'Fast_Thu_Chi',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày chứng từ', fieldKey: 'entryDate' },
      { header: 'Số chứng từ', fieldKey: 'voucherNo' },
      { header: 'Tên đối tượng', fieldKey: 'party.name' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Người giao dịch', fieldKey: 'personName' },
      { header: 'Diễn giải', fieldKey: 'line.description' },
      { header: 'TK Nợ', fieldKey: 'line.debitAccount' },
      { header: 'TK Có', fieldKey: 'line.creditAccount' },
      { header: 'Số tiền', fieldKey: 'line.amount' },
    ],
  },
];

const BRAVO_PRESETS: readonly ExportTemplatePreset[] = [
  {
    id: 'bravo',
    name: 'Bravo',
    voucherKind: 'purchase',
    sheetName: 'Bravo_MuaHang',
    dateFormat: 'YYYY-MM-DD',
    columns: [
      { header: 'DocDate', fieldKey: 'entryDate' },
      { header: 'DocNo', fieldKey: 'voucherNo' },
      { header: 'InvoiceDate', fieldKey: 'invoice.date' },
      { header: 'InvoiceSeries', fieldKey: 'invoice.series' },
      { header: 'InvoiceNo', fieldKey: 'invoice.number' },
      { header: 'CustomerName', fieldKey: 'party.name' },
      { header: 'TaxCode', fieldKey: 'party.taxCode' },
      { header: 'Description', fieldKey: 'description' },
      { header: 'ItemName', fieldKey: 'line.description' },
      { header: 'Unit', fieldKey: 'line.unit' },
      { header: 'Quantity', fieldKey: 'line.quantity' },
      { header: 'UnitCost', fieldKey: 'line.unitPrice' },
      { header: 'Amount', fieldKey: 'line.amount' },
      { header: 'DebitAccount', fieldKey: 'line.debitAccount' },
      { header: 'CreditAccount', fieldKey: 'line.creditAccount' },
      { header: 'TaxRate', fieldKey: 'vat.code' },
      { header: 'TaxAmount', fieldKey: 'vatAmount' },
      { header: 'TaxAccount', fieldKey: 'vatAccount' },
      { header: 'CustomerCode', fieldKey: 'party.code' },
      { header: 'ItemCode', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'bravo',
    name: 'Bravo',
    voucherKind: 'sale',
    sheetName: 'Bravo_BanHang',
    dateFormat: 'YYYY-MM-DD',
    columns: [
      { header: 'DocDate', fieldKey: 'entryDate' },
      { header: 'DocNo', fieldKey: 'voucherNo' },
      { header: 'InvoiceDate', fieldKey: 'invoice.date' },
      { header: 'InvoiceSeries', fieldKey: 'invoice.series' },
      { header: 'InvoiceNo', fieldKey: 'invoice.number' },
      { header: 'CustomerName', fieldKey: 'party.name' },
      { header: 'TaxCode', fieldKey: 'party.taxCode' },
      { header: 'Description', fieldKey: 'description' },
      { header: 'ItemName', fieldKey: 'line.description' },
      { header: 'Unit', fieldKey: 'line.unit' },
      { header: 'Quantity', fieldKey: 'line.quantity' },
      { header: 'UnitPrice', fieldKey: 'line.unitPrice' },
      { header: 'Amount', fieldKey: 'line.amount' },
      { header: 'DebitAccount', fieldKey: 'line.debitAccount' },
      { header: 'CreditAccount', fieldKey: 'line.creditAccount' },
      { header: 'TaxRate', fieldKey: 'vat.code' },
      { header: 'TaxAmount', fieldKey: 'vatAmount' },
      { header: 'TaxAccount', fieldKey: 'vatAccount' },
      { header: 'CustomerCode', fieldKey: 'party.code' },
      { header: 'ItemCode', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'bravo',
    name: 'Bravo',
    voucherKind: 'cash',
    sheetName: 'Bravo_ThuChi',
    dateFormat: 'YYYY-MM-DD',
    columns: [
      { header: 'DocDate', fieldKey: 'entryDate' },
      { header: 'DocNo', fieldKey: 'voucherNo' },
      { header: 'CustomerName', fieldKey: 'party.name' },
      { header: 'Person', fieldKey: 'personName' },
      { header: 'Description', fieldKey: 'line.description' },
      { header: 'DebitAccount', fieldKey: 'line.debitAccount' },
      { header: 'CreditAccount', fieldKey: 'line.creditAccount' },
      { header: 'Amount', fieldKey: 'line.amount' },
    ],
  },
];

const SMART_PRO_PRESETS: readonly ExportTemplatePreset[] = [
  {
    id: 'smart_pro',
    name: 'Smart Pro',
    voucherKind: 'purchase',
    sheetName: 'SmartPro_MuaHang',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'NGAY_CT', fieldKey: 'entryDate' },
      { header: 'SO_CT', fieldKey: 'voucherNo' },
      { header: 'NGAY_HD', fieldKey: 'invoice.date' },
      { header: 'SERI_HD', fieldKey: 'invoice.series' },
      { header: 'SO_HD', fieldKey: 'invoice.number' },
      { header: 'TEN_DT', fieldKey: 'party.name' },
      { header: 'MST_DT', fieldKey: 'party.taxCode' },
      { header: 'DIA_CHI', fieldKey: 'party.address' },
      { header: 'DIEN_GIAI', fieldKey: 'description' },
      { header: 'TEN_HH', fieldKey: 'line.description' },
      { header: 'DVT', fieldKey: 'line.unit' },
      { header: 'SO_LUONG', fieldKey: 'line.quantity' },
      { header: 'DON_GIA', fieldKey: 'line.unitPrice' },
      { header: 'THANH_TIEN', fieldKey: 'line.amount' },
      { header: 'TK_NO', fieldKey: 'line.debitAccount' },
      { header: 'TK_CO', fieldKey: 'line.creditAccount' },
      { header: 'THUE_SUAT', fieldKey: 'vat.code' },
      { header: 'TIEN_THUE', fieldKey: 'vatAmount' },
      { header: 'TK_THUE', fieldKey: 'vatAccount' },
      { header: 'MA_DT', fieldKey: 'party.code' },
      { header: 'MA_HH', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'smart_pro',
    name: 'Smart Pro',
    voucherKind: 'sale',
    sheetName: 'SmartPro_BanHang',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'NGAY_CT', fieldKey: 'entryDate' },
      { header: 'SO_CT', fieldKey: 'voucherNo' },
      { header: 'NGAY_HD', fieldKey: 'invoice.date' },
      { header: 'SERI_HD', fieldKey: 'invoice.series' },
      { header: 'SO_HD', fieldKey: 'invoice.number' },
      { header: 'TEN_KH', fieldKey: 'party.name' },
      { header: 'MST_KH', fieldKey: 'party.taxCode' },
      { header: 'DIA_CHI', fieldKey: 'party.address' },
      { header: 'DIEN_GIAI', fieldKey: 'description' },
      { header: 'TEN_HH', fieldKey: 'line.description' },
      { header: 'DVT', fieldKey: 'line.unit' },
      { header: 'SO_LUONG', fieldKey: 'line.quantity' },
      { header: 'DON_GIA', fieldKey: 'line.unitPrice' },
      { header: 'DOANH_THU', fieldKey: 'line.amount' },
      { header: 'TK_NO', fieldKey: 'line.debitAccount' },
      { header: 'TK_CO', fieldKey: 'line.creditAccount' },
      { header: 'THUE_SUAT', fieldKey: 'vat.code' },
      { header: 'TIEN_THUE', fieldKey: 'vatAmount' },
      { header: 'TK_THUE', fieldKey: 'vatAccount' },
      { header: 'MA_KH', fieldKey: 'party.code' },
      { header: 'MA_HH', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'smart_pro',
    name: 'Smart Pro',
    voucherKind: 'cash',
    sheetName: 'SmartPro_ThuChi',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'NGAY_CT', fieldKey: 'entryDate' },
      { header: 'SO_CT', fieldKey: 'voucherNo' },
      { header: 'TEN_DT', fieldKey: 'party.name' },
      { header: 'MST_DT', fieldKey: 'party.taxCode' },
      { header: 'NGUOI_GD', fieldKey: 'personName' },
      { header: 'DIEN_GIAI', fieldKey: 'line.description' },
      { header: 'TK_NO', fieldKey: 'line.debitAccount' },
      { header: 'TK_CO', fieldKey: 'line.creditAccount' },
      { header: 'SO_TIEN', fieldKey: 'line.amount' },
    ],
  },
];

const EASYBOOKS_PRESETS: readonly ExportTemplatePreset[] = [
  {
    id: 'easybooks',
    name: 'EasyBooks',
    voucherKind: 'purchase',
    sheetName: 'EasyBooks_MuaHang',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' },
      { header: 'Số chứng từ (*)', fieldKey: 'voucherNo' },
      { header: 'Ngày hóa đơn', fieldKey: 'invoice.date' },
      { header: 'Ký hiệu HĐ', fieldKey: 'invoice.series' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Tên nhà cung cấp', fieldKey: 'party.name' },
      { header: 'Mã số thuế NCC', fieldKey: 'party.taxCode' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Tên hàng hóa/DV', fieldKey: 'line.description' },
      { header: 'ĐVT', fieldKey: 'line.unit' },
      { header: 'Số lượng', fieldKey: 'line.quantity' },
      { header: 'Đơn giá', fieldKey: 'line.unitPrice' },
      { header: 'Thành tiền', fieldKey: 'line.amount' },
      { header: 'TK Nợ (*)', fieldKey: 'line.debitAccount' },
      { header: 'TK Có (*)', fieldKey: 'line.creditAccount' },
      { header: 'Thuế suất GTGT', fieldKey: 'vat.code' },
      { header: 'Tiền thuế GTGT', fieldKey: 'vatAmount' },
      { header: 'TK thuế GTGT', fieldKey: 'vatAccount' },
      { header: 'Mã nhà cung cấp', fieldKey: 'party.code' },
      { header: 'Mã hàng hóa/DV', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'easybooks',
    name: 'EasyBooks',
    voucherKind: 'sale',
    sheetName: 'EasyBooks_BanHang',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' },
      { header: 'Số chứng từ (*)', fieldKey: 'voucherNo' },
      { header: 'Ngày hóa đơn', fieldKey: 'invoice.date' },
      { header: 'Ký hiệu HĐ', fieldKey: 'invoice.series' },
      { header: 'Số hóa đơn', fieldKey: 'invoice.number' },
      { header: 'Tên khách hàng', fieldKey: 'party.name' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Địa chỉ', fieldKey: 'party.address' },
      { header: 'Diễn giải', fieldKey: 'description' },
      { header: 'Tên hàng hóa/DV', fieldKey: 'line.description' },
      { header: 'ĐVT', fieldKey: 'line.unit' },
      { header: 'Số lượng', fieldKey: 'line.quantity' },
      { header: 'Đơn giá', fieldKey: 'line.unitPrice' },
      { header: 'Doanh thu', fieldKey: 'line.amount' },
      { header: 'TK Nợ (*)', fieldKey: 'line.debitAccount' },
      { header: 'TK Có (*)', fieldKey: 'line.creditAccount' },
      { header: 'Thuế suất GTGT', fieldKey: 'vat.code' },
      { header: 'Tiền thuế GTGT', fieldKey: 'vatAmount' },
      { header: 'TK thuế GTGT', fieldKey: 'vatAccount' },
      { header: 'Mã khách hàng', fieldKey: 'party.code' },
      { header: 'Mã hàng hóa/DV', fieldKey: 'line.itemCode' },
    ],
  },
  {
    id: 'easybooks',
    name: 'EasyBooks',
    voucherKind: 'cash',
    sheetName: 'EasyBooks_ThuChi',
    dateFormat: 'DD/MM/YYYY',
    columns: [
      { header: 'Ngày hạch toán (*)', fieldKey: 'entryDate' },
      { header: 'Số chứng từ (*)', fieldKey: 'voucherNo' },
      { header: 'Tên đối tượng', fieldKey: 'party.name' },
      { header: 'Mã số thuế', fieldKey: 'party.taxCode' },
      { header: 'Người nộp/nhận', fieldKey: 'personName' },
      { header: 'Diễn giải', fieldKey: 'line.description' },
      { header: 'TK Nợ (*)', fieldKey: 'line.debitAccount' },
      { header: 'TK Có (*)', fieldKey: 'line.creditAccount' },
      { header: 'Số tiền', fieldKey: 'line.amount' },
    ],
  },
];

export const BUILTIN_EXPORT_PRESETS: readonly ExportTemplatePreset[] = [
  ...MISA_SME_PRESETS,
  ...FAST_ACCOUNTING_PRESETS,
  ...BRAVO_PRESETS,
  ...SMART_PRO_PRESETS,
  ...EASYBOOKS_PRESETS,
];

export function builtinPreset(id: ExportTemplateBuiltinId, voucherKind: ExportTemplateVoucherKind): ExportTemplatePreset {
  const found = BUILTIN_EXPORT_PRESETS.find((p) => p.id === id && p.voucherKind === voucherKind);
  if (!found) {
    throw new DomainError('EXPORT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu xuất Excel này');
  }
  return found;
}

export function isBuiltinExportPresetId(value: string): value is ExportTemplateBuiltinId {
  return (EXPORT_TEMPLATE_BUILTIN_IDS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------------------
// Workbook streaming builder

export interface CustomExportSpec {
  sheetName: string;
  dateFormat: ExportTemplateDateFormat;
  columns: readonly ExportTemplateColumn[];
}

function formatDateValue(isoDate: string, format: ExportTemplateDateFormat): { date: Date; numFmt: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) throw new Error(`not a date: ${isoDate}`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return { date, numFmt: format === 'YYYY-MM-DD' ? 'yyyy-mm-dd' : 'dd/mm/yyyy' };
}

/**
 * Neutralizes Excel formula triggers (=, +, -, @, control prefixes) for text cells when writing
 * user-configured custom templates, and pairs with ExcelJS Text numFmt ('@') so strings stay inert.
 */
const FORMULA_PREFIX = /^[=+\-@\t\r\n]/;

export function safeExportText(value: string | null | undefined): string {
  const raw = textCell(value);
  return FORMULA_PREFIX.test(raw) ? `'${raw}` : raw;
}

export function buildCustomExportWorkbook<Row>(
  spec: CustomExportSpec,
  rows: readonly Row[],
  resolve: (
    row: Row,
    key: CanonicalVoucherFieldKey,
    staticValue?: string | undefined,
    catalogIndex?: MisaCatalogCodeIndex,
  ) => ExportCellValue,
  brand = 'Ludy',
  catalogIndex?: MisaCatalogCodeIndex,
): Promise<Uint8Array> {
  return streamWorkbook((workbook) => writeCustomExport(workbook, spec, rows, resolve, brand, catalogIndex));
}

/**
 * Exports a built-in preset by delegating misa_sme directly to existing MISA SME templates
 * (with optional catalog code mapping) and streaming Fast Accounting / Bravo / Smart Pro / EasyBooks
 * via buildCustomExportWorkbook.
 */
export function buildPresetExportWorkbook(
  presetId: ExportTemplateBuiltinId,
  voucherKind: 'purchase',
  rows: readonly PurchaseRow[],
  brand?: string,
  catalogIndex?: MisaCatalogCodeIndex,
): Promise<Uint8Array>;
export function buildPresetExportWorkbook(
  presetId: ExportTemplateBuiltinId,
  voucherKind: 'sale',
  rows: readonly SalesRow[],
  brand?: string,
  catalogIndex?: MisaCatalogCodeIndex,
): Promise<Uint8Array>;
export function buildPresetExportWorkbook(
  presetId: ExportTemplateBuiltinId,
  voucherKind: 'cash',
  rows: readonly CashRow[],
  brand?: string,
  catalogIndex?: MisaCatalogCodeIndex,
): Promise<Uint8Array>;
export function buildPresetExportWorkbook(
  presetId: ExportTemplateBuiltinId,
  voucherKind: ExportTemplateVoucherKind,
  rows: readonly PurchaseRow[] | readonly SalesRow[] | readonly CashRow[],
  brand = 'Ludy',
  catalogIndex?: MisaCatalogCodeIndex,
): Promise<Uint8Array> {
  if (presetId === 'misa_sme') {
    if (voucherKind === 'purchase') {
      const template = applyMisaCatalogToTemplate(MISA_SME_PURCHASE_SERVICE, catalogIndex, {
        party: (r) => r.voucher.vendor,
        itemDescription: (r) => r.line.description,
        unit: (r) => r.line.unit,
      });
      return buildMisaWorkbook(template, rows as readonly PurchaseRow[], brand);
    }
    if (voucherKind === 'sale') {
      const template = applyMisaCatalogToTemplate(MISA_SME_SALES, catalogIndex, {
        party: (r) => r.voucher.customer,
        itemDescription: (r) => r.line.description,
        unit: (r) => r.line.unit,
      });
      return buildMisaWorkbook(template, rows as readonly SalesRow[], brand);
    }
    const template = applyMisaCatalogToTemplate(MISA_SME_CASH_RECEIPT, catalogIndex, {
      party: (r) => r.voucher.party,
    });
    return buildMisaWorkbook(template, rows as readonly CashRow[], brand);
  }
  const preset = builtinPreset(presetId, voucherKind);
  if (voucherKind === 'purchase') {
    return buildCustomExportWorkbook(preset, rows as readonly PurchaseRow[], resolvePurchaseField, brand, catalogIndex);
  }
  if (voucherKind === 'sale') {
    return buildCustomExportWorkbook(preset, rows as readonly SalesRow[], resolveSalesField, brand, catalogIndex);
  }
  return buildCustomExportWorkbook(preset, rows as readonly CashRow[], resolveCashField, brand, catalogIndex);
}

async function writeCustomExport<Row>(
  workbook: StreamedWorkbook,
  spec: CustomExportSpec,
  rows: readonly Row[],
  resolve: (
    row: Row,
    key: CanonicalVoucherFieldKey,
    staticValue?: string | undefined,
    catalogIndex?: MisaCatalogCodeIndex,
  ) => ExportCellValue,
  brand: string,
  catalogIndex?: MisaCatalogCodeIndex,
): Promise<void> {
  workbook.creator = brand;
  workbook.lastModifiedBy = brand;
  const sheet = workbook.addWorksheet(spec.sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });
  spec.columns.forEach((col, i) => {
    sheet.getColumn(i + 1).width = Math.min(Math.max(col.header.length + 2, 12), 40);
  });
  const headerRow = sheet.addRow([]);
  spec.columns.forEach((col, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = safeExportText(col.header);
    cell.numFmt = TEXT_FORMAT;
  });
  headerRow.font = { bold: true };
  headerRow.commit();

  let written = 0;
  for (const row of rows) {
    const excelRow = sheet.addRow([]);
    spec.columns.forEach((col, i) => {
      const value = resolve(row, col.fieldKey, col.staticValue, catalogIndex);
      const cell = excelRow.getCell(i + 1);
      if (value.kind === 'text') {
        cell.value = safeExportText(value.value);
        cell.numFmt = TEXT_FORMAT;
      } else if (value.kind === 'date') {
        const formatted = formatDateValue(value.value, spec.dateFormat);
        cell.value = formatted.date;
        cell.numFmt = formatted.numFmt;
      } else if (value.kind === 'decimal') {
        const number = decimalCell(value.value);
        cell.value = number.value;
        if (number.kind === 'number') {
          cell.numFmt = number.numFmt;
        } else {
          cell.numFmt = TEXT_FORMAT;
          cell.alignment = { horizontal: 'right' };
        }
      }
    });
    excelRow.commit();
    await pace(++written);
  }
  sheet.commit();
}

// ---------------------------------------------------------------------------------------------------------------
// Database row mapping & commands/queries

const zStoredColumns = z.array(zExportTemplateColumn);

function parseColumns(raw: unknown): ExportTemplateColumn[] {
  const parsed = zStoredColumns.safeParse(typeof raw === 'string' ? JSON.parse(raw) : raw);
  return parsed.success ? parsed.data : [];
}

function toView(row: {
  id: string;
  legal_entity_id: string;
  name: string;
  voucher_kind: ExportTemplateVoucherKind;
  sheet_name: string;
  date_format: ExportTemplateDateFormat;
  columns: unknown;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}): ExportTemplate {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    name: row.name,
    voucherKind: row.voucher_kind,
    sheetName: row.sheet_name,
    dateFormat: row.date_format,
    columns: parseColumns(row.columns),
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === '23505');
}

export const exportTemplateList = defineQuery({
  name: 'finance.export_template.list',
  input: zExportTemplateListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ExportTemplateListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    let query = ctx.trx
      .selectFrom('ludy_finance.export_template')
      .select(['id', 'legal_entity_id', 'name', 'voucher_kind', 'sheet_name', 'date_format', 'columns', 'updated_by', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('updated_at', 'desc')
      .orderBy('name', 'asc')
      .limit(MAX_TEMPLATES_PER_ENTITY);
    if (input.voucherKind) {
      query = query.where('voucher_kind', '=', input.voucherKind);
    }
    const rows = await query.execute();
    const presets = input.voucherKind
      ? BUILTIN_EXPORT_PRESETS.filter((p) => p.voucherKind === input.voucherKind)
      : [...BUILTIN_EXPORT_PRESETS];
    return {
      presets,
      templates: rows.map(toView),
    };
  },
});

export const exportTemplateGet = defineQuery({
  name: 'finance.export_template.get',
  input: z.object({ id: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<ExportTemplate> => {
    const row = await ctx.trx
      .selectFrom('ludy_finance.export_template')
      .select(['id', 'legal_entity_id', 'name', 'voucher_kind', 'sheet_name', 'date_format', 'columns', 'updated_by', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('EXPORT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu xuất Excel này');
    }
    return toView(row);
  },
});

export const exportTemplateCreate = defineCommand({
  name: 'finance.export_template.create',
  input: zExportTemplateCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<ExportTemplate> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo được mẫu xuất Excel');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const existingCount = await ctx.trx
      .selectFrom('ludy_finance.export_template')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .executeTakeFirstOrThrow();
    if (Number(existingCount.n) >= MAX_TEMPLATES_PER_ENTITY) {
      throw new DomainError('EXPORT_TEMPLATE_LIMIT', 422, `Đã đạt tối đa ${MAX_TEMPLATES_PER_ENTITY} mẫu xuất Excel cho pháp nhân này`);
    }
    let row;
    try {
      row = await ctx.trx
        .insertInto('ludy_finance.export_template')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          name: input.name,
          voucher_kind: input.voucherKind,
          sheet_name: input.sheetName,
          date_format: input.dateFormat,
          columns: JSON.stringify(input.columns),
          updated_by: ctx.actor.userId,
          created_by: ctx.actor.userId,
        })
        .returning(['id', 'legal_entity_id', 'name', 'voucher_kind', 'sheet_name', 'date_format', 'columns', 'updated_by', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('EXPORT_TEMPLATE_NAME_TAKEN', 409, 'Tên mẫu xuất Excel này đã tồn tại cho pháp nhân này');
      }
      throw error;
    }
    ctx.audit({ template_id: row.id, legal_entity_id: legalEntityId, voucher_kind: input.voucherKind, column_count: input.columns.length });
    return toView(row);
  },
});

export const exportTemplateUpdate = defineCommand({
  name: 'finance.export_template.update',
  input: zExportTemplateUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<ExportTemplate> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới cập nhật được mẫu xuất Excel');
    }
    let row;
    try {
      row = await ctx.trx
        .updateTable('ludy_finance.export_template')
        .set({
          name: input.name,
          voucher_kind: input.voucherKind,
          sheet_name: input.sheetName,
          date_format: input.dateFormat,
          columns: JSON.stringify(input.columns),
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning(['id', 'legal_entity_id', 'name', 'voucher_kind', 'sheet_name', 'date_format', 'columns', 'updated_by', 'created_at', 'updated_at'])
        .executeTakeFirst();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('EXPORT_TEMPLATE_NAME_TAKEN', 409, 'Tên mẫu xuất Excel này đã tồn tại cho pháp nhân này');
      }
      throw error;
    }
    if (!row) {
      throw new DomainError('EXPORT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu xuất Excel này');
    }
    ctx.audit({ template_id: row.id, voucher_kind: input.voucherKind, column_count: input.columns.length });
    return toView(row);
  },
});

export const exportTemplateDelete = defineCommand({
  name: 'finance.export_template.delete',
  input: zExportTemplateDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ removed: boolean }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xóa được mẫu xuất Excel');
    }
    const deleted = await ctx.trx
      .deleteFrom('ludy_finance.export_template')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) return { removed: false };
    ctx.audit({ template_id: deleted.id });
    return { removed: true };
  },
});

export const exportTemplateCommands = [exportTemplateCreate, exportTemplateUpdate, exportTemplateDelete];
export const exportTemplateQueries = [exportTemplateList, exportTemplateGet];
