# Cash-register (MTT) and non-coded e-invoices: design plan

> Plan for [#2510](https://github.com/DOS/Ludy/issues/2510), 2026-12-04. Extends [einvoice-issue.md](einvoice-issue.md) ([#2497](https://github.com/DOS/Ludy/issues/2497)) and [ADR-0044](../adr/0044-einvoice-provider-adapters.md) to cover cash-register e-invoices ("hóa đơn điện tử khởi tạo từ máy tính tiền", symbol type `M`) and eligible non-coded e-invoices ("hóa đơn điện tử không có mã của cơ quan thuế", symbol prefix `K`). Design only: no code, migration, or provider change is included here.

## 1. OPC/SME Fit and Smallest Slice

Evaluated against [docs/product/scope.md](../product/scope.md) and [AGENTS.md](../../AGENTS.md):

1. **Fit:** Serves tasks that a one-person company (OPC), household business, or Vietnamese SME does weekly or daily.
   - **Cash-register (`M`, MTT):** Household businesses above 1 billion VND/year and direct-to-consumer SMEs (retail shops, cafes, restaurants, services) under Decree 254/2026/NĐ-CP Art. 6(1)(c)-(d), 15, and 17 must issue cash-register e-invoices per sale and transmit data to the tax authority by end of day. Ludy provides a fast browser and phone workflow through the org's own connected e-invoice provider, with **zero enterprise POS hardware clutter** (no dedicated till hardware, cash drawer, receipt-printer daemon, multi-branch POS terminal fleet, or offline cash-register sync engine).
   - **Non-coded (`K`):** Eligible businesses on the non-coded regime can issue and record `K` series invoices through their existing connected provider rather than switching back to the provider's portal for every invoice.
   - **Deferred to Icebox:** High-volume retail hardware tills, thermal printer drivers, offline POS queues, multi-store register assignment, and direct SOAP/MPLS tax-authority transmission (Decree 254 Art. 16(3)(b): >= 1,000,000 invoices/month).
2. **Smallest useful slice:** Works for one person with defaults and no extra setup once a provider connection and series are synced:
   - One-tap retail quick draft in "Hóa đơn bán ra" that defaults to `buyer.kind = 'consumer'` ("Bán cho người tiêu dùng"), the legal entity's default cash-register (`M`) series (when synced), and today's date, usable comfortably on a phone screen (minimum 44 px tap targets).
   - Non-coded (`K`) drafts follow the exact same draft, approval, and XML intake pipeline without requiring a `<MCCQT>` tax authority code.
3. **Named AI coworker (`Ly` in Finance):**
   - `Ly` (`COWORKER_BY_MODULE.finance === 'finance'` in `packages/kernel-contract/src/coworkers.ts`; never called an assistant) helps prepare fast retail/SME drafts by proposing line descriptions, units, quantities, unit prices, VAT rates (checking reduced 8% validity on the invoice/sale date via `salesVatRatesOn`), and matching customer records from pasted chat lines, CRM deals/bookings, or uploaded order/receipt photos.
   - Every model call runs outside database transactions through the AI budget meter (`metered(...)` under `withAiScope` with `AI_FEATURES` key `finance.einvoice_draft` in `packages/agent`).
   - All AI output is tainted: deterministic checks (`checkDraft`, `parseTaxCode`, figure-in-source verification) govern every number and field; only a human owner or admin can approve `finance.einvoice.issue` (R3, fresh 2FA).
   - Core issuing, quick retail drafting, copying previous invoices, and XML intake work 100% with AI off or out of budget.

## 2. Legal Rules and Real Codebase Gaps

Legal basis from the primary-text readings in [einvoice-issue.md](einvoice-issue.md) sections 3 and 3d (Decree 254/2026/NĐ-CP, Circular 91/2026/TT-BTC, Circular 94/2026/TT-BTC):

### 2.1 Series classification (Circular 91 Appendix I)

Circular 91 Appendix I defines the 6-character symbol (`KHHDon`) after the 1-digit template number (`KHMSHDon`): `[CK][0-9]{2}[TM...][A-Z0-9]{2}`, where character 1 is `C` (coded by the tax authority) or `K` (non-coded), characters 2-3 are the 2-digit year, character 4 is the invoice type letter (`T` for ordinary electronic invoices, `M` for cash-register e-invoices, plus specialized letters), and characters 5-6 are chosen by the seller.

**What already works in the codebase:**
- `supabase/migrations/20261122110000_crove_finance_einvoice_drafts.sql`: `einvoice_series.template_no` (`^[0-9]$`) and `symbol` (`^[CK][0-9]{2}[A-Z][A-Z0-9]{2}$`) already allow `C`, `K`, and any type letter `[A-Z]` including `M` and `T`.
- `packages/kernel-contract/src/einvoice.ts`: `zEInvoiceTemplate` matches the exact same regexes.
- `apps/app/src/lib/einvoice-connections.ts`: `decodeSymbol(symbol)` parses `coded: match[1] === 'C'`, `year`, and `typeLetter`.

**Observed gaps:**
1. **No canonical 3-way classification helper:** Nothing in `@ludy/l10n-vn`, `@ludy/kernel-contract`, or `@ludy/einvoice` classifies a series into `'standard_coded' | 'non_coded' | 'cash_register'`. Because `@ludy/l10n-vn`, `@ludy/kernel-contract`, and `@ludy/einvoice` intentionally have no package dependencies on each other, the canonical pure helper belongs in `@ludy/l10n-vn` (used directly by `checkInvoice` and `modules/finance`), with small parity helpers/constants in `@ludy/einvoice` and `@ludy/kernel-contract` pinned by unit tests.
2. **UI visibility (`apps/app/src/routes/einvoice-connections.tsx` and `apps/app/src/routes/sales-invoices.tsx`):** `SeriesRow` only renders `symbolCoded` vs `symbolUncoded` and `symbolType` letter without calling out cash-register (`M`) or its replacement-only / end-of-day rules. `DraftForm` only prints `{s.templateNo}/{s.symbol} {s.description}` in the series select.
3. **Offline sandbox (`packages/einvoice/src/index.ts`):** `SANDBOX_TEMPLATES` only defines `1/C26TSB` and `2/C26TSM` (note: character 4 is `T`, character 6 is `M` - not a cash-register series). There is no non-coded (`K`) template and no cash-register (`M` at character 4) template. `sandboxXml()` unconditionally emits `<MCCQT>${taxAuthorityCode}</MCCQT>`, and `work()` unconditionally synthesizes a `SB...` tax authority code.
4. **MISA adapter filter (`packages/einvoice/src/misa.ts`):** `SYMBOL` (`/^[CK]\d{2}[TM][A-Z]{2}$/`) and `SERIES` (`/^[1-9][CK]\d{2}[TM][A-Z]{2}$/`) match `K` and `M`, **but** `listTemplates` (lines 577-585) hardcodes `invoiceWithCode: 'true'` and explicitly skips any series where `series[1] !== 'C' || series[4] !== 'T'`, filtering out every non-coded (`K`) and cash-register (`M`) series.

### 2.2 Non-coded (`K`) e-invoice flow

Under Decree 254 Art. 6 and 13, non-coded e-invoices are signed by the seller and issued without waiting for an online tax authority code (`<MCCQT>` is absent). Under Circular 94/2026/TT-BTC, taxpayers classified as high-risk must use coded (`C`) invoices.

**What already works in the codebase:**
- `supabase/migrations/20261123050000_crove_finance_einvoice_issue.sql`: `einvoice_draft.authority_code` is nullable, and `einvoice_draft_issued_check` only requires `issued_number IS NOT NULL AND issued_at IS NOT NULL`.
- `modules/finance/src/einvoice-job.ts`: `zIssued` (`taxAuthorityCode: z.string().min(1).max(100).nullable()`) accepts `null`.
- `apps/extract/src/einvoice-xml.ts` and `apps/extract/src/einvoice-signature.ts`: missing `<MCCQT>` parses as `taxAuthorityCode: null`, and `verify()` only requires `<MCCQT>` and `HDon/DSCKS/CQT` when `series.charAt(0) === 'C'` and `!cashRegister` (lines 360-363). A seller-signed `K` XML without `<MCCQT>` verifies as `status: 'verified'`.
- `modules/finance/src/record.ts` (line 634), `packages/kernel-contract/src/schemas.ts` (line 318), and `supabase/migrations/20261013120100_crove_finance_purchases.sql` (line 80): `purchase_document.tax_authority_code` and `zPurchaseProposal` already accept `null`.

**Observed gaps:**
1. **`checkInvoice` warning (`packages/l10n-vn/src/invoice.ts` lines 403-408):** For every `einvoice_xml` invoice where `invoice.taxAuthorityCode` is `null`, `checkInvoice` unconditionally emits `{ id: 'tax_authority_code', status: 'warn', code: 'tax_authority_code.missing', message: 'Không có mã của cơ quan thuế' }` even when the series starts with `K` (legitimately non-coded) or is `M` (cash-register code generated by seller/POS format).
2. **Circular 94/2026 high-risk taxpayer disclaimer:** Neither `einvoice-connections.tsx` nor `sales-invoices.tsx` informs the user when syncing or selecting a `K` series that high-risk taxpayers under Circular 94/2026/TT-BTC are barred from non-coded invoices.
3. **MISA adapter (`packages/einvoice/src/misa.ts`):** `xmlOf` (line 440), `statusByKey` (line 475), and `files` (line 600) hardcode `invoiceWithCode: 'true'` and `invoiceCalcu: 'false'`. While `statusOf` and `publish` compute `const coded = symbol.startsWith('C')` and return `taxAuthorityCode: null` when `!coded`, the MISA API query parameters for `K` invoices are still hardcoded to coded-only.

### 2.3 Cash-register (`M`, MTT) e-invoice flow

Under Decree 254 Art. 6(1)(c)-(d), 15, 17 and Circular 91 Art. 10(1)(c):
- **Consumer default:** A buyer who gives no details uses "Bán cho người tiêu dùng" (`buyer.kind === 'consumer'`), already handled in `toDraftInput` (`modules/finance/src/einvoice-drafts.ts`), `checkDraft` (`modules/finance/src/domain/einvoice-draft.ts`), `buyerNameOnInvoice` (`packages/l10n-vn/src/buyer-label.ts`), and `requestFor` (`modules/finance/src/einvoice-job.ts`). However, `blankForm` in `apps/app/src/routes/sales-invoices.tsx` defaults to `buyer.kind = 'business'`.
- **Replacement-only on error (Circular 91 Art. 10(1)(c)):** Cash-register invoices (`M` at character 4 of `KHHDon`) **must be corrected by replacement ("thay thế"), never by adjustment ("điều chỉnh")** (with returns as the statutory nuance to confirm with `#61` below).
  - **Gap:** `einvoiceStartCorrection` in `modules/finance/src/einvoice-correction.ts` does not read or check the original invoice's series symbol and allows creating an `adjustment` draft for an `M` invoice.
  - **Gap:** `zEInvoiceDraftSummary` (`packages/kernel-contract/src/einvoice.ts`) does not carry `seriesSymbol` or `seriesKind`, so `CorrectionAction` in `apps/app/src/routes/sales-invoices.tsx` (line 676) offers both `adjustment` and `replacement` buttons unconditionally when `correctedBy` is null.
- **Immediate numbering vs end-of-day tax-authority transmission:** Cash-register invoices are numbered/coded immediately by the POS/provider software at the moment of sale (without requiring an online per-invoice `CQT` signature or seller XML-DSig in all cases) and transmitted to the tax authority in batches by the end of the day ("chuyển dữ liệu cuối ngày").
  - **Gap in `apps/extract/src/einvoice-signature.ts` and `packages/kernel/src/commands.ts`:** An unsigned `M` XML returns `unverified('cash_register')` (intentionally, per the threat model in `einvoice-signature.ts` lines 34-36), which sets `needsConfirmation: true` (`acceptUnverifiedSignature`) on `kernel.proposal.approve`. When Ludy itself receives a cash-register XML from the org's own `runEInvoiceIssue` job, `extractAndPropose` (`modules/finance/src/extract.ts`) currently leaves it for ordinary approval (per ADR-0044 Addendum).
  - **Gap in `einvoice_draft` & UI:** There is no status/field tracking whether a cash-register invoice issued by the provider at POS time has completed its end-of-day transmission to the tax authority (when the provider API exposes that status).
- **MISA meInvoice adapter (`packages/einvoice/src/misa.ts`) - unverified API details:**
  - Today, `statusOf` (line 464) and `publish` (line 517) compute `const coded = symbol.startsWith('C')`. For a cash-register series starting with `C` (e.g., `1C26MAA`, where character 4 of the 6-char symbol is `'M'`), `coded` evaluates to `true`, which would make `statusOf` wait for `sendTaxStatus` / `CQT` code semantics designed for standard coded invoices, and `listTemplates` / `statusByKey` / `xmlOf` / `files` hardcode `invoiceWithCode: 'true'` and `invoiceCalcu: 'false'`.
  - **Explicit unverified items (must be checked against MISA's official API docs and owner sandbox `#2507` before Slice 2):**
    1. Exact query flags for `/invoice/templates`, `/invoice/status`, and `/invoice/Download` (`invoiceWithCode`, `invoiceCalcu`, `ticket`) when listing or reading `K` (non-coded) and `M` (cash-register / POS) series.
    2. Exact `InvoiceData` / `/invoice/publishing` payload flags for cash-register invoices (such as whether MISA expects `IsInvoicePos`, `InvoiceCode`, a distinct `SignType` or template flag, or specific `InvSeries` / `RefID` handling).
    3. Whether MISA's `publishStatus` / `sendTaxStatus` reports immediate POS issue separately from end-of-day tax-authority transmission, and whether `C26M..` vs `K26M..` symbols are both returned by MISA.

## 3. Concrete Incremental Build Slices

All slices target `dev` in small, independently reviewable PRs. None weakens tenancy, RLS, approval rules (`finance.einvoice.issue` stays R3 for owners/admins with fresh 2FA), or `MISA_GATES`.

### Slice 1: Series classification, offline sandbox (`K` + `M`), non-coded intake check, and replacement-only guard

- **Scope:**
  - Add canonical pure `classifyEInvoiceSeries(symbolOrSeries)` (`'standard_coded' | 'non_coded' | 'cash_register'`) in `@ludy/l10n-vn` (where `checkInvoice` uses it directly), and keep small local helper/const parity in `@ludy/einvoice` and `@ludy/kernel-contract` pinned by unit tests (respecting the zero-cross-dependency boundary between those three packages). The helper accepts both 6-char symbols (`C26TSB`, `K26TSB`, `C26MSB`) and 7-char full series strings (`1C26TSB`, `1K26TSB`, `1C26MSB`) by stripping any leading `[0-9]` template digit before inspecting character index `0` (`C`/`K`) and index `3` (`M`/other).
  - Update `packages/einvoice/src/index.ts` offline `sandbox` provider:
    - Add non-coded template `1/K26TSB` and cash-register template `1/C26MSB` (plus `1/K26MSB` only if Circular 91 Appendix I / `#61` confirms `K..M..` is valid).
    - Update `sandboxXml()` and `work()` so `non_coded` (`K`) returns `taxAuthorityCode: null` and omits `<MCCQT>` in XML, and `cash_register` (`M`) follows cash-register XML shape (without `CQT` code requirement).
  - Update `packages/l10n-vn/src/invoice.ts` (`checkInvoice`) so `einvoice_xml` with `series` classified as `non_coded` (`K`) and `taxAuthorityCode === null` does not emit a misleading `tax_authority_code.missing` warning (or emits an explicit `non_coded` pass/info check registered in `packages/kernel-contract/src/schemas.ts`).
  - Update `modules/finance/src/einvoice-correction.ts` (`einvoiceStartCorrection`): read the original invoice's `einvoice_series.symbol`, classify it, and refuse `input.kind === 'adjustment'` with a clear domain error (`EINVOICE_CASH_REGISTER_REPLACE_ONLY`, 422) when the original is `cash_register` (`M`) per Circular 91 Art. 10(1)(c).
  - Extend `zEInvoiceDraftSummary` and `zEInvoiceDraft` (`packages/kernel-contract/src/einvoice.ts` and `modules/finance/src/einvoice-drafts.ts`) with `seriesSymbol` / `seriesKind` (or `series` summary) so the UI knows when an issued invoice is `cash_register`.
  - Unit and DB tests covering sandbox `K` and `M` issuance, XML intake with null `taxAuthorityCode`, and refusal of `adjustment` on `M` originals.
- **Files touched:**
  - `packages/einvoice/src/port.ts`, `packages/einvoice/src/index.ts`, `packages/einvoice/test/sandbox.test.ts`
  - `packages/kernel-contract/src/einvoice.ts`, `packages/kernel-contract/src/schemas.ts`
  - `packages/l10n-vn/src/invoice.ts`, `packages/l10n-vn/test/`
  - `modules/finance/src/einvoice-drafts.ts`, `modules/finance/src/einvoice-correction.ts`, `modules/finance/test/`
- **Protected / shared-core status:** Not shared core, and no protected paths unless `package.json` or migrations are touched (none needed in Slice 1). Standard PR review + Accounting PO acceptance.
- **Acceptance criteria:**
  1. Offline sandbox issues a `K26TSB` non-coded invoice with `taxAuthorityCode = null`, no `<MCCQT>` in XML, `einvoice_draft.state = 'issued'`, and XML intake creates a valid sales proposal without false `tax_authority_code.missing` warnings.
  2. Offline sandbox issues a `C26MSB` cash-register invoice and stores its XML/evidence cleanly.
  3. Attempting `finance.einvoice.start_correction` with `kind: 'adjustment'` on a `cash_register` issued invoice is refused with `EINVOICE_CASH_REGISTER_REPLACE_ONLY` (422), while `kind: 'replacement'` succeeds.

### Slice 2: MISA meInvoice adapter updates for `K` and `M` (gated on MISA docs + `#2507`)

- **Precondition:** Verify the unverified MISA API details listed in Section 2.3 against MISA's official API documentation and the owner's MISA sandbox account (`#2507`). Keep `MISA_GATES` intact until `#2506` and `#2507` are completed.
- **Scope:**
  - Update `packages/einvoice/src/misa.ts` `listTemplates` to fetch and return `standard_coded` (`C..T..`), `non_coded` (`K..T..`), and `cash_register` (`[CK]..M..`) series according to MISA's documented query parameters (`invoiceWithCode`, `invoiceCalcu`, etc.), while continuing to skip inactive and petrol series.
  - Update `invoiceData`, `publish`, `statusByKey`, `statusOf`, `xmlOf`, and `files` to pass MISA's documented flags per series classification and map `taxAuthorityCode` and `pending`/`issued` states accurately for `K` and `M`. Extend `EInvoiceProvider.files(secret, ref, hint?: { templateNo?: string; symbol?: string })` with an optional 3rd parameter (populated by `apps/kernel/src/einvoice-issue-job.ts` from `einvoiceJobBegin` / `einvoice_series`), falling back to a MISA `status` lookup when `hint?.symbol` is omitted so `xmlOf` / `/invoice/Download` receives the exact `invoiceWithCode` / `invoiceCalcu` flags without breaking existing `files(secret, ref)` callers.
  - Refuse `adjust()` in `misa.ts` when `original.symbol` is `cash_register` (`M`) before any network call (`invalid_data`), matching Circular 91 Art. 10(1)(c).
  - Add recorded-response unit tests (`packages/einvoice/test/misa.test.ts` and fixtures) built strictly from MISA's official documentation / owner sandbox captures.
- **Files touched:**
  - `packages/einvoice/src/port.ts`, `packages/einvoice/src/misa.ts`, `packages/einvoice/test/misa.test.ts`, `apps/kernel/src/einvoice-issue-job.ts`
- **Protected / shared-core status:** Not shared core, not protected path. Standard Accounting PO review; `MISA_GATES` stays untouched unless `#2506` and `#2507` are explicitly closed.
- **Acceptance criteria:**
  1. `listTemplates` maps MISA `C`, `K`, and `M` series cleanly without dropping non-coded or cash-register series.
  2. Recorded-response tests pass for issuing/polling/downloading `K` and `M` invoices without network calls.
  3. Calling `misa.adjust` on an `M` original rejects locally with `invalid_data`.

### Slice 3: Browser/phone UI, retail cash-register preset, Circular 94 notice, and Ly quick-draft entry

- **Scope:**
  - **Series badges & notices (`apps/app/src/lib/einvoice-connections.ts`, `apps/app/src/routes/einvoice-connections.tsx`, `apps/app/src/routes/sales-invoices.tsx`, i18n messages):**
    - Show explicit Vietnamese badges for every synced series: `Có mã CQT` (`standard_coded`), `Không có mã` (`non_coded`), and `Máy tính tiền` (`cash_register`).
    - Show a concise Circular 94/2026/TT-BTC reminder when a `non_coded` (`K`) series is synced or selected in the draft form (reminding sellers that high-risk taxpayers must use coded invoices).
    - Show a concise Circular 91 Art. 10(1)(c) note on `cash_register` series and in `CorrectionAction` hide the `Điều chỉnh` button when the issued invoice's series is `cash_register`, offering `Thay thế` only.
  - **Fast retail cash-register preset & mobile ergonomics (`apps/app/src/routes/sales-invoices.tsx`):**
    - Add a "Bán lẻ nhanh (MTT)" quick-start button beside "Tạo hóa đơn mới" (shown when the entity has a `cash_register` series, or defaulting to `consumer` buyer + today's date + the entity's default `M` series).
    - Ensure mobile touch targets (buttons, selects, checkboxes, line remove controls) meet the >= 44 px (`min-h-11`) accessibility requirement on phone viewports.
  - **Ly quick-draft entry (`apps/app/src/routes/sales-invoices.tsx`, and `packages/agent` / `apps/kernel` if image/order quick-draft helper is added):**
    - Keep `CoworkerBox` clearly available on the quick-draft screen so `Ly` can parse pasted retail chat orders (e.g., "2 cà phê sữa đá 35k, 1 bánh mì 25k") through the existing metered `finance.einvoice_draft` pipeline (`AI_FEATURES`), with deterministic checks and 100% offline/AI-off fallback.
    - If receipt/order photo input is added in this slice or a follow-up, reuse `apps/extract` / metered `InboxReader` under `finance.einvoice_draft` with strict figure-in-source enforcement.
- **Files touched:**
  - `apps/app/src/lib/einvoice-connections.ts`, `apps/app/src/routes/einvoice-connections.tsx`, `apps/app/src/routes/sales-invoices.tsx`
  - `apps/app/src/i18n/` (Vietnamese/English translation keys) and `apps/app/test/`
- **Protected / shared-core status:** Not protected path, not shared core. Reviewed by Accounting PO and Frontend PO (presentation/UX).
- **Acceptance criteria:**
  1. Series badges accurately distinguish `Có mã CQT`, `Không có mã`, and `Máy tính tiền` in both Settings -> Integrations and Sales Invoices.
  2. Circular 94/2026 notice appears for `K` series; `CorrectionAction` offers only `Thay thế` for issued `M` invoices.
  3. A user on a phone viewport can tap "Bán lẻ nhanh (MTT)", enter a line item (or ask `Ly`), save, and request approval with >= 44 px touch targets and zero AI dependency when AI is off.

### Slice 4: Cash-register end-of-day (EOD) transmission tracking and visibility

- **Scope:**
  - Add EOD tax-authority transmission tracking columns on `ludy_finance.einvoice_draft` (e.g., `eod_transmission_state text NOT NULL DEFAULT 'not_applicable'` with values `'not_applicable' | 'pending_eod' | 'transmitted' | 'failed'` and `eod_transmitted_at timestamptz`, initialized to `'pending_eod'` at `issued` for `cash_register` series and updated by the worker job or status reconciliation when the provider exposes EOD batch status, so non-cash-register drafts and existing historical rows migrate cleanly with zero backfill).
  - Update `einvoice_draft_guard()` in a forward migration (preserving all existing invariants and `ludy_definer_einvoice` boundaries) so only the system worker can transition `eod_transmission_state` on `issued` cash-register invoices.
  - Surface EOD transmission status badges in `SalesInvoicesPage` and Home/attention signals if a cash-register invoice remains `pending_eod` or `failed` past the end of the day (`UTC+7`).
- **Files touched:**
  - `supabase/migrations/<timestamp>_ludy_finance_einvoice_eod.sql` (protected path: migration!)
  - `packages/einvoice/src/port.ts`, `packages/einvoice/src/misa.ts` (if MISA exposes EOD status), `packages/kernel-contract/src/einvoice.ts`
  - `modules/finance/src/einvoice-job.ts`, `modules/finance/src/einvoice-drafts.ts`, `apps/kernel/src/einvoice-issue-job.ts`
  - `apps/app/src/routes/sales-invoices.tsx`, `modules/finance/test/`
- **Protected / shared-core status:** **Protected path** (`supabase/migrations/`). Not shared core (Accounting-line tables and functions only, provided no `ludy_kernel` function or shared guard is altered). Requires an independent fresh-context flagship-tier security review (`TypeName: "research"` on Antigravity) by the Accounting PO before merge, plus `Invariant suite (from base)` and `Migration order` green.
- **Acceptance criteria:**
  1. Issued `cash_register` (`M`) invoices track `pending_eod` -> `transmitted` / `failed` cleanly without relaxing any terminal lock on `issued_number`, `issued_at`, `signed_file_id`, or ledger amounts.
  2. Invoices overdue for EOD transmission raise an attention indicator for the seller to verify on their provider's portal.
  3. All RLS, draft-guard, and migration-hardening checks pass in CI.

## 4. Open Questions and Review Checklist

### 4.1 Open questions for the partner accountant (`#61`) and owner (`#2507`)

| # | Question | Who | Why it matters |
|---|---|---|---|
| 1 | For cash-register (`M`) invoices, are **sales returns** ("hàng bán bị trả lại") an exception where an adjustment or negative receipt is permitted under Circular 91 Art. 10(1)(c), or should Ludy enforce replacement-only across all `M` corrections initially? | Accountant (`#61`) | Decides whether Slice 1's `EINVOICE_CASH_REGISTER_REPLACE_ONLY` guard needs a return-specific exemption later. |
| 2 | Can a cash-register symbol carry `K` as its first character (`K26M..`) under Circular 91 Appendix I, or do all cash-register series use `C..M..` (and how does MISA issue them)? | Accountant (`#61`) & Owner (`#2507`) | Determines whether sandbox and UI treat both `C..M..` and `K..M..` as cash-register, and what `SANDBOX_TEMPLATES` includes. |
| 3 | For a seller using `M` invoices on MISA meInvoice, does MISA's `/invoice/publishing` endpoint require `IsInvoicePos` or specific `invoiceWithCode` / `invoiceCalcu` flags, and does `/invoice/status` report end-of-day tax-authority transmission separately from POS numbering? | Owner (`#2507`, MISA docs / sandbox) | Gates Slice 2 and Slice 4 implementation against real MISA API semantics. |
| 4 | Under Circular 94/2026/TT-BTC, is a plain warning on `K` series selection sufficient in Ludy (since the seller's own tax-authority registration 01/ĐKTĐ-HĐĐT governs eligibility), or does `#61` recommend an explicit attestation checkbox before saving a `K` draft? | Accountant (`#61`) | Tunes the UX friction on Slice 3 for `non_coded` drafts. |

### 4.2 Review checklist notes (across all slices)

1. **Correctness:** Series classification (`standard_coded` / `non_coded` / `cash_register`) comes from one shared pure function; `M` originals refuse `adjustment` in both backend command and UI; `K` invoices cleanly store `authority_code = null`.
2. **Security and authorization:** `finance.einvoice.issue` remains R3 (owners/admins + fresh 2FA); `Ly` only proposes draft fields through `AI_FEATURES` `finance.einvoice_draft` with figure-in-source validation and zero access to credentials or issue commands; Slice 4 migration preserves `einvoice_draft_guard` immutability for `issued` financial fields.
3. **Tenancy:** All series, drafts, connections, and EOD state remain scoped by `(org_id, legal_entity_id)` with `apply_tenant_rls` and `le_scope`; `einvoice_series` belongs to one legal entity and cannot be cross-referenced.
4. **Money:** All line calculations and totals use `decimal.js` (`@ludy/l10n-vn` money helpers) and SQL `numeric`; no JS numbers are ever used for amounts.
5. **Performance:** Series classification is O(1) string parsing; `einvoiceDraftList` enriches `seriesSymbol`/`seriesKind` via a single batched join or map over `einvoice_series` (no N+1 queries); Slice 4 EOD sweep uses partial index filtering on `cash_register` rows needing EOD check.
6. **Accessibility:** Slice 3 retail quick-draft controls and mobile actions meet >= 44 px (`min-h-11`) touch targets, clear labels (`htmlFor`), `aria-live="polite"` AI status updates, and high-contrast status badges.
