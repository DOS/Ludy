# Projects Software Issue Core & Hierarchy (Wave 11): Plan

> **Status: Accepted** (owner JOY approved decisions `D-1` to `D-4` as `Option A` on `2026-12-04`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7397351483) and [#6290 comment](https://github.com/DOS/Ludy/issues/6290#issuecomment-7397351583)). Date: 2026-12-03 (accepted 2026-12-04). Target milestone: `M3 Paid pilot`, line `line:projects`, `priority:P1`, tracking parent issue [#6290](https://github.com/DOS/Ludy/issues/6290) (`Step 0` [#6338](https://github.com/DOS/Ludy/issues/6338), `Slice 1` [#6339](https://github.com/DOS/Ludy/issues/6339), `Slice 2` [#6340](https://github.com/DOS/Ludy/issues/6340), `Slice 3` [#6341](https://github.com/DOS/Ludy/issues/6341)).
>
> Builds on [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-public-roadmap.md](projects-public-roadmap.md), [projects-signals-triage.md](projects-signals-triage.md), [projects-github-integration.md](projects-github-integration.md), [projects-workload.md](projects-workload.md), [projects-client-portal.md](projects-client-portal.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0029](../adr/0029-agents-positions-and-org-chart.md), [ADR-0031](../adr/0031-module-enablement.md), [ADR-0037](../adr/0037-private-notes-and-todos.md), [ADR-0048](../adr/0048-projects-on-kernel-tasks.md), [ADR-0049](../adr/0049-member-scoped-vy.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [ADR-0054](../adr/0054-rebrand-internal-crove-identifiers-to-ludy.md), [ADR-0056](../adr/0056-projects-v2-cycles-columns-dependencies-privacy.md), [ADR-0058](../adr/0058-projects-omnichannel-signals-and-triage.md), [ADR-0060](../adr/0060-projects-github-issue-pr-sync.md), [ADR-0061](../adr/0061-projects-workload-and-capacity.md), [ADR-0062](../adr/0062-projects-client-portal-links.md), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md). Governing decision record: [ADR-0064](../adr/0064-projects-software-issue-core-hierarchy.md) (`Accepted`). Vietnamese owner summary: [projects-software-core.vi.md](projects-software-core.vi.md).

---

## 1. Goal, Gap Analysis vs Jira Software & Linear, Non-Goals, and OPC/SME Gate

### 1.1 Product goal & gap analysis

Ludy Projects (`modules/projects`, schema `ludy_projects`) already ships a strong collaboration and delivery foundation: Kanban boards and lists on `ludy_kernel.task` (`ADR-0048`), Sprints/Cycles & Story points (`#4361`), Custom Workflow Columns (`#2605`), Task Dependencies (`#2601`), Private Projects (`#2604`), Gantt/Timeline (`#2599`), Lean Time Tracking (`#2600`), GitHub Issue & PR Sync (`#5126` / `#5771`, `ADR-0060`), Resource Planning & Team Workload (`#2602`, `ADR-0061`), Public Roadmap & Triage Inbox (`#4397`, `#4490`, `ADR-0057`, `ADR-0058`), and Client Portals (`#2603`, `ADR-0062`).

Yet when Vietnamese solo founders (OPCs) and 1 to 30 person SME software/product teams compare Ludy Projects day to day against **Jira Software** and **Linear**, seven core issue-tracking primitives are still missing inside a project:

| Gap vs Jira Software / Linear | What exists in Ludy today | What Wave 11 (`#6290`) adds |
| --- | --- | --- |
| **1. Priority** | `project_triage_item.priority` exists pre-acceptance (`#4493`), then is dropped once accepted into `project_task`. | Canonical `project_task.priority` (`'none'`, `'low'`, `'medium'`, `'high'`, `'urgent'`, default `'none'`), editable in board/list/detail and filterable. |
| **2. Issue Type** | All project tasks share one untyped shape (`task`). | Canonical `project_task.issue_type` (`'task'`, `'bug'`, `'feature'`, `'improvement'`, default `'task'`). |
| **3. Labels** | Social posts have labels and Notes have string tags, while Projects has zero per-project labels. | Scoped per-project labels (`ludy_projects.project_label`, semantic `@ludy/ui` `color_token`, max 50/project) and many-to-many links (`project_task_label`, max 10/task). |
| **4. Milestones / Epics** | Cycles (`project_cycle`) model timeboxed 1 to 4 week sprints; there is no deliverable/release grouping across cycles. | Lightweight per-project `ludy_projects.project_milestone` (`open`, `completed`, `archived`, optional `target_on`, max 50 active/project) linked via `project_task.milestone_id` with `le_scope`-safe progress rollups. |
| **5. Real Sub-issues** | Kernel checklists (`#2606`) hold plain text steps with no assignee, status, due date, or comments; `ludy_kernel.task.parent_task_id` is reserved strictly for AI delegation/escalation (`ADR-0029`). | Real trackable 1-level sub-issues (`Issue -> Sub-issue`) via `ludy_projects.project_task.parent_project_task_id`, completely isolated from `ludy_kernel.task.parent_task_id`. |
| **6. Issue Templates** | Whole-project starter templates exist (`project.is_template`, `#2607`), not single-issue templates inside an active project. | Per-project issue templates (`ludy_projects.project_issue_template`, max 20/project) prefilling `issue_type`, `default_priority`, `default_label_ids`, `title_prefix`, and `body_template`. |
| **7. Task Attachments** | `ludy_notes.attachment` (`#3561`) serves Notes, while tasks have no direct screenshot/log/spec upload without polluting `ludy_kernel.file`. | Isolated task attachments (`ludy_projects.task_attachment` + `MACHINERY` `ludy_projects.task_attachment_blob_cleanup`) stored at `projects/<org_id>/<attachment_id>`, `<= 25 MiB`, max 20/task. |
| **8. Vy Issue Triage & Duplicate Suggestions** | `projects.triage_assist` serves pre-acceptance Triage Inbox items, not live issues inside a project. | Explicit user-triggered metered `Vy` action (`projects.issue_triage_suggest`) suggesting priority, issue type, existing project labels, and up to 3 visible duplicate open tasks. |

### 1.2 Explicit non-goals

To protect OPC/SME simplicity, module boundaries (`ADR-0031`), and security invariants:

- **Zero DDL on `ludy_kernel.task`:** `modules/projects` keeps `dependsOn: ['kernel']` (`ADR-0031`, `ADR-0048`). Every Wave 11 column lives in `ludy_projects.*` tables.
- **Zero reuse of `ludy_kernel.task.parent_task_id`:** Agent delegation, `humanRoot` (`packages/kernel/src/agents.ts`), and causal-chain approval checks (`packages/kernel/src/approval.ts`) stay completely untouched.
- **Zero unlimited multi-level trees:** Hierarchy stays strictly 1 level (`Issue -> Sub-issue`, matching Linear), plus flat Milestones (`project_milestone`). No nested Epics -> Stories -> Sub-tasks -> Sub-sub-tasks.
- **Zero enterprise Jira admin bloat:** No org-wide custom field builders, no cross-project label taxonomies leaking private project topics, no custom workflow state machines beyond `project_column`, and no two-way GitHub label/milestone/attachment sync in Wave 11.
- **Zero external exposure:** Priorities, issue types, labels, milestones, templates, sub-issue trees, and task attachments remain strictly internal and never appear on `#2603` Client Portals, `#4397` Public Roadmaps, or `#5771` GitHub Sync.

### 1.3 OPC & SME scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How Wave 11 passes |
| --- | --- | --- |
| **1. Fit** | Weekly or monthly workflow for OPC/SME owners and 1 to 30 person teams | Solo builders and small Vietnamese product teams triage bugs, categorize work, group release milestones, break down large issues into sub-issues, and attach error screenshots every week. Enterprise multi-level Jira hierarchies and org-wide field schemas stay out of scope. |
| **2. Smallest useful slice & zero-setup defaults** | Works for one person with defaults and zero setup | Creating a new project requires **zero** setup: `priority = 'none'`, `issue_type = 'task'`, `0` labels, `0` milestones, `0` templates, and `0` attachments required. Extra pickers and sections stay unobtrusive until used. |
| **3. AI part named** | Named coworker action per screen, metered under `AI_FEATURES`, 100% AI-off parity | Named coworker `Vy` (`gm`, Ludy's cross-app coworker and assistant per [DESIGN.md](../../DESIGN.md) Section 1.1; `modules/projects` has no separate coworker) provides `projects.issue_triage_suggest` under `AI_FEATURES['projects.issue_triage_suggest'] = 'projects'` via `metered(...)` and `tools: []`. Core issue tracking works **100% with AI off** or budget exhausted. |
| **4. Human approval** | Humans confirm metadata changes, attachments, templates, and AI suggestions | Humans explicitly click to set priority/type/labels/milestones/sub-issues, apply issue templates, upload files, or click `"Áp dụng"` (`Apply`) on `Vy` triage suggestions through `Runtime.execute()`. |
| **5. Proportionate security** | Strict RLS, `#2604` privacy, `le_scope`, `#285` write guard, isolated blobs, fail-closed AI | All tenant tables enforce `apply_tenant_rls`, `#285` `agent_write_guard`, `briefing_sealed_closed`, `#2604` `project_visibility`, and `RESTRICTIVE SELECT (ctx_actor_type() IN ('user', 'system'))`. Sub-issue/milestone rollups obey caller `le_scope`. Task attachments mirror `ludy_notes.attachment` (`#3561`) with `projects/<org_id>/<attachment_id>` keys, never touching `ludy_kernel.file`. `Vy` strictly allowlists returned IDs and fences untrusted text (`ADR-0018`). |

---

## 2. Data Model & Critical Invariants

### 2.1 Extending `ludy_projects.project_task` (ZERO DDL on `ludy_kernel.task`)

Preserving [ADR-0031](../adr/0031-module-enablement.md) (`dependsOn: ['kernel']`) and [ADR-0048](../adr/0048-projects-on-kernel-tasks.md), `ludy_kernel.task` is **not modified**. All task-level Wave 11 metadata extends `ludy_projects.project_task` across Slice 1 and Slice 2:

| Column / Constraint | Definition | Slice | Purpose & Invariant |
| --- | --- | --- | --- |
| `priority` | `text NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent'))` | Slice 1 | Zero-setup default `'none'`; matches `ProjectTriagePriority` (`#4493`) and `check-unions.db.test.ts`. |
| `issue_type` | `text NOT NULL DEFAULT 'task' CHECK (issue_type IN ('task', 'bug', 'feature', 'improvement'))` | Slice 1 | Zero-setup default `'task'`; registered in `check-unions.db.test.ts`. |
| `milestone_id` | `uuid NULL` | Slice 1 | Optional link to `ludy_projects.project_milestone`; default `NULL`. |
| `project_task_milestone_fk` | `FOREIGN KEY (org_id, project_id, milestone_id) REFERENCES ludy_projects.project_milestone (org_id, project_id, id) ON DELETE SET NULL (milestone_id)` | Slice 1 | Postgres 15+ single-column `ON DELETE SET NULL (milestone_id)` preserves `org_id` and `project_id`; guarantees same-org + same-project milestone isolation. |
| `project_task_milestone_idx` | `CREATE INDEX IF NOT EXISTS project_task_milestone_idx ON ludy_projects.project_task (org_id, project_id, milestone_id) WHERE milestone_id IS NOT NULL;` | Slice 1 | Satisfies `conformance.db.test.ts` `fk-index` (`onlyKeyNotNull`). |
| `project_task_priority_type_idx` | `CREATE INDEX IF NOT EXISTS project_task_priority_type_idx ON ludy_projects.project_task (org_id, project_id, priority, issue_type);` | Slice 1 | Supports fast board/list filtering inside a project. |
| `project_task_org_project_id_uq` | `CONSTRAINT project_task_org_project_id_uq UNIQUE (org_id, project_id, id)` | Slice 1 | Required composite target for `project_task_label`, `parent_project_task_id` self-FK, and `task_attachment`. (Also `UNIQUE (org_id, project_id, id, task_id)` added in Slice 2 for `task_attachment`.) |
| `parent_project_task_id` | `uuid NULL` | Slice 2 | Optional 1-level parent issue reference inside the same project; default `NULL`. |
| `project_task_parent_fk` | `FOREIGN KEY (org_id, project_id, parent_project_task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id) ON DELETE SET NULL (parent_project_task_id)` | Slice 2 | Guarantees parent and child share the exact same `(org_id, project_id)`; deleting/detaching parent leaves child as top-level task (`ON DELETE SET NULL (parent_project_task_id)`). |
| `project_task_not_self_parent_chk` | `CHECK (parent_project_task_id IS DISTINCT FROM id)` | Slice 2 | Refuses direct self-parenting at SQL check level. |
| `project_task_parent_idx` | `CREATE INDEX IF NOT EXISTS project_task_parent_idx ON ludy_projects.project_task (org_id, project_id, parent_project_task_id) WHERE parent_project_task_id IS NOT NULL;` | Slice 2 | Satisfies `conformance.db.test.ts` `fk-index` and accelerates sub-issue lookups. |

### 2.2 CRITICAL SECURITY ISOLATION: Sub-issues (`parent_project_task_id`) vs AI delegation (`ludy_kernel.task.parent_task_id`)

In Ludy's kernel, `ludy_kernel.task.parent_task_id` is a security-critical causal chain column (`ADR-0029`):

1. `packages/kernel/src/agents.ts` (`taskChain` / `humanRoot`, lines 2332 to 2346) recursively walks `ludy_kernel.task.parent_task_id` up to depth 20 to determine whether an agent-executed task originated from an untrusted source (`P07`) and collects every human creator in the delegation/escalation chain (`P10` author rules).
2. `packages/kernel/src/approval.ts` (`lines 504 to 533`) recursively walks `ludy_kernel.task.parent_task_id` to enforce `causal_chain` and `reporting_line` approval refusals so an agent or reporting line cannot self-approve delegated work.
3. Kernel task triggers and `request_depth` (`0..5`) bind `parent_task_id` to `kind IN ('delegation', 'escalation')`.

**Why Wave 11 NEVER touches `ludy_kernel.task.parent_task_id`:**

- Placing sub-issues on `ludy_projects.project_task.parent_project_task_id` keeps AI agent delegation/escalation chains and human project task breakdown **100% orthogonal**: a human sub-issue under a parent task created from a customer signal or note does not inherit or pollute `humanRoot` / `causal_chain` agent approval semantics unless an agent explicitly delegates a kernel child task under `ADR-0029`.
- **Cross-project `#2604` private-project isolation:** `ludy_kernel.task.parent_task_id` only references `(org_id, id)` and has no `project_id`. By contrast, the composite FK `(org_id, project_id, parent_project_task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id)` makes it **mathematically impossible** in PostgreSQL for a sub-issue in project A to reference a parent task in `#2604` private project B.
- **1-level hierarchy cap (`Issue -> Sub-issue`, matching Linear):**
  - A task whose own `parent_project_task_id IS NOT NULL` **cannot** become a parent (`SUB_ISSUE_DEPTH_EXCEEDED`, 422), and a task that already has children **cannot** be attached under another parent (`PARENT_HAS_SUB_ISSUES`, 422).
  - Enforced atomically under `FOR UPDATE` row lock in `Runtime.execute()` (`projects.task.set_parent`, `projects.task.create_sub_issue`) AND guarded by a `BEFORE INSERT OR UPDATE OF parent_project_task_id, project_id` PL/pgSQL trigger (`SET search_path = pg_catalog, pg_temp`, locking parent `FOR SHARE`) so direct SQL or race conditions cannot construct depth `>= 2` or cycles.
  - Bounded cap of **100 sub-issues per parent task** (`PROJECT_TASK_SUB_ISSUES_MAX = 100`, 422) under `FOR UPDATE` lock on the parent `project_task`.
- **`le_scope`-safe rollup counts:**
  - `subIssueCount` and `subIssueDoneCount` on parent task reads (`projects.project.board`, `projects.task.get`, `projects.task.list_sub_issues`) are computed strictly via `JOIN ludy_kernel.task` inside the caller's `ludy_tenant` transaction (never via a `SECURITY DEFINER` counter or cached count column). Because `ludy_kernel.task` enforces `le_scope` and `private_project_scope`, a member restricted to Entity A never learns how many hidden sub-issues exist in Entity B.

### 2.3 Six new tables in `ludy_projects.*`

Every table below follows Ludy's tenant schema conformance (`packages/db/test/invariant/conformance.db.test.ts`): `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `PRIMARY KEY (org_id, id)`, composite FKs led by `org_id` with supporting btree indexes, `timestamptz` / `date` only, `#285` `agent_write_guard`, and full lifecycle registration.

#### 1. `ludy_projects.project_label` (Slice 1)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Label ID |
| `project_id` | `uuid NOT NULL` | Parent project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `name` | `text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 50 AND name = pg_catalog.btrim(name))` (`pii`) | Label text (for example `"bug"`, `"mobile"`, `"p0"`) |
| `color_token` | `text NOT NULL DEFAULT 'neutral' CHECK (color_token IN ('neutral', 'primary', 'warning', 'proposal', 'success', 'destructive', 'label-red', 'label-orange', 'label-yellow', 'label-green', 'label-teal', 'label-blue', 'label-purple', 'label-pink'))` | Strict `@ludy/ui` semantic token allowlist (`tools/ui-colors.mjs`; zero hex/raw colors) |
| `description` | `text CHECK (description IS NULL OR pg_catalog.length(description) <= 300)` (`pii`) | Optional usage note |
| `created_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Audit timestamp |

- **Unique constraints & indexes:** `CONSTRAINT project_label_org_project_id_uq UNIQUE (org_id, project_id, id)`, `CREATE UNIQUE INDEX IF NOT EXISTS project_label_name_uq ON ludy_projects.project_label (org_id, project_id, pg_catalog.lower(name));`, and `CREATE INDEX IF NOT EXISTS project_label_project_idx ON ludy_projects.project_label (org_id, project_id, created_at, id);`.
- **Cap:** Maximum **50 labels per project** (`PROJECT_LABELS_MAX = 50`, 422), enforced under `FOR UPDATE` lock on `ludy_projects.project`.

#### 2. `ludy_projects.project_task_label` (Slice 1)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Join row ID |
| `project_id` | `uuid NOT NULL` | Same project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `project_task_id` | `uuid NOT NULL` | Same-project task (`FOREIGN KEY (org_id, project_id, project_task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id) ON DELETE CASCADE`) |
| `label_id` | `uuid NOT NULL` | Same-project label (`FOREIGN KEY (org_id, project_id, label_id) REFERENCES ludy_projects.project_label (org_id, project_id, id) ON DELETE CASCADE`) |
| `created_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Timestamp |

- **Unique constraints & indexes:** `CONSTRAINT project_task_label_uq UNIQUE (org_id, project_task_id, label_id)`, plus btree indexes `project_task_label_project_idx (org_id, project_id, label_id)`, `project_task_label_task_idx (org_id, project_id, project_task_id)`, and `project_task_label_label_idx (org_id, project_id, label_id, project_task_id)` covering every FK (`conformance.db.test.ts` `fk-index`).
- **Cap:** Maximum **10 labels per task** (`PROJECT_TASK_LABELS_MAX = 10`, 422), enforced under `FOR UPDATE` lock on `ludy_projects.project_task`. Composite FKs enforce both same `org_id` AND same `project_id` in SQL, preventing cross-project `#2604` label leaks.

#### 3. `ludy_projects.project_milestone` (Slice 1)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Milestone ID |
| `project_id` | `uuid NOT NULL` | Parent project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `name` | `text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 120 AND name = pg_catalog.btrim(name))` (`pii`) | Milestone/Epic name (for example `"v1.0 Launch"`, `"Payment Revamp"`) |
| `description` | `text CHECK (description IS NULL OR pg_catalog.length(description) <= 2000)` (`pii`) | Optional milestone scope summary |
| `target_on` | `date` | Optional target completion date |
| `status` | `text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'archived'))` | Milestone lifecycle state |
| `sort_key` | `text COLLATE "C" NOT NULL CHECK (sort_key ~ '^[0-9A-Za-z]{1,200}$')` | Fractional sort order (`a0`, ...) |
| `created_by` | `uuid` | Creator (`FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)`) |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Audit timestamps |

- **Unique constraints & indexes:** `CONSTRAINT project_milestone_org_project_id_uq UNIQUE (org_id, project_id, id)`, `CREATE UNIQUE INDEX IF NOT EXISTS project_milestone_active_name_uq ON ludy_projects.project_milestone (org_id, project_id, pg_catalog.lower(name)) WHERE status <> 'archived';`, `CREATE INDEX IF NOT EXISTS project_milestone_project_idx ON ludy_projects.project_milestone (org_id, project_id, sort_key, id);`, and `CREATE INDEX IF NOT EXISTS project_milestone_creator_idx ON ludy_projects.project_milestone (org_id, created_by) WHERE created_by IS NOT NULL;`.
- **Cap & `le_scope` rollups:** Maximum **50 non-archived milestones per project** (`PROJECT_MILESTONES_ACTIVE_MAX = 50`, 422), enforced under `FOR UPDATE` lock on `ludy_projects.project`. Progress (`totalCount`, `doneCount`, `inProgressCount`, `blockedCount`) is computed strictly in caller's `ludy_tenant` RLS query joining `ludy_kernel.task` so tasks outside caller's `le_scope` are never counted.

#### 4. `ludy_projects.project_issue_template` (Slice 2)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Issue template ID |
| `project_id` | `uuid NOT NULL` | Parent project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `name` | `text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 120 AND name = pg_catalog.btrim(name))` (`pii`) | Template label (for example `"Bug Report"`, `"Feature Spec"`) |
| `issue_type` | `text NOT NULL DEFAULT 'task' CHECK (issue_type IN ('task', 'bug', 'feature', 'improvement'))` | Default `issue_type` applied on selection |
| `default_priority` | `text NOT NULL DEFAULT 'none' CHECK (default_priority IN ('none', 'low', 'medium', 'high', 'urgent'))` | Default `priority` applied on selection |
| `default_label_ids` | `uuid[] NOT NULL DEFAULT '{}'::uuid[] CHECK (pg_catalog.cardinality(default_label_ids) <= 10)` | Same-project label IDs preselected on template apply |
| `title_prefix` | `text CHECK (title_prefix IS NULL OR (pg_catalog.length(title_prefix) BETWEEN 1 AND 40 AND title_prefix = pg_catalog.btrim(title_prefix)))` (`pii`) | Optional prefix prepended in composer (for example `"[Bug] "`) |
| `body_template` | `text CHECK (body_template IS NULL OR pg_catalog.length(body_template) <= 4000)` (`pii`) | Optional structured Markdown prompt/checklist body |
| `sort_key` | `text COLLATE "C" NOT NULL CHECK (sort_key ~ '^[0-9A-Za-z]{1,200}$')` | Display ordering |
| `created_by` | `uuid` | Creator (`FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)`) |
| `created_at`, `updated_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Audit timestamps |

- **Unique constraints & indexes:** `CREATE UNIQUE INDEX IF NOT EXISTS project_issue_template_name_uq ON ludy_projects.project_issue_template (org_id, project_id, pg_catalog.lower(name));`, `CREATE INDEX IF NOT EXISTS project_issue_template_project_idx ON ludy_projects.project_issue_template (org_id, project_id, sort_key, id);`, `CREATE INDEX IF NOT EXISTS project_issue_template_creator_idx ON ludy_projects.project_issue_template (org_id, created_by) WHERE created_by IS NOT NULL;`.
- **Cap & validation:** Maximum **20 templates per project** (`PROJECT_ISSUE_TEMPLATES_MAX = 20`, 422) under `FOR UPDATE` lock on `project`. Every UUID in `default_label_ids` is deduplicated and verified against `ludy_projects.project_label (org_id, project_id, id)` on create/update; an `AFTER DELETE` trigger on `project_label` (plus read-time intersection) prunes deleted label IDs so stale or cross-project IDs never appear.
- **Zero hidden execution:** Selecting a template only pre-fills client form defaults (or resolves explicit defaults during `projects.task.create` when `templateId` is chosen by a human). Zero hidden tasks, runs, or webhooks execute when saving or selecting a template.

#### 5. `ludy_projects.task_attachment` (Slice 2, mirroring `ludy_notes.attachment` `#3561`)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Attachment ID |
| `project_id` | `uuid NOT NULL` | Project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `project_task_id` | `uuid NOT NULL` | Project-task link (`FOREIGN KEY (org_id, project_id, project_task_id, task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id, task_id) ON DELETE CASCADE`) |
| `task_id` | `uuid NOT NULL` | Kernel task ID bound to `project_task_id` via the composite FK above |
| `uploaded_by` | `uuid` | Uploader (`FOREIGN KEY (org_id, uploaded_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (uploaded_by)`) |
| `filename` | `text NOT NULL CHECK (pg_catalog.btrim(filename) <> '' AND pg_catalog.char_length(filename) <= 255)` (`pii`) | Sanitized file name (control chars/path separators stripped) |
| `content_type` | `text NOT NULL CHECK (pg_catalog.btrim(content_type) <> '' AND pg_catalog.char_length(content_type) <= 128)` | Magic-byte sniffed MIME type |
| `size_bytes` | `integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 26214400)` | Strict `<= 25 MiB` (`26,214,400` bytes) cap |
| `sha256` | `text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$')` | Verified payload SHA-256 hex digest |
| `storage_key` | `text NOT NULL CHECK (storage_key = 'projects/' || org_id::text || '/' || id::text)` | Isolated non-content-addressed `BlobStore` key; NEVER touches `ludy_kernel.file` |
| `created_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Upload timestamp |

- **Unique constraints & indexes:** `CONSTRAINT task_attachment_storage_key_uq UNIQUE (org_id, storage_key)`, `CREATE INDEX IF NOT EXISTS task_attachment_project_idx ON ludy_projects.task_attachment (org_id, project_id);`, `CREATE INDEX IF NOT EXISTS task_attachment_task_idx ON ludy_projects.task_attachment (org_id, project_id, project_task_id, task_id, created_at, id);`, `CREATE INDEX IF NOT EXISTS task_attachment_uploader_idx ON ludy_projects.task_attachment (org_id, uploaded_by) WHERE uploaded_by IS NOT NULL;`.
- **Cap:** Maximum **20 attachments per task** (`PROJECT_TASK_ATTACHMENTS_MAX = 20`, 422), enforced under `FOR UPDATE` lock on `ludy_projects.project_task`.
- **Attachment HTTP & BlobStore security (mirroring `modules/notes/src/attachments.ts` & `apps/kernel/src/note-attachments.ts`):**
  - **Storage isolation:** `packages/kernel-runtime/src/storage.ts` adds `projectTaskAttachmentKey(orgId, attachmentId)` returning `` `projects/${orgId}/${attachmentId}` `` and extends `KEY_PATTERN` to allow `projects/[0-9a-f-]{36}/[0-9a-f-]{36}`. Blobs are bound 1-to-1 to an attachment ID (`projects/<org_id>/<attachment_id>`), never deduplicated in `ludy_kernel.file` (`org/<org_id>/<sha256>`), eliminating cross-task/cross-org `sha256` existence oracles.
  - **Upload route (`POST /api/projects/:projectId/tasks/:projectTaskId/attachments`):** Authenticated human user session only (`authenticate()`, `uploadSlot` concurrency/rate limiter, `user.extension` refused `403`, Origin check, `projects` app gate). Uses `readBoundedStream` capped at `25 MiB` (`26_214_400` bytes + `128 KiB` multipart framing), magic-byte MIME sniffing (`classifyNoteAttachment` equivalent; active HTML/SVG/XHTML/XML never trusted), writes blob to `BlobStore.put`, runs `runtime.execute('projects.task.attachment.create', ...)` bound explicitly to `(projectId, projectTaskId)`, and atomically deletes the uploaded blob in a `catch` rollback if the command or DB transaction fails.
  - **Download route (`GET /api/projects/attachments/:id`):** Authenticated human user session only (`authenticate()`, `user.extension` refused `403`, `projects` app gate). Queries `projects.task.attachment.download_meta` under caller RLS (`project_visibility` + `le_scope` on `ludy_kernel.task`), verifies blob hash + size via `readVerified`, and always responds with **`Content-Disposition: attachment`** (ASCII fallback + RFC 5987 `filename*`), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'; style-src 'none'; script-src 'none'`, `Cache-Control: private, no-store`, and `Referrer-Policy: no-referrer`.

#### 6. `ludy_projects.task_attachment_blob_cleanup` (`MACHINERY`, Slice 2, mirroring `ludy_notes.attachment_blob_doomed`)

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Queue row ID |
| `storage_key` | `text NOT NULL CHECK (storage_key ~ '^projects/[0-9a-f-]{36}/[0-9a-f-]{36}$')` | Target blob key (`UNIQUE (storage_key)`) |
| `queued_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Enqueue time |
| `not_before` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Earliest delete eligibility |
| `claimed_until` | `timestamptz` | Worker lease expiry (5-minute lease) |
| `attempts` | `integer NOT NULL DEFAULT 0 CHECK (attempts >= 0)` | Retry attempt counter |

- **Indexes:** `CREATE INDEX IF NOT EXISTS task_attachment_blob_cleanup_poll_idx ON ludy_projects.task_attachment_blob_cleanup (not_before, claimed_until);` to keep worker polling (`not_before <= now()` and `claimed_until IS NULL OR claimed_until <= now()`) free of sequential scans.
- **`MACHINERY` isolation:** RLS enabled, `#285` `agent_write_guard_install`, **zero grants** to `PUBLIC`, `ludy_tenant`, `ludy_app`, `ludy_worker`, or `ludy_definer_tenant`. Listed in `rls-matrix.db.test.ts` `MACHINERY`.
- **Cascade-safe blob sweep:** An `AFTER DELETE ON ludy_projects.task_attachment` `SECURITY DEFINER` trigger (`SET search_path = pg_catalog, pg_temp`) inserts `(OLD.org_id, OLD.storage_key, pg_catalog.now()) ON CONFLICT (storage_key) DO NOTHING`. Thus manual attachment delete, task delete, task detachment from project, and project cascade delete all automatically enqueue doomed blobs for lease-based async worker cleanup (`ludy_projects.task_attachment_blob_claim(p_limit)` / `task_attachment_blob_done(p_keys)`, `GRANT EXECUTE ... TO ludy_worker` only, requiring `pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') AND ctx_org_id() IS NULL`).

### 2.4 Full RLS, lifecycle, `org_purge`, offboarding, and PDPL matrix

- **RLS policies on the 5 tenant tables (`project_label`, `project_task_label`, `project_milestone`, `project_issue_template`, `task_attachment`):**
  1. `SELECT ludy_kernel.apply_tenant_rls('ludy_projects.<table>');` (`tenant_isolation` + `#285` `agent_write_guard`; org-chart agents and `member_vy` are blocked from all writes).
  2. `briefing_sealed_closed` (`AS RESTRICTIVE FOR ALL TO ludy_tenant`, blocking `ctx_verified() ->> 'kind' = 'member_briefing'`).
  3. `project_visibility` (`AS RESTRICTIVE FOR ALL TO ludy_tenant`, `#2604`: `actor_bypasses_private_projects() OR ludy_projects.project_visible(org_id, project_id)` on `USING`, `ludy_projects.project_visible(org_id, project_id)` on `WITH CHECK`).
  4. Explicit `RESTRICTIVE SELECT` human/system policy: `(SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system')` (matching `portal_link`/`portal_task` and `MEMBER_VY_READS` `'false'`, so background `agent` / `member_vy` contexts read zero rows).
  5. **Task-level `le_scope` guard on `task_attachment`:** `RESTRICTIVE` RLS (and command checks on `project_task_label`, sub-issues, and `task_attachment`) checks `EXISTS (SELECT 1 FROM ludy_kernel.task t WHERE t.org_id = ... AND t.id = task_id)` so `ludy_kernel.task`'s `le_scope` + `private_project_scope` automatically block entity-limited members from reading, attaching, or deleting attachments/labels/sub-issues on tasks outside their legal entities, while `system` (`org_export`, `org_purge`) keeps whole-org visibility.
- **Write RBAC via `Runtime.execute()`:**
  - `WRITERS` (`owner`, `admin`, `member` who can see the project and task): create/update/delete labels (or project owner / `owner` / `admin` for template & milestone management; any project `WRITER` for task priority/type/labels/milestone/sub-issue/attachments, while `viewer` is strictly `403 FORBIDDEN` on all writes).
  - Setting `priority`, `issue_type`, `milestone_id`, `parent_project_task_id`, or `labels` on a `project_task` does **not** mutate `ludy_kernel.task` fields (`title`, `status`, `due`, `assignee_position_id`) unless creating a new sub-issue task via `kernel.task.create`; `TASK_CHECKED_OUT` lease guard is respected whenever modifying an agent-checked-out task.
- **`ludy_kernel.org_purge` (`shared-core`, restated in Slice 1 and Slice 2):**
  - **Slice 1:** Deletes `ludy_projects.project_task_label`, `ludy_projects.project_label` (before `project`), and `ludy_projects.project_milestone` (after `project_task`, before `project`) in `v_kernel_first`.
  - **Slice 2:** Collects all `projects/<org_id>/%` keys from `ludy_projects.task_attachment` and `ludy_projects.task_attachment_blob_cleanup` into `v_project_attachment_keys` (appended to `blob_keys` alongside `v_note_attachment_keys` so the worker deletes the blobs immediately), and deletes `ludy_projects.task_attachment`, `ludy_projects.task_attachment_blob_cleanup`, and `ludy_projects.project_issue_template` ahead of `ludy_projects.project_task` and `ludy_projects.project`.
- **`packages/kernel/src/offboarding.ts` (`EXPORT_TABLES`):**
  - Slice 1: `projects.project_label`, `projects.project_task_label`, `projects.project_milestone` (all `omit: []`).
  - Slice 2: `projects.project_issue_template`, `projects.task_attachment` (all `omit: []`, metadata exported cleanly matching `notes.attachment`); `task_attachment_blob_cleanup` stays out as `MACHINERY`.
- **`packages/kernel/src/personal-data.ts` (`PERSONAL_DATA_COLUMNS`):**
  - Slice 1: `ludy_projects.project_label.{name,description}`, `ludy_projects.project_milestone.{name,description}` (`free_text`, `erase`).
  - Slice 2: `ludy_projects.project_issue_template.{name,title_prefix,body_template}`, `ludy_projects.task_attachment.filename` (`free_text`, `erase`).
- **`modules/projects/src/manifest.ts`:** Keep `dependsOn: ['kernel']` strictly unchanged; declare all 6 new tables, column PII classifications, and `project_task` columns (`priority`, `issue_type`, `milestone_id`, `parent_project_task_id`).

---

## 3. Interaction with Existing Surfaces & Accessibility

### 3.1 `#2603` Client Portal & `#4397` Public Roadmap non-leakage

- **Client Portal (`ludy_projects.portal_link_view`, `#2603`, `ADR-0062`):**
  - Portal reads NEVER project `priority`, `issue_type`, `milestone_id`, `parent_project_task_id`, `project_label` / `project_task_label`, `project_issue_template`, or `task_attachment`.
  - **Parent allowlist non-propagation:** Adding a parent issue to `ludy_projects.portal_task` does **NOT** automatically expose any of its child sub-issues (`parent_project_task_id`) on `/-/portal/:token` or show sub-issue rollup counts externally. Every portal deliverable must be allowlisted individually by a human.
  - Task attachments are strictly internal (`/api/projects/attachments/:id` requires authenticated tenant membership); never reachable on `/api/projects/portal/*`.
- **Public Roadmap (`#4397`, `ADR-0057`):**
  - Public Roadmap reads only `roadmap_board`, `roadmap_item`, and `roadmap_announcement`; internal Wave 11 labels, priorities, milestones, templates, sub-issues, and attachments are never exposed.

### 3.2 `#2604` Private Projects & `le_scope` parity

- Every Wave 11 table with `project_id` enforces `RESTRICTIVE project_visibility` (`projects-private.db.test.ts` structurally asserts this for every `ludy_projects.*` table carrying `project_id`). Non-members of a `visibility = 'private'` project read and write **0** labels, milestones, templates, sub-issues, or task attachments.
- Composite FKs `(org_id, project_id, ...)` prevent attaching project A's labels, milestones, templates, or parent tasks to a task in `#2604` private project B.
- Legal-entity scoped members (`le_scope`) only read/write task labels, sub-issue counts, milestone rollups, and attachments for `ludy_kernel.task` rows visible to their `le_scope`.

### 3.3 `#5771` GitHub Issue & PR Sync compatibility (`ADR-0060`)

- Tasks synced inbound from GitHub issues (`modules/projects/src/github.ts`) land cleanly on `ludy_projects.project_task` with zero-setup defaults (`priority = 'none'`, `issue_type = 'task'`, `milestone_id = NULL`, `parent_project_task_id = NULL`).
- Wave 11 keeps labels, milestones, sub-issue links, and task attachments strictly internal (zero automatic sync of GitHub labels, milestones, or external issue file URLs in Wave 11, protecting against untrusted GitHub payload bloat and accidental internal attachment egress).
- When `task_key_prefix` + `task_number` (`PROJ-42`) is enabled on a project, sub-issue chips and parent links can display the human-readable key cleanly alongside the title.

### 3.4 UI/UX, mobile, and accessibility (`line:frontend` coordination)

- **Zero-setup clean cards:** Tasks at default values (`priority = 'none'`, `issue_type = 'task'`, 0 labels, no milestone, 0 sub-issues, 0 attachments) render with zero extra badges on Board and List views.
- **Board & List enhancements:**
  - Compact semantic chips when populated: Priority icon+label (`urgent` -> `destructive`, `high` -> `warning`, `medium` -> `primary`, `low` -> `neutral`), Issue Type chip (`bug`, `feature`, `improvement`, `task`), up to 3 label pills (`+N` overflow) using `@ludy/ui` semantic tokens only (`tools/ui-colors.mjs` passes with `0` raw colors), Milestone pill, `subIssueDoneCount/subIssueCount` progress indicator, and attachment count icon.
  - Filter bar gains Priority, Issue Type, Label, Milestone, and Parent/Top-level toggle (`Hide sub-issues` / `Show grouped` in List view).
- **Task Detail & Create Dialog:**
  - Issue Template picker (`"Dùng mẫu việc"` / `"Use template"`) during creation pre-fills type, priority, labels, title prefix, and Markdown description.
  - Sub-issues section (`"Việc con"`) with inline quick-add (`Create sub-issue` or link existing top-level same-project task), completion progress bar, and keyboard-accessible status toggle.
  - Attachments section (`"Tệp đính kèm"`) supporting drag-and-drop, file picker, and clipboard image paste (`<= 25 MiB`, max 20/task), upload progress/error message, and one-click download/delete.
- **Accessibility & `line:frontend` parity:**
  - `>= 44 px` touch targets (`min-h-11`) on all mobile controls, pickers, filter chips, sub-issue toggles, and attachment actions (`>= 360 px` viewports).
  - Keyboard-navigable pickers (`ArrowUp`/`ArrowDown`, `Enter`, `Escape` focus restoration), explicit `aria-label` on all icon badges, and icon + text pairing (never color-alone status/priority encoding, WCAG AA contrast).
  - Coordinate Vietnamese-first UI copy (`apps/app/src/i18n/messages/{vi,en}.ts`), badge density, and picker ergonomics with `line:frontend` (`Frontend Product Owner`) at Slice 1 and Slice 2 acceptance.

---

## 4. Named AI Coworker: `Vy` Issue Triage & Duplicate Suggestions (`projects.issue_triage_suggest`, Slice 3)

- **Named coworker:** `Vy` (`gm`, Ludy's cross-app coworker and assistant per [DESIGN.md](../../DESIGN.md) Section 1.1; `modules/projects` has no separate coworker).
- **Explicit human invocation & metering:**
  - Triggered only when a member explicitly clicks `"Gợi ý phân loại với Vy"` (`Suggest triage with Vy`) in the task creation composer or task detail panel (never auto-fired on every keystroke or background webhook).
  - Register `'projects.issue_triage_suggest': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`).
  - Executes strictly inside `withAiScope` + `metered('projects.issue_triage_suggest', ...)` outside any DB transaction with `tools: []` (for example in `packages/agent/src/project-issue-triage.ts`).
- **Deterministic pre-filter & untrusted content fencing ([ADR-0018](../adr/0018-untrusted-content.md)):**
  - Queries under the caller's `ludy_tenant` RLS (`project_visibility` + `le_scope`), pre-filtering **at most 30** open visible tasks in the same project (`status NOT IN ('done', 'cancelled')`, excluding the target task ID, ordered deterministically by `t.updated_at DESC, pt.task_id ASC`) plus the project's existing labels (`ludy_projects.project_label`, ordered by `name ASC, id ASC`, up to 50).
  - Never reads `ludy_notes.note`, `task_attachment` binary bytes, `member_capacity`, `time_entry` rates, or tasks from hidden legal entities / private projects.
  - Sanitizes invisible format chars (`stripStealthControls` / `oneLine`) and wraps every task title, description, candidate task title, and label name inside `<<< >>>` `fenced(...)` delimiters with explicit `trust=external_untrusted` / `tainted=true` metadata.
- **Deterministic output validation (fail closed):**
  - `issueType`: strictly one of `'task' | 'bug' | 'feature' | 'improvement'` (or `null` if unchanged).
  - `priority`: strictly one of `'none' | 'low' | 'medium' | 'high' | 'urgent'` (or `null` if unchanged).
  - `labelIds`: deduplicated array (max `5` suggestions) where **every** UUID MUST belong to the caller-supplied project labels list (`UNKNOWN_ID` fail closed on any invented/foreign UUID).
  - `possibleDuplicateTaskIds`: deduplicated array (max `3` suggestions) where **every** UUID MUST belong to the 30 visible candidate tasks (`UNKNOWN_ID` fail closed on any unknown/hidden UUID).
  - `reason`: concise plain-text explanation (`<= 400` chars) checked with `draftFiguresOutside`, `draftLinksOutside`, `hasInvisibleFormat`, `hasPromptMarkupLeak`, `hasAutonomousActionDirective`, `hasAddress`, and `hasObfuscatedContactOrLink` (matching `packages/agent/src/project-triage.ts`).
- **Human approval & 100% AI-off parity:**
  - Output is transient (`proposal` badge/card in `@ludy/ui`); nothing writes to DB until the user ticks what they accept and clicks `"Áp dụng"` (`Apply`) via `Runtime.execute()`, or opens candidate duplicates manually.
  - With AI disabled or budget exhausted, all Priority, Issue Type, Labels, Milestones, Sub-issues, Issue Templates, and Task Attachments work 100% deterministically.

---

## 5. Delivery Slices (`Step 0` -> `Slice 1` -> `Slice 2` -> `Slice 3`)

Following owner JOY's approval of `D-1` to `D-4` (`Option A`) on `2026-12-04` ([#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7397351483)), delivery proceeds across four child issues under [#6290](https://github.com/DOS/Ludy/issues/6290):

| Step | Scope | Key Files | Protected Paths & Exact `shared-core` Touchpoints |
| --- | --- | --- | --- |
| **Phase 0: Plan & ADR** ([#6290](https://github.com/DOS/Ludy/issues/6290)) | `docs/plan/projects-software-core.md`, `docs/plan/projects-software-core.vi.md`, `docs/adr/0064-projects-software-issue-core-hierarchy.md`, cross-links in `projects.md` & `projects-v2.md` | `docs/plan/**`, `docs/adr/**` | None (docs-only PR targeting `dev`; `pnpm docs:check`) |
| **Step 0: Invariants** ([#6338](https://github.com/DOS/Ludy/issues/6338)) | Flip plan & `ADR-0064` to `Accepted`; register all 6 new tables (`project_label`, `project_task_label`, `project_milestone`, `project_issue_template`, `task_attachment`, and `task_attachment_blob_cleanup` in `MACHINERY`) in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, and `MEMBER_VY_READS` `'false'` for the 5 non-`MACHINERY` tables); add `PENDING_BRIEFING_SEALED_CLOSED_POLICIES` entries for the 5 non-`MACHINERY` tables in `member-vy-background.db.test.ts` (`projects-private.db.test.ts` queries live catalog tables and updates alongside migrations in Slice 1 and Slice 2) | `docs/**`, `apps/kernel/test/invariant/{rls-matrix.db.test.ts,member-vy-background.db.test.ts}` | **Protected paths (Line PO security review):** invariant tests. Strictly non-loosening Step 0 additions (`docs/product-owner-config.md`), so **no** `shared-core` review required |
| **Slice 1: Priority, Issue Type, Labels & Milestones** ([#6339](https://github.com/DOS/Ludy/issues/6339)) | Migration adding `project_task.{priority,issue_type,milestone_id}`, `UNIQUE (org_id, project_id, id)`, `project_milestone`, `project_label`, `project_task_label` (`apply_tenant_rls`, `#285`, `briefing_sealed_closed`, `#2604` `project_visibility`, `RESTRICTIVE SELECT`) + `ludy_kernel.org_purge` restatement; remove Slice 1 tables from `PENDING_TABLES` and `PENDING_BRIEFING_SEALED_CLOSED_POLICIES`; `check-unions.db.test.ts` + `projects-private.db.test.ts` negative tests; `manifest.ts`, `offboarding.ts`, `personal-data.ts`, `db:types`; `Runtime.execute()` commands/queries; Board/List/Filter/Detail UI (`line:frontend` UX/copy parity) | `supabase/migrations/*`, `modules/projects/**`, `packages/kernel-contract/**`, `packages/kernel/src/{offboarding,personal-data}.ts`, `packages/db/src/generated/database.ts`, `packages/db/test/check-unions.db.test.ts`, `apps/kernel/test/invariant/**`, `apps/app/**` | **`shared-core` (Platform PO review):** `ludy_kernel.org_purge` migration restatement. **Protected paths (Line PO security review):** `supabase/migrations/*`, invariant tests |
| **Slice 2: Real Sub-issues, Issue Templates & Isolated Task Attachments** ([#6340](https://github.com/DOS/Ludy/issues/6340)) | Migration adding `project_task.parent_project_task_id` + 1-level cap trigger + `UNIQUE (org_id, project_id, id, task_id)`, `project_issue_template`, `task_attachment`, `task_attachment_blob_cleanup` (`MACHINERY` + `(not_before, claimed_until)` poll index) + `ludy_kernel.org_purge` restatement (collecting `projects/<org_id>/%` keys into `blob_keys`); remove remaining 3 tables from `PENDING_TABLES` and `PENDING_BRIEFING_SEALED_CLOSED_POLICIES`; add `projectTaskAttachmentKey` + `KEY_PATTERN` in `storage.ts`; add `POST /api/projects/:projectId/tasks/:projectTaskId/attachments` & `GET /api/projects/attachments/:id` in `http.ts` (`uploadSlot`, `readBoundedStream`, magic-byte sniff, `Content-Disposition: attachment`, `nosniff`, rollback, `route-coverage.test.ts` extension closed list); worker cleanup sweep; `offboarding.ts`, `personal-data.ts`, `manifest.ts`, `db:types`; `projects-private.db.test.ts` & portal non-leakage tests; Sub-issues, Template picker & Attachment UI (`line:frontend` parity) | `supabase/migrations/*`, `packages/kernel-runtime/src/storage.ts`, `apps/kernel/src/{http,project-attachments,worker,rpc}.ts`, `modules/projects/**`, `packages/kernel-contract/**`, `packages/kernel/src/{offboarding,personal-data}.ts`, `packages/db/src/generated/database.ts`, `apps/kernel/test/**`, `apps/app/**` | **`shared-core` (Platform PO review):** `ludy_kernel.org_purge` migration restatement, `packages/kernel-runtime/src/storage.ts`, `apps/kernel/src/http.ts`. **Protected paths (Line PO security review):** `supabase/migrations/*`, invariant tests |
| **Slice 3: Metered `Vy` Issue Triage & Duplicate Suggestions** ([#6341](https://github.com/DOS/Ludy/issues/6341)) | Register `'projects.issue_triage_suggest': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`); add `packages/agent/src/project-issue-triage.ts` (`withAiScope`, `metered(...)`, `tools: []`, `<<< >>>` fencing, strict allowlist validation, `draftFiguresOutside`/`draftLinksOutside`/injection guards); `projects.issue.triage_suggest` RPC action; explicit `"Gợi ý phân loại với Vy"` proposal UI with `"Áp dụng"` confirmation & 100% AI-off parity; red-team & private-project tests | `packages/agent/src/{meter,project-issue-triage}.ts`, `packages/kernel-contract/**`, `modules/projects/**`, `apps/kernel/src/rpc.ts`, `apps/app/**` | **Protected paths (Line PO security review):** `AI_FEATURES` + prompt/allowlist boundaries (`shared-core` only if core meter/runtime changes) |

---

## 6. Owner Decisions (`D-1` to `D-4`, Accepted)

Confirmed by owner JOY via popup on `2026-12-04` ([#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7397351483), [#6290 comment](https://github.com/DOS/Ludy/issues/6290#issuecomment-7397351583)); `Option A` was approved for all four decisions (`D-1` to `D-4`), unlocking Step 0 ([#6338](https://github.com/DOS/Ludy/issues/6338)), Slice 1 ([#6339](https://github.com/DOS/Ludy/issues/6339)), Slice 2 ([#6340](https://github.com/DOS/Ludy/issues/6340)), and Slice 3 ([#6341](https://github.com/DOS/Ludy/issues/6341)) under [#6290](https://github.com/DOS/Ludy/issues/6290):

| # | Decision | Approved Option (Option A) | Option B (Alternative) | Impact |
| --- | --- | --- | --- | --- |
| **D-1** | **Sub-issues Model & Hierarchy Cap:** How are sub-issues linked and how deep can they nest? | **Store sub-issues solely on `ludy_projects.project_task.parent_project_task_id` with a strict 1-level cap (`Issue -> Sub-issue`, matching Linear), `le_scope`-safe rollup counts, same-project composite FK isolation, and ZERO touch on `ludy_kernel.task.parent_task_id` (`agents.ts` `humanRoot` / `approval.ts`).** | **Allow unlimited multi-level nesting (`Epic -> Story -> Sub-task -> Sub-sub-task`) or reuse `ludy_kernel.task.parent_task_id`.** | Keeps AI delegation/approval chains untouched, prevents cross-project `#2604` leaks in SQL, and matches Linear's clean 1-level UX without tree bloat. |
| **D-2** | **Priority, Issue Type, Labels & Milestones Scope & Defaults:** Are metadata fields global or per-project, and what happens on project creation? | **Zero-setup defaults on every new project (`priority = 'none'`, `issue_type = 'task'`, 0 labels, 0 milestones, 0 templates); per-project `project_label` (cap 50/project, semantic `@ludy/ui` color tokens, max 10/task) and per-project `project_milestone` (cap 50 active/project, `le_scope`-safe progress).** | **Org-wide shared label/milestone taxonomy across projects, or mandatory Priority/Type/Milestone pickers on task creation.** | Solo founders start with zero configuration; `#2604` private project names/topics never leak via shared org labels or milestones. |
| **D-3** | **Issue Templates & Isolated Task Attachments Boundary:** Where do task files live and what reaches `#2603` Client Portals or `#5771` GitHub Sync? | **Per-project `project_issue_template` (cap 20/project, fills defaults only) + isolated `task_attachment` and `MACHINERY` `task_attachment_blob_cleanup` (`projects/<org_id>/<attachment_id>`, `<= 25 MiB`, max 20/task, `Content-Disposition: attachment`, `nosniff`, NEVER touching `ludy_kernel.file`); all Wave 11 fields, sub-issues, and attachments stay strictly internal (allowlisting a parent task on `#2603` does NOT auto-expose child sub-issues).** | **Store task files in shared `ludy_kernel.file` or automatically expose child sub-issues, labels, and attachments on `#2603` Client Portals when a parent task is shared.** | Prevents cross-org/cross-task SHA-256 oracles, guarantees cascade-safe blob cleanup, and prevents accidental leakage on Client Portals and Public Roadmaps. |
| **D-4** | **Delivery Sequence & `Vy` Issue Triage (`projects.issue_triage_suggest`):** How should Wave 11 ship and what does `Vy` do? | **4 incremental PRs (`Step 0` invariants -> `Slice 1` Priority/Type/Labels/Milestones -> `Slice 2` Sub-issues/Templates/Attachments -> `Slice 3` explicit-click metered `Vy` `projects.issue_triage_suggest` proposing priority/type/labels and up to 3 visible duplicate tasks with human `"Áp dụng"` click and 100% AI-off parity).** | **Deterministic fields only without `Vy` triage suggestions, or bundle all 6 tables, file uploads, and AI into one PR.** | Ships clean core issue tracking rapidly in Slice 1, isolates storage/HTTP security review in Slice 2, and delivers safe human-confirmed `Vy` triage in Slice 3. |

> **Follow-on (Wave 12 Software Delivery Pro, Accepted 2026-12-05):** Builds on Wave 11 (`#6290`) with project-scoped Saved Views, atomic Bulk Actions, Sprint Delivery Analytics + metered `Vy` `projects.delivery_insights`, and deeper GitHub Sync in [projects-delivery-pro.md](projects-delivery-pro.md) ([projects-delivery-pro.vi.md](projects-delivery-pro.vi.md)) and [ADR-0065](../adr/0065-projects-software-delivery-pro.md) ([#6483](https://github.com/DOS/Ludy/issues/6483)).
