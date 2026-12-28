<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Vy Routines & Multi-Agent Coworker Orchestration (#13366)

- **Date:** 2026-12-28
- **Epic:** [DOS/Ludy#13366](https://github.com/DOS/Ludy/issues/13366) (`priority:P1`, `line:platform`, `kernel`, `web`)
- **Status:** Slice 0 Architecture & Delivery Plan (owner direction A1 & A2 approved on 2026-12-28)
- **Builds on:**
  - [vy-workspace-v2.md](./vy-workspace-v2.md) (3-column Vy Workspace v2 shell, `vy_activity_step`, right-hand Progress Timeline drawer, `#13271`, `#13278`, `#13279`)
  - [vy.md](./vy.md) (Vy product and technical plan, deterministic `TODAY_READS`, `today.weekly`, cross-app signals, MCP endpoint)
  - [ludy-cloud-dos-claw.md](./ludy-cloud-dos-claw.md) (RFC 7523 external agent client, coworker provisioning `#7278` / `#7289`, per-org coworker entitlements)
  - [ADR-0018](../adr/0018-untrusted-content.md) (tainted AI output), [ADR-0028](../adr/0028-identity-sessions-and-revocation.md) (sessions & revocation), [ADR-0029](../adr/0029-agents-positions-and-org-chart.md) (org-chart agents & risk tiers), [ADR-0049](../adr/0049-member-scoped-vy.md) (member-scoped Vy & `vy.use`), [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md) (Ludy is the gate; MCP + signed wake webhook)
  - [scope.md](../product/scope.md), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md) section 1.1
- **Runbooks referenced:** [mcp-wake-webhook.md](../runbooks/mcp-wake-webhook.md), [ludy-beta-dos-claw-stack.md](../runbooks/ludy-beta-dos-claw-stack.md)

---

## 1. Owner Decisions & OPC/SME AI-First Scope Gate

### 1.1 Owner Approvals (2026-12-28, Platform PO Interactive Popup)

1. **A1 (Parallel Execution Priority):** Execute Pillar 1 (**Ludy Flows**) and Pillar 2 (**Vy Routines & Multi-Agent Coworker Orchestration**, `#13366`) in parallel first, before Pillars 3 and 4.
2. **A2 (Safe-by-Default Guardrails):**
   - Scheduled recurring routines (daily, weekly, monthly, or custom cron in the routine's timezone, defaulting to `Asia/Ho_Chi_Minh`) can be activated from 5 zero-setup curated starters or drafted in plain Vietnamese through Vy (for example: `"Mỗi sáng thứ Hai 8h, nhờ Ly rà công nợ quá hạn + Dy rà deal kẹt trên 7 ngày, tổng hợp bảng đề xuất cho anh duyệt"`).
   - **R0/R1 internal actions** (deterministic cross-app reads, structured synthesis, internal review task creation via a dedicated routine command) run automatically on schedule.
   - **R2/R3 external, money, message, or spend actions** never execute autonomously on schedule; they stage Proposals grouped by routine run for human diff review and 1-click Batch Approval (preserving R3 step-up MFA, four-eyes, and `SINGLE_APPROVAL_COMMANDS` policies).

### 1.2 Single Conversational Interface Rule (DESIGN.md 1.1, Owner Decision 2026-12-12)

Per [DESIGN.md](../../DESIGN.md) section 1.1 and [AGENTS.md](../../AGENTS.md), **Vy (`gm`)** is both a coworker and an assistant ("trợ lý") and remains the **ONLY** user-facing conversational Q&A and task-dispatch interface across all Ludy apps:

- Users instruct Vy, create or edit routines through Vy Workspace v2 (`/$slug/vy`), and watch Vy coordinate hired operational coworkers (`Ly` finance/HR, `Dy` sales/CRM/Inbox, `Uy` marketing/social/ads; names always read from `COWORKER_ROSTER` in [coworkers.ts](../../packages/kernel-contract/src/coworkers.ts)).
- Operational coworkers (`Ly`, `Dy`, `Uy`) perform autonomous domain work and surface transparent delegation hops (`Vy -> Ly`, `Vy -> Dy`, `Vy -> Uy`), read summaries, and staged proposals inside Vy Workspace v2's Activity Timeline (`#13278`, `#13279`) and the Approvals inbox.
- **Hard UI ban:** No screen or drawer may add `"Hỏi Ly"`, `"Hỏi Dy"`, `"Hỏi Uy"` buttons, separate coworker chat drawers, or coworker chat switchers.

### 1.3 OPC/SME AI-First Scope Gate ([docs/product/scope.md](../product/scope.md))

| Gate Criterion | How Vy Routines Passes |
| :--- | :--- |
| **Monthly/weekly OPC & SME fit** | Solves the core weekly/daily cadence of every Vietnamese solo founder and SME owner: checking cash/receivables risk, catching stale deals, tracking ad/content pace, and clearing overdue team tasks without manually opening 5 apps. Enterprise multi-entity orchestration engines and arbitrary BPMN workflow trees stay out of scope. |
| **Smallest useful slice (zero setup)** | An owner enables any of the 5 curated starter routines in under 30 seconds with sensible defaults (`Asia/Ho_Chi_Minh`, Mon-Fri or Monday morning) and can immediately click `"Chạy thử ngay"` to inspect the delegation trace and grouped proposals. |
| **AI part named & AI-off guarantee** | Every model call runs strictly through `metered()` ([packages/agent/src/meter.ts](../../packages/agent/src/meter.ts)) using explicit `AI_FEATURES` keys (`vy.routine_synthesize`, `vy.routine_draft_parse`) inside `withAiScope`, gated by budgets and kill switches. When AI is off, `AI_BASE_URL` is unset, `global_kill_switch_on('ai')` is engaged, or budget is exhausted, deterministic counts, alerts, and template summaries still execute cleanly on schedule. Humans approve every money, message, and spend action. |
| **Open-core standalone guarantee** | `docker compose up` executes Vy Routines 100% standalone with pg-boss, Postgres RLS, deterministic domain reads, and optional `AI_BASE_URL` (zero DOS services required). When `AGENT_GATEWAY_URL` and a signed wake receiver are configured, DOS Claw wakes seamlessly through the existing MCP + HMAC-SHA256 webhook contract. |

---

## 2. Database Schema, RLS, Indexes & Lifecycle Hygiene

### 2.1 Existing Primitives Reused from `origin/dev`

An inspection of `origin/dev` confirms these foundations are already merged and live:

- **`ludy_kernel.vy_activity_step`** ([20270611090000_ludy_kernel_vy_activity_step.sql](../../supabase/migrations/20270611090000_ludy_kernel_vy_activity_step.sql), `#13278`): already exists with `PRIMARY KEY (org_id, id)`, `subject_type IN ('task', 'proposal', 'external_mcp_action')`, `vy_activity_step_parent_visibility` restrictive RLS, `vy_activity_step_cleanup_on_parent_delete()` trigger, and `lockVyActivityParent` / `assertSafeVyActivityDetail` / `safeInAppPath` helpers in [packages/kernel/src/vy-activity.ts](../../packages/kernel/src/vy-activity.ts).
- **`ludy_kernel.org_coworker_entitlement`** ([20270608080000_ludy_kernel_coworker_provision_roles.sql](../../supabase/migrations/20270608080000_ludy_kernel_coworker_provision_roles.sql), [20270610070000_ludy_kernel_coworker_billing_entitled.sql](../../supabase/migrations/20270610070000_ludy_kernel_coworker_billing_entitled.sql), `#7289`, `#12738` Slice 1D): already tracks 4 provisionable roles (`gm`, `finance`, `sales`, `marketing`), `status`, `billing_entitled`, `billing_disabled`, `external_agent_id`, `external_grant_id`, `external_grant_mode`, and `removal_pending`.
- **`ludy_kernel.agent_grant_wake` & `ludy_kernel.agent_wake_delivery`** ([mcp-wake-webhook.md](../runbooks/mcp-wake-webhook.md), [apps/kernel/src/mcp-wake-body.ts](../../apps/kernel/src/mcp-wake-body.ts)): already store per-grant wake targets (with `CredentialBroker`-sealed secrets) and fixed kernel wake events (`signal.fired`, `schedule.due`, `ping`, `meetings.minutes_published`, `projects.automation_wake`).
- **`ludy_kernel.proposal`** and **`kernel.proposal.approve_many`** ([packages/kernel/src/commands.ts](../../packages/kernel/src/commands.ts), [packages/kernel/src/approval.ts](../../packages/kernel/src/approval.ts)): already implement R3 step-up MFA checks, `APPROVAL_POLICY_VERSION` policies, P10 four-eyes, deterministic `bulkApproveOrder`, `SINGLE_APPROVAL_COMMANDS`, and savepoint-isolated `ctx.tryRun('kernel.proposal.approve', ...)`.
- **`ludy_kernel.tenant`** has no org-level `timezone` column; therefore `timezone` is stored explicitly on `ludy_kernel.vy_routine` defaulting to `'Asia/Ho_Chi_Minh'`.

### 2.2 Two-Step Protected-Path Landing (`Invariant suite (from base)`)

Because `Invariant suite (from base)` validates every table in `ludy_kernel` against the base branch's `rls-matrix.db.test.ts` (and `mcp-scope.db.test.ts` pins MCP tool catalogs and wake types):

1. **Slice 1 Step 0 PR (invariant pre-registration):** Pre-register `ludy_kernel.vy_routine`, `ludy_kernel.vy_routine_run`, and `ludy_kernel.vy_routine_run_proposal` in `PENDING_TABLES` + `ROW_FACTORIES` inside `apps/kernel/test/invariant/rls-matrix.db.test.ts` (plus any MCP catalog/wake invariant pre-registration in `mcp-scope.db.test.ts` / `mcp-wake.test.ts`, with independent flagship security review + green CI).
2. **Slice 1 Step 1 PR:** Land the idempotent forward migration (`supabase/migrations/<14-digit UTC>_ludy_kernel_vy_routines.sql`), graduate the 3 tables out of `PENDING_TABLES`, update `packages/db/src/schema.ts` and `packages/db/test/check-unions.db.test.ts`, and add `apps/kernel/test/invariant/vy-routines.db.test.ts`.

### 2.3 Table 1: `ludy_kernel.vy_routine`

Stores recurring routine definitions owned by an org member (respecting their live role, `vy.use`, and legal-entity scope).

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  owner_user_id uuid NULL,
  legal_entity_id uuid NULL,
  starter_key text NULL CHECK (
    starter_key IS NULL OR starter_key IN (
      'morning_executive_brief',
      'weekly_pipeline_stale_deals',
      'weekly_receivables_cash_risk',
      'weekly_content_campaign_pace',
      'weekly_teamwork_blockers'
    )
  ),
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 140),
  description text NOT NULL DEFAULT '' CHECK (pg_catalog.length(description) <= 500),
  instruction text NOT NULL CHECK (pg_catalog.length(instruction) BETWEEN 1 AND 2000),
  schedule_kind text NOT NULL CHECK (schedule_kind IN ('daily', 'weekly', 'monthly', 'cron')),
  schedule_cron text NOT NULL CHECK (pg_catalog.length(schedule_cron) BETWEEN 9 AND 80),
  timezone text NOT NULL DEFAULT 'Asia/Ho_Chi_Minh' CHECK (pg_catalog.length(timezone) BETWEEN 1 AND 64),
  coworker_plan jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(coworker_plan) = 'array'),
  unhired_policy text NOT NULL DEFAULT 'deterministic_fallback' CHECK (
    unhired_policy IN ('deterministic_fallback', 'skip_step', 'pause_routine')
  ),
  max_proposals_per_run integer NOT NULL DEFAULT 15 CHECK (max_proposals_per_run BETWEEN 1 AND 25),
  status text NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'paused', 'halted_permission', 'halted_kill_switch', 'archived')
  ),
  halt_reason_code text NULL CHECK (
    halt_reason_code IS NULL OR pg_catalog.length(halt_reason_code) BETWEEN 1 AND 64
  ),
  next_run_at timestamptz NULL,
  last_run_at timestamptz NULL,
  last_run_status text NULL CHECK (
    last_run_status IS NULL OR last_run_status IN (
      'queued', 'running', 'waiting_approval', 'completed', 'partial', 'failed', 'halted', 'skipped'
    )
  ),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, owner_user_id)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (owner_user_id),
  FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id) ON DELETE RESTRICT
);
```

**Why these exact FK actions (critical safety invariants):**
- **`owner_user_id` uses `ON DELETE SET NULL (owner_user_id)` + immediate halt trigger (never `RESTRICT`):** `kernel.member.remove` ([packages/kernel/src/commands.ts](../../packages/kernel/src/commands.ts)) and external org sync delete `tenant_member` rows directly. Using `RESTRICT` would block member offboarding; using column-targeted `ON DELETE SET NULL (owner_user_id)` paired with a `BEFORE DELETE` trigger on `ludy_kernel.tenant_member` (and proactive hooks in `kernel.member.remove`, `kernel.member.role.set`, and `kernel.member.permission.set`) immediately sets `status = 'halted_permission'`, `halt_reason_code = 'OWNER_REMOVED' | 'ROLE_DEMOTED' | 'VY_USE_REVOKED'`, and `next_run_at = NULL` inside the same transaction while preserving run audit history.
- **`legal_entity_id` uses `ON DELETE RESTRICT` (never `SET NULL`):** Under Ludy's `le_scope` model, `legal_entity_id IS NULL` means org-wide. `ON DELETE SET NULL` would silently widen a single-entity routine to org-wide if its entity were deleted. `ON DELETE RESTRICT` prevents silent scope widening (and stays `org_purge`-safe because `vy_routine` is purged in `v_kernel_first` ahead of `legal_entity`).

**Indexes & RLS on `vy_routine`:**
- `vy_routine_due_idx ON ludy_kernel.vy_routine (next_run_at ASC) WHERE status = 'active' AND owner_user_id IS NOT NULL AND next_run_at IS NOT NULL` (powers bounded worker sweep with zero full-table scans).
- `vy_routine_org_status_idx ON ludy_kernel.vy_routine (org_id, status, updated_at DESC)`.
- FK-supporting indexes: `vy_routine_owner_fk_idx (org_id, owner_user_id) WHERE owner_user_id IS NOT NULL` and `vy_routine_le_fk_idx (org_id, legal_entity_id) WHERE legal_entity_id IS NOT NULL`.
- `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine')`.
- **Restrictive policy `vy_routine_scope` (`AS RESTRICTIVE FOR ALL TO ludy_tenant`):**
  - Allows `ludy_kernel.ctx_actor_type() = 'system'` (so dedicated `Runtime.execute()` worker commands running in `enter_system_context` can advance `next_run_at`, record `last_run_*`, and halt routines when ownership or kill switches fail).
  - For user actors (`ctx_user_id()`):
    - `le_scope` check (fail-closed): when `legal_entity_id IS NOT NULL`, `ludy_kernel.ctx_le_scope()` MUST be non-empty and contain `legal_entity_id::text` (empty `ctx_le_scope()` = deny, never wildcard).
    - `SELECT`: allowed for `owner`/`admin`, for `owner_user_id = ctx_user_id()`, and for org-wide `LEDGER_APPROVE_PERMISSION` holders (`finance.chief_accountant`) on org-visible routines that have linked ledger proposals (see section 5.2).
    - `INSERT`/`UPDATE`/`DELETE`: allowed only for non-`viewer` roles (`owner`/`admin` or `owner_user_id = ctx_user_id()`, enforced both in command access and `WITH CHECK`); re-enabling a halted routine requires assigning a live non-null `owner_user_id` who holds `vy.use`.
- **Hard bounds enforced in `kernel.vy.routine.create` / `update`:** at most `20` non-archived routines per org; minimum schedule cadence `>= 60 minutes` (computed by a zero-dependency timezone-aware cron-next helper in `@ludy/kernel-contract` using `Intl.DateTimeFormat`, adding zero new npm packages to protected `package.json`).

### 2.4 Table 2: `ludy_kernel.vy_routine_run`

Records every scheduled or manual execution of a routine, with lease tracking for crash recovery and explicit source-scope isolation.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine_run (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  routine_id uuid NOT NULL,
  owner_user_id uuid NULL,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual_test', 'manual_run')),
  triggered_by_user_id uuid NULL,
  scheduled_for timestamptz NOT NULL,
  execution_mode text NOT NULL CHECK (
    execution_mode IN ('open_core_deterministic', 'open_core_metered_ai', 'dos_claw_wake')
  ),
  execution_owner text NOT NULL DEFAULT 'worker' CHECK (
    execution_owner IN ('worker', 'external_mcp')
  ),
  source_scope text NOT NULL DEFAULT 'org' CHECK (
    source_scope IN ('org', 'member_private')
  ),
  private_read boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'completed', 'partial', 'failed', 'halted', 'skipped')
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 10),
  lease_expires_at timestamptz NULL,
  wake_deadline_at timestamptz NULL,
  summary text NULL CHECK (summary IS NULL OR pg_catalog.length(summary) <= 4000),
  tainted boolean NOT NULL DEFAULT false,
  deterministic_counts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(deterministic_counts) = 'object'),
  ai_tokens_used integer NOT NULL DEFAULT 0 CHECK (ai_tokens_used >= 0),
  ai_cost_microusd bigint NOT NULL DEFAULT 0 CHECK (ai_cost_microusd >= 0),
  linked_task_id uuid NULL,
  external_wake_delivery_id uuid NULL,
  error_code text NULL CHECK (error_code IS NULL OR pg_catalog.length(error_code) BETWEEN 1 AND 64),
  started_at timestamptz NULL,
  finished_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, routine_id)
    REFERENCES ludy_kernel.vy_routine (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, linked_task_id)
    REFERENCES ludy_kernel.task (org_id, id) ON DELETE SET NULL (linked_task_id)
);
```

**Source-Scope Privacy & Wire Rules on `vy_routine_run`:**
- **Protecting historical run results against later scope/project removal:**
  - `deterministic_counts` stores **strictly aggregate counts and decimal-string currency totals** (zero record titles, zero private project names, zero customer PII).
  - `summary` stores aggregate grounded prose and validated in-app record IDs/deep links only (clicking any deep link re-checks live `private_project_scope` and `le_scope`).
  - Whenever a run reads any member-private or private-project source (`private_read = true`, `source_scope = 'member_private'`, mirroring `member_vy_result.private_read` in [ADR-0049](../adr/0049-member-scoped-vy.md)), restrictive RLS restricts `SELECT` on that `vy_routine_run` row (and its `vy_activity_step` rows) strictly to `owner_user_id = ctx_user_id()` (and auto-clears/hides private-project items if the member is later removed from that private project via a `private_project_ids uuid[]` re-check against `ludy_projects.project_visible` on read!).
- **Wire type for `ai_cost_microusd`:** Serialized strictly as a decimal/integer string on oRPC contracts (never raw JS floating-point arithmetic for monetary cost).

**Indexes & RLS on `vy_routine_run`:**
- **Scheduled idempotency unique index:** `CREATE UNIQUE INDEX IF NOT EXISTS vy_routine_run_schedule_slot_uq ON ludy_kernel.vy_routine_run (org_id, routine_id, scheduled_for) WHERE trigger_kind = 'scheduled'`.
- **Stuck-run / wake-deadline recovery index:** `vy_routine_run_active_lease_idx ON ludy_kernel.vy_routine_run (lease_expires_at ASC) WHERE status IN ('queued', 'running')`.
- `vy_routine_run_routine_recent_idx ON ludy_kernel.vy_routine_run (org_id, routine_id, created_at DESC)`.
- `vy_routine_run_org_recent_idx ON ludy_kernel.vy_routine_run (org_id, created_at DESC)`.
- FK-supporting partial index: `vy_routine_run_task_fk_idx (org_id, linked_task_id) WHERE linked_task_id IS NOT NULL`.
- `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine_run')`.
- Restrictive policy `vy_routine_run_parent_visibility`: allows `ctx_actor_type() = 'system'`; for users, requires parent `vy_routine` visibility under `vy_routine_scope` AND (when `private_read = true`) `owner_user_id = ctx_user_id()`.

### 2.5 Extending `ludy_kernel.vy_activity_step` (`#13278` / `#13279`)

Slice 1 extends the existing `ludy_kernel.vy_activity_step` table idempotently:

1. **Extend `subject_type` CHECK:** allow `'routine_run'` alongside `'task'`, `'proposal'`, and `'external_mcp_action'`.
2. **Add typed delegation columns (all nullable for full backwards compatibility):**
   - `delegated_from_coworker text NULL CHECK (delegated_from_coworker IS NULL OR delegated_from_coworker IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system'))`
   - `delegated_to_coworker text NULL CHECK (delegated_to_coworker IS NULL OR delegated_to_coworker IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system'))`
   - `delegation_status text NULL CHECK (delegation_status IS NULL OR delegation_status IN ('running', 'waiting_approval', 'completed', 'skipped_unhired', 'failed'))`
   - `records_read_count integer NULL CHECK (records_read_count IS NULL OR records_read_count >= 0)`
   - `token_cost integer NULL CHECK (token_cost IS NULL OR token_cost >= 0)`
3. **Update `vy_activity_step_parent_visibility` RLS policy:** add the fourth branch `(subject_type = 'routine_run' AND EXISTS (SELECT 1 FROM ludy_kernel.vy_routine_run r WHERE r.org_id = vy_activity_step.org_id AND r.id = vy_activity_step.subject_id))` (which automatically inherits `vy_routine_run`'s `le_scope` and `private_read` checks, and permits `ctx_actor_type() = 'system'` through `vy_routine_run_parent_visibility`).
4. **Update `vy_activity_step_cleanup_on_parent_delete()`:** allow `'routine_run'` in `TG_ARGV[0]` and attach an `AFTER DELETE` trigger on `ludy_kernel.vy_routine_run` so deleted runs never leave orphan steps.
5. **Update `lockVyActivityParent` and add `updateVyActivityStep` in [packages/kernel/src/vy-activity.ts](../../packages/kernel/src/vy-activity.ts):**
   - `lockVyActivityParent` adds `SELECT id FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2 FOR UPDATE`.
   - Delegation hops create one `coworker_handoff` step (`delegation_status = 'running'`) via `appendVyActivityStep` and finalize that exact step (`delegation_status = 'completed' | 'waiting_approval' | 'skipped_unhired' | 'failed'`, `records_read_count`, `token_cost`) via a parent-locked `updateVyActivityStep` helper so the Activity Timeline stays clean and single-row per hop.
6. **Zero-PII `detail` guarantee:** `detail` continues passing `assertSafeVyActivityDetail` (max 16 keys, strictly UUIDs, enum codes, numeric counts, booleans, and validated route-kind tokens; zero free text or PII).

### 2.6 Table 3: `ludy_kernel.vy_routine_run_proposal` (Run-Grouped Proposals)

Groups all proposals created during a routine run without modifying `ludy_kernel.proposal`'s column grants, triggers, or approval policies, while strictly obeying `AGENTS.md`'s `PRIMARY KEY (org_id, id)` tenancy rule:

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine_run_proposal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  routine_run_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  step_id uuid NULL,
  coworker_key text NOT NULL CHECK (coworker_key IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, routine_run_id, proposal_id),
  FOREIGN KEY (org_id, routine_run_id)
    REFERENCES ludy_kernel.vy_routine_run (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, step_id)
    REFERENCES ludy_kernel.vy_activity_step (org_id, id) ON DELETE SET NULL (step_id)
);
```

- **Indexes:** `vy_routine_run_proposal_proposal_fk_idx (org_id, proposal_id)` and `vy_routine_run_proposal_step_fk_idx (org_id, step_id) WHERE step_id IS NOT NULL` (the `UNIQUE (org_id, routine_run_id, proposal_id)` index covers run-level lookups).
- **Dual-parent restrictive RLS:** `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine_run_proposal')` plus a restrictive policy allowing `ctx_actor_type() = 'system'`, and for users requiring BOTH the parent `vy_routine_run` AND the linked `ludy_kernel.proposal` to be visible in the same transaction (preserving `le_scope` and routine ownership isolation).

### 2.7 Hot-Table Safety, Worker Definer, `org_purge`, Offboarding & PDPL Hygiene

- **Zero hot-table index changes:** No new index is added to `audit_event`, `outbox`, or `ludy_jobs`.
- **Worker-only due & recovery definers:**
  - `ludy_kernel.vy_routines_due(p_limit integer)` (`SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`, gated strictly on `pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') AND ctx_actor_type() IS NULL`, revoked from `PUBLIC`/`ludy_tenant`/`ludy_app`/`ludy_definer_tenant`/`anon`/`authenticated`), returning up to `LEAST(GREATEST(p_limit, 1), 100)` active routines with `owner_user_id IS NOT NULL AND next_run_at <= pg_catalog.now()` in active tenants.
  - `ludy_kernel.vy_routine_runs_reclaimable(p_limit integer)` (same `ludy_worker`-only guard), returning up to `50` orphaned `queued`/`running` runs whose `lease_expires_at <= pg_catalog.now()` OR Mode B runs whose `execution_owner = 'external_mcp' AND wake_deadline_at <= pg_catalog.now()`.
- **`ludy_kernel.org_purge`:** Restate `ludy_kernel.org_purge(integer)` verbatim from the latest base migration on `origin/dev` (`20270611130000_ludy_crm_help_center.sql`, rebased on `origin/dev` right before merge), adding `ludy_kernel.vy_routine_run_proposal`, `ludy_kernel.vy_routine_run`, and `ludy_kernel.vy_routine` to `v_kernel_first` ahead of `vy_activity_step`, `proposal`, `task`, `legal_entity`, and `tenant_member`, and register the migration in `apps/kernel/test/meetings-translation-isolation.test.ts`.
- **PDPL `personal-data` & Offboarding compliance:**
  - Classify `vy_routine.{name, description, instruction}` and `vy_routine_run.summary` in `packages/kernel/src/manifest.ts` (`pii`) and `PERSONAL_DATA_COLUMNS` (`packages/kernel/src/personal-data.ts`, `free_text`, `erase`) so `kernel.personal_data.erase` redacts free-text customer/employee identifiers in place, in addition to halting routines and nulling `triggered_by_user_id` on member erasure.
  - Update `packages/kernel/src/offboarding.ts` to export `vy_routine`, `vy_routine_run`, and `vy_routine_run_proposal` alongside `vy_activity_step` (preventing orphan `routine_run` steps in org exports).
  - Update `packages/db/src/schema.ts` and `packages/db/test/check-unions.db.test.ts` for all new CHECK-constrained columns.

---

## 3. Dual-Mode Execution Engine (Open-Core Standalone + Optional DOS Claw Wake)

Vy Routines works cleanly in **both** standalone open-core deployments (`docker compose up`, zero DOS services) and Ludy Cloud x DOS Claw deployments (`AGENT_GATEWAY_URL` configured).

```mermaid
flowchart TD
  Cron["pg-boss 1-min sweep: vy-routine-sweep (ludy_worker)"]
  Claim["System command: kernel.vy.routine.claim_tick / reclaim_stale (FOR UPDATE + unique slot + lease)"]
  Gate["Preflight Fail-Closed Gate: tenant active, owner live, vy.use, non-viewer, le_scope, org kill_switch"]
  Halt["System command: kernel.vy.routine.halt_system (halted_permission / halted_kill_switch)"]
  Det["Step 1: memberVyRuntime (enter_member_vy_context) Deterministic Non-MCP Domain Reads"]
  Mode{"Eligible for Mode B? (AGENT_GATEWAY_URL + org-wide + owner/admin + active wake)"}
  Wake["Mode B: Fixed kernel wake vy.routine_due (execution_owner=external_mcp, wake_deadline_at=10m)"]
  CasFallback["Deadline expired? Atomic CAS external_mcp -> worker (reject late MCP writes)"]
  OpenAI{"AI enabled, no AI kill switch, & AiMeter budget ok?"}
  Metered["Mode A1: Metered AI Synthesis via AI_BASE_URL (metered('vy.routine_synthesize'))"]
  DetOnly["Mode A2: Deterministic Template Digest (AI-off / budget-exhausted safe)"]
  Outputs["R0/R1 internal prep (kernel.task.create_from_routine_run + vy_activity_step) + R2/R3 Proposals"]
  UI["Vy Workspace v2 Activity Timeline + 1-Click Batch Approval Card"]

  Cron --> Claim --> Gate
  Gate -->|"Refused"| Halt
  Gate -->|"Allowed"| Det --> Mode
  Mode -->|"Yes"| Wake
  Wake -->|"Completed before deadline"| Outputs
  Wake -->|"Timeout / delivery failed"| CasFallback --> OpenAI
  Mode -->|"No"| OpenAI
  OpenAI -->|"Yes"| Metered --> Outputs
  OpenAI -->|"No"| DetOnly --> Outputs
  Outputs --> UI
```

### 3.1 Mode A: 100% Standalone Open-Core Execution (`docker compose up`)

1. **Scheduler, Single-Flight Claim & Crash Recovery (`apps/kernel/src/vy-routine-worker.ts`):**
   - Registered in `apps/kernel/src/worker.ts` and `apps/kernel/src/jobs-schema.ts` on pg-boss cron `VY_ROUTINE_SWEEP_CRON = '* * * * *'` (`expireInSeconds: 180`), processing at most `100` due routines per pass with at most `2` concurrent runs per org.
   - **Atomic claim (`kernel.vy.routine.claim_tick`, system actor via `Runtime.execute()`):** Locks the `vy_routine` row `FOR UPDATE SKIP LOCKED`, inserts the `vy_routine_run` row for `(org_id, routine_id, scheduled_for)` (idempotent via `vy_routine_run_schedule_slot_uq`), sets `lease_expires_at = now() + 15 minutes`, and advances `vy_routine.next_run_at` to the next future timestamp in `vy_routine.timezone` (never back-filling missed historical ticks).
   - **Crash / mid-run recovery (`kernel.vy.routine.reclaim_stale`):** Every tick also scans `vy_routine_runs_reclaimable(50)`. If a worker crashed while a run was `queued` or `running`, it reclaims the lease up to `attempt_count <= 3` (or marks `failed` with `WORKER_LEASE_EXPIRED` after 3 attempts). Re-execution is idempotent: `linked_task_id` and deterministic per-step idempotency checks (`vy_activity_step` / `vy_routine_run_proposal`) prevent duplicate tasks or duplicate proposals on retry.
2. **Fail-Closed Preflight Gate (runs before any read or model call):**
   - Re-checks in Postgres: tenant is `active`, `owner_user_id` is non-null and an active `tenant_member`, holds `vy.use` AND a non-`viewer` role, still has access to `legal_entity_id` (if set), and `ludy_kernel.kill_switch` with `scope = 'org'` is NOT engaged.
   - If membership, role, `vy.use`, or legal-entity scope fails: executes `kernel.vy.routine.halt_system`, setting `vy_routine.status = 'halted_permission'`, `next_run_at = NULL`, run `status = 'halted'`, writing an `audit_event`, and notifying org owners/admins.
   - If `ludy_kernel.kill_switch` (`scope = 'org'`) is engaged: executes `kernel.vy.routine.halt_system` with `status = 'halted_kill_switch'`.
3. **Owner-Scoped Deterministic Domain Reads via `memberVyRuntime` (Zero Impersonation Hacks, Zero MCP-Only Queries):**
   - Because `ludy_worker` does NOT hold `enter_context(uuid, uuid)`, Mode A enters the proven sealed background member context **`ludy_kernel.enter_member_vy_context(org_id, agent_id, run_id)`** via `memberVyRuntime` (mirroring `meetings.brief_daily` in `apps/kernel/src/meetings-brief-daily.ts` and registering `'vy.routine_run'` in `MEMBER_VY_FEATURES` with `systemStartable: true`).
   - Runs **strictly non-MCP member-accessible domain reads** under `owner_user_id`'s live RLS (`le_scope`, `private_project_scope`, `apps_off`): `kernel.today`, `kernel.today_weekly.figures`, `finance.today`, `finance.overview`, `crm.today`, `crm.sales_week.summary`, `social.today`, `ads.today`, `projects.today`, `kernel.signals.*`, plus thin non-MCP read wrappers over internal `finance` open-balances / cash-forecast helpers that enforce caller RLS (never invoking `finance.mcp.*` or `crm.mcp.*`, which enforce `companyGrantOnly()` / `ctx.actor.mcp` and stay reserved strictly for Mode B).
   - If any read touches a private project or member-private record, `vy_routine_run.private_read` is set to `true` (`source_scope = 'member_private'`).
   - All money totals stay `NUMERIC` / decimal strings via `decimal.js` (`@ludy/l10n-vn`).
4. **Optional Metered AI Synthesis (`packages/agent/src/vy-routine.ts`):**
   - Declares two new keys in `AI_FEATURES` ([packages/agent/src/meter.ts](../../packages/agent/src/meter.ts)):
     - `'vy.routine_synthesize': 'kernel'` (structured Vietnamese executive summary + prioritized action notes grounded strictly on deterministic read results).
     - `'vy.routine_draft_parse': 'kernel'` (converts a user's plain-Vietnamese routine instruction in Vy chat into a validated, previewable routine draft JSON; never saves without user click).
   - Runs strictly inside `withAiScope` + `metered()`. Output passes deterministic numeric grounding (`summaryNumbersOutside`, `#1237`) and stays marked `tainted = true`.
   - **AI-Off / Budget-Exhausted Guarantee:** When `global_kill_switch_on('ai')` is active, AI is disabled, `AI_BASE_URL` is unset, or `AiBudgetExhaustedError` is raised, the runner falls back cleanly to a deterministic Vietnamese template digest (`execution_mode = 'open_core_deterministic'`, `ai_tokens_used = 0`) so scheduled operational alerts and checks never stop working when AI is off (`AGENTS.md`).
5. **Safe-by-Default Guardrail Enforcement (A2) via Dedicated System Commands:**
   - **R0/R1 internal outputs:** Persists `vy_routine_run.summary` (`tainted = true` when AI-authored), records `vy_activity_step` rows via `kernel.vy.routine.record_step`, and creates an optional linked review task via a **dedicated internal command `kernel.task.create_from_routine_run`** (system actor; verifies run ownership and idempotency on `vy_routine_run.linked_task_id`, sets `source_ref: { type: 'vy.routine_run', id: runId }`, inherits `tainted = true`, never calling user-only `kernel.task.create`).
   - **R2/R3 external/money/spend actions:** Staged strictly as pending `ludy_kernel.proposal` rows via `Runtime.execute('kernel.proposal.request_system', ...)` using **explicitly registered `SYSTEM_PREPARERS`** (capped at `vy_routine.max_proposals_per_run <= 25`, mandatory `tainted: true`, attributed to system/agent authors so human approval is mandatory), linked via `ludy_kernel.vy_routine_run_proposal`, setting `vy_routine_run.status = 'waiting_approval'`.
   - **Scope discipline on `SYSTEM_PREPARERS`:** Existing `SYSTEM_PREPARERS` in `packages/kernel/src/commands.ts` supports `finance.voucher.record`, `crm.retainer.renewal_approve`, `email.reply.suppress_approved`, and `ads.campaign.launch`. Slice 1 starter routines stage ONLY commands present in `SYSTEM_PREPARERS` (with matching `POLICIES` in `approval.ts` and `ludy_kernel.approval_command_policy`) or R1 internal review tasks via `kernel.task.create_from_routine_run`; any new routine-specific proposal preparer (e.g., overdue AR follow-up or stale-deal reminder draft) must register its server-side preparer, `POLICIES` entry, `approval_command_policy` migration, and `APPROVAL_POLICY_VERSION` bump explicitly in the same PR.

### 3.2 Mode B: Optional DOS Claw Wake Dispatch (`AGENT_GATEWAY_URL` Configured)

Preserving [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), when `AGENT_GATEWAY_URL` is configured, `global_kill_switch_on('ai')` is off, AND the org has an active `gm` (`vy`) company grant with a live signed wake target in `ludy_kernel.agent_grant_wake`:

1. **Scope Compatibility Gate (Zero Privilege Escalation):**
   - Because company MCP grants execute under `grant.userId` (whole-org scope), Mode B wake dispatch is eligible **ONLY for org-wide (`legal_entity_id IS NULL`) routines owned by an `owner` or `admin`**. Legal-entity-scoped routines and non-admin member routines ALWAYS execute strictly in Mode A (`memberVyRuntime`), guaranteeing that a company grant can never widen a routine owner's rights.
2. **Fixed Kernel Wake Event `vy.routine_due` (NOT `mcp_wake_event_type`):**
   - `ludy_kernel.mcp_wake_event_type` is strictly for line-scoped events (`social.*`, `engage.*`, `ads.*`). Therefore `vy.routine_due` is implemented as a **fixed kernel wake event** following `projects.automation_wake` (`20270504160000_ludy_kernel_mcp_wake_projects_automation.sql`): updating `ludy_kernel.mcp_wake_body_ok`, `agent_wake_delivery_type_shape`, `agent_wake_delivery_body_fixed`, `agent_wake_delivery_line_body`, `ludy_kernel.mcp_wake_enqueue` (with company-grant check and rate limit), and `zEvent` / `FIXED_TYPES` in [apps/kernel/src/mcp-wake-body.ts](../../apps/kernel/src/mcp-wake-body.ts).
   - Zero-PII payload (pinned by `apps/kernel/test/invariant/mcp-wake.test.ts`):
     ```json
     {
       "type": "vy.routine_due",
       "data": {
         "routine_id": "<uuid>",
         "run_id": "<uuid>",
         "starter_kind": "morning_executive_brief | weekly_pipeline_stale_deals | weekly_receivables_cash_risk | weekly_content_campaign_pace | weekly_teamwork_blockers | custom",
         "scheduled_on": "YYYY-MM-DD"
       }
     }
     ```
   - Delivered via the existing HMAC-SHA256 outbound webhook (`Ludy-Signature`, 5-minute replay window, 24-hour `Ludy-Event-Id` deduplication).
3. **Single-Owner Execution Lease & Split-Brain Prevention on Fallback:**
   - When emitting `vy.routine_due`, `claim_tick` sets `execution_owner = 'external_mcp'` and `wake_deadline_at = now() + 10 minutes`.
   - The woken DOS Claw Vy agent authenticates to `PUBLIC_URL/mcp` under its company `agent_grant`, reads org data via existing MCP read tools (`ludy_signals`, `ludy_finance_overview`, `ludy_finance_open_balances`, `ludy_finance_cash_forecast`, `ludy_sales_week_summary`, etc.), records zero-PII delegation steps via a bounded MCP tool `ludy_routine_step_record` (max 12 steps/run, graduated in `apps/kernel/test/invariant/mcp-scope.db.test.ts` Step 0/1), submits R2/R3 proposals via existing `kernel.mcp.propose` (keeping `mcp_company_proposal`'s 1-row write seal untouched), and links each created proposal via a narrow scoped MCP command `kernel.mcp.routine_link_proposal` (verifying `proposal.requested_by_grant = grant_id`, `run.execution_owner = 'external_mcp'`, `run.status = 'running'`, and `now() <= run.wake_deadline_at`).
   - **Atomic Fallback CAS (zero duplicate proposals):** If `wake_deadline_at` expires without completion (whether the webhook failed OR returned `2xx` and the external agent stalled), `reclaim_stale` executes an atomic CAS `UPDATE ludy_kernel.vy_routine_run SET execution_owner = 'worker' WHERE org_id = $1 AND id = $2 AND execution_owner = 'external_mcp' AND status IN ('queued', 'running') AND wake_deadline_at <= now()`. Only after that CAS commits does Mode A run the deterministic/metered fallback; any late external MCP call (`ludy_routine_step_record` or `kernel.mcp.routine_link_proposal`) sees `execution_owner <> 'external_mcp'` and is refused with `ROUTINE_RUN_CLOSED`.

---

## 4. Multi-Coworker Orchestration & Delegation Trace Contract

### 4.1 Bounded Hub-and-Spoke Delegation Model (`Vy -> Ly / Dy / Uy`)

- **Hub-and-spoke topology (max depth = 1):** Only `Vy` (`gm`) dispatches work to domain coworkers (`Ly` `finance`, `Dy` `sales`, `Uy` `marketing`). Domain coworkers never recursively delegate to each other or spawn sub-routines.
- **Bounded plan:** Every `vy_routine.coworker_plan` array holds `1` to `6` typed step definitions validated by Zod:
  ```ts
  {
    stepKey: string;                    // e.g. 'ly_overdue_ar'
    coworkerKey: 'gm' | 'finance' | 'sales' | 'marketing';
    domainRead: RoutineDomainReadKey;   // closed allowlist of declared non-MCP / MCP reads
    proposalKind?: RoutineProposalKind; // optional allowlisted SYSTEM_PREPARERS or review-task action
  }
  ```
- **Transparent Trace on Every Hop:** For each step, the orchestrator records structured `ludy_kernel.vy_activity_step` rows (`subject_type = 'routine_run'`, `subject_id = runId`):
  1. `kind: 'started'`, `coworker_key: 'gm'`, `summary: 'Vy bắt đầu lịch chạy định kỳ'`
  2. Per coworker hop: `appendVyActivityStep` creates `kind: 'coworker_handoff'`, `delegated_from_coworker: 'gm'`, `delegated_to_coworker: 'finance' | 'sales' | 'marketing'`, `delegation_status: 'running'`, then parent-locked `updateVyActivityStep` finalizes it to `'completed' | 'waiting_approval' | 'skipped_unhired' | 'failed'` with `records_read_count`, `token_cost`, and zero-PII `detail` (`{ domain_read, proposal_count, deep_link_kind, deep_link_id }`).
  3. Per staged proposal: `kind: 'proposal_created'`, `coworker_key: <acting coworker>`, `detail: { proposal_id, risk_tier, batch_eligible }`.
  4. On human decision (whether via Batch Card OR individual Approvals Inbox): `kind: 'human_decision'`, `actor_type: 'user'`, `actor_id: <approver>`, `detail: { proposal_id, outcome }`.
  5. Final synthesis: `kind: 'completed'` (or `'checkpoint'` while proposals await approval).

### 4.2 Unified Readiness & Kill-Switch Decision Table

Before executing any run or non-`gm` hop (`finance` -> `Ly`, `sales` -> `Dy`, `marketing` -> `Uy`), the orchestrator applies ONE consistent decision table across Mode A and Mode B:

| Condition / State | Orchestrator Behavior | Timeline Step / Run Status |
| :--- | :--- | :--- |
| **`kill_switch` (`scope = 'org'`)** | Emergency automation stop: halts the entire scheduled routine immediately; zero reads, zero wakes, zero AI calls. | Run `status = 'halted'`, Routine `status = 'halted_kill_switch'`. |
| **`global_kill_switch_on('ai')`, AI off, `AI_BASE_URL` unset, or `AiBudgetExhaustedError`** | **AI-off deterministic mode** (`AGENTS.md`): skips all model calls and DOS Claw wakes, runs deterministic domain reads and template summary (`ai_tokens_used = 0`). | Run `execution_mode = 'open_core_deterministic'`, completes cleanly. |
| **`kill_switch` (`scope = 'module'` or `'agent'`)** | Blocks AI calls and coworker delegation for that specific module/agent; runs deterministic count fallback if `unhired_policy = 'deterministic_fallback'`, else halts hop/routine. | Hop `delegation_status = 'failed'`, `detail: { reason: 'kill_switch' }`. |
| **`active_ready`** (entitlement active + `billing_entitled = true` + app on + no kill switch) | Runs domain reads + coworker synthesis + stages allowlisted proposals attributed to that coworker (`Ly`/`Dy`/`Uy`). | `delegation_status = 'completed'` or `'waiting_approval'`, showing `Vy -> Ly` (etc.), records read, token cost, deep link. |
| **`unhired` / `disabled` / `billing_disabled`** | Controlled by `vy_routine.unhired_policy`:<br>- `deterministic_fallback` (default): Vy runs deterministic built-in counts/alerts for that app (zero paid coworker AI spend) and skips coworker-specific proposal drafting.<br>- `skip_step`: skips the hop cleanly.<br>- `pause_routine`: halts the run with `error_code = 'COWORKER_UNHIRED'`. | `delegation_status = 'skipped_unhired'`, clear Vietnamese explanation (e.g. `"Ly chưa được kích hoạt - Vy đã tổng hợp số liệu cơ bản tự động"`), with `/$slug/agents` link shown to `owner`/`admin` only. |
| **`app_disabled`** (`apps_off`) | Skips the hop cleanly without querying disabled tables. | `delegation_status = 'skipped_unhired'`, `detail: { reason: 'app_disabled' }`. |

### 4.3 Additive `vy-activity` Contract Extension (`#13279` Compatible)

Extend [packages/kernel-contract/src/vy-activity.ts](../../packages/kernel-contract/src/vy-activity.ts) and [packages/kernel/src/vy-activity.ts](../../packages/kernel/src/vy-activity.ts) additively so existing Vy Workspace v2 components require zero breaking rewrites:

- Add `'routine_run'` to `VY_ACTIVITY_SUBJECT_TYPES` and `VY_ACTIVITY_DETAIL_SUBJECT_TYPES`, and add a bounded `ACTIVITY_ROUTINE_RUN_LIMIT` (20 recent runs) branch inside `kernel.vy.activity.list` and `kernel.vy.activity.detail`.
- Add optional fields on `zVyTimelineStep`:
  - `delegatedFromCoworker?: CoworkerKey | null`
  - `delegatedToCoworker?: CoworkerKey | null`
  - `delegationStatus?: 'running' | 'waiting_approval' | 'completed' | 'skipped_unhired' | 'failed' | null`
  - `recordsReadCount?: number | null`
  - `tokenCost?: number | null`
  - `deepLink?: string | null` (validated server-side via `safeInAppPath` in `packages/kernel/src/vy-activity.ts` and client-side via `safeTodayHref`; never raw LLM URLs).
- Add optional `routineBatch?: VyRoutineRunProposalBatch | null` on `zVyActivityDetailResult` so clicking a `routine_run` item in the right-hand Activity rail opens the full delegation trace AND the grouped 1-click Batch Approval section inside `VyActivityDrawer`.

---

## 5. Add-On Coworker Provisioning Completion (`#7289`) & 1-Click Batch Approval API

### 5.1 Current `#7289` Baseline & Slice 2 Completion Scope

An audit of `origin/dev` shows that `#7289` (PR `#12709`, shipped in `v0.3.98`/`v0.3.99`) and `#12738` Slice 1D ([apps/kernel/src/billing-coworker-worker.ts](../../apps/kernel/src/billing-coworker-worker.ts)) **already landed**:
- Multi-role gateway provisioning sweep (`coworker_provision_due_roles` in [apps/kernel/src/coworker-provision-worker.ts](../../apps/kernel/src/coworker-provision-worker.ts)) for all 4 roles (`gm`/`vy`, `finance`/`ly`, `sales`/`dy`, `marketing`/`uy`).
- Gateway `grant_id` reconciliation (`reconcile_grant`), `coworker_agent_end` purge queue, and commercial `billing_entitled`/`billing_disabled` reconciliation.
- Admin 1-click enable/disable toggles for `Vy`, `Ly`, `Dy`, `Uy` on `/$slug/agents`.

**Slice 2 builds directly on this live baseline (zero duplication) to complete add-on coworker provisioning for multi-agent routines:**

1. **Unified Coworker Readiness Query (`kernel.coworker.readiness.list`):**
   - Single bounded read returning live status for `gm`, `finance`, `sales`, `marketing`: `{ coworkerKey, displayName, state: 'active_ready' | 'provisioning' | 'unhired' | 'billing_disabled' | 'kill_switched' | 'app_disabled', externalAgentProvisioned: boolean, externalGrantReady: boolean, wakeBound: boolean }`.
   - Consumed by the Vy Routine orchestrator before every hop AND by Vy Workspace v2's Routine Starter Gallery so users immediately see which coworkers are active vs unhired.
2. **Optional Zero-Touch Wake Target Auto-Registration (Strict Secret Boundary):**
   - Extend `ProvisionOrgDefaultResult` in [packages/agent/src/external-agent-port.ts](../../packages/agent/src/external-agent-port.ts) with optional `wakeUrl?: string | null` and `wakeSecret?: string | null` returned by the external gateway behind the existing `AGENT_GATEWAY_URL` switch.
   - **Plaintext secrets never enter kernel commands:** `sweepCoworkerProvisioning` in `apps/kernel/src/coworker-provision-worker.ts` (given `broker: CredentialBroker`) validates `wakeUrl` via `mcpWakeUrlProblem` + `assertWakeHostPublic`, validates `wakeSecret` format/entropy, seals it via `broker.seal(wakeSecret, { orgId, provider: MCP_WAKE_PROVIDER, externalAccountId: grantId })`, and calls a dedicated **system/worker-only** command/definer (`kernel.coworker.provision.bind_wake`).
   - That definer verifies `externalGrantId` is a valid UUID of an active `company` row in `ludy_kernel.agent_grant` for `org_id`, writes the sealed envelope into `ludy_kernel.agent_grant_wake` ONLY when no owner-configured wake target already exists (never overwriting manual owner configuration), and stays a safe no-op when gateway omits wake metadata or in standalone OSS mode. Verified strictly with fake-gateway tests.
3. **Deprovisioning & Entitlement Revocation Sync:**
   - When `kernel.coworker.entitlement.set` or `kernel.coworker.entitlement.reconcile` ([packages/kernel/src/coworker-chat.ts](../../packages/kernel/src/coworker-chat.ts)) disables an add-on coworker (`finance`, `sales`, `marketing`) or revokes `billing_entitled`, it calls an internal `ctx.run('kernel.vy.routine.halt_for_coworker', { coworkerKey })` command (respecting `coworker-chat.ts`'s declared `writes` allowlist) to transition any `pause_routine` routines naming that coworker immediately to `halted_permission` (`halt_reason_code = 'COWORKER_DISABLED'`), while `deterministic_fallback` routines automatically degrade on their next tick without calling the removed agent.

### 5.2 1-Click Batch Approval API (Zero-Bypass Preservation of R3 Step-Up & `SINGLE_APPROVAL_COMMANDS`)

Existing `kernel.proposal.approve_many` ([packages/kernel/src/commands.ts](../../packages/kernel/src/commands.ts)) enforces a critical security boundary: `SINGLE_APPROVAL_COMMANDS` (ad spend activation, e-invoice issuance, supplier payments, and `ENGAGE_PROPOSALS`) and anomaly-flagged proposals cannot be silently rubber-stamped in a blind bulk call.

Vy Routines preserves this boundary **100% intact** while delivering fast, low-friction 1-click batch approval for safe routine proposals:

1. **Read Query `vy.routine.run.proposals` (`packages/kernel/src/vy-routines.ts`):**
   - Input: `{ runId: uuid }`
   - Executes inside caller's RLS transaction (enforcing `vy_routine_run_proposal` dual-parent RLS + `le_scope`; org-wide `LEDGER_APPROVE_PERMISSION` holders can view org-scoped runs containing ledger proposals), returning up to `50` proposals grouped by `runId`:
     - `batchEligibleItems`: pending proposals NOT in `SINGLE_APPROVAL_COMMANDS` (for example, `finance.voucher.record`, `crm.retainer.renewal_approve`, `email.reply.suppress_approved`, and future non-spend batch-allowlisted proposals), with zero anomaly checks and zero failed deterministic checks, where `decideApproval(...)` permits the current user.
     - `singleReviewItems`: pending proposals in `SINGLE_APPROVAL_COMMANDS` or carrying an anomaly/warning check (each pre-hydrated with its compact diff preview, money totals as decimal strings, and `canApprove` decision).
     - `decidedItems`: already approved/rejected/expired proposals from the run.
     - `requiresStepUp`: boolean (true whenever any pending eligible item is R3).
2. **Batch Approve Command `kernel.proposal.approve_run_batch` (R3, `sideEffect: 'financial'`, `access: ['owner', 'admin']`, `permission: LEDGER_APPROVE_PERMISSION`):**
   - Input: `{ runId: uuid, items: Array<{ id: uuid, revision: number, acceptUnverifiedSignature?: boolean }> }` (1 to 50 unique items).
   - **Step 1 (Human & Step-Up Gate):** Rejects non-user actors (`FORBIDDEN`). Runtime enforces fresh R3 step-up MFA **once** before executing any item; a stale second factor aborts the entire batch with `STEP_UP_REQUIRED` so the UI triggers `StepUpDialog` once.
   - **Step 2 (Run Membership Verification):** Verifies every submitted `item.id` belongs to `(ctx.orgId, input.runId)` in `ludy_kernel.vy_routine_run_proposal` and is visible under caller RLS (prevents cross-run or unauthorized proposal injection).
   - **Step 3 (Zero-Bypass Execution):** Rejects any item in `SINGLE_APPROVAL_COMMANDS` or with an anomaly check (`outcome: 'refused', code: 'BULK_NOT_ALLOWED'`). Runs remaining items in deterministic `bulkApproveOrder` via nested `ctx.tryRun('kernel.proposal.approve', { id, revision, ... }, { recover: isBulkItemRefusal })`. Every item enforces its own P10 four-eyes, P12 role/permission, savepoint rollback on per-item refusal, and writes its own audit row linked via `parentCommandId`.
3. **Batch Reject Command `kernel.proposal.reject_run_batch` (R2, `access: ['owner', 'admin']`, `permission: LEDGER_APPROVE_PERMISSION`):**
   - Input: `{ runId: uuid, items: Array<{ id: uuid, revision: number }>, reason: string }` (1 to 50 items, bounded reason `<= 500` chars).
   - Verifies run membership in `vy_routine_run_proposal`, locks each pending proposal row `FOR UPDATE`, explicitly checks **`proposal.revision === item.revision`** (returning per-item refusal `STALE_REVISION` if edited concurrently so a user never rejects unseen edits!), and delegates to nested `ctx.tryRun('kernel.proposal.reject', { id: item.id, reason: input.reason })`.
4. **Unified Run-Status & Timeline Settlement Hook (Covers Batch AND Individual Decisions):**
   - A shared helper invoked at the end of `kernel.proposal.approve`, `kernel.proposal.reject`, and the proposal expiry sweep checks whether the settled `proposal_id` is linked in `ludy_kernel.vy_routine_run_proposal`.
   - If linked, it appends a `human_decision` (or `completed` on expiry) `vy_activity_step` on `subject_type = 'routine_run'` and transitions `vy_routine_run.status` from `'waiting_approval'` to `'completed'` as soon as zero pending proposals remain on that run (regardless of whether items were decided via the Routine Batch Card or the standard Approvals Inbox, and regardless of whether the approver is an `owner`, `admin`, or `member` chief accountant).
5. **UX for Single-Review Items in the Same Run:**
   - Inside the Routine Batch Approval Card, `batchEligibleItems` show one primary button (`"Duyệt nhanh N đề xuất"` -> `kernel.proposal.approve_run_batch`).
   - `singleReviewItems` appear directly underneath in a compact `"Cần xem & duyệt từng mục (M)"` list with inline diff preview and 1-tap `Duyệt` / `Sửa` / `Từ chối` buttons calling `kernel.proposal.approve` (reusing the same active 5-minute MFA step-up window so the owner never re-authenticates per item).
   - Any future graduation of a specific non-spend command out of `SINGLE_APPROVAL_COMMANDS` requires a separate ADR/owner decision and an `APPROVAL_POLICY_VERSION` bump.

---

## 6. Fail-Closed Security Threat Model & Six-Pillar Invariants

### 6.1 Threat Model Matrix

| Threat / Failure Mode | Concrete Fail-Closed Mitigation |
| :--- | :--- |
| **Routine owner removed from org, demoted to `viewer`, or loses `vy.use`** | `owner_user_id` FK uses `ON DELETE SET NULL (owner_user_id)` paired with a `tenant_member` delete trigger + proactive hooks in `kernel.member.{remove,role.set,permission.set}` that immediately set `status = 'halted_permission'`, `next_run_at = NULL`. Preflight also re-checks live membership, role, `vy.use`, and `legal_entity_id` before every run. Zero domain reads or AI calls execute after revocation. |
| **Legal-entity (`le_scope`) or private-project leakage (including historical runs)** | `legal_entity_id` FK uses `ON DELETE RESTRICT` (never silently widens to org-wide); `vy_routine_scope` checks `ctx_le_scope()` fail-closed (empty = deny). Mode A runs inside `enter_member_vy_context` (`memberVyRuntime`). Mode B is restricted strictly to org-wide (`legal_entity_id IS NULL`) routines owned by `owner`/`admin`. Runs touching private projects set `private_read = true` (`source_scope = 'member_private'`), restricting reads strictly to `owner_user_id = ctx_user_id()`, with zero record titles in `deterministic_counts`. |
| **Kill switch tripped (global AI, org, module, or agent)** | Unified table (§4.2): `kill_switch` (`scope = 'org'`) halts scheduled routines fail-closed (`halted_kill_switch`); `global_kill_switch_on('ai')` disables AI/wakes while preserving deterministic counts (`open_core_deterministic`); `module`/`agent` switches block that specific hop's AI/delegation. |
| **Split-brain duplicate execution on Mode B wake timeout** | `vy_routine_run` tracks `execution_owner` (`'worker' | 'external_mcp'`) and `wake_deadline_at` (10 min). Worker fallback executes ONLY after an atomic CAS flips `execution_owner` to `'worker'`; late MCP step/proposal calls are rejected with `ROUTINE_RUN_CLOSED`. |
| **Prompt injection or natural-language routine creation bypassing human review** | Model inputs carry structured facts/IDs; outputs pass closed Zod schemas + `summaryNumbersOutside` and stay `tainted = true` (`ADR-0018`). Routines can only call `kernel.task.create_from_routine_run` or registered `SYSTEM_PREPARERS`. Natural-language drafts (`vy.routine_draft_parse`) render a preview card requiring explicit human `"Lưu & Bật lịch"` confirmation. |
| **Runaway schedules, duplicate ticks, or AI cost spikes** | Hard bounds: `<= 20` active routines/org, cadence `>= 60 min`, `<= 6` steps/routine, `<= 25` proposals/run, `<= 2` concurrent runs/org, unique slot constraint `(org_id, routine_id, scheduled_for)`, bounded reclaim (`<= 3` attempts), and mandatory `AiMeter.admit()` reservation before every model call. |
| **Batch approval/rejection weakening R3 MFA, four-eyes, revision safety, or single-approval guardrails** | `kernel.proposal.approve_run_batch` checks R3 step-up once upfront, verifies `vy_routine_run_proposal` membership, preserves `SINGLE_APPROVAL_COMMANDS` and anomaly refusals (`BULK_NOT_ALLOWED`), and delegates via nested `kernel.proposal.approve` (P10 four-eyes + P12 roles + per-item audit). `reject_run_batch` checks `proposal.revision === item.revision` under `FOR UPDATE` lock before rejecting. |
| **Cross-tenant leakage, plaintext wake secrets, or PII exfiltration** | `PRIMARY KEY (org_id, id)` + `apply_tenant_rls` on all 3 tables; `vy.routine_due` fixed wake body carries strictly UUIDs, closed enum, and date (`mcp-wake.test.ts`); `vy_activity_step.detail` passes `assertSafeVyActivityDetail`; optional gateway `wakeSecret` is sealed via `CredentialBroker` in `apps/kernel` before reaching SQL; free-text columns registered in `PERSONAL_DATA_COLUMNS` for PDPL erasure. |

### 6.2 Six-Pillar Engineering Checklist (Applied Across Slices 1 to 3)

1. **Correctness:** One write path (`Runtime.execute()` for every routine CRUD, claim/reclaim, delegation step, internal task creation, and batch approval/rejection); deterministic `bulkApproveOrder` and parent-first `FOR UPDATE` locking; unique scheduled slot index + atomic lease recovery.
2. **Security & Authorization:** Fail-closed live member/role/`vy.use`/`le_scope` re-checks; `memberVyRuntime` sealed context (no `enter_context` impersonation); tainted AI output (`ADR-0018`); zero bypass of `SINGLE_APPROVAL_COMMANDS`, P10 four-eyes, or R3 step-up MFA; unified kill-switch table.
3. **Tenancy:** `org_id`, `PRIMARY KEY (org_id, id)`, `apply_tenant_rls`, restrictive `le_scope` and dual-parent visibility policies, `org_purge` + `offboarding.ts` + PDPL `personal-data` in-place redaction, synchronous client state reset on org `slug` switch.
4. **Money:** All amounts remain `NUMERIC` in SQL and decimal strings on the wire (`decimal.js` / `@ludy/l10n-vn`), including `ai_cost_microusd` serialized as string, rendered with `tabular-nums`; humans approve every financial/spend proposal.
5. **Performance:** Bounded queries (`<= 100` due routines per sweep, `<= 50` reclaimable runs, `<= 50` proposals per run batch, `<= 100` timeline steps, `<= 20` recent runs in `vy.activity.list`), zero N+1 joins, zero new indexes on hot tables (`audit_event`, `outbox`, `ludy_jobs`), lazy-loaded proposal preview cards in Vy Workspace v2.
6. **Accessibility (WCAG 2.2 AA):** Full keyboard navigation across Routines list, Starter Gallery, Delegation Timeline, and Batch Approval cards; `aria-live="polite"` status announcements; explicit Vietnamese status text paired with icons/badges; `>= 44px` (`PHONE_TARGET`) tap targets verified at `1440px` and `375px` in Light and Dark themes.

---

## 7. Five Curated Starter Routines (Zero Setup)

Each starter is pre-defined in `@ludy/kernel-contract` (`VY_ROUTINE_STARTERS`) so an owner activates it in 1 click with sensible defaults (`Asia/Ho_Chi_Minh`) and can customize the time or pause/test-run immediately:

| # | `starter_key` | Vietnamese Display Name | Default Schedule (`Asia/Ho_Chi_Minh`) | Coworker Flow | Mode A Non-MCP Domain Reads (Mode B MCP Equivalents) | Internal R0/R1 Output | Staged Proposals (Human Approval) | Unhired / AI-Off Fallback |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | `morning_executive_brief` | **Điểm tin điều hành & rà việc quá hạn sáng** | Mon-Fri 08:00 (`0 8 * * 1-5`) | `Vy -> Ly` + `Vy -> Dy` | `kernel.today`, `kernel.signals.*`, `finance.today`, `crm.today` (Mode B: `ludy_signals`, `ludy_finance_overview`) | Daily cross-app executive brief on `vy_routine_run` + optional linked priority task (`kernel.task.create_from_routine_run`) | Links existing pending proposals from today's signals; zero unauthorized R2/R3 writes | Deterministic counts/alerts template; `skipped_unhired` badge if `Ly`/`Dy` off |
| **2** | `weekly_pipeline_stale_deals` | **Rà soát cơ hội & deal kẹt hàng tuần** | Mon 08:30 (`30 8 * * 1`) | `Vy -> Dy` | `crm.sales_week.summary`, `crm.today`, `kernel.signals.deal_without_invoice` (Mode B: `ludy_sales_week_summary`) | Weekly stale-deal (>7d) summary & linked CRM review task (`kernel.task.create_from_routine_run`) | Stages existing allowlisted `crm.retainer.renewal_approve` (batch-eligible) when due; Mode B DOS Claw may stage `ENGAGE_PROPOSALS` (single-review diff cards) | Deterministic stale-deal count & validated deep links to CRM Deals |
| **3** | `weekly_receivables_cash_risk` | **Rà công nợ quá hạn & rủi ro dòng tiền** | Mon 08:15 (`15 8 * * 1`) | `Vy -> Ly` | `finance.today`, `finance.overview`, internal non-MCP open-balances & cash-forecast read wrappers, `kernel.signals.receivable_with_open_deal`, `kernel.signals.supplier_bank_changed` (Mode B: `ludy_finance_open_balances`, `ludy_finance_cash_forecast`) | Overdue AR aging & 30/60/90d cash-dip summary (decimal strings) + linked AR follow-up task | Links pending `finance.voucher.record` (batch-eligible) or supplier-risk alerts (`SINGLE_APPROVAL_COMMANDS`); never auto-sends reminders or pays suppliers | Deterministic aging totals & cash-dip flags (zero model calls) |
| **4** | `weekly_content_campaign_pace` | **Kiểm tra nhịp nội dung & ngân sách quảng cáo** | Mon 09:00 (`0 9 * * 1`) | `Vy -> Uy` | `social.today`, `ads.today` (owner/admin only) | Weekly publishing queue health & ad spend pace brief + linked content refill task | Stages allowlisted `email.reply.suppress_approved` if queued; any ad spend/pause proposals stay single-review R3 (`SINGLE_APPROVAL_COMMANDS`) | Deterministic queue-low & spend-pace flags; skipped cleanly if `social`/`ads` off |
| **5** | `weekly_teamwork_blockers` | **Tổng hợp việc trễ hạn & điểm nghẽn nhóm** | Mon 08:00 (`0 8 * * 1`) | `Vy` (`gm`) | `projects.today`, `kernel.today_weekly.figures` (owner live RLS; marks `private_read = true` if private projects included) | Weekly overdue/blocked tasks digest + prioritized Monday checklist task | R0/R1 internal digest & linked follow-up task (zero external messages or spend) | 100% deterministic task counts & validated deep links to Projects |

---

## 8. Crisp Vertical Delivery Slices & Verification Plan

Every slice follows **one issue = one worktree = one PR** targeting `dev` with `Refs #13366`, full Six-Pillar `## Acceptance`, and D-041 dual pre-PR review on protected-path changes.

### Slice 0 (This PR): Architecture & Delivery Plan (`docs/plan/vy-routines.md`)
- **Deliverable:** Approved architecture, exact schema, dual-mode execution contract, delegation trace extension, `#7289` follow-through, batch approval design, threat model, 5 starters, and vertical slices.
- **Verification:** `pnpm docs:check`, fresh-context `research` review + local `codex review` (D-041), green `Docs check` CI.

### Slice 1: Routine Schema, Scheduler, Orchestration Kernel & Invariants
- **Step 0 PR (Protected-Path Pre-Registration):** Pre-register `vy_routine`, `vy_routine_run`, `vy_routine_run_proposal` in `PENDING_TABLES` + `ROW_FACTORIES` inside `apps/kernel/test/invariant/rls-matrix.db.test.ts` (and `mcp-scope.db.test.ts` / `mcp-wake.test.ts` pre-registration for `vy.routine_due` and Mode B routine MCP tools).
- **Step 1 PR (Kernel + Worker + Invariants):**
  - **Migration:** `supabase/migrations/<14-digit UTC>_ludy_kernel_vy_routines.sql` creating `vy_routine`, `vy_routine_run`, `vy_routine_run_proposal` (`PRIMARY KEY (org_id, id)`), `tenant_member` halt trigger, extending `vy_activity_step` (`'routine_run'` + delegation columns + RLS + cleanup trigger), adding `vy_routines_due` & `vy_routine_runs_reclaimable`, adding fixed kernel wake `vy.routine_due` (`mcp_wake_body_ok` + `agent_wake_delivery_*` + `mcp_wake_enqueue`), and restating `org_purge` from `20270611130000_ludy_crm_help_center.sql`.
  - **DB & Hygiene:** `packages/db/src/schema.ts`, `packages/db/test/check-unions.db.test.ts`, `packages/kernel/src/manifest.ts`, `packages/kernel/src/personal-data.ts`, `packages/kernel/src/offboarding.ts`, and `apps/kernel/test/meetings-translation-isolation.test.ts`.
  - **Contracts & Kernel:** `packages/kernel-contract/src/vy-routines.ts` (including zero-dependency timezone cron-next helper), additive updates to `packages/kernel-contract/src/vy-activity.ts`, `packages/kernel/src/vy-routines.ts` (`kernel.vy.routine.{create,update,set_status,delete,run_now,claim_tick,reclaim_stale,record_step,finish_run,halt_system}`, `kernel.task.create_from_routine_run`, `vy.routine.{list,get,runs,run_detail}`), `packages/kernel/src/vy-activity.ts` (`lockVyActivityParent`, `updateVyActivityStep`, bounded `ACTIVITY_ROUTINE_RUN_LIMIT`), plus proactive halt hooks in `kernel.member.{remove,role.set,permission.set}`.
  - **AI & Worker:** `packages/agent/src/vy-routine.ts` + `AI_FEATURES` keys (`vy.routine_synthesize`, `vy.routine_draft_parse`), `MEMBER_VY_FEATURES` entry (`vy.routine_run`, `systemStartable: true`), `apps/kernel/src/vy-routine-worker.ts` (pg-boss cron sweep, crash recovery, Mode A `memberVyRuntime` deterministic/metered runner, Mode B `vy.routine_due` fixed wake dispatch + CAS fallback in `mcp-wake-body.ts`), wired into `apps/kernel/src/worker.ts`, `apps/kernel/src/jobs-schema.ts`, and `apps/kernel/src/rpc.ts`.
  - **Invariants & Tests:** `apps/kernel/test/invariant/vy-routines.db.test.ts` (cross-org RLS, member removal/demotion/`vy.use` revocation fail-closed, `le_scope` + `ON DELETE RESTRICT`, `private_read` isolation, unified kill-switch table, AI-off deterministic execution, Mode B scope gate & atomic CAS fallback, `vy.routine_due` zero-PII wake body, `org_purge`, PDPL in-place erasure).
- **Acceptance:** Scheduled and `"Chạy thử ngay"` runs execute end-to-end in standalone mode with zero DOS services, record `Vy -> Ly / Dy / Uy` delegation steps in `vy_activity_step`, emit zero-PII `vy.routine_due` fixed wakes when configured, and fail closed on every revocation/kill-switch/budget condition.

### Slice 2: Add-On Coworker Provisioning Completion (`#7289` Follow-Through) & Batch Approval API
- **Backend & Contracts:**
  - `kernel.coworker.readiness.list` query + deprovisioning sync in `packages/kernel/src/coworker-chat.ts` (invoking `ctx.run('kernel.vy.routine.halt_for_coworker', ...)` when an add-on coworker is disabled/revoked).
  - Optional `wakeUrl` / `wakeSecret` auto-binding in `packages/agent/src/external-agent-port.ts`, `packages/agent/src/external-agent-http.ts`, and `apps/kernel/src/coworker-provision-worker.ts` (passing `broker: CredentialBroker`, validating `assertWakeHostPublic`, sealing secret before calling worker-only `kernel.coworker.provision.bind_wake`, safe no-op when omitted, fake-gateway tests only).
  - `kernel.proposal.approve_run_batch`, `kernel.proposal.reject_run_batch` (with locked `revision` check), `vy.routine.run.proposals`, and shared settlement hook in `kernel.proposal.{approve,reject}` + expiry sweep to reconcile `vy_routine_run.status` and append `human_decision` steps on `routine_run`.
- **Invariants & Tests:** `apps/kernel/test/invariant/vy-routine-batch-approve.db.test.ts` (R3 step-up MFA required once, P10 four-eyes, P12 role/permission including `chief_accountant` visibility, `SINGLE_APPROVAL_COMMANDS` & anomaly refusal `BULK_NOT_ALLOWED`, cross-run proposal ID injection refused, `STALE_REVISION` refusal on concurrent edit in `reject_run_batch`, single-item settlement updating `vy_routine_run.status`, savepoint partial refusal, per-item audit linkage) + fake-gateway provisioning/wake-binding tests.
- **Acceptance:** Provisioning/deprovisioning `ly`/`dy`/`uy` stays synchronized with routine orchestration; batch-eligible proposals from a routine run approve or reject in 1 click while preserving every R3 step-up, four-eyes, revision, and single-approval invariant.

### Slice 3: Vy Workspace Routines, Delegation Trace & Batch Approval UI (`apps/app`)
- **Frontend Components (`apps/app/src/routes/vy-workspace.tsx` & `apps/app/src/components/vy/`):**
  - **Routines Panel / Tab inside Vy Workspace v2** (linked from Left Vy Sidebar `"Lịch chạy định kỳ"` without leaving `/$slug/vy`): list of active/paused/halted routines with status pills, next run time in org timezone, 1-click pause/resume, and `"Chạy thử ngay"`.
  - **Curated Starter Gallery (5 Starters):** 1-click activation (< 30 seconds) displaying live coworker readiness badges (`Vy`, `Ly`, `Dy`, `Uy` active vs unhired fallback note, `/$slug/agents` activation link gated strictly to `owner`/`admin`, zero `"Hỏi <name>"` buttons).
  - **Natural-Language Routine Draft Preview Card in Vy Chat:** Parses plain-Vietnamese schedule requests via `vy.routine_draft_parse` into a `ProposalSurface` preview showing schedule, coworkers, and guardrail summary before explicit `"Lưu & Bật lịch"` confirmation.
  - **Multi-Coworker Delegation Timeline (`vy-progress-timeline.tsx` & `vy-activity-drawer.tsx`):** Visually renders `Vy -> Ly`, `Vy -> Dy`, `Vy -> Uy` delegation hops with status pills (`Đang chạy`, `Chờ duyệt`, `Hoàn thành`, `Chưa bật đồng nghiệp`), records read count, AI token cost, and validated deep links (`safeTodayHref`).
  - **1-Click Routine Batch Approval Card (`vy-routine-batch-card.tsx`):** Groups run proposals into `"Duyệt nhanh cả nhóm"` (`kernel.proposal.approve_run_batch` + `StepUpDialog` for R3) and `"Cần xem & duyệt từng mục"` (inline diff preview + 1-tap `Duyệt`/`Sửa`/`Từ chối` for `SINGLE_APPROVAL_COMMANDS`), plus 1-click `"Từ chối cả nhóm"`.
- **Verification & Visual QA:** Component tests (`vy-routines.test.tsx`, `vy-activity-drawer.test.tsx`), Vietnamese & English i18n keys (`vi.json`, `en.json`), and browser visual/a11y verification at `1440px` and `375px` in Light & Dark modes (`>= 44px` tap targets, zero horizontal overflow, full keyboard navigation).
