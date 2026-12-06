# Data enrichment service evaluation (Snov.io, B2B company & contact auto-refresh, #4995)

Status: **research and design only, nothing built, no issue reopened, nothing signed.** Prepared on 2026-12-06 at owner request following up on [crm.md section 10.4](../plan/crm.md#104-not-taken-from-clay), [crm-reference-study.md](crm-reference-study.md), [#4987](https://github.com/DOS/Ludy/issues/4987), and Icebox issue [#4995](https://github.com/DOS/Ludy/issues/4995). Vietnamese owner report: [data-enrichment-service-2026-12.vi.md](data-enrichment-service-2026-12.vi.md).

How to read sources: market pricing, terms, and regulatory summaries below were gathered from web search summaries and indexed legal commentary on 2026-12-06 plus repository code inspection. Any commercial contract term, OEM API quote, or binding Vietnamese legal opinion marked "Needs human confirmation" must be verified by the owner, the vendor in writing, or lawyer [#62](https://github.com/DOS/Ludy/issues/62) before any code or commercial offer ships.

---

## 1. Executive Summary

The owner asked whether Ludy Engage should build automatic company and contact ("people") data enrichment and refresh, and potentially offer a Snov.io-style data enrichment service to Ludy users.

1. **Do NOT build a standalone "Snov.io clone" selling people contact databases in Vietnam.** Under **Law No. 91/2025/QH15 on Personal Data Protection (PDPL)** and **Decree No. 356/2025/ND-CP** (both effective `2026-01-01`, replacing `Decree 13/2023/ND-CP`), **Article 7 strictly prohibits buying and selling personal data**, with Article 8 penalties scaling up to **10x violating revenue or VND 3 billion**. Business emails identifying an individual (`name@example.com`), direct mobile numbers, and household-business (`ho kinh doanh`) tax codes tied to an owner's name/CCCD count as personal data. In addition, standard self-serve B2B data APIs (Snov.io, Apollo.io, Hunter.io) explicitly bar SaaS redistribution without an enterprise OEM contract.
2. **Focus instead on two high-fit, low-risk capabilities for Vietnamese OPCs and SMEs:**
   - **Open-source Ludy OS (AGPL, `#4988`-`#4995`):** Company registry auto-fill & status-change monitoring via Vietnamese tax codes (MST: active vs suspended vs tax-abandoned), domain MX/deliverability hygiene, plus **first-party** contact auto-refresh extracted by Dy from emails/calendar invites/invoices/public company homepages already touching the org (`tainted: true`, metered under `packages/agent`, 1-click person approval, never auto-overwriting non-empty fields).
   - **Private Ludy Cloud (optional Phase 2 add-on, if approved):** A metered B2B enrichment proxy selling **company registry credits** (and optionally OEM-licensed global B2B email lookups strictly for export/B2B SMEs) as a per-org paid add-on, while self-hosted `docker compose up` users keep `off` default or plug their own provider keys (BYOK).
3. **Vietnam SME coverage reality:** Global enrichment databases (Snov.io, Apollo, Lusha, ZoomInfo) rely heavily on LinkedIn, US/EU corporate email patterns, and Western data brokers. Most Vietnamese one-person companies (OPCs) and domestic SMEs transact over **Zalo, mobile phone, tax code (MST), and e-invoices**, not LinkedIn. For domestic VN SMEs, **MST corporate status monitoring + first-party inbox/Zalo/calendar extraction** delivers far higher daily accuracy at a fraction of the cost and legal risk.

---

## 2. What Ludy Already Has Today (Repo Audit 2026-12-06)

Seven lean Clay-inspired slices from [#4987](https://github.com/DOS/Ludy/issues/4987) (`crm.md` section 10) are already implemented in the repository (`main` / `dev`; host deployment gated by `TAX_LOOKUP_PROVIDER=off` default):

| Capability | Issue | Implementation & Guardrails | Current Default / Gap |
|---|---|---|---|
| **Tax-code lookup core (TC1)** | [#4988](https://github.com/DOS/Ludy/issues/4988) | `packages/kernel/src/tax-lookup.ts`, `apps/kernel/src/tax-lookup-casso.ts`: pluggable `TaxLookupProvider` (`off` \| `casso`), `guardedRequest`, per-org 24h hit / 1h miss cache (`tax_lookup_cache`), rate limits (30/hr, 200/day, 10/min), blocks 12-digit personal IDs before egress, refuses to cache `ho kinh doanh` (household business) results. | `TAX_LOOKUP_PROVIDER=off` by default; no scheduled re-check of existing companies yet; Casso written terms pending confirmation. |
| **Party form auto-fill (TC2)** | [#4989](https://github.com/DOS/Ludy/issues/4989) | UI proposal card on contact create/edit and deal add-contact; field-by-field accept; never overwrites non-empty text; shows status chip without saving unmodeled fields. | No background refresh alert when an active customer/vendor changes address or tax status (`ngung hoat dong`). |
| **Import batch lookup (TC3)** | [#4990](https://github.com/DOS/Ludy/issues/4990) | `modules/crm/src/import.ts`: cache-first enrichment in import staging, capped at 50 rows/batch, fills empty fields only. | Single batch cap by design ([scope.md](../product/scope.md) lean rule). |
| **Pre-meeting facts & Dy website brief (PM1-PM2)** | [#4991](https://github.com/DOS/Ludy/issues/4991), [#4992](https://github.com/DOS/Ludy/issues/4992) | `modules/crm/src/meeting-facts.ts`, `apps/kernel/src/crm-meeting-brief-ai.ts`: deterministic deals/quotes/invoices/messages brief + optional 1-click user-confirmed single homepage fetch (`200 KB`, `5 s`, `tools: []`, metered `crm.meeting_research`). | Covers calendar events only; does not extract updated contact title/phone/email from inbound email signatures. |
| **First-party attention signals (SG1-SG2)** | [#4993](https://github.com/DOS/Ludy/issues/4993), [#4994](https://github.com/DOS/Ludy/issues/4994) | `modules/crm/src/attention.ts`: `quote_viewed`, `quote_expiring`, `quote_unanswered`, `customer_replied`, overdue invoices, sign opened. | Uses first-party Ludy events only; excludes third-party open pixels and external intent tracking. |
| **Deferred Icebox items** | [#4995](https://github.com/DOS/Ludy/issues/4995) | Explicitly deferred: multi-provider waterfall & credit billing, bought/scraped lists, job-change/funding/visitor intent, thousands-of-rows tables, AI address split, wake meeting prep (partially reopened as [#6512](https://github.com/DOS/Ludy/issues/6512)). | Remains closed in Icebox pending owner decision. |

---

## 3. Market Benchmark: Snov.io, Global Competitors, and Vietnam Sources

Pricing and packaging figures below reflect public 2025/2026 tier summaries retrieved on 2026-12-06 (exact vendor OEM quotes require direct sales inquiry).

### 3.1 Global B2B Data & Enrichment Platforms

| Vendor | Category | Public Entry & Mid-Tier Pricing (Annual Equiv.) | Credit Mechanics | Resale / SaaS Embedding Terms | Fit for VN OPC & SMEs |
|---|---|---|---|---|---|
| **Snov.io** | Email Finder, Verifier, LinkedIn Prospecting, Drip Campaigns, CRM | Trial: `$0` (50 credits)<br>Starter: `$29.25/mo` (`$39/mo` monthly; 1,000 credits, 75 enrichment tokens)<br>Pro S: `$74.25/mo` (`$99/mo`; 5,000 credits)<br>Pro M: `$141.75/mo` (20,000 credits); Pro L: `$276.75/mo` (50,000 credits); Ultra: `$738+/mo` | 1 credit per Email Finder / Prospect Search / Valid-or-Invalid Verify (risky/unknown free). Phones & deep enrichment cost separate Tokens. Unlimited team seats; API at 60 req/min included from Starter. | Standard plans are for **internal prospecting/CRM enrichment**, not white-label resale in multi-tenant SaaS. | Moderate for **export / English-tech B2B** selling abroad; **low coverage** for domestic VN SMEs & Zalo/phone-first buyers. |
| **Apollo.io** | Massive B2B Contact DB + Sequencer + Enrichment API | Free: `$0`<br>Basic: `~$49/user/mo` (`~$65` monthly)<br>Professional: `~$79/user/mo`<br>Organization: `~$119/user/mo` (min 3 seats) | Team-pooled credits: **1 credit** per email reveal, **8 credits** per mobile/phone reveal on top of email. | Standard ToS **prohibits** reselling data or embedding Apollo DB into a commercial multi-tenant SaaS; requires custom **Enterprise/OEM contract**. | Strong global B2B benchmark (much larger DB than Snov.io), high per-seat cost for VN SMEs, weak domestic Zalo/HKD coverage. |
| **Hunter.io** | Domain Email Search & Verification API | Free: `$0` (50 credits)<br>Starter: `~$34/mo` (2,000 credits)<br>Growth: `~$104/mo` (10,000 credits)<br>Scale: `~$209/mo` (25,000 credits)<br>API-only Data Platform: `~$50 / 1,000 searches`, `~$11 / 1,000 verifies` | 1 credit per email find, 0.5 credits per email verify. Unlimited team members share pool. | Content Policy **strictly prohibits** redistribution, resale, or passing Hunter emails/verifications downstream to third-party SaaS customers. | Useful via **BYOK** for export SMEs that own domains (`@company.vn`), not legally redistributable by Ludy without special license. |
| **Lusha** | Compliance-marketed Direct Dials & B2B Contacts | Free: `$0` (40 credits)<br>Starter: `~$37.45/user/mo`<br>Pro: `~$52.45-$174.95/user/mo` (API access)<br>Premium: `~$299.95-$659.95/mo` | 1 credit per email, **5 credits** per direct dial/mobile number. | Internal prospecting & CRM matching; API gated behind Pro+. | Expensive for VN SMEs; phone coverage skewed to US/EU. |
| **ZoomInfo** | Enterprise GTM Intelligence, Org Charts, Intent | Professional: `~$15,000-$18,000+/yr` (min ~3 seats)<br>Advanced/Elite: `$22,000-$45,000+/yr` | Custom annual bulk credit allotments + paid add-ons. | Enterprise-scoped contracts; GTM API requires custom legal scoping. | Completely outside Ludy's OPC/SME scope ([scope.md](../product/scope.md)). |
| **Clay** | Multi-source Waterfall Orchestrator (`150+` providers) + AI Agent (Claygent) | Launch: `$185/mo` (`~$167/mo` annual: 15,000 Actions + 2,500 Data Credits)<br>Growth: `$495/mo` (40,000 Actions + 6,000 Data Credits) | Dual meter: Actions (rows/AI/sync) + Data Credits; fully enriched record typically consumes **6-20 Data Credits**. | Workflow SaaS for end-user teams (each org pays or brings own API keys). | Inspiration for Ludy's waterfall concept, but dual-meter pricing (~4.3M-12.7M VND/mo) is too heavy/unpredictable for VN OPCs. |
| **FullEnrich** | Turnkey Email & Mobile Waterfall Finder (`15-20+` vendors) | Entry: `$29/mo` (~500 credits)<br>Volume tiers up to `$3,500` (100,000 credits) | Pay-per-result (misses free): 1 credit/verified work email (`~$0.035-$0.058`), ~10 credits/mobile phone. | End-user tool / Clay connector; commercial SaaS redistribution requires explicit agreement. | Good unit-cost reference for international waterfall APIs (`~$0.04/email`, `~$0.35-$0.58/mobile`). |
| **Dropcontact** | GDPR-compliant Algorithmic Email Finding & CRM Cleaning | Subscription tiers from `~$25-$50+/mo` scaling by contact volume | Monthly processed-contact pool; generates/verifies algorithmic patterns rather than holding a static personal DB. | Positioned for GDPR compliance inside HubSpot/Salesforce/Pipedrive. | Interesting architectural model (ephemeral verification vs storing scraped personal DBs), weaker outside Western business domains. |
| **People Data Labs (PDL)** | Developer-first Data-as-a-Service (DaaS) API | Developer/Pro entry: `~$98/mo` (~350 credits); custom enterprise bulk contracts | Per-match / API credit tier; strict caching & storage TTL clauses per contract. | **Explicitly designed for DaaS embedding**, subject to **Acceptable Data Use Policy (ADUP)** and negotiated commercial/OEM distribution pricing. | Only major global provider intentionally structured for legal SaaS embedding (via commercial contract), though still weak on domestic VN micro-businesses. |

### 3.2 Vietnam Domestic Company & Registry Sources

| Source | Type | Capabilities | Cost / Access | Legal & Technical Posture for Ludy |
|---|---|---|---|---|
| **Casso Open Platform (IDKit)** | Fintech / Identity API (`open.casso.vn`) | `GET /idkit/v1/business/{taxCode}`, industry codes, `GET /idkit/v1/household/{taxCode}`. Already wired in `apps/kernel/src/tax-lookup-casso.ts`. | Stated free starter quota (1,000 household / 5,000 enterprise per key); paid Open Platform pricing not published cleanly on public pages. | **Usable today for TC1** once Casso confirms in writing: caching ("24h"), downstream multi-tenant use, data provenance, and household-business rules. |
| **VietQR Legacy API (`api.vietqr.io/v2/business`)** | Legacy free business lookup | Tax code -> company name, international name, short name, address. | Free, no auth. | **Deprecated:** scheduled shutdown `2026-12-31`. Do not depend on it. |
| **National Business Registration System (`dangkykinhdoanh.gov.vn`)** | Official Ministry registry (`Decree 168/2025/ND-CP`, effective `2025-07-01`) | Authoritative company registration, legal representative, status, business lines; transitioning toward VNeID identity integration. | No public self-serve commercial REST API documented. | Terms bar commercial trading in registration information or unauthorized automated access without issuing-agency approval. |
| **GDT Tax Lookup (`tracuunnt.gdt.gov.vn`)** | Tax authority lookup | Operating tax status of enterprises & HKDs. | Free web form with **image CAPTCHA**. | **Never used:** Ludy never solves or bypasses CAPTCHAs (AGENTS.md, ADR-0036, ADR-0042). |
| **FiinGroup / Vietdata** | Commercial VN corporate intelligence vendors | Deep corporate legal/financial profiles, ownership trees, industry filings, commercial API feeds. | Enterprise annual licensing (B2B contracts, custom quotes; requires sales engagement). | **Candidate OEM partner** for Phase 2 Ludy Cloud **corporate** intelligence (legal entities only), subject to contract & budget. |
| **MISA / Base.vn** | Competitors ([scope.md](../product/scope.md)) | Tax-code lookup embedded in accounting/invoicing/CRM workflows. | Bundled for their own SaaS customers, not a wholesale API for rival CRMs. | Confirms **company MST auto-fill + tax status check** is table stakes in Vietnam, whereas selling scraped "people lead lists" is not. |
| **Scrapers (`masothue.com`, `hosocongty`, etc.)** | Unlicensed aggregator sites | Public web pages republishing company MST and representative names. | Web pages protected by anti-bot / 403 / `robots.txt` (`Disallow: /Ajax/*`). | **Hard no:** violates terms, triggers anti-bot gates, zero SLA, and legal risk. |

---

## 4. Legal & Compliance Boundary in Vietnam (Critical Risk Analysis)

Any "data enrichment service" in Vietnam sits inside three overlapping statutes. **Corporate legal-entity data** and **individual ("people") contact data** fall on opposite sides of a hard legal boundary:

| Regulatory Pillar | Key Rule (as verified 2026-12-06) | Impact on **Company (B2B Entity) Data** | Impact on **People (Contact / Lead List) Service** |
|---|---|---|---|
| **PDPL Law No. 91/2025/QH15** (effective `2026-01-01`, replacing `Decree 13/2023/ND-CP`) | **Article 7 strictly prohibits buying and selling personal data** (unless provided by law). **Article 8 fines** reach up to **10x violating revenue** or baseline **VND 3 billion**. Corporate email addresses identifying a person (`an.nguyen@example.com`), direct mobile phones, titles tied to named individuals, and household-business (`HKD`) MSTs carrying personal names/CCCDs are personal data. Even "publicly disclosed" personal data is NOT a blanket free-for-all for scraping and reselling. | Public enterprise registration data (enterprise name, registered address, 10/13-digit enterprise tax code, tax operating status, registered business lines) for a corporate legal entity has low risk, **except** named individuals (legal representative CCCD/phone) and **household businesses (`HKD`)**, which must not be pooled or resold. | **RED LINE for a Snov.io clone:** Building a central DOS/Ludy database of Vietnamese individuals (emails, mobile phones, Zalo, LinkedIn job titles) and selling access/credits to customer orgs triggers extreme risk under Art. 7 ("buying/selling personal data") and unauthorized scraping/transfer rules. |
| **Decree No. 356/2025/ND-CP** (implementing PDPL from `2026-01-01`) | Requires **ex-ante DPIA** (Data Protection Impact Assessment) and **TIA** (Transfer Impact Assessment) dossiers with data lifecycle maps & appointed DPO letters, explicit granular opt-in consent (silence/pre-ticked boxes invalid), and strict cross-border transfer compliance. Micro/small enterprises and startups receive a 5-year DPO/DPIA filing exemption **except** for specific high-risk processing (e.g., data brokerage/large-scale systematic profiling). Penalties up to VND 3B or 5% revenue. | Per-org lookup cached cleanly per org (`tax_lookup_cache`, erased with party/org, HKD never cached) stays proportionate and localizable; BYOK or local VN provider avoids unnecessary cross-border transfer of personal data. | Passing Vietnamese contacts' data through offshore US/EU APIs (Apollo, Snov.io, Clay, PDL) on behalf of Ludy Cloud triggers **cross-border transfer (TIA)** obligations and removes any "small startup high-risk" exemption if Ludy acts as a data broker/enrichment marketplace. |
| **Decree No. 91/2020/ND-CP** (Anti-Spam) | Prohibits unsolicited commercial emails, SMS, MMS, and telemarketing calls without **prior verifiable opt-in consent**; enforces National **Do-Not-Call (DNC)** registry, permitted calling hours, sender identification, and mandatory instant opt-out + consent logs. | Company tax-code lookup and CRM hygiene carry zero Decree 91 cold-outreach violation. | Combining "bought/enriched cold people lists" with automated outreach drips (Snov.io's core sales pitch) directly conflicts with Decree 91/2020/ND-CP and `AGENTS.md` (a human approves every outbound message). |

**Bottom line for Lawyer [#62](https://github.com/DOS/Ludy/issues/62):** Before launching *any* paid contact-data feature in Ludy Cloud, lawyer `#62` must give written sign-off on: (1) household business (`HKD`) handling (already designed safely in `#4988`), (2) whether surfacing *first-party* corporate website public addresses (`contact@`, `sales@`) or user-provided BYOK lookups constitutes lawful processing by the customer org as Data Controller vs Ludy Cloud as Data Processor, and (3) zero-sale boundaries under Art. 7 Law 91/2025/QH15.

---

## 5. Product & Architecture Analysis: Open-Source `Ludy OS` vs Private `Ludy Cloud`

Per [AGENTS.md](../../AGENTS.md): *"Ludy is the open-source Business OS (AGPL). It must run with `docker compose up` and no DOS service. Anything DOS-specific belongs in the private Ludy Cloud layer, never here."*

Keeping that boundary sharp yields a clean two-layer architecture:

### 5.1 Open-Source Layer (`DOS/Ludy` repo, AGPL-3.0-only)
1. **Zero hard dependency on DOS Cloud:** Every lookup/enrichment interface defaults to `off` (works with `docker compose up` offline and with AI off).
2. **Company Identity & Risk Monitoring (Deterministic, High SME ROI):**
   - Existing `TaxLookupProvider` interface (`packages/kernel/src/tax-lookup.ts`) extended cleanly to emit structured **status flags** (`active`, `suspended`, `abandoned_tax_office`, `dissolved`, `missing_e_invoice_eligibility`) and normalized address diff **proposals** (never silent overwrites).
   - Scheduled **per-org MST status refresh** for active customers/vendors with open deals, unpaid quotes, or open invoices (monthly/quarterly cadence or on-open check respecting 24h TTL and rate limits). In Vietnam SME finance & sales, knowing a customer's MST suddenly switched to *"ngừng hoạt động / bỏ trốn khỏi địa chỉ kinh doanh"* prevents bad debt and invalid VAT e-invoices (`hóa đơn rủi ro`).
3. **Contact Hygiene & Bounce Intelligence (Deterministic, Zero Cost):**
   - Syntax, role-account flag (`info@`, `admin@`), disposable domain flag, and DNS `MX` record existence verification (using safe kernel DNS/egress controls, no third-party personal data broker) before a human approves a campaign or quote send.
   - Automatic flag on `party` + CRM Attention signal when outbound transactional/campaign email bounces hard (`550 User unknown`), proposing an archive/update review rather than letting dead emails linger.
4. **First-Party "People & Company Auto-Update" via Dy (AI Budget Metered, Tainted):**
   - Instead of scraping external LinkedIn databases, **mine signals already sent directly to the org** under `source_trust = 'external'` and `tainted: true`:
     - **Inbound email signatures & headers** (new phone number, new job title, new department, mobile/Zalo hint, company website domain when a contact replies in Hộp thư/Email).
     - **Public company homepage (`PM2` pattern)** confirmed once by a human (`guardedFetch`, `200 KB`, `5 s`, no redirects) to summarize industry, products, and official public contact email/hotline.
     - **Calendar meeting attendees (`PM1` pattern)** and **PDF quotes/POs/contracts (`eSign` / `extract`)** matching an existing contact/org.
   - Dy surfaces a compact **1-click "Cập nhật hồ sơ đề xuất" card** showing `(old value -> proposed value + source snippet + timestamp)`. A person clicks Approve or Dismiss; existing non-empty fields are never silently replaced (`crm-reference-study.md` insight: human corrections outrank later AI guesses).
5. **BYOK Adapter Slots (Optional, Disabled by Default):**
   - Just like SePay/Tingee in [bank-feed-aggregators-2026-11.md](bank-feed-aggregators-2026-11.md), self-hosted orgs or export SMEs that legally buy their own Hunter/PDL/Casso/etc. seat can enter **their own API key** (`BYOK`), encrypted per-org with KMS/credentials sealing. The liability for external vendor ToS and Law 91 compliance remains cleanly with the org's own vendor account, not DOS.

### 5.2 Private `Ludy Cloud` Layer (Separate Private Repo, Optional Commercial Service)
If DOS later wants to monetize convenience ("no external vendor account required" on Ludy Cloud):
- A **Ludy Cloud Enrichment Gateway** acts as one more implementation behind the open-source provider interface (injected via host env/config only on Ludy Cloud, zero references inside `DOS/Ludy`).
- Holds **DOS-negotiated OEM/reseller commercial contracts** (e.g., FiinGroup/Vietdata for Vietnamese corporate entities, Casso IDKit commercial tier if redistribution is confirmed in writing, or PDL commercial ADUP tier for export SMEs).
- Manages **prepaid enrichment credits**, per-workspace spend caps, rate-limiting, audit logs, and Vietnamese VAT billing.

---

## 6. How "Tự cập nhật data công ty, people" (Auto-Refresh) Works Best

| Target | Traditional Snov.io / Clay Approach | Recommended Ludy Approach | Why Better for VN OPC & SMEs |
|---|---|---|---|
| **Company Data** (name, tax status, HQ address, business lines, website summary) | Monthly bulk enrichment table querying paid international aggregators (`6-20 credits/row`). | **Deterministic MST re-check** (quarterly or before quote/invoice issue, `24h` cache) + optional 1-click Dy public website summary. | Directly prevents Vietnamese e-invoice tax penalties & bad debt; near-zero cost; uses public legal-entity registry data. |
| **People Data** (title, phone, email, validity) | Scraping LinkedIn / third-party broker waterfalls to monitor "job changes" of millions of external profiles. | **1st-party passive extraction + bounce detection**: monitor hard bounces, extract changed phone/title/department from inbound email signatures, Zalo/inbox threads, & calendar invites -> propose diff to user. | Avoids `Law 91/2025/QH15` Art. 7 risk, avoids LinkedIn scraping bans, captures actual **Zalo/VN mobile** changes (which LinkedIn does not even know for 80%+ domestic SMEs). |

---

## 7. Three Options Compared & Unit Economics (USD & VND)

*(FX reference used purely for budgeting estimates: `1 USD ~ 25,400 VND`; actual upstream OEM vendor rates require formal quotes.)*

| Dimension | Option 1: Lean Ludy-Native Company & First-Party Enrichment (**Recommended First**) | Option 2: Private Ludy Cloud Metered B2B Credits (Phase 2 Add-on) | Option 3: Standalone "Snov.io Clone" People-Data Service (**Not Recommended**) |
|---|---|---|---|
| **What it delivers** | Enable/polish MST auto-fill + add **MST operating-status alert** (active/suspended/risky), **email DNS/MX + bounce auto-flag**, and **Dy signature/homepage extraction proposals** (all native inside CRM & Inbox). Plus optional BYOK slots later. | Everything in Option 1 **plus** prepaid Ludy Cloud credit packs so paid cloud orgs get built-in corporate registry enrichment (and optionally OEM-licensed export B2B emails) with zero external signup. | Public/paid credit SaaS database selling searchable lists of Vietnamese individuals' emails, direct phones, job titles, and automated cold outreach drips. |
| **Engineering Scope** | Small-to-medium (4-6 slices across CRM/Kernel/Agent; fits existing architecture & [scope.md](../product/scope.md)). | Large (needs private Ludy Cloud gateway, billing/credit ledger, OEM vendor integrations, DPIA/TIA & legal review). | Huge + separate data-engineering team (crawling/cleaning pipelines, bot evasion, credit marketplace). |
| **Upstream Cost / Unit Economics** | - Casso IDKit (host/BYOK): free starter `1,000-5,000` calls/key (commercial tier TBD)<br>- DNS MX verify: `~$0` (self-hosted DNS query)<br>- Dy extraction (small LLM call on email signature/page): `~$0.0005-$0.002` (~13-50 VND) per extraction on AI budget meter. | Illustrative OEM wholesale estimates:<br>- **VN Corporate MST/KYB pack:** wholesale target `200-1,000 VND` / lookup -> sell at `1,000-2,500 VND` / lookup (healthy 60-80% gross margin, tiny ticket vs MISA/Fiin risk).<br>- **International Email/B2B (FullEnrich/PDL OEM ref):** cost `~$0.04-$0.10` (`~1,000-2,500 VND`) per verified email -> sell `~2,000-5,000 VND`/credit. | Data curation, stale decay (B2B data decays ~25-30%/year), compliance/DPO overhead, and upstream enterprise OEM minimums (`$10k-$50k+/yr`) make unit economics negative for domestic VN SME ARPU (`~$10-$50/mo`). |
| **Legal Risk (Law 91/2025/QH15 & Decree 356)** | **Low.** Zero bought personal databases; HKD excluded from cache; customer processes its own counterparties (`1st-party`) under existing CRM controller role. | **Medium (manageable if Company-only first).** Requires written OEM redistribution licenses, explicit Ludy Cloud DPA, and lawyer `#62` sign-off before turning on any personal email/phone lookup. | **Prohibitive / Illegal if selling VN personal lists.** Violates Art. 7 PDPL prohibition on buying/selling personal data; exposes DOS to up to `10x` revenue / `VND 3B` fines & Decree 91 anti-spam liability. |
| **Strategic Moat for Ludy** | High: tightly binds CRM (`party`) + Hộp thư + Hóa đơn/Kế toán (prevents issuing red invoices to suspended MSTs!). | High once Option 1 proves demand (clean upsell add-on on Ludy Cloud, matching "AI/data add-ons pay for platform"). | None: commoditized race-to-the-bottom against Apollo/Snov.io globally and illegal domestically in Vietnam. |

---

## 8. Concrete Phased Plan Sketch (Not Scheduled, Not Opened as Issues)

If the owner later chooses **Option 1**, work stays small, obeys [AGENTS.md](../../AGENTS.md) and [scope.md](../product/scope.md), and requires **zero third-party data brokerage**:

1. **Gate 0 (Human-only preconditions, zero code):**
   - Ask Casso in writing about Open Platform IDKit terms (caching, multi-tenant cloud proxy, provenance, HKD), or evaluate SePay/FiinGroup/Vietdata corporate lookup alternatives.
   - Ask lawyer [#62](https://github.com/DOS/Ludy/issues/62) to review HKD handling + first-party email-signature extraction under `Law 91/2025/QH15` & `Decree 356/2025/ND-CP`.
2. **Slice E1 (Company Status Monitor & Diff Proposals):** Extend `TaxLookupProvider` / CRM attention (`#4988` -> periodic check of active customers/vendors on open deals/quotes/unpaid invoices) to flag status changes (`ngừng hoạt động`, `bỏ trốn`, address changed) as 1-click review cards. *(Fulfills "tự cập nhật data công ty" with immediate accounting/CRM impact.)*
3. **Slice E2 (Email Deliverability & Bounce Hygiene):** Kernel DNS `MX` + syntax check on compose/import plus automatic `customer_bounced` attention item when outbound email hard-bounces -> prompts team to update contact info.
4. **Slice E3 (Dy First-Party Signature & Profile Updater):** Metered `packages/agent` extractor reading inbound message signatures (when org allows AI on customer messages) -> emits `tainted: true` field-diff proposals on `party` (new phone, job title, company domain) with 1-click Apply/Dismiss and strict no-overwrite of human-edited fields. *(Fulfills "tự cập nhật data people" legally using 1st-party data.)*
5. **Slice E4 (Optional BYOK / Phase 2 Ludy Cloud Credits, gated on demand + lawyer `#62` + OEM contract):** Pluggable enrichment provider interface for export B2B orgs (`BYOK` in open-source `DOS/Ludy`, or metered credit gateway inside private `Ludy Cloud`).

---

## 9. What Must Be Confirmed by a Human Before Building Anything Commercial

| # | Question / Action | Owner / Actor | Why Blocking Before Commercial Launch |
|---|---|---|---|
| 1 | **Casso Open Platform written confirmation:** Can one IDKit app serve multiple customer workspaces in Ludy Cloud, is 24h caching & CRM auto-fill permitted, and what is paid pricing beyond the 5,000 starter quota? | Owner (JOY) / Coordinator | Already an open human action in `crm.md` §10.5 before turning `TAX_LOOKUP_PROVIDER=casso` on by default on Ludy Cloud. |
| 2 | **Lawyer `#62` opinion on PDPL (`Law 91/2025/QH15`, `Decree 356/2025/ND-CP`):** Verify corporate vs HKD boundary, first-party signature extraction (`Slice E3`), and whether any Phase 2 paid B2B enrichment credit feature is legally permissible in Vietnam (and under what DPA/TIA structure). | Lawyer ([#62](https://github.com/DOS/Ludy/issues/62)) | Prevents Art. 7 PDPL violation (`up to 3B VND` / `10x revenue`). |
| 3 | **Commercial vendor OEM licensing (only if Option 2 is chosen):** Request OEM/SaaS redistribution quotes from FiinGroup / Vietdata (VN corporate registry) and/or People Data Labs (international B2B ADUP tier). | Owner (JOY) | Standard self-serve APIs (Apollo, Hunter, Snov.io) legally prohibit SaaS resale. |

---

## 10. Sources Read (Web Search Summaries, 2026-12-06)

- **Competitors & Waterfall Pricing:** Snov.io pricing, credits & API docs (uplead.com, leadocean.io, dupple.com, snov.io); Apollo.io, Hunter.io, Lusha, ZoomInfo pricing & API terms (flozic.ai, closedin.io, revexa.io, sponasales.com, hunter.io Content Policy, apolloplatform.com, peopledatalabs.com ADUP); Clay.com, FullEnrich, Dropcontact, People Data Labs comparison (closedin.io, emelia.io, leadocean.io, moderninbound.com).
- **Vietnam Registry & Fintech Ecosystem:** Decree `168/2025/ND-CP` on enterprise registration (`hungyen.gov.vn`, `thuvienphapluat.vn`); Casso Open Platform IDKit & VietQR API docs (`open.casso.vn`, `vietqr.io`, `cas.so`); `crm.md` §10.1 research notes (`masothue.com`, `dangkykinhdoanh.gov.vn`, `tracuunnt.gdt.gov.vn`).
- **Vietnam Privacy & Anti-Spam Law:** Law on Personal Data Protection `91/2025/QH15` (`luatvietnam.vn`, `proslawfirm.com`, `thuvienphapluat.vn`); Decree `356/2025/ND-CP` (`chinhphu.vn`, `vision-associates.com`, `vilaf.com.vn`, `vietnam-briefing.com`, `dentonsluatviet.com`); Decree `91/2020/ND-CP` anti-spam framework (`thuvienphapluat.vn`, `indochinecounsel.com`, `luatminhnguyen.com`).
