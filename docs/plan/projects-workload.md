# Projects Resource Planning and Team Workload (Wave 8): Plan

> **Status: Accepted** (owner JOY approved decisions `D-1` to `D-3` as recommended on `2026-11-29 21:13+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7257182441) and [#2602 comment](https://github.com/DOS/Ludy/issues/2602#issuecomment-7257187435)). Date: 2026-11-29. Target milestone: `M3 Paid pilot`, line `line:projects`, `priority:P2`, plan & ADR issue [#2602](https://github.com/DOS/Ludy/issues/2602) (`Step 0` [#5460](https://github.com/DOS/Ludy/issues/5460), `Slice 1` [#5461](https://github.com/DOS/Ludy/issues/5461), and `Slice 2` [#5462](https://github.com/DOS/Ludy/issues/5462)).
>
> Builds on [projects.md](projects.md), [projects-v2.md](projects-v2.md), [projects-public-roadmap.md](projects-public-roadmap.md), [projects-signals-triage.md](projects-signals-triage.md), [projects-github-integration.md](projects-github-integration.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0029](../adr/0029-agents-positions-and-org-chart.md), [ADR-0031](../adr/0031-module-enablement.md), [ADR-0048](../adr/0048-projects-on-kernel-tasks.md), [ADR-0049](../adr/0049-member-scoped-vy.md), [ADR-0053](../adr/0053-per-org-app-enablement.md), [ADR-0054](../adr/0054-rebrand-internal-crove-identifiers-to-ludy.md), [ADR-0056](../adr/0056-projects-v2-cycles-columns-dependencies-privacy.md), [ADR-0060](../adr/0060-projects-github-issue-pr-sync.md), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md). Governing decision record: [ADR-0061](../adr/0061-projects-workload-and-capacity.md) (`Accepted`). Vietnamese owner summary: [projects-workload.vi.md](projects-workload.vi.md).

---

## 1. Goal & OPC/SME Scope Gate ([scope.md](../product/scope.md))

### 1.1 Product goal

Solo founders and 3-30 person Vietnamese SMEs using Ludy Teamwork (`modules/projects`) manage multiple concurrent client deliveries, internal sprints, and weekly deadlines across projects. Today a team owner or lead can view tasks inside a single project (`Board`, `List`, `Timeline`, `Time`) or see their own seats in `My work` (`apps/app/src/routes/my-work.tsx`), yet has no unified weekly view answering:

1. Who is overloaded this week or over the next 2 to 4 weeks across visible projects?
2. Which due, overdue, or blocked tasks need attention before a client deadline slips?
3. Which open tasks are still unassigned (no seat or a vacant seat) and who has spare capacity to pick them up?

Wave 8 (`#2602`, reopened out of `Icebox` into `M3 Paid pilot` at `priority:P2`) delivers a lean, zero-setup weekly **Workload** (`"Khối lượng"`) tab inside `/o/$slug/projects` (`apps/app/src/routes/projects.tsx`) paired with optional per-member weekly capacity settings, optional task effort estimates (`estimated_minutes`), 1-click rebalance actions through `Runtime.execute()`, and bounded Vy AI rebalance suggestions.

### 1.2 OPC/SME scope gate ([scope.md](../product/scope.md))

| Gate | Requirement | How this plan passes |
| --- | --- | --- |
| **1. Fit** | Weekly or monthly workflow for OPC/SME owners and 3-30 person teams | Checking who is overloaded this week, spotting unassigned/overdue work, and shifting a task or due date takes place weekly in Vietnamese SMEs and solo practices. **Explicitly out of scope (Icebox / Skip):** enterprise FTE percentage allocation matrices, multi-entity capacity brokerage, tight coupling to HR leave/attendance modules (`modules/projects` stays `dependsOn: ['kernel']` only), billing-rate revenue forecasting, and automatic task reassignment without human confirmation. |
| **2. Smallest useful slice** | Works for one person with defaults and zero setup | Zero setup required: every org member (`ludy_kernel.tenant_member`) appears automatically in the weekly workload view with default capacity `2400` min/week (`40h`) and default soft task threshold `8` open tasks due in a week. A solo founder sees their own weekly load, overdue items, and unscheduled backlog immediately with zero settings screens required. |
| **3. AI part named** | Named coworker action per screen, metered under `AI_FEATURES`, 100% AI-off parity | Named coworker `Vy` (`gm`, Ludy's cross-app coworker and assistant per [DESIGN.md](../../DESIGN.md) Section 1.1; `projects` has no separate coworker) provides `projects.workload_rebalance_assist` (`AI_FEATURES` `'projects'`, `metered(...)`, `tools: []`) proposing up to 3 plain-Vietnamese rebalance moves with human confirmation (`"Áp dụng"` / `"Bỏ qua"`). With AI off or budget spent, the workload grid, thresholds, overload warnings, reassign, due-date shifts, and CSV export work 100% deterministically. |
| **4. Human approval** | Humans confirm capacity overrides, task reassignments, and AI proposals | Humans adjust capacity limits (`projects.capacity.upsert`) and explicitly click `"Áp dụng"` (Apply) or `"Bỏ qua"` (Dismiss) on any Vy suggestion; every task change executes through `Runtime.execute()`. |
| **5. Proportionate security** | Strict RLS, `#2604` privacy parity, `#285` write guard, fail-closed AI allowlisting | `ludy_kernel.apply_tenant_rls`, `briefing_sealed_closed`, `#285` `agent_write_guard`, strict `RESTRICTIVE project_visibility` + `private_project_scope` RLS parity (`#2604`), `ludy_kernel.org_purge` cleanup (`shared-core`), and strict `taskId` / `assigneePositionId` allowlisting in Vy assist failing closed on unknown IDs or invisible private-project tasks. |

---

## 2. Zero-Setup Default & Deterministic Workload Calculation

### 2.1 Zero-setup defaults & seat-to-member mapping

- **Zero setup required:** Every active org member (`ludy_kernel.tenant_member`) appears automatically in the `"Khối lượng"` grid without requiring any `ludy_projects.member_capacity` row beforehand. When a member has no explicit row in `ludy_projects.member_capacity`, deterministic workload queries apply defaults:
  - Default weekly time capacity: **`2400` minutes/week** (`40h`).
  - Default soft active-task threshold: **`8` open tasks due in a week**.
  - When a `member_capacity` row exists for a member, its `weekly_minutes` (`60..5040`) overrides `2400`, and `max_active_tasks` (`1..50`) overrides `8` (setting `max_active_tasks = NULL` on an existing row disables the soft task-count cap for teams tracking minutes only).
- **Seat-to-member rollup (`ADR-0048` D-3 & `ADR-0029` preserved):**
  - In Ludy, `ludy_kernel.task.assignee_position_id` points to `ludy_kernel.position(org_id, id)` rather than directly to a user ID.
  - Workload calculation maps each visible task to an org member by joining `ludy_kernel.position` where `position.holder_user_id = tenant_member.user_id`. If a member holds multiple seats in the org chart, tasks across all of their held seats aggregate into that member's weekly capacity row.
  - Tasks with `assignee_position_id IS NULL` or pointing to a vacant seat (`holder_user_id IS NULL AND holder_agent_id IS NULL`) route deterministically into the **Unassigned tasks bucket**.
  - Tasks assigned to org-chart AI agent seats (`position.holder_agent_id IS NOT NULL`) can be summarized in a separate read-only AI-seat strip without assigning fake human weekly minutes or mixing into human capacity totals.

### 2.2 Deterministic SQL/TS aggregation (zero LLM math)

All numbers, counts, durations, and overload flags are computed strictly in SQL and TypeScript inside the caller's tenant context (`ludy_tenant`, zero LLM arithmetic):

1. **Task scope & status breakdown:**
   - Queries open project tasks joined from `ludy_projects.project_task` + `ludy_kernel.task` where `t.status NOT IN ('done', 'cancelled')` (covering `'todo'`, `'in_progress'`, `'waiting'`, and `'in_review'`, filtered by optional `projectId` / `projectStatus`).
   - Counts **blocked** tasks deterministically alongside `'todo'` and `'in_progress'`: tasks with `openBlockerCount > 0` in `ludy_projects.task_dependency` (open blocker task where `bt.status NOT IN ('done', 'cancelled')`) or `t.status = 'waiting'`.
   - Note: `ludy_kernel.task` `le_scope` and `private_project_scope` policies apply automatically inside PostgreSQL, so entity-limited callers and non-members of private projects never see hidden tasks in any bucket or summary count.
2. **Signals rolled into each member and weekly bucket:**
   - **Open task count:** total visible open tasks (`todo`, `in_progress`, `waiting`/`in_review`, and dependency-blocked breakdown) due in that week bucket.
   - **Overdue count:** open tasks whose `t.due` precedes the first visible week boundary (or current local date in `Asia/Ho_Chi_Minh` / caller timezone), shown in a dedicated overdue summary chip/bucket without double-counting into future weeks.
   - **Unassigned bucket:** open tasks (and overdue/due-in-window counts) across visible projects that lack a human or agent seat holder (`assignee_position_id IS NULL` or vacant seat).
   - **Estimated minutes:** sum of optional `ludy_projects.project_task.estimated_minutes` (`NULL` default, `CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 15 AND 60000)`), alongside count of unestimated open tasks so managers know when hour bars are partial.
   - **Logged minutes:** sum of `ludy_projects.time_entry.duration_minutes` logged within the week bucket window (`started_at` in bucket range, `duration_minutes IS NOT NULL`), reusing existing `#2600` time tracking rows when present.
   - **Story points:** sum of `ludy_projects.project_task.story_points` across visible open tasks in the bucket, reusing existing `#4361` points when present.
3. **Weekly calendar buckets (`1 week`, `2 weeks`, `4 weeks`):**
   - Horizons: `1w` (7 days), `2w` (14 days), and `4w` (28 days), aligned to Monday-Sunday ISO weeks in `Asia/Ho_Chi_Minh` (or caller's `timeZone`), with previous/next/today week navigation and an **Unscheduled / No due date** column/drawer for open tasks where `t.due IS NULL`.
   - Multi-day tasks with `project_task.start_on` and `t.due` bucket cleanly by `t.due` week in Slice 1 (matching deterministic week totals without fabricating fractional daily splits, while exposing `startOn` in task details).
4. **Overloaded indicator & 1-click rebalance via `Runtime.execute()`:**
   - A member-week cell is marked **overloaded** (`overloaded = true`) deterministically whenever:
     - `estimatedMinutes > weeklyMinutes` (`2400` default), OR
     - `maxActiveTasks !== null && openTasksDueInWeek > maxActiveTasks` (`8` default when no capacity row exists).
   - Clicking any task pill in an overloaded cell or the unassigned bucket opens a quick rebalance action / dialog allowing a writer (`owner`, `admin`, `member`) to:
     - Reassign to a member's active seat (`assigneePositionId`), and/or
     - Shift the due date (`due`, e.g., +1 week or picked date), and/or
     - Set/adjust `estimatedMinutes` (`15..60000` or `null`).
   - Seat and due-date changes execute through `Runtime.execute()`, reusing `kernel.task.update` (oRPC `tasks.update`, directly or composed via `projects.workload.rebalance` calling `ctx.run('kernel.task.update', ...)`), preserving `TASK_CHECKED_OUT` lease protection, `POSITION_ARCHIVED` checks, `OUTSIDE_LEGAL_ENTITY` checks, and `kernel.task.assigned` notifications.

---

## 3. Minimal Data Model (`ludy_projects`, Zero Changes to `ludy_kernel.task`, `dependsOn: ['kernel']` Only)

Preserving [ADR-0048](../adr/0048-projects-on-kernel-tasks.md) and keeping `modules/projects/src/manifest.ts` `dependsOn: ['kernel']` only (zero dependency on `modules/hr` or changes to `ludy_kernel.task`):

### 3.1 New table: `ludy_projects.member_capacity`

Stores optional weekly capacity overrides per org member (zero rows needed until someone customizes a threshold):

| Column | Type & Constraints | Purpose |
| --- | --- | --- |
| `org_id` | `uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE` | Tenant isolation key (`PRIMARY KEY (org_id, id)`) |
| `id` | `uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()` | Stable row primary key component |
| `user_id` | `uuid NOT NULL` | Org member (`CONSTRAINT member_capacity_user_fk FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE`) |
| `weekly_minutes` | `integer NOT NULL DEFAULT 2400 CHECK (weekly_minutes BETWEEN 60 AND 5040)` | Weekly capacity in minutes (1h to 84h/week; default 40h) |
| `max_active_tasks` | `integer CHECK (max_active_tasks IS NULL OR max_active_tasks BETWEEN 1 AND 50)` | Soft active task count threshold per week (`NULL` = no task-count cap once row exists; default effective `8` when no row exists) |
| `updated_by` | `uuid` | Actor user ID of last update |
| `created_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Row creation timestamp |
| `updated_at` | `timestamptz NOT NULL DEFAULT pg_catalog.now()` | Last update timestamp |

- **Constraints & Indexes:**
  - `PRIMARY KEY (org_id, id)`
  - `CONSTRAINT member_capacity_org_user_uq UNIQUE (org_id, user_id)` (one capacity row per org member; also provides the supporting btree index on `(org_id, user_id)` required for `member_capacity_user_fk` by `packages/db/test/invariant/conformance.db.test.ts`).
- **Protected / tenancy & lifecycle wiring:**
  - `SELECT ludy_kernel.apply_tenant_rls('ludy_projects.member_capacity');` (installs `tenant_isolation` and `#285` `agent_write_guard` so org-chart agents and `member_vy` cannot write `member_capacity`).
  - **Read & Write RBAC RLS policies (`D-2`):** alongside `tenant_isolation`, restrict SQL `SELECT` on `ludy_projects.member_capacity` to `(SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system')` (so org members read and `EXPORT_TABLES` exports in `system` context while `agent` / `member_vy` contexts read zero rows), restrict `INSERT` / `UPDATE` to `ctx_actor_type() = 'system'` or `ctx_actor_type() = 'user'` for org `owner`/`admin` (any member's row) or `member` (`user_id = (SELECT ludy_kernel.ctx_user_id())`), and restrict `DELETE` to `ctx_actor_type() = 'system'` or `ctx_actor_type() = 'user'` for `owner`/`admin` (excluding `viewer` and all `agent` contexts at both PostgreSQL RLS and `Runtime.execute()` layers).
  - **`briefing_sealed_closed` policy (`member-vy-background.db.test.ts`):**
    ```sql
    CREATE POLICY briefing_sealed_closed ON ludy_projects.member_capacity
      AS RESTRICTIVE FOR ALL TO ludy_tenant
      USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
      WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');
    ```
  - **Lifecycle (`ludy_kernel.org_purge`, `offboarding.ts`, `personal-data.ts`, `manifest.ts`, `db:types`):**
    - Add `'ludy_projects.member_capacity'` to `v_kernel_first` inside `ludy_kernel.org_purge` (ordered ahead of `ludy_kernel.tenant_member`, following the restatement pattern of `supabase/migrations/20270405000000_ludy_kernel_org_purge_stage7e_payslip_policy.sql`). **Note:** Slice 1 restating `ludy_kernel.org_purge` is a `shared-core` change requiring Platform PO review ([docs/product-owner-config.md](../product-owner-config.md#shared-core-review)).
    - Register `projects.member_capacity` in `packages/kernel/src/offboarding.ts` (`EXPORT_TABLES`) and `modules/projects/src/manifest.ts` (`projectsManifest`), note zero free-text PII columns on `member_capacity` (`personal-data.ts` coverage checked), and regenerate `packages/db/src/generated/database.ts` via `pnpm db:types`.

### 3.2 Extension to `ludy_projects.project_task`

- Add optional estimate column directly on `ludy_projects.project_task` (zero columns added to `ludy_kernel.task`):
  ```sql
  ALTER TABLE ludy_projects.project_task
    ADD COLUMN IF NOT EXISTS estimated_minutes integer
    CHECK (estimated_minutes IS NULL OR estimated_minutes BETWEEN 15 AND 60000);
  ```
- Remains `NULL` by default for every existing and new task unless edited (`15` min to `1000` hours).
- Add `'estimated_minutes'` to `projectsManifest.tables.ludy_projects.project_task` in `modules/projects/src/manifest.ts` and regenerate `packages/db/src/generated/database.ts`.

---

## 4. Security, Tenancy, Private Projects (`#2604`) & Frontend UX Parity

### 4.1 Strict `RESTRICTIVE project_visibility` RLS parity (`#2604`)

- `ludy_projects.member_capacity` carries no `project_id` (it belongs to org member capacity across projects), while `ludy_projects.project_task`, `ludy_projects.task_dependency`, and `ludy_projects.time_entry` all enforce `RESTRICTIVE project_visibility`, and `ludy_kernel.task` enforces `RESTRICTIVE private_project_scope`.
- `projects.workload.summary` and any rebalance candidate query run **strictly in the caller's `ludy_tenant` context** (never `system`, never bypassing RLS):
  - Non-members of a `visibility = 'private'` project receive **ZERO** tasks, **ZERO** open/overdue/blocked counts, **ZERO** `estimated_minutes`, **ZERO** `story_points`, and **ZERO** `time_entry` logged minutes from any private project in workload rollups, overload badges, CSV exports, or rebalance candidate lists.
  - Because `projects.workload.summary` exposes member capacity totals across visible projects only, a non-member viewing a teammate's weekly row sees only the teammate's workload from `org`-visible projects and private projects the viewer itself is invited to, never leaking hidden private-project hours or task counts.
  - Pinned by dedicated negative tests in `apps/kernel/test/invariant/projects-private.db.test.ts` (testing `nonMemberMember`, `nonMemberViewer`, `invitedMember`, `invitedViewer`, `owner`/`admin`, `member_vy`, and `mcp_member`).

### 4.2 RBAC (`D-2`) & Agent Lease Safety

| Action | Allowed Roles | Guard & Refusal Behavior |
| --- | --- | --- |
| Read workload grid & CSV export (`projects.workload.summary`, `projects.workload.export_csv`) | `READERS` (`owner`, `admin`, `member`, `viewer`) | Caller-scoped RLS (`private_project_scope`, `project_visibility`, `le_scope`); `org_app_on(org_id, 'projects')` via `inProjects`. |
| Edit any member's capacity (`projects.capacity.upsert`) | `owner`, `admin` | Validates target `userId` belongs to `ludy_kernel.tenant_member`; `403 FORBIDDEN` for `viewer` or cross-org user. |
| Edit own capacity (`projects.capacity.upsert`) | `member` (own `userId === actor.userId` only) | Attempting to upsert another member's `userId` refuses with `403 FORBIDDEN`; `viewer` is refused with `403 FORBIDDEN`. |
| Rebalance task (`tasks.update` / `projects.workload.rebalance` / `projects.task.set_estimate`) | `WRITERS` (`owner`, `admin`, `member`) | Checks project is visible and not archived (`PROJECT_ARCHIVED`); `kernel.task.update` refuses live agent leases (`TASK_CHECKED_OUT`), archived seats (`POSITION_ARCHIVED`), and invalid legal-entity scopes (`OUTSIDE_LEGAL_ENTITY`). |
| Org-chart agents & `member_vy` | Read-only on org-visible `project_task` (`project_visibility` / `briefing_sealed_closed`); zero SQL access to `member_capacity` | `member_capacity` restricted to `ctx_actor_type() IN ('user', 'system')` (`MEMBER_VY_READS` `'false'`); writes blocked by `#285` `agent_write_guard`. |

### 4.3 Frontend UX & Accessibility (`#2602` acceptance criterion)

- **Location:** Add a top-level `"Khối lượng"` (`Workload`) view tab inside existing `/o/$slug/projects` (`apps/app/src/routes/projects.tsx`, inside `projects-workspace-tabs` alongside `projects`, `triage`, and `roadmap`), preserving the shared app shell chrome (`AppShell`, global top bar, primary rail).
- **Layout & semantic tokens:**
  - Uses `@ludy/ui` semantic tokens only (`background`, `card`, `popover`, `secondary`, `muted`, `border`, `warning`, `destructive`, `success`, `proposal`), verified with `tools/ui-colors.mjs` (`0` raw palette or literal colors).
  - Header controls: horizon toggle (`1 tuần` / `2 tuần` / `4 tuần`), week navigation (`<`, `Hôm nay`, `>`), project filter dropdown (scoped to visible projects), and quick toggle for unscheduled / unassigned drawer.
  - Member rows show tabular numeric summaries (`tabular-nums`): open tasks (`total`, `todo`, `in_progress`, `blocked`), overdue pill (`destructive` / `warning` when > 0), estimated vs capacity minutes/hours (`warning`/`destructive` highlight when overloaded), logged `time_entry` minutes, and `story_points`.
  - Mobile & touch accessibility: `>= 44 px` touch targets (`min-h-11`) on all tab triggers, week switcher buttons, capacity triggers, and task rebalance buttons; responsive stacked member cards below `768 px` alongside semantic table markup (`<table role="grid">` or clean labeled cells).
  - **Keyboard-accessible rebalance dialog:** `Escape` closes, `Tab` cycles cleanly, focus returns to trigger, allows selecting destination seat (`assigneePositionId`), shifting `due` date (+7 days or date picker), and adjusting `estimated_minutes`.
- **`line:frontend` coordination:** Coordinate final UX/copy parity note (Vietnamese-first copy via `apps/app/src/i18n/messages/{vi,en}.ts`, overload badge wording, and responsive density) with `line:frontend` (`Frontend Product Owner`) as part of Slice 1 acceptance.

---

## 5. Vy AI Coworker (`projects.workload_rebalance_assist`) & AI-Off Parity

- **Named coworker:** `Vy` (`gm`, Ludy's cross-app coworker and assistant per [DESIGN.md](../../DESIGN.md) Section 1.1; `projects` has no separate coworker).
- **Metering & prompt isolation:**
  - Feature key `'projects.workload_rebalance_assist': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`).
  - Runs strictly through `withAiScope` + `metered('projects.workload_rebalance_assist', ...)` with `tools: []` outside any DB transaction (`packages/agent/src/project-workload.ts`).
  - Input contains deterministic weekly load figures per visible member + bounded visible task candidates (`taskId`, `title` wrapped in `<<< >>>` `fenced(...)` delimiters with `tainted` metadata, `due`, `estimatedMinutes`, `assigneePositionId`, `openBlockerCount`) + bounded destination seats (`positionId`, `userId`, label, remaining capacity minutes). Never reads private notes (`ludy_notes.note`) or invisible private-project rows.
  - Output is a transient suggestion (never persisted in DB) of up to **3 plain-Vietnamese rebalance moves** (`move_assignee`, `shift_due`, or both) with a concise grounded rationale.
- **Deterministic validators & fail-closed allowlisting:**
  - Every returned `taskId`, `targetAssigneePositionId`, and `targetUserId` MUST exist in the exact caller-supplied allowlist arrays; any mismatch or private/unknown UUID fails closed (`UNKNOWN_ID`), ensuring Vy can never reference or leak an unauthorized or private-project task.
  - Every `proposedDue` is validated as a strict `YYYY-MM-DD` date within the requested planning horizon.
  - Explanation text passes `summaryNumbersOutside` (`packages/agent/src/summary.ts`), `draftLinksOutside`, `hasInvisibleFormat`, `hasPromptMarkupLeak`, and `hasAutonomousActionDirective` (`packages/agent/src/injection-guards.ts`).
- **Human confirmation & AI-off parity:**
  - Moves render in `@ludy/ui`'s `proposal` badge/outline style (`"Đề xuất"`) with explicit `"Áp dụng"` (Apply) and `"Bỏ qua"` (Dismiss) buttons per move.
  - Clicking `"Áp dụng"` executes `Runtime.execute()` (`tasks.update` / `kernel.task.update`) as the signed-in member.
  - With AI disabled or budget exhausted, the `"Khối lượng"` board, member capacity settings, overload/overdue/blocked indicators, manual 1-click rebalance dialog, and CSV export work 100% deterministically.

---

## 6. Delivery Slices (Approved `D-1` to `D-3`)

With owner JOY approval of `D-1` to `D-3` on `2026-11-29 21:13+07:00` ([#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7257182441), [#2602 comment](https://github.com/DOS/Ludy/issues/2602#issuecomment-7257187435)), implementation follows Ludy's two-step invariant discipline targeting `dev`:

| Step | Scope (Issues under `#2602`) | Key Files / Checks | Protected Paths / `shared-core` |
| --- | --- | --- | --- |
| **Plan & ADR** ([#2602](https://github.com/DOS/Ludy/issues/2602), merged in `#5453`) | `docs/plan/projects-workload.md`, `docs/plan/projects-workload.vi.md`, `docs/adr/0061-projects-workload-and-capacity.md`, cross-links in `projects.md` & `projects-v2.md` | `node tools/docs-check.mjs`, `node tools/ci/pii-scan.mjs` | No (docs-only PR targeting `dev`) |
| **Step 0** ([#5460](https://github.com/DOS/Ludy/issues/5460), no schema/app behavior change yet) | Accept plan & ADR-0061; register `'crove_projects.member_capacity'` in `rls-matrix.db.test.ts` (`PENDING_TABLES` sorted + `ROW_FACTORIES` using `noInsertControl` for `UNIQUE (org_id, user_id)` + `MEMBER_VY_READS` `'false'`); add existence-checked `PENDING_BRIEFING_SEALED_CLOSED_POLICIES` entry for `'crove_projects.member_capacity'` in `member-vy-background.db.test.ts`; confirm `projects-private.db.test.ts` needs no pre-migration change (workload negative tests land with `projects.workload.summary` in Slice 1), zero new unauthenticated public HTTP routes (`app-gate-routes.test.ts` / `route-coverage.test.ts` unchanged), and `AI_FEATURES['projects.workload_rebalance_assist']` lands in Slice 2 alongside its `metered(...)` caller (`meter-coverage.test.ts`) | `docs/plan/projects-workload{,.vi}.md`, `docs/adr/0061-projects-workload-and-capacity.md`, `apps/kernel/test/invariant/{rls-matrix.db.test.ts,member-vy-background.db.test.ts}` | Yes (protected-path invariant PR + Line PO security review; strictly non-loosening Step 0 additions so no `shared-core` review) |
| **Slice 1** ([#5461](https://github.com/DOS/Ludy/issues/5461), `priority:P2`) | Migration (`ludy_projects.member_capacity`, `project_task.estimated_minutes`, `briefing_sealed_closed`, RBAC RLS, `ludy_kernel.org_purge` restatement), move `member_capacity` out of `PENDING_TABLES` and `PENDING_BRIEFING_SEALED_CLOSED_POLICIES`, `manifest.ts` / `offboarding.ts` / `db:types`, `projects.workload.summary` query, `projects.capacity.upsert` + `projects.task.set_estimate` / `tasks.update` rebalance reuse, `"Khối lượng"` tab & rebalance dialog (`>= 44 px`, semantic tokens, `line:frontend` UX/copy check), DB/unit/private-project tests (`projects-private.db.test.ts`) | `supabase/migrations/*`, `modules/projects/**`, `packages/kernel-contract/**`, `packages/kernel/src/offboarding.ts`, `packages/db/src/generated/database.ts`, `apps/kernel/src/rpc.ts`, `apps/kernel/test/invariant/{rls-matrix.db.test.ts,member-vy-background.db.test.ts,projects-private.db.test.ts}`, `apps/app/**` | Yes (`shared-core`: `ludy_kernel.org_purge` migration -> Platform PO review + Line PO security review) |
| **Slice 2** ([#5462](https://github.com/DOS/Ludy/issues/5462), `priority:P2`) | Vy `projects.workload_rebalance_assist` (`AI_FEATURES` `'projects'`, `metered(...)`, `tools: []`, `<<< >>>` fencing, `UNKNOWN_ID` fail-closed allowlist, `summaryNumbersOutside` & injection guards), `"Áp dụng"` / `"Bỏ qua"` proposal UI, `projects.workload.export_csv` (UTF-8 BOM, `ludy-khoi-luong-*.csv`, `=+-@` formula-injection safe), red-team & private-project AI tests | `packages/agent/src/{meter.ts,project-workload.ts}`, `packages/kernel-contract/**`, `modules/projects/**`, `apps/kernel/src/rpc.ts`, `apps/app/**` | Line PO security review (`AI_FEATURES` + prompt/allowlist boundaries; `shared-core` only if core runtime/meter changes) |

---

## 7. Owner Decisions (`D-1` to `D-3`, Accepted)

Confirmed by owner JOY via popup on `2026-11-29 21:13+07:00` ([#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7257182441), [#2602 comment](https://github.com/DOS/Ludy/issues/2602#issuecomment-7257187435)); all three recommended options (`D-1`, `D-2`, `D-3`) were approved, unlocking Step 0 ([#5460](https://github.com/DOS/Ludy/issues/5460)), Slice 1 ([#5461](https://github.com/DOS/Ludy/issues/5461)), and Slice 2 ([#5462](https://github.com/DOS/Ludy/issues/5462)) under [#2602](https://github.com/DOS/Ludy/issues/2602):

| # | Decision | Approved Option (Recommended) | Alternative Options | Impact |
| --- | --- | --- | --- | --- |
| **D-1** | **Screen & Scope:** Where does team workload live and what stays out of scope? | **Top-level `"Khối lượng"` (`Workload`) tab inside `/o/$slug/projects`** (`1w / 2w / 4w` weekly calendar buckets, unassigned bucket, overdue/blocked counts, 1-click reassign + due-date shift); exclude FTE % matrices, multi-entity brokerage, HR leave coupling (`dependsOn: ['kernel']`), revenue forecasting, and auto-reassignment. | **(B)** Per-project tab only (misses overload across multiple projects for the same person); **(C)** Full HR-linked capacity planner (adds `modules/hr` coupling and setup friction, failing OPC/SME gate). | Gives solo owners and 3-30 person SMEs immediate weekly cross-project visibility with zero setup and zero coupling to HR. |
| **D-2** | **Capacity Unit & Edit RBAC:** How are weekly thresholds stored and who edits them? | **Zero-setup defaults (`2400` min / `40h` per week and `8` open tasks/week), optional per-member override in `ludy_projects.member_capacity`, optional `project_task.estimated_minutes` (`NULL` default); `owner`/`admin` edit anyone's capacity, `member` edits only their own, `viewer` is read-only.** | **(B)** `owner`/`admin`-only edits for all members (extra admin work in small self-managed teams); **(C)** Mandatory `estimated_minutes` on every task (violates zero-setup default). | Works out of the box with 0 setup rows, lets members self-adjust realistic weekly capacity, and enforces strict RBAC in SQL and commands. |
| **D-3** | **Delivery Slices & Vy AI Role:** How should `#2602` ship and what does Vy do? | **Three-step sequence (`Step 0` invariants -> `Slice 1` core deterministic workload grid, capacity, and 1-click rebalance -> `Slice 2` metered Vy `projects.workload_rebalance_assist` proposing up to 3 moves with `"Áp dụng"` / `"Bỏ qua"` confirmation + safe CSV export); 100% AI-off parity.** | **(B)** Deterministic workload only without Vy AI or CSV export; **(C)** Bundle Vy AI and CSV export directly into Slice 1 (larger PR and slower review). | Ships core weekly visibility in Slice 1 fast, then layers bounded AI suggestions and CSV export safely in Slice 2 with zero autonomous writes. |
