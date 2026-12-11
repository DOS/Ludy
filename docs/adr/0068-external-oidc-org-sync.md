# 0068. Vendor-Neutral External OIDC/JWT Organization Sync Port

- Status: **Proposed** (authored on `2026-12-11` for [#8026](https://github.com/DOS/Ludy/issues/8026)).
- Date: 2026-12-11
- Deciders: owner (JOY).
- Issues: [#8026](https://github.com/DOS/Ludy/issues/8026).
- Builds on: [ADR-0007](0007-tenancy-and-context.md), [ADR-0028](0028-identity-sessions-and-revocation.md), [AGENTS.md](../../AGENTS.md), and [scope.md](../product/scope.md).
- Plan: [oidc-org-sync.md](../plan/oidc-org-sync.md).
- Vietnamese owner summary: [0068-external-oidc-org-sync.vi.md](0068-external-oidc-org-sync.vi.md).

## Context and problem statement

Ludy is an open-source Business OS (AGPL-3.0) that runs standalone via `docker compose up` with no external control-plane dependency. Today, `apps/kernel/src/auth.ts` verifies OIDC/JWT access tokens (via JWKS or shared secret), maps `(issuer, subject)` to `ludy_kernel.user_account`, and manages organizations and memberships exclusively inside Ludy (`ludy_kernel.tenant`, `ludy_kernel.tenant_member`, `kernel.org.create`, and invite flows).

Deployments integrated with an external OIDC identity provider (IdP) that already owns organization directory and membership lifecycle (for example, a multi-app suite or a private Cloud layer hosting Ludy alongside other applications) face a recurring friction point:
1. Users who already belong to an organization in the external IdP must manually recreate the same organization and re-invite every teammate inside Ludy.
2. Role changes, organization renames, or revocations performed in the external IdP drift out of sync with `ludy_kernel.tenant_member`.
3. A naive implementation that couples Ludy to one vendor's API, trusts unverified headers, matches organizations by mutable `slug`, or hard-deletes tenants on external deletion would violate Ludy's AGPL self-host independence, multi-tenant isolation, auditability, and 10-year Vietnamese accounting retention obligations.

We need a vendor-neutral, strictly opt-in synchronization port in the open-source kernel that:
- Stays completely off by default for self-host deployments.
- Accepts organization claims strictly from cryptographically verified IdP JWTs (JIT sync) and defines a clean, pluggable signed webhook port for private Cloud layer adapters.
- Enforces every tenancy, authorization, audit, and statutory retention invariant inside `Runtime.execute()`.

## Decision drivers

1. **100% AGPL self-host independence:** `docker compose up` must continue to work with zero external IdP organization directory, zero extra environment variables, and zero runtime behavioral change when `EXTERNAL_ORG_SYNC_MODE=off` (the default).
2. **Vendor neutrality:** Open-source core code and docs contain zero vendor-specific brands, internal URLs, or proprietary API clients. Any private Cloud layer plugs in through standard OIDC JWT claims and an optional signed webhook receiver port.
3. **One write path and full auditability:** Every organization creation, link, rename, membership grant, role update, or membership suspension runs through `Runtime.execute('kernel.org.sync_external', ...)` and writes `audit_event` rows.
4. **Cross-tenant takeover resistance:** Organizations are bound by immutable `(external_issuer, external_org_id)`, never by mutable `slug`.
5. **Fail-closed authorization and finance safety:** Unknown external roles map to least privilege (`viewer`), and external sync never grants finance/approval sub-roles (`ludy_kernel.role_assignment`) or bypasses R3 step-up MFA checks.
6. **Statutory accounting retention:** External organization deletion or membership revocation never hard-deletes financial, ledger, invoice, or audit records (preserving Vietnam's 10-year accounting retention under Law 88/2015/QH13 and Decree 174/2016/ND-CP).

## Decision

### 1. Feature flag and default mode (`EXTERNAL_ORG_SYNC_MODE`)

Add an explicit kernel configuration setting in `apps/kernel/src/config.ts`:
- `EXTERNAL_ORG_SYNC_MODE=off|jwt` (default: `off`).
- When `off`: no external organization claims are parsed from JWTs, no JIT organization sync runs on `me.get`, and all existing self-host organization flows behave identically to today.
- When `jwt`: the token verifier parses optional organization claims from verified IdP JWTs and `me.get` reconciles the caller's externally managed organizations through `Runtime.execute('kernel.org.sync_external', ...)`.

### 2. Verified JWT claims contract (JIT sync)

Only cryptographically verified IdP JWTs verified by `createTokenVerifier` in `apps/kernel/src/auth.ts` may supply external organization claims:
- Expected optional payload claims (strictly validated with Zod; malformed entries are ignored or rejected fail-closed without crashing sign-in):
  - `organizations`: array of `{ id: string, name: string, slug: string, role: string }` (capped to a bounded maximum per token, e.g. 50 entries, to prevent unbounded transaction loops).
  - `active_org_id`: optional `string` naming the user's preferred external organization ID.
- `VerifiedToken` and `AuthUser` carry these parsed claims strictly for browser/OIDC sessions.
- **Hard exclusions:**
  - Unverified HTTP headers, cookies, query parameters, or RPC request bodies are NEVER trusted as organization sync input.
  - Extension tokens (`user.extension`, issue #2582) and third-party OAuth client tokens refused by `issuedToOAuthClient` NEVER carry or trigger external organization sync.

### 3. Immutable external identity binding (`ludy_kernel.org_external_link`)

Introduce a tenant-scoped binding table `ludy_kernel.org_external_link`:
- Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL`, `external_issuer text NOT NULL`, `external_org_id text NOT NULL`, `external_slug text`, `status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))`, `last_synced_at timestamptz NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`.
- Primary key: `PRIMARY KEY (org_id, id)` with tenant RLS via `ludy_kernel.apply_tenant_rls` (matching `AGENTS.md` tenancy rules).
- Global uniqueness constraint: `UNIQUE (external_issuer, external_org_id)` (enforced via a unique index so two tenants can never claim the same external organization from the same issuer).
- **Never match by mutable `slug`:**
  - Lookup always resolves by `(external_issuer, external_org_id)` where `external_issuer` is taken from the verified JWT `iss` claim (never from user input).
  - If an external organization is synced for the first time and its requested `slug` collides with an existing local Ludy organization that has no matching `(external_issuer, external_org_id)` row, Ludy NEVER links or attaches to that local organization. Instead, Ludy assigns a deterministic, collision-free slug suffix derived from a short hash of `(external_issuer, external_org_id)` (or fails closed if a deployment configures strict collision rejection), preventing slug-squatting and cross-tenant takeover.
- **Read-only slug lock in UI:** Organizations linked via `ludy_kernel.org_external_link` display a synced-organization badge and lock local slug editing in Settings so local edits cannot diverge from the external directory identity.

### 4. Fail-closed role mapping and finance/approval isolation

External role strings map deterministically and fail-closed onto `ludy_kernel.tenant_member.role`:
- `'owner'` -> `'owner'`
- `'admin'` -> `'admin'`
- `'member'` -> `'member'`
- Any other value (missing, empty, uppercase/unrecognized custom role, or future IdP role) -> `'viewer'` (least privilege).

Additional authorization invariants:
- External sync updates only the base `tenant_member.role`. It NEVER inserts or modifies rows in `ludy_kernel.role_assignment` (such as `finance.chief_accountant`, `finance.accountant`, `finance.entity_chief_accountant`, or `external_accountant`) and NEVER escalates approval or ledger-unlock permissions. Those specialized roles remain explicitly granted by an organization owner inside Ludy under R3 fresh-MFA checks (`packages/kernel/src/roles.ts`).
- Every create, link, metadata update, role change, or membership suspension executes inside `Runtime.execute('kernel.org.sync_external', ...)` and writes a structured `audit_event` recording `external_issuer`, `external_org_id`, before/after role, and sync trigger (`jwt` or `webhook`).

### 5. Retention-safe offboarding on external delete or revoke

Financial, ledger, e-invoice, and audit data in Vietnam are subject to a 10-year statutory retention period. Therefore:
- When a previously synced organization disappears from a user's verified JWT `organizations` list (for an issuer that manages that organization), Ludy suspends/revokes only that user's externally synced membership (with an `audit_event`) and never deletes tenant data.
- When an external `organization.deleted` webhook event arrives, Ludy marks `ludy_kernel.org_external_link.status = 'suspended'`, suspends externally managed memberships, and queues the standard tenant offboarding/read-only archive workflow.
- Ludy NEVER executes a hard `DELETE` or `CASCADE` wipe of financial tables, vouchers, ledgers, or `audit_event` rows in response to external sync events.

### 6. Optional signed webhook receiver port (private Cloud adapter boundary)

To support near-real-time updates (such as immediate revocation or organization deletion before a user's next JWT refresh) without coupling open-source core to any vendor:
- Define a vendor-neutral TypeScript port interface (`ExternalOrgWebhookVerifier` and `ExternalOrgWebhookEvent`) in `apps/kernel/src/` covering three canonical event types:
  - `organization.created`
  - `organization.updated`
  - `organization.deleted`
- By default, self-host registers a no-op/disabled port (`EXTERNAL_ORG_SYNC_MODE=off` returns `404` on the optional webhook route).
- A private Cloud layer adapter may supply a concrete verifier (HMAC or asymmetric signature verification, timestamp replay window, and event-ID idempotency key) that translates provider payloads into canonical `ExternalOrgWebhookEvent` objects and dispatches them into `Runtime.execute('kernel.org.sync_external', ...)`.

## Alternatives considered

1. **Match external organizations by `slug` directly on `ludy_kernel.tenant`:**
   - Rejected. Mutable slugs allow an attacker to pre-register a target company's slug in a shared deployment (slug-squatting) or rename an org to hijack another tenant. Immutable `(external_issuer, external_org_id)` eliminates this class of vulnerability.
2. **Pull organizations from a vendor-specific REST API during sign-in:**
   - Rejected. Couples AGPL core to a specific vendor, adds per-login latency and availability dependency on an external service, and violates `AGENTS.md` public-repo rules.
3. **Hard-delete the Ludy tenant on `organization.deleted`:**
   - Rejected. Violates 10-year Vietnamese accounting retention requirements and risks irreversible data loss from misconfigured external webhooks.
4. **Trust custom HTTP headers (`X-Org-Id`, `X-Org-Role`) set by an API gateway:**
   - Rejected. Violates defense-in-depth and breaks zero-trust verification inside `apps/kernel/src/auth.ts`; verified JWT signatures or signed webhook payloads are mandatory.

## Consequences

- **Benefits:**
  - Zero-friction organization provisioning and role synchronization for multi-app OIDC deployments and private Cloud layers.
  - Self-host (`docker compose up`) stays 100% standalone with `EXTERNAL_ORG_SYNC_MODE=off`.
  - Strong multi-tenant isolation, fail-closed privilege boundaries, full `audit_event` visibility, and statutory accounting retention compliance.
- **Tradeoffs:**
  - In `jwt`-only mode (without the optional webhook adapter), external revocations or role downgrades take effect on the user's next refreshed JWT and `me.get` call (bounded by IdP access token lifetime).
  - Linked organizations cannot freely rename their Ludy URL slug locally while synced, to avoid identity drift with the external directory.
