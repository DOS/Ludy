<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy Cloud Retail Billing, Entitlements, and Quota Contract

- **Status:** Slice 0 architecture specification and wire contract (2026-12-25), tracking [DOS/Ludy#12738](https://github.com/DOS/Ludy/issues/12738).
- **Builds on:**
  - [ADR-0030](../adr/0030-composition-root.md) (composition root and `Billing` port)
  - [ADR-0031](../adr/0031-module-enablement.md) (per-deployment `LUDY_MODULES`)
  - [ADR-0053](../adr/0053-per-org-app-enablement.md) (per-org app enablement, `Runtime.effectiveModules`, 60s entitlement cache, fail-open policy)
  - [ADR-0029](../adr/0029-agents-positions-and-org-chart.md) (AI budget meter, risk tiers, kill switches)
  - [ludy-cloud-dos-claw.md](ludy-cloud-dos-claw.md) (auto-provisioned Vy and paid add-on coworkers `Ly`, `Dy`, `Uy`)
  - [Scope gate](../product/scope.md) and `DESIGN.md` 1.1 (OPC/SME AI-first gate; Vy is the single conversational Q&A and task-dispatch interface; `Ly`, `Dy`, `Uy` are hired operational coworkers)
- **Prior prerequisite issues already closed in `DOS/Ludy`:**
  - [#3393](https://github.com/DOS/Ludy/issues/3393) (**closed 2026-11-25**): public pages across Social, CRM, Meetings, Projects, Email, Notes, and Finance now enforce both `org_app_on` and `runtime.appEntitled(orgId, module)` via `apps/kernel/src/public-page-gate.ts`, while Sign (`apps/kernel/src/sign-direct-link.ts`, `apps/kernel/src/sign-api-v1.ts`) and HR (`apps/kernel/src/hr-interview-booking-http.ts`, `apps/kernel/src/hr-preboarding-http.ts`) public routes enforce `billing.entitlements(orgId)` directly.
  - [#7289](https://github.com/DOS/Ludy/issues/7289) (**closed**): org provisioning sweep supports add-on coworker roles and gateway `grant_id` recording.
  - [#12695](https://github.com/DOS/Ludy/issues/12695) (**closed**): `ludy_kernel.org_coworker_entitlement.external_grant_mode` supports `'company'` grants for gateway-provisioned coworkers while preserving `'member'` backwards compatibility.

---

## 1. Open-Core Invariant (Non-Negotiable)

Per `AGENTS.md`, `DOS/Ludy` is the open-source AGPL-3.0 Business OS and must run standalone with `docker compose up` and zero dependency on any DOS or hosted billing service:

1. **Unset by default:** Self-hosted deployments leave `BILLING_ENTITLEMENTS_URL` unset. `apps/kernel/src/kernel.ts` wires `selfHostBilling` (`entitlements: async () => ['full']`, `snapshot: async () => ({ kind: 'self_host' })`) and applies zero commercial quota caps (subject only to the deployment's own `LUDY_MODULES`, tenant `apps_off`, `ORG_LIMIT_*` abuse caps, and org-configured `ludy_kernel.budget_policy`).
2. **Zero payment SDKs or retail billing logic in open core:** Tingee retail checkout SDKs, Stripe SDKs, subscription ledgers, coupon/cohort tables, VAT e-invoice issuance for Ludy Cloud subscriptions, and payment webhooks never enter `DOS/Ludy`. (The Finance module's seller-owned Tingee bank feed and payment collection adapters serve a merchant's own customer invoices and are completely separate from Ludy Cloud's own SaaS retail billing.)
3. **Zero hardcoded DOS URLs or credentials:** `DOS/Ludy` exposes only a vendor-neutral, `.env`-configured signed HTTP client implementing the `Billing` port and quota/metering hooks.
4. **Already-closed public-page gate (`#3393`):** Because `#3393` is already closed, no additional public-page entitlement migration is required in Slice 1 unless a newly added public route is missing from `apps/kernel/test/invariant/app-gate-routes.test.ts`.

### Scope Gate Check ([docs/product/scope.md](../product/scope.md))

- **OPC & SME fit:** Enables one-person companies and Vietnamese/global SMEs to start free on Ludy Cloud, upgrade seamlessly as seat, eSign, email, storage, or AI needs grow, and hire operational AI coworkers (`Ly`, `Dy`, `Uy`) monthly without enterprise procurement.
- **Smallest slice:** Self-hosters configure nothing (`BILLING_ENTITLEMENTS_URL` unset -> full access). Cloud orgs start on `Free OPC` with default limits and `Vy` ready on day one.
- **AI part named:** Billing entitlements govern `AiMeter` monthly spending caps, 12-month Top-up AI credit packs, and commercial activation of `Ly` (`finance`), `Dy` (`sales`), and `Uy` (`marketing`) in `ludy_kernel.org_coworker_entitlement`. All model calls continue through `AiMeter`, every core screen works with AI off, and humans approve all money, messages, and spend.

---

## 2. Option A-Chuan Tier, Add-On, Top-Up, and Cohort Model

All retail prices, discounts, tax rules, and billing cycles live in the private Ludy Cloud billing service. `DOS/Ludy` never stores retail prices; it receives only the effective plan key, module entitlements, numeric ceilings, AI budget cap/top-up balance (in the deployment's verified `BILLING_AI_CURRENCY`), and coworker activation flags.

### 2.1 Base Plan Tiers

| Plan Key | Retail Tier Name | Seat Ceiling (Active + Pending) | Included Modules (`modules`) | Monthly eSign Envelopes (`soft` / `hard`) | Monthly Outbound Emails (`soft` / `hard`) | Storage Ceiling (`soft` / `hard`) | Monthly `AiMeter` Cap (VNĐ `ludy.vn` / USD `ludy.so`) | Default Coworkers Included |
|---|---|---|---|---|---|---|---|---|
| `free_opc` | Free OPC | `1` | Core OPC suite (or `['full']` per Cloud catalog; `kernel` always on) | `5` / `10` | `200` / `300` | `1 GB` / `2 GB` | `15000` VND (~15k) / `0.50` USD | `gm` (`Vy`) |
| `starter_sme` | Starter SME | `5` | Full SME suite (`['full']` or tier module list) | `25` / `40` | `2000` / `3000` | `10 GB` / `15 GB` | `80000` VND (~80k) / `3.00` USD | `gm` (`Vy`) |
| `growth_sme` | Growth SME | `20` | Full SME suite (`['full']`) | `100` / `150` | `10000` / `15000` | `50 GB` / `75 GB` | `200000` VND (~200k) / `8.00` USD | `gm` (`Vy`) |
| `scale_sme` | Scale SME | `50` | Full SME suite (`['full']`) | `300` / `500` | `30000` / `50000` | `200 GB` / `300 GB` | `450000` VND (~450k) / `18.00` USD | `gm` (`Vy`) |
| `self_host` | Self-Hosted (unset URL) | Unbounded (`null`) | `['full']` | Unbounded (`null`) | Unbounded (`null`) | Unbounded (`null`) | Deployment/org `budget_policy` only | Local/configured |

Notes on tier mapping:
- **Module identifiers** must be drawn exclusively from `MODULE_IDS` (`packages/kernel-contract/src/apps.ts`: `kernel`, `finance`, `social`, `ads`, `crm`, `notes`, `hr`, `meetings`, `projects`, `sign`, `email`, `analytics`, `messenger`) plus the wildcard `'full'`. Unknown keys in a remote payload are ignored during `entitledTo()` evaluation and logged as a schema warning.
- **Exact quota numbers are data-driven:** The private Ludy Cloud billing service is the source of truth for per-plan quota numbers (so plan adjustments do not require a `DOS/Ludy` release). The table above defines the Option A-Chuan baseline enforced by the Cloud catalog.
- **Monthly quota windows:** Monthly counters (eSign envelopes, outbound emails, and `AiMeter` spend) align with the deployment's canonical calendar month (`Asia/Ho_Chi_Minh`, matching `packages/kernel/src/ai-budget.ts`). Storage is measured as current active tenant blob bytes (`soft` triggers a warning; `hard` blocks new user uploads while preserving retention, export, and evidence holds).

### 2.2 Operational AI Coworker Add-Ons and 3-Coworker Combo

Per `AGENTS.md` and `DESIGN.md` 1.1, `Vy` (`gm`) is the single conversational assistant and task-dispatch interface included across tiers, while operational coworkers are hired monthly domain workers:

| Add-On SKU (Cloud) | `coworker_key` in `ludy_kernel.org_coworker_entitlement` | Domain Role | Provisioning Grant Mode |
|---|---|---|---|
| `addon_coworker_ly` | `finance` (`Ly`) | Accounting, e-invoice, bank reconciliation, tax prep | `external_grant_mode = 'company'` |
| `addon_coworker_dy` | `sales` (`Dy`) | CRM pipeline, quote follow-up, customer inbox | `external_grant_mode = 'company'` |
| `addon_coworker_uy` | `marketing` (`Uy`) | Social, email campaigns, ads, content ops | `external_grant_mode = 'company'` |
| `combo_coworkers_3` | `finance`, `sales`, `marketing` (`Ly` + `Dy` + `Uy`) | All three operational coworkers bundled | `external_grant_mode = 'company'` |

- Activating an add-on or combo emits `{ key, active: true, source }` in the signed entitlement snapshot. `DOS/Ludy` updates the billing entitlement flag on `ludy_kernel.org_coworker_entitlement` (keeping it distinct from the org owner/admin's own on/off toggle; see Section 4.5) and provisions the agent with `external_grant_mode = 'company'` via the existing worker provisioning sweep (`#7289`, `#12695`) when both billing entitlement and org choice allow it.
- Cancelling an add-on (at period end or after grace expiry) emits `active: false`. `DOS/Ludy` revokes the billing entitlement flag, sets `status = 'disabled'` and `removal_pending = true` when an `external_agent_id` is present, and lets the existing `#7289` sweep tear down the external agent cleanly without deleting the org's historical audit records or business data.

### 2.3 12-Month Top-Up Credit Packs

- Customers may purchase one-off Top-up AI credit packs (VNĐ on `ludy.vn`, USD on `ludy.so`), each valid for **12 months** from purchase date (FIFO consumption by earliest `expiresAt` managed in the private Cloud ledger).
- The signed entitlement snapshot exposes:
  - `aiBudget.monthlyCap`: the org's monthly included plan allowance for `billingPeriod` (decimal string).
  - `aiBudget.topUpBalance`: the org's remaining unsettled Top-up credit balance across unexpired lots (decimal string).
  - `aiBudget.topUpDeductedThisPeriod`: the cumulative Top-up overage already settled and deducted from `topUpBalance` by the Cloud ledger during the current `billingPeriod` (decimal string).
  - `aiBudget.topUpExpiresAt`: earliest expiring lot timestamp (ISO-8601 or `null`).
- **Consumption and non-double-counting formula in `AiMeter`:**
  1. Monthly included plan allowance (`monthlyCap`) is consumed first during the current `Asia/Ho_Chi_Minh` calendar month.
  2. Because `ludy_kernel.ai_budget_spent(...)` accumulates total spend for the entire month (including overage already settled against Top-up lots), the effective commercial ceiling for admission is:
     `effectiveCommercialCeiling = monthlyCap + topUpBalance + topUpDeductedThisPeriod`
     (computed strictly in Postgres `NUMERIC`). Example: with `monthlyCap = 80000`, initial `topUpBalance = 150000`, `topUpDeductedThisPeriod = 0`, ceiling = `230000`. After spending `155000` (`75000` overage) and Cloud settling `75000`, `topUpBalance` drops to `75000` and `topUpDeductedThisPeriod` rises to `75000`, so the ceiling remains `80000 + 75000 + 75000 = 230000` and remaining spendable credit is `230000 - 155000 = 75000`. In-flight unsettled overage is already included in `spent`, preventing double-spend before settlement completes.
  3. Any owner-configured `ludy_kernel.budget_policy` cap (where `updated_by <> DEPLOYMENT_DEFAULT_SETTER`) still applies as a safety ceiling, so a customer's own lower cap is never overridden upward by billing. When a commercial snapshot is active, `AI_DEFAULT_MONTHLY_BUDGET` auto-seeding is skipped and existing `DEPLOYMENT_DEFAULT_SETTER` org rows are ignored so a deployment default cannot block paid plan allowance or Top-up credits.
  4. Overage usage beyond `monthlyCap` is computed atomically under `lockAiBudgetOrg` during `record` and reported asynchronously and idempotently (keyed by deterministic `eventId`) to the private billing service so the Cloud ledger deducts the exact Top-up credit balance once.

### 2.4 Founding SME 50-Org Cohort

- **Eligibility and cap:** Strictly tracked in the private Ludy Cloud billing service with an atomic 50-org cohort counter (first 50 paid SME orgs).
- **Benefits:**
  - **50% first-year discount** (applied via Tingee VietQR invoice discount on `ludy.vn` or Stripe coupon on `ludy.so`).
  - **3-month free trial of 1 operational AI coworker** (`finance`, `sales`, or `marketing` chosen at onboarding).
- **Representation on the wire:** `DOS/Ludy` needs zero coupon logic. The signed snapshot marks the chosen coworker as `{ key: '<selected>', active: true, source: 'founding_trial', trialEndsAt: '<ISO-8601>' }` and optionally includes `foundingCohort: { member: true, trialEndsAt }` for UI badge display. When the 3-month trial expires without conversion, the billing service flips `active` to `false`.

---

## 3. Vendor-Neutral Signed HTTP Entitlement and Quota Contract

### 3.1 Environment Configuration (`apps/kernel/src/config.ts`)

| Variable | Required When Active | Default | Purpose |
|---|---|---|---|
| `BILLING_ENTITLEMENTS_URL` | Yes (opt-in) | Unset (self-host) | Exact pinned `https://` base URL of the billing entitlement endpoint (e.g., `https://billing.example.com/v1/entitlements`). No query string, no userinfo, no redirects. HTTP is rejected unless `NODE_ENV=test` with loopback. |
| `BILLING_ENTITLEMENTS_KEY_ID` | Yes when URL set | Unset | Active HMAC key identifier (`kid`) sent in outbound request auth header to support zero-downtime key rotation. |
| `BILLING_ENTITLEMENTS_SECRET` | Yes when URL set | Unset | Active HMAC-SHA256 shared secret (plus optional `BILLING_ENTITLEMENTS_PREVIOUS_KEY_ID` / `BILLING_ENTITLEMENTS_PREVIOUS_SECRET` for dual-key rotation) used to authenticate outbound requests, verify signed responses, and authenticate the internal cache-invalidation route. Asymmetric Ed25519/JWS verification is deferred to a future `v2` protocol revision. |
| `BILLING_AI_CURRENCY` | Yes when URL set | Unset | Canonical ISO-4217 currency (`VND` or `USD`) of the deployment's `AI_PRICE_INPUT_PER_MTOK` / `AI_PRICE_OUTPUT_PER_MTOK` pricing unit. Must match `payload.aiBudget.currency` on every signed response. |
| `BILLING_USAGE_REPORT_URL` | Optional | Unset | Optional pinned `https://` endpoint for idempotent async reporting of AI overage usage (Top-up deductions) from the worker. |

Security rules on configuration:
- Validated at boot in `apps/kernel/src/config.ts`: if `BILLING_ENTITLEMENTS_URL` is set without `BILLING_ENTITLEMENTS_KEY_ID`, `BILLING_ENTITLEMENTS_SECRET`, and `BILLING_AI_CURRENCY`, the server fails fast at startup.
- Never exposed in `/api/config`, browser bundles, or error messages.
- All outbound HTTP calls use a host-pinned fetch wrapper (`egressFetch` with `redirect: 'error'`) with a bounded response body limit (`64 KiB` max) and a `3,000 ms` abort timeout (`ENTITLEMENT_TIMEOUT_MS`).

### 3.2 Server-to-Server Request Authentication

Request:
```http
GET {BILLING_ENTITLEMENTS_URL}/{orgId} HTTP/1.1
Accept: application/json
If-None-Match: "etag-value-if-cached"
X-Ludy-Billing-Key-Id: <kid>
X-Ludy-Billing-Timestamp: <unix-epoch-seconds>
X-Ludy-Billing-Signature: v1=<hex(HMAC-SHA256(secret, "GET\n{pathname}\n{orgId}\n{timestamp}"))>
```

- The billing service rejects requests with clock skew greater than `+-300` seconds or invalid signature (`401`/`403`).
- `orgId` is validated as a canonical UUID before building the path so path traversal or injection is impossible.

### 3.3 Signed Response Verification and HTTP Status Handling

Every `200 OK` response from the billing service must carry response integrity headers:
```http
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
ETag: "v1-<opaque-hash>"
Cache-Control: private, max-age=60
X-Ludy-Billing-Key-Id: <kid>
X-Ludy-Billing-Timestamp: <unix-epoch-seconds>
X-Ludy-Billing-Signature: v1=<hex(HMAC-SHA256(secret, "{status}\n{orgId}\n{timestamp}\n{sha256(rawBody)}"))>
```

Verification rules in `DOS/Ludy` (before parsing or caching):
1. Verify `X-Ludy-Billing-Timestamp` is within `+-300` seconds of local clock.
2. Verify `X-Ludy-Billing-Signature` using constant-time comparison (`crypto.timingSafeEqual`) against the key matching `X-Ludy-Billing-Key-Id` (checking active and optional previous key ring).
3. Parse JSON with Zod and assert:
   - `payload.schemaVersion === 1`
   - `payload.orgId === requestedOrgId` (case-normalized UUID equality)
   - `payload.aiBudget.currency === config.BILLING_AI_CURRENCY` (strict mismatch rejection prevents VNĐ/USD unit confusion)
   - `payload.aiBudget.billingPeriod` matches `/^\d{4}-(0[1-9]|1[0-2])$/`
   - `payload.expiresAt` is a valid ISO-8601 timestamp and `Date.parse(payload.expiresAt) > Date.now() - 300_000`.
4. **Month rollover check (`billingPeriod`):** Compute the current `Asia/Ho_Chi_Minh` month (`YYYY-MM`). When a cached snapshot's `billingPeriod` is earlier than the current month, bypass the 60s TTL and force an immediate refetch. If a freshly fetched response still carries the previous month during rollover, treat `topUpDeductedThisPeriod` as `'0'` for the new month's `AiMeter` check and log a warning so stale prior-month settled totals are never carried into a fresh month.
5. **Status code handling:**

| Upstream Status | Handling in `createHttpBillingAdapter` |
|---|---|
| `200 OK` | Verify signature + schema + currency + `orgId`; cache as `fresh` for `min(60s, expiresAt - now)`. |
| `304 Not Modified` | Verify signature over `"304\n{orgId}\n{timestamp}\n{etag}"` (and optional `X-Ludy-Billing-Expires-At` header); extend local freshness by `60s`, never past `expiresAt`. If no cached body exists or `expiresAt` has passed, treat as error and retry without `If-None-Match`. |
| `404 Not Found` | Org not yet provisioned in billing ledger: treat as an unavailable/error response (never synthesize `[]` from a `404`; an org with zero paid apps must be returned as a signed `200 OK` with `modules: []`). |
| `401` / `403` | Misconfigured key or clock skew: log high-severity alert (`billing_auth_error`), treat as outage (fail-open to stale/unavailable), do not cache. |
| `429` / `5xx` / timeout / network / invalid signature | Treat as outage: `entitlements(orgId)` throws so `Runtime` handles backoff + fallback; `snapshot(orgId)` returns `stale` (if last-known-good exists within the 24h outage window, intentionally outliving `expiresAt`) or `unavailable`. |

### 3.4 Response Payload Schema (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "orgId": "00000000-0000-4000-8000-000000000001",
  "planKey": "starter_sme",
  "subscriptionStatus": "active",
  "modules": ["full"],
  "quotas": {
    "seats": { "hard": 5 },
    "esignEnvelopesPerMonth": { "soft": 25, "hard": 40 },
    "outboundEmailsPerMonth": { "soft": 2000, "hard": 3000 },
    "storageBytes": { "soft": 10737418240, "hard": 16106127360 }
  },
  "aiBudget": {
    "currency": "VND",
    "billingPeriod": "2026-12",
    "monthlyCap": "80000.000000",
    "topUpBalance": "150000.000000",
    "topUpDeductedThisPeriod": "0.000000",
    "topUpExpiresAt": "2027-11-15T23:59:59Z"
  },
  "coworkers": [
    { "key": "gm", "active": true, "source": "included", "trialEndsAt": null },
    { "key": "finance", "active": true, "source": "addon", "trialEndsAt": null },
    { "key": "sales", "active": false, "source": "none", "trialEndsAt": null },
    { "key": "marketing", "active": false, "source": "none", "trialEndsAt": null }
  ],
  "foundingCohort": {
    "member": true,
    "trialEndsAt": "2027-03-25T23:59:59Z"
  },
  "generatedAt": "2026-12-25T14:30:00Z",
  "expiresAt": "2026-12-25T15:30:00Z"
}
```

Field invariants:
- Monetary fields (`monthlyCap`, `topUpBalance`, `topUpDeductedThisPeriod`) are **decimal strings** matching `/^\d{1,12}(\.\d{1,6})?$/`, never JS numbers, matching `packages/kernel/src/ai-budget.ts`.
- Integer quota ceilings (`seats.hard`, `esignEnvelopesPerMonth`, `outboundEmailsPerMonth`, `storageBytes`) are non-negative safe integers or `null` (meaning unbounded). Where both `soft` and `hard` are non-null, `soft <= hard`.
- `modules` is an array of strings; `[]` means the org holds no paid app beyond `kernel` (only returned explicitly on a valid signed `200 OK`, never synthesized on error).

### 3.5 Caching, Inflight Deduplication, and Fail-Open Semantics

Aligning strictly with [ADR-0053](../adr/0053-per-org-app-enablement.md), `apps/kernel/src/kernel.ts`, and `packages/kernel-runtime/src/runtime.ts`:

- **60-second in-memory TTL per org (`ENTITLEMENT_TTL_MS = 60_000`):** Fresh snapshots are served from memory with zero network latency.
- **Per-org inflight deduplication:** Concurrent API requests or worker jobs for the same `orgId` share a single outbound HTTP request.
- **3-second hard timeout (`ENTITLEMENT_TIMEOUT_MS = 3_000`):** A slow billing service never stalls HTTP handlers or holds database row locks (snapshots are always fetched *before* opening DB transactions or acquiring row/advisory locks, mirroring `packages/kernel/src/home-layout.ts`).
- **Contract separation between `entitlements(orgId)` and `snapshot(orgId)`:**
  - `Billing.entitlements(orgId)` **throws** when the billing service is unavailable, times out, or returns an invalid signature. This preserves `Runtime.entitlementsOf()`'s exact ADR-0053 resilience loop: 10s retry backoff (`ENTITLEMENT_RETRY_MS`), last-known-good fallback (or `['full']` on cold start), and rate-limited `ENTITLEMENTS_UNAVAILABLE` security event logging. Swallowing errors inside `entitlements()` is forbidden because it would make `Runtime` cache the fallback as fresh for 60s and suppress security events.
  - `Billing.snapshot(orgId)` returns a discriminated result:
    - `{ kind: 'self_host' }` (when `BILLING_ENTITLEMENTS_URL` is unset)
    - `{ kind: 'fresh'; snapshot: BillingSnapshot; fetchedAt: number }`
    - `{ kind: 'stale'; snapshot: BillingSnapshot; fetchedAt: number }` (last-known-good served during outage for up to 24 hours, intentionally outliving `expiresAt`, with 10s retry backoff)
    - `{ kind: 'unavailable' }` (cold-start outage with no prior snapshot)
  - Quota checks (`AiMeter`, seats, eSign, email, storage) enforce caps on `fresh` and `stale`, and fail open (unbounded commercial quotas) on `self_host` or `unavailable`.
  - Destructive or provisioning mutations (coworker reconciliation) run **strictly** on `kind === 'fresh'`, never on `stale` or `unavailable`.
- **What never fails open:** Tenant `apps_off` (`ludy_kernel.tenant`), deployment `LUDY_MODULES`, RLS/auth/role checks, human approval gates, kill switches, owner-set `ludy_kernel.budget_policy`, and abuse-protection `ORG_LIMIT_*` caps always remain enforced.

---

## 4. Open-Core Quota and Metering Seams in `DOS/Ludy` (Slice 1)

Slice 1 adds only vendor-neutral seams in `DOS/Ludy` with zero payment provider dependencies:

### 4.1 Extended `Billing` Port and HTTP Adapter (`apps/kernel/src/billing-http.ts`, `apps/kernel/src/kernel.ts`)

- Keep `Billing.entitlements(orgId): Promise<readonly string[]>` unchanged for full backwards compatibility with `RuntimeOptions.entitlements`, `publicPageAllowed`, `sign-api-v1.ts`, `auth-bot.ts`, and existing tests.
- Add `snapshot?(orgId: string): Promise<BillingSnapshotResult>` and `invalidate?(orgId: string): void` on `Billing` (`selfHostBilling` returns `{ kind: 'self_host' }`).
- Add `createHttpBillingAdapter(config)` in `apps/kernel/src/billing-http.ts`:
  - Uses pinned `egressFetch`, HMAC-SHA256 request signing and response verification, `ETag` support, 60s TTL cache, 3s timeout, inflight dedupe, 10s failure backoff, and 24h stale-while-revalidate storage for `snapshot()`.
  - Wired automatically in `defaultAdapters` (`apps/kernel/src/kernel.ts`) when `BILLING_ENTITLEMENTS_URL` is configured; falls back to `selfHostBilling` when unset.

### 4.2 `AiMeter` Commercial Cap and Top-Up Balance Hook (`apps/kernel/src/ai-meter.ts`, `packages/kernel/src/ai-budget.ts`, `packages/kernel/src/member-vy.ts`, `packages/kernel/src/coworker-chat.ts`)

- Resolve `BillingSnapshotResult` strictly **server-side** (never from member-supplied command input) and **before** acquiring `lockAiBudgetOrg` in **every** AI admission path:
  - `RuntimeMeter.admit()` (`kernel.ai.budget.reserve` and `kernel.ai.budget.reserve_member`)
  - `RuntimeMeter.reserveMemberVy()` (`kernel.member_vy.meter.reserve` in `packages/kernel/src/member-vy.ts`)
  - `memberVyRunMeter` (`apps/kernel/src/ai-meter.ts`, used for background transcription and live notes)
  - `isCoworkerBudgetExhausted` (`packages/kernel/src/coworker-chat.ts`)
- Inside `reserveAiBudget` (under `lockAiBudgetOrg`):
  - When `result.kind === 'fresh' || result.kind === 'stale'`:
    - Skip `AI_DEFAULT_MONTHLY_BUDGET` seeding and ignore existing org-scope `ludy_kernel.budget_policy` rows where `updated_by = DEPLOYMENT_DEFAULT_SETTER`.
    - Compute `effectiveCommercialCeiling = monthlyCap + topUpBalance + topUpDeductedThisPeriod` in Postgres `NUMERIC`.
    - Refuse admission (matching `packages/kernel/src/ai-budget.ts`'s `>=` rule) if `spent + reserved + projectedCost >= effectiveCommercialCeiling`, OR if any owner-configured covering hard-stop `budget_policy` (`updated_by <> DEPLOYMENT_DEFAULT_SETTER`) is reached (`>=`).
  - When `result.kind === 'self_host' || result.kind === 'unavailable'`, `AiMeter` behaves 100% identically to today.
- **Lock-serialized overage recording:**
  - Both `recordCommand` (`packages/kernel/src/ai-budget.ts`) and `memberVyMeterRecord` (`packages/kernel/src/member-vy.ts`) acquire `lockAiBudgetOrg` before computing the incremental `overage_amount` (the portion of the call's cost pushing cumulative monthly `spent` above `monthlyCap`) and writing both the usage row and the overage outbox/ledger entry in the same transaction.
  - A background worker job (active only when `BILLING_USAGE_REPORT_URL` is set) posts signed, idempotent usage batches (`Idempotency-Key` / deterministic `eventId`) to the private billing service so Top-up credits are deducted exactly once.
  - Slice 1 must include DB tests for (a) multi-report Top-up settlement without double-counting and (b) concurrent `record` calls straddling `monthlyCap`.

### 4.3 Seat Ceiling Hook (`packages/kernel/src/invites.ts`)

- Enforce `quotas.seats.hard` in `kernel.member.invite.create` and `kernel.member.invite.accept` (`packages/kernel/src/invites.ts`):
  - Fetch `BillingSnapshotResult` before acquiring DB locks; skip enforcement on `self_host` or `unavailable`.
  - Inside the transaction, **after** acquiring `invite_mail_lock`, count active org members + unexpired pending invitations, **excluding** any existing pending invitation for the same normalized email that `invite.create` is replacing (so re-sending a pending invite at the seat ceiling still succeeds).
  - If `count >= quotas.seats.hard`, throw typed `DomainError('QUOTA_EXCEEDED', 403, { resource: 'seats', limit, current })` with clear Vietnamese copy (using existing `ErrorStatus` `403` so clients branch on `code === 'QUOTA_EXCEEDED'`).
  - Never block member removal, deactivation, role downgrade, or owner login even if an org is currently over seat ceiling after a plan downgrade.

### 4.4 Monthly eSign, Outbound Email, and Storage Quota Hooks

- **eSign envelopes (`packages/mod-sign`):** Check current-month created/sent envelopes for `org_id` against `quotas.esignEnvelopesPerMonth`. Crossing `soft` emits a once-per-month owner/admin notification (`kernel.quota_warning`); reaching `hard` refuses new envelope creation/sending with `DomainError('QUOTA_EXCEEDED', 403, ...)` while keeping in-flight signing completion, verification, audit downloads, and vault reads unrestricted.
- **Outbound emails (`packages/mod-email` / `apps/kernel/src/mail-queue.ts`):** Check current-month sent campaign/transactional emails against `quotas.outboundEmailsPerMonth`. Security-critical system emails (password reset, step-up MFA, member invite revocation, legal/security alerts) are exempt from commercial hard caps.
- **Storage bytes (`apps/kernel/src/http.ts` upload grant / `packages/kernel` file commands):** Check total active org blob bytes against `quotas.storageBytes`. Crossing `soft` notifies owners/admins once per month; reaching `hard` refuses new user file uploads while keeping downloads, exports, WORM archiving, retention holds, and deletion unrestricted.
- **No-regression guarantee:** All quota counters reuse existing tenant tables or a dedicated `ludy_kernel` monthly counter read with proper `(org_id, period)` indexes, never scanning unbounded tables inside a hot transaction.

### 4.5 `org_coworker_entitlement` Separation, Gate, and Reconciler (`packages/kernel/src/coworker-chat.ts`, `apps/kernel/src/coworker-chat.ts`, `apps/kernel/src/worker.ts`)

- **Separate billing entitlement from org admin choice:** Add `billing_entitled boolean NOT NULL DEFAULT true` (forward migration) to `ludy_kernel.org_coworker_entitlement` so an org owner/admin's explicit decision to turn off a paid coworker via `PUT /api/orgs/:orgId/coworkers/:key` is never undone by billing reconciliation. Effective active state requires both `billing_entitled = true` and admin-enabled status.
- **Gate manual enable in Cloud mode:** When `BILLING_ENTITLEMENTS_URL` is configured, `PUT /api/orgs/:orgId/coworkers/:key` and `kernel.coworker.entitlement.set` require an active coworker entitlement from a `fresh` snapshot before enabling `finance`, `sales`, or `marketing`:
  - If the snapshot says `active === false`, refuse with `DomainError('ENTITLEMENT_REQUIRED', 403, { coworkerKey })`.
  - If the billing service is unreachable (`stale`/`unavailable`), fail closed with `503` (`BILLING_UNAVAILABLE`) for *new* paid coworker activations so unpaid agents cannot be provisioned during an outage (existing active coworkers continue running unaffected).
- **Dedicated system reconciler command:** Because `kernel.coworker.entitlement.set` requires `ADMIN_ROLES` and `requireUser(ctx)`, add a dedicated `access: 'system'` command `kernel.coworker.entitlement.reconcile` called by a worker sweep (active only when `BILLING_ENTITLEMENTS_URL` is set) **strictly** on `result.kind === 'fresh'`:
  - When billing activates a coworker (`active === true`), set `billing_entitled = true`, and if the row is newly created (never manually disabled by an admin), set `status = 'active'` and `external_grant_mode = 'company'` (pending provisioning by the `#7289` sweep). If an admin previously disabled the row, update `billing_entitled = true` only and respect the admin's `disabled` choice.
  - When billing revokes a coworker (`active === false`), set `billing_entitled = false`, `status = 'disabled'`, and `removal_pending = true` whenever `external_agent_id IS NOT NULL` so the `#7289` sweep tears down the external agent cleanly.
- **Cross-process cache invalidation (`POST /api/internal/billing/invalidate`):**
  - When `BILLING_ENTITLEMENTS_URL` is unset (self-host), the route returns opaque `404` (matching `EXTERNAL_ORG_WEBHOOK_PATH` in `apps/kernel/src/http.ts`).
  - When enabled, the route verifies HMAC-SHA256 + `+-300s` replay window and emits a Postgres `NOTIFY` (`ludy_billing_invalidate` carrying `orgId` only). Every API and worker process listening on the notification channel clears all four in-process caches (`createHttpBillingAdapter`, `Runtime.#entitlementCache`, `Runtime.#appOnCache`, and `homeLayoutEntitlementsReader`) for that `orgId`, and the worker enqueues immediate coworker reconciliation so paid upgrades take effect across all processes within seconds (with the 60s TTL as fallback if a notification is missed).

---

## 5. Private Ludy Cloud Billing Boundary (Outside Open Core)

Everything below lives strictly in the private Ludy Cloud billing repository and infrastructure, never in `DOS/Ludy`:

```mermaid
flowchart LR
  Customer["Customer Browser (ludy.vn / ludy.so)"]
  CloudBilling["Private Ludy Cloud Billing Service"]
  Tingee["Tingee VietQR & VN VAT e-Invoice (ludy.vn, VND)"]
  Stripe["Stripe Billing (ludy.so, USD)"]
  LudyKernel["DOS/Ludy Open Core (apps/kernel + worker)"]

  Customer -->|"Upgrade / Add-on / Top-up Checkout"| CloudBilling
  CloudBilling <-->|"Dynamic VietQR, Webhooks, VAT e-Invoice"| Tingee
  CloudBilling <-->|"Checkout, Subscriptions, Webhooks"| Stripe
  LudyKernel -->|"Signed GET /v1/entitlements/{orgId} (60s cache, fail-open)"| CloudBilling
  LudyKernel -->|"Signed Idempotent AI Overage Usage Batch"| CloudBilling
  CloudBilling -.->|"Optional Signed Cache-Evict Ping -> PG NOTIFY"| LudyKernel
```

Responsibilities strictly inside Private Ludy Cloud Billing:
1. **Vietnam Retail Billing (`ludy.vn`, VNĐ):**
   - Tingee VietQR dynamic QR checkout with annual (-20%) default emphasis.
   - Tingee webhook signature verification, idempotent payment reconciliation, and subscription activation/renewal.
   - Automatic Vietnam VAT e-invoice issuance (buyer tax code / MST, legal name, address, email delivery).
2. **Global Retail Billing (`ludy.so`, USD):**
   - Stripe Billing Checkout and Customer Portal (Visa, Mastercard, Apple Pay, Google Pay).
   - Monthly and annual (-20%) subscriptions, add-on subscription items (`Ly`, `Dy`, `Uy`, 3-coworker combo), and one-off 12-month Top-up credit packs.
   - Stripe webhook verification (`stripe-signature`), idempotent event processing, and dunning.
3. **Founding SME 50-Org Cohort Ledger:**
   - Atomic 50-org seat counter, 50% first-year coupon issuance, and 3-month free coworker trial tracking and expiration.
4. **Subscription Lifecycle and Grace Periods:**
   - State machine (`trialing` -> `active` -> `past_due` [7-day grace] -> `canceled` / `downgraded_to_free_opc`).
   - Serves `GET /v1/entitlements/{orgId}` with signed responses (including `topUpDeductedThisPeriod`) and ingests `POST /v1/usage/ai-overage` with idempotency keys to decrement FIFO 12-month Top-up credit lots.

---

## 6. Staged Implementation Plan

| Slice | Repository | Scope | Protected Paths / Gates |
|---|---|---|---|
| **Slice 0 (this PR)** | `DOS/Ludy` | Architecture specification and signed HTTP entitlement/quota contract (`docs/plan/ludy-cloud-billing-entitlements.md`). | Docs-only + D-041 billing design review (`claude-review` + fresh-context reviewer; `codex review` quota disclosure) + `pnpm docs:check`. |
| **Slice 1** | `DOS/Ludy` | Open-core HTTP `Billing` adapter (`apps/kernel/src/billing-http.ts`), `config.ts` env validation (`BILLING_AI_CURRENCY`), `AiMeter` commercial cap + Top-up balance + lock-serialized overage reporting across all meter paths, seat/eSign/email/storage quota hooks, `billing_entitled` column + `kernel.coworker.entitlement.reconcile` + PG `NOTIFY` cache invalidation, invariant and DB tests. | Protected (`apps/kernel/src/http.ts`, `supabase/migrations/`, `test/invariant/`): Platform PO fresh-context flagship security review + D-041 parallel review. |
| **Slice 2** | Private Ludy Cloud Billing repo | Tingee VietQR (`ludy.vn`, VNĐ + VAT e-invoice), Stripe Billing (`ludy.so`, USD), Founding SME 50-org ledger, Top-up FIFO lot ledger, signed `GET /v1/entitlements/{orgId}` and `POST /v1/usage/ai-overage` endpoints. | Private repo CI, webhook signature tests, financial reconciliation tests. |
| **Slice 3** | Ludy Beta + Private Billing Sandbox -> Production | End-to-end sandbox verification on dedicated Ludy Beta stack (Tingee VietQR test webhook, Stripe test webhook, plan upgrade/downgrade, `Ly`/`Dy`/`Uy` provisioning with `external_grant_mode = 'company'`, Top-up credit deduction + multi-report settlement, billing outage fail-open test, self-host `docker compose up` regression check). Production cutover via owner-approved runbook. | Live `pilot` untouched during Beta testing; explicit owner approval required before Production cutover. |

---

## 7. Security, Tenancy, Money, Performance, Accessibility, and Failure Threat Matrix

| Category | Threat / Risk | Mitigation |
|---|---|---|
| **Security & Auth** | Forged or MITM entitlement response grants `['full']` or inflated quotas | Pinned `https://` origin (`redirect: 'error'`), mandatory HMAC-SHA256 response signature over `status + orgId + timestamp + bodyHash`, `+-300s` replay window, active/previous `kid` key ring, and zero browser exposure of secrets or URLs. |
| **Security & Auth** | SSRF via misconfigured `BILLING_ENTITLEMENTS_URL` or malformed `orgId`, or unpaid admin enabling add-on coworkers | Boot-time origin validation in `config.ts`, canonical UUID validation on `orgId`, `egressFetch` with redirects disabled and `64 KiB` body cap; Cloud-mode `PUT /api/orgs/:orgId/coworkers/:key` enforces fresh billing entitlement (`403` unpaid, `503` on outage). |
| **Tenancy** | Cross-org entitlement or quota leakage (org A receives org B's snapshot) | Cache keyed strictly by canonical `orgId`; response verifier rejects any payload where `payload.orgId !== requestedOrgId`; all DB quota counters and `org_coworker_entitlement` rows enforce `org_id` + `apply_tenant_rls`. |
| **Money** | Currency mismatch (VNĐ vs USD), double-counting settled Top-up credits, or concurrent overage under-reporting | Required `BILLING_AI_CURRENCY` matched against `payload.aiBudget.currency`; `effectiveCommercialCeiling = monthlyCap + topUpBalance + topUpDeductedThisPeriod` in Postgres `NUMERIC`; `lockAiBudgetOrg` held on both reserve and record paths; deterministic idempotency keys (`eventId`) on overage batches; `DEPLOYMENT_DEFAULT_SETTER` rows ignored under commercial snapshots. |
| **Performance** | Billing service latency stalls API requests or holds DB row locks; stale caches across processes | 60s per-org memory cache, `ETag`/`304` revalidation, per-org inflight deduplication, 3s hard timeout, strict lock ordering (fetch snapshot before opening DB transactions/locks), and Postgres `NOTIFY` cache invalidation across API/worker processes. |
| **Accessibility** | Quota/upgrade refusal or soft-limit warning is unreadable or inaccessible on mobile | Typed `QUOTA_EXCEEDED` and `ENTITLEMENT_REQUIRED` errors map to clear Vietnamese copy naming the resource and current ceiling; UI warning banners and upgrade prompts meet WCAG AA contrast, keyboard focus management, ARIA alert roles, and `>= 44px` mobile touch targets. |
| **Availability / Failure** | Billing outage takes down paying tenants or tears down active AI coworkers | `Billing.entitlements()` throws so `Runtime` runs ADR-0053's 10s backoff + fail-open fallback + `ENTITLEMENTS_UNAVAILABLE` event; `snapshot()` returns discriminated `fresh | stale | unavailable`; coworker reconciler mutates strictly on `fresh` and respects org admin `disabled` overrides. |
| **Open-Core Integrity** | Accidental leakage of Tingee retail SDK, Stripe SDK, or DOS URLs into `DOS/Ludy` | Zero payment SDK dependencies in `package.json`; `BILLING_ENTITLEMENTS_URL` unset by default; `POST /api/internal/billing/invalidate` returns `404` when unset; `gitleaks`, `pii-scan.mjs`, and self-hosted `docker compose up` CI checks verify standalone operation. |
