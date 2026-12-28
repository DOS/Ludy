<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Ludy Flows: Cross-App Automation Engine with Metered AI Steps & Safe-by-Default Guardrails

- **Epic:** [DOS/Ludy#13365](https://github.com/DOS/Ludy/issues/13365)
- **Product Line:** Platform (`line:platform`)
- **Priority:** `priority:P1`
- **Owner Decisions (2026-12-28, Platform PO chat, interactive popup A1 & A2):**
  - **A1 (Execution Order):** Run Pillar 1 (**Ludy Flows**) and Pillar 2 (**Vy Routines & Multi-Agent Orchestration**) in parallel first, followed by Pillars 3 and 4.
  - **A2 (Safe-by-Default Guardrail):** When a flow is enabled, internal **R0/R1** actions (tagging, categorizing, creating tasks/projects, summarizing, calendar blocks, internal chat cards/notifications) auto-run with full audit trace. Any **R2/R3** action (money posting, sales/deposit invoices, payment reminders, outbound customer email/chat/Zalo/WhatsApp, ad spend, contracts) **NEVER** auto-executes: it automatically enqueues a structured human-approval proposal (`ludy_kernel.proposal`) with source flow attribution for 1-click Batch Approval (`kernel.proposal.approve_many`).

---

## 1. OPC / SME Scope Gate & Architectural Invariants

Ludy Flows passes every check in [docs/product/scope.md](../product/scope.md) and [AGENTS.md](../../AGENTS.md):

1. **Monthly OPC/SME Fit:** Solo founders and Vietnamese SMEs repeat cross-app handoffs weekly (deal won -> project kickoff + invoice draft; eSign signed -> CRM update + deposit invoice; overdue invoice -> payment reminder; meeting minutes -> follow-up tasks; approved leave -> calendar block). Automating deterministic plumbing while keeping humans in charge of money and external communications removes hours of manual work per week.
2. **Smallest Useful Slice (Zero Setup):** One-click curated starter templates pre-wire sensible defaults (org's active project/channel/approver) so a solo founder or small team enables a working cross-app flow in one click with zero coding or blank-canvas setup. Templates whose required modules are switched off for the org (for example, `solo` orgs in [apps.ts](../../packages/kernel-contract/src/apps.ts)) stay cleanly badged or filtered out.
3. **AI Part Named & Safe When Off:** Optional AI steps (`ai.classify`, `ai.extract`, `ai.summarize`, `ai.draft`) live strictly in `packages/agent`, execute through `metered()` under `withAiScope` ([meter.ts](../../packages/agent/src/meter.ts)), honor all 4 kill-switch levels, mark every output `tainted = true`, and degrade cleanly to deterministic fallbacks when AI is off or out of budget.
4. **Vy Remains the Single Conversational Interface ([DESIGN.md](../../DESIGN.md) 1.1):** Ludy Flows is a declarative automation workspace under `Ludy AI -> Flows` (`Tự động hóa`), never a new chatbot drawer or `"Hỏi <coworker>"` widget. Users inspect and toggle flows visually, or ask Vy in the existing single conversational surface to draft/explain them.
5. **100% Standalone AGPL (`docker compose up`):** Zero dependency on DOS services. Runs on Postgres, `pg-boss`, and the deployment's OpenAI-compatible AI endpoint (optional).
6. **One Write Path & Tenancy:** Every state change executes through `Runtime.execute()`. Every new table lives in `ludy_kernel`, carries `org_id`, `PRIMARY KEY (org_id, id)`, RLS via `ludy_kernel.apply_tenant_rls`, `search_path = pg_catalog, pg_temp` on every SQL function, and registration in `ludy_kernel.org_purge`, `packages/kernel/src/manifest.ts`, and `packages/kernel/src/offboarding.ts`.
7. **Coexistence with Projects Wave 13/15A Automations:** Project-local board rules ([projects-automation-wave15a.md](projects-automation-wave15a.md), `ludy_projects.project_automation_*`) remain fast intra-project rules scoped to a single board. Ludy Flows (`ludy_kernel.automation_flow*`) is the org-level cross-app orchestration engine spanning CRM, Finance, eSign, Teamwork, HRM, Inbox/Messenger, Meetings, Calendar, and Marketing.

---

## 2. Database Schema (`ludy_kernel`)

All tables are added in an idempotent forward migration (`supabase/migrations/<14-digit UTC>_ludy_kernel_automation_flows.sql`) with `SPDX-License-Identifier: AGPL-3.0-only`.

### 2.1 `ludy_kernel.automation_flow`

Stores org-scoped flow definitions.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow (
  org_id            UUID        NOT NULL,
  id                UUID        NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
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
  PRIMARY KEY (org_id, id)
);
```

Notes:
- `required_modules` and `max_risk` are computed strictly server-side from the allowlisted trigger and action registry on every create/update command (never trusted from client input).
- `enabled_by` records the live user whose permission boundary the flow executes under (see Section 6.2). Updating an enabled flow's trigger, conditions, or steps refreshes `enabled_by` to the editing user and re-checks all permissions.

### 2.2 `ludy_kernel.automation_flow_run`

Stores one audit/execution record per triggered flow invocation.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow_run (
  org_id                  UUID        NOT NULL,
  id                      UUID        NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  flow_id                 UUID        NOT NULL,
  flow_version            INTEGER     NOT NULL CHECK (flow_version >= 1),
  trigger_event_id        UUID        NOT NULL,
  trigger_event_type      TEXT        NOT NULL,
  idempotency_key         TEXT        NOT NULL CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 1 AND 160),
  causation_root_event_id UUID        NOT NULL,
  causation_parent_run_id UUID,
  recursion_depth         SMALLINT    NOT NULL DEFAULT 0 CHECK (recursion_depth BETWEEN 0 AND 3),
  acting_user_id          UUID        NOT NULL,
  status                  TEXT        NOT NULL
                                      CHECK (status IN (
                                        'queued', 'running', 'succeeded', 'partial',
                                        'waiting_approval', 'skipped', 'failed', 'blocked'
                                      )),
  reason_code             TEXT        CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z0-9_]{1,64}$'),
  ai_tokens_in            INTEGER     NOT NULL DEFAULT 0 CHECK (ai_tokens_in >= 0),
  ai_tokens_out           INTEGER     NOT NULL DEFAULT 0 CHECK (ai_tokens_out >= 0),
  started_at              TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  finished_at             TIMESTAMPTZ,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, flow_id)
    REFERENCES ludy_kernel.automation_flow (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, causation_parent_run_id)
    REFERENCES ludy_kernel.automation_flow_run (org_id, id) ON DELETE SET NULL,
  UNIQUE (org_id, flow_id, idempotency_key)
);
```

### 2.3 `ludy_kernel.automation_flow_step_run`

Stores per-step trace records for observability, loop tracing, and proposal/AI linkage.

```sql
CREATE TABLE IF NOT EXISTS ludy_kernel.automation_flow_step_run (
  org_id              UUID        NOT NULL,
  id                  UUID        NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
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
  executed_command_id UUID,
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

### 2.4 Source Flow Attribution on `ludy_kernel.proposal`

Extend `ludy_kernel.proposal` with two nullable attribution columns (zero behavioral change for existing proposals):

```sql
ALTER TABLE ludy_kernel.proposal
  ADD COLUMN IF NOT EXISTS source_flow_id     UUID,
  ADD COLUMN IF NOT EXISTS source_flow_run_id UUID;
```

- Composite foreign keys `(org_id, source_flow_id) REFERENCES ludy_kernel.automation_flow (org_id, id) ON DELETE SET NULL` and `(org_id, source_flow_run_id) REFERENCES ludy_kernel.automation_flow_run (org_id, id) ON DELETE SET NULL` (added idempotently via `DO $$ ... END $$`).
- Allows the Approval Inbox and `kernel.proposal.approve_many` ([commands.ts](../../packages/kernel/src/commands.ts)) to filter and group pending R2/R3 proposals by source flow, and allows the Ludy Flows Run History drawer to display live approval state (`pending`, `approved`, `rejected`, `expired`).

### 2.5 RLS, Indexes, Hot-Table Compliance, Retention & `org_purge`

- **RLS:** Apply `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.automation_flow');`, `apply_tenant_rls('ludy_kernel.automation_flow_run')`, and `apply_tenant_rls('ludy_kernel.automation_flow_step_run')`.
- **Indexes:**
  - `automation_flow_org_event_enabled_idx` on `ludy_kernel.automation_flow (org_id, trigger_event) WHERE status = 'enabled'` (fast outbox matching).
  - `automation_flow_org_schedule_enabled_idx` on `ludy_kernel.automation_flow (org_id, trigger_event) WHERE status = 'enabled' AND trigger_type = 'schedule'`.
  - `automation_flow_run_org_flow_started_idx` on `ludy_kernel.automation_flow_run (org_id, flow_id, started_at DESC)` (Run History UI & sliding-window rate checks).
  - `automation_flow_run_org_status_idx` on `ludy_kernel.automation_flow_run (org_id, status) WHERE status IN ('queued', 'running')` (per-org concurrency cap).
  - `automation_flow_step_run_org_cmd_idx` on `ludy_kernel.automation_flow_step_run (org_id, executed_command_id) WHERE executed_command_id IS NOT NULL` (causation / recursion lookup without touching `ludy_kernel.outbox_event`!).
  - `proposal_org_source_flow_idx` on `ludy_kernel.proposal (org_id, source_flow_id) WHERE source_flow_id IS NOT NULL`.
- **Zero Hot-Table DDL:** `ludy_kernel.outbox_event`, `ludy_kernel.audit_event`, and `ludy_jobs` are NOT altered and receive ZERO new indexes. Causation lineage is resolved by matching `outbox_event.command_id` against `automation_flow_step_run.executed_command_id`.
- **Retention & Erasure:**
  - Daily `pg-boss` sweep (`automation-flow-retention`, `egress: 'none'`) deletes `automation_flow_run` rows older than **90 days** in bounded batches (`<= 500` rows/pass), cascading to `automation_flow_step_run`. Flow definitions remain untouched.
  - `input_summary` and `output_summary` store redacted IDs, enums, numeric counts, and short bounded previews (`<= 240` chars, never credentials, tokens, CCCD, bank accounts, or full emails).
  - Register `ludy_kernel.automation_flow_step_run`, `ludy_kernel.automation_flow_run`, and `ludy_kernel.automation_flow` in `ludy_kernel.org_purge`, `packages/kernel/src/manifest.ts`, and `packages/kernel/src/offboarding.ts`.

---

## 3. Cross-App Trigger Event Catalog

### 3.1 Outbox Discipline (ADR-0017) & Context Hydration

Per [event-payload.ts](../../packages/kernel-runtime/src/event-payload.ts), `ludy_kernel.outbox_event` payloads carry **only UUIDs, fixed ASCII codes, booleans, and finite numbers** (enforced in both `ctx.emit()` and the database trigger `ludy_kernel.event_payload_problem`).

Therefore, Ludy Flows uses a **two-phase Trigger -> Hydrate** design:
1. **Match (`relayBatch` in [worker.ts](../../apps/kernel/src/worker.ts)):** When an allowlisted outbox event is claimed, the relay checks a worker-only definer `ludy_kernel.automation_matching_flows(org_id, trigger_event)` (returns `flow_id[]` only, zero business data) and enqueues one `automation-flow-run` job per matching enabled flow with `{ orgId, flowId, triggerEventId: row.id, triggerEventType: row.type, triggerCommandId: row.command_id, payload: row.payload }`.
2. **Hydrate (inside the worker job):** The runner opens a read context as `acting_user_id` (`flow.enabled_by`) and hydrates the allowlisted typed trigger snapshot via module `Runtime.query()` calls (enforcing live RLS, role permissions, app enablement, and legal-entity scope). If the acting user cannot read the triggering record, the run stops cleanly with `RECORD_UNREADABLE`.

### 3.2 Trigger Event Inventory

| Trigger Key | Module | Source / Status | Outbox / Sweep Payload (IDs & Codes Only) | Hydrated Condition Fields |
| --- | --- | --- | --- | --- |
| `crm.deal.won` | `crm` | **Add thin `ctx.emit()`** in `crm.deal.move` (Slice 1) | `{ dealId, partyId, stageId, fromStageId }` | `deal.amount` (decimal), `deal.currency`, `deal.stageId`, `deal.ownerUserId`, `party.kind`, `party.hasTaxCode` |
| `crm.deal.stage_changed` | `crm` | **Add thin `ctx.emit()`** in `crm.deal.move` (Slice 1) | `{ dealId, partyId, stageId, fromStageId, stageKind }` | `deal.amount`, `deal.currency`, `deal.stageKind`, `deal.stageId`, `deal.fromStageId` |
| `crm.quote.accepted` | `crm` | **Add thin `ctx.emit()`** in `crm.quote.accept` (Slice 1) | `{ quoteId, dealId, partyId, salesOrderId }` | `quote.total`, `quote.currency`, `deal.id`, `party.kind` |
| `crm.booking.scheduled` | `crm` | **Already emitted** (`modules/crm/src/bookings.ts`) | `{ bookingId, eventTypeId, partyId, dealId }` | `booking.eventTypeId`, `booking.hostUserId`, `booking.hasDeal`, `party.kind` |
| `crm.booking.cancelled` | `crm` | **Already emitted** (`modules/crm/src/bookings.ts`) | `{ bookingId, eventTypeId, partyId }` | `booking.eventTypeId`, `booking.hostUserId`, `party.kind` |
| `crm.deal.stale` | `crm` | **Scheduled sweep** (`Asia/Ho_Chi_Minh`, Slice 2) | Derived UUID `v5(orgId:dealId:staleDaysBucket)` | `deal.staleDays`, `deal.amount`, `deal.stageId`, `deal.ownerUserId` |
| `sign.envelope.completed` | `sign` | **Already emitted** (`modules/sign/src/commands.ts`) | `{ envelopeId, sourceKind, sourceId, dealId, projectId }` | `envelope.sourceKind`, `envelope.confidential`, `envelope.hasDeal`, `envelope.hasDeposit` |
| `sign.envelope.expiring_soon` | `sign` | **Scheduled sweep** (Slice 2) | Derived UUID `v5(orgId:envelopeId:daysLeftBucket)` | `envelope.daysUntilExpiry`, `envelope.sourceKind`, `envelope.confidential` |
| `finance.payment_collection.received` | `finance` | **Already emitted** (`modules/finance/src/payment-collection.ts`) | `{ intentId, legalEntityId, currency, provider }` | `collection.amount` (decimal), `collection.currency`, `collection.provider`, `collection.legalEntityId` |
| `finance.voucher.recorded` | `finance` | **Already emitted** (`modules/finance/src/cash-voucher.ts`) | `{ voucherId, legalEntityId, kind }` | `voucher.kind`, `voucher.amount`, `voucher.legalEntityId` |
| `finance.invoice.overdue` | `finance` | **Scheduled sweep** (Slice 2) | Derived UUID `v5(orgId:invoiceId:overdueBucket)` | `invoice.overdueDays`, `invoice.amountDue` (decimal), `invoice.currency`, `invoice.legalEntityId`, `party.hasZaloConsent` |
| `projects.task.created` | `projects` | **Already emitted** (`modules/projects/src/projects.ts`) | `{ projectId, taskId }` | `task.projectId`, `task.priority`, `task.issueType`, `task.status`, `task.assigneeUserId` |
| `projects.cycle.completed` | `projects` | **Already emitted** (`modules/projects/src/cycles.ts`) | `{ projectId, cycleId }` | `cycle.projectId`, `cycle.completedCount`, `cycle.totalCount` |
| `projects.budget.threshold_crossed` | `projects` | **Already emitted** (`modules/projects/src/budget.ts`) | `{ projectId, thresholdPercent }` | `budget.projectId`, `budget.usedPercent`, `budget.currency` |
| `meetings.minutes.published` | `meetings` | **Already emitted** (`modules/meetings/src/minutes.ts`) | `{ meetingId, actionItemCount }` | `meeting.actionItemCount`, `meeting.hasDeal`, `meeting.hasProject`, `meeting.visibility` |
| `hr.leave.approved` | `hr` | **Add thin `ctx.emit()`** in `hr.leave_request.approve_final` (Slice 1) | `{ leaveRequestId, employeeId, legalEntityId, daysCount }` | `leave.daysCount`, `leave.kind`, `leave.departmentId`, `leave.legalEntityId` |
| `hr.payslip.published` | `hr` | **Already emitted** (`modules/hr/src/payroll-run.ts`) | `{ runId, legalEntityId, period }` | `payroll.period`, `payroll.legalEntityId` |
| `kernel.conversation.inbound_recorded` | `kernel` | **Already emitted** (`packages/kernel/src/conversations.ts`) | `{ conversationId, messageId, channel, partyId }` | `conversation.channel`, `conversation.isUnassigned`, `conversation.isFirstMessage`, `party.kind` |
| `social.variant.outperforming` | `social` | **Already emitted** (`modules/social/src/publishing.ts`) | `{ postId, variantId, provider }` | `variant.provider`, `variant.postId` |
| `schedule.cron` | `kernel` | **Scheduled sweep** (`Asia/Ho_Chi_Minh`, Slice 2) | Derived UUID `v5(orgId:flowId:windowIso)` | `schedule.weekday`, `schedule.dayOfMonth`, `schedule.hour` |

Confidentiality rule: Triggers from `sign` (`envelope.confidential = true` or `sourceKind IN ('hr_contract', 'meeting_minutes')`) and `meetings` (`visibility = 'private'`) strictly enforce the acting user's visibility check during hydration and block AI steps from reading restricted document bodies unless explicitly permitted by existing module privacy guards.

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

- **Money & decimal fields** (`deal.amount`, `quote.total`, `invoice.amountDue`, `collection.amount`): represented as decimal strings and compared strictly with `Decimal` from `@ludy/l10n-vn` (`decimal.js`), never JavaScript floating-point numbers.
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

- **Queue Isolation (`job-egress` invariant):** Deterministic execution runs in `automation-flow-run` (`egress: 'none'`). When a flow reaches an `ai.*` step, it hands off to `automation-flow-ai` (`egress: ['provider:ai']`, injected via `WorkerDeps.flowAiRunner` registered ahead of time per the `PENDING_DEPS` pattern in [job-egress.ts](../../apps/kernel/test/invariant/job-egress.ts)). After the AI step settles, the continuation resumes in `automation-flow-run`.
- **Single Metering Door:** Inside `automation-flow-ai`, the worker enters `withAiScope({ orgId, meter })` and executes strictly through `metered(feature, ...)` ([meter.ts](../../packages/agent/src/meter.ts)). Tokens settled are recorded in `ludy_kernel.ai_step` (linked via `automation_flow_step_run.ai_step_id`) and summed onto `automation_flow_run.ai_tokens_in` / `ai_tokens_out`.
- **4-Level Kill Switch Pre-Check:** Before reserving budget or calling the model, the worker checks:
  1. **Global deployment switch:** `ludy_kernel.global_kill_switch_on('ai')`
  2. **Org switch:** active row in `ludy_kernel.kill_switch` (`scope = 'org'`)
  3. **Module switch:** active row in `ludy_kernel.kill_switch` (`scope = 'module'`, `target IN ('kernel', triggerModule)`)
  4. **Coworker/Agent switch:** active row in `ludy_kernel.kill_switch` (`scope = 'agent'`, when step specifies a coworker persona such as Ly or Dy)

### 5.3 AI-Off & Out-of-Budget Graceful Degradation

Every AI step declares `onAiUnavailable: 'use_deterministic_fallback' | 'skip_step' | 'stop_run'` (default `'use_deterministic_fallback'` on starter templates):
- If AI is disabled (`AI_ENABLED=false`), any of the 4 kill switches is engaged, or `metered()` throws `AiBudgetExhaustedError`:
  - `use_deterministic_fallback`: runs a pure deterministic rule/template (for example, keyword classifier or localized fixed Vietnamese reminder template), records `execution_mode = 'ai_fallback'`, `error_code = 'AI_OFF' | 'AI_KILL_SWITCH' | 'AI_BUDGET_EXHAUSTED'`, and continues downstream steps cleanly.
  - `skip_step`: marks step `skipped` and continues if downstream steps do not require its output.
  - `stop_run`: ends the run cleanly as `partial` or `skipped` without crashing or dead-lettering `pg-boss`.
- **Taint Propagation (P03):** Any AI step output sets `tainted = true` in the run context. Any downstream proposal that consumes tainted fields is stamped `ludy_kernel.proposal.tainted = true`, which permanently requires human approval under [approval.ts](../../packages/kernel/src/approval.ts).

---

## 6. Risk-Tier Guardrails, Threat Model & Invariant Test Specification

### 6.1 R0/R1 Auto-Run vs R2/R3 Proposal Enforcement (Owner Decision A2)

Risk classification is owned exclusively by the server's static Action Registry (`packages/kernel/src/automation-flow-actions.ts`) and cross-checked against `Runtime` command metadata:

| Risk / Side-Effect Class | Execution Behavior | Allowed Flow Actions (Concrete Commands) |
| --- | --- | --- |
| **Auto-Run Tier** (`risk IN ('R0', 'R1')` AND `sideEffect === 'internal'` AND non-financial/non-contract) | Executes directly via `Runtime.execute()` as `acting_user_id` with full `audit_event` + `automation_flow_step_run` trace (`execution_mode = 'auto_executed'`). | `projects.project.create_from_template`, `projects.task.create`, `kernel.task.create`, `crm.deal.move` (internal stage move), `kernel.conversation.assign`, `kernel.conversation.note`, `kernel.calendar.event.add`, `messenger.message.system_post`, `kernel.notification.notify_members` |
| **Proposal-Only Tier** (ALL `R2`/`R3` commands, ANY `sideEffect IN ('external', 'financial')`, ALL invoices, money postings, payment reminders, outbound customer messages, ad spend, contracts) | **NEVER executes directly.** Calls `kernel.proposal.request_from_flow`, runs the command's registered preparer, and inserts a `pending` row in `ludy_kernel.proposal` with `source_flow_id`, `source_flow_run_id`, `tainted`, `eligible_approvers`, and `authors`. Surfaces in Approval Inbox for 1-click single or Batch Approval (`kernel.proposal.approve_many`). | `finance.einvoice_draft.propose` / `finance.einvoice.issue`, `finance.voucher.record`, `finance.payment_reminder.send_approved` (new proposal twin), `kernel.conversation.reply_approved` ([engage-proposals.ts](../../packages/kernel-contract/src/engage-proposals.ts)), `crm.quote.send_approved`, `crm.booking.zns_remind_approved`, `crm.order.zns_notify_approved`, `ads.campaign.launch`, `email.campaign.schedule_approved` |

Fail-closed rule:
- Any action not in the static allowlist is rejected at save time AND refused at execution time (`ACTION_NOT_ALLOWED`).
- Any registered action whose underlying `Runtime` command has `risk` in `('R2', 'R3')`, `sideEffect !== 'internal'`, or `hasApprovalPolicy(cmd)` in [approval.ts](../../packages/kernel/src/approval.ts) is unconditionally forced into `proposal_enqueued`. A flow definition cannot override or opt out of this rule.
- `kernel.proposal.request_from_flow` records `[ { type: 'system', component: 'kernel.flows' }, { type: 'user', id: acting_user_id } ]` in `authors`, so P10 four-eyes and P12 live approver eligibility behave identically to existing proposals (a solo owner still gets the standard `self_approved` 1-click path; a multi-approver org enforces four-eyes).

### 6.2 Privilege Boundary (Zero Escalation)

- Only org members with role `owner` or `admin` (or members granted explicit `kernel.flows.manage` permission in future) may create, edit, enable, or pause flows.
- Every flow execution re-verifies `acting_user_id = flow.enabled_by` live inside the transaction:
  1. Active member in `ludy_kernel.tenant_member` with `role <> 'viewer'` and user not disabled.
  2. Live role/permission covers every action command in the flow.
  3. Live `legal_entity_id` scope covers the triggering record and target action entity (preventing cross-entity leakage).
  4. All `required_modules` are currently enabled for the org (`runtime.appOn(orgId, mod, { fresh: true })`).
- If permission or membership was revoked: run ends with `status = 'blocked'`, `reason_code = 'ACTOR_REVOKED'`, flow is auto-paused (`paused_reason = 'actor_permission_lost'`), and owners/admins receive an internal notification.

### 6.3 Loop Prevention, Rate Limits & Circuit Breakers

| Threat | Defense |
| --- | --- |
| **Infinite self-trigger or cycle (A -> B -> A)** | Every `outbox_event.command_id` is checked against `automation_flow_step_run.executed_command_id`. If found, the new run inherits `causation_root_event_id`, `causation_parent_run_id`, and `recursion_depth + 1`. Same `flow_id` in ancestor chain is blocked (`LOOP_SELF_BLOCKED`); `recursion_depth > 3` is hard-blocked (`LOOP_DEPTH_EXCEEDED`). |
| **Duplicate runs on outbox/pg-boss retry** | `UNIQUE (org_id, flow_id, idempotency_key)` where `idempotency_key = trigger_event_id` (or deterministic `uuidv5` bucket for sweeps). Duplicate delivery returns no-op immediately. |
| **Runaway event storm overloading pg-boss/Postgres** | Hard limits: `<= 30` enabled flows/org, `<= 10` scheduled flows/org, `<= 8` steps/flow, `<= 60` runs/hour and `<= 500` runs/day per flow, `<= 300` runs/hour and `<= 2,000` runs/day per org, `<= 5` concurrent active runs per org. Excess triggers fail closed with `RATE_LIMITED` and never enqueue retry storms. |
| **Broken flow burning worker slots** | Circuit breaker: `consecutive_fails >= 10` auto-pauses the flow (`paused_reason = 'consecutive_failures'`) and alerts org owners/admins. |
| **Prompt injection from customer messages / PDFs** | Zero-tool AI steps, `<<< >>>` nonce fencing, strict Zod closed enums/schemas, deterministic output guards, mandatory `tainted = true` forcing human approval for all external/money proposals. |

### 6.4 Invariant Test Specification (`apps/kernel/test/invariant/`)

Slice 1 and Slice 2 ship dedicated invariant tests (self-contained inside `apps/kernel/test/invariant/` per `AGENTS.md`):
1. `automation-flows-rls.db.test.ts`: proves zero cross-tenant read/write/trigger leakage across Org A and Org B, plus `org_purge` completeness.
2. `automation-flows-risk-gate.db.test.ts`: proves every R2/R3, financial, and external action can NEVER auto-execute (even with forged DB/API payloads), always produces a `pending` `ludy_kernel.proposal` with `source_flow_id` and `source_flow_run_id`, and executes only after valid human `kernel.proposal.approve` or `kernel.proposal.approve_many`.
3. `automation-flows-privilege.db.test.ts`: proves demoting/removing `enabled_by` immediately blocks execution (`ACTOR_REVOKED`) and auto-pauses the flow, and proves cross-legal-entity triggers/actions are refused.
4. `automation-flows-loop-quota.db.test.ts`: proves self-loops stop at depth 1, transitive chains stop at depth 3 (`LOOP_DEPTH_EXCEEDED`), duplicate events are deduplicated by `idempotency_key`, and per-org/per-flow rate caps fail closed (`RATE_LIMITED`).
5. `automation-flows-ai-guard.db.test.ts` (Slice 2): proves all 4 kill-switch levels + `AiBudgetExhaustedError` + `AI_ENABLED=false` never invoke the model, degrade cleanly while deterministic R0/R1 steps still succeed, and stamp `tainted = true` on downstream proposals.
6. `job-egress.test.ts` updates: `automation-flow-run` pinned to `egress: 'none'`; `automation-flow-ai` pinned to `egress: ['provider:ai']` (staged via `PENDING_DEPS` in Slice 1 before Slice 2 adds `flowAiRunner` so `Invariant suite (from base)` stays green).

---

## 7. Curated Vietnamese OPC/SME Starter Template Catalog (12 One-Click Templates)

All 12 templates install in 1 click via `kernel.flow.install_template`, auto-wiring the org's existing defaults (default Teamwork project/template, default Messenger general channel, default legal entity) and hiding/badging any template whose required modules are disabled.

| # | `template_key` | Vietnamese Display Title (EN Summary) | Required Modules | Trigger | Optional AI Step (AI-Off Fallback) | R0/R1 Auto Actions | R2/R3 Proposal Actions (Human Approval) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `deal_won_handoff` | **Chốt deal -> Mở dự án & nháp hóa đơn** (Deal won -> project kickoff + invoice proposal) | `crm`, `projects`, `finance`, `messenger` | `crm.deal.won` | None (100% deterministic) | Create Teamwork project/tasks (`projects.project.create_from_template`); post internal Messenger handoff card (`messenger.message.system_post`) | Enqueue Finance sales invoice draft proposal (`ludy_kernel.proposal`) |
| 2 | `esign_signed_close_deposit` | **Ký xong eSign -> Chốt CRM & nháp hóa đơn cọc** (eSign completed -> update CRM + deposit invoice) | `sign`, `crm`, `finance` | `sign.envelope.completed` | None (100% deterministic) | Move linked CRM deal stage (`crm.deal.move`); notify owner | Enqueue Finance deposit invoice proposal |
| 3 | `invoice_overdue_7d_reminder` | **Hóa đơn quá hạn > 7 ngày -> Ly soạn nhắc nợ** (Overdue > 7d -> draft payment reminder) | `finance` | `finance.invoice.overdue` (`overdueDays >= 7`) | `ai.draft` (Ly polite VI reminder; deterministic VI template fallback) | None | Enqueue payment reminder proposal (`finance.payment_reminder.send_approved`) for 1-click Batch Approval |
| 4 | `inbound_message_triage_reply` | **Tin nhắn khách mới -> Phân loại, giao việc & nháp trả lời** (Inbound message -> triage + draft reply) | `kernel` | `kernel.conversation.inbound_recorded` | `ai.classify` (intent/urgency; keyword fallback) + `ai.draft` (reply; fixed greeting fallback) | Add internal note (`kernel.conversation.note`); assign teammate (`kernel.conversation.assign`) | Enqueue outbound reply proposal (`kernel.conversation.reply_approved`) |
| 5 | `meeting_minutes_followup_tasks` | **Xuất biên bản họp -> Tạo việc theo dõi & báo kênh** (Minutes published -> tasks + channel recap) | `meetings`, `projects`, `messenger` | `meetings.minutes.published` | None (100% deterministic) | Create Teamwork tasks for action items (`projects.task.create`); post recap card to Messenger (`messenger.message.system_post`) | None (100% R1 internal auto) |
| 6 | `hr_leave_calendar_block` | **Duyệt nghỉ phép -> Chặn lịch & báo trưởng nhóm** (HR leave approved -> calendar block + alert) | `hr`, `messenger` | `hr.leave.approved` | None (100% deterministic) | Block Unified Calendar (`kernel.calendar.event.add`); notify team lead / internal channel | None (100% R1 internal auto) |
| 7 | `quote_accepted_kickoff` | **Khách duyệt báo giá -> Tạo việc triển khai & nháp hóa đơn** (Quote accepted -> kickoff + invoice proposal) | `crm`, `projects`, `finance` | `crm.quote.accepted` | None (100% deterministic) | Create kickoff task in Teamwork (`projects.task.create`); notify deal owner | Enqueue Finance sales invoice proposal from order |
| 8 | `payment_received_alert_voucher` | **Tiền về tài khoản -> Báo nội bộ & đề xuất phiếu thu** (Payment received -> alert + receipt voucher proposal) | `finance`, `messenger` | `finance.payment_collection.received` | None (100% deterministic) | Post internal Messenger notification card (`messenger.message.system_post`) | Enqueue bank/cash receipt voucher proposal (`finance.voucher.record`) |
| 9 | `booking_scheduled_prep_brief` | **Khách đặt lịch hẹn -> Tóm tắt chuẩn bị & tạo việc** (Booking scheduled -> pre-meeting brief + task) | `crm`, `messenger` | `crm.booking.scheduled` | `ai.summarize` (Dy pre-meeting brief; deterministic contact facts list fallback) | Create prep task (`kernel.task.create`); post private/internal prep card | None (100% R1 internal auto) |
| 10 | `deal_stale_14d_followup` | **Cơ hội im lặng > 14 ngày -> Nhắc sale & nháp hỏi thăm** (Stale deal > 14d -> alert + follow-up draft) | `crm` | `crm.deal.stale` (`staleDays >= 14`) | `ai.draft` (polite VI check-in; deterministic template fallback) | Notify deal owner | Enqueue outbound follow-up message proposal (`kernel.conversation.reply_approved`) |
| 11 | `project_budget_80pct_alert` | **Dự án chạm 80% ngân sách -> Cảnh báo chủ doanh nghiệp** (Project budget >= 80% -> executive alert) | `projects`, `messenger` | `projects.budget.threshold_crossed` (`usedPercent >= 80`) | `ai.summarize` (cost-driver summary; deterministic metrics summary fallback) | Post alert card to project Messenger channel; notify owner & project lead | None (100% R1 internal auto) |
| 12 | `social_outperforming_boost_proposal` | **Bài đăng tương tác tốt -> Đề xuất ngân sách chạy Ads** (Outperforming post -> ad boost proposal) | `social`, `ads` | `social.variant.outperforming` | None (100% deterministic) | Notify marketing owner | Enqueue Ads launch/boost proposal (`ads.campaign.launch`) for explicit human approval |

Solo-org (`ORG_KIND_APPS_OFF.solo`) readiness: Templates `#3`, `#4`, `#5`, `#8`, and `#11` work out of the box on a brand-new `solo` org (Finance + Teamwork + Ludy AI) with zero extra modules required.

---

## 8. UI & UX Specification (`Ludy AI -> Flows` / `Tự động hóa`)

- **Navigation Placement:** Add `{ app: 'ai', group: 'ai', path: 'ai-flows', label: 'aiFlows' }` to [screens.ts](../../packages/kernel-contract/src/screens.ts) under the `Ludy AI` app alongside `agents`, `ai-usage`, and `ai-connections`.
- **Core Surfaces (`apps/app/src/routes/ai-flows.tsx`):**
  1. **Template Gallery (`Mẫu có sẵn`):** Clean card grid grouped by workflow category (`Bán hàng & Hợp đồng`, `Tài chính & Công nợ`, `Vận hành & Nhân sự`, `Chăm sóc khách hàng`). Each card displays clear badges: `Tự động (R0/R1)` and/or `Chờ duyệt (R2/R3)`, optional `Có AI (đo ngân sách)` badge, required modules status, and a 1-click **`Bật ngay`** button.
  2. **My Flows List (`Luồng của tôi`):** Compact list with instant Pause/Resume toggle (`R1`, no MFA friction for pausing), status indicator (`Đang chạy` / `Tạm dừng` / `Tự dừng do lỗi`), 30-day run count, AI tokens used, pending proposals badge, and quick `Chạy thử` (Dry-Run) + `Lịch sử` actions.
  3. **Visual Step Builder (`Trigger -> Conditions -> Steps`):** Linear vertical flow cards (designed for non-technical SME owners, no complex node-graph clutter):
     - **Trigger card:** Pick event or schedule + typed trigger config.
     - **Condition group card:** Add up to 15 typed `AND`/`OR` rules using only the trigger's allowlisted fields.
     - **Ordered Step cards (1 to 8):** Add deterministic R0/R1 actions, metered AI steps (with explicit `Khi AI tắt` fallback selector), or R2/R3 proposal actions. Every step shows a server-derived risk pill (`Tự động` vs `Tạo đề xuất chờ duyệt`).
     - **Read-Only Dry-Run Preview:** Tests conditions against up to 20 recent readable records in a read-only transaction (zero writes, zero AI calls, zero notifications).
  4. **Run History & Step Trace Drawer + Batch Approval Bridge:**
     - Lists recent runs with status, trigger event, duration, AI token usage, and linked proposals.
     - Expanding a run shows each step's execution mode (`auto_executed` / `proposal_enqueued` / `ai_executed` / `ai_fallback` / `skipped`), redacted input/output summary, and deep link to the resulting proposal or created record.
     - Clicking **`Duyệt hàng loạt (N đề xuất)`** opens the existing Approval Inbox pre-filtered by `source_flow_id` so the owner approves clean R2/R3 proposals in one click via `kernel.proposal.approve_many`.
- **Quality & Accessibility Bar:** Responsive at `1440px` desktop and `375px` mobile; Light and Dark modes using semantic CSS tokens (`tools/ui-colors.mjs`); `>= 44px` touch targets on mobile; WCAG 2.2 AA contrast; full keyboard navigation and ARIA labels; complete Vietnamese (`vi.ts`, full diacritics) and English (`en.ts`) copy.

---

## 9. Vertical Delivery Slices

Each slice is sized as one vertical, independently verifiable PR targeting `dev` (`Refs #13365`) with full migration, contract, kernel, test, and invariant coverage:

### Slice 0 (This Document) - Architecture & Delivery Plan
- **Deliverable:** `docs/plan/ludy-flows.md` (this spec).
- **Gate:** `pnpm docs:check`, fresh-context security/architecture review, PO acceptance.

### Slice 1 - Core Schema, RLS, Engine, Outbox Relay & Security Invariants
- **Scope:**
  - Migration creating `ludy_kernel.automation_flow`, `automation_flow_run`, `automation_flow_step_run`, `ludy_kernel.proposal.source_flow_id` / `source_flow_run_id`, RLS, indexes, `automation_matching_flows` definer, and `ludy_kernel.org_purge` updates.
  - `packages/kernel-contract/src/automation-flows.ts` (Zod schemas, DSL types, trigger/action constants, bounds).
  - `packages/kernel/src/automation-flow-dsl.ts` (pure deterministic evaluator + safe template interpolator) and `packages/kernel/src/automation-flows.ts` (`kernel.flow.create`, `update`, `enable`, `pause`, `archive`, `list`, `get`, `runs.list`, `dry_run`, `dispatch`, `kernel.proposal.request_from_flow`, plus manifest/offboarding registration).
  - Thin ID/code-only `ctx.emit()` hooks for `crm.deal.won`, `crm.deal.stage_changed`, `crm.quote.accepted`, `hr.leave.approved`.
  - `apps/kernel/src/worker.ts` `relayBatch` hook + `apps/kernel/src/automation-flows-worker.ts` (`automation-flow-run` queue, `egress: 'none'`), plus `PENDING_DEPS` entry for Slice 2's `flowAiRunner` in [job-egress.ts](../../apps/kernel/test/invariant/job-egress.ts).
  - Invariant suite (`automation-flows-rls.db.test.ts`, `automation-flows-risk-gate.db.test.ts`, `automation-flows-privilege.db.test.ts`, `automation-flows-loop-quota.db.test.ts`).
- **Acceptance:** End-to-end DB tests prove creating/enabling a flow, triggering from real outbox events, auto-executing R0/R1 internal actions, enqueuing R2/R3 proposals with source attribution, and passing all security/loop/quota/RLS invariants.

### Slice 2 - Metered AI Steps, Scheduled Sweeps & 12 Curated Starter Templates
- **Scope:**
  - Add `flows.classify`, `flows.extract`, `flows.summarize`, `flows.draft` to `AI_FEATURES` in [meter.ts](../../packages/agent/src/meter.ts) and implement zero-tool structured runners with deterministic fallbacks in `packages/agent/src/automation-flows.ts`.
  - Implement `apps/kernel/src/automation-flows-ai-worker.ts` (`automation-flow-ai` queue, `egress: ['provider:ai']`, 4-level kill switch check, `withAiScope` + `metered()`).
  - Implement bounded scheduled sweeps (`finance.invoice.overdue`, `crm.deal.stale`, `sign.envelope.expiring_soon`, `schedule.cron`) and 90-day retention sweep (`automation-flow-retention`).
  - Add missing proposal twin `finance.payment_reminder.send_approved` (registered in `approval.ts` + DB policy migration + `APPROVAL_POLICY_VERSION` bump).
  - Ship all 12 curated starter templates + `kernel.flow.install_template` 1-click installer command + `automation-flows-ai-guard.db.test.ts`.
- **Acceptance:** Every one of the 12 templates installs in 1 click, executes cleanly with AI on (metered in `ai_step`) and with AI off / kill-switched / budget-exhausted (graceful deterministic fallback), and passes all invariant tests.

### Slice 3 - Ludy Flows UI (`Ludy AI -> Flows`) & Batch Approval Integration
- **Scope:**
  - Register `ai-flows` screen in `packages/kernel-contract/src/screens.ts` and `apps/app/src/router.tsx`.
  - Build `apps/app/src/routes/ai-flows.tsx` and modular components (Template Gallery, Active Flows list + instant kill/pause switch, Visual Step Builder, Dry-Run Preview, Run History & Step Trace drawer).
  - Wire `source_flow_id` filter & attribution badge in the Approval Inbox for 1-click Batch Approval (`kernel.proposal.approve_many`).
  - Complete `vi.ts` / `en.ts` i18n, frontend unit tests (`apps/app/test/ai-flows.test.tsx`), and Beta browser dogfooding across `1440px` + `375px` in Light and Dark mode.
- **Acceptance:** An OPC/SME owner opens `Ludy AI -> Tự động hóa`, enables a cross-app template in 1 click, triggers a real event, inspects R0/R1 execution trace in the drawer, and approves queued R2/R3 proposals via 1-click Batch Approval with zero UI regressions.
