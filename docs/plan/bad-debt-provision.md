# Year-end bad-debt provision worksheet (#8159)

Ludy ages receivables by invoice (#6881, `modules/finance/src/aging.ts`, `receivable-review.ts`) and shows the 2293 balance (`modules/finance/src/domain/tt133-reports.ts`), but nothing proposed the provision. Slice 1 is a worksheet plus a draft entry: nothing is posted by the worksheet, and the entry goes through the existing general journal voucher proposal and approval (`finance.journal_voucher.record`, approved in the Inbox), so there is no new write path.

## What the rule says (read 2026-12-12)

| Point | Source | How it was read |
|---|---|---|
| Conditions, rates by months overdue, debts not yet due but doubtful, annual top-up or release, per-debt schedule | Circular 48/2019/TT-BTC Điều 6 khoản 1, khoản 2 điểm a and điểm c, khoản 3 | The original text of the circular on luatvietnam.vn (not a consolidated copy). Circular 24/2022/TT-BTC amends Điều 5 (securities), not Điều 6 |
| Rates (from the due date) | Điều 6 khoản 2 điểm a: 30% for 6 months to under 1 year, 50% for 1 to under 2 years, 70% for 2 to under 3 years, 100% for 3 years or more, nothing under 6 months | As above; matches `REFERENCE_PERCENT` of #6881 |
| Doubtful debt not yet due | Điều 6 khoản 2 điểm c: the business estimates the loss, up to the book value | As above; this is what the per-line override stands for |
| Top-up and release | Điều 6 khoản 3: at the time of the annual statements; required amount equal to the balance books nothing, higher is topped up to expense, lower is released and reduces the expense; kept per debt in a schedule | As above |
| Validity | Circular 48 in force from 10/10/2019 (Điều 8 khoản 1). Decision 1760/QĐ-BTC of 1/7/2026: it keeps applying from the 2025 corporate income tax period until replaced or repealed, and at the latest to 31/12/2026 | The decision was **not** read: only a press article (thoibaotaichinhvietnam.vn) |
| Entry Dr 642 / Cr 2293 (top-up), Dr 2293 / Cr 642 (release) | Chart of accounts of Circular 133/2016/TT-BTC and Circular 99/2025/TT-BTC (Phụ lục II, account 229, sub-account 2293) | **Secondary sources only**: MISA AMIS (amis.misa.vn, account 229 under TT99), ketoanleanh.edu.vn (account 229 under TT99), aztax.com.vn and hoatieu.vn (account 229 under TT133). The official TT99 PDF is encrypted and could not be opened, and the TT133 text itself was not reached, so no TT133 or TT99 article number is cited |

So the 642 and 2293 accounts of the entry rest on summaries by accounting sites, named above, until the accountant confirms them (#61).

## What slice 1 does

- `finance.bad_debt.provision` (read only, every role like `finance.aging`): the overdue invoices of #6881 (all of them up to the read's bound, else `truncated`), each with the table's share (dated rule: `source`, `validFrom` 2019-10-10, `validTo` 2026-12-31), the person's override (visible, one per invoice), the provision rounded half up to whole dong per line, the total required, the 2293 balance (credit less debit of the entity on the date) and the top-up or release.
- After `validTo` the worksheet still computes and warns: "Thông tư 48 chỉ áp dụng đến hết 31/12/2026; kiểm tra văn bản thay thế trước khi ghi sổ". The same words go in the memo of each line of the draft entry.
- The draft entry (`apps/app/src/lib/bad-debt-provision-voucher.ts`) fills the journal voucher form: Dr 642 / Cr 2293 for a top-up, Dr 2293 / Cr 642 for a release, dated the reporting date, description opening with the key `[bad-debt:YYYY-MM-DD]`. No entry is offered when the read was cut, nothing differs, an amount is not whole dong, or 2293 has a debit balance.
- Guard (`modules/finance/src/bad-debt-provision-entry.ts`, called at the request and at the approval in `journal-voucher.ts`), the same pattern as the FX revaluation (#6934): `BAD_DEBT_EXISTS` while an original voucher with the key and a 2293 line stands (no reversal dated on or before the reporting date), `BAD_DEBT_PENDING` while a proposal with the key waits or is approved and not run. It is TypeScript on the existing tables and an advisory lock, so there is no migration.
- No AI step: the worksheet is deterministic. A household does not see it.

## Points for the accountant (#61, none blocks slice 1)

Posted on #61: whether the TT48 rates also govern the book provision under TT133 and TT99 (TT99 is said to allow another method when more reliable), the release account, TT48's end date, households, counting from the original due date, debts not yet due, and foreign-currency receivables.

## Not in slice 1

The telecom and instalment-retail bands (Điều 6 khoản 2 điểm a, second part), listing a not-yet-due invoice (điểm c), writing a debt off against the provision (khoản 4), long-term receivables (TT99 line 216), tax deductibility, any AI step.
