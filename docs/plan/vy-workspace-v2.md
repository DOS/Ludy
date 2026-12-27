# Vy Workspace v2: 3-Column AI Coworker Command Center (#13271)

- **Date:** 2026-12-27
- **Issue:** https://github.com/DOS/Ludy/issues/13271 (`priority:P1`, `line:frontend`, `web`)
- **Co-owners:** Frontend PO (3-column workspace shell, responsive `1440px`/`1280px`/`375px` UX, timeline drawer, inline cards) and Platform PO (kernel `member_coworker_thread` links, unified activity/timeline read contract, RLS and `org_purge` Step 0 invariants)
- **Status:** Owner direction approved on 2026-12-27; ready for Slice 1 and Slice 2 implementation upon spec merge
- **Related Docs:** [vy.md](./vy.md), [vy-chat-attachments.md](./vy-chat-attachments.md), [unified-calendar.md](./unified-calendar.md), [scope.md](../product/scope.md), [ADR-0018](../adr/0018-untrusted-content.md), [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md)

---

## 1. Product Goal, Benchmarks & OPC/SME AI-First Scope Gate

### 1.1 Why Upgrade `/$slug/vy` Now

The current Vy workspace ([apps/app/src/routes/vy-workspace.tsx](../../apps/app/src/routes/vy-workspace.tsx)) stacks a fixed `VyTodayBriefCard`, thread buttons inside `CoworkerChatPanel`, a boxed transcript log, a multi-row composer, and a basic right-hand `VyTasksRail` whose items open a blocking `VyTaskDetailDialog` modal (or jump straight out of `/$slug/vy` to another route). On standard laptop screens, chrome competes with the conversation, thread navigation clutters the chat header, and delegated jobs lack a continuous end-to-end view showing what Vy or an operational coworker already did, what draft needs approval, and how to steer the job further.

Hotfix `#13266` (`fix/13266-vy-chat-viewport`) lands first to deliver immediate viewport relief (controlled collapse on `VyTodayBriefCard`, compact composer padding, and taller chat area). **Vy Workspace v2** builds directly on `#13266` to turn `/$slug/vy` into a calm, high-throughput **3-column AI Coworker Command Center** in 4 shippable slices.

### 1.2 Benchmark Synthesis (Owner Decision 2026-12-27)

| Reference | Patterns Adopted for Ludy Vy v2 | Intentional Adaptation for Ludy OPC/SME |
| :--- | :--- | :--- |
| **Slackbot** | Collapsible left navigation for threads and quick shortcuts; inline 1-click connect cards when a required integration is missing; collapsible `"Đã dùng X công cụ"` tool-usage trace on assistant turns. | Connect cards wire only to Ludy's real consent/OAuth flows (Ludy MCP, Google Calendar, Gmail) and never store tokens in browser state. |
| **Lark DolaWork** | Calm 3-column shell with generous central stream; slim bottom pill composer; right-side structured `Outputs / Files` summary collecting drafts and files from workstreams. | Keep Ludy's `48px` Global Top Bar and `72px` AppRail intact; avoid deep enterprise nested workspace hierarchies. |
| **Claude Duet** | Daily brief surfaced calmly in-stream (or slim toggleable strip) with inline clickable task pills; right-hand `Tasks` rail grouped by urgency (`Cần bạn / Đang làm`, `Gợi ý` with 1-click `Bắt đầu`, `Hoàn thành`); right-side Task Detail Drawer with collapsible earlier steps, embedded draft/email approval preview, inline `Reply to task`, and topic `Channels`. | Every embedded draft preview is framed in Ludy's `ProposalSurface` (dashed border + coworker badge) and executes approvals strictly through `Runtime.execute()` (`kernel.proposal.approve` + step-up when R3). |
| **ChatGPT GLaDOS** | Right-hand `Activity` / `Files` rail highlighting `In progress (Needs attention)` and `Completed`; clicking an activity opens the task-scoped thread in center alongside a full vertical `Progress` timeline on the right from `Task started` through decision checkpoints to completion. | Keep all step timestamps, actor identities, and outcomes grounded in Postgres (`ludy_kernel.task`, `task_comment`, `proposal`, `activity`, `ai_run`) rather than ephemeral LLM text alone. |

### 1.3 Ludy OPC/SME & AI-First Gate

Checked against [AGENTS.md](../../AGENTS.md), [docs/product/scope.md](../product/scope.md), [DESIGN.md](../../DESIGN.md) §1.1, [ADR-0018](../adr/0018-untrusted-content.md), and [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md):

1. **Fit:** Serves a task every Vietnamese OPC founder, shop owner, manager, and SME accountant performs daily and weekly: reviewing what needs attention today, delegating follow-ups, checking delegated job progress, and approving drafted money/message/spend proposals in one calm hub. Enterprise features (multi-org agency consoles, custom RBAC workflow builders, SSO directory admin) stay out of scope.
2. **Smallest useful slice:** A single person opens `/$slug/vy` with zero setup and immediately sees their threads, daily priorities, open tasks, and pending approvals using default org settings.
3. **AI part named (`Vy` as single Q&A and task-dispatch coworker; AI-off safe):**
   - **Vy (`gm`)** is both a coworker and an assistant ("trợ lý") and remains the **ONLY** user-facing conversational Q&A and task-dispatch interface across all Ludy apps ([DESIGN.md](../../DESIGN.md) §1.1, [#1210](https://github.com/DOS/Ludy/issues/1210)). Users talk to Vy in the center stream and in task-scoped `Reply to task` threads; Vy coordinates and dispatches work to hired operational coworkers.
   - **Operational coworkers** (`Ly` finance/HR, `Dy` sales/CRM, `Uy` marketing/ads, `Ky` analytics, plus future operational roster additions such as `My` and `Ty`; names read strictly from `packages/kernel-contract/src/coworkers.ts` / `useCoworkerNames()`) are hired monthly operational workers, never assistants and never chatbots. They appear on right-rail items, timeline steps, and embedded proposals as read-only attribution (`CoworkerAttribution`) with **zero** `"Hỏi Ly"` / `"Hỏi Dy"` / `"Hỏi Uy"` buttons, **zero** separate coworker chat drawers, and **zero** coworker chat switchers.
   - **Budget & gateway boundary:** Per [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), Ludy builds no new in-kernel agent loop; Vy's conversational stream continues over the authenticated DOS Claw / external agent SSE relay (`apps/kernel/src/coworker-chat.ts`) with kill-switch checks, per-member OAuth binding, concurrency limits, and `AiMeter` guards (`guardAiMeter` / `withAiScope`).
   - **Tainted output & human approval:** Per [ADR-0018](../adr/0018-untrusted-content.md), all AI text and proposals remain tainted data rendered via `SafeChatMarkdown` and `ProposalSurface`. Deterministic checks decide validity, and a human explicitly approves every action that posts money, sends external messages, or spends budget.
   - **AI off:** When `aiOn === false`, `canUseVy === false`, budget is exhausted, or no external agent gateway is configured, the center chat degrades calmly (`coworker-chat-status`), while the left shortcuts, Today Brief strip, right-hand `Activity / Tasks` rail, task lifecycle timeline, and embedded proposal review/approval remain 100% functional deterministically.

---

## 2. Information Architecture & Responsive 3-Column Layout

`/$slug/vy` is already registered in `isFullBleedWorkspacePath` ([apps/app/src/lib/project-nav-prefs.ts](../../apps/app/src/lib/project-nav-prefs.ts)) and renders inside the shell's `48px` Global Top Bar and `72px` AppRail with no redundant secondary app menu (`app === null`).

### 2.1 Desktop Layout (`1440px` Wide)

```text
+----------------------------------------------------------------------------------------------------------+
| Global Top Bar (48px: Logo | [ Sidebar | Cmd+K Search | Vy | + Quick Create | Bell | Meter | Account)   |
+------+------------------+----------------------------------------------+---------------------------------+
| App  | Left Vy Sidebar  | Center Stream (flexible, min 520px)          | Right Panel (340-380px)         |
| Rail | (220-240px,      |                                              | Mode A: Activity / Tasks List   |
| 72px | collapsible)     | [Slim Today Strip: Chào anh (4) v | Tổng]  | [Hoạt động] [Đầu ra (S4)] [x]  |
|      |                  |                                              | [+ Giao việc cho Vy...        ] |
| [Vy] | [+ Trò chuyện]   | (Pure full-height conversation stream)       | [Tất cả | Cần bạn | Gợi ý | Xong|
| ---- |                  |                                              |                                 |
| Pin  | Lối tắt          |  [User bubble]                               | v Cần bạn / Đang làm · 3        |
| ---- | - Chờ duyệt (3)  |  "Kiểm tra hóa đơn nhà cung cấp tháng này"   |  * Duyệt 2 hóa đơn đầu vào      |
| [Tin]| - Lịch định kỳ   |                                              |    Ly · 24.500.000 d · Hôm nay  |
| [Cộn]| - Kết nối & MCP  |  [Vy reply - ProposalSurface dashed]         |  * Đang soát công nợ quá hạn    |
| [Tài]|                  |  > Đã dùng 2 công cụ (Slice 3)               |    Vy · Đang chạy · 2 phút trước|
| [CRM]| Đã ghim          |  Mình đã lọc 2 hóa đơn chờ duyệt từ Ly:      |                                 |
| [Mkt]| - Chốt sổ T12    |  [Chip: Duyệt HĐ #402 -> mở khung phải]      | v Gợi ý · 2                     |
| ...  |                  |  (Inline 1-click connect card if missing)    |  o Gửi nhắc lịch hẹn ngày mai   |
|      | Kênh việc (S4)   |                                              |    Dy · [Bắt đầu]               |
|      | - # Chốt sổ      |                                              |                                 |
|      | - # Bán hàng     |                                              | v Hoàn thành · 4                |
|      |                  |                                              |  v Đã gửi tóm tắt họp sáng      |
|      | Gần đây          |                                              |    Vy · 09:15                   |
|      | - Hỏi về thuế    +----------------------------------------------+                                 |
|      | - Báo giá khách  | [+] [Nhắn cho Vy... (1-line auto-grow pill)] |                                 |
|      |                  | [Send]                                       |                                 |
+------+------------------+----------------------------------------------+---------------------------------+
```

When the user clicks any Activity / Task row in the Right Panel, the Right Panel transitions smoothly (GPU-composited `transform`/`opacity` with `prefers-reduced-motion` instant fallback, zero blocking modal) from **Mode A (List)** to **Mode B (Lifecycle Timeline Drawer)** while optionally highlighting or focusing the linked thread in the center stream:

```text
+--------------------------------------------------+
| Right Panel - Mode B: Lifecycle Timeline Drawer  |
+--------------------------------------------------+
| [< Quay lại]  [Chờ duyệt]  [Mở luồng chat]  [x] |
| Duyệt hóa đơn mua vào - Công ty ABC              |
| Phụ trách: Ly (Kế toán) · Hạn: Hôm nay           |
+--------------------------------------------------+
| TIẾN TRÌNH (Progress Timeline)                   |
|  v  Task started · 09:02                         |
|  >  2 bước trước đó (click to expand)            |
|  v  Ly đọc XML & đối chiếu MST · 09:03           |
|  *  Chờ bạn duyệt bút toán (Cần chú ý) · 09:04   |
|  o  Ghi sổ cái TT133 (Sau khi duyệt)             |
+--------------------------------------------------+
| ĐỀ XUẤT CẦN DUYỆT (ProposalSurface dashed)       |
|  Nợ 156 / Có 331 · 24.500.000 d                  |
|  Kiểm tra tự động: 5/5 đạt (MST hợp lệ)          |
|  [Duyệt & Ghi sổ]  [Sửa]  [Từ chối]  [Chi tiết]  |
+--------------------------------------------------+
| [+ Nhắn thêm cho việc này...            ] [Gửi]  |
+--------------------------------------------------+
```

### 2.2 Laptop / Compact Desktop (`1280px` Width)

At `1280px` (`lg` breakpoint, `1024px-1359px`), horizontal budget after the `72px` AppRail is `1208px`:
- **Default state:** Left Vy Sidebar (`220px`) + Center Stream (`>= 648px`) + Right Panel (`340px`).
- **Auto-collapse rule:** If the viewport is `< 1280px` (`1024px-1279px`) and both side panels are open, opening the Right Panel (or switching Right Panel to Mode B Detail) automatically collapses the Left Vy Sidebar to a slim top-left toggle button (`Mở danh sách hội thoại`) so the Center Stream never drops below `520px`.
- **User preference persistence:** Left sidebar open/collapsed state and Right panel open/collapsed state persist per user in `localStorage` (`ludy:vy:left-sidebar-open`, `ludy:vy:right-panel-open`) without affecting other orgs or screens.

### 2.3 Mobile Layout (`375px` Width)

```text
+-----------------------------------+
| Top Bar (48px)                    |
+-----------------------------------+
| [(=) Hội thoại] [Việc (3) ->]     |  <- Compact 44px Vy sub-bar (no horizontal overflow)
+-----------------------------------+
| [Chào anh (4) v]                  |  <- 1-line collapsed Today strip by default on mobile
+-----------------------------------+
|                                   |
|  Pure full-height Vy chat stream  |
|  (scrolls smoothly, no boxed      |
|   double-scroll container)        |
|                                   |
+-----------------------------------+
| [+] [Nhắn cho Vy...      ] [Gửi]  |  <- Sticky 1-line auto-growing pill composer (>= 44px)
+-----------------------------------+
```

Mobile interaction rules (`< lg`, verified at `375px` width):
1. **Default canvas:** Full-height Vy conversation stream + 1-line collapsed Today strip + sticky bottom pill composer. Zero split-screen cramped panes.
2. **Left Threads / Shortcuts Sheet:** Tapping `(=) Hội thoại` opens a left slide-over `Sheet` containing `+ Cuộc trò chuyện mới`, shortcuts, pinned threads, channels (Slice 4), and recent threads. Selecting a thread closes the sheet and restores focus cleanly.
3. **Right Activity / Tasks Sheet:** Tapping `Việc (N)` opens a full-height bottom/right `Sheet` with the grouped Activity/Tasks list; tapping an item transitions inside the same sheet to Mode B (Lifecycle Timeline + embedded Proposal preview + `Reply to task` composer) with a clear `< Quay lại` button.
4. **Touch & overflow discipline:** Every interactive control enforces `PHONE_TARGET` (`min-h-11 min-w-11`, `>= 44px`). Root workspace container enforces `overflow-x-hidden` with zero horizontal page scroll at `375px`.

---

## 3. End-to-End Task & Activity Lifecycle Data Model

### 3.1 Unified Activity State Machine

Every item shown in the right-hand `Activity / Tasks` rail maps deterministically into one canonical lifecycle status so users see one coherent mental model regardless of whether the source is a kernel task, a pending approval proposal, a Today signal, an HR watch, or an external MCP action proposal:

```text
  [suggested] ---(1-click "Bắt đầu")---> [started] ---> [working]
                                                            |
                        +-----------------------------------+-----------------------------------+
                        v                                   v                                   v
                [needs_attention]                   [ready_for_review]                      [failed]
            (missing info / overdue /           (proposal / draft ready                     (recoverable
             blocked check / escalation)         for human approval)                         retry/edit)
                        |                                   |
                        +-----(user replies / fixes)--------+
                                                            v
                                                [approved] / [completed]
                                                            |
                                                     (or [dismissed])
```

Rail section grouping (localized Vietnamese labels first per [DESIGN.md](../../DESIGN.md) §2):
- **`Cần bạn / Đang làm` (`active`):** Items in `needs_attention`, `ready_for_review`, `started`, `working`, or `failed` (ordered: blocking/overdue `needs_attention` -> `ready_for_review` proposals -> live `working`/`started`).
- **`Gợi ý` (`suggested`):** Proactive deterministic suggestions (`TodayItem` non-blocking cues, HR watches, or queued coworker suggestions) carrying a 1-click `Bắt đầu` action that either opens a pre-seeded Vy dispatch turn or creates/starts a `ludy_kernel.task`.
- **`Hoàn thành` (`completed`):** Recently completed/approved tasks and decided proposals (last 7 days, capped at 20 rows, collapsed by default when empty or > 5 items to keep the rail calm).

### 3.2 Mapping Existing Ludy Entities (Zero-Duplication Reuse)

An audit of `origin/dev` confirms that Ludy already holds the authoritative tables and commands for tasks, proposals, timelines, runs, and Vy threads. Vy Workspace v2 composes them without duplicating business records:

| Existing Ludy Entity / Read | File Reference | Role in Vy Workspace v2 |
| :--- | :--- | :--- |
| `ludy_kernel.task` + `task_comment` | [packages/kernel/src/agents.ts](../../packages/kernel/src/agents.ts), [20261018050000_crove_kernel_agents_org_chart.sql](../../supabase/migrations/20261018050000_crove_kernel_agents_org_chart.sql) | Authoritative delegated work records (`status`: `todo`, `in_progress`, `waiting`, `in_review`, `done`, `cancelled`; `source_ref` JSON linking proposals/records; append-only `task_comment` entries; checklist steps). Powers `+ Giao việc cho Vy` (`kernel.task.create`) and timeline progress steps. |
| `ludy_kernel.ai_run` + `agent_wakeup` | [packages/kernel/src/agents.ts](../../packages/kernel/src/agents.ts) | Live execution status (`checkout_run_id`, `ai_run.status = 'running' | 'done' | 'failed' | 'cancelled'`, timestamps) feeding `working` / `failed` timeline milestones. |
| `ludy_kernel.proposal` + `kernel.inbox.list` / `kernel.inbox.get` | [packages/kernel/src/approval.ts](../../packages/kernel/src/approval.ts), [packages/kernel/src/queries.ts](../../packages/kernel/src/queries.ts), [packages/kernel/src/commands.ts](../../packages/kernel/src/commands.ts) | Authoritative human-approval queue for accounting postings, e-invoices, supplier payments, Engage replies/quotes/bookings, Social posts, and Ads changes. Drives `ready_for_review` items and the embedded Proposal Preview Card (`kernel.proposal.approve`, `kernel.proposal.reject`, `kernel.proposal.edit`). |
| `ludy_kernel.activity` + `kernel.proposal.timeline` | [packages/kernel/src/timeline.ts](../../packages/kernel/src/timeline.ts) | Proven bounded timeline query (`TIMELINE_LIMIT = 200`, `audit_event` scan bounded by `occurred_at >= proposal.created_at`) that reconstructs received -> extracted -> proposed -> edited -> approved/rejected -> recorded steps with member/agent names and `le_scope` RLS. |
| `ludy_kernel.external_mcp_action_proposal` | [packages/kernel/src/external-mcp.ts](../../packages/kernel/src/external-mcp.ts) | Pending external MCP connector actions proposed by Vy/coworkers, approved/rejected via `kernel.external_mcp.action.decide`. |
| `kernel.today` (`TodayItem`) + `orpc.hr.today.actionFeed` | [packages/kernel/src/today.ts](../../packages/kernel/src/today.ts), [apps/app/src/lib/vy-today.ts](../../apps/app/src/lib/vy-today.ts) | Deterministic cross-app signals (`finance.today`, `crm.today`, `projects.today`, `social.today`, `ads.today`, `sign.today`, `hr.today`, `meetings.today.home`, `kernel.signals.*`). Populates the Today strip and `Gợi ý` / `Cần bạn` rail items with zero model calls. |
| `ludy_kernel.member_coworker_thread` | [packages/kernel/src/coworker-chat.ts](../../packages/kernel/src/coworker-chat.ts), [20270408150000_ludy_kernel_coworker_chat.sql](../../supabase/migrations/20270408150000_ludy_kernel_coworker_chat.sql) | Per-member Vy conversation threads sealed by restrictive RLS (`own_member_coworker_thread`). Drives the Left Vy Sidebar thread list (`listThreads`, `createThread`, `archive`). |
| `ludy_kernel.member_coworker_attachment` | [packages/kernel/src/coworker-chat.ts](../../packages/kernel/src/coworker-chat.ts), [20270610100000_ludy_kernel_member_coworker_attachment.sql](../../supabase/migrations/20270610100000_ludy_kernel_member_coworker_attachment.sql) | Per-member uploaded/extracted attachments with workflow dispatch status (`finance_inbox`, `esign_draft`, `crm_dossier`, `hr_cv`). Feeds the Slice 4 `Đầu ra / Files` tab. |

### 3.3 Zero-Migration vs Minimal Forward Schema Additions

To ship fast while keeping every table strict on tenancy, RLS, and `org_purge` / `personal-data` invariants:

1. **Zero-Migration Capabilities (Slice 1, Slice 2 Phase A, and Slice 3):**
   - **Slice 1 (Clean 3-Column Shell):** Zero DB migration. Uses existing `listThreads`, `createThread`, `listEvents`, `orpc.today.list`, `orpc.tasks.list`, `orpc.inbox.list` (for badge count), and `localStorage` for panel collapse state and temporary client-side thread pins until Slice 2 Step 0 lands DB-backed `pinned_at`.
   - **Slice 2 Phase A (Immediate Timeline & Proposal Preview):** Synthesizes timeline steps deterministically on read from `ludy_kernel.task` (creation, checklist, status), `ludy_kernel.task_comment` (progress updates & notes), `ludy_kernel.ai_run` (live/finished runs), `ludy_kernel.proposal` (pending/decided draft + checks), and `ludy_kernel.activity` (`kernel.proposal.timeline`), and reuses `ProposalDetail` / `EngageProposalCard` / `AdsProposalCard` / `EInvoiceIssueCard` + `StepUpDialog` for inline approval.
   - **Slice 3 (Inline Interactive Cards & Tool Trace):** Zero DB migration. Extends `ExternalAgentStreamEvent` ([packages/agent/src/external-agent-port.ts](../../packages/agent/src/external-agent-port.ts)) with optional additive `agent.tool_call` and `agent.tool_result` event variants (sanitized in `apps/kernel/src/coworker-chat.ts`, degrading gracefully to the existing 6 SSE event types when the upstream gateway does not emit tool events).

2. **Minimal Forward Schema Additions (Slice 2 Step 0: Persistent Task-Thread Binding & Execution Trace):**
   - **Extend `ludy_kernel.member_coworker_thread`** (forward migration in `supabase/migrations/<14-digit UTC>_ludy_kernel_vy_workspace_v2.sql`):
     - Add `pinned_at timestamptz NULL`, `task_id uuid NULL`, and `proposal_id uuid NULL`.
     - Add composite FKs `(org_id, task_id) REFERENCES ludy_kernel.task (org_id, id) ON DELETE SET NULL (task_id)` and `(org_id, proposal_id) REFERENCES ludy_kernel.proposal (org_id, id) ON DELETE SET NULL (proposal_id)` (PostgreSQL 15+ column-targeted `SET NULL` so `org_id` is never nulled), plus `CHECK (NOT (task_id IS NOT NULL AND proposal_id IS NOT NULL))` so a thread binds cleanly to at most one primary subject (a task that itself references a proposal links via `task_id`).
     - Update column-level `GRANT UPDATE (title, archived_at, pinned_at, task_id, proposal_id, updated_at)` on `ludy_kernel.member_coworker_thread` to `ludy_tenant` (existing restrictive policy `own_member_coworker_thread` automatically keeps every thread strictly private to `member_user_id = ctx_user_id()`).
     - Add partial lookup indexes:
       - `member_coworker_thread_task_idx ON ludy_kernel.member_coworker_thread (org_id, member_user_id, task_id) WHERE task_id IS NOT NULL AND archived_at IS NULL`
       - `member_coworker_thread_proposal_idx ON ludy_kernel.member_coworker_thread (org_id, member_user_id, proposal_id) WHERE proposal_id IS NOT NULL AND archived_at IS NULL`
       - `member_coworker_thread_pinned_idx ON ludy_kernel.member_coworker_thread (org_id, member_user_id, pinned_at DESC) WHERE pinned_at IS NOT NULL AND archived_at IS NULL`
     - Purpose: Enables cross-device pinned threads in the Left Sidebar and O(1) resolution for **`Reply to task` (`+ Nhắn thêm cho việc này`)** so replying inside a task drawer always appends to that member's dedicated task-scoped Vy thread (and `Mở luồng chat` focuses that exact thread in the center stream).
   - **Add `ludy_kernel.vy_activity_step`** (optional persistent milestone projection for multi-step coworker/tool runs that span beyond coarse `task_comment` entries):
     - Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `subject_type text NOT NULL CHECK (subject_type IN ('task', 'proposal', 'external_mcp_action'))`, `subject_id uuid NOT NULL`, `step_order int NOT NULL CHECK (step_order >= 0)`, `kind text NOT NULL CHECK (kind IN ('started', 'tool_run', 'coworker_handoff', 'checkpoint', 'proposal_created', 'human_decision', 'completed', 'failed'))`, `status text NOT NULL CHECK (status IN ('done', 'active', 'needs_attention', 'upcoming', 'failed'))`, `coworker_key text NULL CHECK (coworker_key IS NULL OR coworker_key IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system'))`, `actor_type text NOT NULL CHECK (actor_type IN ('user', 'system', 'agent'))`, `actor_id uuid NULL`, `summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 300)`, `detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object')`, `occurred_at timestamptz NOT NULL DEFAULT pg_catalog.now()`.
     - Keys & indexes: `PRIMARY KEY (org_id, id)`, `INDEX vy_activity_step_subject_idx ON ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order ASC, occurred_at ASC)`.
     - Tenancy, RLS & Locking: `SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_activity_step')`, plus a restrictive read policy ensuring callers only read rows whose parent `task` / `proposal` / `external_mcp_action` is visible to them in the same transaction (preserving `le_scope` and `private_project_scope`). To prevent deadlocks on concurrent step inserts/updates and keep `step_order` monotonic, every write transaction must lock the parent row (`task`, `proposal`, or `external_mcp_action_proposal`) first via `FOR UPDATE` before mutating `vy_activity_step`.
     - Lifecycle hygiene: Add `ludy_kernel.vy_activity_step` to `ludy_kernel.org_purge` (`v_kernel_first`) and verify `personal-data` / Step 0 invariant tests (`detail` stores IDs/codes/counts only, never raw PII or message text).

3. **Minimal Forward Schema Additions (Slice 4 Step 0: Topic Channels / Workstreams):**
   - **Add `ludy_kernel.member_vy_channel`:**
     - Columns: `org_id uuid NOT NULL`, `id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7()`, `member_user_id uuid NOT NULL`, `name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80)`, `scope_project_id uuid NULL`, `scope_app text NULL`, `archived_at timestamptz NULL`, `created_at timestamptz NOT NULL DEFAULT pg_catalog.now()`, `updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()`.
     - `PRIMARY KEY (org_id, id)`, FK `(org_id, member_user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE`, restrictive RLS `own_member_vy_channel` (mirroring `own_member_coworker_thread`), wired into `ludy_kernel.org_purge` and `personal-data`.
   - **Add `channel_id uuid NULL` on `ludy_kernel.member_coworker_thread`:**
     - Composite FK `(org_id, channel_id) REFERENCES ludy_kernel.member_vy_channel (org_id, id) ON DELETE SET NULL (channel_id)` (column-targeted so `org_id` stays intact), partial index `(org_id, member_user_id, channel_id, updated_at DESC) WHERE channel_id IS NOT NULL`.

### 3.4 Unified Read Contracts (Slice 2)

Expose two bounded oRPC queries orchestrated in `packages/kernel` / `apps/kernel` (strictly zero N+1 queries, executing inside the caller's RLS transaction):

- **`vy.activity.list`:**
  - Input: `{ filter?: 'all' | 'active' | 'suggested' | 'completed'; channelId?: string; limit?: number /* default 50, max 100 */ }`
  - Returns normalized `VyActivityItem[]` combining:
    1. Open and recently completed `ludy_kernel.task` rows visible to caller (respecting `private_project_scope` and `le_scope`), joined in one SQL query with latest `ai_run` state and caller's linked `member_coworker_thread.id` (if any).
    2. Pending and recently decided `ludy_kernel.proposal` rows from `kernel.inbox.list` (capped at 50), deduplicated against tasks whose `source_ref` points to the same `proposalId`.
    3. Deterministic `kernel.today` signals (`TodayItem`) and `hr.today.actionFeed` watches (when `hr` is enabled) mapped into `needs_attention` or `suggested`.
  - Each `VyActivityItem` carries: `id`, `subjectType` (`'task' | 'proposal' | 'today' | 'hr_watch' | 'external_mcp_action'`), `subjectId`, `group` (`'active' | 'suggested' | 'completed'`), `lifecycleStatus`, `title`, `coworkerKey`, `coworkerName`, `amountLabel?` (formatted decimal string), `dueAt?`, `updatedAt`, `stepSummary` (e.g., `{ done: 3, total: 5 }`), `linkedThreadId?`, `proposalId?`, `href?` (validated in-app path).
- **`vy.activity.detail`:**
  - Input: `{ subjectType: 'task' | 'proposal' | 'external_mcp_action'; subjectId: string }`
  - Returns:
    1. Header metadata (`title`, `lifecycleStatus`, `coworkerKey`, `dueAt`, `linkedThreadId`, `deepLink`).
    2. Ordered `steps: VyTimelineStep[]` (capped at 100 steps) merging `vy_activity_step` rows (when present) with deterministic milestones from `task` + `task_comment` + `ai_run` + `kernel.proposal.timeline` (`ludy_kernel.activity`). Earlier completed steps beyond the last 2 are grouped by the UI under a collapsible `> N bước trước đó` disclosure.
    3. `embeddedProposal?: InboxProposalDetail` (when the subject is or links to a `ludy_kernel.proposal`, reusing the exact `kernel.inbox.get` permission and `decideApproval` result so Approve/Edit/Reject buttons appear only when the server accepts them).
    4. `sourceRecords: Array<{ type: string; id: string; label: string; href: string | null }>` (validated in-app links only).

### 3.5 Six-Pillar Security, Tenancy, Approval, Money, Performance & Accessibility Invariants

Every implementation PR in Slices 1 to 4 must satisfy all six pillars of [AGENTS.md](../../AGENTS.md):

1. **Correctness & One Write Path:** Every state change (`kernel.task.create`, `kernel.task.comment`, `kernel.task.set_status`, `kernel.proposal.approve`, `kernel.proposal.reject`, `kernel.proposal.edit`, `kernel.coworker.thread.create`, `kernel.coworker.thread.update`, `kernel.external_mcp.action.decide`) runs exclusively through `Runtime.execute()`. Zero direct table writes outside runtime commands.
2. **Security & Authorization:**
   - All AI output (chat messages, tool traces, suggested step summaries, draft previews) stays tainted per [ADR-0018](../adr/0018-untrusted-content.md) and renders via `SafeChatMarkdown` / escaped plain text with zero `dangerouslySetInnerHTML`.
   - `viewer` role can inspect read-only activity and timelines they are permitted to see, but cannot create tasks, send Vy turns (unless `vy.use`), pin/mutate threads, or approve/reject proposals.
   - Inline Approve in the Right Lifecycle Drawer invokes the exact existing `kernel.proposal.approve` command, enforcing four-eyes, role/permission checks (`approval.ts`), and `StepUpDialog` MFA re-authentication for R3 commands. An AI message claiming "already approved" is data, never an approval ([ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md)).
   - All `href` values returned by `today`, `hr_watch`, or `sourceRecords` pass `safeTodayHref` / `safeHrHref` before navigation.
3. **Tenancy & Privacy Isolation:**
   - Every new table carries `org_id`, `PRIMARY KEY (org_id, id)`, and `ludy_kernel.apply_tenant_rls`.
   - `member_coworker_thread` and `member_vy_channel` enforce restrictive per-member RLS (`member_user_id = ctx_user_id()`); admins and other members can never read another member's Vy threads or `Reply to task` conversations.
   - `vy.activity.list` and `vy.activity.detail` execute strictly in the caller's RLS transaction so `private_project_scope`, `le_scope`, and HR peer privacy rules hide unauthorized tasks, proposals, and timeline rows automatically.
   - Switching `slug` (org switch) resets all workspace state (`activeThreadId`, `selectedActivity`, `filter`, `channelId`, composer draft, and abort controllers) synchronously to guarantee zero cross-org data leakage.
   - Every new table is registered in `ludy_kernel.org_purge` and `personal-data` export/erasure Step 0 invariants.
4. **Money & Financial Integrity:** All monetary values stay `NUMERIC` in SQL and decimal strings on the wire, formatted with `@ludy/l10n-vn` / `useFormat().money` and `tabular-nums`. Embedded financial proposal cards display full debit/credit/tax totals and deterministic check badges (`pass`/`warn`/`fail`) before enabling approval.
5. **Performance & Hot-Table Safety:**
   - Zero N+1 queries; bounded `LIMIT` on every read (`<= 100` activity items, `<= 100` timeline steps, `<= 50` threads/outputs).
   - No unindexed scans on hot tables (`audit_event`, `outbox`, `ludy_jobs`); any `audit_event` lookup follows `timeline.ts` by bounding `occurred_at >= created_at` on `audit_event_time_idx`. Any new index on a hot table would require `-- ludy:concurrent-index` in a standalone migration, though Slices 1 to 4 need no new index on `audit_event`, `outbox`, or `ludy_jobs`.
   - Heavy proposal card renderers inside the Right Lifecycle Drawer are code-split / lazy-loaded on demand so `/$slug/vy` initial bundle size stays lean.
   - All drawer/panel transitions use GPU-composited `transform`/`opacity` CSS transitions from [DESIGN.md](../../DESIGN.md) v4.7 with +0 KB JS animation libraries.
6. **Accessibility (WCAG 2.2 AA):**
   - Full keyboard navigation: `ArrowLeft`/`ArrowRight`/`Home`/`End` on rail tabs, `ArrowUp`/`ArrowDown` on thread/activity lists, `Escape` closes the Right Lifecycle Drawer (or mobile sheet) and returns focus to the triggering item.
   - Opening Mode B (Lifecycle Drawer) moves focus to the drawer heading or `< Quay lại` button; screen readers receive polite `aria-live="polite"` announcements on timeline updates, task creation, and approval outcomes.
   - Status indicators always pair dot/badge color with explicit Vietnamese status text (`Chờ duyệt`, `Đang chạy`, `Quá hạn`, `Hoàn thành`) and icons (`✓`, `●`, `○`).
   - All mobile tap targets enforce `PHONE_TARGET` (`>= 44px`).

---

## 4. Four Shippable Slices (Owner-Approved Priority Order)

Each slice ships as its own PR targeting `dev` (or Step 0 migration PR + feature PR where schema changes are needed), independently testable and safe to deploy behind zero manual setup.

### Slice 1 (Priority 1): Clean 3-Column Vy Shell (Frontend-Focused)

- **Builds cleanly on:** Hotfix `#13266` (`fix/13266-vy-chat-viewport`).
- **Migration / Step 0 required:** **No** (zero DB migration; client-persisted collapse state and local pin fallback until Slice 2 Step 0 adds `member_coworker_thread.pinned_at`).
- **Scope:**
  1. **Collapsible Left Vy Sidebar (`220-240px`, desktop; slide-over `Sheet` on `< lg`):**
     - Primary `+ Cuộc trò chuyện mới` button at top.
     - Quick shortcuts section with live counts where available:
       - `Đề xuất chờ duyệt` (`/$slug/inbox`, badge showing pending proposal count when `> 0`)
       - `Lịch chạy định kỳ` (`/$slug/agents`)
       - `Kết nối & MCP` (`/$slug/ai-connections`)
     - `Đã ghim` (Pinned threads) and `Gần đây` (Recent threads from `listThreads`), moving all thread buttons and `"Cuộc trò chuyện mới"` chrome completely out of `CoworkerChatPanel`'s header when `layout === 'workspace'`.
  2. **Pure Full-Height Center Stream:**
     - Replace the tall top card wrapper with a calm, ultra-slim toggleable Today strip (1-line greeting + count pill + `Tổng quan` link + expand chevron; expands inline to top 3 clickable Today pills, or surfaces as an in-stream daily brief banner when starting a fresh conversation).
     - Remove nested boxed borders around the workspace transcript so Vy messages breathe cleanly at full center height (centered reading measure `max-w-3xl mx-auto`).
     - Upgrade workspace composer in `VyChatComposer` ([apps/app/src/components/vy-chat-attachments.tsx](../../apps/app/src/components/vy-chat-attachments.tsx)) to a sleek **1-line auto-growing pill composer** (preserving paperclip upload, drag-drop, paste, Vietnamese IME Enter safety, and stop/interrupt button).
  3. **Controlled Thread State Bridge:** Expose optional controlled `activeThreadId`, `onSelectThread`, `onNewThread`, and `hideThreadBar` props on `CoworkerChatPanel` ([apps/app/src/components/coworker-chat-drawer.tsx](../../apps/app/src/components/coworker-chat-drawer.tsx)) so the floating `VyDrawer` stays 100% unchanged while `/$slug/vy` drives threads cleanly from the Left Vy Sidebar.
- **Files Touched:**
  - `apps/app/src/routes/vy-workspace.tsx`
  - `apps/app/src/components/vy/vy-left-sidebar.tsx` (new)
  - `apps/app/src/components/vy/vy-today-brief-card.tsx` (slim strip / in-stream variant)
  - `apps/app/src/components/coworker-chat-drawer.tsx` (controlled thread props + `hideThreadBar` for workspace)
  - `apps/app/src/components/vy-chat-attachments.tsx` (1-line auto-growing pill composer variant)
  - `apps/app/src/lib/shell-cache.ts` (persisted left/right panel toggles)
  - `apps/app/src/i18n/messages/vi.json`, `apps/app/src/i18n/messages/en.json`
  - `apps/app/test/vy-workspace.test.tsx`
- **Acceptance Criteria:**
  - Left Vy Sidebar collapses/expands smoothly at `1440px` and auto-manages width at `1280px` so the center stream stays `>= 520px`.
  - Thread selector chrome is completely gone from the center chat header; selecting a thread or clicking `+ Cuộc trò chuyện mới` in the Left Sidebar switches the center stream cleanly.
  - Center composer starts as a 1-line pill and auto-grows cleanly up to max height without pushing the header off-screen; Vietnamese IME composition never submits prematurely.
  - Works with AI off (`canUseVy === false` or `aiOn === false`): shortcuts, Today strip, and right rail remain usable.
- **Visual QA Checkpoints:** `1440px` (3 columns balanced, pure chat stream, light + dark mode), `1280px` (no cramped text wrap), `375px` (single-column chat + left sheet + zero horizontal scroll + `>= 44px` tap targets).

### Slice 2 (Priority 1): Right-Hand `Activity / Tasks` Lifecycle Rail & Timeline Drawer (Full-Stack)

- **Migration / Step 0 required:** **Yes** (Step 0 migration PR first for `member_coworker_thread.{pinned_at, task_id, proposal_id}` + `ludy_kernel.vy_activity_step` + `org_purge` & `personal-data` invariant tests, reviewed under protected-path rules).
- **Scope:**
  1. **Upgraded Right `Activity / Tasks` Rail (`340-380px`):**
     - Inline `+ Giao việc cho Vy` quick-create input at top of the rail (submits `kernel.task.create` through `Runtime.execute()`, optimistic insertion, works with AI off).
     - Clear grouped sections with live counts:
       - `Cần bạn / Đang làm` (`needs_attention`, `ready_for_review`, `started`, `working`, `failed`)
       - `Gợi ý` (`suggested`, each row includes a 1-click `Bắt đầu` button that starts/delegates the item)
       - `Hoàn thành` (`completed`, recent 7 days, collapsible)
     - Segmented filter tabs (`Tất cả`, `Cần bạn`, `Gợi ý`, `Hoàn thành`) with keyboard roving focus.
  2. **Right-Side Lifecycle Drawer (Replaces `VyTaskDetailDialog`):**
     - Clicking any rail item slides the Right Panel cleanly into **Mode B (Lifecycle Drawer)** (non-blocking, so the center Vy chat remains visible on desktop). `VyTaskDetailDialog` is retired once all callers switch to the drawer.
     - **(a) Header:** Back button (`< Quay lại`), status badge (`Chờ duyệt`, `Đang chạy`, `Quá hạn`, `Xong`), responsible coworker attribution (`CoworkerAttribution` for `Vy`/`Ly`/`Dy`/`Uy`/`Ky`, read-only), and `Mở luồng chat` button that opens/focuses the linked thread in the center stream.
     - **(b) End-to-End Progress Timeline:** Vertical rail from `Task started` through completion:
       - Collapsible `> N bước trước đó` disclosure for earlier completed steps.
       - Distinct status glyphs + text: `✓` completed, `●` active / needs attention, `○` upcoming next step, `!` failed.
       - Shows exact timestamp and actor (`Vy`, `Ly`, `Bạn`, `Hệ thống`).
     - **(c) Embedded Proposal / Draft Preview & Human Approval Card:**
       - When the activity is or references a `ludy_kernel.proposal` (email draft, accounting journal/voucher entry, social post, customer reply, booking change, meeting brief), renders a compact `ProposalSurface` preview card right inside the drawer with deterministic check status, money totals (`tabular-nums`), and inline `Duyệt` / `Sửa` / `Từ chối` buttons + `Mở chi tiết đầy đủ` link (`/$slug/inbox/$id`).
       - Approving runs `kernel.proposal.approve` (opening `StepUpDialog` automatically when `isStepUpRequired`), refreshes both the timeline and the rail counts, and appends a `human_decision` milestone.
     - **(d) Inline `+ Nhắn thêm cho việc này` (`Reply to task`) Composer:**
       - Sticky compact composer at the bottom of Mode B bound to the item's `task_id` / `proposal_id` thread (`member_coworker_thread`).
       - Sending a message resolves or creates the member's task-scoped thread, sends the turn to Vy with grounded task/proposal context, and updates the timeline without polluting the user's main general thread. When AI is off (or `canUseVy === false`), task items fall back deterministically to `kernel.task.comment`; standalone proposals with no linked task first create/link a review task via `kernel.task.create` (`source: 'proposal'`, `source_ref: { type: 'kernel.proposal', id }`) before appending `kernel.task.comment` (never passing a proposal ID to `kernel.task.comment`), alongside direct deterministic `Sửa` and `Từ chối` (with reason note) actions.
  3. **DB-Backed Pinned Threads:** Upgrade Slice 1's Left Sidebar thread pinning to persist via `kernel.coworker.thread.update({ pinned: boolean })` on `member_coworker_thread.pinned_at`.
- **Files Touched:**
  - Step 0 migration: `supabase/migrations/<timestamp>_ludy_kernel_vy_workspace_v2.sql`
  - Backend: `packages/kernel/src/coworker-chat.ts`, `packages/kernel/src/vy-activity.ts` (new), `packages/kernel/src/index.ts`, `packages/kernel-contract/src/vy-activity.ts` (new), `apps/kernel/src/coworker-chat.ts`, `apps/kernel/src/orpc.ts`
  - Frontend: `apps/app/src/routes/vy-workspace.tsx`, `apps/app/src/components/vy/vy-tasks-rail.tsx`, `apps/app/src/components/vy/vy-activity-drawer.tsx` (new), `apps/app/src/components/vy/vy-progress-timeline.tsx` (new), `apps/app/src/components/vy/vy-embedded-proposal-card.tsx` (new), removal/deprecation of `apps/app/src/components/vy/vy-task-detail-dialog.tsx`
  - Tests: security/RLS/isolation invariants in `apps/kernel/test/invariant/vy-activity-rls.db.test.ts` (cross-org, `private_project_scope`, `le_scope`, `own_member_coworker_thread`, `org_purge` / `personal-data`), product-flow DB tests in `apps/kernel/test/vy-activity.db.test.ts`, and UI tests in `apps/app/test/vy-workspace.test.tsx` and `apps/app/test/vy-activity-drawer.test.tsx`
- **Acceptance Criteria:**
  - `+ Giao việc cho Vy` creates a real `ludy_kernel.task` and renders it immediately in `Cần bạn / Đang làm`.
  - Clicking `Bắt đầu` on a `Gợi ý` item initiates the job cleanly with visible state transition.
  - Clicking any task/proposal opens the Right-Side Lifecycle Drawer without blocking the center chat; `Escape` closes it and restores focus to the clicked item.
  - Progress Timeline displays full start-to-finish history with working `> N bước trước đó` collapse/expand.
  - Embedded Proposal Preview supports inline Approve (with four-eyes and `StepUpDialog` for R3) and Reject without leaving `/$slug/vy`.
  - `+ Nhắn thêm cho việc này` routes strictly to the task-scoped thread (with AI off: appends `kernel.task.comment` on tasks, or creates a linked review task via `kernel.task.create` before commenting on standalone proposals) and never leaks across members or orgs.
- **Visual QA Checkpoints:** `1440px` (Mode A list -> Mode B drawer transition, timeline spacing, embedded proposal dashed framing, dark/light contrast), `375px` (sheet list -> sheet detail -> Back button, sticky reply input above mobile keyboard, `>= 44px` buttons).

### Slice 3 (Priority 2): Inline Interactive Chat Cards & Tool Trace

- **Migration / Step 0 required:** **No** (additive stream event parsing + frontend card renderers).
- **Scope:**
  1. **Collapsible Tool-Usage Trace (`"Đã dùng X công cụ"`):**
     - Extend `ExternalAgentStreamEvent` ([packages/agent/src/external-agent-port.ts](../../packages/agent/src/external-agent-port.ts)) and `sanitizeStreamEvent` ([apps/kernel/src/coworker-chat.ts](../../apps/kernel/src/coworker-chat.ts)) with optional `agent.tool_call` and `agent.tool_result` events (carrying sanitized tool label, status, duration, and read-only summary, never raw secrets or unbounded payloads).
     - Render a calm collapsible disclosure line above Vy's reply body (`Đang xử lý...` while streaming -> `> Đã dùng X công cụ` when idle). When the gateway emits no tool events, render nothing extra (zero broken empty disclosures).
  2. **Inline 1-Click Connect Cards in Chat:**
     - When Vy reports missing integration access (via structured server-checked hints or explicit missing-connector status for **Ludy MCP**, **Google Calendar**, or **Gmail**), render a compact, safe inline connect card inside the stream linking directly to Ludy's real OAuth/consent screen (`/$slug/ai-connections`, `/$slug/settings/sales` / Google Calendar OAuth, or Gmail mailbox connect).
     - Never let untrusted LLM text inject arbitrary URLs or spoof connect destinations: only an allowlisted `VY_CONNECT_CARD_TARGETS` map resolves button destinations client-side.
  3. **Bidirectional Clickable Task & Proposal Chips:**
     - Render structured task/proposal references emitted on Vy turns (and in the Today Brief strip) as compact clickable pills (`[Task/Proposal title · Status ->]`).
     - Clicking a pill inside the center chat selects that exact item in the Right Panel and opens its Mode B Lifecycle Drawer immediately; conversely, clicking `Mở luồng chat` in the Right Drawer focuses and scrolls to the linked Vy thread in the center stream.
- **Files Touched:**
  - `packages/agent/src/external-agent-port.ts`, `packages/agent/src/external-agent-http.ts`
  - `apps/kernel/src/coworker-chat.ts`
  - `apps/app/src/lib/coworker-chat.ts`
  - `apps/app/src/components/coworker-chat-drawer.tsx`
  - `apps/app/src/components/vy/vy-tool-trace.tsx` (new)
  - `apps/app/src/components/vy/vy-inline-connect-card.tsx` (new)
  - `apps/app/src/components/vy/vy-entity-chip.tsx` (new)
  - `apps/app/src/routes/vy-workspace.tsx`
  - Unit tests in `packages/agent/test/`, `apps/kernel/test/`, `apps/app/test/vy-inline-cards.test.tsx`
- **Acceptance Criteria:**
  - Tool trace expands/collapses cleanly via keyboard (`Enter`/`Space`), displays live progress during SSE streaming, and strips stealth/control characters per ADR-0018.
  - Inline connect cards only navigate to allowlisted in-app OAuth/connection routes; untrusted markdown cannot forge external links.
  - Clicking a task/proposal chip in chat opens the matching Right Lifecycle Drawer without a full page reload.
- **Visual QA Checkpoints:** `1440px` + `375px` (tool trace collapsed/expanded, connect card alignment, task chip wrapping in narrow mobile bubbles).

### Slice 4 (Priority 2): Topic Channels / Workstreams & `Outputs / Files` Tab

- **Migration / Step 0 required:** **Yes** (Step 0 migration PR for `ludy_kernel.member_vy_channel` + `member_coworker_thread.channel_id` + `org_purge` & `personal-data` invariant coverage).
- **Scope:**
  1. **Topic Channels / Workstreams in Left Vy Sidebar:**
     - Users can create lightweight personal workstream channels (e.g., `# Chốt sổ tháng`, `# Tuyển dụng`, `# Khách hàng lớn`, optionally linked to an existing Ludy Project or App scope).
     - Selecting a channel scopes the center thread list to that channel and filters the right-hand `Activity / Tasks` rail to items belonging to that channel/project/app (with a clear 1-click `Xem tất cả` reset chip).
  2. **Right-Side `Đầu ra / Files` Tab:**
     - Add a clean 2-tab `SegmentedControl` at the top of the Right Panel: `Hoạt động` (Activity / Tasks) and `Đầu ra` (Outputs / Files).
     - Aggregates recent member-accessible files and drafts tied to the active thread/channel/workspace:
       - `ludy_kernel.member_coworker_attachment` rows (with file kind icon, size, extraction status, and workflow dispatch pill)
       - Linked proposal output documents and drafts (invoices, quotes, meeting minutes, social drafts, eSign envelopes) that the caller has RLS permission to view.
     - Clicking an output opens its preview or validated in-app destination screen; works with AI off for non-AI linked documents.
- **Files Touched:**
  - Step 0 migration: `supabase/migrations/<timestamp>_ludy_kernel_vy_channels.sql`
  - Backend: `packages/kernel/src/vy-channels.ts` (new), `packages/kernel/src/vy-activity.ts`, `packages/kernel/src/coworker-chat.ts`, `apps/kernel/src/orpc.ts`
  - Frontend: `apps/app/src/components/vy/vy-left-sidebar.tsx`, `apps/app/src/components/vy/vy-outputs-tab.tsx` (new), `apps/app/src/components/vy/vy-tasks-rail.tsx`, `apps/app/src/routes/vy-workspace.tsx`
  - Tests: security/RLS invariants in `apps/kernel/test/invariant/vy-channels-rls.db.test.ts` (`own_member_vy_channel`, cross-org isolation, `org_purge`, `personal-data`), product-flow DB tests in `apps/kernel/test/vy-channels.db.test.ts`, and UI tests in `apps/app/test/vy-workspace-channels.test.tsx`
- **Acceptance Criteria:**
  - Creating, renaming, and archiving a topic channel persists in Postgres with strict per-member RLS (`own_member_vy_channel`).
  - Switching channels filters both the thread list and the right-hand `Activity / Tasks` rail accurately.
  - `Đầu ra` tab lists thread/workspace attachments and generated drafts with zero unauthorized cross-member or cross-project leakage.
- **Visual QA Checkpoints:** `1440px` + `375px` (`Hoạt động` vs `Đầu ra` tab switching, channel filter active indicator, empty states).

---

## 5. Confirmed Decisions & Follow-Up Slice Blueprint

| # | Decision (Confirmed 2026-12-27) | Choice | Rationale |
| :--- | :--- | :--- | :--- |
| **VY-1** | **Immediate viewport relief vs v2 rollout** | Land hotfix `#13266` first, then build Vy Workspace v2 cleanly on top in 4 shippable slices. | Unblocks current cramped `/$slug/vy` usability immediately while keeping v2 PRs focused and reviewable. |
| **VY-2** | **Priority order of slices** | Priority 1: Slice 1 (Clean 3-Column Shell) and Slice 2 (Right `Activity / Tasks` Lifecycle Rail & Timeline Drawer). Priority 2: Slice 3 (Inline Cards & Tool Trace) and Slice 4 (Topic Channels & `Outputs / Files` Tab). | Delivers the core calm command center and end-to-end job tracking + inline approval value first. |
| **VY-3** | **Task Detail UX** | Replace the blocking `VyTaskDetailDialog` modal with a non-blocking sliding Right-Side Lifecycle Drawer (`Mode B`) inside the right panel (and in-sheet view on `375px` mobile). | Keeps Vy's center conversation visible while inspecting timeline steps, approving drafts, or replying to a task. |
| **VY-4** | **Coworker boundary** | Vy (`gm`) stays the sole chat and task-dispatch interface; `Ly`, `Dy`, `Uy`, `Ky` (and future operational coworkers) appear strictly as read-only attribution on rail items, timeline steps, and proposals. | Enforces [DESIGN.md](../../DESIGN.md) §1.1 and owner decision 2026-12-12 ([#1210](https://github.com/DOS/Ludy/issues/1210)). |

### Follow-Up Implementation Issues (To Be Created Upon Spec Merge)

1. **Slice 1 (`priority:P1`, `line:frontend`, `web`):** `feat(vy): Workspace v2 Slice 1 - collapsible left Vy sidebar, pure stream & slim pill composer` (zero migration).
2. **Slice 2 Step 0 (`priority:P1`, `line:platform`, `kernel`):** `feat(kernel): Vy Workspace v2 Step 0 - task/proposal thread links & vy_activity_step schema` (protected-path migration + RLS + `org_purge` / `personal-data` invariants).
3. **Slice 2 UI + API (`priority:P1`, `line:frontend`, `web`):** `feat(vy): Workspace v2 Slice 2 - right-hand Activity/Tasks lifecycle rail, progress timeline drawer, embedded proposal approval & reply-to-task`.
4. **Slice 3 (`priority:P2`, `line:frontend`, `web`):** `feat(vy): Workspace v2 Slice 3 - collapsible tool-usage trace, inline connect cards & bidirectional task/proposal chips`.
5. **Slice 4 (`priority:P2`, `line:frontend`, `web`):** `feat(vy): Workspace v2 Slice 4 - topic channels / workstreams & right-side Outputs/Files tab` (with Step 0 migration for `member_vy_channel`).
