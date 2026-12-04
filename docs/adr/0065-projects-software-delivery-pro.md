# 0065. Projects software delivery pro: project-scoped saved views, atomic bulk actions, sprint analytics, Vy delivery insights, and deeper GitHub sync

- Status: **Accepted** (owner JOY approved decisions `D-1` to `D-4` as `Option A` on `2026-12-05 02:28+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7422033294) and [#6483 comment](https://github.com/DOS/Ludy/issues/6483#issuecomment-7422035646) for [projects-delivery-pro.md](../plan/projects-delivery-pro.md) and [#6483](https://github.com/DOS/Ludy/issues/6483)).
- Date: 2026-12-05
- Deciders: owner (JOY) approving Option A on project-scoped saved views & bounded atomic bulk updates (`D-1`), derived sprint analytics without cron snapshots (`D-2`), pragmatic deeper GitHub sync (`D-3`), and metered `Vy` delivery insights + phased execution order (`D-4`).
- Builds on: [ADR-0018](0018-untrusted-content.md) (untrusted content & taint fencing), [ADR-0029](0029-agents-positions-and-org-chart.md) (org-chart agents, task leases, `#285` agent write guard), [ADR-0031](0031-module-enablement.md) (module enablement & `dependsOn: ['kernel']`), [ADR-0048](0048-projects-on-kernel-tasks.md) (Projects on kernel tasks), [ADR-0049](0049-member-scoped-vy.md) (member-scoped Vy & `briefing_sealed_closed`), [ADR-0053](0053-per-org-app-enablement.md) (`org_app_on`), [ADR-0054](0054-rebrand-internal-crove-identifiers-to-ludy.md) (`ludy_kernel` & `ludy_projects`), [ADR-0056](0056-projects-v2-cycles-columns-dependencies-privacy.md) (cycles, columns, dependencies, `#2604` private projects & `le_scope`), [ADR-0060](0060-projects-github-issue-pr-sync.md) (GitHub Issue/PR sync), [ADR-0064](0064-projects-software-issue-core-hierarchy.md) (Wave 11 issue core & hierarchy), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md).
- Plan: [projects-delivery-pro.md](../plan/projects-delivery-pro.md) (Vietnamese owner summary: [projects-delivery-pro.vi.md](../plan/projects-delivery-pro.vi.md)); cross-referenced in [projects.md](../plan/projects.md), [projects-v2.md](../plan/projects-v2.md), [projects-software-core.md](../plan/projects-software-core.md), and [projects-github-integration.md](../plan/projects-github-integration.md).
- Issues: [#6483](https://github.com/DOS/Ludy/issues/6483) (Phase 0 Plan & ADR-0065; `Step 0` Invariants [#6484](https://github.com/DOS/Ludy/issues/6484), `Slice 1` Project Saved Views & Bulk Actions [#6486](https://github.com/DOS/Ludy/issues/6486), `Slice 2` Sprint Delivery Analytics & Metered Vy Insights [#6487](https://github.com/DOS/Ludy/issues/6487), and `Slice 3` Deeper GitHub Sync [#6488](https://github.com/DOS/Ludy/issues/6488)).

## Context and problem statement

With Wave 11 (`#6290` / `ADR-0064`) landed on `dev`, Ludy Projects (`modules/projects`, schema `ludy_projects`) covers priority, issue types, per-project labels, milestones, 1-level sub-issues, issue templates, isolated task attachments, and `Vy` issue triage. Comparing day-to-day software delivery workflows against Jira Software and Linear highlights four remaining workflow gaps for small engineering and product SMEs:

1. **Project Saved Views & Bulk Operations (`D-1`):** `ProjectDetailView` (`apps/app/src/routes/projects.tsx`) reuses org-wide `ludy_kernel.saved_view` (`scope = 'kernel.task'`), which cannot restore project-specific `view_mode`, `priority`, `issue_type`, `labelIds`, `milestoneId`, or `cycleFilter`, and would risk leaking `#2604` private project filter metadata if shared org-wide. Meanwhile, updating priority, cycle, labels, milestone, column, or assignee across 10 to 50 backlog issues requires repetitive single-task edits.
2. **Delivery & Sprint Analytics (`D-2`):** `projects.cycle.metrics` and `ProjectCyclesPanel` already provide basic SVG burndown and velocity, but lack mid-sprint scope-creep visibility, multi-cycle predictability (`completedPoints / committedPoints`), lead time, work distributions, stalled PR risk counts, CSV export, and a dedicated Analytics view.
3. **Pragmatic GitHub Developer Ergonomics (`D-3`):** `ADR-0060` ships inbound mention/branch auto-linking, merge-to-done sync, and opt-in outbound issue close, yet lacks a 1-click normalized git branch copy helper, PR review/CI status indicators on linked tasks, opt-in reopen when a linked GitHub issue reopens, and human-confirmed creation of a GitHub issue from an existing Ludy task.
4. **Proactive Multi-Sprint `Vy` Delivery Insights (`D-4`):** Existing `projects.weekly_status` and `projects.cycle_summary` summarize a single week or single sprint. Teams still lack an explicit-click `Vy` retrospective and multi-sprint delivery-risk helper (`projects.delivery_insights`) that respects `ADR-0018` fencing, numeric verification, and human approval before persisting anything.

Designing all four creates concrete tenancy, locking, egress, and invariant risks that must be locked down up front:

- Storing project-specific label/milestone/cycle IDs or names in org-wide `ludy_kernel.saved_view` (`shared = true`) violates `#2604` private-project isolation.
- Naive bulk task mutations can deadlock under concurrent requests, skip `TASK_CHECKED_OUT` lease checks (because `kernel.task.set_status` does not enforce `TASK_CHECKED_OUT` for human actors), bypass `lockChartChanges(ctx)` on assignee updates, or partially commit across `le_scope` / project boundaries.
- Aggregating sprint analytics or AI insights via `SECURITY DEFINER` would leak hidden legal-entity (`le_scope`) counts and private project rows.
- Executing `projects.github.create_issue` from `ludy_app`, syncing arbitrary unvalidated webhook `ci_details_url` schemes, or turning on `issues.reopened` transitions without opt-in/loop-breaking risks credential exposure, stored XSS, and echo ping-pong.

## Decision drivers

- **Zero DDL on `ludy_kernel.task` and `ludy_kernel.saved_view`:** Keep `modules/projects` boundaries clean (`ADR-0031`, `ADR-0048`) and leave global `saved_view` untouched.
- **Strict `#2604`, `le_scope`, and `#285` parity:** Isolate project saved views by `(org_id, project_id)` with `RESTRICTIVE project_visibility`, run analytics strictly under caller `ludy_tenant` RLS, and enforce atomic `FOR UPDATE` locking + `TASK_CHECKED_OUT` guards on bulk updates.
- **Zero-setup OPC/SME defaults:** Every feature works out of the box with zero mandatory configuration, zero background cron snapshot jobs in Slice 2, `inbound_reopen_on_issue_reopened = false` by default, and 100% deterministic parity when AI is disabled.
- **Two-step invariant compliance:** Pre-register `ludy_projects.project_saved_view` and union/boundary registries in Step 0 (`#6484`) before any migration merges.

## Decision

### D1. Project-scoped Saved Views (`ludy_projects.project_saved_view`) and Atomic Bulk Actions (`D-1`)

- **New table `ludy_projects.project_saved_view` (Slice 1, zero DDL on `ludy_kernel.task` or `ludy_kernel.saved_view`):**
  - Columns: `org_id uuid`, `id uuid DEFAULT ludy_kernel.uuid_v7()`, `project_id uuid NOT NULL` (`FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE`), `user_id uuid NOT NULL` (`FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE`), `name text CHECK (pg_catalog.length(name) BETWEEN 1 AND 60 AND name = pg_catalog.btrim(name))`, `view_mode text NOT NULL DEFAULT 'board' CHECK (view_mode IN ('board', 'list', 'timeline', 'analytics'))`, `filters jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(filters) = 'object' AND pg_catalog.octet_length(filters::text) <= 4096)`, `sort jsonb CHECK (sort IS NULL OR (pg_catalog.jsonb_typeof(sort) = 'object' AND pg_catalog.octet_length(sort::text) <= 512))`, `shared boolean NOT NULL DEFAULT false`, `created_at timestamptz`, `updated_at timestamptz`.
  - Supporting indexes: unique `(org_id, project_id, user_id, pg_catalog.lower(name))` plus `(org_id, user_id)` and `(org_id, project_id, shared, updated_at, id)` covering composite FKs (`conformance.db.test.ts` `fk-index`).
  - Hardening: `apply_tenant_rls` (`#285` `agent_write_guard`), `REVOKE UPDATE` + column-level `GRANT UPDATE (name, view_mode, filters, sort, shared, updated_at) TO ludy_tenant`, `RESTRICTIVE project_visibility` (`#2604`), `RESTRICTIVE briefing_sealed_closed`, `RESTRICTIVE USER_OR_SYSTEM_ONLY` SELECT, and `RESTRICTIVE` owner/shared SELECT/INSERT/UPDATE/DELETE policies matching `saved_view` (`owner`/`admin` or view owner may edit/delete shared views).
  - Server-side `Runtime.execute()` validation: cap **30 views per `(org_id, project_id, user_id)`** under `FOR UPDATE` lock on `ludy_projects.project`; verify any `labelIds`, `milestoneId`, or `cycleId` stored inside `filters` actually belong to the same `(org_id, project_id)` (`422` otherwise); include in `ludy_kernel.org_purge` (`shared-core`), `offboarding.ts`, and `personal-data.ts` (PDPL export & member erasure).
  - `projects.project.board` extends filtering (`labelIds`, `milestoneId`, `cycleFilter`, `priority`, `issueType`) and sorting (`priority`, `story_points` alongside `created`, `due`, `updated`, `title`).

- **Atomic `projects.task.bulk_update` (Slice 1, 1 to 50 tasks per call):**
  - Executes inside a single `Runtime.execute()` transaction (`access: WRITERS`), strictly rejecting empty or `> 50` unique `taskIds`, self-duplication, archived projects, `#2604` non-members, cross-project tasks, and `le_scope`-invisible tasks (`TASK_NOT_FOUND` / `404` or `422` atomically before any update commits).
  - Canonical deadlock-free lock order: lock `ludy_projects.project` `FOR SHARE` (or `FOR UPDATE` if needed) -> acquire `lockChartChanges(ctx)` first whenever `assigneePositionId` is modified -> lock candidate `ludy_kernel.task` rows `FOR UPDATE` ordered deterministically by `task_id ASC` -> explicitly enforce `assertTaskNotCheckedOut` on every target row (including status/column moves, since `kernel.task.set_status` does not block human actors on checked-out tasks) -> apply validated changes (`columnId`, `priority`, `issueType`, `milestoneId`, `cycleId`, `assigneePositionId`, `addLabelIds`/`removeLabelIds` enforcing `<= 10` labels/task).
  - Emits one concise `audit_event` summarizing the bulk action and matched count.

### D2. Sprint Delivery Analytics Tab, Formula-Safe CSV, and Metered `Vy` Delivery Insights (`D-2`, `D-4`)

- **Derived Sprint Delivery Analytics (`projects.project.delivery_analytics`, Slice 2, zero new migrations or cron jobs):**
  - Queries strictly inside caller `ludy_tenant` RLS across `project_cycle`, `project_cycle_task_history`, `project_cycle_snapshot`, `project_task`, `ludy_kernel.task`, and `github_task_link` (never `SECURITY DEFINER`), returning `hiddenByEntityCount` alongside:
    - `scopeCreep`: `committedTasks`/`committedPoints`, `addedMidSprintTasks`/`addedMidSprintPoints`, `removedTasks`/`removedPoints`, `carriedOverTasks`/`carriedOverPoints`.
    - `predictability`: per-cycle completion ratio (`completedPoints / committedPoints` %) over up to 12 completed cycles and rolling average.
    - `leadTime`: median and p75 completion duration (`created_at` to `done_at`) for done tasks in window.
    - `distribution`: open/done breakdowns by `priority`, `issueType`, `milestone`, plus `overdueCount`, `blockedCount` (from `task_dependency`), and `stalledPrCount` (from open `github_task_link` PRs).
  - CSV export neutralizes leading spreadsheet formula tokens (`=`, `+`, `-`, `@`, `\t`, `\r`) and outputs UTF-8 BOM.
  - Charts render paired accessible semantic `<table>` data and `>= 44px` touch controls.

- **Metered `Vy` Delivery Insights (`projects.delivery_insights`, Slice 2, `AI_FEATURES['projects.delivery_insights'] = 'projects'`):**
  - Explicit human click triggers `projects.delivery.insights` -> `projects.project.delivery_insights_source` (`access: READERS`, `le_scope` filtered, zero `ludy_notes` reads) -> `packages/agent` `metered(...)` with `tools: []`, `ADR-0018` `<<< >>>` untrusted fencing for task/PR titles, `draftFiguresOutside` numeric validation, `draftLinksOutside`, and injection checks.
  - Transient UI panel with AI badge + optional human click **"Save as Project Note"** (opens explicit confirmation creating a linked project note tagged AI-assisted); 100% of analytics charts, tables, and CSV export work when AI is off or budget is exhausted.

### D3. Deeper Pragmatic GitHub Sync on `ADR-0060` (`D-3`)

- **Additive schema only on existing `ADR-0060` tables (Slice 3, zero new tables):**
  - `ludy_projects.github_project_binding`: `inbound_reopen_on_issue_reopened boolean NOT NULL DEFAULT false`.
  - `ludy_projects.github_task_link`: `review_state text CHECK (review_state IS NULL OR review_state IN ('pending', 'approved', 'changes_requested', 'commented'))`, `ci_state text CHECK (ci_state IS NULL OR ci_state IN ('pending', 'success', 'failure', 'neutral'))`, `ci_details_url text CHECK (ci_details_url IS NULL OR (pg_catalog.length(ci_details_url) <= 2048 AND ci_details_url ~ '^https://github\.com/'))`, `last_check_at timestamptz NULL`.
- **Webhooks & loop-safe reopen:**
  - Extend `POST /api/projects/github/webhook` & `/:hookKey` handling in worker (`github_sync_delivery` idempotency preserved) for `pull_request_review` (`submitted`, `dismissed`) and `check_suite` (`completed`, `requested`, `rerequested`), sanitizing inputs, clamping `ci_details_url` to `https://github.com/`, and preserving `tainted = true`.
  - When `inbound_reopen_on_issue_reopened = true`, `issues.reopened` moves a linked `done` task back to the project's default open column via `kernel.task.sync_external_status`, deferring cleanly if `checkout_run_id` is held and respecting the 3-layer loop-breaker (`last_outbound_state`, `last_remote_event_at`).
- **Human-confirmed outbound `projects.github.create_issue` & 1-click branch copy:**
  - Client-side deterministic normalized ASCII branch generator (`feat|fix|chore/<KEY>-<N>-<slug>`) copied via 1-click button on linked projects.
  - Explicit human confirmation modal invokes `projects.github.create_issue`, enqueueing a `ludy_worker` outbox job (never reading `ludy_kernel.credential` in `ludy_app`), calling `POST https://api.github.com/repos/{owner}/{repo}/issues` via `GuardedRequest`, storing the resulting link row (`tainted = true`, `last_outbound_state = 'open'`).
  - Two-way GitHub label/milestone sync remains explicitly out of scope.

### D4. Step 0 Invariants and Phased Delivery Order (`D-4`)

1. **Step 0 ([#6484](https://github.com/DOS/Ludy/issues/6484)):** Pre-register `ludy_projects.project_saved_view` in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, `USER_OR_SYSTEM_ONLY_READ_TABLES` / `USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS`, `MEMBER_VY_READS`) and `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`).
2. **Slice 1 ([#6486](https://github.com/DOS/Ludy/issues/6486)):** Migration + `ludy_kernel.org_purge` (`shared-core`) + Saved Views + Atomic Bulk Actions + Board/List multi-filter & sort + UI.
3. **Slice 2 ([#6487](https://github.com/DOS/Ludy/issues/6487)):** Sprint Delivery Analytics tab + CSV export + Metered `Vy` `projects.delivery_insights` + UI.
4. **Slice 3 ([#6488](https://github.com/DOS/Ludy/issues/6488)):** Additive `ADR-0060` columns + `pull_request_review` / `check_suite` + opt-in issue reopen + 1-click branch copy + human-confirmed `projects.github.create_issue`.

## Consequences

- **Positive:** Closes the highest-frequency daily productivity gaps vs Linear and Jira Software (reusable project views, multi-select bulk triage, sprint scope-creep/lead-time visibility, PR review/CI status, 1-click branch names, issue creation) while preserving strict `#2604`, `le_scope`, `#285`, `ADR-0018`, and `ADR-0060` guarantees.
- **Trade-offs & Mitigations:** Slice 1 touches `ludy_kernel.org_purge` (`shared-core`, requires Platform PO review); project saved views intentionally do not span multiple projects in this wave (preserving `#2604` isolation without cross-project filter ACL complexity); Cumulative Flow daily snapshots remain deferred unless requested later.
