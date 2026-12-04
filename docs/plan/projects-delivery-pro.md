# Projects Software Delivery Pro (Wave 12): Plan

> **Status: Accepted** (owner JOY approved decisions `D-1` to `D-4` as `Option A` on `2026-12-05 02:28+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7422033294) and [#6483 comment](https://github.com/DOS/Ludy/issues/6483#issuecomment-7422035646)). Date: 2026-12-05. Target milestone: `M3 Paid pilot`, line `line:projects`, `priority:P1`, tracking parent issue [#6483](https://github.com/DOS/Ludy/issues/6483) (`Step 0` [#6484](https://github.com/DOS/Ludy/issues/6484), `Slice 1` [#6486](https://github.com/DOS/Ludy/issues/6486), `Slice 2` [#6487](https://github.com/DOS/Ludy/issues/6487), `Slice 3` [#6488](https://github.com/DOS/Ludy/issues/6488)).
>
> Builds on [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-software-core.md](projects-software-core.md), [projects-github-integration.md](projects-github-integration.md), [projects-workload.md](projects-workload.md), [projects-client-portal.md](projects-client-portal.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0029](../adr/0029-agents-positions-and-org-chart.md), [ADR-0031](../adr/0031-module-enablement.md), [ADR-0048](../adr/0048-projects-on-kernel-tasks.md), [ADR-0049](../adr/0049-member-scoped-vy.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [ADR-0054](../adr/0054-rebrand-internal-crove-identifiers-to-ludy.md), [ADR-0056](../adr/0056-projects-v2-cycles-columns-dependencies-privacy.md), [ADR-0060](../adr/0060-projects-github-issue-pr-sync.md), [ADR-0064](../adr/0064-projects-software-issue-core-hierarchy.md), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md). Governing decision record: [ADR-0065](../adr/0065-projects-software-delivery-pro.md) (`Accepted`). Vietnamese owner summary: [projects-delivery-pro.vi.md](projects-delivery-pro.vi.md).

---

## 1. Goal, Gap Analysis vs Jira Software & Linear, Non-Goals, and OPC/SME Gate

### 1.1 Product goal & gap analysis

With Wave 11 (`#6290` / `ADR-0064`) landed on `dev`, Ludy Projects covers boards, lists, sprints/cycles, custom columns, dependencies, timeline, time tracking, GitHub PR/issue linking, resource workload, client portals, priority, issue types, labels, milestones, 1-level sub-issues, templates, attachments, and `Vy` issue triage. Comparing day-to-day execution in **Linear** and **Jira Software** reveals four remaining delivery-efficiency gaps:

| Gap vs Linear / Jira Software | What exists in Ludy today | What Wave 12 (`#6483`) adds |
| --- | --- | --- |
| **1. Project Saved Views & Rich Filtering/Sorting** | `ProjectDetailView` (`apps/app/src/routes/projects.tsx`) wires `<ViewTabs scope="kernel.task" />`, which only stores `TaskFilterBar` fields (`status`, `assignee`, `due`, `tainted`, `created`, `search`) and cannot persist `view_mode`, `priority`, `issue_type`, `labelIds`, `milestoneId`, or `cycleFilter`; sharing org-wide `kernel.task` views would risk leaking `#2604` private project filter IDs. | Dedicated `ludy_projects.project_saved_view` scoped per `(org_id, project_id)` (up to 30 views/user/project, private or project-shared), full `view_mode` + metadata filter persistence, multi-label/milestone filtering, and sorting by `priority` & `story_points`. |
| **2. Bulk Actions on Board / List** | Zero bulk mutation commands exist in `modules/projects`; mutating `column_id`, `priority`, `milestone_id`, `cycle_id`, labels, or assignee across multiple tasks requires 1-by-1 edits. | Multi-select checkboxes + Shift+click range + floating action bar calling atomic `projects.task.bulk_update` (`1..50` tasks/call) with deadlock-free locks and strict lease/RLS guards. |
| **3. Sprint Delivery Analytics & Multi-Sprint Insights** | `ProjectCyclesPanel` shows basic SVG burndown, 12-cycle velocity, and single-sprint `projects.cycle_summary`. Scope creep (`project_cycle_task_history`), predictability %, cycle lead time, priority/type/milestone breakdown, stalled PR counts, and CSV export are missing or unexposed. | Dedicated `Analytics` tab powered by `projects.project.delivery_analytics` (zero new cron jobs or migrations) + formula-safe UTF-8 BOM CSV export + explicit-click metered `Vy` `projects.delivery_insights` with optional human-confirmed Project Note save. |
| **4. Deeper GitHub Sync Ergonomics (`ADR-0060`)** | Mention/branch auto-link, PR merge->done, and opt-in `done->close` exist, but there is no 1-click git branch copy, no PR review verdict or CI status badge, `issues.reopened` leaves `done` tasks untouched, and no action creates a GitHub issue from a Ludy task. | 1-click normalized ASCII git branch helper (`feat|fix|chore/KEY-N-slug`), inbound `pull_request_review` & `check_suite` state badges, opt-in `inbound_reopen_on_issue_reopened` (default `false`), and human-confirmed `projects.github.create_issue` executed strictly in `ludy_worker`. |

### 1.2 Explicit non-goals

- **Zero DDL on `ludy_kernel.task` or `ludy_kernel.saved_view`:** Preserve `ADR-0031`, `ADR-0048`, and `/tasks` stability.
- **Zero org-wide cross-project saved views / JQL query builders:** Keeps permissions simple and prevents `#2604` private-project filter metadata leakage.
- **Zero daily cron Cumulative Flow snapshot table in Wave 12:** Derived metrics over existing `project_cycle_task_history`, `project_cycle_snapshot`, and `ludy_kernel.task` deliver high value with zero background table bloat.
- **Zero two-way GitHub label/milestone sync or diff mirroring:** Avoids cross-repo taxonomy drift, ping-pong echoes, and unnecessary GitHub token scope expansion.
- **Zero exposure on public/external surfaces:** Saved views, bulk actions, analytics CSV, `Vy` insights, and GitHub review/CI details never leak to `#2603` Client Portals or `#4397` Public Roadmaps.

### 1.3 OPC & SME scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How Wave 12 passes |
| --- | --- | --- |
| **1. Fit** | Weekly or monthly workflow for OPC/SME software teams | Small engineering teams save sprint views, bulk-triage backlog grooming, review sprint scope creep/velocity weekly, and jump between Ludy tasks and GitHub PR reviews/checks daily. Enterprise JQL consoles and Jira workflow builders stay out of scope. |
| **2. Smallest useful slice & zero-setup defaults** | Works out of the box with zero setup | 0 saved views required, bulk checkboxes stay unobtrusive until checked, analytics compute cleanly once cycles/tasks exist, `inbound_reopen_on_issue_reopened = false` by default. |
| **3. AI part named** | Named coworker action per screen, metered under `AI_FEATURES`, 100% AI-off parity | Named coworker `Vy` (`gm`, [DESIGN.md](../../DESIGN.md) Section 1.1) exposes `projects.delivery_insights` metered under `'projects'` (`tools: []`, `ADR-0018` fencing, numeric verification). Every view, bulk action, chart, CSV export, and GitHub workflow operates 100% deterministically with AI off. |
| **4. Human approval** | Humans confirm bulk writes, AI note saves, GitHub settings, and issue creation | Bulk edits require explicit Apply click; `Vy` insights stay transient unless user explicitly clicks "Save as Project Note"; issue reopen is opt-in (`false` default); GitHub issue creation shows a confirmation dialog before enqueueing outbox work. |
| **5. Proportionate security** | Strict `#2604` / `le_scope` / `#285` RLS, `TASK_CHECKED_OUT` & `lockChartChanges`, taint & worker credential isolation | All queries join `ludy_kernel.task` under caller `ludy_tenant` RLS (never `SECURITY DEFINER`); bulk locks follow deterministic ordering; webhooks validate `^https://github\.com/` and keep `tainted = true`; `ludy_app` never opens credentials. |

---

## 2. Schema, Contracts, and Security Architecture

### 2.1 New table: `ludy_projects.project_saved_view` (Slice 1)

Zero changes to `ludy_kernel.task` or `ludy_kernel.saved_view`. Schema conforms to `conformance.db.test.ts` and `supabase/tests/database/_conformance.test.sql`:

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant key (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Saved view ID |
| `project_id` | `uuid NOT NULL` | Parent project (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`) |
| `user_id` | `uuid NOT NULL` | Creator (`FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE`) |
| `name` | `text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 60 AND name = pg_catalog.btrim(name))` (`pii`) | Display name |
| `view_mode` | `text NOT NULL DEFAULT 'board' CHECK (view_mode IN ('board', 'list', 'timeline', 'analytics'))` | Restored tab/layout (`ProjectSavedViewMode`) |
| `filters` | `jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(filters) = 'object' AND pg_catalog.octet_length(filters::text) <= 4096)` | Bounded filter object (`search`, `status`, `assignee`, `due`, `tainted`, `created`, `priority`, `issueType`, `labelIds`, `milestoneId`, `cycleFilter`, `positionId`, `includeCancelled`) |
| `sort` | `jsonb CHECK (sort IS NULL OR (pg_catalog.jsonb_typeof(sort) = 'object' AND pg_catalog.octet_length(sort::text) <= 512))` | `{ field: 'created'|'due'|'updated'|'title'|'priority'|'story_points', dir: 'asc'|'desc' } | null` |
| `shared` | `boolean NOT NULL DEFAULT false` | Visible to project readers (still bounded by `#2604` `project_visibility`) |
| `created_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Audit timestamp |
| `updated_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Update timestamp |

- **Indexes & Hardening:**
  - `CREATE UNIQUE INDEX IF NOT EXISTS project_saved_view_name_uq ON ludy_projects.project_saved_view (org_id, project_id, user_id, pg_catalog.lower(name));`
  - `CREATE INDEX IF NOT EXISTS project_saved_view_member_idx ON ludy_projects.project_saved_view (org_id, user_id);` (supports FK `fk-index`)
  - `CREATE INDEX IF NOT EXISTS project_saved_view_project_idx ON ludy_projects.project_saved_view (org_id, project_id, shared, updated_at, id);`
  - `SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_saved_view');` (`#285` `agent_write_guard`)
  - `REVOKE UPDATE ON ludy_projects.project_saved_view FROM ludy_tenant;` + `GRANT UPDATE (name, view_mode, filters, sort, shared, updated_at) ON ludy_projects.project_saved_view TO ludy_tenant;`
  - Policies:
    - `RESTRICTIVE project_visibility` (`#2604`, matches all `ludy_projects.*` tables with `project_id`)
    - `RESTRICTIVE briefing_sealed_closed` (`ctx_briefing_open() IS FALSE`)
    - `RESTRICTIVE project_saved_view_user_only`: `SELECT` restricted to `(ctx_actor_type() IN ('user', 'system'))`
    - `RESTRICTIVE` owner/shared visibility: creator reads own + any project reader reads `shared = true`; creator inserts own; creator or org `owner`/`admin` updates/deletes shared views (private views modifiable/deletable by creator only); system context passes for `org_purge` / offboarding.
- **Lifecycle & Cap:**
  - Maximum **30 views per `(org_id, project_id, user_id)`** enforced under `FOR UPDATE` lock on `ludy_projects.project`.
  - Filter reference check: `projects.saved_view.save` verifies all `labelIds`, `milestoneId`, and `cycleId` values exist inside `(org_id, project_id)` (`422` on cross-project reference).
  - Registered in `ludy_kernel.org_purge` (`shared-core`), `apps/kernel/test/org-purge-coverage.ts`, `packages/kernel/src/offboarding.ts`, and `packages/kernel/src/personal-data.ts` (PDPL export & member delete).

### 2.2 Additive GitHub columns on existing `ADR-0060` tables (Slice 3)

Zero new tables; two existing tables gain strictly scoped columns:

1. **`ludy_projects.github_project_binding`:**
   - `inbound_reopen_on_issue_reopened boolean NOT NULL DEFAULT false`
2. **`ludy_projects.github_task_link`:**
   - `review_state text CHECK (review_state IS NULL OR review_state IN ('pending', 'approved', 'changes_requested', 'commented'))` (`GithubReviewState`)
   - `ci_state text CHECK (ci_state IS NULL OR ci_state IN ('pending', 'success', 'failure', 'neutral'))` (`GithubCiState`)
   - `ci_details_url text CHECK (ci_details_url IS NULL OR (pg_catalog.length(ci_details_url) <= 2048 AND ci_details_url ~ '^https://github\.com/'))`
   - `last_check_at timestamptz NULL`

### 2.3 Commands, Queries, and Critical Invariants

- **Slice 1 (`modules/projects`, `packages/kernel-contract`, `apps/kernel`):**
  - `projects.saved_view.{list, save, rename, set_shared, delete}`
  - Extend `projects.project.board` input/sort: multi-label `labelIds?: string[]` (`max(20)`), `milestoneId`, `cycleFilter`, `priority`, `issueType`, sort fields `priority` (`urgent > high > medium > low > none` or asc/desc) & `story_points` (nulls last).
  - `projects.task.bulk_update`:
    - Input: `{ projectId, taskIds (1..50 unique UUIDs), columnId?, priority?, issueType?, milestoneId?, cycleId?, assigneePositionId?, addLabelIds?, removeLabelIds? }`. At least 1 patch field required (`422` otherwise).
    - Deterministic lock order inside single `Runtime.execute()` transaction:
      1. Confirm caller `WRITERS` role and project readability/writeability (`#2604`, not archived -> `409`/`404`).
      2. If `assigneePositionId !== undefined`, call `lockChartChanges(ctx)` BEFORE row locks (matching `kernel.task.update` convention) and validate position active + caller legal-entity coverage (`userHolderCovers`).
      3. Validate target `columnId`, `milestoneId`, `cycleId` (not `completed`), and `addLabelIds`/`removeLabelIds` belong to `(org_id, project_id)`.
      4. Lock all requested `ludy_kernel.task` + `ludy_projects.project_task` rows `FOR UPDATE` in `task_id ASC` order; verify exact count matches `taskIds.length` (else rollback with `TASK_NOT_FOUND` `404` so cross-project and hidden `le_scope` tasks never partially update or reveal counts).
      5. Check `assertTaskNotCheckedOut` on EVERY locked task (`409 TASK_CHECKED_OUT` atomically rolls back all).
      6. Apply updates (`column_id` + optional `kernel.task.set_status`, `assignee_position_id` + `le_scope` parity, `priority`, `issue_type`, `milestone_id`, `cycle_id`, label add/remove respecting `<= 10` labels/task).
      7. Record one summary `audit_event` with count & changed fields.

- **Slice 2 (`modules/projects`, `packages/agent`, `packages/kernel-contract`, `apps/app`):**
  - `projects.project.delivery_analytics`:
    - Input `{ projectId, cycleId?, windowCycles? (default 12, max 24) }`.
    - Executes strictly under caller `ludy_tenant` RLS joining `ludy_kernel.task`; counts excluded tasks in `hiddenByEntityCount`.
    - Returns:
      - `selectedCycle` + `scopeCreep` (`committedTasks`, `committedPoints`, `addedMidSprintTasks`, `addedMidSprintPoints`, `removedTasks`, `removedPoints`, `carriedOverTasks`, `carriedOverPoints`)
      - `predictability`: per completed cycle (`cycleId`, `number`, `name`, `committedPoints`, `completedPoints`, `ratioPct`) + `averagePredictabilityPct`
      - `leadTime`: `{ completedCount, medianHours, p75Hours }` computed from `(done_at - created_at)` on completed project tasks
      - `distribution`: `{ byPriority, byIssueType, byMilestone, overdueCount, blockedCount, stalledPrCount }`
      - `hiddenByEntityCount`
  - `projects.project.delivery_insights_source` (`access: READERS`, `le_scope` filtered, zero `ludy_notes` reads).
  - `projects.delivery.insights` -> `InboxReader.projectDeliveryInsights(...)` (`AI_FEATURES['projects.delivery_insights'] = 'projects'`, `metered(...)`, `tools: []`, `<<< >>>` untrusted fencing for task/PR titles, checked by `draftFiguresOutside`, `draftLinksOutside`, `hasInvisibleFormat`, `hasPromptMarkupLeak`, `hasAutonomousActionDirective`). Returns structured transient sections (`risks`, `bottlenecks`, `retroSummary`, suggested markdown note body) flagged with AI badge; optional human click confirms `notes.note.create` linked to `projectId`.
  - Pure CSV serializer helper (`serializeDeliveryAnalyticsCsv`) escaping leading `=`, `+`, `-`, `@`, `\t`, `\r` characters with a leading `'` before RFC-4180 quoting and emitting UTF-8 BOM (`\uFEFF`).

- **Slice 3 (`packages/github`, `modules/projects`, `apps/kernel`, `apps/app`):**
  - `packages/github/src/webhook.ts`: parse `pull_request_review` (`submitted`, `dismissed`) and `check_suite` (`completed`, `requested`, `rerequested`), sanitizing untrusted strings and validating `detailsUrl` starts with `https://github.com/` (rejected/nulled otherwise).
  - `apps/kernel/src/projects-github-worker.ts`:
    - Apply `review_state` (latest non-commented or explicit decision from `submitted`/`dismissed`) and `ci_state` (`pending|success|failure|neutral`, mapping `action_required`/`timed_out` -> `'failure'`, `skipped` -> `'neutral'`, `null` conclusion while `in_progress`/`queued` -> `'pending'`) + `ci_details_url` + `last_check_at` inside `github_sync_delivery` idempotent sweep.
    - When `inbound_reopen_on_issue_reopened = true` and linked issue event is `reopened`, check `last_outbound_state` / `last_remote_event_at` loop-breakers and move `done` task to project's lowest-sort `todo` column via `kernel.task.sync_external_status` (deferring on active `checkout_run_id`).
  - `projects.github.create_issue` (`access: WRITERS`, `R2` external effect):
    - Input `{ projectId, taskId, title? (default task title, max 256), body? (max 4000) }`.
    - Verifies active `github_project_binding` + valid bound `github_project_repo` (`repoFullName`), enforces `#2604` + `le_scope` + `TASK_CHECKED_OUT`, enqueues `ludy_jobs` outbox job `projects_github_create_issue` so `ludy_worker` (never `ludy_app`) opens the `ludy_kernel.credential` token, calls `POST https://api.github.com/repos/{owner}/{repo}/issues` via `GuardedRequest`, inserts `github_task_link` (`tainted = true`, `link_source = 'manual'`, `last_outbound_state = 'open'`).

---

## 3. UI & Accessibility Requirements

1. **Zero clutter by default:** Saved view chips sit compactly in the project filter toolbar; bulk checkboxes appear on hover/focus or multi-select toggle; floating bulk bar appears ONLY when `>= 1` task is selected and clears cleanly on `Escape`.
2. **Analytics tab & `Vy` Insights panel:** Accessible chart alternatives (every SVG chart paired with a screen-reader/visible semantic `<table>`), clear `hiddenByEntityCount` banner when caller's entity view excludes tasks, explicit `"Phân tích tiến độ với Vy"` button, and explicit `"Lưu thành ghi chú dự án"` confirmation step.
3. **GitHub cards & controls:** 1-click normalized branch copy (`feat/WEB-42-...` / `fix/WEB-42-...` mapped by `issue_type`), concise PR review (`Approved` / `Changes requested` / `Pending`) & CI (`Passing` / `Failing` / `Pending`) semantic badges (`@ludy/ui` tokens via `tools/ui-colors.mjs`), confirmation dialog before creating a GitHub issue, and `inbound_reopen_on_issue_reopened` toggle in Project GitHub settings.
4. **Mobile & `i18n` parity:** Every interactive button, checkbox hit area, and toolbar action meets `>= 44 px` touch target on mobile; full `vi` (diacritics, natural terminology) and `en` message catalogs (`apps/app/src/i18n/messages/{vi,en}.ts`).

---

## 4. Delivery Slices (`Step 0` -> `Slice 1` -> `Slice 2` -> `Slice 3`)

| Step | Scope | Key Files | Protected Paths & `shared-core` Touchpoints |
| --- | --- | --- | --- |
| **Phase 0: Plan & ADR** ([#6483](https://github.com/DOS/Ludy/issues/6483)) | `docs/plan/projects-delivery-pro.md`, `docs/plan/projects-delivery-pro.vi.md`, `docs/adr/0065-projects-software-delivery-pro.md`, cross-links in `projects.md`, `projects-v2.md`, `projects-software-core.md`, `projects-github-integration.md` | `docs/plan/**`, `docs/adr/**` | None (docs-only PR targeting `dev`; `pnpm docs:check`) |
| **Step 0: Invariants** ([#6484](https://github.com/DOS/Ludy/issues/6484)) | Pre-register `ludy_projects.project_saved_view` in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, `USER_OR_SYSTEM_ONLY_READ_TABLES` + `USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS`, `MEMBER_VY_READS: () => 'false'`) and `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`); confirm `projects-private.db.test.ts` dynamic coverage | `apps/kernel/test/invariant/{rls-matrix.db.test.ts,member-vy-background.db.test.ts}` | **Protected paths (Line PO security review):** invariant tests (non-loosening Step 0 additions only, no `shared-core`) |
| **Slice 1: Project Saved Views & Atomic Bulk Actions** ([#6486](https://github.com/DOS/Ludy/issues/6486)) | Migration for `ludy_projects.project_saved_view` + `ludy_kernel.org_purge` restatement; remove `PENDING_*` entries; update `offboarding.ts`, `personal-data.ts`, `org-purge-coverage.ts`, `check-unions.db.test.ts`, `db:types`; `projects.saved_view.*`, `projects.project.board` multi-filter/sort, and atomic `projects.task.bulk_update`; Project Saved Views & Bulk Action UI + DB/unit/E2E tests | `supabase/migrations/*`, `modules/projects/**`, `packages/kernel-contract/**`, `packages/kernel/src/{offboarding,personal-data}.ts`, `packages/db/src/generated/database.ts`, `packages/db/test/check-unions.db.test.ts`, `apps/kernel/test/**`, `apps/app/**` | **`shared-core` (Platform PO review):** `ludy_kernel.org_purge` migration restatement + shared contract/offboarding changes if touched. **Protected paths (Line PO security review):** `supabase/migrations/*`, invariant tests |
| **Slice 2: Sprint Delivery Analytics & Metered `Vy` Insights** ([#6487](https://github.com/DOS/Ludy/issues/6487)) | `projects.project.delivery_analytics` (scope creep, predictability, lead time, distributions, `hiddenByEntityCount`); formula-safe CSV serializer; `AI_FEATURES['projects.delivery_insights'] = 'projects'`, `packages/agent/src/project-delivery-insights.ts` (`ADR-0018`, `draftFiguresOutside`), `projects.delivery.insights` RPC; Analytics tab UI + accessible tables + AI-off parity + DB/agent/unit/E2E tests | `packages/agent/src/{meter,inbox,project-delivery-insights}.ts`, `packages/kernel-contract/**`, `modules/projects/**`, `apps/kernel/src/{rpc,conversations-ai,kernel}.ts`, `apps/app/**` | **Protected paths (Line PO security review):** `AI_FEATURES` + `kernel.ts` / `conversations-ai.ts` (`shared-core` if `packages/kernel-contract` / `packages/agent` meter changes) |
| **Slice 3: Deeper GitHub Sync on `ADR-0060`** ([#6488](https://github.com/DOS/Ludy/issues/6488)) | Migration adding `inbound_reopen_on_issue_reopened` & `review_state`/`ci_state`/`ci_details_url`/`last_check_at`; `check-unions.db.test.ts`; webhook parsers for `pull_request_review` & `check_suite`; worker reopen + check sync + `projects_github_create_issue` outbox handler (`ludy_worker` only credential access); `projects.github.create_issue`; branch copy + badge + modal UI + DB/unit/worker/E2E tests | `supabase/migrations/*`, `packages/github/**`, `packages/kernel-contract/**`, `packages/db/**`, `modules/projects/**`, `apps/kernel/src/{projects-github-*,worker,jobs-schema,rpc}.ts`, `apps/app/**` | **Protected paths (Line PO security review):** `supabase/migrations/*`, `apps/kernel/src/worker.ts` / GitHub worker & webhook (`shared-core` if `jobs-schema` / `kernel-contract`) |

---

## 5. Owner Decisions (`D-1` to `D-4`, Accepted)

Confirmed by owner JOY via popup on `2026-12-05 02:28+07:00` ([#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7422033294), [#6483 comment](https://github.com/DOS/Ludy/issues/6483#issuecomment-7422035646)); `Option A` was approved for all four decisions (`D-1` to `D-4`), unlocking Step 0 ([#6484](https://github.com/DOS/Ludy/issues/6484)), Slice 1 ([#6486](https://github.com/DOS/Ludy/issues/6486)), Slice 2 ([#6487](https://github.com/DOS/Ludy/issues/6487)), and Slice 3 ([#6488](https://github.com/DOS/Ludy/issues/6488)):

| # | Decision | Approved Option (`Option A`) | Alternatives Declined | Impact |
| --- | --- | --- | --- | --- |
| **D-1** | **Saved Views & Bulk Actions:** How should project filters persist and bulk updates behave? | **Project-scoped `ludy_projects.project_saved_view` per `(org_id, project_id)` (saving `view_mode` + priority/type/labels/milestone/cycle/sort/bar filters, max 30/user/project) + atomic `projects.task.bulk_update` (`1..50` tasks/call).** | Browser-only localStorage filters, or org-wide multi-project saved views (`JQL` style). | Preserves `#2604` private-project boundaries cleanly, persists views across devices/teammates, and prevents partial/deadlocked bulk mutations. |
| **D-2** | **Sprint Delivery Analytics Scope:** Daily snapshot cron vs derived analytics? | **Dedicated `Analytics` tab derived strictly under caller RLS (`scopeCreep`, multi-sprint predictability %, lead time, priority/type/milestone breakdowns, stalled PRs, CSV export) with zero new cron snapshot jobs.** | Add a daily background Cumulative Flow Diagram snapshot table and cron job. | Delivers rich weekly sprint metrics immediately without migration/worker overhead, while honoring `le_scope` and `#2604` strictly. |
| **D-3** | **Deeper GitHub Sync (`ADR-0060`):** Which dev workflow gaps close in Wave 12? | **Pragmatic package: 1-click normalized branch copy, inbound `pull_request_review` & `check_suite` badges, opt-in `inbound_reopen_on_issue_reopened` (`false` default), and human-confirmed `projects.github.create_issue` in `ludy_worker`.** | Also build two-way GitHub Labels & Milestones sync. | Covers daily engineering needs cleanly without two-way taxonomy ping-pong or leaking private project label names to GitHub. |
| **D-4** | **`Vy` Delivery Insights & Sequence:** What role does `Vy` play and in what order? | **Explicit-click metered `Vy` `projects.delivery_insights` (risks, bottlenecks, sprint retro draft, optional human-confirmed save as Project Note, 100% AI-off parity) built sequentially: `Step 0 -> Slice 1 -> Slice 2 -> Slice 3`.** | Put GitHub Slice 3 ahead of Saved Views/Bulk, or skip new `Vy` insights entirely. | Unlocks broad team productivity (Saved Views + Bulk) first, adds Analytics + `Vy` next, and closes deeper GitHub workflows cleanly in Slice 3. |
