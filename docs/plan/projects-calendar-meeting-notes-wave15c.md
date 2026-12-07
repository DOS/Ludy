# Wave 15C: Calendar & AI Meeting-to-Note Seamless Upgrade

Owner approval: 2026-12-07 23:35 +07:00 (`line:projects`, `po:agy`).
Baseline already live on `dev`/`main`: [ADR-0067](../adr/0067-notes-meeting-handoff-and-calendar-timeblocking.md) and Wave 14A (#6748, #6802, #6806, #6931, #6932), which already ship personal To-do timeblocking, My Work Day/Week calendar, personal `.ics`/`webcal://` subscription feeds for Apple Calendar & Google Calendar, opt-in outbound write-back to Google/Microsoft/CalDAV, and default-checked AI Meeting Notes -> Note + Personal To-dos handoff on publish.

## Fit & OPC/SME Gate
- **Fit:** Small teams and solo founders in Vietnam run weekly/daily client calls, keep notes, and schedule work across Google Calendar and Apple Calendar.
- **Smallest slice:** Works with zero setup using existing Notes, My Work, and Meetings modules; no new infrastructure, no new protected paths, and no schema migrations required.
- **AI part named:** Vy and AI Note Taker summarize meetings and suggest free calendar slots through the existing AI budget meter; all core meeting-to-note handoff, refresh, calendar views, and sync work deterministically with AI off; humans confirm publish, refresh, and timeblock actions.

## Remaining Gaps Addressed in Wave 15C

### Slice 1: Rich Meeting Notes Handoff, Deterministic Meetings Bucket & Safe Refresh
- **Problem:** `NoteSummary` does not expose `sourceMeetingId` or `sourceKind`, so the Notes sidebar `"Meetings"` bucket relies on title/tag keyword heuristics and misses meetings with arbitrary titles. `formatMeetingSummaryNote()` omits meeting date/time and published action items (`- [ ]`), cannot target a notebook, and re-publishing edited minutes silently returns the stale v1 note.
- **Scope (zero protected paths, zero migrations):**
  - Expose `sourceMeetingId` and `sourceKind` on `NoteSummary` (`packages/kernel-contract/src/notes.ts`, `modules/notes/src/notes.ts`).
  - Update `matchesNotesBucket(note, 'meetings')` in `apps/app/src/lib/notes.ts` to match `note.sourceMeetingId !== null` deterministically (keeping keyword fallback), and render a `"From meeting"` / `"Từ cuộc họp"` badge plus a linked-meeting jump-back and refresh banner in `apps/app/src/routes/notes.tsx`.
  - Enrich `formatMeetingSummaryNote()` to include meeting date/time (`heldAt`) and published action items checklist (`- [ ] ...` with due date).
  - Add optional `notebookId` to `notes.note.from_meeting_summary`, `meetings.result.publish`, and the notebook picker in `apps/app/src/components/meeting-results.tsx`.
  - Add explicit `notes.note.refresh_from_meeting_summary` command (`modules/notes/src/notes.ts`, `apps/kernel/src/notes-meeting-summary.ts`, contract) that snapshots the existing note into `ludy_notes.note_version` before updating body/title from latest published minutes, preserving #6108 visibility, taint, and erasure invariants.
- **Verification:** Unit/DB tests for `NoteSummary` meeting fields, enriched formatting, `notebookId` placement, and version-snapshotted refresh; component tests for Notes Meetings bucket, editor banner, and refresh action.

### Slice 2: Project Tasks on My Work Calendar & Apple Calendar UX Polish
- **Problem:** Assigned Project/Team tasks (`MyWorkTask` from `ludy_kernel.task`) with due dates do not appear on My Work Calendar view or Split Calendar Rail (`mergeMyWorkCalendarItems`), and users cannot schedule a personal focus timeblock from a team task in one click. Meanwhile, `calendar-connections.tsx` shows a generic Nextcloud CalDAV form without clear guidance for Apple Calendar users (1-click `webcal://` subscription vs iCloud CalDAV App-Specific Password).
- **Scope (zero protected paths, zero migrations):**
  - Extend `mergeMyWorkCalendarItems` (`apps/app/src/lib/my-work.ts`), `apps/app/src/routes/my-work.tsx`, and `apps/app/src/components/my-work-split-calendar-rail.tsx` to display assigned `MyWorkTask` items with due dates (distinct visual badge) and a 1-click `"Schedule focus block"` / `"Lên khối giờ cá nhân"` action that creates/prefills a personal timeblocked todo linked to that team task without crossing `ludy_kernel.task` / `ludy_notes.todo` ownership boundaries.
  - Polish `apps/app/src/routes/calendar-connections.tsx` with a dedicated Apple Calendar guidance card clearly contrasting 1-click Apple Calendar `webcal://` subscription (opening/linking directly to the personal To-do feed) vs iCloud/Nextcloud CalDAV App-Specific Password setup, with 44 px mobile touch targets.
- **Verification:** Component & helper tests (`apps/app/test/my-work-calendar-tasks.test.tsx`), `oxlint --deny-warnings`, `ui-colors.mjs`, full `vi.ts`/`en.ts` parity.

### Slice 3: 2-Way Inbound External Calendar Reschedule & Delete Sync (Google & Microsoft 365)
- **Problem:** Outbound write-back pushes personal To-do timeblocks to Google Calendar and Microsoft 365, but moving or deleting a Ludy-created timeblock inside Google Calendar or Outlook does not sync back to `ludy_notes.todo`.
- **Scope (zero protected paths, zero migrations):**
  - Extend `apps/kernel/src/calendar-sync.ts` and `modules/notes/src/todos.ts` (kernel command) so connections with `write_back_todos = true` and `read_events = true` reconcile externally rescheduled or deleted Ludy-owned `todo` events (`calendar_event_link.external_id`) back to `ludy_notes.todo.due_at` / `duration_minutes` (or clear the timeblock when deleted externally), using `synced_hash` to prevent ping-pong write loops and preserving ADR-0037 privacy (`title = NULL` on `ludy_kernel.calendar_event`).
- **Verification:** Kernel/unit/DB tests covering inbound move, inbound delete, loop prevention via `synced_hash`, and `write_back_todos = false` guard.
