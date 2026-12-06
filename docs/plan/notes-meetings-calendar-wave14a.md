# Notes & To-do Pro (Wave 14A): AI Meeting Notes Handoff, Timeblocking Calendar, and Google/Apple Calendar Sync

> **Status: Accepted** - Owner (JOY) approved `Option A` on `D-1`, `D-2`, and `D-3` on `2026-12-06 08:00+07:00` ([decision log #1210](https://github.com/DOS/Ludy/issues/1210#issuecomment-7448846623)) in [ADR-0067](../adr/0067-notes-meeting-handoff-and-calendar-timeblocking.md).
>
> Target milestone: `M3 Paid pilot` | Line: `line:projects` | Priority: `priority:P1` | Epic: [#6748](https://github.com/DOS/Ludy/issues/6748) (`Step 0` [#6749](https://github.com/DOS/Ludy/issues/6749), `Slice 1` [#6750](https://github.com/DOS/Ludy/issues/6750), `Slice 2` [#6751](https://github.com/DOS/Ludy/issues/6751), `Slice 3` [#6752](https://github.com/DOS/Ludy/issues/6752), `Slice 4` [#6753](https://github.com/DOS/Ludy/issues/6753)) | Vietnamese summary: [notes-meetings-calendar-wave14a.vi.md](notes-meetings-calendar-wave14a.vi.md)
> Builds on: [notes.md](notes.md), [notes-v2.md](notes-v2.md), [calendar.md](calendar.md), [meetings.md](meetings.md), and [meetings-integrations.md](meetings-integrations.md).

---

## 1. OPC & SME Gate Check ([scope.md](../product/scope.md))

| Gate | Assessment | How Wave 14A satisfies it |
| --- | --- | --- |
| **1. Fit** | Daily/weekly workflow for OPCs & Vietnamese SMEs | Closes the post-meeting follow-up loop (turning meetings into notes + personal tasks) and lets founders/staff timeblock daily work alongside Apple/Google Calendar. |
| **2. Smallest slice & zero-setup default** | Works immediately with defaults and zero setup | Meeting publish modal pre-checks optional Note + To-dos handoff for the recorder; `My Work` calendar view uses default Mon-Fri 08:00-17:00 working hours with zero external setup; `.ics` subscription feed works on Apple Calendar & Google Calendar without OAuth credentials. |
| **3. AI part named** | Named coworker (`Vy`) per screen, metered, 100% AI-off parity | `Vy` extracts meeting summaries & action items (reviewed by recorder before handoff) and suggests daily timeblocks from free calendar slots via `notes.todo_plan` (metered under `AI_FEATURES`). Manual minutes, manual action items, manual timeblocking, `.ics` feeds, and CalDAV/Google sync run at 0 AI tokens with AI off. |
| **4. Human approval** | Explicit human confirmation before writes or external exposure | Recorder confirms/publishes meeting results (`DRAFT_NOT_REVIEWED` gate intact); `Vy` daily schedule proposals require 1-click confirmation; `.ics` title disclosure (`include_titles`) and 2-way external write-back (`write_back_todos`) default to `false`. |
| **5. Proportionate security** | Preserves `#6108`, `ADR-0037`, `ADR-0049`, and token hygiene | Attendees-only meetings always yield `private` notes; personal to-dos stay author-only RLS (`owner_user_id = ctx_user_id()`); `.ics` tokens stored hashed (`token_sha256`), masked titles by default, auto-revoked on member exit; meeting delete/purge/PDPL cascades cleanly to derived personal to-dos. |

---

## 2. Existing Infrastructure Reused (Zero Duplication)

Wave 14A builds strictly on capabilities already verified on `origin/dev`:
- **Notes & To-dos (`modules/notes`):** `ludy_notes.note`, `ludy_notes.todo` (lists, sections, P1-P4, recurrence, reminders, hand-over to team `ludy_kernel.task`), `ludy_notes.link` (already supports `target_type = 'meetings.meeting'`), `notes.note.from_meeting_summary` (`#6108` visibility fix), and `notes.todo_plan` (`modules/notes/src/vy.ts`).
- **Meetings (`modules/meetings`):** `meetings.result.publish`, `meetings.summary.ready` notification, `ludy_meetings.action_item`, and `ludy_meetings.source_notes_drop` erasure hook.
- **Calendar (`packages/kernel/src/calendar.ts`, `packages/channel/src/calendar-*.ts`, `apps/kernel/src/calendar-sync.ts`):** `ludy_kernel.calendar_event`, `ludy_kernel.availability_rule`, Google Calendar OAuth, Microsoft 365 OAuth, Apple iCloud CalDAV (`busy` + `PUT`/`DELETE` `.ics` write-back), and shared `GET /cal/:file` HTTP router (`apps/kernel/src/http.ts`).

---

## 3. Slice Breakdown & Acceptance Criteria

### 3.1 Step 0 (`14A-0`, [#6749](https://github.com/DOS/Ludy/issues/6749), `shared-core`)
- Register 2-step `PENDING_*` invariant boundaries ahead of Slices 1-4:
  - `ludy_notes.todo` new nullable columns (`source_meeting_id`, `source_action_item_id`, `duration_minutes`, `calendar_event_id`) and author-only RLS/PDPL coverage.
  - `ludy_notes.todo_feed` table and `org_purge` cleanup boundary.
  - `ludy_kernel.calendar_event.kind = 'todo'` and `ludy_kernel.calendar_connection.write_back_todos`.
- **Files:** `apps/kernel/test/invariant/**`, `supabase/tests/database/**` (strictly Step-0 pending allowances; zero schema loosening).

### 3.2 Slice 1: AI Meeting Notes -> Note + Personal To-dos Handoff (`14A-1`, [#6750](https://github.com/DOS/Ludy/issues/6750))
- **Schema:**
  - Migration adding immutable `source_meeting_id uuid` and `source_action_item_id uuid` to `ludy_notes.todo`, partial unique index on `(org_id, owner_user_id, source_meeting_id, source_action_item_id) WHERE source_action_item_id IS NOT NULL`, plus partial unique index on `ludy_notes.note (org_id, created_by, source_meeting_id, source_kind) WHERE source_meeting_id IS NOT NULL` to prevent duplicate note saves (preserving `idempotency` on repeated clicks).
  - Extend `ludy_meetings.source_notes_drop` (or parallel cascading cleanup in meeting delete, retention purge, recorder redaction, and PDPL erasure) to delete derived `ludy_notes.todo` rows sharing `source_meeting_id` cleanly.
- **Commands & UI:**
  - `notes.todo.from_meeting_action_item` (idempotent single/batch creation linked via `ludy_notes.link` `meetings.meeting`, carrying title + parsed due date if any, flagged `tainted = true` until edited when sourced from AI).
  - Extend `notes.note.from_meeting_summary` to return existing non-deleted note idempotently for `(author, meetingId, 'summary')` and enforce `#6108` (`meeting.visibility === 'org' ? 'org' : 'private'`).
  - Recorder publish modal (`meetings.result.publish`) includes a default-checked opt-in checkbox **"Tạo Ghi chú + Việc cá nhân"** (unchecked or skipped cleanly if user unchecks); `meeting-results.tsx` also exposes 1-click **"Lưu thành Ghi chú + Việc của tôi"** and per-action-item **"Lưu thành việc của tôi"** beside **"Tạo việc nhóm"**.
- **Tests:** PostgreSQL 17 DB tests (`#6108` private invariant, duplicate guard, cascade delete/PDPL, AI-off manual minutes) + Playwright E2E + mobile 360px WCAG 2.2 AA.

### 3.3 Slice 2: To-do Timeblocking, My Work Calendar View & Vy Free-Slot Planner (`14A-2`, [#6751](https://github.com/DOS/Ludy/issues/6751), `shared-core`)
- **Schema & Runtime:**
  - Migration adding `duration_minutes integer CHECK (duration_minutes IS NULL OR (duration_minutes BETWEEN 15 AND 480))` and `calendar_event_id uuid` on `ludy_notes.todo`, plus adding `'todo'` to `ludy_kernel.calendar_event.kind` CHECK constraint.
  - Commands: `notes.todo.timeblock` (sets `due_at`, `duration_minutes`, `time_zone` on `ludy_notes.todo` and creates/updates an owner-scoped `kind = 'todo'` row in `ludy_kernel.calendar_event`) and `notes.todo.untimeblock` (clears timeblock & cancels linked `calendar_event`); completing/deleting/trashing a to-do cancels its future timeblock cleanly.
- **UI & AI:**
  - Add a **Lịch (Ngày / Tuần)** view tab in `apps/app/src/routes/my-work.tsx` overlaying `kernel.calendar.get` busy blocks + `ludy_meetings.calendar_agenda` (when Google/MS calendar read is enabled) + due & timeblocked to-dos, with 1-click timeblock picker (`15m / 30m / 60m / 120m`).
  - Extend `notes.vy.plan_inputs` (`modules/notes/src/vy.ts`) to supply free intervals derived from `kernel.calendar.get` + `availability_rule` so `Vy` daily schedule proposals fit real open gaps (tainted proposals requiring 1-click confirm; works without AI via manual timeblock buttons).
- **Tests:** DB tests (author isolation, duration bounds, calendar_event cleanup on complete/delete, conflict-free free-slot computation) + Playwright E2E + light/dark/360px mobile WCAG 2.2 AA.

### 3.4 Slice 3: Apple & Google Calendar `.ics` (`webcal://`) Subscription Feed (`14A-3`, [#6752](https://github.com/DOS/Ludy/issues/6752), `shared-core`)
- **Schema & HTTP Edge:**
  - Migration adding `ludy_notes.todo_feed` (`org_id`, `id`, `owner_user_id`, `token_sha256 text UNIQUE`, `include_titles boolean NOT NULL DEFAULT false`, `revoked_at timestamptz`, `created_at`, `updated_at`), `apply_tenant_rls`, author-only `RESTRICTIVE` policy, and updating `ludy_kernel.org_purge` to purge `ludy_notes.todo_feed` on offboarding.
  - Mount token-authenticated feed resolver (`apps/kernel/src/notes-todo-feed.ts`) on existing `GET /cal/:file` (`apps/kernel/src/http.ts`) mirroring `booking-feed.ts`: emits `VCALENDAR` (`REFRESH-INTERVAL;VALUE=DURATION:PT15M`), all-day `VEVENT` (`VALUE=DATE`) for `due_on`-only to-dos, timed `DTSTART`/`DTEND` for `due_at` + `duration_minutes`.
- **Privacy (`D-3`) & UI:**
  - Generic `SUMMARY` (`"Bận - Việc cá nhân"` / `"Busy - Personal to-do"`) unless member explicitly enables `include_titles = true` after reading disclosure. Token revokes automatically on member removal/disable and supports instant rotate/revoke in `My Work`.
  - Add Apple/Google `.ics` subscription modal/card in `My Work` (`webcal://` 1-click link for Apple Calendar, `https://` copy for Google Calendar "From URL", title visibility toggle).
- **Tests:** DB + invariant HTTP feed tests (default title masking, token revocation, member disable invalidation, ICS escaping/CRLF injection guard) + Playwright E2E.

### 3.5 Slice 4: Opt-in Two-Way Google Calendar & Apple iCloud CalDAV Write-Back (`14A-4`, [#6753](https://github.com/DOS/Ludy/issues/6753), `shared-core`)
- **Schema & Sync Worker:**
  - Migration adding `write_back_todos boolean NOT NULL DEFAULT false` and `todo_write_back_titles boolean NOT NULL DEFAULT false` on `ludy_kernel.calendar_connection`.
  - Extend `kernel.calendar.writeback_plan` (`packages/kernel/src/calendar-connections.ts`) and `apps/kernel/src/calendar-sync.ts` so connections with `write_back_todos = true` also sync `kind = 'todo'` active/cancelled events via existing Google Calendar (`calendar-google.ts`), Microsoft 365 (`calendar-microsoft.ts`), and Apple iCloud CalDAV (`calendar-caldav.ts`) adapters, honoring `todo_write_back_titles`, reusing `ludy_kernel.calendar_event_link`, retry backoff, and `cutOut()` busy-block filtering.
  - Disconnecting a connection, disabling `write_back_todos`, or leaving an org cleans up outbound calendar event links cleanly.
- **UI:** Per-connection toggle **"Đồng bộ việc cá nhân đã xếp khung giờ"** (+ optional **"Hiện tên việc"** toggle, default off) in `apps/app/src/routes/calendar-connections.tsx`.
- **Tests:** DB + adapter unit tests + mocked HTTP/CalDAV write-back integration tests + Playwright E2E.
