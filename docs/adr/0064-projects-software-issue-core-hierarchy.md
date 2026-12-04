# 0064. Projects software issue core and hierarchy: priority, issue types, per-project labels, milestones, 1-level sub-issues, templates, isolated attachments, and Vy triage

- Status: **Accepted** (owner JOY approved decisions `D-1` to `D-4` as `Option A` on `2026-12-04`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7397351483) and [#6290 comment](https://github.com/DOS/Ludy/issues/6290#issuecomment-7397351583) for [projects-software-core.md](../plan/projects-software-core.md) and [#6290](https://github.com/DOS/Ludy/issues/6290)).
- Date: 2026-12-03 (Accepted 2026-12-04)
- Deciders: owner (JOY) approving Option A on hierarchy isolation & 1-level cap (`D-1`), per-project zero-setup metadata scope (`D-2`), template/attachment storage isolation & portal non-leakage (`D-3`), and phased delivery + Vy triage role (`D-4`).
- Builds on: [ADR-0018](0018-untrusted-content.md) (untrusted content & taint fencing), [ADR-0029](0029-agents-positions-and-org-chart.md) (org-chart agents, task leases, `#285` agent write guard, `parent_task_id` delegation chains), [ADR-0031](0031-module-enablement.md) (module enablement & `dependsOn: ['kernel']`), [ADR-0037](0037-private-notes-and-todos.md) (isolated attachment pattern `#3561` & PDPL erasure), [ADR-0048](0048-projects-on-kernel-tasks.md) (Projects on kernel tasks), [ADR-0049](0049-member-scoped-vy.md) (member-scoped Vy & `briefing_sealed_closed`), [ADR-0053](0053-per-org-app-enablement.md) (`org_app_on` & app entitlement gates), [ADR-0054](0054-rebrand-internal-crove-identifiers-to-ludy.md) (`ludy_kernel` & `ludy_projects`), [ADR-0056](0056-projects-v2-cycles-columns-dependencies-privacy.md) (private projects `#2604` & `le_scope` parity), [ADR-0058](0058-projects-omnichannel-signals-and-triage.md) (triage allowlisting & `<<< >>>` fencing), [ADR-0060](0060-projects-github-issue-pr-sync.md) (GitHub Issue/PR sync compatibility), [ADR-0061](0061-projects-workload-and-capacity.md) (Projects Step 0 / Slice governance), [ADR-0062](0062-projects-client-portal-links.md) (Client Portals per-task allowlist isolation), [DESIGN.md](../../DESIGN.md) (Section 1.1), and [scope.md](../product/scope.md).
- Plan: [projects-software-core.md](../plan/projects-software-core.md) (Vietnamese owner summary: [projects-software-core.vi.md](../plan/projects-software-core.vi.md)); cross-referenced in [projects.md](../plan/projects.md) and [projects-v2.md](../plan/projects-v2.md).
- Issues: [#6290](https://github.com/DOS/Ludy/issues/6290) (Phase 0 Plan & ADR-0064; `Step 0` Invariants [#6338](https://github.com/DOS/Ludy/issues/6338), `Slice 1` Priority, Issue Type, Labels & Milestones [#6339](https://github.com/DOS/Ludy/issues/6339), `Slice 2` Sub-issues, Templates & Task Attachments [#6340](https://github.com/DOS/Ludy/issues/6340), and `Slice 3` Metered Vy Triage [#6341](https://github.com/DOS/Ludy/issues/6341)).

## Context and problem statement

Ludy Teamwork (`modules/projects`, schema `ludy_projects`) already provides Kanban boards, Cycles & Story points (`#4361`), Custom Columns (`#2605`), Task Dependencies (`#2601`), Private Projects (`#2604`), Gantt/Timeline (`#2599`), Lean Time Tracking (`#2600`), GitHub Sync (`#5771`), Workload (`#2602`), Public Roadmap & Triage (`#4397`, `#4490`), and Client Portals (`#2603`). For Vietnamese OPCs and 1 to 30 person SME product teams comparing Ludy against Jira Software and Linear, seven core issue-tracking capabilities remain missing inside projects: `Priority`, `Issue Type`, `Labels`, `Milestones / Epics`, `Real Sub-issues`, `Issue Templates`, `Task Attachments`, and `Vy` issue triage & duplicate suggestions.

Extending Ludy Projects with these capabilities introduces six architectural and security hazards that must be prevented by design before any migration or code lands:

1. **Kernel task pollution & agent delegation corruption (`ADR-0029`, `ADR-0048`):** Altering `ludy_kernel.task` violates module boundaries, and reusing `ludy_kernel.task.parent_task_id` for human sub-issues would corrupt `humanRoot` (`packages/kernel/src/agents.ts`) and `causal_chain` / `reporting_line` checks (`packages/kernel/src/approval.ts`), while allowing cross-project references across `#2604` private projects.
2. **OPC setup friction (`scope.md`):** Requiring priority, issue type, labels, milestones, or templates when creating a project or task breaks Ludy's zero-setup solo-founder default.
3. **Cross-project `#2604` & `le_scope` leaks:** Sharing labels, milestones, templates, sub-issue rollup counts, or attachments across projects or bypassing `ludy_kernel.task` `le_scope` would leak private-project existence or hidden legal-entity task counts.
4. **Shared `ludy_kernel.file` SHA-256 oracle & active-content XSS on attachments:** Content-addressed `org/<org_id>/<sha256>` keys leak file existence across tasks/notes, and inline serving of active markup (`SVG`, `HTML`, `XML`) creates stored XSS risks.
5. **External surface leakage (`#2603`, `#4397`, `#5771`):** Internal issue metadata, attachments, or child sub-issues must never leak onto Client Portals (even when a parent task is allowlisted in `portal_task`), Public Roadmaps, or GitHub Sync.
6. **Two-step invariant safety:** All 6 new `ludy_projects.*` tables must land in `Step 0` (`PENDING_TABLES`, `ROW_FACTORIES`, `MACHINERY`, `PENDING_BRIEFING_SEALED_CLOSED_POLICIES`) before migrations run so `.github/workflows/protected.yml` (`Invariant suite (from base)`) stays green.

## Decision drivers

- **Zero DDL on `ludy_kernel.task` and zero change to `dependsOn: ['kernel']`:** Keep every Wave 11 schema addition inside `ludy_projects.*` (`ADR-0031`, `ADR-0048`).
- **Strict isolation of `parent_project_task_id` from `ludy_kernel.task.parent_task_id`:** Preserve `ADR-0029` delegation/escalation semantics (`humanRoot`, `approval.ts`) and guarantee same-org + same-project sub-issue integrity via composite foreign keys.
- **Reuse proven Ludy attachment & AI safety primitives:** Mirror `ludy_notes.attachment` + `attachment_blob_doomed` (`#3561`, `ADR-0037`) for isolated `BlobStore` attachments (`projects/<org_id>/<attachment_id>`) and reuse `AI_FEATURES` `metered(...)` + `<<< >>>` fencing + strict UUID allowlist validation (`project-triage.ts`, `ADR-0018`).
- **100% AI-off deterministic parity & zero-setup defaults:** Every table and picker defaults cleanly so projects work out of the box with zero configuration and zero LLM calls.

## Decision

### D1. Zero DDL on `ludy_kernel.task` and `ludy_projects.project_task` extensions (`D-1`, `D-2`)

- `ludy_kernel.task` remains completely unchanged.
- `ludy_projects.project_task` adds across Slice 1 and Slice 2:
  - `priority text NOT NULL DEFAULT 'none' CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent'))`
  - `issue_type text NOT NULL DEFAULT 'task' CHECK (issue_type IN ('task', 'bug', 'feature', 'improvement'))`
  - `milestone_id uuid NULL` with composite FK `(org_id, project_id, milestone_id) REFERENCES ludy_projects.project_milestone (org_id, project_id, id) ON DELETE SET NULL (milestone_id)` and supporting partial btree index `WHERE milestone_id IS NOT NULL` (`conformance.db.test.ts` `fk-index`).
  - `parent_project_task_id uuid NULL` with composite FK `(org_id, project_id, parent_project_task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id) ON DELETE SET NULL (parent_project_task_id)`, `CHECK (parent_project_task_id IS DISTINCT FROM id)`, supporting partial btree index `WHERE parent_project_task_id IS NOT NULL`, and `CONSTRAINT project_task_org_project_id_uq UNIQUE (org_id, project_id, id)` (plus `UNIQUE (org_id, project_id, id, task_id)` in Slice 2).
- **1-level hierarchy & `le_scope`-safe rollups (`D-1`):**
  - Enforced by `FOR UPDATE` row lock in `Runtime.execute()` AND a `BEFORE INSERT OR UPDATE OF parent_project_task_id, project_id` trigger (`SET search_path = pg_catalog, pg_temp`): a task with `parent_project_task_id IS NOT NULL` cannot be referenced as a parent, a task that already has children cannot receive a `parent_project_task_id`, and each parent caps at `100` sub-issues.
  - `subIssueCount` and `subIssueDoneCount` are computed strictly by joining `ludy_kernel.task` under the caller's `ludy_tenant` context (`le_scope` + `private_project_scope`), never via cached counters or `SECURITY DEFINER` queries.

### D2. Per-project Labels, Milestones, and Issue Templates (`D-2`, `D-3`)

- **`ludy_projects.project_label` & `ludy_projects.project_task_label` (Slice 1):**
  - Per-project labels capped at `50` per project, unique on `(org_id, project_id, pg_catalog.lower(name))`, `color_token` restricted by `CHECK` constraint to `@ludy/ui` semantic tokens (`'neutral'`, `'primary'`, `'warning'`, `'proposal'`, `'success'`, `'destructive'`, `'label-red'`, `'label-orange'`, `'label-yellow'`, `'label-green'`, `'label-teal'`, `'label-blue'`, `'label-purple'`, `'label-pink'`, passing `tools/ui-colors.mjs` with zero hex/palette literals).
  - `project_task_label` enforces composite FKs on `(org_id, project_id, project_task_id)` and `(org_id, project_id, label_id)` (`ON DELETE CASCADE`), `UNIQUE (org_id, project_task_id, label_id)`, supporting btree indexes on every FK, and a `10` labels-per-task cap.
- **`ludy_projects.project_milestone` (Slice 1):**
  - Per-project milestones (`status IN ('open', 'completed', 'archived')`, `target_on date`, `sort_key`), capped at `50` non-archived milestones per project, with unique active names per project and `le_scope`-safe progress rollups.
- **`ludy_projects.project_issue_template` (Slice 2):**
  - Per-project templates capped at `20` per project (`issue_type`, `default_priority`, `default_label_ids uuid[]` capped `<= 10`, `title_prefix`, `body_template`, `sort_key`), validating every `default_label_id` against `(org_id, project_id)` in `project_label` (with delete-cleanup trigger + read intersection). Applying fills client/command defaults with zero hidden execution.

### D3. Isolated Task Attachments (`task_attachment` + `MACHINERY` `task_attachment_blob_cleanup`, `D-3`)

- Mirror `ludy_notes.attachment` (`modules/notes/src/attachments.ts`, `apps/kernel/src/note-attachments.ts`, `#3561`, `ADR-0037`):
  - `ludy_projects.task_attachment` stores metadata (`size_bytes` `<= 26,214,400`, `sha256`, `content_type`, sanitized `filename`, `storage_key = 'projects/' || org_id::text || '/' || id::text`), composite FK `(org_id, project_id, project_task_id, task_id)` to `project_task`, max `20` attachments per task, and NEVER touches `ludy_kernel.file`.
  - `packages/kernel-runtime/src/storage.ts` (`shared-core`) adds `projectTaskAttachmentKey(orgId, attachmentId)` and admits `projects/[0-9a-f-]{36}/[0-9a-f-]{36}` in `KEY_PATTERN`.
  - `POST /api/projects/:projectId/tasks/:projectTaskId/attachments` and `GET /api/projects/attachments/:id` (`apps/kernel/src/http.ts`, `shared-core`; extension tokens refused `403` in `route-coverage.test.ts`) enforce `authenticate()`, `uploadSlot` concurrency/rate limit, `projects` app entitlement, `readBoundedStream` (`<= 25 MiB`), magic-byte MIME sniffing, atomic `BlobStore.delete` rollback on DB/command failure, `readVerified` integrity check on download, **`Content-Disposition: attachment`**, `X-Content-Type-Options: nosniff`, strict sandbox CSP, `private, no-store`, and `no-referrer`.
  - `ludy_projects.task_attachment_blob_cleanup` is a `MACHINERY` table (`org_id`, `id`, `storage_key` unique, `queued_at`, `not_before`, `claimed_until`, `attempts`, with supporting `(not_before, claimed_until)` worker polling index; RLS enabled, `#285` `agent_write_guard_install`, zero login role grants). An `AFTER DELETE ON task_attachment` `SECURITY DEFINER` trigger enqueues doomed keys across manual deletes, task detachment/deletion, and project cascades for lease-based async worker cleanup (`task_attachment_blob_claim` / `task_attachment_blob_done`, `ludy_worker` only).

### D4. RLS, `#2604` privacy, `org_purge`, offboarding, PDPL, and external surface non-leakage

- All 5 tenant tables (`project_label`, `project_task_label`, `project_milestone`, `project_issue_template`, `task_attachment`) apply `ludy_kernel.apply_tenant_rls`, `briefing_sealed_closed`, `RESTRICTIVE project_visibility` (`#2604`), and `RESTRICTIVE SELECT ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'))` (`MEMBER_VY_READS = 'false'`), plus `ludy_kernel.task` `le_scope` enforcement on `task_attachment` and task-scoped writes.
- `ludy_kernel.org_purge` (`shared-core`) deletes Wave 11 child tables before `project_task` and `project` and collects all `projects/<org_id>/%` keys from `task_attachment` and `task_attachment_blob_cleanup` into `blob_keys`.
- `packages/kernel/src/offboarding.ts` exports the 5 tenant tables (`omit: []`; `task_attachment_blob_cleanup` stays out as `MACHINERY`); `packages/kernel/src/personal-data.ts` registers all PII text/filename columns (`free_text`, `erase`); `modules/projects/src/manifest.ts` keeps `dependsOn: ['kernel']`.
- `#2603` Client Portals (`portal_link_view`), `#4397` Public Roadmap, and `#5771` GitHub Sync never expose priority, issue type, labels, milestones, templates, sub-issue parent links, or task attachments; allowlisting a parent task in `portal_task` never auto-exposes its child sub-issues.

### D5. Metered `Vy` issue triage & duplicate suggestions (`projects.issue_triage_suggest`, `D-4`)

- Register `'projects.issue_triage_suggest': 'projects'` in `AI_FEATURES` (`packages/agent/src/meter.ts`), invoked only on explicit human click (`withAiScope` + `metered(...)` outside DB tx, `tools: []`).
- Deterministically pre-filters up to `30` open visible tasks in the same project (ordered by `t.updated_at DESC, pt.task_id ASC`, respecting `project_visibility` + `le_scope`) and project labels (`name ASC, id ASC`); wraps tainted inputs in `<<< >>>` `fenced(...)` delimiters (`ADR-0018`); strictly validates returned `labelIds` and `possibleDuplicateTaskIds` against caller-supplied allowlists (`UNKNOWN_ID` fail closed) plus `draftFiguresOutside`, `draftLinksOutside`, and `injection-guards.ts`.
- Requires human `"Áp dụng"` click via `Runtime.execute()`, with 100% AI-off parity.

### D6. Four-PR delivery sequence (`Step 0` -> `Slice 1` -> `Slice 2` -> `Slice 3`, `D-4`)

1. **Step 0 ([#6338](https://github.com/DOS/Ludy/issues/6338) - Invariants):** Flip plan & `ADR-0064` to `Accepted`; register all 6 new tables (`task_attachment_blob_cleanup` in `MACHINERY`) in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`, `MEMBER_VY_READS` `'false'` for the 5 tenant tables) and `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`).
2. **Slice 1 ([#6339](https://github.com/DOS/Ludy/issues/6339)):** `project_task.{priority,issue_type,milestone_id}`, `project_milestone`, `project_label`, `project_task_label`, `org_purge` (`shared-core`), `offboarding.ts`, `personal-data.ts`, `manifest.ts`, `check-unions.db.test.ts`, `projects-private.db.test.ts`, Board/List/Filter UI (`line:frontend`).
3. **Slice 2 ([#6340](https://github.com/DOS/Ludy/issues/6340)):** `project_task.parent_project_task_id` + 1-level cap trigger, `project_issue_template`, `task_attachment`, `task_attachment_blob_cleanup` (`MACHINERY`), `storage.ts` + `http.ts` + `org_purge` (`shared-core`), worker blob sweep, portal non-leakage & `projects-private` tests, Sub-issues/Templates/Attachments UI (`line:frontend`).
4. **Slice 3 ([#6341](https://github.com/DOS/Ludy/issues/6341)):** Metered `Vy` `projects.issue_triage_suggest` (`AI_FEATURES`, allowlist & injection tests, `"Áp dụng"` proposal UI, 100% AI-off parity).

## Consequences

- **Good:** Closes the core Jira Software and Linear PM gaps for Vietnamese OPCs and SMEs while keeping solo-founder project creation zero-setup (`priority = 'none'`, `issue_type = 'task'`, 0 required labels/milestones/templates).
- **Good:** Keeps `ludy_kernel.task` completely free of Projects DDL and isolates sub-issues from `ludy_kernel.task.parent_task_id`, protecting `ADR-0029` agent delegation, `humanRoot`, and `approval.ts` invariants while preventing cross-project `#2604` leaks at the FK level.
- **Good:** Reuses Ludy's proven isolated `BlobStore` pattern (`#3561`) and `Vy` allowlist/fencing pattern (`#4493`), keeping Client Portals (`#2603`), Public Roadmap (`#4397`), and GitHub Sync (`#5771`) clean of internal leakage.
- **Bad / Cost:** Requires Step 0 invariant registration for 6 tables plus `shared-core` Platform PO review on `ludy_kernel.org_purge` (Slice 1 & Slice 2), `packages/kernel-runtime/src/storage.ts` (Slice 2), and `apps/kernel/src/http.ts` (Slice 2), as well as Line PO security reviews on protected-path PRs.
- **Neutral:** Sub-issues cap at 1 level (`Issue -> Sub-issue`) and task attachments stay strictly internal; if pilot users later request opt-in sharing of attachments or GitHub label/milestone mapping, each will go through a separate ADR decision.

## Alternatives considered

1. **Storing sub-issues on `ludy_kernel.task.parent_task_id` (`ADR-0029`):** Rejected (`D-1`). Conflates human issue decomposition with AI agent delegation/escalation (`humanRoot` / `P07` / `causal_chain`), forces kernel DDL (`ADR-0048`), and lacks same-project FK isolation (`#2604`).
2. **Unlimited multi-level task hierarchy (`Epic -> Story -> Sub-task -> Sub-sub-task`):** Rejected (`D-1`, `scope.md`). Adds recursive query complexity, cycle-check overhead, and nested UI clutter unsuitable for 1 to 30 person SMEs; 1-level sub-issues plus flat Milestones/Epics cover the job cleanly.
3. **Org-global labels/milestones across all projects:** Rejected (`D-2`). Risks leaking confidential `#2604` private-project terminology or roadmap milestones to non-members and forces central taxonomy admin.
4. **Using `ludy_kernel.file` (`org/<org_id>/<sha256>`) for task attachments or auto-exposing child sub-issues on `#2603` Client Portals:** Rejected (`D-3`). Content-addressed `ludy_kernel.file` keys create `sha256` existence oracles across modules/projects and complicate cascade deletion; auto-exposing child sub-issues on Client Portals breaks the strict per-task allowlist guarantee of `ADR-0062`.
5. **Shipping all 6 tables, file uploads, and `Vy` triage in one PR:** Rejected (`D-4`). Splitting `Step 0 -> Slice 1 -> Slice 2 -> Slice 3` keeps security, `shared-core`, and `line:frontend` reviews focused and fast.

## Invariants & Security Checklist

- [ ] **Zero DDL on `ludy_kernel.task`:** Preserve `ADR-0031` (`dependsOn: ['kernel']`), `ADR-0048`, and `ludy_kernel.task.parent_task_id` (`agents.ts` `humanRoot`, `approval.ts` `causal_chain`).
- [ ] **Two-step Step 0 registration:** All 6 tables in `rls-matrix.db.test.ts` (`PENDING_TABLES`, `ROW_FACTORIES`; `task_attachment_blob_cleanup` in `MACHINERY`; 5 tenant tables in `MEMBER_VY_READS = 'false'`) and 5 tenant tables in `member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`) before migrations run.
- [ ] **Schema conformance (`conformance.db.test.ts`):** `org_id` + `PRIMARY KEY (org_id, id)`, composite FKs led by `org_id` with supporting btree indexes (`ON DELETE SET NULL (col)` on nullable FKs), `timestamptz`/`date` only, `SET search_path = pg_catalog, pg_temp` on all triggers/functions.
- [ ] **RLS & `#2604` / `le_scope` isolation:** `apply_tenant_rls`, `#285` `agent_write_guard`, `briefing_sealed_closed`, `RESTRICTIVE project_visibility`, `RESTRICTIVE SELECT (ctx_actor_type() IN ('user', 'system'))`, `le_scope` enforcement on `task_attachment` and sub-issue/milestone counts (`projects-private.db.test.ts`).
- [ ] **Attachment isolation & XSS defense:** `projects/<org_id>/<attachment_id>` keys only (never `ludy_kernel.file`), `<= 25 MiB`, max `20`/task, `readBoundedStream`, magic-byte sniffing, `uploadSlot`, atomic blob rollback, **`Content-Disposition: attachment`**, `X-Content-Type-Options: nosniff`, sandbox CSP, and cascade-safe `MACHINERY` `task_attachment_blob_cleanup` sweep.
- [ ] **External non-leakage:** `#2603` Client Portal (`portal_link_view`, `portal_task`), `#4397` Public Roadmap, and `#5771` GitHub Sync expose zero Wave 11 metadata/attachments and never auto-expose child sub-issues.
- [ ] **Lifecycle & PDPL:** `ludy_kernel.org_purge` (`shared-core`, including `blob_keys` for `projects/<org_id>/%`), `offboarding.ts` (`EXPORT_TABLES`), `personal-data.ts` (`free_text`, `erase`), `manifest.ts`, `check-unions.db.test.ts`, and `route-coverage.test.ts` extension closed-list assertions.
- [ ] **AI safety (`projects.issue_triage_suggest`):** `AI_FEATURES` `'projects'`, `withAiScope` + `metered(...)` outside DB tx, `tools: []`, `<<< >>>` fencing (`ADR-0018`), fail-closed `UNKNOWN_ID` allowlists (`<= 30` visible open tasks, project labels only), `draftFiguresOutside`/`draftLinksOutside`/injection guards, human `"Áp dụng"` confirmation, and 100% AI-off parity.
