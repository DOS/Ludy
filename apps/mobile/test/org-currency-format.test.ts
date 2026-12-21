// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  bookedInvoiceCurrency,
  formatOrgMoney,
  resolveOrgCurrency,
} from '../src/screens/approvals/format.ts';
import { formatBranchLaborVnd } from '../src/screens/hr/branch-coverage-model.ts';
import { formatCommissionMoney } from '../src/screens/hr/commission-model.ts';
import { formatExecutiveVnd } from '../src/screens/hr/ops-pulse-model.ts';
import { formatSignedVndDelta as formatPayrollCloseDelta } from '../src/screens/hr/payroll-close-model.ts';
import { formatSignedVndDelta as formatPayslipDelta } from '../src/screens/hr/payslips-model.ts';
import { formatOpeningBudgetRange, formatRecruitingWage } from '../src/screens/hr/recruiting-model.ts';

describe('mobile org baseCurrency formatting (#11156)', () => {
  it('resolves explicit item currency first, then org baseCurrency, then VND fallback', () => {
    expect(resolveOrgCurrency('EUR', 'USD')).toBe('EUR');
    expect(resolveOrgCurrency(null, 'USD')).toBe('USD');
    expect(resolveOrgCurrency('', 'sgd')).toBe('SGD');
    expect(resolveOrgCurrency(null, null)).toBe('VND');
  });

  it('formats org money and booked invoice currency using org baseCurrency', () => {
    expect(formatOrgMoney('1250.5', 'USD', 'en')).toBe('1,250.50 USD');
    expect(formatOrgMoney('500000', 'VND', 'vi')).toBe('500.000 ₫');
    expect(bookedInvoiceCurrency({ currency: 'EUR', foreign: { rate: '1.1' } }, 'USD')).toBe('USD');
    expect(bookedInvoiceCurrency({ currency: 'EUR', foreign: { rate: '27000' } })).toBe('VND');
    expect(bookedInvoiceCurrency({ currency: 'USD' }, 'EUR')).toBe('USD');
  });

  it('supports org baseCurrency across mobile HR formatting helpers while preserving VND defaults', () => {
    expect(formatPayslipDelta('150.5', 'en', 'USD')).toBe('+150.50 USD');
    expect(formatPayslipDelta('-50', 'en', 'USD')).toBe('-50 USD');
    expect(formatPayrollCloseDelta('200', 'en', 'EUR')).toBe('+200 EUR');
    expect(formatExecutiveVnd('4200', 'en', 'USD')).toBe('4,200 USD');
    expect(formatBranchLaborVnd('8500', 'en', 'SGD')).toBe('8,500 SGD');
    expect(formatCommissionMoney('320.5', 'en', 'USD')).toBe('320.50 USD');
    expect(formatRecruitingWage('5000', 'en', 'USD')).toBe('5,000 USD');
    expect(formatOpeningBudgetRange('4000', '6000', 'en', 'USD')).toBe('4,000 USD - 6,000 USD');
    // VND defaults remain unchanged for Vietnam orgs.
    expect(formatExecutiveVnd('1000000', 'vi')).toBe('1.000.000 ₫');
  });
});
