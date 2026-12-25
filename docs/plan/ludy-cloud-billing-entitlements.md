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

1. **Unset by default:** Self-hosted deployments leave `BILLING_ENTITLEMENTS_URL` unset. `apps/kernel/src/kernel.ts` wires `selfHostBilling` (`entitlements: async () => ['full']`) and returns unbounded commercial quotas (subject only to the deployment's own `LUDY_MODULES`, tenant `apps_off`, `ORG_LIMIT_*` abuse caps, and org-configured `ludy_kernel.budget_policy`).
2. **Zero payment SDKs or retail billing logic in open core:** Tingee retail checkout SDKs, Stripe SDKs, subscription ledgers, coupon/cohort tables, VAT e-invoice issuance for Ludy Cloud subscriptions, and payment webhooks never enter `DOS/Ludy`. (The Finance module's seller-owned Tingee bank feed and payment collection adapters serve a merchant's own customer invoices and are completely separate from Ludy Cloud's own SaaS retail billing.)
3. **Zero hardcoded DOS URLs or credentials:** `DOS/Ludy` exposes only a vendor-neutral, `.env`-configured signed HTTP client implementing the `Billing` port and quota/metering hooks.
4. **Already-closed public-page gate (`#3393`):** Because `#3393` is already closed, no additional public-page entitlement migration is required in Slice 1 unless a newly added public route is missing from `apps/kernel/test/invariant/app-gate-routes.test.ts`.

### Scope Gate Check ([docs/product/scope.md](../product/scope.md))

- **OPC & SME fit:** Enables one-person companies and Vietnamese/global SMEs to start free on Ludy Cloud, upgrade seamlessly as seat, eSign, email, storage, or AI needs grow, and hire operational AI coworkers (`Ly`, `Dy`, `Uy`) monthly without enterprise procurement.
- **Smallest slice:** Self-hosters configure nothing (`BILLING_ENTITLEMENTS_URL` unset -> full access). Cloud orgs start on `Free OPC` with default limits and `Vy` ready on day one.
- **AI part named:** Billing entitlements govern `AiMeter` monthly spending caps, 12-month Top-up AI credit packs, and `org_coworker_entitlement` activation for `Ly` (`finance`), `Dy` (`sales`), and `Uy` (`marketing`). All model calls continue through `AiMeter`, every core screen works with AI off, and humans approve all money, messages, and spend.

---

## 2. Option A-Chuan Tier, Add-On, Top-Up, and Cohort Model

All retail prices, discounts, tax rules, and billing cycles live in the private Ludy Cloud billing service. `DOS/Ludy` never stores retail prices; it receives only the effective plan key, module entitlements, numeric ceilings, AI budget cap/top-up balance (in the deployment's configured `AiMeter` billing unit), and coworker activation flags.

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
- **Monthly quota windows:** Monthly counters (eSign envelopes, outbound emails, and `AiMeter` spend) align with the deployment's canonical calendar month (`Asia/Ho_Chi_Minh`, matching `packages/kernel/src/ai-budget.ts`). Storage is measured as current active tenant blob bytes (`soft` triggers a warning; `hard` blocks new non-keeping uploads).

### 2.2 Operational AI Coworker Add-Ons and 3-Coworker Combo

Per `AGENTS.md` and `DESIGN.md` 1.1, `Vy` (`gm`) is the single conversational assistant and task-dispatch interface included across tiers, while operational coworkers are hired monthly domain workers:

| Add-On SKU (Cloud) | `coworker_key` in `ludy_kernel.org_coworker_entitlement` | Domain Role | Provisioning Grant Mode |
|---|---|---|---|
| `addon_coworker_ly` | `finance` (`Ly`) | Accounting, e-invoice, bank reconciliation, tax prep | `external_grant_mode = 'company'` |
| `addon_coworker_dy` | `sales` (`Dy`) | CRM pipeline, quote follow-up, customer inbox | `external_grant_mode = 'company'` |
| `addon_coworker_uy` | `marketing` (`Uy`) | Social, email campaigns, ads, content ops | `external_grant_mode = 'company'` |
| `combo_coworkers_3` | `finance`, `sales`, `marketing` (`Ly` + `Dy` + `Uy`) | All three operational coworkers bundled | `external_grant_mode = 'company'` |

- Activating an add-on or combo emits `{ key, active: true, source }` in the signed entitlement snapshot. `DOS/Ludy` reconciles `ludy_kernel.org_coworker_entitlement` to `status = 'active'` and `external_grant_mode = 'company'`, after which the existing worker provisioning sweep (`#7289`, `#12695`) provisions the agent and records `external_agent_id` and `external_grant_id`.
- Cancelling an add-on (at period end or after grace expiry) emits `active: false`. `DOS/Ludy` sets `status = 'disabled'`, and the existing sweep tears down the external agent cleanly without deleting the org's historical audit records or business data.

### 2.3 12-Month Top-Up Credit Packs

- Customers may purchase one-off Top-up AI credit packs (VNĐ on `ludy.vn`, USD on `ludy.so`), each valid for **12 months** from purchase date (FIFO consumption by earliest `expiresAt` managed in the private Cloud ledger).
- The signed entitlement snapshot exposes the org's current remaining `aiBudget.topUpBalance` (decimal string in the deployment's `AiMeter` currency) and earliest `aiBudget.topUpExpiresAt`.
- Consumption order in `AiMeter`:
  1. Monthly included plan allowance (`monthlyCap`) is consumed first during the current calendar month.
  2. Once monthly spend reaches `monthlyCap`, additional AI calls are admitted against `topUpBalance` (up to `monthlyCap + topUpBalance`) instead of failing with `AiBudgetExhaustedError`.
  3. Any org-configured `ludy_kernel.budget_policy` cap set *lower* by the org owner still wins as a safety ceiling (a customer's own cost control is never overridden upward by billing).
  4. Overage usage beyond `monthlyCap` is reported asynchronously and idempotently (keyed by `ai_step` / `org_usage` event ID) to the private billing service so the Cloud ledger deducts the exact Top-up credit balance once.

### 2.4 Founding SME 50-Org Cohort

- **Eligibility and cap:** Strictly tracked in the private Ludy Cloud billing service with an atomic 50-org cohort counter (first 50 paid SME orgs).
- **Benefits:**
  - **50% first-year discount** (applied via Tingee VietQR invoice discount on `ludy.vn` or Stripe coupon on `ludy.so`).
  - **3-month free trial of 1 operational AI coworker** (`finance`, `sales`, or `marketing` chosen at onboarding).
- **Representation on the wire:** `DOS/Ludy` needs zero coupon logic. The signed snapshot simply marks the chosen coworker as `{ key: '<selected>', active: true, source: 'founding_trial', trialEndsAt: '<ISO-8601>' }` and optionally includes `foundingCohort: { member: true, trialEndsAt }` for UI badge display. When the 3-month trial expires without conversion, the billing service flips `active` to `false`.

---

## 3. Vendor-Neutral Signed HTTP Entitlement and Quota Contract

### 3.1 Environment Configuration (`apps/kernel/src/config.ts`)

| Variable | Required When Active | Default | Purpose |
|---|---|---|---|
| `BILLING_ENTITLEMENTS_URL` | Yes (opt-in) | Unset (self-host) | Exact pinned `https://` base URL of the billing entitlement endpoint (e.g., `https://billing.example.com/v1/entitlements`). No query string, no userinfo, no redirects. HTTP is rejected unless `NODE_ENV=test` with loopback. |
| `BILLING_ENTITLEMENTS_KEY_ID` | Yes when URL set | Unset | Active key identifier (`kid`) sent in outbound request auth header to support zero-downtime key rotation. |
| `BILLING_ENTITLEMENTS_SECRET` | Yes when URL set | Unset | Shared HMAC-SHA256 secret (or Ed25519 private/public key pair for asymmetric mode) used to authenticate outbound requests and verify signed responses. |
| `BILLING_ENTITLEMENTS_VERIFY_PUBLIC_KEY` | Optional (asymmetric) | Unset | Optional Ed25519 public key (PEM/JWK) if response verification uses asymmetric JWS instead of shared HMAC. Supports comma-separated or JSON key ring (`kid -> key`) for rotation. |
| `BILLING_USAGE_REPORT_URL` | Optional | Unset | Optional pinned `https://` endpoint for idempotent async reporting of AI overage usage (Top-up deductions) from the worker. |

Security rules on configuration:
- Validated at boot in `apps/kernel/src/config.ts`: if `BILLING_ENTITLEMENTS_URL` is set without `BILLING_ENTITLEMENTS_KEY_ID` and signing/verification key material, the server fails fast at startup.
- Never exposed in `/api/config`, browser bundles, or error messages.
- All outbound HTTP calls use a host-pinned fetch wrapper (`egressFetch` / `redirect: 'error'`) with a bounded response body limit (`64 KiB` max) and a `3,000 ms` abort timeout (`ENTITLEMENT_TIMEOUT_MS`).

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

### 3.3 Signed Response Verification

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
2. Verify `X-Ludy-Billing-Signature` using constant-time comparison (`crypto.timingSafeEqual`) against the key matching `X-Ludy-Billing-Key-Id`.
3. Parse JSON with Zod and assert `payload.schemaVersion === 1` and `payload.orgId === requestedOrgId` (case-normalized UUID equality).
4. Assert `payload.expiresAt` is a valid ISO-8601 timestamp and not already expired beyond clock-skew tolerance.
5. On `304 Not Modified`, verify the signature over `"304\n{orgId}\n{timestamp}\n{etag}"` and extend the cached snapshot's local freshness window by `60 s`.
6. Any signature, schema, or `orgId` mismatch is treated as an untrusted/failed response (never cached, triggers fail-open fallback + security event log).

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
- Monetary fields (`monthlyCap`, `topUpBalance`) are **decimal strings** matching `/^\d{1,12}(\.\d{1,6})?$/`, never JS numbers, matching `packages/kernel/src/ai-budget.ts`.
- Integer quota ceilings (`seats.hard`, `esignEnvelopesPerMonth`, `outboundEmailsPerMonth`, `storageBytes`) are non-negative safe integers or `null` (meaning unbounded). Where both `soft` and `hard` are non-null, `soft <= hard`.
- `modules` is an array of strings; `[]` means the org holds no paid app beyond `kernel` (only returned explicitly on a valid signed `200 OK`, never synthesized on error).

### 3.5 Caching, Inflight Deduplication, and Fail-Open Semantics

Aligning strictly with [ADR-0053](../adr/0053-per-org-app-enablement.md) and `packages/kernel-runtime/src/runtime.ts`:

- **60-second in-memory TTL per org (`ENTITLEMENT_TTL_MS = 60_000`):** Fresh snapshots are served from memory with zero network latency.
- **Per-org inflight deduplication:** Concurrent API requests or worker jobs for the same `orgId` share a single outbound HTTP request.
- **3-second hard timeout (`ENTITLEMENT_TIMEOUT_MS = 3_000`):** A slow billing service never stalls HTTP handlers or holds database row locks (entitlement/quota snapshots are always fetched *before* acquiring write locks, mirroring `packages/kernel/src/home-layout.ts`).
- **Fail-open on billing outage:**
  - If the billing endpoint returns `5xx`, times out, fails TLS/network, or returns an invalid signature:
    1. Serve the **last-known-good** signed snapshot for `orgId` (stale-while-revalidate) for up to a bounded outage window (e.g., 24 hours in-process) while retrying after a short backoff (10 seconds, matching `runtime.ts` / `home-layout.ts`).
    2. If the process has **no prior snapshot** for `orgId` (cold start during a billing outage), fail open to `modules: ['full']` and unbounded commercial quotas so customer operations never go down.
    3. Emit a rate-limited structured security/ops log event (`billing_entitlements_unavailable`, error class and 8-char org prefix only, never secrets or payloads).
  - **What never fails open:** Tenant `apps_off` (`ludy_kernel.tenant`), deployment `LUDY_MODULES`, RLS/auth/role checks, human approval gates, kill switches, org-configured `ludy_kernel.budget_policy`, and abuse-protection `ORG_LIMIT_*` caps always remain enforced.

---

## 4. Open-Core Quota and Metering Seams in `DOS/Ludy` (Slice 1)

Slice 1 adds only vendor-neutral seams in `DOS/Ludy` with zero payment provider dependencies:

### 4.1 Extended `Billing` Port and HTTP Adapter (`apps/kernel/src/billing-http.ts`, `apps/kernel/src/kernel.ts`)

- Keep `Billing.entitlements(orgId): Promise<readonly string[]>` unchanged for full backwards compatibility with `RuntimeOptions.entitlements`, `publicPageAllowed`, `sign-api-v1.ts`, `auth-bot.ts`, and existing tests.
- Add an optional `snapshot?(orgId: string): Promise<BillingSnapshot | null>` method on `Billing` (`selfHostBilling` returns `null`, meaning self-hosted / no commercial quota caps).
- Add `createHttpBillingAdapter(config)` in `apps/kernel/src/billing-http.ts`:
  - Uses pinned `egressFetch`, HMAC-SHA256 request signing and response verification, `ETag` support, 60s TTL cache, 3s timeout, inflight dedupe, and fail-open fallback.
  - Wired automatically in `defaultAdapters` (`apps/kernel/src/kernel.ts`) when `BILLING_ENTITLEMENTS_URL` is configured; falls back to `selfHostBilling` when unset.

### 4.2 `AiMeter` Commercial Cap and Top-Up Balance Hook (`apps/kernel/src/ai-meter.ts`, `packages/kernel/src/ai-budget.ts`)

- Before `reserveAiBudget` acquires `lockAiBudgetOrg`, `RuntimeMeter.admit()` reads the cached `BillingSnapshot` (zero DB lock held during HTTP I/O).
- Pass optional `commercialMonthlyCap` and `commercialTopUpBalance` (decimal strings) into `reserveAiBudget`:
  - Compute `effectiveCommercialCeiling = commercialMonthlyCap + commercialTopUpBalance` using `NUMERIC` arithmetic in Postgres (never JS floats).
  - Admit the call only if `spent + reserved + projectedCost <= effectiveCommercialCeiling` AND all covering org/module/agent `ludy_kernel.budget_policy` hard-stop caps allow it.
  - When `spent` exceeds `commercialMonthlyCap` (drawing from Top-up balance), `record()` tags the `ludy_kernel.org_usage` / `ai_step` row (or enqueues a lightweight outbox/usage ledger entry) with `overage_amount` (decimal string, `NUMERIC`).
  - A background worker job (active only when `BILLING_USAGE_REPORT_URL` is set) posts signed, idempotent usage batches (`Idempotency-Key` / `eventId`) to the private billing service so Top-up credits are deducted exactly once.
- When `BillingSnapshot` is `null` (self-host or fail-open cold start), `AiMeter` behaves 100% identically to today.

### 4.3 Seat Ceiling Hook (`packages/kernel/src/identity.ts` / member commands)

- Enforce `quotas.seats.hard` in seat-expanding commands (`kernel.member.invite`, `kernel.member.accept` when not pre-counted, `kernel.member.reactivate`):
  - Count current active members + unexpired pending invitations inside the org transaction (after reading cached `BillingSnapshot` outside the lock).
  - If `count >= quotas.seats.hard`, throw typed `DomainError('QUOTA_EXCEEDED', 402 or 403, { resource: 'seats', limit, current })` with clear Vietnamese copy.
  - Never block member removal, deactivation, role downgrade, or owner login even if an org is currently over seat ceiling after a plan downgrade.

### 4.4 Monthly eSign, Outbound Email, and Storage Quota Hooks

- **eSign envelopes (`packages/mod-sign`):** Check current-month created/sent envelopes for `org_id` against `quotas.esignEnvelopesPerMonth`. Crossing `soft` emits a once-per-month owner/admin notification (`kernel.quota_warning`); reaching `hard` refuses new envelope creation/sending with `QUOTA_EXCEEDED` while keeping in-flight signing completion, verification, audit downloads, and vault reads unrestricted.
- **Outbound emails (`packages/mod-email` / `apps/kernel/src/mail-queue.ts`):** Check current-month sent campaign/transactional emails against `quotas.outboundEmailsPerMonth`. Security-critical system emails (password reset, step-up MFA, member invite revocation, legal/security alerts) are exempt from commercial hard caps.
- **Storage bytes (`apps/kernel/src/http.ts` upload grant / `packages/kernel` file commands):** Check total active org blob bytes against `quotas.storageBytes`. Crossing `soft` notifies owners/admins once per month; reaching `hard` refuses new user file uploads while keeping downloads, exports, WORM archiving, retention holds, and deletion unrestricted.
- **No-regression guarantee:** All quota counters reuse existing tenant tables or a dedicated `ludy_kernel` monthly counter read with proper `(org_id, period)` indexes, never scanning unbounded tables inside a hot transaction.

### 4.5 `org_coworker_entitlement` Reconciler (`apps/kernel/src/worker.ts`, `packages/kernel/src/coworker-chat.ts`)

- Add a lightweight worker reconciler (active only when `BILLING_ENTITLEMENTS_URL` is set) that syncs `snapshot.coworkers` into `ludy_kernel.org_coworker_entitlement` through `Runtime.execute()` (preserving the one-write-path rule):
  - For each operational coworker (`finance`, `sales`, `marketing`), if `active === true` and the row is missing or `disabled`, set `status = 'active'` and `external_grant_mode = 'company'`.
  - If `active === false` and the row is `active`, set `status = 'disabled'` (preserving historical rows and triggering the existing `#7289` removal sweep).
  - Reconciler never mutates `org_coworker_entitlement` when the billing snapshot is stale/failed-open, preventing accidental agent teardown during a billing outage.
  - Optional push acceleration: an authenticated server-to-server invalidation webhook (`POST /api/internal/billing/invalidate`, HMAC-signed, pinned secret) may evict one `orgId` from the 60s cache and enqueue immediate coworker reconciliation so paid upgrades take effect in seconds rather than waiting 60s.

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
  CloudBilling -.->|"Optional Signed Cache-Evict Ping"| LudyKernel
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
   - Serves `GET /v1/entitlements/{orgId}` with signed responses and ingests `POST /v1/usage/ai-overage` with idempotency keys to decrement FIFO 12-month Top-up credit lots.

---

## 6. Staged Implementation Plan

| Slice | Repository | Scope | Protected Paths / Gates |
|---|---|---|---|
| **Slice 0 (this PR)** | `DOS/Ludy` | Architecture specification and signed HTTP entitlement/quota contract (`docs/plan/ludy-cloud-billing-entitlements.md`). | Docs-only + D-041 billing design review (`codex review` + fresh-context reviewer) + `pnpm docs:check`. |
| **Slice 1** | `DOS/Ludy` | Open-core HTTP `Billing` adapter (`apps/kernel/src/billing-http.ts`), `config.ts` env validation, `AiMeter` commercial cap + Top-up balance + overage reporting hook, seat/eSign/email/storage quota hooks, `org_coworker_entitlement` reconciler, invariant and DB tests. | Protected (`apps/kernel/src/http.ts`, `supabase/migrations/`, `test/invariant/`): Platform PO fresh-context flagship security review + D-041 parallel `codex review`. |
| **Slice 2** | Private Ludy Cloud Billing repo | Tingee VietQR (`ludy.vn`, VNĐ + VAT e-invoice), Stripe Billing (`ludy.so`, USD), Founding SME 50-org ledger, Top-up FIFO lot ledger, signed `GET /v1/entitlements/{orgId}` and `POST /v1/usage/ai-overage` endpoints. | Private repo CI, webhook signature tests, financial reconciliation tests. |
| **Slice 3** | Ludy Beta + Private Billing Sandbox -> Production | End-to-end sandbox verification on dedicated Ludy Beta stack (Tingee VietQR test webhook, Stripe test webhook, plan upgrade/downgrade, `Ly`/`Dy`/`Uy` provisioning with `external_grant_mode = 'company'`, Top-up credit deduction, billing outage fail-open test, self-host `docker compose up` regression check). Production cutover via owner-approved runbook. | Live `pilot` untouched during Beta testing; explicit owner approval required before Production cutover. |

---

## 7. Security, Tenancy, Money, Performance, Accessibility, and Failure Threat Matrix

| Category | Threat / Risk | Mitigation |
|---|---|---|
| **Security & Auth** | Forged or MITM entitlement response grants `['full']` or inflated quotas | Pinned `https://` origin (`redirect: 'error'`), mandatory HMAC-SHA256 (or Ed25519) response signature over `status + orgId + timestamp + bodyHash`, `+-300s` replay window, `kid` rotation ring, and zero browser exposure of secrets or URLs. |
| **Security & Auth** | SSRF via misconfigured `BILLING_ENTITLEMENTS_URL` or malformed `orgId` | Boot-time origin validation in `config.ts`, canonical UUID validation on `orgId`, `egressFetch` with redirects disabled and `64 KiB` body cap. |
| **Tenancy** | Cross-org entitlement or quota leakage (org A receives org B's snapshot) | Cache keyed strictly by canonical `orgId`; response verifier rejects any payload where `payload.orgId !== requestedOrgId`; all DB quota counters and `org_coworker_entitlement` rows enforce `org_id` + `apply_tenant_rls`. |
| **Money** | Floating-point drift or double deduction of 12-month Top-up credits | All monetary caps and balances transmitted as decimal strings (`/^\d{1,12}(\.\d{1,6})?$/`) and computed in Postgres `NUMERIC` or `decimal.js`; AI budget admission runs under `lockAiBudgetOrg`; overage usage reports carry deterministic idempotency keys (`eventId`); VNĐ (`ludy.vn`) and USD (`ludy.so`) currencies are never mixed. |
| **Performance** | Billing service latency stalls API requests or holds DB row locks | 60s per-org memory cache, `ETag`/`304` revalidation, per-org inflight deduplication, 3s hard timeout, and strict ordering rule: read snapshot *before* opening DB transactions or acquiring `FOR UPDATE` / advisory locks. |
| **Accessibility** | Quota/upgrade refusal or soft-limit warning is unreadable or inaccessible on mobile | Typed `QUOTA_EXCEEDED` errors map to clear Vietnamese copy naming the resource and current ceiling; UI warning banners and upgrade prompts meet WCAG AA contrast, keyboard focus management, ARIA alert roles, and `>= 44px` mobile touch targets. |
| **Availability / Failure** | Billing outage takes down paying tenants or tears down active AI coworkers | Strict fail-open on billing outage (stale-while-revalidate last-known-good snapshot, or `['full']` + unbounded commercial quotas on cold start); coworker reconciler skips mutations when snapshot is stale/unavailable; rate-limited security/ops alert notifies operators. |
| **Open-Core Integrity** | Accidental leakage of Tingee retail SDK, Stripe SDK, or DOS URLs into `DOS/Ludy` | Zero payment SDK dependencies in `package.json`; `BILLING_ENTITLEMENTS_URL` unset by default; `gitleaks`, `pii-scan.mjs`, and self-hosted `docker compose up` CI checks verify standalone operation. |
