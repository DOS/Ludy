# 0061. Resource planning, weekly team workload, and per-member capacity for Projects

- Status: **Accepted** (owner JOY approved decisions `D-1` to `D-3` as recommended on `2026-11-29 21:13+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7257182441) and [#2602 comment](https://github.com/DOS/Ludy/issues/2602#issuecomment-7257187435) for [projects-workload.md](../plan/projects-workload.md) and [#2602](https://github.com/DOS/Ludy/issues/2602)).
- Date: 2026-11-29
- Deciders: owner (JOY) for screen/scope (`D-1`), capacity units & edit RBAC (`D-2`), and two-slice delivery with metered Vy AI assist (`D-3`); architectural design authored for [#2602](https://github.com/DOS/Ludy/issues/2602).
- Builds on: [ADR-0018](0018-untrusted-content.md) (untrusted content & taint boundary), [ADR-0029](0029-agents-positions-and-org-chart.md) (seats, task leases, `#285` agent write guard), [ADR-0031](0031-module-enablement.md) (module enablement & dependency isolation), [ADR-0048](0048-projects-on-kernel-tasks.md) (Projects on kernel tasks), [ADR-0049](0049-member-scoped-vy.md) (member-scoped Vy & `briefing_sealed_closed`), [ADR-0053](0053-per-org-app-enablement.md) (`org_app_on` gating), [ADR-0054](0054-rebrand-internal-crove-identifiers-to-ludy.md) (`ludy_kernel` & `ludy_projects`), [ADR-0056](0056-projects-v2-cycles-columns-dependencies-privacy.md) (private projects `#2604`, dependencies `#2601`, cycles/points `#4361`, time tracking `#2600`), [ADR-0060](0060-projects-github-issue-pr-sync.md) (Projects pattern parity), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md).
- Plan: [projects-workload.md](../plan/projects-workload.md) (Vietnamese owner summary: [projects-workload.vi.md](../plan/projects-workload.vi.md)); cross-referenced in [projects.md](../plan/projects.md) and [projects-v2.md](../plan/projects-v2.md).
- Issues: [#2602](https://github.com/DOS/Ludy/issues/2602) (Projects resource planning and workload; `Step 0` Invariants [#5460](https://github.com/DOS/Ludy/issues/5460), `Slice 1` Core Workload [#5461](https://github.com/DOS/Ludy/issues/5461), and `Slice 2` Vy Rebalance Assist & CSV Export [#5462](https://github.com/DOS/Ludy/issues/5462)).

## Context and problem statement

Solo founders and 3-30 person Vietnamese SMEs running projects in `modules/projects` currently inspect work per project (`Board`, `List`, `Timeline`, `Time`) or view only their own seats in `My work`. Managers and team members lack a cross-project weekly workload and capacity view showing who is overloaded (`estimated_minutes` or open task count), which open tasks are overdue or blocked, and which tasks sit unassigned (`assignee_position_id IS NULL` or vacant seats).

Reopening `#2602` from the Icebox into `M3 Paid pilot` (`priority:P2`) requires locking six architectural boundaries before Step 0 invariants or migrations are written:

1. **Kernel task immutability and module decoupling ([ADR-0048](0048-projects-on-kernel-tasks.md), [ADR-0031](0031-module-enablement.md)):** `ludy_kernel.task` must gain zero columns (`estimated_minutes` and `member_capacity` belong strictly in `ludy_projects`), and `modules/projects` must retain `dependsOn: ['kernel']` without depending on `modules/hr` (leave/attendance).
2. **Seat-to-member aggregation:** `ludy_kernel.task` assigns work to `assignee_position_id` (`ludy_kernel.position`), whereas team capacity belongs to human members (`ludy_kernel.tenant_member`). Aggregation must resolve seats cleanly via `position.holder_user_id`, collect unassigned/vacant tasks into an explicit unassigned bucket, and avoid inventing human capacity for AI agent seats (`holder_agent_id`).
3. **Private project visibility parity (`#2604`):** Non-members of `visibility = 'private'` projects must observe zero tasks, zero counts, zero `estimated_minutes`, zero `story_points`, and zero `time_entry` minutes in cross-project workload summaries or rebalance candidate lists.
4. **Zero-setup defaults & deterministic math:** Every org member must appear immediately with sensible defaults (`2400` min/week and `8` open tasks due in a week) with zero LLM arithmetic.
5. **Protected-table & lifecycle parity:** `ludy_projects.member_capacity` must enforce `apply_tenant_rls`, `#285` `agent_write_guard`, `briefing_sealed_closed` (`member-vy-background.db.test.ts`), RBAC (`owner`/`admin` any member, `member` self only, `viewer` read-only), and deletion in `ludy_kernel.org_purge` (`shared-core`).
6. **Bounded Vy AI rebalance assist & AI-off parity:** Vy (`gm`) suggestions must run via `metered(...)` under `AI_FEATURES` `'projects'` with `tools: []`, strict candidate ID allowlisting (failing closed on unknown or invisible private-project IDs), numeric/injection guards, and explicit human confirmation (`"Áp dụng"` / `"Bỏ qua"`).

## Decision drivers

- **Zero-setup OPC/SME fit ([scope.md](../product/scope.md)):** Solo founders and small teams see weekly load immediately with `0` rows in `member_capacity` and `NULL` `estimated_minutes` by default, while enterprise FTE matrices, multi-entity capacity brokerage, HR leave coupling, and revenue forecasting stay out of scope.
- **One write path & existing task invariants:** Every task reassignment and due-date shift executes through `Runtime.execute()`, reusing `kernel.task.update` (`tasks.update`) so active AI agent leases (`TASK_CHECKED_OUT`), `le_scope` checks (`OUTSIDE_LEGAL_ENTITY`), archived-seat guards (`POSITION_ARCHIVED`), and `kernel.task.assigned` notifications apply uniformly.
- **Caller-scoped PostgreSQL defense in depth:** Workload queries never elevate to `system` context; PostgreSQL RLS (`tenant_isolation`, `private_project_scope`, `project_visibility`, `le_scope`) guarantees non-members never leak private-project numbers.
- **100% AI-off deterministic parity:** All weekly rollups, overload badges, thresholds, 1-click rebalance actions, and CSV exports run deterministically without AI.

## Decision

### D1. Minimal `ludy_projects` schema keeping `ludy_kernel.task` untouched and `dependsOn: ['kernel']` (`D-1`, `D-2`)

Keep `ludy_kernel.task` unchanged and keep `modules/projects/src/manifest.ts` `dependsOn: ['kernel']` only:

1. **New table `ludy_projects.member_capacity`:**
   - Columns: `org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `user_id uuid NOT NULL`, `weekly_minutes integer NOT NULL DEFAULT 2400 CHECK (weekly_minutes BETWEEN 60 AND 5040)`, `max_active_tasks integer CHECK (max_active_tasks IS NULL OR max_active_tasks BETWEEN 1 AND 50)`, `updated_by uuid`, `created_at timestamptz NOT NULL DEFAULT pg_catalog.now()`, `updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()`.
   - Keys & FKs: `PRIMARY KEY (org_id, id)`, `CONSTRAINT member_capacity_org_user_uq UNIQUE (org_id, user_id)`, `CONSTRAINT member_capacity_user_fk FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE`.
   - Note: `member_capacity` intentionally carries no `project_id` because member weekly capacity spans all visible projects in the org.
2. **Extend `ludy_projects.project_task`:**
   - Add `estimated_minutes integer CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 15 AND 60000)` (`NULL` default, zero backfill needed).
3. **Manifest, offboarding, PDPL, and `ludy_kernel.org_purge`:**
   - Add `member_capacity` and `project_task.estimated_minutes` to `modules/projects/src/manifest.ts` and regenerate `packages/db/src/generated/database.ts` (`pnpm db:types`).
   - Register `projects.member_capacity` in `packages/kernel/src/offboarding.ts` (`EXPORT_TABLES`). (`member_capacity` holds numeric limits, user UUIDs, and timestamps only, with zero free-text PII columns.)
   - Update `ludy_kernel.org_purge` (following `supabase/migrations/20270405000000_ludy_kernel_org_purge_stage7e_payslip_policy.sql`) to delete `ludy_projects.member_capacity` in `v_kernel_first` before `ludy_kernel.tenant_member`. Restating `ludy_kernel.org_purge` triggers `shared-core` Platform PO review ([docs/product-owner-config.md](../product-owner-config.md#shared-core-review)).

### D2. Deterministic weekly workload calculation across seats and buckets

- `projects.workload.summary` (`READERS`, caller-scoped `ludy_tenant` transaction) joins active org members (`ludy_kernel.tenant_member`), optional `ludy_projects.member_capacity` overrides (defaulting to `2400` min/week and `8` open tasks/week when absent; `max_active_tasks = NULL` on an existing row disables the task-count cap), `ludy_kernel.position` (`holder_user_id`), `ludy_projects.project_task`, `ludy_kernel.task`, `ludy_projects.task_dependency` (open blockers), and `ludy_projects.time_entry` (`duration_minutes`).
- Supports `1w`, `2w`, and `4w` Monday-Sunday buckets (`Asia/Ho_Chi_Minh` default timezone), an overdue summary bucket, an unscheduled (`due IS NULL`) drawer, and an unassigned bucket (`assignee_position_id IS NULL` or vacant seat).
- Open tasks (`status NOT IN ('done', 'cancelled')`) break down across `'todo'`, `'in_progress'`, and blocked work (`openBlockerCount > 0` or `status = 'waiting'`), plus `'in_review'`, summing `estimated_minutes`, `time_entry.duration_minutes`, and `story_points` purely in code/SQL.
- Flags a member-week bucket `overloaded = true` when `estimatedMinutes > weeklyMinutes` or (`maxActiveTasks !== null && openTasksDue > maxActiveTasks`).

### D3. Tenancy, `#2604` privacy parity, `briefing_sealed_closed`, and RBAC (`D-2`)

- **Tenant & briefing RLS on `ludy_projects.member_capacity`:**
  - `SELECT ludy_kernel.apply_tenant_rls('ludy_projects.member_capacity');` (installs `tenant_isolation` and `#285` `agent_write_guard`).
  - Install `briefing_sealed_closed` (`AS RESTRICTIVE FOR ALL TO ludy_tenant`, matching `member-vy-background.db.test.ts` expectations for `ludy_projects.*` tables).
  - Install SQL read/write RBAC RLS + command RBAC on `member_capacity`: `SELECT` restricts to `ctx_actor_type() IN ('user', 'system')` (all `READERS` `owner`, `admin`, `member`, `viewer` read in `user` context, `EXPORT_TABLES` exports in `system` context, while `agent` / `member_vy` contexts read zero rows); `INSERT`/`UPDATE` admit `system` or `user` (`owner`/`admin` any org member, `member` own `user_id = ctx_user_id()`); `DELETE` admits `system` or `user` (`owner`/`admin`); `viewer` and all `agent` contexts are excluded at SQL RLS, `agent_write_guard`, and `Runtime.execute()`.
- **Private projects (`#2604`) parity:**
  - Because `projects.workload.summary`, `projects.workload.export_csv`, and rebalance candidate queries run strictly in caller `ludy_tenant` context, `RESTRICTIVE project_visibility` on `project_task`, `task_dependency`, and `time_entry` plus `RESTRICTIVE private_project_scope` on `ludy_kernel.task` automatically hide all private-project tasks, counts, estimated minutes, points, and logged minutes from non-members.
  - Dedicated invariant assertions in `apps/kernel/test/invariant/projects-private.db.test.ts` verify zero non-member leakage across workload summaries and rebalance candidate lists.

### D4. Rebalance execution via `Runtime.execute()` and `"Khối lượng"` UX parity (`D-1`)

- Rebalancing a task (reassigning `assigneePositionId`, shifting `due`, or editing `estimated_minutes`) runs strictly through `Runtime.execute()` (`WRITERS`, non-archived projects), reusing `kernel.task.update` (`tasks.update`, directly or composed via `projects.workload.rebalance` calling `ctx.run('kernel.task.update', ...)`) so active agent leases (`TASK_CHECKED_OUT`), `OUTSIDE_LEGAL_ENTITY`, `POSITION_ARCHIVED`, and `kernel.task.assigned` notifications are preserved identically to Board and List edits.
- UI renders as a top-level `"Khối lượng"` (`Workload`) view tab inside `/o/$slug/projects` (`apps/app/src/routes/projects.tsx`) using `@ludy/ui` semantic color tokens (`0` raw colors), `>= 44 px` touch targets (`min-h-11`), keyboard-accessible rebalance dialog, and final UX/copy parity coordinated with `line:frontend`.

### D5. Bounded Vy AI rebalance assist (`projects.workload_rebalance_assist`) & safe CSV export

- **Vy (`gm`, per [DESIGN.md](../../DESIGN.md) Section 1.1):** Registered as `'projects.workload_rebalance_assist': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`), running inside `withAiScope` + `metered(...)` with `tools: []` outside any DB transaction.
- **Prompt & fail-closed validation:** Untrusted task titles enter `<<< >>>` `fenced(...)` blocks; output proposes up to 3 plain-Vietnamese rebalance moves checked deterministically against caller-visible `taskId` / `assigneePositionId` / `userId` allowlists (`UNKNOWN_ID` fails closed on any unknown or private-project ID), valid `proposedDue` dates, `summaryNumbersOutside`, `draftLinksOutside`, and `injection-guards`.
- **Human confirmation & AI-off parity:** Proposals render transiently with `"Đề xuất"` (`proposal` token) and `"Áp dụng"` / `"Bỏ qua"` buttons executing through `Runtime.execute()`. Core workload board, thresholds, and rebalance work 100% with AI off or budget spent.
- **CSV export (Slice 2):** `projects.workload.export_csv` (`READERS`, authenticated oRPC query via `inProjects`) exports weekly member workload with UTF-8 BOM, `ludy-khoi-luong-*.csv` filename, and `=`, `+`, `-`, `@` formula-injection neutralization (mirroring `projects.time.export_csv`).

### D6. Two-step invariant & three-step delivery governance (`D-3`)

Following `AGENTS.md` and `docs/product-owner-config.md`:

- **Step 0 ([#5460](https://github.com/DOS/Ludy/issues/5460) under [#2602](https://github.com/DOS/Ludy/issues/2602)):** Register `'crove_projects.member_capacity'` in `rls-matrix.db.test.ts` (`PENDING_TABLES` sorted + `ROW_FACTORIES` with `noInsertControl` for `UNIQUE (org_id, user_id)` + `MEMBER_VY_READS` `'false'`), add an existence-checked `PENDING_BRIEFING_SEALED_CLOSED_POLICIES` entry in `member-vy-background.db.test.ts`, and confirm `projects-private.db.test.ts` (`project_visibility` scans only `project_id`-bearing tables until Slice 1 adds `projects.workload.summary`), zero unauthenticated public HTTP routes (`app-gate-routes.test.ts` / `route-coverage.test.ts`), and `AI_FEATURES['projects.workload_rebalance_assist']` (`meter-coverage.test.ts` requiring an active `metered(...)` caller in Slice 2) need no premature runtime stubs.
- **Slice 1 ([#5461](https://github.com/DOS/Ludy/issues/5461), `priority:P2`):** Migration (`member_capacity`, `project_task.estimated_minutes`, `briefing_sealed_closed`, `ludy_kernel.org_purge`), `PENDING_TABLES` and `PENDING_BRIEFING_SEALED_CLOSED_POLICIES` promotion, `manifest`/`offboarding`/`db:types`, `projects.workload.summary` & `projects.capacity.upsert`, `tasks.update` rebalance reuse, `"Khối lượng"` tab + accessible rebalance dialog (`line:frontend` parity), and DB/unit/privacy tests (`projects-private.db.test.ts`).
- **Slice 2 ([#5462](https://github.com/DOS/Ludy/issues/5462), `priority:P2`):** Vy `projects.workload_rebalance_assist` (`AI_FEATURES` `'projects'` + `metered(...)`), `"Áp dụng"` / `"Bỏ qua"` UI, `projects.workload.export_csv`, and red-team injection + private-project AI tests.

## Consequences

- **Good:** Solo owners and 3-30 person Vietnamese SMEs gain immediate cross-project weekly visibility with zero setup rows (`2400` min / `8` tasks default), zero changes to `ludy_kernel.task`, and strict `#2604` private-project isolation.
- **Good:** Reusing `kernel.task.update` (`tasks.update`), `ludy_projects.time_entry`, and `ludy_projects.task_dependency` keeps task leases, notifications, and dependencies unified across Board, Timeline, Time, and Workload views.
- **Bad / Cost:** Adding `ludy_projects.member_capacity` requires Step 0 invariant prep (`rls-matrix.db.test.ts`, `member-vy-background.db.test.ts`, `projects-private.db.test.ts`), `ludy_kernel.org_purge` restatement in Slice 1 (`shared-core` Platform PO review), Line PO security review on protected-path PRs, and `line:frontend` UX/copy coordination.
- **Neutral:** Tasks without `estimated_minutes` still contribute to task-count, overdue, and blocked load signals and count clearly as unestimated tasks, avoiding forced time-estimation overhead for solo/non-technical teams.

## Alternatives considered

1. **Adding `estimated_minutes` or capacity columns directly to `ludy_kernel.task`:** Rejected. Violates [ADR-0048](0048-projects-on-kernel-tasks.md) module isolation, widens kernel task write schemas, and bloats non-project kernel task flows.
2. **Depending on `modules/hr` for leave/attendance availability:** Rejected (`scope.md` & [ADR-0031](0031-module-enablement.md)). Forces every Teamwork-only or solo org to enable HR and couples deployable module manifests; `modules/projects` stays `dependsOn: ['kernel']` only.
3. **Restricting `member_capacity` edits to `owner`/`admin` only or requiring mandatory `estimated_minutes`:** Rejected (`D-2`). Small self-managed SMEs need members to update their own weekly availability without waiting for an admin, and mandatory task estimates violate zero-setup defaults.
4. **Aggregating cross-project workload in `system` context with application-layer filtering:** Rejected (`#2604`). Elevating out of `ludy_tenant` creates an avoidable private-project and `le_scope` leak vector; caller-scoped SQL + `RESTRICTIVE` RLS guarantees defense in depth.
5. **Allowing Vy to auto-reassign overloaded tasks without confirmation:** Rejected (`scope.md` & [ADR-0018](0018-untrusted-content.md)). Untrusted task titles or AI hallucinations must never mutate assignees or due dates without an explicit human `"Áp dụng"` click.

## Revisit when

- Pilot SME customers ask for optional, non-blocking read hints of approved HR leave days when `modules/hr` is also enabled for the org (via an optional kernel/contract hook without breaking `dependsOn: ['kernel']`).
- Larger multi-entity agencies request client-level utilization billing forecasts or FTE % matrices (requires owner decision to promote out of Icebox).
