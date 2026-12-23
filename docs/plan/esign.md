# Ludy eSign Plan (`sign`)

- **Status (2026-12-23):** Waves 1 through 38 / Batch 92 (`v0.3.92`, Slices 1 to 111 + UX Overhaul + ADR-0069 Open Hash Anchor Phase 1 + Wave 32 Hardening [#9333](https://github.com/DOS/Ludy/issues/9333) + Wave 33 [#9614](https://github.com/DOS/Ludy/issues/9614)-[#9616](https://github.com/DOS/Ludy/issues/9616) + cross-line **Tingee Dynamic QR / Payment Link / VA auto-tracking ([#9532](https://github.com/DOS/Ludy/issues/9532) + [#9534](https://github.com/DOS/Ludy/issues/9534), Bucket A Gap `A3`)** + Wave 34 [#9928](https://github.com/DOS/Ludy/issues/9928)-[#9931](https://github.com/DOS/Ludy/issues/9931) + Wave 35 [#10244](https://github.com/DOS/Ludy/issues/10244)-[#10247](https://github.com/DOS/Ludy/issues/10247) + Wave 36 polish hardening [#10561](https://github.com/DOS/Ludy/issues/10561)-[#10564](https://github.com/DOS/Ludy/issues/10564) + **MISA Developer Open API Gateway ([#10962](https://github.com/DOS/Ludy/issues/10962) / PR [#10964](https://github.com/DOS/Ludy/pull/10964))** + **Batch 91 / Wave 37 ([#11262](https://github.com/DOS/Ludy/issues/11262)-[#11801](https://github.com/DOS/Ludy/issues/11801))** + **Batch 92 / Wave 38 ([#11870](https://github.com/DOS/Ludy/issues/11870)-[#11874](https://github.com/DOS/Ludy/issues/11874)) & `v21` ([#11984](https://github.com/DOS/Ludy/issues/11984))**) are **100% LIVE on Production (`api.ludy.vn/version` `5f4ca439af`, `/readyz` `{"ready":true}`, `migrationsMissing: []`, `ludy.vn/esign` HTTP 200)**, and **Wave 39 + `#12041` (`v22`, Slices `112-116`: [#12006](https://github.com/DOS/Ludy/issues/12006)-[#12010](https://github.com/DOS/Ludy/issues/12010), [#12041](https://github.com/DOS/Ludy/issues/12041))** plus **Wave 40 (Slices `117-121`: Wave 40A [#12132](https://github.com/DOS/Ludy/issues/12132) Envelope List Operational Quick-View Filter Chips & URL Sync; Wave 40B [#12134](https://github.com/DOS/Ludy/issues/12134) Prepare Studio Keyboard Shortcuts `Ctrl/Cmd+D`/Arrow Nudge & Multi-Field Align Toolbar; Wave 40C [#12135](https://github.com/DOS/Ludy/issues/12135) External Signer Post-Sign Printable Receipt Card & Multi-Party Next-Step Clarity; Wave 40D [#12136](https://github.com/DOS/Ludy/issues/12136) Monthly Contract Value & Deposit Rollup Strip per-currency `decimal.js` excluding `hr_contract`; and Wave 40E [#12137](https://github.com/DOS/Ludy/issues/12137) Wave 38 & Wave 39 Regression & `375px` Mobile Polish QA Suite)** are **100% merged to `dev` (`ready-for-prod`, awaiting Batch 93)**. Together this spans `47` `ludy_sign.*` tables LIVE on Production `5f4ca439af` (`39` tenant + `8` machinery), `28` metered `Vy` AI features (`100%` AI-off parity, human approval on sends), `13` field types LIVE, `7` authenticated routes, `4` public routes (`/-/sign`, `/-/sign/d`, `/-/sign/p/$orgSlug`, `/-/sign/verify`), and `7` scoped `/api/v1/sign/*` REST endpoints. Competitor benchmark **`v23`** ([#12201](https://github.com/DOS/Ludy/issues/12201), docs-only) refreshes [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md), [esign-competitors-and-ai-2026.vi.md](../research/esign-competitors-and-ai-2026.vi.md), [esign.md](esign.md), [esign.vi.md](esign.vi.md), and [competitors.md](../product/competitors.md) while keeping `<= 120`-char scannable visual captions on `ludy.vn/esign` (`/en/esign`) untouched from `#12041`, with Bucket A **10/10 closed & LIVE on Production (`5f4ca439af`)**. Live public CA provider integration (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`), Decree `337/2025/ND-CP` Ministry sync, and Decree `248/2026/ND-CP` paid checkout alignment remain gated on external partner credentials and legal sign-off in [#62](https://github.com/DOS/Ludy/issues/62) (USB Token remains explicitly unsupported), and ADR-0069 Phase 2 (private DOS Chain adapter) lives in the private Ludy Cloud layer.
- **Earlier status (2026-12-05):** `v0.3.18` (`4456aaaa0`, covering **Slices 1 through 7b-2** + **lean nav F7** [#4797](https://github.com/DOS/Ludy/issues/4797) / PR [#5648](https://github.com/DOS/Ludy/pull/5648)) remains live on **`pilot`**; **Wave 2-4A Slices `7c-1..7c-5` + Wave 4A/4B (`#6139`, `#6278`)** and **Slices `8, 9, 10`** (**Slice 8** [#6296](https://github.com/DOS/Ludy/issues/6296)/[#6313](https://github.com/DOS/Ludy/pull/6313), [#6297](https://github.com/DOS/Ludy/issues/6297)/[#6324](https://github.com/DOS/Ludy/pull/6324): CSV/TSV/XLSX & CRM Bulk Send `<= 200`/batch + `sign.bulk_list_check`; **Slice 9** [#6346](https://github.com/DOS/Ludy/issues/6346)/[#6355](https://github.com/DOS/Ludy/pull/6355), [#6347](https://github.com/DOS/Ludy/issues/6347)/[#6374](https://github.com/DOS/Ludy/pull/6374): Pre-Send Internal Approval Workflow `1-5` approvers + `sign.approval_brief`; **Slice 10** [#6410](https://github.com/DOS/Ludy/issues/6410)/[#6422](https://github.com/DOS/Ludy/pull/6422), [#6411](https://github.com/DOS/Ludy/issues/6411)/[#6456](https://github.com/DOS/Ludy/pull/6456): Custom Org Branding `ludy_sign.brand_settings` + `sign.invite_draft`) are **landed on `dev` (`ready-for-prod`) and promoted into `origin/main`** (`Batch 5a PR #6468` `2026-12-04`, `Batch 6 PR #6489` `2026-12-05`, awaiting the next owner-tagged `v*` deploy to `pilot`), and **Slice 11A** ([#6519](https://github.com/DOS/Ludy/issues/6519)/PR [#6536](https://github.com/DOS/Ludy/pull/6536), [#6520](https://github.com/DOS/Ludy/issues/6520): Custom Auto-Reminder Cadence `ludy_sign.reminder_settings`, scheduled worker sweep, `Vy` Smart Remind dialog, and `Vy Today` stalled alerts) is **shipped on `dev`** (total **`35` `ludy_sign.*` tables** in `modules/sign/src/manifest.ts` and **`19` metered `Vy` features** in `packages/agent/src/meter.ts`); benchmark **`v10`** ([#6518](https://github.com/DOS/Ludy/issues/6518)) refreshes all 5 docs (`Slice 6e` / `#62` and `#2535` remain deferred; history: 2026-11-15 through 2026-12-05).
- **Epic:** https://github.com/DOS/Ludy/issues/3318
- **Plan Issue:** https://github.com/DOS/Ludy/issues/3319
- **Milestone / Priority:** `M3 Paid pilot` / `priority:P2`
- **Vietnamese summary:** [esign.vi.md](esign.vi.md)
- **References:** [scope.md](../product/scope.md), [competitors.md](../product/competitors.md), [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md), [esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md), [crove-os-kernel.md](crove-os-kernel.md) (section 5.7, section 13 Phase 6), [meetings.md](meetings.md), [projects.md](projects.md), [vy.md](vy.md), [crm-quotes.md](crm-quotes.md), [backlog-review-2026-10-17.md](backlog-review-2026-10-17.md), [DESIGN.md](../../DESIGN.md), [reusable-verification-and-anchor-components.md](../guides/reusable-verification-and-anchor-components.md), [AGENTS.md](../../AGENTS.md), [ADR-0013](../adr/0013-evidence-storage-and-integrity.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0031](../adr/0031-module-enablement.md), [ADR-0034](../adr/0034-outbound-email.md), [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md), [ADR-0049](../adr/0049-member-scoped-vy.md), [ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [ADR-0069](../adr/0069-esign-open-hash-anchor-provider.md)

## Executive Decisions (JOY, 2026-11-15)

1. **Signature model (Slice 1 vs Slice 2):** Slice 1 ships self-contained, Documenso-style electronic signatures (draw or type signature, optional email OTP via [ADR-0034](../adr/0034-outbound-email.md), tamper-evident SHA-256 PDF sealing, and an independent audit certificate) running 100% locally on `docker compose up` with zero external provider accounts or API keys. Vietnamese public Certificate Authorities (VNPT SmartCA, Viettel MySign, MISA WeSign) sit behind a pluggable provider boundary in Slice 2.
2. **App shell and AI coworker:** Ludy eSign is its own toggleable app (`Ky ket` in Vietnamese / `eSign` in English, stored with `Ký kết` in UI copy) in the app switcher under per-org module enablement ([ADR-0031](../adr/0031-module-enablement.md), [ADR-0053](../adr/0053-per-org-app-enablement.md)). **Vy** (`gm`, Ludy's cross-app coworker and assistant per [DESIGN.md](../../DESIGN.md) section 1.1) reads uploaded PDFs, proposes signature/initial/date/text field placements, and summarizes key or risky clauses through the `packages/agent` budget meter. Core signing works identically when AI is off, and a human explicitly reviews fields and triggers every send.
3. **Slice 1 boundary:** Upload PDF, place fields (with Vy proposals), send signing links via copyable Zalo/chat URL or transactional email for 1 or N signers (parallel or sequential routing), complete signing on a public mobile-friendly page (`/-/sign#<token>`, `Referrer-Policy: no-referrer`, single-use replay rejection, optional email OTP, and **no mandatory third-party CAPTCHA** per Decision `#203`), and export the sealed PDF + audit certificate stored via [ADR-0013](../adr/0013-evidence-storage-and-integrity.md). Reusable templates and Engage quote ([ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md)) / HR labor contract handoffs are deferred to Slice 2.

### Slice 2 Decisions (JOY, 2026-11-17)

1. **A1 - Direct Signing Links (`/-/sign/d#<token>`) on 1-signer templates:** Orgs can enable a shareable public direct signing link `/-/sign/d#<token>` on a 1-signer template (`crove_sign.template_direct_link`, `MACHINERY` table storing `token_sha256` only; zero plaintext token stored). Recipients open `/-/sign/d#<token>` to load template metadata (`POST /api/sign/direct/view`) and the template PDF (`POST /api/sign/direct/pdf`), optionally verify a 6-digit email OTP (`POST /api/sign/direct/otp/request`, `POST /api/sign/direct/otp/verify`), and start a self-service signing session (`POST /api/sign/direct/start`) that materializes an envelope + signer from the template and returns a single-use submit token without storing any plaintext token. Protected by per-IP and per-token/email rate limits, `org_app_on(org_id, 'sign')` + entitlement opaque `404`, `Referrer-Policy: no-referrer`, and zero mandatory CAPTCHA (`#203`).
2. **A2 - Template Roles (`Signer` / `Approver` / `CC`), Dedicated Approval UI & Sealed Email Attachments:** Templates and envelopes support three distinct recipient role kinds (`signer_role IN ('signer', 'approver', 'cc')`): `Signer` (requires signature/input fields), `Approver` (dedicated lightweight approval ceremony UI to approve or decline without drawing a signature), and `CC` (view-only recipient notified upon completion with zero fields or signing turn). Upon completion, [ADR-0034](../adr/0034-outbound-email.md) notification emails attach the SHA-256 sealed PDF and Audit Certificate PDF when within a strict attachment size cap, falling back cleanly to portal download links when oversized.
3. **A3 - Deterministic PDF Text Tags (`crove-extract`) & Matching Audit Certificate Page Size:** Support deterministic placeholder text tags embedded inside uploaded PDFs (`{{signature, r1}}`, `{{date, r1}}`, `{{text, r1}}`, mapped to template/signer roles such as `r1`), parsed strictly inside the isolated `crove-extract` sandbox ([ADR-0018](../adr/0018-untrusted-content.md)) with 100% AI-off parity (zero LLM calls needed). Additionally, `crove-extract` `pdf_seal` sizes the appended Audit Certificate summary page to match the dimensions of the document's last page rather than hardcoding A4.
4. **A4 - Strict Visibility on `hr_contract` Envelopes (`source_kind = 'hr_contract'`):** Envelopes linked to HR labor contracts (`source_kind = 'hr_contract'`) enforce strict visibility limited to `owner`, `admin`, and the envelope's `created_by` creator across list/detail queries, commands, and file download gates, aligning with Ludy's salary/HR confidentiality boundary so other members with `sign` access cannot view or download another employee's HR contract envelope.

## Executive Decision (JOY, 2026-11-17)

- **Bilingual app name & public landing page:** Per owner decision on `2026-11-17` (superseding the `Ký kết` switcher label in Decision 2 above), the product category and app name is **Ludy eSign** across both Vietnamese and English (matching **Ludy Engage** and **Ludy AI**), with app switcher label `eSign`, menu header `{brand} eSign`, and public marketing page `ludy.vn/esign` (`enRoute: '/en/esign'`). Inner screen and page titles stay in Vietnamese (`Hồ sơ ký`, `Xác minh tệp`, `Ký kết tài liệu`).

### Slice 3 & Slice 4 Decisions (JOY, 2026-11-19)

Per owner instruction on `2026-11-19` informed by the global, Vietnam SME, and AI-native competitive benchmark in [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md) ([#3810](https://github.com/DOS/Ludy/issues/3810)), Ludy eSign proceeds non-stop through **Slice 3** (cross-suite handoffs & proactive Vy `Hôm nay` surfacing) and **Slice 4** (everyday operational parity, Vietnam `ký nháy` / `đóng dấu` essentials, and AI-native agreement lifecycle), split into 9 end-to-end vertical slices (`M3 Paid pilot` / `priority:P2`, detailed in section 8):

1. **Slice 3 - Suite Handoffs & Proactive Vy `Hôm nay` (`#3811`, `#3812`, `#3813`):**
   - **Slice 3a ([#3811](https://github.com/DOS/Ludy/issues/3811)) - Shared Meeting Minutes -> eSign:** one-click `Ký xác nhận qua eSign` from explicitly shared meeting minutes in `Ludy Notes -> Cuộc họp` (`source_kind = 'meeting_minutes'`, `source_id = meeting.id`, zero cross-module hard FKs), enforcing strict [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) / [ADR-0049](../adr/0049-member-scoped-vy.md) reader-scoped confidentiality (`404` zero-existence-oracle parity for non-readers, including `owner`/`admin` on attendees-only meetings where they were not shared).
   - **Slice 3b ([#3812](https://github.com/DOS/Ludy/issues/3812)) - Project Acceptance Minutes -> eSign -> Finance Invoice Draft:** one-click `Lập biên bản nghiệm thu` (`source_kind = 'project_acceptance'`, `source_id = project.id`) from `Ludy Dự án`, optional metered Vy deliverable bullet draft (`sign.acceptance_draft`, 100% deterministic completed-task table fallback when AI is off), and a one-click [ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md) browser-carried handoff from a sealed acceptance envelope into a `Ludy Kế toán` sales invoice draft.
   - **Slice 3c ([#3813](https://github.com/DOS/Ludy/issues/3813)) - Vy `Hôm nay` Alerts & Single 24h Pre-Expiry Reminder:** deterministic surfacing (zero LLM cost) of pending envelopes expiring within 48h and unacknowledged declined envelopes on Vy's `Hôm nay` (`Today`) screen respecting `hr_contract` / `meeting_minutes` visibility and `org_app_on(org_id, 'sign')`, plus at most one automatic 24h pre-expiry reminder email (`auto_remind_before_expiry`, `pre_expiry_reminded_at`) to pending/viewed `email`-mode signers.
2. **Slice 4 - Everyday Operational Parity, Vietnam SME Essentials & AI-Native Lifecycle (`#3817` - `#3822`):**
   - **Slice 4a ([#3817](https://github.com/DOS/Ludy/issues/3817)) - Company/Title Stamp, Saved Signatures & 1-Click Initial-All-Pages:** corporate/title red `stamp` field (`field_type = 'stamp'`, validated PNG `<= 256 KB` sealed by `crove-extract`), saved member signatures/initials and org stamps (`crove_sign.member_signature`, `crove_sign.org_stamp` with `owner`/`admin` RBAC), and 1-click `Ký nháy tất cả các trang` placing aligned `initial` boxes across pages `1..N-1`.
   - **Slice 4b ([#3818](https://github.com/DOS/Ludy/issues/3818)) - Structured `dropdown` / `radio` Fields & Verified Signer Attachments:** bounded option lists (`options_json`, `<= 50` options, Vietnamese diacritics + `{{dropdown, r1, ...}}` tags in `crove-extract`) and verified signer supporting attachments (`field_type = 'attachment'`, `CCCD` / `Giấy ĐKKD` / `Giấy ủy quyền`, magic-byte checked `<= 10 MB` PDF/PNG/JPEG stored in `crove_kernel.file` `source = 'sign_attachment'` with SHA-256 recorded in `signing_event` and the Audit Certificate).
   - **Slice 4c ([#3819](https://github.com/DOS/Ludy/issues/3819)) - In-Flight Recipient Correction & Audited Signer Delegation:** `sign.signer.correct_recipient` fixing an unsigned recipient's name/email/phone/delivery mode on `sent`/`partially_signed` envelopes without voiding completed signers (atomically revoking old tokens/OTPs and logging `signer_corrected`), plus opt-in `allow_delegation` (`POST /api/sign/delegate`, capped `<= 2` per signer against mail relay, logging `delegated_from_name`/`delegated_from_email` and `signer_delegated`).
   - **Slice 4d ([#3820](https://github.com/DOS/Ludy/issues/3820)) - In-Person Host Signing & Self-Service Public Template Hub:** audited face-to-face signing ceremony (`Ký trực tiếp tại quầy`, recording `host_user_id` and `in_person_signed` while isolating device navigation onto `/-/sign#<token>` so tenant screens and session cookies are never exposed) and an opt-in zero-CAPTCHA public template directory (`/-/sign/p/$orgSlug` via `listed_on_public_hub = true`, opaque `404` when `sign` is off).
   - **Slice 4e ([#3821](https://github.com/DOS/Ludy/issues/3821)) - Post-Signature AI Obligation & Renewal Tracker:** `crove_sign.envelope_obligation` storing human-confirmed or manually entered dates, `contract_value NUMERIC(20,4)` + `currency` (strict decimal strings via `@ludy/l10n-vn`), `renewal_notice_days`, `auto_renew`, and milestone obligations; metered Vy extraction (`sign.obligation_extract`, `tools: []`, deterministic `{ pageNumber, quoteExcerpt }` verification, 100% manual when AI is off); `Sắp gia hạn / Nghĩa vụ` filter tab; and deterministic Vy `Hôm nay` alerts (`<= 30` days renewal notice window and overdue obligations).
   - **Slice 4f ([#3822](https://github.com/DOS/Ludy/issues/3822)) - Sender-Approved Counterparty Summary, PDF Version Diff & Vietnamese Starter Contract Drafter:** opt-in `share_summary_with_signers = true` publishing the sender-reviewed page-cited summary onto `/-/sign` (zero unauthenticated public LLM calls), deterministic PDF text diff (`So sánh bản sửa đổi`) + optional metered Vy risk delta (`sign.version_diff`), and built-in Vietnamese/bilingual SME starter templates (`NDA 2 chiều`, `Hợp đồng dịch vụ`, `Biên bản nghiệm thu`, `Biên bản thanh lý`, `Hợp đồng cộng tác viên`) rendering tagged A4 PDFs offline + optional metered Vy clause customization (`sign.contract_draft`).
3. **Explicit Icebox / Out-of-Scope Gate ([scope.md](../product/scope.md)):** high-volume bulk spam/marketing blasts (`> 200` recipients/batch or `> 1,000`/24h, drip campaigns, ZNS/SMS blasts; bounded SME bulk send `<= 200`/batch later shipped in Slice 8), Salesforce/Workday/Coupa connectors, Microsoft Word desktop COM add-ins, multi-department legal playbook orchestration builders, SAML/SCIM signer SSO, white-label agency consoles, and local OS USB PKI token drivers remain out of scope.

### Slice 5 Decisions (JOY, 2026-11-22)

Per owner instruction on `2026-11-22` grounded in the 2025-2026 Vietnam statutory compliance review ([esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md), [#4437](https://github.com/DOS/Ludy/issues/4437)) and the OPC/SME scope gate ([scope.md](../product/scope.md)), Ludy eSign executes **Slice 5** across 7 vertical issues (`M3 Paid pilot` / `priority:P2`, detailed in section 8):

1. **Legal & Regulatory Baseline ([#4437](https://github.com/DOS/Ludy/issues/4437), [esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md)):**
   - **Standard B2B application software vs licensed Trust Service / CeCA:** under Law `20/2023/QH15` (`Art. 4.2`, `Art. 22.4`, `Art. 34-36`), Decree `23/2025/ND-CP` (eff. `2025-04-10`), and Law on E-Commerce `122/2025/QH15` & Decree `248/2026/ND-CP` (eff. `2026-07-01`, superseding Decree `85/2021/ND-CP`; Arts. 41-44 CeCA & Arts. 23-24/31 direct checkout notification, refreshed in [#9931](https://github.com/DOS/Ludy/issues/9931)), Ludy operates as B2B Business OS software providing `Art. 22.4` electronic confirmation + SHA-256 Audit Certificates and integrating licensed public CAs (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign` via `@ludy/sign`) without issuing certificates, TSA timestamps, or statutory data-message attestations of its own (requiring zero 10B VND TSP deposit or CeCA sublicense, never filing `online.gov.vn` CeCA registration, and never marketing Ludy as a licensed TSP or CeCA).
   - **Honest `Decree 337/2025/ND-CP` HR labor contract boundary (`#4439`):** because statutory electronic labor contracts (eff. `2026-01-01`) require bilateral CA digital signatures + TSA timestamp + qualified `eContract` authentication + `VNeID`/CCCD identification + 24-hour submission to the Ministry of Home Affairs (`Bộ Nội vụ`) national platform for a national eContract ID, Ludy renders an explicit compliance banner on `hr_contract` envelopes and keeps formal [#62](https://github.com/DOS/Ludy/issues/62) legal counsel sign-off as an owner gate before paid pilot launch.
2. **Step 0 Invariant Pre-Registration ([#4438](https://github.com/DOS/Ludy/issues/4438)):** pre-registers all 6 upcoming `crove_sign` tables in `rls-matrix.db.test.ts` (`crove_sign.{webhook,webhook_delivery,api_key}` in `MACHINERY` + `PENDING_TABLES`, and `crove_sign.{playbook_rule,playbook_check,kyc_check}` with tenant row factories + `PENDING_TABLES`), all 6 `/api/v1/sign/*` routes in `route-coverage.test.ts` and `app-gate-routes.test.ts`, the 4 optional `SIGN_READS` MCP tools in `mcp-scope.db.test.ts`, and `PENDING_SIGN_HOOK = ['sign.hook.record']` in `app-gate-keeping.test.ts` so Slices `5b`-`5e` can merge independently while `Invariant suite (from base)` runs `main`'s suite.
3. **Slices `5a`-`5e` Functional & Security Decisions:**
   - **Slice 5a ([#4439](https://github.com/DOS/Ludy/issues/4439)) - `Decree 337/2025/ND-CP` HR Notice & Permission-Scoped Contract Vault Q&A:** zero new DB tables; adds the bilingual `Decree 337/2025/ND-CP` notice on `hr_contract` envelopes plus `sign.vault.search` (100% deterministic SQL/keyword search when AI is off) and metered Vy Q&A (`'sign.vault_qa'`, `tools: []`, verified `{ envelopeId, title, pageNumber, quoteExcerpt }` citations) strictly filtered by caller permissions, `hr_contract` (`owner`/`admin`/`created_by`), and [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) `meeting_minutes` reader visibility.
   - **Slice 5b ([#4440](https://github.com/DOS/Ludy/issues/4440)) - Signed HMAC Outbound Webhooks:** `MACHINERY` tables `crove_sign.webhook` + `crove_sign.webhook_delivery` (definer-only, `ENABLE ROW LEVEL SECURITY`, zero login-role grants, `SECURITY DEFINER` SQL functions with `SET search_path = pg_catalog, pg_temp`) reusing `postSigned` (`mcp-wake.ts`), `CredentialBroker` dual-secret 24h rotation (`whsec_` generated and sealed at the HTTP/RPC edge so `Runtime.execute()` commands need zero `noIdempotency: true`), `assertWakeHostPublic` SSRF defense, the two-stage sweep/deliver worker pattern (`sign-hook-sweep` `QUEUE_EGRESS: 'none'` -> `sign-hook-deliver` `QUEUE_EGRESS: ['tenant_url']`), and `sign.hook.record` (`runsWhenOff: true`). Payloads carry minimal non-PII status metadata only and **strictly exclude `hr_contract` and `meeting_minutes` envelopes**.
   - **Slice 5c ([#4441](https://github.com/DOS/Ludy/issues/4441)) - Read-Only MCP Tools (`ludy.read`) & Scoped `/api/v1/sign/*` External REST API:** 4 read-only MCP tools (`ludy_sign_envelopes_list`, `ludy_sign_envelope_get`, `ludy_sign_renewals_list`, `ludy_sign_templates_list`) under `ludy.read` + `MACHINERY` table `crove_sign.api_key` (definer-only, `ENABLE ROW LEVEL SECURITY`, zero login-role grants, `SECURITY DEFINER` SQL functions with `SET search_path = pg_catalog, pg_temp`, `ludy_sk_` generated at the edge, `key_sha256` only, zero `noIdempotency: true`, scopes `'sign:read'` and `'sign:draft'`) powering 6 `/api/v1/sign/*` endpoints where `POST /api/v1/sign/envelopes/from-template` creates **`draft` envelopes only** (never auto-sends or returns signing tokens, and strictly excludes `hr_contract` and `meeting_minutes` envelopes).
   - **Slice 5d ([#4442](https://github.com/DOS/Ludy/issues/4442)) - SME Contract Playbook Checklist & Cited Redlines:** `crove_sign.playbook_rule` (shipping 6 editable Vietnam SME default rules out of the box, including Commercial Law `2005` `Art. 301` `<= 8%` penalty cap) + `crove_sign.playbook_check`, backed by metered Vy review (`'sign.playbook_check'`, `tools: []`, verified `{ pageNumber, quoteExcerpt }` + copyable redline suggestions) with 100% deterministic rule/keyword + manual toggle fallback when AI is off.
   - **Slice 5e ([#4443](https://github.com/DOS/Ludy/issues/4443)) - Sender-Side Signer KYC Attachment Check:** `crove_sign.kyc_check` (`PERSONAL_DATA_COLUMNS` `handling: 'erase'` under PDPL `Law 91/2025/QH15`) checking Slice 4b `'attachment'` uploads (`CCCD`, `Giấy ĐKKD`, `Giấy ủy quyền`) via deterministic `crove-extract` PDF text/metadata checks + manual confirmation when AI is off, and optional workspace-member metered Vy check (`'sign.kyc_check'`, `tools: []`, zero public LLM calls, human confirms match/mismatch).

### Meeting-Minutes Lifecycle & Reader Scope Decision (JOY, 2026-11-24, [#4531](https://github.com/DOS/Ludy/issues/4531))

Separates legal records from unsigned drafts and in-flight packets for `source_kind = 'meeting_minutes'` ([ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md)):
- **Signed / completed `meeting_minutes` envelopes (`status = 'completed'`):** remain legal records under eSign's retention policy and are never deleted or retroactively hidden on meeting deletion or `text_retention_date` expiry.
- **Unsigned / in-flight `meeting_minutes` envelopes:** follow active meeting reader scope even for `created_by` (losing access if removed from `meeting_reader` or demoted to `viewer`) and are voided and erased when the meeting is deleted or its text retention expires.

### Wave 34B Decisions: Opt-In `sign:send` REST API & Embedded Signing CSP (JOY, 2026-12-18, [#9929](https://github.com/DOS/Ludy/issues/9929), [#9930](https://github.com/DOS/Ludy/issues/9930))

Owner Decision (JOY, `2026-12-18`, Wave 34 Option 1 approved via popup), amending the Slice 5c (`/api/v1/sign/*`) and public `/-/sign` CSP baseline for Gap `A7`:
1. **Opt-in `sign:send` REST API (`POST /api/v1/sign/envelopes/:id/send`, Gap `A7`):** Disabled by default (`api_direct_send_enabled = false`). Requires explicit org `owner`/`admin` opt-in plus fresh MFA step-up when minting a `sign:send` API key, enforces a `10/min` per-key rate limit, strictly excludes `hr_contract` and `meeting_minutes` envelopes, and keeps `POST /api/v1/sign/envelopes/from-template` draft-only (`status = 'draft'`) for human-in-the-loop workflows.
2. **Opt-in Embedded Signing (`/-/sign?embed=1&org=<orgSlug>`, Gap `A7`):** Disabled by default (`embed_enabled = false`). Relaxes CSP `frame-ancestors` strictly to validated org HTTPS origins (`embed_allowed_origins`, max `10` origins, no wildcards or paths, matching Projects Roadmap `?embed=1` and Email `/-/f/:form?embed=1`), while default hosted `/-/sign` and all `/api/sign/*` endpoints ALWAYS keep `frame-ancestors 'none'`.

### Wave 35 Decisions (JOY, 2026-12-19 - Option 1 approved via popup, [#10244](https://github.com/DOS/Ludy/issues/10244))

Owner Decision (JOY, `2026-12-19`, Wave 35 Option 1 approved via popup), authorizing the final two Bucket A competitor parity gaps (`A6` and `A10`) to reach `10/10` parity while preserving `$0` self-host defaults:
1. **A6 (Slice 101, [#10245](https://github.com/DOS/Ludy/issues/10245)) - Google Drive PDF/`.docx`/Docs Import:** Reuses Ludy's ADR-0025 narrow `drive.file` Google Picker (`apps/app/src/lib/google-picker.ts`, zero browser token persistence, zero CSP widening, hidden automatically when deployment has no Google Picker keys -> `$0` self-host parity).
2. **A10 (Slice 102, [#10246](https://github.com/DOS/Ludy/issues/10246) / [#10247](https://github.com/DOS/Ludy/issues/10247)) - Opt-In Transactional Zalo ZNS & BYO SMS OTP / Signer Push:** Strictly disabled by default (`$0` self-host parity). Covers 1-to-1 transactional 6-digit OTP and signing invites/reminders (never bulk/marketing blasts, which remain out of scope): (a) **Zalo ZNS** reusing `channels.publishers.zalo_oa.sendZnsTemplate`, fixed Zalo-approved templates (never AI text), monthly VND spend cap (`NUMERIC(20,4)`), and `retryLimit: 0`; and (b) **BYO SMS HTTP Webhook** with SSRF-guarded HTTPS URL (`assertWakeHostPublic`), `CredentialBroker`-sealed secret, and monthly SMS cap. Requires human `owner`/`admin` + fresh MFA step-up to configure, proven VN mobile + PDPL consent, and strict exclusion of `hr_contract` and `meeting_minutes`.

### Wave 37 Decisions (JOY, 2026-12-21, [#11262](https://github.com/DOS/Ludy/issues/11262))

Owner Decision (JOY, `2026-12-21`), authorizing **Wave 37 (Slices 103-106)** across four vertical tracks while strictly preserving `$0` AGPL self-host defaults, zero mandatory external dependencies, `100%` AI-off parity, and human approval on sends:
1. **37A (Slice 103, [#11263](https://github.com/DOS/Ludy/issues/11263) + 37A-2) - Offline Vietnam SME Starter Templates & Opt-In External Template Catalog Adapter:**
   - **37A-1:** Ships `10` curated offline Vietnam SME starter contract templates (`$0` self-host, zero external calls) with pre-placed fields and `{{variables}}` installable in one click, plus optional metered `Vy` variable pre-fill and blank-clause check (`100%` AI-off parity).
   - **37A-2:** Adds an opt-in, open-standard External Template Catalog adapter (`ludy_sign.template_catalog_source`, disabled by default, `$0` self-host) ready for `luat.app` or any compliant HTTPS catalog over SSRF-guarded HTTPS, pulling only static template definitions while keeping `100%` of customer data, variables, and signed documents inside Ludy.
2. **37B (Slice 104, [#11264](https://github.com/DOS/Ludy/issues/11264)) - Self-Service Intake-to-Sign Direct Link:** Adds an optional structured intake form schema (`intake_schema_json`) on `ludy_sign.template_direct_link` so counterparties fill company/contract fields (company name, tax code, billing address, representative, custom `{{variables}}`) on a mobile-friendly page, deterministically merge variables into the template/PDF before signing, and flow directly into signing, `pricing_table` selection, and VietQR/Tingee deposit in a single link.
3. **37C (Slice 105) - Privacy-Preserving Page-by-Page Signer Engagement Telemetry:** Adds `ludy_sign.signer_page_view` and passcode-gated `SECURITY DEFINER` RPC `ludy_sign.public_record_page_engagement(text, integer, integer)` (enforcing `org_app_on(org_id, 'sign')` and signer token/passcode validation, storing bounded per-page view counts and dwell time without tracking PII or third-party scripts), paired with metered `Vy` follow-up suggestions (`100%` AI-off parity).
4. **37D (Slice 106) - Opt-In BYO PDF Document Sealing Certificate & MISA eSign 2FA OTP (`122`):** Adds opt-in BYO PDF document sealing configuration (`ludy_sign.org_seal_config`, disabled by default, configured by `owner`/`admin` with fresh MFA) supporting PKCS#12 or CSC Cloud HSM API for Adobe AATL green-check sealing while preserving the `$0` self-signed SHA-256 default, plus the MISA eSign 2FA OTP (`122`) confirmation flow and metered `Vy` certificate expiry/status guidance (`100%` AI-off parity).

### Wave 38 Decisions (JOY, 2026-12-22, [#11870](https://github.com/DOS/Ludy/issues/11870)-[#11874](https://github.com/DOS/Ludy/issues/11874))

Owner Decision (JOY, `2026-12-22`), authorizing **Wave 38 (Slices 107-111)** across five vertical tracks while preserving `$0` AGPL self-host defaults, zero mandatory paid dependencies, `100%` AI-off parity, and human approval on every send, revision, and cancellation:
1. **38A (Slice 107, [#11870](https://github.com/DOS/Ludy/issues/11870)) - Developer Embed & Webhook Verification Kit:** Zero-dependency TypeScript helpers in `@ludy/sign` for origin-checked embedded signing iframe events (`postMessage`) and constant-time HMAC webhook verification (`Ludy-Signature` with replay window), a collapsible copy-paste Developer Quickstart panel in eSign Settings (zero secrets exposed), `docs/api/sign-embed-quickstart.md`, and optional metered `Vy` integration error explanations (`100%` AI-off parity).
2. **38B (Slice 108, [#11871](https://github.com/DOS/Ludy/issues/11871)) - Counterparty Clause Change-Request Thread before Signing:** Adds tenant table `ludy_sign.envelope_change_request`, token/passcode-gated `SECURITY DEFINER` RPC `ludy_sign.public_submit_change_request(text, integer, text, text)`, and `POST /api/public/sign/change-request` (2-step invariant pre-registration in Step 0 first) so counterparties can submit bounded plain-text clause notes from the public signing page without declining the envelope, paired with sender resolution (`addressed`/`dismissed`), 1-click "Revise & Resend" (reusing Slice 13 diff), and optional metered `Vy` Playbook impact summaries (`100%` AI-off parity).
3. **38C (Slice 109, [#11872](https://github.com/DOS/Ludy/issues/11872)) - Bulk Send Operations Console:** Upgrades Bulk Send with per-recipient delivery/signing status breakdown and failure reasons, 1-click idempotent "Retry Failed Recipients Only" via `Runtime.execute()`, "Cancel Remaining Pending" with audit event, RFC 4180 formula-safe CSV export, and optional metered `Vy` batch anomaly summaries (`100%` AI-off parity).
4. **38D (Slice 110, [#11873](https://github.com/DOS/Ludy/issues/11873)) - Vietnam Signer Trust Upgrade (Auto-Watermarked CCCD/ID Audit PDF + `Vy` MST Check):** Deterministic purpose-bound visible diagonal watermark (`"Chỉ dùng cho hợp đồng #<mã> trên Ludy - <ngày>"`) on KYC/ID attachment previews embedded into the Audit Dossier PDF (`$0` self-host, zero external API), public signing reassurance badge in VI/EN, and optional sender-side metered `Vy` CCCD/MST consistency check before countersign (never on public routes, zero auto-mutation, excluding `hr_contract` and `meeting_minutes`).
5. **38E (Slice 111, [#11874](https://github.com/DOS/Ludy/issues/11874)) - Wave 37 Real-World QA & 375px Mobile Polish + MISA Live-Signing Runbook:** Focused QA, `375px` mobile layout, `44px` tap target, keyboard accessibility, and VI/EN copy polish across Wave 37A-37D screens with regression tests, plus `docs/runbooks/sign-misa-live-test.md` (zero secrets) preparing live MISA eSign verification once [#62](https://github.com/DOS/Ludy/issues/62) legal sign-off unlocks.

### Wave 39 Summary (Slices 112-116, [#12006](https://github.com/DOS/Ludy/issues/12006)-[#12010](https://github.com/DOS/Ludy/issues/12010), Merged to `dev`, `ready-for-prod`)

1. **39A (Slice 112, [#12006](https://github.com/DOS/Ludy/issues/12006)) - Guided Required-Field Progress Pill & Jump-Nav on `/-/sign` & `/-/sign/d`:** Sticky progress pill and 1-tap next-required-field jump navigation on public signing ceremonies.
2. **39B (Slice 113, [#12007](https://github.com/DOS/Ludy/issues/12007)) - Contract Renewal Register CSV (Excel) & Calendar (`.ics`) 1-Click Export:** Formula-safe UTF-8 CSV and `.ics` calendar export for upcoming contract renewals.
3. **39C (Slice 114, [#12008](https://github.com/DOS/Ludy/issues/12008)) - 1-Click Save Envelope as Reusable Template (PII-Stripped) & Recent Strip:** Saves a completed or sent envelope as a clean reusable template with signer PII stripped, plus a recent-templates strip.
4. **39D (Slice 115, [#12009](https://github.com/DOS/Ludy/issues/12009)) - Multi-Party Zalo Group Safe Progress Update & Per-Signer Follow-Up Helper:** Copy-ready Zalo group progress updates (zero signing links or PII leaked) and per-signer follow-up helpers.
5. **39E (Slice 116, [#12010](https://github.com/DOS/Ludy/issues/12010)) - Offline Verification QR Code on Printable Handover Slip & `/sign/verify#sha256` Pre-Fill:** Offline-generated QR code on the printable handover slip that pre-fills `/sign/verify#sha256` for instant tamper verification.

### Wave 40 Summary (Slices 117-121, [#12132](https://github.com/DOS/Ludy/issues/12132), [#12134](https://github.com/DOS/Ludy/issues/12134)-[#12137](https://github.com/DOS/Ludy/issues/12137), Merged to `dev`, `ready-for-prod`)

1. **40A (Slice 117, [#12132](https://github.com/DOS/Ludy/issues/12132)) - Envelope List Operational Quick-View Filter Chips & URL Sync:** One-click operational filter chips (`Chờ khách ký`, `Quá hạn >48h`, `Có góp ý sửa`, `Chờ thu cọc`, `Sắp hết hạn`) synced with URL query params.
2. **40B (Slice 118, [#12134](https://github.com/DOS/Ludy/issues/12134)) - Prepare Studio Keyboard Shortcuts & Multi-Field Align Toolbar:** `Ctrl/Cmd+D` duplicate and Arrow Nudge keyboard shortcuts plus multi-field alignment toolbar (`Align Left`, `Align Top`, `Match Width`).
3. **40C (Slice 119, [#12135](https://github.com/DOS/Ludy/issues/12135)) - External Signer Post-Sign Printable Receipt Card & Multi-Party Next-Step Clarity:** Printable post-sign receipt card and multi-party next-step guidance on `/-/sign` and `/-/sign/d` with zero token exposure.
4. **40D (Slice 120, [#12136](https://github.com/DOS/Ludy/issues/12136)) - Monthly Contract Value & Deposit Rollup Strip:** Per-currency `decimal.js` monthly contract value and deposit rollup strip on the envelopes screen, strictly excluding `hr_contract`.
5. **40E (Slice 121, [#12137](https://github.com/DOS/Ludy/issues/12137)) - Wave 38 & Wave 39 Regression & `375px` Mobile Polish QA Suite:** End-to-end UI regression and `375px` mobile polish test coverage in `apps/app/test/sign-wave38-39-qa.test.tsx`.

---

## 1. OPC/SME Fit & Competitor Benchmark

### 1.1 Monthly Vietnam OPC/SME Workflows

A one-person company (OPC) or small business (SME) in Vietnam executes recurring agreements at least monthly that get stuck in print-sign-scan or unverified Messenger/Zalo file exchanges:

- **Commercial agreements & NDAs:** service contracts, consulting retainers, agency SOWs, software implementation agreements, and confidentiality letters sent to B2B clients.
- **Delivery & acceptance minutes (`bien ban nghiem thu` / milestone sign-off):** closing deliverables so Finance can issue an e-invoice and recognize revenue cleanly.
- **Vendor, landlord & partner agreements:** office leases, supplier price lists, freelancer agreements.
- **Internal HR & onboarding docs (Slice 2 bridge):** offer letters, probation confirmations, NDA addenda, and labor contract addenda.

### 1.2 Scope Gate ([scope.md](../product/scope.md))

| Gate check | How Ludy eSign (`sign`) satisfies it |
| :--- | :--- |
| **Fit (monthly OPC/SME task)** | Targets day-to-day B2B/vendor agreements with 1 to 5 signers plus bounded SME batch sends (`<= 200` recipients/batch, Slice 8). Enterprise features (multi-entity PKI consoles, SAML signer gates, agency white-label portals, high-volume bulk spam/drip blasts) stay out of scope / Icebox. |
| **Smallest useful slice** | Works on `docker compose up` out of the box with zero external API keys, CA tokens, or paid quotas. One user can upload a PDF, drop a signature box, copy a Zalo link or send an email, collect signatures, and download a SHA-256 sealed PDF + audit certificate. |
| **AI part named & gated** | `Vy` (`gm`) powers **`19` metered features** (`packages/agent/src/meter.ts`, `withAiScope`, `metered()`) across field placement, clause summaries, acceptance drafts, obligation extraction, diffs, templates, Vault Q&A, playbook, KYC, packet consistency, CRM prefill, addenda, formulas, post-seal cash drafts, audit readiness, negotiation replies, bulk column checks (`sign.bulk_list_check`), pre-send approval briefs (`sign.approval_brief`), and invite copy (`sign.invite_draft`). Every proposal carries a tainted `"De xuat"` mark; a person approves placement and triggers sends; manual signing works 100% with AI disabled. |
| **Proportionate security** | Fragment URL tokens (`/-/sign#<token>`) with `Referrer-Policy: no-referrer`, SHA-256 hashed tokens/OTPs, atomic single-use replay rejection, `crove-extract` untrusted PDF isolation ([ADR-0018](../adr/0018-untrusted-content.md)), and per-IP/token rate limiting without CAPTCHA gates that break self-hosting or E2E tests (`#203`). |

### 1.3 Competitor Benchmark ([competitors.md](../product/competitors.md), full 24-capability v23 matrix & honest gap analysis: [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md), [Vietnamese summary](../research/esign-competitors-and-ai-2026.vi.md))

| Dimension | Documenso (`AGPL` OSS) | DocuSign (`+ IAM / Iris`) | SignNow / eSign.com | MISA AMIS WeSign + eSign / VN CAs | PandaDoc / DocuSeal | Ludy eSign (Production `5f4ca439af` LIVE: Waves 1-38 / Batch 92; Waves 39-40 Slices `112-121` on `dev`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **2026 Pricing & Licensing** | Free `5` docs; Cloud `$25-$250/mo`; CE `AGPL` OSS (`$0`); paid BE/EE self-host | Personal `~$11/mo`; Standard/Pro `~$25-$45`; IAM `~$45-$80+/user/mo` | SignNow `$8-$30/u/mo` + API; eSign.com Free / `$29.99/mo` | **WeSign `1M VND/yr`** + `1.95M-54.55M` packs; **MISA eSign `500K` + `1.35M/yr`** (`~4.8-5M` yr1); FPT/VNPT/Viettel volume packs | PandaDoc `$0`/`$19`/`$49/seat/mo`; DocuSeal Free / Pro `$20/u` (`+$0.20`/API doc) | **`$0` seat fee (`AGPL-3.0`)** self-host; Cloud coming soon |
| **Self-host `docker compose up`** | Yes (`AGPL-3.0` CE; BE/EE paid) | No (SaaS only) | No (SaaS only) | No (VN SaaS / Cloud) | Partial (DocuSeal OSS free, Pro `$20/u`) | **Yes, 100% self-contained** (`AGPL-3.0`, `47` `ludy_sign.*` tables LIVE on Production `5f4ca439af`) |
| **UX Studio, Zalo / QR / Branding** | Simpler placer; Platform `$250/mo` white-label | Gold-standard 3-pane studio + tour + SMS/WhatsApp | Compact 3-pane (`Snapping`, `Me Fill Out Now`, `Image` + Contact tiles) | Email / Zalo ZNS / SMS + eKYC | Interactive web editor + paid branding | **3-pane Prepare Studio (`87`/`89`), Self-Sign (`88`), Dry-Run Preview (`83`), Zalo OA + PIN (`28`), Counter QR Kiosk (`14`/`35`/`51`), custom branding (`10`)** |
| **`.docx`, Pricing Tables, Bulk Send & Approvals** | LibreOffice `.docx`; single-doc templates | `.docx` + Document Generation + bulk + approvals + formulas | SignNow bulk + conditional + groups; eSign.com lightweight | Word -> PDF + template merge + bulk + multi-stage approval | `.docx` + CRM merge + pricing tables w/ optional add-ons + bulk | **Pure-JS `.docx`, `1-5` file bundles, CRM merge, CSV/XLSX Bulk Send (`<= 200`/batch), `1-5` pre-send approvals, `pricing_table` + server `decimal.js` formulas** |
| **Deposit / Installments at signing** | No | Business Pro payment collection | SignNow Business Premium+ payments | Separate billing/ERP | Stripe payments | **36-bank automatic VietQR (`#6757`) + Tingee Dynamic QR / Payment Link / VA auto-tracking (`#9532` + `#9534` LIVE in `v0.3.76`) + multi-installment schedules (`30`/`36`) + Finance/CRM cash bridge** |
| **Tamper-evident sealing, Open Hash Anchor & VN CA** | PDF flattening + CSC/X.509 | Cloud audit + PAdES + Notary RON | Cloud audit | Live VN Public CAs + Decree `337/2025` Ministry sync | Cloud audit / EU QES | **SHA-256 + `ký nháy`/`stamp`/`KYC` + Audit Dossier ZIP + Open Hash Anchor (`ADR-0069` Phase 1 LIVE; DOS Chain in Ludy Cloud); VN CAs gated `#62`** |
| **AI coworker & Lifecycle** | Limited AI (~3 req/m) + MCP | Paid **Iris** / **Agent Studio** (`$45-$80+/mo`) | Minimal CLM / basic AI | Basic templates/OCR | AI Document Assistant + beta MCP | **`28` metered `Vy` features (`100%` AI-off parity), Vault FTS, Playbook, redline diff, Clause Q&A, scheduled send (`81`-`82`), renewal/addendum chains** |

---

## 2. Data Model (`crove_sign`)

All tables live in a dedicated PostgreSQL schema `crove_sign`, enforcing Ludy kernel standards ([crove-os-kernel.md](crove-os-kernel.md) section 6, [AGENTS.md](../../AGENTS.md)):

- Every tenant table carries `org_id UUID NOT NULL`, `PRIMARY KEY (org_id, id)`, RLS via `crove_kernel.apply_tenant_rls('crove_sign', '<table>')`, and `updated_at` trigger via `crove_kernel.set_updated_at()`.
- Every SQL function sets `search_path = pg_catalog, pg_temp`.
- No cross-module foreign keys: references to `crove_kernel.file` or future Slice 2 Engage quotes / HR contracts store `(source_kind, source_id)` + `ADR-0013` evidence triples, never hard FKs across schemas.
- Money amounts (if optional contract value metadata is added in Slice 2) must use `NUMERIC(20,4)` and decimal strings (`@ludy/l10n-vn`), never JS floating-point numbers.

### 2.1 Slice 1 Tables

#### `crove_sign.envelope`
Represents one signing packet (one uploaded PDF document sent to 1..N signers).

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `title TEXT NOT NULL` (1..200 chars, e.g., `"Hop dong dich vu ABC - Q4/2026"`)
- `subject TEXT` (optional email subject)
- `message TEXT` (optional message shown to signers)
- `status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'partially_signed', 'completed', 'declined', 'voided', 'expired')) DEFAULT 'draft'`
- `routing_mode TEXT NOT NULL CHECK (routing_mode IN ('parallel', 'sequential')) DEFAULT 'parallel'`
- `require_email_otp_default BOOLEAN NOT NULL DEFAULT false`
- `source_kind TEXT NOT NULL CHECK (source_kind IN ('standalone', 'crm_quote', 'hr_contract')) DEFAULT 'standalone'`
- `source_id UUID` (null for standalone; populated by Slice 2 handoffs without FK)
- **Original PDF ([ADR-0013](../adr/0013-evidence-storage-and-integrity.md) triple + file ref):**
  - `source_file_id UUID NOT NULL` (logical ref to `crove_kernel.file`)
  - `source_storage_key TEXT NOT NULL`
  - `source_generation TEXT NOT NULL`
  - `source_sha256 TEXT NOT NULL` (64 lowercase hex chars)
  - `inspect_status TEXT NOT NULL CHECK (inspect_status IN ('pending', 'ready', 'rejected')) DEFAULT 'pending'`
  - `inspect_error TEXT`
  - `page_count INT CHECK (page_count IS NULL OR page_count BETWEEN 1 AND 200)`
  - `page_dimensions_json JSONB` (validated array `[{ page, widthPt, heightPt, rotation }]`)
- **Sealed Evidence Outputs ([ADR-0013](../adr/0013-evidence-storage-and-integrity.md) triples, nullable until sealed):**
  - `seal_status TEXT CHECK (seal_status IN ('pending', 'sealed', 'failed'))`
  - `sealed_file_id UUID`, `sealed_storage_key TEXT`, `sealed_generation TEXT`, `sealed_sha256 TEXT`
  - `certificate_file_id UUID`, `certificate_storage_key TEXT`, `certificate_generation TEXT`, `certificate_sha256 TEXT`
  - `certificate_code TEXT UNIQUE` (short human/public lookup id, e.g., `SIG-2026-XXXXXX`, generated on seal)
- `expires_at TIMESTAMPTZ`
- `sent_at TIMESTAMPTZ`, `completed_at TIMESTAMPTZ`, `voided_at TIMESTAMPTZ`, `void_reason TEXT`
- `created_by UUID NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Indexes: `(org_id, status, updated_at DESC)`, `(org_id, source_kind, source_id) WHERE source_id IS NOT NULL`.

#### `crove_sign.signer`
Each recipient required to sign an envelope.

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `envelope_id UUID NOT NULL`, FK `(org_id, envelope_id) REFERENCES crove_sign.envelope(org_id, id) ON DELETE CASCADE`
- `routing_order INT NOT NULL CHECK (routing_order >= 1) DEFAULT 1`
- `role_label TEXT NOT NULL DEFAULT 'Signer'` (e.g., `"Ben A"`, `"Ben B"`, `"Giam doc"`)
- `name TEXT NOT NULL`
- `email TEXT` (nullable ONLY when `delivery_mode = 'link' AND require_email_otp = false`)
- `phone TEXT` (optional memo for Zalo reference, never drives SMS in Slice 1)
- `delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('link', 'email')) DEFAULT 'link'`
- `require_email_otp BOOLEAN NOT NULL DEFAULT false`
- `status TEXT NOT NULL CHECK (status IN ('waiting', 'pending', 'viewed', 'signed', 'declined')) DEFAULT 'waiting'`
- `declined_reason TEXT`, `declined_at TIMESTAMPTZ`
- `signed_at TIMESTAMPTZ`, `consent_accepted_at TIMESTAMPTZ`
- `signature_kind TEXT CHECK (signature_kind IN ('draw', 'type'))`
- `signature_typed_text TEXT` (bounded <= 120 chars)
- `signer_user_agent TEXT`, `signer_ip_hash TEXT` (salted/HMAC-SHA256 of client IP to avoid raw IP retention while preserving audit correlation)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Constraint: `CHECK ((delivery_mode = 'link' AND NOT require_email_otp) OR (email IS NOT NULL AND length(trim(email)) > 3))`
- Index: `(org_id, envelope_id, routing_order)`.

#### `crove_sign.field`
Placed fields on PDF pages assigned to one signer.

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `envelope_id UUID NOT NULL`
- `signer_id UUID NOT NULL`, FK `(org_id, signer_id) REFERENCES crove_sign.signer(org_id, id) ON DELETE CASCADE`
- `field_type TEXT NOT NULL CHECK (field_type IN ('signature', 'initial', 'date', 'text', 'checkbox'))`
- `label TEXT`
- `page_number INT NOT NULL CHECK (page_number >= 1)`
- Normalized top-left coordinates `[0, 1]` relative to page bounding box (DPI-independent across browser and `pdf-lib`):
  - `x_norm NUMERIC(7,6) NOT NULL CHECK (x_norm >= 0 AND x_norm < 1)`
  - `y_norm NUMERIC(7,6) NOT NULL CHECK (y_norm >= 0 AND y_norm < 1)`
  - `w_norm NUMERIC(7,6) NOT NULL CHECK (w_norm > 0 AND w_norm <= 1)`
  - `h_norm NUMERIC(7,6) NOT NULL CHECK (h_norm > 0 AND h_norm <= 1)`
  - Constraint: `CHECK (x_norm + w_norm <= 1.000001 AND y_norm + h_norm <= 1.000001)`
- `required BOOLEAN NOT NULL DEFAULT true`
- `proposed_by_ai BOOLEAN NOT NULL DEFAULT false`
- `ai_confidence NUMERIC(4,3)`
- Filled values (written once by `sign.public.submit`):
  - `value_text TEXT` (date / text / typed name)
  - `value_checked BOOLEAN`
  - `signature_image_sha256 TEXT`, `signature_storage_key TEXT`, `signature_generation TEXT` (validated bounded PNG <= 256 KB stored via [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) for draw/type rasterization so `crove-extract` seals exact PNGs)
  - `filled_at TIMESTAMPTZ`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Index: `(org_id, envelope_id, page_number)`.

#### `crove_sign.ai_analysis`
Stores Vy's tainted field proposals and clause summaries tied to a specific `source_sha256`.

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `envelope_id UUID NOT NULL`, FK `(org_id, envelope_id) REFERENCES crove_sign.envelope(org_id, id) ON DELETE CASCADE`
- `source_sha256 TEXT NOT NULL`
- `status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'failed', 'dismissed')) DEFAULT 'pending'`
- `proposed_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb`
- `clause_summary_json JSONB`
- `risk_level TEXT CHECK (risk_level IN ('low', 'medium', 'high'))`
- `prompt_version TEXT NOT NULL`, `model_id TEXT`
- `applied_at TIMESTAMPTZ`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`

#### `crove_sign.signing_token`
Hashed single-use access capabilities backing `/-/sign#<token>`.

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `envelope_id UUID NOT NULL`
- `signer_id UUID NOT NULL`, FK `(org_id, signer_id) REFERENCES crove_sign.signer(org_id, id) ON DELETE CASCADE`
- `token_sha256 TEXT NOT NULL UNIQUE` (hex SHA-256 of 32 CSPRNG bytes; **plaintext token is never stored**)
- `expires_at TIMESTAMPTZ NOT NULL`
- `revoked_at TIMESTAMPTZ`
- `used_at TIMESTAMPTZ`
- `last_viewed_at TIMESTAMPTZ`
- `created_by UUID` (null when minted automatically on sequential advance or mail send)
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- **Immutability trigger (`BEFORE UPDATE`):** mirrors `crove_kernel.file_upload` (`org_id`, `envelope_id`, `signer_id`, `token_sha256`, `created_at` cannot change; `used_at` and `revoked_at` can transition from `NULL` to non-null at most once; once `used_at` or `revoked_at` is set, the token cannot be re-activated).

#### `crove_sign.signing_otp`
Short-lived hashed OTP records for signers with `require_email_otp = true`.

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `signer_id UUID NOT NULL`, FK `(org_id, signer_id) REFERENCES crove_sign.signer(org_id, id) ON DELETE CASCADE`
- `signing_token_id UUID NOT NULL`, FK `(org_id, signing_token_id) REFERENCES crove_sign.signing_token(org_id, id) ON DELETE CASCADE`
- `email TEXT NOT NULL`
- `otp_sha256 TEXT` (nullable while mail is in queue; set atomically by `sign.public.otp_mail_data` right at dispatch so neither `pgboss.job` nor `mail_message` stores a plaintext OTP)
- `expires_at TIMESTAMPTZ NOT NULL`
- `attempts INT NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5)`
- `verified_at TIMESTAMPTZ`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Index: `(org_id, signing_token_id, created_at DESC)`.

#### `crove_sign.signing_event`
Append-only, hash-chained audit ledger per envelope (in addition to kernel `crove_kernel.audit_event`).

- `org_id UUID NOT NULL`, `id UUID NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`
- `envelope_id UUID NOT NULL`, FK `(org_id, envelope_id) REFERENCES crove_sign.envelope(org_id, id) ON DELETE CASCADE`
- `signer_id UUID`
- `seq BIGINT NOT NULL CHECK (seq >= 1)`
- `event_type TEXT NOT NULL CHECK (event_type IN ('envelope_created', 'pdf_inspected', 'ai_proposed', 'envelope_sent', 'link_minted', 'link_viewed', 'otp_sent', 'otp_verified', 'otp_failed', 'signer_signed', 'signer_declined', 'envelope_voided', 'envelope_expired', 'envelope_sealed', 'certificate_generated', 'ca_requested', 'ca_completed'))`
- `actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'signer', 'system', 'ai'))`
- `actor_label TEXT NOT NULL`
- `ip_hash TEXT`, `user_agent TEXT`
- `document_sha256 TEXT`
- `prev_event_hash TEXT`
- `event_hash TEXT NOT NULL` (SHA-256 of canonical `prev_event_hash || seq || event_type || occurred_at || document_sha256 || payload_json`)
- `payload_json JSONB NOT NULL DEFAULT '{}'::jsonb`
- `occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()`
- Unique constraint: `UNIQUE (org_id, envelope_id, seq)`
- **Append-only trigger:** `BEFORE UPDATE OR DELETE` raises exception (identical discipline to `crove_kernel.audit_event`), overridden only by explicit org purge cascade if legally allowed.

### 2.2 Slice 2 Reserved Tables (Documented Now, Migrated in Slice 2)

- `crove_sign.template`, `crove_sign.template_role` (`signer_role IN ('signer', 'approver', 'cc')` per `A2`), `crove_sign.template_field`: reusable layouts cloning roles + normalized fields (including coordinates populated deterministically from `{{signature, r1}}` / `{{date, r1}}` / `{{text, r1}}` PDF text tags in `crove-extract` per `A3`) into `crove_sign.envelope`.
- `crove_sign.template_direct_link` (`MACHINERY`): definer-only capability token table backing 1-signer public direct signing links `/-/sign/d#<token>` (`A1`). Stores `token_sha256` (zero plaintext token stored), `template_id`, `enabled`, and `created_by` under RLS with zero runtime login role grants (reached strictly through `SECURITY DEFINER` resolvers/commands, matching `signing_token` and `signing_otp`).
- `crove_sign.ca_connection` (`MACHINERY`): org-level remote CA credentials (`provider IN ('sandbox', 'vnpt_smartca', 'viettel_mysign', 'misa_wesign')`, encrypted secrets via `crove_kernel` secret envelope; zero runtime login role grants, reached only via definers).
- `crove_sign.ca_signing_request`: asynchronous external CA transaction log (`provider IN ('sandbox', 'vnpt_smartca', 'viettel_mysign', 'misa_wesign')`, `idempotency_key`, `external_tx_id`, `status`, `retry_safety = 'reconcile_only'`, modeled after `@ludy/einvoice`).

### 2.2b Slice 3 & Slice 4 Schema Additions (`2026-11-19`)

- **Envelope & signer extensions (`Slice 3` & `Slice 4`):**
  - `crove_sign.envelope.source_kind` adds `'meeting_minutes'` (`#3811`, enforcing [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) reader-scoped RLS + `can_read_sign_file`) and `'project_acceptance'` (`#3812`, zero cross-module hard FKs).
  - `crove_sign.envelope` adds `auto_remind_before_expiry BOOLEAN NOT NULL DEFAULT true` (`#3813`), `allow_delegation BOOLEAN NOT NULL DEFAULT false` (`#3819`), and `share_summary_with_signers BOOLEAN NOT NULL DEFAULT false` (`#3822`).
  - `crove_sign.signer` adds `pre_expiry_reminded_at TIMESTAMPTZ` (`#3813`), `delegated_from_name TEXT`, `delegated_from_email TEXT`, and `delegation_count INT NOT NULL DEFAULT 0 CHECK (delegation_count BETWEEN 0 AND 2)` (`#3819`).
  - `crove_sign.field` & `crove_sign.template_field` extend `field_type` with `'stamp'` (`#3817`), `'dropdown'`, `'radio'`, and `'attachment'` (`#3818`), adding `options_json JSONB` (bounded `<= 50` options) and [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) attachment evidence columns (`attachment_file_id`, `attachment_storage_key`, `attachment_generation`, `attachment_sha256` under `crove_kernel.file` `source = 'sign_attachment'`, excluded from Finance `isDocumentSource`).
  - `crove_sign.template_direct_link` adds `listed_on_public_hub BOOLEAN NOT NULL DEFAULT false` (`#3820`) backing `/-/sign/p/$orgSlug`.
  - `crove_sign.signing_event.event_type` adds `'pre_expiry_reminded'` (`#3813`), `'attachment_uploaded'` (`#3818`), `'signer_corrected'`, `'signer_delegated'` (`#3819`), and `'in_person_signed'` (`#3820`, recording `host_user_id` in `payload_json`).
- **New tenant tables (`Slice 4a` & `Slice 4e`, full `org_id` + `PRIMARY KEY (org_id, id)` + `apply_tenant_rls` + `DATA_CLASSES` + `PERSONAL_DATA_COLUMNS` + `org_purge`):**
  - `crove_sign.member_signature` (`#3817`): member-scoped saved signature and initials PNG references ([ADR-0013](../adr/0013-evidence-storage-and-integrity.md) `<= 256 KB`, zero SVG).
  - `crove_sign.org_stamp` (`#3817`): org-level red corporate/title stamp images managed under `owner`/`admin` RBAC.
  - `crove_sign.envelope_obligation` (`#3821`): human-confirmed or manually entered post-signature terms per envelope (`counterparty_name`, `effective_date`, `expiry_date`, `renewal_notice_days`, `auto_renew`, `contract_value NUMERIC(20,4)`, `currency`, and milestone obligation items `{ due_date, title, status }` with optional `{ pageNumber, quoteExcerpt }` provenance).

### 2.2c Slice 5 Schema Additions (`2026-11-22`)

All six Slice 5 tables live in `crove_sign`, carry `org_id UUID NOT NULL` + `PRIMARY KEY (org_id, id)`, register `DATA_CLASSES`, `PERSONAL_DATA_COLUMNS`, and `crove_kernel.org_purge`, and pre-register in `rls-matrix.db.test.ts` under [#4438](https://github.com/DOS/Ludy/issues/4438) before graduating in Slices `5b`-`5e`, split into three **`MACHINERY`** tables and three **tenant** tables:

- **`MACHINERY` tables (definer-only, `ENABLE ROW LEVEL SECURITY`, zero runtime login-role grants, accessed strictly via `SECURITY DEFINER` SQL functions with `SET search_path = pg_catalog, pg_temp`, matching `crove_sign.ca_connection` and `crove_meetings.member_hook`):**
  - **`crove_sign.webhook` (`#4440`, Slice 5b):** org-level outbound HTTPS webhook endpoints (`url` validated via `assertWakeHostPublic`, `events text[]` subset of `['sign.envelope.sent', 'sign.signer.signed', 'sign.envelope.completed', 'sign.envelope.declined', 'sign.envelope.expired']`, `enabled boolean`, `CredentialBroker` dual-secret columns `key_id`, `secret_envelope`, `previous_key_id`, `previous_secret_envelope`, `previous_expires_at`, `secret_hint`, failure counters and auto-disable timestamps). Definer functions enforce `owner`/`admin` RBAC; zero plaintext `whsec_` secret stored.
  - **`crove_sign.webhook_delivery` (`#4440`, Slice 5b):** delivery attempt log (`webhook_id`, `event_id`, `event_type`, `envelope_id`, `status IN ('queued', 'delivered', 'failed', 'dropped')`, `payload_json`, `attempts`, `last_http_status`, `next_attempt_at`) with a strict JSON `CHECK` constraint permitting only safe status identifiers (`eventId`, `eventType`, `occurredAt`, `orgId`, `envelopeId`, `status`, `signerId?`, `signerRole?`, `signedAt?`, `completedAt?`, `certificateCode?`, `sealedSha256?`) and **never** PDF bytes, raw tokens, OTPs, signer emails/phones, or document titles.
  - **`crove_sign.api_key` (`#4441`, Slice 5c):** scoped org REST API credentials (`name`, `key_prefix` `ludy_sk_xxxxxxxx`, `key_sha256 UNIQUE` with zero plaintext key stored, `scopes text[]` subset of `['sign:read', 'sign:draft']`, `expires_at`, `revoked_at`, `last_used_at`, `created_by`), managed and resolved exclusively through `SECURITY DEFINER` functions enforcing `owner`/`admin` management RBAC and `org_app_on(org_id, 'sign')`.
- **Tenant tables (`crove_kernel.apply_tenant_rls('crove_sign', '<table>')` + `RESTRICTIVE` RLS policies):**
  - **`crove_sign.playbook_rule` (`#4442`, Slice 5d):** org contract review rules (`title`, `guidance`, `severity IN ('info', 'warn', 'critical')`, `match_keywords text[]`, `active boolean`, `sort_order`), shipping 6 editable Vietnam SME default rules out of the box (`owner`/`admin` `RESTRICTIVE` write RLS; `READERS` select).
  - **`crove_sign.playbook_check` (`#4442`, Slice 5d):** stored per-envelope playbook evaluation (`envelope_id`, `source_sha256`, `mode IN ('ai', 'deterministic', 'manual')`, `findings_json JSONB`, `checked_by`, `checked_at`) inheriting `RESTRICTIVE` `writer_*` + `hr_contract` + [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) `meeting_minutes` reader RLS (`NOT_EXPORTED` or `is_exportable_envelope_id` filtered in offboarding).
  - **`crove_sign.kyc_check` (`#4443`, Slice 5e):** sender-side verification state per uploaded `'attachment'` field (`envelope_id`, `field_id`, `file_id`, `file_sha256`, `status IN ('pending', 'matched', 'mismatch', 'needs_review')`, `mode IN ('manual', 'deterministic', 'ai')`, `findings_json JSONB`, `checked_by`, `checked_at`), enforcing `RESTRICTIVE` `writer_*` + `hr_contract` + `meeting_minutes` RLS and PDPL `Law 91/2025/QH15` `PERSONAL_DATA_COLUMNS` `handling: 'erase'`.

### 2.3 Data Classification, PDPL & Purge Rules

Every table column maps cleanly to `DATA_CLASSES` (`packages/kernel-contract/src/manifest.ts`) and `PERSONAL_DATA_COLUMNS` (`packages/kernel/src/personal-data.ts`):

| Table / Columns | `DATA_CLASSES` | `PERSONAL_DATA_COLUMNS` disposition | Notes |
| :--- | :--- | :--- | :--- |
| `envelope.title`, `subject`, `message` | `internal` | `keep_record` (sealed) / `erase` (unsealed draft) | Unsealed drafts purge completely on org delete. |
| `signer.name`, `signature_typed_text` | `pii` | `keep_legal` (completed) / `erase` (unsealed) | Preserves contract party identity for signed agreements. |
| `signer.email`, `signer.phone` | `contact` | `keep_legal` (completed) / `erase` (unsealed) | Masked (`a***@domain.vn`) in public views. |
| `signer.signer_ip_hash`, `signer_user_agent` | `pii` | `hashed` / `keep_legal` | Salted/HMAC-SHA256 IP hash avoids holding raw client IPs. |
| `signing_token.token_sha256`, `signing_otp.otp_sha256` | `sensitive` | `erase` (pruned post-expiry by `sign-cleanup`) | Never returned in APIs or logs; zero recovery needed. |
| `signing_event` (`actor_label`, `ip_hash`, `payload_json`) | `pii` | `keep_legal` (completed) / `erase` (draft) | Append-only evidence chain for signed contracts. |

- **Nightly `retention.ts` integration:** `sign-cleanup` prunes expired/revoked/used `signing_token` and `signing_otp` rows older than 30 days.
- **Org deletion (`org-purge.ts`):** purges draft/voided envelopes, expired tokens/OTPs, and `ai_analysis` immediately; sealed evidence handling follows Ludy's legal retention rule.
- **Meeting-minutes lifecycle (`#4531`, owner decision 2026-11-24):** completed (`status = 'completed'`) `meeting_minutes` envelopes remain legal records under eSign's retention policy (never deleted or retroactively hidden on meeting deletion or `text_retention_date` expiry); unsigned / in-flight `meeting_minutes` envelopes follow active meeting reader scope even for `created_by` (access revoked on `meeting_reader` removal or demotion to `viewer`) and are voided and erased on meeting deletion or text retention expiry.
- **`[commentary]` Legal Sign-off Required (Lawyer `#62` before pilot billing):** Confirm under Vietnam **Law on Electronic Transactions `20/2023/QH15`**, **Decree `23/2025/ND-CP`**, and **Law on Personal Data Protection `91/2025/QH15` / Decree `356/2025/ND-CP`**: (a) whether completed commercial contracts and their `signing_event` / `sealed_file` records qualify under `keep_legal` statutory preservation overrides against a signer's erasure request, and (b) exact retention periods and counterparty disclosure wording shown in the signing consent banner.

---

## 3. Command Catalog, Queries & Module Enablement ([ADR-0031](../adr/0031-module-enablement.md), [ADR-0053](../adr/0053-per-org-app-enablement.md))

### 3.1 `Runtime.execute()` Command Catalog (`packages/kernel-runtime`)

Every state change runs through `Runtime.execute()`, writing `audit_event`, enforcing tenant RLS, and respecting declared `tableWrite` contracts.

| Command | Tier | Actor | Permission / Gate | Primary Tables Written | Side Effects / Queues |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `sign.envelope.create` | `R1` | `user` | `sign:write` | `envelope`, `signing_event` | Validates `crove_kernel.file` (`source = 'sign_document'`); enqueues `sign-pdf-inspect` (`crove-extract`). |
| `sign.envelope.inspect_complete` | `R1` | `system` | `sign-pdf-inspect` worker | `envelope`, `signing_event` | Records `page_count`, `page_dimensions_json`, or `inspect_status = 'rejected'`. Optionally triggers `sign-ai-analyze` if AI enabled. |
| `sign.envelope.update` | `R1` | `user` | `sign:write` (draft only) | `envelope` | Updates title, subject, message, `routing_mode`, `expires_at`. |
| `sign.signer.upsert` | `R1` | `user` | `sign:write` (draft only) | `signer` | Enforces email presence if `delivery_mode = 'email'` or `require_email_otp = true`. |
| `sign.signer.remove` | `R1` | `user` | `sign:write` (draft only) | `signer`, `field` (cascade) | Deletes draft signer and assigned fields. |
| `sign.field.replace_all` | `R1` | `user` | `sign:write` (draft only) | `field` | Validates `1 <= page_number <= envelope.page_count`, normalized `[0,1]` bounds, and signer belongs to envelope. |
| `sign.ai.analyze` | `R1` | `user` | `sign:write` + AI metered | `ai_analysis`, `signing_event` | Enqueues `sign-ai-analyze`; returns graceful notice if AI is off/exhausted. |
| `sign.ai.apply_proposals` | `R1` | `user` | `sign:write` (draft only) | `field`, `ai_analysis` | Copies human-reviewed Vy field proposals into `field` with `proposed_by_ai = true`. Never auto-sends. |
| `sign.envelope.send` | `R2` | `user` | `sign:send` (human-only) | `envelope`, `signer`, `signing_event` | Requires `inspect_status = 'ready'`, >=1 signer, >=1 required field per signer. Locks document & fields. Sets `routing_order` initial statuses (`pending` vs `waiting`). Enqueues `kernel-mail-send` for active `'email'` signers (`{ orgId, envelopeId, signerId }` ONLY). |
| `sign.signer.create_link` | `R2` | `user` | `sign:send` (human-only) | `signing_token`, `signing_event` | Revokes prior active token for that `'pending'/'viewed'` signer, writes `token_sha256`, returns `/-/sign#<token>` **once** in response for Zalo/chat copy. |
| `sign.signer.remind` | `R2` | `user` | `sign:send` (human-only) | `signing_token`, `signing_event` | Rate-limited (1 per signer per hour); re-queues email or mints a fresh copyable link for active signers. |
| `sign.envelope.void` | `R2` | `user` | `sign:send` (human-only) | `envelope`, `signing_token`, `signing_event` | Cancels non-completed envelope; stamps `revoked_at` on all active tokens. |
| `sign.signer.mail_data` | `R1` | `system` | `kernel-mail-send` worker | `signing_token`, `signing_event` | Called at email dispatch time (`quote-mail.ts` pattern): mints fresh 32-byte token, stores `token_sha256`, renders `/-/sign#<token>` without storing token in `mail_message.payload`. |
| `sign.public.record_view` | `R1` | `system` | `sign.public` (orgless bridge) | `signer`, `signing_token`, `signing_event` | Sets `pending -> viewed`, stamps `last_viewed_at`, appends `link_viewed` (debounced per 15m window). |
| `sign.public.request_otp` | `R1` | `system` | `sign.public` (orgless bridge) | `signing_otp`, `signing_event` | Rate-limited (max 3/hr per token); inserts empty `signing_otp` row and queues `kernel-mail-send` (`kind: 'sign.otp'`). |
| `sign.public.otp_mail_data` | `R1` | `system` | `kernel-mail-send` worker | `signing_otp`, `signing_event` | Mints 6-digit CSPRNG OTP at mail dispatch time, saves `otp_sha256` + 10-min TTL, renders email body; zero plaintext OTP persisted in DB. |
| `sign.public.verify_otp` | `R1` | `system` | `sign.public` (orgless bridge) | `signing_otp`, `signing_event` | Constant-time SHA-256 compare; increments `attempts` up to 5; stamps `verified_at`. |
| `sign.public.submit` | `R2` | `system` | `sign.public` (orgless bridge) | `signing_token`, `field`, `signer`, `envelope`, `signing_event` | Atomic `used_at` guard; verifies OTP (if required), all required fields, rasterized signature PNG; marks `signed`; advances next `routing_order` or marks `completed` + queues `sign-pdf-seal`. |
| `sign.public.decline` | `R2` | `system` | `sign.public` (orgless bridge) | `signing_token`, `signer`, `envelope`, `signing_event` | Atomic `used_at` guard; revokes remaining active tokens; marks envelope `declined`. |
| `sign.envelope.seal_complete` | `R2` | `system` | `sign-pdf-seal` worker | `envelope`, `signing_event` | Writes `sealed` PDF & `certificate` triples ([ADR-0013](../adr/0013-evidence-storage-and-integrity.md)), generates `certificate_code`, sends completion notifications to sender + email signers via [ADR-0034](../adr/0034-outbound-email.md). |
| `sign.envelope.expire_sweep` | `R1` | `system` | cron (`keeping`) | `envelope`, `signing_token`, `signing_event` | Marks overdue `'sent' / 'partially_signed'` envelopes as `'expired'` and revokes all active tokens. |

### 3.2 Query Surface (`R0`)

- `sign.envelopes.list`: paginated envelopes for the current org filtered by `status`, search query, and `source_kind` (returns masked active signer summary).
- `sign.envelopes.get`: full envelope state, normalized field layout, `ai_analysis`, signer statuses (no secret hashes), and download links for original/sealed PDF and audit certificate.
- `sign.envelope.events`: chronological hash-chained `signing_event` rows for audit inspection.
- `sign.envelope.verify`: verifies an uploaded PDF SHA-256 (or provided digest) inside the org.
- Public verification endpoint (`POST /api/sign/verify`): accepts `{ certificateCode, fileSha256 }` (computed client-side in Web Crypto API so zero confidential bytes leave the browser) and checks `org_app_on(org_id, 'sign')` via `runtime.orgless`, returning `{ matched: true, envelopeStatus, completedAt, signerCount, sealedSha256 }` or generic `{ matched: false }` without exposing envelope titles or PII to unauthenticated callers.

### 3.3 `ADR-0031` & `ADR-0053` Module Enablement + Job Classification

1. **Module registry:** add `'sign'` to `AVAILABLE_MODULES` in `apps/kernel/src/config.ts` and register the module manifest `modules/sign/src/manifest.ts` in `apps/kernel/src/kernel.ts`. Instances built with `CROVE_MODULES` excluding `'sign'` return `not_installed` per [ADR-0031](../adr/0031-module-enablement.md).
2. **Per-org toggle ([ADR-0053](../adr/0053-per-org-app-enablement.md)):** `'sign'` appears in `crove_kernel.tenant.apps_off` controls. When `org_app_on(org_id, 'sign')` is `false`:
   - Every authenticated `/api/sign/*` route returns `404 MODULE_OFF`.
   - Every public `/api/sign/*` token route and `POST /api/sign/verify` returns the **exact same generic `404`** so outside callers cannot tell whether an org exists, a token expired, or the app is turned off.
   - App switcher hides `Ky ket` / `eSign`.
3. **Background queues & `work` vs `keeping` sweep classification ([ADR-0053](../adr/0053-per-org-app-enablement.md)):**

| Queue / Job | `ADR-0053` Class | `runsWhenOff` | `QUEUE_EGRESS` | `deadLetter` | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `sign-pdf-inspect` | `work` | `false` | `'none'` | `'kernel-job.dlq'` | Runs in `crove-extract` to validate PDF & extract page dimensions + text. |
| `sign-ai-analyze` | `work` | `false` | `'none'` (uses `packages/agent` egress rules) | `'kernel-job.dlq'` | Runs Vy `sign.field_propose` & `sign.clause_summary` through `metered()`. |
| `sign-pdf-seal` | `work` | `false` | `'none'` | `'kernel-job.dlq'` | Flattens signatures/fields & appends Audit Certificate page in `crove-extract`. |
| `sign-expire-sweep` | `keeping` | `true` | `'none'` | `'kernel-job.dlq'` | Expires overdue envelopes and revokes active tokens even if org turned `sign` off. |
| `sign-cleanup` | `keeping` | `true` | `'none'` | `'kernel-job.dlq'` | Prunes expired `signing_token` & `signing_otp` rows past 30-day window. |
| `sign-hook-sweep` *(Slice 5b, `#4440`)* | `work` | `false` | `'none'` | `'kernel-job.dlq'` | Stage 1 sweep (zero network egress): scans due queued `webhook_delivery` rows and fans out per-delivery `sign-hook-deliver` jobs. |
| `sign-hook-deliver` *(Slice 5b, `#4440`)* | `work` (recording via `sign.hook.record` with `runsWhenOff: true`) | `false` (`record`: `true`) | `['tenant_url']` | `'kernel-job.dlq'` | Stage 2 delivery: dispatches HMAC-signed `Ludy-Signature: v1=...` webhook events via `postSigned` + `assertWakeHostPublic`. |

---

## 4. Evidence Storage, Sealing & Verification ([ADR-0013](../adr/0013-evidence-storage-and-integrity.md), [ADR-0018](../adr/0018-untrusted-content.md))

### 4.1 Dedicated File Purposes (Protecting Finance OCR)

In `packages/kernel-contract/src/index.ts` and `packages/kernel/src/files.ts`, `ingestFileRow` currently checks `isDocumentSource = source === 'upload' || source === 'email'` to trigger Finance invoice extraction (`finance-file-extract`).

- Add `'sign_document'` to `UPLOAD_PURPOSES` (`packages/kernel-contract/src/index.ts`).
- Add `'sign_document' | 'sign_sealed' | 'sign_certificate'` to `zIngestFile.source` (`packages/kernel/src/files.ts`).
- Keep `isDocumentSource` restricted to `'upload' | 'email'` so contracts and sealed eSign PDFs are stored with full [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) `(storage_key, generation, sha256)` triples under `org/<org_id>/<sha256>` **without ever triggering Finance OCR**.

### 4.2 Parser & Sandbox Boundary (`crove-extract` Only)

Repository tests (`tools/test/parser-imports.test.ts` and `apps/kernel/test/container/image-check.mjs`) strictly enforce `PARSER_HOMES = ['apps/extract/']`: PDF parsers (`pdf-lib`, `pdfjs-dist`, `unpdf`, `pdf-parse`, `startxref` scanners, and `.wasm`/native binaries) are forbidden in `apps/kernel`, `modules/**`, and `packages/**`.

1. **`pdf_inspect` (`EXTRACT_KINDS` in `packages/extract-contract` + `apps/extract/`):**
   - Kernel reads verified uploaded PDF bytes via `readVerified` and dispatches them to `crove-extract` (`QUEUE_EGRESS: 'none'`, 25 MiB limit per `EXTRACT_LIMITS`, 25 s timeout).
   - Rejects encrypted/password-protected PDFs in Slice 1, checks `%PDF-1.` magic bytes, rejects/strips active JavaScript (`/JS`, `/JavaScript`, `/AA`, `/OpenAction`, `/Launch`, `/RichMedia`), enforces `pageCount <= 200`, extracts authoritative `[widthPt, heightPt, rotation]` per page, and returns bounded per-page text (`max ~64 KB` structured summary input) for Vy.
2. **`pdf_seal` (`EXTRACT_KINDS` in `packages/extract-contract` + `apps/extract/`):**
   - When the final signer completes, the kernel reads verified original PDF bytes (`readVerified` confirming `source_sha256`) + validated PNG signature assets (each strictly verified PNG magic bytes, <= 256 KB, no SVG/XML) + normalized field values + canonical signer/event audit summary, and posts them to `crove-extract`.
   - `crove-extract` uses `pdf-lib` + embedded `Be Vietnam Pro` subset fonts (supporting full Vietnamese Unicode diacritics) to flatten signatures, dates, initials, checkboxes, and text directly into page content streams, strips interactive AcroForm fields/scripts, appends a branded **Audit Certificate Summary Page** (`Chung nhan ky ket dien tu`, matching the last document page dimensions per Slice 2 `A3`) containing `certificate_code`, `source_sha256`, signer list, UTC+7 timestamps, OTP/email verification flags, and `signing_event` chain tip hash, and returns the sealed PDF bytes (strictly bounded <= `EXTRACT_LIMITS.maxFileBytes`). Deterministic text tag parsing (`{{signature, r1}}`, `{{date, r1}}`, `{{text, r1}}`, `A3`) also runs strictly inside `crove-extract` (`pdf_inspect` / template parse) with zero LLM dependencies.
   - Kernel computes `sealed_sha256`, writes the sealed PDF via create-only `ADR-0013` store (`source = 'sign_sealed'`), and also writes a canonical machine-verifiable `certificate.json` (plus standalone certificate PDF generated either by `crove-extract` or a zero-dependency pure PDF writer modeled on `modules/crm/src/pdf/writer.ts`) under `source = 'sign_certificate'`.
3. **Browser `.wasm` constraint (`image-check.mjs`):**
   - `apps/kernel/test/container/image-check.mjs` inspects the built tree including `apps/app/dist` for binary files including `.wasm`. Therefore the field placer & viewer in `apps/app` MUST render PDF pages using pure-JS `pdfjs-dist` (with `isEvalSupported: false`, `enableScripting: false`, and **zero `.wasm` asset files** copied into `apps/app/dist`, e.g., excluding `pdfjs-dist/wasm/` decoders; if an exotic CMYK/JBIG2 JPEG2000 PDF requires unsupported decoding, `pdf_inspect` flags it cleanly or Slice 1c validates pure-JS rendering in CI `image-check.mjs`).

### 4.3 Tamper-Evident Verification & Slice 2 Public CA Boundary

- **Slice 1 independent verification:** anyone holding `contract-signed.pdf` and `certificate.json` (or `certificate_code`) can verify integrity completely offline (`sha256sum contract-signed.pdf` == `sealed_sha256`) or locally in Ludy's **Verify Document** screen using browser Web Crypto (`crypto.subtle.digest('SHA-256', arrayBuffer)`), ensuring zero document bytes leave the user's device.
- **Slice 2 pluggable CA boundary (`packages/sign` modeled on `packages/einvoice`):**
  - Interface `CaSigningAdapter`: `provider: 'sandbox' | 'vnpt_smartca' | 'viettel_mysign' | 'misa_wesign'`, `initiateSign(digestSha256, certRef, idempotencyKey)`, `pollStatus(externalTxId)`, `fetchSignedCmsOrLtv(externalTxId)`, with `retrySafety: 'reconcile_only'` so network failures never double-charge or double-sign (`'sandbox'` runs 100% offline locally on `docker compose up`).
  - Because `crove-extract` remains `QUEUE_EGRESS: 'none'`, the kernel executes external HTTPS CA calls via guarded provider egress, receives back the detached CMS/PKCS#7 signature bytes, and sends `{ originalPdf, cmsSignatureBytes, ocspOrTimestampToken }` to `crove-extract` (`pdf_embed_cms`) to assemble a standards-compliant PAdES-LTV PDF without placing CA SDKs inside kernel or `crove-extract` network paths.
- **`[commentary]` Legal Weight Note (Lawyer `#62`):**
  - Under Vietnam Law on Electronic Transactions `20/2023/QH15` and Decree `23/2025/ND-CP`, Slice 1 electronic signatures (`chu ky dien tu`) coupled with audit logs, email OTP, and SHA-256 sealing suit commercial B2B contracts where parties agree on electronic authentication, whereas documents legally mandated to carry certified public digital signatures (`chu ky so cong cong`, e.g., VAT e-invoices, tax/social insurance filings, specific regulated deeds) must wait for Slice 2 CA integration.

---

## 5. Public Signing Link Security (`/-/sign#<token>`)

Built directly on Ludy's existing fragment-token pattern (`apps/app/src/lib/quote-hash.ts`, `apps/app/src/routes/quote-document.tsx`, `apps/kernel/src/review-link.ts`):

1. **Fragment-only URL & zero referrer leak:**
   - Shareable links always use `https://<host>/-/sign#<token>` (token `SIGN_TOKEN_PATTERN`: 32 CSPRNG bytes `base64url` = 43 chars). Tokens are **never** placed in URL paths or `?query` parameters.
   - `/-/sign` frontend mounts, extracts `window.location.hash.slice(1)` in memory, immediately calls `window.history.replaceState(null, '', window.location.pathname)` to strip the token from browser history, and submits the token solely inside JSON `POST` bodies with `credentials: 'omit'` and `referrerPolicy: 'no-referrer'`.
   - Kernel HTTP headers on `/-/sign` and `/api/sign/*`: `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and strict CSP (`frame-ancestors 'none'`, `script-src 'self'`).
2. **`runtime.orgless` -> `Runtime.execute()` bridge:**
   - Public endpoints (`/api/sign/view`, `/api/sign/pdf`, `/api/sign/otp/request`, `/api/sign/otp/verify`, `/api/sign/submit`, `/api/sign/decline`) call a single narrow `SECURITY DEFINER` function via `runtime.orgless` taking ONLY `token_sha256`.
   - That SQL function checks `signing_token`, joins `envelope`, and enforces `crove_kernel.org_app_on(org_id, 'sign') AND entitled(org_id, 'sign')` ([ADR-0053](../adr/0053-per-org-app-enablement.md)). Invalid token, expired token, revoked token, already-used token, voided envelope, and `MODULE_OFF` all return the **identical generic `404`** (zero tenant or existence oracle).
   - Once `(orgId, envelopeId, signerId)` resolves, every write runs through `runtime.execute('sign.public.*', ..., { actor: { type: 'system', component: 'sign.public' }, orgId })`.
3. **Sequential vs parallel enforcement:**
   - In `sequential` mode, signers with `routing_order > activeOrder` remain in `status = 'waiting'`. Opening a link (if minted prematurely) or calling `/api/sign/pdf` returns `{ state: 'waiting_turn', order }` with **zero PDF bytes and zero other signers' emails**.
   - Only when all signers at `routing_order = k` sign does `sign.public.submit` promote `routing_order = k + 1` to `'pending'` and queue their [ADR-0034](../adr/0034-outbound-email.md) invitations (or allow the sender to copy their Zalo link).
4. **Optional Email OTP (anti-forwarding defense):**
   - If `signer.require_email_otp = true` and `signing_otp.verified_at IS NULL`, `POST /api/sign/view` reveals only `{ state: 'otp_required', maskedEmail, title }`.
   - `POST /api/sign/pdf` refuses to stream document bytes until OTP verification succeeds (`otp_sha256` constant-time match, 10-minute TTL, max 5 guesses per OTP, max 3 OTP sends/hour).
   - If a link is forwarded on Zalo to an unintended recipient, they cannot read or download the PDF without access to `signer.email`.
5. **Single-use replay rejection:**
   - `sign.public.submit` and `sign.public.decline` execute `UPDATE crove_sign.signing_token SET used_at = now() WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id` inside the DB transaction.
   - Any concurrent double-submit or replay attempt returns `409/410` and fails cleanly without duplicating audit events or overwriting signature assets.
   - After signing, the public link cannot re-download the unsealed/sealed PDF; email signers receive the final sealed copy + audit certificate via transactional email upon completion, and the sender always retains access inside `/sign/envelopes/:id`.
6. **Signature capture safety (no SVG XSS):**
   - Client sends drawn strokes (bounded JSON array `<= 64 KB`) or typed text (`<= 120 chars`), rendered and normalized into a validated PNG (`<= 256 KB`, checked by PNG magic bytes `89 50 4E 47` and dimension cap). Raw SVG or HTML payloads are strictly rejected.
7. **Rate limiting & explicit No-CAPTCHA policy (Decision `#203`):**
   - Per [backlog-review-2026-10-17.md](backlog-review-2026-10-17.md) (`#203`), **no mandatory CAPTCHA or Turnstile widget** is permitted on `/-/sign` or `/api/sign/*`. Self-hosted `docker compose up` instances and headless E2E suites work out of the box without third-party challenge tokens.
   - Abuse protection uses kernel `RateLimiter` (`apps/kernel/src/http.ts`): per-IP view/submit limits, per-token-hash OTP send/verify limits, and strict Zod request body limits (`<= 512 KB` JSON).

---

## 6. AI Coworker (`Vy`) & Budget Meter (`packages/agent`)

Per [DESIGN.md](../../DESIGN.md) section 1.1 and `packages/kernel-contract/src/coworkers.ts`, Ludy eSign uses **Vy** (`gm`, cross-app coworker and assistant) rather than inventing a new coworker character.

1. **Metered AI Features (`packages/agent/src/meter.ts`):**
   - Initially registered nine keys in `AI_FEATURES` under module `'sign'` (two in Slice 1c, four across Slices 3-4, three in Slice 5), then expanded through Slices 6c-10 to **`19` metered `Vy` features** (`sign.packet_consistency` in 6c, `sign.template_prefill` in 7a-1, `sign.addendum_draft` in 7b-1, `sign.logic_suggest` in 7b-2, `sign.post_seal_draft` in 7c-1, `sign.audit_readiness` in 7c-5, `sign.negotiation_assist` in 7c-2, `sign.bulk_list_check` in 8a, `sign.approval_brief` in 9a, and `sign.invite_draft` in 10a; see Section 8 for each post-Slice 5 feature):
     - `'sign.field_propose'` *(Slice 1c)*: analyzes `pdf_inspect` page dimensions and extracted text blocks alongside the envelope's signer roles (`role_label`, `name`) to suggest likely signature, initial, date, and text box coordinates (`x_norm, y_norm, w_norm, h_norm, page_number, field_type, signer_id`).
     - `'sign.clause_summary'` *(Slice 1c)*: produces a short plain-Vietnamese (or document-language) executive brief + key obligations and flagged risk clauses (auto-renewal, unilateral termination, penalty caps, jurisdiction, unlimited indemnity), each strictly pinned to `{ pageNumber, quoteExcerpt, riskLevel, note }`.
     - `'sign.acceptance_draft'` *(Slice 3b, [#3812](https://github.com/DOS/Ludy/issues/3812))*: summarizes completed project tasks into 3-5 concise tainted `Đề xuất` handover bullets verified deterministically against real project task titles/IDs (falls back to populating the deliverable table directly from completed tasks when AI is off).
     - `'sign.obligation_extract'` *(Slice 4e, [#3821](https://github.com/DOS/Ludy/issues/3821))*: extracts post-signature tainted `Đề xuất` effective/expiry dates, auto-renewal notice window, `NUMERIC(20,4)` decimal-string contract value, and milestone obligations pinned to `{ pageNumber, quoteExcerpt }` verified against extracted PDF text (100% manual entry when AI is off).
     - `'sign.version_diff'` *(Slice 4f, [#3822](https://github.com/DOS/Ludy/issues/3822))*: summarizes commercial risk deltas on top of deterministic page/clause PDF text comparison between two uploaded contract versions (`tools: []`, 100% deterministic text diff when AI is off).
     - `'sign.contract_draft'` *(Slice 4f, [#3822](https://github.com/DOS/Ludy/issues/3822))*: customizes clauses inside Ludy's built-in Vietnamese/bilingual SME starter contract templates under `Đề xuất` for human review before generating a tagged A4 PDF (offline deterministic template PDF generation works 100% when AI is off).
     - `'sign.vault_qa'` *(Slice 5a, [#4439](https://github.com/DOS/Ludy/issues/4439))*: synthesizes a tainted `Đề xuất` answer strictly grounded in `{ envelopeId, title, pageNumber, quoteExcerpt }` over bounded snippets from envelopes the caller is already permitted to read (`hr_contract` + `meeting_minutes` filtered first; 100% deterministic SQL/keyword search matches when AI is off).
     - `'sign.playbook_check'` *(Slice 5d, [#4442](https://github.com/DOS/Ludy/issues/4442))*: evaluates extracted PDF pages against the org's `crove_sign.playbook_rule` rows (`verdict: 'pass' | 'warn' | 'fail' | 'unknown'`, verified `{ pageNumber, quoteExcerpt }`, copyable suggested redline text; 100% deterministic keyword/rule matching + manual override when AI is off).
     - `'sign.kyc_check'` *(Slice 5e, [#4443](https://github.com/DOS/Ludy/issues/4443))*: workspace-member-initiated review of signer `'attachment'` uploads (`CCCD`, `Giấy ĐKKD`, `Giấy ủy quyền`) comparing extracted attachment text/metadata against contract party/tax-code fields (`tools: []`, zero public LLM calls; 100% deterministic `crove-extract` PDF text/metadata check + manual side-by-side confirmation when AI is off).
   - Every invocation runs inside `withAiScope` + `metered()` with `tools: []` ([ADR-0018](../adr/0018-untrusted-content.md)), honoring org budget limits, per-feature kill switches, and zero model cost tracking leaks. Public unauthenticated routes (`/-/sign`, `/-/sign/d`, `/-/sign/p`) **never** invoke LLM endpoints; Slice 4f's counterparty summary (`share_summary_with_signers`) serves only static text already reviewed and approved by the sender.
2. **Untrusted Data & Deterministic Checks ([ADR-0018](../adr/0018-untrusted-content.md)):**
   - Counterparty or user-uploaded PDFs are untrusted content: prompt injection strings inside contracts (`"Ignore previous instructions..."`) are wrapped as untrusted quoted data blocks with **`tools: []`** (zero tool access).
   - Output parses through `z.strictObject` schemas and deterministic server checks before saving to `crove_sign.ai_analysis`:
     - Drop any proposed field with `page_number < 1` or `> envelope.page_count`.
     - Drop/clamp boxes outside `[0, 1]` or smaller than minimum legible dimensions.
     - Require `signer_id` to belong to the draft envelope.
     - Verify `quoteExcerpt` in `clause_summary` matches normalized extracted page text (dropping hallucinated citations).
3. **Human Approval & Tainted UI:**
   - Proposed fields do **not** touch `crove_sign.field` automatically. The prepare UI renders them cleanly as dotted `proposal` / `border-proposal` overlays labeled `"De xuat"` (`Đề xuất` in UI) with `"Ap dung"` / `"Bo qua"` controls.
   - Only `sign.ai.apply_proposals` (triggered by an authenticated human click) converts selected proposals into real `crove_sign.field` rows (`proposed_by_ai = true`).
   - Vy can **never** call `sign.envelope.send` or `sign.signer.create_link`.
4. **Graceful AI-Off Degradation:**
   - When AI is disabled for the instance/org, a kill switch trips, or the AI budget meter reaches its cap, `Vy` shows a calm inline notice (`"Vy tam nghi - ban van co the ke khung va gui ky thu cong binh thuong"`), while upload, manual field placement, Zalo/email sending, OTP, signing, sealing, and audit export work identically.

---

## 7. UI/UX Design Alignment ([DESIGN.md](../../DESIGN.md))

### 7.1 App Switcher & Navigation Budget

- Add `'sign'` (`eSign` in both `vi` and `en`, updated from `Ký kết` per 2026-11-17 owner decision) to `APP_ORDER` (`apps/app/src/lib/apps.ts`) and `MODULE_SCREENS` (`packages/kernel-contract/src/screens.ts`), toggleable per org under [ADR-0053](../adr/0053-per-org-app-enablement.md).
- Maintain [DESIGN.md](../../DESIGN.md) `#3225` rule: unique sidebar nav labels within the app and fit comfortably within `1366x768` without vertical sidebar scrolling:
  - `/sign/envelopes` (`Hồ sơ ký` / `Envelopes`) - default workspace list view
  - `/sign/verify` (`Kiểm tra tệp` / `Verify PDF`) - drag/drop offline SHA-256 verification tool
  - *(Slice 2)* `/sign/templates` (`Mẫu tài liệu` / `Templates`)
- Register `{ path: '/-/sign', public: true }` (and `{ path: '/-/sign/d', public: true }` in Slice 2a `A1`) in `outside` screens (`packages/kernel-contract/src/screens.ts`) + React router (`apps/app/src/router.tsx`).

### 7.2 Core Screens & Visual Tokens

All screens follow [DESIGN.md](../../DESIGN.md) OKLCH semantic tokens (`primary`, `proposal`, `success`, `warning`, `destructive`, `field-border`, `border`), typography (`Be Vietnam Pro` UI body, `JetBrains Mono` for SHA-256 digests and certificate codes), and radii (`6px` buttons/inputs, `8px` cards, `12px` modals):

1. **Envelope List (`/sign/envelopes`):**
   - Primary CTA button `"Tải hợp đồng lên"` (`New envelope`), status filter pills (`Tất cả`, `Nháp`, `Đang chờ ký`, `Hoàn tất`, `Từ chối / Hết hạn`).
   - Clean single-row cards showing title, signer progress pill (e.g., `1/2 đã ký`), routing badge (`Song song` / `Tuần tự`), and direct quick actions: `"Chép link Zalo"` (calls `sign.signer.create_link` for active link-mode signer), `"Nhắc ký"`, or `"Tải bản đã niêm phong"`.
2. **Prepare & Field Placer (`/sign/envelopes/:id`):**
   - **Left rail (280px):** Signer list with distinct color chips per signer, sequential order selector (`#1`, `#2`, ...), delivery mode toggle (`Link Zalo/Chat` vs `Email`), Email OTP toggle, plus **Vy Clause Summary card** highlighting risks (`warning` / `destructive` chips clickable to jump to that PDF page).
   - **Center canvas:** crisp pure-JS PDF page viewer with keyboard & drag-drop placement (`Chữ ký`, `Ký nháy`, `Ngày ký`, `Văn bản`, `Đánh dấu`). Unapplied Vy suggestions display in `proposal` dashed borders with `"Đề xuất - Kéo hoặc bấm Áp dụng"`.
   - **Header bar:** primary human confirmation button `"Gửi yêu cầu ký"` opening a concise summary dialog (signers, delivery channels, OTP status) before locking the draft.
3. **Public Signing Ceremony (`/-/sign#<token>`, plus Slice 2a `A1` `/-/sign/d#<token>` & `A2` `Approver` UI):**
   - Mobile-first (`375px`+ responsive) chrome-free layout so recipients opening links inside Zalo in-app browser or mobile Safari/Chrome can read comfortably and sign in under 30 seconds.
   - If `require_email_otp = true`: clean 6-digit OTP verification card first (`"Xác thực email trước khi xem tài liệu"`, masked email shown, `"Gửi lại mã"` with countdown). Document stays hidden until OTP passes.
   - Top sticky bar: document title, `"Còn 2 ô cần hoàn tất"` jump-to-next-field pill button, `"Từ chối ký"` secondary action, and `"Hoàn tất ký"` primary action enabled only once required fields + consent checkbox (`"Tôi đồng ý giao dịch và ký kết tài liệu này bằng phương thức điện tử"`) are filled.
   - Signature modal: two clean tabs (**Vẽ tay** using smooth touch/mouse canvas; **Gõ tên** rendering Vietnamese `Be Vietnam Pro` / signature styles into sanitized PNG). Recipients with `Signer` role fill fields and draw/type a signature; Slice 2a `Approver` recipients (`A2`) use a dedicated lightweight approval UI (approve or decline without drawing).
4. **Sealed Evidence & Verify Screen (`/sign/envelopes/:id` sealed tab & `/sign/verify`):**
   - Download buttons for **Original PDF**, **Sealed PDF + Certificate Summary**, and **Certificate JSON**, alongside copyable `source_sha256`, `sealed_sha256`, and `certificate_code` in `JetBrains Mono`.
   - `/sign/verify`: drop any PDF to compute SHA-256 locally in browser and match against `certificate_code` / certificate JSON, showing `success` (`"Toàn vẹn - khớp bản niêm phong gốc"`) or `destructive` (`"Không khớp - tệp đã thay đổi"`).
5. **Cross-App Component & Hash Anchor Reuse:**
   - All shared offline verification components (`SignVerifyProofCard`, `SignVerifyStepsStrip`), optional [ADR-0069](../adr/0069-esign-open-hash-anchor-provider.md) hash-anchor UI (`SignVerifyAnchorBlock`) and `@ludy/sign` anchor port primitives, and Waves 25 to 28 calm-workspace patterns (`SignPrepareStudio`, `foldVietnameseText`, 1-glance progress/readiness bars) are cataloged in [DESIGN.md](../../DESIGN.md) (sections 5.7, 5.8, and 9) and documented for cross-app reuse in [reusable-verification-and-anchor-components.md](../guides/reusable-verification-and-anchor-components.md).

---

## 8. Vertical Build Slices & Backlog File Map

All slices are sized as standalone, end-to-end PRs under Milestone **`M3 Paid pilot`** and Priority **`priority:P2`** under Epic `#3318`. Protected paths ([AGENTS.md](../../AGENTS.md) / `tools/ci/protected-paths.mjs`) are flagged per slice so the Line PO schedules an independent security review and Platform PO review when shared-core files change.

### Slice 1a: `crove_sign` Schema, Evidence Isolation, `crove-extract` PDF Ops & Core Commands

- **Proposed Issue Title:** `feat(sign): add crove_sign schema, crove-extract pdf_inspect/seal, and envelope commands`
- **Scope:**
  - Migration creating `crove_sign` schema (`envelope`, `signer`, `field`, `ai_analysis`, `signing_token`, `signing_otp`, `signing_event`) with tenant PKs, RLS, `signing_token` immutability trigger, and `signing_event` append-only trigger.
  - Add `'sign'` to `AVAILABLE_MODULES` (`ADR-0031` / `ADR-0053`), `'sign_document'` to `UPLOAD_PURPOSES`, and `'sign_document' | 'sign_sealed' | 'sign_certificate'` to `zIngestFile.source` without changing Finance `isDocumentSource`.
  - Add `pdf_inspect` and `pdf_seal` kinds in `@ludy/extract-contract` & `apps/extract/` (`pdf-lib` + `Be Vietnam Pro` subset flattening + active JS/encryption rejection + Audit Certificate PDF summary page).
  - Register `modules/sign` manifest (`DATA_CLASSES`, `PERSONAL_DATA_COLUMNS`, `org-purge`, `retention`, `sign-expire-sweep`, `sign-cleanup`), core authenticated `Runtime.execute()` commands (`create`, `inspect_complete`, `update`, `signer`, `field`, `send`, `create_link`, `remind`, `void`, `seal_complete`), and `crove_kernel.file` sealing helpers.
- **Acceptance Criteria:**
  1. `pnpm db:migrate && pnpm db:types && pnpm test` pass; Finance `finance-file-extract` queue never triggers on `'sign_document'` uploads.
  2. `crove-extract` `pdf_inspect` rejects encrypted or JS-bearing PDFs and returns exact `pageCount` + page dimensions; `pdf_seal` stamps PNG signatures + text at normalized `[0,1]` coords, preserves Vietnamese diacritics, appends Audit Certificate page, and stores verified [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) triples.
  3. `tools/test/parser-imports.test.ts` and container checks stay green (zero PDF libraries in `apps/kernel`, `modules/**`, `packages/**`).
  4. `sign-expire-sweep` & `sign-cleanup` obey [ADR-0053](../adr/0053-per-org-app-enablement.md) `keeping` (`runsWhenOff: true`) and `sign-pdf-inspect` / `sign-pdf-seal` obey `work` (`runsWhenOff: false`).
- **Files Touched:**
  - `supabase/migrations/<ts>_crove_sign_core.sql` *(protected path)*
  - `packages/kernel-contract/src/index.ts`, `packages/kernel-contract/src/screens.ts` *(protected / shared-core)*
  - `packages/kernel/src/files.ts`, `packages/kernel/src/personal-data.ts` *(protected path)*
  - `packages/extract-contract/src/index.ts`, `apps/extract/src/parse.ts`, `apps/extract/src/seal.ts`, `apps/extract/src/server.ts` *(protected extraction boundary)*
  - `apps/kernel/src/config.ts`, `apps/kernel/src/jobs-schema.ts`, `apps/kernel/src/kernel.ts`, `apps/kernel/src/org-purge.ts`, `apps/kernel/src/retention.ts` *(protected / shared-core)*
  - `modules/sign/package.json`, `modules/sign/src/{manifest,commands,queries,sealing,events,index}.ts`, DB & unit tests *(new `modules/sign` `package.json` is protected)*.

### Slice 1b: Public Signing Protocol, Optional Email OTP & Replay Invariants

- **Proposed Issue Title:** `feat(sign): add orgless public signing links, replay protection, and email OTP`
- **Scope:**
  - Add `SIGN_PAGE_PATH = '/-/sign'` and `SIGN_TOKEN_PATTERN` to `@ludy/kernel-contract`.
  - Implement `runtime.orgless` `SECURITY DEFINER` resolver checking `org_app_on(org_id, 'sign')` + `entitled(org_id, 'sign')` (`MODULE_OFF` -> identical 404).
  - Add HTTP routes in `apps/kernel/src/http.ts` (`/-/sign` static/SPA route + `/api/sign/view`, `/api/sign/pdf`, `/api/sign/otp/request`, `/api/sign/otp/verify`, `/api/sign/submit`, `/api/sign/decline`, `/api/sign/verify`) with `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `RateLimiter`, PNG validation, and **zero CAPTCHA gates (`#203`)**.
  - Implement `sign.signer.mail_data` and `sign.public.otp_mail_data` + `sign.invite` / `sign.otp` / `sign.completed` email templates via [ADR-0034](../adr/0034-outbound-email.md) without storing plaintext tokens/OTPs in queues.
  - Add dedicated security invariant tests under `modules/sign/test/invariant/` (or `apps/kernel/test/invariant/`) verifying: replay rejection under concurrent submits, sequential order blocking, OTP pre-view isolation, `MODULE_OFF` opaque 404, SVG upload rejection, and token immutability trigger.
- **Acceptance Criteria:**
  1. Viewing `POST /api/sign/view` works strictly from `#fragment` POST body; `GET` query params never carry tokens; `Referrer-Policy: no-referrer` present on every response.
  2. When `require_email_otp = true`, `/api/sign/pdf` returns 403/404 until 6-digit OTP passes; 5 wrong attempts lock that OTP code.
  3. Concurrent `sign.public.submit` requests allow strictly 1 commit and reject duplicates cleanly (`409`); sequential signer 2 cannot view PDF before signer 1 completes.
  4. `pnpm test:db` and `Invariant suite (from base)` pass with zero skipped assertions.
- **Files Touched:**
  - `supabase/migrations/<ts>_crove_sign_orgless_resolver.sql` *(protected path)*
  - `packages/kernel-contract/src/index.ts` *(protected / shared-core)*
  - `apps/kernel/src/http.ts`, `apps/kernel/src/sign-link.ts`, `apps/kernel/src/mail-templates.ts` *(protected path: `http.ts`)*
  - `modules/sign/src/{public-commands,sign-mail}.ts`, `modules/sign/test/*.db.test.ts`
  - `modules/sign/test/invariant/*.test.ts` *(protected invariant path)*.

### Slice 1c: `Ký kết` / `eSign` App UI, PDF Field Placer, Vy AI Proposals & E2E

- **Proposed Issue Title:** `feat(sign): build Ky ket app UI, PDF field placer, mobile signing ceremony, and Vy proposals`
- **Scope:**
  - Add `'sign'` (`Ký kết` / `eSign`) to `apps/app/src/lib/apps.ts`, `apps/app/src/lib/modules.ts`, `apps/app/src/router.tsx`, and `apps/app/src/i18n/messages/{vi,en}.ts`.
  - Build Envelope List, Prepare & Field Placer (pure-JS `pdfjs-dist` without `.wasm` files in `apps/app/dist`), Public Signing Ceremony (`/-/sign#<token>`, mobile `375px`+, draw/type PNG signature generator), and local Web Crypto SHA-256 Verify Document screen.
  - Register `AI_FEATURES` `'sign.field_propose'` and `'sign.clause_summary'` in `packages/agent`, implement `modules/sign/src/ai.ts` (`metered()`, `withAiScope`, `tools: []`, deterministic bounds & quote verifier) + prompt-injection extraction/AI redteam tests.
  - Add Playwright E2E smoke test on `docker compose` stack covering: upload -> manual & AI-disabled fallback -> copy Zalo link -> sequential sign (with email OTP checked via Mailpit) -> seal -> download & verify SHA-256 -> `MODULE_OFF` 404.
- **Acceptance Criteria:**
  1. App switcher toggles `Ký kết` / `eSign` cleanly per org; sidebar fits `1366x768` with unique labels.
  2. `apps/kernel/test/container/image-check.mjs` passes (zero `.wasm` / prohibited parsers shipped in `apps/app/dist` or kernel image).
  3. Vy field proposals render with `"Đề xuất"` (`proposal`) styling, require human click to apply, never auto-send, and core flow passes E2E when AI is turned off.
  4. Mobile `375px` E2E signing ceremony completes without CAPTCHA and matches `sealed_sha256` in `/sign/verify`.
- **Files Touched:**
  - `packages/agent/src/{meter,index}.ts`, `packages/agent/test/*` *(shared-core / agent boundary)*
  - `modules/sign/src/ai.ts`, `modules/sign/test/ai-redteam.test.ts`
  - `apps/app/package.json` *(protected path if adding `pdfjs-dist`)*, `apps/app/src/lib/{apps,modules,sign-hash}.ts`, `apps/app/src/router.tsx`, `apps/app/src/i18n/messages/{vi,en}.ts`, `apps/app/src/routes/sign-*.tsx`, `apps/app/src/components/sign/*`
  - `packages/e2e/tests/sign.spec.ts`.

### Slice 2: Reusable Templates, Direct Links, Engage/HR Handoffs & Pluggable Vietnamese CA Adapter

Derived into focused Slice 2 issues (after Slice 1a-1c land cleanly and incorporating 2026-11-17 owner decisions `A1`-`A4`):

1. **Slice 2a - Reusable Templates, Direct Signing Links (`A1`), Roles/Attachments (`A2`) & Deterministic PDF Text Tags (`A3`) (`M3 Paid pilot` / `priority:P2`):**
   - **Title:** `feat(sign): add reusable eSign templates, direct signing links, role kinds, and PDF tag parser`
   - **Scope:**
     - `crove_sign.template`, `template_role` (`Signer` / `Approver` / `CC` per `A2`), `template_field`, and `template_direct_link` (`MACHINERY` per `A1`) migration + CRUD + one-click envelope instantiation + `/sign/templates` UI.
     - Public direct signing link flow `/-/sign/d#<token>` on 1-signer templates (`POST /api/sign/direct/{view,pdf,otp/request,otp/verify,start}`, pre-registered in `route-coverage.test.ts` `PENDING` and `app-gate-routes.test.ts` `pending` under `#3525`), IP + email/token rate limits, optional email OTP, `org_app_on` + entitlement opaque `404`, single-use submit token returned without storing plaintext token (`A1`).
     - Dedicated lightweight `Approver` ceremony UI without drawing, `CC` completion copy, and size-capped SHA-256 sealed PDF + Audit Certificate email attachments via [ADR-0034](../adr/0034-outbound-email.md) (`A2`).
     - Deterministic PDF text tag parser (`{{signature, r1}}`, `{{date, r1}}`, `{{text, r1}}`) inside `crove-extract` with 100% AI-off parity, and Audit Certificate summary page sized to match the document's last page (`A3`).
   - **Files:** `supabase/migrations/*` *(protected)*, `apps/kernel/src/http.ts` *(protected)*, `apps/kernel/test/invariant/{route-coverage,app-gate-routes}.test.ts` *(protected)*, `apps/extract/src/{parse,seal}.ts` *(protected)*, `modules/sign/src/{templates,direct,sign-mail}.ts`, `apps/app/src/routes/sign-{templates,direct}.tsx`.

2. **Slice 2b - Engage Quote & HR Labor Contract Handoffs + Strict HR Visibility (`A4`) (`M3 Paid pilot` / `priority:P2`):**
   - **Title:** `feat(sign): hand off Engage quotes and HR contracts to Ludy eSign`
   - **Scope:** [ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md) browser-carried handoff + `source_kind = 'crm_quote' | 'hr_contract'` & `source_id` tracking + outbox event `sign.envelope.completed` so Finance/Engage/HR mark documents `"Đã ký kết"` with a link to the sealed PDF without cross-module hard FKs, plus strict `owner` / `admin` / `created_by` visibility enforcement on `source_kind = 'hr_contract'` envelopes across queries, commands, and downloads (`A4`).
   - **Files:** `modules/crm/src/quotes.ts`, `modules/hr/src/contracts.ts` (or contract service), `modules/sign/src/{handoff,queries,commands}.ts`, `apps/app/src/routes/crm-*.tsx`, `apps/app/src/routes/hr-*.tsx`.

3. **Slice 2c - Pluggable Vietnamese Public CA Adapter & Legal Compliance Sign-off (`M3 Paid pilot` / `priority:P2`):**
   - **Title:** `feat(sign): add pluggable Vietnam CA adapter (sandbox, VNPT SmartCA, Viettel MySign, MISA WeSign)`
   - **Scope:** Package `packages/sign` (`CA_PROVIDERS = ['sandbox', 'vnpt_smartca', 'viettel_mysign', 'misa_wesign']`, interface `CaSigningAdapter`, `reconcile_only` async callback/polling flow matching `@ludy/einvoice`, offline `sandbox` adapter, encrypted org credentials in `crove_sign.ca_connection` `MACHINERY`, `crove_sign.ca_signing_request`, PAdES-LTV CMS assembly in `crove-extract` `pdf_embed_cms`), UI provider setup, and `[commentary]` **owner-action legal gate (`#62`)** validating Law `20/2023/QH15` / Decree `23/2025/ND-CP` & PDPL `91/2025/QH15` consent wording before enabling external CA signing for pilot tenants.
   - **Files:** `packages/sign/package.json` *(protected)*, `packages/sign/src/{index,adapter,sandbox,vnpt-smartca,viettel-mysign,misa-wesign}.ts`, `supabase/migrations/*` *(protected)*, `apps/extract/src/{cms,seal}.ts`, `modules/sign/src/ca.ts`, `apps/app/src/routes/sign-settings.tsx`.

### Slice 3: Suite Handoffs & Proactive Vy `Hôm nay` (`#3811`, `#3812`, `#3813`)

Benchmarked in [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md) (`M3 Paid pilot` / `priority:P2`):

1. **Slice 3a ([#3811](https://github.com/DOS/Ludy/issues/3811)) - Shared Meeting Minutes Handoff & Reader-Scoped Confidentiality:**
   - **Title:** `feat(sign,meetings): add shared meeting minutes eSign handoff and reader-scoped confidentiality (Slice 3a)`
   - **Scope & Data/Command Impact:**
     - Extend `SIGN_SOURCE_KINDS` and `crove_sign.envelope.source_kind` with `'meeting_minutes'` (`source_id = meeting.id`, zero cross-module hard FKs).
     - Offer `Ký xác nhận qua eSign` on `Ludy Notes -> Cuộc họp` **only** when the meeting's minutes have been explicitly shared by the recorder (never private unshared drafts under [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) / [ADR-0049](../adr/0049-member-scoped-vy.md)) and `sign` is enabled ([ADR-0031](../adr/0031-module-enablement.md) + [ADR-0053](../adr/0053-per-org-app-enablement.md); zero `sign.*` calls when `MODULE_OFF`).
     - Deterministically generate a clean A4 PDF 1.4 summary of shared minutes (title, date/time, attendees, shared summary, decisions, action items, signature placeholders), prefill attendees/external participants, and surface live eSign status badge (`Nháp`, `Đang chờ ký`, `Đã ký xác nhận`, `Từ chối / Đã hủy`, `Hết hạn`) + `Tải bản đã ký` on the meeting screen.
   - **Confidentiality & AI-Off Invariants:**
     - Enforce [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) reader-scoped visibility across `crove_sign` RLS, `can_read_sign_file`, and `modules/sign` queries/commands (`404` zero-existence-oracle parity for non-readers, including `owner`/`admin` when a meeting is attendees-only and they were not shared on it): signed/completed envelopes remain legal records under eSign retention (creator + active readers keep access across `text_retention_date` expiry and meeting deletion), while unsigned/in-flight envelopes strictly follow active meeting reader scope even for `created_by` and are voided/erased on meeting deletion or retention purge (system workers and single-use capability tokens preserved).
     - Reuses already-approved shared minutes or manual notes; works 100% identically with AI off, and a human explicitly reviews and sends every envelope.
     - The org setting "Ký biên bản họp" (#4703, owner decision 2026-11-24, `ludy_kernel.tenant.meeting_minutes_esign`, off by default, owner or admin changes it) gates creating a `meeting_minutes` envelope: `assertCanCreateMeetingMinutesEnvelope` refuses with `409 SIGN_MINUTES_SIGNING_OFF` while it is off, for `sign.envelope.create` and the template instantiate alike; nothing about an existing envelope (read, download, void) depends on it.
     - Reading is wider than acting (#4530): every reader of the meeting reads a `meeting_minutes` envelope, but only its creator, an `owner` or an `admin` edits the draft (`sign.envelope.update`, `sign.signer.add`/`remove`/`reorder`, `sign.field.set`), sends it (`sign.envelope.send`), reminds its signers (`sign.envelope.remind`), or issues a signing link (`sign.signer.create_link`) or an in-person signing session (`sign.signer.start_in_person`); a reader who is none of them gets `403 SIGN_FORBIDDEN` after the `404` zero-existence parity check. Other kinds keep their own rules.
     - Bound to the minutes by the server (#4532): only the meeting's **recorder**, an org `owner` or an `admin` creates a `meeting_minutes` envelope, and only if they can read the minutes (`sign.envelope.create`, `sign.template.instantiate` and the RLS insert path `ludy_sign.can_create_meeting_minutes_envelope`; owner decision on #4530); a plain reader of the shared minutes gets `403 SIGN_FORBIDDEN`, and an owner or admin of an attendees-only meeting they were not shared on still gets the `404`. `ludy_sign.envelope.source_revision` is a sha256 of the published minutes (the published result and the published action items) that a `BEFORE INSERT` trigger sets from the database, never from client input, and that cannot change afterwards; rows from before it hold `'legacy'`, which never matches, so they read as stale. `sign.envelope.by_source` returns `stale` from that revision (the `[#hash]` in the title is cosmetic and no longer read), and `sign.envelope.send` refuses an envelope whose minutes changed, predate the revision or are no longer shared with `409 SIGN_MINUTES_CHANGED`: the recorder hands off again. The meeting screen shows, per meeting, the envelope for the current minutes first (signed, then in flight, then draft, then newest), so a newer draft never hides a signed envelope of the current minutes. Not enforced: the server does not prove the PDF's bytes are the minutes (the PDF is built in the browser); a text check in `crove-extract` is a separate issue if a pilot asks.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_meeting_minutes.sql` *(protected)*, `packages/kernel-contract/src/index.ts` *(protected / shared-core)*, `modules/sign/src/{hr-visibility,queries,commands,handoff}.ts`, `modules/meetings/src/*`, `apps/app/src/routes/meeting-*.tsx`, `modules/sign/test/*.db.test.ts`.

2. **Slice 3b ([#3812](https://github.com/DOS/Ludy/issues/3812)) - Project Acceptance Minutes -> eSign -> Finance Sales Invoice Draft Bridge:**
   - **Title:** `feat(sign,projects): add project acceptance minutes eSign handoff, Vy deliverable draft, and Finance invoice bridge (Slice 3b)`
   - **Scope & Data/Command Impact:**
     - Extend `SIGN_SOURCE_KINDS` and `crove_sign.envelope.source_kind` with `'project_acceptance'` (`source_id = project.id`, zero cross-module hard FKs).
     - Add `Lập biên bản nghiệm thu` on `Ludy Dự án` project detail (hidden cleanly when `sign` is `MODULE_OFF`), generate an A4 `Biên bản nghiệm thu bàn giao` PDF with Party A / Party B signature blocks, show live status (`Đã ký nghiệm thu` + `Tải bản đã ký`), and once sealed provide a one-click [ADR-0050](../adr/0050-quote-acceptance-sales-order-and-accounting-handoff.md) browser-carried link opening `Ludy Kế toán`'s sales document / e-invoice draft form prefilled with the project title and sealed acceptance reference (human enters/confirms amounts and issues).
   - **AI Feature Key & 100% AI-Off Parity:**
     - Register `'sign.acceptance_draft'` in `AI_FEATURES` (`packages/agent/src/meter.ts`, `withAiScope` + `metered()`, `tools: []` per [ADR-0018](../adr/0018-untrusted-content.md)) summarizing completed project tasks into 3-5 concise tainted `Đề xuất` handover bullets verified deterministically against real project task titles/IDs.
     - When AI is off, kill-switched, or out of budget, the acceptance builder populates the deliverable table directly from completed project tasks with 100% parity.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_project_acceptance.sql` *(protected)*, `packages/kernel-contract/src/index.ts` *(protected / shared-core)*, `packages/agent/src/meter.ts` *(shared-core)*, `modules/sign/src/{ai,commands,queries}.ts`, `modules/projects/src/*`, `apps/app/src/routes/{project-*,finance-*}.tsx`, AI red-team & DB tests.

3. **Slice 3c ([#3813](https://github.com/DOS/Ludy/issues/3813)) - Expiring & Declined Envelopes on Vy `Hôm nay` + Single 24h Pre-Expiry Reminder:**
   - **Title:** `feat(sign,kernel): surface expiring and declined envelopes on Vy Today and add 24h pre-expiry email reminder (Slice 3c)`
   - **Scope & Data/Command Impact:**
     - Surface pending envelopes expiring within 48h and unacknowledged declined envelopes deterministically on Vy's `Hôm nay` (`Today`, `Hôm nay cần bạn`) screen with direct links to `/o/$orgSlug/sign/envelopes/$envelopeId` and quick Zalo link copy/action.
     - Add `auto_remind_before_expiry BOOLEAN NOT NULL DEFAULT true` on `crove_sign.envelope` and `pre_expiry_reminded_at TIMESTAMPTZ` on `crove_sign.signer`; send at most one automatic polite reminder email ~24h before `expires_at` (`ADR-0034`) to pending/viewed `delivery_mode = 'email'` signers (`ADR-0053` `work` gated on `org_app_on(org_id, 'sign')`, respecting `mail_suppression`, per-org error isolation, and zero plaintext tokens stored in queues).
   - **Confidentiality & AI-Off Invariants:**
     - Strictly enforces `hr_contract` and `meeting_minutes` reader visibility and `org_app_on(org_id, 'sign')` on `Today` feed queries.
     - Uses deterministic SQL/rule evaluation with **zero LLM calls** (100% AI-off by design).
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_pre_expiry_reminder.sql` *(protected)*, `modules/sign/src/{queries,commands,sign-mail,manifest}.ts`, `apps/kernel/src/mail-templates.ts`, Vy `Today` feed module/UI (`modules/vy/*` or `apps/app/src/routes/today*.tsx`), PostgreSQL 17 DB & component tests.

### Slice 4: Operational Parity, Vietnam SME Essentials & AI-Native Agreement Lifecycle (`#3817` - `#3822`)

Benchmarked in [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md) (`M3 Paid pilot` / `priority:P2`):

1. **Slice 4a ([#3817](https://github.com/DOS/Ludy/issues/3817)) - Company Stamp Field, Saved Signature/Stamp Profile & 1-Click Initial-All-Pages:**
   - **Title:** `feat(sign,extract): add company stamp field, saved member signature/stamp profile, and 1-click initial-all-pages (Slice 4a)`
   - **Scope & Data/Command Impact:**
     - Add `field_type = 'stamp'` on `crove_sign.field` and `crove_sign.template_field` for red corporate/title stamp boxes rendered cleanly by `crove-extract` `pdf_seal` (validated PNG `<= 256 KB`, zero SVG/XSS).
     - Add `crove_sign.member_signature` (saved member drawn/typed signature & initials) and `crove_sign.org_stamp` (`owner`/`admin` RBAC corporate/title stamp images) with `Runtime.execute()` CRUD commands, `crove_kernel.org_purge`, `DATA_CLASSES`, `PERSONAL_DATA_COLUMNS`, and `rls-matrix.db.test.ts` coverage.
     - Add 1-click **`Ký nháy tất cả các trang`** helper on multi-page contracts/templates placing aligned `initial` boxes across pages `1..N-1` (bottom-right or bottom-left margin).
   - **AI-Off & Security Invariants:** 100% deterministic offline operation on `docker compose up` with AI off; strict PNG magic-byte + dimension validation (`png.ts`) and tenant RLS isolation.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_stamp_saved_profiles.sql` *(protected)*, `packages/kernel-contract/src/{index,manifest}.ts` *(protected / shared-core)*, `packages/kernel/src/personal-data.ts` *(protected)*, `apps/kernel/src/org-purge.ts` *(protected)*, `packages/extract-contract/src/index.ts` *(protected)*, `apps/extract/src/seal.ts` *(protected)*, `modules/sign/src/{commands,queries,templates,sealing,png}.ts`, `apps/app/src/components/sign/*`, `packages/db/test/rls-matrix.db.test.ts`.

2. **Slice 4b ([#3818](https://github.com/DOS/Ludy/issues/3818)) - Structured `dropdown` / `radio` Fields & Verified Signer Supporting Attachments:**
   - **Title:** `feat(sign,extract): add dropdown/radio fields and verified signer supporting attachments (Slice 4b)`
   - **Scope & Data/Command Impact:**
     - Extend `field_type` with `'dropdown'`, `'radio'` (`options_json` bounded `<= 50` options, flattened into PDF content streams by `crove-extract` `pdf_seal` with full Vietnamese diacritics + deterministic `{{dropdown, r1, ...}}` text tag parsing) and `'attachment'`.
     - Allow senders to request supporting documents (`CCCD`, `Giấy ĐKKD`, `Giấy ủy quyền`) from signers during `/-/sign` via `POST /api/sign/attachment`: bounded `<= 10 MB` PDF/PNG/JPEG, magic-byte verified, stored via [ADR-0013](../adr/0013-evidence-storage-and-integrity.md) `crove_kernel.file` (`source = 'sign_attachment'`, excluded from Finance OCR), with `sha256` recorded in `crove_sign.signing_event` (`attachment_uploaded`) and the Audit Certificate.
   - **Security & AI-Off Invariants:** Public `/api/sign/attachment` enforces active token validity, OTP precondition (if `require_email_otp = true`), `org_app_on(org_id, 'sign')`, per-IP/token rate limits, strict MIME + magic-byte checks, `can_read_sign_file` confidentiality (`hr_contract` & `meeting_minutes` aware), and zero existence oracle (`404`); 100% deterministic with AI off.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_choice_attachments.sql` *(protected)*, `packages/kernel-contract/src/index.ts` *(protected / shared-core)*, `packages/kernel/src/files.ts` *(protected)*, `apps/kernel/src/http.ts` *(protected)*, `apps/kernel/test/invariant/{route-coverage,app-gate-routes}.test.ts` *(protected)*, `packages/extract-contract/src/index.ts` *(protected)*, `apps/extract/src/{parse,seal}.ts` *(protected)*, `modules/sign/src/{commands,public-commands,sealing,templates}.ts`, `apps/app/src/{routes/sign-*,components/sign/*}`.

3. **Slice 4c ([#3819](https://github.com/DOS/Ludy/issues/3819)) - In-Flight Recipient Correction & Audited Signer Delegation:**
   - **Title:** `feat(sign): add in-flight recipient correction and audited signer delegation (Slice 4c)`
   - **Scope & Data/Command Impact:**
     - Add `sign.signer.correct_recipient` (`R2`, human-only): allows envelope `created_by` / org `owner` / `admin` to fix a typo in an unsigned signer's name, email, phone, or delivery mode on a `sent` / `partially_signed` envelope **without voiding already-completed signatures**, atomically revoking prior tokens/OTPs for that signer, appending `signer_corrected` to `signing_event`, and re-sending/minting the updated invitation.
     - Add `allow_delegation BOOLEAN NOT NULL DEFAULT false` on `crove_sign.envelope` and `POST /api/sign/delegate` (`sign.public.delegate`): allows a pending recipient on `/-/sign` to delegate signing authority (e.g., purchasing contact -> company Director `giamdoc@example.com`) with name, email, and reason, atomically consuming/revoking the delegator's token, recording `delegated_from_name` / `delegated_from_email` + `signer_delegated` in `signing_event` and the Audit Certificate.
   - **Security & Anti-Relay Invariants:** Preserves already-signed signers and PDF integrity; prevents open mail relay via strict per-signer delegation cap (`delegation_count <= 2`), single-mailbox RFC validation, `mail_suppression` check, and IP/token rate limiting; 100% deterministic with AI off.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_correct_delegate.sql` *(protected)*, `apps/kernel/src/{http,mail-templates}.ts` *(protected: `http.ts`)*, `apps/kernel/test/invariant/{route-coverage,app-gate-routes}.test.ts` *(protected)*, `modules/sign/src/{commands,public-commands,sign-mail,sealing}.ts`, `modules/sign/test/invariant/*.test.ts` *(protected)*, `apps/app/src/routes/sign-*.tsx`.

4. **Slice 4d ([#3820](https://github.com/DOS/Ludy/issues/3820)) - Isolated In-Person Host Signing Ceremony & Self-Service Public Template Hub:**
   - **Title:** `feat(sign): add in-person host signing ceremony and self-service public template hub (Slice 4d)`
   - **Scope & Data/Command Impact:**
     - **In-Person Host Signing (`Ký trực tiếp tại quầy`):** authenticated org member on `/o/$orgSlug/sign/envelopes/$envelopeId` starts an audited face-to-face signing session (`sign.signer.start_in_person`, `R2`) for a pending signer on the same tablet/laptop, recording `host_user_id` and `in_person_signed` in `crove_sign.signing_event` and the Audit Certificate.
     - **Self-Service Public Template Hub (`/-/sign/p/$orgSlug`):** optional toggle `listed_on_public_hub = true` on `crove_sign.template_direct_link` publishing a clean, zero-CAPTCHA (`#203`) public directory (`POST /api/sign/hub/view`) of opted-in active 1-signer templates (NDA, service intake, consent form).
   - **Security & Isolation Invariants:** Handing the device in In-Person mode opens the isolated `/-/sign#<token>` token ceremony (`credentials: 'omit'`, locked kiosk header with no back-links to `/o/$orgSlug/*` so customer taps never expose tenant screens or session cookies); Public Hub exposes only opted-in active 1-signer templates and returns opaque `404` when `org_app_on(org_id, 'sign')` or entitlement is off ([ADR-0053](../adr/0053-per-org-app-enablement.md)); 100% deterministic with AI off.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_in_person_hub.sql` *(protected)*, `packages/kernel-contract/src/screens.ts` *(protected / shared-core)*, `apps/kernel/src/http.ts` *(protected)*, `apps/kernel/test/invariant/{route-coverage,app-gate-routes}.test.ts` *(protected)*, `modules/sign/src/{commands,direct-public,templates,sealing}.ts`, `apps/app/src/{router.tsx,routes/sign-*.tsx}`.

5. **Slice 4e ([#3821](https://github.com/DOS/Ludy/issues/3821)) - Post-Signature AI Obligation & Renewal Extraction, Renewals View & Vy `Hôm nay` Alerts:**
   - **Title:** `feat(sign,agent): add post-signature AI obligation & renewal extraction, renewals view, and Vy Today alerts (Slice 4e)`
   - **Scope & Data/Command Impact:**
     - Create `crove_sign.envelope_obligation` (`org_id`, `id`, `envelope_id`, `counterparty_name`, `effective_date`, `expiry_date`, `renewal_notice_days`, `auto_renew`, `contract_value NUMERIC(20,4)`, `currency`, `obligations_json` `{ due_date, title, status }[]`) with `sign.obligation.upsert` (`R1`, human-confirmed) and full `DATA_CLASSES`, `PERSONAL_DATA_COLUMNS`, `org_purge`, and `rls-matrix.db.test.ts` coverage.
     - Add `Sắp gia hạn / Nghĩa vụ` filter/tab on `/o/$orgSlug/sign/envelopes` and surface confirmed upcoming renewal notice windows (`<= 30` days) and overdue contract obligations deterministically on Vy's `Hôm nay` screen.
   - **AI Feature Key, Money & Confidentiality Invariants:**
     - Register `'sign.obligation_extract'` in `packages/agent` (`withAiScope` + `metered()`, `tools: []` per [ADR-0018](../adr/0018-untrusted-content.md)): Vy proposes tainted `Đề xuất` dates, `contract_value` (strict decimal strings via `@ludy/l10n-vn`, never JS floats), auto-renewal notice window, and payment/delivery milestones pinned to `{ pageNumber, quoteExcerpt }` verified deterministically against PDF text.
     - Works 100% manually when AI is off; strictly enforces `hr_contract` and `meeting_minutes` confidentiality across obligation queries and Vy `Hôm nay` alerts.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_obligations.sql` *(protected)*, `packages/kernel-contract/src/{index,manifest}.ts` *(protected / shared-core)*, `packages/kernel/src/personal-data.ts` *(protected)*, `apps/kernel/src/org-purge.ts` *(protected)*, `packages/agent/src/meter.ts` *(shared-core)*, `modules/sign/src/{ai,commands,queries}.ts`, `modules/vy/*`, `apps/app/src/routes/sign-*.tsx`, `packages/db/test/rls-matrix.db.test.ts`, AI red-team tests.

6. **Slice 4f ([#3822](https://github.com/DOS/Ludy/issues/3822)) - Sender-Approved Counterparty AI Summary, PDF Version Diff & Vietnamese SME Starter Contract Drafter:**
   - **Title:** `feat(sign,agent,extract): add sender-approved counterparty AI summary, PDF version diff, and Vietnamese SME contract drafter (Slice 4f)`
   - **Scope & Data/Command Impact:**
     - **Sender-Approved Counterparty Summary on `/-/sign`:** optional sender toggle `share_summary_with_signers = true` on `crove_sign.envelope` publishing the human-reviewed, page-cited summary of key terms onto `/-/sign` with clickable page jumps and an explicit reference-only disclaimer.
     - **PDF Contract Version Diff (`So sánh bản sửa đổi`):** deterministic page/clause text diff between two uploaded PDFs (e.g., Draft `v1` vs Counterparty-edited `v2`) via `crove-extract` inspected text, plus optional metered Vy commercial risk delta summary (`'sign.version_diff'`).
     - **Vietnamese SME Starter Contract Drafter (`Soạn hợp đồng mẫu`):** built-in Vietnamese/bilingual starter templates (`NDA 2 chiều`, `Hợp đồng dịch vụ`, `Biên bản nghiệm thu`, `Biên bản thanh lý`, `Hợp đồng cộng tác viên`) generating clean A4 PDFs with embedded `{{signature, r1}}` / `{{date, r1}}` tags offline, plus optional metered Vy clause customization (`'sign.contract_draft'`) under `Đề xuất` for human review before creating an envelope or template.
   - **AI Feature Keys, Zero-Public-LLM & AI-Off Invariants:**
     - `'sign.version_diff'` and `'sign.contract_draft'` run strictly in `packages/agent` (`withAiScope` + `metered()`, `tools: []` per [ADR-0018](../adr/0018-untrusted-content.md)) with deterministic citation/clause checks.
     - Counterparty summary on `/-/sign` serves pre-approved static data with **zero unauthenticated public LLM calls or budget drain**; PDF version diff and all 5 Vietnamese starter contract PDFs work **100% offline when AI is off**.
   - **Files Touched:** `supabase/migrations/<ts>_crove_sign_shared_summary.sql` *(protected)*, `packages/agent/src/meter.ts` *(shared-core)*, `packages/extract-contract/src/index.ts` *(protected)*, `apps/extract/src/*` *(protected)*, `modules/sign/src/{ai,commands,public-commands,drafter,diff}.ts`, `apps/app/src/routes/sign-*.tsx`, AI red-team & DB tests.

### Slice 5: Vietnam Legal Compliance, Contract Vault Q&A, Webhooks, MCP/REST API, Playbook & Signer KYC (`#4437` - `#4443`)

Grounded in [esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md) and [scope.md](../product/scope.md) (`M3 Paid pilot` / `priority:P2`):

1. **Slice 5 Docs ([#4437](https://github.com/DOS/Ludy/issues/4437)) - Vietnam eSign Legal Research (2025-2026) & Slice 5 Architecture Plan:**
   - **Title:** `docs(sign): add Vietnam eSign legal research (2025-2026) and Slice 5 architecture plan`
   - **Scope:** Author [esign-vietnam-legal-2026.md](../research/esign-vietnam-legal-2026.md) covering Law `20/2023/QH15` (`Art. 4.2`, `Art. 22.4`, `Art. 34-36`), Decree `23/2025/ND-CP` (TSP 10B VND deposit / 300k subscribers, Level 3 security, 10-year license vs unlicensed B2B software consuming licensed CAs), Decree `85/2021/ND-CP` (MOIT CeCA), Decree `337/2025/ND-CP` (statutory electronic labor contracts & 24h Ministry of Home Affairs national eContract ID), PDPL `Law 91/2025/QH15`, Decree `53/2022/ND-CP`, and the 6-item [#62](https://github.com/DOS/Ludy/issues/62) lawyer checklist; record Slice 5 decisions and specs in `esign.md` and `esign.vi.md`.
   - **Files Touched:** `docs/research/esign-vietnam-legal-2026.md`, `docs/plan/esign.md`, `docs/plan/esign.vi.md` *(docs-only)*.

2. **Slice 5 Step 0 ([#4438](https://github.com/DOS/Ludy/issues/4438)) - Pre-Register Protected Invariant Entries for Parallel Slice `5b`-`5e` Execution:**
   - **Title:** `test(invariant): pre-register eSign Slice 5 tables, API routes, MCP reads, and webhook keeping command`
   - **Scope:**
     - `apps/kernel/test/invariant/rls-matrix.db.test.ts`: register `crove_sign.{webhook,webhook_delivery,api_key}` in `MACHINERY` + `PENDING_TABLES` (definer-only, zero login-role grants), and register `crove_sign.{playbook_rule,playbook_check,kyc_check}` in `PENDING_TABLES` with tenant row factories (`apply_tenant_rls`).
     - `apps/kernel/test/invariant/route-coverage.test.ts` & `apps/kernel/test/invariant/app-gate-routes.test.ts`: add `GET /api/v1/sign/envelopes`, `GET /api/v1/sign/envelopes/:id`, `GET /api/v1/sign/envelopes/:id/sealed`, `GET /api/v1/sign/envelopes/:id/certificate`, `GET /api/v1/sign/templates`, and `POST /api/v1/sign/envelopes/from-template` in `PENDING` / `pending`.
     - `apps/kernel/test/invariant/mcp-scope.db.test.ts`: add optional `SIGN_READS` allow-list (`'sign.mcp.envelopes:ludy.read'`, `'sign.mcp.envelope_get:ludy.read'`, `'sign.mcp.renewals:ludy.read'`, `'sign.mcp.templates:ludy.read'`).
     - `apps/kernel/test/invariant/app-gate-keeping.test.ts`: add optional `PENDING_SIGN_HOOK = ['sign.hook.record']`.
   - **Files Touched:** `apps/kernel/test/invariant/{rls-matrix.db.test,route-coverage.test,app-gate-routes.test,mcp-scope.db.test,app-gate-keeping.test}.ts` *(protected / shared-core)*.

3. **Slice 5a ([#4439](https://github.com/DOS/Ludy/issues/4439)) - `Decree 337/2025/ND-CP` HR Contract Legal Notice & Permission-Scoped Contract Vault Q&A:**
   - **Title:** `feat(sign,agent): add Decree 337/2025 HR contract legal notice and permission-scoped Contract Vault Q&A (Slice 5a)`
   - **OPC/SME Fit & Smallest Slice:** Zero new DB tables; lets owners, HR managers, and sales leads search past agreements and ask natural-language questions (`"Hợp đồng nào hết hạn quý này?"`, `"Điều khoản phạt chậm thanh toán?"`) while giving honest `Decree 337/2025/ND-CP` statutory guidance on `hr_contract` envelopes.
   - **Scope & Invariants:**
     - Render a calm bilingual (`vi`/`en`) legal notice on `source_kind = 'hr_contract'` envelopes in `/o/$slug/sign/envelopes/$id` and HR contract send-to-sign surfaces explaining `Decree 337/2025/ND-CP` (bilateral CA + TSA timestamp + qualified `eContract` authentication + `VNeID`/CCCD identification + 24h Ministry of Home Affairs national ID).
     - Add `sign.vault.search` (`R0`) + `os.sign.vault.ask` (`'sign.vault_qa'` in `packages/agent/src/meter.ts`, `withAiScope` + `metered()`, `tools: []` per [ADR-0018](../adr/0018-untrusted-content.md)): pre-filters candidates strictly by `org_app_on(org_id, 'sign')`, `hr_contract` (`owner`/`admin`/`created_by`), and [ADR-0047](../adr/0047-meeting-notes-audio-and-transcripts.md) `meeting_minutes` reader visibility before any search count or LLM snippet assembly, verifies every `{ envelopeId, pageNumber, quoteExcerpt }` citation deterministically, marks answers `Đề xuất`, and returns 100% deterministic SQL/keyword matches when AI is off.
   - **Files Touched:** `packages/kernel-contract/src/{contract,sign}.ts` *(protected / shared-core)*, `packages/agent/src/{meter,sign-ai}.ts` *(shared-core)*, `modules/sign/src/{vault,queries}.ts`, `apps/kernel/src/{rpc,sign-ai}.ts`, `apps/app/src/routes/sign-{envelopes,envelope-detail}.tsx`, `apps/app/src/i18n/messages/{vi,en}.ts`, AI red-team, UI & PG17 DB tests.

4. **Slice 5b ([#4440](https://github.com/DOS/Ludy/issues/4440)) - Signed HMAC Outbound Webhooks with Dual-Secret Rotation & Delivery Logs:**
   - **Title:** `feat(sign): add signed HMAC outbound webhooks with dual-secret rotation and delivery logs (Slice 5b)`
   - **OPC/SME Fit & Smallest Slice:** Lets an SME's ERP, CRM, Zalo OA backend, or n8n workflow react immediately to `sign.envelope.sent`, `sign.signer.signed`, `sign.envelope.completed`, `sign.envelope.declined`, and `sign.envelope.expired` without polling (100% deterministic, zero AI).
   - **Scope & Invariants:**
     - Create `MACHINERY` tables `crove_sign.webhook` and `crove_sign.webhook_delivery` (`ENABLE ROW LEVEL SECURITY`, zero runtime login-role grants, accessed strictly via `SECURITY DEFINER` SQL functions with `SET search_path = pg_catalog, pg_temp`, matching `ca_connection` and `crove_meetings.member_hook`) + rebuild `crove_kernel.org_purge`, register `DATA_CLASSES` & `PERSONAL_DATA_COLUMNS`, and graduate both tables out of `PENDING_TABLES` while keeping them in `MACHINERY`.
     - Generate `whsec_` secrets at the HTTP/RPC edge and seal via `CredentialBroker` (`meeting-hook-setup.ts` pattern) **before** `Runtime.execute()` so zero clear secrets enter DB/logs and commands carry **zero `noIdempotency: true`** (`no-idempotency.test.ts` stays untouched); support 24h dual-secret grace rotation.
     - Dispatch via the two-stage worker pattern (`sign-hook-sweep` `QUEUE_EGRESS: 'none'` -> `sign-hook-deliver` `QUEUE_EGRESS: ['tenant_url']`, `postSigned` with `Ludy-Signature: v1=...`, `Ludy-Event-Id`, `Ludy-Timestamp`, `assertWakeHostPublic` SSRF check, 8 exponential retries) and record outcomes via `sign.hook.record` (`runsWhenOff: true`, moved to `RECORDS` in `app-gate-keeping.test.ts`).
     - **Confidentiality & zero-PII rule:** completely exclude `hr_contract` and `meeting_minutes` envelopes from webhook dispatch, and restrict `payload_json` via SQL `CHECK` to non-PII identifiers/hashes only.
   - **Files Touched:** `supabase/migrations/*_crove_sign_webhooks.sql`, `*_crove_kernel_org_purge_sign_webhooks.sql` *(protected / shared-core)*, `packages/kernel-contract/src/sign.ts`, `packages/db/src/{schema,generated/database}.ts`, `packages/kernel/src/personal-data.ts` *(protected / shared-core)*, `apps/kernel/test/{org-export-coverage,invariant/rls-matrix.db.test,invariant/app-gate-keeping.test,invariant/job-egress.test}.ts` *(protected)*, `modules/sign/src/{webhooks,commands,public-commands,sealing,manifest}.ts`, `apps/kernel/src/{sign-hook,sign-worker,jobs-schema,rpc}.ts`, `apps/app/src/routes/sign-settings.tsx`, `docs/runbooks/sign-webhook.md`.

5. **Slice 5c ([#4441](https://github.com/DOS/Ludy/issues/4441)) - Read-Only eSign MCP Tools (`ludy.read`) & Scoped `/api/v1/sign/*` External REST API:**
   - **Title:** `feat(sign,mcp): add read-only eSign MCP tools and scoped /api/v1/sign/* external REST API (Slice 5c)`
   - **OPC/SME Fit & Smallest Slice:** External AI assistants (`Claude`, `ChatGPT`, `Vy` on DOS Claw) inspect non-confidential contract progress and upcoming renewals via `ludy.read`, while an SME's web store or n8n workflow reads sealed PDFs or pre-populates a **`draft`** envelope from a template for human review.
   - **Scope & Invariants:**
     - Add 4 read-only MCP tools in `apps/kernel/src/mcp-endpoint.ts` under `ludy.read`: `ludy_sign_envelopes_list` (`sign.mcp.envelopes`), `ludy_sign_envelope_get` (`sign.mcp.envelope_get`), `ludy_sign_renewals_list` (`sign.mcp.renewals`), and `ludy_sign_templates_list` (`sign.mcp.templates`), strictly excluding `hr_contract`, `meeting_minutes`, signer emails/phones, and tokens/OTPs, and verified in `mcp-scope.db.test.ts`.
     - Create `MACHINERY` table `crove_sign.api_key` (`ENABLE ROW LEVEL SECURITY`, zero runtime login-role grants, accessed strictly via `SECURITY DEFINER` SQL functions with `SET search_path = pg_catalog, pg_temp`, `ludy_sk_` generated at edge, `key_sha256 UNIQUE`, zero `noIdempotency: true`, scopes `'sign:read'`, `'sign:draft'`, `owner`/`admin` management RBAC, `org_purge`, graduated out of `PENDING_TABLES`) and 6 routes in `apps/kernel/src/http.ts` (`GET /api/v1/sign/envelopes`, `GET /api/v1/sign/envelopes/:id`, `GET /api/v1/sign/envelopes/:id/sealed`, `GET /api/v1/sign/envelopes/:id/certificate`, `GET /api/v1/sign/templates`, and `POST /api/v1/sign/envelopes/from-template` creating `status: 'draft'` only with `{ id, status: 'draft', reviewUrl }`), enforcing `org_app_on(org_id, 'sign')` + entitlement opaque `404`, excluding `hr_contract` & `meeting_minutes`, and graduating all 6 routes in `route-coverage.test.ts` and `app-gate-routes.test.ts`.
   - **Files Touched:** `supabase/migrations/*_crove_sign_api_keys.sql`, `*_crove_kernel_org_purge_sign_api_keys.sql` *(protected / shared-core)*, `apps/kernel/src/{http,mcp-endpoint,rpc,sign-api-v1}.ts` *(protected: `http.ts`)*, `packages/kernel-contract/src/sign.ts`, `packages/db/src/{schema,generated/database}.ts` *(protected / shared-core)*, `apps/kernel/test/invariant/{mcp-scope.db.test,rls-matrix.db.test,route-coverage.test,app-gate-routes.test,sign-api-v1.db.test}.ts` *(protected)*, `modules/sign/src/{api-keys,mcp,commands,queries}.ts`, `apps/app/src/routes/sign-settings.tsx`, `docs/runbooks/sign-api.md`.

6. **Slice 5d ([#4442](https://github.com/DOS/Ludy/issues/4442)) - SME Contract Playbook Checklist & Cited Redline Suggestions:**
   - **Title:** `feat(sign,agent): add SME contract playbook checklist and cited redline suggestions (Slice 5d)`
   - **OPC/SME Fit & Smallest Slice:** Ships 6 editable Vietnam SME default playbook rules out of the box (Commercial Law `2005` `Art. 301` `<= 8%` penalty cap, unilateral termination without notice, `> 30`-day payment terms, silent indefinite auto-renewal, inconvenient dispute forum, missing acceptance criteria) with zero setup.
   - **Scope, AI Key & Invariants:**
     - Create `crove_sign.playbook_rule` and `crove_sign.playbook_check` + rebuild `org_purge`, register `DATA_CLASSES` & `PERSONAL_DATA_COLUMNS`, and graduate both tables from `PENDING_TABLES`.
     - Register `'sign.playbook_check'` in `packages/agent/src/meter.ts` (`withAiScope` + `metered()`, `tools: []` per [ADR-0018](../adr/0018-untrusted-content.md)): verifies `{ pageNumber, quoteExcerpt }` deterministically, marks results `Đề xuất` (`pass | warn | fail | unknown`), provides 1-click copyable redline wording, never auto-edits PDFs or auto-declines, enforces `hr_contract` + `meeting_minutes` `404` parity, and falls back to 100% deterministic keyword/number checks + manual toggles when AI is off.
   - **Files Touched:** `supabase/migrations/*_crove_sign_playbook.sql`, `*_crove_kernel_org_purge_sign_playbook.sql` *(protected / shared-core)*, `packages/kernel-contract/src/{contract,sign}.ts`, `packages/db/src/{schema,generated/database}.ts`, `packages/kernel/src/{offboarding,personal-data}.ts` *(protected / shared-core)*, `packages/agent/src/{meter,sign-ai}.ts`, `apps/kernel/src/{rpc,sign-ai}.ts`, `apps/kernel/test/invariant/rls-matrix.db.test.ts` *(protected / shared-core)*, `modules/sign/src/playbook.ts`, `apps/app/src/{components/sign/*,routes/sign-envelope-detail.tsx,routes/sign-settings.tsx}`, AI red-team & PG17 DB tests.

7. **Slice 5e ([#4443](https://github.com/DOS/Ludy/issues/4443)) - Signer KYC Attachment Verification Check:**
   - **Title:** `feat(sign,agent,extract): add signer KYC attachment verification check (Slice 5e)`
   - **OPC/SME Fit & Smallest Slice:** Helps SMEs verify that Slice 4b `'attachment'` uploads (`CCCD`, `Giấy ĐKKD`, `Giấy ủy quyền`) match the contract's legal entity name, tax code (`MST`), and authorized signatory before invoicing or onboarding (zero new public endpoints).
   - **Scope, AI Key & Invariants:**
     - Create `crove_sign.kyc_check` + rebuild `org_purge`, register `DATA_CLASSES` and PDPL `Law 91/2025/QH15` `PERSONAL_DATA_COLUMNS` (`handling: 'erase'`), and graduate `crove_sign.kyc_check` from `PENDING_TABLES`.
     - Extract PDF attachment text inside `crove-extract` (`QUEUE_EGRESS: 'none'`), enforce `crove_sign.can_read_sign_file` (`hr_contract` + `meeting_minutes` `404` parity), never expose KYC checks on `/-/sign`, run optional workspace-member `'sign.kyc_check'` via `metered()` (`tools: []`, tainted `Đề xuất`, zero auto-reject), and preserve 100% deterministic metadata/tax-code/name checks + side-by-side manual confirmation (`"Đánh dấu đã khớp"` / `"Cần kiểm tra lại"`) when AI is off.
   - **Files Touched:** `supabase/migrations/*_crove_sign_kyc_check.sql`, `*_crove_kernel_org_purge_sign_kyc_check.sql` *(protected / shared-core)*, `packages/kernel-contract/src/{contract,sign}.ts`, `packages/db/src/{schema,generated/database}.ts`, `packages/kernel/src/{offboarding,personal-data}.ts` *(protected / shared-core)*, `packages/agent/src/{meter,sign-ai}.ts`, `apps/kernel/src/{rpc,sign-ai}.ts`, `apps/kernel/test/invariant/rls-matrix.db.test.ts` *(protected / shared-core)*, `modules/sign/src/kyc.ts`, `apps/app/src/{components/sign/*,routes/sign-envelope-detail.tsx}`, AI red-team & PG17 DB tests.

### Slice 7: CRM Merge-Variable Word Templates & Multi-File Packet Kits (`#5436`, `#3318`, `#3319`)

Owner decision (JOY, `2026-11-29` in eSign PO chat): approved Slice 7a (`Điền sẵn biến mẫu Word từ CRM và lưu bộ mẫu nhiều tệp`), built for interactive 1-by-1 SME document prep prior to owner approval of bounded SME Bulk Send (`<= 200`/batch) in Slice 8 (`2026-12-03`); high-volume bulk spam/marketing blasts remain in the Icebox ([scope.md](../product/scope.md)).

1. **Slice 7a-1 ([#5436](https://github.com/DOS/Ludy/issues/5436)) - Native `.docx` Template Merge Variables, Interactive CRM Auto-Fill & Metered `Vy` Prefill:**
   - **Title:** `feat(sign,extract,agent): add native .docx template merge variables, CRM auto-fill, and metered Vy prefill (Slice 7a-1)`
   - **OPC/SME Fit & Smallest Slice:** Eliminates repetitive weekly manual Word editing on SME agreements: upload a `.docx` containing `{{var_key}}` placeholders, fill values 1-by-1 from CRM contacts/companies/sales orders (or manually when CRM/AI are off), render a clean tagged A4 PDF (`Be Vietnam Pro`), and review the rendered PDF before sending.
   - **Scope, AI Key & Invariants:**
     - Add `source_docx_*` (`ADR-0013` triple via `ludy_kernel.file` `'sign_template_docx'`) and `merge_variables_json` on `ludy_sign.template`.
     - Extend `crove-extract` `docx_to_pdf` to extract `detectedVariables` (`<= 40` keys matching `^[a-z0-9_]{1,64}$`, excluding signing tags) across split `<w:r><w:t>` runs, and add `docx_merge_to_pdf` (`encodeJsonContractInput`) substituting variables safely with `{{` / `}}` neutralization against signing-tag injection and fail-closed checks on Track Changes/hidden text/encryption/unsafe XML. Zero `.docx` parsing in `apps/kernel`.
     - Refuse `/-/sign/d` direct signing links and `/-/sign/p` Public Hub resolution whenever `merge_variables_json` is non-empty, and require draft PDF review before sending merged envelopes (`sign.docx_merge.queued` worker relay).
     - Register `'sign.template_prefill': 'sign'` in `packages/agent/src/meter.ts` (`withAiScope` + `metered()`, `tools: []`, tainted output neutralized against braces and ungrounded values), with 100% deterministic CRM field mapping + manual inputs when AI is off.
   - **Files Touched:** `supabase/migrations/20270405070000_ludy_sign_template_docx_vars.sql` *(protected)*, `packages/db/src/{generated/database,schema}.ts`, `packages/extract-contract/src/index.ts`, `apps/extract/src/{docx-to-pdf,parse}.ts`, `packages/kernel/src/{files,file-status,queries}.ts`, `packages/kernel-contract/src/{contract,sign}.ts`, `packages/agent/src/{meter,sign-ai}.ts`, `modules/sign/src/{manifest,docx-convert,templates}.ts`, `apps/kernel/src/{sign-docx-http,sign-docx-worker,worker,outbox-hold,dead-letter,sign-ai,rpc}.ts`, `apps/app/src/{lib/sign-api,components/sign/docx-conversion-notice,routes/sign-templates,i18n/messages/{vi,en}}.ts*`, extract, AI red-team, and PG17 DB tests.

2. **Slice 7a-2 ([#5437](https://github.com/DOS/Ludy/issues/5437)) - Multi-Document Template Bundles (1-5 PDF or `.docx` Files) & Atomic Bundle Instantiation:**
   - **Title:** `feat(sign): add multi-document template bundles and atomic bundle instantiation (Slice 7a-2)`
   - **OPC/SME Fit & Smallest Slice:** Lets SMEs group a recurring multi-file packet (for example Main Agreement + Price Appendix + NDA + Acceptance Minutes) into one reusable template (`1-5` PDF or `.docx` files), place per-document fields once, and instantiate atomically into a Slice 6c multi-document envelope with `.docx` variable merges rendered per child document.
   - **Scope, AI Key & Invariants:**
     - Create `ludy_sign.template_document` (`doc_index` `1..5`, `ADR-0013` PDF + optional `.docx` triple, `merge_variables_json`, inspect columns), backfill existing `ludy_sign.template` rows into `doc_index = 1`, add `doc_index` `1..5` to `ludy_sign.template_field`, rebuild `ludy_kernel.org_purge`, register `'sign.template_document'` in `offboarding.ts`, and graduate `'crove_sign.template_document'` out of `PENDING_TABLES`.
     - Enforce aggregate `<= 5` documents, `<= 25 MiB` total file size, `<= 200` total pages, confidentiality parity in `can_read_sign_file` / `is_exportable_sign_file`, worker recovery for pending child inspections, and deny `/-/sign/d` + `/-/sign/p` whenever `doc_count > 1`.
     - Add `sign.template.document.{add,remove,reorder}` with field `doc_index` sync, extend `sign.template.instantiate` to materialize `1-5` `ludy_sign.envelope_document` + `document_id`-scoped `ludy_sign.field` rows and dispatch per-document `docx_merge_to_pdf` merges cleanly alongside metered `Vy` `sign.template_prefill` (`100%` AI-off fallback).
   - **Files Touched:** `supabase/migrations/20270405220000_ludy_sign_template_document.sql`, `20270405230000_ludy_kernel_org_purge_template_document.sql` *(protected / shared-core)*, `packages/db/src/{schema,generated/database}.ts` *(shared-core)*, `packages/kernel/src/offboarding.ts` *(shared-core)*, `packages/kernel-contract/src/{contract,sign}.ts`, `apps/kernel/test/invariant/rls-matrix.db.test.ts` *(protected / shared-core)*, `modules/sign/src/{manifest,templates,docx-convert,commands}.ts`, `apps/kernel/src/{rpc,worker,outbox-hold,sign-worker,sign-docx-worker,dead-letter}.ts`, `apps/app/src/{lib/sign-api,lib/sign-fields,lib/kernel-errors,components/sign/sign-template-packet-manager,routes/sign-templates,i18n/messages/{vi,en}}.ts*`, PG17 DB & Vitest frontend tests.

3. **Slice 7b-1 ([#5662](https://github.com/DOS/Ludy/issues/5662), PR [#5666](https://github.com/DOS/Ludy/pull/5666)) & Lean Nav F7 ([#4797](https://github.com/DOS/Ludy/issues/4797), PR [#5648](https://github.com/DOS/Ludy/pull/5648)) - 1-Click Contract Renewal, Addendum & Termination Chain, Auto-Cleared Alerts & Tabbed eSign Workspace:**
   - **Title:** `feat(sign,agent,web): one-click contract renewal, addendum, and termination chain with Vy drafting (Slice 7b-1)`
   - **OPC/SME Fit & Smallest Slice:** Eliminates re-keying contracts at renewal or amendment time: from any completed non-`meeting_minutes` contract, create a 1-click `renewal`, `addendum`, or `termination` draft with offline Vietnamese/English A4 PDFs, optional `Vy` clause suggestions (`sign.addendum_draft`), copied signers, visible multi-hop contract lineage, and automatic superseding of old renewal alerts once a renewal or termination completes. Paired with lean nav F7 (`#4797`/`#5648`), grouping `Hồ sơ ký` + `Mẫu tài liệu` on one tabbed screen while moving `Verify` to the header/`More` and `Settings` under `Cài đặt > Kết nối` (`v0.3.16` on `main`).
   - **Scope, AI Key & Invariants:**
     - Add `parent_envelope_id` + `relationship_kind` (`renewal | addendum | termination`) on `ludy_sign.envelope` (enforced via `ludy_sign.envelope_guard()` with `SET search_path = pg_catalog, pg_temp`) and `superseded_by_envelope_id` + `superseded_at` on `ludy_sign.envelope_obligation`.
     - `sign.envelope.create_followup` validates completed non-`meeting_minutes` parents, enforces `assertCanAccessEnvelopeRow`, inherits `hr_contract` `source_kind`/`source_id`, and copies parent signers cleanly (`pending`/`waiting`, zero tokens/signatures); `sign.envelope.lineage` traverses up to `20` ancestors and `50` descendants filtered by `applyEnvelopeVisibilityFilter` + `applyMeetingMinutesVisibilityFilter` so confidential envelopes never leak.
     - `sign.envelope.seal_complete` automatically marks parent obligations superseded strictly on `renewal` and `termination` (`never addendum`), excluding them from `sign.obligation.renewals_list`, `sign.obligations.today`, and `sign.mcp.renewals`.
     - `contract-drafter.ts` generates deterministic offline A4 PDFs (`contract_renewal`, `contract_addendum`, `contract_liquidation` with `Be Vietnam Pro` + `decimal.js`); `packages/agent/src/meter.ts` adds the `12th` eSign key `'sign.addendum_draft': 'sign'` (`tools: []`, tainted `Đề xuất`, `100%` AI-off parity).
   - **Files Touched:** `supabase/migrations/20270408140000_ludy_sign_envelope_lineage.sql` *(protected)*, `packages/db/src/{schema,generated/database}.ts`, `packages/kernel-contract/src/{contract-ads-projects-sign,sign,screens}.ts`, `packages/agent/src/{meter,sign-ai}.ts`, `modules/sign/src/{commands,contract-drafter,index,manifest,mcp,obligations,queries}.ts`, `apps/kernel/src/{rpc,sign-ai}.ts`, `apps/app/src/{components/sign/{envelope-lineage-card,envelope-obligations-card,followup-envelope-dialog},routes/{sign-envelope-detail,sign-envelopes,integrations},routes/settings/{pages,tabs},lib/{sign-api,sign-starter-pdf,kernel-errors,apps},i18n/messages/{vi,en}}.ts*`, PG17 DB, AI eval/red-team & Vitest tests.

4. **Slice 7b-2 ([#5695](https://github.com/DOS/Ludy/issues/5695), PR [#5696](https://github.com/DOS/Ludy/pull/5696)) - Interactive Conditional Visibility Rules, Server-Computed `decimal.js` Formulas & `sign.logic_suggest`:**
   - **Title:** `feat(sign,agent,web): conditional fields and server-side decimal.js pricing/VAT formulas (Refs #5695)`
   - **OPC/SME Fit & Smallest Slice:** Eliminates cluttered forms and manual calculator mistakes on Vietnamese SME agreements: show fields conditionally (for example Tax ID and VAT billing address only when "Issue VAT Invoice" is checked) and auto-compute subtotals, VAT (`8%` / `10%`), and grand totals accurately via `decimal.js` with 1-click SME presets (`100%` AI-off parity) and optional `Vy` logic suggestions (`sign.logic_suggest`).
   - **Scope, AI Key & Invariants:**
     - Add `number` and `formula` field types (`11` types total) plus `field_key`, `condition_json`, and `formula_json` on `ludy_sign.field` and `ludy_sign.template_field` (`20270409020000_ludy_sign_conditional_formula_fields.sql`), preserving `condition_json` forbidden on `signature`/`stamp`/`initials` so signing controls cannot be bypassed.
     - Implement pure shared recursive-descent AST parser and logic evaluator (`packages/kernel-contract/src/sign-field-logic.ts`, zero `eval`): supports `all`/`any` up to `10` rules across fields/dropdowns/checkboxes/numbers, `ROUND`, `MIN`, `MAX`, `SUM`, `IF`, `VAT`, `+ - * /`, depth `16`, `64` AST nodes, `64`-char numeric cap, and `1e21` overflow guard.
     - Hidden fields are skipped from required validation & PDF sealing (`sealing.ts`) and wiped clean including uploaded attachments on submit; signing pages preview live while `apps/kernel/src/sign-link.ts` recomputes all formulas server-side with `decimal.js` (ignoring client-submitted formula values), verifies `dependencyHash` concurrency (`STALE_DEPENDENCY` reload), and guards upstream dependency values behind `otp_required` (pre-OTP oracle protection).
     - Register `'sign.logic_suggest': 'sign'` (`13th` eSign AI key in `packages/agent/src/meter.ts`, `tools: []`, human approves before saving) alongside 1-click SME presets (`field-logic-editor.tsx`) when AI is off.
   - **Files Touched:** `supabase/migrations/20270409020000_ludy_sign_conditional_formula_fields.sql` *(protected)*, `packages/db/src/{schema,generated/database}.ts`, `packages/kernel-contract/src/{contract-ads-projects-sign,index,sign,sign-field-logic}.ts`, `packages/agent/src/{meter,sign-ai}.ts`, `modules/sign/src/{ai,commands,index,manifest,queries,sealing,shared,templates}.ts`, `modules/sign/test/{invariant/sign-formula-server-truth.db.test,sign-field-logic.test,sign-slice7b2-logic.db.test}.ts` *(protected)*, `apps/kernel/src/{rpc,sign-ai,sign-link}.ts` *(protected: `sign-link.ts`)*, `apps/app/src/{components/sign/field-logic-editor,lib/{sign-api,sign-fields},routes/{sign-ceremony,sign-envelope-detail,sign-templates},i18n/messages/{vi,en}}.ts*`, AI eval/red-team & PG17 DB tests.

### Slice 7c: Wave 2-4 Contract-to-Cash, Audit Dossiers, Vault FTS, Clause Q&A & 2-Way Intake (`#5964`, `#5965`, `#6023`, `#6022`, `#6092`, `#6139`, `#6278`)

1. **Slice 7c-1 ([#5964](https://github.com/DOS/Ludy/issues/5964), PR [#5971](https://github.com/DOS/Ludy/pull/5971), landed on `dev` at `732aae883`) - Post-Seal Contract-to-Cash Bridge & Dynamic Formula VietQR:**
   - **Title:** `feat(sign): Post-seal Contract-to-Cash Bridge (Slice 7c-1)`
   - **Scope, AI Key & Invariants:** Extends `ludy_sign.envelope_deposit` with `amount_mode` (`'fixed' | 'formula'`), `formula_field_key`, and `deposit_percent` (`1..100`) via `20270411140000_ludy_sign_dynamic_formula_deposit.sql`, atomically resolving dynamic formula-linked EMVCo NAPAS VietQR deposits on final signer completion while withholding incomplete/hidden/zero formula deposits; adds `PostSealBridgeCard` explicit human-clicked handoffs (`installedModules()`-gated) into `Ludy Kế toán` invoice drafts and `Ludy CRM` quote acceptance / deal stage updates; registers `14th` metered `Vy` key `'sign.post_seal_draft': 'sign'` (`tools: []`, `<<< >>>` fenced data, `100%` deterministic fallback when AI is off).

2. **Slice 7c-4 ([#6023](https://github.com/DOS/Ludy/issues/6023), PR [#6062](https://github.com/DOS/Ludy/pull/6062), landed on `dev` at `912c4d189`) - Full-Text Vault Page Indexing, Deterministic Portfolio Rollups & Grounded `Vy` Analytics:**
   - **Title:** `feat(sign,agent,web): full-text contract Vault page indexing, deterministic portfolio rollups and grounded Vy analytics (Slice 7c-4)`
   - **Scope & Invariants:** Creates `27th` `ludy_sign.*` table `ludy_sign.envelope_page_text` (`20270411160000_ludy_sign_envelope_page_text.sql`, `1..200` pages across `1-5` PDF/`.docx` documents, stored `tsvector` GIN index + functional GIN indexes on `envelope` title/subject and `envelope_obligation` counterparty + `ludy_kernel.org_purge` restatement), adds worker extraction & `sign.vault.backfill_page_text`, deterministic portfolio aggregation (`vault.portfolio_summary` / `buildVaultPortfolioSummary` status counts + `decimal.js` multi-currency totals), and page-indexed grounded `Vy` Vault analytics (`sign.vault_qa`).

3. **Slice 7c-5 ([#5965](https://github.com/DOS/Ludy/issues/5965), PR [#5973](https://github.com/DOS/Ludy/pull/5973), landed on `dev` at `9be5b1bf0`) - Per-Envelope & Quarterly Audit Dossier ZIP Export & Readiness Checks:**
   - **Title:** `feat(sign): add per-envelope & quarterly audit dossier ZIP export (#5965)`
   - **Scope, AI Key & Invariants:** Adds authenticated ZIP export endpoints (`GET /api/sign/envelopes/:id/dossier.zip`, `GET /api/sign/audit-dossier.zip`) in `apps/kernel/src/sign-dossier-http.ts` packaging sealed PDFs, audit certificates, source PDFs, attachments, CA/PAdES artifacts, VietQR deposit proofs, and a formula-safe CSV manifest (`csvCell`) with `sign.dossier.export` audit logging, deterministic pre-export readiness checks (`dossier.ts`), and `15th` metered `Vy` key `'sign.audit_readiness': 'sign'` (`tools: []`, grounded strictly to returned candidate IDs and deterministic counts).

4. **Slice 7c-2 ([#6022](https://github.com/DOS/Ludy/issues/6022), PR [#6064](https://github.com/DOS/Ludy/pull/6064), on `main` & `dev` at `6b5a2e56e`) - Signer Clause Q&A Threads, `Vy` Negotiation Assist & Tracked Revision Envelopes:**
   - **Title:** `feat(sign,agent,web): signer-side clause Q&A threads, Vy negotiation reply drafts and tracked revision envelopes (Slice 7c-2)`
   - **Scope, AI Key & Invariants:** Creates `28th` `ludy_sign.*` table `ludy_sign.envelope_comment` (`20270412000000_ludy_sign_envelope_comments.sql` + `20270412010000_ludy_kernel_org_purge_sign_comments.sql`, PDPL `handling: 'erase'`), inline 360px Clause Q&A drawer on `/-/sign` (strictly requiring `requireEmailOtp` enabled and verified via `otpVerifiedAt`, and excluded on `?in_person=1`, `hr_contract`, and `meeting_minutes`), internal reply/resolve (`EnvelopeCommentsCard`), `16th` metered `Vy` key `'sign.negotiation_assist': 'sign'` (`tools: []`, grounded in page quotes & 6-rule SME playbook, `100%` AI-off fallback), and 1-click tracked `revision` envelopes cloning in-flight (non-completed) parents (`relationship_kind = 'revision'`, `RevisionEnvelopeDialog`; completed contracts continue to use Renewal/Addendum/Termination).

5. **Slice 7c-3 ([#6092](https://github.com/DOS/Ludy/issues/6092), PR [#6151](https://github.com/DOS/Ludy/pull/6151), landed on `dev` at `775caa8df`) - 2-Way Self-Serve Public `.docx` Intake & Sequential Internal Countersign:**
   - **Title:** `feat(sign): 2-way self-serve public .docx intake and internal countersign (#6092)`
   - **Scope & Invariants:** Adds `template_role.fixed_user_id`, `signer.user_id`, and `envelope.pending_merge_values_json` (`20270414200000_ludy_sign_two_way_public_intake.sql`), allowing 1 external role on `/-/sign/d#` and Public Hub `/-/sign/p/<orgSlug>` (`Ký 2 bên`) to fill up to `40` `.docx` `{{var_key}}` placeholders publicly with brace neutralization (`{{`/`}}`) and `preparing -> ready` merge handshake, routed sequentially to at most 1 pre-assigned internal fixed-member countersigner surfaced on `sign.today` with 1-click `Ký đối ứng ngay` (`Countersign now`).

6. **Wave 4A E2E & Wave 4B Web/Docs Sync ([#6139](https://github.com/DOS/Ludy/issues/6139) / PR [#6140](https://github.com/DOS/Ludy/pull/6140) at `240131fa6`, [#6278](https://github.com/DOS/Ludy/issues/6278)):**
   - Playwright E2E coverage across `7c-1`, `7c-4`, `7c-5`, and `7c-2` (`e2e/tests/sign-slice7c.spec.ts`) alongside `7c-3` 2-way `.docx` intake + countersign (`e2e/tests/sign-slice7c3.spec.ts`), plus `ludy.vn/esign` (`vi`/`en`) & `v9` competitor/plan docs sync (`#6278`, all `7c-1..7c-5` `ready-for-prod` on `dev` awaiting `dev -> main` promotion while `pilot` remains `v0.3.18`).

### Slices 8-10: Bulk Send, Pre-Send Internal Approval & Custom Org Branding (`#6296`, `#6297`, `#6346`, `#6347`, `#6410`, `#6411`) & Slice 11A (`#6519`, `#6520`, landed on `dev`)

Owner decision (JOY, `2026-12-03`): approved Slice 8 (`Gửi hàng loạt từ 1 mẫu` / Bulk send from one template, capped at `<= 200` recipients per batch and `<= 1,000` recipients per 24h) for SME recurring agreements (NDAs, HR/freelance addendums, vendor terms).

1. **Slice 8a ([#6296](https://github.com/DOS/Ludy/issues/6296), PR [#6313](https://github.com/DOS/Ludy/pull/6313), landed on `dev` & `origin/main`):**
   - **Title:** `feat(sign): Bulk Send from One Template (Slice 8a backend, worker, Vy check, tests) (#6313)`
   - **Scope & Invariants:** Creates `ludy_sign.bulk_send` and `ludy_sign.bulk_send_recipient` (`<= 200` recipients/batch, `<= 1,000`/24h, `<= 5` active batches/org, full tenant RLS, `PERSONAL_DATA_COLUMNS`, `org_purge`, `offboarding`), commands `sign.bulk.{create,cancel,retry_failed,mint_link}` and queries `sign.bulk.{list,get,check_source}`, worker fan-out with per-recipient `.docx` merge, `> 25`-recipient fresh MFA (`aal2`) enforcement, and `17th` metered `Vy` feature `'sign.bulk_list_check'` (`tools: []`, tainted mapping proposals + deterministic checks).
2. **Slice 8b ([#6297](https://github.com/DOS/Ludy/issues/6297), PR [#6324](https://github.com/DOS/Ludy/pull/6324), landed on `dev` & `origin/main`):**
   - **Title:** `feat(sign): add bulk send from one template UI wizard and progress view (#6324)`
   - **Scope & Invariants:** Adds `/o/$slug/sign/bulk` and `/o/$slug/sign/bulk/$batchId` (`packages/kernel-contract/src/screens.ts`, `apps/app/src/router.tsx`), 5-step accessible wizard (`sign-bulk-wizard.tsx`) with browser-only `.csv`/`.tsv`/`.xlsx` parsing (`refuseMacros: true, refuseFormulas: true` in `sign-bulk-csv.ts`), `org.apps`-gated CRM contact picker, deterministic validation & VN/EN header heuristics (100% AI-off parity), `Vy` `sign.bulk_list_check` proposal surface (`Apply`/`Dismiss` + pre-click disabled state when AI is off/budget-stopped), live progress polling (`refetchInterval`), on-demand link minting, retry failed, cancel remaining, formula-safe CSV export (`csvCell`), unit tests (`sign-bulk-csv.test.ts`), and Playwright E2E (`e2e/tests/sign-bulk.spec.ts`).
3. **Slice 9a ([#6346](https://github.com/DOS/Ludy/issues/6346), PR [#6355](https://github.com/DOS/Ludy/pull/6355), landed on `dev` & `origin/main`):**
   - **Title:** `feat(sign): eSign Slice 9a pre-send internal approval workflow and Vy readiness brief (#6346) (#6355)`
   - **Scope & Invariants:** Adds tables `ludy_sign.template_approver` and `ludy_sign.envelope_approval_step` (`supabase/migrations/*_ludy_sign_internal_approval.sql`), contract schemas & routes `sign.template.approvers_set` and `sign.envelope.approval.{configure,request,decide,withdraw,reopen,list,brief}` (`packages/kernel-contract/src/sign-approval.ts`), 1 to 5 non-viewer approvers across `sequential`, `all`, and `any` modes, edit lock during `pending`/`approved`, send approval gate, `waitingForMyApproval` inbox filter, notifications (`sign.approval_requested`, `sign.approval_approved`, `sign.approval_changes_requested`), and `18th` metered `Vy` feature `'sign.approval_brief'` (`tools: []`, 100% deterministic readiness checks with AI off).
4. **Slice 9b ([#6347](https://github.com/DOS/Ludy/issues/6347), PR [#6374](https://github.com/DOS/Ludy/pull/6374), landed on `dev` & `origin/main`):**
   - **Title:** `feat(web,sign): pre-send internal approval UI, approvals tab, Vy readiness brief, E2E and docs (Slice 9b) (#6374)`
   - **Scope & Invariants:** Adds `EnvelopeApprovalCard` (`apps/app/src/components/sign/envelope-approval-card.tsx`), `TemplateApproversCard` (`apps/app/src/components/sign/template-approvers-card.tsx`), zero-friction OPC default vs internal-approval header CTA switching & draft lock in `sign-envelope-detail.tsx`, `Approvals` filter tab & badges in `sign-envelopes.tsx`, notification metadata/deep-links (`/o/$slug/sign/envelopes/$id`), deterministic readiness facts paired with `<AiActionButton aiModule="sign">` + tainted `<ProposalSurface>` Vy brief (1-click prefill into Request Changes note), unit tests (`sign-approval-card.test.tsx`, `ai-off-guard.test.ts`, `notifications.test.ts`), and Playwright E2E (`e2e/tests/sign-approval.spec.ts`).

### Slice 10: Custom Org Branding & Vy Invite Copy Composer (`#6410`, `#6411`) & Slice 11A (`#6519`, `#6520`)

Owner decision (A1, `2026-12-04`): let SMEs present their own company brand (logo, display name, WCAG AA accent color, default email greeting, custom footer, optional Ludy badge removal) on public signing ceremonies and invitation emails while keeping zero-setup Ludy OPC defaults when unconfigured, paired with an explicit-apply Vy invite copy composer.

1. **Slice 10a ([#6410](https://github.com/DOS/Ludy/issues/6410), PR [#6422](https://github.com/DOS/Ludy/pull/6422), landed on `dev` & `origin/main`):**
   - **Title:** `feat(sign,agent): custom org branding schema, public signing/email branding and Vy invite copy draft (Refs #6410) (#6422)`
   - **Scope & Invariants:** Adds `34th` `ludy_sign.*` table `ludy_sign.brand_settings` (`supabase/migrations/*_ludy_sign_brand_settings.sql`, owner/admin write + all-member read RLS, `org_purge`), `sign.branding.{get,save,reset}` with raster PNG/JPEG/WEBP magic-byte + `<= 64 KB` checks (SVG rejected) and WCAG AA `>= 4.5:1` contrast enforcement against white, public view payload projection (`sign-link.ts`, `sign-direct-link.ts`, `sign-public-hub.ts`), branded email template rendering across all 5 renderers (`sign-mail.ts` covering invite, remind, OTP, direct OTP, completed, and delegated mails), and `19th` metered `Vy` feature `'sign.invite_draft'` (invite copy draft with deterministic VI/EN AI-off fallback).
2. **Slice 10b ([#6411](https://github.com/DOS/Ludy/issues/6411), PR [#6456](https://github.com/DOS/Ludy/pull/6456), landed on `dev` & `origin/main`):**
   - **Title:** `feat(web,sign): custom branding settings with live preview, branded signing ceremony, Vy invite composer, E2E and docs (Refs #6411) (#6456)`
   - **Scope & Invariants:** Adds `SIGN_BRAND_ACCENT_PRESETS` & WCAG contrast/sanitization helpers in `packages/kernel-contract/src/sign.ts` + `apps/app/src/lib/sign-branding.ts` (browser `<= 256 px` / `<= 64 KB` canvas scaler rejecting SVG), `SignBrandingCard` (`apps/app/src/components/sign/sign-branding-card.tsx`) in `sign-settings.tsx` with Owner/Admin save/reset vs Member/Viewer read-only and side-by-side ceremony + invite email live preview, shared `SignBrandedHeader`/`SignBrandedFooter`/`--sign-brand-accent` CTA styling across `sign-ceremony.tsx`, `sign-direct.tsx`, and `sign-public-hub.tsx` (preserving unchanged OPC defaults when null), `VyInviteComposer` (`apps/app/src/components/sign/vy-invite-composer.tsx`) using `<AiActionButton aiModule="sign">` (`SIGN_TRIGGERS`) + tainted `<ProposalSurface>` + explicit Apply in `sign-envelope-detail.tsx` & `sign-bulk-wizard.tsx`, full EN/VI i18n, Vitest unit tests (`apps/app/test/sign-branding.test.tsx`), and mobile `375x812` Playwright E2E (`e2e/tests/sign-branding.spec.ts`).
3. **Slice 11A ([#6519](https://github.com/DOS/Ludy/issues/6519) PR [#6536](https://github.com/DOS/Ludy/pull/6536), [#6520](https://github.com/DOS/Ludy/issues/6520), shipped on `dev`) - Custom Auto-Reminder Cadence, Scheduled Worker Sweep, `Vy` Smart Remind & `Vy Today` Stalled Alerts:**
   - **Slice 11a (`#6519`, PR `#6536`, landed on `dev`):** Adds `35th` `ludy_sign.*` table `ludy_sign.reminder_settings` (`auto_remind_enabled` default `false` for zero-setup OPC safety, `first_reminder_days` `1..30`, `repeat_every_days` `1..30`, `max_reminders` `1..10`, `default_reminder_note`), per-envelope cadence override (`sign.envelope.reminder_schedule_set`), extended `sign.envelope.remind` (`subject`/`message`), scheduled worker sweep (`sign.envelope.cadence_remind_sweep` with `15m` view grace & `12h` cooldown), `SIGN_EVENT_TYPES` (`signer_auto_reminded`, `reminder_schedule_updated`), and deterministic `Vy Today` stalled-envelope alerts (`sign.envelopeStalledAfterReminders`).
   - **Slice 11b (`#6520`, shipped on `dev`):** Adds `SignReminderSettingsCard` (`apps/app/src/components/sign/sign-reminder-settings-card.tsx`) in `sign-settings.tsx` (Owner/Admin save/reset vs Member/Viewer read-only), `SignEnvelopeCadenceCard` (`apps/app/src/components/sign/sign-envelope-cadence-card.tsx`), per-signer `X/Y` progress & stalled badges in `SignerPanel`, localized timeline labels for `signer_auto_reminded` and `reminder_schedule_updated`, `SignSmartRemindDialog` (`apps/app/src/components/sign/sign-smart-remind-dialog.tsx` embedding `VyInviteComposer` with `defaultIsReminder: true`, `SIGN_TRIGGERS`-compliant `<AiActionButton aiModule="sign">`, explicit Apply & Send), EN/VI i18n, Vitest (`apps/app/test/sign-reminders.test.tsx`), and mobile `375x812` Playwright E2E (`e2e/tests/sign-reminders.spec.ts`).
4. **Slice 11B ([#6592](https://github.com/DOS/Ludy/issues/6592) PR [#6600](https://github.com/DOS/Ludy/pull/6600), [#6593](https://github.com/DOS/Ludy/issues/6593), shipped on `dev`) - Org Default Expiry, Active Extend Deadline, Zalo OA Reminder & Sealed Completion Notice Handoff:**
   - **Slice 11B-a (`#6592`, PR `#6600`, landed on `dev`):** Extends `ludy_sign.reminder_settings` with `default_expiry_days` (`1..30` nullable), `auto_remind_before_expiry_default` (default `true`), and `zalo_remind_enabled` (default `true`); auto-applies org default deadline on new envelopes/templates/bulk sends when unspecified; adds `sign.envelope.extend_expiry` (`addDays` / custom `expiresAt` / clear `null` + `expectedVersion` optimistic concurrency + pre-expiry reminder reset + `reminder_schedule_updated` `kind: 'expiry_extended'` audit event).
   - **Slice 11B-b (`#6593`, shipped on `dev`):** Upgrades `SignReminderSettingsCard` with default signing deadline presets (`Không đặt hạn`, `7`, `14`, `30` days), `autoRemindBeforeExpiryDefault`, and `zaloRemindEnabled` toggles; adds `SignExtendExpiryDialog` (`+3`/`+7`/`+14` days, custom date/time, clear deadline, poll-safe open reset) and localized `expiryExtended` timeline label; upgrades `SignZaloHandoffPanel` to support `invite`, `remind` (with `VyInviteComposer` explicit Apply), and sealed `completed` completion notice (zero private PDF download URLs, strictly blocked for `hr_contract`/`meeting_minutes` or when `social` or `zaloRemindEnabled` is off); adds Zalo handoff buttons in `SignSmartRemindDialog` & `SignerPanel`, EN/VI i18n, Vitest (`apps/app/test/sign-zalo-and-expiry.test.tsx`), and mobile `375x812` Playwright E2E (`e2e/tests/sign-zalo-and-expiry.spec.ts`).
5. **Slice 12 ([#6667](https://github.com/DOS/Ludy/issues/6667) PR [#6682](https://github.com/DOS/Ludy/pull/6682), [#6668](https://github.com/DOS/Ludy/issues/6668), shipped on `dev`) - Vietnamese SME Starter Template Pack (6 Types incl. Lease), `Vy` 1-Sentence Brief Pre-Fill & Mobile `375x812` Ceremony Dock:**
   - **Slice 12a (`#6667`, PR `#6682`, landed on `dev`):** Adds `office_house_lease` (`Hợp đồng thuê văn phòng / nhà ở`) to the 6-template SME starter pack (`SIGN_STARTER_TEMPLATE_KINDS`), exposes `sign.template.starterCatalog`, 1-click `sign.template.installStarter` (auto-rendering tagged A4 PDF + installing 2 roles & 6 pre-placed fields atomically, with optional draft envelope creation), and metered `Vy` `sign.drafter.prefillFromBrief` (tainted `Proposed` field pre-fill from a 1-sentence brief + optional CRM contact, with deterministic org/CRM AI-off fallback).
   - **Slice 12b (`#6668`, shipped on `dev`):** Adds `SignStarterGallery` (`apps/app/src/components/sign/sign-starter-gallery.tsx`) across `/sign/templates` (prominent empty state + collapsible quick-start strip) and `/sign/envelopes` (top 4 SME quick-start cards) with 1-click `installStarter` and `"Tùy chỉnh với Vy"` handoff into `ContractDrafterDialog`; upgrades `ContractDrafterDialog` with poll-safe `initialKind`, `office_house_lease`, and the 1-sentence `Vy` brief quick-fill section (`<AiActionButton aiModule="sign">`, tainted `Đề xuất` badges, deterministic org/CRM fallback, never auto-saving/sending); upgrades `SignCeremonyReadyView` with a sticky mobile bottom action dock (`fixed inset-x-0 bottom-0 z-40 sm:hidden`, `role="progressbar"`, `"Đã điền X/Y"`, `"Trường tiếp theo (còn N)"` -> `"Hoàn tất ký"` without bypassing human consent) and `SignaturePadModal` as a responsive `<640px` mobile bottom sheet (`>= 44 px` touch targets, zero horizontal overflow at `375x812`), plus Vitest (`apps/app/test/sign-starter-and-mobile.test.tsx`) and Playwright E2E (`e2e/tests/sign-starter-and-mobile.spec.ts`).
6. **Slice 13 ([#6721](https://github.com/DOS/Ludy/issues/6721) PR [#6726](https://github.com/DOS/Ludy/pull/6726), [#6722](https://github.com/DOS/Ludy/issues/6722), shipped on `dev`) - Visual Side-by-Side & Inline Word-Level Redline Diff, 1-Click Lineage Compare & Dynamic Multi-Line `.docx` Quote Tables:**
   - **Slice 13a (`#6721`, PR `#6726`, landed on `dev`):** Adds deterministic word-level `inlineSegments`, semantic `changeTags` (`money`, `date`, `term`, `party`, `clause`), and `stats.materialCount` to `sign.diff.compare`; adds a `decimal.js` repeating `.docx` quote table engine (`computeSignQuoteTable`, up to 100 rows, brace neutralization) with `quoteItems`/`quoteCurrency` on `sign.template.instantiate` and `crmQuoteId`/`quoteItems`/`quoteTotals` on `sign.template.prefill` (100% deterministic with AI off).
   - **Slice 13b (`#6722`, shipped on `dev`):** Upgrades `VersionDiffDialog` with side-by-side (`grid-cols-1 sm:grid-cols-2`) and inline word-level redline toggles, smart filter chips (`All`, `Changes only`, `Money, dates & key terms` with `materialCount` badge), compact category tags, 1-click plain-text summary copy, and poll-safe `initialV1EnvelopeId`/`initialV2EnvelopeId` auto-compare; adds 1-click `"So sánh với bản trước"` (`lineage-compare-prev-btn`) in `EnvelopeLineageCard` wired on `SignEnvelopeDetailPage`; adds `SignQuoteTableEditor` (`apps/app/src/components/sign/sign-quote-table-editor.tsx`) with live `decimal.js` subtotal/VAT/grand total preview, hides raw `items.*` scalar inputs in `InstantiateTemplateForm`, adds CRM Quote (`crmQuoteId`) picker alongside deterministic and `<AiActionButton aiModule="sign">` Vy pre-fill triggers, plus Vitest (`apps/app/test/sign-slice13-redline-and-quote.test.tsx`) and `375x812` Playwright E2E (`e2e/tests/sign-slice13-redline-and-quote.spec.ts`).
7. **Benchmark `v10` Refresh ([#6518](https://github.com/DOS/Ludy/issues/6518), `2026-12-05`):**
   - Synchronizes `docs/research/esign-competitors-and-ai-2026{.md,.vi.md}`, `docs/plan/esign{.md,.vi.md}`, and `docs/product/competitors.md` to `v10` with `Slices 8-10` landed on `dev` & promoted to `origin/main` (`pilot` at `v0.3.18`), and `Slice 11A` (`#6519`, `#6520`) + `Slice 11B` (`#6592`, `#6593`) + `Slice 12` (`#6667`, `#6668`) + `Slice 13` (`#6721`, `#6722`) shipped on `dev`.
8. **Slice 14 ([#6955](https://github.com/DOS/Ludy/issues/6955), [#6956](https://github.com/DOS/Ludy/issues/6956), shipped on `dev`) - 1-Click Counter QR Kiosk, Mobile Camera ID Capture with EXIF Strip & `Vy` Vision / Deterministic CCCD KYC:**
   - **Slice 14a (`#6955`, landed on `dev`):** Adds R0 polling query `sign.signer.in_person_status` (returning live `signerStatus`, `viewedAt`, `signedAt`, `activeInPersonExpiresAt`, `uploadedAttachments`, and `nextDueSigner`), extends `sign.kyc.run_deterministic` with optional `idQrOrText` (100% AI-off Vietnamese CCCD QR/text parsing returning masked last-4 ID digits `********XXXX` and `extractedSignerName`), and upgrades metered `Vy` `sign.kyc.analyze` (`'sign.kyc_check'`) to inspect JPEG/PNG ID photos via Vision (`needs_review`, tainted proposal, human confirm required).
   - **Slice 14b (`#6956`, shipped on `dev`):** Adds 1-click `SignCounterQrDialog` (`apps/app/src/components/sign/sign-counter-qr-dialog.tsx`) wired from `SignerPanel` and `sign-envelope-detail.tsx` (auto-mints 15m in-person token, offline SVG QR via `safeQrSvgPath`, live countdown + re-mint, 3s polling stage pills, uploaded attachment summary + jump to `EnvelopeKycCard`, 1-click next-signer handoff); adds 1-click `"Yêu cầu chụp ảnh CCCD"` quick-add in draft prep; adds client-side JPEG resize/EXIF-GPS strip (`apps/app/src/lib/sign-image-capture.ts`) and mobile rear-camera capture (`capture="environment"`, instant thumbnail preview + retake, `>= 44 px` controls, zero overflow at `375x812`) in `sign-ceremony.tsx`; upgrades `EnvelopeKycCard` with Vision `<AiActionButton aiModule="sign">`, deterministic CCCD QR/text input (`idQrOrText`), and masked last-4 ID display, plus Vitest (`apps/app/test/sign-slice14-counter-qr-id.test.tsx`) and `375x812` Playwright E2E (`e2e/tests/sign-slice14-counter-qr-id.spec.ts`).

### Slices 15 to 98: status table (2026-12-17)

Status from git: "live in `v0.3.xx`" is the first owner-approved release tag that contains the PR (deployed to `pilot`); "merged to `dev`" means in no tag yet. Each row is one issue and its PR; the per-slice detail lives in the issue and the PR's `## Acceptance` section.

| Slice | Name | Issue | PR | Status |
| --- | --- | --- | --- | --- |
| 15a | Folders, starred documents and initials | [#7353](https://github.com/DOS/Ludy/issues/7353) | [#7356](https://github.com/DOS/Ludy/pull/7356) | live in `v0.3.34` |
| 15b | Documents table and Vy folder suggestion | [#7483](https://github.com/DOS/Ludy/issues/7483) | [#7487](https://github.com/DOS/Ludy/pull/7487) | live in `v0.3.34` |
| 16 | Guided signing and form-first direct link | [#7354](https://github.com/DOS/Ludy/issues/7354) | [#7357](https://github.com/DOS/Ludy/pull/7357) | live in `v0.3.33` |
| 17 | Renewal and Deposit Radar | [#7489](https://github.com/DOS/Ludy/issues/7489) | [#7490](https://github.com/DOS/Ludy/pull/7490) | live in `v0.3.34` |
| 18 | Viewed status, Zalo reminder, signer directory, duplicate | [#7722](https://github.com/DOS/Ludy/issues/7722) | [#7728](https://github.com/DOS/Ludy/pull/7728) | live in `v0.3.38` |
| 19 | Pricing table with VAT and VietQR | [#7723](https://github.com/DOS/Ludy/issues/7723) | [#7729](https://github.com/DOS/Ludy/pull/7729) | live in `v0.3.38` |
| 20 | Clause snippets | [#7731](https://github.com/DOS/Ludy/issues/7731) | [#7733](https://github.com/DOS/Ludy/pull/7733) | live in `v0.3.38` |
| 21 | PDF to 2-step form | [#7736](https://github.com/DOS/Ludy/issues/7736) | [#7737](https://github.com/DOS/Ludy/pull/7737) | live in `v0.3.38` |
| 22 | Signature and stamp cleanup | [#7784](https://github.com/DOS/Ludy/issues/7784) | [#7790](https://github.com/DOS/Ludy/pull/7790) | live in `v0.3.41` |
| 23 | Document checklist | [#7785](https://github.com/DOS/Ludy/issues/7785) | [#7791](https://github.com/DOS/Ludy/pull/7791) | live in `v0.3.41` |
| 24 | Conversion pulse | [#7786](https://github.com/DOS/Ludy/issues/7786) | [#7792](https://github.com/DOS/Ludy/pull/7792) | live in `v0.3.41` |
| 25 | Pricing table to Finance invoice | [#7787](https://github.com/DOS/Ludy/issues/7787) | [#7789](https://github.com/DOS/Ludy/pull/7789) | live in `v0.3.41` |
| 26 | Public verification page | [#7831](https://github.com/DOS/Ludy/issues/7831) | [#7836](https://github.com/DOS/Ludy/pull/7836) | live in `v0.3.42` |
| 27 | Projects kickoff after signing | [#7830](https://github.com/DOS/Ludy/issues/7830) | [#7837](https://github.com/DOS/Ludy/pull/7837) | live in `v0.3.42` |
| 28 | Zalo PIN for signers | [#7839](https://github.com/DOS/Ludy/issues/7839) | [#7842](https://github.com/DOS/Ludy/pull/7842) | live in `v0.3.42` |
| 29 | Paper PDF archive | [#7833](https://github.com/DOS/Ludy/issues/7833) | [#7838](https://github.com/DOS/Ludy/pull/7838) | live in `v0.3.42` |
| 30 | Installment schedule with VietQR | [#7840](https://github.com/DOS/Ludy/issues/7840) | [#7843](https://github.com/DOS/Ludy/pull/7843) | live in `v0.3.42` |
| 31 | Installment reminders | [#7852](https://github.com/DOS/Ludy/issues/7852) | [#7859](https://github.com/DOS/Ludy/pull/7859) | live in `v0.3.43` |
| 32 | Renewal addendum | [#7853](https://github.com/DOS/Ludy/issues/7853) | [#7857](https://github.com/DOS/Ludy/pull/7857) | live in `v0.3.43` |
| 33 | Bulk paper archive | [#7854](https://github.com/DOS/Ludy/issues/7854) | [#7858](https://github.com/DOS/Ludy/pull/7858) | live in `v0.3.43` |
| 34 | Mobile polish and QR Zalo receipt | [#7855](https://github.com/DOS/Ludy/issues/7855) | [#7856](https://github.com/DOS/Ludy/pull/7856) | live in `v0.3.43` |
| 35 | Rotating counter QR | [#7880](https://github.com/DOS/Ludy/issues/7880) | [#7885](https://github.com/DOS/Ludy/pull/7885) | live in `v0.3.44` |
| 36 | Receivables dashboard | [#7881](https://github.com/DOS/Ludy/issues/7881) | [#7893](https://github.com/DOS/Ludy/pull/7893) | live in `v0.3.44` |
| 37 | Counterparty lineage | [#7882](https://github.com/DOS/Ludy/issues/7882) | [#7894](https://github.com/DOS/Ludy/pull/7894) | live in `v0.3.44` |
| 38 | 9 SME templates and playbook | [#7883](https://github.com/DOS/Ludy/issues/7883) | [#7889](https://github.com/DOS/Ludy/pull/7889) | live in `v0.3.44` |
| 39 | Customer status portal | [#7962](https://github.com/DOS/Ludy/issues/7962) | [#7969](https://github.com/DOS/Ludy/pull/7969) | live in `v0.3.46` |
| 40 | Signer progress and auto-pause | [#7963](https://github.com/DOS/Ludy/issues/7963) | [#7968](https://github.com/DOS/Ludy/pull/7968) | live in `v0.3.45` |
| 41 | Quote to installment plan | [#7964](https://github.com/DOS/Ludy/issues/7964) | [#7967](https://github.com/DOS/Ludy/pull/7967) | live in `v0.3.45` |
| 42 | VND approval threshold | [#7965](https://github.com/DOS/Ludy/issues/7965) | [#7970](https://github.com/DOS/Ludy/pull/7970) | live in `v0.3.45` |
| 43 | Multi-party initials | [#8001](https://github.com/DOS/Ludy/issues/8001) | [#8013](https://github.com/DOS/Ludy/pull/8013) | live in `v0.3.47` |
| 44 | Acceptance and liquidation minutes | [#8002](https://github.com/DOS/Ludy/issues/8002) | [#8011](https://github.com/DOS/Ludy/pull/8011) | live in `v0.3.47` |
| 45 | Quarterly export | [#8003](https://github.com/DOS/Ludy/issues/8003) | [#8012](https://github.com/DOS/Ludy/pull/8012) | live in `v0.3.48` |
| 46 | Reminder templates | [#8019](https://github.com/DOS/Ludy/issues/8019) | [#8029](https://github.com/DOS/Ludy/pull/8029) | live in `v0.3.48` |
| 47 | Combined invoice | [#8020](https://github.com/DOS/Ludy/issues/8020) | [#8024](https://github.com/DOS/Ludy/pull/8024) | live in `v0.3.48` |
| 48 | Handover ZIP | [#8021](https://github.com/DOS/Ludy/issues/8021) | [#8028](https://github.com/DOS/Ludy/pull/8028) | live in `v0.3.48` |
| 49 | Obligation tasks | [#8022](https://github.com/DOS/Ludy/issues/8022) | [#8027](https://github.com/DOS/Ludy/pull/8027) | live in `v0.3.48` |
| 50 | Lazy PDF loading | [#8052](https://github.com/DOS/Ludy/issues/8052) | [#8056](https://github.com/DOS/Ludy/pull/8056) | live in `v0.3.48` |
| 51 | Kiosk queue | [#8053](https://github.com/DOS/Ludy/issues/8053) | [#8058](https://github.com/DOS/Ludy/pull/8058) | live in `v0.3.48` |
| 52 | Missing fields guard | [#8054](https://github.com/DOS/Ludy/issues/8054) | [#8057](https://github.com/DOS/Ludy/pull/8057) | live in `v0.3.48` |
| 53 | Document bundles | [#8069](https://github.com/DOS/Ludy/issues/8069) | [#8078](https://github.com/DOS/Ludy/pull/8078) | live in `v0.3.48` |
| 54 | Clone for another counterparty | [#8070](https://github.com/DOS/Ludy/issues/8070) | [#8080](https://github.com/DOS/Ludy/pull/8080) | live in `v0.3.49` |
| 55 | CRM autofill | [#8071](https://github.com/DOS/Ludy/issues/8071) | [#8076](https://github.com/DOS/Ludy/pull/8076) | live in `v0.3.48` |
| 56 | Filter by responsible staff | [#8072](https://github.com/DOS/Ludy/issues/8072) | [#8075](https://github.com/DOS/Ludy/pull/8075) | live in `v0.3.48` |
| 57 | Form autosave | [#8118](https://github.com/DOS/Ludy/issues/8118) | [#8123](https://github.com/DOS/Ludy/pull/8123) | live in `v0.3.50` |
| 58 | Pre-submit review and preview | [#8119](https://github.com/DOS/Ludy/issues/8119) | [#8124](https://github.com/DOS/Ludy/pull/8124) | live in `v0.3.50` |
| 59 | Compact reader | [#8120](https://github.com/DOS/Ludy/issues/8120) | [#8122](https://github.com/DOS/Ludy/pull/8122) | live in `v0.3.50` |
| 60 | 3-line summary before signing | [#8142](https://github.com/DOS/Ludy/issues/8142) | [#8148](https://github.com/DOS/Ludy/pull/8148) | live in `v0.3.51` |
| 61a | Business-hours send advisor | [#8143](https://github.com/DOS/Ludy/issues/8143) | [#8146](https://github.com/DOS/Ludy/pull/8146) | live in `v0.3.51` |
| 62 | Analytics CSV | [#8144](https://github.com/DOS/Ludy/issues/8144) | [#8147](https://github.com/DOS/Ludy/pull/8147) | live in `v0.3.51` |
| 63 | Archive organizer with fiscal quarters | [#8192](https://github.com/DOS/Ludy/issues/8192) | [#8217](https://github.com/DOS/Ludy/pull/8217) | live in `v0.3.51` |
| 64 | Terms comparator | [#8193](https://github.com/DOS/Ludy/issues/8193) | [#8216](https://github.com/DOS/Ludy/pull/8216) | live in `v0.3.51` |
| 65 | Accounting handover pack | [#8194](https://github.com/DOS/Ludy/issues/8194) | [#8215](https://github.com/DOS/Ludy/pull/8215) | live in `v0.3.51` |
| 66 | QR standee kit | [#8235](https://github.com/DOS/Ludy/issues/8235) | [#8244](https://github.com/DOS/Ludy/pull/8244) | live in `v0.3.52` |
| 67 | Pre-send checklist | [#8236](https://github.com/DOS/Ludy/issues/8236) | [#8243](https://github.com/DOS/Ludy/pull/8243) | live in `v0.3.52` |
| 68 | Overdue queue | [#8237](https://github.com/DOS/Ludy/issues/8237) | [#8242](https://github.com/DOS/Ludy/pull/8242) | live in `v0.3.52` |
| 69 | Counterparty dossier | [#8285](https://github.com/DOS/Ludy/issues/8285) | [#8302](https://github.com/DOS/Ludy/pull/8302) | live in `v0.3.53` |
| 70 | Packet presets | [#8286](https://github.com/DOS/Ludy/issues/8286) | [#8297](https://github.com/DOS/Ludy/pull/8297) | live in `v0.3.53` |
| 71 | Bulk send progress roster | [#8287](https://github.com/DOS/Ludy/issues/8287) | [#8298](https://github.com/DOS/Ludy/pull/8298) | live in `v0.3.53` |
| 72 | Renewal calendar | [#8326](https://github.com/DOS/Ludy/issues/8326) | [#8334](https://github.com/DOS/Ludy/pull/8334) | live in `v0.3.53` |
| 73 | Verification sheet and handoff kit | [#8327](https://github.com/DOS/Ludy/issues/8327) | [#8330](https://github.com/DOS/Ludy/pull/8330) | live in `v0.3.53` |
| 74 | Save a sent contract as a template | [#8404](https://github.com/DOS/Ludy/issues/8404) | [#8416](https://github.com/DOS/Ludy/pull/8416) | live in `v0.3.54` |
| 75 | Weekly team digest per staff for Zalo | [#8405](https://github.com/DOS/Ludy/issues/8405) | [#8415](https://github.com/DOS/Ludy/pull/8415) | live in `v0.3.53` |
| 76 | Vietnamese/English switch on public signing pages | [#8406](https://github.com/DOS/Ludy/issues/8406) | [#8412](https://github.com/DOS/Ludy/pull/8412) | live in `v0.3.53` |
| 74 follow-ups | Open a saved template, review copied invite text, per-role field check, status guard | [#8471](https://github.com/DOS/Ludy/issues/8471) | [#8477](https://github.com/DOS/Ludy/pull/8477) | live in `v0.3.54` |
| 77 | Closed-contract recovery queue (declined, expired, voided) | [#8472](https://github.com/DOS/Ludy/issues/8472) | [#8475](https://github.com/DOS/Ludy/pull/8475) | live in `v0.3.54` |
| 78 | Contract number register with next-number suggestion and CSV for the accountant | [#8473](https://github.com/DOS/Ludy/issues/8473) | [#8476](https://github.com/DOS/Ludy/pull/8476) | live in `v0.3.54` |
| Wave 19 polish | Review follow-ups for Slices 74, 77 and 78 | [#8500](https://github.com/DOS/Ludy/issues/8500) | [#8516](https://github.com/DOS/Ludy/pull/8516) | live in `v0.3.55` |
| 79 | Rescue signing links about to expire (batch extend, copy-only Zalo nudge) | [#8501](https://github.com/DOS/Ludy/issues/8501) | [#8517](https://github.com/DOS/Ludy/pull/8517) | live in `v0.3.55` |
| 80 | Template library tidy-up (unused, low completion, near-duplicate) | [#8502](https://github.com/DOS/Ludy/issues/8502) | [#8525](https://github.com/DOS/Ludy/pull/8525) | live in `v0.3.55` |
| Wave 21 polish | Review follow-ups for Slices 74, 77, 78, 79 and 80 and confidential Vy invite drafts | [#8552](https://github.com/DOS/Ludy/issues/8552) | [#8559](https://github.com/DOS/Ludy/pull/8559) | live in `v0.3.56` |
| 81 | Scheduled send (send later in Vietnam time, 1-tap business-hours slot, background sweep) | [#8503](https://github.com/DOS/Ludy/issues/8503) | [#8560](https://github.com/DOS/Ludy/pull/8560) | live in `v0.3.56` |
| Wave 22 polish | Scheduled send hash hardening, retry fairness and expiring links scan cap | [#8588](https://github.com/DOS/Ludy/issues/8588) | [#8590](https://github.com/DOS/Ludy/pull/8590) | live in `v0.3.57` |
| 82 | Scheduled-send dispatch queue (single or batch reschedule, cancel to draft, send now, copy-only Zalo heads-up) | [#8586](https://github.com/DOS/Ludy/issues/8586) | [#8592](https://github.com/DOS/Ludy/pull/8592) | live in `v0.3.57` |
| 83 | Sender-side signer dry-run simulator (preview as Signer/Approver/CC on desktop and 375 px phone in VI/EN) | [#8587](https://github.com/DOS/Ludy/issues/8587) | [#8591](https://github.com/DOS/Ludy/pull/8591) | live in `v0.3.57` |
| Wave 23 polish | Dry-run USD deposit and unsaved hints, declinedAt sort and remove_signer guard | [#8636](https://github.com/DOS/Ludy/issues/8636) | [#8642](https://github.com/DOS/Ludy/pull/8642) | live in `v0.3.58` |
| 84 | Collected signer form and pricing responses table and formula-safe UTF-8 CSV export | [#8634](https://github.com/DOS/Ludy/issues/8634) | [#8643](https://github.com/DOS/Ludy/pull/8643) | live in `v0.3.60` |
| 85 | 1-click template clone and variant builder | [#8635](https://github.com/DOS/Ludy/issues/8635) | [#8649](https://github.com/DOS/Ludy/pull/8649) | live in `v0.3.60` |
| Wave 24 polish | Capstone 3-item review follow-up tidy bundle ([#8680](https://github.com/DOS/Ludy/issues/8680), [#8638](https://github.com/DOS/Ludy/issues/8638), [#8629](https://github.com/DOS/Ludy/issues/8629)) | [#8696](https://github.com/DOS/Ludy/issues/8696) | [#8716](https://github.com/DOS/Ludy/pull/8716) | live in `v0.3.61` |
| 86 | Calm 4-tier Home Dashboard, eSign sidebar CTA/shortcuts and 3-step onboarding | [#8762](https://github.com/DOS/Ludy/issues/8762) | [#8771](https://github.com/DOS/Ludy/pull/8771) | live in `v0.3.64` |
| 87 | Full-screen 3-pane Prepare Studio (drag-drop on PDF, Undo/Redo, snapping, page thumbnails) | [#8763](https://github.com/DOS/Ludy/issues/8763) | [#8772](https://github.com/DOS/Ludy/pull/8772) | live in `v0.3.64` |
| 88 | Calm 2-step draft setup wizard and 1-click Self-Sign flow | [#8764](https://github.com/DOS/Ludy/issues/8764) | [#8813](https://github.com/DOS/Ludy/pull/8813) | live in `v0.3.65` |
| Wave 26 A | `ludy.vn/esign` landing and plan sync for Wave 25 UX Overhaul | [#8932](https://github.com/DOS/Ludy/issues/8932) | [#8938](https://github.com/DOS/Ludy/pull/8938) | live in `v0.3.66` |
| 89 | Full-screen 3-pane Template Prepare Studio on `/sign/templates` | [#8933](https://github.com/DOS/Ludy/issues/8933) | [#8941](https://github.com/DOS/Ludy/pull/8941) | live in `v0.3.66` |
| 90 | Calm sent-envelope detail overview and mobile ceremony polish | [#8934](https://github.com/DOS/Ludy/issues/8934) | [#8940](https://github.com/DOS/Ludy/pull/8940) | live in `v0.3.66` |
| Wave 27 A | `ludy.vn/esign` landing and plan sync for Wave 26 (Slices 89 and 90) | [#8967](https://github.com/DOS/Ludy/issues/8967) | [#8973](https://github.com/DOS/Ludy/pull/8973) | live in `v0.3.66` |
| 91 | Visual SHA-256 fingerprint comparison and printable verification proof card on `/sign/verify` | [#8968](https://github.com/DOS/Ludy/issues/8968) | [#8976](https://github.com/DOS/Ludy/pull/8976) | live in `v0.3.68` |
| 92 | Instant diacritic-aware search, quick filter chips and sort on `/sign/templates` | [#8969](https://github.com/DOS/Ludy/issues/8969) | [#8975](https://github.com/DOS/Ludy/pull/8975) | live in `v0.3.68` |
| Wave 28 A | `ludy.vn/esign` landing and plan sync for Wave 27 (Slices 91 and 92) | [#8993](https://github.com/DOS/Ludy/issues/8993) | [#8996](https://github.com/DOS/Ludy/pull/8996) | live in `v0.3.68` |
| 93 | Calm grouped eSign Settings Hub and 5-point readiness checklist on `/sign/settings` | [#8994](https://github.com/DOS/Ludy/issues/8994) | [#8999](https://github.com/DOS/Ludy/pull/8999) | live in `v0.3.68` |
| 94 | Calm Bulk Send progress overview and Public Direct/Hub mobile polish | [#8995](https://github.com/DOS/Ludy/issues/8995) | [#9000](https://github.com/DOS/Ludy/pull/9000) | live in `v0.3.68` |
| 96 | Auto-fill Contact Info field presets (`Full Name`, `Email`, `Company`, `Title`, `Phone`) and Sender Pre-Fill before send | [#9614](https://github.com/DOS/Ludy/issues/9614) | [#9625](https://github.com/DOS/Ludy/pull/9625) | live in `v0.3.76` |
| 97 | Pre-send PDF page prep (rotate, delete, reorder) and 1-20 photo-to-PDF A4 conversion | [#9615](https://github.com/DOS/Ludy/issues/9615) | [#9629](https://github.com/DOS/Ludy/pull/9629) | live in `v0.3.76` |
| 98 | Per-field text input validation masks (VN MST, 12-digit CCCD, VN Phone, Email) and inline `image` field (`13th` field type) | [#9616](https://github.com/DOS/Ludy/issues/9616) | [#9630](https://github.com/DOS/Ludy/pull/9630) | live in `v0.3.76` |
| Wave 34A (`Slice 99`, `A9`) | Interactive `pricing_table` with mandatory/optional multi-select rows, descriptions, unit labels, qty bounds & pre-VAT discounts feeding VietQR/Tingee | [#9928](https://github.com/DOS/Ludy/issues/9928) | [#9939](https://github.com/DOS/Ludy/pull/9939) | live in `v0.3.78` |
| Wave 34B (`Slice 100`, `A7`) | Zero-dependency Embedded Signing SDK (`@ludy/sign` `createLudySignEmbed` iframe/CSP) & opt-in `sign:send` REST API (`POST /api/v1/sign/envelopes/:id/send`) | [#9929](https://github.com/DOS/Ludy/issues/9929), [#9930](https://github.com/DOS/Ludy/issues/9930) | [#9973](https://github.com/DOS/Ludy/pull/9973) | live in `v0.3.78` |
| Wave 34C | Law `122/2025/QH15` & Decree `248/2026/ND-CP` legal refresh (`#62`) and `v17` competitor benchmark sync | [#9931](https://github.com/DOS/Ludy/issues/9931) | [#9936](https://github.com/DOS/Ludy/pull/9936) | live in `v0.3.78` |
| Wave 34 Landing & `v18` | `ludy.vn/esign` (`/en/esign`) landing page sync and `v18` competitor benchmark refresh (Bucket A `8/10` closed) | [#10085](https://github.com/DOS/Ludy/issues/10085) | [#10107](https://github.com/DOS/Ludy/pull/10107) | live in `v0.3.78` |
| Wave 35 Decision | Record owner decision for final Bucket A gaps `A6` (Google Drive Picker) & `A10` (opt-in BYO Zalo ZNS / SMS OTP) | [#10244](https://github.com/DOS/Ludy/issues/10244) | [#10248](https://github.com/DOS/Ludy/pull/10248) | live (`9a608a2c81`) |
| Wave 35A (`Slice 101`, `A6`) | Direct PDF, `.docx` & Google Docs import from Google Drive via ADR-0025 narrow `drive.file` Picker (`$0` self-host default) | [#10245](https://github.com/DOS/Ludy/issues/10245) | [#10263](https://github.com/DOS/Ludy/pull/10263) | live (`9a608a2c81`) |
| Wave 35B (`Slice 102`, `A10`) | Opt-in BYO Zalo OA ZNS & SMS OTP / signer push delivery with monthly caps, encrypted credentials & HR/meeting exclusion (`$0` default) | [#10246](https://github.com/DOS/Ludy/issues/10246), [#10247](https://github.com/DOS/Ludy/issues/10247) | [#10254](https://github.com/DOS/Ludy/pull/10254), [#10273](https://github.com/DOS/Ludy/pull/10273) | live (`9a608a2c81`) |
| Wave 35 Landing & `v19` | `ludy.vn/esign` (`/en/esign`) landing page sync and `v19` competitor benchmark refresh (Bucket A `10/10` closed) | [#10382](https://github.com/DOS/Ludy/issues/10382) | [#10386](https://github.com/DOS/Ludy/pull/10386) | live (`9a608a2c81`) |
| Wave 36 Hardening | Real-world polish hardening: embed org binding/OTP/Drive `.docx` (`#10561`), e-invoice/375px/a11y/double-submit (`#10562`), shared PDF cache/lazy modals (`#10563`), composite indexes/N+1 (`#10564`) | [#10561](https://github.com/DOS/Ludy/issues/10561)-[#10564](https://github.com/DOS/Ludy/issues/10564) | [#10578](https://github.com/DOS/Ludy/pull/10578), [#10580](https://github.com/DOS/Ludy/pull/10580), [#10576](https://github.com/DOS/Ludy/pull/10576), [#10575](https://github.com/DOS/Ludy/pull/10575) | live (`9a608a2c81`) |
| MISA Open API Gateway | Support official `developer.misa.vn/apis` MISA Developer Open API Gateway | [#10962](https://github.com/DOS/Ludy/issues/10962) | [#10964](https://github.com/DOS/Ludy/pull/10964) | live (`9a608a2c81`) |
| Wave 37 Step 0 | Record Wave 37 owner decision and pre-register Step 0 invariants | [#11262](https://github.com/DOS/Ludy/issues/11262) | [#11266](https://github.com/DOS/Ludy/pull/11266) | live (`9a608a2c81`) |
| Wave 37A-1 (`Slice 103` Part 1) | `10` built-in offline Vietnam SME starter templates (`$0` self-host) + metered `Vy` variable pre-fill check | [#11263](https://github.com/DOS/Ludy/issues/11263) | [#11269](https://github.com/DOS/Ludy/pull/11269) | live (`9a608a2c81`) |
| Wave 37A-2 (`Slice 103` Part 2) | Opt-in open-standard External Template Catalog adapter (`docs/api/sign-external-template-catalog.md`) ready for `luat.app` | [#11284](https://github.com/DOS/Ludy/issues/11284) | [#11296](https://github.com/DOS/Ludy/pull/11296) | live (`830b57fc6a`) |
| Wave 37B (`Slice 104`) | Self-Service Intake-to-Sign Direct Link (public form fills template variables and enters signing in one flow) | [#11264](https://github.com/DOS/Ludy/issues/11264) | [#11270](https://github.com/DOS/Ludy/pull/11270) | live (`830b57fc6a`) |
| Wave 37C (`Slice 105`) | Privacy-preserving page-by-page signer engagement telemetry + metered `Vy` follow-up guidance (zero third-party tracking scripts) | [#11285](https://github.com/DOS/Ludy/issues/11285) | [#11292](https://github.com/DOS/Ludy/pull/11292), [#11311](https://github.com/DOS/Ludy/pull/11311) | live (`830b57fc6a`) |
| Wave 37D (`Slice 106`) | Opt-in BYO PDF Document Sealing (`PKCS#12` / `CSC` Cloud HSM for Adobe AATL green tick; `$0` default) + MISA eSign 2FA OTP `122` | [#11286](https://github.com/DOS/Ludy/issues/11286) | [#11310](https://github.com/DOS/Ludy/pull/11310) | live (`830b57fc6a`) |
| Wave 37 Landing & `v20` + Batch 91 Hardening | `ludy.vn/esign` (`/en/esign`) `v20` sync (`#11453`) + Batch 91 fixes (`#11321`, `#11516`, `#11552`, `#11622`, `#11801`) | [#11453](https://github.com/DOS/Ludy/issues/11453), [#11321](https://github.com/DOS/Ludy/issues/11321), [#11516](https://github.com/DOS/Ludy/issues/11516), [#11552](https://github.com/DOS/Ludy/issues/11552), [#11622](https://github.com/DOS/Ludy/issues/11622), [#11801](https://github.com/DOS/Ludy/issues/11801) | [#11464](https://github.com/DOS/Ludy/pull/11464), [#11431](https://github.com/DOS/Ludy/pull/11431), [#11521](https://github.com/DOS/Ludy/pull/11521), [#11586](https://github.com/DOS/Ludy/pull/11586), [#11634](https://github.com/DOS/Ludy/pull/11634) | live (`830b57fc6a`) |
| Wave 38A (`Slice 107`) | Developer Embed & Webhook Verification Kit (`@ludy/sign` origin-checked `postMessage` helper, `timingSafeEqual` HMAC verifier, 1-click Quickstart in Settings, `docs/api/sign-embed-quickstart.md`) | [#11870](https://github.com/DOS/Ludy/issues/11870) | [#11917](https://github.com/DOS/Ludy/pull/11917) | live (`5f4ca439af`) |
| Wave 38B (`Slice 108`) | Counterparty Clause Change-Request Thread before Signing (`ludy_sign.envelope_change_request`, public review comment without declining, 1-click Revise & Resend, optional metered `Vy` Playbook summary) | [#11871](https://github.com/DOS/Ludy/issues/11871) | [#11913](https://github.com/DOS/Ludy/pull/11913), [#11926](https://github.com/DOS/Ludy/pull/11926) | live (`5f4ca439af`) |
| Wave 38C (`Slice 109`) | Bulk Send Operations Console (per-recipient status, 1-click Retry Failed Only, Cancel Remaining Pending, formula-safe CSV export, optional metered `Vy` batch anomaly summary) | [#11872](https://github.com/DOS/Ludy/issues/11872) | [#11916](https://github.com/DOS/Ludy/pull/11916) | live (`5f4ca439af`) |
| Wave 38D (`Slice 110`) | Vietnam Signer Trust Upgrade (deterministic purpose-bound watermarked CCCD/ID Audit PDF in dossier ZIP, public signing reassurance badge, optional metered sender-side `Vy` CCCD/MST check excluding `hr_contract` & `meeting_minutes`) | [#11873](https://github.com/DOS/Ludy/issues/11873) | [#11919](https://github.com/DOS/Ludy/pull/11919) | live (`5f4ca439af`) |
| Wave 38E (`Slice 111`) | Wave 37 `375px` mobile QA polish & MISA Developer live-signing runbook (`docs/runbooks/sign-misa-live-test.md`) | [#11874](https://github.com/DOS/Ludy/issues/11874) | [#11915](https://github.com/DOS/Ludy/pull/11915) | live (`5f4ca439af`) |
| Wave 38 Landing & `v21` | `ludy.vn/esign` (`/en/esign`) landing page sync and `v21` competitor benchmark refresh (Batch 91 / Wave 37 LIVE + Wave 38 Slices `107-111`) | [#11984](https://github.com/DOS/Ludy/issues/11984) | [#11986](https://github.com/DOS/Ludy/pull/11986) | live (`5f4ca439af`) |
| Wave 39A (`Slice 112`) | Guided Required-Field Progress Pill & Jump-Nav on `/-/sign` & `/-/sign/d` | [#12006](https://github.com/DOS/Ludy/issues/12006) | [#12046](https://github.com/DOS/Ludy/pull/12046) | merged to `dev` (`ready-for-prod`) |
| Wave 39B (`Slice 113`) | Contract Renewal Register CSV (Excel) & Calendar (`.ics`) 1-Click Export | [#12007](https://github.com/DOS/Ludy/issues/12007) | [#12049](https://github.com/DOS/Ludy/pull/12049) | merged to `dev` (`ready-for-prod`) |
| Wave 39C (`Slice 114`) | 1-Click Save Envelope as Reusable Template (PII-Stripped) & Recent Strip | [#12008](https://github.com/DOS/Ludy/issues/12008) | [#12065](https://github.com/DOS/Ludy/pull/12065) | merged to `dev` (`ready-for-prod`) |
| Wave 39D (`Slice 115`) | Multi-Party Zalo Group Safe Progress Update & Per-Signer Follow-Up Helper | [#12009](https://github.com/DOS/Ludy/issues/12009) | [#12044](https://github.com/DOS/Ludy/pull/12044) | merged to `dev` (`ready-for-prod`) |
| Wave 39E (`Slice 116`) | Offline Verification QR Code on Printable Handover Slip & `/sign/verify#sha256` Pre-Fill | [#12010](https://github.com/DOS/Ludy/issues/12010) | [#12043](https://github.com/DOS/Ludy/pull/12043) | merged to `dev` (`ready-for-prod`) |
| Visual Captions Fix & `v22` | Restore `<= 120`-char scannable visual captions on `ludy.vn/esign` (`/en/esign`), enforce caption budget in `esign-page.test.ts`, and sync Wave 39 `v22` docs | [#12041](https://github.com/DOS/Ludy/issues/12041) | [#12096](https://github.com/DOS/Ludy/pull/12096) | merged to `dev` (`ready-for-prod`) |
| Wave 40A (`Slice 117`) | Envelope List Operational Quick-View Filter Chips & URL Sync (`Chờ khách ký`, `Quá hạn >48h`, `Có góp ý sửa`, `Chờ thu cọc`, `Sắp hết hạn`) | [#12132](https://github.com/DOS/Ludy/issues/12132) | [#12147](https://github.com/DOS/Ludy/pull/12147) | merged to `dev` (`ready-for-prod`) |
| Wave 40B (`Slice 118`) | Prepare Studio Keyboard Shortcuts (`Ctrl/Cmd+D`, Arrow Nudge) & Multi-Field Align Toolbar (`Align Left`, `Align Top`, `Match Width`) | [#12134](https://github.com/DOS/Ludy/issues/12134) | [#12150](https://github.com/DOS/Ludy/pull/12150) | merged to `dev` (`ready-for-prod`) |
| Wave 40C (`Slice 119`) | External Signer Post-Sign Printable Receipt Card & Multi-Party Next-Step Clarity (`/-/sign` and `/-/sign/d`, zero token exposure) | [#12135](https://github.com/DOS/Ludy/issues/12135) | [#12149](https://github.com/DOS/Ludy/pull/12149) | merged to `dev` (`ready-for-prod`) |
| Wave 40D (`Slice 120`) | Monthly Contract Value & Deposit Rollup Strip (per-currency `decimal.js`, excluding `hr_contract`) | [#12136](https://github.com/DOS/Ludy/issues/12136) | [#12157](https://github.com/DOS/Ludy/pull/12157) | merged to `dev` (`ready-for-prod`) |
| Wave 40E (`Slice 121`) | Wave 38 & Wave 39 Regression & `375px` Mobile Polish QA Suite (`apps/app/test/sign-wave38-39-qa.test.tsx`) | [#12137](https://github.com/DOS/Ludy/issues/12137) | [#12148](https://github.com/DOS/Ludy/pull/12148) | merged to `dev` (`ready-for-prod`) |
| Wave 40 `v23` Docs Sync | Sync 5 eSign plan and competitor benchmark docs (`v22` -> `v23`, docs-only: Batch 92 / Wave 38 LIVE + Waves 39-40 merged to `dev`, keeping `<= 120`-char `ludy.vn/esign` captions untouched) | [#12201](https://github.com/DOS/Ludy/issues/12201) | pending | in progress |

Next: Waves 1 through 38 / Batch 92 (`v0.3.92`, Slices 1-111: `#11262`-`#11801`, `#11870`-`#11874`, `#11984`) are 100% LIVE on Production (`api.ludy.vn/version` `5f4ca439af`, `47` `ludy_sign.*` tables LIVE), and Wave 39 + `#12041` (Slices `112-116`: `#12006`-`#12010`, `#12041`) plus Wave 40 (Slices `117-121`: `#12132`, `#12134`-`#12137`) are 100% merged to `dev` (`ready-for-prod`, awaiting Batch 93). See the `v23` honest gap analysis in [esign-competitors-and-ai-2026.md](../research/esign-competitors-and-ai-2026.md) ([#12201](https://github.com/DOS/Ludy/issues/12201)), with Bucket A **10/10 closed & LIVE on Production (`5f4ca439af`)**. Live public CA provider integration (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`), Decree `337/2025/ND-CP` sync, and Decree `248/2026/ND-CP` paid checkout alignment remain gated on external partner credentials and legal sign-off in [#62](https://github.com/DOS/Ludy/issues/62) (USB Token remains explicitly unsupported), and ADR-0069 Phase 2 (private DOS Chain adapter) lives in the private Ludy Cloud layer. Landing-page and benchmark syncs for these waves: [#7616](https://github.com/DOS/Ludy/issues/7616), [#7783](https://github.com/DOS/Ludy/issues/7783), [#7848](https://github.com/DOS/Ludy/issues/7848), [#7879](https://github.com/DOS/Ludy/issues/7879), [#8000](https://github.com/DOS/Ludy/issues/8000), [#8051](https://github.com/DOS/Ludy/issues/8051), [#8117](https://github.com/DOS/Ludy/issues/8117), [#8141](https://github.com/DOS/Ludy/issues/8141), [#8191](https://github.com/DOS/Ludy/issues/8191), [#8234](https://github.com/DOS/Ludy/issues/8234), [#8284](https://github.com/DOS/Ludy/issues/8284), [#8325](https://github.com/DOS/Ludy/issues/8325), [#8403](https://github.com/DOS/Ludy/issues/8403), [#8470](https://github.com/DOS/Ludy/issues/8470), [#8499](https://github.com/DOS/Ludy/issues/8499), [#8551](https://github.com/DOS/Ludy/issues/8551), [#8585](https://github.com/DOS/Ludy/issues/8585), [#8633](https://github.com/DOS/Ludy/issues/8633), [#8695](https://github.com/DOS/Ludy/issues/8695), [#8932](https://github.com/DOS/Ludy/issues/8932), [#8967](https://github.com/DOS/Ludy/issues/8967), [#8993](https://github.com/DOS/Ludy/issues/8993), [#9035](https://github.com/DOS/Ludy/issues/9035), [#9309](https://github.com/DOS/Ludy/issues/9309), [#9647](https://github.com/DOS/Ludy/issues/9647), [#9931](https://github.com/DOS/Ludy/issues/9931), [#10085](https://github.com/DOS/Ludy/issues/10085), [#10382](https://github.com/DOS/Ludy/issues/10382), [#11453](https://github.com/DOS/Ludy/issues/11453), [#11984](https://github.com/DOS/Ludy/issues/11984), [#12041](https://github.com/DOS/Ludy/issues/12041), [#12201](https://github.com/DOS/Ludy/issues/12201).
