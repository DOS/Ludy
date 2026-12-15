# Cross-App Deep Linking: Master Specification (Wave 1 Cash-Flow Loops First)

> **Status: Draft for PO acceptance.** Scope and Wave 1 priority approved by the owner (JOY) on 2026-12-15. Issue: [#9093](https://github.com/DOS/Ludy/issues/9093). Line: `line:platform`, `priority:P1`. Vietnamese owner summary: [cross-app-deep-linking.vi.md](cross-app-deep-linking.vi.md).
>
> Related: [ADR-0050 (quote acceptance, sales order and Accounting handoff)](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md), [ADR-0043 (Ads write)](../adr/0043-ads-write-running-ads.md), [ADR-0029 (agents and org chart)](../adr/0029-agents-positions-and-org-chart.md), [ADR-0049 (member-scoped Vy)](../adr/0049-member-scoped-vy.md), [Ads plan](ads.md), [CRM quotes plan](crm-quotes.md), [eSign plan](esign.md), [Analytics V1](analytics-v1.md), [DESIGN.md](../../DESIGN.md) section 1.1, [scope.md](../product/scope.md).

## 1. Why, and the product gate

A one-person company or SME in Vietnam closes the same two money loops every month: it pays for ads and must book that cost, and it sells (quote, signature, deposit, invoice, payment) and must know what was paid. Today Ludy holds every fact of both loops, but in separate apps: the owner re-types an ad invoice into Kế toán and looks up a customer's payment in Tài chính while talking to them in CRM.

- **Fit:** monthly for every customer that runs ads or sells on quotes. No enterprise feature.
- **Smallest slice:** each Wave 1 slice works for one person with the defaults (one legal entity, the default chart of accounts) and no setup beyond what the source app already has.
- **AI part:** Ly (the Kế toán coworker) and Dy (the CRM coworker) only prepare drafts and explanations, through the AI budget meter. Every posting is a `kernel.proposal.request` that a person approves (R3, four-eyes as today). Every flow below works fully with AI off: the drafts are built by deterministic code, and AI only adds an explanation line.
- **No new spend, no new outbound message,** and no change to who may approve.

## 2. Module boundary rules (apply to every slice)

1. **One write path.** Every state change is a command through `Runtime.execute()`. A module never writes another module's tables.
2. **Cross-module reads** go through a caller-scoped query (`ctx.query('<module>.<query>', ...)` inside the caller's own transaction, or the browser carrying a query result to the other module's command, as ADR-0050 does for `crm.sales_order.handoff` to `finance.einvoice.draft_from_order`). No module issues SQL against another module's schema.
3. **Money moves into the books only through a proposal** (`kernel.proposal.request` with a command in `PROPOSAL_COMMANDS`, `packages/kernel/src/commands.ts`), approved by `kernel.proposal.approve`.
4. **Tenancy:** every new table has `org_id`, `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls`, and, when it carries a legal entity, the restrictive `le_scope` policy and the `b_legal_entity` trigger, as `ludy_ads.ad_invoice` does.
5. **Money:** NUMERIC in SQL, decimal strings in contracts, arithmetic with `decimal.js` (`@ludy/l10n-vn` `money`). VND amounts round half up to whole dong.
6. **AI output is data.** A model never picks an account, an amount, a party or a date that the deterministic code did not compute or the person did not enter.

## 3. Cross-app map (what is live on `dev`)

| Link | How it works today | Code |
| --- | --- | --- |
| HR payroll and contractors to Finance | Pay run and contractor payouts become a `finance.journal_voucher.record` / `finance.payroll_posting.record` proposal | `modules/hr/src/contractor-posting.ts`, `finance.payroll_posting.record` |
| HR business-trip expenses to Finance | Proposal through `kernel.proposal.request` | `modules/hr/src/business-trip-expenses.ts` |
| CRM quote to sales order to e-invoice draft | Person accepts the quote (`crm.quote.accept`), then "Lập hóa đơn" carries `crm.sales_order.handoff` to `finance.einvoice.draft_from_order` | `modules/crm/src/sales-orders.ts`, `modules/finance/src/order-handoff.ts`, ADR-0050 |
| eSign deposit to Finance bank matching | Completed envelope with a frozen VietQR deposit is a prefill hint for a money-in bank line | `sign.deposit.match_candidates`, `finance.bank.sign_deposit_match(es)` |
| eSign project acceptance to Projects | `sign.envelope.completed` with `sourceKind = project_acceptance` dispatches a Projects automation job | `apps/kernel/src/worker.ts`, `sign.acceptance.completed_recent` |
| eSign sources | `standalone`, `crm_quote`, `crm_order`, `hr_contract`, `project_acceptance` (plus meeting minutes) | `ludy_sign.envelope.source_kind`, `sign.envelope.by_source` |
| Meetings to Notes, Tasks, Projects, CRM, eSign | Minutes publish events and apply commands | `modules/meetings` |
| CRM, CS Inbox and Meta Ads | Ads attribution and ROAS reads | `modules/ads/src/attribution.ts` |
| Ads platform invoices | Synced per ad account into `ludy_ads.ad_invoice`, listed by `ads.invoices.list` | `modules/ads/src/invoices.ts` |

### The five gaps

1. **Ads to Finance** (Wave 1A): a synced ad invoice is never booked; the owner re-types it.
2. **CRM and eSign to Finance, and back** (Wave 1B): a signed `crm_quote` envelope does not lead to acceptance, order and invoice; CRM and CS Inbox cannot see whether the customer has paid.
3. **Post-sign eSign to Projects and milestone invoicing** (Wave 2A).
4. **360-degree customer card in CS Inbox and cross-app Email Marketing triggers** (Wave 2B).
5. **Cross-app P&L, ROAS, CAC, LTV** (Wave 2C, owned by Analytics V1, [#8804](https://github.com/DOS/Ludy/issues/8804) / [#9060](https://github.com/DOS/Ludy/issues/9060)).

## 4. Wave 1A: Ads invoice to a Finance posting proposal

### 4.1 User story

In Tài chính > Mua hàng (and on the Ads account's invoice strip), the owner sees "Hóa đơn quảng cáo chưa hạch toán (3)". One click on an invoice opens a prepared journal voucher: Dr the ad account's expense account, Cr 331 for the platform as supplier, dated on the invoice's issue date, with the PDF linked. The owner checks it and sends it for approval; an approver posts it. The same invoice cannot be booked twice.

### 4.2 Contracts

**Ads (read, new):** `ads.invoice.posting_source` (R0 query, access `owner`, `admin`, `member`; viewer refused).

```ts
input: z.strictObject({ adInvoiceId: zId })
output: {
  adInvoiceId: string; adAccountId: string; provider: string;         // ad_account.provider, e.g. 'meta_ads'
  accountName: string; legalEntityId: string;
  externalInvoiceId: string; month: string; issueDate: string | null;
  amount: string;           // decimal string, positive
  currency: string;         // ISO 4217
  invoiceType: 'invoice' | 'credit_memo';
  expenseAccountCode: string | null; // ad_account.expense_account_code
  fileId: string | null;
}
```

It reads `ludy_ads.ad_invoice` joined to `ludy_ads.ad_account` in the caller's transaction, so org RLS and `le_scope` apply; an invoice outside the caller's entities is `ADS_INVOICE_NOT_FOUND` (404), the same answer as a missing one.

**Finance (prepare, extended):** a new input variant of `finance.journal_voucher.prepare`, following `zFctProposalRequest` and `zCitProposalRequest`:

```ts
export const zAdInvoicePostingRequest = z.strictObject({
  adInvoice: z.strictObject({
    adInvoiceId: zId,
    supplierPartyId: zId,                 // the platform as a 331 party, picked by the person
    expenseAccount: zAccountCode.optional(), // defaults to the ad account's expenseAccountCode, else the regime's selling expense account (6421 under Circular 133, 6418 under Circulars 200 and 99)
    rate: zExchangeRate.optional(),       // VND per unit; required when currency is not VND
  }),
});
```

Requested through the existing path: `kernel.proposal.request { command: 'finance.journal_voucher.record', input: { adInvoice: {...} } }`. The preparer:

1. Reads `ads.invoice.posting_source` via `ctx.query` (never SQL on `ludy_ads`).
2. Converts: `vnd = money(amount).times(rate ?? 1).toDecimalPlaces(0, ROUND_HALF_UP)`. A non-VND invoice without `rate` is `AD_INVOICE_RATE_REQUIRED` (422). The rate is entered or confirmed by the person (prefilled from the FX rates hub (`finance-fx-rates`) for that date when one exists); a model never sets it.
3. Builds two lines: `invoice` gives Dr `expenseAccount` / Cr `331` (party `supplierPartyId`); `credit_memo` gives the reverse. The memo names the provider, account and external invoice id; the voucher date is `issueDate`, else the last day of `month`.
4. Refuses a duplicate: `AD_INVOICE_ALREADY_PROPOSED` (409) when a proposal for this `adInvoiceId` is `pending`, `approved` or `executed` (read from `ludy_kernel.proposal` by `command` and `request_input -> 'adInvoice' ->> 'adInvoiceId'`, as `categorization.ts` already reads proposals).
5. Writes nothing (preparers never write).

**Finance (record, on approval):** `finance.journal_voucher.record` posts as today and, for this variant, inserts one row into a new link table in the same transaction:

```sql
-- supabase/migrations/<ts>_ludy_finance_ad_invoice_posting.sql
CREATE TABLE IF NOT EXISTS ludy_finance.ad_invoice_posting (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL,
  ad_invoice_id uuid NOT NULL,          -- id only, no cross-schema FK
  journal_voucher_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, ad_invoice_id)
);
-- apply_tenant_rls, le_scope, b_legal_entity, org purge, manifest class, as ludy_ads.ad_invoice.
```

The unique key makes a second posting impossible even if two proposals raced past the prepare check; the second approval fails with `AD_INVOICE_ALREADY_POSTED` and posts nothing. A reversal (`finance.journal.reverse`) of the voucher deletes the link row in the same transaction, freeing the invoice.

**Finance (read, new):** `finance.ad_invoice.posting_status` (R0, `STAFF`) `{ adInvoiceIds: zId[] (max 200) }` returns `{ adInvoiceId, state: 'none' | 'proposed' | 'posted', voucherCode?, proposalId? }[]`, for the "chưa hạch toán" count and the badge on the Ads strip (the browser composes `ads.invoices.list` with it).

### 4.3 AI part (Ly)

With AI on, Ly adds one explanation line under the prepared voucher ("Chi phí quảng cáo Meta tháng 11, ghi vào 6421 theo cấu hình tài khoản quảng cáo") and may flag a mismatch it can read deterministically (amount differs from the month's synced spend by more than 5%). The flag is computed by code; the model only words it, metered under `finance`. AI off: the same voucher, no explanation line.

### 4.4 Acceptance

- One click from an unbooked invoice opens a balanced voucher with the right account, party, date and VND amount; approving posts it once; a second request or a second approval is refused with the typed errors above.
- A member limited to entity A never sees or proposes an invoice of entity B (404).
- A USD invoice cannot be proposed without a person-confirmed rate.
- Credit memos post the reverse side.
- Unit tests for the builder (rounding, credit memo, regime account defaults); a DB test for the unique key and the reversal freeing the invoice; an invariant-style test that the preparer issues no SQL on `ludy_ads`.

## 5. Wave 1B: CRM quote, eSign and Finance (and payment status back)

ADR-0050 stays as decided: CRM records acceptance and owns the order; Kế toán makes the e-invoice draft on a person's click; no agent accepts a quote; neither module writes the other's tables. Wave 1B only closes the gaps around it.

### 5.1 Signed quote to acceptance (CRM)

- **Read:** the Quote screen and the Deal's quotes tab call `sign.envelope.by_source { sourceKind: 'crm_quote', sourceIds }` (already live) and show "Khách đã ký báo giá" with the envelope's certificate code when an envelope is `completed`.
- **Write:** the person clicks "Ghi nhận khách chấp nhận", which runs the existing `crm.quote.accept { quoteId, expectedVersion, acceptedOn, acceptedVia }`. Contract change: add `esign` to `QUOTE_ACCEPTED_VIA` (`packages/kernel-contract/src/crm-sales-orders.ts`) and a nullable `accepted_envelope_id` on the quote (CRM's own migration) so the order shows which signature it rests on. `acceptedOn` defaults to the envelope's completion date (Vietnam calendar).
- **Not done:** no automatic acceptance on `sign.envelope.completed`. A signature is strong evidence but ADR-0050 keeps acceptance a person's act; Dy may only show the banner (deterministic, no model).

### 5.2 Order to invoice draft (existing, made reachable)

After acceptance the existing "Lập hóa đơn" runs `crm.sales_order.handoff` then `finance.einvoice.draft_from_order` (both live). Wave 1B adds the button to the signed-quote banner so the path is one screen: signed, accept, invoice draft. Issuing stays Kế toán's (ADR-0044 approval).

### 5.3 Deposit receipt (existing match, one new proposal)

`finance.bank.sign_deposit_match` already prefills a money-in bank line from an envelope's frozen VietQR deposit. Wave 1B adds the customer: the prefill carries the order's buyer party (read through `crm.sales_order.get` in the browser) so the Báo Có posts Dr 112 / Cr 131 for that party as an advance, through the existing bank voucher proposal. Amount is the frozen `envelope_deposit.amount` (NUMERIC), never recomputed.

### 5.4 Payment status back to CRM and CS Inbox (Finance read, new)

`finance.sales_order.settlement` (R0 query, `STAFF`, user actor only, whole-books scope required as `finance.party.invoice_summary` requires; partial scope gets `SIGNAL_PARTIAL_VIEW_CODE` and the UI hides the chip):

```ts
input: z.strictObject({ orderIds: z.array(zId).min(1).max(100) })
output: { items: Array<{
  orderId: string;
  invoiced: 'none' | 'draft' | 'issued' | 'partly';  // from einvoice_draft source lines (source_kind 'crm.sales_order')
  issuedTotal: string;      // decimal string, VND
  openAmount: string;       // receivable still open on those invoices
  state: 'not_invoiced' | 'unpaid' | 'partly_paid' | 'paid' | 'overdue';
  dueDate: string | null;
}> }
```

`openAmount` and `state` use the same rule as `finance.aging` (the customer's 131 balance laid over its sales invoices, oldest paid first, due at invoice date plus the customer's terms), so CRM never shows a figure the aging card contradicts. The answer is labelled an estimate in the UI when the customer's balance has undated amounts. No state table is added: everything is derived at read time. Bounded: at most 100 orders, one query on the invoices of those orders' parties.

CRM Deals (deal card and Orders tab) and the CS Inbox contact panel show a chip ("Đã thu", "Còn nợ 12.000.000 đ", "Quá hạn 5 ngày"); the browser passes the order ids from `crm.deal.sales_orders` to this query. The CRM module imports nothing from Finance.

### 5.5 AI part (Dy, Ly)

Dy may draft a polite payment reminder from the chip's facts in CS Inbox, reusing `finance.payment_reminder.draft` (sending stays a person's click). Ly adds nothing new in 1B. AI off: chips, banners and buttons all work.

### 5.6 Acceptance

- A signed `crm_quote` envelope shows the banner; one click accepts with `acceptedVia = 'esign'`, makes the order, and offers the invoice draft; a viewer sees the banner without the button.
- A deposit match proposes Dr 112 / Cr 131 for the buyer party with the frozen amount.
- The settlement chip agrees with `finance.aging` for the same customer and day (DB test on a fixture with two invoices and one partial payment).
- A member without whole-books scope sees no chip, and no amount leaks in the error.

## 6. Wave 2 (scoped, not built in Wave 1)

- **2A. Signed eSign to Projects and milestone invoicing** (eSign PO + Projects PO): on a completed `crm_quote`, offer "Tạo dự án từ mẫu" (Projects command, person click); on a completed `project_acceptance`, offer a Finance milestone invoice draft through the ADR-0050 handoff shape with `source_kind = 'projects.milestone'`.
- **2B. 360-degree customer card and Email Marketing triggers** (CRM PO + Marketing PO): a read-only party summary in CS Inbox composed in the browser from `finance.customer.brief_summary`, `sign.envelope.by_source`, the Projects list and recent campaigns; enrolment in an email sequence on Deal won, eSign completed or Project completed, through the email module's own command, with suppression and opt-in checks unchanged.
- **2C. Cross-app P&L, ROAS, CAC, LTV:** Analytics V1 ([#9060](https://github.com/DOS/Ludy/issues/9060)) reads the 1A link table (ad cost booked) and the 1B settlement query (revenue collected).

## 7. Ordered implementation slices

| # | Slice | Line PO | Depends on | Migration | Protected or shared core |
| --- | --- | --- | --- | --- | --- |
| 1A-1 | `ads.invoice.posting_source` query + contract | Marketing | none | no | no |
| 1A-2 | `zAdInvoicePostingRequest` preparer variant, `ludy_finance.ad_invoice_posting` link table, reversal frees link, `finance.ad_invoice.posting_status` | Accounting | 1A-1 | yes (finance) | migration path is protected |
| 1A-3 | UI: "Hóa đơn quảng cáo chưa hạch toán" list in Mua hàng, badge on the Ads invoice strip, Ly explanation line | Accounting | 1A-2 | no | no |
| 1B-1 | `QUOTE_ACCEPTED_VIA` + `esign`, `accepted_envelope_id`, signed-quote banner and accept button | CRM | none | yes (crm) | migration path is protected |
| 1B-2 | Deposit match prefill carries the buyer party (Dr 112 / Cr 131) | Accounting | 1B-1 | no | no |
| 1B-3 | `finance.sales_order.settlement` query (aging rule) | Accounting | none | no | no |
| 1B-4 | Settlement chips in CRM Deals and CS Inbox; Dy reminder draft reuse | CRM | 1B-3 | no | no |

1A and 1B are independent and may run in parallel. Each slice is one issue, one worktree, one PR into `dev` (`Refs #9093` and its own issue). A migration slice gets the line PO's security review as a protected path.

## 8. Risks and open points

- **Foreign-currency ad invoices:** Wave 1A never fetches a rate by itself; the person confirms it. Automatic rates can come later from the FX module.
- **Foreign contractor tax (FCT):** platforms registered with the tax authority charge Vietnamese VAT themselves; an unregistered one needs the FCT flow (`finance.fct`). Wave 1A posts the expense only; the FCT proposal stays a separate person-started step, and Ly may point to it.
- **Settlement is an estimate** where the customer has undated balances or advances; the chip says so rather than guessing.
- **ADR-0050 open point A7** (cancelling an order that has a draft) is unchanged.
