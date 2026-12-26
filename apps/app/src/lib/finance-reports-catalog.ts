// SPDX-License-Identifier: AGPL-3.0-only
// Unified SME Accounting Reports Hub catalog, linear O(n) Vietnamese diacritic-insensitive search,
// and org-scoped localStorage pinned-favorites helpers (Wave 69c, Refs #8104).
import type { ExportTemplateVoucherKind } from '@ludy/kernel-contract';
import type { LedgerTab } from './ledger.ts';

export const FINANCE_REPORT_CATEGORIES = [
  'tax_invoices',
  'receivables_cash',
  'ledger_statements',
  'stock_assets',
] as const;

export type FinanceReportCategory = (typeof FINANCE_REPORT_CATEGORIES)[number];

export type FinanceReportRoute =
  | '/$slug/accounting'
  | '/$slug/documents'
  | '/$slug/sales-invoices'
  | '/$slug/vat'
  | '/$slug/portal-invoices'
  | '/$slug/customers'
  | '/$slug/vendors'
  | '/$slug/payment-reminders'
  | '/$slug/bank'
  | '/$slug/ledger'
  | '/$slug/journal'
  | '/$slug/accounting/month-end'
  | '/$slug/accounting/form-01-tndn'
  | '/$slug/accounting/fct'
  | '/$slug/accounting/tax-calendar'
  | '/$slug/stock'
  | '/$slug/fixed-assets';

export interface FinanceReportItem {
  id: string;
  code: string;
  category: FinanceReportCategory;
  titleVi: string;
  titleEn: string;
  descriptionVi: string;
  descriptionEn: string;
  to: FinanceReportRoute;
  ledgerReport?: LedgerTab | undefined;
  accountingTab?: 'overview' | 'workingCapital' | 'books' | undefined;
  stockTab?: 'inventory' | 'health' | 'movements' | 'warehouses' | 'settings' | undefined;
  exportVoucherKind: ExportTemplateVoucherKind;
  keywords: readonly string[];
}

export const FINANCE_REPORTS_CATALOG: readonly FinanceReportItem[] = [
  // Thuế & Hóa đơn (tax_invoices)
  {
    id: 'purchase_invoices',
    code: 'BK-MV',
    category: 'tax_invoices',
    titleVi: 'Bảng kê hóa đơn mua vào',
    titleEn: 'Purchase invoice register',
    descriptionVi: 'Tổng hợp hóa đơn đầu vào, thuế GTGT được khấu trừ và chứng từ mua hàng.',
    descriptionEn: 'Input VAT invoices, deductible tax amounts, and purchase documents.',
    to: '/$slug/documents',
    exportVoucherKind: 'purchase',
    keywords: ['mua vao', 'hoa don dau vao', 'bang ke mua vao', 'chung tu', 'purchase', 'input vat'],
  },
  {
    id: 'sales_invoices',
    code: 'BK-BR',
    category: 'tax_invoices',
    titleVi: 'Bảng kê hóa đơn bán ra',
    titleEn: 'Sales invoice register',
    descriptionVi: 'Danh sách hóa đơn điện tử bán ra, doanh thu chưa thuế và thuế GTGT đầu ra.',
    descriptionEn: 'Issued e-invoices, net sales revenue, and output VAT.',
    to: '/$slug/sales-invoices',
    exportVoucherKind: 'sale',
    keywords: ['ban ra', 'hoa don ban ra', 'bang ke ban ra', 'doanh thu', 'sales', 'output vat'],
  },
  {
    id: 'vat_return',
    code: '01/GTGT',
    category: 'tax_invoices',
    titleVi: 'Tờ khai thuế GTGT 01/GTGT & đối chiếu sổ cái',
    titleEn: 'VAT return 01/GTGT & ledger check',
    descriptionVi: 'Tính thuế GTGT theo tháng/quý, đối chiếu TK 133/3331 và xuất XML HTKK.',
    descriptionEn: 'Monthly or quarterly VAT return, 133/3331 reconciliation, and HTKK XML export.',
    to: '/$slug/vat',
    exportVoucherKind: 'purchase',
    keywords: ['vat', 'gtgt', '01/gtgt', 'to khai thue', 'khau tru', 'htkk', '133', '3331'],
  },
  {
    id: 'portal_invoices',
    code: 'CQT',
    category: 'tax_invoices',
    titleVi: 'Bảng kê Cổng CQT',
    titleEn: 'Tax portal invoice reconciliation',
    descriptionVi: 'Đối chiếu hóa đơn mua vào và bán ra với dữ liệu Tổng cục Thuế để phát hiện thiếu sót.',
    descriptionEn: 'Match purchase and sales invoices against the General Department of Taxation portal.',
    to: '/$slug/portal-invoices',
    exportVoucherKind: 'purchase',
    keywords: ['cong cqt', 'cong thue', 'doi chieu hoa don', 'gdt', 'tax portal', 'vat'],
  },
  {
    id: 'form_01_tndn',
    code: '01/TNDN',
    category: 'tax_invoices',
    titleVi: '01/TNDN: Bảng kê thu mua hàng hóa, dịch vụ không có hóa đơn',
    titleEn: '01/TNDN: Schedule of purchases without invoice',
    descriptionVi: 'Bảng kê mẫu 01/TNDN theo Thông tư 78/96 liệt kê chứng từ mua vào không hóa đơn, thuế GTGT 0% và xuất CSV.',
    descriptionEn: 'Circular 78/96 Form 01/TNDN schedule for zero-VAT purchases without invoices with safe CSV export.',
    to: '/$slug/accounting/form-01-tndn',
    exportVoucherKind: 'purchase',
    keywords: ['01/tndn', 'tndn', 'bang ke thu mua', 'khong co hoa don', 'thong tu 78', 'thong tu 96', 'cit', 'no invoice'],
  },
  {
    id: 'fct_01_ntnn',
    code: '01/NTNN',
    category: 'tax_invoices',
    titleVi: '01/NTNN: Thuế nhà thầu nước ngoài (Thông tư 103)',
    titleEn: '01/NTNN: Foreign contractor tax (Circular 103)',
    descriptionVi: 'Tính thuế GTGT & TNDN nhà thầu nước ngoài (NET/GROSS), hạch toán TK 33382, xuất Excel và XML HTKK 01/NTNN.',
    descriptionEn: 'Circular 103 NET/GROSS FCT assessment, TK 33382 R3 journal posting, Form 01/NTNN Excel & HTKK XML export.',
    to: '/$slug/accounting/fct',
    exportVoucherKind: 'purchase',
    keywords: ['01/ntnn', 'ntnn', 'fct', 'thue nha thau', 'nha thau nuoc ngoai', 'thong tu 103', 'foreign contractor', '33382', 'saas', 'ads'],
  },
  {
    id: 'tax_calendar',
    code: 'TAX-CAL',
    category: 'tax_invoices',
    titleVi: 'Lịch nghĩa vụ thuế & sẵn sàng kê khai',
    titleEn: 'Unified tax compliance calendar & filing readiness',
    descriptionVi: 'Theo dõi hạn nộp GTGT, TNCN, TNDN, BCTC và thuế nhà thầu (01/NTNN), đối chiếu sổ cái, biên nhận nộp thuế và ưu tiên xử lý.',
    descriptionEn: 'Track VAT, PIT, CIT, financial statement and FCT (01/NTNN) deadlines, ledger tie-out, filing receipts, and priority actions.',
    to: '/$slug/accounting/tax-calendar',
    exportVoucherKind: 'purchase',
    keywords: ['lich thue', 'nghia vu thue', 'han nop thue', 'ke khai', 'bien nhan', 'tax calendar', 'compliance', 'deadline', 'fct', 'ntnn'],
  },

  // Công nợ & Tiền (receivables_cash)
  {
    id: 'ar_customers',
    code: 'CN-131',
    category: 'receivables_cash',
    titleVi: 'Tổng hợp & chi tiết công nợ phải thu',
    titleEn: 'Accounts receivable summary & detail',
    descriptionVi: 'Theo dõi dư nợ khách hàng TK 131, phát sinh bán hàng và thanh toán từng đối tác.',
    descriptionEn: 'Track customer balances on account 131, billings, and collections per party.',
    to: '/$slug/customers',
    exportVoucherKind: 'sale',
    keywords: ['cong no', 'phai thu', 'khach hang', '131', 'ar', 'receivable'],
  },
  {
    id: 'ap_vendors',
    code: 'CN-331',
    category: 'receivables_cash',
    titleVi: 'Tổng hợp & chi tiết công nợ phải trả',
    titleEn: 'Accounts payable summary & detail',
    descriptionVi: 'Theo dõi dư nợ nhà cung cấp TK 331, hóa đơn chưa thanh toán và lịch chi trả.',
    descriptionEn: 'Track vendor balances on account 331, unpaid bills, and payment schedules.',
    to: '/$slug/vendors',
    exportVoucherKind: 'purchase',
    keywords: ['cong no', 'phai tra', 'nha cung cap', '331', 'ap', 'payable', 'vendor'],
  },
  {
    id: 'payment_reminders',
    code: 'TN-131',
    category: 'receivables_cash',
    titleVi: 'Nhắc nợ & tuổi nợ quá hạn',
    titleEn: 'Overdue aging & payment reminders',
    descriptionVi: 'Phân tích tuổi nợ quá hạn theo khách hàng và gửi thư nhắc thanh toán kịp thời.',
    descriptionEn: 'Review overdue customer aging buckets and send payment reminders.',
    to: '/$slug/payment-reminders',
    exportVoucherKind: 'sale',
    keywords: ['cong no', 'tuoi no', 'qua han', 'nhac no', 'thu no', 'aging', 'overdue'],
  },
  {
    id: 'working_capital',
    code: 'VLD-DSO',
    category: 'receivables_cash',
    titleVi: 'Vốn lưu động (DSO/DPO), tuổi nợ & độ tập trung',
    titleEn: 'Working capital (DSO/DPO), AR/AP aging & concentration',
    descriptionVi:
      'Phân tích kỳ thu tiền DSO, kỳ trả tiền DPO, tuổi nợ 131/331, độ tập trung Top-3 và danh sách cảnh báo tín dụng.',
    descriptionEn:
      'Track DSO/DPO cash gap, live 131/331 aging buckets, Top-3 customer/supplier concentration, and credit-risk watchlist.',
    to: '/$slug/accounting',
    accountingTab: 'workingCapital',
    exportVoucherKind: 'sale',
    keywords: [
      'von luu dong',
      'working capital',
      'dso',
      'dpo',
      'tuoi no',
      'aging',
      'tap trung',
      'concentration',
      'canh bao tin dung',
      'watchlist',
      '131',
      '331',
      'cong no',
    ],
  },
  {
    id: 'cash_bank',
    code: 'SQ-111/112',
    category: 'receivables_cash',
    titleVi: 'Sổ quỹ tiền mặt & tiền gửi',
    titleEn: 'Cash book & bank statements',
    descriptionVi: 'Đối soát sao kê ngân hàng TK 112, sổ quỹ tiền mặt TK 111 và khớp chứng từ thu chi.',
    descriptionEn: 'Reconcile bank accounts 112, cash book 111, and matched receipt or payment vouchers.',
    to: '/$slug/bank',
    exportVoucherKind: 'cash',
    keywords: ['so quy', 'tien mat', 'tien gui', 'ngan hang', 'sao ke', '111', '112', 'cash', 'bank'],
  },

  // Sổ sách & BCTC (ledger_statements)
  {
    id: 'trial_balance',
    code: 'CDPS',
    category: 'ledger_statements',
    titleVi: 'Bảng cân đối tài khoản',
    titleEn: 'Trial balance',
    descriptionVi: 'Số dư đầu kỳ, phát sinh nợ/có trong kỳ và số dư cuối kỳ của toàn bộ hệ thống tài khoản.',
    descriptionEn: 'Opening balances, period debit/credit turnover, and closing balances by account.',
    to: '/$slug/ledger',
    ledgerReport: 'trialBalance',
    exportVoucherKind: 'purchase',
    keywords: ['can doi tai khoan', 'can doi phat sinh', 'cdps', 'trial balance', 'so sach'],
  },
  {
    id: 'general_ledger',
    code: 'SCTK',
    category: 'ledger_statements',
    titleVi: 'Sổ chi tiết các tài khoản',
    titleEn: 'General ledger by account',
    descriptionVi: 'Xem sổ cái và chi tiết phát sinh nợ/có, tài khoản đối ứng cho từng tài khoản kế toán.',
    descriptionEn: 'Inspect posted debit/credit lines and offset accounts for any account.',
    to: '/$slug/ledger',
    ledgerReport: 'generalLedger',
    exportVoucherKind: 'purchase',
    keywords: ['so chi tiet', 'so cai', 'tai khoan', 'general ledger', 'doi ung'],
  },
  {
    id: 'account_detail_book',
    code: 'S38-DN',
    category: 'ledger_statements',
    titleVi: 'Sổ chi tiết các tài khoản',
    titleEn: 'Detailed account subsidiary ledger (S38-DN)',
    descriptionVi: 'Tra cứu chi tiết từng nghiệp vụ phát sinh nợ/có và số dư lũy kế theo từng tài khoản chi tiết.',
    descriptionEn: 'Inspect line-by-line debit/credit postings and running balances per detailed account.',
    to: '/$slug/ledger',
    ledgerReport: 'generalLedger',
    exportVoucherKind: 'purchase',
    keywords: ['so chi tiet cac tai khoan', 's38-dn', 'chi tiet tai khoan', 'account detail', 'subsidiary ledger'],
  },
  {
    id: 'balance_sheet_b01',
    code: 'B01-DN',
    category: 'ledger_statements',
    titleVi: 'B01-DN / B01a-DNN Tình hình tài chính',
    titleEn: 'B01-DN / B01a-DNN Balance sheet',
    descriptionVi: 'Báo cáo tình hình tài chính (tài sản, nợ phải trả, vốn chủ sở hữu) theo Thông tư 133/200.',
    descriptionEn: 'Balance sheet covering assets, liabilities, and equity under Circular 133/200.',
    to: '/$slug/ledger',
    ledgerReport: 'statements',
    exportVoucherKind: 'purchase',
    keywords: ['b01', 'b01-dn', 'b01a-dnn', 'bctc', 'bang can doi ke toan', 'tinh hinh tai chinh', 'balance sheet'],
  },
  {
    id: 'income_cashflow_b02_b03',
    code: 'B02/B03',
    category: 'ledger_statements',
    titleVi: 'B02-DN & B03-DN Kết quả HĐKD & Lưu chuyển tiền tệ',
    titleEn: 'B02-DN & B03-DN Income & cash flow',
    descriptionVi: 'Báo cáo kết quả hoạt động kinh doanh và lưu chuyển tiền tệ so sánh kỳ trước.',
    descriptionEn: 'Profit and loss statement and cash flow statement with prior-period comparison.',
    to: '/$slug/ledger',
    ledgerReport: 'statements',
    exportVoucherKind: 'purchase',
    keywords: ['b02', 'b03', 'b02-dn', 'b03-dn', 'bctc', 'ket qua kinh doanh', 'luu chuyen tien te', 'pnl', 'cash flow'],
  },
  {
    id: 'general_journal',
    code: 'NKC',
    category: 'ledger_statements',
    titleVi: 'Nhật ký chung',
    titleEn: 'General journal',
    descriptionVi: 'Toàn bộ bút toán hạch toán theo trình tự thời gian, tìm kiếm theo kỳ và chứng từ gốc.',
    descriptionEn: 'Chronological list of posted journal entries filterable by period and voucher.',
    to: '/$slug/journal',
    exportVoucherKind: 'purchase',
    keywords: ['nhat ky chung', 'but toan', 'hach toan', 'journal', 'nkc'],
  },
  {
    id: 'month_end_close',
    code: 'CST',
    category: 'ledger_statements',
    titleVi: 'Kiểm soát rủi ro thuế & chốt sổ tháng',
    titleEn: 'Tax risk cross-audit & month-end close',
    descriptionVi: 'Kiểm tra rủi ro thuế, xem lãi lỗ kinh doanh và lưu biên nhận nộp hồ sơ khai thuế.',
    descriptionEn: 'Six-pair tax risk cross-audit, managerial P&L, and electronic filing receipts.',
    to: '/$slug/accounting/month-end',
    exportVoucherKind: 'purchase',
    keywords: ['chot thang', 'chot so', 'rui ro thue', 'kiem soat', 'month end', 'close', 'lai lo'],
  },

  // Kho & Tài sản (stock_assets)
  {
    id: 'stock_summary',
    code: 'TK-156',
    category: 'stock_assets',
    titleVi: 'Tổng hợp tồn kho & thẻ kho',
    titleEn: 'Inventory summary & stock cards',
    descriptionVi: 'Nhập xuất tồn theo mặt hàng, giá vốn bình quân và kiểm soát mã hàng chưa gán kho.',
    descriptionEn: 'Stock movements, closing quantities, average cost, and unassigned goods lines.',
    to: '/$slug/stock',
    exportVoucherKind: 'purchase',
    keywords: ['ton kho', 'the kho', 'nhap xuat ton', 'hang hoa', '156', 'stock', 'inventory'],
  },
  {
    id: 'inventory_health',
    code: 'TK-HTK',
    category: 'stock_assets',
    titleVi: 'Sức khỏe vốn tồn kho, tuổi kho & dự phòng 2294',
    titleEn: 'Inventory capital health, aging & TK 2294 provision',
    descriptionVi:
      'Phân tích tuổi kho 60/90/180+ ngày, cảnh báo âm kho, kỳ chưa chốt giá vốn TK 632, đối chiếu sổ cái TK 152-156 và dự thảo dự phòng TK 2294 theo TT 48/2019.',
    descriptionEn:
      'Track 60/90/180d+ slow & dead stock aging, negative stock & unclosed TK 632 COGS alerts, GL 152-156 tie-out, and Circular 48/2019 TK 2294 draft provision.',
    to: '/$slug/stock',
    stockTab: 'health',
    exportVoucherKind: 'purchase',
    keywords: [
      'suc khoe ton kho',
      'von ton kho',
      'tuoi kho',
      'hang cham luan chuyen',
      'ton chet',
      'du phong giam gia',
      '2294',
      '632',
      '152',
      '156',
      'dio',
      'tt48',
      'tk-htk',
      'inventory health',
      'slow moving',
      'dead stock',
      'provision',
    ],
  },
  {
    id: 'stock_item_detail',
    code: 'S10-DN',
    category: 'stock_assets',
    titleVi: 'Sổ chi tiết vật tư hàng hóa',
    titleEn: 'Inventory item detail ledger (S10-DN)',
    descriptionVi: 'Theo dõi chi tiết từng lần nhập, xuất, đơn giá và tồn kho cuối kỳ cho từng mã vật tư, hàng hóa.',
    descriptionEn: 'Track every receipt, issue, unit cost, and closing balance for each inventory SKU.',
    to: '/$slug/stock',
    exportVoucherKind: 'purchase',
    keywords: ['so chi tiet vat tu hang hoa', 's10-dn', 'vat tu', 'chi tiet kho', 'stock item detail', 'sku ledger'],
  },
  {
    id: 'fixed_assets_register',
    code: 'TSCD-211',
    category: 'stock_assets',
    titleVi: 'Sổ tài sản cố định & công cụ dụng cụ 211/213/242',
    titleEn: 'Fixed assets & prepaid tools 211/213/242',
    descriptionVi: 'Theo dõi nguyên giá, khấu hao TSCĐ và phân bổ chi phí trả trước CCDC hàng tháng.',
    descriptionEn: 'Track fixed asset depreciation and monthly prepaid tool amortization schedules.',
    to: '/$slug/fixed-assets',
    exportVoucherKind: 'purchase',
    keywords: ['tai san', 'tscd', 'ccdc', 'cong cu dung cu', 'khau hao', 'phan bo', '211', '213', '242', 'fixed assets'],
  },
];

export const VN_ONLY_FINANCE_REPORT_IDS: ReadonlySet<string> = new Set([
  'vat_return',
  'portal_invoices',
  'form_01_tndn',
  'fct_01_ntnn',
  'tax_calendar',
  'balance_sheet_b01',
  'income_cashflow_b02_b03',
  'month_end_close',
]);

export interface FinanceReportDisplayOverride {
  code: string;
  titleVi?: string | undefined;
  titleEn?: string | undefined;
  descriptionVi?: string | undefined;
  descriptionEn?: string | undefined;
  keywords?: readonly string[] | undefined;
}

// International (US GAAP, UK GAAP, IFRS for SMEs) display overrides for shared catalog items:
// replaces VN 3-digit account codes and Circular references with 4-digit international COA codes
// while keeping the Vietnam catalog 100% untouched.
export const INTL_FINANCE_REPORT_OVERRIDES: Readonly<Record<string, FinanceReportDisplayOverride>> = {
  purchase_invoices: {
    code: 'PUR-REG',
    descriptionVi: 'Tổng hợp hóa đơn mua hàng, thuế đầu vào và chứng từ nhà cung cấp.',
    descriptionEn: 'Purchase bills, input tax amounts, and vendor source documents.',
    keywords: ['purchase', 'bills', 'vendor', 'input tax'],
  },
  sales_invoices: {
    code: 'SLS-REG',
    descriptionVi: 'Danh sách hóa đơn bán ra, doanh thu thuần và thuế bán hàng.',
    descriptionEn: 'Issued sales invoices, net revenue, and sales tax.',
    keywords: ['sales', 'revenue', 'invoices', 'sales tax'],
  },
  ar_customers: {
    code: 'AR-1100',
    descriptionVi: 'Theo dõi dư nợ phải thu khách hàng (1100), hóa đơn bán ra và thu tiền theo đối tác.',
    descriptionEn: 'Track customer receivables on account 1100, billings, and collections per customer.',
    keywords: ['1100', 'ar', 'receivable', 'customer'],
  },
  ap_vendors: {
    code: 'AP-2000',
    descriptionVi: 'Theo dõi công nợ phải trả nhà cung cấp (2000), hóa đơn chờ thanh toán và lịch chi trả.',
    descriptionEn: 'Track vendor payables on account 2000, unpaid bills, and payment schedules.',
    keywords: ['2000', 'ap', 'payable', 'vendor'],
  },
  payment_reminders: {
    code: 'AR-DUE',
    keywords: ['1100', 'aging', 'overdue', 'reminders'],
  },
  working_capital: {
    code: 'WC-DSO',
    descriptionVi: 'Phân tích kỳ thu tiền DSO, kỳ trả tiền DPO, tuổi nợ 1100/2000, độ tập trung Top-3 và cảnh báo tín dụng.',
    descriptionEn: 'Track DSO/DPO cash gap, live 1100/2000 AR/AP aging buckets, Top-3 concentration, and credit-risk watchlist.',
    keywords: ['1100', '2000', 'working capital', 'dso', 'dpo'],
  },
  cash_bank: {
    code: '1000/1010',
    descriptionVi: 'Đối soát sao kê ngân hàng (1010), sổ quỹ tiền mặt (1000) và chứng từ thu chi.',
    descriptionEn: 'Reconcile bank accounts (1010), cash on hand (1000), and matched receipt or payment vouchers.',
    keywords: ['1000', '1010', 'cash', 'bank'],
  },
  trial_balance: {
    code: 'TB',
    keywords: ['trial balance', 'tb', 'coa'],
  },
  general_ledger: {
    code: 'GL',
    keywords: ['general ledger', 'gl'],
  },
  account_detail_book: {
    code: 'GL-DET',
    titleEn: 'Detailed account subsidiary ledger',
    keywords: ['subsidiary ledger', 'account detail', 'gl'],
  },
  general_journal: {
    code: 'GJ',
    keywords: ['general journal', 'gj', 'journal'],
  },
  stock_summary: {
    code: 'INV-1200',
    keywords: ['1200', 'inventory', 'stock'],
  },
  inventory_health: {
    code: 'INV-HLT',
    titleVi: 'Sức khỏe vốn tồn kho, tuổi kho & dự phòng giảm giá',
    titleEn: 'Inventory capital health, aging & write-down',
    descriptionVi: 'Phân tích tuổi kho 60/90/180+ ngày, cảnh báo âm kho, giá vốn (5000) chưa chốt và đối chiếu sổ cái tồn kho (1200).',
    descriptionEn: 'Track 60/90/180d+ slow & dead stock aging, negative stock & unclosed COGS (5000) alerts, and GL 1200 tie-out.',
    keywords: ['1200', '5000', 'inventory health', 'cogs', 'write-down'],
  },
  stock_item_detail: {
    code: 'INV-SKU',
    titleEn: 'Inventory item detail ledger',
    keywords: ['1200', 'sku', 'inventory detail'],
  },
  fixed_assets_register: {
    code: 'FA-1500',
    titleVi: 'Sổ tài sản cố định & chi phí trả trước (1500/1300)',
    titleEn: 'Fixed assets & prepaid schedules (1500/1300)',
    descriptionVi: 'Theo dõi nguyên giá, khấu hao tài sản cố định (1500) và phân bổ chi phí trả trước (1300) hằng tháng.',
    descriptionEn: 'Track fixed asset depreciation (1500) and monthly prepaid expense amortization schedules (1300).',
    keywords: ['1500', '1300', 'fixed assets', 'prepaid', 'depreciation'],
  },
};

export function resolveFinanceReportDisplay(
  report: FinanceReportItem,
  locale: string,
  isInternational: boolean,
): { code: string; title: string; description: string } {
  const isEn = locale === 'en';
  if (!isInternational) {
    return {
      code: report.code,
      title: isEn ? report.titleEn : report.titleVi,
      description: isEn ? report.descriptionEn : report.descriptionVi,
    };
  }
  const override = INTL_FINANCE_REPORT_OVERRIDES[report.id];
  return {
    code: override?.code ?? report.code,
    title: isEn ? (override?.titleEn ?? report.titleEn) : (override?.titleVi ?? report.titleVi),
    description: isEn
      ? (override?.descriptionEn ?? report.descriptionEn)
      : (override?.descriptionVi ?? report.descriptionVi),
  };
}

export const FREQUENT_FINANCE_REPORT_IDS = [
  'purchase_invoices',
  'sales_invoices',
  'vat_return',
  'ar_customers',
  'ap_vendors',
  'cash_bank',
  'trial_balance',
  'balance_sheet_b01',
  'stock_summary',
] as const;

const REPORT_BY_ID = new Map<string, FinanceReportItem>(
  FINANCE_REPORTS_CATALOG.map((item) => [item.id, item]),
);

// Linear O(n) Vietnamese diacritic-insensitive normalizer (zero regexes, CodeQL-safe).
export function normalizeVietnameseSearch(input: string): string {
  const decomposed = input.trim().toLowerCase().normalize('NFD');
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < decomposed.length; i += 1) {
    const code = decomposed.charCodeAt(i);
    if (code >= 0x0300 && code <= 0x036f) continue;
    const ch = decomposed[i] ?? '';
    if (ch === 'đ') {
      out += 'd';
      prevSpace = false;
    } else if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out;
}

const NORMALIZED_HAYSTACK = new Map<string, string>(
  FINANCE_REPORTS_CATALOG.map((item) => [
    item.id,
    normalizeVietnameseSearch(
      [item.code, item.titleVi, item.titleEn, item.descriptionVi, item.descriptionEn, ...item.keywords].join(' '),
    ),
  ]),
);

const NORMALIZED_INTL_HAYSTACK = new Map<string, string>(
  FINANCE_REPORTS_CATALOG.map((item) => {
    const override = INTL_FINANCE_REPORT_OVERRIDES[item.id];
    const parts = [
      override?.code ?? item.code,
      override?.titleVi ?? item.titleVi,
      override?.titleEn ?? item.titleEn,
      override?.descriptionVi ?? item.descriptionVi,
      override?.descriptionEn ?? item.descriptionEn,
      ...(override?.keywords ?? []),
      ...item.keywords,
    ];
    return [item.id, normalizeVietnameseSearch(parts.join(' '))];
  }),
);

export function filterFinanceReports(
  query: string,
  category: FinanceReportCategory | 'all' = 'all',
  pinnedIds: readonly string[] = [],
  options?: { readonly isGlobalPack?: boolean | undefined },
): FinanceReportItem[] {
  const isGlobal = options?.isGlobalPack === true;
  const normalizedQuery = normalizeVietnameseSearch(query);
  const tokens = normalizedQuery.length > 0 ? normalizedQuery.split(' ') : [];
  const pinnedSet = new Set(pinnedIds);
  const haystackMap = isGlobal ? NORMALIZED_INTL_HAYSTACK : NORMALIZED_HAYSTACK;

  const matched = FINANCE_REPORTS_CATALOG.filter((item) => {
    if (isGlobal && VN_ONLY_FINANCE_REPORT_IDS.has(item.id)) return false;
    if (category !== 'all' && item.category !== category) return false;
    if (tokens.length === 0) return true;
    const haystack = haystackMap.get(item.id) ?? '';
    for (const token of tokens) {
      if (!haystack.includes(token)) return false;
    }
    return true;
  });

  if (pinnedSet.size === 0) return matched;

  const pinned: FinanceReportItem[] = [];
  const rest: FinanceReportItem[] = [];
  for (const item of matched) {
    if (pinnedSet.has(item.id)) pinned.push(item);
    else rest.push(item);
  }
  return [...pinned, ...rest];
}

export function getFrequentFinanceReports(
  options?: { readonly isGlobalPack?: boolean | undefined },
): FinanceReportItem[] {
  const isGlobal = options?.isGlobalPack === true;
  const out: FinanceReportItem[] = [];
  for (const id of FREQUENT_FINANCE_REPORT_IDS) {
    if (isGlobal && VN_ONLY_FINANCE_REPORT_IDS.has(id)) continue;
    const item = REPORT_BY_ID.get(id);
    if (item) out.push(item);
  }
  return out;
}

function pinnedStorageKey(slug: string): string {
  return `ludy.finance.reports.pinned.${slug}`;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadPinnedFinanceReports(slug: string, storage: Storage | null = defaultStorage()): string[] {
  if (!slug || !storage) return [];
  try {
    const raw = storage.getItem(pinnedStorageKey(slug));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const valid: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && REPORT_BY_ID.has(entry) && !seen.has(entry)) {
        seen.add(entry);
        valid.push(entry);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

export function togglePinnedFinanceReport(
  slug: string,
  reportId: string,
  storage: Storage | null = defaultStorage(),
): string[] {
  if (!slug || !REPORT_BY_ID.has(reportId)) return loadPinnedFinanceReports(slug, storage);
  const current = loadPinnedFinanceReports(slug, storage);
  const next = current.includes(reportId)
    ? current.filter((id) => id !== reportId)
    : [reportId, ...current];
  if (storage) {
    try {
      storage.setItem(pinnedStorageKey(slug), JSON.stringify(next));
    } catch {
      // Ignore storage quota or private-mode errors and return updated in-memory list.
    }
  }
  return next;
}
