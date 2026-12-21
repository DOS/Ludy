# External OIDC/JWT Organization Sync Port (Implementation Plan)

> **Status: Proposed** - Companion build plan for [ADR-0068](../adr/0068-external-oidc-org-sync.md) (Vietnamese owner summary: [0068-external-oidc-org-sync.vi.md](../adr/0068-external-oidc-org-sync.vi.md)).
>
> Target milestone: `M3 Paid pilot` | Line: `line:platform` | Priority: `priority:P1` | Design issue: [#8026](https://github.com/DOS/Ludy/issues/8026)
> Builds on: [ADR-0007](../adr/0007-tenancy-and-context.md), [ADR-0028](../adr/0028-identity-sessions-and-revocation.md), [AGENTS.md](../../AGENTS.md), and [scope.md](../product/scope.md).

---

## 1. OPC & SME Gate Check ([scope.md](../product/scope.md))

| Gate | Assessment | How External OIDC/JWT Org Sync satisfies it |
| --- | --- | --- |
| **1. Fit** | Monthly+ onboarding & team-sync need for SMEs using a multi-app OIDC suite | Removes duplicate organization creation and manual teammate re-invitation when an SME already manages company membership in an external OIDC identity provider. |
| **2. Smallest slice & zero-setup default** | Works with defaults and zero setup | `EXTERNAL_ORG_SYNC_MODE=off` by default: `docker compose up` self-host remains 100% standalone with zero setup. Enabling `jwt` requires only setting one env var when the IdP emits standard `organizations` claims. |
| **3. AI part named** | Infrastructure/auth boundary (zero AI calls) | No AI coworker or model call runs on this path; core auth and org sync work 100% with AI off at 0 AI tokens. |
| **4. Human approval** | Strict human gate for finance and approval roles | External sync sets base `tenant_member.role` only (`owner`/`admin`/`member`/`viewer`). Specialized finance/approval roles (`finance.chief_accountant`, `finance.accountant`, etc.) still require explicit owner grant with R3 fresh MFA inside Ludy. |
| **5. Proportionate security** | Multi-tenant isolation, fail-closed mapping, 10-year retention | Verified JWT claims only (never unverified headers/cookies/extension tokens); immutable `(external_issuer, external_org_id)` binding (never slug matching); `Runtime.execute()` audit trail; suspension/offboarding without hard-deleting accounting records. |

---

## 2. Architecture & Trust Boundaries

1. **Self-host isolation (`EXTERNAL_ORG_SYNC_MODE=off`):**
   - Zero behavioral change to `createTokenVerifier`, `createAuthenticator`, `me.get`, or `kernel.org.create`.
   - Optional webhook endpoint is disabled (`404`) unless a private Cloud adapter explicitly registers a verifier.
2. **Verified JWT claims (`EXTERNAL_ORG_SYNC_MODE=jwt`):**
   - Parsed only inside `createTokenVerifier` (`apps/kernel/src/auth.ts`) after cryptographic signature, `iss`, `aud`, `exp`, `role`, and `issuedToOAuthClient` checks succeed.
   - Schema:
     ```ts
     export interface ExternalOrgClaim {
       id: string;     // immutable external_org_id (1..128 chars)
       name: string;   // display name (1..200 chars)
       slug: string;   // requested slug (normalized; never used as lookup key)
       role: string;   // mapped fail-closed: owner|admin|member -> same, else viewer
     }
     ```
   - Bounded to at most 50 entries per JWT; `active_org_id` is an optional string referencing one of the verified claims.
   - Never parsed or applied for extension tokens (`user.extension`).
3. **One write path (`Runtime.execute('kernel.org.sync_external', ...)`):**
   - All organization provisioning, linking, rename updates, membership creation, base-role updates, and membership suspensions execute inside a single audited kernel command.
   - Writes structured `audit_event` rows for every mutation.
4. **Optional signed webhook receiver port:**
   - Vendor-neutral interface (`ExternalOrgWebhookVerifier`) supporting canonical events `organization.created`, `organization.updated`, and `organization.deleted`.
   - Verifies provider signature + replay window + idempotency key before invoking `Runtime.execute('kernel.org.sync_external', ...)`.

---

## 3. Step-by-Step Build Plan

### Step 0: Invariant Pre-Registration (`shared-core`, protected paths)

Register 2-step `PENDING_*` invariant boundaries ahead of Steps 1-3 so `Invariant suite (from base)` stays green while Step 1 introduces the new table and command:
- Add `ludy_kernel.org_external_link` to the pending tenant-table / RLS / `org_purge` invariant allowlists in `apps/kernel/test/invariant/**` and `supabase/tests/database/_*.test.sql`.
- Register `kernel.org.sync_external` in command-audit / membership-mutation invariant expectations (confirming it writes `audit_event`, never mutates `role_assignment`, and never hard-deletes accounting tables).
- **Files touched:** `apps/kernel/test/invariant/**`, `supabase/tests/database/_*.test.sql`.
- **Acceptance criteria:**
  - `Invariant suite (from base)` and `ci` pass on `dev` with zero loosening of existing tenancy or finance invariants.
  - Platform PO shared-core review + independent security review completed.

### Step 1: Schema `ludy_kernel.org_external_link` + `Runtime.execute('kernel.org.sync_external')` (`shared-core`, protected paths)

- **Migration (`supabase/migrations/<14-digit UTC>_ludy_kernel_org_external_link.sql`):**
  - Idempotent DDL creating `ludy_kernel.org_external_link`:
    - `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant(id)`
    - `id uuid NOT NULL DEFAULT gen_random_uuid()`
    - `external_issuer text NOT NULL`
    - `external_org_id text NOT NULL`
    - `external_slug text`
    - `status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))`
    - `last_synced_at timestamptz NOT NULL DEFAULT now()`
    - `created_at timestamptz NOT NULL DEFAULT now()`
    - `updated_at timestamptz NOT NULL DEFAULT now()`
    - `PRIMARY KEY (org_id, id)`
    - `UNIQUE (external_issuer, external_org_id)`
  - Apply tenant RLS via `ludy_kernel.apply_tenant_rls('ludy_kernel', 'org_external_link')`.
  - Add `SECURITY DEFINER` helper functions (with `SET search_path = pg_catalog, pg_temp`, never `''`) for safe lookup by `(external_issuer, external_org_id)` and atomic provision-or-link under advisory/row lock so concurrent requests never create duplicate orgs.
  - Update `ludy_kernel.my_orgs` / `session_orgs` projection (or add `is_externally_synced boolean` + `external_org_id text`) so callers know whether an org is externally managed.
- **Command (`packages/kernel/src/identity.ts` or new `packages/kernel/src/external-org-sync.ts`):**
  - Implement `kernel.org.sync_external` via `defineCommand` and register it in `packages/kernel/src/commands.ts`:
    - **Immutable key lookup:** resolve strictly by `(external_issuer, external_org_id)`. Never attach to an unrelated local org by `slug`.
    - **Slug collision handling:** if a newly provisioned external org's normalized `slug` collides with an existing local org, deterministically append a short hash suffix derived from `sha256(external_issuer + '|' + external_org_id)` (or fail closed when strict collision mode is configured).
    - **Fail-closed role mapping:** `owner -> owner`, `admin -> admin`, `member -> member`, everything else -> `viewer`.
    - **Finance/approval isolation:** never touch `ludy_kernel.role_assignment` or approval presets.
    - **Retention-safe revoke/delete:** when a claim disappears for that issuer or `organization.deleted` is processed, suspend the user's externally managed membership (or mark `org_external_link.status = 'suspended'` and queue standard offboarding), writing `audit_event` rows and NEVER hard-deleting financial, ledger, invoice, or audit tables.
- **Tests (CI PostgreSQL 17 DB + invariant tests):**
  - Immutable `(external_issuer, external_org_id)` binding prevents slug-squatting takeover of an unrelated local org.
  - Concurrent sync calls are idempotent (no duplicate orgs or duplicate memberships).
  - Unknown external roles map to `viewer`; `role_assignment` rows are never auto-granted.
  - External delete/revoke suspends membership/link and leaves ledger + `audit_event` rows intact.
  - Every sync mutation emits an `audit_event` row.
  - Remove Step 0 `PENDING_*` entries once Step 1 lands.

### Step 2: `auth.ts` + `me.get` JIT Sync (`EXTERNAL_ORG_SYNC_MODE=off|jwt`) + Optional Webhook Port (`shared-core`, protected paths)

- **Config (`apps/kernel/src/config.ts`):**
  - Add `EXTERNAL_ORG_SYNC_MODE: z.enum(['off', 'jwt']).default('off')`.
- **Token Verifier (`apps/kernel/src/auth.ts`):**
  - Extend `VerifiedToken` and `AuthUser` with optional `externalOrgs?: readonly ExternalOrgClaim[]` and `activeExternalOrgId?: string | null`.
  - Parse `organizations` and `active_org_id` ONLY when `config.EXTERNAL_ORG_SYNC_MODE === 'jwt'`, after signature + `iss` + `aud` + `exp` + `issuedToOAuthClient` checks pass.
  - Strictly ignore/strip on extension tokens (`user.extension`) and never read unverified headers or cookies.
- **JIT Sync on `me.get` (`apps/kernel/src/rpc.ts`):**
  - When `config.EXTERNAL_ORG_SYNC_MODE === 'jwt'` and `context.user.issuer` + `context.user.externalOrgs` are present (and `!context.user.extension`), invoke `Runtime.execute('kernel.org.sync_external', ...)` before returning `sessionOrgs(...)`, and include `activeOrgId` (resolved from `activeExternalOrgId` via `org_external_link`) and `externallySynced: boolean` on each org summary in `@ludy/kernel-contract`.
  - When `EXTERNAL_ORG_SYNC_MODE === 'off'`, `me.get` runs unchanged with zero extra DB queries.
- **Optional Signed Webhook Receiver Port (`apps/kernel/src/external-org-webhook.ts` + `apps/kernel/src/http.ts`):**
  - Export vendor-neutral types `ExternalOrgWebhookEvent` (`organization.created` | `organization.updated` | `organization.deleted`) and `ExternalOrgWebhookVerifier`.
  - Mount optional route (e.g. `POST /api/internal/external-org/webhook`) that returns `404` when no verifier is injected (default self-host) and otherwise verifies signature + timestamp + idempotency key and dispatches to `Runtime.execute('kernel.org.sync_external', ...)`.
- **Tests (CI unit + DB + invariant tests):**
  - `EXTERNAL_ORG_SYNC_MODE=off` ignores `organizations` JWT claims completely and returns `404` on the webhook route.
  - `EXTERNAL_ORG_SYNC_MODE=jwt` syncs orgs on `me.get`, ignores unverified headers, refuses sync on extension tokens, and rejects tampered/replayed webhook signatures.

### Step 3: UI Synced-Org Badge, Read-Only Slug Lock & Playwright E2E

- **Contract & App UI (`packages/kernel-contract/src/schemas.ts`, `apps/app/src/routes/org-layout.tsx`, `apps/app/src/routes/settings/pages.tsx`):**
  - Expose `externallySynced: boolean` on the org summary returned by `me.get` and `org.get`.
  - Display a concise, accessible badge (e.g. "Đồng bộ từ hệ thống đăng nhập" / synced-org indicator) in organization switcher and Settings -> General for externally synced orgs.
  - Lock the organization `slug` input to read-only (with explanatory helper text) when `externallySynced === true`, and enforce the same guard server-side in `kernel.org.update` so API callers cannot mutate a synced org's slug either.
  - If `activeOrgId` is returned on `me.get` and the user has no local org selection in the URL, route cleanly to the active synced org.
- **Tests (CI Playwright E2E + WCAG 2.2 AA):**
  - Verify synced-org badge renders in light/dark mode and 360px mobile viewport with 44 px interactive targets.
  - Verify slug field is read-only for externally synced orgs and remains editable for locally created self-host orgs.
  - Verify full self-host flow works identically when `EXTERNAL_ORG_SYNC_MODE=off`.

---

## 4. Verification & Merge Bar

- Every implementation PR targets `dev` (`Refs #<issue>`) and passes CI typecheck, unit/DB/invariant tests, `oxlint`, `pnpm docs:check`, `gitleaks`, and `Migration order` (for Step 1).
- Steps 0, 1, and 2 touch protected paths and shared-core files (`supabase/migrations/`, `apps/kernel/src/auth.ts`, `apps/kernel/src/http.ts`, `packages/kernel/src/identity.ts`, invariant suites) and therefore require both Platform PO shared-core review and fresh-context flagship-tier independent security review before merge.

---

## 5. Operator Rollout: Pre-Linking Existing Tenants

`kernel.org.sync_external` resolves organizations strictly by the immutable `(external_issuer, external_org_id)` key and never attaches to an existing local tenant by mutable `slug`. If an environment already has local tenants that correspond to organizations in the external identity provider, pre-link them in `ludy_kernel.org_external_link` **before** enabling `EXTERNAL_ORG_SYNC_MODE=jwt` so the first verified JWT sync updates the existing tenant instead of provisioning a duplicate organization.

### Pre-link checklist (before enabling `jwt`)

1. Confirm the exact `external_issuer` string emitted in the IdP's verified JWT `iss` claim (this must match `AUTH_ISSUER` on the host) and each existing tenant's `org_id` in `ludy_kernel.tenant` alongside its immutable `external_org_id` and `external_slug` from the IdP.
2. Insert the immutable mapping row for each existing tenant inside a transaction using a privileged database role (idempotent on `(external_issuer, external_org_id)`):
   ```sql
   BEGIN;

   INSERT INTO ludy_kernel.org_external_link (
     org_id,
     external_issuer,
     external_org_id,
     external_slug,
     status
   )
   VALUES (
     '<existing-ludy-org-uuid>',
     '<idp-jwt-issuer>',
     '<immutable-external-org-id>',
     '<external-org-slug>',
     'active'
   )
   ON CONFLICT (external_issuer, external_org_id) DO NOTHING;

   COMMIT;
   ```
3. Verify every pre-linked tenant resolves to the intended `org_id` (confirm the returned `org_id` equals `<existing-ludy-org-uuid>`, since `ON CONFLICT ... DO NOTHING` skips rows if `(external_issuer, external_org_id)` is already linked to another tenant):
   ```sql
   SELECT *
   FROM ludy_kernel.external_org_lookup('<idp-jwt-issuer>', '<immutable-external-org-id>');
   ```
4. Enable `EXTERNAL_ORG_SYNC_MODE=jwt` on the target environment via the opt-in deploy workflow variables (`DEPLOY_EXTERNAL_ORG_SYNC_ENVIRONMENT=<beta|pilot>` and `DEPLOY_EXTERNAL_ORG_SYNC_MODE=jwt`, defined at the environment level only). To disable sync again, set `DEPLOY_EXTERNAL_ORG_SYNC_MODE=off` and redeploy (`deploy.sh rollback` only restores the `.env` backup immediately after the deploy that enabled `jwt`, and also rolls back the release).
