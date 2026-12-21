# Accounting Partner Connect: Product Specification

> **Status: Proposed (Phase 0 Docs-Only Spec).** Date: 2026-12-21.
> Tracking epic: [#11267](https://github.com/DOS/Ludy/issues/11267).
> Queued after: [#11177](https://github.com/DOS/Ludy/issues/11177) (Global Multi-Currency Finance) and [#11253](https://github.com/DOS/Ludy/issues/11253) (International Accounting Standards).
> Line: `line:accounting`, `priority:P2`.
>
> Builds on [scope.md](../product/scope.md), [DESIGN.md](../../DESIGN.md) (Section 1.1 Vy-only conversational interface), [AGENTS.md](../../AGENTS.md), [ADR-0007](../adr/0007-tenancy-and-context.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md), [ADR-0032](../adr/0032-oauth-authorization-server.md), and [ADR-0070](../adr/0070-accounting-partner-connect.md).
> Vietnamese version: [accounting-partner-connect.vi.md](accounting-partner-connect.vi.md).

---

## 1. Goal, OPC/SME Fit, and Non-Goals

### 1.1 Product Goal

Provide a vendor-neutral, open-source **Accounting Partner Connect** protocol in `DOS/Ludy` (AGPL-3.0) so one-person companies (OPCs) and small and medium enterprises (SMEs) can securely authorize an external accounting firm, bookkeeper, or tax agent to:

1. Read legal-entity books, vouchers, bank lines, trial balances, VAT/CIT snapshots, and Tax-Audit Dossier packages.
2. Send missing-document requests (Wave 6A `document_request`) directly into the organization's Finance workspace.
3. Submit draft journal entries and bank reconciliation proposals into Ludy's existing **Approval Queue** for human sign-off.

Every connection uses OAuth 2.1 (extending `apps/kernel/src/oauth-server.ts`) with strict single legal-entity (`org_id`) scoping, granular opt-in scopes, an explicit duration choice (`30-day review` vs `continuous`), 1-click instant revoke, and an immutable Access Audit Log.

### 1.2 Strict AGPL vs Ludy Cloud Separation

Open-source `DOS/Ludy` must run cleanly with `docker compose up` and zero DOS services ([AGENTS.md](../../AGENTS.md), [ADR-0027](../adr/0027-oss-core-and-crove-cloud.md)).

- **Zero hardcoded vendors in `DOS/Ludy`:** Source code, migrations, schemas, and tests in `DOS/Ludy` contain zero hardcoded partner names, logos, branding, or internal URLs.
- **Runtime-configured directory (`ACCOUNTING_PARTNER_DIRECTORY_JSON`):** Deployments (including Ludy Cloud or any self-hosted operator) may optionally inject a JSON directory of recommended accounting partners via the `ACCOUNTING_PARTNER_DIRECTORY_JSON` environment variable.
- **Graceful degradation when unset:** When `ACCOUNTING_PARTNER_DIRECTORY_JSON` is unset, empty, or fails validation, contextual discovery cards stay completely hidden while standard vendor-neutral OAuth 2.1 partner connect remains fully functional in **Settings -> Accounting Partner**.

### 1.3 OPC/SME AI-First Scope Gate

| Gate | Requirement | How Accounting Partner Connect passes |
| --- | --- | --- |
| **1. Fit** | Serves a task an OPC or SME does at least monthly | Most Vietnamese and international SMEs share monthly vouchers, bank statements, and quarterly/annual tax dossiers with an external accounting service or tax agent. |
| **2. Smallest useful slice** | One person can use it with defaults and no setup | An owner can complete a 4-step OAuth consent flow in under a minute with safe defaults (`finance:partner:read`, optional `30-day review` expiry) and revoke in 1 click. |
| **3. AI part named** | Explicit AI coworker behavior, works with AI off | Operational coworker Ly (`finance`) prepares reconciliation context, books-health checks, and dossier readiness summaries surfaced inside Finance screens and the Approval Queue; Vy (`gm`) remains the sole conversational Q&A and task-dispatch interface. The entire partner connect, sync, document-request, and approval flow works 100% deterministically with AI off. |
| **4. Human approval** | Person approves money, messages, and spend | External partners can never post ledger entries, close periods, or disburse funds directly. Every partner journal or reconciliation proposal lands in the existing Approval Queue as untrusted input requiring an owner or authorized admin to approve. |
| **5. Proportionate security** | Tenancy, RLS, auth, and AGPL self-host preserved | Strict `org_id` grant binding + RLS (`ludy_kernel.apply_tenant_rls`), RFC 8707 audience separation (`/partner/v1` isolated from `/mcp` and `/api`), live DB grant verification on every request, instant revoke, immutable audit log, and zero DOS runtime dependency. |

### 1.4 Explicit Non-Goals

- **No silent or autonomous ledger posting by partners:** Partner tokens never execute `finance.journal.post` or period-close commands directly.
- **No multi-entity agency console in `DOS/Ludy`:** Each OAuth grant binds to exactly one `org_id`. Multi-client practice management belongs in the external partner's own software, not in `DOS/Ludy` (enterprise agency consoles belong in the Icebox per [scope.md](../product/scope.md)).
- **No hardcoded partner integrations or private vendor adapters in `DOS/Ludy`:** Curated partner listings are supplied strictly via `ACCOUNTING_PARTNER_DIRECTORY_JSON` at deployment time.
- **No coworker chat drawers or `"Hỏi Ly"` buttons:** Vy remains the only user-facing conversational Q&A and task-dispatch interface ([DESIGN.md](../../DESIGN.md) Section 1.1).

---

## 2. Configurable Partner Directory (`ACCOUNTING_PARTNER_DIRECTORY_JSON`)

### 2.1 JSON Schema

Deployments may optionally set `ACCOUNTING_PARTNER_DIRECTORY_JSON` on the kernel API server. The kernel validates the payload at boot/load with a strict Zod schema and exposes only sanitized public fields to authenticated org members via `GET /api/finance/partner-directory`.

```json
{
  "version": 1,
  "partners": [
    {
      "id": "example-cpa-vn",
      "name": "Example Accounting Partner",
      "tagline": "Monthly bookkeeping and Vietnam tax filing review",
      "description": "Connect your books for monthly review, missing-invoice requests, and draft adjustment proposals.",
      "logoUrl": "https://cdn.example.com/partners/example-cpa.svg",
      "websiteUrl": "https://partner.example.com",
      "privacyUrl": "https://partner.example.com/privacy",
      "supportUrl": "https://partner.example.com/support",
      "oauthClientId": "https://partner.example.com/oauth/client-metadata.json",
      "authorizeInitiateUrl": "https://partner.example.com/connect/ludy",
      "localizationPacks": ["vn"],
      "countryCodes": ["VN"],
      "recommendedScopes": [
        "finance:partner:read",
        "finance:partner:doc-request",
        "finance:partner:propose",
        "finance:partner:dossier"
      ],
      "defaultDuration": "30d",
      "recommended": true
    }
  ]
}
```

### 2.2 Validation and Fail-Safe Rules

- **Size bound:** Maximum raw JSON length of `32 KB` and at most `20` partner entries.
- **Strict HTTPS URLs:** `logoUrl`, `websiteUrl`, `privacyUrl`, `supportUrl`, `authorizeInitiateUrl`, and any URL-form `oauthClientId` (CIMD) must be valid `https://` URLs with no embedded credentials (`username`/`password`), rejecting `javascript:`, `data:`, `http:`, loopback (`localhost`, `127.0.0.1`, `[::1]`), link-local (`169.254.0.0/16`), and RFC 1918 private network hosts.
- **Graceful degradation:** If `ACCOUNTING_PARTNER_DIRECTORY_JSON` is unset or empty, the directory loader returns `[]` silently. If the JSON is malformed or fails schema validation, the kernel logs a structured startup warning (without crashing self-hosted boot) and serves `[]` so discovery cards stay hidden while standard OAuth 2.1 partner connect in Settings continues to work.
- **Deployment example (Ludy Cloud):** A hosted deployment such as Ludy Cloud can configure a curated partner directory (for example, marking a vetted Vietnam or regional accounting partner with `"recommended": true` and `"localizationPacks": ["vn"]`) purely via its deployment environment configuration, with zero vendor strings committed to `DOS/Ludy`.

---

## 3. Three Contextual, Non-Intrusive Discovery Touchpoints

Discovery cards are shown **only** when:
1. `ACCOUNTING_PARTNER_DIRECTORY_JSON` contains at least one partner entry matching the org's `localizationPack` / `countryCode`, AND
2. The organization currently has **no active** accounting partner grant, AND
3. The user holds `owner` or `admin` role in the organization.

When no directory entry is configured or an active partner is already connected, Touchpoints 1 and 2 are omitted cleanly (no empty banners or upsell nags).

### Touchpoint 1: First-Time Finance Setup Card (`#11253` hook)

- **Location:** Initial Finance setup flow introduced by `#11253` (International Accounting Standards / Chart of Accounts onboarding).
- **UX:** Presents two clear, equal-weight operating paths:
  - **Self-operate with Ly:** Run bookkeeping internally with Ly surfacing reconciliation proposals and month-end checks in Finance screens and the Approval Queue.
  - **Connect an Accounting Partner:** Authorize a configured recommended partner (or any OAuth 2.1 partner) to review books, request missing documents, and submit draft adjustments.
- **Dismissible:** Owners can skip or dismiss the card in one tap without blocking Finance setup.

### Touchpoint 2: Month-End Close / Tax-Audit Dossier Readiness Card

- **Location:** Finance Month-End Close checklist and Tax-Audit Dossier readiness view.
- **UX:** Offers a concise 1-tap action (**"Share dossier with an accounting partner"**) that launches the partner connect flow pre-configured with the safest review defaults:
  - Scopes pre-selected: `finance:partner:read` + `finance:partner:dossier` (write scopes remain unchecked unless the owner explicitly opts in).
  - Duration pre-selected: `30-day review` (auto-expiring after 30 days).

### Touchpoint 3: Settings -> Accounting Partner Tab

- **Location:** Organization Settings -> **Accounting Partner** (always visible to org owners/admins, even when `ACCOUNTING_PARTNER_DIRECTORY_JSON` is unset).
- **Capabilities:**
  - **Connected Partners list:** Displays partner display name, verification badge (verified from deployment directory vs self-declared OAuth client), granted scopes, legal entity (`org_id`), created timestamp, `expires_at` countdown or `Continuous`, last API access timestamp, and a **1-click Revoke** button.
  - **Connect a Partner:** Lists configured directory partners (when present) plus a vendor-neutral OAuth 2.1 connection guide / Client ID Metadata Document (CIMD) endpoint details (`/.well-known/oauth-protected-resource/partner` and `/.well-known/oauth-authorization-server`) so any external accounting software can connect.
  - **Immutable Access Audit Log viewer:** Filterable by partner grant, scope, status, and date range, with CSV/JSON export for compliance records.

---

## 4. Four-Step OAuth 2.1 + Legal-Entity Scoped Consent UX

Partner authorization extends Ludy's existing embedded OAuth 2.1 authorization server (`apps/kernel/src/oauth-server.ts`, [ADR-0032](../adr/0032-oauth-authorization-server.md)) using first-party SPA interaction routes (`/oauth/interaction/:uid`, `GET /oauth/interaction/:uid/details`, `POST /oauth/interaction/:uid/consent`).

### 4.1 Granular Partner Scopes

| Scope | Access Type | Capabilities | Default on Consent |
| --- | --- | --- | --- |
| `finance:partner:read` | Read-only | Read vouchers, invoices, bills, bank lines, chart of accounts, trial balance, VAT/CIT snapshots, and incremental delta sync cursor. | Required baseline |
| `finance:partner:dossier` | Read-only | Read and export Tax-Audit Dossier snapshots and supporting evidence manifests. | Opt-in (unchecked; pre-checked only from Touchpoint 2) |
| `finance:partner:doc-request` | Propose / Request | Create and track Wave 6A `document_request` and `document_request_item` records via `Runtime.execute()`. | Opt-in (unchecked) |
| `finance:partner:propose` | Propose only | Submit draft journal entries and bank reconciliation proposals into the Ludy Approval Queue (`pending_approval`). Never posts directly. | Opt-in (unchecked) |

### 4.2 Four-Step Consent Flow

1. **Step 1 - Select Legal Entity (`org_id`):** The signed-in owner/admin selects exactly one organization (`org_id`). Non-admin members cannot grant partner access.
2. **Step 2 - Review and Toggle Scopes:** Displays each requested scope in plain language (Vietnamese and English). Optional write/dossier scopes are individually toggleable; the user can narrow scopes below what the partner requested (the server issues only the approved subset).
3. **Step 3 - Choose Access Duration:**
   - **`30-day review` (Recommended for audits / first-time reviews):** Sets `expires_at = now() + interval '30 days'`. Tokens cannot refresh past `expires_at`, and the grant automatically becomes invalid at `expires_at`.
   - **`Continuous`:** Sets `expires_at = NULL`. Remains active until explicitly revoked, subject to rotating 30-day refresh tokens and live owner/admin role checks.
4. **Step 4 - Confirm and Authorize:** Summarizes partner identity (clearly labeling self-declared `client_name` when not matched in `ACCOUNTING_PARTNER_DIRECTORY_JSON`), exact redirect host, selected legal entity (`org_id`), approved scopes, and expiry policy. Submitting `POST /oauth/interaction/:uid/consent` creates the tenant-scoped `partner_grant` row via `Runtime.execute()` and completes the OAuth authorization code redirect (PKCE S256 mandatory).

### 4.3 One-Click Instant Revoke and Immutable Access Audit Log

- **1-click Instant Revoke:** Clicking **Revoke** in Settings -> Accounting Partner (with an accessible confirmation dialog) runs `Runtime.execute()` to mark the grant `revoked_at = now()` and revokes all associated `oidc-provider` grant artifacts (refresh tokens and active sessions). Because every `/partner/v1/*` request verifies the live grant row in Postgres before executing any query or command, even an un-expired ES256 access token (TTL 10 minutes) is rejected immediately (`401 invalid_token`) on the very next request.
- **Immutable Access Audit Log:** Every authenticated request to `/partner/v1/*` (both allowed calls and scope/expiry/revocation refusals) writes an append-only audit row (`org_id`, `id`, `grant_id`, `client_id`, `scope_used`, `http_method`, `endpoint`, `http_status`, `cursor_or_ref`, `created_at`) before the HTTP response is released. No UPDATE or DELETE privileges are granted on the audit table to application roles.

---

## 5. Bidirectional Read / Propose Sync API (`/partner/v1`)

All endpoints live under the dedicated RFC 8707 resource `${PUBLIC_URL}/partner/v1`. Money fields are always serialized as decimal strings (never JS numbers) backed by SQL `NUMERIC`.

### 5.1 Ludy -> Partner (Read-Only Sync)

| Endpoint | Required Scope | Description |
| --- | --- | --- |
| `GET /partner/v1/org` | `finance:partner:read` | Legal entity profile (`org_id`, name, `countryCode`, `localizationPack`, `baseCurrency`, accounting standard). |
| `GET /partner/v1/ledger/trial-balance` | `finance:partner:read` | Period trial balance with opening, movement, and closing debit/credit balances as decimal strings. |
| `GET /partner/v1/vouchers` | `finance:partner:read` | Paginated read-only list of posted vouchers, sales invoices, and purchase bills (`limit` capped at 100). |
| `GET /partner/v1/bank-lines` | `finance:partner:read` | Paginated bank statement lines and current reconciliation status. |
| `GET /partner/v1/tax/snapshots` | `finance:partner:read` | Read-only VAT and CIT period calculation snapshots (when `localizationPack === 'vn'`). |
| `GET /partner/v1/sync/delta` | `finance:partner:read` | Incremental delta feed using an opaque monotonic `cursor` and bounded `limit`, returning entity change pointers (`voucher`, `bank_line`, `document_request`, `proposal_decision`). |
| `GET /partner/v1/dossiers` | `finance:partner:dossier` | List Tax-Audit Dossier snapshots and download signed, time-limited evidence bundle manifests. |

### 5.2 Partner -> Ludy (Requests and Proposals Only)

| Endpoint | Required Scope | Write Path & Human Gate |
| --- | --- | --- |
| `POST /partner/v1/document-requests` | `finance:partner:doc-request` | Runs `finance.document_request.create` via `Runtime.execute()`, creating Wave 6A `ludy_finance.document_request` and `document_request_item` rows linked to missing vouchers or bank lines. Idempotency key required. |
| `GET /partner/v1/document-requests` | `finance:partner:doc-request` | Lists status and uploaded evidence links for partner-created or org document requests. |
| `POST /partner/v1/proposals/journal` | `finance:partner:propose` | Validates balanced debit/credit decimal strings (`decimal.js`), valid account codes, and open period, then inserts a draft proposal into Ludy's existing **Approval Queue** via `Runtime.execute()`. Zero direct ledger posting. |
| `POST /partner/v1/proposals/reconciliation` | `finance:partner:propose` | Submits a proposed bank-line-to-voucher reconciliation match into the **Approval Queue** via `Runtime.execute()`. Zero direct ledger mutation. |
| `GET /partner/v1/proposals` | `finance:partner:propose` | Reads proposal status (`pending_approval`, `approved`, `rejected`, `applied`) and reviewer decision notes. |

---

## 6. Domain Invariants, Accessibility, and AI Parity

- **Vy-only conversational interface:** No `"Hỏi Ly"` buttons, no separate accounting coworker chat drawers, and no assistant labels on Ly. Partner proposals appear in Finance screens and the Approval Queue where owners approve or reject them; users may ask Vy for summaries or follow-ups through the single Vy interface.
- **100% AI-off core parity:** Every OAuth consent step, directory card, sync endpoint, document request, draft proposal, approval action, revoke button, and audit log query executes deterministically with AI disabled or out of budget.
- **Money safety:** SQL `NUMERIC`, JSON/TS decimal strings, and `decimal.js` (`@ludy/l10n-vn` money helpers) for every balance check and proposal validation.
- **Accessibility and mobile UX:** All 4 consent steps, scope toggles, duration radio controls, revoke confirmation dialogs, and audit log tables support full keyboard navigation, explicit ARIA labels, visible focus rings, WCAG AA contrast, and minimum `44 px` touch targets on mobile.

---

## 7. Phased Implementation Plan

Implementation is queued after `#11177` (Global Multi-Currency Finance) and `#11253` (International Accounting Standards) merge to `dev`, split into four vertical slices:

1. **Slice 1 - OAuth 2.1 Partner Resource, Scopes, Expiry, Revoke & Audit Log:**
   - Extend `apps/kernel/src/oauth-server.ts` (protected path + shared core) to support the `${PUBLIC_URL}/partner/v1` resource indicator and the four `finance:partner:*` scopes.
   - Add forward migration for `partner_grant` (with `org_id`, `expires_at`, `revoked_at`, RLS) and immutable `partner_access_audit` (RLS, append-only).
   - Add invariant tests verifying audience isolation (`/partner/v1` vs `/mcp` vs `/api`), `org_id` isolation, `expires_at` enforcement, and instant revocation.
2. **Slice 2 - Bidirectional Partner Sync API (`/partner/v1/*`):**
   - Implement read endpoints (`org`, `trial-balance`, `vouchers`, `bank-lines`, `tax/snapshots`, `sync/delta`, `dossiers`) and write endpoints (`document-requests`, `proposals/journal`, `proposals/reconciliation`) strictly through `Runtime.execute()`.
   - Verify zero direct ledger posting, idempotency key handling, decimal-string serialization, and synchronous audit logging.
3. **Slice 3 - Configurable Directory Loader + Settings Tab + 4-Step Consent & Revoke UI:**
   - Add `ACCOUNTING_PARTNER_DIRECTORY_JSON` parser/validator in kernel config + `GET /api/finance/partner-directory`.
   - Build Settings -> Accounting Partner tab, 4-step OAuth consent page extension, 1-click Revoke dialog, and Access Audit Log viewer with `en` + `vi` i18n and 44 px mobile a11y.
4. **Slice 4 - Contextual Discovery Touchpoints:**
   - Add Touchpoint 1 in the First-Time Finance Setup Card (`#11253` hook) and Touchpoint 2 in the Month-End Close / Tax-Audit Dossier readiness card, strictly gated on configured directory entries and no active partner grant.
