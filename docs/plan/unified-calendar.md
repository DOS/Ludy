# Unified Calendar Workspace inside Teamwork (#13237)

- **Date:** 2026-12-27
- **Issue:** https://github.com/DOS/Ludy/issues/13237 (`priority:P2`, `line:frontend`, `web`)
- **Co-owners:** Platform & Frontend PO (shell navigation, AppRail pinning, responsive Day/Week/Month UX) and Teamwork PO (calendar aggregation, internal events, Meetings/Tasks/Notes sync, Vy scheduling tools)
- **Status:** Approved by Owner (UC-1A, UC-2A, UC-3A) and Teamwork PO on 2026-12-27; ready for Slice 1 implementation
- **Related Docs:** [calendar.md](./calendar.md), [scope.md](../product/scope.md), [ui-shell-top-bar-and-home.md](./ui-shell-top-bar-and-home.md), [AGENTS.md](../../AGENTS.md), [DESIGN.md](../../DESIGN.md)

---

## 1. Why & OPC/SME AI-First Scope Gate

Vietnamese solo founders, household businesses, and SME teams work across mixed Windows and macOS laptops. Unlike macOS-only Apple Calendar, Windows users lack a cohesive native schedule view, and inside Ludy today time-bound work is split across separate screens: external calendar connections (`Settings > Bán hàng`), `Meetings` today/upcoming lists, `My Work` personal to-dos, `Tasks` due dates, `CRM Bookings`, `HR Leave`, and `Finance Tax Calendar`.

Checked against [AGENTS.md](../../AGENTS.md) and [docs/product/scope.md](../product/scope.md):

1. **Fit:** Directly serves daily and weekly schedule coordination for SME owners, managers, sales, HR, and accountants. Keeps enterprise bloat out of scope (no conference-room hardware panels, no Exchange/CalDAV setup wizards in the Calendar pane, no multi-org agency scheduling consoles). Per [scope.md](../product/scope.md) §1, **Google Calendar** is the primary external provider; existing Microsoft 365 or CalDAV connections render passively if already linked.
2. **Smallest useful slice:** A single member opens Unified Calendar inside Teamwork with zero extra setup and immediately sees their connected Google Calendar events, Ludy Meetings, My Tasks / My Work items, and enabled domain deadlines in a Day/Week/Month grid, and can pin Calendar to the left `AppRail` in 1 click.
3. **AI part named (`Vy` only, strictly AI-off safe):**
   - **Vy (`gm`)** is the sole user-facing conversational and task-dispatch coworker across Ludy ([DESIGN.md](../../DESIGN.md) §1.1, [#1210](https://github.com/DOS/Ludy/issues/1210)). In Unified Calendar, Vy:
     1. Finds open slots across teammates and drafts internal/external meeting proposals (`ProposalSurface` dashed framing).
     2. Prepares pre-meeting context briefs from linked CRM deals, prior meetings, and open tasks (reusing existing brief sources).
     3. Drafts reschedule proposals when newly created events or bookings collide with existing commitments.
   - **Budget & safety:** Every model call goes through the AI budget meter (`metered(...)` under `withAiScope` with a dedicated `AI_FEATURES` key). AI output stays tainted; deterministic slot computation decides validity and a human explicitly approves any external invite, reschedule message, or external write-back.
   - **AI off:** The entire calendar grid, layer toggles, event creation, click-drag timeblocking, Google Calendar sync, and deterministic teammate free-slot finder work 100% with AI turned off or out of budget.
   - **No separate calendar chatbot:** Per [AGENTS.md](../../AGENTS.md) and [#1210](https://github.com/DOS/Ludy/issues/1210), Calendar adds zero `"Hỏi <name>"` buttons, zero calendar-specific chat drawers, and zero coworker chat switchers.

---

## 2. Navigation & UX Architecture

### 2.1 Placement in Suite -> App -> Feature Group -> Module

Per owner decision on 2026-12-27 ([#13237](https://github.com/DOS/Ludy/issues/13237)), Unified Calendar lives inside the **Teamwork (`Cộng tác`)** app so Ludy preserves its clean 9-app catalog (`APP_IDS` in [packages/kernel-contract/src/apps.ts](../../packages/kernel-contract/src/apps.ts): `messenger`, `teamwork`, `finance`, `crm`, `marketing`, `hr`, `sign`, `analytics`, `ai`) on `ludy.vn` and in the app switcher.

- **Canonical route:** `/$slug/calendar` (matches Teamwork's flat route convention in [packages/kernel-contract/src/screens.ts](../../packages/kernel-contract/src/screens.ts): `/$slug/tasks`, `/$slug/projects`, `/$slug/notes`, `/$slug/meetings`, `/$slug/my-work`).
- **Module ownership:** Declared in `KERNEL_SCREENS` (`app: 'teamwork'`, `group: 'work'`, `path: 'calendar'`, `label: 'calendar'`) so Calendar stays available even when optional modules (`meetings`, `notes`, `crm`, `hr`, `finance`, `social`) are turned off per org (`LUDY_MODULES` / `apps_off`). Each optional calendar layer appears only when its module is installed and the caller's role permits it.
- **Sidebar & Command Palette (`Ctrl K` / `⌘K`):**
  - Added to `ITEM_ORDER.teamwork` in [apps/app/src/lib/apps.ts](../../apps/app/src/lib/apps.ts): `['tasks', 'calendar', 'projects', 'notes', 'meetings']` (confirmed in Decision UC-2).
  - Added to `NAV_KEYWORDS` in `apps/app/src/lib/apps.ts`: `'lich lich bieu calendar schedule cuoc hop hop su kien'`.
  - Bookmarkable URL search params: `?view=day|week|month&date=YYYY-MM-DD`.

### 2.2 1-Click Pin to Left `AppRail` & `#13236` Compatibility

Ludy already ships per-user, per-org sub-app pinning backed by `localStorage` and Postgres sync (`navPrefs`):
- Store & sync controller: [apps/app/src/lib/app-rail-pins.ts](../../apps/app/src/lib/app-rail-pins.ts) (`VALID_PINNABLE_NAV_PATHS`, `createAppRailPinSyncController`, `resolvePinnedNavItems`).
- Rail rendering: [apps/app/src/components/app-rail.tsx](../../apps/app/src/components/app-rail.tsx) (`PinnedRailItem`, `rail-pinned-section`, `onUnpinItem`, `onReorderPin`).

Because `/$slug/calendar` is declared as a Teamwork `NavItem`, it automatically enters `VALID_PINNABLE_NAV_PATHS` with zero new pin storage tables.

- **1-click Pin CTA:** The Calendar page header renders an accessible toggle button (`Ghim lên thanh trái` / `Bỏ ghim thanh trái`, icon + label on desktop, `>= 44px` target on mobile) wired to the existing `applyEdit({ type: 'toggle', to: '/$slug/calendar' })` handler in [apps/app/src/routes/org-layout.tsx](../../apps/app/src/routes/org-layout.tsx). Users can also pin/unpin from the Teamwork sidebar item menu.
- **Interop with [#13236](https://github.com/DOS/Ludy/issues/13236) (single active box + drag-to-reorder):**
  - When pinned, Calendar renders as a single clean active card in `AppRail` (no nested inner icon tile, no redundant hover tooltip overlapping visible stacked labels) and supports reordering via the existing pin reorder menu and `#13236` drag/keyboard reorder patterns without duplicating storage keys.
  - Because `AppRail` suppresses parent `currentAppId` highlighting whenever `activePinnedTo === '/$slug/calendar'`, pinning Calendar gives Lark-style 1-click access while keeping `Teamwork` visually distinct.

### 2.3 Desktop Layout (`>= md`, Lark-Inspired)

```text
+---------------------------------------------------------------------------------------------------+
| Top Bar (48px global)                                                                             |
+------+---------------+----------------------------------------------------------------------------+
| Rail | Calendar Pane | Toolbar: [Hôm nay] [<] [>] Tháng 12, 2026 (GMT+7)   [Ngày|Tuần|Tháng]      |
| 76px | (240px,       |          [Ghim thanh trái]  [+ Tạo sự kiện]                                |
|      | collapsible)  +----------------------------------------------------------------------------+
| [Vy] |               | All-day strip: [VN Holiday] [Tax: Tờ khai GTGT] [Leave: Minh (Nghỉ phép)]  |
| ---- | [Mini Month]  +------+-----------+-----------+-----------+-----------+-----------+---------+
| Pin: |  T2 T3 T4...  | GMT  | T2 21     | T3 22     | T4 23     | T5 24     | T6 25     | T7 26   |
| [Lịch|               | +7   |           |           |           |           |           |         |
| ---- | Lịch của tôi  | 08:00| [Meeting] |           |           |           |           |         |
| [Tin]| [x] Lịch tôi  | 09:00|           | ==now===  | [Booking] |           |           |         |
| [Cộn]| [x] Việc tôi  | 10:00|           | | - - - | |           | [Task TB] |           |         |
| [Tài]| [x] Cuộc họp  | 11:00|           | |Tentat.| |           |           |           |         |
| ...  | [ ] Đồng ngh. | ...  |           | | - - - | |           |           |           |         |
|      | [x] Lịch hẹn  |      | (Click-drag empty slot to create event in Slice 2)                  |
|      | [ ] Nghỉ/PV   |      |                                                                     |
|      | [ ] Lịch thuế |      |                                                                     |
|      | [ ] Marketing |      |                                                                     |
|      |               |      |                                                                     |
|      | [Google Sync] |      |                                                                     |
+------+---------------+----------------------------------------------------------------------------+
```

Key desktop interaction details:
- **Left Calendar Pane (`240px`, collapsible):**
  - Register `/$slug/calendar` in `isFullBleedWorkspacePath` ([apps/app/src/lib/project-nav-prefs.ts](../../apps/app/src/lib/project-nav-prefs.ts)) from Slice 1 so the calendar workspace matches full-width Teamwork layout alignment ([#13238](https://github.com/DOS/Ludy/issues/13238)).
  - **Mini-month picker:** Highlights today, the active week/day window, and shows subtle dots on dates with events. Clicking a date jumps the main grid immediately.
  - **Layer checkboxes (persisted per user + org in `localStorage`):**
    - Default ON: `Lịch của tôi` (`my_calendar`), `Việc của tôi` (`my_tasks`), `Cuộc họp` (`meetings`, if module on), `Lịch hẹn khách` (`crm_bookings`, if `crm` on).
    - Default OFF (1-click toggle): `Nghỉ phép & Phỏng vấn` (`hr_events`, if `hr` on & permitted), `Lịch thuế` (`finance_tax`, if `finance` on & member+), `Bài đăng Marketing` (`social_posts`, if `social` on).
    - `Lịch đồng nghiệp` (`teammates`, Slice 3): inline org member picker (up to 5 teammates) overlaying free/busy blocks.
  - **Google Calendar connection footer:** Shows sync freshness (`Đã đồng bộ 5 phút trước`) or a direct `Kết nối Google Calendar` button reusing the existing OAuth flow in [apps/app/src/routes/calendar-connections.tsx](../../apps/app/src/routes/calendar-connections.tsx).
- **Views:**
  - **Week (default):** 7-day time grid (Mon-Sun, Vietnamese standard) with working hours shaded from `ludy_kernel.availability_rule` (default Mon-Fri 08:00-17:00 `Asia/Ho_Chi_Minh`). Auto-scrolls to 07:30 or current hour on initial load.
  - **Day:** Single-day full-width time grid for dense schedules and focus timeblocking.
  - **Month:** 5-or-6-week grid (max 42 visible days) showing up to 3 chips per cell plus a `+N thêm` popover for overflow days.
- **Visual grammar (light + dark mode, WCAG 2.2 AA contrast):**
  - **Red current-time indicator line:** 2px red hairline + 8px leading dot across today's column, updating every minute.
  - **Tentative / unaccepted invites:** Dashed border (`border-dashed`), reduced fill opacity, and explicit `Chưa phản hồi` / `Có thể tham gia` status text so status never relies on color alone.
  - **Layer differentiation:** Semantic left accent bar + distinct source icon (`NavIcon` / Lucide) per layer; never pure color-only encoding.
  - **Overlap layout:** Deterministic interval-graph column packing for concurrent timed events so cards never obscure one another.
  - **Detail popover / sheet:** Clicking any event shows title, time + IANA zone, source badge, RSVP status, allowlisted video join button (`Google Meet` / `Zoom` / `Teams`), and 1-click deep link to the owning screen (`/$slug/meetings/$id`, `/$slug/bookings`, `/$slug/tasks/$id`, `/$slug/my-work`, `/$slug/accounting/tax-calendar`, `/$slug/hr/attendance`).
  - **Create Event & click-drag (Slice 2):** Primary `+ Tạo sự kiện` button plus pointer click-drag on Day/Week empty grid cells (15-minute snap) and keyboard shortcut (`c` when focus is outside inputs) opening a compact modal pre-filled with `[startsAt, endsAt]`.

### 2.4 Mobile Layout (`< md`, `375px` Viewport)

- **Default mobile view:** **Day / Agenda** with a compact horizontal 7-day swipeable date strip at top (users can still switch to a compact Month calendar sheet).
- **Controls:** Mini-month picker and layer checkboxes move into a bottom/side `Sheet` triggered by a single `Bộ lọc` button with active-layer count badge.
- **Accessibility & touch targets:**
  - Every tappable control (day strip cells, `+` create button, `Hôm nay`, view selector, filter button, event cards, sheet close button) enforces `min-h-11 min-w-11` (`>= 44px`).
  - Strict `overflow-x-hidden` on the workspace container with zero horizontal page scroll at `375px`.
  - Full keyboard traversal (roving date focus, `Escape` closes popovers/sheets and restores focus to trigger, `aria-live="polite"` announces range changes and created/updated events).

---

## 3. Existing Backend Reuse & Aggregation Contract

An audit of `origin/dev` shows roughly **70% of the required backend already exists**. Unified Calendar must reuse these authoritative tables, RLS policies, and sync pipelines rather than creating parallel event stores.

### 3.1 Inventory of Existing Calendar Data Sources

| Layer ID | Source Domain | Existing Tables & Code | Existing Access & Privacy Rules | Deduplication & Gap to Close |
| :--- | :--- | :--- | :--- | :--- |
| `my_calendar` | Kernel manual events, time off, working hours | `ludy_kernel.calendar_event`, `ludy_kernel.availability_rule` ([packages/kernel/src/calendar.ts](../../packages/kernel/src/calendar.ts)) | Member reads/edits own rows only (`user_id = caller`); viewers read-only (`EDITORS` for writes). | Slice 1 reads `manual` + `time_off` + external busy fallback. Slice 2 adds `kernel.calendar.event.update`, internal attendees, and RSVP. |
| `my_calendar` / `meetings` | Connected external calendars (Google primary; Microsoft/CalDAV passive) | `ludy_kernel.calendar_connection`, `ludy_meetings.calendar_agenda` ([apps/kernel/src/calendar-sync.ts](../../apps/kernel/src/calendar-sync.ts), [packages/channel/src/calendar-google.ts](../../packages/channel/src/calendar-google.ts)) | `calendar_connection` and `calendar_agenda` are strictly owner-only under RLS (no admin/other-member reads); OAuth tokens sealed via `CredentialBroker`, opened only in worker. | **Gap:** Sync window is currently `[-1d, +7d]` (`AGENDA_BACK_MS`/`AGENDA_AHEAD_MS`), drops all-day events, and drops `self.responseStatus` even though `EVENTS_FIELDS` already fetches it. Extend to `[-7d, +45d]`, keep `all_day` and `rsvp_status` (`accepted` / `tentative` / `needs_action` / `declined`), and exclude `declined` rows from active grid items by default. |
| `meetings` | Ludy Meetings (scheduled/recorded) | `ludy_meetings.meeting`, `ludy_meetings.calendar_agenda` ([modules/meetings/src/agenda.ts](../../modules/meetings/src/agenda.ts)) | Member reads meetings they recorded, were added as reader to, or org-visible meetings under `ludy_meetings` RLS. | Deduplicate against `calendar_agenda` via `calendar_agenda.meeting_id` and `dedupeCachedEvents` (same `external_id + starts_at` across twin calendars). |
| `my_tasks` | Personal to-dos & assigned team/project tasks | `ludy_notes.todo` ([modules/notes/src/todos.ts](../../modules/notes/src/todos.ts)), `ludy_kernel.task`, `ludy_kernel.calendar_event` (`kind = 'todo'`) | `ludy_notes.todo` is strictly private to `owner_user_id` under RLS (ADR-0037); `calendar_event(kind='todo')` stores `title = NULL`. `ludy_kernel.task` filtered to `assignee_user_id = caller` and non-completed status. | Deduplicate timeblocked to-dos against `calendar_event(kind='todo')` so each to-do renders once with its real title for the owner alone. Untimed due dates appear in the all-day strip. |
| `crm_bookings` | CRM client bookings | `ludy_crm.booking`, `ludy_crm.event_type` ([modules/crm/src/bookings.ts](../../modules/crm/src/bookings.ts)) | Member sees bookings they host or co-host; `owner`/`admin` see all org bookings; `viewer` sees none. | Deduplicate against `calendar_event(kind='booking')` via `booking.calendar_event_id` so the calendar shows enriched booking details (event type, guest name, Meet link, deal link) once. |
| `hr_events` | HR team leave & recruiting interviews | `ludy_hr.leave_request` ([modules/hr/src/leave-calendar.ts](../../modules/hr/src/leave-calendar.ts)), `ludy_hr.candidate` (`interview_event_id`, `interview_starts_at`) | Reuses `hr.team.leave_calendar.read` verbatim: `staff_peer` gets approved OOO dates only (zero `kind`, `reason`, medical/BHXH, pending rows, or pay). Interviews scoped to `interviewer_user_id = caller` or `owner`/`admin`. | Deduplicate interviews against `calendar_event` via `candidate.interview_event_id`. |
| `finance_tax` | Vietnam tax compliance deadlines | `finance.tax_calendar.hub` ([modules/finance/src/tax-calendar-hub.ts](../../modules/finance/src/tax-calendar-hub.ts)), `taxDues(...)` | Scoped to one `legalEntityId` via `resolveLegalEntity` and caller RLS (`le_scope`); hidden for Global Pack orgs where VN-only routes are hidden, or projects international FYE milestones when configured. | Project filing deadlines within `[from, to)` as read-only all-day compliance chips linking to `/$slug/accounting/tax-calendar`. |
| `social_posts` | Marketing scheduled posts | `ludy_social.post_variant`, `ludy_social.post` ([modules/social/src/calendar-feed.ts](../../modules/social/src/calendar-feed.ts)) | Respects caller channel RLS; only `scheduled` / `published` variants with `coalesce(queue_slot_at, scheduled_at)` in range. | Read-only timed chips linking to `/$slug/social/$postId`. |
| Holidays | Vietnamese public holidays & org overrides | `listEffectiveHolidaysForYear` (`@ludy/kernel-contract`), `ludy_hr.org_holiday_override` | Pure deterministic table + optional org-scoped override query when `hr` is enabled. | Rendered as non-blocking all-day banner chips. |

### 3.2 Unified Read Contract (`calendar.unifiedRange`)

Add a single oRPC query `calendar.unifiedRange` orchestrated at the `apps/kernel` composition root so the UI loads the entire calendar grid in one round-trip with strict bounds, zero N+1 queries, and zero cross-module imports:

- **Composition root / zero cross-module imports:** Keep `packages/kernel` strictly free of imports from `modules/*`. Define a lightweight `CalendarLayerProvider` interface in `packages/kernel` (declaring `layerId`, `moduleId`, and a bounded `readRange(ctx, input)` handler) and register/compose enabled module providers in `apps/kernel`. Each mounted module contributes its own bounded layer query, guaranteeing zero cross-module imports and zero missing-table errors under `LUDY_MODULES` or per-org `apps_off`.

**Input (`zCalendarUnifiedRangeInput`):**

```ts
{
  from: string; // ISO-8601 datetime with offset
  to: string;   // ISO-8601 datetime with offset; 0 < (to - from) <= 42 days
  timeZone: string; // Validated IANA time zone (default 'Asia/Ho_Chi_Minh')
  layers: Array<
    | 'my_calendar'
    | 'my_tasks'
    | 'meetings'
    | 'crm_bookings'
    | 'hr_events'
    | 'finance_tax'
    | 'social_posts'
  >;
  legalEntityId?: string; // Optional UUID for finance_tax le_scope
  teammateUserIds?: string[]; // Slice 3 only, max 5 distinct org member UUIDs
}
```

**Output (`CalendarUnifiedRangeResult`):**

```ts
{
  from: string;
  to: string;
  workingHours: WorkingHours;
  holidays: Array<{
    date: string; // YYYY-MM-DD
    name: string;
    kind: 'public' | 'org_override';
  }>;
  items: CalendarGridItem[]; // Capped at 500 items total, 150 per layer
  layerMeta: Record<
    CalendarLayerId,
    {
      available: boolean; // false if module disabled or caller lacks permission
      truncated?: boolean;
      connected?: boolean; // for my_calendar external sync status
      lastSyncedAt?: string | null;
    }
  >;
  // Slice 3: strictly free/busy intervals, zero titles or PII
  teammates?: Array<{
    userId: string;
    displayName: string;
    busy: Array<{
      startsAt: string;
      endsAt: string;
      status: 'busy' | 'out_of_office';
    }>;
  }>;
}
```

**Normalized `CalendarGridItem`:**

```ts
{
  id: string; // Stable namespaced ID: 'evt:<uuid>', 'agenda:<uuid>', 'booking:<uuid>', etc.
  layer: CalendarLayerId;
  sourceKind:
    | 'manual'
    | 'time_off'
    | 'external_google'
    | 'external_microsoft'
    | 'external_caldav'
    | 'meeting'
    | 'todo'
    | 'task'
    | 'booking'
    | 'hr_leave'
    | 'hr_interview'
    | 'tax_deadline'
    | 'social_post';
  title: string; // Already privacy-filtered server-side
  startsAt: string; // ISO-8601 UTC
  endsAt: string;   // ISO-8601 UTC
  allDay: boolean;
  rsvpStatus: 'accepted' | 'tentative' | 'needs_action' | 'declined' | 'none'; // 'declined' rows excluded from active grid by default
  editable: boolean; // true only for caller's own manual/time_off/internal events
  joinUrl: string | null; // Allowlisted https:// Meet/Zoom/Teams URL only
  deepLink: { to: string; params?: Record<string, string>; search?: Record<string, string> } | null;
  meta: {
    calendarEventId?: string;
    meetingId?: string;
    bookingId?: string;
    bookingStatus?: string;
    dealId?: string;
    taskId?: string;
    todoId?: string;
    inviteeCount?: number;
    taxReadiness?: string;
    priority?: string;
  };
}
```

**Performance & Query Discipline:**
- **Hard 42-day ceiling:** Covers a full 6-row Month view while keeping every index scan tight.
- **Zero N+1:** Each requested, enabled, and permitted layer runs at most one bounded SQL query (with `LIMIT 151` to detect `truncated`) inside the caller's RLS transaction, using existing `(org_id, user_id, starts_at)` / `(org_id, starts_at)` indexes. Unrequested or disabled layers execute zero queries.
- **Zero live external HTTP calls on render:** Page loads read strictly from Postgres (`calendar_event` + `calendar_agenda`). An optional rate-limited "Đồng bộ ngay" (`calendar.syncNow`) button enqueues a background worker sync job (`1` request per connection per 2 minutes) and updates the UI via the existing invalidation stream.
- **O(N) deduplication:**
  1. `crm_bookings` supersedes `calendar_event(kind = 'booking')` matched by `booking.calendar_event_id`.
  2. `ludy_notes.todo` supersedes `calendar_event(kind = 'todo')` matched by `todo.calendar_event_id`.
  3. `ludy_meetings.calendar_agenda` rows supersede raw busy blocks (`calendar_event(kind IN ('google','microsoft','caldav'))`) only when matched by `(connection_id, external_id)` or strictly within the connection's synced `[-7d, +45d]` cache window when `read_events = true`, so browsing beyond +45 days still falls back cleanly to busy blocks; `calendar_agenda` also merges with `ludy_meetings.meeting` via `calendar_agenda.meeting_id`, and `rsvp_status = 'declined'` rows are excluded from active grid items by default.
  4. `ludy_hr.candidate` interviews supersede their linked `calendar_event` via `candidate.interview_event_id`.

### 3.3 Privacy, Tenancy & Security Invariants

1. **Tenant & Legal Entity Scope:** Every table enforces `org_id`, `PRIMARY KEY (org_id, id)`, and RLS via `ludy_kernel.apply_tenant_rls`. Finance tax deadlines strictly respect `le_scope` through `resolveLegalEntity`.
2. **Owner-Only Personal Data (ADR-0037):** `ludy_notes.todo` and `ludy_meetings.calendar_agenda` remain readable exclusively by their owner. Even an org `owner` or `admin` can never view another member's personal to-dos or personal Google Calendar event titles.
3. **Teammate Free/Busy Privacy (Slice 3):**
   - Teammate overlay queries return **busy intervals only** (`startsAt`, `endsAt`, `'busy' | 'out_of_office'`) via a narrow `SECURITY DEFINER` function (`ludy_kernel.calendar_teammate_busy`) that sets `search_path = pg_catalog, pg_temp`, derives `org_id` strictly from `ludy_kernel.current_org_id()`, verifies both caller and every requested `user_id` are active members of that org, caps at 5 teammates and 42 days, applies `REVOKE EXECUTE ... FROM PUBLIC` (granting execute strictly to the API login role), and NEVER returns `title`, `join_url`, `external_id`, `notes`, or `attendees`.
   - `ludy_hr` approved leave appears as `'out_of_office'` without leaking leave category, reason, or medical/BHXH details.
4. **Attendee Purge & Personal-Data Invariants (Slice 2):**
   - `ludy_kernel.calendar_event_attendee` (introduced in Slice 2) must be wired into `org_purge` and `personal-data` export/erasure (Step 0 invariant coverage) so tenant deletion and PDPL/member erasure leave zero orphaned attendee rows.
5. **OAuth Credential Boundary:** Google/Microsoft tokens stay sealed via `CredentialBroker` (`calendarBinding(orgId, provider, externalAccount)`) and are decrypted exclusively in the background worker (`apps/kernel/src/calendar-sync.ts`). The web app and API query handlers never access OAuth tokens.
6. **Role Guard:** `viewer` accounts can view permitted read-only layers and cannot create/edit/cancel events, connect external calendars, trigger write-back, or initiate Vy scheduling actions.

### 3.4 Write-Back & Create/Edit Event Flow (Slice 2)

Every mutation executes strictly through `Runtime.execute()` (`packages/kernel-runtime`) with full WORM audit trails (storing IDs, timestamps, and flags, never sensitive body text):

- **Internal Event Commands (`R1`, internal):**
  - `kernel.calendar.event.add` (extended) and `kernel.calendar.event.update` (new): create or reschedule/edit an event (`title`, `startsAt`, `endsAt`, `timeZone`, `allDay`, `kind: 'manual' | 'time_off'`, optional internal `attendeeUserIds` from the same org, optional `joinUrl` or `conference: true` for Google Meet, optional `syncToGoogle: boolean`).
  - `kernel.calendar.event.cancel` (existing): cancels an internal event and queues write-back deletion if previously written to Google Calendar.
  - `kernel.calendar.event.rsvp` (new): lets an invited org teammate set `accepted | tentative | declined`, which updates the dashed-border visual state immediately.
  - Note: For `booking`, `todo`, or external-provider-owned events, the calendar UI delegates edits/cancellations to the owning module (or shows a direct action link) so existing domain invariants (booking revision emails, to-do recurrence) are never bypassed.
- **Two-Way Google Calendar Write-Back (`R2` external when invites leave the org):**
  - Reuses existing `ludy_kernel.calendar_event_link`, `kernel.calendar.writeback_plan`, and `apps/kernel/src/calendar-sync.ts` (`writeBackBatch`) with `GOOGLE_CALENDAR_EVENTS_SCOPE` (`calendar.events.owned`).
  - **Opt-in & explicit confirmation:** Writing an event back to Google Calendar requires the member's connection to have `canWriteBack = true` and explicit opt-in (`syncToGoogle: true`). Any action that sends external invite emails or creates external attendee invitations triggers an explicit confirmation dialog in the UI (and when drafted by Vy, creates an `R2` proposal in Ludy's approval queue so a human must click approve before anything is sent).
  - **Google Meet generation:** Reuses C7's idempotent `conferenceData.createRequest` (`requestId = eventId`, allowlisted `https://meet.google.com/...` URL check) when the host opts in and has an active Google write-back connection.

---

## 4. Milestone Slice Plan (3 End-to-End Slices)

Each slice ships as its own PR targeting `dev` (migration + kernel/module + contract + UI + tests), independently valuable and reversible.

### Slice 1: Read-Only Unified Calendar Grid + 1-Click AppRail Pin
- **Backend:**
  - Small forward migration extending `ludy_meetings.calendar_agenda` with `all_day boolean NOT NULL DEFAULT false` and `rsvp_status text NOT NULL DEFAULT 'accepted'` (CHECK constraint for `'accepted' | 'tentative' | 'needs_action' | 'declined'`).
  - Update `packages/channel/src/calendar-google.ts` (`agendaEventOf`) and `apps/kernel/src/calendar-sync.ts` to populate `all_day`, `rsvp_status` (preserving `'declined'` rather than treating it as accepted), and expand the agenda cache window from `[-1d, +7d]` to `[-7d, +45d]` (capped at 500 events per connection).
  - Define `CalendarLayerProvider` in `packages/kernel` (zero `modules/*` imports) and compose enabled module providers in `apps/kernel` behind the `calendar.unifiedRange` oRPC procedure aggregating all 8 layers + holidays with O(N) deduplication (matching busy-block suppression strictly by `(connection_id, external_id)` or within `[-7d, +45d]`, excluding `declined` rows by default) and strict 42-day / 500-item caps.
- **Frontend:**
  - Register `/$slug/calendar` in `KERNEL_SCREENS` (`app: 'teamwork'`, `group: 'work'`), `ITEM_ORDER.teamwork`, `NAV_KEYWORDS`, and `isFullBleedWorkspacePath` (`apps/app/src/lib/project-nav-prefs.ts`, matching `#13238` full-width Teamwork layout alignment).
  - Build `apps/app/src/routes/calendar.tsx` + reusable grid components: mini-month picker, persisted layer checkboxes, Day / Week (default) / Month views, all-day strip, working-hours shading, red current-time line, dashed borders for tentative/unaccepted invites, event detail popover with module deep links, Google Calendar connection CTA, mobile `375px` Day/Agenda layout (`>= 44px` tap targets), and 1-click "Ghim lên thanh trái" button wired to `app-rail-pins.ts`.
- **Verification:** DB/RLS tests (cross-org isolation, private todo/agenda isolation, HR peer privacy, deduplication including >45d busy fallback and declined exclusion, 42-day bound), UI tests, and live browser QA at `1440px` and `375px` with AI off.

### Slice 2: Create/Edit Internal Events + Click-Drag Creation + Opt-In 2-Way Google Write-Back
- **Backend:**
  - Small forward migration adding internal event attendee/RSVP support (`ludy_kernel.calendar_event_attendee` with `PRIMARY KEY (org_id, id)` + `UNIQUE (org_id, event_id, user_id)` + composite FKs to `calendar_event` and `tenant_member` + tenant RLS + `org_purge` and offboarding/export coverage) and `all_day` / `join_url` / `sync_external` columns on `ludy_kernel.calendar_event`.
  - Add `kernel.calendar.event.update` and `kernel.calendar.event.rsvp` commands via `Runtime.execute()`; extend `kernel.calendar.writeback_plan` to include opted-in `manual` events alongside `booking` and `todo` events.
- **Frontend:**
  - `+ Tạo sự kiện` modal, click-drag 15-minute slot creation on Day/Week grid, edit/reschedule/cancel controls for editable events, inline RSVP actions (`Chấp nhận` / `Có thể` / `Từ chối`) for internal invites, and explicit human confirmation before Google Calendar write-back or external invite dispatch.
- **Verification:** Write-path audit tests, `org_purge` + `personal-data` invariant tests, viewer 403 tests, Google write-back idempotency tests, and browser E2E for drag-create -> edit -> cancel.

### Slice 3: Teammate Free/Busy Overlay + Vy Scheduling Proposals
- **Backend:**
  - `ludy_kernel.calendar_teammate_busy` (`SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`, derives `org_id` from `ludy_kernel.current_org_id()`, verifies caller + all target users are active org members, `REVOKE EXECUTE ... FROM PUBLIC`, max 5 teammates, max 42 days, strictly free/busy blocks with zero private titles or HR leave reasons) integrated into `calendar.unifiedRange`.
  - Deterministic multi-member open-slot finder (`kernel.calendar.find_open_slots`) reusing `freeSlots()` + working hours + Vietnam holidays (works 100% with AI off).
  - Metered Vy scheduling tools (`AI_FEATURES` key `vy.calendar_schedule`): propose optimal meeting slots, draft reschedule proposals for detected conflicts, and surface pre-meeting context briefs (reusing `meetings.agenda.prep` and `crm.booking.meeting_brief_source`). All external invites/reschedules emit `R2` approval proposals.
- **Frontend:**
  - Teammate picker in the left calendar pane overlaying semi-transparent teammate busy blocks on Day/Week views.
  - Inline conflict warning + deterministic "Tìm khung giờ trống chung" (Find shared free slots) helper.
  - Inline Vy `ProposalSurface` cards (dashed border, `Vy` attribution, 1-click human approval/dismissal; zero separate calendar chatbot drawer).
- **Verification:** Privacy leak tests (confirming teammate titles/todos/HR reasons never cross the wire), AI budget meter tests, AI-off deterministic fallback tests, and human approval gate tests.

---

## 5. Decisions (Confirmed 2026-12-27)

Confirmed by the owner on 2026-12-27 before Slice 1 implementation begins:

| # | Decision | Confirmed Choice | Rationale |
| :--- | :--- | :--- | :--- |
| **UC-1** | **Where external Google Calendar titles live when `meetings` module is toggled off** | **(A)** Extend `ludy_meetings.calendar_agenda` (`[-7d, +45d]`, `all_day`, `rsvp_status`) and fall back to busy-only `ludy_kernel.calendar_event` blocks if an org manually disables `meetings`. | `meetings` is enabled by default for both `solo` and `team` orgs; avoids a duplicate table in Slice 1 and keeps migration scope minimal. |
| **UC-2** | **Menu position in Teamwork & default `AppRail` pin state** | **(A)** Place `Lịch` second in Teamwork (`Việc -> Lịch -> Dự án -> Ghi chú -> Cuộc họp`), unpinned by default with a prominent 1-click `Ghim lên thanh trái` toggle in the Calendar header. | Keeps `Việc` as Teamwork's familiar landing screen and keeps the default left rail uncluttered while giving 1-click Lark-style pinning. |
| **UC-3** | **External calendar provider onboarding in the Calendar pane** | **(A)** Feature **Google Calendar** as the sole 1-click connect CTA inside Calendar (per [scope.md](../product/scope.md) §1), while passively displaying events and busy blocks from any Microsoft 365 or CalDAV calendar already connected in Settings. | Matches the Vietnamese SME scope gate and keeps the left pane clean and low-friction. |
