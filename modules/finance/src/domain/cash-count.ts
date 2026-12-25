// SPDX-License-Identifier: AGPL-3.0-only
// Which cash accounts the count worksheet (kiểm quỹ, #8158 slice 1; Global COA parity, #12342) offers.
// - Vietnam TT133/TT99: Circular 133/2016/TT-BTC Art. 12 khoản 2 gives 111 two level-2 accounts: 1111 (tiền Việt Nam)
//   and 1112 (ngoại tệ). This slice counts dong only: 111 itself and 1111 with its sub-accounts. A foreign-currency
//   or gold account needs a rate and its own count form (08b-TT, a question on #61), so the worksheet lists it and
//   does not offer it.
// - International regimes (US GAAP, UK GAAP, IFRS for SMEs): Cash on Hand is 1000 and its 1000.* sub-accounts.
import { isInternationalRegime, type AccountingRegime } from '@ludy/kernel-contract';
import { accountFor } from './account-map.ts';

export const VN_CASH_SHORTAGE_ACCOUNT = '1381';
export const VN_CASH_SURPLUS_ACCOUNT = '3381';

export function isDongCashAccount(account: string): boolean {
  return account === '111' || account.startsWith('1111');
}

export function isInternationalCashAccount(account: string): boolean {
  return account === '1000' || account.startsWith('1000.');
}

export function cashCountAccountPrefix(regime: AccountingRegime): string {
  return accountFor(regime, 'cash_on_hand');
}

export function isSupportedCashCountAccount(account: string, regime: AccountingRegime): boolean {
  return isInternationalRegime(regime) ? isInternationalCashAccount(account) : isDongCashAccount(account);
}

// The default cash account offered when the entity has no cash entry yet.
// - International regimes (US GAAP, UK GAAP, IFRS for SMEs): 1000 (Cash on Hand).
// - Vietnam TT133: 1111 (level-2 VND cash account).
// - Vietnam TT99 and household businesses: 111 (no 1111 sub-account in TT99 chart).
export function defaultCashCountAccount(regime: AccountingRegime, legalEntityKind?: string | null): string {
  if (legalEntityKind === 'household') return '111';
  if (isInternationalRegime(regime)) return accountFor(regime, 'cash_on_hand');
  return regime === 'tt133' ? '1111' : '111';
}

export function cashCountSuspenseAccounts(regime: AccountingRegime): { readonly shortage: string; readonly surplus: string } {
  if (isInternationalRegime(regime)) {
    return {
      shortage: accountFor(regime, 'other_receivables'),
      surplus: accountFor(regime, 'other_payables'),
    };
  }
  return {
    shortage: VN_CASH_SHORTAGE_ACCOUNT,
    surplus: VN_CASH_SURPLUS_ACCOUNT,
  };
}
