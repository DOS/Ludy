// SPDX-License-Identifier: AGPL-3.0-only
// Which cash accounts the count worksheet (kiểm quỹ, #8158 slice 1) offers. Circular 133/2016/TT-BTC Art. 12 khoản 2 gives 111 two level-2 accounts: 1111 (tiền Việt Nam) and 1112 (ngoại tệ). This slice counts
// dong only: 111 itself and 1111 with its sub-accounts. A foreign-currency or gold account needs a rate and its own count form (08b-TT, a question on #61), so the worksheet lists it and does not offer it.
export function isDongCashAccount(account: string): boolean {
  return account === '111' || account.startsWith('1111');
}
