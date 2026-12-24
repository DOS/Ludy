// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic domain builders for International Financial Statements (Refs #11394, #11253):
// - Balance Sheet / Statement of Financial Position (US GAAP, UK GAAP, IFRS for SMEs)
// - Income Statement / Profit and Loss Account / Statement of Comprehensive Income
// - Direct Cash Flow Statement
// All monetary arithmetic uses decimal.js via @ludy/l10n-vn; Vietnam TT133/TT99 builders remain untouched.
import {
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import {
  accountFor,
  internationalChartSeed,
  isInternationalRegime,
  type AccountRole,
} from './account-map.ts';
import type { CashFlowEntry } from './b03-cash-flow.ts';
import { canonical, minorUnits, parseDecimal } from './money.ts';
import type { ReportEntry, UnmappedBalance } from './tt133-reports.ts';

export interface BilingualLabel {
  readonly en: string;
  readonly vi: string;
}

export interface IntlStatementLabels {
  readonly balanceSheet: {
    readonly title: BilingualLabel;
    readonly currentAssets: BilingualLabel;
    readonly nonCurrentAssets: BilingualLabel;
    readonly totalAssets: BilingualLabel;
    readonly currentLiabilities: BilingualLabel;
    readonly nonCurrentLiabilities: BilingualLabel;
    readonly totalLiabilities: BilingualLabel;
    readonly equity: BilingualLabel;
    readonly totalEquity: BilingualLabel;
    readonly totalLiabilitiesAndEquity: BilingualLabel;
    readonly lines: {
      readonly cash_and_equivalents: BilingualLabel;
      readonly short_term_investments: BilingualLabel;
      readonly accounts_receivable: BilingualLabel;
      readonly allowance_doubtful_accounts: BilingualLabel;
      readonly other_receivables: BilingualLabel;
      readonly vat_input: BilingualLabel;
      readonly inventory: BilingualLabel;
      readonly inventory_provision: BilingualLabel;
      readonly prepaid_and_deposits: BilingualLabel;
      readonly other_current_assets: BilingualLabel;
      readonly fixed_assets: BilingualLabel;
      readonly accumulated_depreciation: BilingualLabel;
      readonly intangible_assets: BilingualLabel;
      readonly accumulated_amortization: BilingualLabel;
      readonly construction_in_progress: BilingualLabel;
      readonly other_non_current_assets: BilingualLabel;
      readonly accounts_payable: BilingualLabel;
      readonly accrued_expenses: BilingualLabel;
      readonly payroll_and_benefits_payable: BilingualLabel;
      readonly tax_payable: BilingualLabel;
      readonly unearned_revenue: BilingualLabel;
      readonly customer_deposits: BilingualLabel;
      readonly other_current_liabilities: BilingualLabel;
      readonly short_term_loans: BilingualLabel;
      readonly long_term_loans: BilingualLabel;
      readonly other_non_current_liabilities: BilingualLabel;
      readonly share_capital: BilingualLabel;
      readonly additional_paid_in_capital: BilingualLabel;
      readonly retained_earnings: BilingualLabel;
      readonly current_period_net_income: BilingualLabel;
      readonly reserves_and_drawings: BilingualLabel;
    };
  };
  readonly incomeStatement: {
    readonly title: BilingualLabel;
    readonly lines: {
      readonly revenue: BilingualLabel;
      readonly sales_deductions: BilingualLabel;
      readonly net_revenue: BilingualLabel;
      readonly cost_of_goods_sold: BilingualLabel;
      readonly gross_profit: BilingualLabel;
      readonly selling_expense: BilingualLabel;
      readonly admin_expense: BilingualLabel;
      readonly other_operating_expense: BilingualLabel;
      readonly total_operating_expenses: BilingualLabel;
      readonly operating_income: BilingualLabel;
      readonly finance_income: BilingualLabel;
      readonly fx_gain: BilingualLabel;
      readonly finance_expense: BilingualLabel;
      readonly fx_loss: BilingualLabel;
      readonly net_finance_and_fx: BilingualLabel;
      readonly other_income: BilingualLabel;
      readonly other_expense: BilingualLabel;
      readonly net_other_income: BilingualLabel;
      readonly profit_before_tax: BilingualLabel;
      readonly income_tax_expense: BilingualLabel;
      readonly net_income: BilingualLabel;
    };
  };
  readonly cashFlowDirect: {
    readonly title: BilingualLabel;
    readonly operating: BilingualLabel;
    readonly investing: BilingualLabel;
    readonly financing: BilingualLabel;
    readonly lines: {
      readonly op_receipts_customers: BilingualLabel;
      readonly op_payments_suppliers: BilingualLabel;
      readonly op_payments_employees: BilingualLabel;
      readonly op_interest_paid: BilingualLabel;
      readonly op_interest_dividends_received: BilingualLabel;
      readonly op_income_tax_paid: BilingualLabel;
      readonly op_other_receipts: BilingualLabel;
      readonly op_other_payments: BilingualLabel;
      readonly inv_purchase_ppe_intangibles: BilingualLabel;
      readonly inv_proceeds_ppe_intangibles: BilingualLabel;
      readonly inv_purchase_investments: BilingualLabel;
      readonly inv_proceeds_investments: BilingualLabel;
      readonly inv_interest_dividends_received: BilingualLabel;
      readonly fin_proceeds_equity: BilingualLabel;
      readonly fin_repayment_equity: BilingualLabel;
      readonly fin_proceeds_borrowings: BilingualLabel;
      readonly fin_repayment_borrowings: BilingualLabel;
      readonly fin_dividends_paid: BilingualLabel;
      readonly fx_effect_on_cash: BilingualLabel;
      readonly net_change_in_cash: BilingualLabel;
      readonly opening_cash: BilingualLabel;
      readonly closing_cash: BilingualLabel;
    };
  };
}

export const INTL_STATEMENT_LABELS: Readonly<Record<InternationalAccountingRegime, IntlStatementLabels>> = {
  us_gaap: {
    balanceSheet: {
      title: { en: 'Balance Sheet', vi: 'Bảng cân đối kế toán (US GAAP)' },
      currentAssets: { en: 'Current Assets', vi: 'Tài sản ngắn hạn' },
      nonCurrentAssets: { en: 'Non-Current Assets', vi: 'Tài sản dài hạn' },
      totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
      currentLiabilities: { en: 'Current Liabilities', vi: 'Nợ ngắn hạn' },
      nonCurrentLiabilities: { en: 'Non-Current Liabilities', vi: 'Nợ dài hạn' },
      totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
      equity: { en: "Stockholders' Equity", vi: 'Vốn chủ sở hữu' },
      totalEquity: { en: "Total Stockholders' Equity", vi: 'Tổng vốn chủ sở hữu' },
      totalLiabilitiesAndEquity: {
        en: "Total Liabilities and Stockholders' Equity",
        vi: 'Tổng nợ phải trả và vốn chủ sở hữu',
      },
      lines: {
        cash_and_equivalents: { en: 'Cash and Cash Equivalents', vi: 'Tiền và các khoản tương đương tiền' },
        short_term_investments: { en: 'Short-Term Investments', vi: 'Đầu tư tài chính ngắn hạn' },
        accounts_receivable: { en: 'Accounts Receivable', vi: 'Phải thu khách hàng' },
        allowance_doubtful_accounts: { en: 'Allowance for Credit Losses', vi: 'Dự phòng phải thu khó đòi' },
        other_receivables: { en: 'Other Receivables and Advances', vi: 'Phải thu khác và tạm ứng' },
        vat_input: { en: 'Input Sales Tax / VAT Receivable', vi: 'Thuế GTGT / bán hàng đầu vào được khấu trừ' },
        inventory: { en: 'Inventory', vi: 'Hàng tồn kho' },
        inventory_provision: { en: 'Inventory Valuation Allowance', vi: 'Dự phòng giảm giá hàng tồn kho' },
        prepaid_and_deposits: { en: 'Prepaid Expenses and Deposits', vi: 'Chi phí trả trước và ký quỹ' },
        other_current_assets: { en: 'Other Current Assets', vi: 'Tài sản ngắn hạn khác' },
        fixed_assets: { en: 'Property, Plant and Equipment', vi: 'Tài sản cố định hữu hình' },
        accumulated_depreciation: { en: 'Accumulated Depreciation', vi: 'Khấu hao lũy kế' },
        intangible_assets: { en: 'Intangible Assets', vi: 'Tài sản cố định vô hình' },
        accumulated_amortization: { en: 'Accumulated Amortization', vi: 'Hao mòn lũy kế tài sản vô hình' },
        construction_in_progress: { en: 'Construction in Progress', vi: 'Xây dựng cơ bản dở dang' },
        other_non_current_assets: { en: 'Other Non-Current Assets', vi: 'Tài sản dài hạn khác' },
        accounts_payable: { en: 'Accounts Payable', vi: 'Phải trả người bán' },
        accrued_expenses: { en: 'Accrued Expenses', vi: 'Chi phí phải trả' },
        payroll_and_benefits_payable: { en: 'Salaries, Payroll Taxes and Benefits Payable', vi: 'Phải trả người lao động và bảo hiểm' },
        tax_payable: { en: 'Taxes Payable', vi: 'Thuế và các khoản phải nộp' },
        unearned_revenue: { en: 'Deferred Revenue', vi: 'Doanh thu chưa thực hiện' },
        customer_deposits: { en: 'Customer Deposits Held', vi: 'Nhận ký quỹ, ký cược của khách hàng' },
        other_current_liabilities: { en: 'Other Current Liabilities', vi: 'Nợ ngắn hạn khác' },
        short_term_loans: { en: 'Short-Term Debt and Notes Payable', vi: 'Vay và nợ ngắn hạn' },
        long_term_loans: { en: 'Long-Term Debt', vi: 'Vay và nợ dài hạn' },
        other_non_current_liabilities: { en: 'Other Non-Current Liabilities', vi: 'Nợ dài hạn khác' },
        share_capital: { en: 'Common Stock', vi: 'Vốn cổ phần / Vốn góp chủ sở hữu' },
        additional_paid_in_capital: { en: 'Additional Paid-In Capital', vi: 'Thặng dư vốn cổ phần' },
        retained_earnings: { en: 'Retained Earnings', vi: 'Lợi nhuận giữ lại' },
        current_period_net_income: { en: 'Current Period Net Income', vi: 'Lợi nhuận sau thuế kỳ hiện tại' },
        reserves_and_drawings: { en: 'Reserves, OCI and Drawings', vi: 'Các quỹ dự trữ, OCI và rút vốn' },
      },
    },
    incomeStatement: {
      title: { en: 'Income Statement', vi: 'Báo cáo kết quả hoạt động kinh doanh (US GAAP)' },
      lines: {
        revenue: { en: 'Operating Revenue', vi: 'Doanh thu bán hàng và cung cấp dịch vụ' },
        sales_deductions: { en: 'Sales Returns and Allowances', vi: 'Các khoản giảm trừ doanh thu' },
        net_revenue: { en: 'Net Revenue', vi: 'Doanh thu thuần' },
        cost_of_goods_sold: { en: 'Cost of Goods Sold', vi: 'Giá vốn hàng bán' },
        gross_profit: { en: 'Gross Profit', vi: 'Lợi nhuận gộp' },
        selling_expense: { en: 'Selling and Marketing Expenses', vi: 'Chi phí bán hàng' },
        admin_expense: { en: 'General and Administrative Expenses', vi: 'Chi phí quản lý doanh nghiệp' },
        other_operating_expense: { en: 'Other Operating Expenses', vi: 'Chi phí hoạt động khác' },
        total_operating_expenses: { en: 'Total Operating Expenses', vi: 'Tổng chi phí hoạt động' },
        operating_income: { en: 'Operating Income', vi: 'Lợi nhuận từ hoạt động kinh doanh' },
        finance_income: { en: 'Interest and Finance Income', vi: 'Doanh thu tài chính' },
        fx_gain: { en: 'Foreign Exchange Gain', vi: 'Lãi chênh lệch tỷ giá' },
        finance_expense: { en: 'Interest and Finance Expense', vi: 'Chi phí tài chính' },
        fx_loss: { en: 'Foreign Exchange Loss', vi: 'Lỗ chênh lệch tỷ giá' },
        net_finance_and_fx: { en: 'Net Finance Income (Expense) and FX', vi: 'Thu nhập (Chi phí) tài chính và tỷ giá thuần' },
        other_income: { en: 'Other Income', vi: 'Thu nhập khác' },
        other_expense: { en: 'Other Non-Operating Expenses', vi: 'Chi phí khác' },
        net_other_income: { en: 'Net Other Income (Expense)', vi: 'Thu nhập (Chi phí) khác thuần' },
        profit_before_tax: { en: 'Income Before Income Taxes', vi: 'Lợi nhuận trước thuế' },
        income_tax_expense: { en: 'Income Tax Expense', vi: 'Chi phí thuế thu nhập doanh nghiệp' },
        net_income: { en: 'Net Income', vi: 'Lợi nhuận sau thuế' },
      },
    },
    cashFlowDirect: {
      title: { en: 'Statement of Cash Flows (Direct Method)', vi: 'Báo cáo lưu chuyển tiền tệ - Phương pháp trực tiếp (US GAAP)' },
      operating: { en: 'Cash Flows from Operating Activities', vi: 'Lưu chuyển tiền từ hoạt động kinh doanh' },
      investing: { en: 'Cash Flows from Investing Activities', vi: 'Lưu chuyển tiền từ hoạt động đầu tư' },
      financing: { en: 'Cash Flows from Financing Activities', vi: 'Lưu chuyển tiền từ hoạt động tài chính' },
      lines: {
        op_receipts_customers: { en: 'Cash Received from Customers', vi: 'Tiền thu từ khách hàng' },
        op_payments_suppliers: { en: 'Cash Paid to Suppliers and Operating Vendors', vi: 'Tiền chi trả nhà cung cấp và chi phí hoạt động' },
        op_payments_employees: { en: 'Cash Paid to Employees', vi: 'Tiền chi trả cho người lao động' },
        op_interest_paid: { en: 'Interest Paid', vi: 'Tiền lãi vay đã trả' },
        op_interest_dividends_received: { en: 'Interest and Dividends Received', vi: 'Tiền thu lãi và cổ tức' },
        op_income_tax_paid: { en: 'Income Taxes Paid', vi: 'Thuế thu nhập doanh nghiệp đã nộp' },
        op_other_receipts: { en: 'Other Operating Cash Receipts', vi: 'Tiền thu khác từ hoạt động kinh doanh' },
        op_other_payments: { en: 'Other Operating Cash Payments', vi: 'Tiền chi khác cho hoạt động kinh doanh' },
        inv_purchase_ppe_intangibles: { en: 'Purchases of Property, Plant, Equipment and Intangibles', vi: 'Chi mua sắm tài sản cố định và vô hình' },
        inv_proceeds_ppe_intangibles: { en: 'Proceeds from Sale of Property, Plant, Equipment and Intangibles', vi: 'Thu từ thanh lý tài sản cố định và vô hình' },
        inv_purchase_investments: { en: 'Purchases of Short-Term Investments', vi: 'Chi đầu tư tài chính' },
        inv_proceeds_investments: { en: 'Proceeds from Sale or Maturity of Investments', vi: 'Thu hồi đầu tư tài chính' },
        inv_interest_dividends_received: { en: 'Interest and Dividends Received', vi: 'Tiền thu lãi và cổ tức' },
        fin_proceeds_equity: { en: 'Proceeds from Issuance of Stock / Capital Contributions', vi: 'Tiền thu từ phát hành cổ phiếu, nhận vốn góp' },
        fin_repayment_equity: { en: 'Repurchase of Stock / Owner Drawings', vi: 'Tiền trả lại vốn góp, mua lại cổ phiếu, rút vốn' },
        fin_proceeds_borrowings: { en: 'Proceeds from Borrowings', vi: 'Tiền thu từ đi vay' },
        fin_repayment_borrowings: { en: 'Repayments of Borrowings', vi: 'Tiền trả nợ gốc vay' },
        fin_dividends_paid: { en: 'Dividends Paid', vi: 'Cổ tức, lợi nhuận đã trả chủ sở hữu' },
        fx_effect_on_cash: { en: 'Effect of Exchange Rate Changes on Cash', vi: 'Ảnh hưởng của thay đổi tỷ giá hối đoái lên tiền' },
        net_change_in_cash: { en: 'Net Increase (Decrease) in Cash and Cash Equivalents', vi: 'Lưu chuyển tiền thuần trong kỳ' },
        opening_cash: { en: 'Cash and Cash Equivalents at Beginning of Period', vi: 'Tiền và tương đương tiền đầu kỳ' },
        closing_cash: { en: 'Cash and Cash Equivalents at End of Period', vi: 'Tiền và tương đương tiền cuối kỳ' },
      },
    },
  },
  uk_gaap: {
    balanceSheet: {
      title: { en: 'Balance Sheet', vi: 'Bảng cân đối kế toán (UK GAAP)' },
      currentAssets: { en: 'Current Assets', vi: 'Tài sản ngắn hạn' },
      nonCurrentAssets: { en: 'Fixed Assets', vi: 'Tài sản cố định và dài hạn' },
      totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
      currentLiabilities: { en: 'Creditors: Amounts Falling Due Within One Year', vi: 'Nợ phải trả ngắn hạn' },
      nonCurrentLiabilities: { en: 'Creditors: Amounts Falling Due After More Than One Year', vi: 'Nợ phải trả dài hạn' },
      totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
      equity: { en: 'Capital and Reserves', vi: 'Vốn và các quỹ dự trữ' },
      totalEquity: { en: 'Total Capital and Reserves', vi: 'Tổng vốn và các quỹ dự trữ' },
      totalLiabilitiesAndEquity: {
        en: 'Total Liabilities and Capital and Reserves',
        vi: 'Tổng nguồn vốn',
      },
      lines: {
        cash_and_equivalents: { en: 'Cash at Bank and in Hand', vi: 'Tiền mặt và tiền gửi ngân hàng' },
        short_term_investments: { en: 'Current Asset Investments', vi: 'Đầu tư tài sản ngắn hạn' },
        accounts_receivable: { en: 'Trade Debtors', vi: 'Phải thu khách hàng' },
        allowance_doubtful_accounts: { en: 'Provision for Doubtful Debts', vi: 'Dự phòng nợ phải thu khó đòi' },
        other_receivables: { en: 'Other Debtors and Staff Advances', vi: 'Phải thu khác và tạm ứng nhân viên' },
        vat_input: { en: 'Input VAT', vi: 'Thuế GTGT đầu vào' },
        inventory: { en: 'Stocks', vi: 'Hàng tồn kho' },
        inventory_provision: { en: 'Provision for Obsolete Stock', vi: 'Dự phòng giảm giá hàng tồn kho' },
        prepaid_and_deposits: { en: 'Prepayments and Deposits Paid', vi: 'Chi phí trả trước và đặt cọc' },
        other_current_assets: { en: 'Other Current Assets', vi: 'Tài sản ngắn hạn khác' },
        fixed_assets: { en: 'Tangible Fixed Assets', vi: 'Tài sản cố định hữu hình' },
        accumulated_depreciation: { en: 'Accumulated Depreciation', vi: 'Khấu hao lũy kế' },
        intangible_assets: { en: 'Intangible Fixed Assets', vi: 'Tài sản cố định vô hình' },
        accumulated_amortization: { en: 'Accumulated Amortisation', vi: 'Hao mòn lũy kế tài sản vô hình' },
        construction_in_progress: { en: 'Assets Under Construction', vi: 'Tài sản đang xây dựng dở dang' },
        other_non_current_assets: { en: 'Other Fixed Assets', vi: 'Tài sản dài hạn khác' },
        accounts_payable: { en: 'Trade Creditors', vi: 'Phải trả người bán' },
        accrued_expenses: { en: 'Accruals', vi: 'Chi phí trích trước' },
        payroll_and_benefits_payable: { en: 'Wages, National Insurance and Pension Payable', vi: 'Lương, bảo hiểm và phúc lợi phải trả' },
        tax_payable: { en: 'Taxation and Social Security', vi: 'Thuế phải nộp' },
        unearned_revenue: { en: 'Deferred Income', vi: 'Doanh thu chưa thực hiện' },
        customer_deposits: { en: 'Deposits Received', vi: 'Tiền đặt cọc nhận giữ' },
        other_current_liabilities: { en: 'Other Creditors', vi: 'Phải trả ngắn hạn khác' },
        short_term_loans: { en: 'Short-Term Borrowings', vi: 'Vay ngắn hạn' },
        long_term_loans: { en: 'Long-Term Borrowings', vi: 'Vay dài hạn' },
        other_non_current_liabilities: { en: 'Other Long-Term Creditors', vi: 'Nợ dài hạn khác' },
        share_capital: { en: 'Called Up Share Capital', vi: 'Vốn điều lệ đã gọi góp' },
        additional_paid_in_capital: { en: 'Share Premium Account', vi: 'Thặng dư vốn cổ phần' },
        retained_earnings: { en: 'Profit and Loss Reserve', vi: 'Lợi nhuận giữ lại' },
        current_period_net_income: { en: 'Current Year Profit or Loss', vi: 'Lợi nhuận sau thuế kỳ hiện tại' },
        reserves_and_drawings: { en: 'Other Reserves and Drawings', vi: 'Các quỹ dự trữ và rút vốn' },
      },
    },
    incomeStatement: {
      title: { en: 'Profit and Loss Account', vi: 'Báo cáo lãi lỗ (UK GAAP)' },
      lines: {
        revenue: { en: 'Turnover', vi: 'Doanh thu bán hàng và cung cấp dịch vụ' },
        sales_deductions: { en: 'Sales Discounts and Returns', vi: 'Chiết khấu và hàng bán trả lại' },
        net_revenue: { en: 'Net Turnover', vi: 'Doanh thu thuần' },
        cost_of_goods_sold: { en: 'Cost of Sales', vi: 'Giá vốn hàng bán' },
        gross_profit: { en: 'Gross Profit', vi: 'Lợi nhuận gộp' },
        selling_expense: { en: 'Distribution Costs', vi: 'Chi phí phân phối và bán hàng' },
        admin_expense: { en: 'Administrative Expenses', vi: 'Chi phí quản lý doanh nghiệp' },
        other_operating_expense: { en: 'Other Operating Charges', vi: 'Chi phí hoạt động khác' },
        total_operating_expenses: { en: 'Total Operating Expenses', vi: 'Tổng chi phí hoạt động' },
        operating_income: { en: 'Operating Profit', vi: 'Lợi nhuận hoạt động' },
        finance_income: { en: 'Interest Receivable and Similar Income', vi: 'Thu nhập lãi và tài chính' },
        fx_gain: { en: 'Foreign Exchange Gain', vi: 'Lãi chênh lệch tỷ giá' },
        finance_expense: { en: 'Interest Payable and Similar Expenses', vi: 'Chi phí lãi vay và tài chính' },
        fx_loss: { en: 'Foreign Exchange Loss', vi: 'Lỗ chênh lệch tỷ giá' },
        net_finance_and_fx: { en: 'Net Interest and Foreign Exchange', vi: 'Lãi (Lỗ) tài chính và tỷ giá thuần' },
        other_income: { en: 'Other Income', vi: 'Thu nhập khác' },
        other_expense: { en: 'Other Expenses', vi: 'Chi phí khác' },
        net_other_income: { en: 'Net Other Income (Expense)', vi: 'Thu nhập (Chi phí) khác thuần' },
        profit_before_tax: { en: 'Profit Before Taxation', vi: 'Lợi nhuận trước thuế' },
        income_tax_expense: { en: 'Tax on Profit', vi: 'Thuế thu nhập doanh nghiệp' },
        net_income: { en: 'Profit for the Financial Year', vi: 'Lợi nhuận sau thuế' },
      },
    },
    cashFlowDirect: {
      title: { en: 'Statement of Cash Flows (Direct Method)', vi: 'Báo cáo lưu chuyển tiền tệ - Phương pháp trực tiếp (UK GAAP)' },
      operating: { en: 'Cash Flows from Operating Activities', vi: 'Lưu chuyển tiền từ hoạt động kinh doanh' },
      investing: { en: 'Cash Flows from Investing Activities', vi: 'Lưu chuyển tiền từ hoạt động đầu tư' },
      financing: { en: 'Cash Flows from Financing Activities', vi: 'Lưu chuyển tiền từ hoạt động tài chính' },
      lines: {
        op_receipts_customers: { en: 'Receipts from Customers', vi: 'Tiền thu từ khách hàng' },
        op_payments_suppliers: { en: 'Payments to Suppliers', vi: 'Tiền chi trả nhà cung cấp' },
        op_payments_employees: { en: 'Payments to and on Behalf of Employees', vi: 'Tiền chi trả người lao động' },
        op_interest_paid: { en: 'Interest Paid', vi: 'Tiền lãi vay đã trả' },
        op_interest_dividends_received: { en: 'Interest and Dividends Received', vi: 'Tiền thu lãi và cổ tức' },
        op_income_tax_paid: { en: 'Corporation Tax Paid', vi: 'Thuế thu nhập doanh nghiệp đã nộp' },
        op_other_receipts: { en: 'Other Operating Cash Receipts', vi: 'Tiền thu khác từ hoạt động kinh doanh' },
        op_other_payments: { en: 'Other Operating Cash Payments', vi: 'Tiền chi khác cho hoạt động kinh doanh' },
        inv_purchase_ppe_intangibles: { en: 'Purchase of Tangible and Intangible Fixed Assets', vi: 'Chi mua sắm tài sản cố định hữu hình và vô hình' },
        inv_proceeds_ppe_intangibles: { en: 'Proceeds from Disposal of Fixed Assets', vi: 'Thu từ thanh lý tài sản cố định' },
        inv_purchase_investments: { en: 'Purchase of Current Asset Investments', vi: 'Chi đầu tư tài chính' },
        inv_proceeds_investments: { en: 'Proceeds from Disposal of Investments', vi: 'Thu hồi đầu tư tài chính' },
        inv_interest_dividends_received: { en: 'Interest and Dividends Received', vi: 'Tiền thu lãi và cổ tức' },
        fin_proceeds_equity: { en: 'Issue of Ordinary Share Capital', vi: 'Tiền thu từ phát hành cổ phần' },
        fin_repayment_equity: { en: 'Purchase of Own Shares / Drawings', vi: 'Tiền mua lại cổ phần, rút vốn' },
        fin_proceeds_borrowings: { en: 'New Loans and Borrowings', vi: 'Tiền thu từ đi vay' },
        fin_repayment_borrowings: { en: 'Repayment of Borrowings', vi: 'Tiền trả nợ gốc vay' },
        fin_dividends_paid: { en: 'Equity Dividends Paid', vi: 'Cổ tức đã trả cho cổ đông' },
        fx_effect_on_cash: { en: 'Effect of Foreign Exchange Rate Changes', vi: 'Ảnh hưởng của thay đổi tỷ giá hối đoái' },
        net_change_in_cash: { en: 'Net Increase (Decrease) in Cash and Cash Equivalents', vi: 'Lưu chuyển tiền thuần trong kỳ' },
        opening_cash: { en: 'Cash and Cash Equivalents at Start of Period', vi: 'Tiền và tương đương tiền đầu kỳ' },
        closing_cash: { en: 'Cash and Cash Equivalents at End of Period', vi: 'Tiền và tương đương tiền cuối kỳ' },
      },
    },
  },
  ifrs_sme: {
    balanceSheet: {
      title: { en: 'Statement of Financial Position', vi: 'Báo cáo tình hình tài chính (IFRS for SMEs)' },
      currentAssets: { en: 'Current Assets', vi: 'Tài sản ngắn hạn' },
      nonCurrentAssets: { en: 'Non-Current Assets', vi: 'Tài sản dài hạn' },
      totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
      currentLiabilities: { en: 'Current Liabilities', vi: 'Nợ ngắn hạn' },
      nonCurrentLiabilities: { en: 'Non-Current Liabilities', vi: 'Nợ dài hạn' },
      totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
      equity: { en: 'Equity', vi: 'Vốn chủ sở hữu' },
      totalEquity: { en: 'Total Equity', vi: 'Tổng vốn chủ sở hữu' },
      totalLiabilitiesAndEquity: {
        en: 'Total Equity and Liabilities',
        vi: 'Tổng nợ phải trả và vốn chủ sở hữu',
      },
      lines: {
        cash_and_equivalents: { en: 'Cash and Cash Equivalents', vi: 'Tiền và các khoản tương đương tiền' },
        short_term_investments: { en: 'Short-Term Financial Assets', vi: 'Tài sản tài chính ngắn hạn' },
        accounts_receivable: { en: 'Trade Receivables', vi: 'Phải thu thương mại' },
        allowance_doubtful_accounts: { en: 'Allowance for Impairment of Receivables', vi: 'Dự phòng suy giảm giá trị phải thu' },
        other_receivables: { en: 'Other Receivables and Advances', vi: 'Phải thu khác và tạm ứng' },
        vat_input: { en: 'Input VAT / GST Receivable', vi: 'Thuế GTGT / GST đầu vào' },
        inventory: { en: 'Inventories', vi: 'Hàng tồn kho' },
        inventory_provision: { en: 'Allowance for Inventory Write-Down', vi: 'Dự phòng giảm giá hàng tồn kho' },
        prepaid_and_deposits: { en: 'Prepaid Expenses and Refundable Deposits', vi: 'Chi phí trả trước và đặt cọc hoàn lại' },
        other_current_assets: { en: 'Other Current Assets', vi: 'Tài sản ngắn hạn khác' },
        fixed_assets: { en: 'Property, Plant and Equipment', vi: 'Bất động sản, nhà xưởng và thiết bị' },
        accumulated_depreciation: { en: 'Accumulated Depreciation', vi: 'Khấu hao lũy kế' },
        intangible_assets: { en: 'Intangible Assets', vi: 'Tài sản vô hình' },
        accumulated_amortization: { en: 'Accumulated Amortisation', vi: 'Hao mòn lũy kế tài sản vô hình' },
        construction_in_progress: { en: 'Assets Under Construction', vi: 'Tài sản đang xây dựng dở dang' },
        other_non_current_assets: { en: 'Other Non-Current Assets', vi: 'Tài sản dài hạn khác' },
        accounts_payable: { en: 'Trade Payables', vi: 'Phải trả thương mại' },
        accrued_expenses: { en: 'Accrued Liabilities', vi: 'Nợ phải trả dồn tích' },
        payroll_and_benefits_payable: { en: 'Employee Benefits and Social Security Payable', vi: 'Phúc lợi nhân viên và bảo hiểm phải trả' },
        tax_payable: { en: 'Current Tax and VAT / GST Liabilities', vi: 'Nghĩa vụ thuế hiện hành và GTGT' },
        unearned_revenue: { en: 'Contract Liabilities (Deferred Revenue)', vi: 'Nghĩa vụ hợp đồng (Doanh thu chưa thực hiện)' },
        customer_deposits: { en: 'Refundable Deposits Received', vi: 'Tiền đặt cọc nhận giữ hoàn lại' },
        other_current_liabilities: { en: 'Other Current Payables', vi: 'Phải trả ngắn hạn khác' },
        short_term_loans: { en: 'Current Borrowings', vi: 'Vay ngắn hạn' },
        long_term_loans: { en: 'Non-Current Borrowings', vi: 'Vay dài hạn' },
        other_non_current_liabilities: { en: 'Other Non-Current Liabilities', vi: 'Nợ dài hạn khác' },
        share_capital: { en: 'Issued Capital', vi: 'Vốn phát hành' },
        additional_paid_in_capital: { en: 'Share Premium', vi: 'Thặng dư vốn cổ phần' },
        retained_earnings: { en: 'Retained Earnings', vi: 'Lợi nhuận giữ lại' },
        current_period_net_income: { en: 'Current Period Profit or Loss', vi: 'Lợi nhuận sau thuế kỳ hiện tại' },
        reserves_and_drawings: { en: 'Reserves and Equity Adjustments', vi: 'Các quỹ dự trữ và điều chỉnh vốn' },
      },
    },
    incomeStatement: {
      title: { en: 'Statement of Comprehensive Income', vi: 'Báo cáo thu nhập toàn diện (IFRS for SMEs)' },
      lines: {
        revenue: { en: 'Revenue', vi: 'Doanh thu' },
        sales_deductions: { en: 'Sales Returns and Discounts', vi: 'Hàng bán trả lại và chiết khấu' },
        net_revenue: { en: 'Net Revenue', vi: 'Doanh thu thuần' },
        cost_of_goods_sold: { en: 'Cost of Sales', vi: 'Giá vốn hàng bán' },
        gross_profit: { en: 'Gross Profit', vi: 'Lợi nhuận gộp' },
        selling_expense: { en: 'Distribution and Selling Expenses', vi: 'Chi phí bán hàng và phân phối' },
        admin_expense: { en: 'Administrative Expenses', vi: 'Chi phí quản lý' },
        other_operating_expense: { en: 'Other Operating Expenses', vi: 'Chi phí hoạt động khác' },
        total_operating_expenses: { en: 'Total Operating Expenses', vi: 'Tổng chi phí hoạt động' },
        operating_income: { en: 'Operating Profit', vi: 'Lợi nhuận từ hoạt động kinh doanh' },
        finance_income: { en: 'Finance Income', vi: 'Thu nhập tài chính' },
        fx_gain: { en: 'Foreign Exchange Gain', vi: 'Lãi chênh lệch tỷ giá' },
        finance_expense: { en: 'Finance Costs', vi: 'Chi phí tài chính' },
        fx_loss: { en: 'Foreign Exchange Loss', vi: 'Lỗ chênh lệch tỷ giá' },
        net_finance_and_fx: { en: 'Net Finance Income (Costs) and FX', vi: 'Thu nhập (Chi phí) tài chính và tỷ giá thuần' },
        other_income: { en: 'Other Income', vi: 'Thu nhập khác' },
        other_expense: { en: 'Other Expenses', vi: 'Chi phí khác' },
        net_other_income: { en: 'Net Other Income (Expense)', vi: 'Thu nhập (Chi phí) khác thuần' },
        profit_before_tax: { en: 'Profit Before Tax', vi: 'Lợi nhuận trước thuế' },
        income_tax_expense: { en: 'Income Tax Expense', vi: 'Chi phí thuế thu nhập doanh nghiệp' },
        net_income: { en: 'Profit for the Period', vi: 'Lợi nhuận sau thuế' },
      },
    },
    cashFlowDirect: {
      title: { en: 'Statement of Cash Flows (Direct Method)', vi: 'Báo cáo lưu chuyển tiền tệ - Phương pháp trực tiếp (IFRS for SMEs)' },
      operating: { en: 'Cash Flows from Operating Activities', vi: 'Lưu chuyển tiền từ hoạt động kinh doanh' },
      investing: { en: 'Cash Flows from Investing Activities', vi: 'Lưu chuyển tiền từ hoạt động đầu tư' },
      financing: { en: 'Cash Flows from Financing Activities', vi: 'Lưu chuyển tiền từ hoạt động tài chính' },
      lines: {
        op_receipts_customers: { en: 'Cash Receipts from Customers', vi: 'Tiền thu từ khách hàng' },
        op_payments_suppliers: { en: 'Cash Paid to Suppliers', vi: 'Tiền chi trả nhà cung cấp' },
        op_payments_employees: { en: 'Cash Paid to and on Behalf of Employees', vi: 'Tiền chi trả cho người lao động' },
        op_interest_paid: { en: 'Interest Paid', vi: 'Tiền lãi vay đã trả' },
        op_interest_dividends_received: { en: 'Interest and Dividends Received', vi: 'Tiền thu lãi và cổ tức' },
        op_income_tax_paid: { en: 'Income Taxes Paid', vi: 'Thuế thu nhập doanh nghiệp đã nộp' },
        op_other_receipts: { en: 'Other Cash Receipts from Operating Activities', vi: 'Tiền thu khác từ hoạt động kinh doanh' },
        op_other_payments: { en: 'Other Cash Payments for Operating Activities', vi: 'Tiền chi khác cho hoạt động kinh doanh' },
        inv_purchase_ppe_intangibles: { en: 'Acquisition of Property, Plant, Equipment and Intangibles', vi: 'Chi mua sắm tài sản cố định và vô hình' },
        inv_proceeds_ppe_intangibles: { en: 'Proceeds from Sale of Property, Plant, Equipment and Intangibles', vi: 'Thu từ thanh lý tài sản cố định và vô hình' },
        inv_purchase_investments: { en: 'Acquisition of Financial Assets', vi: 'Chi mua tài sản tài chính' },
        inv_proceeds_investments: { en: 'Proceeds from Disposal of Financial Assets', vi: 'Thu từ thanh lý tài sản tài chính' },
        inv_interest_dividends_received: { en: 'Interest and Dividends Received', vi: 'Tiền thu lãi và cổ tức' },
        fin_proceeds_equity: { en: 'Proceeds from Issuing Shares / Capital Contributions', vi: 'Tiền thu từ phát hành cổ phiếu, nhận vốn góp' },
        fin_repayment_equity: { en: 'Payments to Owners to Acquire or Redeem Shares', vi: 'Tiền trả lại vốn góp, mua lại cổ phiếu' },
        fin_proceeds_borrowings: { en: 'Proceeds from Borrowings', vi: 'Tiền thu từ đi vay' },
        fin_repayment_borrowings: { en: 'Repayment of Borrowings', vi: 'Tiền trả nợ gốc vay' },
        fin_dividends_paid: { en: 'Dividends Paid', vi: 'Cổ tức đã chi trả' },
        fx_effect_on_cash: { en: 'Effect of Exchange Rate Changes on Cash and Cash Equivalents', vi: 'Ảnh hưởng của thay đổi tỷ giá hối đoái lên tiền' },
        net_change_in_cash: { en: 'Net Increase (Decrease) in Cash and Cash Equivalents', vi: 'Lưu chuyển tiền thuần trong kỳ' },
        opening_cash: { en: 'Cash and Cash Equivalents at Beginning of Period', vi: 'Tiền và tương đương tiền đầu kỳ' },
        closing_cash: { en: 'Cash and Cash Equivalents at End of Period', vi: 'Tiền và tương đương tiền cuối kỳ' },
      },
    },
  },
};

export interface IntlAccountBalance {
  readonly accountCode: string;
  readonly debit: Money;
  readonly credit: Money;
  readonly partyId?: string | null;
}

export interface IntlCashFlowEntry extends CashFlowEntry {
  readonly fxRevaluation?: boolean;
}

export interface IntlReportLine {
  readonly key: string;
  readonly labelEn: string;
  readonly labelVi: string;
  readonly amount: Money;
  readonly contra?: boolean;
  readonly total?: boolean;
  readonly accountCodes?: readonly string[];
}

export interface IntlReportSection {
  readonly key: string;
  readonly labelEn: string;
  readonly labelVi: string;
  readonly lines: IntlReportLine[];
  readonly total: Money;
}

export interface InternationalBalanceSheet {
  readonly regime: InternationalAccountingRegime;
  readonly titleEn: string;
  readonly titleVi: string;
  readonly currency: string;
  readonly currentAssets: IntlReportSection;
  readonly nonCurrentAssets: IntlReportSection;
  readonly totalAssets: Money;
  readonly currentLiabilities: IntlReportSection;
  readonly nonCurrentLiabilities: IntlReportSection;
  readonly totalLiabilities: Money;
  readonly equity: IntlReportSection;
  readonly totalEquity: Money;
  readonly totalLiabilitiesAndEquity: Money;
  readonly balanced: boolean;
  readonly diff: Money;
  readonly unmapped: UnmappedBalance[];
  readonly totalLabels: {
    readonly totalAssets: BilingualLabel;
    readonly totalLiabilities: BilingualLabel;
    readonly totalEquity: BilingualLabel;
    readonly totalLiabilitiesAndEquity: BilingualLabel;
  };
}

export interface InternationalIncomeStatement {
  readonly regime: InternationalAccountingRegime;
  readonly titleEn: string;
  readonly titleVi: string;
  readonly currency: string;
  readonly lines: IntlReportLine[];
  readonly revenue: Money;
  readonly salesDeductions: Money;
  readonly netRevenue: Money;
  readonly costOfGoodsSold: Money;
  readonly grossProfit: Money;
  readonly sellingExpense: Money;
  readonly adminExpense: Money;
  readonly otherOperatingExpense: Money;
  readonly totalOperatingExpenses: Money;
  readonly operatingIncome: Money;
  readonly financeIncome: Money;
  readonly fxGain: Money;
  readonly financeExpense: Money;
  readonly fxLoss: Money;
  readonly netFinanceAndFx: Money;
  readonly otherIncome: Money;
  readonly otherExpense: Money;
  readonly netOtherIncome: Money;
  readonly profitBeforeTax: Money;
  readonly incomeTaxExpense: Money;
  readonly netIncome: Money;
  readonly unmapped: UnmappedBalance[];
}

export interface InternationalCashFlowDirect {
  readonly regime: InternationalAccountingRegime;
  readonly method: 'direct';
  readonly titleEn: string;
  readonly titleVi: string;
  readonly currency: string;
  readonly operating: IntlReportSection;
  readonly investing: IntlReportSection;
  readonly financing: IntlReportSection;
  readonly fxEffectOnCash: Money;
  readonly netChangeBeforeFx: Money;
  readonly netChangeInCash: Money;
  readonly openingCash: Money;
  readonly closingCash: Money;
  readonly actualClosingCash: Money;
  readonly balanced: boolean;
  readonly diff: Money;
  readonly summaryLines: IntlReportLine[];
}

export interface TrialBalanceFromEntriesOptions {
  readonly legalEntityId?: string;
  readonly asOf?: string;
  readonly from?: string;
  readonly to?: string;
  readonly bookCurrency?: string;
  readonly excludeAccountPrefixes?: readonly string[];
}

export interface BuildIntlStatementOptions {
  readonly currency?: string;
}

export interface BuildIntlCashFlowOptions {
  readonly currency?: string;
  readonly actualClosingCash?: Money;
}

function assertInternationalRegime(regime: InternationalAccountingRegime): void {
  if (!isInternationalRegime(regime)) {
    throw new Error(`expected an international accounting regime (us_gaap, uk_gaap, ifrs_sme), got ${String(regime)}`);
  }
}

export function intlStatementLabels(regime: InternationalAccountingRegime): IntlStatementLabels {
  assertInternationalRegime(regime);
  return INTL_STATEMENT_LABELS[regime];
}

interface AggregatedBalance {
  readonly accountCode: string;
  readonly partyId: string | null;
  readonly debit: DecimalValue;
  readonly credit: DecimalValue;
  readonly netDebit: DecimalValue;
  readonly netCredit: DecimalValue;
}

function aggregateBalances(
  rows: ReadonlyArray<IntlAccountBalance>,
  partyAwarePrefixes: readonly string[] = [],
): AggregatedBalance[] {
  const byKey = new Map<string, { accountCode: string; partyId: string | null; debit: DecimalValue; credit: DecimalValue }>();
  for (const row of rows) {
    const code = row.accountCode.trim();
    const keepParty = partyAwarePrefixes.some((p) => code.startsWith(p));
    const partyId = keepParty ? (row.partyId ?? null) : null;
    const key = `${code}\0${partyId ?? ''}`;
    const debit = parseDecimal(row.debit);
    const credit = parseDecimal(row.credit);
    const existing = byKey.get(key);
    if (existing) {
      existing.debit = existing.debit.plus(debit);
      existing.credit = existing.credit.plus(credit);
    } else {
      byKey.set(key, { accountCode: code, partyId, debit, credit });
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode) || (a.partyId ?? '').localeCompare(b.partyId ?? ''))
    .map(({ accountCode, partyId, debit, credit }) => ({
      accountCode,
      partyId,
      debit,
      credit,
      netDebit: debit.minus(credit),
      netCredit: credit.minus(debit),
    }));
}

/**
 * Converts posted ledger ReportEntry rows into aggregated IntlAccountBalance trial balance rows,
 * handling reversals, optional legal-entity/date filters, currency checks, and closing-entry exclusions.
 */
export function trialBalanceFromEntries(
  entries: ReadonlyArray<ReportEntry>,
  options: TrialBalanceFromEntriesOptions = {},
): IntlAccountBalance[] {
  const filtered = entries.filter((entry) => {
    if (options.legalEntityId !== undefined && entry.legalEntityId !== options.legalEntityId) return false;
    if (options.asOf !== undefined && entry.entryDate > options.asOf) return false;
    if (options.from !== undefined && entry.entryDate < options.from) return false;
    if (options.to !== undefined && entry.entryDate > options.to) return false;
    if (
      options.excludeAccountPrefixes !== undefined &&
      options.excludeAccountPrefixes.length > 0 &&
      entry.lines.some((line) => {
        const trimmed = line.accountCode.trim();
        return options.excludeAccountPrefixes!.some((prefix) => trimmed.startsWith(prefix));
      })
    ) {
      return false;
    }
    return true;
  });

  if (options.bookCurrency !== undefined) {
    const expected = options.bookCurrency.trim().toUpperCase();
    const mismatch = filtered.find((e) => e.currency.trim().toUpperCase() !== expected);
    if (mismatch) {
      throw new Error(
        `international reports require book currency ${expected}; found entry dated ${mismatch.entryDate} in ${mismatch.currency}`,
      );
    }
  }

  const byKey = new Map<string, { accountCode: string; partyId: string | null; debit: DecimalValue; credit: DecimalValue }>();
  for (const entry of filtered) {
    for (const line of entry.lines) {
      const code = line.accountCode.trim();
      const partyId = line.partyId ?? null;
      const key = `${code}\0${partyId ?? ''}`;
      const debit = parseDecimal(line.debit);
      const credit = parseDecimal(line.credit);
      const existing = byKey.get(key) ?? { accountCode: code, partyId, debit: money(0), credit: money(0) };
      if (entry.reversal) {
        existing.debit = existing.debit.minus(credit);
        existing.credit = existing.credit.minus(debit);
      } else {
        existing.debit = existing.debit.plus(debit);
        existing.credit = existing.credit.plus(credit);
      }
      byKey.set(key, existing);
    }
  }

  return [...byKey.values()]
    .sort((a, b) => a.accountCode.localeCompare(b.accountCode) || (a.partyId ?? '').localeCompare(b.partyId ?? ''))
    .map(({ accountCode, partyId, debit, credit }) => ({
      accountCode,
      ...(partyId !== null ? { partyId } : {}),
      debit: canonical(debit),
      credit: canonical(credit),
    }));
}

function roleCodes(regime: InternationalAccountingRegime, roles: readonly AccountRole[]): string[] {
  return roles.map((role) => accountFor(regime, role));
}

function matchesAnyPrefix(code: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => code.startsWith(prefix));
}

function normalizeCurrency(currency?: string): string {
  const normalized = (currency ?? 'USD').trim().toUpperCase();
  minorUnits(normalized);
  return normalized;
}

function seedNameMap(regime: InternationalAccountingRegime): Map<AccountRole, string> {
  return new Map(internationalChartSeed(regime).map((entry) => [entry.role, entry.name]));
}

interface BalanceSheetLineSpec {
  readonly key: keyof IntlStatementLabels['balanceSheet']['lines'];
  readonly match: (balance: AggregatedBalance) => boolean;
  readonly side: 'netDebit' | 'netCredit';
  readonly contra?: boolean;
  readonly accountCodes?: readonly string[];
  readonly seedRoleForEnLabel?: AccountRole;
}

function balanceKey(balance: AggregatedBalance): string {
  return `${balance.accountCode}\0${balance.partyId ?? ''}`;
}

function evaluateSection(
  sectionKey: string,
  sectionLabel: BilingualLabel,
  specs: readonly BalanceSheetLineSpec[],
  balances: readonly AggregatedBalance[],
  labels: IntlStatementLabels['balanceSheet']['lines'],
  seedNames: ReadonlyMap<AccountRole, string>,
  consumed: Set<string>,
): { section: IntlReportSection; total: DecimalValue } {
  const lines: IntlReportLine[] = [];
  let sectionTotal = money(0);

  for (const spec of specs) {
    let lineSum = money(0);
    for (const balance of balances) {
      const bKey = balanceKey(balance);
      if (consumed.has(bKey)) continue;
      if (!spec.match(balance)) continue;
      consumed.add(bKey);
      lineSum = lineSum.plus(spec.side === 'netDebit' ? balance.netDebit : balance.netCredit);
    }
    sectionTotal = sectionTotal.plus(lineSum);
    const label = labels[spec.key];
    const enLabel = spec.seedRoleForEnLabel ? (seedNames.get(spec.seedRoleForEnLabel) ?? label.en) : label.en;
    lines.push({
      key: spec.key,
      labelEn: enLabel,
      labelVi: label.vi,
      amount: canonical(lineSum),
      ...(spec.contra ? { contra: true } : {}),
      ...(spec.accountCodes ? { accountCodes: spec.accountCodes } : {}),
    });
  }

  return {
    section: {
      key: sectionKey,
      labelEn: sectionLabel.en,
      labelVi: sectionLabel.vi,
      lines,
      total: canonical(sectionTotal),
    },
    total: sectionTotal,
  };
}

/**
 * Builds an International Balance Sheet / Statement of Financial Position for US GAAP, UK GAAP, or IFRS for SMEs.
 *
 * Sign conventions:
 * - Asset lines use netDebit (debit - credit), so contra-assets (accumulated depreciation, accumulated amortization,
 *   allowance for doubtful accounts, inventory provision) carry negative amounts and directly reduce their section.
 * - Liability and Equity lines use netCredit (credit - debit), so drawings / treasury stock carry negative amounts
 *   and directly reduce Total Equity.
 * - Unclosed P&L accounts (4xxx..8xxx, including 8900 pnl_summary) roll into Current Period Net Income so pre-close
 *   and post-close trial balances both satisfy Assets = Liabilities + Equity.
 * - `diff = totalAssets - totalLiabilitiesAndEquity`, and `balanced = diff === "0"`.
 */
const APIC_PREFIXES = ['301', '302', '303', '304', '305', '306', '307', '308', '309'] as const;
const CURRENT_ASSET_CLASS_PREFIXES = ['10', '11', '12', '13', '14'] as const;
const NON_CURRENT_ASSET_CLASS_PREFIXES = ['15', '16', '17', '18', '19'] as const;
const CURRENT_LIABILITY_CLASS_PREFIXES = ['20', '21', '22', '23', '24'] as const;
const NON_CURRENT_LIABILITY_CLASS_PREFIXES = ['25', '26', '27', '28', '29'] as const;
const PNL_CLASS_PREFIXES = ['4', '5', '6', '7', '8'] as const;

function balanceSheetRoleCodes(regime: InternationalAccountingRegime) {
  return {
    arCodes: roleCodes(regime, ['accounts_receivable']),
    apCodes: roleCodes(regime, ['accounts_payable']),
    cashCodes: roleCodes(regime, ['cash_on_hand', 'bank_account', 'cash_in_transit']),
    shortTermInvCodes: roleCodes(regime, ['short_term_investments']),
    allowanceArCodes: roleCodes(regime, ['allowance_doubtful_accounts']),
    otherReceivablesCodes: roleCodes(regime, ['other_receivables', 'employee_advances']),
    vatInputCodes: roleCodes(regime, ['vat_input']),
    inventoryCodes: roleCodes(regime, [
      'inventory_merchandise',
      'inventory_raw_materials',
      'inventory_wip',
      'inventory_finished_goods',
    ]),
    inventoryProvCodes: roleCodes(regime, ['inventory_provision']),
    prepaidDepositCodes: roleCodes(regime, ['prepaid_expenses', 'security_deposits_paid']),
    fixedAssetCodes: roleCodes(regime, ['fixed_assets']),
    accumDepCodes: roleCodes(regime, ['accumulated_depreciation']),
    intangibleCodes: roleCodes(regime, ['intangible_assets']),
    accumAmortCodes: roleCodes(regime, ['accumulated_amortization']),
    cipCodes: roleCodes(regime, ['construction_in_progress']),
    accruedCodes: roleCodes(regime, ['accrued_expenses']),
    payrollCodes: roleCodes(regime, ['payroll_payable', 'social_insurance_payable']),
    taxPayableCodes: roleCodes(regime, ['vat_output', 'income_tax_payable', 'withholding_tax_payable']),
    unearnedCodes: roleCodes(regime, ['unearned_revenue']),
    custDepositCodes: roleCodes(regime, ['security_deposits_received']),
    otherPayableCodes: roleCodes(regime, ['other_payables']),
    stLoanCodes: roleCodes(regime, ['short_term_loans']),
    ltLoanCodes: roleCodes(regime, ['long_term_loans']),
    shareCapitalCodes: roleCodes(regime, ['owner_equity']),
    retainedEarningsCodes: roleCodes(regime, ['retained_earnings']),
    currentYearEarningsCodes: roleCodes(regime, ['current_year_earnings']),
    fxReserveCodes: roleCodes(regime, ['fx_translation_reserve']),
  };
}

export interface IntlStatementDrilldownRule {
  readonly prefixes: readonly string[];
  readonly exclude?: readonly string[] | undefined;
  readonly take: 'netDebit' | 'netCredit' | 'debit' | 'credit';
  readonly effectiveSign: 1 | -1;
  readonly byParty?: true | undefined;
}

export interface ResolvedIntlStatementLine {
  readonly code: string;
  readonly labelEn: string;
  readonly labelVi: string;
  readonly contra?: boolean | undefined;
  readonly total?: boolean | undefined;
  readonly rules: readonly IntlStatementDrilldownRule[];
}

function negateIntlRules(rules: readonly IntlStatementDrilldownRule[]): IntlStatementDrilldownRule[] {
  return rules.map((r) => ({
    ...r,
    effectiveSign: r.effectiveSign === 1 ? -1 : 1,
  }));
}

/**
 * Pure line-rule resolver for International Financial Statement drilldown (Refs #12511).
 * Maps every US GAAP / UK GAAP / IFRS for SMEs Balance Sheet (b01) and Income Statement (b02)
 * leaf and summary/total line code to the exact account prefixes, normal side, contra/party rules,
 * and bilingual labels used by buildInternationalBalanceSheet and buildInternationalIncomeStatement.
 */
export function resolveInternationalStatementLine(
  regime: InternationalAccountingRegime,
  statement: 'b01' | 'b02',
  lineCode: string,
): ResolvedIntlStatementLine | null {
  assertInternationalRegime(regime);
  const code = lineCode.trim();
  if (!code) return null;

  if (statement === 'b01') {
    const labels = INTL_STATEMENT_LABELS[regime].balanceSheet;
    const seedNames = seedNameMap(regime);
    const c = balanceSheetRoleCodes(regime);

    const leaf = (
      key: keyof IntlStatementLabels['balanceSheet']['lines'],
      rules: readonly IntlStatementDrilldownRule[],
      extra?: { contra?: boolean; seedRoleForEnLabel?: AccountRole },
    ): ResolvedIntlStatementLine => {
      const label = labels.lines[key];
      const enLabel = extra?.seedRoleForEnLabel ? (seedNames.get(extra.seedRoleForEnLabel) ?? label.en) : label.en;
      return {
        code: key,
        labelEn: enLabel,
        labelVi: label.vi,
        ...(extra?.contra ? { contra: true } : {}),
        rules,
      };
    };

    const currentAssetLeaves: ResolvedIntlStatementLine[] = [
      leaf('cash_and_equivalents', [{ prefixes: c.cashCodes, take: 'netDebit', effectiveSign: 1 }]),
      leaf('short_term_investments', [{ prefixes: c.shortTermInvCodes, take: 'netDebit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'short_term_investments',
      }),
      leaf('accounts_receivable', [{ prefixes: c.arCodes, take: 'debit', effectiveSign: 1, byParty: true }], {
        seedRoleForEnLabel: 'accounts_receivable',
      }),
      leaf('allowance_doubtful_accounts', [{ prefixes: c.allowanceArCodes, take: 'netDebit', effectiveSign: 1 }], {
        contra: true,
        seedRoleForEnLabel: 'allowance_doubtful_accounts',
      }),
      leaf('other_receivables', [{ prefixes: c.otherReceivablesCodes, take: 'netDebit', effectiveSign: 1 }]),
      leaf('vat_input', [{ prefixes: c.vatInputCodes, take: 'netDebit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'vat_input',
      }),
      leaf('inventory', [{ prefixes: c.inventoryCodes, take: 'netDebit', effectiveSign: 1 }]),
      leaf('inventory_provision', [{ prefixes: c.inventoryProvCodes, take: 'netDebit', effectiveSign: 1 }], {
        contra: true,
        seedRoleForEnLabel: 'inventory_provision',
      }),
      leaf('prepaid_and_deposits', [
        { prefixes: c.prepaidDepositCodes, take: 'netDebit', effectiveSign: 1 },
        { prefixes: c.apCodes, take: 'debit', effectiveSign: 1, byParty: true },
      ]),
      leaf('other_current_assets', [
        {
          prefixes: CURRENT_ASSET_CLASS_PREFIXES,
          exclude: [
            ...c.cashCodes,
            ...c.shortTermInvCodes,
            ...c.arCodes,
            ...c.allowanceArCodes,
            ...c.otherReceivablesCodes,
            ...c.vatInputCodes,
            ...c.inventoryCodes,
            ...c.inventoryProvCodes,
            ...c.prepaidDepositCodes,
          ],
          take: 'netDebit',
          effectiveSign: 1,
        },
      ]),
    ];

    const nonCurrentAssetLeaves: ResolvedIntlStatementLine[] = [
      leaf('fixed_assets', [{ prefixes: c.fixedAssetCodes, take: 'netDebit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'fixed_assets',
      }),
      leaf('accumulated_depreciation', [{ prefixes: c.accumDepCodes, take: 'netDebit', effectiveSign: 1 }], {
        contra: true,
        seedRoleForEnLabel: 'accumulated_depreciation',
      }),
      leaf('intangible_assets', [{ prefixes: c.intangibleCodes, take: 'netDebit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'intangible_assets',
      }),
      leaf('accumulated_amortization', [{ prefixes: c.accumAmortCodes, take: 'netDebit', effectiveSign: 1 }], {
        contra: true,
        seedRoleForEnLabel: 'accumulated_amortization',
      }),
      leaf('construction_in_progress', [{ prefixes: c.cipCodes, take: 'netDebit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'construction_in_progress',
      }),
      leaf('other_non_current_assets', [
        {
          prefixes: NON_CURRENT_ASSET_CLASS_PREFIXES,
          exclude: [...c.fixedAssetCodes, ...c.accumDepCodes, ...c.intangibleCodes, ...c.accumAmortCodes, ...c.cipCodes],
          take: 'netDebit',
          effectiveSign: 1,
        },
      ]),
    ];

    const currentLiabilityLeaves: ResolvedIntlStatementLine[] = [
      leaf('accounts_payable', [{ prefixes: c.apCodes, take: 'credit', effectiveSign: 1, byParty: true }], {
        seedRoleForEnLabel: 'accounts_payable',
      }),
      leaf('accrued_expenses', [{ prefixes: c.accruedCodes, take: 'netCredit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'accrued_expenses',
      }),
      leaf('payroll_and_benefits_payable', [{ prefixes: c.payrollCodes, take: 'netCredit', effectiveSign: 1 }]),
      leaf('tax_payable', [{ prefixes: c.taxPayableCodes, take: 'netCredit', effectiveSign: 1 }]),
      leaf('unearned_revenue', [{ prefixes: c.unearnedCodes, take: 'netCredit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'unearned_revenue',
      }),
      leaf(
        'customer_deposits',
        [
          { prefixes: c.custDepositCodes, take: 'netCredit', effectiveSign: 1 },
          { prefixes: c.arCodes, take: 'credit', effectiveSign: 1, byParty: true },
        ],
        { seedRoleForEnLabel: 'security_deposits_received' },
      ),
      leaf('short_term_loans', [{ prefixes: c.stLoanCodes, take: 'netCredit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'short_term_loans',
      }),
      leaf('other_current_liabilities', [
        {
          prefixes: [...CURRENT_LIABILITY_CLASS_PREFIXES, ...c.otherPayableCodes],
          exclude: [
            ...c.apCodes,
            ...c.accruedCodes,
            ...c.payrollCodes,
            ...c.taxPayableCodes,
            ...c.unearnedCodes,
            ...c.custDepositCodes,
            ...c.stLoanCodes,
          ],
          take: 'netCredit',
          effectiveSign: 1,
        },
      ]),
    ];

    const nonCurrentLiabilityLeaves: ResolvedIntlStatementLine[] = [
      leaf('long_term_loans', [{ prefixes: c.ltLoanCodes, take: 'netCredit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'long_term_loans',
      }),
      leaf('other_non_current_liabilities', [
        {
          prefixes: NON_CURRENT_LIABILITY_CLASS_PREFIXES,
          exclude: c.ltLoanCodes,
          take: 'netCredit',
          effectiveSign: 1,
        },
      ]),
    ];

    const equityLeaves: ResolvedIntlStatementLine[] = [
      leaf('share_capital', [{ prefixes: c.shareCapitalCodes, take: 'netCredit', effectiveSign: 1 }]),
      leaf('additional_paid_in_capital', [{ prefixes: APIC_PREFIXES, take: 'netCredit', effectiveSign: 1 }]),
      leaf('retained_earnings', [{ prefixes: c.retainedEarningsCodes, take: 'netCredit', effectiveSign: 1 }], {
        seedRoleForEnLabel: 'retained_earnings',
      }),
      leaf('current_period_net_income', [
        { prefixes: [...c.currentYearEarningsCodes, ...PNL_CLASS_PREFIXES], take: 'netCredit', effectiveSign: 1 },
      ]),
      leaf('reserves_and_drawings', [
        {
          prefixes: ['3', ...c.fxReserveCodes],
          exclude: [
            ...c.shareCapitalCodes,
            ...APIC_PREFIXES,
            ...c.retainedEarningsCodes,
            ...c.currentYearEarningsCodes,
          ],
          take: 'netCredit',
          effectiveSign: 1,
        },
      ]),
    ];

    const rulesOf = (items: readonly ResolvedIntlStatementLine[]): IntlStatementDrilldownRule[] =>
      items.flatMap((item) => item.rules);

    const currentAssetsRules = rulesOf(currentAssetLeaves);
    const nonCurrentAssetsRules = rulesOf(nonCurrentAssetLeaves);
    const currentLiabilitiesRules = rulesOf(currentLiabilityLeaves);
    const nonCurrentLiabilitiesRules = rulesOf(nonCurrentLiabilityLeaves);
    const equityRules = rulesOf(equityLeaves);

    const totals: ResolvedIntlStatementLine[] = [
      {
        code: 'current_assets_total',
        labelEn: `Total ${labels.currentAssets.en}`,
        labelVi: `Cộng ${labels.currentAssets.vi}`,
        total: true,
        rules: currentAssetsRules,
      },
      {
        code: 'non_current_assets_total',
        labelEn: `Total ${labels.nonCurrentAssets.en}`,
        labelVi: `Cộng ${labels.nonCurrentAssets.vi}`,
        total: true,
        rules: nonCurrentAssetsRules,
      },
      {
        code: 'total_assets',
        labelEn: labels.totalAssets.en,
        labelVi: labels.totalAssets.vi,
        total: true,
        rules: [...currentAssetsRules, ...nonCurrentAssetsRules],
      },
      {
        code: 'current_liabilities_total',
        labelEn: `Total ${labels.currentLiabilities.en}`,
        labelVi: `Cộng ${labels.currentLiabilities.vi}`,
        total: true,
        rules: currentLiabilitiesRules,
      },
      {
        code: 'non_current_liabilities_total',
        labelEn: `Total ${labels.nonCurrentLiabilities.en}`,
        labelVi: `Cộng ${labels.nonCurrentLiabilities.vi}`,
        total: true,
        rules: nonCurrentLiabilitiesRules,
      },
      {
        code: 'total_liabilities',
        labelEn: labels.totalLiabilities.en,
        labelVi: labels.totalLiabilities.vi,
        total: true,
        rules: [...currentLiabilitiesRules, ...nonCurrentLiabilitiesRules],
      },
      {
        code: 'equity_total',
        labelEn: `Total ${labels.equity.en}`,
        labelVi: `Cộng ${labels.equity.vi}`,
        total: true,
        rules: equityRules,
      },
      {
        code: 'total_equity',
        labelEn: labels.totalEquity.en,
        labelVi: labels.totalEquity.vi,
        total: true,
        rules: equityRules,
      },
      {
        code: 'total_liabilities_and_equity',
        labelEn: labels.totalLiabilitiesAndEquity.en,
        labelVi: labels.totalLiabilitiesAndEquity.vi,
        total: true,
        rules: [...currentLiabilitiesRules, ...nonCurrentLiabilitiesRules, ...equityRules],
      },
    ];

    const allBs: readonly ResolvedIntlStatementLine[] = [
      ...currentAssetLeaves,
      ...nonCurrentAssetLeaves,
      ...currentLiabilityLeaves,
      ...nonCurrentLiabilityLeaves,
      ...equityLeaves,
      ...totals,
    ];
    return allBs.find((item) => item.code === code) ?? null;
  }

  // Income Statement (b02)
  const labels = INTL_STATEMENT_LABELS[regime].incomeStatement.lines;
  const roleRule = (role: AccountRole, take: 'netCredit' | 'netDebit'): IntlStatementDrilldownRule => ({
    prefixes: [accountFor(regime, role)],
    take,
    effectiveSign: 1,
  });

  const revenueRules = [roleRule('operating_revenue', 'netCredit')];
  const salesDeductionsRules = [roleRule('sales_deductions', 'netCredit')];
  const netRevenueRules = [...revenueRules, ...salesDeductionsRules];
  const cogsRules = [roleRule('cost_of_goods_sold', 'netDebit')];
  const grossProfitRules = [...netRevenueRules, ...negateIntlRules(cogsRules)];
  const sellingRules = [roleRule('selling_expense', 'netDebit')];
  const adminRules = [roleRule('admin_expense', 'netDebit')];
  const otherOpRules = [roleRule('operating_expense', 'netDebit')];
  const totalOpExRules = [...sellingRules, ...adminRules, ...otherOpRules];
  const operatingIncomeRules = [...grossProfitRules, ...negateIntlRules(totalOpExRules)];
  const financeIncomeRules = [roleRule('finance_income', 'netCredit')];
  const fxGainRules = [roleRule('fx_gain', 'netCredit')];
  const financeExpenseRules = [roleRule('finance_expense', 'netDebit')];
  const fxLossRules = [roleRule('fx_loss', 'netDebit')];
  const netFinanceAndFxRules = [
    ...financeIncomeRules,
    ...fxGainRules,
    ...negateIntlRules(financeExpenseRules),
    ...negateIntlRules(fxLossRules),
  ];
  const otherIncomeRules = [roleRule('other_income', 'netCredit')];
  const otherExpenseRules = [roleRule('other_expense', 'netDebit')];
  const netOtherIncomeRules = [...otherIncomeRules, ...negateIntlRules(otherExpenseRules)];
  const profitBeforeTaxRules = [...operatingIncomeRules, ...netFinanceAndFxRules, ...netOtherIncomeRules];
  const incomeTaxRules = [roleRule('income_tax_expense', 'netDebit')];
  const netIncomeRules = [...profitBeforeTaxRules, ...negateIntlRules(incomeTaxRules)];

  const isLine = (
    key: keyof IntlStatementLabels['incomeStatement']['lines'],
    rules: readonly IntlStatementDrilldownRule[],
    extra?: { contra?: boolean; total?: boolean },
  ): ResolvedIntlStatementLine => ({
    code: key,
    labelEn: labels[key].en,
    labelVi: labels[key].vi,
    ...(extra?.contra ? { contra: true } : {}),
    ...(extra?.total ? { total: true } : {}),
    rules,
  });

  const allIs: readonly ResolvedIntlStatementLine[] = [
    isLine('revenue', revenueRules),
    isLine('sales_deductions', salesDeductionsRules, { contra: true }),
    isLine('net_revenue', netRevenueRules, { total: true }),
    isLine('cost_of_goods_sold', cogsRules),
    isLine('gross_profit', grossProfitRules, { total: true }),
    isLine('selling_expense', sellingRules),
    isLine('admin_expense', adminRules),
    isLine('other_operating_expense', otherOpRules),
    isLine('total_operating_expenses', totalOpExRules, { total: true }),
    isLine('operating_income', operatingIncomeRules, { total: true }),
    isLine('finance_income', financeIncomeRules),
    isLine('fx_gain', fxGainRules),
    isLine('finance_expense', financeExpenseRules),
    isLine('fx_loss', fxLossRules),
    isLine('net_finance_and_fx', netFinanceAndFxRules, { total: true }),
    isLine('other_income', otherIncomeRules),
    isLine('other_expense', otherExpenseRules),
    isLine('net_other_income', netOtherIncomeRules, { total: true }),
    isLine('profit_before_tax', profitBeforeTaxRules, { total: true }),
    isLine('income_tax_expense', incomeTaxRules),
    isLine('net_income', netIncomeRules, { total: true }),
  ];

  return allIs.find((item) => item.code === code) ?? null;
}

export function buildInternationalBalanceSheet(
  regime: InternationalAccountingRegime,
  balances: ReadonlyArray<IntlAccountBalance>,
  options: BuildIntlStatementOptions = {},
): InternationalBalanceSheet {
  assertInternationalRegime(regime);
  const currency = normalizeCurrency(options.currency);
  const labels = INTL_STATEMENT_LABELS[regime].balanceSheet;
  const seedNames = seedNameMap(regime);
  const {
    arCodes,
    apCodes,
    cashCodes,
    shortTermInvCodes,
    allowanceArCodes,
    otherReceivablesCodes,
    vatInputCodes,
    inventoryCodes,
    inventoryProvCodes,
    prepaidDepositCodes,
    fixedAssetCodes,
    accumDepCodes,
    intangibleCodes,
    accumAmortCodes,
    cipCodes,
    accruedCodes,
    payrollCodes,
    taxPayableCodes,
    unearnedCodes,
    custDepositCodes,
    otherPayableCodes,
    stLoanCodes,
    ltLoanCodes,
    shareCapitalCodes,
    retainedEarningsCodes,
    currentYearEarningsCodes,
    fxReserveCodes,
  } = balanceSheetRoleCodes(regime);
  const aggregated = aggregateBalances(balances, [...arCodes, ...apCodes]);
  const consumed = new Set<string>();

  const currentAssetSpecs: BalanceSheetLineSpec[] = [
    { key: 'cash_and_equivalents', match: (b) => matchesAnyPrefix(b.accountCode, cashCodes), side: 'netDebit', accountCodes: cashCodes },
    {
      key: 'short_term_investments',
      match: (b) => matchesAnyPrefix(b.accountCode, shortTermInvCodes),
      side: 'netDebit',
      accountCodes: shortTermInvCodes,
      seedRoleForEnLabel: 'short_term_investments',
    },
    {
      key: 'accounts_receivable',
      match: (b) => matchesAnyPrefix(b.accountCode, arCodes) && b.netDebit.greaterThanOrEqualTo(0),
      side: 'netDebit',
      accountCodes: arCodes,
      seedRoleForEnLabel: 'accounts_receivable',
    },
    {
      key: 'allowance_doubtful_accounts',
      match: (b) => matchesAnyPrefix(b.accountCode, allowanceArCodes),
      side: 'netDebit',
      contra: true,
      accountCodes: allowanceArCodes,
      seedRoleForEnLabel: 'allowance_doubtful_accounts',
    },
    { key: 'other_receivables', match: (b) => matchesAnyPrefix(b.accountCode, otherReceivablesCodes), side: 'netDebit', accountCodes: otherReceivablesCodes },
    {
      key: 'vat_input',
      match: (b) => matchesAnyPrefix(b.accountCode, vatInputCodes),
      side: 'netDebit',
      accountCodes: vatInputCodes,
      seedRoleForEnLabel: 'vat_input',
    },
    { key: 'inventory', match: (b) => matchesAnyPrefix(b.accountCode, inventoryCodes), side: 'netDebit', accountCodes: inventoryCodes },
    {
      key: 'inventory_provision',
      match: (b) => matchesAnyPrefix(b.accountCode, inventoryProvCodes),
      side: 'netDebit',
      contra: true,
      accountCodes: inventoryProvCodes,
      seedRoleForEnLabel: 'inventory_provision',
    },
    {
      key: 'prepaid_and_deposits',
      match: (b) =>
        matchesAnyPrefix(b.accountCode, prepaidDepositCodes) ||
        (matchesAnyPrefix(b.accountCode, apCodes) && b.netDebit.greaterThan(0)),
      side: 'netDebit',
      accountCodes: prepaidDepositCodes,
    },
    { key: 'other_current_assets', match: (b) => /^1[0-4]/.test(b.accountCode) && !matchesAnyPrefix(b.accountCode, arCodes), side: 'netDebit' },
  ];

  const nonCurrentAssetSpecs: BalanceSheetLineSpec[] = [
    {
      key: 'fixed_assets',
      match: (b) => matchesAnyPrefix(b.accountCode, fixedAssetCodes),
      side: 'netDebit',
      accountCodes: fixedAssetCodes,
      seedRoleForEnLabel: 'fixed_assets',
    },
    {
      key: 'accumulated_depreciation',
      match: (b) => matchesAnyPrefix(b.accountCode, accumDepCodes),
      side: 'netDebit',
      contra: true,
      accountCodes: accumDepCodes,
      seedRoleForEnLabel: 'accumulated_depreciation',
    },
    {
      key: 'intangible_assets',
      match: (b) => matchesAnyPrefix(b.accountCode, intangibleCodes),
      side: 'netDebit',
      accountCodes: intangibleCodes,
      seedRoleForEnLabel: 'intangible_assets',
    },
    {
      key: 'accumulated_amortization',
      match: (b) => matchesAnyPrefix(b.accountCode, accumAmortCodes),
      side: 'netDebit',
      contra: true,
      accountCodes: accumAmortCodes,
      seedRoleForEnLabel: 'accumulated_amortization',
    },
    {
      key: 'construction_in_progress',
      match: (b) => matchesAnyPrefix(b.accountCode, cipCodes),
      side: 'netDebit',
      accountCodes: cipCodes,
      seedRoleForEnLabel: 'construction_in_progress',
    },
    { key: 'other_non_current_assets', match: (b) => /^1[5-9]/.test(b.accountCode), side: 'netDebit' },
  ];

  const currentLiabilitySpecs: BalanceSheetLineSpec[] = [
    {
      key: 'accounts_payable',
      match: (b) => matchesAnyPrefix(b.accountCode, apCodes) && b.netCredit.greaterThanOrEqualTo(0),
      side: 'netCredit',
      accountCodes: apCodes,
      seedRoleForEnLabel: 'accounts_payable',
    },
    {
      key: 'accrued_expenses',
      match: (b) => matchesAnyPrefix(b.accountCode, accruedCodes),
      side: 'netCredit',
      accountCodes: accruedCodes,
      seedRoleForEnLabel: 'accrued_expenses',
    },
    { key: 'payroll_and_benefits_payable', match: (b) => matchesAnyPrefix(b.accountCode, payrollCodes), side: 'netCredit', accountCodes: payrollCodes },
    { key: 'tax_payable', match: (b) => matchesAnyPrefix(b.accountCode, taxPayableCodes), side: 'netCredit', accountCodes: taxPayableCodes },
    {
      key: 'unearned_revenue',
      match: (b) => matchesAnyPrefix(b.accountCode, unearnedCodes),
      side: 'netCredit',
      accountCodes: unearnedCodes,
      seedRoleForEnLabel: 'unearned_revenue',
    },
    {
      key: 'customer_deposits',
      match: (b) =>
        matchesAnyPrefix(b.accountCode, custDepositCodes) ||
        (matchesAnyPrefix(b.accountCode, arCodes) && b.netCredit.greaterThan(0)),
      side: 'netCredit',
      accountCodes: custDepositCodes,
      seedRoleForEnLabel: 'security_deposits_received',
    },
    {
      key: 'short_term_loans',
      match: (b) => matchesAnyPrefix(b.accountCode, stLoanCodes),
      side: 'netCredit',
      accountCodes: stLoanCodes,
      seedRoleForEnLabel: 'short_term_loans',
    },
    {
      key: 'other_current_liabilities',
      match: (b) => matchesAnyPrefix(b.accountCode, otherPayableCodes) || /^2[0-4]/.test(b.accountCode),
      side: 'netCredit',
      accountCodes: otherPayableCodes,
    },
  ];

  const nonCurrentLiabilitySpecs: BalanceSheetLineSpec[] = [
    {
      key: 'long_term_loans',
      match: (b) => matchesAnyPrefix(b.accountCode, ltLoanCodes),
      side: 'netCredit',
      accountCodes: ltLoanCodes,
      seedRoleForEnLabel: 'long_term_loans',
    },
    { key: 'other_non_current_liabilities', match: (b) => /^2[5-9]/.test(b.accountCode), side: 'netCredit' },
  ];

  const equitySpecs: BalanceSheetLineSpec[] = [
    {
      key: 'share_capital',
      match: (b) => matchesAnyPrefix(b.accountCode, shareCapitalCodes),
      side: 'netCredit',
      accountCodes: shareCapitalCodes,
    },
    {
      key: 'additional_paid_in_capital',
      match: (b) => /^30[1-9]/.test(b.accountCode),
      side: 'netCredit',
    },
    {
      key: 'retained_earnings',
      match: (b) => matchesAnyPrefix(b.accountCode, retainedEarningsCodes),
      side: 'netCredit',
      accountCodes: retainedEarningsCodes,
      seedRoleForEnLabel: 'retained_earnings',
    },
    {
      key: 'current_period_net_income',
      match: (b) => matchesAnyPrefix(b.accountCode, currentYearEarningsCodes) || /^[4-8]/.test(b.accountCode),
      side: 'netCredit',
      accountCodes: currentYearEarningsCodes,
    },
    {
      key: 'reserves_and_drawings',
      match: (b) => matchesAnyPrefix(b.accountCode, fxReserveCodes) || b.accountCode.startsWith('3'),
      side: 'netCredit',
      accountCodes: fxReserveCodes,
    },
  ];

  const currentAssetsEval = evaluateSection(
    'current_assets',
    labels.currentAssets,
    currentAssetSpecs,
    aggregated,
    labels.lines,
    seedNames,
    consumed,
  );
  const nonCurrentAssetsEval = evaluateSection(
    'non_current_assets',
    labels.nonCurrentAssets,
    nonCurrentAssetSpecs,
    aggregated,
    labels.lines,
    seedNames,
    consumed,
  );
  const currentLiabilitiesEval = evaluateSection(
    'current_liabilities',
    labels.currentLiabilities,
    currentLiabilitySpecs,
    aggregated,
    labels.lines,
    seedNames,
    consumed,
  );
  const nonCurrentLiabilitiesEval = evaluateSection(
    'non_current_liabilities',
    labels.nonCurrentLiabilities,
    nonCurrentLiabilitySpecs,
    aggregated,
    labels.lines,
    seedNames,
    consumed,
  );
  const equityEval = evaluateSection(
    'equity',
    labels.equity,
    equitySpecs,
    aggregated,
    labels.lines,
    seedNames,
    consumed,
  );

  const totalAssets = currentAssetsEval.total.plus(nonCurrentAssetsEval.total);
  const totalLiabilities = currentLiabilitiesEval.total.plus(nonCurrentLiabilitiesEval.total);
  const totalEquity = equityEval.total;
  const totalLiabilitiesAndEquity = totalLiabilities.plus(totalEquity);
  const diff = totalAssets.minus(totalLiabilitiesAndEquity);

  const unmapped: UnmappedBalance[] = [];
  for (const balance of aggregated) {
    if (consumed.has(balanceKey(balance)) || balance.netDebit.isZero()) continue;
    unmapped.push({
      accountCode: balance.accountCode,
      partyId: balance.partyId,
      amount: canonical(balance.netDebit),
    });
  }

  return {
    regime,
    titleEn: labels.title.en,
    titleVi: labels.title.vi,
    currency,
    currentAssets: currentAssetsEval.section,
    nonCurrentAssets: nonCurrentAssetsEval.section,
    totalAssets: canonical(totalAssets),
    currentLiabilities: currentLiabilitiesEval.section,
    nonCurrentLiabilities: nonCurrentLiabilitiesEval.section,
    totalLiabilities: canonical(totalLiabilities),
    equity: equityEval.section,
    totalEquity: canonical(totalEquity),
    totalLiabilitiesAndEquity: canonical(totalLiabilitiesAndEquity),
    balanced: diff.isZero(),
    diff: canonical(diff),
    unmapped,
    totalLabels: {
      totalAssets: labels.totalAssets,
      totalLiabilities: labels.totalLiabilities,
      totalEquity: labels.totalEquity,
      totalLiabilitiesAndEquity: labels.totalLiabilitiesAndEquity,
    },
  };
}

/**
 * Builds an International Income Statement / P&L / Statement of Comprehensive Income for US GAAP, UK GAAP, or IFRS for SMEs.
 *
 * Sign conventions:
 * - Revenue, Finance Income, FX Gain, and Other Income use netCredit (positive when credit > debit).
 * - Sales Deductions (contra-revenue) use netCredit so debit balances are negative and reduce Net Revenue directly:
 *   `netRevenue = revenue + salesDeductions`.
 * - Expense lines (COGS, Selling, Admin, Other Operating, Finance Expense, FX Loss, Other Expense, Income Tax)
 *   use netDebit (positive when debit > credit), so:
 *   `grossProfit = netRevenue - costOfGoodsSold`,
 *   `operatingIncome = grossProfit - totalOperatingExpenses`,
 *   `profitBeforeTax = operatingIncome + netFinanceAndFx + netOtherIncome`,
 *   `netIncome = profitBeforeTax - incomeTaxExpense`.
 */
export function buildInternationalIncomeStatement(
  regime: InternationalAccountingRegime,
  balances: ReadonlyArray<IntlAccountBalance>,
  options: BuildIntlStatementOptions = {},
): InternationalIncomeStatement {
  assertInternationalRegime(regime);
  const currency = normalizeCurrency(options.currency);
  const labels = INTL_STATEMENT_LABELS[regime].incomeStatement;
  const aggregated = aggregateBalances(balances);
  const consumed = new Set<string>();

  const pnlSummaryCode = accountFor(regime, 'pnl_summary');

  const sumRole = (role: AccountRole, side: 'netCredit' | 'netDebit'): DecimalValue => {
    const prefix = accountFor(regime, role);
    let total = money(0);
    for (const b of aggregated) {
      if (consumed.has(b.accountCode)) continue;
      if (!b.accountCode.startsWith(prefix)) continue;
      consumed.add(b.accountCode);
      total = total.plus(side === 'netCredit' ? b.netCredit : b.netDebit);
    }
    return total;
  };

  const revenue = sumRole('operating_revenue', 'netCredit');
  const salesDeductions = sumRole('sales_deductions', 'netCredit');
  const netRevenue = revenue.plus(salesDeductions);

  const costOfGoodsSold = sumRole('cost_of_goods_sold', 'netDebit');
  const grossProfit = netRevenue.minus(costOfGoodsSold);

  const sellingExpense = sumRole('selling_expense', 'netDebit');
  const adminExpense = sumRole('admin_expense', 'netDebit');
  const otherOperatingExpense = sumRole('operating_expense', 'netDebit');
  const totalOperatingExpenses = sellingExpense.plus(adminExpense).plus(otherOperatingExpense);
  const operatingIncome = grossProfit.minus(totalOperatingExpenses);

  const financeIncome = sumRole('finance_income', 'netCredit');
  const fxGain = sumRole('fx_gain', 'netCredit');
  const financeExpense = sumRole('finance_expense', 'netDebit');
  const fxLoss = sumRole('fx_loss', 'netDebit');
  const netFinanceAndFx = financeIncome.plus(fxGain).minus(financeExpense).minus(fxLoss);

  const otherIncome = sumRole('other_income', 'netCredit');
  const otherExpense = sumRole('other_expense', 'netDebit');
  const netOtherIncome = otherIncome.minus(otherExpense);

  const profitBeforeTax = operatingIncome.plus(netFinanceAndFx).plus(netOtherIncome);
  const incomeTaxExpense = sumRole('income_tax_expense', 'netDebit');
  const netIncome = profitBeforeTax.minus(incomeTaxExpense);

  const unmapped: UnmappedBalance[] = [];
  for (const b of aggregated) {
    if (consumed.has(b.accountCode)) continue;
    if (b.accountCode.startsWith(pnlSummaryCode)) continue;
    if (!/^[4-8]/.test(b.accountCode)) continue;
    if (b.netDebit.isZero()) continue;
    unmapped.push({
      accountCode: b.accountCode,
      partyId: null,
      amount: canonical(b.netDebit),
    });
  }

  const line = (
    key: keyof IntlStatementLabels['incomeStatement']['lines'],
    value: DecimalValue,
    extra?: { contra?: boolean; total?: boolean; accountCodes?: readonly string[] },
  ): IntlReportLine => ({
    key,
    labelEn: labels.lines[key].en,
    labelVi: labels.lines[key].vi,
    amount: canonical(value),
    ...(extra?.contra ? { contra: true } : {}),
    ...(extra?.total ? { total: true } : {}),
    ...(extra?.accountCodes ? { accountCodes: extra.accountCodes } : {}),
  });

  const lines: IntlReportLine[] = [
    line('revenue', revenue, { accountCodes: [accountFor(regime, 'operating_revenue')] }),
    line('sales_deductions', salesDeductions, { contra: true, accountCodes: [accountFor(regime, 'sales_deductions')] }),
    line('net_revenue', netRevenue, { total: true }),
    line('cost_of_goods_sold', costOfGoodsSold, { accountCodes: [accountFor(regime, 'cost_of_goods_sold')] }),
    line('gross_profit', grossProfit, { total: true }),
    line('selling_expense', sellingExpense, { accountCodes: [accountFor(regime, 'selling_expense')] }),
    line('admin_expense', adminExpense, { accountCodes: [accountFor(regime, 'admin_expense')] }),
    line('other_operating_expense', otherOperatingExpense, { accountCodes: [accountFor(regime, 'operating_expense')] }),
    line('total_operating_expenses', totalOperatingExpenses, { total: true }),
    line('operating_income', operatingIncome, { total: true }),
    line('finance_income', financeIncome, { accountCodes: [accountFor(regime, 'finance_income')] }),
    line('fx_gain', fxGain, { accountCodes: [accountFor(regime, 'fx_gain')] }),
    line('finance_expense', financeExpense, { accountCodes: [accountFor(regime, 'finance_expense')] }),
    line('fx_loss', fxLoss, { accountCodes: [accountFor(regime, 'fx_loss')] }),
    line('net_finance_and_fx', netFinanceAndFx, { total: true }),
    line('other_income', otherIncome, { accountCodes: [accountFor(regime, 'other_income')] }),
    line('other_expense', otherExpense, { accountCodes: [accountFor(regime, 'other_expense')] }),
    line('net_other_income', netOtherIncome, { total: true }),
    line('profit_before_tax', profitBeforeTax, { total: true }),
    line('income_tax_expense', incomeTaxExpense, { accountCodes: [accountFor(regime, 'income_tax_expense')] }),
    line('net_income', netIncome, { total: true }),
  ];

  return {
    regime,
    titleEn: labels.title.en,
    titleVi: labels.title.vi,
    currency,
    lines,
    revenue: canonical(revenue),
    salesDeductions: canonical(salesDeductions),
    netRevenue: canonical(netRevenue),
    costOfGoodsSold: canonical(costOfGoodsSold),
    grossProfit: canonical(grossProfit),
    sellingExpense: canonical(sellingExpense),
    adminExpense: canonical(adminExpense),
    otherOperatingExpense: canonical(otherOperatingExpense),
    totalOperatingExpenses: canonical(totalOperatingExpenses),
    operatingIncome: canonical(operatingIncome),
    financeIncome: canonical(financeIncome),
    fxGain: canonical(fxGain),
    financeExpense: canonical(financeExpense),
    fxLoss: canonical(fxLoss),
    netFinanceAndFx: canonical(netFinanceAndFx),
    otherIncome: canonical(otherIncome),
    otherExpense: canonical(otherExpense),
    netOtherIncome: canonical(netOtherIncome),
    profitBeforeTax: canonical(profitBeforeTax),
    incomeTaxExpense: canonical(incomeTaxExpense),
    netIncome: canonical(netIncome),
    unmapped,
  };
}

type CashFlowBucketKey =
  | 'op_receipts_customers'
  | 'op_payments_suppliers'
  | 'op_payments_employees'
  | 'op_interest_paid'
  | 'op_interest_dividends_received'
  | 'op_income_tax_paid'
  | 'op_other_receipts'
  | 'op_other_payments'
  | 'inv_purchase_ppe_intangibles'
  | 'inv_proceeds_ppe_intangibles'
  | 'inv_purchase_investments'
  | 'inv_proceeds_investments'
  | 'inv_interest_dividends_received'
  | 'fin_proceeds_equity'
  | 'fin_repayment_equity'
  | 'fin_proceeds_borrowings'
  | 'fin_repayment_borrowings'
  | 'fin_dividends_paid'
  | 'fx_effect_on_cash';

// ASC 230-10-45-16 requires interest and dividends received in operating cash flows under US GAAP;
// FRS 102 and IFRS for SMEs allow presenting them under investing activities.
function operatingCfKeysFor(regime: InternationalAccountingRegime): readonly CashFlowBucketKey[] {
  if (regime === 'us_gaap') {
    return [
      'op_receipts_customers',
      'op_payments_suppliers',
      'op_payments_employees',
      'op_interest_paid',
      'op_interest_dividends_received',
      'op_income_tax_paid',
      'op_other_receipts',
      'op_other_payments',
    ];
  }
  return [
    'op_receipts_customers',
    'op_payments_suppliers',
    'op_payments_employees',
    'op_interest_paid',
    'op_income_tax_paid',
    'op_other_receipts',
    'op_other_payments',
  ];
}

function investingCfKeysFor(regime: InternationalAccountingRegime): readonly CashFlowBucketKey[] {
  if (regime === 'us_gaap') {
    return [
      'inv_purchase_ppe_intangibles',
      'inv_proceeds_ppe_intangibles',
      'inv_purchase_investments',
      'inv_proceeds_investments',
    ];
  }
  return [
    'inv_purchase_ppe_intangibles',
    'inv_proceeds_ppe_intangibles',
    'inv_purchase_investments',
    'inv_proceeds_investments',
    'inv_interest_dividends_received',
  ];
}

const FINANCING_CF_KEYS: readonly CashFlowBucketKey[] = [
  'fin_proceeds_equity',
  'fin_repayment_equity',
  'fin_proceeds_borrowings',
  'fin_repayment_borrowings',
  'fin_dividends_paid',
];

interface EntryCashFlags {
  readonly hasPpe: boolean;
  readonly hasSales: boolean;
  readonly hasSupplier: boolean;
  readonly allNonCashAreFx: boolean;
}

function allocateCashWeights(
  weights: ReadonlyMap<CashFlowBucketKey, DecimalValue>,
  signedAmount: DecimalValue,
  fallbackKey: CashFlowBucketKey,
  totalWeight: DecimalValue,
  scale: number,
): Map<CashFlowBucketKey, DecimalValue> {
  const result = new Map<CashFlowBucketKey, DecimalValue>();
  if (signedAmount.isZero()) return result;
  if (weights.size === 0 || totalWeight.isZero()) {
    result.set(fallbackKey, signedAmount);
    return result;
  }
  if (weights.size === 1) {
    const singleKey = weights.keys().next().value as CashFlowBucketKey;
    result.set(singleKey, signedAmount);
    return result;
  }
  if (totalWeight.equals(signedAmount.abs())) {
    const sign = signedAmount.greaterThan(0) ? 1 : -1;
    for (const [key, weight] of weights) {
      result.set(key, weight.times(sign));
    }
    return result;
  }

  // Largest-remainder (Hamilton) allocation in integer minor units so the allocated shares
  // always sum to signedAmount exactly and never flip sign on sub-cent multi-way splits.
  const sign = signedAmount.greaterThan(0) ? 1 : -1;
  const absAmount = signedAmount.abs();
  const effScale = Math.max(scale, absAmount.decimalPlaces());
  const factor = new Decimal(10).pow(effScale);
  const totalUnits = absAmount.times(factor);
  const sorted = [...weights.entries()].sort((a, b) => b[1].comparedTo(a[1]) || a[0].localeCompare(b[0]));

  const items = sorted.map(([key, weight]) => {
    const exactUnits = totalUnits.times(weight).dividedBy(totalWeight);
    const floorUnits = exactUnits.floor();
    const remainder = exactUnits.minus(floorUnits);
    return { key, weight, units: floorUnits, remainder };
  });

  const sumFloor = items.reduce((sum, item) => sum.plus(item.units), money(0));
  let leftover = totalUnits.minus(sumFloor).toNumber();
  const byRemainder = [...items].sort(
    (a, b) => b.remainder.comparedTo(a.remainder) || b.weight.comparedTo(a.weight) || a.key.localeCompare(b.key),
  );
  for (let i = 0; i < byRemainder.length && leftover > 0; i++) {
    const item = byRemainder[i];
    if (!item) continue;
    item.units = item.units.plus(1);
    leftover -= 1;
  }

  for (const item of items) {
    result.set(item.key, item.units.dividedBy(factor).times(sign));
  }
  return result;
}

function createCashClassifier(regime: InternationalAccountingRegime) {
  const cashPrefixes = roleCodes(regime, ['cash_on_hand', 'bank_account', 'cash_in_transit']);
  const ppePrefixes = roleCodes(regime, ['fixed_assets', 'intangible_assets', 'construction_in_progress']);
  const investmentPrefixes = roleCodes(regime, ['short_term_investments']);
  const borrowingPrefixes = roleCodes(regime, ['short_term_loans', 'long_term_loans']);
  const customerPrefixes = roleCodes(regime, ['accounts_receivable', 'operating_revenue', 'sales_deductions', 'unearned_revenue']);
  const inventoryPrefixes = roleCodes(regime, [
    'inventory_merchandise',
    'inventory_raw_materials',
    'inventory_wip',
    'inventory_finished_goods',
  ]);
  const cogsCode = accountFor(regime, 'cost_of_goods_sold');
  const supplierPrefixes = roleCodes(regime, [
    'accounts_payable',
    'accrued_expenses',
    'inventory_merchandise',
    'inventory_raw_materials',
    'inventory_wip',
    'inventory_finished_goods',
    'prepaid_expenses',
    'cost_of_goods_sold',
    'selling_expense',
    'admin_expense',
    'operating_expense',
  ]);
  const employeePrefixes = roleCodes(regime, ['payroll_payable', 'social_insurance_payable', 'employee_advances']);
  const incomeTaxPrefixes = roleCodes(regime, ['income_tax_payable', 'income_tax_expense']);

  const vatInputCode = accountFor(regime, 'vat_input');
  const vatOutputCode = accountFor(regime, 'vat_output');
  const otherIncomeCode = accountFor(regime, 'other_income');
  const financeIncomeCode = accountFor(regime, 'finance_income');
  const financeExpenseCode = accountFor(regime, 'finance_expense');
  const fxGainCode = accountFor(regime, 'fx_gain');
  const fxLossCode = accountFor(regime, 'fx_loss');
  const fxReserveCode = accountFor(regime, 'fx_translation_reserve');
  const ownerEquityCode = accountFor(regime, 'owner_equity');
  const retainedEarningsCode = accountFor(regime, 'retained_earnings');
  const currentYearEarningsCode = accountFor(regime, 'current_year_earnings');

  const isCashAccount = (code: string): boolean => matchesAnyPrefix(code, cashPrefixes);
  const isCogsAccount = (code: string): boolean => code.startsWith(cogsCode);
  const isInventoryAccount = (code: string): boolean => matchesAnyPrefix(code, inventoryPrefixes);
  const isRealizedFxAccount = (code: string): boolean =>
    code.startsWith(fxGainCode) || code.startsWith(fxLossCode);
  const isAnyFxAccount = (code: string): boolean =>
    code.startsWith(fxReserveCode) || isRealizedFxAccount(code);

  const computeEntryFlags = (entryAccounts: ReadonlySet<string>): EntryCashFlags => {
    let hasPpe = false;
    let hasSales = false;
    let hasSupplier = false;
    let allNonCashAreFx = entryAccounts.size > 0;

    for (const code of entryAccounts) {
      if (!hasPpe && matchesAnyPrefix(code, ppePrefixes)) hasPpe = true;
      if (!hasSales && matchesAnyPrefix(code, customerPrefixes)) hasSales = true;
      if (!hasSupplier && matchesAnyPrefix(code, supplierPrefixes)) hasSupplier = true;
      if (allNonCashAreFx && !isAnyFxAccount(code)) allNonCashAreFx = false;
    }

    return { hasPpe, hasSales, hasSupplier, allNonCashAreFx };
  };

  const classify = (accountCode: string, isInflow: boolean, flags: EntryCashFlags): CashFlowBucketKey => {
    if (accountCode.startsWith(fxReserveCode)) return 'fx_effect_on_cash';
    if (isRealizedFxAccount(accountCode) && flags.allNonCashAreFx) return 'fx_effect_on_cash';

    // Investing and financing rules come first so tax/disposal lines paired with fixed assets stay in investing.
    if (isInflow) {
      if (
        accountCode.startsWith(ownerEquityCode) ||
        (accountCode.startsWith('3') &&
          !accountCode.startsWith(retainedEarningsCode) &&
          !accountCode.startsWith(currentYearEarningsCode))
      ) {
        return 'fin_proceeds_equity';
      }
      if (matchesAnyPrefix(accountCode, borrowingPrefixes)) return 'fin_proceeds_borrowings';
      if (matchesAnyPrefix(accountCode, ppePrefixes)) return 'inv_proceeds_ppe_intangibles';
      if ((accountCode.startsWith(otherIncomeCode) || accountCode.startsWith(vatOutputCode)) && flags.hasPpe) {
        return 'inv_proceeds_ppe_intangibles';
      }
      if (matchesAnyPrefix(accountCode, investmentPrefixes)) return 'inv_proceeds_investments';
    } else {
      if (accountCode.startsWith(retainedEarningsCode) || accountCode.startsWith(currentYearEarningsCode)) {
        return 'fin_dividends_paid';
      }
      if (accountCode.startsWith('3')) {
        return 'fin_repayment_equity';
      }
      if (matchesAnyPrefix(accountCode, borrowingPrefixes)) return 'fin_repayment_borrowings';
      if (matchesAnyPrefix(accountCode, ppePrefixes)) return 'inv_purchase_ppe_intangibles';
      if (accountCode.startsWith(vatInputCode) && flags.hasPpe) return 'inv_purchase_ppe_intangibles';
      if (matchesAnyPrefix(accountCode, investmentPrefixes)) return 'inv_purchase_investments';
    }

    // Operating classifications
    if (matchesAnyPrefix(accountCode, customerPrefixes)) return 'op_receipts_customers';
    if (accountCode.startsWith(vatOutputCode) && flags.hasSales) return 'op_receipts_customers';

    if (matchesAnyPrefix(accountCode, supplierPrefixes)) return 'op_payments_suppliers';
    if (accountCode.startsWith(vatInputCode) && (!isInflow || flags.hasSupplier)) return 'op_payments_suppliers';

    if (matchesAnyPrefix(accountCode, employeePrefixes)) return 'op_payments_employees';
    if (accountCode.startsWith(financeExpenseCode)) return 'op_interest_paid';
    if (accountCode.startsWith(financeIncomeCode)) {
      if (!isInflow) return 'op_other_payments';
      return regime === 'us_gaap' ? 'op_interest_dividends_received' : 'inv_interest_dividends_received';
    }
    if (matchesAnyPrefix(accountCode, incomeTaxPrefixes)) return 'op_income_tax_paid';

    return isInflow ? 'op_other_receipts' : 'op_other_payments';
  };

  return { isCashAccount, isCogsAccount, isInventoryAccount, isRealizedFxAccount, computeEntryFlags, classify };
}

/**
 * Builds an International Direct Cash Flow Statement for US GAAP, UK GAAP, or IFRS for SMEs.
 *
 * Outflows are signed negative so every section subtotal and `netChangeInCash` add linearly:
 * - `netChangeBeforeFx = operating.total + investing.total + financing.total`
 * - `netChangeInCash = netChangeBeforeFx + fxEffectOnCash`
 * - `closingCash = openingCash + netChangeInCash`
 * - `diff = actualClosingCash - closingCash` and `balanced = diff === "0"`.
 */
export function buildInternationalCashFlowDirect(
  regime: InternationalAccountingRegime,
  openingCash: Money,
  entries: ReadonlyArray<IntlCashFlowEntry>,
  options: BuildIntlCashFlowOptions = {},
): InternationalCashFlowDirect {
  assertInternationalRegime(regime);
  const currency = normalizeCurrency(options.currency);
  const scale = minorUnits(currency);
  const labels = INTL_STATEMENT_LABELS[regime].cashFlowDirect;
  const { isCashAccount, isCogsAccount, isInventoryAccount, isRealizedFxAccount, computeEntryFlags, classify } =
    createCashClassifier(regime);

  const buckets = new Map<CashFlowBucketKey, DecimalValue>();
  const addBucket = (key: CashFlowBucketKey, delta: DecimalValue): void => {
    buckets.set(key, (buckets.get(key) ?? money(0)).plus(delta));
  };

  const opening = parseDecimal(openingCash);
  let rawCashDelta = money(0);

  for (const entry of entries) {
    let origCashInflow = money(0);
    let origCashOutflow = money(0);
    const nonCash: Array<{ accountCode: string; origDebit: DecimalValue; origCredit: DecimalValue }> = [];
    const entryAccounts = new Set<string>();

    for (const line of entry.lines) {
      const code = line.accountCode.trim();
      const debit = parseDecimal(line.debit);
      const credit = parseDecimal(line.credit);
      const origDebit = entry.reversal ? credit : debit;
      const origCredit = entry.reversal ? debit : credit;
      if (isCashAccount(code)) {
        origCashInflow = origCashInflow.plus(origDebit);
        origCashOutflow = origCashOutflow.plus(origCredit);
        rawCashDelta = rawCashDelta.plus(debit).minus(credit);
      } else {
        entryAccounts.add(code);
        nonCash.push({ accountCode: code, origDebit, origCredit });
      }
    }

    if (entryAccounts.size === 0) continue;

    // Explicit FX revaluation vouchers (e.g. combined cash + AR/AP period-end FX revaluation)
    // route their entire net cash effect to fx_effect_on_cash.
    if (entry.fxRevaluation) {
      const netCashEffect = origCashInflow.minus(origCashOutflow).times(entry.reversal ? -1 : 1);
      if (!netCashEffect.isZero()) {
        addBucket('fx_effect_on_cash', netCashEffect);
      }
      continue;
    }

    // Net non-cash COGS/inventory pairs (e.g. Dr 5000 / Cr 1200 in combined cash-sale+COGS vouchers,
    // or Dr 1200 / Cr 5000 in cash sales-return vouchers) before computing cash flow weights so
    // non-cash inventory reductions never distort customer receipt vs supplier payment weights.
    const nonCashNets = nonCash.map((line) => ({
      accountCode: line.accountCode,
      netCredit: line.origCredit.minus(line.origDebit),
    }));
    let cogsDebit = money(0);
    let invCredit = money(0);
    let cogsCredit = money(0);
    let invDebit = money(0);
    for (const item of nonCashNets) {
      if (isCogsAccount(item.accountCode)) {
        if (item.netCredit.lessThan(0)) cogsDebit = cogsDebit.plus(item.netCredit.negated());
        else if (item.netCredit.greaterThan(0)) cogsCredit = cogsCredit.plus(item.netCredit);
      } else if (isInventoryAccount(item.accountCode)) {
        if (item.netCredit.greaterThan(0)) invCredit = invCredit.plus(item.netCredit);
        else if (item.netCredit.lessThan(0)) invDebit = invDebit.plus(item.netCredit.negated());
      }
    }
    const saleCogsOffset = Decimal.min(cogsDebit, invCredit);
    if (saleCogsOffset.greaterThan(0)) {
      let remCogs = saleCogsOffset;
      let remInv = saleCogsOffset;
      for (const item of nonCashNets) {
        if (remCogs.greaterThan(0) && isCogsAccount(item.accountCode) && item.netCredit.lessThan(0)) {
          const take = Decimal.min(remCogs, item.netCredit.negated());
          item.netCredit = item.netCredit.plus(take);
          remCogs = remCogs.minus(take);
        } else if (remInv.greaterThan(0) && isInventoryAccount(item.accountCode) && item.netCredit.greaterThan(0)) {
          const take = Decimal.min(remInv, item.netCredit);
          item.netCredit = item.netCredit.minus(take);
          remInv = remInv.minus(take);
        }
      }
    }
    const returnCogsOffset = Decimal.min(cogsCredit, invDebit);
    if (returnCogsOffset.greaterThan(0)) {
      let remCogs = returnCogsOffset;
      let remInv = returnCogsOffset;
      for (const item of nonCashNets) {
        if (remCogs.greaterThan(0) && isCogsAccount(item.accountCode) && item.netCredit.greaterThan(0)) {
          const take = Decimal.min(remCogs, item.netCredit);
          item.netCredit = item.netCredit.minus(take);
          remCogs = remCogs.minus(take);
        } else if (remInv.greaterThan(0) && isInventoryAccount(item.accountCode) && item.netCredit.lessThan(0)) {
          const take = Decimal.min(remInv, item.netCredit.negated());
          item.netCredit = item.netCredit.plus(take);
          remInv = remInv.minus(take);
        }
      }
    }

    const activeAccounts = new Set<string>();
    for (const item of nonCashNets) {
      if (!item.netCredit.isZero()) activeAccounts.add(item.accountCode);
    }
    const flags = computeEntryFlags(activeAccounts.size > 0 ? activeAccounts : entryAccounts);
    const creditWeights = new Map<CashFlowBucketKey, DecimalValue>();
    const debitWeights = new Map<CashFlowBucketKey, DecimalValue>();
    let totalNonCashCredit = money(0);
    let totalNonCashDebit = money(0);
    const deferredFxCredits: DecimalValue[] = [];
    const deferredFxDebits: DecimalValue[] = [];

    for (const line of nonCashNets) {
      const netCredit = line.netCredit;
      if (netCredit.greaterThan(0)) {
        if (!flags.allNonCashAreFx && isRealizedFxAccount(line.accountCode)) {
          deferredFxCredits.push(netCredit);
        } else {
          const key = classify(line.accountCode, true, flags);
          creditWeights.set(key, (creditWeights.get(key) ?? money(0)).plus(netCredit));
        }
        totalNonCashCredit = totalNonCashCredit.plus(netCredit);
      } else if (netCredit.lessThan(0)) {
        const netDebit = netCredit.negated();
        if (!flags.allNonCashAreFx && isRealizedFxAccount(line.accountCode)) {
          deferredFxDebits.push(netDebit);
        } else {
          const key = classify(line.accountCode, false, flags);
          debitWeights.set(key, (debitWeights.get(key) ?? money(0)).plus(netDebit));
        }
        totalNonCashDebit = totalNonCashDebit.plus(netDebit);
      }
    }

    const dominantKey = (map: ReadonlyMap<CashFlowBucketKey, DecimalValue>): CashFlowBucketKey | undefined => {
      let bestKey: CashFlowBucketKey | undefined;
      let bestWeight = money(0);
      for (const [k, w] of map) {
        if (bestKey === undefined || w.greaterThan(bestWeight)) {
          bestKey = k;
          bestWeight = w;
        }
      }
      return bestKey;
    };

    if (deferredFxCredits.length > 0) {
      // Only attribute deferred FX to a non-FX counterpart on the SAME side; when the credit side
      // has only FX lines (e.g. combined cash + AR revaluation Dr 1010, Dr 1100 / Cr 7050), it is fx_effect_on_cash.
      const targetKey = dominantKey(creditWeights) ?? 'fx_effect_on_cash';
      for (const amt of deferredFxCredits) {
        creditWeights.set(targetKey, (creditWeights.get(targetKey) ?? money(0)).plus(amt));
      }
    }
    if (deferredFxDebits.length > 0) {
      const targetKey = dominantKey(debitWeights) ?? 'fx_effect_on_cash';
      for (const amt of deferredFxDebits) {
        debitWeights.set(targetKey, (debitWeights.get(targetKey) ?? money(0)).plus(amt));
      }
    }

    // Separate inflows and outflows so internal transfers between 1000/1010/1020 cancel cleanly
    // while gross receipts and payments remain distinct.
    const inflowAmount = Decimal.min(origCashInflow, totalNonCashCredit);
    const outflowAmount = Decimal.min(origCashOutflow, totalNonCashDebit);
    const revSign = entry.reversal ? -1 : 1;

    for (const [key, amt] of allocateCashWeights(
      creditWeights,
      inflowAmount.times(revSign),
      'op_other_receipts',
      totalNonCashCredit,
      scale,
    )) {
      addBucket(key, amt);
    }
    for (const [key, amt] of allocateCashWeights(
      debitWeights,
      outflowAmount.times(-revSign),
      'op_other_payments',
      totalNonCashDebit,
      scale,
    )) {
      addBucket(key, amt);
    }
  }

  const buildCfSection = (
    sectionKey: string,
    sectionLabel: BilingualLabel,
    keys: readonly CashFlowBucketKey[],
  ): { section: IntlReportSection; total: DecimalValue } => {
    const lines: IntlReportLine[] = [];
    let total = money(0);
    for (const key of keys) {
      const val = buckets.get(key) ?? money(0);
      total = total.plus(val);
      lines.push({
        key,
        labelEn: labels.lines[key].en,
        labelVi: labels.lines[key].vi,
        amount: canonical(val),
      });
    }
    return {
      section: {
        key: sectionKey,
        labelEn: sectionLabel.en,
        labelVi: sectionLabel.vi,
        lines,
        total: canonical(total),
      },
      total,
    };
  };

  const operatingEval = buildCfSection('operating', labels.operating, operatingCfKeysFor(regime));
  const investingEval = buildCfSection('investing', labels.investing, investingCfKeysFor(regime));
  const financingEval = buildCfSection('financing', labels.financing, FINANCING_CF_KEYS);

  const fxEffect = buckets.get('fx_effect_on_cash') ?? money(0);
  const netChangeBeforeFx = operatingEval.total.plus(investingEval.total).plus(financingEval.total);
  const netChangeInCash = netChangeBeforeFx.plus(fxEffect);
  const closing = opening.plus(netChangeInCash);
  const actualClosing =
    options.actualClosingCash !== undefined ? parseDecimal(options.actualClosingCash) : opening.plus(rawCashDelta);
  const diff = actualClosing.minus(closing);

  const summaryLines: IntlReportLine[] = [
    {
      key: 'fx_effect_on_cash',
      labelEn: labels.lines.fx_effect_on_cash.en,
      labelVi: labels.lines.fx_effect_on_cash.vi,
      amount: canonical(fxEffect),
    },
    {
      key: 'net_change_in_cash',
      labelEn: labels.lines.net_change_in_cash.en,
      labelVi: labels.lines.net_change_in_cash.vi,
      amount: canonical(netChangeInCash),
      total: true,
    },
    {
      key: 'opening_cash',
      labelEn: labels.lines.opening_cash.en,
      labelVi: labels.lines.opening_cash.vi,
      amount: canonical(opening),
    },
    {
      key: 'closing_cash',
      labelEn: labels.lines.closing_cash.en,
      labelVi: labels.lines.closing_cash.vi,
      amount: canonical(closing),
      total: true,
    },
  ];

  return {
    regime,
    method: 'direct',
    titleEn: labels.title.en,
    titleVi: labels.title.vi,
    currency,
    operating: operatingEval.section,
    investing: investingEval.section,
    financing: financingEval.section,
    fxEffectOnCash: canonical(fxEffect),
    netChangeBeforeFx: canonical(netChangeBeforeFx),
    netChangeInCash: canonical(netChangeInCash),
    openingCash: canonical(opening),
    closingCash: canonical(closing),
    actualClosingCash: canonical(actualClosing),
    balanced: diff.isZero(),
    diff: canonical(diff),
    summaryLines,
  };
}
