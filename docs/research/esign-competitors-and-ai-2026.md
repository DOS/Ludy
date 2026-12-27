<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy eSign Benchmark vs Top 4 Vietnam & Top 7 Global Platforms (2026-12-26, v38)

Status: updated competitive capability benchmark and **honest gap analysis** as of `2026-12-26` (Epic [#3318](https://github.com/DOS/Ludy/issues/3318), Plan [#3319](https://github.com/DOS/Ludy/issues/3319), Issue [#13138](https://github.com/DOS/Ludy/issues/13138); Vietnamese edition: [esign-competitors-and-ai-2026.vi.md](esign-competitors-and-ai-2026.vi.md); Vietnam legal reference: [esign-vietnam-legal-2026.md](esign-vietnam-legal-2026.md); prioritized Wave 52-55 IAM roadmap: [esign.md](../plan/esign.md#wave-52-55-prioritized-intelligent-agreement-management-iam-roadmap-post-wave-51)). Supersedes `v37` (PR [#13079](https://github.com/DOS/Ludy/pull/13079), `d2c2fcf945`), `v36` (PR [#13024](https://github.com/DOS/Ludy/pull/13024), `ddb37ba112`), `v35` (PR [#12971](https://github.com/DOS/Ludy/pull/12971), `3474c41c57`), `v34` (PR [#12925](https://github.com/DOS/Ludy/pull/12925), `78861565fc`), and `v33` (PR [#12885](https://github.com/DOS/Ludy/pull/12885), `e87429a3a7`), preserving the clean two-matrix format separating **Top 4 Vietnam** and **Top 7 Global** competitors while recording Batch 100 (`v0.3.100`, `020dfb5a12`) LIVE on Production (Waves 51, 52, and 53 at 6/6 plus Wave 54A/54B/54D/54E/54F), Wave 54 6/6 complete on `dev` (54C `#13041` awaiting Batch 101), and the Wave 55 kickoff (55A `#13134` and 55B `#13135` merged to `dev`, `ready-for-prod`).

---

## 1. Current Shipped Position of Ludy eSign (`2026-12-26`)

- **100% LIVE on Production (`v0.3.100` / Batch 100, `api.ludy.vn/version` `020dfb5a12`, full SHA `020dfb5a129457c54905eb6a1128faf2ded297a4`, `/readyz` `ready: true`, `migrationsMissing: []`, `ludy.vn/esign` HTTP 200):** all of **Waves 1 through 50 (Slices `1-173`, including `#12779`-`#12783`, `#12809`-`#12814`, `#12858`-`#12863`, and `v33` benchmark PR [#12885](https://github.com/DOS/Ludy/pull/12885))** plus **all of Waves 51-53 and Wave 54A/54B/54D/54E/54F** listed below. Wave 51 items LIVE since Batch 99 (`v0.3.99`, `6d7eadac45`):
  - [#12913](https://github.com/DOS/Ludy/issues/12913) (PR [#12925](https://github.com/DOS/Ludy/pull/12925), `78861565fc`): Wave 50 `v34` Docs Sync
  - [#12915](https://github.com/DOS/Ludy/issues/12915) (PR [#12931](https://github.com/DOS/Ludy/pull/12931), `938d9d03cc`): Wave 51B Session-Safe Ceremony Field Autosave & Resume Banner
  - [#12918](https://github.com/DOS/Ludy/issues/12918) (PR [#12933](https://github.com/DOS/Ludy/pull/12933), `b8cd7dc478`): Wave 51E Wave 50 Cross-Feature Regression & `375px` Mobile QA Suite
  Backed by `49` `ludy_sign.*` tables and `28` metered `Vy` AI capabilities with 100% AI-off deterministic parity.
- **LIVE on Production since Batch 100 (`020dfb5a12`) - Wave 51 completion (6/6):**
  - [#12914](https://github.com/DOS/Ludy/issues/12914) (PR [#12934](https://github.com/DOS/Ludy/pull/12934), `de95624a85`): Wave 51A Quarterly Accountant Pack Preview & Printable A4 Index Sheet
  - [#12916](https://github.com/DOS/Ludy/issues/12916) (PR [#12929](https://github.com/DOS/Ludy/pull/12929), `d8bb9766d9`): Wave 51C Template Library Usage Insights & Stale-Template Advisor Strip
  - [#12917](https://github.com/DOS/Ludy/issues/12917) (PR [#12937](https://github.com/DOS/Ludy/pull/12937), `dbda33749f`): Wave 51D Envelope Counterparty History Drawer
  - PR [#12936](https://github.com/DOS/Ludy/pull/12936) (`dc202a6273`, Refs `#3318`): Prioritized Wave 52-55 Intelligent Agreement Management (IAM) Roadmap
- **LIVE on Production since Batch 100 (`020dfb5a12`) - Wave 52 Pillar 1 Complete (6/6):**
  - [#12960](https://github.com/DOS/Ludy/issues/12960) (PR [#12975](https://github.com/DOS/Ludy/pull/12975), `d1c78658a1`): Wave 52A Structured Counterparty MST on Obligations & Atomic Batch Confirm
  - [#12961](https://github.com/DOS/Ludy/issues/12961) (PR [#13000](https://github.com/DOS/Ludy/pull/13000), `0bd3818826`): Wave 52B 1-Screen Batch Review Table & Renewal Radar Pending Banner
  - [#12962](https://github.com/DOS/Ludy/issues/12962) (PR [#12973](https://github.com/DOS/Ludy/pull/12973), `e3867070e0`): Wave 52C Red-Stamp Scan Vision (`<= 3` PNGs) & Multi-Photo-to-A4-PDF in Bulk Archive
  - [#12963](https://github.com/DOS/Ludy/issues/12963) (PR [#12972](https://github.com/DOS/Ludy/pull/12972), `148edef285`): Wave 52D Google Drive Multi-File Import into Bulk Archive
  - [#12964](https://github.com/DOS/Ludy/issues/12964) (PR [#12971](https://github.com/DOS/Ludy/pull/12971), `3474c41c57`): Wave 52E `v35` Docs Sync
  - [#12965](https://github.com/DOS/Ludy/issues/12965) (PR [#12974](https://github.com/DOS/Ludy/pull/12974), `fc5d6e679c`): Wave 52F Wave 51 Cross-Feature Regression & `375px` Mobile QA Suite
- **LIVE on Production since Batch 100 (`020dfb5a12`) - Wave 53 Pillar 2 + 5A Complete (6/6):**
  - [#12993](https://github.com/DOS/Ludy/issues/12993) (PR [#13015](https://github.com/DOS/Ludy/pull/13015), `6922d454a6`): Wave 53A Auto-Derived `375px` Mobile Form-First Ceremony Mode on `/-/sign#<token>`
  - [#12994](https://github.com/DOS/Ludy/issues/12994) (PR [#13013](https://github.com/DOS/Ludy/pull/13013), `5666b77759`): Wave 53B Grouped Vietnam SME Web Form Sections, CCCD/Bank Presets & Conditional Toggle
  - [#12995](https://github.com/DOS/Ludy/issues/12995) (PR [#13018](https://github.com/DOS/Ludy/pull/13018), `6760d95221`): Wave 53C Zero-Word Starter Template A4 PDF Auto-Reflow
  - [#12996](https://github.com/DOS/Ludy/issues/12996) (PR [#13014](https://github.com/DOS/Ludy/pull/13014), `2fa01fda45`): Wave 53D 1-Tap Vietnam MST Auto-Fill & Tax-Status Shield
  - [#12997](https://github.com/DOS/Ludy/issues/12997) (PR [#13024](https://github.com/DOS/Ludy/pull/13024), `ddb37ba112`): Wave 53E `v36` Docs Sync
  - [#12998](https://github.com/DOS/Ludy/issues/12998) (PR [#13030](https://github.com/DOS/Ludy/pull/13030), `9bfc44d7f3`): Wave 53F Wave 52 Pillar 1 Regression & `375px` Mobile QA Suite
- **LIVE on Production since Batch 100 (`020dfb5a12`) - Wave 54 Pillar 4 (5/6):**
  - [#13039](https://github.com/DOS/Ludy/issues/13039) (PR [#13069](https://github.com/DOS/Ludy/pull/13069), `1436080432`): Wave 54A Persistent Post-Seal State Ledger & Idempotent Handoff Commands
  - [#13040](https://github.com/DOS/Ludy/issues/13040) (PR [#13102](https://github.com/DOS/Ludy/pull/13102), `f78f863478`): Wave 54B Vendor Bill / Lease Payable (`AP`) & Freelancer `10%` PIT Handoff (per-payout threshold of Decree `253/2026/NĐ-CP` in review in [#13153](https://github.com/DOS/Ludy/issues/13153))
  - [#13042](https://github.com/DOS/Ludy/issues/13042) (PR [#13059](https://github.com/DOS/Ludy/pull/13059), `382e9e36ad`): Wave 54D Confidential-Safe `hr_contract` Post-Seal Probation & Expiry Date Sync Card (`0` AI calls)
  - [#13043](https://github.com/DOS/Ludy/issues/13043) (PR [#13079](https://github.com/DOS/Ludy/pull/13079), `d2c2fcf945`): Wave 54E `v37` Docs Sync
  - [#13044](https://github.com/DOS/Ludy/issues/13044) (PR [#13080](https://github.com/DOS/Ludy/pull/13080), `cc99a40a2d`): Wave 54F Wave 53 Regression & `375px` Mobile QA Suite
- **Merged to `dev` (`ready-for-prod`, awaiting Batch 101) - Wave 54C (completes Wave 54 6/6) & Wave 55 kickoff:**
  - [#13041](https://github.com/DOS/Ludy/issues/13041) (PR [#13106](https://github.com/DOS/Ludy/pull/13106), `038b31400e`): Wave 54C `"Chờ bàn giao sau ký (N)"` Smart View, `Vy` Home Today Count & 1-Click Approval Drawer
  - [#13134](https://github.com/DOS/Ludy/issues/13134) (PR [#13164](https://github.com/DOS/Ludy/pull/13164), `0dc290a659`): Wave 55A Vietnam 4-Piece Tax Audit Completeness Matrix (`X/4`)
  - [#13135](https://github.com/DOS/Ludy/issues/13135) (PR [#13155](https://github.com/DOS/Ludy/pull/13155), `4c31c3464b`): Wave 55B Live Pricing-Table Deposit Breakdown
  - Next: Wave 55C [#13136](https://github.com/DOS/Ludy/issues/13136) (in review) and Wave 55D [#13137](https://github.com/DOS/Ludy/issues/13137) (integration QA suite)
- **Two-Layer Signing Architecture for Vietnam SMEs:**
  1. **Default Free Personal Layer (`0 VND`/seat):** every Ludy member has a built-in Ludy eSign personal signature profile (drawn/uploaded signature, 1-click initial all pages, saved title and department), sealed with tamper-evident `SHA-256`, timestamps, and a full audit certificate (equivalent to DocuSign/Documenso).
  2. **Optional Public CA Layer (Remote Signing):** supports both organization-level CA (`Slice 2c`) and per-member personal Remote Signing CA (`Wave 43-CA`, `#12483`, `ludy_sign.member_ca_connection`), currently LIVE in Sandbox mode and ready to flip live once official CA partner contracts and legal review ([#62](https://github.com/DOS/Ludy/issues/62)) are signed off.

---

## 2. Matrix 1: Ludy eSign vs Top 4 Vietnam Platforms (`2026-12-26`)

Legend: **Yes** = LIVE on Production or merged to `dev` (`ready-for-prod`) / supported natively by competitor; **Partial** = Sandbox mode, paid add-on/higher tier, or gated on external partner/legal sign-off (`#62`); **No** = not supported or deliberately kept in Icebox ([scope.md](../product/scope.md)).

| Criterion | Ludy eSign (Batch 100 LIVE + Waves 54C, 55A-B `dev`) | MISA AMIS WeSign | FPT.eContract | VNPT eContract | Viettel vContract |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Reference Pricing (`2026`)** | **`0 VND`/seat (`AGPL-3.0`)** | `~1-12.5M VND/yr` (`300-5,000` docs; `~4.8-5M` yr 1 w/ CA) | **Lite `0 VND`** (basic) / Pro custom quote | Annual volume / enterprise quote (w/ VNPT-CA) | `~594k` (`100` docs) to `21.6M VND` (`5,000` docs/yr) |
| **2. Free Personal eSign (DocuSign-grade `SHA-256` + audit trail, no CA needed)** | **Yes** (tamper-evident seal, title/dept, 1-click initials) | **Partial** (CA-centric bundles) | **Yes** (Lite tier) | **Partial** | **Partial** |
| **3. Vietnam Public Digital Signature CA (Organization, `20/2023/QH15`)** | **Partial** (Sandbox LIVE; live CA gated on `#62`) | **Yes** (`MISA eSign`) | **Yes** (`FPT.CA`) | **Yes** (`VNPT SmartCA`) | **Yes** (`Viettel MySign`) |
| **4. Per-Member Personal Public CA (Remote Signing)** | **Partial** (`member_ca_connection` LIVE Sandbox; live gated on `#62`) | **Yes** (`MISA eSign` personal) | **Yes** | **Yes** (`SmartCA` personal) | **Yes** (`MySign` personal) |
| **5. Electronic Labor Contract (`Decree 337/2025`, VNeID C06 + 24h MoHA)** | **Partial** (clear `hr_contract` warning LIVE; 24h auto-submit gated on `#62`) | **Yes** | **Yes** | **Yes** | **Yes** |
| **6. Zalo/SMS Delivery & Zero-Install `375px` Mobile Web Signing** | **Yes** (`#fragment` 0-CAPTCHA link, `125%` zoom, optional BYO Zalo ZNS/SMS) | **Yes** (ZNS/SMS + mobile app) | **Yes** (SMS + mobile app) | **Yes** (SMS + mobile app) | **Yes** (SMS + mobile app) |
| **7. Payment / Deposit at Signing (`VietQR` + Auto-Reconciled VA)** | **Yes** (VietQR 36 banks + Tingee Dynamic QR/VA + installments) | **No** | **No** | **No** | **No** |
| **8. 1-Click Initial All Pages, Red Stamp, Camera/QR CCCD & Purpose Watermark** | **Yes** (initial all, red stamp, CCCD QR + `Vy` Vision + audit watermark) | **Yes** (with liveness eKYC) | **Yes** (with eKYC) | **Yes** (with eKYC) | **Yes** (telecom eKYC) |
| **9. Metered AI Coworker & 100% AI-Off Deterministic Core** | **Yes** (`28` `Vy` features, 100% AI-off) | **Partial** (paid AVA add-on) | **Partial** | **No** | **No** |
| **10. Native All-in-One Business OS (`CRM/Quote/HR/Meetings/Projects -> Accounting`)** | **Yes** (single unified OS) | **Yes** (paid MISA AMIS suite) | **Partial** (enterprise ERP) | **Partial** (VNPT ecosystem) | **Partial** (SInvoice/ERP) |
| **11. Bulk Send, Onboarding Packet, All-Staff Policy Tracker & Renewal Chain** | **Yes** (CSV bulk, onboarding bundle, 30/60/90d digest, 1-click addendum) | **Yes** | **Yes** | **Partial** | **Partial** |
| **12. SME Accounting & Audit Readiness (A4 Filing Cover, Register CSV, MST Search)** | **Yes** (A4 QR cover, monthly register CSV, diacritic-free + MST 10/13 search) | **Partial** | **Partial** | **Partial** | **Partial** |
| **13. Self-Hostable Open Source (`docker compose up`, no lock-in)** | **Yes** (`AGPL-3.0`) | **No** | **No** | **No** | **No** |
| **14. Open Hash Anchor (`ADR-0069`) / Blockchain Integrity** | **Yes** (open Merkle anchor LIVE; DOS Chain in Ludy Cloud) | **No** | **No** | **Yes** (proprietary blockchain tier) | **No** |
| **15. Desktop USB Token Plugin & Mandatory Native Mobile App** | **No** (deliberately skipped for 100% zero-install web) | **Yes** | **Yes** | **Yes** | **Yes** |

---

## 3. Matrix 2: Ludy eSign vs Top 7 Global Platforms (`2026-12-26`)

| Criterion | Ludy eSign | DocuSign (`+ IAM/Iris`) | PandaDoc | SignNow | Adobe Acrobat Sign | Dropbox Sign | eSign.com | Documenso / DocuSeal |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Reference Pricing (`2026`)** | **`0 VND`/seat (`AGPL-3.0`)** | `$10-$40+/u/mo` (IAM `$45-$80+`) | Free / `$19-$49/u/mo` | `$8-$30/u/mo` | `$17-$30+/u/mo` | Free / `$15-$25+/u/mo` | Free / `$29.99/mo` | Free CE / `$20-$250/mo` |
| **2. Self-Hosted `docker compose up` (`0`/seat, no org paywall)** | **Yes** | **No** | **No** | **No** | **No** | **No** | **No** | **Yes** (Documenso CE; DocuSeal Pro paid) |
| **3. 3-Pane Studio (`Snapping`, Undo, Alignment, Arrow Nudge, Duplicate & Next-Page Copy)** | **Yes** | **Yes** | **Yes** | **Yes** | **Yes** | **Partial** | **Yes** (`Snapping`) | **Partial** |
| **4. Contact Auto-Fill, Sender `Fill Out Now` & Field Validation (MST/CCCD/Phone)** | **Yes** (VN-native) | **Yes** | **Yes** | **Yes** | **Yes** | **Partial** | **Yes** | **Partial** |
| **5. Interactive Pricing Table (Optional Add-ons, Discount) & Payment at Sign** | **Yes** (VietQR + Tingee + installments) | **Yes** (Business Pro, Stripe) | **Yes** (best web proposal editor) | **Yes** (Premium) | **Partial** | **No** | **Partial** | **Yes** (DocuSeal Stripe) |
| **6. Bulk Send, Templates, Quick-Preview & Batch Reminders** | **Yes** (`15` built-in VN SME templates) | **Yes** (Business Pro) | **Yes** (Business) | **Yes** (Premium) | **Yes** (Pro) | **Yes** (Standard) | **Partial** | **Partial** |
| **7. Contract Lifecycle (Pre-Sign Change Requests, Redline, Addendums, 30/60/90d Digest)** | **Yes** | **Yes** (IAM tier) | **Yes** | **No** | **Partial** | **No** | **No** | **No** |
| **8. Metered AI Coworker & 100% AI-Off Deterministic Core** | **Yes** (`28` `Vy` features) | **Yes** (Iris AI, SaaS) | **Partial** | **Partial** | **Yes** (Acrobat Studio AI) | **No** | **No** | **Partial** |
| **9. Developer Platform (Embed SDK `iframe`, REST `sign:send`, HMAC Webhooks, MCP)** | **Yes** (`@ludy/sign` + MCP) | **Yes** (separate API plan) | **Yes** (separate API plan) | **Yes** (separate API plan) | **Yes** (Enterprise) | **Yes** (API `$75+/mo`) | **No** | **Yes** (strong Embed SDK) |
| **10. Cloud Storage Import (`Google Drive` / `OneDrive` / `Dropbox`)** | **Partial** (Google Drive `drive.file` LIVE; no OneDrive/Dropbox) | **Yes** (Drive/OneDrive/Box) | **Yes** | **Yes** (Drive/OneDrive) | **Yes** (Microsoft/Box/Drive) | **Yes** (Dropbox/Drive) | **Yes** (Drive/Dropbox/OneDrive) | **No** |
| **11. PDF Page Prep (Rotate/Delete/Reorder) & Scan 1-20 Photos to A4 PDF** | **Yes** | **Partial** | **Partial** | **Yes** | **Yes** (PDF leader) | **No** | **Yes** | **No** |
| **12. Mobile Signing UX (`375px` Browser + `125%` Zoom vs Native App)** | **Yes** (zero-install mobile web) | **Yes** (web + app) | **Yes** (web + app) | **Yes** (web + app + Kiosk) | **Yes** (web + app) | **Yes** (web + app) | **Yes** (web) | **Yes** (web) |
| **13. Adobe AATL Green Checkmark Default** | **Partial** (`$0` self-signed default; BYO `PKCS#12`/CSC AATL supported) | **Yes** (default) | **Yes** (default) | **Yes** (default) | **Yes** (default) | **Yes** (default) | **Yes** (default) | **Partial** (BYO cert) |
| **14. Open Hash Anchor (`ADR-0069`) / Blockchain Readiness** | **Yes** (DOS Chain in Ludy Cloud) | **No** | **No** | **No** | **No** | **No** | **No** | **No** |
| **15. US RON Notary & Enterprise Multi-Org Maestro/CPQ** | **No** (deliberately Icebox) | **Yes** | **Yes** (CPQ) | **No** | **Partial** | **No** | **No** | **No** |

---

## 4. Honest Gap Summary (`2026-12-26`)

### 4.1 Where Ludy eSign Strongly Leads for Vietnam SMEs
1. **`0 VND`/seat Open Source (`AGPL-3.0`):** matches DocuSign Business Pro / PandaDoc Business (`$40-$49/user/mo`) while running self-hosted via `docker compose up`.
2. **VietQR 36 Banks + Tingee Auto-Reconciled Deposits at Signing:** unmatched by Vietnam e-contract vendors (no payment at signing) and Global vendors (Stripe/card-only).
3. **28 Metered `Vy` AI Capabilities with 100% AI-Off Parity:** Playbook 6-rule SME review, CCCD Vision extraction, clause summaries, and repository Q&A with strict human approval gates.
4. **Native All-in-One Business OS Integration:** Quotes, HR contracts, Meeting minutes, and Project handovers flow directly into Accounting without buying 4-5 separate SaaS tools.
5. **Vietnam SME & Accounting Ergonomics:** zero-CAPTCHA `#fragment` Zalo signing links, `125%` mobile zoom on `375px`, 10/13-digit MST validation & search, A4 physical filing cover sheets, and monthly completed-contract registers.
6. **Open Hash Anchor (`ADR-0069`) Ready for DOS Chain:** transparent Web2-compatible integrity proof without exposing crypto complexity to signers.

### 4.2 Four Real Gaps Still Open (External Partner / Legal / Cloud-Layer Gated)
1. **Live Vietnam Public Digital Signature CA (`VNPT SmartCA`, `Viettel MySign`, `MISA eSign`, `FPT.CA`):** both org-level (`Slice 2c`) and per-member personal CA (`Wave 43-CA`, `#12483`) are LIVE in Sandbox mode; flipping to live CA requires partner API contracts and legal sign-off ([#62](https://github.com/DOS/Ludy/issues/62)).
2. **Automated 24h Ministry of Home Affairs Submission (`Decree 337/2025/ND-CP`, `VNeID` C06):** `hr_contract` warning is LIVE; automated submission awaits legal & agency integration sign-off ([#62](https://github.com/DOS/Ludy/issues/62)).
3. **Live DOS Chain Blockchain Adapter (`ADR-0069` Phase 2):** open Merkle anchoring is LIVE in OSS; the DOS Chain adapter lives in private Ludy Cloud.
4. **Optional Ecosystem Extensions:** Liveness eKYC / C06 verification ([#2535](https://github.com/DOS/Ludy/issues/2535)), OneDrive/Dropbox import (Google Drive `drive.file` is already LIVE), WhatsApp Business push, and default Adobe AATL cloud cert for Ludy Cloud (BYO `PKCS#12`/CSC AATL is already LIVE).

### 4.3 Five Items Deliberately Not Building (Icebox per [scope.md](../product/scope.md))
1. **CeCA E-Contract Certification Authority Licensing (`Decree 248/2026/ND-CP`):** not required for a platform helping parties create, send, sign, and store contracts; only relevant if DOS offers certified e-contract authority services.
2. **US Remote Online Notarization (`DocuSign Notary` RON):** specific to US notary law.
3. **Complex Enterprise Workflow Builders (`Maestro`, Enterprise CPQ, SAML/SCIM):** conflicts with one-person zero-setup SME simplicity.
4. **Desktop USB Token Drivers & Local Microsoft Word Plugins:** breaks clean 100% browser-based `docker compose up` deployment.
5. **Mandatory Native iOS/Android Signing App:** mobile web `375px` drives higher counterparty completion rates with zero app install friction.
