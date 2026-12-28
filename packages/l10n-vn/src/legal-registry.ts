// SPDX-License-Identifier: AGPL-3.0-only
// Offline bitemporal Vietnamese tax-law citation registry (Wave 7A-1A, issue #10814).
// Pure static lookup table with zero network or DB dependencies: evaluates legal effectiveness
// as-of any YYYY-MM-DD transaction or period date across effective, amended, superseded, and
// not_yet_effective states (including the 2025-07-01 transition from Circular 219/2013/TT-BTC
// to Law on VAT 48/2024/QH15 and Decree 181/2025/ND-CP).

export const LEGAL_CITATION_STATUSES = [
  'effective',
  'amended',
  'superseded',
  'not_yet_effective',
] as const;
export type LegalCitationStatus = (typeof LEGAL_CITATION_STATUSES)[number];

export const LEGAL_CITATION_IDS = [
  'vn/luat/gtgt-48-2024-qh15/art-14',
  'vn/tt/219-2013-btc/art-15',
  'vn/nd/181-2025-nd-cp/art-26',
  'vn/tt/78-2014-btc/art-6',
  'vn/tt/96-2015-btc/art-4',
  'vn/tt/45-2013-btc/art-3',
  'vn/nd/123-2020-cp/art-10',
  'vn/nd/132-2020-cp/art-16',
  'vn/tt/103-2014-btc/art-1',
  'vn/tt/48-2019-btc/art-4',
  'vn/nd/126-2020-cp/art-8',
  'vn/nd/125-2020-cp/art-16',
  'vn/luat/qlt-38-2019-qh14/art-17',
  'vn/tt/133-2016-btc/art-12',
  'vn/tt/99-2025-btc/art-1',
  'vn/nd/441-2026-nd-cp/art-1',
  'vn/nq/198-2025-qh15/art-10',
  'vn/nd/70-2025-nd-cp/art-1',
  'vn/nd/117-2025-nd-cp/art-1',
  'vn/nd/252-2026-nd-cp/art-43',
  'vn/nd/253-2026-nd-cp/art-50',
] as const;
export type LegalCitationId = (typeof LEGAL_CITATION_IDS)[number];

export interface LegalCitation {
  readonly id: LegalCitationId;
  readonly shortCode: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly summaryVi: string;
  readonly summaryEn: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly supersededById: LegalCitationId | null;
  readonly amendedNoteVi: string | null;
  readonly amendedNoteEn: string | null;
  readonly officialSourceLabel: string;
  readonly amendedFrom?: string | null;
  readonly amendedById?: LegalCitationId | null;
  readonly predecessorId?: LegalCitationId | null;
  readonly preAmendmentTitleVi?: string | null;
  readonly preAmendmentTitleEn?: string | null;
  readonly preAmendmentSummaryVi?: string | null;
  readonly preAmendmentSummaryEn?: string | null;
  readonly preAmendmentOfficialSourceLabel?: string | null;
}

export interface ResolvedLegalCitation {
  readonly citation: LegalCitation;
  readonly status: LegalCitationStatus;
  readonly activeCitation: LegalCitation | null;
}

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function assertIsoDate(asOfDate: string): void {
  if (!ISO_DATE_RE.test(asOfDate)) {
    throw new RangeError(`invalid asOfDate (expected YYYY-MM-DD): ${asOfDate}`);
  }
  const [y, m, d] = asOfDate.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== m - 1 ||
    probe.getUTCDate() !== d
  ) {
    throw new RangeError(`invalid calendar date for asOfDate: ${asOfDate}`);
  }
}

export const LEGAL_CITATION_REGISTRY: Readonly<Record<LegalCitationId, LegalCitation>> = {
  'vn/luat/gtgt-48-2024-qh15/art-14': {
    id: 'vn/luat/gtgt-48-2024-qh15/art-14',
    shortCode: 'Luật GTGT 48/2024/QH15 Điều 14',
    titleVi: 'Khấu trừ thuế giá trị gia tăng đầu vào',
    titleEn: 'Input VAT deduction conditions (Law on VAT 48/2024/QH15 Art. 14)',
    summaryVi:
      'Hóa đơn mua hàng hóa, dịch vụ đầu vào phải có chứng từ thanh toán không dùng tiền mặt theo quy định của Chính phủ (ngưỡng từ 5 triệu đồng từ 01/07/2025) để được khấu trừ thuế GTGT.',
    summaryEn:
      'Input VAT deduction requires valid invoices and non-cash payment documentation per Government threshold rules (5,000,000 VND VAT-included from 2025-07-01).',
    effectiveFrom: '2025-07-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Quốc hội nước CHXHCN Việt Nam - Luật số 48/2024/QH15',
    predecessorId: 'vn/tt/219-2013-btc/art-15',
  },
  'vn/tt/219-2013-btc/art-15': {
    id: 'vn/tt/219-2013-btc/art-15',
    shortCode: 'TT 219/2013/TT-BTC Điều 15',
    titleVi: 'Điều kiện khấu trừ thuế GTGT đầu vào (ngưỡng 20 triệu đồng)',
    titleEn: 'Input VAT deduction and 20M VND non-cash payment rule (Circular 219/2013 Art. 15)',
    summaryVi:
      'Áp dụng cho kỳ đến hết 30/06/2025: hóa đơn mua hàng hóa, dịch vụ từng lần hoặc nhiều lần trong cùng ngày từ 20 triệu đồng trở lên (đã gồm GTGT) phải có chứng từ thanh toán không dùng tiền mặt và hợp đồng trả chậm khi chưa đến hạn thanh toán.',
    summaryEn:
      'Effective through 2025-06-30: purchases of 20,000,000 VND or more (VAT included, single or same-day aggregate) require non-cash payment proof and a written deferred-payment contract before due date.',
    effectiveFrom: '2014-01-01',
    effectiveTo: '2025-06-30',
    supersededById: 'vn/nd/181-2025-nd-cp/art-26',
    amendedNoteVi:
      'Hết hiệu lực từ 01/07/2025 khi Luật Thuế GTGT 48/2024/QH15 và Nghị định 181/2025/NĐ-CP hạ ngưỡng thanh toán không dùng tiền mặt xuống 5 triệu đồng.',
    amendedNoteEn:
      'Superseded from 2025-07-01 by Law on VAT 48/2024/QH15 Art. 14 and Decree 181/2025/ND-CP Art. 26 lowering the non-cash payment threshold to 5,000,000 VND.',
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 219/2013/TT-BTC',
  },
  'vn/nd/181-2025-nd-cp/art-26': {
    id: 'vn/nd/181-2025-nd-cp/art-26',
    shortCode: 'NĐ 181/2025/NĐ-CP Điều 26',
    titleVi: 'Chứng từ thanh toán không dùng tiền mặt từ 5 triệu đồng',
    titleEn: 'Non-cash payment documentation from 5M VND (Decree 181/2025/ND-CP Art. 26)',
    summaryVi:
      'Từ 01/07/2025, hàng hóa, dịch vụ mua vào có giá trị từ 5 triệu đồng trở lên (đã gồm thuế GTGT), bao gồm trường hợp mua nhiều lần trong cùng ngày của cùng một nhà cung cấp hoặc mua trả chậm, phải có chứng từ thanh toán không dùng tiền mặt và hợp đồng/phụ lục hợp đồng quy định thời hạn thanh toán.',
    summaryEn:
      'From 2025-07-01, purchases >= 5,000,000 VND (VAT included), including same-day aggregation per seller and deferred-payment contracts, require non-cash payment documentation and timely bank settlement by the contractual due date.',
    effectiveFrom: '2025-07-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Chính phủ - Nghị định số 181/2025/NĐ-CP',
    predecessorId: 'vn/tt/219-2013-btc/art-15',
  },
  'vn/tt/78-2014-btc/art-6': {
    id: 'vn/tt/78-2014-btc/art-6',
    shortCode: 'TT 78/2014/TT-BTC Điều 6',
    titleVi: 'Các khoản chi được trừ và không được trừ khi xác định thu nhập chịu thuế TNDN',
    titleEn: 'Deductible and non-deductible CIT expenses (Circular 78/2014 Art. 6)',
    summaryVi:
      'Quy định điều kiện chung của chi phí được trừ thuế TNDN: thực tế phát sinh liên quan hoạt động sản xuất kinh doanh, có đủ hóa đơn chứng từ hợp pháp và chứng từ thanh toán không dùng tiền mặt theo ngưỡng quy định.',
    summaryEn:
      'Establishes baseline CIT deductibility requirements: actual business-related expenses supported by valid invoices, supporting contracts/evidence, and non-cash payment proof where required.',
    effectiveFrom: '2014-08-02',
    effectiveTo: null,
    supersededById: null,
    amendedFrom: '2015-08-06',
    amendedById: 'vn/tt/96-2015-btc/art-4',
    amendedNoteVi:
      'Được sửa đổi, bổ sung bởi Điều 4 Thông tư 96/2015/TT-BTC có hiệu lực từ 06/08/2015.',
    amendedNoteEn:
      'Amended and supplemented by Circular 96/2015/TT-BTC Art. 4 effective 2015-08-06.',
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 78/2014/TT-BTC',
  },
  'vn/tt/96-2015-btc/art-4': {
    id: 'vn/tt/96-2015-btc/art-4',
    shortCode: 'TT 96/2015/TT-BTC Điều 4',
    titleVi: 'Sửa đổi quy định chi phí được trừ và không được trừ thuế TNDN',
    titleEn: 'Amended CIT deductible expense rules (Circular 96/2015 Art. 4)',
    summaryVi:
      'Chi phí dịch vụ/mua ngoài phải có đầy đủ chứng từ chứng minh thực tế phát sinh (hợp đồng, biên bản nghiệm thu, thanh lý); loại trừ tiền phạt vi phạm hành chính (TK 811), lãi vay tương ứng vốn điều lệ góp thiếu, và chi phúc lợi vượt 1 tháng lương bình quân thực tế.',
    summaryEn:
      'Requires full supporting evidence (contract, acceptance minutes, proof of delivery) for service expenses and disallows administrative penalties (TK 811), interest on unpaid charter capital, and staff welfare exceeding 1 month average actual salary.',
    effectiveFrom: '2015-08-06',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 96/2015/TT-BTC',
    predecessorId: 'vn/tt/78-2014-btc/art-6',
  },
  'vn/tt/45-2013-btc/art-3': {
    id: 'vn/tt/45-2013-btc/art-3',
    shortCode: 'TT 45/2013/TT-BTC Điều 3',
    titleVi: 'Tiêu chuẩn nhận biết tài sản cố định hữu hình và vô hình (ngưỡng 30 triệu đồng)',
    titleEn: 'Fixed asset recognition criteria >= 30M VND (Circular 45/2013 Art. 3)',
    summaryVi:
      'Tài sản có thời gian sử dụng trên 1 năm và nguyên giá từ 30 triệu đồng trở lên phải ghi nhận tài sản cố định (TK 211/213) và trích khấu hao, không hạch toán thẳng vào chi phí trong kỳ.',
    summaryEn:
      'Assets with useful life over 1 year and historical cost >= 30,000,000 VND must be capitalized on accounts 211/213 and depreciated rather than expensed directly.',
    effectiveFrom: '2013-06-10',
    effectiveTo: null,
    supersededById: null,
    amendedFrom: '2016-11-28',
    amendedById: null,
    amendedNoteVi:
      'Bổ sung quy định chi tiết theo Thông tư 147/2016/TT-BTC và Thông tư 28/2017/TT-BTC đối với một số nhóm tài sản đặc thù.',
    amendedNoteEn:
      'Supplemented by Circulars 147/2016/TT-BTC and 28/2017/TT-BTC for specific asset classes.',
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 45/2013/TT-BTC',
  },
  'vn/nd/123-2020-cp/art-10': {
    id: 'vn/nd/123-2020-cp/art-10',
    shortCode: 'NĐ 123/2020/NĐ-CP Điều 10',
    titleVi: 'Nội dung của hóa đơn điện tử và tính hợp pháp của người bán',
    titleEn: 'Mandatory e-invoice contents and seller validity (Decree 123/2020 Art. 10)',
    summaryVi:
      'Hóa đơn điện tử phải ghi đầy đủ tên, địa chỉ, mã số thuế người bán đang hoạt động hợp pháp, số hóa đơn liên tục và khớp dữ liệu cổng thuế điện tử.',
    summaryEn:
      'Electronic invoices must carry accurate seller name, address, active tax code (MST), sequential numbering, and match tax-portal records.',
    effectiveFrom: '2022-07-01',
    effectiveTo: null,
    supersededById: null,
    amendedFrom: '2025-06-01',
    amendedById: null,
    amendedNoteVi:
      'Được sửa đổi, bổ sung một số nội dung bởi Nghị định 70/2025/NĐ-CP có hiệu lực từ 01/06/2025.',
    amendedNoteEn:
      'Partially amended by Decree 70/2025/ND-CP effective 2025-06-01.',
    officialSourceLabel: 'Chính phủ - Nghị định số 123/2020/NĐ-CP',
  },
  'vn/nd/132-2020-cp/art-16': {
    id: 'vn/nd/132-2020-cp/art-16',
    shortCode: 'NĐ 132/2020/NĐ-CP Điều 16',
    titleVi: 'Khống chế chi phí lãi vay 30% EBITDA đối với doanh nghiệp có giao dịch liên kết',
    titleEn: '30% EBITDA net interest deductibility cap (Decree 132/2020 Art. 16)',
    summaryVi:
      'Tổng chi phí lãi vay thuần được trừ khi xác định thu nhập chịu thuế TNDN không vượt quá 30% EBITDA; phần vượt được chuyển tiếp sang các kỳ tính thuế tiếp theo tối đa 5 năm.',
    summaryEn:
      'For enterprises with related-party transactions, deductible net interest expense is capped at 30% of EBITDA, with excess disallowed interest carried forward FIFO for up to 5 years.',
    effectiveFrom: '2020-12-20',
    effectiveTo: null,
    supersededById: null,
    amendedFrom: '2025-03-27',
    amendedById: null,
    amendedNoteVi:
      'Sửa đổi một số điểm về bên liên kết theo Nghị định 20/2025/NĐ-CP từ 27/03/2025.',
    amendedNoteEn:
      'Related-party definitions partially amended by Decree 20/2025/ND-CP from 2025-03-27.',
    officialSourceLabel: 'Chính phủ - Nghị định số 132/2020/NĐ-CP',
  },
  'vn/tt/103-2014-btc/art-1': {
    id: 'vn/tt/103-2014-btc/art-1',
    shortCode: 'TT 103/2014/TT-BTC Điều 1',
    titleVi: 'Đối tượng áp dụng thuế nhà thầu nước ngoài (GTGT và TNDN)',
    titleEn: 'Foreign Contractor Tax scope and withholding (Circular 103/2014 Art. 1)',
    summaryVi:
      'Tổ chức, cá nhân nước ngoài kinh doanh hoặc có thu nhập phát sinh tại Việt Nam thuộc diện kê khai, khấu trừ và nộp thuế nhà thầu (GTGT, TNDN) theo tờ khai 01/NTNN.',
    summaryEn:
      'Foreign organizations and individuals earning Vietnam-sourced income are subject to Foreign Contractor Tax (VAT and CIT) withholding and Form 01/NTNN filing.',
    effectiveFrom: '2014-10-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 103/2014/TT-BTC',
  },
  'vn/tt/48-2019-btc/art-4': {
    id: 'vn/tt/48-2019-btc/art-4',
    shortCode: 'TT 48/2019/TT-BTC Điều 4',
    titleVi: 'Kiểm soát hàng tồn kho và trích lập dự phòng giảm giá hàng tồn kho',
    titleEn: 'Inventory control and devaluation provisions (Circular 48/2019 Art. 4)',
    summaryVi:
      'Hàng tồn kho phải có chứng từ hợp pháp, kiểm kê khớp sổ kho và sổ cái (TK 156/632), không âm kho và xử lý rõ chênh lệch thiếu chờ xử lý (TK 1381) trước khi trích lập dự phòng.',
    summaryEn:
      'Inventory requires valid source records, reconciled stock sub-ledger and GL (156/632), zero negative stock balances, and resolved waiting shortages (1381) before provisions.',
    effectiveFrom: '2019-10-10',
    effectiveTo: null,
    supersededById: null,
    amendedFrom: '2022-05-25',
    amendedById: null,
    amendedNoteVi:
      'Bổ sung một số nội dung về dự phòng theo Thông tư 24/2022/TT-BTC từ 25/05/2022.',
    amendedNoteEn:
      'Partially amended by Circular 24/2022/TT-BTC effective 2022-05-25.',
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 48/2019/TT-BTC',
  },
  'vn/nd/126-2020-cp/art-8': {
    id: 'vn/nd/126-2020-cp/art-8',
    shortCode: 'NĐ 126/2020/NĐ-CP Điều 8',
    titleVi: 'Tạm nộp thuế TNDN 4 quý tối thiểu 80% và nghĩa vụ kê khai thuế',
    titleEn: '80% provisional CIT rule and tax filing obligations (Decree 126/2020 Art. 8)',
    summaryVi:
      'Tổng số thuế TNDN đã tạm nộp của 4 quý không được thấp hơn 80% số thuế TNDN phải nộp theo quyết toán năm (chậm nhất ngày 30/01 năm sau); nộp thiếu bị tính tiền chậm nộp 0,03%/ngày.',
    summaryEn:
      'Cumulative 4-quarter provisional CIT paid by Jan 30 of the following year must be at least 80% of annual CIT payable; shortfalls accrue 0.03%/day late-payment interest.',
    effectiveFrom: '2020-12-05',
    effectiveTo: null,
    supersededById: null,
    amendedFrom: '2022-10-30',
    amendedById: null,
    preAmendmentTitleVi: 'Tạm nộp thuế TNDN 3 quý đầu năm tối thiểu 75% và nghĩa vụ kê khai thuế',
    preAmendmentTitleEn: '75% 3-quarter provisional CIT rule and tax filing obligations (Decree 126/2020 Art. 8)',
    preAmendmentSummaryVi:
      'Quy định ban đầu trước 30/10/2022: tổng số thuế TNDN tạm nộp của 03 quý đầu năm không được thấp hơn 75% số thuế TNDN phải nộp theo quyết toán năm (chậm nhất ngày 30/10).',
    preAmendmentSummaryEn:
      'Original rule prior to 2022-10-30: cumulative 3-quarter provisional CIT paid by Oct 30 must be at least 75% of annual CIT payable.',
    preAmendmentOfficialSourceLabel: 'Chính phủ - Nghị định số 126/2020/NĐ-CP',
    amendedNoteVi:
      'Sửa đổi ngưỡng tạm nộp 4 quý tối thiểu 80% bởi Nghị định 91/2022/NĐ-CP từ 30/10/2022.',
    amendedNoteEn:
      'Amended to 4-quarter 80% provisional CIT threshold by Decree 91/2022/ND-CP from 2022-10-30.',
    officialSourceLabel: 'Chính phủ - Nghị định số 126/2020/NĐ-CP (sửa đổi bởi NĐ 91/2022/NĐ-CP)',
  },
  'vn/nd/125-2020-cp/art-16': {
    id: 'vn/nd/125-2020-cp/art-16',
    shortCode: 'NĐ 125/2020/NĐ-CP Điều 16',
    titleVi: 'Xử phạt hành vi khai sai dẫn đến thiếu thuế hoặc sử dụng hóa đơn không hợp pháp',
    titleEn: 'Penalties for tax under-declaration and illegal invoice use (Decree 125/2020 Art. 16)',
    summaryVi:
      'Hành vi khai sai số thuế hoặc sử dụng hóa đơn của doanh nghiệp bỏ địa chỉ kinh doanh/ngừng hoạt động dẫn đến thiếu thuế phải nộp hoặc tăng thuế được khấu trừ chịu phạt 20% và truy thu thuế cùng tiền chậm nộp.',
    summaryEn:
      'Under-declaring tax or claiming deductions on invoices from absconded/inactive sellers triggers a 20% penalty plus back-tax recovery and late-payment interest.',
    effectiveFrom: '2020-12-05',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Chính phủ - Nghị định số 125/2020/NĐ-CP',
  },
  'vn/luat/qlt-38-2019-qh14/art-17': {
    id: 'vn/luat/qlt-38-2019-qh14/art-17',
    shortCode: 'Luật QLT 38/2019/QH14 Điều 17',
    titleVi: 'Trách nhiệm người nộp thuế về hạch toán, đối chiếu sổ sách và khai bổ sung',
    titleEn: 'Taxpayer obligations on accurate bookkeeping and supplementary returns (Law 38/2019 Art. 17)',
    summaryVi:
      'Người nộp thuế phải ghi chép chính xác, trung thực, đầy đủ các nghiệp vụ phát sinh nghĩa vụ thuế, đối chiếu tờ khai với sổ cái và lập hồ sơ khai bổ sung khi phát hiện sai sót.',
    summaryEn:
      'Taxpayers must maintain complete, truthful accounting books reconciled to filed tax returns and submit supplementary returns when discrepancies arise.',
    effectiveFrom: '2020-07-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Quốc hội nước CHXHCN Việt Nam - Luật Quản lý thuế số 38/2019/QH14',
  },
  'vn/tt/133-2016-btc/art-12': {
    id: 'vn/tt/133-2016-btc/art-12',
    shortCode: 'TT 133/2016/TT-BTC Điều 12',
    titleVi: 'Nguyên tắc kế toán tiền, ngân hàng, công nợ và tiền lương (doanh nghiệp nhỏ và vừa)',
    titleEn: 'SME accounting principles for cash, bank, AR/AP, and payroll (Circular 133/2016)',
    summaryVi:
      'Quỹ tiền mặt (TK 111) không được âm; tiền gửi ngân hàng (TK 112) phải khớp sao kê; công nợ (TK 131/331), tạm ứng (TK 141) và tiền lương/bảo hiểm (TK 334/338) phải theo dõi chi tiết theo đối tượng.',
    summaryEn:
      'Cash on hand (111) cannot go negative; bank ledgers (112) must tie to bank statements; AR/AP (131/331), advances (141), and payroll/insurance (334/338) require counterparty detail.',
    effectiveFrom: '2017-01-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 133/2016/TT-BTC',
  },
  'vn/tt/99-2025-btc/art-1': {
    id: 'vn/tt/99-2025-btc/art-1',
    shortCode: 'TT 99/2025/TT-BTC Điều 1',
    titleVi: 'Chế độ kế toán doanh nghiệp thay thế Thông tư 200/2014/TT-BTC',
    titleEn: 'Enterprise accounting regime replacing Circular 200 (Circular 99/2025/TT-BTC)',
    summaryVi:
      'Áp dụng từ năm tài chính 01/01/2026 thay thế Thông tư 200/2014/TT-BTC đối với hệ thống tài khoản, chứng từ, sổ kế toán và báo cáo tài chính doanh nghiệp.',
    summaryEn:
      'Effective from fiscal year 2026-01-01, replacing Circular 200/2014/TT-BTC for enterprise chart of accounts, vouchers, ledgers, and financial statements.',
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Bộ Tài chính - Thông tư số 99/2025/TT-BTC',
  },
  'vn/nd/441-2026-nd-cp/art-1': {
    id: 'vn/nd/441-2026-nd-cp/art-1',
    shortCode: 'NĐ 441/2026/NĐ-CP',
    titleVi: 'Ngoại lệ thanh toán không dùng tiền mặt khi tính chi phí được trừ thuế TNDN (từ kỳ thuế 2026)',
    titleEn: 'CIT deductible-expense non-cash payment exceptions (Decree 441/2026/ND-CP, tax year 2026+)',
    summaryVi:
      'Ban hành và có hiệu lực ngày 14/12/2026, áp dụng từ kỳ tính thuế TNDN năm 2026: cần kế toán xác minh riêng các ngoại lệ chi bằng tiền mặt khi tính chi phí được trừ thuế TNDN (gồm thu mua nông sản trực tiếp từ người sản xuất hoặc lập bảng kê 01/TNDN của cá nhân, hộ kinh doanh có tổng từ 5 triệu đồng trở lên cùng người bán trong ngày, và chi lương, thưởng tiền mặt tại địa bàn kinh tế - xã hội khó khăn hoặc đặc biệt khó khăn). Tách biệt với điều kiện khấu trừ thuế GTGT đầu vào theo NĐ 181/2025/NĐ-CP.',
    summaryEn:
      'Issued and effective 2026-12-14, applicable from the 2026 CIT tax period: accountants must separately verify CIT cash-payment exception candidates (direct purchases of agricultural products from producers or 01/TNDN list-based purchases from individuals/household businesses totaling 5,000,000 VND or more from the same seller on the same day, and cash salary/bonus payments where workplace or current residence may fall in an eligible difficult or specially difficult socio-economic area). Distinct from input VAT deduction rules under Decree 181/2025/ND-CP.',
    effectiveFrom: '2026-12-14',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Chính phủ - Nghị định số 441/2026/NĐ-CP (áp dụng từ kỳ thuế 2026)',
  },
  'vn/nq/198-2025-qh15/art-10': {
    id: 'vn/nq/198-2025-qh15/art-10',
    shortCode: 'NQ 198/2025/QH15 Điều 10',
    titleVi: 'Miễn thuế TNDN 03 năm cho doanh nghiệp nhỏ và vừa thành lập mới',
    titleEn: 'Three-year CIT exemption for newly registered SMEs (Resolution 198/2025/QH15 Art. 10)',
    summaryVi:
      'Doanh nghiệp nhỏ và vừa được miễn thuế TNDN trong 03 năm kể từ ngày được cấp Giấy chứng nhận đăng ký doanh nghiệp lần đầu theo Nghị quyết 198/2025/QH15 (cần xác nhận đủ điều kiện, không thuộc diện tái cơ cấu/bên liên kết và kế toán #61 xác nhận).',
    summaryEn:
      'Eligible newly registered SMEs are exempt from CIT for 3 years from initial Enterprise Registration Certificate issuance under Resolution 198/2025/QH15 Art. 10(4) (requires explicit opt-in, no disqualifying restructuring/related-party status, and accountant #61 confirmation).',
    effectiveFrom: '2025-05-17',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Quốc hội nước CHXHCN Việt Nam - Nghị quyết số 198/2025/QH15 (commentary, chờ kế toán #61 xác nhận)',
  },
  'vn/nd/70-2025-nd-cp/art-1': {
    id: 'vn/nd/70-2025-nd-cp/art-1',
    shortCode: 'NĐ 70/2025/NĐ-CP',
    titleVi: 'Sửa đổi quy định hóa đơn điện tử (bỏ hủy đơn phương, biên bản thỏa thuận B2B, máy tính tiền)',
    titleEn: 'E-invoice amendments (cancellation repeal, B2B minutes, cash-register scope; Decree 70/2025)',
    summaryVi:
      'Có hiệu lực từ 01/06/2025: bãi bỏ việc tự ý hủy hóa đơn điện tử đã lập sai (chuyển sang thay thế/điều chỉnh), yêu cầu biên bản thỏa thuận khi thay thế/điều chỉnh hóa đơn B2B, và mở rộng diện hóa đơn khởi tạo từ máy tính tiền đối với bán lẻ, ăn uống, lưu trú, vận tải hành khách.',
    summaryEn:
      'Effective 2025-06-01: repeals unilateral cancellation of issued e-invoices (use replacement or adjustment), requires signed B2B written agreement minutes before replacement/adjustment, and mandates cash-register e-invoices for qualifying retail, F&B, hospitality, and passenger transport sellers.',
    effectiveFrom: '2025-06-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Chính phủ - Nghị định số 70/2025/NĐ-CP (commentary, chờ kế toán #61 xác nhận)',
  },
  'vn/nd/117-2025-nd-cp/art-1': {
    id: 'vn/nd/117-2025-nd-cp/art-1',
    shortCode: 'NĐ 117/2025/NĐ-CP',
    titleVi: 'Khấu trừ, nộp thay thuế trên sàn thương mại điện tử (01/07/2025 đến 30/06/2026)',
    titleEn: 'E-commerce platform tax withholding (Decree 117/2025/ND-CP, 2025-07-01 to 2026-06-30)',
    summaryVi:
      'Áp dụng từ 01/07/2025 đến hết 30/06/2026: sàn thương mại điện tử có chức năng thanh toán khấu trừ, nộp thay thuế đối với hộ/cá nhân kinh doanh. Với người bán là doanh nghiệp bị sàn khấu trừ nhầm hoặc tạm giữ thuế, cần đối chiếu tách riêng để tránh chênh lệch ngân hàng giả và tránh nộp trùng thuế.',
    summaryEn:
      'Effective 2025-07-01 through 2026-06-30: payment-enabled marketplaces withhold and remit VAT/PIT on qualifying seller transactions. For corporate (non-HKD) sellers, platform-withheld amounts must be reconciled separately to avoid false bank shortfalls and double-taxation risk.',
    effectiveFrom: '2025-07-01',
    effectiveTo: '2026-06-30',
    supersededById: 'vn/nd/252-2026-nd-cp/art-43',
    amendedNoteVi:
      'Hết hiệu lực từ 01/07/2026, được thay thế bởi quy định quản lý thuế TMĐT tại Nghị định 252/2026/NĐ-CP Điều 43-46.',
    amendedNoteEn:
      'Superseded from 2026-07-01 by Decree 252/2026/ND-CP Arts. 43-46.',
    officialSourceLabel: 'Chính phủ - Nghị định số 117/2025/NĐ-CP (commentary, chờ kế toán #61 xác nhận)',
  },
  'vn/nd/252-2026-nd-cp/art-43': {
    id: 'vn/nd/252-2026-nd-cp/art-43',
    shortCode: 'NĐ 252/2026/NĐ-CP Điều 43-46',
    titleVi: 'Khấu trừ, nộp thay thuế sàn thương mại điện tử (từ 01/07/2026)',
    titleEn: 'E-commerce platform withholding rules (Decree 252/2026/ND-CP Arts. 43-46)',
    summaryVi:
      'Thay thế Nghị định 117/2025/NĐ-CP từ 01/07/2026 đối với nghĩa vụ khấu trừ, nộp thay thuế GTGT/TNCN của nền tảng thương mại điện tử và đối chiếu hoàn/bù trừ thuế.',
    summaryEn:
      'Replaces Decree 117/2025/ND-CP from 2026-07-01 governing e-commerce platform VAT/PIT withholding, remittance, and reconciliation.',
    effectiveFrom: '2026-07-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Chính phủ - Nghị định số 252/2026/NĐ-CP (commentary, chờ kế toán #61 xác nhận)',
    predecessorId: 'vn/nd/117-2025-nd-cp/art-1',
  },
  'vn/nd/253-2026-nd-cp/art-50': {
    id: 'vn/nd/253-2026-nd-cp/art-50',
    shortCode: 'NĐ 253/2026/NĐ-CP Điều 50(2)',
    titleVi: 'Khấu trừ thuế TNCN 10% cộng tác viên/hợp đồng ngắn hạn từ 5 triệu đồng',
    titleEn: 'Contractor / short-term contract 10% PIT withholding from 5M VND (Decree 253/2026 Art. 50(2))',
    summaryVi:
      'Áp dụng từ kỳ thuế 2026: khấu trừ 10% thuế TNCN đối với mỗi lần chi trả từ 5.000.000 đồng trở lên cho cá nhân cư trú không ký hợp đồng lao động hoặc hợp đồng dưới 3 tháng (trước đó là 2.000.000 đồng theo Thông tư 111/2013/TT-BTC Điều 25). Đang chờ kế toán #2535 xác nhận.',
    summaryEn:
      'From tax year 2026: 10% PIT withholding applies to single payments of 5,000,000 VND or more to residents with no labor contract or a contract under 3 months (previously 2,000,000 VND under Circular 111/2013/TT-BTC Art. 25). Pending accountant #2535 sign-off.',
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    supersededById: null,
    amendedNoteVi: null,
    amendedNoteEn: null,
    officialSourceLabel: 'Chính phủ - Nghị định số 253/2026/NĐ-CP (commentary, chờ kế toán #2535 xác nhận)',
  },
};

export function isLegalCitationId(value: string): value is LegalCitationId {
  return Object.prototype.hasOwnProperty.call(LEGAL_CITATION_REGISTRY, value);
}

export function getLegalCitation(id: LegalCitationId): LegalCitation {
  return LEGAL_CITATION_REGISTRY[id];
}

function isInEffectOn(citation: LegalCitation, asOfDate: string): boolean {
  if (asOfDate < citation.effectiveFrom) return false;
  if (citation.effectiveTo !== null && asOfDate > citation.effectiveTo) return false;
  return true;
}

function resolveSuccessorActive(start: LegalCitation, asOfDate: string): LegalCitation | null {
  const visited = new Set<LegalCitationId>([start.id]);
  let currentId: LegalCitationId | null = start.supersededById;
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const candidate = LEGAL_CITATION_REGISTRY[currentId];
    if (isInEffectOn(candidate, asOfDate)) return candidate;
    currentId = candidate.supersededById;
  }
  return null;
}

function applyPreAmendmentView(citation: LegalCitation, asOfDate: string): LegalCitation {
  if (
    citation.amendedFrom !== undefined &&
    citation.amendedFrom !== null &&
    asOfDate < citation.amendedFrom
  ) {
    return {
      ...citation,
      ...(citation.preAmendmentTitleVi ? { titleVi: citation.preAmendmentTitleVi } : {}),
      ...(citation.preAmendmentTitleEn ? { titleEn: citation.preAmendmentTitleEn } : {}),
      ...(citation.preAmendmentSummaryVi ? { summaryVi: citation.preAmendmentSummaryVi } : {}),
      ...(citation.preAmendmentSummaryEn ? { summaryEn: citation.preAmendmentSummaryEn } : {}),
      ...(citation.preAmendmentOfficialSourceLabel
        ? { officialSourceLabel: citation.preAmendmentOfficialSourceLabel }
        : {}),
      amendedNoteVi: null,
      amendedNoteEn: null,
    };
  }
  return citation;
}

function resolvePredecessorActive(start: LegalCitation, asOfDate: string): LegalCitation | null {
  const visited = new Set<LegalCitationId>([start.id]);
  let currentId: LegalCitationId | null = start.predecessorId ?? null;
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const candidate = LEGAL_CITATION_REGISTRY[currentId];
    if (isInEffectOn(candidate, asOfDate)) return applyPreAmendmentView(candidate, asOfDate);
    currentId = candidate.predecessorId ?? null;
  }
  return null;
}

/**
 * Resolves a canonical Vietnamese tax-law citation as of any YYYY-MM-DD date.
 * Automatically maps pre-2025-07-01 Circular 219/2013/TT-BTC Art. 15 <-> post-2025-07-01
 * Law 48/2024/QH15 Art. 14 & Decree 181/2025/ND-CP Art. 26 via activeCitation.
 */
export function resolveLegalCitation(id: string, asOfDate: string): ResolvedLegalCitation | null {
  assertIsoDate(asOfDate);
  if (!isLegalCitationId(id)) return null;
  const citation = LEGAL_CITATION_REGISTRY[id];

  if (asOfDate < citation.effectiveFrom) {
    return {
      citation,
      status: 'not_yet_effective',
      activeCitation: resolvePredecessorActive(citation, asOfDate),
    };
  }

  if (citation.effectiveTo !== null && asOfDate > citation.effectiveTo) {
    return {
      citation,
      status: 'superseded',
      activeCitation: resolveSuccessorActive(citation, asOfDate),
    };
  }

  if (citation.amendedFrom !== undefined && citation.amendedFrom !== null && asOfDate >= citation.amendedFrom) {
    const amending =
      citation.amendedById !== undefined && citation.amendedById !== null
        ? LEGAL_CITATION_REGISTRY[citation.amendedById]
        : null;
    const activeCitation = amending !== null && isInEffectOn(amending, asOfDate) ? amending : citation;
    return {
      citation,
      status: 'amended',
      activeCitation,
    };
  }

  const effectiveCitation = applyPreAmendmentView(citation, asOfDate);

  return {
    citation: effectiveCitation,
    status: 'effective',
    activeCitation: effectiveCitation,
  };
}

/**
 * Lists canonical Vietnamese tax-law citations. When asOfDate is provided, returns only citations
 * that are effective or amended on that date; otherwise returns the full registry.
 */
export function listLegalCitations(asOfDate?: string): LegalCitation[] {
  if (asOfDate === undefined) {
    return LEGAL_CITATION_IDS.map((id) => LEGAL_CITATION_REGISTRY[id]);
  }
  assertIsoDate(asOfDate);
  const active: LegalCitation[] = [];
  for (const id of LEGAL_CITATION_IDS) {
    const resolved = resolveLegalCitation(id, asOfDate);
    if (resolved && (resolved.status === 'effective' || resolved.status === 'amended')) {
      active.push(resolved.citation);
    }
  }
  return active;
}

/**
 * Resolves every registered citation against a specific asOfDate for inspection or testing.
 */
export function listResolvedLegalCitations(asOfDate: string): ResolvedLegalCitation[] {
  assertIsoDate(asOfDate);
  return LEGAL_CITATION_IDS.map((id) => resolveLegalCitation(id, asOfDate) as ResolvedLegalCitation);
}

/**
 * Returns the active statutory non-cash payment citation ID for a given YYYY-MM-DD date:
 * - >= 2025-07-01: vn/nd/181-2025-nd-cp/art-26 (5M VND threshold under Law 48/2024 & ND 181/2025)
 * - <  2025-07-01: vn/tt/219-2013-btc/art-15 (20M VND threshold under Circular 219/2013)
 */
export function resolveNonCashPaymentLegalRefId(asOfDate: string): LegalCitationId {
  assertIsoDate(asOfDate);
  return asOfDate >= '2025-07-01' ? 'vn/nd/181-2025-nd-cp/art-26' : 'vn/tt/219-2013-btc/art-15';
}

/**
 * Returns the active CIT deductibility citation ID for a given YYYY-MM-DD date:
 * - >= 2015-08-06: vn/tt/96-2015-btc/art-4
 * - <  2015-08-06: vn/tt/78-2014-btc/art-6
 */
export function resolveCitDeductibilityLegalRefId(asOfDate: string): LegalCitationId {
  assertIsoDate(asOfDate);
  return asOfDate >= '2015-08-06' ? 'vn/tt/96-2015-btc/art-4' : 'vn/tt/78-2014-btc/art-6';
}
