# Wave 15H: Notes & Todo Google/Apple Calendar Sync Polish + Bidirectional AI Meeting Notes Hub

Owner approval: 2026-12-09 (`line:projects`, `po:agy`, Epic `#7760`).
Baseline already live on `dev`/`main`: [ADR-0067](../adr/0067-notes-meeting-handoff-and-calendar-timeblocking.md), Wave 14A (`#6748`, `#6802`, `#6806`, `#6931`, `#6932`), and [Wave 15C](projects-calendar-meeting-notes-wave15c.md) (`#7083`), which already ship personal To-do timeblocking, My Work Day/Week calendar and Split Calendar Rail, personal `.ics`/`webcal://` subscription feeds for Apple Calendar and Google Calendar, opt-in outbound write-back and 2-way Google/Microsoft inbound reschedule/delete sync, and AI Meeting Notes handoff to Notes and Personal To-dos.

## Fit & OPC/SME Gate
- **Fit:** Solo founders and SMEs in Vietnam timeblock daily and weekly work across Google Calendar and Apple Calendar, and turn AI Meeting Notes into structured, actionable Ludy Notes and personal to-dos at least weekly.
- **Smallest slice:** Works immediately with zero OAuth or feed setup. Single-todo Google Calendar deep-link, single-event `.ics` download (for Apple Calendar / Outlook), and 1-click meeting prep and import work out of the box with sensible defaults.
- **AI part named:** `@Vy` in Notes becomes meeting-aware for follow-up drafts and action extraction, routed through the existing AI budget meter. All core calendar sync status, `.ics` export, `VALARM` reminders, meeting prep, and import flows run deterministically with AI off; a person approves every to-do creation, publish, and recap action.

## Security & Architecture Boundaries
- **Privacy by default (ADR-0037 & ADR-0067):** Personal to-dos remain strictly private to their author (`owner_user_id`). The public `.ics` subscription feed keeps `include_titles = false` by default so both `SUMMARY` and `VALARM` `DESCRIPTION` emit generic labels (`"Bận - Việc cá nhân"` / `"Busy - Personal to-do"`) unless the member explicitly opts in.
- **Client-side per-todo export:** Zero-setup Google Calendar deep-links and single-event `.ics` downloads run strictly client-side in the signed-in owner's browser with zero new public endpoints, zero token exposure, and RFC 5545 escaping + CRLF sanitization.
- **Minimal footprint:** Slices 1 and 2 introduce zero schema migrations, zero protected-path changes, zero shared-core changes, and zero `router.tsx` edits. Slice 3 adds only one `ludy_notes`-scoped function migration with zero new tables.

## Delivery Plan (3 Slices)

### Slice 1 (`#7761`): Unified Google/Apple Calendar Sync Status Bar in My Work, Quick Export & VALARM Reminders
- **Problem:** Calendar connection status (Google Calendar, Microsoft 365, Apple iCloud CalDAV, and personal `.ics` subscription feed) is buried in Settings (`settings/sales#booking-settings`), leaving users on My Work Calendar and Split Calendar Rail blind to whether external calendars are connected, synced, 2-way enabled, or expired. Individual dated/timeblocked to-dos lack zero-setup export to Google Calendar or Apple Calendar, and timed personal to-dos in the `.ics` feed lack `VALARM` alerts.
- **Scope (0 migrations, 0 protected paths, 0 shared-core, 0 `router.tsx` edits):**
  - Document Wave 15H in `docs/plan/notes-calendar-meetings-wave15h.md`.
  - Emit RFC 5545 `BEGIN:VALARM` (`ACTION:DISPLAY`, `TRIGGER:-PT10M`, privacy-safe `DESCRIPTION` matching masked/unmasked `SUMMARY`) for timed personal to-do events (`due_at` + `duration_minutes`) in `apps/kernel/src/notes-todo-feed.ts`, keeping all-day `VALUE=DATE` events alarm-free.
  - Add pure client-side `apps/app/src/lib/todo-calendar-export.ts` (`buildGoogleCalendarTodoUrl`, `buildSingleTodoIcs`, `downloadSingleTodoIcs`) and render `"Thêm vào Google Calendar"` + `"Tải tệp .ics"` actions in `TodoDetailEditor` whenever a to-do has `dueAt` or `dueOn`.
  - Add compact `MyWorkCalendarSyncBar` (`apps/app/src/components/my-work-calendar-sync-bar.tsx`) powered by `orpc.calendar.connections` and `orpc.notes.todos.feed.get`, rendered in both the My Work Calendar tab (`apps/app/src/routes/my-work.tsx`) and the Split Calendar Rail (`apps/app/src/components/my-work-split-calendar-rail.tsx`), with 1-click links to Settings (`settings/sales#booking-settings`) and `TodoFeedDialog`.
- **Verification:** Kernel unit tests (`apps/kernel/test/notes-todo-feed.test.ts`), frontend export + SSR component tests in `vi` and `en` (`apps/app/test/notes-wave15h-slice1-calendar.test.tsx`), `pnpm lint`, `node tools/ui-colors.mjs`, `pnpm docs:check`, and full CI.

### Slice 2 (`#7762`): Bidirectional AI Meeting Notes <-> Ludy Notes Hub
- **Problem:** Meeting-to-note handoff works only from inside a single meeting screen; inside Notes, users cannot pull unsaved summarized meetings, generate 1-click Meeting Prep Notes from upcoming calendar events, see live staleness + linked to-do counts, include optional published chapters, or ask `@Vy` for meeting-aware follow-ups.
- **Scope (0 migrations, 0 protected paths, 0 shared-core):**
  - Add unsaved summarized meetings inbox inside Notes and 1-click Meeting Prep Note creation from upcoming calendar events in Notes and My Work.
  - Add live staleness and linked-todos status banner on meeting-linked notes, optional published chapters in summary formatting, and meeting-aware `@Vy` follow-up actions in `NoteVyPanel` (metered, AI-off deterministic fallback, human approval).
- **Verification:** Unit, DB, and component tests covering pull-from-meetings, prep-note creation, staleness detection, chapter formatting, and `@Vy` follow-up proposals.

### Slice 3 (`#7763`): True 2-Way Apple iCloud / CalDAV Inbound Reschedule & Delete Sync + E2E
- **Problem:** Wave 15C Slice 3 reconciled inbound reschedules and deletes for Google Calendar and Microsoft 365, while Apple iCloud / CalDAV outbound timeblocks still lack inbound reconciliation when moved or removed in Apple Calendar.
- **Scope (1 `ludy_notes`-only function migration, 0 new tables):**
  - Extend CalDAV sync to reconcile moved or deleted Ludy-owned personal to-do timeblocks via XML-free `GET ludy-<externalId>.ics` with `synced_hash` loop prevention and ADR-0037 privacy invariants.
  - Add Playwright E2E coverage for My Work calendar sync status bar, quick export, and bidirectional meeting-note workflows.
- **Verification:** Kernel/DB tests for CalDAV inbound move/delete and loop guards plus Playwright E2E checks in CI.
