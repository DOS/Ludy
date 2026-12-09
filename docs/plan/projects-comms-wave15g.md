# Projects & Notes Wave 15G: Async Project Comms (Channels, Threads, Messages & `@Vy` Digest)

Status: Approved by owner (2026-12-09)
Product Line: `line:projects` (Projects & Notes / Cộng tác)
Epic: `#7715` (Step 0: `#7716`, Slice 1: `#7717`, Slice 2: `#7718`, Slice 3: `#7719`)
Target Base: `dev` (promoted to `main` via periodic release batches)

## 1. OPC / SME & AI-First Gate

- **Fit:** Vietnamese OPCs and SMEs discuss deliverables, approvals, and blockers inside every active project weekly. Chat tools bury decisions in linear scrolls, while task comments split context across dozens of cards. Todoist Comms / Twist-style async channels and topic threads keep every project decision organized beside its board and tasks.
- **Smallest slice:** One person can open any project's Comms tab with zero setup. Each project provisions a default `#chung` channel automatically on first use, supports topic threads with 1-click message-to-task linking, and tracks per-member unread read cursors.
- **AI part named:** `@Vy` AI Thread Digest & Action-Task Extractor (`projects.comms_thread_digest`, registered in `packages/agent/src/meter.ts` under `app: 'projects'`) summarizes long threads into decisions, open questions, and candidate follow-up tasks. All user text is fenced with ADR-0018 `<<< >>>`, deterministic fallback runs with AI off or over budget, and a human explicitly approves before posting a digest or creating any task.

## 2. Data Model & Security Invariants

Four tenant tables in `ludy_projects`, all carrying `org_id`, `PRIMARY KEY (org_id, id)`, and `project_id` referencing `ludy_projects.project(org_id, id)` (`ON DELETE CASCADE`):

1. **`ludy_projects.project_comms_channel`**:
   - Columns: `org_id uuid`, `id uuid`, `project_id uuid`, `slug text`, `name text`, `description text DEFAULT ''`, `is_default boolean DEFAULT false`, `archived_at timestamptz NULL`, `created_by uuid`, `created_at timestamptz`, `updated_at timestamptz`.
   - Uniqueness: `UNIQUE (org_id, project_id, slug)`.
   - Access: `apply_tenant_rls`, `briefing_sealed_closed` (RESTRICTIVE FOR ALL), `#2604` `project_visibility` (RESTRICTIVE FOR ALL), `project_comms_channel_user_or_system_read` (`ctx_actor_type() IN ('user', 'system')`). Project members with writer role manage channels in visible projects.

2. **`ludy_projects.project_comms_thread`**:
   - Columns: `org_id uuid`, `id uuid`, `project_id uuid`, `channel_id uuid` (FK `(org_id, channel_id)` to `project_comms_channel`), `title text`, `status text DEFAULT 'open'` (`open | resolved`), `pinned boolean DEFAULT false`, `created_by uuid`, `last_message_at timestamptz`, `message_count integer DEFAULT 0`, `created_at timestamptz`, `updated_at timestamptz`.
   - Access: `apply_tenant_rls`, `briefing_sealed_closed`, `#2604` `project_visibility`, `project_comms_thread_user_or_system_read`.

3. **`ludy_projects.project_comms_message`**:
   - Columns: `org_id uuid`, `id uuid`, `project_id uuid`, `thread_id uuid` (FK `(org_id, thread_id)` to `project_comms_thread`), `author_user_id uuid`, `body text`, `linked_task_id uuid NULL` (FK `(org_id, linked_task_id)` to `ludy_kernel.task` ON DELETE SET NULL), `reactions jsonb DEFAULT '{}'::jsonb`, `edited_at timestamptz NULL`, `deleted_at timestamptz NULL`, `created_at timestamptz`, `updated_at timestamptz`.
   - Access: `apply_tenant_rls`, `briefing_sealed_closed`, `#2604` `project_visibility`, `project_comms_message_user_or_system_read`. Author or org owner/admin may edit or soft-delete message body; any project member may toggle reactions or create a linked task.

4. **`ludy_projects.project_comms_read`**:
   - Columns: `org_id uuid`, `id uuid`, `project_id uuid`, `thread_id uuid` (FK `(org_id, thread_id)` to `project_comms_thread`), `user_id uuid`, `last_read_at timestamptz`, `updated_at timestamptz`.
   - Uniqueness: `UNIQUE (org_id, thread_id, user_id)`.
   - Access: `apply_tenant_rls`, `briefing_sealed_closed`, `#2604` `project_visibility`, `project_comms_read_user_or_system_read`, plus user-owned write RLS (`user_id = ctx_user_id()`, or org owner/admin).

**Compliance & lifecycle:**
- `org_purge`: all 4 tables are purged cleanly on org deletion (via `project` cascade and explicit coverage).
- PDPL `personal-data`: message bodies, author references, and read cursors are covered by org/member erasure and export policies.
- `offboarding`: offboarded member read cursors are cleaned up and authored messages retain anonymized or tombstoned audit integrity per kernel offboarding rules.
- All state changes execute through `Runtime.execute()` (`packages/kernel-runtime`).

## 3. Delivery Plan

### Step 0 (`#7716`): Plan Doc & Invariant Pre-Registration
- **Migrations / Shared-core:** 0 migrations, 0 shared-core changes.
- Adds `docs/plan/projects-comms-wave15g.md`.
- Pre-registers the 4 `ludy_projects.project_comms_*` tables in `apps/kernel/test/invariant/rls-matrix.db.test.ts` (`PENDING_TABLES`, `MEMBER_VY_READS`, `USER_OR_SYSTEM_ONLY_READ_TABLES`, `USER_OWNED_WRITE_TABLES`, `USER_OR_SYSTEM_ONLY_REQUIRED_APP_OPS`, `ROW_FACTORIES`) and `apps/kernel/test/invariant/member-vy-background.db.test.ts` (`PENDING_BRIEFING_SEALED_CLOSED_POLICIES`) so Slice 1 passes `Invariant suite (from base)` cleanly.

### Slice 1 (`#7717`): Schema, RLS, `org_purge`, PDPL/Offboarding & Backend API
- Forward migration creating the 4 tables, indexes, RLS policies, `org_purge` / PDPL / offboarding hooks, and graduating the 4 tables out of pending lists in the invariant suite.
- Kernel contract + module commands/queries (`channels.list`, `threads.list`, `thread.detail`, `unread.summary`, `channel.create/archive`, `thread.create/update/mark_read`, `message.post/edit/delete/react/create_task`) plus `notifyMembers` bell notifications for mentions and replies.

### Slice 2 (`#7718`): Todoist Comms UI & Bell Notifications (0 `router.tsx` Edits)
- Project Comms tab inside existing Projects workspace (channel sidebar with default `#chung`, thread list with unread badges, thread detail drawer/pane, composer, emoji reactions, 1-click "Tạo việc từ tin nhắn", and bell notification deep-links) with zero edits to `apps/app/src/router.tsx`.
- Full Vietnamese (`vi.ts`) and English (`en.ts`) i18n, keyboard navigation, and 44 px mobile touch targets.

### Slice 3 (`#7719`): `@Vy` AI Thread Digest & Action-Task Extractor + Playwright E2E
- Registers metered `projects.comms_thread_digest` (`app: 'projects'`), ADR-0018 `<<< >>>` fencing, deterministic AI-off fallback, and human-approved digest posting / batch task creation.
- End-to-end Playwright coverage for channel creation, thread messaging, message-to-task linking, unread tracking, and `@Vy` digest approval flow.
