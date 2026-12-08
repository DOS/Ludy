# Projects & Notes Wave 15D: OKR & Goals Upgrade Linked to Projects and Tasks

Status: Approved by owner (2026-12-08)
Product Line: `line:projects` (Projects & Notes / Cong tac)
Target Base: `dev` (promoted to `main` via periodic release batches)

## 1. Context & Existing Baseline (Do Not Duplicate)

Wave 13 Slice 1 (`#6619`, ADR-0066 D-1, `supabase/migrations/20270503110000_ludy_projects_goals.sql`) already provides:
- Org-level lightweight toggle `ludy_kernel.tenant.projects_goals_enabled` (default `false`, owner/admin switchable via `projects.settings.goals_toggle`).
- Flat org-scoped `ludy_projects.project_goal` and `ludy_projects.project_goal_link` (linking projects or milestones) with strict tenant RLS, `briefing_sealed_closed`, and `#2604` `project_visibility`.
- Read-only contract bridge to HRM OKR (`ctx.query('hr.okr.alignment_options')`) when HR is enabled, with standalone operation when HR is off.

Wave 15D keeps that exact boundary:
- Do not duplicate HRM's `Company -> Department -> Individual` legal-entity OKR org chart or appraisal flows inside `ludy_projects`.
- Keep Projects Goals standalone for one-person companies (OPCs) and SMEs when HR is off, and contract-bridged when HR is on.

## 2. OPC / SME & AI-First Gate

- **Fit:** Vietnamese OPCs and SMEs review quarterly objectives, key results, and project delivery health weekly or monthly.
- **Smallest slice:** Works out of the box with a 1-click toggle (`projects_goals_enabled`). When off, the UI stays completely clean; when on, a single owner can set quarterly Objectives, Key Results, and check-ins with defaults (current quarter pre-selected, zero mandatory setup).
- **AI part named:** Vy AI Coworker drafts weekly Goal check-ins (`projects.goal_checkin_draft`) from caller-scoped delivery facts (linked project/milestone/task completions, overdue items, KR progress, and prior check-in). All calls go through the AI budget meter (`packages/agent/src/meter.ts`), deterministic fallback gives 100% parity with AI off, and a human always reviews, edits, and approves before saving (`projects.goal.checkin`).

## 3. Scope & 3-Slice Delivery Plan

### Slice 1: Goal Portfolio Visibility, Per-Project Progress Breakdown & Quarter Picker
- **Migrations / Protected paths:** 0 migrations, 0 protected paths.
- **Backend (`packages/kernel-contract/src/projects*.ts`, `modules/projects/src/projects.ts`, `modules/projects/src/goals.ts`):**
  - Add optional `goalId` filter to `projects.project.list` and batch-attach `goals?: ProjectGoalAlignmentBadge[]` on `ProjectSummary` when `projects_goals_enabled` is true (single batched query under caller RLS, zero N+1).
  - Add per-link breakdown (`doneCount`, `totalCount`, `overdueCount`, `progressPct`) to `ProjectGoalLinkView` using `decimal.js` (`money()` helpers) from rows already fetched in `computeGoalRollupsAndViews()`.
  - Add optional `goalId` filter to `projects.project.board` (matching tasks in linked milestones, or all project tasks when project-level linked) and include aligned Goals context in `projects.weekly_status` deterministic facts.
- **Frontend (`apps/app/src/routes/projects.tsx`, `apps/app/src/components/project-goals-panel.tsx`, `apps/app/src/components/project-task-dialog.tsx`, `vi.ts`, `en.ts`):**
  - Projects overview: Goal filter dropdown and Goal badges on `ProjectCardItem` (hidden when `goalsEnabled === false`).
  - `ProjectGoalsPanel`: clickable Project/Milestone chips navigating to `/o/$slug/projects/$id`, expandable Goal detail section showing per-link progress and overdue counts, and a 1-click Quarter Picker (`YYYY-Q[1-4]`, defaulting to the current quarter) replacing manual text input.
  - Task detail dialog: display inherited Goal badge when a task's milestone or project aligns to a Goal.
- **Acceptance:** Users can filter projects and boards by Goal, jump directly from Goal cards to linked projects/milestones, inspect per-project progress breakdown, and pick quarters without typing.

### Slice 2: Objective -> Key Results Hierarchy, Key Task Links & Weekly Check-ins
- **Migrations / Protected paths:** 1 line-owned forward migration on existing `ludy_projects.project_goal` and `ludy_projects.project_goal_link` tables (0 new tables, 0 `ludy_kernel.org_purge` / shared-core edits; independent Projects PO security review required).
- **Schema (`supabase/migrations/<next>_ludy_projects_goals_okr_wave15d.sql`):**
  - `ludy_projects.project_goal`: add `parent_goal_id uuid` (nullable, composite FK `(org_id, parent_goal_id)`, max depth 1 enforced by `BEFORE INSERT OR UPDATE` trigger with `SET search_path = pg_catalog, pg_temp`), `health text NOT NULL DEFAULT 'on_track' CHECK (health IN ('on_track', 'at_risk', 'off_track'))`, `metric_type text NOT NULL DEFAULT 'percent' CHECK (metric_type IN ('percent', 'number', 'currency'))`, `target_value numeric(18,4)`, `current_value numeric(18,4)`, `unit text CHECK (unit IS NULL OR char_length(unit) <= 24)`, `last_checkin_note text CHECK (last_checkin_note IS NULL OR char_length(last_checkin_note) <= 2000)`, `last_checkin_at timestamptz`, `last_checkin_by uuid`; expand `progress_mode` check to `('auto_tasks', 'auto_milestones', 'auto_children', 'metric', 'manual')`; add column-scoped `GRANT UPDATE` for the new mutable columns.
  - `ludy_projects.project_goal_link`: add nullable `task_id uuid` with composite FK `(org_id, project_id, task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id) ON DELETE CASCADE`, `CHECK (NOT (milestone_id IS NOT NULL AND task_id IS NOT NULL))`, and `UNIQUE NULLS NOT DISTINCT (org_id, goal_id, project_id, milestone_id, task_id)`. Keep table grants strictly `SELECT, INSERT, DELETE`.
  - Update `packages/db/test/check-unions.db.test.ts`, `packages/kernel/src/offboarding.ts`, and `packages/kernel/src/personal-data.ts` for `last_checkin_by`.
- **Backend (`packages/kernel-contract/src/projects-goals.ts`, `modules/projects/src/goals.ts`, `apps/kernel/src/rpc.ts`):**
  - Support creating/editing Key Results (`parentGoalId`, max 10 active KRs per Objective, max depth 1), `metric` rollup (`decimal.js` `currentValue / targetValue * 100`, clamped `0..100`, safe zero target), and `auto_children` rollup (average of visible non-archived child KRs via `decimal.js`).
  - Support linking/unlinking specific key tasks (`taskId`) on `projects.goal.link` / `unlink` (enforcing same project and caller project visibility) and include linked tasks in `auto_tasks` deduped rollup.
  - Add `projects.goal.checkin` command (updates health, optional `currentValue` or `manualProgressPct`, `last_checkin_note`, `last_checkin_at`, `last_checkin_by`, and emits append-only `ludy_kernel.audit_event` with kind `projects.goal.checkin`) and `projects.goal.checkins` query (recent 20 check-in audit events for a visible goal).
  - Return `staleCheckin: boolean` on active goals with no check-in for more than 7 days.
- **Frontend (`apps/app/src/components/project-goals-panel.tsx`, `vi.ts`, `en.ts`):**
  - Objective -> nested Key Results list with inline `+ Them ket qua then chot (KR)` dialog, numeric/currency/percent KPI progress bars, task-link picker alongside project/milestone picker, health badges, stale check-in indicator, and check-in modal with history timeline.
- **Acceptance:** Standalone SMEs can run full `Objective -> Key Results -> Projects / Milestones / Key Tasks` with weekly health check-ins and history while HR is off, with zero cross-tenant or private-project leakage.

### Slice 3: Vy AI Coworker Goal Check-in Draft & HR OKR Drift Visibility
- **Migrations / Protected paths:** 0 migrations, 0 protected paths.
- **Backend (`packages/agent/src/meter.ts`, `packages/agent/src/project-goal-checkin.ts`, `apps/kernel/src/project-goal-checkin-ai.ts`, `apps/kernel/src/rpc.ts`):**
  - Register `'projects.goal_checkin_draft': 'projects'` in `AI_FEATURES` and update coworker tests.
  - Add `projects.goal.draftCheckin` oRPC endpoint: reads caller-scoped Objective/KR progress, linked project/milestone/task completions and overdue items, and previous check-in note; returns a deterministic Vietnamese/English summary (100% AI-off parity) plus optional metered Vy draft (`tainted: true`, ADR-0018 fenced) proposing health and a 3-bullet update. Never writes automatically; human edits and submits `projects.goal.checkin`.
- **Frontend (`apps/app/src/components/project-goals-panel.tsx`, `vi.ts`, `en.ts`):**
  - Inside check-in modal: 1-click Vy draft button populating editable health and summary fields with clear AI-draft disclosure badge.
  - Surface HR OKR drift badge (`abs(computedProgressPct - keyResultProgressPct) >= 10`) on HR-linked Goal cards with a 1-click link to HR OKR when HR is enabled and caller has access.
- **Acceptance:** Users can draft weekly Goal check-ins with Vy (or deterministic fallback when AI is off), review and approve before saving, and spot progress drift against linked HR OKRs.
