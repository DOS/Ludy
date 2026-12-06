# 0067. Notes & To-do Pro (Wave 14A): AI Meeting Notes Handoff, Timeblocking Calendar, and Google/Apple Calendar Sync

- Status: **Accepted** (owner JOY approved decisions `D-1`, `D-2`, `D-3` as `Option A` on `2026-12-06 08:00+07:00`, logged in [#1210 comment](https://github.com/DOS/Ludy/issues/1210#issuecomment-7448846623) for [notes-meetings-calendar-wave14a.md](../plan/notes-meetings-calendar-wave14a.md) and [#6748](https://github.com/DOS/Ludy/issues/6748)).
- Date: 2026-12-06
- Deciders: owner (JOY) approving `Option A` on `D-1` (AI Meeting Notes -> Note + Personal To-dos Handoff), `D-2` (2-Layer Calendar Integration: My Work Timeblock + `.ics` Feed + Opt-in Two-Way Write-Back), and `D-3` (Private-by-Default External Calendar Titles).
- Issues: [#6748](https://github.com/DOS/Ludy/issues/6748) (`Step 0` [#6749](https://github.com/DOS/Ludy/issues/6749), `Slice 1` [#6750](https://github.com/DOS/Ludy/issues/6750), `Slice 2` [#6751](https://github.com/DOS/Ludy/issues/6751), `Slice 3` [#6752](https://github.com/DOS/Ludy/issues/6752), `Slice 4` [#6753](https://github.com/DOS/Ludy/issues/6753)).
- Builds on: [ADR-0018](0018-untrusted-content.md), [ADR-0031](0031-module-enablement.md), [ADR-0037](0037-private-notes-and-todos.md), [ADR-0047](0047-meeting-notes-audio-and-transcripts.md), [ADR-0049](0049-member-scoped-vy.md), [ADR-0051](0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md), [ADR-0053](0053-per-org-app-enablement.md), [ADR-0055](0055-three-capture-paths-one-meeting.md), [ADR-0066](0066-projects-goals-custom-fields-automations.md), [DESIGN.md](../../DESIGN.md), and [scope.md](../product/scope.md).
- Plan: [notes-meetings-calendar-wave14a.md](../plan/notes-meetings-calendar-wave14a.md) (Vietnamese owner summary: [notes-meetings-calendar-wave14a.vi.md](../plan/notes-meetings-calendar-wave14a.vi.md)).

## Context and problem statement

Across `origin/dev`, Ludy already ships:
- Personal and shared Notes (`ludy_notes.note`) and personal To-dos (`ludy_notes.todo`, Todoist/Evernote v1 & v2 parity in [notes.md](../plan/notes.md) and [notes-v2.md](../plan/notes-v2.md)), strictly author-private (`owner_user_id = ctx_user_id()`, ADR-0037).
- AI Meeting Notes (`modules/meetings`), including a manual `notes.note.from_meeting_summary` button (with `#6108` attendees-only privacy fix) and team-task action item conversion (`kernel.task.create_from_meeting`).
- Kernel Calendar core (`ludy_kernel.calendar_event`, `ludy_kernel.calendar_connection`, `ludy_kernel.calendar_event_link`) supporting Google Calendar OAuth, Microsoft 365 OAuth, and Apple iCloud CalDAV busy-block reads plus write-back for `kind = 'booking'`, and per-member `.ics` subscription feeds (`/cal/:file`) for CRM Bookings and Social.

Three concrete product gaps remain for founders and SMEs:
1. **Disconnected Post-Meeting Handoff (`D-1`):** Finishing/publishing a meeting does not create a Note + personal To-dos together, `notes.note.from_meeting_summary` creates duplicates on repeated clicks, and meeting action items only turn into org-visible team tasks rather than private personal to-dos with erasure cascade.
2. **Isolated Personal Planning (`D-2`):** `My Work` (`apps/app/src/routes/my-work.tsx`) lacks Day/Week timeblocking against `kernel.calendar.get` busy blocks and `meetings.agenda`, personal to-dos lack duration/calendar-event bindings, `.ics` feeds do not exist for personal to-dos, and external calendar write-back ignores non-booking blocks.
3. **External Calendar Title Exposure Risk (`D-3`):** Personal to-dos frequently contain sensitive founder/client details (`ADR-0037`), so pushing raw to-do titles into external `.ics` links or shared external calendars by default would risk accidental disclosure.

## Decision options

### D1. AI Meeting Notes -> Note + Personal To-dos Handoff (`D-1`)

- **Option A (Accepted): 1-click publish handoff (default-checked opt-in in `meetings.result.publish`) + 1-click handoff on reviewed summary / per action item, inside recorder user context.**
  - Preserves ADR-0047/0049 human review boundary (`DRAFT_NOT_REVIEWED` taint gate) and author-only RLS on `ludy_notes.todo*` (no system-role bypass).
  - Enforces `#6108` strictly server-side (`meeting.visibility === 'org' ? 'org' : 'private'`; attendees-only meetings ALWAYS produce a `private` note).
  - Adds immutable `source_meeting_id` and `source_action_item_id` on `ludy_notes.todo` for idempotent deduplication and cascading deletion on meeting delete, retention purge, recorder redaction, and PDPL erasure.
  - Works 100% with AI off (manual minutes + manual action items).
- **Option B:** Background worker auto-publishes notes silently when Vy finishes summarizing without human review. Rejected: conflicts with ADR-0049 author-only `ludy_notes.todo` RLS and ADR-0047 review gate, and creates noise notes for short calls.
- **Option C:** Manual-only post-publish button without default-checked publish toggle. Rejected: creates unnecessary friction after meetings when founders want notes + action items captured together.

### D2. Google Calendar & Apple Calendar Integration for Notes & To-dos (`D-2`)

- **Option A (Accepted): 2-layer architecture reusing existing Kernel Calendar + Google/Microsoft/CalDAV + `GET /cal/:file` infrastructure.**
  - **Layer 1 (`14A-2` + `14A-3`):** Timeblocking in `My Work` (optional `duration_minutes` + `calendar_event_id` on `ludy_notes.todo`, `kind = 'todo'` on `ludy_kernel.calendar_event`, Day/Week Calendar view + Vy free-slot planner `notes.todo_plan`) plus a per-member revocable RFC 5545 `.ics` subscription feed (`ludy_notes.todo_feed`, `webcal://`, `REFRESH-INTERVAL:PT15M`) working out-of-the-box with Apple Calendar (macOS/iOS) and Google Calendar with zero OAuth setup.
  - **Layer 2 (`14A-4`):** Opt-in two-way write-back (`write_back_todos` on `ludy_kernel.calendar_connection`) extending `kernel.calendar.writeback_plan` and `calendar-sync.ts` so timeblocked to-dos sync to Google Calendar, Microsoft 365, and Apple iCloud CalDAV, reusing `calendar_event_link`, backoff, and `cutOut()` logic.
  - Note on Apple iCloud CalDAV: `packages/channel/src/calendar-caldav.ts` intentionally supports `busy()` + `writeEvent()`/`deleteEvent()` without an XML multistatus parser, so combining `CalDAV` (busy + write-back) with the `.ics` `webcal://` feed covers Apple users cleanly without adding XML parsing risk to the kernel image.
- **Option B:** Build `.ics` 1-way feed only without two-way Google/CalDAV write-back. Rejected: existing Google/Apple CalDAV write-back engine is already 90% present (`calendar-sync.ts`), and timeblocked tasks benefit from immediate external event sync when members opt in.

### D3. Privacy-by-Default External Calendar Titles (`D-3`)

- **Option A (Accepted): Private generic titles by default.**
  - `ludy_notes.todo_feed` defaults to `include_titles = false` (emitting generic `"Bận - Việc cá nhân"` / `"Busy - Personal to-do"` in VEVENT `SUMMARY`), with an explicit member opt-in toggle and disclosure; feed tokens revoke automatically on member removal/disable.
  - `ludy_kernel.calendar_connection.write_back_todos` defaults to `false` per connection, with explicit opt-in and optional title masking, and removes synced events on disconnect or member removal.
- **Option B:** Expose raw to-do titles on `.ics` URLs and external calendars by default. Rejected: bearer `.ics` URLs and shared office Google/Apple calendars would expose private tasks (`ADR-0037`).

## Key security, tenancy, erasure, and governance invariants

1. **Multi-tenant isolation & RLS:** `ludy_notes.todo_feed` carries `org_id`, `PRIMARY KEY (org_id, id)`, `ludy_kernel.apply_tenant_rls`, and `RESTRICTIVE` author policy (`owner_user_id = ctx_user_id()`). `ludy_notes.todo` keeps strict author-only RLS.
2. **Meeting visibility & PDPL/erasure (`#6108`, `#5888`, `#6036`):** Meeting-derived notes and personal to-dos never outlive deleted, purged, redacted, or PDPL-erased source meetings, and attendees-only meetings never widen to org-visible notes.
3. **AI-first + human approval:** Named coworker `Vy` only drafts meeting action items (human review before publish) and daily timeblock plans (`notes.todo_plan`, tainted proposals confirmed by 1-click user action); zero autonomous AI writes to external calendars or task tables.
4. **Shared-core & Step 0 discipline:** Touching `ludy_kernel.calendar_event`, `ludy_kernel.calendar_connection`, `ludy_kernel.org_purge`, `apps/kernel/src/http.ts`, or invariant suites routes through `Step 0` (`#6749`) first and triggers `shared-core` Platform PO review plus independent security review.

## Consequences

- **Benefits:** Closes the end-to-end daily loop (`Meeting -> Note & Personal To-dos -> Timeblocked Calendar -> Apple/Google Calendar`) for founders and SMEs with zero duplicate infrastructure, zero OAuth prerequisite for Apple/Google `.ics`, and strict privacy guarantees.
- **Tradeoffs:** Two-way calendar write-back for external CalDAV/Google calendars requires opt-in per connection, and Apple CalDAV read-side remains busy-block + `.ics` subscription rather than raw XML event parsing.
