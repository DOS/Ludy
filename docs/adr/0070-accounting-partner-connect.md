# 0070. Accounting Partner Connect: Open OAuth 2.1 Partner Sync Protocol and Configurable Directory

- Status: **Proposed** (Phase 0 docs-only ADR authored on `2026-12-21` for Epic [#11267](https://github.com/DOS/Ludy/issues/11267); implementation queued after [#11177](https://github.com/DOS/Ludy/issues/11177) and [#11253](https://github.com/DOS/Ludy/issues/11253)).
- Date: 2026-12-21
- Deciders: owner (JOY).
- Issues: [#11267](https://github.com/DOS/Ludy/issues/11267).
- Builds on: [ADR-0007](0007-tenancy-and-context.md), [ADR-0027](0027-oss-core-and-crove-cloud.md), [ADR-0028](0028-identity-sessions-and-revocation.md), [ADR-0030](0030-composition-root.md), [ADR-0032](0032-oauth-authorization-server.md), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md), and [scope.md](../product/scope.md).
- Plan: [accounting-partner-connect.md](../plan/accounting-partner-connect.md).
- Vietnamese owner summary: [0070-accounting-partner-connect.vi.md](0070-accounting-partner-connect.vi.md).

## Context and problem statement

OPCs and SMEs using Ludy Finance frequently work with an external accounting firm, bookkeeper, or tax agent for monthly bookkeeping reviews, missing-invoice follow-ups, and quarterly or annual tax-audit dossier preparation. Today, sharing books with an external firm requires either exporting static files manually or inviting the external firm as a full workspace member, which creates three problems:

1. **Over-broad access and weak revocation:** Inviting an external accountant as an org member exposes non-finance modules or broad write permissions, lacks a built-in time-limited review window (such as 30 days), and does not provide a dedicated partner API audit trail.
2. **Broken human-in-the-loop boundary:** External firms need a structured way to send Wave 6A missing-document requests (`ludy_finance.document_request`) and draft adjustment/reconciliation proposals without ever silently posting to the general ledger or bypassing `Runtime.execute()`.
3. **Open-source vs Ludy Cloud boundary risk:** Hosted deployments such as Ludy Cloud may want to highlight vetted recommended accounting partners in contextual Finance screens, whereas open-source `DOS/Ludy` (AGPL-3.0) must remain 100% vendor-neutral and run cleanly via `docker compose up` with zero hardcoded DOS or third-party vendor branding or internal URLs ([AGENTS.md](../../AGENTS.md), [ADR-0027](0027-oss-core-and-crove-cloud.md)).

Ludy already embeds a certified OAuth 2.1 authorization server (`oidc-provider` in `apps/kernel/src/oauth-server.ts`, [ADR-0032](0032-oauth-authorization-server.md)) supporting PKCE (S256 only), RFC 8707 resource indicators, RFC 9207 `iss`, RFC 7591 Dynamic Client Registration (DCR), OAuth Client ID Metadata Documents (CIMD `draft-02`), RFC 7009 revocation (`/oauth/revoke`), rotating refresh tokens with reuse detection, ES256 RFC 9068 JWT access tokens (`ACCESS_TOKEN_SECONDS = 600`), and first-party SPA consent routes (`/oauth/interaction/:uid`).

We need to decide how to extend this authorization server and Finance API surface for external accounting partners while preserving strict tenancy, audience isolation, human approval invariants, and OSS independence.

## Decision drivers

1. **Strict AGPL vs Ludy Cloud separation ([AGENTS.md](../../AGENTS.md), [ADR-0027](0027-oss-core-and-crove-cloud.md)):** Zero hardcoded partner names, logos, or internal URLs in `DOS/Ludy`; `docker compose up` works out of the box with `ACCOUNTING_PARTNER_DIRECTORY_JSON` unset.
2. **Reuse the embedded OAuth 2.1 server ([ADR-0032](0032-oauth-authorization-server.md)):** Do not introduce a second IdP, second OAuth container, or static long-lived API keys.
3. **Strict audience and tenant isolation ([ADR-0007](0007-tenancy-and-context.md), [ADR-0028](0028-identity-sessions-and-revocation.md)):** Partner tokens must be bound to a single `org_id` and a dedicated RFC 8707 resource indicator so they can never be replayed against `/mcp` or `/api`.
4. **Immediate revocation and time-limited grants:** Support optional `expires_at` (e.g., `30-day review`) and 1-click instant revoke that invalidates even unexpired ES256 JWT access tokens on the very next request.
5. **One write path and zero silent posting:** Every partner write executes through `Runtime.execute()` and can only create Wave 6A `document_request` records or draft proposals in Ludy's existing Approval Queue.
6. **Immutable compliance audit trail:** Every partner API call is recorded synchronously in an append-only, tenant-isolated audit log before the response is released.
7. **Domain invariants:** Vy remains the only conversational interface ([DESIGN.md](../../DESIGN.md) Section 1.1); core works 100% with AI off; all money values stay `NUMERIC` in SQL and decimal strings in TypeScript/JSON.

## Decision

### 1. Dedicated RFC 8707 Resource Indicator and Scope Namespace

Extend `apps/kernel/src/oauth-server.ts` to register a second resource server alongside `${PUBLIC_URL}/mcp`:

- **Partner resource indicator:** `${PUBLIC_URL}/partner/v1` (with RFC 9728 Protected Resource Metadata published at `/.well-known/oauth-protected-resource/partner`).
- **Strict audience separation:**
  - `getResourceServerInfo` accepts only `${PUBLIC_URL}/mcp` (offering `MCP_OFFERED_SCOPES`) or `${PUBLIC_URL}/partner/v1` (offering `PARTNER_OFFERED_SCOPES`); any other `resource` returns `invalid_target`.
  - A single authorization request cannot mix MCP scopes and Partner scopes.
  - Access tokens issued for `${PUBLIC_URL}/partner/v1` carry `aud = ${PUBLIC_URL}/partner/v1`, `typ = at+jwt`, `alg = ES256`, TTL `600s` (`ACCESS_TOKEN_SECONDS`), and claims `ludy_grant` and `ludy_org`.
  - `/partner/v1/*` rejects any token whose `aud !== ${PUBLIC_URL}/partner/v1` (refusing browser Supabase JWTs and MCP tokens); `/mcp` and `/api` continue to reject Partner tokens.
- **Partner scope set (`PARTNER_OFFERED_SCOPES`):**
  - `finance:partner:read` (baseline read-only books, vouchers, bank lines, VAT/CIT snapshots, delta cursor)
  - `finance:partner:dossier` (read/export Tax-Audit Dossier snapshots)
  - `finance:partner:doc-request` (create/read Wave 6A `document_request` items)
  - `finance:partner:propose` (submit draft journal and reconciliation proposals into the Approval Queue)
- **Client registration policy:** Reuse existing OAuth 2.1 security guards in `oauth-server.ts`: public clients with mandatory PKCE (`S256`), CIMD (`draft-02`) preferred with SSRF-protected metadata fetches (blocking loopback, link-local, and RFC 1918 hosts) and DCR (RFC 7591) fallback, exact HTTPS redirect URIs (no wildcards, no userinfo), rotating 30-day refresh tokens with reuse detection, and RFC 7009 `/oauth/revoke`.

### 2. Tenant-Scoped `partner_grant` with `expires_at` and Instant Revocation

Introduce a dedicated tenant table `ludy_kernel.partner_grant` (planned in Slice 1) following [AGENTS.md](../../AGENTS.md) and [ADR-0007](0007-tenancy-and-context.md):

- Columns:
  - `org_id uuid NOT NULL`
  - `id uuid NOT NULL DEFAULT gen_random_uuid()`
  - `PRIMARY KEY (org_id, id)`
  - `oauth_grant_id text NOT NULL UNIQUE` (links to `oidc-provider` grant record)
  - `client_id text NOT NULL`
  - `client_name text NOT NULL`
  - `directory_partner_id text` (nullable; set only when `client_id` matched a validated entry in `ACCOUNTING_PARTNER_DIRECTORY_JSON` at consent time)
  - `consented_by uuid NOT NULL` (`user_account.id` of consenting `owner` or `admin`)
  - `scopes text[] NOT NULL` (subset of `PARTNER_OFFERED_SCOPES`, must include `finance:partner:read`)
  - `expires_at timestamptz` (`NULL` for `continuous`; concrete UTC timestamp for `30-day review`)
  - `revoked_at timestamptz`
  - `revoked_by uuid`
  - `last_used_at timestamptz`
  - `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`
- RLS enabled via `ludy_kernel.apply_tenant_rls('ludy_kernel', 'partner_grant')`; login roles own nothing; definer verification functions (`search_path = pg_catalog, pg_temp`) mirror `mcp_grant_for_oauth` and `mcp_grant_verify`.
- **Live verification on every request and refresh:**
  - `extraTokenClaims` refuses to mint or refresh an access token if `revoked_at IS NOT NULL`, `expires_at IS NOT NULL AND expires_at <= now()`, or `consented_by` is no longer an active `owner`/`admin` of `org_id` (or disallowed by `AUTH_ALLOWED_EMAILS`).
  - Every `/partner/v1/*` request verifies JWT signature/issuer/audience/expiry, then checks the live `partner_grant` row in Postgres (`revoked_at IS NULL`, `expires_at IS NULL OR expires_at > now()`, requested scope in `scopes`, consenting actor still active `owner`/`admin`), and re-checks inside the query/command transaction.
  - **1-click Instant Revoke:** Sets `revoked_at = now()` via `Runtime.execute()` and destroys the `oidc-provider` grant/refresh tokens. Because every request checks Postgres live, revocation takes effect immediately without waiting for the 10-minute JWT TTL to expire.

### 3. Immutable Partner Access Audit Log

Introduce an append-only tenant table `ludy_finance.partner_access_audit` (planned in Slice 1):

- Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT gen_random_uuid()`, `PRIMARY KEY (org_id, id)`, `grant_id uuid NOT NULL`, `client_id text NOT NULL`, `scope_used text`, `http_method text NOT NULL`, `endpoint text NOT NULL`, `http_status integer NOT NULL`, `request_ref text`, `created_at timestamptz NOT NULL DEFAULT now()`.
- Tenant RLS via `ludy_kernel.apply_tenant_rls('ludy_finance', 'partner_access_audit')`.
- **Append-only enforcement:** Application roles receive only `SELECT` and `INSERT` (never `UPDATE` or `DELETE`).
- **Fail-closed audit release:** Mirroring `apps/kernel/src/mcp-endpoint.ts`, the HTTP response for any `/partner/v1/*` call is released only after the audit row commits; a failure to write the audit row fails the request.
- **No sensitive payload dumps:** Audit rows store structured endpoint, scope, status, and opaque entity/cursor references, never bearer tokens, raw request bodies, or PII blobs.

### 4. Runtime-Configured Partner Directory (`ACCOUNTING_PARTNER_DIRECTORY_JSON`)

- Parse and validate `ACCOUNTING_PARTNER_DIRECTORY_JSON` in `apps/kernel/src/config.ts` using a strict Zod schema (max `32 KB`, max `20` entries, strict `https://` URL validation rejecting `javascript:`, `data:`, non-HTTPS schemes, credentials in URLs, loopback, link-local, and RFC 1918 hosts).
- Default when unset or empty: `[]` (zero error, zero external network calls, discovery touchpoints hidden, Settings -> Accounting Partner remains available for any OAuth 2.1 partner).
- Default when malformed: log a structured warning and fall back to `[]` so self-hosted instances never fail to boot due to an optional directory typo.
- **Zero vendor coupling in `DOS/Ludy`:** Hosted deployments (such as Ludy Cloud) supply their curated recommended partner list solely through deployment environment configuration.

### 5. Write Boundary: Requests and Approval Queue Proposals Only

- Every partner write endpoint under `/partner/v1/*` executes exclusively through `Runtime.execute()` with a dedicated partner actor context bound to `(org_id, grant_id, client_id)`.
- `finance:partner:doc-request` is restricted to `finance.document_request.create` (Wave 6A `ludy_finance.document_request` / `document_request_item`).
- `finance:partner:propose` is restricted to creating draft journal and reconciliation proposals in Ludy's existing Approval Queue (`status = 'pending_approval'`), after deterministic validation (balanced debit/credit decimal strings via `decimal.js`, valid org accounts, open accounting period).
- Partner tokens are **deny-by-default** for all other kernel and module commands; invariant tests in `test/invariant/` will pin the exact allowlist of partner-reachable queries and commands so no future PR can accidentally expose direct ledger posting to partner grants.

### 6. Security and Tenancy Threat Model

| Threat | Mitigation |
| --- | --- |
| **Cross-tenant data read/write** | Grant binds strictly to one `org_id`; `ludy_org` claim checked against DB grant row; Postgres RLS (`ludy_kernel.apply_tenant_rls`) enforced on every query and command. |
| **Token confusion (`/partner/v1` vs `/mcp` vs `/api`)** | RFC 8707 resource indicators enforce distinct `aud` claims; each edge router verifies its exact expected audience and refuses all others. |
| **Stale access after engagement ends** | Optional `30-day review` `expires_at` auto-terminates grants; 1-click Revoke sets `revoked_at` and invalidates even unexpired 10-minute JWTs on the next request; role demotion of `consented_by` immediately suspends the grant. |
| **Unauthorized ledger posting by compromised partner** | Partner write scopes can only create Wave 6A document requests or `pending_approval` queue items; an org owner/admin must explicitly approve before any journal posts. |
| **Malicious directory URLs / XSS / SSRF** | Strict `https://`-only URL validation on `ACCOUNTING_PARTNER_DIRECTORY_JSON` and OAuth CIMD/redirect URIs; private/loopback/metadata IPs blocked; CSP enforced on SPA. |
| **Audit log tampering** | Append-only `partner_access_audit` table with RLS and no `UPDATE`/`DELETE` grants for app roles; synchronous write before releasing response. |
| **Vendor lock-in in AGPL core** | Zero hardcoded partner names, logos, or URLs in `DOS/Ludy`; directory is optional runtime config. |

## Alternatives considered

1. **Invite external accountants as regular org members with a custom RBAC role:**
   - Rejected as the sole mechanism. Does not enable automated two-way software sync with an accounting firm's practice system, lacks OAuth 2.1 scope narrowing, lacks built-in `30-day review` auto-expiry on API grants, and mixes human member seats with external software integrations.
2. **Issue static org-level API keys for accounting partners:**
   - Rejected. Violates [ADR-0032](0032-oauth-authorization-server.md) and plan Decision 14; static keys lack PKCE, standardized consent UX, rotating refresh tokens, and RFC 8707 audience binding, and increase credential-leak blast radius.
3. **Hardcode a default recommended accounting partner in `DOS/Ludy`:**
   - Rejected. Violates [AGENTS.md](../../AGENTS.md) and [ADR-0027](0027-oss-core-and-crove-cloud.md) OSS independence and AGPL community trust.
4. **Allow `finance:partner:propose` to post directly to the general ledger when the org ticks "auto-post":**
   - Rejected. Violates Ludy's human-in-the-loop invariant for money and financial postings ([AGENTS.md](../../AGENTS.md), [scope.md](../product/scope.md)).

## Consequences

- **Benefits:**
  - Open-source `DOS/Ludy` gains a standards-compliant, vendor-neutral OAuth 2.1 Accounting Partner Connect protocol with zero new containers and zero DOS dependencies.
  - Hosted deployments (including Ludy Cloud) can configure curated recommended partners cleanly via `ACCOUNTING_PARTNER_DIRECTORY_JSON`.
  - SMEs retain full control over their books through single-org scoping, granular scopes, `30-day review` expiry, 1-click instant revoke, Approval Queue human gating, and an immutable Access Audit Log.
- **Tradeoffs:**
  - Live Postgres grant verification and synchronous audit-row insertion add a small per-request database cost on `/partner/v1/*`, which is acceptable for accounting sync workloads and matches the proven security model of `/mcp`.
  - Extending `apps/kernel/src/oauth-server.ts` touches a protected path and shared core, so Slice 1 requires the full protected-path security review and Platform PO shared-core review before merging.
