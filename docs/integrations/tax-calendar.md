# Tax calendar per client (issue #921)

The multi-client home screen lists each client's recurring tax obligations, not only the VAT return. It shows:

- the next one, per client;
- a list across all clients of what is due in the next 30 days or overdue and not marked done, by due date.

A member marks an obligation done for a period, and it leaves the list.

- **Rules:** `packages/kernel-contract/src/tax-calendar.ts`, `TAX_RULES`. Each line gives:
  - the obligation and its frequency;
  - its year basis: the calendar, or the org's fiscal year;
  - the due-day rule;
  - the periods it covers;
  - its legal basis;
  - `confirmed`, false until the partner's accountant (#61) confirms the line.

  A change of the law is a change of this table. Unit tests: `packages/kernel-contract/test/tax-calendar.test.ts`.
- **What an org chose:** `ludy_kernel.tax_profile`, one row per org. Owners and admins set it in Settings, "Lịch thuế" (`kernel.tax_profile.save`, R1, audited). It holds:
  - the obligations that apply;
  - the PIT withholding frequency;
  - the last month of the fiscal year.

  The VAT return follows the VAT filing period chosen just above it (#318).
- **Done marks:** `ludy_kernel.tax_obligation_done`, at most one per obligation and period. Owners, admins and members mark an obligation done or take the mark back (`kernel.tax_obligation.done` and `.undo`, R1, audited). A period of another frequency is refused (`TAX_PERIOD_MISMATCH`).
- **Who sees the button (#1917):** each due row of `kernel.org.overview` lists its open legal entities with `canMark`, the server's answer to whether the reader may mark it done there. It applies the same rule as the mark: owners, admins and members for most obligations, and, for the VAT return with finance on, the filers of that entity. The Overview and the multi-client home show the button only where `canMark` is true. `kernel.tax_obligation.done` and `.undo` apply the same rule, so with finance on they refuse the VAT return to a member who is not a filer (`FORBIDDEN`).
- **The VAT return with finance on (#1400):** its mark goes through `finance.vat.return_mark` (owners and admins, and a chief accountant for the entity, #1508), which records the return as filed with [22], [25] and [43] (Ludy's own working when marked from the calendar) and writes the same done mark in the same transaction, so the next period's [22] starts from that [43]. See [htkk-01gtgt-xml.md](htkk-01gtgt-xml.md).
- **What the screen lists:** `kernel.org.overview` `taxDues`, read in each org's own context (`packages/kernel/src/tax-calendar.ts`). It holds:
  - what is due from today to 30 days ahead;
  - what is overdue and not marked done, back to the day the org first saved its calendar and at most a year.

  An org that just set its calendar is not shown a year of returns it filed elsewhere. Without a saved calendar, only the VAT return is listed.

## The table

A due date on a day off moves to the next working day (Decree 252/2026/NĐ-CP, Article 3(7), pages 7-8 of the signed text: when the last day of a filing or payment deadline falls on a day off, the last day is the working day right after it; before 2026-07-01 the Civil Code 2015, Article 148(5)). The date shown must never be later than the real one, because a late return is fined, so **a day counts as a day off only when the law or a notice we can cite says so** (issue #2143). `packages/kernel-contract/src/deadline-day.ts` counts: a Saturday or a Sunday (unless the year's file lists it as a day worked in exchange for another); the four fixed holidays of Labor Code 45/2019/QH14, Art. 112(1) (1 January, 30 April, 1 May, 2 September); and the days the year's file lists. The VAT return, the tax calendar and the household 01/CNKD date use the same function.

**The yearly files** are pure data, one per year, in `packages/kernel-contract/src/days-off/` (`2026.ts`, `2027.ts`), held to the schema `schema.ts` by `days-off.test.ts`. A file lists its `sources` (the document's number, issuer and date, and whether the project read the signed text or only a copy), its `days` (each with a `kind`: `statutory`, `compensatory`, `swapped` or `extra`, and the source that gives it) and its `workDays` (a Saturday worked in exchange for a swapped day off; a deadline on it is not moved). **A year with no file has only the fixed holidays and the weekend**: no Tết block and no make-up day is guessed, so a year whose notice is not out yet shows the earlier date, never a later one. The shared holiday list (`holidays.ts`, read by booking, interview windows, attendance, shift planning, the HR assistant and, together with the files, the unusual-entries control) keeps its Tết and Hùng Kings table as a default and is used neither for deadlines nor for the e-invoice cut-off.

**Who else reads which list (#6385).** A tax deadline reads every listed day (the tax authority is closed on all of them). The e-invoice cut-off, "the next working day" after a sale (`nextWorkingDay` in `modules/finance/src/domain/einvoice-draft.ts`), reads only the weekend, the fixed holidays and the days a file lists as `statutory`, never `compensatory`, `swapped` or `extra` days (a notice adds those for state offices and a business may work them; a rest-day make-up that Labor Code Art. 111(3) may make owed to employees is left out too, on the same safe side, and asked of the accountant), and counts a Saturday worked in exchange as working: a day counted off wrongly moves the cut-off later and lets a truly late invoice pass, while a day counted working wrongly only flags an invoice that was in time, which the person answers with a reason. Because the 2027 notice's split of its seven Tết days into the Labor Code's five and two make-up days is an inference (4 to 8 or 5 to 9 February), the file marks only 5 to 8 February as `statutory` and 4 February as `compensatory`: a tax deadline counts all of them. The unusual-entries control reads the widest list (the shared table plus every listed day), because it only asks a person to look. Booking, interview windows, attendance, shift planning and the HR assistant still read the shared table (`holidays.ts`); their rule waits for the notes-crm and HR lines on #6385. The accountant (#61) is asked to confirm which listed days bind a business.

**Each October**, add the next year's file: the Government agrees to the Tết and National Day days (a Government Office dispatch, for 2027 `10065/VPCP-KGVX` of 2026-10-02) and the Ministry of Home Affairs publishes its notice (for 2027 `11483/TB-BNV` of 2026-10-09, for 2026 `9441/TB-BNV` of 2025-10-16), about four months before Tết and covering the next September's National Day too. Write each day with its source, put the notice's number and date in `sources`, list the file in `days-off/index.ts` and add a test for the new dates. Add the days of a later notice the same way (30 April and 1 May, a Hùng Kings make-up day, a one-off day: for 2026 the one day of Ngày Văn hóa Việt Nam, dispatch `10065/VPCP-KGVX`). Which of the 2027 Tết days are the five statutory days and which the two make-up days is an inference (the notice names the span, 4 to 10 February 2027); only the span matters for a deadline. 1 May 2027 is a Saturday and its make-up Monday 3 May is not listed until its notice exists, so a deadline on 30 April 2027 is shown on Monday 3 May, one day earlier than it would be with the make-up day.

| Obligation | Frequency | Due | Legal basis (as recorded) |
|---|---|---|---|
| VAT return (`vat_return`) | month | 20th of the next month | Decree 252/2026/NĐ-CP, Art. 10(2), from 2026-07-01; before that Law 38/2019/QH14, Art. 44(1)(a) |
| | quarter | last day of the first month of the next quarter | Decree 252/2026/NĐ-CP, Art. 10(3); before that Law 38/2019/QH14, Art. 44(1)(b) |
| PIT withholding return (`pit_withholding`) | month or quarter, per the org | as the VAT return | Decree 252/2026/NĐ-CP, Art. 10(2) and (3); before that Law 38/2019/QH14, Art. 44(1) and Decree 126/2020/NĐ-CP, Art. 8 and 9 |
| Provisional CIT (`cit_provisional`, a payment) | quarter of the fiscal year, quarter began before 2026-07-01 | 30th of the first month of the next quarter | Law 38/2019/QH14, Art. 55(1) |
| | quarter of the fiscal year, quarter began on or after 2026-07-01 | last day of the first month of the next quarter | Decree 252/2026/NĐ-CP, Art. 24(2) |
| CIT finalization (`cit_finalization`) | fiscal year | last day of the third month after the fiscal year | Decree 252/2026/NĐ-CP, Art. 10(5)(a); before that Law 38/2019/QH14, Art. 44(2)(a) |
| PIT finalization (`pit_finalization`, the employer's) | calendar year | last day of the third month after the year | Decree 252/2026/NĐ-CP, Art. 10(5)(a); before that Law 38/2019/QH14, Art. 44(2)(a) |
| Annual financial statements (`financial_statements`) | fiscal year | 90 days after the fiscal year ends | Law 88/2015/QH13, Art. 29(3); Circular 99/2025/TT-BTC, Art. 25; Circular 133/2016/TT-BTC, Art. 80(1); Circular 58/2026/TT-BTC, Art. 10(1) for micro enterprises |
| Business license fee (`license_fee`) | calendar year, 2020 to 2025 | 30 January of the year | Decree 139/2016/NĐ-CP, Art. 6(3), amended by Decree 22/2020/NĐ-CP; abolished from 2026 by Resolution 198/2025/QH15 |

Law 108/2025/QH15 took effect on 2026-07-01 and replaced Law 38/2019/QH14; it leaves the filing deadlines to the Government, which set them in Decree 252/2026/NĐ-CP (Art. 10 and 24). Every date above is the same under both laws except the provisional CIT, which moved from the 30th to the last day of the month, so that obligation has a row per law, split by the first day of the quarter. A quarter that began before 2026-07-01 keeps the 30th even where its payment falls after the change: the earlier date, so the date shown is never later than the real one (the transition rule for it is not read). The 30 April deadline of Art. 10(5)(c) is for an individual who files their own wage-income finalization, not for an org, so it has no row. The Art. 24(3)(a) rule that four provisional quarters must reach 80% of the finalized tax is not modelled.

Read from the signed official text (Decree 252/2026/NĐ-CP, pages 21 and 48); the clauses of Art. 10 and 24 were checked on the page images. Law 88/2015/QH13, Circular 99/2025/TT-BTC and Circular 133/2016/TT-BTC were read once, from copies that are not the signed scan; Circular 58/2026/TT-BTC, Art. 10(1) twice.

How periods are named:

- A fiscal year is named by the calendar year it ends in. With the year ending in March, fiscal year 2027 runs from April 2026 to March 2027.
- Its quarters are numbered from its first month, so "2027-Q1" is April to June 2026.

## Not covered, and unconfirmed

- **Not covered:**
  - Extensions (gia hạn). A day off a notice has not given yet (a year whose notice is not out, a make-up day, 24 November 2027) is not counted.
  - Returns filed per event rather than per period (on cessation, on a change of ownership).
  - The obligations of household businesses.
- **Law 108/2025/QH15 (from 2026-07-01):** it replaces Law 38/2019/QH14 (see htkk-01gtgt-xml.md); the table cites Decree 252/2026/NĐ-CP for the periods from that date (see above). Whether the accountant reads the transition the same way is **unconfirmed**; that is question 1 below.
- **Every line is `confirmed: false`,** and the screen says the table is not confirmed yet.
- **Reminders (#6768):** `finance.tax_deadline.remind` (modules/finance/src/notifications.ts) tells the owners and admins 7 days before and on the day of each obligation that `taxDuesOf` still lists as not done, except the VAT return (its own notice is `finance.period_closing`, which also asks for the lock). One notice per obligation, period and day, from the hourly period-closing sweep that runs the pass once a day. The notice says the table is not confirmed while the rule's `confirmed` is false. A new obligation needs only its row in `TAX_RULES`.

## Questions for the partner's accountant

1. Do the deadlines above still hold for periods from July 2026 under Law 108/2025/QH15 and Circular 89/2026? Which articles should the table cite instead?
2. Is the provisional CIT due on the last day of the first month of the next quarter (Decree 252/2026/NĐ-CP, Art. 24(2)) for every client, including the second quarter of 2026? How do you track a client whose fiscal year is not the calendar year?
3. Is 90 days after the year end the right deadline for the financial statements of your clients (30 days for a sole proprietorship)? Do you treat it as the same day as the CIT finalization?
4. Should the calendar add other recurring obligations your clients have, such as the land rental fee, the environmental fee, or the statistics reports?
5. With the license fee abolished from 2026 (Resolution 198/2025/QH15), is there anything left to file for it?
6. When a public holiday falls on a Saturday (1 May 2027 is one), does the tax authority give the Monday as a compensatory day off, so that a deadline on 30 April 2027 is Tuesday 4 May? The code counts a make-up day only once a notice lists it (Labor Code Art. 111(3) makes it a worker's right; the Ministry's notices state the days), so until the notice for 30 April and 1 May 2027 exists the deadline is shown on Monday 3 May. Please confirm against the notice you use each year; the first three questions on #2143 (which schedule the tax authority follows, whether make-up days count, and 24 November) can only move a date earlier or confirm it.

## Household businesses (#6784 slice 1)

A household business (a legal entity of kind household) has its own calendar, `finance.household.tax_calendar`, shown on the Household screen. It does not use the org's obligation list above: the rows are chosen from the household's profile and the year's revenue, read from the ledger (account 511, the same source as S1a and 01/CNKD, entries before the first profile included because the thresholds are yearly figures). It is a calendar, never a filing: Ludy files nothing.

- **Rules:** `modules/finance/src/domain/household-calendar.ts` (pure; unit tests `modules/finance/test/household-calendar.test.ts`), query in `modules/finance/src/household-calendar.ts` (database tests `apps/kernel/test/finance-household-calendar.db.test.ts`). Every row carries its legal basis and `confirmed: false` until the partner's accountant (#61) confirms the table.
- **Thresholds:** `no_tax_revenue` (1 billion VND) and `income_method_revenue` (3 billion VND) are dated rows of `household_threshold` in force on the year's last day. The 50 billion VND monthly threshold is Decree 68/2026/NĐ-CP Art. 10.1, named once in the rules file.
- **Rows** (Decree 68/2026/NĐ-CP Art. 8.1, 8.3, 10.1, as amended by Decree 141/2026/NĐ-CP; Decree 252/2026/NĐ-CP Art. 10.9, which sends household deadlines back to Decree 68; forms of Circular 18/2026/TT-BTC):
  - revenue at or below the no-tax threshold all year: the yearly notice 01/TKN-CNKD by 31 January of the next year; a household whose books open after 1 January and by 30 June also gets the notice for the first half by 31 July (Decree 68 Art. 8.1.a, 9.1-9.2; the opening day is only a hint, and the row says so);
  - from the quarter the year's running revenue passes the threshold: the 01/CNKD for that quarter and every later one, by the last day of the first month after it;
  - above 50 billion VND: the 01/CNKD each month, by the 20th of the next month, from the quarter the year's running revenue passes it (earlier quarters stay quarterly, so a period already past is never replaced); whether Art. 10.1 counts this year's or the previous year's revenue is open with the accountant (#61), and until then those rows carry `year_revenue`;
  - the income method, or revenue above the income-method threshold: the annual PIT finalization 02/CNKD-TNCN-QTT by 31 March of the next year (a percentage-method household above the threshold is flagged `income_method_compulsory`).
- **Cautions the rows carry:** `year_revenue` while the year is not over (the row depends on the revenue of the whole year), `new_business_assumed`, `income_method_compulsory`.
- **Day off:** a due date on a day off moves to the next working day, as above (Decree 252/2026/NĐ-CP Art. 3(7)).
- **Alerts (#6784 slice 2a),** in the same answer and on the card: `passed_no_tax` (the year's revenue passed the no-tax threshold, so the household declares from that quarter, Decree 68 Art. 8.1.a, 9.1-9.2), `passed_income_method` (a percentage-method household above the income-method threshold must move to the income method from the next year, Art. 4.5.b and 4.5.đ) and `income_method_locked` (the income method is kept for two consecutive years, Art. 4.5.đ).
- **The lock-in in `finance.household.profile_set`:** a household on the income method cannot take a `percentage` profile dated in the year the income method began or the next one (`HOUSEHOLD_INCOME_METHOD_LOCKED`, 409; the run of income rows that ends at the latest profile starts the count, group 1 rows neither count nor break it, so they are no way round it). There is no override: after the lock a new row is the change. Open with the accountant (#61): how the Decree counts the two years (the calendar year the method began plus the next one is what Ludy uses; a start in December is then held only about 13 months), for a household that began the income method before it used Ludy (the profile date is the only start Ludy knows), and whether the lock applies to a household that is on the income method because it must (above the income-method threshold) and not only to one that chose it. The point (đ) of Art. 4.5 comes from the #6780 research; the repo's older research cites Art. 4.5 as a whole.
- **Notices (#6784 slice 2b):** after `finance.tax_deadline.remind`, the daily sweep runs `finance.household_tax.remind` for each org, in its own transaction so a household that cannot be read does not undo the org's own reminders (`finance.household_tax`, `modules/finance/src/household-notifications.ts`): owners and admins are told a week before and on the day a declaration of the household calendar falls due, and in the month the year's revenue passes the no-tax or the income-method threshold. An alert is told only in that month because `notifyMembers` deletes a read notice after 30 days together with the key that stops a repeat; after the month it stays on the calendar card, and a revenue entered late for an earlier month is shown on the card only. The notice is scoped to the household entity and opens the Household screen on that household (`?legalEntityId=`); it carries the form, period, date and days left (no name, no amount) and says the calendar is unconfirmed. The half-year notice of a new business (it rests on the opening day) and the standing lock-in alert are not told. The calendar of the year before is read too until the end of April, for the declarations that fall due early in the new year.
- **Not in this slice:** done marks for household declarations (so a declaration already filed is still reminded of), and the income-method 01/CNKD worksheet (slice 3).
