# Projects & Notes Wave 15E: AI-Friendly Project Automation Upgrade

Status: Approved by owner (2026-12-08)
Product Line: `line:projects` (Projects & Notes / Cong tac)
Target Base: `dev` (promoted to `main` via periodic release batches)

## 1. Context & Existing Baseline (Do Not Duplicate)

Wave 13 Slice 3 (`#6621`), Wave 15A (`docs/plan/projects-automation-wave15a.md`: `#7007`, `#7008`), and `#7090` Meetings-to-Projects Automations (`#7097`, `#7115`, `#7133`, `#7164`, `#7261`) already ship:
- `ludy_projects.project_automation_rule`, `project_automation_run`, and `project_automation_proposal` with strict tenant RLS, `briefing_sealed_closed`, `#2604` `project_visibility`, depth `<= 2` recursion cap, and idempotency.
- 10 triggers (including 2 meeting triggers owned by `#7090` / `line:meetings`), 18 actions, 6 starter templates, Vy NL rule drafter (`projects.automation_rule_draft`), Vy Tier-2 suggestion drafter (`projects.automation_vy_suggest`), read-only dry-run simulator, and the `Tu dong hoa` project tab (`project-automation-studio.tsx`).

**Collision boundary:** Wave 15E does NOT modify `meeting.minutes_published`, `meeting.action_item_overdue`, `automation_meeting_*`, `sweepMeetingActionItemOverdue`, or `projectAutomationMeetingRuleProblem`.

## 2. OPC / SME & AI-First Gate

- **Fit:** Vietnamese OPCs and SMEs automate recurring delivery hygiene (overdue reminders, triage routing, Git PR/MR merges, OKR risk alerts, sprint kickoffs) every week.
- **Smallest slice:** Works out of the box with 1-click tailored recommendations and 1-click Vietnamese SME recipes; every rule stays deterministic and editable with AI off.
- **AI part named:** Vy AI Coworker hydrates pending Tier-2 automation proposals on demand (`projects.automation_vy_suggest`, metered in `packages/agent/src/meter.ts`) and drafts natural-language rules (`projects.automation_rule_draft`) including `create_task` and new Goal/Cycle/Milestone triggers. Deterministic manual draft editing and deterministic pattern recommendations provide 100% AI-off parity, and a human always reviews, edits, and approves before applying changes.

## 3. Scope & 3-Slice Delivery Plan

### Slice 1: Complete Tier-2 Vy Proposal Hydration, Inline Draft Editing & Approval Inbox
- **Migrations / Protected paths:** 0 migrations, 0 protected paths, 0 shared-core (`ludy_projects.project_automation_proposal.payload` is already mutable by `ludy_tenant`).
- **Backend (`packages/kernel-contract/src/projects-automations.ts`, `modules/projects/src/automations.ts`, `apps/kernel/src/project-automation-ai.ts`, `apps/kernel/src/rpc.ts`):**
  - Add `projects.automation.proposal.update_draft` command (`WRITERS`, caller RLS): validates pending proposal & structured payload (`<= 16384B`), clears `needsVyGeneration`, preserves `tainted = true`, and updates `payload`.
  - Add `projects.automation.proposal.hydrateVy` oRPC mutation: runs existing metered `vySuggest` for a `needsVyGeneration: true` proposal and persists the hydrated tainted draft via `Runtime.execute('projects.automation.proposal.update_draft')`, falling back cleanly to a deterministic editable draft when AI is off or over budget.
  - Add optional `status` filter (`pending | approved | rejected | expired`) and batched `ruleName?` + `taskKey?` / `taskTitle?` on `projects.automation.proposal.list` (zero N+1, caller RLS).
- **Frontend (`apps/app/src/components/project-automation-studio.tsx`, `vi.ts`, `en.ts`):**
  - Disable Approve while `needsVyGeneration === true` (eliminating guaranteed 400 errors) and show primary CTA `"Nhờ @Vy soạn ngay"` plus secondary `"Tự soạn thủ công"` (100% AI-off parity).
  - Add inline draft editor on pending proposals so users can tweak suggested subtasks, priority, release notes, or portal reply text before approving.
  - Add status filter tabs (`Chờ duyệt`, `Đã duyệt`, `Đã từ chối`, `Tất cả`) and clickable source rule/task context.
- **Acceptance:** Rules with `vy_*` actions complete end-to-end (hydrate via Vy or edit manually with AI off -> human review -> approve), with zero 400 dead-ends and zero N+1 queries.

### Slice 2: Smart Automation Recommendations, Rule Health & Filterable Run Inspector
- **Migrations / Protected paths:** 0 migrations, 0 protected paths, 0 shared-core.
- **Backend (`packages/kernel-contract/src/projects-automations.ts`, `modules/projects/src/automations.ts`, `apps/kernel/src/rpc.ts`, `packages/agent/src/project-automation.ts`):**
  - Add read-only query `projects.automation.recommendations`: scans open overdue tasks, subtasks, urgent bugs, open triage intake, Git bindings, and active cycles against enabled rules under caller RLS to return top 3 missing 1-click recipe cards with real counts (100% deterministic, zero AI calls).
  - Enrich `projects.automation.runs.list` with batched `ruleName`, `taskKey`, `taskTitle`, and optional `status` filter (`applied | deferred_locked | failed | skipped`).
  - Add `projects.automation.run.retry` command (`WRITERS`, strictly refuses `meeting.*` triggers): re-dispatches a `failed` or `deferred_locked` run using a bounded idempotent retry event ID derived as a UUID (for example via a hashing helper such as `derivedUuid` / `deriveChainedTriggerEventId` from `retry:<runId>:<n>`, max 3 retries).
  - Attach batched per-rule health summary (`lastRunAt`, `lastRunStatus`, `recentFailedCount`) in `projects.automation.rule.list` and expose `create_task` for non-meeting triggers in Vy NL rule drafter (`packages/agent/src/project-automation.ts`).
- **Frontend (`apps/app/src/components/project-automation-studio.tsx`, `apps/app/src/lib/project-automation-templates.ts`, `vi.ts`, `en.ts`):**
  - Render tailored 1-click recommendation banner cards with real counts, plain-language rule summary sentences, last-run health badge, rule search filter, 1-click Clone/Duplicate rule, and `create_task` action in the visual builder for non-meeting triggers.
  - Upgrade Runs tab with Rule & Status filters, rule name + task link, expandable action/error details (`run.detail`), and 1-click Retry button on `failed`/`deferred_locked` non-meeting runs.
- **Acceptance:** Users immediately see tailored automation recommendations backed by real project counts, inspect/filter/retry failed runs, and clone or build `create_task` rules cleanly.

### Slice 3: Goal Health, Cycle Start & Milestone Completed Triggers + SME Recipes
- **Migrations / Protected paths:** 1 line-owned forward migration on `ludy_projects` (`0` new tables, `0` shared-core; requires independent Projects PO security review).
- **Schema (`supabase/migrations/<next>_ludy_projects_automation_goal_cycle_triggers.sql`):**
  - Idempotently widen `project_automation_rule_trigger_event_v2` and `project_automation_run_trigger_event_v2` to `v3`, adding `'goal.health_changed'`, `'cycle.started'`, `'milestone.completed'` while preserving all 10 existing values (including both `meeting.*` triggers untouched).
  - Sync `packages/db/test/check-unions.db.test.ts`.
- **Backend (`modules/projects/src/goals.ts`, `modules/projects/src/automations.ts`, `apps/kernel/src/worker.ts`, `apps/kernel/src/projects-automations-worker.ts`, `packages/agent/src/project-automation.ts`):**
  - Emit `projects.goal.health_changed` outbox event from `modules/projects/src/goals.ts` on `projects.goal.checkin` / `update` when `health` changes.
  - Route `projects.goal.health_changed`, `projects.cycle.started`, and `projects.milestone.updated` (transitioning to `completed`) to `projects-automation-dispatch` for matching enabled rules.
  - Support `goal.health_changed` (with `goal_health` condition), `cycle.started`, and `milestone.completed` dispatch + deterministic actions (`notify_member`, `create_task`, `emit_webhook`, `wake_mcp_agent`) + update Vy NL drafter allowlist.
- **Frontend (`apps/app/src/lib/project-automation-templates.ts`, `apps/app/src/components/project-automation-studio.tsx`, `vi.ts`, `en.ts`):**
  - Add 3 VN SME starter recipes (`goal_at_risk_alert`, `cycle_started_kickoff`, `milestone_completed_notify`) and trigger selector options.
- **Acceptance:** OKR health drops (`at_risk`/`off_track`), sprint starts, and milestone completions trigger deterministic project automations with strict tenant/project RLS and zero interference with `#7090` meeting triggers.
