<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy Flows: Cross-App Automation Engine with Metered AI Steps & Safe-by-Default Guardrails

- **Epic:** [DOS/Ludy#13365](https://github.com/DOS/Ludy/issues/13365)
- **Product Line:** Platform (`line:platform`)
- **Priority:** `priority:P1`
- **Owner Decisions (2026-12-28, Platform PO chat, interactive popup A1 & A2):**
  - **A1 (Execution Order):** Run Pillar 1 (**Ludy Flows**) and Pillar 2 (**Vy Routines & Multi-Agent Orchestration**) in parallel first, followed by Pillars 3 and 4.
  - **A2 (Safe-by-Default Guardrail):** When a flow is enabled, internal **R0/R1** actions (tagging, categorizing, creating tasks/projects, summarizing, internal calendar blocks, internal chat cards/notifications) auto-run with full audit trace. Any **R2/R3** action (money posting, sales/deposit invoice drafts or issuance, payment reminders, outbound customer email/chat/Zalo/WhatsApp, ad spend, contracts) **NEVER** auto-executes: it automatically enqueues a structured human-approval proposal (`ludy_kernel.proposal`) with source flow attribution for 1-click approval in the Approval Inbox (using `kernel.proposal.approve_many` for batch-eligible proposals and single-card approval for commands in `SINGLE_APPROVAL_COMMANDS` per ADR-0043/0044/0051).

---

## 1. OPC / SME Scope Gate & Architectural Invariants

Ludy Flows passes every check in [docs/product/scope.md](../product/scope.md) and [AGENTS.md](../../AGENTS.md):

1. **Monthly OPC/SME Fit:** Solo founders and Vietnamese SMEs repeat cross-app handoffs weekly (deal won -> project kickoff + invoice draft proposal; eSign signed -> CRM update + deposit invoice proposal; overdue invoice -> payment reminder proposal; meeting minutes -> follow-up tasks; approved leave -> internal calendar block). Automating deterministic plumbing while keeping humans in charge of money and external communications removes hours of manual work per week.
2. **Smallest Useful Slice (Zero Setup):** One-click curated starter templates pre-wire sensible defaults (org's active project/channel/legal entity) so a solo founder or small team enables a working cross-app flow in one click with zero coding or blank-canvas setup. Templates whose required modules are switched off for the org (for example, `solo` orgs in [apps.ts](../../packages/kernel-contract/src/apps.ts)) stay cleanly badged or filtered out.
3. **AI Part Named & Safe When Off:** Optional AI steps (`ai.classify`, `ai.extract`, `ai.summarize`, `ai.draft`) live strictly in `packages/agent`, execute through `metered()` under `withAiScope` ([meter.ts](../../packages/agent/src/meter.ts)), honor all 4 kill-switch levels, mark every output `tainted = true` (propagated to both proposals and any auto-created tasks), and degrade cleanly to deterministic fallbacks when AI is off or out of budget.
4. **Vy Remains the Single Conversational Interface ([DESIGN.md](../../DESIGN.md) 1.1):** Ludy Flows is a declarative automation workspace under `Ludy AI -> Flows` (`Tự động hóa`), never a new chatbot drawer or `"Hỏi <coworker>"` widget. Users inspect and toggle flows visually, or ask Vy in the existing single conversational surface to draft/explain them.
5. **100% Standalone AGPL (`docker compose up`):** Zero dependency on DOS services. Runs on Postgres, `pg-boss`, and the deployment's OpenAI-compatible AI endpoint (optional).
6. **One Write Path & Tenancy:** Every state change executes through `Runtime.execute()`. Every new table lives in `ludy_kernel`, carries `org_id`, `PRIMARY KEY (org_id, id)` (or `(org_id, event_id)` for event lineage), RLS via `ludy_kernel.apply_tenant_rls`, `search_path = pg_catalog, pg_temp` on every SQL function, and registration in `ludy_kernel.org_purge`, `packages/kernel/src/manifest.ts`, and `packages/kernel/src/offboarding.ts`.
7. **Coexistence with Projects Wave 13/15A Automations:** Project-local board rules ([projects-automation-wave15a.md](projects-automation-wave15a.md), `ludy_projects.project_automation_*`) remain fast intra-project rules scoped to a single board. Ludy Flows (`ludy_kernel.automation_flow*`) is the org-level cross-app orchestration engine spanning CRM, Finance, eSign, Teamwork, HRM, Inbox/Messenger, Meetings, Calendar, and Marketing.

---

## 2. Database Schema (`ludy_kernel`)

All tables are added in an idempotent forward migration (`supabase/migrations/<14-digit UTC>_ludy_kernel_automation_flows.sql`) with `-- SPDX-License-Identifier: AGPL-3.0-only`, using `ludy_kernel.uuid_v7()` for time-ordered primary keys (matching kernel table conventions).

### 2.1 `ludy_kernel.automation_flow`

Stores org-scoped flow definitions.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow (
  org_id            UUID        NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id                UUID        NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name              TEXT        NOT NULL CHECK (pg_catalog.char_length(name) BETWEEN 1 AND 120),
  description       TEXT        CHECK (description IS NULL OR pg_catalog.char_length(description) <= 500),
  template_key      TEXT        CHECK (template_key IS NULL OR template_key ~ '^[a-z0-9_]{1,64}$'),
  status            TEXT        NOT NULL DEFAULT 'draft'
                                CHECK (status IN ('draft', 'enabled', 'paused', 'archived')),
  trigger_type      TEXT        NOT NULL CHECK (trigger_type IN ('event', 'schedule')),
  trigger_event     TEXT        NOT NULL CHECK (trigger_event ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$'),
  trigger_config    JSONB       NOT NULL DEFAULT '{}'::jsonb
                                CHECK (pg_catalog.octet_length(trigger_config::text) <= 4096),
  conditions        JSONB       NOT NULL DEFAULT '{"combinator":"and","rules":[]}'::jsonb
                                CHECK (pg_catalog.octet_length(conditions::text) <= 8192),
  steps             JSONB       NOT NULL DEFAULT '[]'::jsonb
                                CHECK (
                                  pg_catalog.jsonb_typeof(steps) = 'array'
                                  AND pg_catalog.jsonb_array_length(steps) BETWEEN 1 AND 8
                                  AND pg_catalog.octet_length(steps::text) <= 16384
                                ),
  required_modules  TEXT[]      NOT NULL DEFAULT '{}',
  max_risk          TEXT        NOT NULL CHECK (max_risk IN ('R0', 'R1', 'R2', 'R3')),
  legal_entity_id   UUID,
  paused_reason     TEXT        CHECK (paused_reason IS NULL OR paused_reason ~ '^[a-z0-9_]{1,64}$'),
  consecutive_fails SMALLINT    NOT NULL DEFAULT 0 CHECK (consecutive_fails >= 0),
  version           INTEGER     NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by        UUID        NOT NULL,
  updated_by        UUID        NOT NULL,
  enabled_by        UUID,
  enabled_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id) ON DELETE SET NULL (legal_entity_id)
);
```

Notes:
- `required_modules` and `max_risk` are computed strictly server-side from the allowlisted trigger and action registry on every create/update command (never trusted from client input).
- `enabled_by` records the authorizing user (`owner` or `admin`) whose live membership, role, account status, legal-entity scope, and target channel/record visibility are re-verified inside `kernel.flow.dispatch` before any step executes (see Section 6.2). Updating an enabled flow's trigger, conditions, or steps refreshes `enabled_by` to the editing user and re-validates all permissions.

### 2.2 `ludy_kernel.automation_flow_run`

Stores one audit/execution record per triggered flow invocation, with crash-safe lease resumption (`lease_expires_at` + `next_step_index`).

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow_run (
  org_id                  UUID        NOT NULL,
  id                      UUID        NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  flow_id                 UUID        NOT NULL,
  flow_version            INTEGER     NOT NULL CHECK (flow_version >= 1),
  trigger_event_id        UUID        NOT NULL,
  trigger_event_type      TEXT        NOT NULL,
  idempotency_key         TEXT        NOT NULL CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 1 AND 160),
  causation_root_event_id UUID        NOT NULL,
  causation_parent_run_id UUID,
  recursion_depth         SMALLINT    NOT NULL DEFAULT 0 CHECK (recursion_depth BETWEEN 0 AND 3),
  acting_user_id          UUID        NOT NULL,
  next_step_index         SMALLINT    NOT NULL DEFAULT 0 CHECK (next_step_index BETWEEN 0 AND 8),
  lease_expires_at        TIMESTAMPTZ,
  status                  TEXT        NOT NULL
                                      CHECK (status IN (
                                        'queued', 'running', 'waiting_ai', 'succeeded', 'partial',
                                        'waiting_approval', 'skipped', 'failed', 'blocked'
                                      )),
  reason_code             TEXT        CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z0-9_]{1,64}$'),
  ai_tokens_in            INTEGER     NOT NULL DEFAULT 0 CHECK (ai_tokens_in >= 0),
  ai_tokens_out           INTEGER     NOT NULL DEFAULT 0 CHECK (ai_tokens_out >= 0),
  started_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  finished_at             TIMESTAMPTZ,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, flow_id)
    REFERENCES ludy_kernel.automation_flow (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, causation_parent_run_id)
    REFERENCES ludy_kernel.automation_flow_run (org_id, id) ON DELETE SET NULL (causation_parent_run_id),
  UNIQUE (org_id, flow_id, idempotency_key)
);
```

Note on PostgreSQL 15 column-scoped FK: `ON DELETE SET NULL (causation_parent_run_id)` nulls ONLY `causation_parent_run_id` and preserves `org_id NOT NULL` during 90-day retention sweeps.

### 2.3 `ludy_kernel.automation_flow_step_run`

Stores per-step trace records for observability, crash resumption, and proposal/AI linkage.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow_step_run (
  org_id              UUID        NOT NULL,
  id                  UUID        NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  run_id              UUID        NOT NULL,
  step_index          SMALLINT    NOT NULL CHECK (step_index BETWEEN 0 AND 7),
  step_id             TEXT        NOT NULL CHECK (step_id ~ '^[a-z0-9_-]{1,40}$'),
  step_kind           TEXT        NOT NULL CHECK (step_kind IN ('action', 'ai')),
  action_type         TEXT        NOT NULL CHECK (action_type ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$'),
  risk_tier           TEXT        NOT NULL CHECK (risk_tier IN ('R0', 'R1', 'R2', 'R3')),
  execution_mode      TEXT        NOT NULL
                                  CHECK (execution_mode IN (
                                    'auto_executed', 'proposal_enqueued',
                                    'ai_executed', 'ai_fallback', 'skipped'
                                  )),
  status              TEXT        NOT NULL
                                  CHECK (status IN (
                                    'running', 'succeeded', 'waiting_approval',
                                    'skipped', 'failed', 'refused'
                                  )),
  tainted_output      BOOLEAN     NOT NULL DEFAULT FALSE,
  target_command      TEXT,
  step_idempotency_key TEXT       NOT NULL CHECK (pg_catalog.char_length(step_idempotency_key) BETWEEN 1 AND 160),
  proposal_id         UUID,
  ai_step_id          UUID,
  input_summary       JSONB       NOT NULL DEFAULT '{}'::jsonb
                                  CHECK (pg_catalog.octet_length(input_summary::text) <= 4096),
  output_summary      JSONB       NOT NULL DEFAULT '{}'::jsonb
                                  CHECK (pg_catalog.octet_length(output_summary::text) <= 4096),
  error_code          TEXT        CHECK (error_code IS NULL OR error_code ~ '^[A-Z0-9_]{1,64}$'),
  started_at          TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  finished_at         TIMESTAMPTZ,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, run_id)
    REFERENCES ludy_kernel.automation_flow_run (org_id, id) ON DELETE CASCADE,
  UNIQUE (org_id, run_id, step_index)
);
```

### 2.4 `ludy_kernel.automation_flow_emitted_event` (Exact Loop & Causation Lineage)

Because `ludy_kernel.outbox_claim` returns `(seq, org_id, event_id, type, payload, actor_id)` with no `command_id`, and nested `ctx.run()` calls inside module commands mint fresh `commandId`s (`packages/kernel-runtime/src/runtime.ts`), tracking lineage by outer `command_id` would miss nested outbox events. Instead, every outbox `event_id` emitted during a flow step's transaction (outer command plus all nested `ctx.run()` calls) is recorded in a dedicated non-hot lineage table:

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow_emitted_event (
  org_id       UUID        NOT NULL,
  event_id     UUID        NOT NULL,
  run_id       UUID        NOT NULL,
  step_run_id  UUID        NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, event_id),
  FOREIGN KEY (org_id, run_id)
    REFERENCES ludy_kernel.automation_flow_run (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, step_run_id)
    REFERENCES ludy_kernel.automation_flow_step_run (org_id, id) ON DELETE CASCADE
);
```

When a subsequent outbox event arrives with `row.event_id`, `kernel.flow.dispatch` resolves its parent run via an O(1) primary-key lookup on `(org_id, trigger_event_id)` in `automation_flow_emitted_event` with **zero DDL or index changes on `ludy_kernel.outbox_event` or `outbox_claim`**.

### 2.5 Source Flow Attribution on `ludy_kernel.proposal`

Extend `ludy_kernel.proposal` with two nullable attribution columns (zero behavioral change for existing proposals):

```sql
ALTER TABLE ludy_kernel.proposal
  ADD COLUMN IF NOT EXISTS source_flow_id     UUID,
  ADD COLUMN IF NOT EXISTS source_flow_run_id UUID;
```

- Add column-scoped composite FK `FOREIGN KEY (org_id, source_flow_id) REFERENCES ludy_kernel.automation_flow (org_id, id) ON DELETE SET NULL (source_flow_id)` (idempotently via `DO $$ ... END $$`; flows are archived rather than deleted by retention).
- Keep `source_flow_run_id` as an **indexed provenance UUID with NO foreign key** to `automation_flow_run`. This guarantees that the 90-day retention sweep pruning old `automation_flow_run` rows NEVER executes cascading `UPDATE`s against immutable terminal `ludy_kernel.proposal` rows (which `ludy_kernel.proposal_status_guard` intentionally forbids).
- Add partial index `proposal_org_source_flow_idx` on `ludy_kernel.proposal (org_id, source_flow_id) WHERE source_flow_id IS NOT NULL`.

### 2.6 RLS, Indexes, Hot-Table Compliance, Retention, Confidentiality & `org_purge`

- **RLS:** Apply `SELECT ludy_kernel.apply_tenant_rls(...)` to all four tables (`automation_flow`, `automation_flow_run`, `automation_flow_step_run`, `automation_flow_emitted_event`).
- **Indexes:**
  - `automation_flow_org_event_enabled_idx` on `ludy_kernel.automation_flow (org_id, trigger_event) WHERE status = 'enabled'`
  - `automation_flow_org_schedule_enabled_idx` on `ludy_kernel.automation_flow (org_id, trigger_event) WHERE status = 'enabled' AND trigger_type = 'schedule'`
  - `automation_flow_run_org_flow_started_idx` on `ludy_kernel.automation_flow_run (org_id, flow_id, started_at DESC)`
  - `automation_flow_run_org_active_idx` on `ludy_kernel.automation_flow_run (org_id, status) WHERE status IN ('queued', 'running', 'waiting_ai')`
  - `automation_flow_emitted_event_created_idx` on `ludy_kernel.automation_flow_emitted_event (created_at)` (for retention pruning)
- **Zero Hot-Table DDL:** `ludy_kernel.outbox_event`, `ludy_kernel.audit_event`, and `ludy_jobs` are NOT altered and receive ZERO new indexes.
- **Retention & Erasure:**
  - Daily `pg-boss` sweep (`automation-flow-retention`, `egress: 'none'`) invokes an owner-owned `SECURITY DEFINER` function `ludy_kernel.automation_flow_run_prune(p_older_than_days integer DEFAULT 90, p_limit integer DEFAULT 500)` (`SET search_path = pg_catalog, pg_temp`, matching `ludy_kernel.ai_step_prune`) that deletes terminal `automation_flow_run` rows older than 90 days in bounded batches, cascading to `automation_flow_step_run` and `automation_flow_emitted_event`.
  - **Confidentiality & Export Safety:** `input_summary` and `output_summary` store redacted IDs, enums, numeric counts, and short bounded previews (`<= 240` chars, never credentials, tokens, CCCD, bank accounts, or full email bodies). For confidential trigger kinds (`sign` with `confidential = true` or `sourceKind IN ('hr_contract', 'meeting_minutes')`; private `meetings`), `input_summary` and `output_summary` persist **only opaque IDs and fixed status codes** (zero titles or text). Both columns are tagged `'pii'` in `packages/kernel/src/manifest.ts`, and confidential-trigger runs are excluded from `EXPORT_TABLES` in `packages/kernel/src/offboarding.ts`.
  - **`org_purge`:** Update the latest `ludy_kernel.org_purge` function to delete `ludy_kernel.automation_flow_emitted_event`, `ludy_kernel.automation_flow_step_run`, `ludy_kernel.automation_flow_run`, and `ludy_kernel.automation_flow` in child-to-parent order before `proposal` and `tenant`.

---

## 3. Cross-App Trigger Event Catalog

### 3.1 Outbox Discipline (ADR-0017), Payload Normalization & Scoped Hydration

Per [event-payload.ts](../../packages/kernel-runtime/src/event-payload.ts), `ludy_kernel.outbox_event` payloads carry **only UUIDs, fixed ASCII codes, booleans, and finite numbers** (enforced in both `ctx.emit()` and `ludy_kernel.event_payload_problem`). Existing modules emit both `camelCase` and `snake_case` payload keys.

Therefore, Ludy Flows executes a strict **three-phase Match -> Normalize -> Hydrate** pipeline:
1. **Match (`relayBatch` in [worker.ts](../../apps/kernel/src/worker.ts)):** When an allowlisted outbox event is claimed (`OutboxRow` columns: `seq`, `org_id`, `event_id`, `type`, `payload`, `actor_id`), the relay calls a worker-only definer `ludy_kernel.automation_matching_flows(org_id, trigger_event)` (returns `flow_id[]` only, zero business data) and enqueues one `automation-flow-run` job per matching enabled flow with `{ orgId, flowId, triggerEventId: row.event_id, triggerEventType: row.type, rawPayload: row.payload }`.
2. **Normalize (`normalizeTriggerEvent(type, rawPayload)` in `packages/kernel/src/automation-flow-triggers.ts`):** Converts each module's exact emitted payload contract (camelCase or snake_case) into a canonical typed `TriggerRef` (for example, `booking_id` -> `bookingId`, `variant_id` -> `variantId`, `deal_id` -> `dealId`).
3. **Hydrate (inside `kernel.flow.dispatch`, `access: 'system'`):** Verifies `acting_user_id = flow.enabled_by` is still active and authorized (Section 6.2), checks module enablement via `runtime.appOn(orgId, mod, { fresh: true })`, and hydrates the allowlisted typed trigger snapshot inside the tenant RLS transaction while applying the acting user's live visibility and legal-entity scope (including confidential eSign/meeting guards). If the acting user cannot view the triggering record, the run ends cleanly with `status = 'blocked'`, `reason_code = 'RECORD_UNREADABLE'`.

### 3.2 Trigger Event Inventory (Verified Against Actual Codebase Emitters)

| Trigger Key | Module | Source / Status | Actual Emitted Outbox / Sweep Payload (IDs & Codes Only) | Hydrated Condition Fields |
| --- | --- | --- | --- | --- |
| `crm.deal.won` | `crm` | **Already emitted** (`modules/crm/src/deals.ts` + `modules/crm/src/deal-bulk.ts`; reuse existing event, do not double-emit) | `{ deal_id, party_id, ... }` (snake_case; normalized to `dealId`, `partyId`) | `deal.amount` (decimal), `deal.currency`, `deal.stageId`, `deal.ownerUserId`, `party.kind`, `party.hasTaxCode` |
| `crm.deal.stage_changed` | `crm` | **Add thin `ctx.emit()`** in `crm.deal.move` (Slice 1; non-won stage moves) | `{ dealId, partyId, stageId, fromStageId, stageKind }` | `deal.amount` (decimal), `deal.currency`, `deal.stageKind`, `deal.stageId`, `deal.fromStageId` |
| `crm.quote.accepted` | `crm` | **Add thin `ctx.emit()`** after sales order creation in BOTH `crm.quote.accept` AND `crm.quote.public_accept_finalize` (`modules/crm/src/sales-orders.ts`, Slice 1) | `{ quoteId, dealId, partyId, salesOrderId }` | `quote.total` (decimal), `quote.currency`, `deal.id`, `salesOrder.id`, `party.kind` |
| `crm.booking.scheduled` | `crm` | **Already emitted** (`modules/crm/src/bookings.ts`) | `{ booking_id, starts_at }` (snake_case; normalized to `bookingId`) | `booking.eventTypeId`, `booking.hostUserId`, `booking.hasDeal`, `party.kind` |
| `crm.booking.cancelled` | `crm` | **Already emitted** (`modules/crm/src/bookings.ts`) | `{ booking_id, by, agent_task? }` (snake_case; normalized to `bookingId`) | `booking.eventTypeId`, `booking.hostUserId`, `party.kind` |
| `crm.deal.stale` | `crm` | **Scheduled sweep** (`Asia/Ho_Chi_Minh`, Slice 2) | Derived UUID `v5(orgId:dealId:staleDaysBucket)` + `{ dealId }` | `deal.staleDays`, `deal.amount` (decimal), `deal.stageId`, `deal.ownerUserId` |
| `sign.envelope.completed` | `sign` | **Already emitted** (`modules/sign/src/commands.ts`) | `{ envelopeId, sourceKind, sourceId, sealedFileId, sealedSha256, certificateCode }` | `envelope.sourceKind`, `envelope.confidential`, `envelope.hasDeal`, `envelope.hasDeposit` |
| `sign.envelope.expiring_soon` | `sign` | **Scheduled sweep** (Slice 2) | Derived UUID `v5(orgId:envelopeId:daysLeftBucket)` + `{ envelopeId }` | `envelope.daysUntilExpiry`, `envelope.sourceKind`, `envelope.confidential` |
| `finance.payment_collection.received` | `finance` | **Already emitted** (`modules/finance/src/payment-collection.ts`) | `{ eventId, provider, intentId, vaAssignmentId, referenceKind, referenceId, amount, currency, proposalId? }` | `collection.amount` (decimal), `collection.currency`, `collection.provider`, `collection.legalEntityId`, `collection.hasExistingProposal` |
| `finance.voucher.recorded` | `finance` | **Already emitted** (`modules/finance/src/cash-voucher.ts`) | `{ voucherId, journalEntryId, type, number }` | `voucher.type`, `voucher.amount` (decimal), `voucher.legalEntityId` |
| `finance.invoice.overdue` | `finance` | **Scheduled sweep** (Slice 2) | Derived UUID `v5(orgId:invoiceId:overdueBucket)` + `{ invoiceId }` | `invoice.overdueDays`, `invoice.amountDue` (decimal), `invoice.currency`, `invoice.legalEntityId`, `party.hasZaloConsent` |
| `projects.task.created` | `projects` | **Already emitted** (`modules/projects/src/projects.ts`) | `{ projectId, taskId }` | `task.projectId`, `task.priority`, `task.issueType`, `task.status`, `task.assigneeUserId` |
| `projects.cycle.completed` | `projects` | **Already emitted** (`modules/projects/src/cycles.ts`) | `{ projectId, cycleId }` | `cycle.projectId`, `cycle.completedCount`, `cycle.totalCount` |
| `projects.budget.threshold_crossed` | `projects` | **Already emitted** (`modules/projects/src/shared.ts`) | `{ projectId, previousTier, costAlertTier, marginNegativeCrossed, crossedThresholds }` | `budget.projectId`, `budget.usedPercent`, `budget.costAlertTier`, `budget.currency` |
| `meetings.minutes.published` | `meetings` | **Already emitted** (`modules/meetings/src/results.ts`) | `{ meetingId, publishedAt }` | `meeting.actionItemCount`, `meeting.hasDeal`, `meeting.hasProject`, `meeting.visibility` |
| `hr.leave.approved` | `hr` | **Add thin `ctx.emit()`** in `hr.leave_request.approve_final` (`modules/hr/src/leave-requests.ts`, Slice 1) | `{ leaveRequestId, employeeId, legalEntityId, daysCount }` | `leave.daysCount`, `leave.kind`, `leave.departmentId`, `leave.legalEntityId` |
| `hr.payslip.published` | `hr` | **Already emitted** (`modules/hr/src/payroll-run.ts`, `modules/hr/src/payslip-chat.ts`) | `{ runId, legalEntityId }` | `payroll.period`, `payroll.legalEntityId` |
| `kernel.conversation.inbound_recorded` | `crm` (held by `outbox-hold.ts` when `crm` is off) | **Already emitted** (`packages/kernel/src/conversations.ts`) | `{ conversationId, messageId, kind, provider, partyId, occurredAt, isAutoReply, fromBot }` | `conversation.provider`, `conversation.kind`, `conversation.isUnassigned`, `conversation.isFirstMessage`, `party.kind` |
| `social.variant.outperforming` | `social` | **Already emitted** (`modules/social/src/outperforming.ts`) | `{ post_id, variant_id, connection_id, ratio, reach_ratio }` (snake_case; normalized to `postId`, `variantId`, `connectionId`) | `variant.provider`, `variant.postId`, `variant.ratio` |
| `schedule.cron` | `kernel` | **Scheduled sweep** (`Asia/Ho_Chi_Minh`, Slice 2) | Derived UUID `v5(orgId:flowId:windowIso)` | `schedule.weekday`, `schedule.dayOfMonth`, `schedule.hour` |

Confidentiality rule: Triggers from `sign` (`envelope.confidential = true` or `sourceKind IN ('hr_contract', 'meeting_minutes')`) and `meetings` (`visibility = 'private'`) strictly enforce the acting user's visibility check during hydration, block AI steps from reading restricted document bodies unless explicitly permitted by existing module privacy guards, and redact `input_summary`/`output_summary` to IDs and codes only.

---

## 4. Safe Deterministic Condition DSL

Conditions are evaluated by a pure TypeScript module (`packages/kernel/src/automation-flow-dsl.ts`, erasable TypeScript, zero `eval`, zero `new Function`, zero dynamic regex, zero prototype lookups).

### 4.1 Schema & Complexity Bounds

```ts
export type FlowConditionOp =
  | 'eq' | 'neq'
  | 'in' | 'not_in'
  | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'not_contains' | 'starts_with'
  | 'is_set' | 'is_empty';

export interface FlowConditionLeaf {
  kind: 'rule';
  field: string;          // must exist in trigger's static allowlist
  op: FlowConditionOp;
  value?: string | number | boolean | readonly (string | number)[];
}

export interface FlowConditionGroup {
  kind: 'group';
  combinator: 'and' | 'or';
  rules: readonly (FlowConditionLeaf | FlowConditionGroup)[];
}
```

Hard validation limits (enforced in Zod on save AND before evaluation):
- Max group nesting depth: **2** (root group + at most 1 nested group).
- Max total leaf rules: **15**.
- Max `in` / `not_in` list size: **25** items.
- Max string operand length: **200** UTF-16 code units.
- Max serialized JSON size: **8,192** bytes.

### 4.2 Type-Safe Evaluation Semantics

- **Money & decimal fields** (`deal.amount`, `quote.total`, `invoice.amountDue`, `collection.amount`, `voucher.amount`): stored and compared strictly as decimal strings via `Decimal` from `@ludy/l10n-vn` (`decimal.js`) for all `eq`, `neq`, `gt`, `gte`, `lt`, `lte` operators; never parsed with JS `Number` or `parseFloat`.
- **String comparisons** (`contains`, `not_contains`, `starts_with`, `eq`): NFC-normalized lowercase comparison (Vietnamese diacritics safe) using plain substring checks (zero ReDoS risk).
- **Unknown/missing fields:** Fail closed (`false`) except `is_empty` (`true` on `null`/`undefined`/`''`).
- **Template interpolation (`{{trigger.field}}`, `{{steps.<step_id>.field}}`):** Pure single-pass token lookup over a `Map` built from allowlisted output keys. Blocks `__proto__`, `constructor`, `prototype`, nested braces, and enforces per-field output caps (for example, `<= 200` chars for task titles, `<= 2,000` chars for internal messages/drafts).

---

## 5. Metered AI Step Contract (`packages/agent`)

### 5.1 Four Zero-Tool Structured AI Step Kinds

Every AI step executes strictly inside `packages/agent/src/automation-flows.ts` with **zero tool calls** (`EMPTY_TOOLSET_HASH`), strict Zod structured output, `<<< >>>` nonce fencing for untrusted customer/record text (ADR-0018), and deterministic output guards (`summaryNumbersOutside`, link/HTML/injection guards):

| Step Kind | `AI_FEATURES` Key | Budget Module | Output Contract | Tainted? |
| --- | --- | --- | --- | --- |
| `ai.classify` | `flows.classify` | `kernel` | Closed enum label from step's `allowedLabels` (<= 10 items) + `urgency` (`low\|normal\|high`) + short reason (<= 160 chars) | `true` |
| `ai.extract` | `flows.extract` | `kernel` | Bounded key/value map (<= 8 fields) with verbatim substring grounding verified in code; ungrounded fields dropped | `true` |
| `ai.summarize` | `flows.summarize` | `kernel` | 2 to 4 plain sentences (<= 600 chars) in `vi` or `en`; rejected whole if ungrounded numbers, URLs, or done-claims appear | `true` |
| `ai.draft` | `flows.draft` | `kernel` | Subject (optional, <= 140 chars) + body (<= 1,500 chars) in `vi` or `en`; **can only feed an R2/R3 Proposal or internal note** | `true` |

### 5.2 Metering, 4-Level Kill Switches & Queue Isolation

- **Queue Isolation (`job-egress` invariant):** Deterministic execution runs in `automation-flow-run` (`egress: 'none'`). When a flow reaches an `ai.*` step, it sets `automation_flow_run.status = 'waiting_ai'` and enqueues `automation-flow-ai` (`egress: ['provider:ai']`, injected via `WorkerDeps.flowAiRunner`). After the AI step settles, the continuation enqueues `automation-flow-run` to resume at `next_step_index`. Both `PENDING_DEPS` (`flowAiRunner`) and `OTHER_SENDS` / `OTHER_SENDS_PENDING` (`otherSendKey('automation-flow-run handler', QUEUES.automationFlowAi)`) are staged ahead of time in the Slice 1a prep PR (Section 9) so `Invariant suite (from base)` stays green.
- **Single Metering Door & `ai_step_id` Linkage:** Inside `automation-flow-ai`, the worker enters `withAiScope({ orgId, meter })` and executes strictly through `metered(feature, ...)` ([meter.ts](../../packages/agent/src/meter.ts)). In Slice 2, `kernel.ai.step.record` ([ai-budget.ts](../../packages/kernel/src/ai-budget.ts)) and `AiMeter.step` are extended to return `{ recorded: true, stepId }` so `automation_flow_step_run.ai_step_id` stores the exact `ludy_kernel.ai_step.id` (nullable if best-effort step recording failed), and token totals are added onto `automation_flow_run.ai_tokens_in` / `ai_tokens_out`.
- **Canonical Coworker Keys & 4-Level Kill Switch Pre-Check:** Flow AI steps reference optional coworker attribution strictly by canonical `CoworkerKey` (`'gm' | 'finance' | 'sales' | 'marketing' | 'analytics' | 'system'` from `packages/kernel-contract/src/coworkers.ts`), never raw persona display strings. Before reserving budget or calling the model, the worker checks all 4 levels:
  1. **Global deployment switch:** `ludy_kernel.global_kill_switch_on('ai')`
  2. **Org switch:** active row in `ludy_kernel.kill_switch` (`scope = 'org'`)
  3. **Module switch:** active row in `ludy_kernel.kill_switch` (`scope = 'module'`, `target IN ('kernel', triggerModule)`)
  4. **Agent switch:** active row in `ludy_kernel.kill_switch` (`scope = 'agent'`, matching the lowercase `ludy_kernel.agent.id` UUIDs resolved for the step's `CoworkerKey` / module in `ludy_kernel.agent` + `position`, respecting `kill_switch_target_canonical`)

### 5.3 AI-Off & Out-of-Budget Graceful Degradation & Taint Propagation (P03)

Every AI step declares `onAiUnavailable: 'use_deterministic_fallback' | 'skip_step' | 'stop_run'` (default `'use_deterministic_fallback'` on starter templates):
- If AI is disabled (`AI_ENABLED=false`), any of the 4 kill switches is engaged, or `metered()` throws `AiBudgetExhaustedError`:
  - `use_deterministic_fallback`: runs a pure deterministic rule/template (for example, keyword classifier or localized fixed Vietnamese reminder template), records `execution_mode = 'ai_fallback'`, `error_code = 'AI_OFF' | 'AI_KILL_SWITCH' | 'AI_BUDGET_EXHAUSTED'`, and continues downstream steps cleanly.
  - `skip_step`: marks step `skipped` and continues if downstream steps do not require its output.
  - `stop_run`: ends the run cleanly as `partial` or `skipped` without crashing or dead-lettering `pg-boss`.
- **Mandatory Taint Propagation (P03):** Any AI step output sets `tainted = true` in the run context.
  1. Any downstream `ludy_kernel.proposal` consuming tainted fields is stamped `tainted = true`, forcing human review forever under [approval.ts](../../packages/kernel/src/approval.ts).
  2. Any downstream auto-created internal task (`kernel.flow.create_task` / `projects.flow.create_task`) whose title or description interpolates an AI step output MUST set `ludy_kernel.task.tainted = true`, preventing a downstream AI coworker from waking on AI-generated task text as trusted input (`AGENTS.md`, P03).

---

## 6. Risk-Tier Guardrails, Threat Model & Invariant Test Specification

### 6.1 R0/R1 Auto-Run vs R2/R3 Proposal Enforcement (Owner Decision A2)

Risk classification is owned exclusively by the server's static Action Registry (`packages/kernel/src/automation-flow-actions.ts`) and cross-checked against `Runtime` command metadata:

| Risk / Side-Effect Class | Execution Behavior | Allowed Flow Actions (Concrete Commands) |
| --- | --- | --- |
| **Auto-Run Tier** (`risk IN ('R0', 'R1')` AND `sideEffect === 'internal'` AND non-financial/non-contract) | Executed inside `kernel.flow.dispatch` (`access: 'system'`) via `ctx.run()` against `access: 'system'` flow-action commands after live `acting_user_id` permission, channel/entity scope, and record visibility verification (`execution_mode = 'auto_executed'`). | `projects.flow.create_project_from_template`, `projects.flow.create_task`, `kernel.flow.create_task` (with `tainted` propagation), `crm.flow.move_deal` (internal stage move), `kernel.flow.assign_conversation`, `kernel.flow.add_conversation_note`, `kernel.calendar.leave_block_add` (new R1 internal-only employee OOO calendar block, zero external sync), `messenger.message.system_post` (already `access: 'system'`, after verifying `acting_user_id` is a channel member), `kernel.notification.dispatch` (already `access: 'system'`) |
| **Proposal-Only Tier** (ALL `R2`/`R3` commands, ANY `sideEffect !== 'internal'` including `'external'`, `'financial'`, `'legal'`, `'irreversible'`, ALL invoices, money postings, payment reminders, outbound customer messages, ad spend, contracts) | **NEVER executes directly.** Calls `kernel.proposal.request_from_flow` (`access: 'system'`), runs the command's registered `FLOW_PROPOSAL_PREPARERS` validator, and inserts a `pending` row in `ludy_kernel.proposal` with `source_flow_id`, `source_flow_run_id`, `legal_entity_id` (required `NOT NULL`, matching `payload.legalEntityId`), `tainted`, `eligible_approvers`, and `authors = [{ type: 'system', component: 'kernel.flows' }]`. | `finance.voucher.record` (batch-eligible), `finance.einvoice_draft.create_approved` (new Slice 2 proposal twin for sales/deposit invoice draft creation, distinct from legal issuance `finance.einvoice.issue`), `finance.payment_reminder.send_approved` (new Slice 2 proposal twin), `kernel.conversation.reply_approved` ([engage-proposals.ts](../../packages/kernel-contract/src/engage-proposals.ts)), `crm.quote.send_approved`, `crm.booking.zns_remind_approved`, `crm.order.zns_notify_approved`, `ads.campaign.launch`, `email.campaign.schedule_approved` |

Key approval, system-actor dispatch & `proposal_status_guard` alignment details:
- **System-Actor Action Adapters (Zero `FORBIDDEN` under `SystemActor`):** Because `kernel.flow.dispatch` runs under `SystemActor` (`access: 'system'`) and `ctx.run()` propagates the parent `SystemActor`, calling user-scoped commands (`projects.project.create_from_template`, `projects.task.create`, `kernel.task.create`, `crm.deal.move`, `kernel.conversation.assign`, `kernel.conversation.note`) directly would fail with `FORBIDDEN` (`userOf(ctx.actor)` / `requireUser(ctx)` rejects non-`user` actors). Therefore, Slice 1b adds six dedicated `access: 'system'`, `risk: 'R1'`, `sideEffect: 'internal'` adapter commands that reuse the existing core domain helpers while accepting validated `{ actingUserId, flowId, flowRunId, ... }` input:
  1. `projects.flow.create_project_from_template` (`modules/projects/src/templates.ts`): verifies live `actingUserId` `owner`/`admin` membership and template visibility, invokes the shared template-instantiation helper with `created_by = actingUserId`.
  2. `projects.flow.create_task` (`modules/projects/src/projects.ts`): verifies live `actingUserId` write access on the target non-archived project/cycle, invokes the shared task helper, and explicitly persists `ludy_kernel.task.tainted = input.tainted`.
  3. `kernel.flow.create_task` (`packages/kernel/src/agents.ts`): verifies live `actingUserId` active membership and target position, wraps the shared task insert helper, and explicitly persists `ludy_kernel.task.tainted = input.tainted` (unlike `kernel.task.create`, which hardcodes `tainted: false`).
  4. `crm.flow.move_deal` (`modules/crm/src/deals.ts`): verifies live `actingUserId` CRM editor access and target stage validity, invokes the shared deal-move helper with `updated_by = actingUserId`.
  5. `kernel.flow.assign_conversation` (`packages/kernel/src/conversations.ts`): verifies live `actingUserId` write access on `conversation.kind` and `channel_connection_id` plus `assigneeCanHandle` for the target assignee, then invokes the shared assignment helper.
  6. `kernel.flow.add_conversation_note` (`packages/kernel/src/conversations.ts`): verifies live `actingUserId` write access on the target conversation thread and writes the internal note with `author_user_id = actingUserId`.
  - Together with `kernel.calendar.leave_block_add` (new `access: 'system'`), `messenger.message.system_post` (already `access: 'system'`), and `kernel.notification.dispatch` (already `access: 'system'`), every R0/R1 auto-run action executes cleanly under `SystemActor`, cannot be called from HTTP/MCP user endpoints (`access: 'system'`), enforces live `actingUserId` authorization, and records `{ flowId, flowRunId, actingUserId }` in `audit_event`.
- **Fail-closed check:** Any action not in the static allowlist is rejected at save time AND refused at execution time (`ACTION_NOT_ALLOWED`). Any action whose underlying `Runtime` command has `risk IN ('R2', 'R3')`, `sideEffect !== 'internal'`, or `hasApprovalPolicy(cmd)` in [approval.ts](../../packages/kernel/src/approval.ts) is unconditionally forced into `proposal_enqueued`.
- **Why `kernel.proposal.request_from_flow` runs as `access: 'system'`:**
  1. `ludy_kernel.proposal_status_guard` requires user-context inserts to carry ONLY the calling user in `authors` (whereas system-context inserts like `kernel.proposal.request_system` in [commands.ts](../../packages/kernel/src/commands.ts) carry `[{ type: 'system', component: 'kernel.flows' }]`).
  2. Recording system authorship (with `acting_user_id` audited in `audit_event` and `source_flow_id` stored on `proposal`) also prevents deadlocking 2-person SMEs on the `accountant` preset (`ledgerChiefAccountantOnly = true`) if their sole Chief Accountant enabled a finance flow, while preserving full human approval, P11 step-up MFA, and P12 live role eligibility!
- **Dedicated `FLOW_PROPOSAL_PREPARERS`:** Because `ENGAGE_PROPOSALS` are created directly by `kernel.mcp.propose` and do not exist in `PROPOSAL_PREPARERS` or `SYSTEM_PREPARERS`, Slice 1/2 introduces `FLOW_PROPOSAL_PREPARERS` which validates target IDs, resolves `legal_entity_id` (required `NOT NULL`), builds canonical `proposalKind` and payload, and marks `tainted = true` whenever an AI step contributed.
- **4-site registration for new proposal commands (`finance.einvoice_draft.create_approved`, `finance.payment_reminder.send_approved`):** Slice 2 registers both across: (1) `PROPOSAL_COMMANDS` in `packages/kernel/src/commands.ts`, (2) `POLICIES` + `APPROVAL_POLICY_VERSION` bump in `packages/kernel/src/approval.ts`, (3) SQL function `ludy_kernel.approval_command_policy`, and (4) SQL function `ludy_kernel.approval_command_live`.
- **Respecting `SINGLE_APPROVAL_COMMANDS` in Batch Approval (`kernel.proposal.approve_many`):**
  - Existing ADR-0043/0044/0051 rules in `packages/kernel/src/commands.ts` (`SINGLE_APPROVAL_COMMANDS`) forbid bulk approval for `finance.einvoice.issue`, `ads.campaign.launch`, and all `ENGAGE_PROPOSALS` (`BULK_NOT_ALLOWED`). Ludy Flows **strictly preserves** this invariant:
    - **Batch-approvable bucket (`kernel.proposal.approve_many`):** `finance.voucher.record`, plus `finance.einvoice_draft.create_approved` and `finance.payment_reminder.send_approved` (explicitly configured as batch-eligible with their refusal codes added to `BULK_ITEM_REFUSALS` and eligible roles/permissions verified).
    - **Single-card approval bucket (`kernel.proposal.approve`):** `ads.campaign.launch`, `finance.einvoice.issue`, and all `ENGAGE_PROPOSALS` (`kernel.conversation.reply_approved`, `crm.quote.send_approved`, etc.), rendered with a clear 1-click per-card Approve button in the flow's Pending Approvals list.

### 6.2 Scoped Worker Authorization (Zero Privilege Escalation, Zero Stored Sessions)

In Ludy, `ludy_worker` runs exclusively in `enter_system_context` (`ludy_kernel.enter_user_context` is restricted to `ludy_app` with a live signed session token, and `enter_context(uuid, uuid)` is revoked). Ludy Flows NEVER stores user session tokens or bypasses authentication. Instead, following the established `projects.automation.dispatch` pattern:
- Only org members with role `owner` or `admin` may create, edit, enable, or pause flows.
- `kernel.flow.dispatch` (`access: 'system'`) executes inside the tenant RLS context and **re-verifies `acting_user_id = flow.enabled_by` live inside every run transaction**:
  1. Active row in `ludy_kernel.tenant_member` with `role IN ('owner', 'admin')` AND `ludy_kernel.user_account.disabled_at IS NULL`.
  2. Live `legal_entity_id` scope covers both the triggering record's entity and every target action's entity (preventing cross-entity privilege crossing).
  3. Live channel membership in `ludy_messenger` for any `messenger.message.system_post` target channel (preventing private-channel injection).
  4. Live record visibility check for confidential `sign` envelopes (`hr_contract`, `meeting_minutes`, `confidential = true`) and private `meetings`.
  5. All `required_modules` currently enabled for the org (`runtime.appOn(orgId, mod, { fresh: true })`).
- If `acting_user_id` was removed, demoted, disabled, or lost entity/channel access: the run fails closed (`status = 'blocked'`, `reason_code = 'ACTOR_REVOKED'`), the flow auto-pauses (`paused_reason = 'actor_permission_lost'`), and org owners/admins receive a `kernel.notification.dispatch` alert.

### 6.3 Loop Prevention, Crash-Safe Resume, Rate Limits & Circuit Breakers

| Threat | Defense |
| --- | --- |
| **Infinite self-trigger or cycle (A -> B -> A)** | Every outbox `event_id` emitted during a step (outer command + nested `ctx.run()`) is logged in `ludy_kernel.automation_flow_emitted_event`. On trigger, O(1) lookup on `(org_id, trigger_event_id)` inherits `causation_root_event_id`, `causation_parent_run_id`, and `recursion_depth + 1`. Same `flow_id` in ancestor chain is blocked (`LOOP_SELF_BLOCKED`); `recursion_depth > 3` is hard-blocked (`LOOP_DEPTH_EXCEEDED`). |
| **Duplicate delivery vs interrupted/crashed run** | `UNIQUE (org_id, flow_id, idempotency_key)` deduplicates deliveries: if the existing run is terminal (`succeeded`, `partial`, `waiting_approval`, `skipped`, `failed`, `blocked`), duplicate delivery is a no-op. If the existing run is non-terminal (`queued`/`running`/`waiting_ai`) with an expired lease (`lease_expires_at < pg_catalog.now()`), the worker atomically reclaims the lease (`FOR UPDATE SKIP LOCKED`) and resumes from `next_step_index`. Every mutating step passes deterministic `step_idempotency_key = flow:<run_id>:step:<step_index>` so completed steps never re-execute. |
| **Runaway event storm overloading pg-boss/Postgres** | Hard limits: `<= 30` enabled flows/org, `<= 10` scheduled flows/org, `<= 8` steps/flow, `<= 60` runs/hour and `<= 500` runs/day per flow, `<= 300` runs/hour and `<= 2,000` runs/day per org, `<= 5` concurrent active runs per org. Excess triggers fail closed (`RATE_LIMITED`) and never enqueue retry storms. |
| **Broken flow burning worker slots** | Circuit breaker: `consecutive_fails >= 10` auto-pauses the flow (`paused_reason = 'consecutive_failures'`) and notifies org owners/admins. |
| **Prompt injection from customer messages / PDFs** | Zero-tool AI steps, `<<< >>>` nonce fencing, strict Zod closed enums/schemas, deterministic output guards, mandatory `tainted = true` propagated to both proposals AND auto-created tasks. |

### 6.4 Invariant Test Specification (`apps/kernel/test/invariant/`)

1. **Base-Branch Prep PR (Slice 1a, merged before Slice 1b):**
   - Add `ROW_FACTORIES` and `PENDING_TABLES` for `ludy_kernel.automation_flow`, `automation_flow_run`, `automation_flow_step_run`, and `automation_flow_emitted_event` in `apps/kernel/test/invariant/rls-matrix.db.test.ts`.
   - Register `QUEUES.automationFlowRun` (`egress: 'none'`), `QUEUES.automationFlowAi` (`egress: ['provider:ai']`), `QUEUES.automationFlowSchedule` (`egress: 'none'`), and `QUEUES.automationFlowRetention` (`egress: 'none'`) in `JOB_EGRESS`, `flowAiRunner` in `PENDING_DEPS` ([job-egress.ts](../../apps/kernel/test/invariant/job-egress.ts)), and `otherSendKey('automation-flow-run handler', QUEUES.automationFlowAi)` in `OTHER_SENDS` + `OTHER_SENDS_PENDING` (`apps/kernel/test/invariant/job-egress.test.ts`).
2. **Slice 1b & Slice 2 Self-Contained Invariant Tests:**
   - `automation-flows-rls.db.test.ts`: proves zero cross-tenant read/write/trigger leakage across Org A and Org B, plus `org_purge` completeness and 90-day retention prune without violating `org_id NOT NULL` or `proposal_status_guard`.
   - `automation-flows-risk-gate.db.test.ts`: proves every R2/R3 and `sideEffect !== 'internal'` action NEVER auto-executes, always creates a `pending` `ludy_kernel.proposal` with `source_flow_id` and `source_flow_run_id`, respects `SINGLE_APPROVAL_COMMANDS`, and executes only after valid human approval.
   - `automation-flows-privilege.db.test.ts`: proves demoting/disabling/removing `enabled_by` blocks execution (`ACTOR_REVOKED`) and auto-pauses the flow; proves cross-legal-entity, non-member Messenger channel, and confidential eSign/meeting reads are refused; and proves `kernel.flow.dispatch` executes every R0/R1 `access: 'system'` action adapter end-to-end under `SystemActor` without `FORBIDDEN` when `acting_user_id` is authorized, while failing closed when `acting_user_id` lacks access to the target project, deal, conversation, or channel.
   - `automation-flows-loop-quota.db.test.ts`: proves self-loops stop at depth 1, nested `ctx.run()` emitted events are captured in `automation_flow_emitted_event`, transitive chains stop at depth 3 (`LOOP_DEPTH_EXCEEDED`), crashed runs resume cleanly without duplicating step side effects, and rate caps fail closed (`RATE_LIMITED`).
   - `automation-flows-ai-guard.db.test.ts` (Slice 2): proves all 4 kill-switch levels (using canonical agent UUIDs) + `AiBudgetExhaustedError` + `AI_ENABLED=false` never call the model, degrade cleanly while deterministic R0/R1 steps succeed, and propagate `tainted = true` to BOTH proposals and auto-created `ludy_kernel.task` rows.

---

## 7. Curated Vietnamese OPC/SME Starter Template Catalog (12 One-Click Templates)

All 12 templates install in 1 click via `kernel.flow.install_template`, auto-wiring the org's defaults (default Teamwork project/template, default Messenger general channel, default legal entity) and hiding/badging any template whose required modules are disabled.

| # | `template_key` | Vietnamese Display Title (EN Summary) | Required Modules | Trigger | Optional AI Step (AI-Off Fallback) | R0/R1 Auto Actions | R2/R3 Proposal Actions (Human Approval) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `deal_won_handoff` | **Chốt deal -> Mở dự án & nháp hóa đơn** (Deal won -> project kickoff + invoice draft proposal) | `crm`, `projects`, `finance`, `messenger` | `crm.deal.won` | None (100% deterministic) | Create Teamwork project/tasks (`projects.flow.create_project_from_template`); post internal Messenger handoff card (`messenger.message.system_post`) | Enqueue Finance sales invoice draft proposal (`finance.einvoice_draft.create_approved`, batch-eligible) |
| 2 | `esign_signed_close_deposit` | **Ký xong eSign -> Chốt CRM & nháp hóa đơn cọc** (eSign completed -> update CRM + deposit invoice draft) | `sign`, `crm`, `finance` | `sign.envelope.completed` | None (100% deterministic) | Move linked CRM deal stage (`crm.flow.move_deal`); notify owner (`kernel.notification.dispatch`) | Enqueue Finance deposit invoice draft proposal (`finance.einvoice_draft.create_approved`, batch-eligible) |
| 3 | `invoice_overdue_7d_reminder` | **Hóa đơn quá hạn > 7 ngày -> Ly soạn nhắc nợ** (Overdue > 7d -> draft payment reminder) | `finance` | `finance.invoice.overdue` (`overdueDays >= 7`) | `ai.draft` (coworker `finance`; deterministic VI template fallback) | None | Enqueue payment reminder proposal (`finance.payment_reminder.send_approved`, batch-eligible) |
| 4 | `inbound_message_triage_reply` | **Tin nhắn khách mới -> Phân loại, giao việc & nháp trả lời** (Inbound message -> triage + draft reply) | `crm` (per `outbox-hold.ts`) | `kernel.conversation.inbound_recorded` | `ai.classify` (intent/urgency; keyword fallback) + `ai.draft` (coworker `sales`; fixed greeting fallback) | Add internal note (`kernel.flow.add_conversation_note`); assign teammate (`kernel.flow.assign_conversation`) | Enqueue outbound reply proposal (`kernel.conversation.reply_approved`, single-card approval per ADR-0051) |
| 5 | `meeting_minutes_followup_tasks` | **Xuất biên bản họp -> Tạo việc theo dõi & báo kênh** (Minutes published -> tasks + channel recap) | `meetings`, `projects`, `messenger` | `meetings.minutes.published` | None (100% deterministic) | Create Teamwork tasks for action items (`projects.flow.create_task`); post recap card to Messenger (`messenger.message.system_post`) | None (100% R1 internal auto) |
| 6 | `hr_leave_calendar_block` | **Duyệt nghỉ phép -> Chặn lịch nội bộ & báo trưởng nhóm** (HR leave approved -> employee internal OOO block + alert) | `hr`, `messenger` | `hr.leave.approved` | None (100% deterministic) | Block employee's internal Unified Calendar (`kernel.calendar.leave_block_add`, zero external sync); notify team lead (`kernel.notification.dispatch`) | None (100% R1 internal auto) |
| 7 | `quote_accepted_kickoff` | **Khách duyệt báo giá -> Tạo việc triển khai & nháp hóa đơn** (Quote accepted -> kickoff + invoice draft proposal) | `crm`, `projects`, `finance` | `crm.quote.accepted` (covers manual + public self-accept) | None (100% deterministic) | Create kickoff task in Teamwork (`projects.flow.create_task`); notify deal owner (`kernel.notification.dispatch`) | Enqueue Finance sales invoice draft proposal (`finance.einvoice_draft.create_approved`, batch-eligible) |
| 8 | `payment_received_alert_voucher` | **Tiền về tài khoản -> Báo nội bộ & liên kết phiếu thu** (Payment received -> alert + link/fallback receipt voucher proposal) | `finance`, `messenger` | `finance.payment_collection.received` | None (100% deterministic) | Post internal Messenger notification card (`messenger.message.system_post`) linking existing `proposalId` when already created by `payment-collection.ts` | Only if `proposalId` is null and eligible: enqueue `finance.voucher.record` proposal (batch-eligible; zero duplicate receipt proposals) |
| 9 | `booking_scheduled_prep_brief` | **Khách đặt lịch hẹn -> Tóm tắt chuẩn bị & tạo việc** (Booking scheduled -> pre-meeting brief + tainted task) | `crm`, `messenger` | `crm.booking.scheduled` | `ai.summarize` (coworker `sales`; deterministic contact facts list fallback) | Create prep task (`kernel.flow.create_task` with `tainted: true` when AI-authored); post internal prep card (`messenger.message.system_post`) | None (100% R1 internal auto) |
| 10 | `deal_stale_14d_followup` | **Cơ hội im lặng > 14 ngày -> Nhắc sale & nháp hỏi thăm** (Stale deal > 14d -> alert + follow-up draft) | `crm` | `crm.deal.stale` (`staleDays >= 14`) | `ai.draft` (coworker `sales`; deterministic template fallback) | Notify deal owner (`kernel.notification.dispatch`) | Enqueue outbound follow-up proposal (`kernel.conversation.reply_approved`, single-card approval per ADR-0051) |
| 11 | `project_budget_80pct_alert` | **Dự án chạm 80% ngân sách -> Cảnh báo chủ doanh nghiệp** (Project budget >= 80% -> executive alert) | `projects`, `messenger` | `projects.budget.threshold_crossed` (`usedPercent >= 80`) | `ai.summarize` (coworker `gm`; deterministic metrics summary fallback) | Post alert card to project Messenger channel; notify owner & project lead (`kernel.notification.dispatch`) | None (100% R1 internal auto) |
| 12 | `social_outperforming_boost_proposal` | **Bài đăng tương tác tốt -> Đề xuất ngân sách chạy Ads** (Outperforming post -> ad boost proposal) | `social`, `ads` | `social.variant.outperforming` | None (100% deterministic) | Notify marketing owner (`kernel.notification.dispatch`) | Enqueue Ads launch/boost proposal (`ads.campaign.launch`, single-card approval per ADR-0043) |

Solo-org (`ORG_KIND_APPS_OFF.solo`) readiness: Templates `#3`, `#5`, `#8`, and `#11` rely strictly on `finance`, `projects`, `meetings`, and `messenger` and work out of the box on a brand-new `solo` org with zero extra modules enabled (Template `#4` activates automatically once `crm` is enabled).

---

## 8. UI & UX Specification (`Ludy AI -> Flows` / `Tự động hóa`)

- **Navigation & Screen Registration:** Register BOTH `routes: [{ path: 'ai-flows' }]` AND `nav: [{ app: 'ai', group: 'ai', path: 'ai-flows', label: 'aiFlows' }]` in [screens.ts](../../packages/kernel-contract/src/screens.ts) (so `apps/app/test/module-screens.test.ts` stays green) under `Ludy AI` alongside `agents`, `ai-usage`, and `ai-connections`.
- **Role Visibility:** Matches `ai-usage` and `ai-connections`: `owner` and `admin` have full create/edit/enable/pause/archive controls; `member` and `viewer` see read-only status (or hidden management actions).
- **Core Surfaces (`apps/app/src/routes/ai-flows.tsx`):**
  1. **Template Gallery (`Mẫu có sẵn`):** Clean card grid grouped by workflow category (`Bán hàng & Hợp đồng`, `Tài chính & Công nợ`, `Vận hành & Nhân sự`, `Chăm sóc khách hàng`). Each card displays clear badges: `Tự động (R0/R1)` and/or `Chờ duyệt (R2/R3)`, optional `Có AI (đo ngân sách)` badge, required modules status, and a 1-click **`Bật ngay`** button.
  2. **My Flows List (`Luồng của tôi`):** Compact list with instant Pause/Resume toggle (`R1`, no MFA friction for pausing), status indicator (`Đang chạy` / `Tạm dừng` / `Tự dừng do lỗi`), 30-day run count, AI tokens used, pending proposals badge, and quick `Chạy thử` (Dry-Run) + `Lịch sử` actions.
  3. **Visual Step Builder (`Trigger -> Conditions -> Steps`):** Linear vertical flow cards (designed for non-technical SME owners, no complex node-graph clutter):
     - **Trigger card:** Pick event or schedule + typed trigger config.
     - **Condition group card:** Add up to 15 typed `AND`/`OR` rules using only the trigger's allowlisted fields.
     - **Ordered Step cards (1 to 8):** Add deterministic R0/R1 actions, metered AI steps (with explicit `Khi AI tắt` fallback selector), or R2/R3 proposal actions. Every step shows a server-derived risk pill (`Tự động` vs `Tạo đề xuất chờ duyệt`).
     - **Read-Only Dry-Run Preview:** Tests conditions against up to 20 recent readable records in a read-only transaction (zero writes, zero AI calls, zero notifications).
  4. **Run History & Step Trace Drawer + Approval Inbox Bridge:**
     - Lists recent runs with status, trigger event, duration, AI token usage, and linked proposals.
     - Expanding a run shows each step's execution mode (`auto_executed` / `proposal_enqueued` / `ai_executed` / `ai_fallback` / `skipped`), redacted input/output summary, and deep link to the resulting proposal or created record.
     - Pending proposals are cleanly split into two action groups preserving `SINGLE_APPROVAL_COMMANDS`:
       - **`Duyệt hàng loạt (N đề xuất)`:** opens the Approval Inbox pre-filtered by `source_flow_id` for batch-eligible proposals (`kernel.proposal.approve_many`).
       - **`Duyệt từng mục (M đề xuất)`:** links directly to single-card-only proposals (`ads.campaign.launch`, `ENGAGE_PROPOSALS`, `finance.einvoice.issue`) for 1-click individual review.
- **Quality & Accessibility Bar:** Responsive at `1440px` desktop and `375px` mobile; Light and Dark modes using semantic CSS tokens (`tools/ui-colors.mjs`); `>= 44px` touch targets on mobile; WCAG 2.2 AA contrast; full keyboard navigation and ARIA labels; complete Vietnamese (`vi.ts`, full diacritics) and English (`en.ts`) copy.

---

## 9. Vertical Delivery Slices

Each slice is sized as an independently verifiable PR targeting `dev` (`Refs #13365`) with full migration, contract, kernel, test, and invariant coverage:

### Slice 0 (This Document) - Architecture & Delivery Plan
- **Deliverable:** `docs/plan/ludy-flows.md` (this spec).
- **Gate:** `pnpm docs:check`, dual pre-PR security/architecture review, PO acceptance.

### Slice 1a - Base-Branch Invariant Staging Prep PR (`priority:P1`, `kernel`, `line:platform`)
- **Why separate:** `Invariant suite (from base)` runs the base branch's `rls-matrix.db.test.ts` and `job-egress.test.ts` against every PR.
- **Scope:** Register `PENDING_TABLES` / `ROW_FACTORIES` for the 4 new `ludy_kernel.automation_flow*` tables, register the 4 new `pg-boss` queues in `JOB_EGRESS`, stage `flowAiRunner` in `PENDING_DEPS` ([job-egress.ts](../../apps/kernel/test/invariant/job-egress.ts)), and stage `otherSendKey('automation-flow-run handler', QUEUES.automationFlowAi)` in `OTHER_SENDS` + `OTHER_SENDS_PENDING`.

### Slice 1b - Core Schema, RLS, Engine, Outbox Relay & Security Invariants (`priority:P1`, `kernel`, `line:platform`)
- **Scope:**
  - Migration creating `ludy_kernel.automation_flow`, `automation_flow_run`, `automation_flow_step_run`, `automation_flow_emitted_event`, `ludy_kernel.proposal.source_flow_id` / `source_flow_run_id`, `ludy_kernel.automation_matching_flows`, `ludy_kernel.automation_flow_run_prune`, RLS, indexes, and updated `ludy_kernel.org_purge`.
  - `packages/kernel-contract/src/automation-flows.ts` (Zod schemas, DSL types, trigger/action constants, bounds).
  - `packages/kernel/src/automation-flow-dsl.ts` (pure deterministic evaluator using `decimal.js` + safe template interpolator), `packages/kernel/src/automation-flow-triggers.ts` (payload normalizers), and `packages/kernel/src/automation-flows.ts` (`kernel.flow.create`, `update`, `enable`, `pause`, `archive`, `list`, `get`, `runs.list`, `dry_run`, `dispatch`, `kernel.proposal.request_from_flow`, `FLOW_PROPOSAL_PREPARERS`, `kernel.calendar.leave_block_add`, manifest & offboarding registration).
  - Six `access: 'system'`, `risk: 'R1'`, `sideEffect: 'internal'` flow action adapters reusing existing domain helpers with live `actingUserId` authorization and taint propagation: `projects.flow.create_project_from_template` (`modules/projects/src/templates.ts`), `projects.flow.create_task` (`modules/projects/src/projects.ts`), `kernel.flow.create_task` (`packages/kernel/src/agents.ts`), `crm.flow.move_deal` (`modules/crm/src/deals.ts`), `kernel.flow.assign_conversation` and `kernel.flow.add_conversation_note` (`packages/kernel/src/conversations.ts`).
  - Thin ID/code-only `ctx.emit()` hooks for `crm.deal.stage_changed`, `crm.quote.accepted` (both `crm.quote.accept` and `crm.quote.public_accept_finalize`), and `hr.leave.approved` (reusing existing `crm.deal.won` and all other emitted events).
  - `apps/kernel/src/worker.ts` `relayBatch` hook + `apps/kernel/src/automation-flows-worker.ts` (`automation-flow-run` queue, `egress: 'none'`, crash-safe lease resumption).
  - Invariant suite (`automation-flows-rls.db.test.ts`, `automation-flows-risk-gate.db.test.ts`, `automation-flows-privilege.db.test.ts`, `automation-flows-loop-quota.db.test.ts`), including end-to-end `SystemActor` dispatch integration tests covering all R0/R1 flow action adapters (both authorized execution without `FORBIDDEN` and fail-closed rejection when `acting_user_id` loses permission).
- **Acceptance:** End-to-end DB tests prove creating/enabling a flow, triggering from real outbox events (including `crm.deal.won` and public quote self-accept), auto-executing every R0/R1 internal action adapter cleanly under `SystemActor` with live `acting_user_id` permission checks (zero `FORBIDDEN` for authorized runs, fail-closed for revoked/unauthorized actors), enqueuing R2/R3 proposals with source attribution, resuming crashed runs without duplicating side effects, and passing all security/loop/quota/RLS invariants.

### Slice 2 - Metered AI Steps, Scheduled Sweeps & 12 Curated Starter Templates (`priority:P1`, `kernel`, `line:platform`)
- **Scope:**
  - Add `flows.classify`, `flows.extract`, `flows.summarize`, `flows.draft` to `AI_FEATURES` in [meter.ts](../../packages/agent/src/meter.ts), extend `kernel.ai.step.record` + `AiMeter.step` to return `stepId`, and implement zero-tool structured runners with deterministic fallbacks in `packages/agent/src/automation-flows.ts`.
  - Implement `apps/kernel/src/automation-flows-ai-worker.ts` (`automation-flow-ai` queue, `egress: ['provider:ai']`, 4-level kill switch check resolving canonical agent UUIDs, `withAiScope` + `metered()`).
  - Implement bounded scheduled sweeps (`finance.invoice.overdue`, `crm.deal.stale`, `sign.envelope.expiring_soon`, `schedule.cron`) and 90-day retention sweep (`automation-flow-retention`).
  - Register `finance.einvoice_draft.create_approved` and `finance.payment_reminder.send_approved` across all 4 required policy sites (`PROPOSAL_COMMANDS`, `approval.ts` `POLICIES` + `APPROVAL_POLICY_VERSION`, `approval_command_policy`, `approval_command_live`) and wire batch-eligibility (`BULK_ITEM_REFUSALS`).
  - Ship all 12 curated starter templates + `kernel.flow.install_template` 1-click installer command + `automation-flows-ai-guard.db.test.ts` (verifying 4-level kill switches, AI-off fallback, and `tainted = true` propagation to both proposals and auto-created tasks).
- **Acceptance:** Every one of the 12 templates installs in 1 click, executes cleanly with AI on (metered in `ai_step` with `ai_step_id`) and with AI off / kill-switched / budget-exhausted (graceful deterministic fallback), avoids duplicate receipt proposals on Template #8, and passes all invariant tests.

### Slice 3 - Ludy Flows UI (`Ludy AI -> Flows`) & Approval Inbox Integration (`priority:P1`, `web`, `line:platform`)
- **Scope:**
  - Register `ai-flows` route + nav entry in `packages/kernel-contract/src/screens.ts` and `apps/app/src/router.tsx`.
  - Build `apps/app/src/routes/ai-flows.tsx` and modular components (Template Gallery, Active Flows list + instant kill/pause switch, Visual Step Builder, Dry-Run Preview, Run History & Step Trace drawer).
  - Wire `source_flow_id` filter & attribution badges in the Approval Inbox, separating batch-eligible proposals (`kernel.proposal.approve_many`) from single-card-only proposals (`SINGLE_APPROVAL_COMMANDS`).
  - Complete `vi.ts` / `en.ts` i18n, frontend unit tests (`apps/app/test/ai-flows.test.tsx`), and Beta browser dogfooding across `1440px` + `375px` in Light and Dark mode.
- **Acceptance:** An OPC/SME owner opens `Ludy AI -> Tự động hóa`, enables a cross-app template in 1 click, triggers a real event, inspects R0/R1 execution trace in the drawer, and approves queued R2/R3 proposals cleanly (batch approval for batch-eligible proposals, 1-click single approval for single-card-only proposals) with zero UI regressions.
