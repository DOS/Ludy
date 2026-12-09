# Ludy Cloud Ads: Management Fee and Transparent Managed-Spend Attribution

> Design specification for the Ludy Cloud Ads management fee model, 2026-12-09, issue [#7747](https://github.com/DOS/Ludy/issues/7747). Owner decision (JOY, 2026-12-09): approved the transparent tiered Ludy Cloud Ads management fee while keeping the AGPL-3.0 open-source core 0 VND forever with zero DOS billing dependencies. Related documents: [Ads module plan](ads.md), [Running ads from Ludy](ads-write.md), [ADR-0027 (OSS core vs Cloud)](../adr/0027-oss-core-and-crove-cloud.md), [ADR-0040 (Ads read-only sources)](../adr/0040-ads-read-only-sources.md), and [ADR-0043 (Ads write)](../adr/0043-ads-write-running-ads.md). Vietnamese owner summary: [ads-management-fee.vi.md](ads-management-fee.vi.md).

## 1. Context, Product Fit, and Scope

One-person companies (OPCs) and small and medium enterprises (SMEs) in Vietnam run Meta and Google ads every month. Traditional agencies charge opaque markups or fixed monthly retainers that price out small advertisers, while flat per-seat SaaS fees punish small businesses testing their first campaigns.

- **OPC/SME fit:** A small business can launch and run ads with Ludy AI at **0 VND management fee** up to 5,000,000 VND/month of Ludy-managed ad spend, then pay a predictable **3%** rate capped at **5,000,000 VND/month** per org as spend scales.
- **Smallest slice:** This specification is the single source of truth for three downstream slices:
  1. Transparent Engage Pricing section on `ludy.vn` (`#7748`).
  2. Read-only managed-spend attribution API in open-source `DOS/Ludy` (`#7749`).
  3. Billing collector, monthly invoicing, and AI fair-use quota enforcement in `DOS/DOS.Me` (`DOS/DOS.Me#2363`).
- **AI coworker role:** Bundled Ads AI usage (campaign brief drafting, ad copy suggestions, spend flag notes, and weekly performance notes) is included inside the management fee with a deterministic anti-abuse fair-use cap routed through the AI budget meter (`packages/agent` + `apps/kernel/src/ai-meter.ts`). All core Ads workflows still work with AI turned off, and a human still approves every financial action.

## 2. Approved Pricing Model and Deterministic Arithmetic

### 2.1 Tiers (Owner Decision 2026-12-09)

| Deployment | Monthly Ludy-Managed Spend (Settled) | Management Fee | Notes |
| --- | --- | --- | --- |
| **Self-host (AGPL-3.0)** | Any amount | **0 VND forever** | Zero ads management fee, zero DOS billing or cloud dependencies (`docker compose up` works out of the box) |
| **Ludy Cloud (Free tier)** | 0 to 5,000,000 VND | **0 VND** | Includes baseline Ads AI fair-use allowance |
| **Ludy Cloud (Growth tier)** | Above 5,000,000 VND up to 171,666,667 VND | **3%** of spend above 5,000,000 VND | Includes scaling Ads AI fair-use allowance |
| **Ludy Cloud (Monthly cap)** | Above 171,666,667 VND | **5,000,000 VND hard cap** | Hard monthly ceiling per org regardless of how much higher spend grows |

- **Scope of billable spend:** ONLY campaigns created or activated through Ludy count toward `managedSpendVnd`. External campaigns created directly in Meta Ads Manager, Google Ads, or TikTok Ads Manager are excluded (0% fee).
- **Collection cadence:** Billed monthly in arrears on Ludy Cloud / `DOS.Me` after platform settlement.

### 2.2 Exact Deterministic Formula

All monetary math uses `NUMERIC` in PostgreSQL and `decimal.js` (`@ludy/l10n-vn` money helpers) in TypeScript. JavaScript `number` floating-point arithmetic is strictly forbidden for spend, FX rates, or fees.

```text
FREE_THRESHOLD_VND = Decimal('5000000')
FEE_RATE           = Decimal('0.03')
MONTHLY_CAP_VND    = Decimal('5000000')

billableSpendVnd   = Decimal.max(Decimal('0'), managedSpendVnd.minus(FREE_THRESHOLD_VND))
rawFeeVnd          = billableSpendVnd.times(FEE_RATE).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
feeVnd             = Decimal.min(MONTHLY_CAP_VND, rawFeeVnd)
```

Equivalent closed-form expression in integer VND:

```text
feeVnd = min(5_000_000, max(0, roundHalfUp((managedSpendVnd - 5_000_000) * 0.03)))
```

- `managedSpendVnd` is a non-negative decimal string representing total settled Ludy-managed spend for the org in calendar month `YYYY-MM` (normalized to VND if non-VND accounts exist; see Section 4.2).
- `feeVnd` is always an integer VND decimal string (`0` decimal places), bounded in `[0, 5000000]`.
- Exact cap crossover point: `5,000,000 + (5,000,000 / 0.03) = 171,666,666.67 VND`. At `171,666,667 VND`, `rawFeeVnd = 5,000,000 VND` and every VND above that adds `0 VND` to the fee.

### 2.3 Worked Examples

| Settled Ludy-Managed Spend (VND/month) | Billable Spend Above 5M (VND) | Effective Rate | Management Fee (VND/month) |
| --- | --- | --- | --- |
| 0 | 0 | 0.00% | 0 |
| 3,500,000 | 0 | 0.00% | 0 |
| 5,000,000 | 0 | 0.00% | 0 |
| 10,000,000 | 5,000,000 | 1.50% | 150,000 |
| 50,000,000 | 45,000,000 | 2.70% | 1,350,000 |
| 100,000,000 | 95,000,000 | 2.85% | 2,850,000 |
| 171,666,667 | 166,666,667 | 2.91% | 5,000,000 (cap) |
| 500,000,000 | 495,000,000 | 1.00% | 5,000,000 (cap) |

## 3. AGPL-3.0 vs Ludy Cloud Boundary (ADR-0027)

Per [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), `DOS/Ludy` is the open-source core and must run cleanly with `docker compose up` and zero DOS services. Billing belongs exclusively in the private Ludy Cloud / `DOS.Me` layer.

| Responsibility | Open-Source `DOS/Ludy` (AGPL-3.0) | Ludy Cloud / `DOS.Me` (`DOS/DOS.Me#2363`) |
| --- | --- | --- |
| Ad launch tracking (`ludy_ads.ad_launch`, `ludy_ads.ad_object`) | Owned | Read via API only |
| Daily platform spend sync (`ludy_ads.ad_spend_day`) | Owned | Read via API only |
| Read-only managed-spend breakdown API (`#7749`) | Owned | Consumer |
| Transparent UI spend breakdown (Ludy-managed vs external) | Owned | N/A |
| Fee rates (5M free tier, 3% rate, 5M cap) | Never stored or hardcoded | Owned |
| FX normalization for billing, invoice generation, VAT e-invoicing | Never present | Owned |
| Wallet/card charging, payment retries, credit memos | Never present | Owned |
| Ads AI fair-use quota calculation and dynamic org quota updates | Reads deployment AI meter limits only | Owned |
| Paywalls or license checks | Strictly forbidden | Commercial billing relationship only |

**Invariant:** Deleting or disabling all DOS Cloud services must never break `DOS/Ludy` migrations, commands, UI screens, or tests.

## 4. Attribution, Multi-Currency, and Settlement Rules

### 4.1 Managed-Spend Attribution Join Rule

Billable spend is attributed strictly by joining settled campaign-level daily spend against campaigns created or activated by Ludy.

- **Conceptual join key:** `(org_id, ad_account_id, external_campaign_id)` between settled `ludy_ads.ad_spend_day` and the launch ledger (`ludy_ads.ad_launch_ledger`).
- **Exact physical schema mapping (`modules/ads/src/manifest.ts`):**
  - `ludy_ads.ad_launch` is the launch ledger recording every approved Ludy campaign launch (`id`, `org_id`, `ad_account_id`, `legal_entity_id`, `proposal_id`, `state`).
  - `ludy_ads.ad_object` records the platform object IDs created by each launch (`launch_id`, `org_id`, `ad_account_id`, `level`, `external_id`). Filtering to `level = 'campaign'` provides the exact `external_campaign_id` (`ad_object.external_id`).
  - `ludy_ads.ad_spend_day` stores daily synced spend (`org_id`, `ad_account_id`, `level`, `external_object_id`, `day`, `currency`, `spend`, `settled_at`). Filtering to `level = 'campaign'` gives campaign-level spend where `external_object_id` is `external_campaign_id`.

Logical SQL definition for managed spend in calendar month `[monthStart, monthEnd]` (inclusive, in each ad account's local `day` column):

```sql
WITH managed_campaigns AS (
  SELECT DISTINCT
    o.org_id,
    o.ad_account_id,
    o.external_id AS external_campaign_id,
    MIN(o.launch_id::text)::uuid AS launch_id
  FROM ludy_ads.ad_object AS o
  INNER JOIN ludy_ads.ad_launch AS l
    ON l.org_id = o.org_id
   AND l.id = o.launch_id
  WHERE o.org_id = $1
    AND o.level = 'campaign'
    AND o.external_id IS NOT NULL
  GROUP BY o.org_id, o.ad_account_id, o.external_id
)
SELECT
  d.ad_account_id,
  d.external_object_id AS external_campaign_id,
  mc.launch_id,
  d.currency,
  SUM(d.spend) FILTER (WHERE d.settled_at IS NOT NULL) AS settled_spend,
  SUM(d.spend) FILTER (WHERE d.settled_at IS NULL)     AS provisional_spend
FROM ludy_ads.ad_spend_day AS d
INNER JOIN managed_campaigns AS mc
  ON mc.org_id = d.org_id
 AND mc.ad_account_id = d.ad_account_id
 AND mc.external_campaign_id = d.external_object_id
WHERE d.org_id = $1
  AND d.level = 'campaign'
  AND d.day >= $2::date
  AND d.day <= $3::date
GROUP BY d.ad_account_id, d.external_object_id, mc.launch_id, d.currency;
```

**Strict exclusion and deduplication rules:**
1. **External campaigns excluded:** Any campaign in `ludy_ads.ad_spend_day` without a matching `(org_id, ad_account_id, external_campaign_id)` in `managed_campaigns` is classified as `external` and never included in `managedSpend`.
2. **No double-counting across levels:** Only `ad_spend_day.level = 'campaign'` rows are summed. `level = 'account'` rows are ignored by attribution so account totals are never added on top of campaign rows.
3. **No double-counting across retries or edits:** `managed_campaigns` deduplicates on `(org_id, ad_account_id, external_campaign_id)` so launch retries (`W2-4b`) or budget/schedule changes (`ad_manage_change`, `W4`) never multiply spend rows.
4. **Pause/disconnect preservation:** Deleting history (`ads.account.delete_history`) or disconnecting an ad account never retroactively erases already-invoiced snapshots held in `DOS.Me`; however, open-source Ludy reports only the rows currently stored in `ludy_ads`.
5. **Legal-entity scope:** The org-level billing summary aggregates across all legal entities of `org_id` when called by an org owner, org admin, or Cloud billing collector; member-scoped UI reads still enforce `le_scope` RLS policies.

### 4.2 Multi-Currency Normalization Policy

Per [ads.md](ads.md) section 6, open-source Ludy stores every ad account's spend in its native ISO 4217 currency (`ad_spend_day.currency`) and never performs currency conversion inside `ludy_ads`.

- **VND ad accounts:** Summed directly as exact integer VND (`decimal.js`, zero FX conversion).
- **Non-VND ad accounts (such as USD or SGD):**
  - Open-source Ludy's read-only API returns per-currency totals (`currencies[]`) with no conversion applied.
  - Ludy Cloud / `DOS.Me` converts each non-VND currency's settled monthly managed spend to VND using a single deterministic reference rate: the **Vietcombank closing sell rate (or State Bank of Vietnam central reference rate, pinned once in the Cloud Terms of Service)** on the **last business day of the billing month `YYYY-MM`**.
  - Conversion math uses `decimal.js`: `convertedVnd = nativeSpend.times(fxRate).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)`.
  - The exact FX source, rate date, and decimal rate string are persisted verbatim on the `DOS.Me` invoice snapshot so any customer or accountant can reproduce the VND total to the exact dong.
  - Never add or compare amounts of different currencies before conversion.

### 4.3 28-Day Settlement Window and Post-Invoice Reconciliation

Ad platforms revise recent spend due to invalid-traffic filtering, delayed attribution, and billing adjustments ([ads.md](ads.md) section 5.2 and 5.4):

- **Meta:** Insights can change for up to **28 days** after a spend day. `ludy_ads.ad_spend_day.settled_at` is set only once a day is older than 28 days in the ad account's time zone.
- **Google Ads:** Cost can adjust for invalid clicks/traffic across days through end-of-month invoicing. The same `settled_at` marker gates final billing eligibility.
- **Monthly in-arrears billing timing:**
  - For billing month `M` (e.g., `2027-01`), the settlement cutoff date is `lastDayOf(M) + 28 days` (e.g., `2027-02-28`).
  - `DOS.Me` generates the final bill for month `M` after `settlementCutoffDate` passes and `settlementStatus = 'settled'`.
  - During the interim period before `settlementCutoffDate`, the UI and API show `managedSpendProvisional` alongside `managedSpendSettled` so the owner sees their estimated fee in real time with a clear "Provisional, awaiting 28-day platform settlement" label.
- **Late platform adjustments and credit memos (true-up):**
  - If Meta or Google issues a post-settlement invalid-traffic credit or invoice restatement after month `M` has been invoiced, `DOS.Me` recomputes the month's fee deterministically:
    ```text
    deltaFeeVnd = feeVnd(revisedManagedSpendVnd) - feeVnd(invoicedManagedSpendVnd)
    ```
  - If `deltaFeeVnd < 0` (platform credited spend back): `DOS.Me` issues an automatic **credit memo** applied to the next billing cycle (or org balance).
  - If `deltaFeeVnd > 0` (late upward adjustment): `DOS.Me` adds a labeled **prior-month true-up** line item to the next invoice, strictly respecting the `5,000,000 VND` hard monthly cap for month `M` so the restated total for month `M` never exceeds `5,000,000 VND`.
  - True-ups below a de minimis threshold (for example, `1,000 VND`) may be waived in the customer's favor (for positive deltas) while credits are always honored.

## 5. Anti-Abuse Bundled Ads AI Fair-Use Cap

Ludy Cloud bundles Ads AI coworker usage into the Ads management fee so SMEs do not buy separate AI packs just to draft campaigns or read performance notes. To prevent abuse (such as creating free orgs with 0 VND ad spend to run unlimited LLM calls), Ads AI usage is bounded by a deterministic monthly fair-use cap enforced via the existing AI budget meter (`packages/agent` + `apps/kernel/src/ai-meter.ts`).

### 5.1 Fair-Use Cap Formula (Ludy Cloud)

All Ads AI features (`ads.campaign_draft`, `ads.weekly_note`, `ads.spend_flag_note`, and any future `ads.*` AI feature) draw from the org's monthly Ads AI allowance:

```text
BASELINE_AI_CAP_VND   = Decimal('100000')   // Monthly free-tier AI compute allowance at 0 VND spend
SCALING_RATE          = Decimal('0.005')    // +0.5% of settled managed spend added to AI allowance
MAX_AI_CAP_VND        = Decimal('1000000')  // Monthly upper ceiling on bundled Ads AI compute

monthlyAdsAiCapVnd = Decimal.min(
  MAX_AI_CAP_VND,
  BASELINE_AI_CAP_VND.plus(
    settledManagedSpendVnd.times(SCALING_RATE).toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
  )
)
```

| Trailing 30-Day / Prior-Month Settled Managed Spend (VND) | Bundled Ads AI Fair-Use Cap (VND-equivalent compute/month) | Intended SME Usage |
| --- | --- | --- |
| 0 to 5,000,000 | 100,000 to 125,000 | Enough for onboarding, drafting initial campaigns, and weekly notes without abuse |
| 20,000,000 | 200,000 | Active SME launching and iterating multiple campaigns per week |
| 100,000,000 | 600,000 | High-volume SME running frequent creative variations and notes |
| 180,000,000+ | 1,000,000 (ceiling) | Capped so bundled AI cost stays bounded inside the 5,000,000 VND management fee cap |

- **Rate-limit and abuse controls:** In addition to the monthly compute cap, the AI budget meter retains per-member concurrency and burst rate limits (`DraftBudget`) to stop automated loops.
- **Zero-spend abuse protection:** A new org with 0 VND managed spend receives only `BASELINE_AI_CAP_VND` (100,000 VND/month). Scaling unlocks only after **settled** managed spend is recorded (not provisional or unapproved drafts).
- **Graceful degradation (AI-off parity):** When an org reaches `monthlyAdsAiCapVnd`, `ai-meter.ts` rejects further Ads AI model calls with `reason: 'budget'`. The Ads UI shows the current month's usage vs allowance and reset date. Manual campaign drafting, editing, approvals, launches, pausing, kill switch, and spend reporting continue working 100% deterministically with AI off.
- **Human approval unchanged:** AI output remains tainted data; Ads AI may only propose R1 drafts or read-only notes. Humans must approve every R3 spend action (`ads.campaign.launch`, `ads.budget.raise`, `ads.schedule.extend`, `ads.cap.set`) with step-up authentication (`aal2`) and spend caps per [ADR-0043](../adr/0043-ads-write-running-ads.md).
- **Boundary:** Open-source `DOS/Ludy` enforces whatever budget limits are configured in its local AI meter. `DOS.Me` computes `monthlyAdsAiCapVnd` and syncs the org's Cloud AI meter quota.

## 6. Read-Only API Contract (`#7749`) and Pricing Page (`#7748`)

### 6.1 Read-Only Managed-Spend Endpoint (`DOS/Ludy#7749`)

- **Route:** `GET /api/orgs/:orgId/ads/managed-spend?month=YYYY-MM`
- **Method and side effects:** Strictly read-only (`GET`, R0). Writes nothing, calls no external platform, and computes no management fee.
- **Authentication and authorization:**
  - Authenticated session with `org_id = :orgId` and role `owner`, `admin`, or `finance` (or scoped Cloud service token authorized for read-only org metrics on Ludy Cloud).
  - Enforces tenant RLS (`org_id`) and legal-entity scope (`le_scope`) for member sessions.
- **Query validation:**
  - `month`: required string matching `/^\d{4}-(0[1-9]|1[0-2])$/`. Reject invalid format or future months with HTTP `400`.
  - `includeCampaigns`: optional boolean (`true` by default; `false` returns currency summaries only for lightweight collector checks).
- **Response (`200 OK`, `application/json`):**

```json
{
  "orgId": "01940000-0000-7000-8000-000000000001",
  "month": "2027-01",
  "generatedAt": "2027-03-02T00:15:00Z",
  "settlementStatus": "settled",
  "settlementCutoffDate": "2027-02-28",
  "currencies": [
    {
      "currency": "VND",
      "managedSpendSettled": "25000000",
      "managedSpendProvisional": "0",
      "externalSpendSettled": "12000000",
      "externalSpendProvisional": "0",
      "managedCampaignCount": 4,
      "externalCampaignCount": 2
    }
  ],
  "campaigns": [
    {
      "adAccountId": "01940000-0000-7000-8000-000000000010",
      "provider": "meta_ads",
      "externalCampaignId": "120210000000000001",
      "campaignName": "Tet Promo [ludy:a1b2c3]",
      "launchId": "01940000-0000-7000-8000-000000000099",
      "currency": "VND",
      "settledSpend": "15000000",
      "provisionalSpend": "0",
      "firstDay": "2027-01-02",
      "lastDay": "2027-01-31",
      "settledThrough": "2027-01-31"
    }
  ]
}
```

- **Field guarantees:**
  - Every monetary amount (`managedSpendSettled`, `managedSpendProvisional`, `externalSpendSettled`, `externalSpendProvisional`, `settledSpend`, `provisionalSpend`) is a decimal string, never a JSON number.
  - `settlementStatus` is `'empty'` when there are no spend rows in `month`, `'settled'` when every managed campaign row in `month` has `settled_at IS NOT NULL` and `generatedAt >= settlementCutoffDate`, and `'provisional'` otherwise.
  - `campaigns` lists only Ludy-managed campaigns (bounded/paginated if an org exceeds 500 campaigns in a single month, with a `campaignsTruncated: boolean` flag so the collector knows to paginate).
  - No platform tokens, secrets, or end-user PII ever appear in the response.

### 6.2 Ludy Cloud / `DOS.Me` Collector Flow (`DOS/DOS.Me#2363`)

1. After `settlementCutoffDate` for month `M`, `DOS.Me` calls `GET /api/orgs/:orgId/ads/managed-spend?month=M`.
2. `DOS.Me` verifies `settlementStatus === 'settled'` (or retries daily up to 7 days if an account sync was temporarily paused, alerting the org owner if an ad account token expired before settlement).
3. `DOS.Me` normalizes any non-VND currencies per Section 4.2, computes `feeVnd` via Section 2.2, persists an immutable billing snapshot, and issues the monthly invoice (0 VND invoices are recorded as `0 VND` statements with no charge).
4. For 60 days after `settlementCutoffDate`, `DOS.Me` re-checks month `M` weekly for any late platform restatements and issues automatic credit memos or capped true-ups per Section 4.3.

### 6.3 Transparent Engage Pricing Page (`#7748`)

The public Engage Pricing section on `ludy.vn` must state plainly, in Vietnamese and English:
- **0 VND/month** for the first 5,000,000 VND/month of Ludy-managed ad spend.
- **3%** on Ludy-managed ad spend above 5,000,000 VND/month, **capped at 5,000,000 VND/month** per org.
- **External campaigns are never billed** (only campaigns created or activated through Ludy count).
- **Ad spend is paid directly to Meta/Google/TikTok**, not to DOS; Ludy Cloud charges only the management fee after 28-day platform settlement.
- **Self-host (AGPL-3.0) is 0 VND forever** with no management fee and no DOS billing dependency.
- **Bundled Ads AI** is included with a transparent monthly fair-use cap.

## 7. Pre-Billing Legal, Tax, and Platform Compliance Checklist

**Hard release gate:** Live management fee billing on Ludy Cloud (`DOS/DOS.Me#2363`) MUST NOT be enabled until every item below is reviewed and signed off in writing by the named owner or advisor.

| # | Area | Sign-Off Owner | Requirement to Verify Before Enabling Live Charges |
| --- | --- | --- | --- |
| 1 | **Vietnam VAT and e-invoicing** | Accountant (`#61`) | Confirm applicable VAT rate (8% reduced vs 10% standard software/service classification under current Vietnam tax decrees) and exact Vietnamese e-invoice line wording for DOS's Ads management service fee, strictly distinct from ad spend paid directly to Meta/Google/TikTok. |
| 2 | **Pass-through vs agency boundary** | Accountant (`#61`) and Lawyer | Confirm Terms of Service and invoice structure establish DOS as a SaaS platform charging a usage-based management fee, not a media reseller or ad agency handling pass-through ad funds or FCT withholding. |
| 3 | **Meta Platform Terms and Marketing API** | Lawyer and Owner (JOY) | Verify that a capped percentage-of-spend SaaS fee on Ludy-launched campaigns complies with Meta Platform Terms, Self-Serve Ad Terms, Marketing API Developer Policies (Platform Data usage restrictions), and Meta App Review (`ads_read` + `ads_management` Advanced Access). |
| 4 | **Google Ads API and CASA** | Lawyer and Owner (JOY) | Confirm that v1 Google Ads remains bring-your-own project (`ads.md` Q3, zero Cloud billing). Before enabling any Ludy Cloud management fee on Google Ads, verify Google Ads API Terms & Conditions, Required Minimum Functionality, fee disclosure rules, and annual CASA security assessment requirements. |
| 5 | **Ludy Cloud Ads Terms of Service** | Lawyer and Owner (JOY) | Publish customer-facing terms specifying the 5M VND free tier, 3% rate, 5M VND cap, FX reference rate source and date for non-VND accounts, 28-day settlement and credit memo policy, and Ads AI fair-use cap. |
| 6 | **PDPL and data deletion alignment** | Lawyer | Verify that retaining anonymized/aggregate billing snapshots in `DOS.Me` after an org disconnects an ad account or triggers Meta's data deletion callback (`ads.md` section 5.5) complies with Vietnam PDPL and accounting record retention law. |

## 8. Implementation Sequence

1. **`#7747` (this document):** Design specification (`docs/plan/ads-management-fee.md`) and Vietnamese owner summary (`docs/plan/ads-management-fee.vi.md`).
2. **`#7748`:** Transparent Engage Pricing section on `ludy.vn` (`apps/web`).
3. **`#7749`:** Read-only `GET /api/orgs/:orgId/ads/managed-spend?month=YYYY-MM` endpoint and transparent managed-vs-external spend breakdown UI in `DOS/Ludy`.
4. **`DOS/DOS.Me#2363`:** Ludy Cloud billing collector, deterministic VND fee calculation, FX normalization, monthly invoicing, credit memos, and dynamic Ads AI fair-use quota enforcement (gated on Section 7 sign-offs before live charging).
