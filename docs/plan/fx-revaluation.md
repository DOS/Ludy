# Year-end revaluation of foreign-currency balances (#6896)

Ludy books a foreign-currency invoice in VND at the rate of the transaction and books the exchange difference when it is settled (515 gain, 635 loss; `modules/finance/src/domain/foreign-currency.ts`). Nothing revalued the foreign-currency monetary balances still open at the reporting date. Slice 1 is a read-only worksheet: nothing is posted and nothing is stored. Posting the revaluation (and any reversal) is a later issue.

## What the rule says (read 2026-12-06)

Sources opened: the TT99 main text from the signed Ministry of Finance PDF (primary); TT99 Phụ lục II (account guidance, TK 413) and TT133 from full-text copies on LuatVietnam and CaseLaw (not the gazette: vbpl.vn and thuvienphapluat.vn answered 403 from the cloud network); the TT133 chart of accounts from a secondary site. The accountant confirms on #61 (the points below); until then the worksheet says "số liệu tạm".

| Question | TT133/2016/TT-BTC (small and medium enterprises) | TT99/2025/TT-BTC (from 2026-01-01) |
|---|---|---|
| Items revalued | Điều 52 khoản 1.5: cash, cash equivalents and term deposits in foreign currency; receivables and payables with a foreign-currency origin; loans; deposits and margins (đặt cọc, ký quỹ, ký cược) in foreign currency | Phụ lục II, TK 413, mục 1.3: cash, demand and term deposits, money in transit and other financial investments recovered in foreign currency; receivables and payables; loans; deposits and margins |
| Not revalued | Điều 52, 1.5.b: prepayments to suppliers and prepaid expenses; advances from customers and deferred revenue, all in foreign currency (with a firm-evidence exception for a prepayment the seller cannot honour) | TK 413, 1.3.b: the same, "chi phí chờ phân bổ" for prepaid expenses; and 1.5.1: foreign-currency receivables already provisioned as doubtful, wholly or in part |
| Rate | Điều 52, 1.4.1 and 1.4.2: one rate, the average transfer rate (the mean of the bank's buying and selling transfer rates) at the end of the period, of the commercial bank the business usually transacts with, chosen by the business; Điều 11 khoản 6 for foreign cash | TK 413, 1.5.1 and Điều 5.2.a: one rate, the average of the buying and selling transfer rates of the bank with the most transactions by frequency or value; for demand deposits the bank where the account is held; 1.5.3: rate and bank disclosed in the notes, applied consistently |
| Where the difference goes | Điều 52, 1.4.2: through 413, netted ("theo số thuần sau khi bù trừ số phát sinh bên Nợ và bên Có TK 413"), then closed to 515 (gain) or 635 (loss); 413 has no sub-account and no balance (khoản 3) | TK 413, 1.5.2 and 4.2: straight to 515 (gain) or 635 (loss), shown net on the income statement ("Nợ các TK 111, 128, 228, 131, 138, 331, 341 / Có TK 515"; the reverse for a loss); 413 only for 100% state-owned enterprises with pre-operation balances (4.3) |
| Reversal next period | Not stated | Not stated; 1.2.2.a implies none (the revalued rate becomes the book rate) |

**One rate for assets and liabilities.** The rule "buying rate for assets, selling rate for liabilities" is the older TT200 rule and is in neither text; the worksheet follows the texts.

## Points for the accountant (#61, none blocks slice 1)

1. The TT133 and TT99 Phụ lục II texts are full-text copies: confirm article numbers and wording against the gazette (the TT99 TK 413 text in the copy jumps from section 1 to 3).
2. TT133: one net amount per period for 515 or 635, or gross gain and gross loss shown apart (cash-flow line "chi tiết lãi / chi tiết lỗ")? The worksheet gives both.
3. TT133: reversal of the year-end entry at the start of the next period (for the later posting issue).
4. The provision exclusion exists in TT99 only; should it apply under TT133? Ludy does not know which receivables are provisioned, so the user leaves an invoice out.
5. TT99 1.5.1 has a drafting slip on demand deposits (the rate of the bank where the account is held is the evident meaning).
6. The item list wording differs by regime ("tương đương tiền" in TT133; "tiền đang chuyển" and "đầu tư tài chính khác thu hồi bằng ngoại tệ" in TT99).
7. TT133's own status (a replacement draft is reported, not opened) is to be rechecked before release; the corporate income tax treatment of an unrealised exchange difference is not in these texts and was not researched.

## What Ludy can and cannot know

- **Open foreign-currency invoices (131 sales, 331 purchases): from the books.** An entry counts by its latest revision dated on or before the reporting date, so an invoice or voucher revised after the date is read as it stood on it. `loadOpenForeignInvoices` answers "open now" (its settlements and the party's balance are read up to today, and a later void is not seen), so slice 1 has `loadOpenForeignInvoicesAsAt` (`modules/finance/src/fx-open-as-at.ts`), a separate function that reads the same rule on a date: posted on or before the date and not reversed by then, settled only by foreign-currency vouchers posted by then (the rule of `voucherActiveAsOfSql`, with the revision read as of the date), the party's 131 or 331 balance up to the date still positive, no supplier payment paid by then, no exactly-matching VND voucher posted by then. The existing function and the settlement flow are untouched.
- **Foreign cash and bank (111x, 112x), loans, deposits and margins: not in the ledger.** `journal_line` is VND only, `bank_line` has no currency and there is no foreign bank account. They are rows the user types (account, currency, foreign balance, book value; with no book value typed, the ledger's balance of the account on the date is used, which is right only for an account that holds one currency). Nothing is stored.

## Built (#6896, slice 1)

`finance.fx.revaluation` (read only, every role that reads the ledger; `modules/finance/src/fx-revaluation.ts`, pure rules in `domain/fx-revaluation.ts`): input a reporting date, an optional entity, one typed rate per currency (never fixed or fetched), the bank the rate is from (shown, never used in a calculation), the typed rows and the invoices to leave out; output the entity's regime and where the difference goes, one row per item (account, party or label, currency, foreign balance, VND book value, rate, revalued VND, difference, result `gain`, `loss`, `none` or `needs_rate`, excluded), gross gain, gross loss and net in VND per currency and in all, the number of rows waiting for a rate, whether the list was cut (500 open invoices per side), the list of what the rule leaves out, and `provisional: true`.

- An asset (accounts 1xx, 2xx) gains when the revalued amount is above its book value, a liability (3xx) when it is below. Revalued = foreign balance times rate, rounded half up to the dong. A currency with no rate gives no difference, is counted as needing one and is left out of every total, never guessed.
- A typed row on 131 or 331 is refused (they come from the invoices and would count twice), as is an account outside classes 1 to 3, two rates for one currency, an unknown currency, a book value with cents, and two rows that take the same ledger balance (an account twice, or an account and one of its sub-accounts) with no book value typed, which would count it twice. The ledger balances of all typed accounts come from one read of the entity's lines.
- The regime (`booksOn` on the date) decides only the words: TT133 through 413 netted then 515 or 635, TT99 straight to 515 or 635.
- The card on the year-end screen (`apps/app/src/components/fx-revaluation-card.tsx`, not shown for a household): the date (the last day of the year the checklist is for), the bank, one rate field per currency found, the typed rows, the table and the totals, the rule and its article, what the rule leaves out, and on its face "Bảng tính, chưa ghi sổ gì" with the provisional label.
- No migration, no AI part (the core works with AI off), no shared core. Later issue: post the revaluation as a journal voucher through the proposal flow (TT133: Dr or Cr 413 then the closing entry to 515 or 635; TT99: straight to 515 or 635), with a reversal only if the accountant says the rule needs one.
