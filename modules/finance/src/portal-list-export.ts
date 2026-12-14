// SPDX-License-Identifier: AGPL-3.0-only
// Streaming Excel export for 5-step CQT 3-way VND reconciliation (#8833).
// Uses streamWorkbook + pace (xlsx-stream.ts) + setTextCell ('@' Text format preventing formula injection) + setMoneyCell.
import type {
  PortalCheckResultKind,
  PortalDocCategory,
  PortalInvoiceChannel,
  PortalListDirection,
  PortalReconcileWarningCode,
  ReconcileOutcome,
} from '@ludy/kernel-contract';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import type { PortalReconcileFilter, Reconciliation } from './domain/portal-reconcile.ts';
import type { VatPeriod } from './domain/vat-return.ts';
import { pace, streamWorkbook } from './xlsx-stream.ts';

export interface PortalReconcileExportInput {
  period: VatPeriod;
  direction: PortalListDirection;
  reconciliation: Reconciliation;
  filter?: PortalReconcileFilter | undefined;
  orgName?: string | undefined;
}

const OUTCOME_LABELS: Readonly<Record<ReconcileOutcome, string>> = {
  matched: 'Khớp',
  in_inbox: 'Đang chờ duyệt (Inbox)',
  amount_mismatch: 'Lệch số tiền / thuế',
  missing: 'Thiếu trên Ludy (CQT có)',
  void_in_ludy: 'HĐ hủy/thay thế nhưng Ludy vẫn giữ',
  void: 'HĐ hủy/thay thế (không có trên Ludy)',
  not_on_portal: 'Ludy có, không có trên CQT',
  declared_late: 'HĐ kỳ trước kê khai vào kỳ này',
  unvalued: 'Chưa có số tiền trên CQT',
};

const CHANNEL_LABELS: Readonly<Record<PortalInvoiceChannel, string>> = {
  einvoice: 'Hóa đơn điện tử',
  pos_cash_register: 'Máy tính tiền (POS)',
};

const CHECK_KIND_LABELS: Readonly<Record<PortalCheckResultKind, string>> = {
  coded: 'Đã cấp mã CQT',
  uncoded_received: 'CQT đã nhận không mã',
  pos_coded: 'Có mã từ máy tính tiền',
};

const WARNING_LABELS: Readonly<Record<PortalReconcileWarningCode, string>> = {
  seller_mst_checksum: 'MST người bán sai chữ số kiểm tra',
  vat_8_outside_window: 'Thuế suất 8% ngoài thời gian áp dụng',
};

const DOC_CATEGORY_LABELS: Readonly<Record<PortalDocCategory, string>> = {
  A: 'Nhóm A - HĐĐT / Máy tính tiền (3 chiều CQT)',
  B: 'Nhóm B - Chứng từ nộp NSNN / thuế, phí',
  C: 'Nhóm C - Hải quan / NCC nước ngoài',
  D: 'Nhóm D - 01/TNDN / Phiếu thu chi / Phí NH',
};

export async function buildPortalReconcileWorkbook(input: PortalReconcileExportInput, brand = 'Ludy'): Promise<Uint8Array> {
  return streamWorkbook(async (workbook) => {
    const { period, direction, reconciliation, filter } = input;
    const { summary, threeWayVnd, channelCounts, categoryCounts, items } = reconciliation;
    const isSale = direction === 'sale';

    // Sheet 1: 3-Way VND Summary
    const sheet1 = workbook.addWorksheet('Tổng hợp 3 chiều VND');
    sheet1.columns = [
      { key: 'label', width: 48 },
      { key: 'value', width: 24 },
      { key: 'note', width: 32 },
    ];

    const title = sheet1.addRow([]);
    setText(
      title.getCell('label'),
      isSale
        ? 'BẢNG ĐỐI CHIẾU 3 CHIỀU HÓA ĐƠN BÁN RA (CQT - CHỨNG TỪ - SỔ SÁCH)'
        : 'BẢNG ĐỐI CHIẾU 3 CHIỀU HÓA ĐƠN MUA VÀO (CQT - CHỨNG TỪ - SỔ SÁCH)',
    );
    title.font = { bold: true };
    title.commit();

    const meta = sheet1.addRow([]);
    setText(meta.getCell('label'), `Kỳ kê khai: ${period.period} (${period.from} đến ${period.to}) - ${input.orgName || brand}`);
    meta.commit();

    if (filter?.channel || filter?.checkResultKind || filter?.docCategory) {
      const filterRow = sheet1.addRow([]);
      const parts: string[] = [];
      if (filter.docCategory) parts.push(`Nhóm chứng từ: ${DOC_CATEGORY_LABELS[filter.docCategory]}`);
      if (filter.channel) parts.push(`Kênh: ${CHANNEL_LABELS[filter.channel]}`);
      if (filter.checkResultKind) parts.push(`Loại KQ kiểm tra: ${CHECK_KIND_LABELS[filter.checkResultKind]}`);
      setText(filterRow.getCell('label'), `Bộ lọc đang áp dụng: ${parts.join(' | ')}`);
      filterRow.commit();
    }
    sheet1.addRow([]).commit();

    const head = sheet1.addRow([]);
    setText(head.getCell('label'), 'Chỉ tiêu 3 chiều (VND)');
    setText(head.getCell('value'), 'Số tiền (VND)');
    setText(head.getCell('note'), 'Số lượng / Ghi chú');
    head.font = { bold: true };
    head.commit();

    const summaryRows: Array<[string, string, boolean, string]> = [
      ['1. Tổng tiền Cổng thuế CQT (VND)', threeWayVnd.portalTotalVnd, true, `${threeWayVnd.portalCount} hóa đơn hợp lệ`],
      ['   Thuế GTGT Cổng thuế CQT (VND)', threeWayVnd.portalVatVnd, true, ''],
      ['2. Tổng tiền Chứng từ đã tải / Inbox (VND)', threeWayVnd.filesTotalVnd, true, `${threeWayVnd.filesCount} chứng từ có tệp hoặc chờ duyệt`],
      ['   Thuế GTGT Chứng từ (VND)', threeWayVnd.filesVatVnd, true, ''],
      ['3. Tổng tiền Sổ sách đã ghi sổ (VND)', threeWayVnd.booksTotalVnd, true, `${threeWayVnd.booksCount} chứng từ đã ghi sổ`],
      ['   Thuế GTGT Sổ sách (VND)', threeWayVnd.booksVatVnd, true, ''],
      ['Chênh lệch CQT - Chứng từ (VND)', threeWayVnd.portalMinusFilesVnd, true, 'Dương: thiếu tệp chứng từ'],
      ['Chênh lệch CQT - Sổ sách (VND)', threeWayVnd.portalMinusBooksVnd, true, 'Dương: chưa ghi sổ hoặc lệch tiền'],
      ['Chênh lệch Chứng từ - Sổ sách (VND)', threeWayVnd.filesMinusBooksVnd, true, 'Dương: chứng từ đang chờ duyệt'],
      ['Hóa đơn ngoại tệ (không cộng vào VND)', String(threeWayVnd.excludedForeignCount), false, 'Đối chiếu riêng theo nguyên tệ'],
    ];
    for (const [label, val, isMoney, note] of summaryRows) {
      const row = sheet1.addRow([]);
      setText(row.getCell('label'), label);
      if (isMoney) setMoney(row.getCell('value'), val);
      else setText(row.getCell('value'), val);
      setText(row.getCell('note'), note);
      row.commit();
    }

    sheet1.addRow([]).commit();
    const countHead = sheet1.addRow([]);
    setText(countHead.getCell('label'), 'Thống kê số lượng hóa đơn');
    setText(countHead.getCell('value'), 'Số lượng');
    countHead.font = { bold: true };
    countHead.commit();

    const countRows: Array<[string, number]> = [
      ['Tổng hóa đơn trên CQT (theo bộ lọc)', summary.portalInvoices],
      ['Khớp', summary.matched],
      ['Đang chờ duyệt (Inbox)', summary.inInbox],
      ['Thiếu trên Ludy (CQT có)', summary.missing],
      ['Lệch số tiền / thuế', summary.amountMismatch],
      ['HĐ hủy/thay thế nhưng Ludy vẫn giữ', summary.voidInLudy],
      ['Ludy có, không có trên CQT', summary.notOnPortal],
      ['Chưa có số tiền trên CQT', summary.unvaluedCount],
      ['Kê khai muộn từ kỳ trước', summary.declaredLate],
      ['Kênh HĐĐT thường (toàn kỳ)', channelCounts.einvoice],
      ['Kênh Máy tính tiền POS (toàn kỳ)', channelCounts.posCashRegister],
      ['Nhóm A - HĐĐT / Máy tính tiền (toàn kỳ)', categoryCounts.A],
      ['Nhóm B - Chứng từ nộp NSNN (toàn kỳ)', categoryCounts.B],
      ['Nhóm C - Hải quan / Ngoại tệ (toàn kỳ)', categoryCounts.C],
      ['Nhóm D - 01/TNDN / Phiếu nội bộ (toàn kỳ)', categoryCounts.D],
    ];
    for (const [label, n] of countRows) {
      const row = sheet1.addRow([]);
      setText(row.getCell('label'), label);
      row.getCell('value').value = n;
      row.commit();
    }
    sheet1.commit();

    // Sheet 2: Reconciled Rows Detail
    const sheet2 = workbook.addWorksheet('Chi tiết đối chiếu', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet2.columns = [
      { key: 'no', width: 6 },
      { key: 'outcome', width: 28 },
      { key: 'channel', width: 20 },
      { key: 'checkKind', width: 24 },
      { key: 'issueDate', width: 13 },
      { key: 'invoice', width: 20 },
      { key: 'partyTaxCode', width: 16 },
      { key: 'partyName', width: 34 },
      { key: 'currency', width: 10 },
      { key: 'portalTotal', width: 18 },
      { key: 'portalVat', width: 16 },
      { key: 'ludyTotal', width: 18 },
      { key: 'ludyVat', width: 16 },
      { key: 'ludyKind', width: 16 },
      { key: 'hasFile', width: 14 },
      { key: 'docCategory', width: 32 },
      { key: 'warnings', width: 38 },
    ];

    const detailHeaders: Array<[string, string]> = [
      ['no', 'STT'],
      ['outcome', 'Kết quả đối chiếu'],
      ['channel', 'Kênh hóa đơn'],
      ['checkKind', 'Kết quả kiểm tra CQT'],
      ['issueDate', 'Ngày lập'],
      ['invoice', 'Ký hiệu - Số'],
      ['partyTaxCode', isSale ? 'MST khách hàng' : 'MST người bán'],
      ['partyName', isSale ? 'Tên khách hàng' : 'Tên người bán'],
      ['currency', 'Tiền tệ'],
      ['portalTotal', 'Tổng tiền CQT'],
      ['portalVat', 'Thuế GTGT CQT'],
      ['ludyTotal', 'Tổng tiền Ludy'],
      ['ludyVat', 'Thuế GTGT Ludy'],
      ['ludyKind', 'Nguồn trên Ludy'],
      ['hasFile', 'Có tệp chứng từ'],
      ['docCategory', 'Nhóm chứng từ (A/B/C/D)'],
      ['warnings', 'Cảnh báo / Ghi chú'],
    ];
    const hRow = sheet2.addRow([]);
    for (const [k, label] of detailHeaders) setText(hRow.getCell(k), label);
    hRow.font = { bold: true };
    hRow.commit();

    let written = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;
      const inv = item.portal ?? item.ludy;
      if (!inv) continue;
      const partyTaxCode = isSale
        ? (item.portal?.buyerTaxCode ?? item.ludy?.buyerTaxCode ?? '')
        : (item.portal?.sellerTaxCode ?? item.ludy?.sellerTaxCode ?? '');
      const partyName = isSale
        ? (item.portal?.buyerName ?? item.ludy?.buyerName ?? '')
        : (item.portal?.sellerName ?? item.ludy?.sellerName ?? '');
      const invoiceRef = `${inv.template ?? ''}${inv.series}-${inv.number}`;
      const warnParts = item.warnings.map((w) => WARNING_LABELS[w]);
      if (item.differences.length > 0) warnParts.push(`Lệch: ${item.differences.join(', ')}`);
      if (item.outsidePeriod && item.outcome !== 'declared_late') warnParts.push('Ngoài kỳ');
      if (item.duplicateInLudy) warnParts.push('Trùng trên Ludy');
      if (item.duplicateRows > 0) warnParts.push(`Lặp ${item.duplicateRows} dòng CQT`);

      const row = sheet2.addRow([]);
      row.getCell('no').value = i + 1;
      setText(row.getCell('outcome'), OUTCOME_LABELS[item.outcome]);
      setText(row.getCell('channel'), CHANNEL_LABELS[item.channel]);
      setText(row.getCell('checkKind'), item.checkResultKind ? CHECK_KIND_LABELS[item.checkResultKind] : '');
      setText(row.getCell('issueDate'), inv.issueDate);
      setText(row.getCell('invoice'), invoiceRef);
      setText(row.getCell('partyTaxCode'), partyTaxCode);
      setText(row.getCell('partyName'), partyName);
      setText(row.getCell('currency'), inv.currency);
      if (item.portal?.total != null) setMoney(row.getCell('portalTotal'), item.portal.total);
      else setText(row.getCell('portalTotal'), '');
      if (item.portal?.vatAmount != null) setMoney(row.getCell('portalVat'), item.portal.vatAmount);
      else setText(row.getCell('portalVat'), '');
      if (item.ludy) {
        setMoney(row.getCell('ludyTotal'), item.ludy.total);
        setMoney(row.getCell('ludyVat'), item.ludy.vatAmount);
        setText(row.getCell('ludyKind'), item.ludy.kind === 'document' ? 'Sổ sách' : 'Chờ duyệt');
        setText(row.getCell('hasFile'), item.ludy.kind === 'proposal' || item.ludy.sourceFileId !== null ? 'Có' : 'Không');
      } else {
        setText(row.getCell('ludyTotal'), '');
        setText(row.getCell('ludyVat'), '');
        setText(row.getCell('ludyKind'), 'Không có');
        setText(row.getCell('hasFile'), 'Không');
      }
      setText(row.getCell('docCategory'), DOC_CATEGORY_LABELS[item.docCategory]);
      setText(row.getCell('warnings'), warnParts.join('; '));
      row.commit();
      await pace(++written);
    }

    sheet2.commit();
  });
}
