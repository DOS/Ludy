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
   - **R0/R1 internal actions** (deterministic cross-app reads, structured synthesis, internal tagging, follow-up task creation) run automatically on schedule.
   - **R2/R3 external, money, message, or spend actions** never execute autonomously on schedule; they stage Proposals grouped by routine run for human diff review and 1-click Batch Approval (preserving R3 step-up MFA, four-eyes, and single-approval policies).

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
| **AI part named & AI-off guarantee** | Every model call runs strictly through `metered()` (`packages/agent/src/meter.ts`) using explicit `AI_FEATURES` keys (`vy.routine_synthesize`, `vy.routine_draft_parse`) inside `withAiScope`, gated by budgets and all 4 kill-switch scopes. When AI is off, `AI_BASE_URL` is unset, or budget is exhausted, deterministic counts, alerts, and template summaries still execute cleanly on schedule. Humans approve every money, message, and spend action. |
| **Open-core standalone guarantee** | `docker compose up` executes Vy Routines 100% standalone with pg-boss, Postgres RLS, deterministic domain reads, and optional `AI_BASE_URL` (zero DOS services required). When `AGENT_GATEWAY_URL` and a signed wake receiver are configured, DOS Claw wakes seamlessly through the existing MCP + HMAC-SHA256 webhook contract. |

---

## 2. Database Schema, RLS, Indexes & Lifecycle Hygiene

### 2.1 Existing Primitives Reused from `origin/dev`

An inspection of `origin/dev` confirms these foundations are already merged and live:

- **`ludy_kernel.vy_activity_step`** ([20270611090000_ludy_kernel_vy_activity_step.sql](../../supabase/migrations/20270611090000_ludy_kernel_vy_activity_step.sql), `#13278`): already exists with `PRIMARY KEY (org_id, id)`, `subject_type IN ('task', 'proposal', 'external_mcp_action')`, `vy_activity_step_parent_visibility` restrictive RLS, `vy_activity_step_cleanup_on_parent_delete()` trigger, and `lockVyActivityParent` / `assertSafeVyActivityDetail` helpers in [packages/kernel/src/vy-activity.ts](../../packages/kernel/src/vy-activity.ts).
- **`ludy_kernel.org_coworker_entitlement`** ([20270608080000_ludy_kernel_coworker_provision_roles.sql](../../supabase/migrations/20270608080000_ludy_kernel_coworker_provision_roles.sql), [20270610070000_ludy_kernel_coworker_billing_entitled.sql](../../supabase/migrations/20270610070000_ludy_kernel_coworker_billing_entitled.sql), `#7289`, `#12738` Slice 1D): already tracks 4 provisionable roles (`gm`, `finance`, `sales`, `marketing`), `status`, `billing_entitled`, `billing_disabled`, `external_agent_id`, `external_grant_id`, `external_grant_mode`, and `removal_pending`.
- **`ludy_kernel.proposal`** and **`kernel.proposal.approve_many`** ([packages/kernel/src/commands.ts](../../packages/kernel/src/commands.ts), [packages/kernel/src/approval.ts](../../packages/kernel/src/approval.ts)): already implement R3 step-up MFA checks, `APPROVAL_POLICY_VERSION` policies, P10 four-eyes, deterministic `bulkApproveOrder`, `SINGLE_APPROVAL_COMMANDS`, and savepoint-isolated `ctx.tryRun('kernel.proposal.approve', ...)`.
- **`ludy_kernel.tenant`** has no org-level `timezone` column; therefore `timezone` is stored explicitly on `ludy_kernel.vy_routine` defaulting to `'Asia/Ho_Chi_Minh'`.

### 2.2 Two-Step Protected-Path Landing (`Invariant suite (from base)`)

Because `Invariant suite (from base)` validates every table in `ludy_kernel` against the base branch's `rls-matrix.db.test.ts`:

1. **Slice 1 Step 0 PR (1 file):** Pre-register `ludy_kernel.vy_routine`, `ludy_kernel.vy_routine_run`, and `ludy_kernel.vy_routine_run_proposal` in `PENDING_TABLES` + `ROW_FACTORIES` inside `apps/kernel/test/invariant/rls-matrix.db.test.ts` (independent flagship security review + green CI).
2. **Slice 1 Step 1 PR:** Land the idempotent forward migration (`supabase/migrations/<14-digit UTC>_ludy_kernel_vy_routines.sql`), graduate the 3 tables out of `PENDING_TABLES`, and add dedicated invariant tests (`apps/kernel/test/invariant/vy-routines.db.test.ts`).

### 2.3 Table 1: `ludy_kernel.vy_routine`

Stores recurring routine definitions owned by an org member (respecting their live role, `vy.use`, and legal-entity scope).

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  owner_user_id uuid NOT NULL,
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
    REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id) ON DELETE SET NULL (legal_entity_id)
);
```

**Indexes & RLS on `vy_routine`:**
- `vy_routine_due_idx ON ludy_kernel.vy_routine (next_run_at ASC) WHERE status = 'active' AND next_run_at IS NOT NULL` (powers bounded worker sweep with zero full-table scans).
- `vy_routine_org_status_idx ON ludy_kernel.vy_routine (org_id, status, updated_at DESC)`.
- FK-supporting partial/btree indexes: `vy_routine_owner_fk_idx (org_id, owner_user_id)` and `vy_routine_le_fk_idx (org_id, legal_entity_id) WHERE legal_entity_id IS NOT NULL`.
- `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine')`.
- Restrictive visibility policy `vy_routine_scope`:
  - `SELECT`: allowed for `owner` and `admin` across the org (subject to `le_scope` when `legal_entity_id IS NOT NULL`), and for `member`/`viewer` only on routines where `owner_user_id = ctx_user_id()` (also subject to `le_scope`).
  - `INSERT`/`UPDATE`/`DELETE`: restricted to `owner`/`admin` or `owner_user_id = ctx_user_id()` (never `viewer`, enforced in command access + RLS), and only when `legal_entity_id` is null or accessible to the caller.
- Hard per-org cap enforced in `kernel.vy.routine.create`: at most `20` non-archived routines per org; minimum cadence `>= 60 minutes` (no sub-hourly cron spam).

### 2.4 Table 2: `ludy_kernel.vy_routine_run`

Records every scheduled or manual test execution of a routine.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine_run (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  routine_id uuid NOT NULL,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual_test', 'manual_run')),
  triggered_by_user_id uuid NULL,
  scheduled_for timestamptz NOT NULL,
  execution_mode text NOT NULL CHECK (
    execution_mode IN ('open_core_deterministic', 'open_core_metered_ai', 'dos_claw_wake')
  ),
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'completed', 'partial', 'failed', 'halted', 'skipped')
  ),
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

**Indexes & RLS on `vy_routine_run`:**
- **Idempotency / single-flight unique index:** `CREATE UNIQUE INDEX IF NOT EXISTS vy_routine_run_schedule_slot_uq ON ludy_kernel.vy_routine_run (org_id, routine_id, scheduled_for) WHERE trigger_kind = 'scheduled'`. Prevents duplicate scheduled runs across worker restarts or overlapping ticks.
- `vy_routine_run_routine_recent_idx ON ludy_kernel.vy_routine_run (org_id, routine_id, created_at DESC)`.
- `vy_routine_run_org_recent_idx ON ludy_kernel.vy_routine_run (org_id, created_at DESC)`.
- FK-supporting partial index: `vy_routine_run_task_fk_idx (org_id, linked_task_id) WHERE linked_task_id IS NOT NULL`.
- `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine_run')`.
- Restrictive parent-visibility policy `vy_routine_run_parent_visibility`: caller can read/write a `vy_routine_run` row only if the parent `ludy_kernel.vy_routine` row is visible under `vy_routine_scope`.

### 2.5 Extending `ludy_kernel.vy_activity_step` (`#13278` / `#13279`)

Rather than creating a duplicate trace table, Slice 1 extends the existing `ludy_kernel.vy_activity_step` table idempotently:

1. **Extend `subject_type` CHECK:** allow `'routine_run'` alongside `'task'`, `'proposal'`, and `'external_mcp_action'`.
2. **Add typed delegation columns (all nullable for full backwards compatibility with existing rows):**
   - `delegated_from_coworker text NULL CHECK (delegated_from_coworker IS NULL OR delegated_from_coworker IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system'))`
   - `delegated_to_coworker text NULL CHECK (delegated_to_coworker IS NULL OR delegated_to_coworker IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system'))`
   - `delegation_status text NULL CHECK (delegation_status IS NULL OR delegation_status IN ('running', 'waiting_approval', 'completed', 'skipped_unhired', 'failed'))`
   - `records_read_count integer NULL CHECK (records_read_count IS NULL OR records_read_count >= 0)`
   - `token_cost integer NULL CHECK (token_cost IS NULL OR token_cost >= 0)`
3. **Update `vy_activity_step_parent_visibility` RLS policy:** add the fourth branch `(subject_type = 'routine_run' AND EXISTS (SELECT 1 FROM ludy_kernel.vy_routine_run r WHERE r.org_id = vy_activity_step.org_id AND r.id = vy_activity_step.subject_id))`.
4. **Update `vy_activity_step_cleanup_on_parent_delete()`:** allow `'routine_run'` in `TG_ARGV[0]` and attach an `AFTER DELETE` trigger on `ludy_kernel.vy_routine_run` so deleted runs never leave orphan steps.
5. **Update `lockVyActivityParent` in [packages/kernel/src/vy-activity.ts](../../packages/kernel/src/vy-activity.ts):** add `SELECT id FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2 FOR UPDATE` so concurrent step appends serialize cleanly and maintain monotonic `step_order`.
6. **Zero-PII `detail` guarantee:** `detail` continues passing `assertSafeVyActivityDetail` (max 16 keys, strictly UUIDs, enum codes, numeric counts, booleans, and validated route-kind tokens such as `proposal_id`, `deep_link_kind`, `deep_link_id`, `unhired_reason`; zero customer names, emails, amounts in free text, or raw notes).

### 2.6 Table 3: `ludy_kernel.vy_routine_run_proposal` (Run-Grouped Proposals)

To group all proposals created during a routine run without modifying `ludy_kernel.proposal`'s column grants, triggers, or approval policies:

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine_run_proposal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  routine_run_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  step_id uuid NULL,
  coworker_key text NOT NULL CHECK (coworker_key IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, routine_run_id, proposal_id),
  FOREIGN KEY (org_id, routine_run_id)
    REFERENCES ludy_kernel.vy_routine_run (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, step_id)
    REFERENCES ludy_kernel.vy_activity_step (org_id, id) ON DELETE SET NULL (step_id)
);
```

- **Why a join table instead of adding a column to `ludy_kernel.proposal`:** zero schema or column-level `GRANT` churn on the heavily guarded `proposal` table, automatic `ON DELETE CASCADE` when either the run or proposal is purged, and clean dual-parent RLS.
- **Indexes:** `vy_routine_run_proposal_proposal_fk_idx (org_id, proposal_id)` and `vy_routine_run_proposal_step_fk_idx (org_id, step_id) WHERE step_id IS NOT NULL`.
- **Dual-parent restrictive RLS:** `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine_run_proposal')` plus a restrictive policy requiring BOTH the parent `vy_routine_run` AND the linked `ludy_kernel.proposal` to be visible to the caller in the same transaction (preserving `le_scope` and routine ownership isolation).

### 2.7 Hot-Table Safety, Worker Definer, `org_purge` & PDPL Hygiene

- **Zero hot-table index changes:** No new index is added to `audit_event`, `outbox`, or `ludy_jobs`.
- **Worker-only due selector:** `ludy_kernel.vy_routines_due(p_limit integer)` (`SECURITY DEFINER`, `SET search_path = pg_catalog, pg_temp`, gated strictly on `pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') AND ctx_actor_type() IS NULL`, revoked from `PUBLIC`/`ludy_tenant`/`ludy_app`/`ludy_definer_tenant`/`anon`/`authenticated`), returning up to `LEAST(GREATEST(p_limit, 1), 100)` active routines whose `next_run_at <= pg_catalog.now()` inside active tenants (`tenant.status = 'active'`).
- **`ludy_kernel.org_purge`:** Add `ludy_kernel.vy_routine_run_proposal`, `ludy_kernel.vy_routine_run`, and `ludy_kernel.vy_routine` to `v_kernel_first` ahead of `vy_activity_step`, `proposal`, `task`, and `tenant_member`.
- **PDPL `personal-data` export/erasure:** On member erasure, any routine owned by that member is transitioned to `status = 'halted_permission'` (`halt_reason_code = 'OWNER_ERASED'`), `triggered_by_user_id` is nulled on historical `vy_routine_run` rows, and export includes the member's own routines (never another member's).

---

## 3. Dual-Mode Execution Engine (Open-Core Standalone + Optional DOS Claw Wake)

Vy Routines must work cleanly in **both** standalone open-core deployments (`docker compose up`, zero DOS services) and Ludy Cloud x DOS Claw deployments (`AGENT_GATEWAY_URL` configured).

```mermaid
flowchart TD
  Cron["pg-boss 1-min sweep: vy-routine-sweep (ludy_worker)"]
  Due["vy_routines_due(100) + single-flight slot lock"]
  Gate["Preflight Fail-Closed Gate: tenant active, owner live, vy.use, le_scope, 4 kill switches"]
  Halt["Halt routine (halted_permission / halted_kill_switch) + notify owner/admins"]
  Det["Step 1: Deterministic Domain Reads (owner live RLS, zero model calls)"]
  Mode{"AGENT_GATEWAY_URL + active org wake target?"}
  Wake["Mode B: Emit zero-PII signed wake vy.routine_due (Ludy-Signature HMAC-SHA256)"]
  OpenAI{"AI enabled & budget available?"}
  Metered["Mode A1: Metered AI Synthesis via AI_BASE_URL (metered('vy.routine_synthesize'))"]
  DetOnly["Mode A2: Deterministic Template Digest (AI-off / budget-exhausted safe)"]
  Outputs["R0/R1 internal prep (task + vy_activity_step) + R2/R3 Proposals linked in vy_routine_run_proposal"]
  UI["Vy Workspace v2 Activity Timeline + 1-Click Batch Approval Card"]

  Cron --> Due --> Gate
  Gate -->|"Refused"| Halt
  Gate -->|"Allowed"| Det --> Mode
  Mode -->|"Yes"| Wake --> Outputs
  Mode -->|"No (or wake fallback)"| OpenAI
  OpenAI -->|"Yes"| Metered --> Outputs
  OpenAI -->|"No"| DetOnly --> Outputs
  Outputs --> UI
```

### 3.1 Mode A: 100% Standalone Open-Core Execution (`docker compose up`)

1. **Scheduler (`apps/kernel/src/vy-routine-worker.ts`):**
   - Registered in `apps/kernel/src/worker.ts` on pg-boss cron `VY_ROUTINE_SWEEP_CRON = '* * * * *'` (`expireInSeconds: 180`), processing at most `100` due routines per pass with bounded per-org concurrency (at most `2` concurrent runs per org).
   - For each due routine, the worker atomically reserves `(org_id, routine_id, scheduled_for)` in `ludy_kernel.vy_routine_run` (enforced by `vy_routine_run_schedule_slot_uq`) and advances `vy_routine.next_run_at` to the next future timestamp in `vy_routine.timezone` (never back-filling missed historical ticks after downtime).
2. **Fail-Closed Preflight Gate (runs before any read or model call):**
   - Re-checks in Postgres: tenant is `active`, `owner_user_id` is still an active `tenant_member`, holds `vy.use` and non-`viewer` role, still has access to `legal_entity_id` (if set), and none of the 4 kill-switch scopes (`global('ai')`, `org`, `module`, `agent`) block execution.
   - If membership, role, `vy.use`, or legal-entity scope fails: marks the run `halted`, sets `vy_routine.status = 'halted_permission'` with fixed `halt_reason_code`, writes an audit row, and notifies org owners/admins. No further ticks execute until an authorized member re-enables the routine.
3. **Deterministic Domain Reads First (Zero Model Calls):**
   - Runs declared domain reads inside a sealed read-only query transaction impersonating `owner_user_id`'s live permissions (`le_scope`, `private_project_scope`, `apps_off`), reusing existing proven reads (`kernel.today`, `kernel.today_weekly.figures`, `finance.mcp.open_balances` / `finance.today`, `crm.mcp.sales_week_summary` / `crm.today`, `social.today`, `ads.today`, `projects.today`).
   - All money totals stay `NUMERIC` / decimal strings via `decimal.js` (`@ludy/l10n-vn`).
   - Records each coworker hop in `ludy_kernel.vy_activity_step` with `records_read_count` and validated deep-link identifiers.
4. **Optional Metered AI Synthesis (`packages/agent/src/vy-routine.ts`):**
   - Declares two new keys in `AI_FEATURES` ([packages/agent/src/meter.ts](../../packages/agent/src/meter.ts)):
     - `'vy.routine_synthesize': 'kernel'` (structured Vietnamese executive summary + prioritized action notes grounded strictly on deterministic read results).
     - `'vy.routine_draft_parse': 'kernel'` (converts a user's plain-Vietnamese routine instruction in Vy chat into a validated, previewable routine draft JSON; never saves without user click).
   - Runs strictly inside `withAiScope` + `metered()`. Output passes deterministic numeric grounding (`summaryNumbersOutside`, `#1237`) and stays marked `tainted = true`.
   - **AI-Off / Budget-Exhausted Guarantee:** When AI is disabled, `AI_BASE_URL` is unset, a module/org AI kill switch is engaged, or `AiBudgetExhaustedError` is raised, the runner falls back cleanly to a deterministic Vietnamese template digest (`execution_mode = 'open_core_deterministic'`, `ai_tokens_used = 0`) so scheduled operational alerts and checks never go dark.
5. **Safe-by-Default Guardrail Enforcement (A2):**
   - **R0/R1 internal outputs:** Persists `vy_routine_run.summary` (`tainted = true` when AI-authored), records `vy_activity_step` rows, and optionally creates a linked follow-up task via `Runtime.execute('kernel.task.create', ...)` (`source_ref: { type: 'vy.routine_run', id: runId }`).
   - **R2/R3 external/money/spend actions:** Staged strictly as pending `ludy_kernel.proposal` rows via `Runtime.execute('kernel.proposal.request_system', ...)` (capped at `vy_routine.max_proposals_per_run <= 25`, all marked `tainted = true`, with `authors` attributing the routine agent/system so human approval is mandatory), linked via `ludy_kernel.vy_routine_run_proposal`, setting `vy_routine_run.status = 'waiting_approval'`.

### 3.2 Mode B: Optional DOS Claw Wake Dispatch (`AGENT_GATEWAY_URL` Configured)

Preserving [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), when `AGENT_GATEWAY_URL` is configured AND the org has an active `gm` (`vy`) company grant with a live signed wake receiver (`ludy_kernel.mcp_wake`):

1. **Zero-PII Wake Event (`vy.routine_due`):**
   - Register a new fixed/kernel wake event type `vy.routine_due` in [apps/kernel/src/mcp-wake-body.ts](../../apps/kernel/src/mcp-wake-body.ts) and `ludy_kernel.mcp_wake_event_type` carrying **strictly IDs, closed enums, and date**:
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
   - Zero routine names, zero prompt text, zero customer names, zero amounts leave in the webhook payload (`apps/kernel/test/invariant/mcp-wake.test.ts` pins hostile-input rejection).
   - Delivered via the existing HMAC-SHA256 outbound webhook (`Ludy-Signature`, 5-minute replay window, 24-hour `Ludy-Event-Id` deduplication).
2. **Pull-Back Execution Over MCP:**
   - The woken DOS Claw Vy agent authenticates back to `PUBLIC_URL/mcp` under its `agent_grant`, reads the run's allowed deterministic data via existing MCP read tools, appends zero-PII delegation progress steps via a bounded MCP tool `ludy_routine_step_record` (scoped to `run_id`, max 12 steps per run), and submits any R2/R3 actions via `kernel.mcp.propose` passing `routineRunId` (validated & linked in `vy_routine_run_proposal`).
   - All approval policies, `SINGLE_APPROVAL_COMMANDS`, four-eyes, and step-up MFA apply identically to DOS Claw proposals.
3. **Resilient Fallback:** If the org has no wake target configured, or wake delivery fails / times out after bounded retry (`10 minutes` SLA window on `vy_routine_run`), the open-core runner completes the deterministic/metered run and records a transparent timeline note so no scheduled routine silently hangs.

---

## 4. Multi-Coworker Orchestration & Delegation Trace Contract

### 4.1 Bounded Hub-and-Spoke Delegation Model (`Vy -> Ly / Dy / Uy`)

To prevent runaway loops, unbounded token burn, or confusion over who owns user communication:

- **Hub-and-spoke topology (max depth = 1):** Only `Vy` (`gm`) dispatches work to domain coworkers (`Ly` `finance`, `Dy` `sales`, `Uy` `marketing`). Domain coworkers never recursively delegate to each other or spawn sub-routines.
- **Bounded plan:** Every `vy_routine.coworker_plan` array holds `1` to `6` typed step definitions validated by Zod:
  ```ts
  {
    stepKey: string;              // e.g. 'ly_overdue_ar'
    coworkerKey: 'gm' | 'finance' | 'sales' | 'marketing';
    domainRead: RoutineDomainReadKey; // closed allowlist of declared reads
    proposalKind?: RoutineProposalKind; // optional allowlisted proposal generator
  }
  ```
- **Transparent Trace on Every Hop:** For each step, the orchestrator appends structured `ludy_kernel.vy_activity_step` rows (`subject_type = 'routine_run'`, `subject_id = runId`):
  1. `kind: 'started'`, `coworker_key: 'gm'`, `summary: 'Vy bắt đầu lịch chạy định kỳ'`
  2. Per coworker hop: `kind: 'coworker_handoff'`, `delegated_from_coworker: 'gm'`, `delegated_to_coworker: 'finance' | 'sales' | 'marketing'`, `delegation_status: 'running' -> 'completed' | 'waiting_approval' | 'skipped_unhired' | 'failed'`, `records_read_count`, `token_cost`, and zero-PII `detail` (`{ domain_read, proposal_count, deep_link_kind, deep_link_id }`).
  3. Per staged proposal: `kind: 'proposal_created'`, `coworker_key: <acting coworker>`, `detail: { proposal_id, risk_tier, batch_eligible }`.
  4. On human decision: `kind: 'human_decision'`, `actor_type: 'user'`, `actor_id: <approver>`, `detail: { proposal_id, outcome }`.
  5. Final synthesis: `kind: 'completed'` (or `'checkpoint'` while proposals await approval).

### 4.2 Unhired, Disabled, or Kill-Switched Coworker Graceful Fallback

Before executing any non-`gm` hop (`finance` -> `Ly`, `sales` -> `Dy`, `marketing` -> `Uy`), the orchestrator evaluates live readiness from `ludy_kernel.org_coworker_entitlement`, `ludy_kernel.kill_switch`, and `runtime.appOn(orgId, module)`:

| Coworker State | Orchestrator Behavior | Timeline Step Recorded |
| :--- | :--- | :--- |
| **`active_ready`** (entitlement active + `billing_entitled = true` + app on + no kill switch) | Runs domain reads + coworker synthesis + stages proposals attributed to that coworker (`Ly`/`Dy`/`Uy`). | `delegation_status: 'completed'` or `'waiting_approval'`, showing `Vy -> Ly` (etc.), records read, token cost, deep link. |
| **`unhired` / `disabled` / `billing_disabled`** | Depends on `vy_routine.unhired_policy`:<br>- `deterministic_fallback` (default): Vy runs deterministic built-in counts/alerts for that app (zero paid coworker AI spend) and skips coworker-specific proposal drafting.<br>- `skip_step`: skips the hop cleanly and proceeds to remaining hops.<br>- `pause_routine`: halts the run with `error_code = 'COWORKER_UNHIRED'`. | `delegation_status: 'skipped_unhired'`, clear Vietnamese explanation (e.g. `"Ly chưa được kích hoạt - Vy đã tổng hợp số liệu cơ bản tự động"`), with deep link to `/$slug/agents` for owner/admin. |
| **`app_disabled`** (`apps_off`) | Skips the hop cleanly without querying disabled tables. | `delegation_status: 'skipped_unhired'`, `detail: { reason: 'app_disabled' }`. |
| **`kill_switched`** (org/module/agent/global AI kill switch active) | Halts AI calls immediately; deterministic counts run only if global/org kill switch is AI-only, otherwise halts the run fail-closed (`halted_kill_switch`). | `delegation_status: 'failed'`, `detail: { reason: 'kill_switch' }`. |

### 4.3 Additive `vy-activity` Contract Extension (`#13279` Compatible)

Extend [packages/kernel-contract/src/vy-activity.ts](../../packages/kernel-contract/src/vy-activity.ts) additively so existing Vy Workspace v2 components require zero breaking rewrites:

- Add `'routine_run'` to `VY_ACTIVITY_SUBJECT_TYPES` and `VY_ACTIVITY_DETAIL_SUBJECT_TYPES`.
- Add optional fields on `zVyTimelineStep`:
  - `delegatedFromCoworker?: CoworkerKey | null`
  - `delegatedToCoworker?: CoworkerKey | null`
  - `delegationStatus?: 'running' | 'waiting_approval' | 'completed' | 'skipped_unhired' | 'failed' | null`
  - `recordsReadCount?: number | null`
  - `tokenCost?: number | null`
  - `deepLink?: string | null` (validated via `safeTodayHref` / allowlisted in-app path builder; never raw LLM URLs).
- Add optional `routineBatch?: VyRoutineRunProposalBatch | null` on `zVyActivityDetailResult` so clicking a `routine_run` item in the right-hand Activity rail opens the full delegation trace AND the grouped 1-click Batch Approval section inside `VyActivityDrawer`.

---

## 5. Add-On Coworker Provisioning Completion (`#7289`) & 1-Click Batch Approval API

### 5.1 Current `#7289` Baseline & Slice 2 Completion Scope

An audit of `origin/dev` shows that `#7289` (PR `#12709`, shipped in `v0.3.98`/`v0.3.99`) and `#12738` Slice 1D (`apps/kernel/src/billing-coworker-worker.ts`) **already landed**:
- Multi-role gateway provisioning sweep (`coworker_provision_due_roles` in [apps/kernel/src/coworker-provision-worker.ts](../../apps/kernel/src/coworker-provision-worker.ts)) for all 4 roles (`gm`/`vy`, `finance`/`ly`, `sales`/`dy`, `marketing`/`uy`).
- Gateway `grant_id` reconciliation (`reconcile_grant`), `coworker_agent_end` purge queue, and commercial `billing_entitled`/`billing_disabled` reconciliation.
- Admin 1-click enable/disable toggles for `Vy`, `Ly`, `Dy`, `Uy` on `/$slug/agents`.

**Slice 2 builds directly on this live baseline (zero duplication) to complete add-on coworker provisioning for multi-agent routines:**

1. **Unified Coworker Readiness Query (`kernel.coworker.readiness.list`):**
   - Single bounded read returning live status for `gm`, `finance`, `sales`, `marketing`: `{ coworkerKey, displayName, state: 'active_ready' | 'provisioning' | 'unhired' | 'billing_disabled' | 'kill_switched' | 'app_disabled', externalAgentProvisioned: boolean, externalGrantReady: boolean, wakeBound: boolean }`.
   - Consumed by the Vy Routine orchestrator before every hop AND by Vy Workspace v2's Routine Starter Gallery so users immediately see which coworkers are active vs unhired.
2. **Optional Zero-Touch Wake Target Auto-Registration (`AgentProvisioningPort`):**
   - Extend `ProvisionOrgDefaultResult` in [packages/agent/src/external-agent-port.ts](../../packages/agent/src/external-agent-port.ts) with optional `wakeUrl?: string | null` and `wakeSecret?: string | null` returned by the external gateway behind the existing `AGENT_GATEWAY_URL` switch.
   - When present and validated (HTTPS + egress guard), `kernel.coworker.provision.record` atomically binds/rotates the company grant's wake receiver so newly provisioned `vy`/`ly`/`dy`/`uy` agents receive signed `vy.routine_due` and line wake events with zero manual webhook setup. When omitted by the gateway (or in standalone OSS mode), behavior stays a safe no-op. Verified strictly with fake-gateway tests.
3. **Deprovisioning & Entitlement Revocation Sync:**
   - When `kernel.coworker.entitlement.set` or `kernel.coworker.entitlement.reconcile` disables an add-on coworker (`finance`, `sales`, `marketing`) or revokes `billing_entitled`, active routines whose `coworker_plan` names that coworker with `unhired_policy = 'pause_routine'` transition immediately to `halted_permission` (`halt_reason_code = 'COWORKER_DISABLED'`), while `deterministic_fallback` routines automatically degrade on their next tick without calling the removed agent.

### 5.2 1-Click Batch Approval API (Zero-Bypass Preservation of R3 Step-Up & `SINGLE_APPROVAL_COMMANDS`)

Existing `kernel.proposal.approve_many` ([packages/kernel/src/commands.ts](../../packages/kernel/src/commands.ts)) enforces a critical security boundary: `SINGLE_APPROVAL_COMMANDS` (ad spend activation, e-invoice issuance, supplier payments, and `ENGAGE_PROPOSALS`) and anomaly-flagged proposals cannot be silently rubber-stamped in a blind bulk call.

Vy Routines preserves this boundary **100% intact** while delivering fast, low-friction 1-click batch approval for safe routine proposals:

1. **Read Query `vy.routine.run.proposals` (`packages/kernel/src/vy-routines.ts`):**
   - Input: `{ runId: uuid }`
   - Executes inside caller's RLS transaction (enforcing `vy_routine_run_proposal` dual-parent RLS + `le_scope`), returning up to `50` proposals grouped by `runId`:
     - `batchEligibleItems`: pending proposals NOT in `SINGLE_APPROVAL_COMMANDS`, with zero anomaly checks and zero failed deterministic checks, where `decideApproval(...)` permits the current user.
     - `singleReviewItems`: pending proposals in `SINGLE_APPROVAL_COMMANDS` or carrying an anomaly/warning check (each pre-hydrated with its compact diff preview, money totals as decimal strings, and `canApprove` decision).
     - `decidedItems`: already approved/rejected/expired proposals from the run.
     - `requiresStepUp`: boolean (true whenever any pending eligible item is R3).
2. **Batch Approve Command `kernel.proposal.approve_run_batch` (R3, `sideEffect: 'financial'`, `access: ['owner', 'admin']`, `permission: LEDGER_APPROVE_PERMISSION`):**
   - Input: `{ runId: uuid, items: Array<{ id: uuid, revision: number, acceptUnverifiedSignature?: boolean }> }` (1 to 50 unique items).
   - **Step 1 (Human & Step-Up Gate):** Rejects non-user actors (`FORBIDDEN`). Runtime enforces fresh R3 step-up MFA **once** before executing any item; a stale second factor aborts the entire batch with `STEP_UP_REQUIRED` so the UI triggers `StepUpDialog` once.
   - **Step 2 (Run Membership Verification):** Verifies every submitted `item.id` belongs to `(ctx.orgId, input.runId)` in `ludy_kernel.vy_routine_run_proposal` and is visible under caller RLS (prevents cross-run or unauthorized proposal injection).
   - **Step 3 (Zero-Bypass Execution):** Rejects any item in `SINGLE_APPROVAL_COMMANDS` or with an anomaly check (`outcome: 'refused', code: 'BULK_NOT_ALLOWED'`). Runs remaining items in deterministic `bulkApproveOrder` via nested `ctx.tryRun('kernel.proposal.approve', { id, revision, ... }, { recover: isBulkItemRefusal })`. Every item enforces its own P10 four-eyes, P12 role/permission, savepoint rollback on per-item refusal, and writes its own audit row linked via `parentCommandId`.
   - **Step 4 (Timeline & Run Status Sync):** Appends a `human_decision` step to `vy_activity_step` on `subject_type = 'routine_run'`, and transitions `vy_routine_run.status` to `'completed'` once zero pending proposals remain on that run.
3. **Batch Reject Command `kernel.proposal.reject_run_batch` (R2, `access: ['owner', 'admin']`, `permission: LEDGER_APPROVE_PERMISSION`):**
   - Input: `{ runId: uuid, items: Array<{ id: uuid, revision: number }>, note: string }` (1 to 50 items, bounded note `<= 500` chars).
   - Verifies run membership and runs nested `ctx.tryRun('kernel.proposal.reject', ...)` per item so the owner can discard an entire unwanted routine batch in 1 click with full per-item audit trails.
4. **UX for Single-Review Items in the Same Run:**
   - Inside the Routine Batch Approval Card, `batchEligibleItems` show one primary button (`"Duyệt nhanh N đề xuất"` -> `kernel.proposal.approve_run_batch`).
   - `singleReviewItems` (e.g., Dy's drafted external customer messages, Ly's supplier payments, or Uy's ad budget changes) appear directly underneath in a compact `"Cần xem & duyệt từng mục (M)"` list with inline diff preview and 1-tap `Duyệt` / `Sửa` / `Từ chối` buttons calling `kernel.proposal.approve` (reusing the same active 5-minute MFA step-up window so the owner never re-authenticates per item).
   - Any future graduation of a specific non-spend command out of `SINGLE_APPROVAL_COMMANDS` requires a separate ADR/owner decision and an `APPROVAL_POLICY_VERSION` bump.

---

## 6. Fail-Closed Security Threat Model & Six-Pillar Invariants

### 6.1 Threat Model Matrix

| Threat / Failure Mode | Concrete Fail-Closed Mitigation |
| :--- | :--- |
| **Routine owner removed from org, demoted to `viewer`, or loses `vy.use`** | Preflight re-checks `tenant_member`, live role, `vy.use`, and `legal_entity_id` scope inside Postgres on every scheduled tick and `"Chạy thử ngay"`. Failure immediately sets `vy_routine.status = 'halted_permission'`, marks the run `halted`, logs `audit_event`, and executes zero domain reads or AI calls. |
| **Legal-entity (`le_scope`) or private-project leakage** | Every domain read runs inside a sealed read-only transaction scoped to `owner_user_id`'s live RLS grants. `vy_routine_run` and `vy_routine_run_proposal` enforce restrictive parent-visibility RLS so a member who lacks access to a legal entity or proposal cannot see the run link or payload. Scheduled company-mode wakes never read private `ludy_notes.note` bodies (`ADR-0037` N-6) or another member's `member_coworker_thread`. |
| **Kill switch tripped (global, org, module, or agent)** | All 4 scopes (`ludy_kernel.global_kill_switch_on('ai')` and `ludy_kernel.kill_switch`) are checked before run start AND before every delegation hop / `metered()` call. An engaged switch aborts AI calls immediately; an org/global kill switch halts scheduled runs (`halted_kill_switch`). |
| **Prompt injection in customer/CRM/finance text hijacking routine actions** | Routine reads pass strictly structured facts/IDs into `packages/agent`; model output is parsed against closed Zod schemas and validated by `summaryNumbersOutside`. Routines can only emit R0/R1 tasks/notes or R2/R3 proposals from a closed server-side catalog (`RoutineProposalKind`), never arbitrary command names or unvalidated URLs. |
| **Natural-language routine creation bypassing human review** | When a user asks Vy in chat to create a schedule (`vy.routine_draft_parse`), Vy returns a tainted structured draft card (`schedule_cron`, `coworker_plan`, `unhired_policy`). Creation executes ONLY when the human clicks `"Lưu & Bật lịch"` -> `Runtime.execute('kernel.vy.routine.create', ...)`. |
| **Runaway schedules, duplicate ticks, or AI cost spikes** | Hard bounds: `<= 20` active routines/org, cadence `>= 60 min`, `<= 6` steps/routine, `<= 25` proposals/run, `<= 2` concurrent runs/org, unique slot constraint `(org_id, routine_id, scheduled_for)`, and mandatory `AiMeter.admit()` budget reservation before every model call. |
| **Batch approval weakening R3 MFA, four-eyes, or single-approval guardrails** | `kernel.proposal.approve_run_batch` is R3 with upfront fresh step-up verification, strictly verifies `vy_routine_run_proposal` ownership, preserves `SINGLE_APPROVAL_COMMANDS` and anomaly refusals (`BULK_NOT_ALLOWED`), and delegates every approval through nested `kernel.proposal.approve` (P10 four-eyes + P12 roles + per-item audit). |
| **Cross-tenant data leakage or PII exfiltration in wake webhooks / timeline** | `PRIMARY KEY (org_id, id)` + `apply_tenant_rls` on all 3 new tables; `vy.routine_due` wake body contains strictly UUIDs, closed enum, and date (verified by `mcp-wake.test.ts`); `vy_activity_step.detail` passes `assertSafeVyActivityDetail` (zero free text or PII). |

### 6.2 Six-Pillar Engineering Checklist (Applied Across Slices 1 to 3)

1. **Correctness:** One write path (`Runtime.execute()` for every routine CRUD, run transition, delegation step, and batch approval); deterministic `bulkApproveOrder` and parent-first `FOR UPDATE` locking to eliminate deadlocks; unique scheduled slot index for idempotency.
2. **Security & Authorization:** Fail-closed live member/role/`vy.use` re-checks; tainted AI output (`ADR-0018`); zero bypass of `SINGLE_APPROVAL_COMMANDS`, P10 four-eyes, or R3 step-up MFA; 4-level kill-switch checks.
3. **Tenancy:** `org_id`, `PRIMARY KEY (org_id, id)`, `apply_tenant_rls`, restrictive `le_scope` and dual-parent visibility policies, `org_purge` + PDPL `personal-data` erasure, synchronous client state reset on org `slug` switch.
4. **Money:** All amounts remain `NUMERIC` in SQL and decimal strings on the wire (`decimal.js` / `@ludy/l10n-vn`), rendered with `tabular-nums`; humans approve every financial/spend proposal.
5. **Performance:** Bounded queries (`<= 100` due routines per sweep, `<= 50` proposals per run batch, `<= 100` timeline steps), zero N+1 joins, zero new indexes on hot tables (`audit_event`, `outbox`, `ludy_jobs`), lazy-loaded proposal preview cards in Vy Workspace v2.
6. **Accessibility (WCAG 2.2 AA):** Full keyboard navigation across Routines list, Starter Gallery, Delegation Timeline, and Batch Approval cards; `aria-live="polite"` status announcements; explicit Vietnamese status text paired with icons/badges; `>= 44px` (`PHONE_TARGET`) tap targets verified at `1440px` and `375px` in Light and Dark themes.

---

## 7. Five Curated Starter Routines (Zero Setup)

Each starter is pre-defined in `@ludy/kernel-contract` (`VY_ROUTINE_STARTERS`) so an owner activates it in 1 click with sensible defaults (`Asia/Ho_Chi_Minh`) and can customize the time or pause/test-run immediately:

| # | `starter_key` | Vietnamese Display Name | Default Schedule (`Asia/Ho_Chi_Minh`) | Coworker Flow | Deterministic Reads Reused | Internal R0/R1 Output | Staged R2/R3 Proposals (Human Approval) | Unhired / AI-Off Fallback |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | `morning_executive_brief` | **Điểm tin điều hành & rà việc quá hạn sáng** | Mon-Fri 08:00 (`0 8 * * 1-5`) | `Vy -> Ly` + `Vy -> Dy` | `kernel.today`, `kernel.signals.*`, `finance.today`, `crm.today` | Daily cross-app executive brief on `vy_routine_run` + optional priority task | Links existing pending proposals + stages internal follow-up task proposals for overdue blockers | Deterministic counts/alerts template; `skipped_unhired` badge if `Ly`/`Dy` off |
| **2** | `weekly_pipeline_stale_deals` | **Rà soát cơ hội & deal kẹt hàng tuần** | Mon 08:30 (`30 8 * * 1`) | `Vy -> Dy` | `crm.mcp.sales_week_summary`, `crm.today`, `kernel.signals.deal_without_invoice` | Weekly stale-deal (>7d) summary & pipeline checklist task | Stages Dy follow-up drafts / quote reminder proposals (`ENGAGE_PROPOSALS`, single-review diff cards in batch drawer) | Deterministic stale-deal count & links to CRM Deals |
| **3** | `weekly_receivables_cash_risk` | **Rà công nợ quá hạn & rủi ro dòng tiền** | Mon 08:15 (`15 8 * * 1`) | `Vy -> Ly` | `finance.mcp.open_balances`, `finance.mcp.cash_forecast`, `kernel.signals.receivable_with_open_deal`, `kernel.signals.supplier_bank_changed` | Overdue AR aging & 30/60/90d cash-dip summary (decimal strings) | Stages payment-reminder draft tasks / supplier-risk review items; never auto-sends reminders or pays suppliers | Deterministic aging totals & cash-dip flags (zero model calls) |
| **4** | `weekly_content_campaign_pace` | **Kiểm tra nhịp nội dung & ngân sách quảng cáo** | Mon 09:00 (`0 9 * * 1`) | `Vy -> Uy` | `social.today`, `ads.today` (owner/admin only) | Weekly publishing queue health & ad spend pace brief | Stages Uy queue-refill content draft tasks or pause-over-pace proposals (ad spend changes stay single-review R3) | Deterministic queue-low & spend-pace flags; skipped cleanly if `social`/`ads` off |
| **5** | `weekly_teamwork_blockers` | **Tổng hợp việc trễ hạn & điểm nghẽn nhóm** | Mon 08:00 (`0 8 * * 1`) | `Vy` (`gm`) | `projects.today`, `kernel.today_weekly.figures` (member tasks) | Weekly overdue/blocked tasks digest + prioritized Monday checklist | R0/R1 internal digest & optional follow-up task creation (zero external messages or spend) | 100% deterministic task counts & direct deep links to Projects |

---

## 8. Crisp Vertical Delivery Slices & Verification Plan

Every slice follows **one issue = one worktree = one PR** targeting `dev` with `Refs #13366`, full Six-Pillar `## Acceptance`, and D-041 dual pre-PR review on protected-path changes.

### Slice 0 (This PR): Architecture & Delivery Plan (`docs/plan/vy-routines.md`)
- **Deliverable:** Approved architecture, exact schema, dual-mode execution contract, delegation trace extension, `#7289` follow-through, batch approval design, threat model, 5 starters, and vertical slices.
- **Verification:** `pnpm docs:check`, fresh-context `research` review + `codex review` (D-041), green `Docs check` CI.

### Slice 1: Routine Schema, Scheduler, Orchestration Kernel & Invariants
- **Step 0 PR (Protected-Path Pre-Registration):** Add `vy_routine`, `vy_routine_run`, `vy_routine_run_proposal` to `PENDING_TABLES` + `ROW_FACTORIES` in `apps/kernel/test/invariant/rls-matrix.db.test.ts`.
- **Step 1 PR (Kernel + Worker + Invariants):**
  - **Migration:** `supabase/migrations/<14-digit UTC>_ludy_kernel_vy_routines.sql` creating `vy_routine`, `vy_routine_run`, `vy_routine_run_proposal`, extending `vy_activity_step` (`'routine_run'` + delegation columns + RLS + cleanup trigger), adding `vy_routines_due`, registering `vy.routine_due` in `mcp_wake_event_type`, and updating `org_purge`.
  - **Contracts & Kernel:** `packages/kernel-contract/src/vy-routines.ts`, additive updates to `packages/kernel-contract/src/vy-activity.ts`, `packages/kernel/src/vy-routines.ts` (`kernel.vy.routine.{create,update,set_status,delete,run_now}`, `vy.routine.{list,get,runs,run_detail}`), `packages/kernel/src/vy-activity.ts` (`lockVyActivityParent` for `routine_run`).
  - **AI & Worker:** `packages/agent/src/vy-routine.ts` + `AI_FEATURES` keys (`vy.routine_synthesize`, `vy.routine_draft_parse`), `apps/kernel/src/vy-routine-worker.ts` (pg-boss cron sweep, fail-closed preflight, open-core deterministic/metered runner, optional `vy.routine_due` wake dispatch in `mcp-wake-body.ts`), and `apps/kernel/src/orpc.ts` wiring.
  - **Invariants & Tests:** `apps/kernel/test/invariant/vy-routines.db.test.ts` (cross-org RLS, member revocation/demotion fail-closed, `vy.use` revocation, `le_scope`, 4-level kill switches, AI-off deterministic execution, R2/R3 zero-bypass, `vy.routine_due` zero-PII wake body, `org_purge` & PDPL erasure).
- **Acceptance:** Scheduled and `"Chạy thử ngay"` runs execute end-to-end in standalone mode with zero DOS services, record `Vy -> Ly / Dy / Uy` delegation steps in `vy_activity_step`, emit zero-PII `vy.routine_due` wakes when configured, and fail closed on every revocation/kill-switch/budget condition.

### Slice 2: Add-On Coworker Provisioning Completion (`#7289` Follow-Through) & Batch Approval API
- **Backend & Contracts:**
  - `kernel.coworker.readiness.list` query + deprovisioning sync in `packages/kernel/src/coworker-chat.ts` (halting `pause_routine` routines when an add-on coworker is disabled/revoked).
  - Optional `wakeUrl` / `wakeSecret` auto-binding in `packages/agent/src/external-agent-port.ts`, `packages/agent/src/external-agent-http.ts`, and `apps/kernel/src/coworker-provision-worker.ts` (behind `AGENT_GATEWAY_URL`, safe no-op when omitted, fake-gateway tests only).
  - `kernel.proposal.approve_run_batch`, `kernel.proposal.reject_run_batch`, and `vy.routine.run.proposals` in `packages/kernel/src/vy-routines.ts` / `packages/kernel/src/commands.ts`, updating `vy_activity_step` `human_decision` milestones on approval/rejection.
- **Invariants & Tests:** `apps/kernel/test/invariant/vy-routine-batch-approve.db.test.ts` (R3 step-up MFA required once, P10 four-eyes, P12 role/permission, `SINGLE_APPROVAL_COMMANDS` & anomaly refusal `BULK_NOT_ALLOWED`, cross-run proposal ID injection refused, savepoint partial refusal, per-item audit linkage) + fake-gateway provisioning/wake-binding tests.
- **Acceptance:** Provisioning/deprovisioning `ly`/`dy`/`uy` stays synchronized with routine orchestration; batch-eligible proposals from a routine run approve or reject in 1 click while preserving every R3 step-up, four-eyes, and single-approval invariant.

### Slice 3: Vy Workspace Routines, Delegation Trace & Batch Approval UI (`apps/app`)
- **Frontend Components (`apps/app/src/routes/vy-workspace.tsx` & `apps/app/src/components/vy/`):**
  - **Routines Panel / Tab inside Vy Workspace v2** (linked from Left Vy Sidebar `"Lịch chạy định kỳ"` without leaving `/$slug/vy`): list of active/paused/halted routines with status pills, next run time in org timezone, 1-click pause/resume, and `"Chạy thử ngay"`.
  - **Curated Starter Gallery (5 Starters):** 1-click activation (< 30 seconds) displaying live coworker readiness badges (`Vy`, `Ly`, `Dy`, `Uy` active vs unhired fallback note, zero `"Hỏi <name>"` buttons).
  - **Natural-Language Routine Draft Preview Card in Vy Chat:** Parses plain-Vietnamese schedule requests via `vy.routine_draft_parse` into a `ProposalSurface` preview showing schedule, coworkers, and guardrail summary before explicit `"Lưu & Bật lịch"` confirmation.
  - **Multi-Coworker Delegation Timeline (`vy-progress-timeline.tsx` & `vy-activity-drawer.tsx`):** Visually renders `Vy -> Ly`, `Vy -> Dy`, `Vy -> Uy` delegation hops with status pills (`Đang chạy`, `Chờ duyệt`, `Hoàn thành`, `Chưa bật đồng nghiệp`), records read count, AI token cost, and validated deep links.
  - **1-Click Routine Batch Approval Card (`vy-routine-batch-card.tsx`):** Groups run proposals into `"Duyệt nhanh cả nhóm"` (`kernel.proposal.approve_run_batch` + `StepUpDialog` for R3) and `"Cần xem & duyệt từng mục"` (inline diff preview + 1-tap `Duyệt`/`Sửa`/`Từ chối` for `SINGLE_APPROVAL_COMMANDS`), plus 1-click `"Từ chối cả nhóm"`.
- **Verification & Visual QA:** Component tests (`vy-routines.test.tsx`, `vy-activity-drawer.test.tsx`), Vietnamese & English i18n keys (`vi.json`, `en.json`), and browser visual/a11y verification at `1440px` and `375px` in Light & Dark modes (`>= 44px` tap targets, zero horizontal overflow, full keyboard navigation).
