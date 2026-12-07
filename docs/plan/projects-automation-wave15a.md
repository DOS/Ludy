# Wave 15A: AI-Friendly Automation Studio for Ludy Projects

- **Product Line:** `Projects & Notes` (`line:projects`)
- **Milestone:** `M3 Paid pilot`
- **Priority:** `priority:P1`
- **Owner Decision:** Approved by JOY on 2026-12-07 ("Mở Wave 15A: Động cơ Tự động hóa (Automation Engine AI-friendly kiểu Linear/Plane - quy tắc Sự kiện -> Điều kiện -> Hành động + Vy gợi ý luật)").
- **Builds On:** Wave 13 Slice 3 (`#6621`, `docs/plan/projects-pro-goals-fields-automations.md`, ADR-0066 D-3), which already delivers the backend 2-tier automation engine (`modules/projects/src/automations.ts`, `packages/kernel-contract/src/projects-automations.ts`, `apps/kernel/src/projects-automations-worker.ts`, `apps/kernel/src/project-automation-ai.ts`, `packages/agent/src/project-automation.ts`) supporting up to 10 conditions and 5 chained actions per rule, 8 trigger events, 5 Vy AI actions, and human-approved Tier-2 proposals.

## 1. OPC / SME & AI-First Gate

- **Monthly SME value:** Small software and service teams repeatedly move cards when PRs merge, alert leads on overdue tasks, triage incoming client requests, and draft release notes at sprint close. Turning these into 1-click rules removes daily manual housekeeping.
- **Smallest slice (zero setup):** A solo founder or small team clicks one of 6 curated SME/software starter templates and gets a working rule auto-wired to their project's real columns, owner, and labels in one click, with zero blank-form setup.
- **AI coworker part (Vy):** Vy drafts multi-condition / multi-action rules from plain Vietnamese or English descriptions and loads them directly into the visual builder for human inspection before saving. Tier-2 AI actions (`triage_suggest`, `summarize_thread`, `draft_subtasks`, `draft_release_notes`, `draft_portal_reply`) run through the AI budget meter and always wait for human approval. Deterministic Tier-1 rules and the Dry-Run Simulator run 100% with AI off.

## 2. Gaps Addressed Over Wave 13 Slice 3

Wave 13 Slice 3 shipped the database schema, worker, and an initial modal (`apps/app/src/components/project-automations-dialog.tsx`), but left 5 high-impact UX and operational gaps:
1. The builder UI only supports **1 condition** and **1 action**, hiding the backend's support for up to **10 AND-chained conditions** and **5 chained actions**.
2. Users cannot **edit** an existing rule (only create, toggle, or delete).
3. There is no **1-click SME starter template gallery** for zero-setup onboarding.
4. There is no **Dry-Run Simulator** to test a rule against real open project tasks before enabling it.
5. Automations are tucked inside a dialog button instead of being a first-class configurable **Project tab (`Tự động hóa`)** alongside `Công việc / Chu kỳ / Cột mốc / Chế độ xem / Tài liệu`.

## 3. Delivery Plan (2 Vertical Slices, Zero New SQL Tables)

### Slice 1: Visual Multi-Step Rule Builder, Rule Editing & 1-Click SME Template Gallery

- **Files:** `apps/app/src/components/project-automation-studio.tsx` (new reusable studio component), `apps/app/src/lib/project-automation-templates.ts` (new 6-template gallery + rule payload builders), `apps/app/src/components/project-automations-dialog.tsx` (wraps `ProjectAutomationStudio`, preserving all Wave 13 selectors and tests), `apps/app/src/i18n/messages/vi.ts`, `apps/app/src/i18n/messages/en.ts`, `apps/app/test/projects-wave15a-slice1.test.tsx`.
- **Capabilities:**
  - **Multi-condition builder (0 to 10 AND conditions):** Add/remove condition rows for any `PROJECT_AUTOMATION_CONDITION_FIELDS` + `PROJECT_AUTOMATION_CONDITION_OPS` (including custom fields).
  - **Multi-action builder (1 to 5 chained actions):** Add/remove/reorder action rows mixing Tier-1 deterministic actions and Tier-2 Vy/approval actions, with clear Tier-1 (auto) vs Tier-2 (approval required) badges.
  - **In-place rule editing:** Edit button on each existing rule loads its full name, description, trigger, conditions, and actions into the builder and saves via `projects.automation.update`.
  - **6 curated 1-click SME & Software starter templates:**
    1. Auto-move to `Xong` when GitHub PR merges (`github.pr_merged` -> `set_status: done`).
    2. Auto-complete parent task when all subtasks finish (`task.subtasks_all_done` -> `set_status: done` + notify project owner).
    3. Escalate overdue tasks to project owner (`task.overdue` -> `notify: project_owner`).
    4. Vy auto-triage incoming requests (`triage.received` -> `vy: triage_suggest` Tier-2 proposal).
    5. Urgent bug alert (`task.created` where `issue_type = bug` and `priority = urgent` -> `notify: project_owner`).
    6. Vy draft release notes on cycle completion (`cycle.completed` -> `vy: draft_release_notes` Tier-2 proposal).
  - **Vy natural-language rule authoring -> Builder handoff:** "Load into builder" button lets the user inspect and tweak a Vy-drafted multi-condition/multi-action rule before creating it (while keeping 1-click Create intact).
- **Acceptance Criteria:**
  - Users can create and edit rules with >= 2 conditions and >= 2 chained actions, persisted via existing `projects.automation.create` / `projects.automation.update`.
  - Clicking any of the 6 starter templates pre-wires real project columns/owner/labels and installs or loads cleanly in 1 click.
  - Existing Wave 13 E2E (`e2e/tests/projects-wave13-slice3-automations.spec.ts`) and unit tests pass without regressions.
  - Full Vietnamese diacritics in `vi.ts`, matching `en.ts`, 44px mobile touch targets, WCAG 2.2 AA contrast.

### Slice 2: Read-Only Dry-Run Rule Simulator & Dedicated `Tự động hóa` Project Tab

- **Files:** `packages/kernel-contract/src/projects-automations.ts` (add `zProjectAutomationSimulateInput` / `zProjectAutomationSimulateResult`), `modules/projects/src/automations.ts` (add read-only `projects.automation.simulate` query reusing the exact condition evaluator against up to 50 open project tasks with zero DB writes), `apps/kernel/src/routes/projects.ts` (expose `projects.automation.simulate` read query), `apps/app/src/lib/project-nav-prefs.ts` & `apps/app/src/routes/projects.tsx` & `apps/app/src/components/project-automation-studio.tsx` (promote `automations` as a configurable Project tab in `Tùy chỉnh điều hướng` + Dry-Run button and preview panel), `apps/app/src/i18n/messages/vi.ts`, `apps/app/src/i18n/messages/en.ts`, unit & DB tests.
- **Capabilities:**
  - **Read-only Dry-Run Simulator (`projects.automation.simulate`):** Evaluates a candidate rule (unsaved draft or saved rule) against up to 50 real open tasks in the current project inside a read-only tenant/RLS query. Returns total evaluated count, matched tasks (ID, key, title, status, priority), and human-readable preview of which Tier-1 actions would apply and which Tier-2 proposals would be queued. Zero writes, zero notifications, zero AI calls.
  - **Dedicated `Tự động hóa` Project Tab:** First-class tab in the 1-line Project header (configurable in Plane-style `Tùy chỉnh điều hướng`) showing live pending-proposal count badge, full-width `ProjectAutomationStudio`, and filterable Run Log & Approval Inbox.
- **Acceptance Criteria:**
  - Running Dry-Run on a draft or existing rule returns accurate matched tasks and action previews with zero database writes or side effects (verified by DB test + RLS isolation check).
  - `Tự động hóa` opens cleanly as a full-width Project tab and toggles in `Tùy chỉnh điều hướng` (while keeping the existing overflow menu trigger working).
  - Works 100% with AI off; 44px mobile targets and WCAG 2.2 AA preserved; CI green.
