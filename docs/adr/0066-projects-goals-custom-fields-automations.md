# 0066. Projects Pro (Wave 13): Unified Goals/OKR Bridge, Project Custom Fields, and 2-Tier AI-Friendly Automation

- Status: **Accepted** (owner JOY approved decisions `D-1`, `D-2`, `D-3` as `Option A` on `2026-12-05 18:38+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7437356627) for [projects-pro-goals-fields-automations.md](../plan/projects-pro-goals-fields-automations.md) and [#6617](https://github.com/DOS/Ludy/issues/6617)).
- Date: 2026-12-05
- Deciders: owner (JOY) approving `Option A` on `D-1` (Unified Goals/OKR Bridge + Org Toggle), `D-2` (Per-Project Custom Fields), and `D-3` (2-Tier Automation Engine + NL Drafting + Proposal/MCP Wake Model).
- Issues: [#6617](https://github.com/DOS/Ludy/issues/6617) (`Step 0` [#6618](https://github.com/DOS/Ludy/issues/6618), `Slice 1` [#6619](https://github.com/DOS/Ludy/issues/6619), `Slice 2` [#6620](https://github.com/DOS/Ludy/issues/6620), `Slice 3` [#6621](https://github.com/DOS/Ludy/issues/6621)).
- Builds on: [ADR-0018](0018-untrusted-content.md), [ADR-0029](0029-agents-positions-and-org-chart.md), [ADR-0031](0031-module-enablement.md), [ADR-0048](0048-projects-on-kernel-tasks.md), [ADR-0049](0049-member-scoped-vy.md), [ADR-0051](0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), [ADR-0053](0053-per-org-app-enablement.md), [ADR-0054](0054-rebrand-internal-crove-identifiers-to-ludy.md), [ADR-0056](0056-projects-v2-cycles-columns-dependencies-privacy.md), [ADR-0060](0060-projects-github-issue-pr-sync.md), [ADR-0064](0064-projects-software-issue-core-hierarchy.md), [ADR-0065](0065-projects-software-delivery-pro.md), [DESIGN.md](../../DESIGN.md), and [scope.md](../product/scope.md).
- Plan: [projects-pro-goals-fields-automations.md](../plan/projects-pro-goals-fields-automations.md) (Vietnamese owner summary: [projects-pro-goals-fields-automations.vi.md](../plan/projects-pro-goals-fields-automations.vi.md)).

## Context and problem statement

With Wave 11 (`ADR-0064`) and Wave 12 (`ADR-0065`) complete on `dev`, Ludy Projects provides a Linear-like delivery core (`Project -> Milestone / Cycle -> Issue -> Sub-issue`) plus project saved views, bulk edits, sprint analytics, and GitHub sync. Comparing Ludy Projects against Linear (Initiatives, Triage Intelligence, Loops/Agents), Plane (Work Item Custom Fields, `@Agent` runs), and Jira Software + Rovo (Goals, Custom Fields, Natural-Language Automation + Rovo Agents) identifies three remaining strategic gaps for small engineering and delivery SMEs:

1. **Top-down Strategic Alignment (`D-1`):** `modules/hr` already implements Company/Department/Individual OKRs (`ludy_hr.okr_objective`, `okr_key_result`) with `project_tasks` tracking, yet Projects itself lacks a `Goal` layer above Projects/Milestones and an opt-in org toggle so teams can unify strategy (`Goal -> Project -> Milestone -> Issue`) or keep it off when unnecessary.
2. **Structured Domain Metadata (`D-2`):** Teams lack project-specific Custom Fields (`Environment`, `Release`, `Customer Tier`, `Estimated Cost`) usable inside Kanban/List views, Saved Views, Bulk Actions, Automations, and opt-in Client Portals.
3. **Modern AI-Friendly Automation (`D-3`):** Teams have no deterministic `When -> If -> Then` project automation rules and no unified bridge between low-cost rule triggers, `Vy` natural-language rule drafting, `@Vy` AI suggestion steps, human-approved proposals, and ID-only external MCP coding-agent wakeups.

## Decision options

### D1. Unified Goals / OKR Bridge & Org Toggle (`D-1`)

- **Option A (Recommended): Contract-bridged `ludy_projects.project_goal` + `project_goal_link` gated by opt-in `projects_goals_enabled` toggle (`false` default).**
  - Solo founders and micro-SMEs see zero extra hierarchy until enabled.
  - When enabled, Goals live in `ludy_projects` (standalone even when HR is off) and optionally reference `hr_okr_objective_id` / `hr_okr_key_result_id` checked exclusively via contract queries (`hr.okr.*`, zero cross-module SQL joins).
  - Rollups compute under caller `project_visibility` RLS (`#2604`) so private project stats never leak.
- **Option B:** Move all OKRs out of `ludy_hr` into `ludy_kernel`. Rejected because HR OKRs carry legal-entity/employee/department permissions and PDPL scopes coupled to HR (`hr.okr.*`), which would bloat `ludy_kernel` (`shared-core`).

### D2. Per-Project Custom Fields (`D-2`)

- **Option A (Recommended): Per-project normalized `project_custom_field` (max 15 active/project) + typed `project_task_field_value` (`text`, `number`, `money`, `date`, `select`, `multi_select`, `url`, `checkbox`).**
  - Avoids global schema-admin sprawl (Jira bottleneck) while supporting exact numeric/money arithmetic (`NUMERIC(18,4)` + `decimal.js`), safe `http/https` URL validation, saved-view filtering, bulk updates, card visibility (`show_on_card = false` default), and explicit portal exposure (`show_in_portal = false` default).
- **Option B:** Unstructured `jsonb` blob directly on `ludy_kernel.task`. Rejected because adding arbitrary mutable columns to `ludy_kernel.task` pollutes `shared-core`, weakens `#2604` `project_visibility` RLS granularity, and prevents clean SQL indexing and type validation.

### D3. 2-Tier AI-Friendly Automation Engine (`D-3`)

- **Option A (Recommended): Deterministic Tier 1 Rules + Metered `Vy` NL Drafter + Proposal-Gated Tier 2 AI Steps & ID-Only MCP Wake.**
  - **Tier 1:** Bounded `project_automation_rule` (max 25/project) with fixed events, JSON conditions, deterministic actions, recursion limit `depth <= 2`, idempotent `project_automation_run` audit log, and `TASK_CHECKED_OUT` lock respect. Runs at 0 AI tokens even with AI switched off.
  - **`Vy` NL Rule Drafting (`projects.automation.draft_rule`):** Metered under `'projects'`, `tools: []`, `ADR-0018` fenced; translates Vietnamese/English sentences into deterministic JSON drafts requiring human Save.
  - **Tier 2 (`@Vy` & MCP):** Non-destructive AI steps (`triage_suggest`, `summarize_thread`, `draft_subtasks`, `draft_release_notes`, `draft_portal_reply`) produce `Đề xuất` (`tainted = true`) drafts; sensitive/external actions (`send_portal_reply`, `bulk_edit`, `change_committed_due_date`) queue in `project_automation_proposal` for 1-click human approval. External coding-agent wakes emit IDs/enums/timestamps only (`engage-wake` / `mcp_wake_body_ok` pattern).
- **Option B:** Allow autonomous AI agents to execute arbitrary rule mutations and external replies silently without human proposals. Rejected: violates Ludy owner policy ("humans approve money, messages, and external commitments") and `ADR-0018` untrusted content rules.

## Consequences

- **Positive:** Gives SMEs and software teams an end-to-end modern stack (`Goals -> Projects -> Milestones/Cycles -> Issues -> Custom Fields -> 2-Tier Automations & AI Agents`) comparable to Linear, Plane, and Jira Rovo while staying zero-setup for solo users and preserving `ADR-0018`, `ADR-0029`, `#2604`, `#285`, and `decimal.js` money guarantees.
- **Trade-offs & Mitigations:** Custom field schemas are per-project (max 15 active) rather than org-global templates initially to avoid Jira-style configuration overhead; org-level field templates can be layered later if SMEs request them. Slice 1 and Slice 3 touch `ludy_kernel.org_purge` (and optional wake enum registration), requiring Platform PO `shared-core` review during implementation.
