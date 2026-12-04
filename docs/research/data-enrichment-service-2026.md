# Data Enrichment Service (Ludy Cloud) and Consent-Safe People Extraction / BYOK (Ludy Engage) (#6362)

Status: **research and design only, nothing built, nothing signed, no external API account created, no live vendor call made.** Prepared on 2026-12-04 for the Ludy Engage PO (`po:agy`) following owner decision 2026-12-04 ([#6362](https://github.com/DOS/Ludy/issues/6362)). Builds on [crm.md section 10](../plan/crm.md#10-owner-decision-2026-11-25-tax-code-fill-pre-meeting-research-signals) (`#4987`, Icebox `#4995`), [ludy-cloud-dos-claw.md](../plan/ludy-cloud-dos-claw.md) (`#5673`), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), [scope.md](../product/scope.md), and [bank-feed-casso-2026-11.md](bank-feed-casso-2026-11.md). Vietnamese companion: [data-enrichment-service-2026.vi.md](data-enrichment-service-2026.vi.md).

How to read this document: every product, pricing, API, and legal statement below comes directly from files verified in this repository or public vendor/legal sources searched on 2026-12-04. **"Not found"** means the public pages did not disclose that term (not that it does not exist), and those items are listed as open human/commercial checks before any build or launch.

---

## Executive Summary & Current Baseline

### What already exists in `DOS/Ludy` (verified in code)

Before proposing new work, note that all three lean CRM tracks from the 2026-11-25 decision ([crm.md section 10](../plan/crm.md#10-owner-decision-2026-11-25-tax-code-fill-pre-meeting-research-signals)) are already implemented in the repository:

1. **Tax-code fill (`TC1` `#4988`, `TC2` `#4989`, `TC3` `#4990`):** `TaxLookupProvider` in [`packages/kernel/src/tax-lookup.ts`](../../packages/kernel/src/tax-lookup.ts) and `createGuardedCassoTaxLookupProvider` in [`apps/kernel/src/tax-lookup-casso.ts`](../../apps/kernel/src/tax-lookup-casso.ts) implement `TAX_LOOKUP_PROVIDER=off|casso` (`off` by default), `kernel.party.tax_lookup`, `ludy_kernel.tax_lookup_cache` (24h hit / 1h miss TTL, household results never cached, 12-digit codes rejected before egress), and batch preview lookup (`50` rows/batch). [Self-host docs](../self-host/README.md#L181) still instruct operators to leave `casso` off until Casso Open Platform's written commercial terms are obtained (`#62`, `#4988`).
2. **Pre-meeting research (`PM1` `#4991`, `PM2` `#4992`):** `crm.contact.meeting_facts` ([`modules/crm/src/meeting-facts.ts`](../../modules/crm/src/meeting-facts.ts)) gathers RLS-scoped deals, quotes, invoice summaries, and recent inbound messages. `PM2` ([`apps/kernel/src/crm-meeting-research-ai.ts`](../../apps/kernel/src/crm-meeting-research-ai.ts)) fetches one member-confirmed company homepage via `guardedFetch` (HTTPS, 200 KB, 5 s, 0 redirects, 3,000-char extract fenced per ADR-0018, `tools: []`, metered under `crm.meeting_research`) and rejects the whole brief if ungrounded figures/links/names appear.
3. **First-party Signals (`SG1` `#4993`, `SG2` `#4994`):** `crm.party.attention` ([`modules/crm/src/attention.ts`](../../modules/crm/src/attention.ts)) and Home signals surface `quote_viewed`, `quote_expiring`, `quote_unanswered`, `customer_replied`, `invoice_overdue`, and `envelope_opened` strictly from Ludy's own events.

### Strategic conclusion across the two tracks

| Track | Product fit for VN OPC/SME | Legal & ToS posture | Architecture boundary | Recommendation |
|---|---|---|---|---|
| **Track 1: Ludy Cloud VN Company Data & Monitoring** | **High** (prevents invalid VAT e-invoices under Decree 70/2025/ND-CP & 123/2020/ND-CP; keeps `party` tax info current before quoting/invoicing) | Corporate entities are non-personal data under Law `91/2025/QH15` Art. 2(1); household businesses (`Hộ kinh doanh`) carry personal tax codes/names and must never be cached or resold; Casso/registry commercial terms require written clearance | AGPL open core keeps `TaxLookupProvider` + BYOK (`off` by default, zero DOS dependency for `docker compose up`); private Ludy Cloud holds licensed vendor contracts, pooled corporate cache, and Cloud tiers/credits | **Build Phase 2** (gated on Casso or alternative VN KYB written commercial license + `#62` lawyer sign-off) |
| **Track 2A: Ludy Engage First-Party Signature/Profile Extraction** | **High** (eliminates manual CRM data entry on inbound emails, calendar bookings, and chat threads) | **100% PDPL-safe core** when scoped to customer-initiated inbound channels, human one-click proposal approval, and existing retention/erasure registry (`0` cold scraping) | Pure AGPL open core (`packages/agent` + `ENGAGE_PROPOSALS` / `kernel.party.update`); deterministic parser works with AI off; optional `Dy` extraction fenced per ADR-0018 | **Build Phase 1 first** (zero third-party data vendor blockers, immediate daily utility) |
| **Track 2B: Ludy Engage Optional BYOK (Apollo / Snov.io / Clay)** | **Niche** (useful for VN B2B exporters/agencies selling internationally, not local OPCs) | Customer brings own paid key and bears vendor billing + controller + cross-border transfer DPIA duties under Law `91/2025/QH15` | Sealed org credential in `vault.ts`, `guardedRequest` egress allowlist, manual/small-batch trigger into proposals (`off` by default) | **Defer to Phase 3** (validate demand from export SMEs after Phase 1-2) |
| **Resold VN Personal-Data Marketplace** | **Low / Misaligned** | **Blocked / Rejected:** triggers commercial data-processing liability under Law `91/2025/QH15` & Decree `356/2025/ND-CP` (removes SME exemptions, fines up to 3B VND / 5% VN revenue), violates vendor anti-resale ToS | Never build | **Reject permanently** (keep `#4995` Icebox closed) |

---

## Track 1: Ludy Cloud - Vietnam Company Data Enrichment & Monitoring Service

### 1.1 Evaluation of Vietnamese Business Data Sources

All facts below come from public pages, docs, and fee schedules inspected on 2026-12-04 (and existing repo checks from 2026-11-25 / 2026-11-30).

| Source | Interface & Auth | Data Returned | Public Pricing & Quotas | Caching, Redistribution & Legal Terms | Verdict for Ludy OSS & Cloud |
|---|---|---|---|---|---|
| **Casso Open Platform / IDKit** ([open.casso.vn](https://open.casso.vn), [vietqr.io/tra-cuu-mst](https://www.vietqr.io/tra-cuu-mst), [cas.so](https://cas.so)) | `GET https://openapi.casso.vn/idkit/v1/business/{taxCode}`; OAuth2 `client_credentials` (`POST .../oauth/token`, RS256 JWT ~15 min / 900s, 30 token req/min/IP). Scopes: `idkit:business:read` (10-digit, 10-3 branch, VSIC codes) and `idkit:household:read` (12-digit). | Tax code, official name, address, tax office, operating status, VSIC business lines, `source` field; separate household route. | Public Starter Key states **1,000 calls** (individuals/households) and **5,000 calls** (enterprises), non-refilling. Cas SDK (`cas.so`) lists `Free` test tier and `Vendor` TPP tier from **`$100/month`**. Exact per-call IDKit SaaS overage pricing: **Not found**. | Open Platform homepage states "Cache MST 24h". General [Casso terms](https://casso.vn/thoa-thuan-su-dung-phan-mem/) (2021-08-09) cover software subscriptions and do not explicitly authorize multi-tenant SaaS redistribution or name upstream registry provenance. | **Primary BYOK candidate; Cloud use gated on written agreement.** Already integrated in `TC1` (`#4988`). Must obtain written SaaS redistribution, provenance, and SLA terms from Casso before Ludy Cloud resells lookups or enables by default. |
| **VietQR Legacy Endpoint** (`api.vietqr.io/v2/business/{taxCode}`) | Unauthenticated `GET` REST call. | Company name, international/short name, address. | Free legacy endpoint. | `vietqr.io` notices announce legacy endpoint sunset after **2026-12-31** (shutoff 2027-01-01; note `vietqr.io` by Casso is distinct from `vietqr.vn`). | **Do not use.** Already excluded in `crm.md` §10.1. |
| **National Business Registration Portal** ([dangkykinhdoanh.gov.vn](https://dangkykinhdoanh.gov.vn), [dichvuthongtin.dkkd.gov.vn](http://dichvuthongtin.dkkd.gov.vn)) | Official web portal; technical REST + OAuth 2.0 APIs documented only for state integration platforms (NDXP / LGSP / ESB). **No open public SaaS API.** | Official enterprise/branch/cooperative/household registration, legal representative, charter capital, VSIC lines, legal status, financial filings. | Official information-provision fees on `dichvuthongtin.dkkd.gov.vn`: 20,000 VND/certificate copy, 40,000 VND/filing or financial statement, 150,000 VND/summary report, **4,500,000 VND/month** account tier (>= 125 records/mo); custom bulk packages priced on written request. | [2017 Terms of Use](http://dangkykinhdoanh.gov.vn/vn/gioi-thieu/1763/dieu-khoan-su-sung.aspx) explicitly prohibit trading in registration information without issuing agency approval and prohibit unauthorized system access/scraping. Decree `168/2025/NĐ-CP` (eff. 2025-07-01) mandates VNeID login and links business/tax/household data. | **Official source if commercial licensing is desired, never scraped.** Requires formal written data-supply contract with the Business Registration Management Agency (`Cục Quản lý đăng ký kinh doanh`). |
| **GDT Taxpayer Portal** (`tracuunnt.gdt.gov.vn`) | Web form requiring per-query image CAPTCHA ("Mã xác nhận"). No public API documented. | Official taxpayer status (active, `ngừng hoạt động`, `bỏ địa chỉ kinh doanh` status `06`, managing tax office). | Free manual web lookup. | Automated CAPTCHA solving/bypass is strictly prohibited by Ludy architecture rules (ADR-0036, ADR-0042, `AGENTS.md`). | **Not usable for automated lookup/monitoring.** Cannot be automated; keep manual link/guidance only if needed. |
| **FiinGroup (FiinGate / Standard API)** ([fiingroup.vn](https://fiingroup.vn)) | Enterprise REST API / Datafeeds (B2B sales). | Corporate registry, UBO ownership, financials, credit risk scores, supply-chain monitoring. | **Not found** publicly (custom enterprise contracts). | Custom B2B licensing agreements; SLA and redistribution rights negotiated per contract. | **Viable commercial backup for Ludy Cloud** if Casso commercial terms fail or deeper KYB/monitoring is needed; likely enterprise pricing floor too high for Day-1 SME wedge unless volume justifies. |
| **Kalapa, FPT, VNPT, TConnect** | Commercial REST APIs (B2B fintech / e-invoice / eKYB ecosystems). | Tax-code lookup, legal status, e-invoice metadata verification, corporate KYB. | **Not found** publicly (quote-based commercial inquiry). | Subject to bilateral B2B agreements; VNPT/FPT e-invoice APIs tie into tax verification workflows. | **Commercial inquiry candidates** as secondary providers behind `TaxLookupProvider` if Cloud requires SLA redundancy. |
| **Web aggregators** (`masothue.com`, etc.) | HTML/AJAX scraping (`403` / `robots.txt` disallows `/Ajax/*`). | Republished tax & registry info. | N/A | Unlicensed scraping risks IP blocks, stale data, and copyright/terms liability. | **Rejected permanently.** |

### 1.2 Architecture Split: AGPL Open Core vs Private Ludy Cloud

Per [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), [ludy-cloud-dos-claw.md](../plan/ludy-cloud-dos-claw.md), and `AGENTS.md`, `docker compose up` in `DOS/Ludy` must run 100% standalone with zero DOS services, zero hardcoded DOS URLs, and zero secrets in the repository.

```mermaid
flowchart LR
  subgraph OSS["DOS/Ludy Open Core (AGPL, Standalone Docker Compose)"]
    UI["CRM / Quote / eInvoice UI (apps/app)"]
    Kernel["apps/kernel + packages/kernel (TaxLookupProvider, Runtime.execute)"]
    Cache["Org Cache (ludy_kernel.tax_lookup_cache, 24h corp only)"]
    Egress["guardedRequest (HTTPS, 0 redirects, host allowlist)"]
    UI --> Kernel
    Kernel --> Cache
    Kernel --> Egress
  end

  Egress -->|"TAX_LOOKUP_PROVIDER=off (Default)"| Off["No outbound traffic"]
  Egress -->|"TAX_LOOKUP_PROVIDER=casso (Self-host BYOK)"| Casso["openapi.casso.vn/idkit/v1/business"]
  Egress -->|"TAX_LOOKUP_PROVIDER=cloud (Deployment .env URL + RFC 7523 / Bearer)"| Cloud

  subgraph PrivateCloud["Private Ludy Cloud Layer (Outside Open Core)"]
    Cloud["Ludy Cloud Business Data Gateway (Managed KYB Proxy)"]
    CorpCache["Shared Corporate-Entity Cache (Zero Household Data)"]
    Vendors["Licensed Upstream Vendors (Casso Commercial / FiinGroup / DKKD Contract)"]
    Billing["Cloud Tier Entitlement & Credit Meter"]
    Cloud --> CorpCache
    Cloud --> Vendors
    Cloud --> Billing
  end
```

1. **What lives in Open Core (`DOS/Ludy`):**
   - The `TaxLookupProvider` interface (`packages/kernel/src/tax-lookup.ts`), keeping `off` as the strict default (`0` outbound requests).
   - Self-hosted BYOK support (`casso` today; optionally a generic `http` / `cloud` adapter configured strictly by deployment `.env` variables such as `TAX_LOOKUP_GATEWAY_URL` + signed service credential, mirroring `AGENT_GATEWAY_URL` in `#5681` with zero hardcoded DOS domains).
   - Per-org opt-in toggle (`tax_lookup_enabled`), rate limits (`30/hr`, `200/day` per org, `10/min` per member), `ludy_kernel.tax_lookup_cache` (corporate entities only), household data rejection from cache, and audit/PDPL erasure hooks.
   - All product workflows (`TC1`-`TC3`, pre-invoice validation, `PM2` website summary).
2. **What lives outside Open Core (Private Ludy Cloud):**
   - Commercial vendor contracts, master API keys, and upstream failover (e.g., Casso commercial agreement + backup KYB vendor).
   - A shared multi-tenant cache **strictly restricted to corporate legal entities** (10-digit / 10-3 branch tax codes; 12-digit and household responses strictly bypassed and never stored in shared Cloud memory or DB).
   - Retail packaging & credit metering: e.g., bundled monthly company checks inside Ludy Cloud SME plans plus metered monitoring packs. Exact VND retail pricing cannot be set until upstream vendor COGS are contracted in writing.

### 1.3 SME-First VN Workflows Beyond One-Time Lookup (`TC1`-`TC3`)

The strongest recurring monthly pain for a Vietnamese SME (per [scope.md](../product/scope.md)) is **not** one-time contact creation; it is **avoiding rejected e-invoices and tax penalties** when a buyer or supplier changes address, company name, or tax status silently.

1. **Workflow A: Pre-Quote and Pre-Invoice Tax Status & Address Check (VAT Error Prevention)**
   - **Legal & operational driver:** Under **Decree `123/2020/NĐ-CP`** and amending **Decree `70/2025/NĐ-CP`**, when a taxpayer is flagged by the tax authority as having ceased operations or abandoned its registered address (`ngừng hoạt động` / `bỏ địa chỉ kinh doanh`, status `06`), the tax authority blocks e-invoice issuance. For buyers, input invoices dated **after** a supplier's status `06` notice are disallowed for VAT deduction and CIT expense (even pre-notice invoices face heavy tax-audit burden of proof requiring contracts, delivery slips, and bank payment proofs). For sellers, issuing a B2B VAT e-invoice with an outdated buyer name or registered address requires cancelling/adjusting the e-invoice.
   - **Design (one write path, zero silent overwrites):**
     - Triggered on demand when opening or preparing a B2B `crm.quote` or `finance` e-invoice draft for a corporate party (`kind = 'organization'`, 10-digit or 13-digit `tax_code`), plus an optional lightweight scheduled check **only for parties with open deals or unpaid/recurring invoices** (never bulk-polling dead contacts).
     - Compares live/fresh lookup (`name`, `address`, `statusText`) against stored `ludy_kernel.party`:
       - **Status alert:** If `statusText` indicates suspension, abandonment (`bỏ địa chỉ`), or dissolution, show a high-visibility warning chip on the quote/invoice screen with the check timestamp (`checked_at`). Keep status ephemeral (not persisted as an unverified column on `party`).
       - **Name/address drift proposal:** If official `name` or `address` differs from `party`, show a diff card ("Thông tin đăng ký thuế mới khác với hồ sơ hiện tại") offering a one-click `kernel.party.update` (with optimistic `version` lock) so the user explicitly approves updating the party record before issuing the quote or e-invoice.
     - **AI off:** 100% deterministic; zero model calls.
2. **Workflow B: Public Website Industry & Product Summary (Extending `PM2`)**
   - **Reuse of `PM2` (`#4992`):** [`apps/kernel/src/crm-meeting-research-ai.ts`](../../apps/kernel/src/crm-meeting-research-ai.ts) already implements safe single-page fetching (`guardedFetch`, HTTPS only, 200 KB max, 5 s timeout, 0 redirects, 3,000-char text extract, untrusted-data fencing per ADR-0018, `tools: []`, strict post-generation verification, metered under `crm.meeting_research`).
   - **CRM Company Card extension:** On a corporate `party` page, allow a member to confirm the company's website domain (non-freemail) and click "Tóm tắt ngành nghề & sản phẩm" (user explicitly approves spend).
     - Combines deterministic VSIC business-line descriptions (when supplied by Track 1 lookup) with the fenced homepage summary written by `Dy`.
     - Saves only into an editable CRM note/draft after human confirmation; raw HTML/page text is never stored, and when AI is off only the deterministic VSIC lines/registry fields appear.

### 1.4 Legal Separation: Corporate Legal Entities vs Household Businesses (`Hộ kinh doanh`)

Under **Law `91/2025/QH15`** (Law on Personal Data Protection, effective `2026-01-01`) and **Decree `356/2025/NĐ-CP`** (effective `2026-01-01`, replacing Decree `13/2023/NĐ-CP`):

1. **Legal entities (`Doanh nghiệp`, 10-digit / 10-3 branch codes):** Article 2(1) of Law `91/2025/QH15` defines personal data as digital or other data that identifies or helps identify a **specific natural person** (`con người cụ thể`). Corporate names, enterprise tax codes, registered office addresses, and operating statuses of LLCs/JSCs identify legal entities rather than natural persons.
   - *Nuance requiring `#62` lawyer confirmation:* Public registry responses sometimes include the **legal representative's full name** (and certain detailed filings contain personal ID/address info). Until `#62` reviews, Ludy should **exclude or avoid persisting** legal-representative personal details in `ludy_kernel.tax_lookup_cache` (sticking to company `name`, `address`, `statusText`, `source`, and VSIC industry codes).
2. **Household businesses (`Hộ kinh doanh`, 12-digit personal tax/citizen codes):** Under Decree `168/2025/NĐ-CP` and tax registration rules, a household business operates under an individual's personal identifier and frequently carries the owner's personal name (e.g., `"Hộ kinh doanh Nguyễn Văn A"`). Therefore, household lookup data **is personal data** under Law `91/2025/QH15`.
3. **Decree `356/2025/NĐ-CP` Exemption Trap:** While Decree `356/2025/NĐ-CP` grants household businesses and micro-enterprises relief from certain administrative DPIA/DPO filings, **that exemption does not apply** to entities whose business is providing commercial personal-data processing services, processing sensitive personal data, or processing 100,000+ data subjects. Consequently, **Ludy Cloud must never pool, cache, or commercially resell household business records**.
4. **Technical boundary already enforced in `TC1` (`packages/kernel/src/tax-lookup.ts`):**
   - 12-digit codes are rejected prior to any outbound request (`normalizeTaxCode` / `TAX_LOOKUP_HOUSEHOLD_ID_BLOCKED`).
   - Any response flagged or matched by `isHouseholdTaxLookupResult()` (`"Hộ kinh doanh"`, `"HKD"`, `"individual"`, etc.) is displayed ephemerally once and **never written** to `ludy_kernel.tax_lookup_cache` (and must also be excluded from any future Ludy Cloud shared cache).

---

## Track 2: Ludy Engage - Consent-Safe First-Party People Enrichment & Optional BYOK

### 2.1 Market Benchmark: Snov.io vs Apollo.io, Clay, ZoomInfo, Cognism, Breeze Intelligence (Clearbit), Lusha

All pricing, credit, endpoint, and ToS facts below were verified from public vendor docs/pricing summaries searched on 2026-12-04.

| Platform | Entry & Paid Pricing (Public) | API & Auth | Credit / Metering Model & Rollover | Key ToS / Redistribution & BYOK Notes |
|---|---|---|---|---|
| **Snov.io** | Trial `$0` (50 credits, 100 recipients, **no API**); Starter `$39/mo` (`$29.25/mo` annual: 1,000 credits, 5,000 recipients, 75 enrichment tokens); Pro S `$99/mo` (`$74.25/mo` annual) to Ultra `$738/mo` (`$553.50/mo` annual). | OAuth2 `POST /v1/oauth/access_token` (1h TTL), `60 req/min`; sync `POST /v1/get-profile-by-email`; async `v2/domain-search/...` and `v2/emails-by-domain-by-name/...` (`task_hash`). | 1 credit per found/verified email (0 on miss); separate **Enrichment tokens** (expire in 90 days) for phones/deep enrichment. Credits roll over while plan auto-renews; recipients reset monthly. | Prohibits reselling extracted data streams as a standalone raw database or operating an unauthorized data-broker API. |
| **Apollo.io** | Free `$0` (75 credits/mo); Basic `~$49/seat/mo` annual (`~$65` mo: 2,500 credits/seat/mo); Pro `~$79/seat/mo` annual (`~$99` mo: 4,000 credits/seat/mo); Org custom `~$119+/seat/mo` annual (3-seat min). | REST `https://api.apollo.io/api/v1` with `X-Api-Key` header (`POST /people/match`, `POST /people/bulk_match` max 10/req, `GET /organizations/enrich`). Rate limits scale by plan. | Email reveal = **1 credit**; mobile phone = **+8 credits** (`9` total); write/list ops = 0. **No credit rollover.** | Strictly prohibits reselling, data brokerage, mass scraping, or multi-tenant seat sharing. Common in BYOK tools where the customer's own key pays Apollo directly. |
| **Clay** (`clay.com`) | Free `$0` (500 Actions, 100 Data Credits); Launch from `$185/mo` (`$167/mo` annual: 15k Actions, 2.5k Data Credits); Growth from `$495/mo` (`$446/mo` annual: 40k Actions, 6k Data Credits, unlocks **HTTP API + webhooks**); Enterprise custom. | HTTP API columns and webhook ingestion gated to **Growth (`$495/mo`)** and Enterprise. | **Dual meter:** **Actions** (1 per row/step, resets monthly, no rollover) + **Data Credits** (marketplace lookups, rolls over up to 2x monthly limit). | Native **BYOK** skips Data Credit markup for external providers/LLMs, **but still burns 1 Action** per execution step. High entry price (`$495/mo` for HTTP/webhooks) makes Clay overkill for typical VN SMEs. |
| **HubSpot Breeze Intelligence** (formerly Clearbit) | Requires paid HubSpot CRM (`Starter` `~$20/seat/mo`; `Pro` `$800+/mo`). Unified HubSpot Credits included: Starter `500/mo`, Pro `3,000/mo`, Enterprise `5,000/mo`; add-on packs `$10 / 1,000 credits` (`$0.01/credit`). | Native inside HubSpot CRM; standalone Clearbit self-serve API largely consolidated into HubSpot Breeze Intelligence. | Standard CRM firmographic/contact enrichment included on paid tiers; Buyer Intent / Data Agent actions cost ~10 credits/action. **No credit rollover.** | Not usable as a standalone BYOK API for non-HubSpot CRMs like Ludy. |
| **Lusha** | Free `~40 credits/mo`; Starter `~$37.45/mo` annual (`~$49.90` mo); Pro `~$52.45-$69.90/mo` (2 seats, unlocks **API access** & webhooks); Premium `~$299.95-$399.90+/mo`; Scale custom. | REST API + MCP support on Pro+ tiers; returns `402 Insufficient Credits` separately from `429`. | Email = **1 credit**, phone = **5 credits**, company = **1 credit** (0 on miss/repeat view). Pro+ monthly credits roll over up to 2x. | Non-refundable auto-renewing subscriptions; standard internal-use license. |
| **ZoomInfo** | Annual contracts only; **no public self-serve pricing** (Pro `~$15,000-$18,000/yr` for 1-3 seats; Adv `$22k-$28k/yr`; Elite `$35k-$45k+/yr`). | API gated to custom enterprise contracts. | Strict annual export credit caps. | Enterprise-only; completely outside VN OPC/SME budget. |
| **Cognism** | Mid-to-enterprise annual contracts (`~$10,000-$20,000+/yr` market estimates; exact public rate card **Not found**). | API on higher custom tiers. | Flat/predictable tiers for verified mobile dials rather than micro-credits. | GDPR/EMEA-focused enterprise tool; outside VN OPC/SME fit. |

### 2.2 Ludy Engage's 100% PDPL-Safe Core: First-Party Signature & Profile Extraction

Instead of buying or scraping external lists of strangers, Ludy Engage extracts structured contact details **only from inbound interactions initiated by the customer or prospect with the organization**:

1. **Lawful basis under Law `91/2025/QH15` & Decree `356/2025/NĐ-CP`:**
   - When a lead or customer emails the org (`apps/kernel/src/inbound.ts`), books an appointment / sends a calendar invite (`modules/crm/src/bookings.ts`), or messages the org's connected inbox (`ludy_kernel.conversation`), they voluntarily transmit their signature and contact details directly to the org to initiate or perform a commercial relationship (Law `91/2025/QH15` Art. 19 contract-execution / pre-contractual communication context and Art. 16 disclosure rules; exact boundary to be confirmed by `#62` lawyer).
   - **Zero cold scraping, zero tracking pixels, zero third-party data transfer when AI is off.**
2. **Data sources inside Ludy (strictly org-scoped under RLS):**
   - **Inbound email (`kernel.conversation.email_ingest`):** email signature block (`name`, `jobTitle`, `companyName`, `phone`, `website`, public social links), `Reply-To` / `From` display name, corporate domain (excluding free-mail domains as in `PM2`).
   - **Bookings / calendar invites:** attendee display name, email domain, phone/company typed on the booking form.
   - **Inbound chat threads:** channel profile display name/handle already delivered on the org's connected thread.
3. **Two-stage extraction architecture (AI-off parity + ADR-0018 untrusted data):**
   - **Stage 1 (Deterministic, AI off):** Extracts standardized `email`, `phone` (`PHONE_PATTERN` in `packages/kernel/src/parties.ts`), corporate domain/website URL, and diffs against the linked `ludy_kernel.party` (only proposing empty fields or clear updates). Zero LLM cost, works 100% with AI off.
   - **Stage 2 (Optional metered `Dy` extraction in `packages/agent/src/`):** When AI is on and the user clicks "Trích xuất thông tin từ chữ ký" (or org-configured inbound proposal generation within `AiMeter` budget), only a short tail window (e.g., last 1,500 characters of the inbound message, stripped of HTML) is sent under ADR-0018 fencing (`tools: []`) to parse `jobTitle`, `companyName`, `phone`, `website`, and `socialLinks`.
   - **Deterministic anti-hallucination gate:** Just like `PM2` (`#4992`), code rejects the entire proposal if any extracted phone number, domain, URL, or capitalised name does not appear in the inbound message text.
4. **Human one-click approval (One Write Path):**
   - Extracted values **never auto-write** to `ludy_kernel.party`.
   - They appear as a **tainted proposal** (either an inline "Cập nhật hồ sơ từ chữ ký" diff card on the Inbox/Contact screen or an `ENGAGE_PROPOSALS` entry wrapping `kernel.party.update` / `kernel.party.create`, preserving optimistic `version` checks and never overwriting non-empty fields without explicit user confirmation).
   - **Schema & PDPL impact:** Currently `ludy_kernel.party` (`packages/kernel-contract/src/contacts.ts`, `packages/kernel/src/parties.ts`) stores `name`, `tax_code`, `address`, `email`, `phone`, `company_id`, and `duplicate_of`. Adding `job_title`, `website`, or `social_links` in a future build requires a forward migration plus entries in `PERSONAL_DATA_COLUMNS` (`packages/kernel/src/personal-data.ts`) and [`docs/legal/pdpl/processing-record.md`](../legal/pdpl/processing-record.md) so `kernel.personal_data.find` and `kernel.personal_data.erase` cover them automatically.

### 2.3 Optional BYOK Connector (Apollo / Snov.io / Clay) for Export-Oriented VN B2B SMEs

For the subset of Vietnamese SMEs selling B2B internationally (software agencies, SaaS, export manufacturers) that already hold paid Apollo (`$49+/seat/mo`), Snov.io (`$39+/mo`), or Clay (`$495/mo` Growth) accounts:

1. **Connector design (mirrors `bank-feed-casso` and `TaxLookupProvider`):**
   - `PeopleEnrichmentProvider` port in `packages/kernel` / `modules/crm`, defaulting strictly to `off`.
   - Supported BYOK adapters: `apollo` (`POST https://api.apollo.io/api/v1/people/match`, `GET .../organizations/enrich`), `snov` (`POST https://api.snov.io/v1/oauth/access_token`, `POST /v1/get-profile-by-email`), and `clay_webhook` (outbound HTTPS webhook to customer-supplied Clay table endpoint, guarded against private IPs).
   - Customer's API key/secret is sealed per org via AES-256-GCM (`packages/kernel-runtime/src/vault.ts`), opened only by the backend worker/action handler, never logged or returned to the browser.
   - Egress runs strictly through `guardedRequest` (HTTPS only, `0` redirects, explicit host allowlist for `api.apollo.io` / `api.snov.io`, strict 5 s / 64 KB bounds).
   - Triggered **only manually per contact or small selected batch** (e.g., max 10-25 contacts per action, never bulk enrichment of 1,000+ row tables), returning non-overwriting field proposals (`jobTitle`, `company`, `website`, `email`, `phone`) for human approval. Never auto-enrolls contacts in automated email sequences.
2. **Billing, Legal Controller, and Cross-Border Boundaries:**
   - **Zero credit resale / zero markup:** The customer pays Apollo/Snov.io/Clay directly under their own subscription (`402` / `429` errors map to clear Vietnamese messages instructing them to check their vendor quota). Ludy never shares keys across orgs and never acts as a reseller, avoiding Apollo/Snov.io ToS violations.
   - **Data Controller & Cross-Border PDPL Duty:** The org is the **data controller** instructing Ludy (the processor) to transmit an identifier (e.g., work email, name + domain) to a US/foreign vendor (Apollo, Snov.io, Clay). Under **Law `91/2025/QH15`** and **Decree `356/2025/NĐ-CP`**, transferring personal data outside Vietnam triggers **cross-border transfer impact assessment (DPIA)** obligations (with statutory penalties up to **5% of preceding-year VN revenue** for cross-border transfer violations).
   - Therefore, enabling BYOK in Org Settings must require an owner/admin opt-in gate with explicit Vietnamese legal notice explaining: (a) data leaves Ludy to the chosen third-party server outside Vietnam; (b) the org is responsible for its own vendor subscription, lawful basis, and cross-border DPIA filing if applicable; and (c) Ludy does not store raw vendor responses beyond user-accepted `party` fields.

### 2.4 Why Ludy Rejects Operating a Resold Vietnamese Personal-Data Marketplace

1. **Severe legal & compliance exposure (`91/2025/QH15` & `356/2025/NĐ-CP`):** Operating a personal-data marketplace or selling scraped Vietnamese contact/household profiles strips away micro-enterprise exemptions, classifies the operator as a commercial personal-data processing business requiring full DPIA filings and explicit consent provenance per data subject (Art. 16, Art. 19), and exposes the business to administrative fines reported up to 3 billion VND (and up to 5% of VN revenue for cross-border violations).
2. **Vendor ToS violations:** Snov.io, Apollo.io, Lusha, and `dangkykinhdoanh.gov.vn` explicitly bar reselling retrieved data or white-labeling their feeds as a competing broker.
3. **Poor SME fit ([scope.md](../product/scope.md)):** Vietnamese OPCs and SMEs do not need a credit-metered cold-scraping marketplace; they need accurate B2B tax/e-invoice verification and automatic capture of leads who already write to them.

---

## Recommendations & Phased Next Steps for Owner

### Recommended Product Sequence

1. **Phase 1 (Recommend starting next, OSS core, zero external blockers): Ludy Engage First-Party Inbound Profile Extraction.**
   - Extract contact proposals (title, company, phone, website, social links) strictly from customer-initiated inbound emails, booking forms/calendar invites, and connected chat threads, using a deterministic baseline (AI-off parity) plus optional metered `Dy` extraction fenced per ADR-0018 into human-approved proposals.
   - Zero vendor agreements required, 100% compliant with Law `91/2025/QH15` when reviewed by `#62`, and immediately saves daily CRM data entry for every Vietnamese SME.
2. **Phase 2 (Strongest Ludy Cloud commercial add-on, gated on vendor contract + `#62` lawyer): Ludy Cloud VN Company Data & Pre-Invoice/Pre-Quote Protection.**
   - Extend `TC1`-`TC3` (`#4988`-`#4990`) with **pre-quote / pre-invoice tax status & address drift checks** (preventing Decree `70/2025/NĐ-CP` / `123/2020/NĐ-CP` VAT invoice errors) and **`PM2`-style corporate website product/industry summaries**.
   - Keep `TaxLookupProvider` (`off` default + BYOK) in AGPL open core; deploy Ludy Cloud's managed licensed provider and shared corporate-only cache in the private Cloud layer once vendor licensing and unit economics are settled.
3. **Phase 3 (Optional P2/P3 later if export B2B customers ask): Optional BYOK Connector (`Snov.io` / `Apollo.io` / `Clay`).**
   - Strictly `off` by default, sealed per-org key, manual/small-batch trigger into proposals, and explicit owner opt-in for cross-border PDPL responsibilities.
4. **Do Not Build:** Any scraped/resold VN personal-data marketplace (`#4995` Icebox remains closed).

### Open Human Blockers (Owner / Lawyer / Commercial Actions)

| # | Action | Owner / Actor | Why It Blocks |
|---|---|---|---|
| **1** | **PDPL legal review (`#62`)** | Lawyer (`#62`) + Owner | Confirm under Law `91/2025/QH15` & Decree `356/2025/NĐ-CP`: (a) whether excluding/retaining legal-representative names in corporate registry results avoids personal-data obligations; (b) sign-off on ephemeral non-cached display for `Hộ kinh doanh`; (c) lawful basis (Art. 16 / Art. 19) for first-party inbound signature extraction and retention limits; (d) wording of the BYOK cross-border transfer notice. |
| **2** | **Casso Open Platform written commercial terms (`#4988`)** | Owner (or coordinator for owner) | Obtain written confirmation from Casso covering: commercial SaaS multi-tenant redistribution rights for IDKit (`idkit:business:read`), pricing/SLAs beyond the 5,000-call starter quota, upstream data provenance, and whether `idkit:household:read` can be left disabled. Until received, [docs/self-host/README.md](../self-host/README.md) keeps recommending `TAX_LOOKUP_PROVIDER=off`. |
| **3** | **Alternative VN KYB commercial quotes (parallel fallback)** | Owner | Request commercial SaaS API terms and per-call/annual pricing from FiinGroup / Kalapa / VNPT (or formal licensing from `dichvuthongtin.dkkd.gov.vn`) if Casso cannot grant multi-tenant Cloud redistribution rights or SLA guarantees. |
| **4** | **Decide Phase 1 vs Phase 2 priority** | Owner (JOY) | Approve whether Engage PO opens implementation issues for **Phase 1 (First-Party Inbound Extraction)** immediately while blockers 1-3 proceed in parallel for **Phase 2 (Ludy Cloud Company Data)**. |

---

## Sources Read & Verification Log (2026-12-04)

### Repository Files Read Directly
- [`docs/plan/crm.md`](../plan/crm.md) (section 10, lines 249-339)
- [`docs/plan/ludy-cloud-dos-claw.md`](../plan/ludy-cloud-dos-claw.md)
- [`docs/product/scope.md`](../product/scope.md)
- [`docs/research/bank-feed-casso-2026-11.md`](bank-feed-casso-2026-11.md)
- [`docs/legal/pdpl/processing-record.md`](../legal/pdpl/processing-record.md)
- [`docs/adr/0027-oss-core-and-crove-cloud.md`](../adr/0027-oss-core-and-crove-cloud.md)
- [`packages/kernel/src/tax-lookup.ts`](../../packages/kernel/src/tax-lookup.ts), [`apps/kernel/src/tax-lookup-casso.ts`](../../apps/kernel/src/tax-lookup-casso.ts), [`packages/kernel-contract/src/tax-lookup.ts`](../../packages/kernel-contract/src/tax-lookup.ts)
- [`packages/kernel/src/parties.ts`](../../packages/kernel/src/parties.ts), [`packages/kernel-contract/src/contacts.ts`](../../packages/kernel-contract/src/contacts.ts), [`modules/crm/src/engage-proposals.ts`](../../modules/crm/src/engage-proposals.ts), [`packages/kernel-contract/src/engage-proposals.ts`](../../packages/kernel-contract/src/engage-proposals.ts)

### External Public Sources Verified via Web Search (2026-12-04)
- **Vietnam Business Data & Tax Rules:** Casso Open Platform (`open.casso.vn`, `cas.so`, `vietqr.io/tra-cuu-mst` IDKit scopes/quotas/VietQR legacy `api.vietqr.io/v2/generate` & legacy sunset after `2026-12-31`); National Business Registration Portal (`dangkykinhdoanh.gov.vn`, `dichvuthongtin.dkkd.gov.vn` fee schedule and terms); Decree `168/2025/NĐ-CP` (effective `2025-07-01`); Decree `123/2020/NĐ-CP` & Decree `70/2025/NĐ-CP` (e-invoice rules for `ngừng hoạt động` / `bỏ địa chỉ kinh doanh`); FiinGroup (`fiingroup.vn`), Kalapa, FPT, VNPT, TConnect.
- **Vietnam Personal Data Law:** Law `91/2025/QH15` (Art. 2(1) personal data definition, Art. 16 public disclosure, Art. 19 processing without consent; effective `2026-01-01`) and Decree `356/2025/NĐ-CP` (effective `2026-01-01`, SME/household exemption carve-outs and cross-border transfer DPIA/penalties).
- **International Enrichment Platforms:** Snov.io (`snov.io` pricing, OAuth2 `/v1/oauth/access_token`, `/v1/get-profile-by-email`, `v2` async endpoints, rollover & ToS); Apollo.io (`apollo.io` / `docs.apollo.io` pricing, `/api/v1/people/match`, `/people/bulk_match`, `/organizations/enrich`, credit rules, ToS); Clay (`clay.com` Actions vs Data Credits, Growth plan HTTP API gating, BYOK rules); HubSpot Breeze Intelligence (`hubspot.com` HubSpot Credits & Clearbit consolidation); Lusha (`lusha.com` pricing, credit breakdown, `402` handling, rollover); ZoomInfo & Cognism public pricing/contract summaries.
- **Not Found (Requires Direct Commercial Inquiry):** Exact Casso IDKit per-call SaaS overage pricing and multi-tenant redistribution contract text; FiinGroup / Kalapa / VNPT / FPT public KYB API rate cards; Cognism exact public rate card.
