# Projects Pro (Wave 13): Unified Goals/OKR Bridge, Project Custom Fields, and 2-Tier AI-Friendly Automation

> **Status: Accepted** - Owner (JOY) approved `Option A` on `D-1`, `D-2`, and `D-3` on `2026-12-05 18:38+07:00` ([decision log #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7437356627)) in [ADR-0066](../adr/0066-projects-goals-custom-fields-automations.md).
>
> Target milestone: `M3 Paid pilot` | Line: `line:projects` | Priority: `priority:P1` | Epic: [#6617](https://github.com/DOS/Ludy/issues/6617) (`Step 0` [#6618](https://github.com/DOS/Ludy/issues/6618), `Slice 1` [#6619](https://github.com/DOS/Ludy/issues/6619), `Slice 2` [#6620](https://github.com/DOS/Ludy/issues/6620), `Slice 3` [#6621](https://github.com/DOS/Ludy/issues/6621)) | Language summary: [projects-pro-goals-fields-automations.vi.md](projects-pro-goals-fields-automations.vi.md)
> Builds on: [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-software-core.md](projects-software-core.md), [projects-delivery-pro.md](projects-delivery-pro.md), [projects-signals-triage.md](projects-signals-triage.md), [projects-github-integration.md](projects-github-integration.md), and [projects-client-portal.md](projects-client-portal.md).

---

## 1. OPC & SME Gate Check ([scope.md](../product/scope.md))

| Gate | Assessment | How Wave 13 satisfies it |
| --- | --- | --- |
| **1. Fit** | Weekly or monthly workflow for OPCs and Vietnamese SMEs | Leadership aligns engineering projects and milestones to quarterly goals; teams track structured business/dev metadata (environment, release version, client tier, billed estimate) with Custom Fields; leads automate repetitive status/assignment handoffs and backlog triage. Enterprise multi-org Jira schema admins and unbounded script engines remain out of scope. |
| **2. Smallest slice & zero-setup default** | Works out of the box with zero configuration | `projects_goals_enabled` defaults to `false` at the org level so solo users and small teams never see Goal hierarchy UI unless turned on. Every project starts with 0 custom fields and 0 automation rules (no setup wizard or mandatory schema). |
| **3. AI part named** | Named coworker (`Vy`) per screen, metered under `'projects'`, 100% AI-off parity | Tier 1 automation rules, goal progress rollups, and custom fields run deterministically at 0 AI tokens with AI completely off. Named coworker `Vy` (`gm`, [DESIGN.md](../../DESIGN.md) Section 1.1) provides metered plain-language rule drafting (`projects.automation.draft_rule`), rule-triggered suggestion steps (`triage_suggest`, `summarize_thread`, `draft_subtasks`, `draft_release_notes`, `draft_portal_reply`), and proposal-gated actions under `AI_FEATURES`. |
| **4. Human approval** | Explicit person confirmation before writes or external side effects | Natural-language rule drafts stay in review until a human clicks **Save**. External/sensitive AI actions (`send_portal_reply`, `bulk_edit`, `change_committed_due_date`) always produce a pending `project_automation_proposal` waiting for 1-click human approval. |
| **5. Proportionate security** | Strict `#2604` `project_visibility`, `le_scope`, `#285` agent write guard, `briefing_sealed_closed`, `ADR-0018`, and `mcp_wake_body_ok` | All new `ludy_projects.*` tables carry `org_id`, `apply_tenant_rls`, column-scoped `GRANT UPDATE`, `RESTRICTIVE project_visibility`, and `RESTRICTIVE briefing_sealed_closed`. HR OKR alignment reads go exclusively through contract queries (zero cross-module SQL joins). External MCP wake payloads emit IDs, enum codes, and timestamps only (never free text or PII). |

---

## 2. Architecture & Design Across Three Pillars

### 2.1 Pillar 1: Unified Goals / OKR Bridge & Org Toggle (`D-1`)

Ludy already has a quarterly OKR engine in `modules/hr` (`ludy_hr.okr_objective`, `ludy_hr.okr_key_result` with `company -> department -> individual` alignment and a `project_tasks` metric type). Wave 13 connects Projects directly to that hierarchy without duplicating OKRs or forcing small solo workspaces to use HR tables:

1. **Org-level toggle (`projects_goals_enabled`):**
   - Stored in org settings (`ludy_kernel.tenant` / project org setting via contract command `projects.settings.goals_toggle`), defaulting to `false`.
   - When `false`, Goal/OKR selectors, columns, and badges stay hidden across Projects screens.
   - When `true`, Projects displays a lightweight **Goals** selector in Project headers and Milestone cards, yielding the full clean hierarchy:
     `Goal / Objective -> Key Result (optional HR link) -> Project -> Milestone / Cycle -> Issue -> Sub-issue`.

2. **Tables in `ludy_projects` (zero cross-module FK/join):**
   - `ludy_projects.project_goal`:
     - `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `PRIMARY KEY (org_id, id)`
     - `title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200)` (`pii`)
     - `description text CHECK (description IS NULL OR pg_catalog.length(description) <= 2000)` (`pii`)
     - `quarter text CHECK (quarter IS NULL OR quarter ~ '^[0-9]{4}-Q[1-4]$')`
     - `target_date date`
     - `status text NOT NULL DEFAULT 'active' CHECK (status IN ('planned', 'active', 'at_risk', 'achieved', 'archived'))`
     - `progress_mode text NOT NULL DEFAULT 'auto_tasks' CHECK (progress_mode IN ('auto_tasks', 'auto_milestones', 'manual'))`
     - `manual_progress_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (manual_progress_pct >= 0 AND manual_progress_pct <= 100)`
     - `owner_user_id uuid` (references `ludy_kernel.tenant_member`)
     - `hr_okr_objective_id uuid` (nullable unlinked UUID bridge verified at command time via `@ludy/kernel-contract` when `hr` module is enabled)
     - `hr_okr_key_result_id uuid` (nullable bridge UUID verified via contract query; `hr` app can remain OFF)
   - `ludy_projects.project_goal_link`:
     - `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `PRIMARY KEY (org_id, id)`
     - `goal_id uuid NOT NULL` -> `ludy_projects.project_goal (org_id, id)`
     - `project_id uuid NOT NULL` -> `ludy_projects.project (org_id, id)`
     - `milestone_id uuid` -> nullable `ludy_projects.project_milestone (org_id, id)`
     - Unique active link constraint per `(org_id, goal_id, project_id, milestone_id)` (`UNIQUE NULLS NOT DISTINCT` or partial unique indexes when `milestone_id IS NULL` vs `IS NOT NULL`) so each Goal cleanly aligns multiple Projects or specific delivery Milestones.

3. **Contract-first HR OKR Synchronization & Progress Rollup:**
   - When the `hr` module is active (`MODULE_ON`) and a `project_goal` links an `hr_okr_objective_id` or `hr_okr_key_result_id`, `modules/projects` validates existence and visibility through `ctx.query('hr.okr.*', ...)` (respecting employee/department RLS; non-HR-visible IDs return null/masked fallback labels rather than leaking private employee OKRs).
   - Progress calculation (`auto_tasks` / `auto_milestones`) computes deterministically under caller RLS (`project_visibility` respected per reader, never `SECURITY DEFINER`), preventing private-project task counts from leaking to non-members.

---

### 2.2 Pillar 2: Project Custom Fields (`D-2`)

Small engineering and delivery teams outgrow fixed metadata once they track Release Version, Environment (`staging`/`prod`), Client Tier, Contract Value, or SLA Flag. Wave 13 keeps custom fields lightweight and per-project:

1. **Bounded schema & field definitions (`ludy_projects.project_custom_field`):**
   - Limit: **max 15 active fields per project** (archived fields preserved for history but hidden from quick pickers).
   - Supported types (`8` typed modes): `'text'`, `'number'`, `'money'`, `'date'`, `'select'`, `'multi_select'`, `'url'`, `'checkbox'`.
   - `key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$')` unique on `(org_id, project_id, key)`.
   - `name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 50)` (`pii`).
   - `options jsonb` (required when `field_type IN ('select', 'multi_select')`, max 30 options, bounded <= 8192 bytes, each option `{ key, label, color }`).
   - `show_on_card boolean NOT NULL DEFAULT false` (keep cards uncluttered by default).
   - `show_in_portal boolean NOT NULL DEFAULT false` (fail closed on Client Portal unless project admin explicitly exposes a field).
   - `position integer NOT NULL DEFAULT 0`.

2. **Normalized typed values (`ludy_projects.project_task_field_value`):**
   - `PRIMARY KEY (org_id, id)` with unique index `(org_id, task_id, field_id)`.
   - Foreign keys to `ludy_projects.project (org_id, id)`, `ludy_kernel.task (org_id, id)`, and `ludy_projects.project_custom_field (org_id, id)` (`ON DELETE CASCADE`).
   - Strongly typed storage columns (matching field type, verified in runtime commands):
     - `text_value text` (max 500 chars; for `'url'`, must match `^https?://` checked cleanly without `javascript:`/`data:` schemes)
     - `numeric_value numeric(18,4)` (used for `'number'` and `'money'`; `'money'` always serialized as decimal string via `decimal.js`, matching Ludy Money rules)
     - `currency_code text` (optional VND/USD ISO code when `'money'`)
     - `date_value date`
     - `bool_value boolean`
     - `option_keys text[]` (bounded <= 30 elements)
   - Security & RLS: `apply_tenant_rls`, `RESTRICTIVE project_visibility`, `RESTRICTIVE briefing_sealed_closed`, plus client portal RPCs explicitly filter `pcf.show_in_portal = true`.

3. **Full Surface Integration:**
   - **Task Detail & Quick Create:** Typed editors inline on Issue drawer/detail page; bulk update extension in `projects.task.bulk_update` (set/clear a custom field value cleanly).
   - **Board / List / Saved Views:** Opt-in card pills (`show_on_card = true`), list table columns, and saved-view filter/sort predicates (`filters.customFields`).

---

### 2.3 Pillar 3: 2-Tier AI-Friendly Automation (`D-3`)

Inspired by **Linear (Triage Intelligence + Loops)**, **Plane (assignable/`@mention` Agent Runs)**, and **Jira Automation + Rovo (plain-language rule drafting + hybrid deterministic/agent execution)**, adapted to Ludy's one-write-path, zero-AI-off-breakage, and human-approval invariants:

#### Tier 1: Deterministic Rule Engine (0 AI tokens, runs with AI OFF)

- **Table `ludy_projects.project_automation_rule`:**
  - Bounded at **max 25 enabled rules per project**.
  - `trigger_event text NOT NULL`:
    - `task.created`
    - `task.status_changed`
    - `task.priority_changed`
    - `task.subtasks_all_done`
    - `github.pr_merged`
    - `triage.received`
    - `cycle.completed`
    - `task.overdue` (checked by scheduled bounded worker sweep, <= 200 tasks/org/pass)
  - `conditions jsonb NOT NULL` (max 10 predicates, max 4096 bytes; evaluates task `status`, `columnId`, `priority`, `issueType`, `labelIds`, `milestoneId`, `cycleId`, `hasAssignee`, or `customField` value).
  - `actions jsonb NOT NULL` (max 5 actions per rule, max 4096 bytes):
    - Deterministic actions: `set_status`, `set_column`, `set_priority`, `assign_member`, `add_label`, `remove_label`, `set_custom_field`, `create_subtasks_from_template`, `move_to_next_cycle`, `notify_member`, `emit_webhook` (HTTPS SSRF-safe allowlisted destination, outbox-queued).
    - Optional Tier 2 actions (only executed when AI feature enabled or external MCP agent grant active).
  - **Loop & Recursion Guard:** Every automation-initiated write passes `automationDepth` in execution metadata and writes an idempotency row in `ludy_projects.project_automation_run` (`(org_id, rule_id, trigger_event_id, task_id)` unique key, with nullable/sentinel task key where non-task-scoped). Rules stop strictly at `depth <= 2` and never re-trigger themselves on the same task/event cycle. Automation never bypasses `TASK_CHECKED_OUT` leases: if a task is locked by an active org-chart agent run, automation records status `'deferred_locked'` rather than clobbering work.

- **Plain-Language Rule Drafter (`Vy`, `projects.automation.draft_rule`):**
  - Named coworker `Vy` (`AI_FEATURES` metered under `'projects'`, `tools: []`, `ADR-0018` fenced input).
  - User enters a natural-language sentence (Vietnamese or English, e.g., *"Khi có bug khẩn cấp chưa có người làm thì gán cho Minh và gửi thông báo"*).
  - `Vy` returns a strict Zod-validated JSON rule draft (`triggerEvent`, `conditions`, `actions`) mapped strictly to the project's real columns, labels, templates, members, and custom fields.
  - Nothing activates until the user inspects the plain-language preview and clicks **Save Rule**.

#### Tier 2: AI Coworker Steps (`@Vy`), Proposals, and External MCP Agent Wake

1. **Non-destructive AI steps (`ai_coworker_step`):**
   - Actions inside a rule or explicit `@Vy` comment mention on a task (`triage_suggest`, `summarize_thread`, `draft_subtasks`, `draft_release_notes`, `draft_portal_reply`).
   - Run asynchronously in `ludy_worker` via `packages/agent` through the org's AI budget meter (`'projects'`), with `ADR-0018` untrusted content delimiters (`<<< >>>`) around titles, comments, PR titles, and customer triage text.
   - Outputs appear as clearly badged **`Đề xuất` (`tainted = true`)** cards/drafts (never silently overwriting task descriptions or shipping customer replies).

2. **Proposal-gated sensitive/external actions (`ludy_projects.project_automation_proposal`):**
   - Any AI suggestion or automation action that communicates externally or alters committed plans (`send_portal_reply`, `bulk_edit`, `change_committed_due_date`) creates a bounded `project_automation_proposal` (`status IN ('pending', 'approved', 'rejected', 'expired')`).
   - A member with project write permission reviews the exact diff and clicks **Approve & Apply** (executing cleanly through `Runtime.execute()`).

3. **External MCP Agent Wake (`wake_mcp_agent`):**
   - Designed for teams connecting external coding agents (Claude Code, Cursor, Codex, DOS Claw) via Ludy MCP.
   - Mirrors [packages/kernel-contract/src/engage-wake.ts](../../packages/kernel-contract/src/engage-wake.ts) and `mcp_wake_body_ok` invariants: when triggered (e.g. task moved to column *"Ready for AI"*), the wake payload contains **strictly `{ orgId, projectId, taskId, ruleId, triggerEvent, priority, status, timestamp }`: ZERO task titles, descriptions, comments, emails, customer names, or custom field text**.
   - Connected agents fetch full allowed task detail on pull through scoped MCP tools (enforcing `project_visibility`, `#285`, and `TASK_CHECKED_OUT` leases).

---

## 3. Shared-Core & Security Invariants Impact

1. **`shared-core` touchpoints (requires Platform PO review in Slice 1 & Slice 3):**
   - `ludy_kernel.org_purge` additions for new `ludy_projects.*` tables (`project_goal`, `project_goal_link`, `project_custom_field`, `project_task_field_value`, `project_automation_rule`, `project_automation_run`, `project_automation_proposal`).
   - Optional lightweight `projects_goals_enabled` org preference column on `ludy_kernel.tenant` (or a dedicated config table under `ludy_projects` so `ludy_kernel.tenant` stays untouched, preferred).
   - `mcp_wake_body_ok` extension only if adding `projects.*` wake reason enums to kernel wake schema in Slice 3.
2. **PDPL & `manifest.ts`:** All new user-authored text columns (`project_goal.title/description`, `project_custom_field.name`, `project_task_field_value.text_value`, `project_automation_rule.name`) registered cleanly in `modules/projects/src/manifest.ts`, `offboarding.ts`, and `personal-data.ts`.
3. **Money safety:** Custom fields of type `'money'` store `NUMERIC(18,4)` in SQL and pass formatted decimal strings via `decimal.js` (`@ludy/l10n-vn` money helpers), never floating-point JS numbers.

---

## 4. Phased Implementation Plan (Approved 2026-12-05)

1. **Step 0 ([#6618](https://github.com/DOS/Ludy/issues/6618), Security & Invariant Baseline):** Pre-register all 7 new `ludy_projects.*` tables in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, `MEMBER_VY_READS`) and `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`).
2. **Slice 1 ([#6619](https://github.com/DOS/Ludy/issues/6619), Unified Goals / OKR Bridge & Org Toggle):** `projects_goals_enabled` setting, `project_goal` + `project_goal_link` schema/commands, contract-based `hr.okr.*` alignment lookup, progress rollups, Goals management UI, and DB/E2E tests.
3. **Slice 2 ([#6620](https://github.com/DOS/Ludy/issues/6620), Project Custom Fields):** `project_custom_field` + `project_task_field_value` schema/commands, typed validation (`money` decimal strings, safe URLs), Task Detail/Card/List UI, Saved View + Bulk Update integration, opt-in Client Portal `show_in_portal` exposure, and DB/E2E tests.
4. **Slice 3 ([#6621](https://github.com/DOS/Ludy/issues/6621), 2-Tier Automation Engine):** Deterministic `project_automation_rule` + `project_automation_run` (max 25 rules, recursion guard `depth <= 2`, lock-respecting), `Vy` natural-language rule drafter (`projects.automation.draft_rule`), `@Vy` metered suggestion steps + `project_automation_proposal` human-approval queue, ID-only MCP agent wake hook, UI builder + run audit log, and DB/E2E tests.
