# Wave 66 Plan: Direct GDT CQT E-Invoice Pull, 3-Tier Document Classifier, XML Preview Drawer, FX Rate Hub, and 1-Click Integration Probes

> Design plan for [#7895](https://github.com/DOS/Ludy/issues/7895). Clean-room AGPL-3.0-only design for Ludy Finance (`module: finance`, coworker **Ly**). Works self-hosted with `docker compose up` and zero DOS-only service dependencies. No automated CAPTCHA bypass: whenever a government portal requires a CAPTCHA, a human solves it directly in the UI.

## 1. Product Scope Gate (OPC and SME First, AI-First)

Per [docs/product/scope.md](../product/scope.md) and [DESIGN.md](../../DESIGN.md) section 1.1:

- **Fit:** Vietnamese one-person companies (OPCs), household businesses, and SMEs perform four recurring monthly bookkeeping tasks: (1) collecting purchase and sales e-invoices from the General Department of Taxation (GDT / CQT) and checking them against books and bank movements, (2) uploading mixed folders of ND123 XMLs, PDF vouchers, and bank statements, (3) looking up daily Vietcombank, BIDV, or SBV exchange rates for foreign-currency invoices and settlements, and (4) configuring e-invoice, bank feed, and accounting software exports without trial-and-error breakage.
- **Smallest useful slice:** Works out of the box for a single-entity org with defaults and no external API keys. Every external lookup (GDT CQT pull, live FX rate lookup, integration probe) degrades cleanly to manual/offline workflows under `docker compose up`.
- **AI part named:** **Ly** (the Finance coworker; never called an assistant, while **Vy** leads across apps as both coworker and assistant) performs Tier 2 document classification only for ambiguous files that deterministic rules and org-learned memory cannot classify, proposes batch approval groups for `high`-confidence clean documents, and explains 3-way reconciliation discrepancies in plain Vietnamese. Every model call routes through `packages/agent` (`withAiScope` + `metered(...)` with keys registered in `AI_FEATURES` in `packages/agent/src/meter.ts`). All core workflows remain 100% functional when AI is off (`ludy_kernel.kill_switch` or `global_kill_switch_on('ai')`) or out of budget. A human always approves money postings, external credentials, and batch commits.
- **UI & Visual Rhythm:** Follows [DESIGN.md](../../DESIGN.md) v4.6 (`PageCanvas`, `FilterBar`, `StatStrip`, `InfoPopover`, `ProposalSurface`, `<CoworkerAttribution>`, 44px touch targets on mobile, `JetBrains Mono` for tax codes and monetary amounts, `Be Vietnam Pro` for prose).

## 2. Current Codebase Baseline

Every capability in Wave 66 builds directly on shipped Ludy modules rather than duplicating plumbing:

| Area | Existing Implementation | Gap Closed by Wave 66 |
|---|---|---|
| GDT CQT portal sync | `modules/finance/src/portal-sync.ts` (`finance.portal_sync.call`, `call_end`, `list`, `xml_plan`), `apps/kernel/src/portal-sync.ts`, `apps/kernel/src/tax-portal.ts` (`TAX_PORTAL_DEFAULT_URL = 'https://hoadondientu.gdt.gov.vn/api'`, `guardedRequest`) | Currently pulls `purchase` lists only and requires re-entering the portal password on every sync; reconciliation (`modules/finance/src/domain/portal-reconcile.ts`) is 2-way (CQT <-> Ludy) without bank statement matching. |
| Document intake & classification | `modules/finance/src/extract.ts` (`fileForExtraction`, `purchaseLookup`, `crove-extract` sandbox), `modules/finance/src/categorization.ts` (`ludy_finance.categorization_rule`, `rulesForSuggestion`, `learnFromApproval`), [einvoice-lookup.md](einvoice-lookup.md) (PDF-to-XML upgrade `#2269`, posted XML attach `#2320`) | Invoices, bank statements, and PDF vouchers enter via separate upload screens; no unified 3-tier classifier with inline reclassify memory, no 1-click batch approval for clean `high`-confidence intake groups, and no XSS-safe slide-over ND123 XML preview drawer. |
| Foreign-currency (FX) rates | `modules/finance/src/fx-settlement.ts` (`loadOpenForeignInvoices`, `settledFxAmountsByDocument`), `modules/finance/src/fx-revaluation.ts` (`finance.fx.revaluation`), `modules/finance/src/domain/foreign-currency.ts` (`checkRate`) | Users manually look up Vietcombank, BIDV, or SBV exchange rates in another browser tab and type them into invoice, settlement, and revaluation forms. |
| Integration connections & Excel export | `modules/finance/src/einvoice-connections.ts` (`finance.einvoice_connection.connect`, `record_test`), `modules/finance/src/misa-amis-connections.ts` (`connect`, `request_test`), `modules/finance/src/bank-feed.ts`, `modules/finance/src/misa.ts` (`PurchaseVoucher`, `SalesVoucher`, `CashVoucher`, `streamWorkbook`) | Users must persist credentials before testing a connection; Excel exports are hardcoded to MISA SME column headers, leaving Fast Accounting, Bravo, and custom templates unsupported. |

---

## 3. Capability A: Direct GDT CQT E-Invoice Pull & 3-Way Reconciliation

### 3.1 Single-Org GDT CQT Session Flow (Human-Solved CAPTCHA)

Extends `apps/kernel/src/portal-sync.ts`, `apps/kernel/src/tax-portal.ts`, and `modules/finance/src/portal-sync.ts` (ADR-0036) to support both **purchase (`mua vào`)** and **sale (`bán ra`)** e-invoice pulls for the org's legal entity:

1. **Optional Encrypted Portal Credential Storage (Opt-In):**
   - By default, the user can continue using the existing ephemeral password flow (typed once per session, never stored).
   - For SMEs that sync monthly or weekly, owners and admins (`owner`, `admin`) may opt in to store the org's GDT CQT portal password under a dedicated channel provider (`gdt_einvoice_portal`) in `ludy_kernel.credential`, sealed at the API edge via `CredentialVault` (`packages/kernel-runtime/src/vault.ts`, AES-256-GCM bound to `org_id` + `legal_entity_id`).
   - Passwords and tokens are never logged, never written to `ludy_kernel.audit_event`, `ludy_kernel.external_call`, or API responses, and are dropped immediately on disconnect (`kernel.channel.disconnect`).
2. **Strict Human-in-the-Loop CAPTCHA:**
   - Every fresh login starts with `portalSync.captcha`, which fetches the SVG/image CAPTCHA from `hoadondientu.gdt.gov.vn/api` through `guardedRequest` and returns a short-lived sealed challenge envelope (`gdt_einvoice_captcha`) to the browser.
   - The user visually reads and types the CAPTCHA in Ludy's UI. Ludy never runs OCR, third-party solvers, or automated retries on CAPTCHA.
   - `portalSync.login` verifies the org's wrong-password guard (`PORTAL_WRONG_PASSWORD_LIMIT = 3`, `PORTAL_LOGINS_PER_HOUR = 20` in `modules/finance/src/portal-sync.ts`), opens either the typed password or the org's sealed `CredentialVault` secret, submits the single login attempt, and returns a short-lived sealed session token (`gdt_einvoice_session`).
3. **Purchase and Sale Pulls into the Intake Queue:**
   - `apps/kernel/src/tax-portal.ts` adds `salesInvoices(token, from, to, step)` alongside `purchaseInvoices(...)` using the portal's sales query endpoints (`/query/invoices/sold` and `/sco-query/invoices/sold`), honoring the same `MAX_JSON_BYTES`, `maxPages`, `maxRows`, `gapMs`, and `StepLimit` bounds.
   - `finance.portal_sync.list` accepts `direction: 'purchase' | 'sale'` (default `'purchase'`), aligning with `ludy_finance.portal_invoice_list.direction` (`modules/finance/src/portal-list.ts`).
   - `portalSync.fetchXml` downloads missing ND123 XML files in bounded batches (`PORTAL_XML_PER_REQUEST`) and ingests each file via `kernel.file.ingest`, sending it through the standard `crove-extract` sandbox, XML signature verification, and Inbox proposal pipeline (preserving PDF-to-XML upgrade `#2269` and posted XML attachment `#2320`).

### 3.2 Deterministic 3-Way Reconciliation (CQT <-> Ludy Books <-> Bank Statement)

Builds on the pure 2-way matcher in `modules/finance/src/domain/portal-reconcile.ts` (`reconcilePortalList`) by introducing a deterministic 3-way reconciliation view (`finance.portal_list.reconcile_three_way`, read-only query, `access: ALL`):

- **Three inputs (all scoped by `org_id` and `legal_entity_id` for a VAT period):**
  1. **CQT Portal Rows:** Active `ludy_finance.portal_invoice_list` rows (`direction: 'purchase' | 'sale'`).
  2. **Ludy Documents & Proposals:** `ludy_finance.purchase_document` (in force, excluding `purchase_document_void`) and pending Inbox `ludy_kernel.proposal` items.
  3. **Bank Statement Lines:** `ludy_finance.bank_statement_line` rows within the period window (plus configurable settlement grace window, default +/- 15 days), together with existing bank-to-document links from `modules/finance/src/bank-match.ts` and `ludy_finance.cash_voucher`.
- **Deterministic Matching Keys & Amounts:**
  - CQT <-> Ludy: Existing normalized `(sellerTaxCode, series, number)` key with `decimal.js` total/VAT/currency comparison.
  - Ludy <-> Bank: Explicit linked `cash_voucher` / `bank_match` link first; otherwise deterministic candidate match on exact `decimal.js` amount + counterparty tax code or normalized invoice number token in the bank memo (`description`).
  - CQT <-> Bank (when missing in Ludy): Exact `decimal.js` amount match + invoice number or seller/buyer name token in bank statement memo.
- **3-Way Outcome Matrix (Flags Only, Never Auto-Posts):**

| Outcome Code | CQT | Ludy Books | Bank Statement | Action Offered to User |
|---|---|---|---|---|
| `matched_3way` | Present | Present (amounts match) | Paid / matched | Clean; collapsed by default in filter bar |
| `matched_unpaid` | Present | Present (amounts match) | No bank line | Expected for credit terms (AP/AR 331/131) |
| `missing_in_ludy_paid` | Present | Missing | Paid on bank | High-priority alert: 1-click "Fetch XML from CQT" or "Upload XML" |
| `missing_in_ludy_unpaid` | Present | Missing | No bank line | Alert: fetch/upload XML to avoid missing input VAT or understated output VAT |
| `amount_mismatch` | Present | Present (differs) | Any | Side-by-side diff of CQT vs Ludy vs Bank amounts |
| `void_on_cqt_paid` | Cancelled / replaced | Present or missing | Paid on bank | Critical warning: invoice voided on CQT after bank payment; review for refund or replacement invoice |
| `not_on_cqt` | Absent | Present | Any | Check whether invoice is non-electronic, late-period (`declared_late`), or mis-keyed |

- **AI Enhancement (Optional, Metered):** When a user clicks "Ask Ly to explain discrepancies" on flagged rows, Ly summarizes the top actionable discrepancies in Vietnamese (`AI_FEATURES` key `finance.reconcile_explain`). The 3-way table and all outcome badges are 100% deterministic and work identically with AI off.

---

## 4. Capability B: Universal Multi-File Intake Dropzone, 3-Tier Classifier & Slide-Over XML Preview Drawer

### 4.1 Universal Multi-File Intake Dropzone

A single drag-and-drop intake surface at `Tài chính > Chứng từ > Tải lên` (and accessible from the Global Top Bar quick-create `+` action "Tải chứng từ lên") that accepts mixed batches in one drop:

- **Accepted formats:** ND123 e-invoice `.xml` (and `.zip` bundles containing XML/PDF pairs), bank statement `.csv` / `.xlsx`, GDT portal export `.xlsx`, PDF invoices/vouchers (`.pdf`), and receipt images (`.png`, `.jpg`, `.webp`).
- **Ingest safety:** Every file is stored via `kernel.file.ingest` (content-hash deduplicated per `org_id`, size-capped, magic-byte sniffed by `apps/kernel/src/sniff.ts`) and parsed strictly inside the network-isolated `crove-extract` sandbox (ADR-0018, T12). The API and worker never parse raw untrusted XML, XLSX, or PDF bytes directly.
- **Batch intake session:** Groups uploaded files into a lightweight `ludy_finance.intake_batch` + `ludy_finance.intake_item` table (RLS-enforced by `org_id` and `legal_entity_id`) so the user tracks classification status, confidence tier, and downstream routing (Invoice Inbox proposal, Bank Statement import, Portal List import, or General Voucher attachment) in one list.

### 4.2 3-Tier Document Classifier

Every item in an intake batch runs through a strict, ordered 3-tier pipeline:

1. **Tier 1: Deterministic Parser & Header Rules (Zero AI Cost, Instant):**
   - **ND123 XML:** Detected via `looksLikeEInvoiceXml` (`@ludy/l10n-vn`) and sandbox XML parse -> classified as `einvoice_xml` (`purchase` or `sale` via `readSeller` against `loadOwnTaxCodes`), `confidenceTier: 'high'`.
   - **GDT Portal Excel:** Detected via sandbox `portal_invoice_list` header signature -> classified as `portal_list_xlsx` (`purchase` or `sale`), `confidenceTier: 'high'`.
   - **Bank Statement CSV/XLSX:** Detected via existing bank parser header signatures (`modules/finance/src/bank-statement-file.ts`) -> classified as `bank_statement` with detected bank template, `confidenceTier: 'high'`.
   - **PDF with Lookup Hints:** Sandbox `pdf_text` yields a verified provider lookup link/code (`readLookupHints`) or unambiguous Vietnamese e-invoice markers ("HÓA ĐƠN GIÁ TRỊ GIA TĂNG", "Ký hiệu", "Số hóa đơn", valid tax code) -> classified as `invoice_pdf`, `confidenceTier: 'high'` (or `'medium'` if tax code/direction is ambiguous).
2. **Tier 1.5: Org-Scoped Learned Vendor & Pattern Memory (Zero AI Cost):**
   - Mirrors the proven design of `modules/finance/src/categorization.ts` (`ludy_finance.categorization_rule`).
   - New table `ludy_finance.intake_classification_rule` scoped by `(org_id, legal_entity_id)` with `match_kind` (`'tax_code' | 'filename_keyword' | 'header_keyword'`), `match_text` (normalized plain string, never compiled as regex), `target_kind` (`'purchase_invoice' | 'sale_invoice' | 'bank_statement' | 'cash_voucher' | 'portal_list' | 'supporting_doc'`), `confirmed_by`, `confirmed_at`, and `source_item_id`.
   - Bounded lookup (`LIMIT 500`, newest first). Matches yield `confidenceTier: 'high'` when matched by `tax_code` or exact `header_keyword`, and `'medium'` on filename keyword alone.
   - **Inline Reclassify Teaches Tier 1.5:** When a user overrides an item's classification inline via `finance.intake.reclassify` (`Runtime.execute()`, `risk: 'R1'`, `access: EDITORS`), the command optionally records or updates the org's `intake_classification_rule` in the same audited transaction (with provenance), so next month's identical file classifies deterministically at Tier 1.5 with zero LLM cost.
3. **Tier 2: Ly AI Classification (Metered Fallback):**
   - Runs **only** for items unresolved by Tier 1 and Tier 1.5 (e.g., scanned receipts, non-standard PDF vouchers, unlabelled CSVs).
   - Calls `packages/agent` under `withAiScope` + `metered(..., 'finance.intake_classify')` using only sandbox-extracted text/headers (capped tokens, prompt-injection guarded via `packages/agent/src/injection-guards.ts`).
   - Outputs strict Zod-validated JSON: `{ targetKind, direction, confidenceTier: 'high' | 'medium' | 'low', reason }`.
   - **AI-Off / Budget-Exhausted Guarantee:** If the org or global AI kill switch is active or `AiBudgetExhaustedError` is thrown, Tier 2 is skipped immediately; unresolved items land in `confidenceTier: 'low'` with reason `"Cần chọn loại chứng từ thủ công"` and remain 100% routable by the user.

### 4.3 1-Click Batch Approval for Clean High-Confidence Groups

- The intake review table groups items by `(targetKind, confidenceTier)`.
- A **"Clean High-Confidence"** group requires:
  - `confidenceTier === 'high'` (from Tier 1, Tier 1.5, or Tier 2), AND
  - zero blocking warnings (no `duplicate.found`, no invalid XML signature, no missing own tax code, no amount anomaly).
- Owners, admins, and members (`EDITORS`) can click **"Duyệt nhóm sạch (N tệp)"** to execute `finance.intake.approve_batch` (`Runtime.execute()`, `risk: 'R1'`, bounded to at most 100 items per command call), which dispatches each clean item to its existing target command (`finance.portal_list.import`, bank statement import, or invoice extraction/proposal queue).
- Posting money to the ledger still requires explicit human approval of the resulting proposals (no auto-posting to `journal_entry`). Items in `medium`, `low`, or flagged states stay out of the clean batch and require individual confirmation.

### 4.4 XSS-Safe Slide-Over XML & Document Preview Drawer

Clicking any row in the Universal Intake queue, Invoice Inbox, or 3-Way Reconciliation opens a right-hand slide-over drawer (`max-w-2xl` on desktop, full-screen sheet on mobile, keyboard-accessible with `Esc` to close and focus restoration per `DESIGN.md` section 7):

- **Strict XSS Safety Rules:**
  - **Zero `dangerouslySetInnerHTML`**, zero XSLT-to-HTML rendering, and zero unsandboxed `iframe srcDoc` for XML content.
  - ND123 XML is parsed server-side in `crove-extract` into a strict, typed JSON view model (`NormalizedInvoicePreview`: header metadata, CQT code, seller/buyer blocks, line items table, tax summary, digital signature verification status from `#674`).
  - The React drawer renders the structured invoice card using standard JSX text nodes only (React auto-escapes all strings).
  - A secondary **"XML gốc"** tab displays the pretty-printed XML inside a `<pre><code>` block as plain escaped text with client-side search, capped at 512 KB for rendering performance.
  - For PDFs and images, the drawer reuses Ludy's existing authenticated blob preview endpoint (`Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff`).

---

## 5. Capability C: Multi-Bank & SBV FX Rate Lookup Hub

### 5.1 Reference Rate Sources & SSRF-Guarded Fetching

Extends Ludy's FX workflow (`modules/finance/src/fx-settlement.ts`, `modules/finance/src/fx-revaluation.ts`, `modules/finance/src/domain/foreign-currency.ts`) with a read-only **FX Rate Lookup Hub** (`finance.fx.reference_rates` RPC in `apps/kernel`):

- **Supported Public Sources (Hardcoded Host Allowlist):**
  1. **Vietcombank (VCB):** Public daily XML/JSON rate feed (`portal.vietcombank.com.vn`), returning `buyCash`, `buyTransfer`, and `sell` rates per ISO currency (`USD`, `EUR`, `JPY`, `GBP`, `SGD`, `AUD`, `KRW`, `CNY`, etc.).
  2. **BIDV:** Public daily rate feed (`bidv.com.vn`), returning `buyCash`, `buyTransfer`, and `sell` rates.
  3. **State Bank of Vietnam (SBV):** Central reference rate (`sbv.gov.vn`), useful for statutory disclosures and fallback checks.
- **SSRF & Egress Protection:**
  - Every outbound request goes strictly through `guardedRequest` (`packages/kernel-runtime/src/egress.ts`) / `hostBoundFetch` (`apps/kernel/src/marketplace-adapter-kit.ts`) with a compiled, immutable host allowlist. Tenant input never supplies or influences the URL host or path.
  - Enforces public-IP resolution pinning, no HTTP redirects, a 5-second request timeout, a 512 KB response byte cap, and strict schema parsing keeping all numeric rates as strings (never JS floats).
- **Caching & Offline/Manual Fallback:**
  - Rates are cached in-process (and optionally in a shared read-through table `ludy_finance.fx_rate_cache` keyed by `(source, rate_date, currency)`) for 15 minutes during business hours so multiple users in an org do not hammer bank endpoints.
  - If external egress is disabled (`FX_RATE_HUB_ENABLED=false`), the server is offline under `docker compose up`, or a bank feed is temporarily unreachable, the endpoint returns `{ status: 'unavailable', cachedAt: <last timestamp or null>, rates: [...] }` and the UI seamlessly keeps the manual rate input editable with zero blocking errors.

### 5.2 1-Click Integration into Finance Forms

A shared `<FxRatePicker>` popover component integrates into three existing screens:

1. **Foreign-Currency Purchase & Sale Invoice Review (`Inbox`):** Shows the invoice's currency and date, displays VCB / BIDV / SBV buy-transfer and sell rates in `JetBrains Mono`, and lets the user apply a rate in 1 click (pre-highlighting sell rate for payables/purchases and buy-transfer rate for receivables/sales per Circular 200/133 convention, with an `InfoPopover` note).
2. **FX Cash/Bank Voucher Settlement (`modules/finance/src/fx-settlement.ts`):** Populates the settlement exchange rate field before computing realized FX gain/loss (`515`/`635`) via `computeFxSettlement`.
3. **Year-End FX Revaluation Worksheet (`modules/finance/src/fx-revaluation.ts`):** Adds a "Điền tỷ giá tham khảo" action to fill the worksheet's `rates[]` array from the selected bank for the `asOf` date.

- **Money & Approval Invariant:** Every rate string passes `checkRate()` (`modules/finance/src/domain/foreign-currency.ts`, positive, up to 10 decimal places) and all VND conversions use `decimal.js` (`@ludy/l10n-vn`). Clicking a rate only fills the form input; the user explicitly reviews and confirms before any command posts to the ledger.

---

## 6. Capability D: 1-Click Test-Before-Save Integration Probes & Custom Excel Export Templates

### 6.1 1-Click Test-Before-Save Integration Probes

Today, `finance.einvoice_connection.connect`, `finance.misa_amis_connection.connect`, and bank feed setup require persisting credentials in `ludy_kernel.credential` before running a live test. Wave 66 adds a stateless **Test-Before-Save Probe** across all three Finance integration families:

- **Scope & Access:** `owner` and `admin` (`MANAGERS`) only.
- **API Edge Flow (`apps/kernel`):**
  1. The user enters candidate settings (e.g., e-invoice provider + username/password/API key + tax code; SePay/Tingee bank feed API token; MISA AMIS/ASP access code) in the connection modal and clicks **"Kiểm tra kết nối"** (Test connection) before clicking **"Lưu kết nối"** (Save).
  2. The API runs a lightweight, rate-limited `Runtime.execute()` audit/guard command (`finance.integration_probe.record`, `risk: 'R2'`, `sideEffect: 'external'`, recording only `org_id`, `actor`, `provider_family`, `provider`, and closed `outcome` in `ludy_kernel.external_call` with zero credentials, zero tokens, and zero upstream bodies).
  3. The API invokes the provider adapter's read-only health/auth check directly in memory (via `guardedRequest` against the adapter's fixed host allowlist, 8-second timeout, zero redirects), then discards the candidate credential from memory immediately after the probe finishes. Nothing is written to `ludy_kernel.credential` or `ludy_kernel.channel_connection` until the user clicks Save.
- **Closed Error Taxonomy (Never Echoing Secrets or Raw Provider Text):**
  - `OK` (returns safe summary metadata only, e.g., `{ status: 'OK', summary: { templatesCount: 2 } }` for e-invoice, `{ accountsCount: 1 }` for bank feed, or `{ companyMatched: true }` for MISA).
  - `AUTH_FAILED` (invalid API key, token, or password).
  - `TAX_CODE_MISMATCH` (provider account tax code does not match the selected legal entity's tax code).
  - `PERMISSION_DENIED` (token lacks read/list scope).
  - `RATE_LIMITED` (upstream 429).
  - `ENDPOINT_UNREACHABLE` / `TIMEOUT` (network or provider outage).
  - `BAD_RESPONSE` (unexpected upstream payload shape).
- **Offline / Sandbox Support:** `einvoice_sandbox` and `bank_sandbox` respond deterministically without network access so self-hosted `docker compose up` setups and CI tests can exercise the full probe UX.

### 6.2 Custom Excel Export Templates (Fast, Bravo, and User Profiles)

Generalizes `modules/finance/src/misa.ts` without breaking any existing MISA SME export:

- **Canonical Voucher Field Registry:** Exposes a closed, typed catalog of exportable fields from `PurchaseVoucher`, `SalesVoucher`, and `CashVoucher` (e.g., `entryDate`, `voucherNo`, `description`, `invoice.series`, `invoice.number`, `invoice.date`, `party.name`, `party.taxCode`, `party.address`, `line.description`, `line.unit`, `line.quantity`, `line.unitPrice`, `line.amount`, `line.debitAccount`, `line.creditAccount`, `vat.code`, `vat.otherRate`, `vatAmount`, `vatAccount`).
- **Built-In Presets (Read-Only, Shipped in Code):**
  - `misa_sme` (delegates directly to existing `modules/finance/src/misa.ts` columns, zero behavior change).
  - `fast_accounting` (Fast Accounting purchase/sales/cash import column layout).
  - `bravo` (Bravo accounting import column layout).
- **Org-Scoped Custom Profiles (`ludy_finance.export_template`):**
  - Stored per `(org_id, legal_entity_id)` with RLS, managed via `Runtime.execute()` commands (`finance.export_template.create`, `update`, `delete`, `access: MANAGERS`; `finance.export_template.list`, `access: ALL`).
  - Schema stores `name`, `voucher_kind` (`'purchase' | 'sale' | 'cash'`), `sheet_name`, `date_format` (`'DD/MM/YYYY' | 'YYYY-MM-DD'`), `columns` (validated JSONB array of `{ header: string, fieldKey: CanonicalFieldKey, staticValue?: string }`, max 60 columns), and `updated_by`.
  - Users can clone any built-in preset (MISA, Fast, Bravo), reorder or rename columns, and export directly from the existing Finance export drawer.
- **Spreadsheet Safety & Streaming:**
  - Reuses `decimalCell`, inert `textCell` (neutralizing Excel formula injection such as leading `=`, `+`, `-`, `@`), and `streamWorkbook` (`modules/finance/src/xlsx-stream.ts`) so large period exports stream with bounded memory and exact `decimal.js` precision.

---

## 7. Security, Tenancy, Money & AI-Off Guarantees

1. **One Write Path:** Every persistent state mutation (`intake_batch`, `intake_item`, `intake_classification_rule`, `export_template`, `portal_sync` credentials, `external_call` ledger) executes strictly through `Runtime.execute()` (`packages/kernel-runtime`). No API route or worker writes tenant tables directly.
2. **Tenancy & RLS:** Every new table (`ludy_finance.intake_batch`, `ludy_finance.intake_item`, `ludy_finance.intake_classification_rule`, `ludy_finance.export_template`, plus optional global/non-tenant `fx_rate_cache` if persisted) carries `org_id`, `PRIMARY KEY (org_id, id)` (for tenant tables), and RLS via `ludy_kernel.apply_tenant_rls`. All migrations follow `supabase/migrations/<14-digit UTC>_ludy_finance_<desc>.sql` with `search_path = pg_catalog, pg_temp` and zero DDL at runtime.
3. **SSRF & Egress Isolation:** GDT CQT sync, FX Rate Hub, and Test-Before-Save Probes use `guardedRequest` / `hostBoundFetch` against hardcoded official host allowlists. `crove-extract` remains strictly network-isolated (ADR-0018).
4. **Secrets & CAPTCHA Hygiene:** Opt-in GDT CQT passwords are sealed via `CredentialVault` (`ludy_kernel.credential`); probe credentials are never persisted. Neither secrets nor CAPTCHA answers ever appear in logs, `audit_event`, `external_call`, or UI error messages. Ludy never solves or bypasses CAPTCHAs.
5. **XSS & Spreadsheet Safety:** The Slide-Over XML Preview Drawer renders structured JSON via React JSX text nodes only (zero `dangerouslySetInnerHTML`, zero XSLT). Excel exports use `decimalCell` and inert `textCell`.
6. **Money Precision:** All invoice amounts, bank lines, reconciliation diffs, and FX rates are `NUMERIC` in SQL and canonical decimal strings in TypeScript, manipulated exclusively via `decimal.js` (`@ludy/l10n-vn`).
7. **Full Functionality with AI Off:** Tier 1 and Tier 1.5 classification, manual routing, XML preview, 3-way reconciliation, FX rate lookup, integration probes, and custom Excel exports all work 100% deterministically when AI is disabled or out of budget.

---

## 8. Concrete Split Build Slices

Each slice is an independent, end-to-end deliverable (migration if needed, domain/runtime commands, contract, UI, unit/DB tests) targeting `dev`:

| Slice | Title & Scope | Key Files / Modules Touched | Migration? | Protected Paths? |
|---|---|---|---|---|
| **Wave 66a** | **Universal Multi-File Intake Dropzone, 3-Tier Classifier & Slide-Over XML Preview Drawer** | `modules/finance/src/intake.ts` (new), `packages/agent/src/intake-classify.ts` (new, `AI_FEATURES`), `packages/kernel-contract`, `apps/app` intake dropzone + batch approval + XSS-safe XML drawer | Yes (`intake_batch`, `intake_item`, `intake_classification_rule`) | Yes (migration, contract, `extract` preview contract) |
| **Wave 66b** | **Multi-Bank & SBV FX Rate Lookup Hub** | `apps/kernel/src/fx-rates.ts` (new, `guardedRequest` VCB/BIDV/SBV parsers + cache), `packages/kernel-contract`, `apps/app` `<FxRatePicker>` in invoice review, FX settlement, and FX revaluation | Optional (in-memory cache first; DB cache only if multi-instance needed) | Minimal (`apps/kernel` RPC wiring) |
| **Wave 66c** | **1-Click Test-Before-Save Integration Probes & Custom Excel Export Templates** | `apps/kernel/src/integration-probe.ts` (new), `modules/finance/src/export-templates.ts` (new) + `misa.ts` shared field registry, `apps/app` connection modals + export template editor | Yes (`export_template`) | Yes (migration, `apps/kernel` probe edge) |
| **Wave 66d** | **Direct GDT CQT Purchase/Sale Pull & 3-Way Reconciliation** | `apps/kernel/src/tax-portal.ts` (`salesInvoices`), `apps/kernel/src/portal-sync.ts` (opt-in `CredentialVault` + sale direction), `modules/finance/src/portal-sync.ts`, `modules/finance/src/domain/portal-reconcile.ts` (3-way matcher with bank lines), `apps/app` 3-way reconciliation screen | No (reuses `ludy_kernel.credential`, `ludy_finance.portal_invoice_list`, `bank_statement_line`) | Yes (`apps/kernel/src/portal-sync.ts`, `tax-portal.ts`) |

### Recommended Execution Order

1. **Wave 66a** first: establishes the unified intake dropzone, Tier 1/1.5/2 classifier, and XSS-safe XML preview drawer used by all other intake flows.
2. **Wave 66b** and **Wave 66c** in parallel: independent backend/UI surfaces with zero migration overlap.
3. **Wave 66d** last: plugs GDT CQT purchase + sale XML pulls directly into the Wave 66a intake/preview experience and layers bank lines onto the existing portal reconciliation screen.
