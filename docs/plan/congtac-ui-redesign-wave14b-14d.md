# Ludy Cong tac UI/UX Redesign Plan (Wave 14B, Wave 14C, Wave 14D)

- **Owner approval:** 2026-12-06 (Projects & Notes PO chat, interactive prototype v2.2 approved; order fixed as Wave 14B Projects -> Wave 14C My Work -> Wave 14D Notes; app-wide nested submenu tree standard recorded in `DESIGN.md` via PR #6940 and broadcast on #1210).
- **Product line:** Projects & Notes (`line:projects`, `po:agy`).
- **Milestone & priority:** `M3 Paid pilot`, `priority:P1`.

## 1. OPC and SME Fit Gate (AGENTS.md and docs/product/scope.md)

- **Monthly SME task:** Every one-person company and SME in Vietnam plans daily work, tracks project tasks, and writes meeting or operational notes weekly or daily. Cluttered headers, narrow clamped boards, and inline row edit forms block adoption compared to Plane, Linear, Todoist, and Craft/Notion.
- **Smallest slice (zero setup):** One person opens Projects, My Work, or Notes and immediately sees a full-bleed workspace with sensible defaults (1-line Tabbed Project Header, Todoist-style Table view on My Work, 3-pane Notes with Daily Note) with zero configuration required.
- **AI coworker role:**
  - **Vy** (general manager across apps, both coworker and assistant per `DESIGN.md` section 1.1) remains available in place: `Vy sap lich hom nay` on My Work Split-View Calendar, note summarization/organization and task proposals in Notes Inspector, and project task suggestions in Projects.
  - All AI model calls run through `packages/agent` and the AI budget meter; every core screen works completely with AI turned off; humans approve all writes, messages, and spend.

## 2. Shared Shell Rules (DESIGN.md section 3.8)

1. **Nested Submenu Tree (`apps/app/src/components/app-nav.tsx`):**
   - Every `Ludy Cong tac` menu item that owns contextual sub-items (`Du an`, `Viec`, `Ghi chu`) renders its submenu nested directly underneath its own parent menu item (indented with `border-l` and collapsible chevron), never detached below sibling menu items.
2. **Opt-in Full-Bleed Workspaces (`apps/app/src/routes/org-layout.tsx`):**
   - Dense workspaces (`/o/$slug/projects/$id`, `/o/$slug/my-work`, `/o/$slug/notes`) opt out of `max-w-6xl` (`max-w-none`) so Kanban boards, multi-column task tables, timelines, and 3-pane note editors use full viewport width.
   - Standard overview, form, list, and settings routes keep `max-w-6xl` untouched.

## 3. Wave Breakdown

### Wave 14B: Projects (`Du an`) - Plane + Linear 1-Line UI Overhaul

- **Goal:** Replace the stacked multi-row header and always-expanded filter bar in `/o/$slug/projects/$id` with a clean, full-bleed Plane + Linear hybrid layout where the Board/List starts immediately below a single ~46px header bar.

#### Slice 14B.1: Full-Bleed Shell, 1-Line Tabbed Project Header, Nested Projects Sidebar, and Customize Navigation
- **Scope:**
  - Opt-in full-bleed main container for `/o/$slug/projects/$id` in `apps/app/src/routes/org-layout.tsx`.
  - Collapse the stacked project header in `apps/app/src/routes/projects.tsx` into a single compact ~46px header bar (`Tabbed Navigation` default): `[Project icon + Name] | Cong viec [count] | Chu ky | Cot moc | Che do xem | Ghi chu | Gio cong ... [View icons] [Filter] [Display] [...] [+ Them viec]`. Put the item count badge directly on the active `Cong viec` tab (no redundant second title/count row).
  - Consolidate secondary project actions (`Lap bien ban nghiem thu`, `Nho Vy de xuat viec`, `Gan viec co san`, `Luu lam mau`, `Tuy chinh cot`, `Nhan`, `Cot moc`, `Mau viec`, `Cai dat & Thanh vien`, `Tinh hinh tuan nay`) into the `...` actions popover and dedicated feature tabs while keeping all keyboard shortcuts, 44px mobile touch targets, and Playwright test selectors intact.
  - Add nested project tree directly underneath `Du an` in `apps/app/src/components/app-nav.tsx` plus a per-user `Tuy chinh dieu huong` (`Customize navigation`, stored in `localStorage`) modal switching live between **Tabbed Navigation** (default) and **Accordion sidebar navigation** (where project feature links nest directly under each project in the sidebar).
- **Files touched:** `apps/app/src/routes/org-layout.tsx`, `apps/app/src/components/app-nav.tsx`, `apps/app/src/routes/projects.tsx`, new helper components under `apps/app/src/components/`, `apps/app/src/i18n/messages/vi.ts`, `apps/app/src/i18n/messages/en.ts`, tests.
- **Acceptance:**
  - Project detail header occupies 1 compact line (~46px) in Tabbed Navigation mode with task count badge on the `Cong viec` tab.
  - Switching between Tabbed Navigation and Accordion sidebar navigation works live and persists across reloads.
  - Existing project Playwright and unit tests remain green.

#### Slice 14B.2: Linear-Style Filter Popover, Display Property Pills, and Full-Bleed Board/List Polish
- **Scope:**
  - Replace the always-expanded 2-row filter/sort card with compact `[Filter]` and `[Display]` popovers plus dismissible active filter chips (`+ Loc`).
  - Add Linear-style `Display` popover persisted per user: toggle `Show empty columns`, `Show sub-issues`, and individual card property pills (`ID`, `Priority`, `Milestone`, `Labels`, `Due date`, `Assignee`).
  - Add collapsible Kanban columns in `apps/app/src/components/project-board.tsx` and crisp card metadata driven by `Display` toggles across Board, List, and Timeline views.
- **Files touched:** `apps/app/src/routes/projects.tsx`, `apps/app/src/components/project-board.tsx`, `apps/app/src/components/task-filter-bar.tsx`, i18n messages, tests.
- **Acceptance:**
  - Toggling any Display property pill immediately shows/hides that metadata on Board cards and persists per user.
  - Active filters appear as compact chips with 1-click clear; empty columns can be hidden or collapsed.

---

### Wave 14C: My Work (`Viec cua toi`) - Todoist Table + List + Split-View Calendar

- **Goal:** Upgrade `/o/$slug/my-work` from a narrow single-column list with inline row edit forms into a Todoist-inspired Table-first workspace with List and Split-View Calendar toggles, separating scheduled work date (`Ngay lam`) from hard deadline (`Han chot`).

#### Slice 14C.1: Separate `Ngay lam` (`due_on`) and `Han chot` (`deadline_date`) on `ludy_notes.todo`
- **Scope:**
  - Forward idempotent migration adding nullable `deadline_date DATE` to `ludy_notes.todo` (keeping `due_on` as scheduled date `Ngay lam`).
  - Update `@ludy/kernel-contract` (`packages/kernel-contract/src/notes.ts`), `modules/notes` / `apps/kernel` todo create/update/list commands and reads, `packages/db/src/generated/database.ts`, and DB tests.
  - Module-only migration (Line PO independent security review, no shared-core changes).
- **Acceptance:**
  - A member can set, update, and clear `deadlineDate` independently of `dueOn` on personal to-dos via `Runtime.execute()`, with tenant and member-privacy RLS preserved.

#### Slice 14C.2: Todoist Table Default, List Toggle, Nested My Work Sidebar, 7-Day Strip, and Bulk Reschedule
- **Scope:**
  - Opt-in full-bleed `/o/$slug/my-work` in `org-layout.tsx` and nested `Hop thu / Hom nay / Sap toi / Danh sach` directly underneath `Viec` in `app-nav.tsx`.
  - Default **Table view** (`Viec | Ngay lam | Han chot | Danh sach`) with 1-click switch to **List view** and **Split-View Lich** (remembered per user).
  - 7-day Upcoming day strip, Overdue bulk `Doi lich` (`Reschedule`) action, P1-P4 colored circular checkboxes, and inline quick-add per day bucket.
- **Acceptance:**
  - My Work opens in Todoist Table view by default and switches cleanly to List view with zero data loss.
  - Overdue `Doi lich` moves overdue to-dos to today in one action; keyboard shortcuts (`N`, `J`, `K`, `X`, `E`) remain intact.

#### Slice 14C.3: Todoist-Style 2-Column Task Detail Modal and Split-View Calendar Rail
- **Scope:**
  - Replace the inline expanding edit form in `apps/app/src/routes/my-work.tsx` with a centered 2-column Task Detail Modal (left: title, description, subtasks checklist, linked notes/records; right: `Danh sach`, `Ngay lam`, `Han chot`, `Uu tien`, `Nhan`, `Nhac nho`, `Lap lai`, `Dat khung gio`).
  - Complete the Split-View Calendar rail pairing the task list with the Wave 14A daily time-block agenda and `Vy sap lich hom nay`.
- **Acceptance:**
  - Clicking a to-do row opens the 2-column modal without shifting the table layout; saving updates the row immediately.
  - Split-View Calendar displays scheduled time-blocks alongside open tasks and triggers `Vy sap lich hom nay` cleanly.

---

### Wave 14D: Notes (`Ghi chu`) - Bear/Craft 3-Pane + Live Editor + Right Inspector

- **Goal:** Upgrade `/o/$slug/notes` into a full-bleed, collapsible 3-pane workspace with a distraction-free Focus Mode, collapsible Right Inspector, live slash `/` editor polish, and 1-click Daily Note workflow.

#### Slice 14D.1: Full-Bleed 3-Pane Collapsible Layout, Nested Notebooks Sidebar, Focus Mode, and Right Inspector
- **Scope:**
  - Opt-in full-bleed `/o/$slug/notes` in `org-layout.tsx` and nested `Nhat ky ngay / So tay / Ghi chu cuoc hop` directly underneath `Ghi chu` in `app-nav.tsx`.
  - Collapsible Note List pane (`Che do Tap trung` / Focus Mode) and collapsible Right Inspector (`Lien ket ban ghi`, `Backlinks`, `Nhan`, `Lich su`, `Vy`) so the writing canvas stays uncluttered.
- **Acceptance:**
  - Focus Mode hides the middle note list and Inspector cleanly; toggling Inspector shows links, backlinks, tags, history, and Vy tools without covering editor text.

#### Slice 14D.2: Live Slash `/` Block Editor Polish and 1-Click Daily Note Workflow
- **Scope:**
  - Polish live block editing in `apps/app/src/routes/notes.tsx` (headings, synced checklist checkboxes that link to to-dos, callout blocks, `/` quick insert menu, `[[` wikilink picker).
  - Add 1-click `Nhat ky hom nay (Daily Note)` creation/opening in the Notes sidebar and top bar.
- **Acceptance:**
  - Typing `/` opens the block insert menu; checking a synced checklist item updates the linked to-do; `Nhat ky hom nay` opens or creates today's note idempotently.

## 4. Verification and Rollout Rules

- Every slice ships as an independent PR targeting `dev` (`Refs #<n>`), verified by GitHub Actions CI (`Lint, typecheck, build`, `Unit tests`, `Database tests`, `Invariant suite`, and `Playwright` 5 shards).
- No local `tsc`, `tsgo`, `vitest`, or `Playwright` runs on the shared machine (owner order 2026-11-26, #5020).
- Every UI PR covers mobile 44px touch targets, WCAG 2.2 AA keyboard/focus/contrast, and both `vi.ts` (full Vietnamese diacritics) and `en.ts` messages.
