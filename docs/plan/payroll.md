# Payroll, social insurance and personal income tax for small teams: plan

> Plan for [#2498](https://github.com/DOS/Ludy/issues/2498), 2026-11-03, from the owner's question in the Accounting PO chat the same day ("why not build the missing features: output invoices, BHXH, etc?"). Design only: nothing here is built, no money is spent, no account was created, no credential was used. Every rule comes from public pages read on 2026-11-03 and carries where it comes from and how sure it is. The decision record is [ADR-0046](../adr/0046-payroll-for-small-teams.md); a Vietnamese summary for the owner is [payroll.vi.md](payroll.vi.md). Not legal advice: the accountant (#61) and a lawyer confirm the rules of section 5, and the plan says which.

> **Addendum 2026-11-04.** Payroll is its own app, not part of Kế toán (owner decision, [ADR-0046 addendum](../adr/0046-payroll-for-small-teams.md#addendum-2026-11-04-payroll-is-its-own-app)): a new module `hr` with its own app (working name Ludy Nhân sự), permissions `hr.payroll.read` and `hr.payroll.run` in place of the `finance.payroll.*` names below, and the month's posting handed to finance as an ordinary proposal that Kế toán approves from its totals. Where this plan says "in Kế toán" for the staff list, the pay sheet or the payslips, read "in the HR app".

## 1. Goal

A small business with staff runs payroll every month. Ludy today has no employee, no pay sheet, no payslip and no way to book salaries or the insurance and tax that come with them.

After this plan an owner or admin of a one-person company or a team of up to about 20 can, in Kế toán:

1. keep the staff list with each person's contract, pay components, dependents and payment account, under access that is narrower than the rest of the books;
2. open the month's pay sheet, which starts as last month's, enter what changed (overtime hours, unpaid days, a bonus, an advance), and see for each person the gross pay, the employee's insurance, the personal income tax with the family deductions, the net pay and the employer's cost, all computed by code from dated rules;
3. approve the month: the sheet becomes final, payslips come out as PDFs, and one posting proposal (accrual, insurance, tax) goes to the usual approval;
4. pay: a bank bulk-salary file per bank template, payment vouchers, and the remittances to the insurance agency and the tax authority matched against the bank statement like any other line;
5. declare: the monthly list for the insurance agency (the D02-LT layout), the quarterly and annual personal income tax data and schedules, and the withholding certificate data, as spreadsheets that the person files and signs in the official channels;
6. be helped by the finance coworker, which prepares the month from last month and what it notices, flags unusual changes and explains each line of a payslip in plain words, working only on a pseudonymized sheet.

No time-keeping, no leave balances, no employee portal in the first slices (section 7).

## 2. What the owner decided

- 2026-11-03: payroll, social insurance and personal income tax are missing features worth designing (the question in the Accounting PO chat; #2498 is the design step, the Accounting PO's order is #2499 first, then #2498).
- The Accounting PO allowed an ADR (0046) if needed.
- Standing rules that bind this design: AI is a coworker, never an "assistant", and a person approves money, messages and spend; model calls go through the AI budget meter; the core works with AI off; the open-source core runs with `docker compose up` and no DOS service; an agent never holds an org's credentials (the insurance portal and the tax portal need the employer's digital signature, which stays with the person).

## 3. Fit, and the AI part

- **Fit (AGENTS.md gate).** Anyone with staff does payroll at least monthly. One-person companies with one or two employees, and teams of up to about 20, are the target; several entities, payroll for hundreds, time-keeping integrations and HR suites are not (section 7).
- **Smallest slice.** One person, one legal entity, the defaults: add the employees, open the month, check, approve. The rules are in the product, the posting accounts follow the entity's chart, nothing to set up but the people.
- **AI part, named.** The finance coworker in the pay sheet: (a) prepares the month's sheet from last month and the changes it notices (a contract ending, a probation that reaches its end date, a new hire); (b) flags what looks wrong (a pay that moved a lot, a net pay below the minimum, a deduction over the legal cap, a dependent not registered, a cash payment of 5 million or more); (c) explains each line of a payslip in plain Vietnamese from the stored breakdown. It works on a **pseudonymized sheet** (an alias per person, amounts and component labels only, never a name, an identity number, a tax code, a bank account or an address). Model calls go through `metered()` under new `AI_FEATURES` keys (`finance.payroll_prepare`, `finance.payroll_flag`, `finance.payroll_explain`); the model never states a number that enters the sheet, code computes every figure, a person approves the month; AI off leaves a complete product. No coworker name appears in strings or stored data (`{finance}`).

## 4. What exists today

| What | Where | Use here |
| --- | --- | --- |
| Charts of accounts of both regimes; the entity's regime by date | `crove_finance.account`, `chart_account`, `legal_entity_books` | posting accounts by regime; 334, 3335, 3382 to 3386, 6421 and the other expense accounts exist; unemployment insurance is 3385 in the TT133 chart and 3386 in the TT99 chart |
| Proposal path, approval, journal, period lock, reversal | `finance.purchase.record`, `ledger.ts`, `period-lock.ts`, `reversal.ts` | the run's posting; a closed month is changed by reversal only |
| Cash vouchers and bank lines, matching and its suggestions | `cash-voucher.ts`, `bank.ts`, #2385 | payment of net pay and the remittances are cleared by matching |
| Data classes (`pii`, `national_id`, `payment`, `sensitive`), `sensitive` queries (audit before read), the personal-data registry, per-subject keys | plan section 5.2, `packages/kernel/src/personal-data.ts`, [ADR-0017](../adr/0017-crypto-shredding.md) | employee records |
| Permissions declared per module with default roles | the module manifests | `finance.payroll.read` and `finance.payroll.run` |
| Outbound transactional mail, the AI meter, `{finance}` placeholder | `createMailMessage`, `AI_FEATURES` | later payslip email; the coworker's calls |
| Spreadsheet exports (xlsx writers) | `xlsx-stream.ts` and the export modules | the declaration and bank files |
| The household books and the stock plan | Circular 152 views (planned) | wage expense of a household business (section 5, row 19) |

There is no employee, no pay sheet, no rule data and no payroll permission.

## 5. The rules a design must encode

Confidence: **[primary]** the primary text was read; **[gov]** a government policy site; **[commentary]** vendor, law-firm or news pages; **[unverified]** not found or sources conflict. Primary texts read: the consolidated Law on Social Insurance (19/VBHN-VPQH of 2026-02-12), the Labor Code 2019 from the Official Gazette, and the English translation of the Personal Income Tax Law 109/2025; the decrees and circulars below were read only through summaries, commentary or government news pages, and several sources contradict each other. **Each row is data with a status** (ADR-0046 point 2): a month cannot be approved while a rule it used is still marked commentary, and the accountant (#61) flips a row to confirmed after reading the primary text (section 8). Where two sources disagree both are written down.

### Social insurance (BHXH, BHYT, BHTN) and the union fee

| # | Rule | Source and confidence |
| --- | --- | --- |
| 1 | **Legal basis.** Law 41/2024/QH15 on Social Insurance (in force 2025-07-01; consolidated 19/VBHN-VPQH, 2026-02-12); Decree 158/2025/NĐ-CP (guidance, in force 2025-07-01); health insurance: Law 51/2024/QH15 and Decree 188/2025/NĐ-CP; unemployment insurance: Employment Law 74/2025/QH15 (in force 2026-01-01) and Decree 374/2025/NĐ-CP; collection process: Decision 366/QĐ-BHXH (2026-04-29, in force 2026-05-01, replaced Decision 595/QĐ-BHXH); work accident: Decree 58/2020 Art. 4; union fee: Trade Union Law 2024 Art. 29 and Decree 105/2026/NĐ-CP | the Law [primary]; the rest commentary; Decision 366 exists [gov], its replacing 595 [commentary] |
| 2 | **Rates, % of the contribution wage**, employer / employee: retirement and death 14 / 8; sickness and maternity 3 / 0; work accident and occupational disease 0.5 / 0; unemployment 1 / 1; health 3 / 1.5; total 21.5 / 10.5. The union fee is 2% on top, paid by the employer on the payroll used for compulsory insurance (reductions and suspensions exist under Decree 105/2026). The work accident rate 0.5% is the normal one; 0.3% is a reduced rate and a draft decree would apply it until 2027-12-31 (not issued as far as found). No rate changed in 2026 in any source | the BHXH rates [primary]; BHYT split, TNLĐ rate and the union fee commentary; the draft is unverified |
| 3 | **Contribution wage.** The job or title wage, wage allowances and other supplements that are agreed, regular and stable in each pay period (Law Art. 31(1)(b)); under Decree 158 an allowance counts only if the contract names it with an amount, and items that vary with output are excluded. Whether meal, fuel, phone, housing and childcare payments and bonuses count: commentary says they do not when listed separately in the contract (Circular 10/2020); whether that list survived Decree 158 is unverified. Hourly, daily and weekly pay: the monthly figure is the rate times the units worked | Law [primary]; Decree 158 Art. 7 and the exclusions [commentary]; the survival of the list [unverified] |
| 4 | **Floor and cap (BHXH and BHYT).** Floor = the reference level (mức tham chiếu), cap = 20 times it (Law Art. 31(1)(đ)). The reference level equals the base salary (lương cơ sở) while that exists (Law Arts. 7, 141(13)): **2,340,000 up to 2026-06-30, 2,530,000 from 2026-07-01** (Decree 161/2026/NĐ-CP), so the cap is 46,800,000 and then 50,600,000 a month (the insurance agency's own site states the July figures). Sources that still print 2.34 million or 46.8 million are stale for any month from July 2026: the parameter is dated | Law [primary]; the 2.53 million and the agency's figures [gov]; Decree 161 text not read |
| 5 | **BHTN base.** The cap is 20 times the regional minimum wage at the time of payment (Employment Law Art. 34(2)), all workers from 2026-01-01: 74.0 million (region IV) to 106.2 million (region I); the floor is the minimum social insurance wage | commentary (a provincial agency page) |
| 6 | **Regional minimum wage** (also the lowest pay allowed): Decree 293/2025/NĐ-CP, from 2026-01-01: region I 5,310,000, II 4,730,000, III 4,140,000, IV 3,700,000 a month (25,500, 22,700, 20,000, 17,800 an hour). **Decree 399/2026/NĐ-CP from 2027-01-01** (published on the day of the survey): 5,700,000, 5,080,000, 4,450,000, 4,040,000 (27,400, 24,400, 21,400, 19,400). The region follows the employer's place of operation by commune (the decree's appendix). The +7% for trained workers is no longer set by Decree 293 Art. 5 (existing more favourable agreements stay; a hazard premium of 5% or 7% is set) | [gov] (government news pages for 293 and 399; EY for 293); Decree 399 text not read, its signing date unclear; the +7% reading medium confidence |
| 7 | **Who is enrolled** (Law Art. 2): employees on open or fixed-term contracts of one month or more; part-time staff whose monthly pay is at least the floor; managers with pay; foreign workers only on fixed-term contracts of 12 months or more (exceptions for intra-company transfer, retirement age at signing, treaties); not probation (Decree 158 Art. 3(5)), not contracts under one month, not pensioners or domestic helpers. Registered household-business owners and unpaid managers pay 3% sickness and maternity plus 22% retirement (25%) on a base they choose, plus health: from 2025-07-01 for households that declare tax, from 2029-07-01 for other registered households (a draft would bring one group to 2027-07-01) | Law [primary]; Decree 158 [commentary]; the household date [unverified] |
| 8 | **No contribution** in a month with 14 or more working days of unpaid leave (neither side pays, unless both agree to pay on the previous month's base); maternity leave of 14 or more working days counts as contribution time with no payment; the first month of work or of return still pays (Law Arts. 33(5), 33(6), 34(3), 52(8)). The pension and death fund may pause up to 12 months with make-up when the employer is in difficulty (Art. 37(1)) | Law [primary] |
| 9 | **Filing and payment.** Enrol a new hire within 30 days (Art. 28(1)); pay by the last day of the following month (Art. 34(4)); late payment adds 0.03% a day (Art. 40(1)). Forms under Decision 366: D02-LT (the employer's list to join, adjust or end), TK1-TS (the person), TK3-TS (the employer); the D02-LT has about 19 columns (BHXH number, birth date, position, workplace, pay, allowances, contract type, effective date, initial clinic, type of change). Since 2025-08-01 the personal identity number replaces the BHXH number. Filing is electronic on the agency's portal or through an intermediary (I-VAN) with the employer's digital signature; **no public API and no portal import format were found**; the deadlines for changes under Decision 366 were not read | Law [primary]; Decision 366 and the columns [gov] and commentary; the rest unverified |

### Personal income tax (PIT) on salary

| # | Rule | Source and confidence |
| --- | --- | --- |
| 10 | **Legal basis.** Law 109/2025/QH15 (passed 2025-12-10, in force 2026-07-01); for resident salary and business income the rules apply from the **2026 tax period** (Art. 29(2)), so all of 2026 uses the new brackets and deductions. Decree 253/2026/NĐ-CP (replaces Decree 65/2013), Circular 87/2026/TT-BTC (replaces Circular 111/2013), Resolution 110/2025/UBTVQH15 (deductions). Tax administration: Decree 252/2026/NĐ-CP and Circular 89/2026/TT-BTC (forms, filing), Decree 254/2026/NĐ-CP and Circular 91/2026/TT-BTC (e-vouchers, form 03/TNCN). Salary paid before 2026-07-01 was declared under the old administration; Decree 253 Art. 70 (as summarized) says differences are settled in the 2026 finalization and months already declared need not be refiled | Law [primary, English translation] and [gov] for the dates; the decrees and circulars commentary, some sources mix up the numbers (86 for 87), Decree 253's issue date 06-30 or 07-04 |
| 11 | **Brackets, resident, taxable income per month:** up to 10 million 5%; over 10 to 30 million 10%; over 30 to 60 million 20%; over 60 to 100 million 30%; over 100 million 35% (a year: 120, 360, 720, 1,200 million). The old seven brackets apply to tax year 2025 and before. Non-resident: 20% flat, no deductions. No labor contract or a contract under 3 months: 10% withheld per payment, the threshold raised from 2 to 5 million per payment (Decree 253 Art. 50(2)); below it only if the person asks; a commitment form lets a person with income below the taxable level avoid it | brackets and 20% [primary, translation]; the 5 million threshold and the commitment [commentary], some 2026 articles still say 2 million |
| 12 | **Deductions** (from the 2026 tax period): personal 15.5 million a month (186 million a year), each registered dependent 6.2 million a month (2025 and before: 11 and 4.4 million). A dependent's own income limit is 3 million a month (Circular 87). Mandatory insurance paid is deducted before the brackets (Law Art. 8(2)). Voluntary pension or life insurance up to 3 million a month (employer and employee together). **New** deduction for health up to 23 million and education up to 24 million a year (Decree 253 Art. 49) with invoices in the person's name; **whether it is taken in the monthly withholding or only at the finalization is unverified** | amounts [primary, translation]; dates and the rest [commentary] |
| 13 | **Exempt and excluded parts**: cash meal allowance taxable only above 1.2 million per person per month (from 2026-07-01; meals in kind or by voucher fully excluded); overtime and night-work pay exempt (the survey found sources saying the whole pay, one saying only the premium: **unverified**; keep the hours record); pay for unused statutory leave; uniform, phone and travel within the limits deductible for corporate tax (a uniform cash allowance over 5 million a person a year is taxable); severance and job-loss allowance at the statutory level and above it when the contract or internal rules set more; employer-provided housing exempt, rent paid for the employee taxed at cost capped at 15% of the person's other taxable income; pension exempt | commentary |
| 14 | **Filing.** Salary PIT is declared by **quarter** (Resolution 66.16/2026/NQ-CP from the April 2026 period, first quarter Q2/2026, then Circular 89 Art. 22 from 2026-07-01 for every payer regardless of revenue); no return for a quarter in which nothing was withheld except the last quarter of the year; deadline the last day of the first month after the quarter, moved to the next working day (Q3/2026: 2026-11-02; Q4: 2027-02-01); withholding itself still happens when the pay is made. Forms from Q3/2026 (Circular 89): 05/KK-TNCN (the payer's quarterly return), 05/QTT-TNCN (the payer's annual finalization), the schedule of progressive-rate individuals and of 10% individuals and the dependents' schedule (the names 05-1/BK-QTT-TNCN, 05-2/BK-QTT-TNCN, 05-3/BK-QTT-TNCN in one source, **05-1/PBT-KK-TNCN in another, unverified which**), 07/ĐK-NPT-TNCN (dependents), 08/UQ-QTT-TNCN (authorization), 08/CK-TNCN (commitment). Annual finalization by the payer for staff who authorize it (one payer, contract of 3 months or more, still employed at year end), whether or not tax was withheld; the deadlines for tax year 2026 under Law 108/2025 were not found (the 2019 law: end of March for the payer, end of April for individuals) | [gov] for quarterly filing (government site, 2026-06-24); the rest commentary |
| 15 | **Withholding certificate**: electronic, signed with a digital signature, form 03/TNCN (Decree 254 Art. 23-24, 29; Circular 91 Appendix V); one a year for a contract of 3 months or more, one per withholding (or one yearly on request) for the rest; none where the person authorized the payer to finalize; the payer registers with the tax authority to issue them | commentary |
| 16 | **Filing channel.** The payer exports XML from the tax authority's tool (HTKK) and submits it on the tax portal with the digital signature; the employee list may be typed or imported from Excel into HTKK; the sources disagree on which portal. **No official XSD is published**; open-source generators copy the XSD from the HTKK installer, which a lawyer must clear for an AGPL product; whether HTKK 5.7.4 or 5.8.0 carries the Circular 89 layout conflicts between sources | commentary |

### Labor law, accounting and personal data

| # | Rule | Source and confidence |
| --- | --- | --- |
| 17 | **Labor Code 2019** (read in the Official Gazette text): probation at most 180 days (enterprise managers), 60 (college and above), 30 (intermediate, technical, clerical), 6 working days (other), one per job, none under one month, pay at least 85% of the job's wage; contracts indefinite or definite up to 36 months (**no seasonal type**), a second definite contract once only, written (an electronic message counts), oral allowed under one month; 8 hours a day and 48 a week; night 22:00 to 06:00; overtime with consent, at most 12 hours a day in total, 40 hours a month, 200 a year (300 in listed sectors with notice); overtime pay at least 150% (normal day), 200% (weekly rest day), 300% (holiday), night work +30%, night overtime +20% more; 12 days of annual leave (+1 per 5 years), 11 paid public holidays; wages paid directly, in full, on time, in cash or by bank transfer (the employer pays the fee), monthly or twice a month on a fixed cycle; deductions only to compensate damage, capped at 30% of the pay left after insurance and tax; **a pay statement with every payment showing salary, overtime, night pay and deductions is mandatory (Art. 95(3))**; severance 0.5 month per year (unemployment-insured years excluded), job-loss allowance 1 month per year at least 2; every employer builds wage scales and posts them (whether they are filed: unverified); a labor management register, the use of labor declared within 30 days and reported twice a year (form 01/PLI, to the Department of Home Affairs from 2025-07-01) | [primary] for the Code; the report and the register fields commentary; Decree 337/2025 on electronic labor contracts commentary |
| 18 | **Posting.** Gross pay Dr expense by function (622, 627, 641, 642 sub-accounts of the entity's chart, 241 for construction in progress), Cr 334; employer insurance and union fee Dr the same expense, Cr 3383 (17.5%), 3384 (3%), 3386 or 3385 (1%), 3382 (2%); employee deductions Dr 334, Cr 3383 (8%), 3384 (1.5%), 3386 or 3385 (1%); PIT Dr 334, Cr 3335; net pay Dr 334, Cr 111 or 112; advances recovered Dr 334, Cr 141; remittances Dr 33xx, Cr 112. **Unemployment insurance is 3385 under TT133 and 3386 under TT99** (both in Ludy's charts); under TT99 account 334 has no sub-accounts and there is no 3385; TT133's expense accounts for pay (the sources say 154, 631, 642 only, or the full set) conflict | commentary (AMIS, MISA); the account facts [primary] in the repo's charts |
| 19 | **Deductibility** for corporate income tax (Law 67/2025/QH15, Decree 320/2025/NĐ-CP, Circular 20/2026/TT-BTC): pay is deductible when actually paid with documents and when its conditions and amount are written in the contract or the bonus rules; **pay of 5 million or more in one payment must be non-cash**; unpaid wages by the finalization deadline are not deductible unless a wage reserve of up to 17% was made; the pay of the owner of a private enterprise or of a one-person company is not deductible. A household business on the income method: wages, bonuses, allowances and compulsory insurance of employees are deductible with documents and non-cash for 5 million or more; the pay of the owner and the household members is not (Decree 68/2026 Art. 6) except compulsory insurance. Whether Circular 152's S2c form has a wage group could not be confirmed from form pictures, though the Circular's text lists wages and compulsory insurance among the expense groups | [gov] the Ministry of Finance Q&A for the 5 million rule; the rest commentary |
| 20 | **Payroll vouchers and books.** The forms are guidance (an enterprise may design its own, under TT99 with an accounting policy). **The form numbers differ by regime**: 02-LĐTL is the payroll payment sheet in TT133 and the bonus payment sheet in TT99 (TT99 renumbers its eight payroll forms and has no timesheet); no code hard-codes a form number across regimes. There is no dedicated wage ledger: account 334 is kept in the general detail-account book (S38-DN, S19-DNN) | commentary |
| 21 | **Personal data.** Law 91/2025/QH15 (in force 2026-01-01) and Decree 356/2025/NĐ-CP (replaces Decree 13/2023): the personal identity number is basic data and images of identity documents are sensitive; **salary, income, BHXH number and tax code are not named sensitive**; Art. 25 of the Law covers employee data: ask only what the work needs, keep within the legal or agreed period, delete when the contract ends unless agreed or the law says otherwise, tell workers about monitoring; legal bases without consent include performing the data subject's agreement and state management; a processing impact assessment is due within 60 days of the first processing, **household businesses and micro enterprises are exempt (Art. 38(3)), small enterprises and startups may opt out for five years from 2026-01-01, with exceptions for data-processing service businesses, sensitive data and large volumes (100,000 subjects)**: whether this covers Ludy as a processor is for a lawyer; subject requests are answered within about 2 days (acknowledge), 10 (access, copy, correct), 20 (delete), 15 (withdraw, restrict, object); a breach is notified within 72 hours; cross-border storage needs an assessment within 60 days of the first transfer (an employer storing its own staff data in the cloud may be exempt: not clear for Ludy Cloud abroad); fines up to 3 billion VND | the MoJ and State Bank introduction [gov]; article numbers from a law mirror and a summary of the decree, to be matched against the gazette |
| 22 | **Retention.** Accounting vouchers: at least 10 years for those used directly to post the books and for annual financial statements, 5 years for the others (Accounting Law 2015 Art. 41; Ministry of Finance Q&A 2026-07-17); **whether a payroll sheet is a 10-year or a 5-year document, and the period for labor contracts and insurance records, are unconfirmed**. Erasure against retention (Law Art. 14): no duty to erase what Art. 19 allows, a refusal is told to the person with its reason, and data is erased when the legal period ends | [gov] for the Ministry's wording; the payroll classification unverified |

## 6. The design

### 6.1 Employees and contracts

Tables per legal entity (the finance pattern, `le_scope`): `payroll_employee` (the person: name, birth date, the identity number `national_id`, the tax code, the BHXH number, address `pii`, the payment account `payment`; the identity number and the account **stored under the person's per-subject key**, ADR-0017), `payroll_employment` (effective-dated rows: contract type, start, end, probation end, pay components with amounts (base wage, allowances with a flag "named in the contract", other regular pay), the function that picks the expense account, workplace region, insured yes or no with the reason, tax treatment (progressive, 10%, commitment, non-resident), payment method), `payroll_dependent` (name, relation, birth date, registration date, the period the deduction applies; the tax code of the dependent when registered). Rows are effective-dated and append-only in the way contracts are: a raise is a new row, so a past month recomputes to the same figures. **No image of an identity document is stored.** An employee is not an org member and has no login.

### 6.2 The rules and the calculator

The rules of section 5 live in `@crove/l10n-vn` as dated data, one module per kind (minimum wage by region, insurance rates, the reference level, PIT brackets and deductions, exempt allowances), each row with its effective date, the cited text and the status `confirmed` or `commentary`; the calculator is a pure function of (the employment rows, the month's inputs, the rules in force on the month) with decimal arithmetic (`decimal.js` through the money helpers; never JS numbers for amounts). For each person and month:

1. **Gross** = base wage + allowances + other regular pay + overtime pay (the hourly rate times hours times the rate of Art. 98) + bonus, less unpaid days by the rule of the contract.
2. **Insurance wage** = the insurable pay (the base wage and the allowances the contract names with an amount) clamped to the floor and the cap in force on the month (BHXH and BHYT on the reference level; BHTN on the regional minimum wage); zero where the person is not insured or the 14-day rule applies.
3. **Employee insurance** = the insurance wage times 8%, 1.5% and 1% (by fund, each rounded in decimal to the dong); **employer insurance** = 14%, 3%, 0.5%, 3% and 1%; **union fee** = 2% of the insured payroll.
4. **Taxable income** = gross less the exempt parts (cash meal allowance up to the cap, the overtime exemption by the rule once confirmed, the others of row 13) less the employee insurance.
5. **PIT**: for a resident with a contract of 3 months or more, the monthly brackets applied to taxable income less the personal deduction, less 6.2 million per registered dependent, less the voluntary pension up to the cap; 10% of the payment for no contract or a contract under 3 months when the payment is 5 million or more (or the person asks), nothing with a commitment form on file; non-resident 20% is out of the first slice and refused with a message.
6. **Net** = gross less the employee insurance, less PIT, less advances and other agreed deductions, **checked against the 30% cap of Art. 129 and the minimum wage**; the employer's cost = gross + employer insurance + union fee.

The result of each step is stored on the line as a breakdown (the facts the payslip and the coworker's explanation read), so a payslip is a view of stored facts, not a recomputation. **A month cannot be approved while any rule it used is `commentary`**; the screen lists the rows that block it with their sources. Golden tests come from the accountant's worked examples (section 8) and a real small employer's anonymized month.

### 6.3 The month

`payroll_run` (month, legal entity, status `draft`, `approved`, `paid`, `closed`) with one `payroll_line` per employee. **Opening a month copies the employments in force and last month's recurring inputs**; the person enters what changed (overtime hours by type, unpaid days, bonus, advance, a new hire, an end date), typed or imported from a spreadsheet. The sheet shows each line's breakdown and the employer's total cost. **Approving** is R3 (a fresh second factor; owners and admins with `finance.payroll.run`; never an agent): it freezes the lines (append-only), produces the payslip PDFs, and creates the posting proposal. An approved month is corrected by an adjustment line in a later run, or by reversal of its posting while the period lock allows it.

A **payslip** is the pay statement of Labor Code Art. 95(3): the period, the components of the pay, overtime and night pay, each deduction with its amount, the net pay, with the employer's name; it is a PDF the person hands over. Sending it by email is a later, separately approved step (the message holds a salary).

### 6.4 Posting and payment

One proposal per run through the finance proposal path (R3, four-eyes where the org's policy needs it): the entries of row 18 with accounts from a **map per regime** (`tt133`, `tt99`) held as data (the unemployment insurance account is 3385 or 3386), the expense account chosen by each employee's function from the entity's chart, one line per account (never per person: the detail is on the run). Net pay, the insurance remittance and the tax remittance are vouchers whose bank lines are cleared by matching (#2385); Ludy **exports a bank bulk-salary file** per configurable template (columns: sequence, name, account, bank, amount, content; banks require their own layouts, which the org sets once) and **never initiates a payment**. A line paid in cash for 5 million or more is flagged (row 19). **Who asks, who approves, and what record time verifies (#2751, #2853).** An `owner` or `admin` requests the posting (`finance.payroll_posting.record`) and each payment voucher (`finance.payroll_payment.record`, one each for `net_pay`, `insurance`, `union` and `tax`), because the HR preparers (`hr.payroll.posting.prepare`, `hr.payroll.payment.prepare`) read the frozen run's lines. Approval runs under the ledger approval policy (`20261201032500_crove_kernel_approval_policy_payroll_payment.sql`, `APPROVAL_POLICY_VERSION` 11 since #2751): an `owner`, an `admin`, or a `member` holding `finance.proposal.approve` through an org-wide assignment (a chief accountant) approves, with the person who approved the run held back as a co-author under four-eyes (#2736). The posting proposal carries the version of the entity's chart on the month's last day beside the regime (#5317): the check and `finance.payroll_posting.record` refuse it with `HR_POSTING_MISMATCH` (`what: chartVersion`) when the books are on another version by then, and the record also compares it with the version `hr.payroll.posting.verify` rebuilds under; a proposal made before the version was stamped is held to the regime alone. Before #2751, `hr.payroll.posting.verify` and `hr.payroll.payment.verify` read per-person lines and refused non-admin `finance.proposal.approve` holders even though the kernel policy and `eligible_approvers` counted them; #2751 moved both verify steps onto `crove_hr.payroll_run_totals` (totals by cost department, never per person, section 6.6), matching the applied migration's header without editing the applied file. At approval, `finance.payroll_payment.record` rebuilds the obligation from the frozen run and refuses any stored proposal that differs in legal entity, month, accounting regime, fixed voucher description (`payrollPaymentReason` for the kind and month, never free text or a person's name), payable lines, total, 5,000,000 cash flag, or run-approver co-author; at commit `crove_finance.ledger_effect_recorded` requires a `cash_voucher` tagged with `payroll_run_id` for `finance.payroll_payment.record` and an untagged one for `finance.voucher.record` (`proposal-ledger-effect.db.test.ts`).

**Corrections of an approved month (adjustment lines), as built in the posting (#2532).** A correction is a signed line of a later draft run (`hr.payroll.line.adjust`). The month that carries it posts it with its own pay lines, in **one entry per run**, summed per account and with the sign of each difference (a positive correction posts as pay does; a negative one on the opposite side of the same accounts; an account whose total is zero is left out of the entry). The entry is dated at the end of the carrying run's month, so a correction of March carried by April is booked in April: that is the usual practice, and only a material error of a prior year is restated, which this entry never does. The line copies the employment of the line it corrects (that picks the expense account, so a pay line without terms refuses the correction) and holds a typed, signed **split of its insurance across the funds** that must add up to the insurance totals typed (each fund once; the entry never guesses the split). The run's approved totals already include its corrections, so the entry must equal them; verification from the totals (`crove_hr.payroll_run_totals`) sums the corrections with their signs in each cost department and its identity check (net is gross less deductions, the split adds up) covers them line by line. A correction made before it held its terms and its split is refused at the posting with its own message (`HR_POSTING_ADJUSTMENTS`); an approved run holding one cannot be posted, and the remedy is a reversing correction in a later run (a new correction with the opposite signs, which carries its terms and its split), then the right correction. **The period and sign rule is `commentary`** (`PAYROLL_POSTING_MAPS[regime].adjustments`): a month that carries a correction is not posted until the accountant confirms it with the map (#2535), as the map itself. **Payment and bank file of such a run (second change).** The amounts to pay are the signed totals: the net pay, the insurance, the union fee and the tax of the month with its corrections in them, and the voucher equals the entry as for any run. A kind the corrections take below zero (money to give back) has nothing to pay in this run: it is not offered and asking for it answers `HR_PAYMENT_NEGATIVE`, never a negative voucher. The cash limit counts a person's payment, the net of their pay line and of their corrections together (`cashLarge` sums per person in `crove_hr.payroll_run_totals`, and the preparer sums the same way). The bank file has one amount per person, the same sum; a person whose total is below zero refuses the whole export with a count and no name (`HR_BANK_FILE_NEGATIVE`) and the accountant settles that case by hand, and a person at zero is not in the file.

### 6.5 Declarations as exports

- **Insurance agency**: the D02-LT in Decision 366's layout for new hires, changes and ends of the month, with the contribution wage per fund, as xlsx (and a PDF for the record). The person enters it on the portal or hands it to the intermediary; nothing is sent.
- **PIT, quarterly**: the figures of 05/KK-TNCN (headcount, taxable income, exempt income, tax withheld) and the schedules, per quarter; **annual**: the data of 05/QTT-TNCN and its schedules, for staff who authorized the payer; the **withholding certificate data** (03/TNCN) per person. As spreadsheets laid out like the forms. XML for the tax authority's tool follows only after a lawyer clears the XSD (section 8) and an accountant checks which layout is current.
- A person signs and files. Ludy never holds the employer's digital signature and never calls the agency's or the tax authority's portals.

### 6.6 Sensitive data

- **Access.** New permissions `finance.payroll.read` and `finance.payroll.run`, default roles owner and admin only (members and viewers see nothing, not even the existence of the module's data); every payroll query is `sensitive` (the audit row is written before the read). The person who runs payroll is the one who reads it.
- **Totals in the books (owner decision 2026-11-08, #2538).** "See nothing" covers the payroll app: runs, lines, people and their pay. It does not cover the books. A posted run is a journal entry like any other, so whoever reads Kế toán (members and viewers included) sees its totals by account (334 net pay, 3335 PIT withheld, 338x insurance and union, the expense by function), never a name or a per-person row. The books must record payroll under the chart of accounts (Circular 133, or Circular 99, which replaced Circular 200 from 2026-01-01), and the addendum of ADR-0046 already says Kế toán approves the posting by its totals. A total over several people is not tied to a person. Known limit: where an entity or a function has a single employee, a total is that person's pay and is handled as that person's personal data (retention and erasure with the run, row 22); that follows from keeping books at all and is not hidden, and the lawyer confirms its handling in #2536. The same holds for a bank statement line that names an employee (`finance.bank.lines`): Kế toán sees it today, as it sees any payment. The same totals, and nothing per person, may be read by whoever approves the posting, so a chief accountant who is a member holding the approval permission can approve it (#2751, follow-up of #2744). **Built (#2751):** the verification of a posting and of a payment (`hr.payroll.posting.verify`, `hr.payroll.payment.verify`) reads the run through one database function, `crove_hr.payroll_run_totals`, which sums the frozen lines per cost department and returns nothing per person (the people tables stay owners and admins only); an owner, an admin, or a member holding `finance.proposal.approve` org-wide may call it, and the finance record commands rebuild the entry from it, so `HR_POSTING_APPROVER_ROLE` is gone and the stuck org (owner froze the run, admin asked, a member chief accountant approves under the accountant preset) resolves. Asking for a posting or a payment (the preparers) still reads the people's lines and stays owners and admins.
- **Classes.** Identity number `national_id`, bank account `payment`, name, address and dependents' names `pii`, salary and pay components `sensitive` (chosen to restrict and audit, not as a legal conclusion: the survey could not show that the law names salary sensitive, row 21).
- **Erasure.** The personal-data registry lists every payroll column: the run lines and their amounts `keep_legal` until the retention a lawyer confirms (row 22); everything else `erase`. After the retention the per-subject key of the person is deleted and the append-only lines stay as amounts nobody can tie to a person. A request from a former employee is answered with what is kept and why (the Law's Art. 14).
- **Audit and logs** carry ids and counts, never a value of a classified column (the audit marker of plan section 5.2).
- **The model** sees the pseudonymized sheet only (section 6.7).
- **Where it lives.** A self-hosted install keeps employee data on the org's own server. On Ludy Cloud, HR (`Ludy Nhân sự`, module `hr`) is enabled by default for every org as the approved product default (owner decision 2026-11-15, [#2538](https://github.com/DOS/Ludy/issues/2538), logged at `https://github.com/DOS/Ludy/issues/1210#issuecomment-6897161133`): `hr` is in `AVAILABLE_MODULES` (`apps/kernel/src/config.ts`, enabled when `CROVE_MODULES` is unset, empty, or includes `hr`), and [ADR-0053](../adr/0053-per-org-app-enablement.md) keeps modules on per org by default once its per-org enablement slices ship. This records approved policy rather than verified live deployment state: `tools/deploy/compose.pilot.yml` currently defaults `CROVE_MODULES` to `finance`, so any live pilot `CROVE_MODULES` environment-variable change follows a separate Production runbook and owner approval. [#2536](https://github.com/DOS/Ludy/issues/2536) tracks the lawyer's PDPL processor exemption, cross-border storage, retention, and HTKK XSD review.

### 6.7 The finance coworker's part

All proposals, all checked by code, all confirmed by a person; each under `metered(...)` and the finance AI budget.

- **Prepare** (`finance.payroll_prepare`): given a pseudonymized diff of last month (an alias per employee; the deltas of each component, the contract dates against the month), the coworker lists what probably changes: a probation that ends, a contract that ends, a new hire, a recurring overtime. It proposes inputs; a person accepts or edits each.
- **Flag** (`finance.payroll_flag`): code finds the anomalies (a pay that moved by more than a threshold, a net below the minimum, a deduction over the 30% cap, a dependent without registration, an employee insured above the cap, a month with a cash payment of 5 million or more, a rule that blocks approval) and the coworker puts each in one plain sentence.
- **Explain** (`finance.payroll_explain`): for one payslip, from the stored breakdown (labels and amounts only), it explains in plain Vietnamese how the net pay came out; every figure in the text must be one it was given (the rule of the payment reminder wording in `packages/agent`) or the text is refused.
- **Never**: a name, an identity number, a tax code, an account or an address is in a model call; the model computes nothing; it never presses approve.
- AI off: the sheet, the calculator, the payslips and the exports are complete.

## 7. What waits, and why

- **Time-keeping and leave balances (Stage 1, [#2540](https://github.com/DOS/Ludy/issues/2540)).** The first slices (#2531) take overtime hours and unpaid days as monthly inputs (typed or imported from a spreadsheet). Owner decision 2026-11-15 reopened the 3-stage SME HRM roadmap (`https://github.com/DOS/Ludy/issues/1210#issuecomment-6897161133`): Stage 1 moves lightweight time-keeping inputs and annual leave balances into `M3 Paid pilot` (`priority:P2`); a full biometric or enterprise time-keeping system remains out of scope.
- **An employee portal and payslip by email.** Email holds a salary: a separately approved step.
- **13th-month pay, severance and job-loss calculation, foreign employees, piece-rate and hourly staff, and annual finalization by authorization beyond the data export.** Per the 2026-11-15 owner decision (`https://github.com/DOS/Ludy/issues/1210#issuecomment-6897161133`), 13th-month pay and severance calculation (with labor contract tracking, the labor management register, and 01/PLI report data) move into Stage 2 ([#2541](https://github.com/DOS/Ludy/issues/2541), `M3 Paid pilot`, `priority:P2`); job-loss allowance calculation, foreign employees (the non-resident rate, the work permit, the 12-month insurance rule), piece-rate and hourly staff, and annual finalization filing beyond the `#2533` data export wait beyond Stage 2, and HTKK XML stays gated on the lawyer's XSD licence review in [#2536](https://github.com/DOS/Ludy/issues/2536).
- **XML for the tax authority's tool**, until the XSD licence and the current layout are settled.
- **Insurance claims** (sickness, maternity), and any integration with the agency's portal: no public API.
- **Several entities and hundreds of employees**: the Icebox.
- **Labor contract tracking, the labor management register, and 01/PLI report data (Stage 2, [#2541](https://github.com/DOS/Ludy/issues/2541)).** Moved into `M3 Paid pilot` (`priority:P2`) by the 2026-11-15 owner decision as Stage 2 (after Stage 1 in #2540); Stage 3 (departments and lightweight recruiting) follows Phase 7 HRM in [crove-os-kernel.md](crove-os-kernel.md#phase-7-hrm-10-weeks-when-wedge-customers-pull-for-it), and electronic contract signing uses Ludy Sign.

## 8. What needs a person who is not an agent

| Who | What | Why |
| --- | --- | --- |
| The accountant (#61) | Read the rules of section 5 against the primary texts and flip each row to `confirmed` by pull request. Above all: the BHXH base and the allowances that count (Decree 158 Art. 7), the reference level and the July 2026 floor and cap, the TNLĐ rate, the union fee (Decree 105/2026 date, base, exemptions), the BHTN cap; the PIT transition (Decree 253 Art. 70; which brackets for withholding in January to June), the overtime exemption, the 5 million threshold and the commitment form, whether the health and education deduction is in the monthly withholding, the quarterly deadlines and forms (Circular 89), the finalization deadlines under Law 108/2025; the postings of row 18 for both charts; the 5 million non-cash and the 17% reserve (Decree 320, Circular 20/2026); the payroll voucher numbers; the retention class of a payroll sheet | no row but the Labor Code, the Social Insurance Law and the PIT Law's amounts was read in primary text; builds 3 to 5 do not merge before |
| The accountant | Give 6 to 10 worked examples (a single employee with and without dependents, the cap, an unpaid fortnight, overtime, a new hire mid-month, a bonus, a 10% payment) with the figures to the dong | the golden tests of the calculator |
| A lawyer | The Personal Data Protection Law items: whether a processor like Ludy is covered by the customer's exemption from the impact assessment (Art. 38), whether Ludy Cloud abroad is a cross-border transfer for an employer's own staff data, the retention periods (payroll sheet, labor contract, insurance records), the answer to a former employee's deletion request, whether salary is sensitive data under Decree 356; the licence to use the XSD copied from the HTKK installer; whether an I-VAN contract is needed to export a file for it | none was read in primary text |
| A small employer (the pilot partner's client) | One anonymized month of a real payroll (headers, amounts, no names, identity numbers or accounts), the bank's bulk-salary template, the D02-LT file the agency's portal accepted, and a quarterly return as filed | golden files for the calculator and the exports; no real personal data enters the repository |
| The owner (through the Accounting/HRM PO) | **Decided ([#2538](https://github.com/DOS/Ludy/issues/2538)):** **2026-11-08:** salaries per person for owners and admins only, as ADR-0046 point 4; totals by account in the books for Kế toán (section 6.6). **2026-11-15:** HR (`Ludy Nhân sự`) is enabled by default on Ludy Cloud for every org as the approved product default (with `Ly` as its coworker); `compose.pilot.yml` still defaults `CROVE_MODULES` to `finance`, so any live pilot `CROVE_MODULES` change goes through a Production runbook and owner approval | both parts of #2538 decided; #2536 keeps the lawyer's PDPL, retention, and XSD review open |

No agent holds the org's digital signature, files on a portal or touches an employee's real data in testing.

## 9. Risks and open points

- **The rules are unverified.** The plan gates the approval of a month on each rule's status, so a wrong commentary figure cannot reach a real payslip; the cost is that the first real run waits for the accountant's pull request.
- **Sources conflict** on the withholding for January to June 2026 (the new brackets apply to the whole 2026 tax period by the Law's Art. 29(2), but salary was withheld under the old table until July; the transition rule of Decree 253 Art. 70 is described only by commentary), on the deduction for health and education, on the PIT forms' names, on the filing portal, and on the household owner's insurance start date. Each is a rule row with both readings written down.
- **The reference level changed on 2026-07-01** and the minimum wage changes on 2027-01-01; a month that straddles nothing still needs its own row. Dated parameters are the answer; a test runs the calculator on the same employee in June and July 2026.
- **A pending amendment** of the Social Insurance Law (a Government bill reported for the October 2026 sitting) and a draft 0.3% work-accident rate may change rows within months: new rows, never edits.
- **Sensitive data in a public open-source repo**: fixtures use invented people and amounts; the golden files of a real employer are anonymized before they leave the employer's hands.
- **The tax return is the person's.** An export that the person files wrongly is the person's mistake; the exports say they are worksheets, and the layout version is named on them.
- **Ludy is not an I-VAN or a tax-services intermediary.** Nothing here files or signs; a later integration with a provider would need that provider's own terms.
- **A household business with employees** follows the same Labor Code and the insurance rules from 2025-07-01 for households that declare tax; the household books of the stock plan's household kind show the wage expense, and the owner's own pay is never a wage line.

## 10. What ships first, and the build issues

Order: the rules and the calculator first (no migration, can be built while the accountant confirms), then the employee records, the month, the posting and payment, the exports, the coworker. Each build is one issue, one worktree, one PR; every new tenant table goes by the two-step rule (an invariant-only PR first). Milestone M3 Paid pilot, priority P2 unless marked.

| # | Issue | Depends on |
| --- | --- | --- |
| 1 (#2529) | The rules as dated data and the calculator in `@crove/l10n-vn` (insurance, floor and cap, PIT, overtime, the Labor Code checks), golden tests; no migration | none; the accountant's worked examples sharpen it |
| 2 (#2530) | Employees, employments, dependents: tables, the two payroll permissions, classes, per-subject keys, the personal-data registry, `sensitive` queries, the screens "Nhân viên" | 1 for the fields; Platform PO review |
| 3 (#2531) | The monthly run: open from last month, inputs, the sheet with breakdowns, the approval gate, immutability, the payslip PDFs. **Built:** `crove_hr.payroll_run` and `payroll_line`, the commands `hr.payroll.run.open`, `.recalculate`, `.approve` (R3) and `hr.payroll.line.inputs.set`, `.adjust`, the sensitive queries for the list, the sheet and the payslip, and the screen "Bảng lương" (the payslip is printed or saved as a PDF from the browser; no email). Approving is refused while a rule a line used is still `commentary`, so no month can be approved until the accountant (#2535) confirms the rows. No model call in this step (the coworker is #2534) | 1, 2; the accountant's confirmation of the rows the sheet uses |
| 4 (#2532) | The posting proposal per regime, the payment vouchers, the bank bulk-salary file, the 5 million cash flag. **Built so far:** the posting of an approved run (`hr.payroll.posting.prepare` and `.verify`, `finance.payroll_posting.record`; #2731, #2744) and the payment vouchers of a posted run (`hr.payroll.payment.prepare` and `.verify`, `finance.payroll_payment.prepare` and `.record`): one phiếu chi or giấy báo Nợ for the net pay and one for each remittance (insurance, union fee, tax), built from the frozen run, one live voucher per run and kind (a trigger on `cash_voucher`, #2854: a voucher whose entry was reversed no longer holds its kind, so that payment can be recorded again, and a run whose posting was reversed is not payable, `HR_PAYMENT_POSTING_REVERSED`; the card of the month counts only live payment vouchers; the same rule holds for the posting, #2931: one live posting voucher per run, a trigger on `journal_voucher`, so a run whose posting was reversed can be posted again and then paid, and the card offers the posting again; a payment voucher recorded before the reversal stays live, so after the new posting its kind still counts as recorded, and the accountant reverses it too when it must be paid again), approved like any posting (approval policy version 10, then 11 when #2751 moved verification onto department totals so a member holding `finance.proposal.approve` org-wide approves too), with the cash flag (a net pay of 5 million or more paid in cash raises `anomaly_cash.payroll_limit`, approved one by one). Both stay refused until the accountant confirms the account map (#2535). Each person's bank (#2897): `payroll_employee.bank_code`, a plain column classified `payment` that holds a code of the bank list kept as data in `@crove/l10n-vn` (`VN_BANKS`, status `commentary` until the accountant checks it with the payroll rows, #2535; no BIN written without a source), set by `hr.payroll.employee.add` and `.edit`, read only by the audited `hr.payroll.employee.get` and, next, the bank file export, and cleared by the erasure (a leaver who is not erased may still have the account number and the bank set, to pay what is still owed, #2905; an erased person may not); the export will then cut the file by the bank chosen at export and write the bank's name from the list (the export cut by bank is the next PR). **The card of the month** (screen "Bảng lương", an approved month; `hr.payroll.settlement` over `finance.payroll.settlement`, owners and admins): where the posting stands (not asked for, waiting in the Inbox, posted, reversed) and, once it is posted, where each payment stands (net pay, insurance, union fee, tax: not asked for, waiting in the Inbox, recorded), read by finance from its books and the open proposals, with no name and no amount; the card offers only the next step, the posting (`finance.payroll_posting.record`) and then each payment (`finance.payroll_payment.record`, paid by bank or cash, the account the money left and the date) through the ordinary proposal request, approved in the Inbox. Nothing on the card posts, and Ludy never makes a transfer. **The bank bulk-salary file** (`hr.payroll.bank_file.get`, `GET /api/payroll-bank-file/<runId>.xlsx?bank=...&columns=...`): one row per person with the net pay of an approved run, in a generic layout whose columns the person picks, cut by bank (#2897): the `bank` parameter carries the code of a bank of `VN_BANKS`, a file holds the people whose record names that bank, the bank column is the list's short name, the amounts of every bank together must equal the net pay frozen at approval before any file is made, a person with no bank refuses the export with a count, and the answer counts the people in other banks' files (no stored template, so no table and no setup); a sensitive read with fresh MFA that opens the sealed account numbers only after its audit row, all cells strings with the Text format (a name that reads as a formula stays inert), a run with a line not calculated (an adjustment line is folded into its person's amount, and a person whose total comes out negative refuses the export with a count only, #2932), a total that differs from the net pay frozen at approval, a run that is not `approved` (paid or closed gives no second file), a person with no account number or more than 500 people refuses the file, no stored blob, an audit row of the download with counts only, `private, no-store`, Ludy never initiates a payment. The saved bank templates (#2893): `hr.payroll.bank_template.create`, `.edit`, `.delete` and `.list` on `crove_hr.payroll_bank_template` (owners and admins, per legal entity), and the screen "Mẫu file lương"; the export choosing a saved template (#2893: `template=<id>` on the download route, a template of the run's legal entity; the file follows its columns in its order, `sequence` being the file's `seq`, its headers and its remark text, all string cells; the bank cell stays the list's short name; without a template the generic layout). **The bank screen** (#2933, `apps/app/src/routes/bank.tsx`): under an open money-out statement line an owner or admin sees the payroll payments of posted months whose amount equals the line (`bank.payrollMatch`: kind, month, amount, and whether the description also names it; never a person), the coworker's one line on why (`bank.payrollExplain`, asked by a button, display only, absent with AI off, busy, over budget or refused), and "Ask for this payment", which sends the ordinary payment request with the line (`finance.payroll_payment.record`, `bankLineId`) for a person to approve in the Inbox; it looks at the first 50 open money-out lines of a month. Still to build: the remaining screens | 3; the accountant's check of row 18 |
| 5 (#2533) | The exports: the D02-LT, the quarterly and annual PIT data and schedules, the certificate data. **Built** (updated in #3437): pure builders in `modules/hr/src/declarations.ts` (each document names "bảng kê để khai báo", its layout version `ludy-hr-d02lt/2`, `-05kk/1`, `-05qtt/1`, `-03tncn/1` and a draft banner naming the unconfirmed rows 9, 14, 15); the employee's birth date, sealed tax code and insurance number and the per-year authorization to finalize (`hr.payroll.employee.finalization.set`); the sensitive query `hr.payroll.declaration.get` and the authenticated route `GET /api/payroll-export/<d02lt\|kk\|qtt\|certificate>.xlsx` (audit before the sealed values open, `private, no-store`, string-only text cells, `exportSlots`, no file over 5,000 people); the screen "Bảng kê khai báo" whose print view is the PDF. Nothing is sent and there is no XML. The annual payable tax is left blank; `D02-LT` (`ludy-hr-d02lt/2`) carries position, workplace, and contract type (only the initial clinic remains unheld) | 3; the accountant's check of rows 9, 14, 15 |
| 6 (#2534) | The coworker: prepare, flag, explain, on the pseudonymized sheet | 3 |
| 7 (#2535) | owner-action: the accountant confirms the rule rows and gives the worked examples | none |
| 8 (#2536) | owner-action: a lawyer answers the personal-data, retention and XSD questions | none |
| 9 (#2537) | owner-action: a small employer gives an anonymized month, the bank template, the accepted D02-LT and a filed return | none |
| 10 (#2538) | owner-action (M3 Paid pilot, P2): decided (2026-11-08 who may read salaries, section 6.6; 2026-11-15 HR enabled by default on Ludy Cloud and Ly mapped as HR coworker, section 6.6 and ADR-0046) | none |
| 11 (#2539) | Icebox, P3: payslip by email | 3 |
| 12 (#2540) | M3 Paid pilot, P2 (Stage 1, reopened 2026-11-15): lightweight time-keeping inputs and annual leave balances | 3 |
| 13 (#2541) | M3 Paid pilot, P2 (Stage 2, reopened 2026-11-15): labor contracts, the labor management register and 01/PLI report data, 13th-month pay, severance calculation (job-loss allowance calculation, foreign employees, piece-rate/hourly staff, and finalization filing wait beyond Stage 2; HTKK XML stays gated on #2536) | 5, 12 (#2540), and the lawyer's answers (#2536) for HTKK XML |

Each issue says in its acceptance what the finance coworker does on that screen, that the core works with AI off, and that a person approves every posting and every month.

## 11. Stage 15: Chat notifications and mobile deep-links (Telegram & Slack)

### Owner decisions (2026-12-08)

- **Channels:** Telegram Bot and Slack Incoming Webhook ship first (100% free open-source integration that runs on `docker compose up` with zero DOS Cloud dependency). Zalo OA is deferred to a follow-up phase.
- **Security and PDPL boundary ([ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md) and Stage 10A PDPL rules):** notifications are link-only and use authenticated mobile deep-links. External chat webhooks never auto-approve leave, attendance, or payroll, and chat messages never carry salary figures, tax or BHXH numbers, bank accounts, or downloadable salary PDFs. Recipients receive strictly authenticated links to `/o/<slug>/hr/my` and `/o/<slug>/hr/attendance?tab=approvals`, where Ludy enforces sign-in, org membership, and permissions.
- **3-gate check (`AGENTS.md`):**
  - **Fit:** daily attendance reminders and monthly payroll notices serve tasks every small business runs monthly or more often.
  - **Smallest slice:** an admin pastes a Slack Incoming Webhook URL or Telegram bot token once, and each employee completes a 1-step Telegram opt-in or revoke.
  - **AI part:** deterministic rules only (0 AI calls / 0 VND). Core workflows work with AI off, and a person approves every leave, attendance, and payroll step inside Ludy.

### Four-table design

All Stage 15 tables live in schema `ludy_hr`, use `PRIMARY KEY (org_id, id)` (or org-scoped composite keys) with `ludy_kernel.apply_tenant_rls`, and keep sealed credentials and agent access closed:

1. `ludy_hr.chat_channel`: org-scoped channel configuration (provider `telegram` or `slack`, enabled state, and non-secret display metadata).
2. `ludy_hr.chat_channel_target`: target routing and sealed credentials (`CredentialBroker` envelope for Telegram bot tokens / chat targets or Slack Incoming Webhook URLs) guarded by the `chat_summary_meta_ok` CHECK constraint so no secret or sensitive payroll detail leaks into metadata. Sealed columns and agent reads stay closed.
3. `ludy_hr.member_chat_link`: 1-step employee opt-in and revoke link associating an org member with their Telegram chat target for personal link-only notifications.
4. `ludy_hr.chat_delivery`: deterministic notification dispatch log (missing-punch reminders, L1/HR pending approval digests, and payslip publish notices) with idempotency and delivery status, storing and emitting link-only references with zero salary or PDPL payloads.

### Stage 15 build issues

Each step is one issue, one worktree, and one PR targeting `dev`, starting with Step 0 invariant pre-registration before any migration or runtime change:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S15-0` | [#7123](https://github.com/DOS/Ludy/issues/7123) | Step 0 invariant pre-registration (`rls-matrix`, `channel-credentials`, `org-app-public-definers`, `app-gate-keeping`) | none |
| `S15-1` | [#7126](https://github.com/DOS/Ludy/issues/7126) | Channel setup (Telegram Bot + Slack Webhook), sealed credentials via `CredentialBroker`, member Telegram opt-in/revoke, worker delivery | `S15-0` (#7123) |
| `S15-2` | [#7127](https://github.com/DOS/Ludy/issues/7127) | Daily missing-punch attendance reminders and L1/HR pending approval digest notifications (deep-links to `/o/<slug>/hr/attendance?tab=approvals`) | `S15-1` (#7126) |
| `S15-3` | [#7128](https://github.com/DOS/Ludy/issues/7128) | PDPL-safe link-only payslip publish chat notifications (`/o/<slug>/hr/my`) and Stage 15 Playwright E2E suite | `S15-1` (#7126), `S15-2` (#7127) |

## 12. Stage 16: CTV, freelancer, and seasonal contractor payouts (10% PIT, 08/CK-TNCN, VietQR)

### Owner decisions (2026-12-08)

- **Scope (OPC & SME Fit):** Isolated CTV, freelancer, and seasonal contractor directory (`ludy_hr.contractor`, `ludy_hr.contractor_commitment`, `ludy_hr.contractor_payout`) separate from salaried `ludy_hr.payroll_employee` so compulsory BHXH, `D02-LT`, `01/PLI`, and `05-1/BK-QTT-TNCN` are never contaminated.
  - **Fit:** paying collaborators, freelancers, and seasonal contractors is a recurring monthly or per-gig task for OPCs and SMEs.
  - **Smallest slice:** one person can add a contractor, record a payout, and generate a VietQR payment or `05-2/BK-QTT-TNCN` draft with zero setup.
  - **AI part:** Ly coworker (`hr.contractor_payout_check`) summarizes compliance flags; all calculations are deterministic, core flows work with AI off, and a person approves payouts and ledger postings.
- **Security & PDPL (`Law 91/2025/QH15`):** `SubjectVault` (`ludy:s1:`) sealed columns (`national_id_sealed`, `tax_code_sealed`, `bank_account_sealed`) with single-column positively anchored CHECK constraints, tenant RLS (`ludy_kernel.apply_tenant_rls`) plus `mcp_sealed_closed`, 10-year tax/accounting retention (`hr.contractor.erase`), and `org_purge`.
- **Withholding rules (`decimal.js`, TT111/2013 Dieu 25):**
  - Resident `< 2,000,000` VND per payout: `0%` PIT plus a `split_payment_warning` flag when monthly cumulative payouts reach `>= 2,000,000` VND.
  - Resident `>= 2,000,000` VND per payout: `10%` PIT unless the contractor has a valid `tax_code_sealed` and an active `08/CK-TNCN` commitment for `tax_year` (`0%`).
  - Non-resident: `20%` PIT (no `08/CK-TNCN` exemption).
- **Payout & Ledger Posting:** Non-custodial NAPAS VietQR per contractor (owner/admin, 5-min MFA step-up, `CTV<YYYYMM>` zero-PII memo); Finance `journal_voucher.record` proposal via `kernel.proposal.request` supporting TT133 (`6422`/`6421`/`154`) and TT99 (`6427`/`6417`/`622`/`6277`) Dr gross, Cr `3335` PIT, Cr `3388` zero-setup default payable (or `1121`/`1111` for direct settlement), flagged commentary pending [#2535](https://github.com/DOS/Ludy/issues/2535).
- **Reporting & AI (`hr.contractor_payout_check`):** `05-2/BK-QTT-TNCN` XLSX/print export with `BAN NHAP` draft banner pending [#2535](https://github.com/DOS/Ludy/issues/2535) / [#2536](https://github.com/DOS/Ludy/issues/2536) (no HTKK XML before [#2536](https://github.com/DOS/Ludy/issues/2536)); Ly coworker `hr.contractor_payout_check` reads strictly pseudonymized `C1..Cn` compliance flags with zero PII sent to the LLM and full deterministic fallback when AI is off.

### Stage 16 build issues

Each step is one issue, one worktree, and one PR targeting `dev`, starting with Step 0 invariant pre-registration before any migration or runtime change:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S16-0` | [#7405](https://github.com/DOS/Ludy/issues/7405) | Step 0 invariant pre-registration | none |
| `S16-1` | [#7406](https://github.com/DOS/Ludy/issues/7406) | Contractor directory, `SubjectVault` sealing, `08/CK-TNCN`, PDPL erasure & `org_purge` | `S16-0` (#7405) |
| `S16-2` | [#7407](https://github.com/DOS/Ludy/issues/7407) | CTV payouts, 10%/20% PIT, VietQR & TT133/TT99 ledger posting | `S16-1` (#7406) |
| `S16-3` | [#7408](https://github.com/DOS/Ludy/issues/7408) | `05-2/BK-QTT-TNCN` export, Ly AI `hr.contractor_payout_check` & Stage 16 Playwright E2E suite | `S16-1` (#7406), `S16-2` (#7407) |

## 13. Stage 17: Zalo OA HR notifications and public Pre-boarding portal

### Owner decisions (2026-12-09)

- **Scope (OPC & SME Fit):** Extend Stage 15 HR chat notifications with **Zalo OA** (`openapi.zalo.me/v3.0/oa/message/cs`) and add a zero-login, zero-CAPTCHA **public Pre-boarding portal** (`/-/preboard#<token>`) connected to recruiting offers and employee onboarding.
  - **Fit:** Vietnamese SME employees use Zalo daily for payslip releases and leave/attendance alerts, and HR teams collect pre-employment IDs, tax codes, BHXH numbers, and bank details on every hire.
  - **Smallest slice:** Admins save a Zalo OA token (with optional OA ID) in HR Chat Notification settings while staff opt in with PDPL consent on `/hr/my`; HR sends a 1-click pre-boarding invite (`/-/preboard#<token>`) from a signed offer or standalone, and approves submitted details into `ludy_hr.payroll_employee` with 1 click.
  - **AI part:** Pre-boarding optional ID scan reuses sandboxed 0-LLM `ludy-extract` + `proposeIdOcrDraft` (no raw images stored); Ly coworker `hr.preboarding_readiness` summarizes readiness and missing fields using strictly pseudonymized `C1..Cn` aliases (zero PII to LLM, metered under `hr`, full deterministic fallback when AI is off, human HR approves every hire).
- **Security & PDPL (`Law 91/2025/QH15`):**
  - `ludy_hr.chat_channel_target` stays definer-only via `CredentialBroker` (`{ kind: 'zalo_oa', oaAccessToken, oaId? }`); Zalo OA messages contain PDPL-safe deep-links only (zero salary or PII); employee `zalo_oa` opt-ins require explicit PDPL consent and erase cleanly on PDPL erasure.
  - `ludy_hr.preboarding_invite` stores hashed capability tokens (`token_hash` via SHA-256), `org_id` + `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls`, `mcp_sealed_closed`, `org_purge` cleanup, `pdpl_consent_at`/`pdpl_notice_version`, and `SubjectVault` (`ludy:s1:`) positively anchored CHECK constraints on `national_id_sealed`, `tax_code_sealed`, `insurance_number_sealed`, and `bank_account_sealed`.
  - Public capability edge (`apps/kernel/src/hr-preboarding-http.ts`) enforces POST JSON tokens (never URL query strings), rate limiting, `org_app_on(..., 'hr')`, and opaque `404` on invalid/expired/revoked tokens. Masked PII inspection in HR UI requires 5-minute MFA step-up.

### Stage 17 build issues

Each step is one issue, one worktree, and one PR targeting `dev`, starting with Step 0 invariant pre-registration before any migration or runtime change:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S17-0` | [#7793](https://github.com/DOS/Ludy/issues/7793) | Step 0 invariant pre-registration (`rls-matrix`, `member-vy-background`, `org-app-public-definers`, `app-gate-keeping`) | none |
| `S17-1` | [#7794](https://github.com/DOS/Ludy/issues/7794) | Zalo OA channel for PDPL-safe HR notifications, sealed credentials, employee opt-in & worker delivery | `S17-0` (#7793) |
| `S17-2` | [#7795](https://github.com/DOS/Ludy/issues/7795) | Public Pre-boarding portal (`/-/preboard`) with 0-LLM OCR, `SubjectVault` sealing, `org_purge` & 1-click HR approval | `S17-0` (#7793) |
| `S17-3` | [#7796](https://github.com/DOS/Ludy/issues/7796) | Ly AI `hr.preboarding_readiness` coworker & Stage 17 Playwright E2E suite | `S17-1` (#7794), `S17-2` (#7795) |

## 14. Stage 18: Smart Shift Operations (weekly copy, draft/publish, open shifts & Ly schedule check)

### Owner decisions (2026-12-10)

- **Scope (OPC & SME Fit):** Extend Stage 7A shift scheduling (`modules/hr/src/shifts.ts`, `/hr/attendance`, `/hr/my`) for Vietnamese SME retail, F&B, clinic, and service teams without adding new top-level pages or enterprise factory complexity.
  - **Fit:** Managers rebuild weekly rosters, fill last-minute vacant shifts, and check labor rest/overtime limits every week.
  - **Smallest slice:** 1-click Copy Week (1 to 4 weeks) into editable draft shifts, 1-click Publish Week (with optional PDPL-safe link-only Chat/Zalo OA notify), and self-service open-shift bidding on `/hr/my` with manager 1-click approval.
  - **AI part:** Copy, publish, conflict detection (`< 12h` short rest, approved leave/trips, org holidays, annual 200h/300h OT cap), and open-shift claims run 100% deterministically (0 AI calls). Ly coworker `hr.shift_schedule_check` reviews the week's schedule using strictly pseudonymized `E1..En` and `S1..Sn` aliases (zero names, PII, or free-text notes sent to the LLM; metered under `hr`; full deterministic fallback when AI is off; never auto-publishes rosters or auto-approves claims).
- **Schema & Security:**
  - `ludy_hr.shift_assignment`: adds `publish_status` (`'draft' | 'published'`, default `'published'`) and `published_at`. Employees only see `'published'` shifts on `/hr/my`.
  - `ludy_hr.shift_open_slot` & `ludy_hr.shift_open_claim`: tenant RLS (`ludy_kernel.apply_tenant_rls`, `le_scope`), reuses existing `ludy_hr.is_active_linked_employee` and `ludy_hr.has_managed_department` (zero new public definers), cleans up cleanly in `ludy_kernel.org_purge` and PDPL erasure.
  - Optional roster publish / open-shift decision notifications reuse Stage 15/17 `chat_delivery` (Telegram, Slack, Zalo OA) with strictly link-only PDPL-safe deep-links (`/o/<slug>/hr/my`).

### Stage 18 build issues

Each step is one issue, one worktree, and one PR targeting `dev`, starting with Step 0 invariant pre-registration before any migration or runtime change:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S18-0` | [#7863](https://github.com/DOS/Ludy/issues/7863) | Step 0 invariant pre-registration (`rls-matrix`) | none |
| `S18-1` | [#7864](https://github.com/DOS/Ludy/issues/7864) | Schema migration, weekly roster copy (1..4 weeks), draft/publish lifecycle & Chat/Zalo OA notify | `S18-0` (#7863) |
| `S18-2` | [#7865](https://github.com/DOS/Ludy/issues/7865) | Open shift slots & employee self-pickup bidding on `/hr/my` with 12h rest & leave guards | `S18-0` (#7863), `S18-1` (#7864) |
| `S18-3` | [#7866](https://github.com/DOS/Ludy/issues/7866) | Ly AI `hr.shift_schedule_check` coworker & Stage 18 Playwright E2E suite | `S18-1` (#7864), `S18-2` (#7865) |

## 15. Stage 19: Monthly Timesheet Freeze & Employee Sign-off

### Owner decisions (2026-12-10)

- **Scope (OPC & SME Fit):** Close the pre-payroll monthly attendance confirmation gap compared with Vietnamese and global SME HR suites (`MISA AMIS`, `Base.vn`, `Tanca`, `1Office`, `BambooHR`, `Gusto`) inside existing `/hr/attendance` and `/hr/my` screens without adding new top-level navigation entries.
  - **Fit:** Every SME runs a monthly attendance cutoff before computing and posting payroll; employee sign-off before locking payroll prevents ~80% of post-payslip disputes and payroll reruns.
  - **Smallest slice:** HR clicks once to publish a monthly timesheet review period (`hr.timesheet_period.publish`) with a default 48h confirmation deadline and optional PDPL-safe link-only Chat/Zalo OA notice; employees confirm or submit a dispute (optionally pre-filling Stage 9A attendance correction) on `/hr/my`; HR resolves disputes and locks the period (`hr.timesheet_period.lock`) before `hr.attendance.rollup_to_payroll` (soft pre-freeze warning if unlocked so existing defaults still work with zero setup).
  - **AI part:** Timesheet aggregation, confirmation tracking, disputes, lock/reopen, and `hr.today` alerts run 100% deterministically via `decimal.js` (0 AI calls). Ly coworker `hr.timesheet_freeze_check` summarizes pre-freeze anomalies using strictly pseudonymized `E1..En` aliases (zero names, CCCD, bank accounts, or free-text notes sent to the LLM; metered under `hr`; complete deterministic fallback when AI is off; never auto-locks periods or resolves disputes).
- **Schema & Security:**
  - `ludy_hr.timesheet_period` & `ludy_hr.timesheet_confirmation`: `org_id`, `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls`, `le_scope`, `mcp_sealed_closed`, `member_vy_sealed_closed`, reuse existing `ludy_hr.is_active_linked_employee` and `ludy_hr.has_managed_department` (zero new public definers), clean cleanup in `ludy_kernel.org_purge` and PDPL employee erasure.
  - Optional timesheet publish / dispute-resolution notices reuse Stage 15/17 `chat_delivery` (`timesheet_published`, `timesheet_dispute_resolved`) with strictly PDPL-safe deep-links (`/o/<slug>/hr/my?timesheetPeriodId=...`) and zero salary figures or employee notes.

### Stage 19 build issues

Each step is one issue, one worktree, and one PR targeting `dev`, starting with Step 0 invariant pre-registration before any migration or runtime change:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S19-0` | [#8004](https://github.com/DOS/Ludy/issues/8004) | Step 0 invariant pre-registration (`rls-matrix`) | none |
| `S19-1` | [#8005](https://github.com/DOS/Ludy/issues/8005) | Migration, period publish/lock/reopen lifecycle, soft rollup warning & PDPL Chat/Zalo OA notify | `S19-0` (#8004) |
| `S19-2` | [#8006](https://github.com/DOS/Ludy/issues/8006) | Employee self-service confirm/dispute commands & `/hr/attendance` + `/hr/my` UI | `S19-0` (#8004), `S19-1` (#8005) |
| `S19-3` | [#8007](https://github.com/DOS/Ludy/issues/8007) | Ly AI `hr.timesheet_freeze_check` coworker & Stage 19 Playwright E2E + 375px WCAG 2.2 AA | `S19-1` (#8005), `S19-2` (#8006) |

## 16. Stage 20: Payroll Variance Workbench, AI Ly Variance Digest & Built-in VN Bank Payout Presets

### Owner decisions (2026-12-11)

- **Scope (OPC & SME Fit):** Close two monthly payroll preparation and payout gaps identified against Vietnamese and global SME HR suites (`MISA AMIS`, `Base.vn`, `1Office`, `Gusto`) inside existing `/hr/payroll` and `/hr/payroll/bank-templates` screens without adding new top-level navigation entries or new database tables:
  - **Fit:** Every SME owner, HR lead, or accountant checks month-over-month payroll movements before approving payout and exports a bulk bank-transfer workbook for payroll settlement every month.
  - **Smallest slice:**
    - On `/hr/payroll`, selecting or opening any payroll run compares it automatically against the prior month run of the same legal entity (zero setup) using `decimal.js` delta totals, headcount changes (joiners, leavers, unchanged), department roll-ups, and rule-based variance reason tags.
    - For bank payout exports (`VCB`, `TCB`, `BIDV`, `MB`), 1-click built-in presets remove manual 6-column setup on `/hr/payroll/bank-templates` and `/hr/payroll`, paired with a count-only pre-download readiness summary (`hr.payroll.bank_file.summary`) and an explicit toggle between single-bank (`same_bank`, default) and interbank all-employee batch export (`all_employees`).
  - **AI part:** All variance totals, line folding, reason flags, bank readiness counts, and XLSX cell formatting run 100% deterministically (0 AI calls). Ly coworker `hr.payroll_variance_digest` (`S20-2`) summarizes key MoM movers using strictly pseudonymized `E1..En` and `D1..Dn` aliases (zero employee names, codes, CCCD, bank accounts, or free-text notes sent to the model; metered under `hr`; complete VI/EN deterministic fallback when AI is off or out of budget; humans always review and click Approve / download bank files themselves).
- **Schema & Security:**
  - Zero new migrations required: Stage 20 reuses existing `payroll_run`, `payroll_line`, `payroll_bank_template`, sealed employee bank records, and `audit_event`.
  - Cross-org and cross-legal-entity baseline runs in `hr.payroll.run.variance` return `404` (`not found`).
  - `hr.payroll.bank_file.get` and `GET /api/payroll-bank-file/:file` preserve MFA step-up (`STEP_UP_REQUIRED`), `sensitive: true` audit-before-read, `hr.payroll.bank_file.export` audit-before-bytes, frozen net-pay total reconciliation, refusal on missing employee bank accounts or bank codes, and Text-only formula-inert XLSX cell formatting.

### Stage 20 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S20-1` | [#8137](https://github.com/DOS/Ludy/issues/8137) | Month-over-month payroll variance API (`hr.payroll.run.variance`) & `/hr/payroll` Variance Workbench UI | none |
| `S20-2` | [#8138](https://github.com/DOS/Ludy/issues/8138) | Ly AI `hr.payroll_variance_digest` coworker (`E1..En`) & Stage 20 Playwright E2E + 375px WCAG 2.2 AA | `S20-1` (#8137) |
| `S20-3` | [#8139](https://github.com/DOS/Ludy/issues/8139) | Built-in VN bank presets (`VCB`/`TCB`/`BIDV`/`MB`), count-only `hr.payroll.bank_file.summary`, interbank `all_employees` export & `/hr/payroll` + `/hr/payroll/bank-templates` UX | none |

## 17. Stage 21: Employee Lifecycle Automation (Stage 20B)

### Owner decisions (2026-12-12)

- **Scope (OPC & SME Fit):** Automate monthly SME employee lifecycle follow-ups (30/60-day probation check-in/end reminders and cross-module offboarding clearance & final settlement sync) inside existing `/hr/employees` and `/hr/my` screens without adding top-level navigation entries or database migrations:
  - **Fit:** SME founders and HR handle probation conversions and departing employee handovers every month; missed 30/60-day probation deadlines or unsettled advances/leave/assets cause payroll errors and disputes.
  - **Smallest slice:**
    - `S21-1`: Probation Milestone Queue on `/hr/employees` (`hr.probation.due_queue`) highlighting upcoming/overdue 30-day check-ins and end-of-probation (`probation_end_on`) reviews, plus 1-click deduplicated PDPL-safe Zalo OA / Telegram / Slack reminders (`hr.probation.reminders.send`).
    - `S21-2`: Cross-module Pre-Exit Readiness (`preExitReadiness` in `hr.offboarding.checklist` across unreturned assets, pending leave requests, pending attendance corrections, unconfirmed timesheets, and open salary advances), 1-click PDPL clearance reminder (`hr.offboarding.clearance_remind`), and 1-click final leave/severance/advance sync into the open `draft` payroll run (`hr.offboarding.sync_final_settlement`).
  - **AI part:** Lifecycle milestone math, pre-exit blocker aggregation, chat reminder delivery, and settlement calculation run 100% deterministically via `decimal.js` (0 new AI calls); existing Stage 5B `hr.probation.brief.read` and Stage 8D `hr.asset_clearance.ai_source` remain available for optional Ly drafting.
- **Schema & Security:**
  - Zero database migrations required: reuses `ludy_hr.payroll_employment`, `probation_review`, `offboarding_task`, `employee_asset_handover`, `leave_request`, `attendance_correction`, `timesheet_confirmation`, `salary_advance_request`, `payroll_run`/`payroll_line`, and RLS-scoped `ludy_hr.chat_delivery`.
  - Chat reminders (`probation_milestone_reminder`, `offboarding_clearance_reminder`) carry PDPL-safe link-only payloads (`/o/<slug>/hr/...`) with zero salary amounts or private review/medical notes and respect consent + opt-in checks.

### Stage 21 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S21-1` | [#8267](https://github.com/DOS/Ludy/issues/8267) | Probation 30/60-day milestone queue & Zalo OA / Telegram PDPL reminders | none |
| `S21-2` | [#8268](https://github.com/DOS/Ludy/issues/8268) | Offboarding cross-module pre-exit readiness, Zalo/Telegram clearance notices & final payroll sync | none |
| `S21-3` | [#8269](https://github.com/DOS/Ludy/issues/8269) | Stage 21 Playwright E2E + desktop & 375px mobile WCAG 2.2 AA | `S21-1` (#8267), `S21-2` (#8268) |

## 18. Stage 22: SME Recruiting & Onboarding Automation

- **Owner decision (2026-12-12, `ask_question` popup `A1`):** Automate Vietnam SME hiring from job posting and interview follow-up through 1-click conversion into active employee & contract records without duplicate manual entry.
- **Fit & smallest slice:**
  - **One-person setup-free defaults (`S22-1`):** Built-in deterministic **VN SME JD Template Catalog** (`HR_SME_JD_TEMPLATES`: 6 core roles including General Accountant, Sales/CS, HR & Admin, Store Cashier/Warehouse, Software Engineer, Marketing Content) with localized role descriptions, interview criteria hints, default `payFunction`, `contractType`, and Labor Code Art. 25 probation cap defaults; **Interview & Pipeline Follow-up Queue** (`hr.recruiting.follow_up_queue`) surfacing upcoming interviews (`<= 24h`), overdue scorecards (`> 24h` post-interview with zero `interview_scorecard`), and offer-accepted candidates awaiting hire conversion; plus 1-click PDPL-safe manager/interviewer/HR reminders (`hr.recruiting.reminders.send`, `R2/external`) via `ludy_hr.chat_delivery` (`/o/<slug>/hr/recruiting?candidateId=...`).
  - **1-click Offer & Pre-boarding Handover (`S22-2`):** Read-only `hr.recruiting.candidate.hire_preview` aggregating accepted `ludy_hr.job_offer` terms and masked `ludy_hr.preboarding_invite` SubjectVault readiness; enhanced `hr.recruiting.candidate.hire` defaulting omitted salary/start/contract/probation fields from accepted offer (clamping derived default probation end dates dynamically to the selected `probationRoleTier` cap under Art. 25 via `PROBATION_CAPS` / `prepareEmploymentTerms`, e.g., `180` days for `enterprise_manager`, `60` days default for `college_or_above`, `30` days for `intermediate_technical`, validated against `checkLaborContractTerms`), preserving SubjectVault `employee_id = invite.id` (or reusing existing approved `preboarding_invite.employee_id`) so sealed CCCD/tax/BHXH/bank credentials transfer with **zero duplicate employee rows** and **zero unsealing**, and marking `preboarding_invite.status = 'approved'`.
  - **AI part:** Template lookup, pipeline queue evaluation, PDPL chat dispatch, SubjectVault sealing handover, and Labor Code Art. 25 bounds run 100% deterministically (core works with AI off). When AI is enabled, HR coworker **Ly** remains available through existing metered endpoints (`hr.recruiting.jd_draft.authorize`, `hr.recruiting.cv.extract.request`, `hr.recruiting.invite_draft.context`) with human approval before saving.
- **Schema & Security:**
  - Zero database migrations required: reuses `ludy_hr.job_opening`, `candidate`, `interview_scorecard`, `job_offer`, `preboarding_invite`, `payroll_employee`, `payroll_employment`, `chat_delivery`, and `member_chat_link`.
  - Multi-legal-entity scoping enforced via `legalEntityScopeSql` + `assertLegalEntityAllowed` (cross-tenant 404, cross-LE 403), `inLeScope` channel scoping, and `HR_CHAT_SUMMARY_META_KEYS` non-PII guard (never leaks candidate email, phone, CCCD, CV notes, or offered salary into chat payloads).

### Stage 22 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S22-1` | [#8389](https://github.com/DOS/Ludy/issues/8389) | VN SME JD templates catalog, interview follow-up queue & PDPL chat reminders | none |
| `S22-2` | [#8390](https://github.com/DOS/Ludy/issues/8390) | 1-click Offer & Pre-boarding handover (`hire_preview` + SubjectVault-safe `candidate.hire`) | none |
| `S22-3` | [#8391](https://github.com/DOS/Ludy/issues/8391) | Stage 22 Playwright E2E + desktop & 375px mobile WCAG 2.2 AA | `S22-1` (#8389), `S22-2` (#8390) |

## 19. Stage 23: Contract Lifecycle Queue, Salary Addendum & eSign Sync

- **Owner decision (2026-12-12, `ask_question` popup `A1`):** Automate monthly Vietnam SME contract administration end to end: expiring fixed-term renewal tracking under Labor Code 2019 Art. 20, standardized bilingual salary/title addendum creation, Ludy Ký kết (`eSign`) tracking, and automatic sync into payroll employment terms once signed.
- **Fit & smallest slice:**
  - **One-person setup-free defaults (`S23-1`):** Built-in deterministic **VN SME Contract Addendum Template Catalog** (`HR_SME_ADDENDUM_TEMPLATES`: 4 common bilingual VI/EN templates covering periodic salary raise, title/role promotion, allowance adjustment, and contract addendum extension) with 1-click fill in Addendum creation; **Contract Lifecycle & Art. 20 Queue** (`hr.contract.lifecycle_queue`) surfacing active employees with `fixed_term_expiring` (within `horizonDays`, default 30 days, flagging urgent `<= 15` days and Labor Code 2019 Art. 20(2) conversion requirement when `consecutiveFixedTermCount >= 2`), `fixed_term_expired`, and `addendum_pending`; plus PDPL-safe link-only Zalo OA / Telegram / Slack contract reminders (`hr.contract.reminders.send`, `R2/external`) to in-scope `owner | admin` managers or org admin fallback (`/o/<slug>/hr/employees?employeeId=<uuid>&tab=contracts`) carrying zero employee salary or personal data.
  - **1-click Addendum eSign Bridge & Auto-Employment Sync (`S23-2`):** Additive migration extending `ludy_hr.contract_addendum` (`sign_envelope_id`, `signed_pdf_file_id`, `esign_status`, `synced_employment_id`, `synced_at`) while preserving `ludy_hr.contract_addendum_write_guard()` immutability and PDPL erasure; `hr.addendum.esign.link` (validating `sourceKind = 'hr_contract'` via `sign.envelope.get`) and `hr.addendum.esign.sync` polling pending envelopes and, when `completed`, idempotently appending the updated `ludy_hr.payroll_employment` row (applying `new_pay_rate` via `decimal.js` arithmetic + updating `payroll_employee.job_title` when `new_title` is set, respecting `assertDraftOrNoPayrollRun` and `assertStage6bNotSelfApprover`).
  - **AI part:** Template catalog, Art. 20 expiration queue, PDPL chat dispatch, eSign linking, and `payroll_employment` sync execute 100% deterministically (core works with AI off). When AI is enabled, HR coworker **Ly** remains available through existing metered `hr.addendum_check` / `hr.addendum.check.read` for clause sanity review before human approval and issuance.
- **Schema & Security:**
  - `S23-1` requires zero DB migrations; `S23-2` adds nullable columns and a partial index `(org_id, esign_status)` on `ludy_hr.contract_addendum` (already RLS-guarded by `ludy_kernel.apply_tenant_rls`) with trigger function `SET search_path = pg_catalog, pg_temp`.
  - Enforces `MANAGERS` (`owner | admin`), `legalEntityScopeSql`, `assertLegalEntityAllowed`, `erased_at IS NULL`, `HR_CHAT_SUMMARY_META_KEYS` zero-PII guard, and `assertStage6bNotSelfApprover`.

### Stage 23 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S23-1` | [#8478](https://github.com/DOS/Ludy/issues/8478) | Contract expiry & Art. 20 queue, SME addendum templates & PDPL Zalo OA reminders | none |
| `S23-2` | [#8479](https://github.com/DOS/Ludy/issues/8479) | 1-click salary addendum eSign link/sync & auto-update of payroll employment | none |
| `S23-3` | [#8480](https://github.com/DOS/Ludy/issues/8480) | Stage 23 Playwright E2E + desktop & 375px mobile WCAG 2.2 AA | `S23-1` (#8478), `S23-2` (#8479) |

## 20. Stage 24: Payroll-to-GL Reconciliation (334/338/3335) & 1-Click Monthly Filing Pack

- **Owner decision (2026-12-13, `ask_question` popup `A1`):** Close the monthly SME month-end reconciliation loop between Ludy Nhân sự and Ludy Kế toán: tie out payroll obligations (`334` net pay, `338x` BHXH/BHYT/BHTN/KPCĐ, `3335` PIT withheld, `141` advance offsets) against posted Finance general-ledger balances and `05/KK-TNCN` declarations, and bundle a 1-click self-filing Excel pack (`GL Tie-Out` + `D02-LT` + `05/KK-TNCN`).
- **Fit & smallest slice:**
  - **One-person setup-free defaults (`S24-1`):** Read-only reconciliation query (`hr.payroll.gl_reconcile.read`) over frozen approved/paid/closed `ludy_hr.payroll_run` rows using `@ludy/l10n-vn` `buildPosting` & `PAYROLL_POSTING_MAPS` + cross-module RPC queries `finance.payroll_posting.regime` and `finance.ledger.period` (strictly zero cross-module SQL from `modules/hr`), plus `ludy_kernel.proposal` pending accrual/payment status and `05/KK-TNCN <-> 3335` PIT tie-out. Works cleanly out-of-the-box even while `#2535` posting map status is `commentary` (`mapStatus: 'commentary' | 'confirmed'`), never failing 409 on read. Surfaced in `HrPayrollGlReconcilePanel` inside `/hr/declarations` and linked from `/hr/payroll`.
  - **1-click Monthly Filing Pack Export (`S24-2`):** Audited multi-sheet Excel generator (`hr.payroll.filing_pack.export`) bundling Sheet 1 (`GL Tie-Out 334/338/3335` + `DECLARATION_NOTICE` / `DECLARATION_NOT_SENT`), Sheet 2 (`D02-LT` monthly BHXH rows), and Sheet 3 (`05-KK-TNCN` quarterly PIT summary) into one `.xlsx` download, writing the zero-PII audit row BEFORE returning bytes (`no row, no download`) and keeping protected `http.ts` untouched.
  - **AI part:** Core GL account math (`decimal.js`), obligation deltas, readiness checks, and multi-sheet `.xlsx` generation run 100% deterministically (core works with AI off). When AI is enabled, HR coworker **Ly** (`hr.payroll.gl_reconcile.explain`) reads strictly anonymized account-level aggregate rows (`334`/`338x`/`3335` totals, deltas, pending proposal counts; zero employee names, CCCD, tax codes, or per-person salaries) through the metered `packages/agent` runner to explain reconciliation gaps in plain Vietnamese inline on `/hr/declarations` (no separate coworker chat drawer per owner decision 2026-12-12); humans approve all ledger vouchers and filings.
- **Schema & Security:**
  - Zero database migrations and zero modifications to `modules/finance` or protected files (`http.ts` untouched).
  - Enforces `MANAGERS` (`owner | admin`), `legalEntityScopeSql`, `assertLegalEntityAllowed`, `HR_DECLARATION_MAX_PEOPLE`, PDPL erasure redaction, and zero-PII audit metadata (`no name, tax code, CCCD, or individual wage`).

### Stage 24 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S24-1` | [#8527](https://github.com/DOS/Ludy/issues/8527) | Payroll-to-GL reconciliation (`334/338/3335`), PIT tie-out & inline Ly variance note | none |
| `S24-2` | [#8528](https://github.com/DOS/Ludy/issues/8528) | 1-click monthly filing pack export (`GL Tie-Out` + `D02-LT` + `05/KK-TNCN` `.xlsx`) | none |
| `S24-3` | [#8529](https://github.com/DOS/Ludy/issues/8529) | Stage 24 Playwright E2E + desktop & 375px mobile WCAG 2.2 AA | `S24-1` (#8527), `S24-2` (#8528) |

## 21. Stage 25: Annual PIT Finalization Reconciliation (`3335`), 1-Click `05/QTT-TNCN` Pack & Batch `03/TNCN`

- **Owner decision (2026-12-13, `ask_question` popup `A1`):** Complete the annual SME PIT finalization loop on top of Stage 13-3 (`pit_finalization_item`) and Stage 24: tie out full-year withheld employee + 10% contractor PIT (`05-1/BK-QTT-TNCN` + `05-2/BK-QTT-TNCN`) month-by-month (`01..12`) and year-total against Finance GL account `3335`, batch-mark `03/TNCN` issuance cleanly for non-authorized/leaver staff, and export a 1-click `.xlsx` Annual PIT Finalization Pack.
- **Fit & smallest slice:**
  - **Annual PIT-to-GL `3335` Reconciliation (`S25-1`):** Read-only query `hr.payroll.pit_annual.reconcile` aggregating approved/paid/closed `ludy_hr.payroll_run` employee PIT and `ludy_hr.payroll_contractor_payout` 10% PIT across months `01..12` of `taxYear` vs Finance GL account `3335` via `finance.ledger.period` (strictly zero cross-module SQL), plus `pit_finalization_item` readiness counts (`eligible`, `08/UQ` `authorized`, `pending`, missing `certificate03Issued`). Graceful when `finance` is off.
  - **1-Click Annual `05/QTT-TNCN` Pack & Batch `03/TNCN` (`S25-2`):**
    - `hr.payroll.pit_annual.export` (`risk: 'R2'`, `sideEffect: 'external'`, `MANAGERS`, `permission: 'hr.payroll.run'`) reusing `buildAnnual` (`05-1-BK-QTT-TNCN`) + `loadQtt052Document` (`05-2-BK-QTT-TNCN`) + annual `3335` tie-out cover sheet + `08-UQ & 03-TNCN` checklist summary sheet into one formula-injection-safe `.xlsx` download (PDPL `HR_ERASED_NAME`, sealed CCCD/MST kept sealed unless using MFA-gated single exports, `DECLARATION_NOT_SENT` notice, zero-PII `ctx.audit` written before returning bytes).
    - `hr.payroll.pit_finalization.batch_issue_03` (`risk: 'R1'`, `MANAGERS`, `permission: 'hr.payroll.run'`) atomically setting `certificate_03_issued = true` (deterministic sequential `03/TNCN` ref prefix, skipping already-issued, `authorized`, or erased rows) inside one transaction with zero-PII `ctx.audit`.
  - **AI part:** Core 12-month + full-year PIT math (`decimal.js`), GL `3335` variance, batch `03/TNCN` marking, and multi-sheet `.xlsx` generation run 100% deterministically (core works with AI off). When AI is enabled, HR coworker **Ly** (`hr.payroll.pit_annual.explain`) receives strictly anonymized year/month aggregate totals and checklist counts (zero names, tax codes, CCCD, or certificate refs) through the metered `packages/agent` runner to explain year-end `3335` discrepancies and finalization blockers inline on `/hr/declarations`; humans approve all vouchers, certificates, and filings.
- **Schema & Security:**
  - Zero database migrations and zero modifications to `modules/finance` or protected files (`http.ts` untouched).
  - Enforces `MANAGERS` (`owner | admin`), `legalEntityScopeSql`, `assertLegalEntityAllowed`, `HR_DECLARATION_MAX_PEOPLE`, PDPL erasure redaction, and zero-PII audit metadata (`no name, tax code, CCCD, certificate ref, or individual wage`).

### Stage 25 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S25-1` | [#8575](https://github.com/DOS/Ludy/issues/8575) | Annual PIT-to-GL `3335` reconciliation, checklist readiness & inline Ly settlement note | none |
| `S25-2` | [#8576](https://github.com/DOS/Ludy/issues/8576) | 1-click annual `05/QTT-TNCN` `.xlsx` pack (`3335` + `05-1` + `05-2` + `08-UQ/03-TNCN`) & batch `03/TNCN` issuance | none |
| `S25-3` | [#8577](https://github.com/DOS/Ludy/issues/8577) | Stage 25 Playwright E2E + desktop & 375px mobile WCAG 2.2 AA | `S25-1` (#8575), `S25-2` (#8576) |

## 22. Stage 26: BHXH C12-TS Fund Reconciliation (`3383`/`3384`/`3386`/`3382`) & `D02-LT` / `TK1-TS` Dossier Pack

- **Owner decision (2026-12-13, `ask_question` popup `A1`):** Close the monthly social-insurance fund reconciliation and filing workflow on top of Stage 13B (`ludy_hr.c12_reconcile`) and Stage 24 (`payroll-gl-reconcile.ts`): break down social/health/unemployment/union obligations (`3383` BHXH, `3384` BHYT, `3385`/`3386` BHTN per TT133/TT99, `3382` KPCĐ) across frozen payroll runs, Finance GL `338x` ledger balances, and the imported BHXH `C12` statement; surface `D02-LT` headcount movement counts and missing-BHXH-number `TK1-TS` readiness without unsealing sealed IDs; and export a 1-click 4-sheet `.xlsx` BHXH Dossier Pack.
- **Fit & smallest slice:**
  - **BHXH Fund-by-Fund Reconciliation & Ly Explainer (`S26-1`):** Read-only query `hr.payroll.bhxh_reconcile.read` reading frozen `ludy_hr.payroll_run` lines via `@ludy/l10n-vn` `PAYROLL_POSTING_MAPS`, Finance GL `338x` balances via `finance.ledger.period` + `finance.payroll_posting.regime` (strictly zero cross-module SQL), latest `ludy_hr.c12_reconcile` statement (gracefully working when no `C12` file has been imported yet), `D02-LT` movement counts (`increase`, `adjust`, `decrease`), and `TK1-TS` missing-insurance-number readiness count. Works cleanly with AI off (`<HrBhxhFundReconcilePanel>` inside `/hr/declarations`).
  - **1-Click BHXH Dossier Pack Export (`S26-2`):** Audited command `hr.payroll.bhxh_pack.export` (`risk: 'R2'`, `sideEffect: 'external'`, `MANAGERS`, `permission: 'hr.payroll.run'`, `HR_DECLARATION_MAX_PEOPLE = 5000` guard) generating a formula-injection-safe 4-sheet `.xlsx` (`Doi chieu 338x-C12`, `D02-LT`, `TK1-TS San sang`, `Chenh lech C12`) using boolean `hasInsuranceNumber` / `hasIdentityNumber` readiness status only (`openSealed: false`, PDPL `HR_ERASED_NAME` redaction, `DECLARATION_NOT_SENT` notices) and writing zero-PII `ctx.audit` before returning bytes. Surfaced in `<HrBhxhFundPackCard>` inside `/hr/declarations`.
  - **AI part:** Core fund arithmetic (`decimal.js`), GL `338x` tie-out deltas, `C12` variance calculation, `D02-LT`/`TK1-TS` readiness checks, and `.xlsx` generation run 100% deterministically (core works with AI off). When AI is enabled, HR coworker **Ly** (`hr.payroll.bhxh_reconcile.explain`) receives strictly anonymized fund-level aggregates and movement counts (zero employee names, BHXH numbers, CCCD, or individual salaries) through the metered `packages/agent` runner to explain why `3383`/`3384`/`3386` differs from GL or `C12`; humans approve all vouchers and insurance filings.
- **Schema & Security:**
  - Zero database migrations and zero modifications to `modules/finance` or protected files (`http.ts` untouched).
  - Enforces `MANAGERS` (`owner | admin`), `legalEntityScopeSql`, `assertLegalEntityAllowed`, `HR_DECLARATION_MAX_PEOPLE`, PDPL erasure redaction, zero `openMany` unsealing, and zero-PII audit metadata (`no name, BHXH number, CCCD, or individual wage`).

### Stage 26 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S26-1` | [#8608](https://github.com/DOS/Ludy/issues/8608) | BHXH C12-TS fund-by-fund reconciliation (`3383`/`3384`/`3386`/`3382`) & inline Ly variance explainer | none |
| `S26-2` | [#8609](https://github.com/DOS/Ludy/issues/8609) | 1-click BHXH Dossier Pack `.xlsx` (`338x-C12` + `D02-LT` + `TK1-TS` readiness + `C12` variance) | none |
| `S26-3` | [#8610](https://github.com/DOS/Ludy/issues/8610) | Stage 26 Playwright E2E + desktop & 375px mobile WCAG 2.2 AA | `S26-1` (#8608), `S26-2` (#8609) |

---

## 23. Stage 27: 1-Click Offboarding Settlement Hub (Final Pay, Unused Leave, Advances/Assets, 03/TNCN & D02-LT Decrease + Ly Blocker Check)

**Owner decision:** 2026-12-13 (`A1`, M3 Paid pilot).

Stage 8D already provides per-employee offboarding tasks, asset handovers, advance recovery checks, unused leave payout estimates, severance calculation, and termination confirmation (`modules/hr/src/stage8d.ts`, `offboarding-pdf.ts`, `HrOffboardingPanel`). However, an OPC founder or accountant currently has to click employee by employee across separate offboarding, payroll, `03/TNCN` PIT withholding, and `D02-LT` BHXH decrease screens to close out departures before closing the monthly payroll.

### What Stage 27 delivers

1. **1-Click Offboarding Settlement Hub & Ly blocker explainer (`S27-1`, #8650):**
   - Tenant-scoped server summary (`hr.offboarding.settlement_hub`) scanning departing/offboarding employees (`termination_date` or active offboarding workflow) in a month (`YYYY-MM`), computing per-employee final net pay preview, unused leave payout, open advance clawback, unreturned asset count, pending leave/timesheet/attendance blockers, draft/locked payroll row status, `03/TNCN` certificate readiness, and `D02-LT` BHXH decrease (`Giảm LĐ`) readiness; reusing existing `modules/hr/src/stage8d.ts` and `declarations.ts` helpers with zero schema changes.
   - Inline metered **Ly** offboarding blocker explainer (`packages/agent` -> `hr.inbox.explain_offboarding_blocker`) grounded deterministically on verified blocker items (no prompt injection, full deterministic fallback when AI is off/over budget, human approval stays required for every settlement/close/termination action).
   - Interactive `HrOffboardingHubPanel` mounted on `/hr/employees` alongside the directory queue panels, showing per-employee blocker pills, numeric settlement breakdown (`decimal.js` strings), 1-click blocker preview, and metered Ly explanation.
2. **Atomic Settle-and-Close & 1-Click Offboarding Pack `.xlsx` (`S27-2`, #8651):**
   - Runtime command `hr.offboarding.settle_and_close` executing atomically through `Runtime.execute()` (with sorted employee-ID lock ordering before `FOR UPDATE` locks): verifies termination settlement blockers (or authorized override note), creates/links the offboarding final settlement run/snapshot, prepares/issues sequential `03/TNCN` withholding certificate numbers when eligible, and generates the `D02-LT` decrease payload (`Giảm lao động`) for the month.
   - 1-click Excel dossier export `hr.payroll.offboarding_pack.export` producing a 4-sheet `.xlsx` workbook (`Summary`, `Final Settlement & Leave`, `Assets & Advances`, `D02-LT & 03-TNCN`) with VND amounts, dates, and zero formula injection (`=`, `+`, `-`, `@`, `\t`, `\r` neutralized).
   - UI export & settle actions cleanly mounted without conflicting with `S27-1` DOM IDs or contracts (`hr.payroll.offboarding_pack.export` / `HrOffboardingPackCard`).
3. **End-to-end Playwright & WCAG 2.2 AA verification (`S27-3`, #8652):**
   - Full browser flow on `/hr/employees`: verify Settlement Hub, inline Ly blocker check, atomic settle-and-close, 1-click `.xlsx` download check, and axe-core WCAG 2.2 AA (`0` serious/critical violations) + zero horizontal overflow across desktop and `375x812` mobile viewports.

### Stage 27 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S27-1` | [#8650](https://github.com/DOS/Ludy/issues/8650) | 1-Click Offboarding Settlement Hub & inline Ly blocker explainer (`hr.offboarding.settlement_hub`) | none |
| `S27-2` | [#8651](https://github.com/DOS/Ludy/issues/8651) | Atomic settle-and-close (`hr.offboarding.settle_and_close`) & 4-sheet Offboarding Pack `.xlsx` | none |
| `S27-3` | [#8652](https://github.com/DOS/Ludy/issues/8652) | Stage 27 Playwright E2E + desktop & `375x812` mobile WCAG 2.2 AA | `S27-1` (#8650), `S27-2` (#8651) |

---

## 24. Stage 28A: 1-Click Probation Extension & Contract Conversion Hub + Ly BLLD 2019 Overdue Audit

**Owner decision:** 2026-12-14 (popup selection, M3 Paid pilot).

Stage 9C (`modules/hr/src/contract-renewal.ts`), `modules/hr/src/probation.ts`, and Stage 23 (`modules/hr/src/contract-lifecycle.ts`) handle probation reviews, `contract_renewal`, and lifecycle queues in separate panels, without tracking cumulative probation days against Labor Code 2019 (BLLD 2019) Article 25 caps during extensions or flagging Article 20(2)(b) overdue fixed-term contracts past the 30-day automatic indefinite conversion window. For an OPC or SME owner, missing either statutory deadline triggers automatic conversion or labor penalties.

### What Stage 28A delivers

1. **BLLD 2019 Statutory Engine, Unified Conversion Hub Query & Ly Compliance Audit (`S28-1`, #8748):**
   - Pure deterministic helpers in `packages/l10n-vn/src/labor-contracts.ts`: `evaluateArt20OverdueConversion` (`30`-day deadline & automatic indefinite trigger after day 30 under Art. 20(2)(b)) and `evaluateProbationExtensionCap` (`PROBATION_CAPS` cumulative duration guard under Art. 25 across `180d` / `60d` / `30d` / `6` working days tiers).
   - Tenant-scoped query `hr.contract.conversion_hub` (`modules/hr/src/contract-conversion.ts`, `MANAGERS`, `legalEntityScopeSql`) scanning active non-erased employees with flat single-table Kysely batch queries (`<= 200` items) and classifying rows into `probation_overdue`, `probation_ending`, `fixed_term_past_30d_auto_indefinite`, `fixed_term_within_30d_deadline`, `fixed_term_expiring`, and `final_fixed_term_must_indefinite`, with per-row statutory metrics and recommended actions.
   - Zero-PII metered **Ly** compliance audit (`hr.contract.conversion_ai_audit` + `hr.contract.conversion_ai_status`, feature key `hr.contract_conversion_audit` in `packages/agent/src/meter.ts`) reading aggregate counts only (zero names, IDs, or CCCD), with strict leak verification (`packages/agent/src/labor-coworker.ts`) and 100% deterministic fallback when AI is off or over budget.
2. **Atomic 1-Click Probation Extension & Contract Conversion + `/hr/employees` Hub UI (`S28-2`, #8749):**
   - Atomic runtime command `hr.contract.one_click_convert` (`Runtime.execute()`, `MANAGERS`, `hr.payroll.run`, sorted `lockEmployeeErasure` before `FOR UPDATE` locks): supports `extend_probation` (blocks Art. 25 cap overflow `422`, records `probation_review`, appends `payroll_employment`, issues `GH-TV-...` addendum), `convert_probation` (finalizes pass review, appends official employment, issues `CN-HD-...` addendum), and `convert_contract` / `renew_contract` (blocks 3rd fixed-term and blocks `fixed_term` past day 30 under Art. 20(2)(b) unless authorized exception, enforces `indefinite`, issues `HDLD-...` / `ART20-...` addendum).
   - Interactive `HrContractConversionHubPanel` mounted on `/hr/employees` alongside the directory panels with filter tabs, statutory BLLD 2019 badges, 1-click confirmation drawer, inline Ly compliance audit banner, full `vi`/`en` i18n parity, semantic design tokens, and `>= 44px` mobile touch targets.
3. **End-to-end Playwright & WCAG 2.2 AA verification (`S28-3`, #8750):**
   - Full browser flow on `/hr/employees` (`apps/app/e2e/hr-stage28-contract-conversion.spec.ts`): verify over-cap rejection, compliant probation extension + addendum persistence, 1-click contract conversions (`2/2` and `> 30d` overdue -> `indefinite`), Ly compliance check with deterministic fallback, and `axe-core` WCAG 2.2 AA (`0` serious/critical violations) across desktop and `375x812` mobile viewports.

### Stage 28A build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S28-1` | [#8748](https://github.com/DOS/Ludy/issues/8748) | BLLD 2019 Art. 20/25 engine, unified `hr.contract.conversion_hub` query & zero-PII Ly audit (`hr.contract.conversion_ai_audit`) | none |
| `S28-2` | [#8749](https://github.com/DOS/Ludy/issues/8749) | Atomic `hr.contract.one_click_convert` command & `/hr/employees` Hub UI (`HrContractConversionHubPanel`) | `S28-1` (#8748) |
| `S28-3` | [#8750](https://github.com/DOS/Ludy/issues/8750) | Stage 28A Playwright E2E + desktop & `375x812` mobile WCAG 2.2 AA | `S28-1` (#8748), `S28-2` (#8749) |

---

## 25. Stage 28B: Unified Employee Self-Service Hub on `/hr/my` (Payslips MoM Variance, `03/TNCN` Annual Summary, Onboarding & Profile Readiness + Ly Explainer)

**Owner decision:** 2026-12-15 (`ask_question` popup `A1`, M3 Paid pilot).

Existing `/hr/my` self-service cards (Stages 5B, 7E, 11C, 12A, 13C) spread payslip receipts, `08/UQ-QTT-TNCN` tax authorizations, mandatory onboarding documents, profile/bank change requests, and handbook acknowledgements across separate tabs, without a unified readiness view, month-over-month payslip variance comparison, or an employee-facing `03/TNCN` annual tax withholding summary.

### What Stage 28B delivers

1. **Unified Self-Service Hub Query, MoM Payslip Variance Engine, `03/TNCN` Annual Summary & Zero-PII Ly Explainer (`S28B-1`, #8929):**
   - Zero database migrations and zero protected-path changes (`apps/kernel/src/http.ts`, `packages/kernel-runtime/src/**`, `supabase/migrations/**` untouched).
   - Caller-scoped query `hr.self.hub.read` (`modules/hr/src/self-hub.ts`, `STAFF_ROLES`, `viewer` denied `403`, unlinked users receive `{ linked: false }` with zero org data, PDPL-erased employees excluded): flat single-table Kysely queries on the caller's own linked `employee_id` only:
     - **MoM Payslip Variance (`decimal.js` via `@ludy/l10n-vn`):** Compares caller's latest 2 approved `kind = 'pay'` `ludy_hr.payroll_line` rows with exact signed decimal deltas (`gross`, `baseWage`, `allowances`, `overtimeAndNight`, `bonusAndRetro`, `employeeInsurance`, `pit`, `deductions`, `expenseReimbursement`, `net`), percentage change bands, deterministic driver codes, and unconfirmed/disputed `ludy_hr.payslip_receipt` counts.
     - **Annual `03/TNCN` & `08/UQ-QTT-TNCN` Summary:** Caller's own `ludy_hr.pit_finalization_item` row (`eligibility_status`, `authorization_status`, `single_income_attested`, `continuous_12m`, `certificate_03_issued`, `certificate_03_ref`) plus deterministic YTD totals (`approvedMonthsCount`, `grossYtd`, `employeeInsuranceYtd`, `taxableIncomeYtd`, `pitWithheldYtd`, `netYtd`) and `DECLARATION_NOT_SENT` statutory notice.
     - **Onboarding & Profile Readiness Checklist:** Presence booleans only (`national_id_sealed`, `tax_code_sealed`, `insurance_number_sealed`, `bank_account_sealed` `IS NOT NULL` - strictly zero `ctx.openMany` unsealing), latest `ludy_hr.onboarding_submission`, mandatory `ludy_hr.employee_document` progress, pending `ludy_hr.employee_profile_change_request` & `ludy_hr.employment_letter_request`, and pending `ludy_hr.policy_acknowledgement` count, returning `readinessScorePct`, `pendingActionCount`, and ordered `actionItems[]` with `targetTab` and `targetAnchor`.
   - Zero-PII metered **Ly** variance explainer (`hr.self_payslip_variance_explain` in `packages/agent/src/meter.ts`, `packages/agent/src/labor-coworker.ts`, `apps/kernel/src/hr-self-hub-ai.ts`, audited via `hr.self.hub.ai_audit`): strips ALL names, codes, emails, CCCD, MST, BHXH, bank accounts, org/entity/department names, UUIDs, `certificate_03_ref`, and raw VND amounts before calling `@ludy/agent`; passes only alias `E1`, `YYYY-MM` labels, direction/percentage bands, driver flags, and readiness counts with `PayrollPromptLeakError` guards and 100% deterministic fallback when AI is off, killed, or over budget.
2. **Unified `/hr/my` Self-Service Hub UI Panel (`S28B-2`, #8930):**
   - Responsive `<HrSelfServiceHubPanel />` mounted on `/hr/my` (`apps/app/src/routes/hr-my.tsx`, `overview` tab) with 4 pillars: Action Readiness Checklist with 1-click tab/anchor jumps (`#hr-my-payslips`, `#hr-my-pit`, `#hr-my-profile-letters`, `#hr-my-onboarding`, `#hr-my-documents`, `#hr-my-policies`), MoM Payslip Variance card with expandable breakdown + inline **Ly** explainer & deterministic AI-off fallback, Annual PIT & `03/TNCN` tax-year summary card, and presence-only Onboarding & Profile Readiness summary.
   - Full `vi`/`en` i18n parity, semantic design tokens (`tools/ui-colors.mjs`), `>= 44x44px` mobile touch targets, zero regression on existing `hr-my.tsx` `data-testid`s.
3. **End-to-end Playwright & WCAG 2.2 AA Verification (`S28B-3`, #8931):**
   - Full browser E2E suite (`e2e/tests/hr-stage28b-self-service-hub.spec.ts`) covering readiness counts, MoM variance breakdown & Ly explanation, `03/TNCN` YTD summary & tax-year switch, 1-click deep jumps, payslip confirmation reload persistence, cross-employee isolation, and `@axe-core/playwright` WCAG 2.2 AA (`0` serious/critical violations) on `1440x900` desktop and `375x812` mobile with `>= 44x44px` touch targets and zero horizontal overflow.

### Stage 28B build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S28B-1` | [#8929](https://github.com/DOS/Ludy/issues/8929) | Unified `/hr/my` Self-Service Hub query, MoM payslip variance engine, `03/TNCN` annual summary & zero-PII Ly variance explainer | none |
| `S28B-2` | [#8930](https://github.com/DOS/Ludy/issues/8930) | Unified `/hr/my` Self-Service Hub UI panel (`HrSelfServiceHubPanel`) + 1-click section jumps & RTL tests | `S28B-1` (#8929) |
| `S28B-3` | [#8931](https://github.com/DOS/Ludy/issues/8931) | Stage 28B Playwright E2E + desktop & `375x812` mobile WCAG 2.2 AA | `S28B-1` (#8929), `S28B-2` (#8930) |

---

## 26. Stage 28C: Unified Monthly Payroll Close Hub on `/hr/payroll` (Run Approval, GL & BHXH C12 Tie-Out, Bank/VietQR Payout, Payslip Delivery + Ly Pre-Disbursement Audit)

**Owner decision:** 2026-12-15 (`ask_question` popup `A1`, M3 Paid pilot).

Closing monthly payroll today requires an OPC founder or accountant to inspect run calculation, attendance/leave/offboarding blockers, Finance GL `334`/`338x`/`3335` tie-out (`payroll-gl-reconcile.ts`), BHXH `C12` fund reconciliation (`bhxh-fund-reconcile.ts`), Bank/VietQR readiness (`bank-file.ts`, `payroll-vietqr.ts`, `payroll-payment.ts`), and payslip publishing (`payslip-policy.ts`, `payslip-email.ts`) across separate panels and routes. Stage 28C unifies all 6 monthly close gates into a single checklist on `/hr/payroll` with an anonymized **Ly** pre-disbursement auditor.

### What Stage 28C delivers

1. **Unified Monthly Payroll Close Hub Query & Zero-PII Metered Ly Pre-Disbursement Audit (`S28C-1`, #9005):**
   - Zero database migrations, zero cross-module SQL into `ludy_finance`, zero `ctx.openMany` unsealing, and zero protected-path changes (`http.ts`, `packages/kernel-runtime/src/**`, `supabase/migrations/**` untouched).
   - Manager-scoped query `hr.payroll.close_hub.read` (`modules/hr/src/payroll-close-hub.ts`, `MANAGERS`, `permission: 'hr.payroll.run'`, `assertLegalEntityAllowed`, `legalEntityScopeSql`) returning 6 deterministic gates (`run_approval`, `preclose_inputs`, `gl_reconcile`, `bhxh_c12`, `disbursement_bank`, `payslip_delivery`), exact `decimal.js` totals & GL/C12 deltas, presence-only payable bank readiness (`bank_account_sealed IS NOT NULL`), overall verdict (`blocked | attention | ready | closed`), `readinessPct` (`0..100`), and ordered `steps[]` with target routes and section anchors.
   - Zero-PII metered **Ly** pre-disbursement auditor (`hr.payroll_close_audit` in `packages/agent/src/meter.ts`, `packages/agent/src/labor-coworker.ts`, `apps/kernel/src/hr-payroll-close-hub-ai.ts`, audited via `hr.payroll.close_hub.ai_audit` `R0`/`none`): strips ALL employee names, codes, bank accounts, CCCD/MST/BHXH, UUIDs, voucher numbers, legal entity names, and individual wages before calling `@ludy/agent`; enforces `PayrollPromptLeakError` + anti-auto-approve/auto-pay checks and 100% deterministic fallback when AI is off, killed, or over budget.
2. **Unified `/hr/payroll` Monthly Payroll Close Hub UI Panel (`S28C-2`, #9006):**
   - Responsive `<HrPayrollCloseHubPanel />` mounted on `/hr/payroll` (`apps/app/src/routes/hr-payroll.tsx`) with month & legal-entity selectors, 6-step Close Stepper + `role="progressbar"`, exact `decimal.js` KPI strip (`Gross`, `Net`, `Employer Cost`, `GL/C12 Delta`), 1-click jumps to underlying payroll/declarations/attendance panels, and inline **"Nhờ Ly kiểm toán trước khi chi lương"** button with zero-PII badge + deterministic AI-off fallback banner.
   - Full `vi`/`en` i18n parity, semantic design tokens (`tools/ui-colors.mjs`), WCAG 2.2 AA roles/labels, `>= 44x44px` mobile touch targets, zero regression on existing `hr-payroll.tsx` `data-testid`s.
3. **End-to-end Playwright & WCAG 2.2 AA Verification (`S28C-3`, #9007):**
   - Full browser E2E suite (`e2e/tests/hr-stage28c-payroll-close-hub.spec.ts`) covering 6-gate progression, presence-only bank readiness, Ly pre-disbursement audit + zero-PII DB audit, reload persistence after approval/publish, non-manager `403` isolation, and `@axe-core/playwright` WCAG 2.2 AA (`0` serious/critical violations) on `1440x900` desktop and `375x812` mobile with `>= 44x44px` touch targets and zero horizontal overflow.

### Stage 28C build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S28C-1` | [#9005](https://github.com/DOS/Ludy/issues/9005) | Unified Monthly Payroll Close Hub query (6 gates) & zero-PII metered Ly pre-disbursement audit | none |
| `S28C-2` | [#9006](https://github.com/DOS/Ludy/issues/9006) | Unified `/hr/payroll` Monthly Payroll Close Hub UI panel (`HrPayrollCloseHubPanel`) + 1-click jumps & RTL tests | `S28C-1` (#9005) |
| `S28C-3` | [#9007](https://github.com/DOS/Ludy/issues/9007) | Stage 28C Playwright E2E + desktop & `375x812` mobile WCAG 2.2 AA | `S28C-1` (#9005), `S28C-2` (#9006) |

---

## 27. Stage 29: L1 Team Manager Console on `/hr/my` (Unified Department L1 Approvals, 14-Day Coverage Risk Strip, OT Cap Watch + Zero-PII Ly Coverage Advisor)

**Owner decision:** 2026-12-15 (`ask_question` popup `A1`, M3 Paid pilot).

Department leads and L1 managers at Vietnamese SMEs need to review pending Attendance, Leave, Shift, and Overtime requests for their own team without opening full HR/admin screens or gaining visibility into peer departments or salaries. Stage 29 adds a caller-scoped L1 Team Manager Console directly inside `/hr/my` (`overview` tab) with a 14-day team coverage risk strip, annual OT cap watch (`>= 80%` of 200h/300h cap), clean-group batch L1 approval (`hr.approvals.batchDecide`), and a zero-PII metered **Ly** coverage advisor.

### What Stage 29 delivers

1. **L1 Team Manager Console Query & Zero-PII Metered Ly Coverage Advisor (`S29-1`, #9076):**
   - Zero database migrations, zero `ctx.openMany` vault unsealing, zero `payroll_line` / salary reads, and zero protected-path changes (`http.ts`, `packages/kernel-runtime/src/**`, `supabase/migrations/**` untouched).
   - Caller-scoped query `hr.team.manager_console.read` (`modules/hr/src/team-manager-console.ts`, `defineQuery`, `STAFF_ROLES`): `viewer` receives `403 FORBIDDEN`; non-manager/non-delegated `member` receives `{ managesTeam: false }` with zero org/peer data; authorized L1 managers and active L1 delegates see ONLY their managed/delegated department(s) (out-of-scope `departmentId` rejected with `403 FORBIDDEN`).
   - Returns department selector metadata, 4 KPIs (pending L1 count, clean-batch-eligible count, high-risk coverage days in next 14 days, team members at `>= 80%` annual OT cap), a 14-day `coverageStrip` (`D1..D14`, active headcount, approved absences, pending leave, coverage ratio %, `normal | watch | risk`), a unified `pendingQueue` across Leave / Attendance / Overtime / Shift reusing `modules/hr/src/approval-hub.ts` L1 scope, active delegation attribution, and self-approval block (`isSelfBlocked`) enriched with `hasCoverageOverlap` and `cleanBatchEligible`, plus `otCapWatch` (`>= 80%` annual cap via `readOvertimeSettings` + `loadEmployeeYtdOvertimeTotals`).
   - Zero-PII metered **Ly** coverage advisor (`hr.team_manager_coverage_advise` in `packages/agent/src/meter.ts`, `packages/agent/src/labor-coworker.ts`, `apps/kernel/src/hr-team-manager-console-ai.ts`, audited via `hr.team.manager_console.ai_audit` `R0`/`none`): passes ONLY anonymized aliases (`D1..D14`, category/risk bucket counts, percentages) with `PayrollPromptLeakError` leak guards, anti-auto-approve/reject output guard, and 100% deterministic AI-off fallback.
2. **Unified L1 Team Manager Console UI Panel on `/hr/my` (`S29-2`, #9077):**
   - Responsive `<HrTeamManagerConsolePanel />` mounted on `/hr/my` (`apps/app/src/routes/hr-my.tsx`, `overview` tab) only when `managesTeam` is true (zero visual clutter for non-managers).
   - Includes department switcher with delegation badge, 4 KPI cards, interactive 14-day Coverage Risk Strip, category & readiness filters, single Approve/Reject + human-confirmed **Approve Clean Group** batch action (`hr.approvals.batchDecide` for `cleanBatchEligible` items only), OT Cap Watch list, and inline **Ly** coverage advisor with AI-off fallback banner.
   - Full `vi`/`en` i18n parity, semantic design tokens (`tools/ui-colors.mjs`), WCAG 2.2 AA (`scrollable-region-focusable` table container), `>= 44x44px` mobile touch targets, and React Testing Library coverage.
3. **End-to-end Playwright & WCAG 2.2 AA Verification (`S29-3`, #9078):**
   - Full browser E2E suite (`e2e/tests/hr-stage29-team-manager-console.spec.ts`) verifying Dept A vs Dept B isolation, non-manager empty/403 isolation, single and clean-group batch L1 approval persistence across reload, Ly advisor + zero-PII DB `audit_event` check, and `@axe-core/playwright` WCAG 2.2 AA (`0` serious/critical violations) on `1440x900` desktop and `375x812` mobile with `>= 44x44px` touch targets and zero horizontal overflow.

### Stage 29 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S29-1` | [#9076](https://github.com/DOS/Ludy/issues/9076) | L1 Team Manager Console query (department L1 queue, 14-day coverage risk, OT cap watch) & zero-PII metered Ly coverage advisor | none |
| `S29-2` | [#9077](https://github.com/DOS/Ludy/issues/9077) | Unified L1 Team Manager Console UI panel (`HrTeamManagerConsolePanel`) on `/hr/my` + clean-group batch approve & RTL tests | `S29-1` (#9076) |
| `S29-3` | [#9078](https://github.com/DOS/Ludy/issues/9078) | Stage 29 Playwright E2E + desktop & `375x812` mobile WCAG 2.2 AA | `S29-1` (#9076), `S29-2` (#9077) |

---

## 28. Stage 30: Linear/Stripe Zero-Bloat Motion & HRM Flagship UI/UX Craft Overhaul (2-Tier Parallel Delivery)

**Owner decisions:** 2026-12-16 (`ask_question` popup `A1` + `A2`, M3 Paid pilot): 2-tier overhaul combining 0 KB shared Design System motion & micro-interactions (`packages/ui` + router View Transitions) with a flagship visual & ergonomic overhaul of `/hr/my` and `/hr/payroll`, calibrated to refined Linear/Stripe/Vercel craft (`120-200ms`, zero bounce clutter, speed-first daily workflows, guided by Modern Web Guidance).

### What Stage 30 delivers

1. **Tier 1: Shared Design System Zero-Bloat Motion & Tactile Craft (`S30-1`, #9202):**
   - Zero new npm dependencies, zero database migrations, zero protected-path changes, preserving `tools/test/design-tokens.test.ts`, `packages/ui/test/spinner-reduced-motion.test.ts`, `packages/ui/test/no-border-with-shadow.test.ts`, and `e2e/tests/reduced-motion.spec.ts`.
   - `packages/ui/src/styles/globals.css`: progressive `interpolate-size: allow-keywords`, refined Linear/Stripe motion tokens (`120-220ms`), scoped View Transition crossfade (`150ms`, `pointer-events: none`, disabled under `prefers-reduced-motion: reduce`), and `ludy-cv-auto` (`content-visibility: auto` containment with `@supports not` fallback).
   - `packages/ui/src/components/*`: compositor-safe `Button` press (`scale-[0.98]`) + `oklab` neutral hover fix (Chromium neutral tint shift), smooth CSS grid `DisclosureCard` expand/collapse, sliding `Tabs` indicator (`TabsPrimitive.Indicator`) + panel entrance fade, refined `150-200ms` trigger-origin `Popover`/`DropdownMenu`/`Tooltip` and subtle backdrop blur on `Dialog`/`Sheet`, compositor shimmer `Skeleton`, subtle `Table` hover transitions, progressive TanStack Router View Transitions in `apps/app/src/router.tsx`, smooth `Toaster` exit, and unit tests (`packages/ui/test/motion-craft.test.tsx`).
2. **Tier 2: Flagship HRM UI/UX Craft Overhaul on `/hr/my` & `/hr/payroll` (`S30-2`, #9204, runs in parallel with `S30-1`):**
   - Zero file overlap with `S30-1` and 100% preservation of all existing HR Playwright E2E `data-testid`s.
   - Flattens 3-level nested card boxes in `HrSelfServiceHubPanel.tsx` and `HrPayrollCloseHubPanel.tsx` (`DESIGN.md` section 3.4), reorganizes `/hr/my` into an Action Hero + responsive 2-column Bento hierarchy with `text-wrap: balance` and below-the-fold `content-visibility: auto`, standardizes `/hr/payroll` tabs onto `<Tabs variant="line">`, and upgrades busy AI buttons to `<Button loading={...}>`.
   - Adds immediate Optimistic UI + `toast()` feedback + error rollback on L1 single and clean-group batch approvals (`HrTeamManagerConsolePanel.tsx`), `scroll-fade-x` + `scroll-snap` on the 14-day coverage strip, `<SegmentedControl>` readiness filter, React 19 `startTransition` filtering, shape-matched zero-CLS loading skeletons, smooth payroll close progress bar + jump arrival highlight, and RTL tests (`apps/app/test/hr-stage30-craft-ui.test.tsx`).
3. **End-to-end Playwright, Reduced-Motion & WCAG 2.2 AA Verification (`S30-3`, #9206):**
   - Full browser E2E suite (`e2e/tests/hr-stage30-ui-craft-motion.spec.ts`) verifying optimistic L1 approval + reload persistence, `DisclosureCard`/`Tabs`/`Popover`/`Dialog` settlement under normal and `prefers-reduced-motion: reduce` modes, and `@axe-core/playwright` WCAG 2.2 AA (`0` serious/critical violations) on `1440x900` desktop and `375x812` mobile with `>= 44x44px` touch targets and zero horizontal overflow.

### Stage 30 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S30-1` | [#9202](https://github.com/DOS/Ludy/issues/9202) | Tier 1: Shared Design System (`packages/ui`) zero-bloat motion & tactile micro-interactions + router View Transitions | none |
| `S30-2` | [#9204](https://github.com/DOS/Ludy/issues/9204) | Tier 2: Flagship HRM UI/UX craft overhaul on `/hr/my` and `/hr/payroll` (Bento hierarchy, optimistic L1 approvals, shape-matched skeletons, 60fps polish) | none (parallel with `S30-1`) |
| `S30-3` | [#9206](https://github.com/DOS/Ludy/issues/9206) | Stage 30 Playwright E2E + reduced-motion + desktop & `375x812` mobile WCAG 2.2 AA | `S30-1` (#9202), `S30-2` (#9204) |

---

## 29. Stage 31: Daily Operational HRM Screens UI/UX Craft Overhaul (`/hr/employees`, `/hr/attendance`) & `#9271` E2E Protection

**Owner decision:** 2026-12-16 (`ask_question` popup `A2`, M3 Paid pilot): extend the Stage 30 Linear/Stripe zero-bloat UI/UX craft and speed overhaul to `/hr/employees` and `/hr/attendance`, plus add permanent Playwright E2E coverage protecting the P0 `#9271` Add Employee & Bulk Import/Export `<Sheet>` flow (deferring `/hr/recruiting`, `/hr/declarations`, and `/hr/bank-templates` to keep daily operational focus tight).

### What Stage 31 delivers

1. **`/hr/employees` Operational Craft, Optimistic Approval Queues & WCAG 2.2 AA Table Focus (`S31-1`, #9371):**
   - Zero new npm dependencies, zero database migrations, zero protected-path changes, and zero file overlap with `S31-2` (never touches `hr-chat-settings-panel.tsx`), preserving 100% of `hr-employees.tsx` exports, existing `data-testid`s, DOM IDs (`#hr-add-name`, `#hr-add-function`, `#hr-add-from`, `#hr-end-date`), and unlocked `activeTab` switching.
   - Standardizes manual `role="tablist"` / pill groups onto `<Tabs variant="line">` (`hr-team-directory-panel.tsx`, `hr-severance-panel.tsx`) and `<SegmentedControl>` + React 19 `startTransition` (`HrContractConversionHubPanel.tsx`, `hr-action-feed-panel.tsx`), and wraps directory/focus/department/showEnded, `LeaveApprovalQueue`, probation, and contract-lifecycle filter updates in `startTransition`.
   - Replaces mismatched `<TableSkeleton>` and plain-text loaders with shape-matched zero-CLS `<Skeleton>` blocks (`aria-busy="true"`, never `role="status"`): `EmployeeDetailSkeleton` for `Detail`, card skeletons for `LeaveApprovalQueue` / `HrOnboardingReviewQueue` / `HrOvertimeReviewQueue`, preview summary + table skeleton in `hr-employee-bulk-modal.tsx`, card/tree skeletons in `hr-team-directory-panel.tsx`, and KPI `StatStrip` + toolbar + table skeletons in `HrContractConversionHubPanel.tsx` and `HrOffboardingHubPanel.tsx`.
   - Upgrades raw `<Table>` instances (`hr-employee-bulk-modal.tsx`, `hr-probation-panel.tsx`) with WCAG 2.2 AA keyboard scroll focus (`container={{ tabIndex: 0, role: "group", "aria-label": ... }}`) and non-animated `ResizeObserver` edge scroll fade (never `animation-timeline: scroll()`).
   - Adds optimistic UI + `toast()` + cross-org `startedOrg = getCurrentOrg()` and `mountedRef` rollback guards to `LeaveApprovalQueue` (`approveL1`, `approveFinal`, `reject`), `HrOvertimeReviewQueue`, and `HrOnboardingReviewQueue`, plus `toast()` confirmation/error feedback across `Detail`, `DepartmentsSection`, `hr-employee-bulk-modal.tsx`, `HrContractConversionHubPanel.tsx`, `HrOffboardingHubPanel.tsx`, `HrOffboardingPackCard.tsx`, `hr-probation-queue-panel.tsx`, and `hr-contract-lifecycle-panel.tsx`; keeps `Ly` framed as a hired operational coworker with deterministic AI-off fallback intact.
   - Flattens nested card `border` boxes (`bg-muted/30` / hairline `divide-y`), replaces `text-subtle-foreground` inside cards/tables/rows with `text-muted-foreground` (4.5:1 WCAG AA contrast), enforces `max-md:min-h-11` targets and `aria-pressed` on toggle/action buttons in `hr-employees.tsx`, wraps the 7 below-the-fold secondary panels in `ludy-cv-auto`, and adds RTL tests (`apps/app/test/hr-stage31-employees-craft.test.tsx`).
2. **`/hr/attendance` Operational Craft, Shift Grid Accessibility & Optimistic Approvals (`S31-2`, #9372, runs in parallel with `S31-1`):**
   - Zero new npm dependencies, zero database migrations, zero protected-path changes, and zero file overlap with `S31-1` (exclusively owns `hr-chat-settings-panel.tsx` and never touches `hr-employees.tsx`), preserving `hr-shifts-panel.tsx` pure helper exports (`mondayOfWeekLocal`, `addDaysLocal`, `formatMinuteClock`), `p.font-medium` inside `hr-hub-ly-triage-card`, `#hr-attendance-tabpanel-approvals`, and all existing `data-testid`s and `DataTable` `data-label`s.
   - Replaces both hand-rolled `role="tablist"` blocks in `hr-attendance.tsx` (non-manager L1 and admin views) with `<Tabs variant="line">` + `<TabsList variant="line">` + `<TabsTrigger>` + `<TabsContent>` preserving exact `#hr-attendance-tabpanel-attendance`, `#hr-attendance-tabpanel-shifts`, `#hr-attendance-tabpanel-approvals`, and `#hr-attendance-tabpanel-timesheet` IDs; wraps the L1 member view in `<PageCanvas>`.
   - Upgrades `<Table data-testid="hr-shifts-grid">` in `hr-shifts-panel.tsx` with `stickyFirstCol`, WCAG keyboard scroll focus (`container={{ tabIndex: 0, role: "group", "aria-label": ... }}`), and non-animated `ResizeObserver` edge scroll fade.
   - Standardizes 15+ busy action buttons across `hr-shifts-panel.tsx`, `hr-approval-hub-panel.tsx` (row-scoped loading state), `hr-attendance.tsx` (row-scoped `decideExceptionMut`), and `hr-chat-settings-panel.tsx` onto `<Button loading={...}>`.
   - Adds optimistic UI + `toast()` + cross-org `startedOrg = getCurrentOrg()` and `mountedRef` rollback guards on `HrApprovalHubPanel` (`batchMut` single and clean-batch decisions updating rows and KPI counts immediately), `HrAttendanceCorrectionsQueuePanel`, and geofence `decideExceptionMut`, plus `toast()` confirmation/error feedback across `hr-attendance.tsx`, `hr-shifts-panel.tsx`, and `hr-timesheet-freeze-panel.tsx`; keeps `Ly` framed as a hired operational coworker with deterministic AI-off fallback intact.
   - Adds a compact 4-stat summary `StatStrip` (Logs, Anomalies, Pending Corrections, Rollup/Draft status) above the fold, replaces `<TableSkeleton>` loaders with shape-matched zero-CLS `<Skeleton>`s (`aria-busy="true"`), wraps filter state updates in `startTransition`, flattens nested card `border` boxes (`bg-muted/30` / `divide-y`), replaces `text-subtle-foreground` with `text-muted-foreground`, wraps lower secondary panels (`HrCompOffLedgerPanel`, `HrHolidayCalendarPanel`, `HrAnnualOvertimeCapPanel`, `HrLeaveCarryoverPanel`, `hr-attendance-rollup-card`) in `ludy-cv-auto`, and adds RTL tests (`apps/app/test/hr-stage31-attendance-craft.test.tsx`).
3. **End-to-end Playwright, `#9271` Sheet Protection, Reduced-Motion & WCAG 2.2 AA Verification (`S31-3`, #9373):**
   - Full browser E2E suite (`e2e/tests/hr-stage31-ops-craft-sheet.spec.ts`) covering the P0 `#9271` Add Employee & Bulk Import/Export `<Sheet>` flow (non-directory tab trigger opens `SheetContent[data-testid="hr-employee-form"][data-side="right"]` without jumping tabs, focus lands on `#hr-add-name`, `Escape` closes cleanly, submit shows `toast()`, returns to `directory` tab above operational queue panels, persists across `page.reload()`, and Bulk `hr-employee-bulk-modal` opens as a right-side `<Sheet>` and closes on `Escape`).
   - Exercises mid-flight optimistic row removal and KPI updates via `page.route` interception, `[data-toast]`, `page.reload()`, and DB persistence on `/hr/employees` (`LeaveApprovalQueue`) and `/hr/attendance` (`HrApprovalHubPanel` and `HrAttendanceCorrectionsQueuePanel`).
   - Verifies `/hr/attendance` `<Tabs variant="line">` switching (plus `#hr-attendance-tabpanel-approvals` hash arrival), `<SegmentedControl>` filters, and `hr-shifts-grid` keyboard scroll focus (`tabIndex=0`, `role="group"`) under normal and `prefers-reduced-motion: reduce` modes, alongside `@axe-core/playwright` WCAG 2.2 AA (`0` serious/critical violations), zero horizontal overflow, and `>= 44x44px` mobile touch targets across `1440x900` desktop and `375x812` mobile viewports.

### Stage 31 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S31-1` | [#9371](https://github.com/DOS/Ludy/issues/9371) | `/hr/employees` UI/UX craft overhaul, `<Tabs variant="line">` / `<SegmentedControl>` + `startTransition`, shape-matched skeletons, WCAG 2.2 AA table focus & optimistic approval queues | none |
| `S31-2` | [#9372](https://github.com/DOS/Ludy/issues/9372) | `/hr/attendance` `<Tabs variant="line">`, `hr-shifts-grid` sticky column + WCAG scroll/focus, 15+ `<Button loading>` actions, optimistic approvals, 4-stat `StatStrip`, shape-matched skeletons & `hr-chat-settings-panel.tsx` | none (parallel with `S31-1`) |
| `S31-3` | [#9373](https://github.com/DOS/Ludy/issues/9373) | Stage 31 Playwright E2E for `#9271` Add Employee & Bulk `<Sheet>`, optimistic `/hr/employees` & `/hr/attendance` queues, normal & reduced-motion primitives & `1440x900` / `375x812` WCAG 2.2 AA | `S31-1` (#9371), `S31-2` (#9372) |

---

## 30. Stage 32: Recruiting, Declarations & Bank Templates Craft Parity

**Owner decision:** 2026-12-16 (owner JOY approval, M3 Paid pilot): extend the Stages 30 and 31 Linear/Stripe zero-bloat UI/UX craft overhaul to the final 3 HRM screens (`/hr/recruiting`, `/hr/declarations`, and `/hr/bank-templates`), completing 100% of all 7 HRM screens.

### What Stage 32 delivers

1. **`/hr/recruiting` & 10 Sub-Panels UI/UX Craft, Optimistic Queues & WCAG 2.2 AA (`S32-1`, #9450):**
   - Zero new npm dependencies, zero database migrations, zero protected-path changes, and zero file overlap with `S32-2` (both `S32-1` and `S32-2` import Stage 31 shared helpers `apps/app/src/components/hr/hr-optimistic-queue.ts`, `apps/app/src/components/hr/hr-scroll-fade.ts`, and `apps/app/src/components/hr/hr-skeletons.tsx` read-only; any new i18n keys in `vi.ts`/`en.ts` stay strictly add-only inside `hrRecruiting`, `hrPreboarding`, and `hrMinutesCopy`).
   - Upgrades `HrRecruitingFollowUpPanel` filter pills to `<SegmentedControl>` (`role="radiogroup"`, `aria-checked`) wrapped in `startTransition` (updating `apps/app/test/hr-stage22-followup-ui.test.tsx`), and wraps stage/filter select updates in `hr-recruiting.tsx` and `statusFilter` updates in `hr-preboarding-panel.tsx` in `startTransition`.
   - Replaces plain-text loaders and legacy `<TableSkeleton>` / `<ListSkeleton>` instances across all 9 loader sites with shape-matched zero-CLS `<Skeleton>` blocks (`aria-busy="true"`, never `role="status"`).
   - Adds `<DataTable>` `scrollFade` on analytics tables (`hr-recruiting-stage5d.tsx`) and `stacked` + `data-label` on openings and candidates tables (`hr-recruiting.tsx`), obeying `apps/app/test/data-table-density-sticky.test.tsx`.
   - Adds row-scoped and button-scoped `<Button loading={...}>` states across `InterviewSchedulePanel`, `CandidateDetailPanel`, `toggleOpening`, `JobOffersPanel`, `InterviewBookingLinksPanel`, `HrPreboardingPanel`, and `HrRecordMinutesPanel`.
   - Wires optimistic queues with cross-org `startedOrg` and `mountedRef` rollback guards (reusing `hr-optimistic-queue.ts`) plus `toast()` feedback on `HrPreboardingPanel` (`approve`, `reject`, `revoke`), `toggleOpening`, and `CandidateDetailPanel` (`move`, `erase`), plus `toast()` confirmation/error feedback on remaining recruiting mutations.
   - Flattens nested `<Card>` and bordered boxes inside `<Card>`, replaces all `text-subtle-foreground` occurrences with `text-muted-foreground`, fixes `PublicCareersLinkBar` link height (`inline-flex max-md:min-h-11 items-center`) for `>= 44x44px` mobile touch targets alongside `aria-pressed` and `aria-expanded` on toggles, keeps the vertical panel layout (never hiding sections behind unmounted `<Tabs>`), wraps below-the-fold sections in `min-w-0 [contain:layout_style_paint] print:[contain:none]`, preserves `hr-record-minutes-panel.tsx` compatibility with `/hr/employees` (`hr-minutes-attach-ui.test.tsx`), keeps `Ly` coworker boundaries (no chatbot or assistant framing) and deterministic AI-off fallbacks intact, and adds RTL tests (`apps/app/test/hr-stage32-recruiting-craft.test.tsx`).
2. **`/hr/declarations` (8 Compliance/Reconciliation/Pack Panels) & `/hr/bank-templates` Craft (`S32-2`, #9451, runs in parallel with `S32-1`):**
   - Zero new npm dependencies, zero database migrations, zero protected-path changes, and zero file overlap with `S32-1` (reuses `hr-optimistic-queue.ts`, `hr-scroll-fade.ts`, and `hr-skeletons.tsx` read-only; any new i18n keys in `vi.ts`/`en.ts` stay strictly add-only inside `hrDeclarations` and `hrBankTemplates` without renaming or removing keys shared with `hr-pit-finalization-self-card.tsx` on `/hr/my`).
   - Wraps `hr-pit-finalization-panel.tsx` `statusFilter` updates in `startTransition`, and replaces plain-text loaders, `<TableSkeleton>`, `<RowsSkeleton>`, and empty pending states across all 10 loader sites with shape-matched zero-CLS `<Skeleton>` blocks (`aria-busy="true"`, never `role="status"`).
   - Adds `<DataTable>` `scrollFade` alongside preserved `stickyFirstCol` on `SheetTable` (`hr-declarations.tsx`), `hr-bhxh-c12-panel.tsx`, and pack tables, plus `stacked` and `data-label` on C12 history and `hr-bank-templates.tsx`, keeping all existing `data-label` attributes intact and obeying `apps/app/test/data-table-density-sticky.test.tsx`.
   - Adds row-scoped `<Button loading={...}>` states in `hr-bhxh-c12-panel.tsx` (`confirmMut`, `archiveMut`) and `hr-bank-templates.tsx` (`remove`), wires optimistic queues with cross-org `startedOrg` and `mountedRef` rollback guards plus `toast()` feedback on `hr-bank-templates.tsx` (`remove`, `save`), `hr-pit-finalization-panel.tsx` (`updateMut`), and `hr-bhxh-c12-panel.tsx` (`confirmMut`, `archiveMut`), and adds `toast()` feedback on `.xlsx` downloads, print, sync, send-to-sign, and batch-issue actions while keeping all existing `actionNotice` and `downloadNotice` `data-testid`s intact.
   - Flattens nested `<Card>` (`hr-gl-reconcile-pit-tieout`) and bordered boxes inside `<Card>`, replaces all `text-subtle-foreground` occurrences with `text-muted-foreground`, upgrades `hr-pit-open-envelope` and `hr-bank-templates.tsx` Up/Down buttons to `>= 44x44px` mobile touch targets, keeps all React hook calls in `hr-declarations.tsx` strictly unconditional (`apps/app/test/hr-declarations.test.tsx` hook-cursor mock compatibility), preserves the vertical panel layout with below-the-fold sections wrapped in `min-w-0 [contain:layout_style_paint] print:[contain:none]` (protecting `.declaration-sheet` landscape print), keeps `Ly` coworker boundaries (no chatbot or assistant framing) and deterministic AI-off fallbacks intact, and adds RTL tests (`apps/app/test/hr-stage32-declarations-bank-craft.test.tsx`).
3. **End-to-end Playwright, Reduced-Motion, Keyboard Table Scroll & WCAG 2.2 AA Verification (`S32-3`, #9452):**
   - Full browser E2E suite (`e2e/tests/hr-stage32-recruiting-compliance-craft.spec.ts`) across `/hr/recruiting`, `/hr/declarations`, and `/hr/bank-templates` with isolated org seeding and TOTP auth, running after `#9450` and `#9451` merge to `dev`.
   - Verifies normal and `prefers-reduced-motion: reduce` motion/craft primitives across all 3 screens, delayed-RPC optimistic updates + error rollback + `toast()` + `page.reload()` persistence, and keyboard horizontal `ArrowRight` scrolling on wide `<DataTable>` `[data-slot="table-container"]` frames.
   - Runs full-page `@axe-core/playwright` WCAG 2.2 AA scans (`0` serious or critical violations), zero sideways overflow, and `>= 44x44px` mobile touch-target assertions (explicitly verifying `PublicCareersLinkBar`, `hr-pit-open-envelope`, and `hr-bank-templates` Up/Down buttons) on `1440x900` desktop and `375x812` mobile viewports, alongside deterministic AI-off fallback and `Ly` coworker boundary checks.

### Stage 32 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S32-1` | [#9450](https://github.com/DOS/Ludy/issues/9450) | `/hr/recruiting` & 10 sub-panels UI/UX craft, `<SegmentedControl>` + `startTransition`, shape-matched skeletons, `<DataTable>` `scrollFade`/`stacked`, row-scoped `<Button loading>`, optimistic queues + `toast()`, flattened boxes, 44px `PublicCareersLinkBar` & RTL tests | none |
| `S32-2` | [#9451](https://github.com/DOS/Ludy/issues/9451) | `/hr/declarations` (8 compliance/reconciliation/pack panels) & `/hr/bank-templates` craft, `startTransition`, shape-matched skeletons, `scrollFade` + `stickyFirstCol` + `stacked`, row-scoped `<Button loading>`, optimistic queues + `toast()`, preserved `actionNotice`/`downloadNotice` + `data-label`s, 44px `hr-pit-open-envelope` & Up/Down buttons, unconditional hook order & RTL tests | none (parallel with `S32-1`) |
| `S32-3` | [#9452](https://github.com/DOS/Ludy/issues/9452) | Stage 32 Playwright E2E (`e2e/tests/hr-stage32-recruiting-compliance-craft.spec.ts`) for normal & reduced-motion craft, delayed-RPC optimistic rollback + reload persistence, `ArrowRight` wide table scrolling, `1440x900` & `375x812` WCAG 2.2 AA & 44px targets | `S32-1` (#9450), `S32-2` (#9451) |

---

## 31. Stage 33: Ludy Mobile HRM (Expo iOS/Android)

**Owner decision:** 2026-12-17 (`ask_question` popup `A2`, M3 Paid pilot): bring Ludy HRM into the Expo iOS/Android mobile app (`apps/mobile`) with zero backend or database migrations, zero new npm dependencies (`apps/mobile/package.json` untouched), and zero protected paths (`node tools/ci/protected-paths.mjs origin/dev HEAD` reports `protected=false`).

Stage 33 ships in two waves: `S33-1` establishes the mobile HR workspace shell, PDPL-compliant `LocationPort`, and 1-tap attendance check-in/out; once `S33-1` merges, `S33-2`, `S33-3`, and `S33-4` build in parallel on disjoint files under `apps/mobile/src/screens/hr/`.

### Verified architectural invariants

- **oRPC mobile transport & `depcruise` boundary:** All required HRM oRPC procedures already accept mobile OAuth Bearer tokens plus `x-ludy-org` via `@ludy/client`. Workspace `depcruise` allows ONLY `@ludy/client` as a workspace import in `apps/mobile/src/` (never `@ludy/kernel-contract` or `@ludy/l10n-vn`), so money/day/hour calculations use string-only decimal helpers inside `apps/mobile/src/screens/hr/` (zero JS floats for amounts) while `apps/mobile/test/` validates schema alignment against `@ludy/kernel-contract` via `resolvePackageEntry('packages/kernel-contract')`.
- **PDPL 91/2025/QH15 one-shot `LocationPort` (`apps/mobile/src/platform/location.ts`):** Enforces strict one-shot GPS semantics invoked ONLY on explicit user tap (never background or continuous watch tracking). The default adapter attempts an indirect runtime import (`expo-location`) when present, falls back to `globalThis.navigator?.geolocation?.getCurrentPosition`, and otherwise returns `{ status: 'unavailable' }`, complementing Wi-Fi SSID/BSSID, QR token, and 1-tap `web` check-in/out.
- **Biometric security gate & memory hygiene (`payslip-gate.ts`):** The mobile Payslips screen is protected by `payslip-gate.ts` (explicitly named `payslip-gate.ts`, never `auth.ts`, `auth-*.ts`, or inside an `auth/` subfolder so protected-path rules stay untouched). It renders locked by default, requires fresh local biometric confirmation (`stepUp.confirm` / `deviceLocalAuth`) before firing any `hr.self.payslips.*` or `hr.self.hub.read` query or revealing salary/PIT figures, routes server `isStepUpRequired` / `isMfaRequired` errors through `session.stepUpMfa()`, and auto-locks immediately when `AppState !== 'active'`, on leaving the Payslips tab, on org switch, on `session.lock()` / sign-out, or on explicit Hide tap. Zero salary, variance, or PIT data is ever written to `SecureStore` or disk; `apps/mobile/src/App.tsx` purges `['hr']` queries from `queryClient` on org switch and when `state.status !== 'active'` (lock/sign-out), and `payslip-gate.ts` purges `['hr', 'payslips']` and `['hr', 'hub']` on lock/hide/org-switch.
- **Operational coworker `Ly` boundaries:** `Vy` remains the single conversational Q&A and task-dispatch interface across Ludy. Mobile HRM surfaces `Ly` strictly as a hired operational coworker: zero `"Hỏi Ly"` buttons, zero chatbot or assistant (`trợ lý` / `assistant`) copy, explicit `tainted: true` draft badges on AI outputs, and 100% deterministic AI-off fallbacks.
- **Mobile CI & accessibility invariants:** Every new file carries `// SPDX-License-Identifier: AGPL-3.0-only` on line 1, obeys `apps/mobile/test/hygiene.test.ts` (zero `console.*`, zero `AsyncStorage`/`localStorage`/`sessionStorage`/`expo-sqlite`/`MMKV`/`WebView`/`Linking.openURL`/`InAppBrowser`, `expo-secure-store` confined to `src/platform/secure-store.ts`, no UUID literals or secrets) and `apps/mobile/test/i18n.test.ts` (exact `vi`/`en` key and `{placeholder}` parity, zero em/en dashes), uses `usePalette()` theming, and enforces `>= 44x44px` touch targets (`minHeight: 48` via `apps/mobile/src/ui/parts.tsx`).

### What Stage 33 delivers

1. **Mobile HR Shell, `LocationPort`, 1-Tap Attendance & Shift Status (`S33-1`, #9479):**
   - Adds `apps/mobile/src/platform/location.ts` (`LocationPort`), shared HR models and typed attendance actions (`model.ts`, `attendance-actions.ts`), `HrAttendanceView.tsx`, `HrWorkspaceScreen.tsx`, and `i18n-hr.ts` spread into `apps/mobile/src/i18n.ts`.
   - Wires `'hr'` into `HomeTab` (`apps/mobile/src/ui/screens.tsx`) and purges `['hr']` queries in `apps/mobile/src/App.tsx` on org switch and whenever `state.status !== 'active'` (lock or sign-out).
   - Displays today's shift status (`shiftCode`, `shiftName`, `startMinute`, `endMinute`, `crossesMidnight`), 1-tap Check-in / Check-out (`web`, `qr`, Wi-Fi SSID/BSSID with `geofencePolicy.wifiSsids` hints, and explicit-tap GPS via `LocationPort`), overnight `openLog.workDate` checkout support, clean unlinked/`viewer`/`MODULE_OFF`/`advisory`/`strict` geofence states, and `apps/mobile/test/hr-attendance.test.ts` contract-sync tests (`zHrSelfAttendanceCheckIn`, `zHrSelfAttendanceCheckOut`, `zHrSelfAttendanceList`, `zHrSelfShiftsList`).
2. **Leave & Overtime Self-Service Requests (`S33-2`, #9480, depends on #9479):**
   - Adds disjoint feature modules (`leave-ot-model.ts`, `leave-ot-actions.ts`, `HrLeaveOtView.tsx`, `i18n-leave-ot.ts`) wired into the `'requests'` sub-tab of `HrWorkspaceScreen.tsx` and `apps/mobile/src/i18n.ts`.
   - Provides annual leave balance, comp-off balance, upcoming holidays, single-month leave validation (`startOn.slice(0, 7) === endOn.slice(0, 7)`, `unpaid_leave` `<= 1` decimal place, BHXH `hospitalDischargeOn` / `bhxhCertificateNo` gated to `sickness_bhxh` / `maternity_bhxh`), `scope: 'mine'` leave list + cancel, OT preview + submit/cancel (`creditToCompOff` gated to `weekend` / `holiday`), BLLD 2019 200h/300h cap warnings (80% / exceeded), and `apps/mobile/test/hr-leave-ot.test.ts` contract-sync tests (`zHrSelfLeaveRequestSubmit`, `zHrSelfOvertimeSubmit`, `zHrSelfOvertimePreview`).
3. **Biometric-Protected Mobile Payslip Viewer & Zero-PII `Ly` Explainer (`S33-3`, #9481, depends on #9479):**
   - Adds disjoint feature modules (`payslip-gate.ts`, `payslips-model.ts`, `payslips-actions.ts`, `HrPayslipsView.tsx`, `i18n-payslips.ts`) wired into the `'payslips'` sub-tab of `HrWorkspaceScreen.tsx` and `apps/mobile/src/i18n.ts`.
   - Enforces locked-by-default biometric gating before fetching or showing salary/PIT data, auto-locks and purges `['hr', 'payslips']` and `['hr', 'hub']` on `AppState !== 'active'`, tab leave, org switch, or Hide tap with zero `SecureStore` caching, supports payslip breakdown, receipts (`markViewed`, `confirm`, `dispute` with reason), MoM variance + `03/TNCN` summary, zero-PII `Ly` variance card (`tainted: true` badge + deterministic AI-off fallback), and `apps/mobile/test/hr-payslips.test.ts` contract-sync tests (`zHrPayslipRef`, `zHrSelfPayslipDispute`, `zHrSelfPayslipVarianceExplainInput`).
4. **1-Tap L1 Team Manager Approval Console & Zero-PII `Ly` Coverage Advisor (`S33-4`, #9482, depends on #9479):**
   - Adds disjoint feature modules (`team-console-model.ts`, `team-console-actions.ts`, `HrTeamConsoleView.tsx`, `i18n-team.ts`) wired into the `'team'` sub-tab of `HrWorkspaceScreen.tsx` and `apps/mobile/src/i18n.ts`.
   - Grants scoped access to direct managers and active `hr_operational` L1 delegates (including unlinked managers where `linked: false` and `managesDepartmentCount > 0` or `managesTeam === true`), hides peer/non-manager data, renders department switcher (`viaDelegation` / `delegatorName`), 14-day `D1..D14` coverage risk strip (`normal | watch | risk`), annual OT cap watch, 1-tap single Approve/Reject with self-block guard (`isSelfBlocked`), clean-group batch approval (up to 100 unflagged items via `hr.approvals.batchDecide`), task-framed `"Phân tích độ phủ nhóm (Ly)"` coverage advisor (`tainted: true` badge + deterministic AI-off fallback), and `apps/mobile/test/hr-team-console.test.ts` contract-sync tests (`zHrTeamManagerConsoleReadInput`, `zHrTeamManagerCoverageAdviseInput`, `zHrApprovalsBatchDecide`).

### Stage 33 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S33-1` | [#9479](https://github.com/DOS/Ludy/issues/9479) | Mobile HR shell (`HrWorkspaceScreen`, `HomeTab` `'hr'`, `App.tsx` `['hr']` purge), `LocationPort`, 1-tap attendance check-in/out (`web`/`qr`/Wi-Fi/GPS + overnight open-shift checkout) & today's shift status + contract-sync tests | none |
| `S33-2` | [#9480](https://github.com/DOS/Ludy/issues/9480) | Leave & OT self-service requests (balances, comp-off, holidays, single-month leave validation, BHXH fields, OT preview + 200h/300h cap warnings) + contract-sync tests | `S33-1` (#9479) |
| `S33-3` | [#9481](https://github.com/DOS/Ludy/issues/9481) | Biometric-protected mobile payslip viewer (`payslip-gate.ts`), receipts (`markViewed`/`confirm`/`dispute`), MoM variance + `03/TNCN` summary & zero-PII `Ly` explainer + contract-sync tests | `S33-1` (#9479) |
| `S33-4` | [#9482](https://github.com/DOS/Ludy/issues/9482) | 1-tap L1 Team Manager approval console (direct managers + active L1 delegates including unlinked managers, 14-day `D1..D14` coverage strip, OT cap watch, self-block guard, clean batch approval, zero-PII `Ly` coverage advisor) + contract-sync tests | `S33-1` (#9479) |

---

## 32. Stage 34: Employee Peek Drawer, Cmd+K HR Quick Actions & P3 Polish

**Owner decision:** 2026-12-17 (`ask_question` popup `A2`, M3 Paid pilot): pair high-speed Linear-style keyboard navigation (`J`/`K`/`Enter`/`Escape` Employee Peek Drawer on `/hr/employees` and global `Cmd+K` HR Quick Actions + salary-safe Employee Quick Search) with targeted Icebox P3 cleanup across HRM web, backend scoping, and mobile before closing Stage 34 with full Playwright E2E and WCAG 2.2 AA verification.

### Guardrails & AI coworker fit

- **Strict zero-risk scope:** zero database migrations (`supabase/migrations/**` untouched), zero protected-path changes (`node tools/ci/protected-paths.mjs origin/dev HEAD` remains clean), zero shared-core edits, zero new npm dependencies, English prose only, and zero em/en dashes (`tools/docs-check.mjs`).
- **AI coworker fit (`AGENTS.md`, `DESIGN.md` 1.1):** `Vy` (`gm`) remains the sole user-facing conversational Q&A and task-dispatch interface across all Ludy apps. Operational HR coworkers (`Ly`, `Uy`, `Dy`) work autonomously inside domain screens and approval flows without `"Hỏi <name>"` / `"Ask <name>"` buttons, separate coworker chat drawers, or chatbot/assistant (`trợ lý` / `assistant`) framing, and every AI surface keeps its 100% deterministic AI-off fallback intact.

### What Stage 34 delivers

1. **`/hr/employees` Linear-Style Employee Peek Drawer (`S34-1`, #9514):**
   - Extracts `HrEmployeePeekSheet` and exported `Detail` into `apps/app/src/components/hr/hr-employee-peek-sheet.tsx`, re-exporting `Detail` from `apps/app/src/routes/hr-employees.tsx` so all 8 existing RTL test files continue working unmodified while keeping `EmployeeDetailSkeleton` (`hr-employee-detail-skeleton`) intact.
   - Wires `useListPeekNav` (`apps/app/src/lib/list-peek-nav.ts`) onto directory rows (`enabled: activeTab === 'directory' && rows.length > 0`, never competing with `LeaveApprovalQueue` on `approvals`), adding `data-peek-row`, `data-selected`, `tabIndex={0}`, `onClick` (`peek.onRowClick`), `onKeyDown` (`Enter`), and `data-peek-trigger` on `hr-employee-open` inside `<PeekSheet>` (`<Sheet>` + `<SheetContent data-testid="hr-employee-detail">`) with the `'Đóng'` close button preserved.
   - Enforces the `#9330` `peek.open` Escape rule: gates all active tab, focus, and modal state strictly on `peek.open` (never `peek.selectedId`), so closing via `Escape` or `'Đóng'` cleanly unmounts/closes the drawer without locking directory tabs or filters.
   - Preserves 100% of existing E2E assertions by defaulting to the `"Tổng quan"` (`all`) tab (immediately rendering `hr-employee-department`, `hr-employee-job-title`, `hr-employee-reveal`, `hr-employee-identity`, `hr-employee-account`, `hr-employee-tax`, `hr-employee-insurance`, `hr-employee-authorized`, `hr-terms-row`, and `hr-leave-toggle` without a sub-tab click) alongside 5 focused quick tabs (`Hồ sơ`, `Hợp đồng`, `Lương & Phụ cấp`, `Tài sản`, `Nghỉ phép`) that focus or auto-open `HrAddendumPanel`, `HrProbationPanel`, `HrOffboardingPanel`, `HrAssetsPanel`, `LeaveBalancePanel`, and `SeveranceCalculatorPanel`.
   - Supports `?employeeId=<id>&tab=` deep links (opening the matching sub-panel while keeping profile and terms accessible) and `?action=new` (opening `<Sheet open={adding}>` and clearing `action` from the search string so `S34-2` works with zero file overlap on `hr-employees.tsx`), updates step 3 of `apps/app/test/hr-employees-add-sheet.test.tsx`, adds add-only `hrEmployees.peek.*` keys in `apps/app/src/i18n/messages/{vi,en}.ts`, and adds `apps/app/test/hr-stage34-employee-peek.test.tsx`.
2. **Global `Cmd+K` HR Quick Actions & Salary-Safe Employee Quick Search (`S34-2`, #9515, parallel with `S34-1`):**
   - Zero file overlap with `S34-1` (`hr-employees.tsx` untouched): adds unaccented Vietnamese and English `NAV_KEYWORDS` for all 7 HR routes (`hr/employees`, `hr/attendance`, `hr/recruiting`, `hr/payroll`, `hr/declarations`, `hr/bank-templates`, `hr/my`) in `apps/app/src/lib/apps.ts` and `validateSearch` on `hrEmployeesRoute` in `apps/app/src/router.tsx` allowlisting `action: 'new'`, `employeeId`, `tab`, and `focus`.
   - Adds role-gated HR Quick Actions in `apps/app/src/lib/palette-entries.ts`: managers (`hrOn && managerHere`, i.e., `owner` or `admin`) see `action:hr-new-employee` (`/$slug/hr/employees?action=new`) and quick actions for all 7 HR routes; non-viewer members (`hrOn && roleHere === 'member'`) see only member-safe `/$slug/hr/my?tab=attendance` and `/$slug/hr/my?tab=pay` actions; `viewer` sees zero HR quick actions and zero employee search results.
   - Adds an `'employees'` group to `PALETTE_GROUPS` (`apps/app/src/lib/palette.ts`) and wires manager-only Employee Quick Search in `apps/app/src/routes/org-layout.tsx` strictly through **`orpc.hr.team.directory`** (never `orpc.hr.payroll.employees.list`, which is `sensitive: true` and returns `baseWage`/`hourlyRate`/`pieceRate`), enabled only when `hrOn && managerHere && entity.ready && term !== null && term === typed` (never firing for `viewer` or unlinked `member` so `403 HR_SELF_NOT_LINKED` never triggers), capped at 8 active employees, displaying only safe directory fields (`displayName`, `jobTitle`, `departmentName`, `workEmail`) with zero salary or sealed PII, and navigating to `/$slug/hr/employees?employeeId=<id>`.
   - Adds Vietnamese diacritic folding (`NFD` strip plus `đ`/`Đ` to `d`) inside `teamDirectoryList` (`modules/hr/src/team-directory.ts`) so unaccented `Cmd+K` queries (`"nguyen an"`) match accented names (`"Nguyễn Văn An"`) without any DB migration, adds `palette.*` i18n keys in `vi.ts`/`en.ts`, and adds unit coverage in `apps/app/test/palette-entries.test.ts` and `apps/app/test/hr-stage34-cmdk-palette.test.tsx`.
3. **Icebox P3 Cleanup (1 issue = 1 PR, parallel on disjoint files):**
   - **Delegation legal-entity scoping (`#9245`):** scopes `hr_operational` delegations in `modules/hr/src/team-manager-console.ts` by `(delegator_user_id, legal_entity_id)` and rejects legal-entity mismatches so an active delegation for manager M in entity A never authorizes manager M's departments in entity B.
   - **`/hr/my` Self-Service Hub polish (`#9015`):** updates `apps/app/src/components/hr/HrSelfServiceHubPanel.tsx`, `apps/app/src/routes/hr-my.tsx`, `apps/app/src/i18n/messages/{vi,en}.ts`, and `apps/app/test/hr-stage28b-self-hub-ui.test.tsx` to sync `taxYear` state and keep the selector mounted across loading/error states (preserving focus), format percentages with locale-aware decimals, guard `setExplainState` against stale comparisons, right-align PIT/summary totals, replace `"Ask {finance}"` wording on `lyExplainBtn` with `"Explain payslip variance"` (preserving Vy/coworker rules), wait for target `TabsContent` mount with `focus({ preventScroll: true })` and `scrollBehavior()` (`apps/app/src/lib/media.ts`) under reduced motion, and pin the test clock in `hr-stage28b-self-hub-ui.test.tsx`.
   - **Mobile Team Manager Console `watchDaysCount` guard (`#9503`):** updates `buildDeterministicCoverageSummary` in `apps/mobile/src/screens/hr/team-console-model.ts` to gate the clean-all-clear summary condition on `data.kpis.watchDaysCount === 0` as well and include `watchDaysCount` in non-all-clear summaries, with unit tests in `apps/mobile/test/hr-team-console.test.ts`.
4. **End-to-end Playwright, Reduced-Motion & Desktop/375px WCAG 2.2 AA Verification (`S34-4`, #9516):**
   - Full browser E2E suite (`e2e/tests/hr-stage34-peek-cmdk.spec.ts`) running after `#9514`, `#9515`, and `#9015` merge to `dev`, using isolated org seeding and TOTP auth.
   - Verifies `/hr/employees` Employee Peek Drawer (`J`/`K`/`Enter`/`Escape`, all 5 quick tabs + default `"Tổng quan"`, post-Escape tab/filter unlock, `?employeeId=&tab=` deep links), global `Cmd+K` HR Quick Actions (`?action=new` Add Employee `<Sheet>`) and salary-safe Employee Quick Search across `owner`/`member`/`viewer`, `/hr/my` `#9015` polish, `prefers-reduced-motion: reduce`, deterministic AI-off and `Ly` coworker boundaries (zero `"Hỏi Ly"`, `"Ask Ly"`, `assistant`, `trợ lý`, or `chatbot`), full-page `@axe-core/playwright` WCAG 2.2 AA (`0` serious/critical violations), zero sideways overflow, and `>= 44x44px` mobile touch targets on `1440x900` desktop and `375x812` mobile viewports.

### Stage 34 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S34-1` | [#9514](https://github.com/DOS/Ludy/issues/9514) | `/hr/employees` Linear-style Employee Peek Drawer (`J`/`K`/`Enter`/`Escape` via `useListPeekNav`, default `"Tổng quan"` + 5 quick tabs, `?employeeId=&tab=` & `?action=new`, `#9330` `peek.open` Escape rule, extracted `HrEmployeePeekSheet`) | none |
| `S34-2` | [#9515](https://github.com/DOS/Ludy/issues/9515) | Global `Cmd+K` HR Quick Actions (`NAV_KEYWORDS`, `hrEmployeesRoute` `validateSearch`, role-gated manager/member/viewer actions) & salary-safe Employee Quick Search (`orpc.hr.team.directory`, Vietnamese diacritic folding in `modules/hr/src/team-directory.ts`) | none (parallel with `S34-1`) |
| `P3` | [#9245](https://github.com/DOS/Ludy/issues/9245) | Scope `hr_operational` delegation by `(delegator_user_id, legal_entity_id)` in `modules/hr/src/team-manager-console.ts` | none |
| `P3` | [#9015](https://github.com/DOS/Ludy/issues/9015) | `/hr/my` Self-Service Hub polish (taxYear selector mount/sync, locale decimals, `"Explain payslip variance"` coworker wording, `scrollBehavior()` reduced-motion focus arrival, pinned test clock) | none |
| `P3` | [#9503](https://github.com/DOS/Ludy/issues/9503) | Gate Mobile Team Console deterministic `Ly` fallback clean-all-clear summary on `watchDaysCount === 0` (`apps/mobile/src/screens/hr/team-console-model.ts`) | none |
| `S34-4` | [#9516](https://github.com/DOS/Ludy/issues/9516) | Stage 34 Playwright E2E (`e2e/tests/hr-stage34-peek-cmdk.spec.ts`) for Peek Drawer, `Cmd+K` HR actions & salary-safe search, `#9015` polish, reduced motion, and `1440x900` / `375x812` WCAG 2.2 AA | `S34-1` (#9514), `S34-2` (#9515), #9015 |

---

## 33. Stage 35: Ludy Mobile HRM Wave 2 (Daily & Field Self-Service)

**Owner decision:** 2026-12-17 (`ask_question` popup `A1`, M3 Paid pilot): expand Ludy Mobile HRM (`apps/mobile`) with daily and field self-service workflows (attendance corrections, monthly timesheet confirmation/dispute, weekly shifts with open shift claims and 1-step swaps, business trips with sandboxed `Ly` receipt OCR autofill, biometric-gated salary advance, and a staff-accessible People & Docs tab) while keeping 0 SQL migrations, 0 protected paths, and 0 new npm dependencies.

### Guardrails & AI coworker fit

- **Strict zero-risk scope:** 0 SQL migrations (`supabase/migrations/**` untouched), 0 protected-path changes (`node tools/ci/protected-paths.mjs origin/dev HEAD` reports `protected=false`), 0 new npm dependencies (`apps/mobile/package.json` untouched), strictly reusing existing camelCase `@ludy/client` oRPC contracts (never importing `@ludy/kernel-contract` or `@ludy/l10n-vn` inside `apps/mobile/src/`), obeying `apps/mobile/test/hygiene.test.ts` and `apps/mobile/test/i18n.test.ts` (exact `vi`/`en` key and `{placeholder}` parity, zero em/en dashes), `// SPDX-License-Identifier: AGPL-3.0-only` on line 1, and `>= 44x44px` (`minHeight: 48`) touch targets.
- **AI coworker fit (`AGENTS.md`, `DESIGN.md` 1.1):** `Vy` (`gm`) remains the sole user-facing conversational Q&A and task-dispatch interface across all Ludy apps. `Ly` operates autonomously as a hired operational coworker in receipt OCR autofill and salary advance cap explanation with explicit `tainted: true` draft badges, human confirmation before any persistence (`autoSaved: false`), 100% deterministic AI-off fallbacks, and zero `"Hỏi Ly"` / `"Ask Ly"` buttons, separate coworker chat drawers, or assistant (`trợ lý` / `assistant`) / chatbot framing.

### What Stage 35 delivers

All four slices build on disjoint feature modules under `apps/mobile/src/screens/hr/` with minimal tab and i18n wiring:

1. **Mobile Attendance Corrections, Monthly Timesheet Confirm/Dispute & Safe HR Deep-Links (`S35-1`, #9617):**
   - Adds mobile attendance correction requests (`hr.self.attendance.corrections.{list,submit,cancel}`) for missed or inaccurate punches with deterministic validation and status feedback.
   - Adds monthly timesheet review (`hr.self.timesheet.{list,get,confirm,dispute}`) enforcing optimistic concurrency via `expectedSnapshotAt` so stale timesheet confirmations or disputes are cleanly surfaced and refreshed rather than silently overwritten.
   - Extends `apps/mobile/src/push/deep-link.ts` with safe HR deep-links across mobile HR tabs while strictly preserving the locked-by-default biometric gate on `payslips` (never bypassing `payslip-gate.ts` or exposing salary figures on deep-link entry).
2. **Mobile Weekly Shifts, Open Shift Claims & 1-Step Shift Swaps (`S35-2`, #9618):**
   - Displays weekly published shift schedules via `hr.self.shifts.list` with clear overnight and shift-time rendering.
   - Adds open shift discovery and self-claim flows (`hr.self.shifts.openSlots.list`, `hr.self.shifts.openClaims.{submit,cancel}`) surfacing Labor Code Art. 109 (`< 12h` rest) and shift-overlap warnings before submission.
   - Adds 1-step shift swap submission and cancellation (`swapSubmit`, `swapCancel`) with clear target-shift and approval-status states.
3. **Mobile Business Trips, Sandboxed `Ly` Receipt OCR Autofill & Biometric-Gated Salary Advance (`S35-3`, #9619):**
   - Adds mobile business trip requests and tracking (`hr.self.businessTrips.*`) alongside trip expense entry.
   - Wires sandboxed `Ly` receipt OCR autofill (`hr.self.businessTripExpenses.ocrAutofill`) behind an injectable `ReceiptMediaPort` with strict 5 MiB memory-only capture, pure-TS chunked base64 encoding, zeroed buffers after use, duplicate detection (`checkDuplicate`), explicit `tainted: true` and `autoSaved: false` semantics (requiring human review and submit), and a 100% manual fallback when AI or camera/media is off or unavailable.
   - Adds biometric-gated salary advance self-service (`hr.self.salaryAdvance.{list,preview,summary,submit,cancel}`) displaying Labor Code Art. 101 advance caps, deterministic `Ly` fallback explanations with zero chatbot/assistant framing, and strict memory-only cache purge on hide, tab leave, org switch, or device/app lock (zero disk or `SecureStore` persistence).
4. **Staff-Accessible People & Docs Tab & Cross-Slice Verification (`S35-4`, #9620):**
   - Adds a staff-accessible People & Docs tab (`'people-docs'`, hidden from `viewer`, accessible to `owner`/`admin`, linked `active` `member`, and department managers without burying staff features inside manager-only screens) covering salary-safe Team Directory (`hr.team.directory` with zero salary or sealed PII), Who's Out absence calendar (`hr.team.absences`, strictly enforcing `<= 93` day windows), company policy acknowledgements (`hr.self.policies.{list,acknowledge}`), and assigned asset acknowledgements (`hr.self.assets.{list,acknowledge}`), handling unlinked `owner`/`admin` gracefully.
   - Adds cross-slice Stage 35 Zod contract sync, mobile hygiene, `vi`/`en` i18n parity, and coworker-wording verification tests in `apps/mobile/test/hr-people-docs.test.ts`.

### Stage 35 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S35-1` | [#9617](https://github.com/DOS/Ludy/issues/9617) | Mobile attendance corrections (`hr.self.attendance.corrections.{list,submit,cancel}`), monthly timesheet confirm/dispute (`hr.self.timesheet.{list,get,confirm,dispute}` with `expectedSnapshotAt`), and safe HR deep-links in `apps/mobile/src/push/deep-link.ts` (preserving biometric lock on `payslips`) | none |
| `S35-2` | [#9618](https://github.com/DOS/Ludy/issues/9618) | Mobile weekly published shifts (`hr.self.shifts.list`), open shift claims (`openSlots.list`, `openClaims.{submit,cancel}` with Labor Code Art. 109 `< 12h` rest & overlap warnings), and 1-step shift swaps (`swapSubmit`, `swapCancel`) | none |
| `S35-3` | [#9619](https://github.com/DOS/Ludy/issues/9619) | Mobile business trips (`hr.self.businessTrips.*`), sandboxed `Ly` receipt OCR autofill (`ocrAutofill`, injectable `ReceiptMediaPort`, 5 MiB memory-only, pure-TS chunked base64, zeroed buffers, 100% manual fallback, `tainted: true`, `autoSaved: false`, `checkDuplicate`), and biometric-gated salary advance (`hr.self.salaryAdvance.{list,preview,summary,submit,cancel}`, Art. 101 cap, `Ly` deterministic fallback, memory-only purge) | none |
| `S35-4` | [#9620](https://github.com/DOS/Ludy/issues/9620) | Staff-accessible People & Docs tab (`hr.team.directory` salary-safe, `hr.team.absences` `<= 93d`, `hr.self.policies.{list,acknowledge}`, `hr.self.assets.{list,acknowledge}`) plus cross-slice contract/hygiene/i18n tests | none |

---

## 34. Stage 36: Ludy Mobile HRM Wave 3 (Owner/HR Command Center, Biometric Payroll Close & VietQR Payout, Recruiting Scorecards, Staff Lifecycle & Growth Parity)

**Owner decision:** 2026-12-17 (owner JOY approval, M3 Paid pilot): complete Ludy Mobile HRM (`apps/mobile`) with Wave 3, delivering the Owner/HR Command Center (`'hr-ops'` 3-pill shell covering Action Feed, Executive HR Pulse, Biometric Payroll Close Hub & Micro-SME VietQR Payout, and Mobile Recruiting Pipeline & Post-Interview Scorecards) alongside the staff `'self-growth'` 3-pill tab (Profile/Bank/Tax, Compliance, and Growth/OKR/Appraisal/Pulse) and Wave 3 cross-slice verification, while keeping 0 SQL migrations, 0 protected paths, and 0 new npm dependencies (`apps/mobile/package.json` untouched).

### Guardrails & AI coworker fit

- **Strict zero-risk scope:** 0 SQL migrations (`supabase/migrations/**` untouched), 0 protected-path changes (`node tools/ci/protected-paths.mjs origin/dev HEAD` reports `protected=false`), 0 new npm dependencies (`apps/mobile/package.json` untouched), strictly reusing existing camelCase `@ludy/client` oRPC contracts (never importing `@ludy/kernel-contract` or `@ludy/l10n-vn` inside `apps/mobile/src/`), decimal strings only (zero JS float math for amounts or days), obeying `apps/mobile/test/hygiene.test.ts` (zero `console.*`, zero hardcoded UUIDs, zero local storage/WebView/`Linking.openURL`, zero disk writes) and `apps/mobile/test/i18n.test.ts` (exact `vi`/`en` key and `{placeholder}` parity with full diacritics, zero em/en dashes), `// SPDX-License-Identifier: AGPL-3.0-only` on line 1, `undefined` (never `null`) for FlatList footer/empty props, and `>= 44x44px` (`minHeight: 48`) touch targets.
- **Role gating, biometric lock & memory-only hygiene:** `'hr-ops'` is strictly gated to `owner` and `admin` (works whether `profile.linked` is `true` or `false`; never visible to `member` or `viewer`). `'self-growth'` is gated to `STAFF_ROLES` (`owner`, `admin`, `member`; never `viewer`), defaulting unlinked staff to `'growth'` so Pulse, OKR, and Appraisal work immediately without `HR_SELF_NOT_LINKED` errors. Payroll Close and VietQR queries stay behind `createPayrollCloseGate` (local biometric unlock required before any fetch or render) and `purgePayrollCloseQueries(qc)` (canceling in-flight queries and removing `['hr', 'payroll-close']` and `['hr', 'payroll-vietqr']` plus wiping revealed bank accounts on Hide, pill switch, tab leave, `AppState` inactive/background, org switch, or session lock/revocation). VietQR payouts additionally enforce fresh MFA step-up (`<= 5 min`), `maskedAccount` by default, a pure-TS zero-dependency local ISO/IEC 18004 QR encoder, and a non-custodial notice. Sealed self-service inputs (`bankAccountNumber`, `identityNumber`, `taxCode`) remain strictly in local memory and are wiped immediately on submit, unmount, backgrounding, or org switch.
- **AI coworker fit (`AGENTS.md`, `DESIGN.md` 1.1):** `Vy` (`gm`) remains the sole user-facing conversational Q&A and task-dispatch interface across all Ludy apps. `Ly` operates strictly as a hired operational coworker across executive digest (`hr.executive.digest`), payroll pre-disbursement audit (`hr.payroll.closeHub.audit`), recruiting brief and scorecard summary (`hr.recruiting.brief`, `hr.recruiting.scorecards.summary` with `includeNotes: false` default, `autoRejected: false`, and `humanDecisionRequired: true` per Law 134/2025/QH15), and OKR check-in draft (`hr.okr.draftCheckin`), always with task-framed triggers (never `"Hỏi Ly"` / `"Ask Ly"`, assistant/`trợ lý`, or chatbot wording), explicit `tainted: true` advisory/draft badges, human approval/decision required, and 100% deterministic AI-off fallbacks.

### What Stage 36 delivers

All four slices build on disjoint feature modules under `apps/mobile/src/screens/hr/` with minimal tab and i18n wiring (`HrWorkspaceScreen.tsx`, `HrOpsCommandView.tsx`, and `apps/mobile/src/i18n.ts`):

1. **Owner/HR Command Center Shell (`'hr-ops'`), Action Feed & Executive HR Pulse (`S36-1`, #9663):**
   - Strictly gates the `'hr-ops'` sub-tab (`Quản trị HR`) in `HrWorkspaceScreen.tsx` to `role === 'owner' || role === 'admin'` (works whether `profile.linked` is `true` or `false`; never visible to `member` or `viewer`) and builds the lightweight 3-pill `HrOpsCommandView.tsx` shell (`'pulse'`, plus reserved slots for `'payroll-close'` in `S36-2` and `'recruiting'` in `S36-3`).
   - Wires `client.hr.today.actionFeed` (`windowDays` 1..60, default 30) with bucket summary chips (`overdue`, `within_7d`, `days_8_15`, `days_16_30`, `attention`), prioritized 12-category obligation cards, and safe in-app tab navigation (e.g., `pending_approvals` -> `'team'`; web-only items show read-only guidance, never `Linking.openURL`).
   - Wires `client.hr.executive.dashboard` (`months: 6 | 12`, skipping binary `hr.executive.exportFile`) displaying headcount, hires/leavers, turnover %, latest payroll totals, leave liability, and department trends as decimal strings, plus on-demand zero-PII `Ly` executive summary via `client.hr.executive.digest` (`months: 6 | 12`, `lang: 'vi' | 'en'`, task-framed trigger, tainted/advisory badge, and 100% deterministic AI-off fallback). Registers `['hr', 'ops-action-feed', ...]` and `['hr', 'ops-executive', ...]` in `clearChildHrQueries` and adds unit, contract-sync, and hygiene tests (`apps/mobile/test/hr-ops-pulse.test.ts`).
2. **Biometric-Gated Payroll Close Hub, `Ly` Pre-Disbursement Audit & Micro-SME VietQR Payout (`S36-2`, #9664, depends on #9663):**
   - Wires the `'payroll-close'` pill inside `HrOpsCommandView.tsx` (strictly `owner`/`admin`) behind a local device biometric gate (`createPayrollCloseGate` wrapping `createPayslipGate` from `payslip-gate.ts`) so zero payroll totals, Close Hub figures, or VietQR payloads are fetched or displayed until biometric unlock succeeds.
   - Enforces memory-only cache purge (`purgePayrollCloseQueries(qc)` registered in `clearChildHrQueries`), immediately canceling in-flight queries and removing `['hr', 'payroll-close']` and `['hr', 'payroll-vietqr']` while wiping expanded per-row account reveals on Hide, pill switch, tab leave, `AppState` inactive/background, org switch, or session lock/revocation.
   - Wires `client.hr.payroll.runs.list`, `client.hr.payroll.closeHub.read` (6-stage readiness checklist, blocking/warning counts, readiness %), `client.hr.payroll.closeHub.{aiStatus,audit}` (task-framed `Ly` pre-disbursement audit with `tainted: true` advisory badge and 100% deterministic AI-off fallback), `client.hr.payroll.bankFileSummary`, and `client.hr.payroll.vietqrList` with fresh MFA step-up (`<= 5 min`, handling `STEP_UP_REQUIRED` / `MFA_REQUIRED` via `session.stepUpMfa()` inline without loop-retrying, plus clean `HR_RUN_NOT_APPROVED`, `HR_VIETQR_TOO_MANY_PEOPLE` > 100 staff web bulk-file hint, and `HR_BANK_FILE_MISMATCH` states).
   - Displays `maskedAccount` by default with an explicit per-row reveal toggle (auto-cleared on collapse/hide/lock), a non-custodial notice (Ludy builds EMVCo/NAPAS 247 payloads only and never initiates transfers), 1-tap copy and Share via `createSharePort`, and a pure-TS zero-dependency local ISO/IEC 18004 QR encoder (`vietqr-matrix.ts`) rendered only when expanding one employee card (zero external QR image URLs or disk writes), verified by `apps/mobile/test/hr-payroll-close.test.ts`.
3. **Mobile Recruiting Pipeline, Post-Interview Scorecards & `Ly` Brief/Summary (`S36-3`, #9665, depends on #9663):**
   - Wires the `'recruiting'` pill inside `HrOpsCommandView.tsx` (strictly `owner`/`admin`) with `client.hr.recruiting.followUpQueue`, `client.hr.recruiting.openings.list` (`open`/`closed`/`all`, bounded limit), and `client.hr.recruiting.candidates.{list,get}` (contact details kept on detail card only; read-only badge and disabled mutations when `erasedAt !== null`).
   - Wires `client.hr.recruiting.candidates.moveStage` (`applied | screening | interview | offer | rejected`, explicit confirmation before moving to `rejected`, keeping `hire`/`erase`/`cvDownload` on web) and `client.hr.recruiting.scorecards.{list,create,update}` (3..5 criteria with unique lowercase keys `role_fit`, `technical_skill`, `communication`, `execution_ownership`, integer 1..5 tap chips, recommendation `strong_yes | yes | neutral | no`, bounded notes `<= 2000` chars, double-submit guard).
   - Wires `client.hr.recruiting.brief` and `client.hr.recruiting.scorecards.summary` behind task-framed `Ly` triggers with `includeNotes: false` default (explicit PDPL opt-in checkbox required before sending notes), tainted/advisory banner, explicit human-decision notice honoring `autoRejected: false` and `humanDecisionRequired: true` (Law 134/2025/QH15), and 100% deterministic AI-off fallback. Registers `['hr', 'recruiting', ...]` in `clearChildHrQueries` and adds `apps/mobile/test/hr-recruiting.test.ts`.
4. **Staff Lifecycle, Compliance & Growth Parity (`'self-growth'`) & Wave 3 Cross-Slice Verification (`S36-4`, #9666):**
   - Adds the `'self-growth'` 3-pill tab (`HrSelfGrowthView.tsx`) gated to `STAFF_ROLES` (`owner`, `admin`, `member`; never `viewer`), defaulting unlinked staff (`profile.linked === false`) to `'growth'` so Pulse, OKR, and Appraisal work immediately while linked-only sections show a friendly unlinked banner without triggering `HR_SELF_NOT_LINKED`.
   - **`'profile-tax'` (Profile & Tax):** `hr.self.profileChanges.{get,submit,cancel}` (sealed `bankAccountNumber` kept strictly in local memory and wiped immediately on submit/unmount/background/org-switch; renders `proposedBankAccountMasked` only), `hr.self.letters.{list,submit,cancel}` (omits binary PDF download with web hint), `hr.self.dependents.{get,submit,cancel}` (sealed `identityNumber`/`taxCode` kept strictly in local memory and wiped immediately; displays `hasIdentityNumber`/`hasTaxCode` flags only), and `hr.self.pitAuthorization.{get,submit}` (Annual PIT 08-UQ tax year picker and `singleIncomeAttested` confirmation, omitting binary PDF download).
   - **`'compliance'` (Certificates & Documents):** `hr.self.certificates.list` (expiry state badges and counts) and `hr.self.employeeDocuments.{list,submit}` (mandatory onboarding checklist and metadata submission without local disk writes).
   - **`'growth'` (Recognition & Goals):** `hr.self.recognitionDiscipline.{list,submitKudos}` (peer kudos feed, send kudos, own records), `hr.self.pulse.{list,submit,results}` (anonymous 0..10 eNPS submit and privacy-locked aggregates), `hr.okr.{tree,kr.checkin,draftCheckin}` (quarter picker, decimal-string KR check-in for `canCheckin` items, optional task-framed `Ly` draft check-in with 100% AI-off deterministic fallback), and `hr.appraisal.{list,selfSubmit}` (`scope: 'self'`, 4-band self-assessment when `canSelfSubmit === true`).
   - Registers all 10 `['hr', ...]` query prefixes in `clearChildHrQueries` (clearing linked-only keys on `not-linked` revocation as well) and delivers unit tests (`apps/mobile/test/hr-self-growth.test.ts`) plus the Wave 3 cross-slice verification suite (`apps/mobile/test/hr-wave3-cross-slice.test.ts`) covering role gating, biometric + `purgePayrollCloseQueries` cache purge, sealed-input memory wipe, AI-off deterministic fallbacks, `autoRejected: false`, i18n parity, and hygiene across all Stage 36 files.

### Stage 36 build issues

Each step is one issue, one worktree, and one PR targeting `dev`:

| Step | Issue | Scope | Depends on |
| --- | --- | --- | --- |
| `S36-1` | [#9663](https://github.com/DOS/Ludy/issues/9663) | `'hr-ops'` 3-pill shell (`owner`/`admin`, linked or unlinked), Action Feed (`hr.today.actionFeed`), Executive HR Pulse (`hr.executive.dashboard`), and zero-PII `Ly` executive digest (`hr.executive.digest` with 100% AI-off fallback) | none |
| `S36-2` | [#9664](https://github.com/DOS/Ludy/issues/9664) | Biometric-gated Payroll Close Hub (`createPayrollCloseGate`, `purgePayrollCloseQueries` canceling/removing `['hr','payroll-close']` & `['hr','payroll-vietqr']`), `Ly` pre-disbursement audit (`tainted: true`), and MFA step-up Micro-SME VietQR payout (`hr.payroll.vietqrList`, `maskedAccount` default, local zero-dep ISO/IEC 18004 QR encoder, non-custodial notice) | `S36-1` (#9663) |
| `S36-3` | [#9665](https://github.com/DOS/Ludy/issues/9665) | Mobile Recruiting Pipeline & Post-Interview Scorecards (`followUpQueue`, `openings.list`, `candidates.{list,get,moveStage}`, `scorecards.{list,create,update}`) plus `Ly` `brief` & `scorecards.summary` (`includeNotes: false` default, `autoRejected: false`, `humanDecisionRequired: true`) | `S36-1` (#9663) |
| `S36-4` | [#9666](https://github.com/DOS/Ludy/issues/9666) | `'self-growth'` 3-pill tab (`STAFF_ROLES`, unlinked defaults to `'growth'`) covering Profile/Bank changes (sealed memory wipe), Letters, Dependents (sealed memory wipe), Annual PIT 08-UQ, Certificates, Employee Documents, Kudos, Anonymous Pulse eNPS, OKR Check-ins (`Ly` draft + AI-off fallback), Appraisal Self-Submit, and Wave 3 cross-slice verification suite | `S36-1` (#9663), `S36-2` (#9664), `S36-3` (#9665) for cross-slice suite |
