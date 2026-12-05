# Crove Calendar: booking pages in CRM

> Plan for Calendar, the first slice of Phase 3 (CRM + Calendar), 2026-10-24. Owner decision of 2026-10-24 (kernel plan, Decision 20): start Calendar now, as an exception to Decision 2, before the rest of CRM. It follows the kernel plan's structure (§13 "Calendar lives in CRM"): the core (events, availability, free/busy) is a kernel `calendar` service other modules share, and the Calendly-style booking page is a feature of the `crm` module. Deals, pipelines and the rest of CRM still wait for wedge-customer demand. Vietnamese page for the owner: [calendar.vi.html](calendar.vi.html). Architecture record: [ADR-0024](../adr/0024-calendar-service.md).
>
> Reference: [Cal.diy](https://github.com/calcom/cal.diy) (MIT, the community edition of Cal.com) for slot computation, booking flows and edge cases. It is a reference, not a dependency: Crove does not embed or run it, because it has its own auth, database and users, and its README recommends it for personal, non-production use only. Code copied from it keeps its MIT notice in the file it lands in. The owner's archived fork (Crove-Cal) stays archived (Decision 8).

## 1. Goal and scope

Let a member of an org publish a booking page, so a client books a meeting in a free slot of that member's calendar, without an account and without back-and-forth. For the accounting-firm wedge: a client company books a call with its accountant, a time to hand over documents, or a monthly review.

**v1 (this plan):**
- Kernel `calendar` service: calendar events per member (UTC instant range plus the IANA time zone they were set in), weekly working hours, dates off, Vietnamese public holidays, and free/busy over a range. No double booking for a member, enforced by the database.
- `crm` module, enabled like any module (`CROVE_MODULES`, ADR-0031), with the booking slice only.
- Event types: title, duration, buffers before and after, minimum notice, booking horizon, daily limit, location (in person, phone, a fixed video link), the member who hosts it, a public slug.
- Public booking page `/-/b/<org>/<event-type>`: the free slots in the visitor's time zone, a short form (name, email, phone, note), confirmation on the page.
- A booking creates or matches a `party` by email, writes an `activity` on its timeline, and holds a calendar event on the host's calendar.
- Mails through the kernel mail pipeline: confirmation to the visitor and the host with an `.ics` file, reminders as jobs, and reschedule and cancel links that work once and need no account.
- In the app: a "Lịch hẹn" screen (upcoming and past bookings, cancel or move one), event types and working hours in settings, the booking on the party's timeline.

**Later (same plan, not v1):**
- External calendars: Google Calendar, Microsoft 365, CalDAV, two-way free/busy through connectors (needs the owner's OAuth app credentials).
- Meeting links created per booking (Google Meet, Zoom, Teams). C7 (#1375) builds the Google Meet one only, see "C7 as built" below; Zoom and Teams need more OAuth apps and stay out.
- Team event types: round-robin and collective (all hosts free).
- Deal links: a booking linked to a CRM deal (built, #3103, see "Deal links as built" below); paid bookings; AI that proposes slots from an email or a chat message (always a proposal a human approves); the `crm.scheduler` agent template (ADR-0029).

**Not in Calendar:** video calls hosted by Crove, payments, SMS reminders, a public API (Phase 3's `/v1` comes later).

## 2. Fit with what exists

| Need | Reuse | New |
|---|---|---|
| Who the client is | `crove_kernel.party` (match on email within the org) | none |
| Timeline entry | `crove_kernel.activity` | an activity kind `booking` |
| Mails | kernel mail queue and templates, `BRAND_NAME` (#1040) | templates `crm.booking.*` |
| Reminders | pg-boss jobs | a reminder job per booking |
| Public page | the public route pattern of the bio page (`/b/:slug`, #707) and the status page | `/-/b/...`, on the reasoned public list |
| Abuse | `RateLimiter`, per-IP and per-org budgets | an optional Turnstile check when the deployment sets keys |
| Holidays | none at the time of writing; the tax calendar moves a deadline on a day off with its own rule (Decree 252/2026/NĐ-CP, Art. 3(7)), reading the fixed holidays and the yearly files `days-off/` with their sources, not this list (issue #2143; docs/integrations/tax-calendar.md) | a Vietnamese public holiday list in `@crove/kernel-contract` (fixed dates plus a yearly table for Tết and Hùng Kings, which follow the lunar calendar), and an org's own dates off; the tax calendar can use it later |
| Calendar feed | the Social calendar feed (`/cal/:file`) | a member's booking feed later |

## 3. Design

### 3.1 Data (all tenant tables: `org_id`, `PRIMARY KEY (org_id, id)`, RLS through `apply_tenant_rls`)

- `crove_kernel.calendar_event`: `user_id` (the member), `starts_at`, `ends_at` (UTC), `time_zone` (IANA), `title`, `kind` (`manual`, `time_off`, `booking`; later `google`, `microsoft`, `caldav` with a `source_id`), `status` (`active`, `cancelled`, with `cancelled_at` and `cancelled_by`). Every active event is busy time. No two active bookings of one member overlap: `EXCLUDE USING gist (int8range(h, h, '[]') WITH &&, tstzrange(starts_at, ends_at, '[)') WITH &&) WHERE (kind = 'booking' AND status = 'active')`, where `h` is `hashtextextended(org_id || ':' || user_id, 0)`, because Crove uses no extension (so no `btree_gist`); a hash collision only refuses a booking, never allows a double one. Manual events may overlap; the booking command checks them under a per-member lock.
- `crove_kernel.availability_rule`: a member's weekly working hours, one row per window (`weekday` 1 to 7, `start_minute`, `end_minute`, `time_zone`); no row means the default (Monday to Friday, 8:00 to 17:00, Vietnam time). Dates off are `time_off` events.
- `crove_crm.event_type`: `slug` (unique per org), `title`, `duration_min`, `buffer_before_min`, `buffer_after_min`, `min_notice_min`, `horizon_days`, `daily_limit`, `location_kind`, `location_value`, `host_member_id`, `active`, `description`.
- `crove_crm.booking`: `event_type_id`, `calendar_event_id`, `party_id`, `visitor_name`, `email`, `phone`, `note`, `status` (`pending`, `confirmed`, `refused`, `cancelled`; a move keeps the booking and changes its time), `revision`. The manage links in its mails (#1319) carry the booking's id, its revision and a MAC of both under the deployment's mail key, so nothing secret is stored and every mail of one revision carries a working link; a cancel or a move raises the revision, which ends every earlier link (single use per action).

### 3.2 Slots

A pure function computes the free slots of an event type over a range: the host's working hours in the host's time zone, minus dates off and Vietnamese holidays, minus busy events widened by the buffers, minus the minimum notice, within the horizon and the daily limit, stepped by the duration. It runs on UTC instants and converts at the edges, so a daylight-saving zone on either side stays correct. Property tests (fast-check) cover zones, buffers and limits. The booking page only ever receives free slots, never busy details.

### 3.3 Booking

The public page posts to an anonymous endpoint that runs one command through `Runtime.execute()` as a system actor scoped to the org, like the inbound mail route. The command re-checks the slot, matches or creates the party, inserts the calendar event (the exclusion constraint refuses a race), the booking and the activity, and queues the mails, in one transaction. A refused race answers "this time was just taken" and the page reloads the slots.

### 3.4 Public route and abuse

`/-/b/<org>/<type>` and its POST are added to the reasoned public list of the route-coverage invariant. Budgets per IP and per event type; an optional Turnstile check when `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET` are set (Cloud sets them; self-host may leave them off). The page shows the org's name and the event type, nothing about other bookings.

### 3.5 Time

Instants are stored in UTC, with the IANA zone they were set in. The page shows times in the visitor's zone and names the zone. Mails show the visitor's zone for the visitor and the host's zone for the host.

## 4. Steps (one PR each, end to end, milestone "Calendar", P2)

| Step | Scope | Exit |
|---|---|---|
| C1 | Kernel calendar core: `calendar_event`, `availability`, Vietnamese holiday list, free/busy query, slot function, working hours in settings | Slot property tests pass; RLS tests; a manual busy event blocks its time; a holiday has no slots |
| C2 | `crm` module and event types: enablement, `crove_crm.event_type`, CRUD commands, the settings screen | The module turns on and off with `CROVE_MODULES`; event types per org, slugs unique |
| C3 | Public booking page and booking command: route, slots, form, party match, activity, exclusion constraint, rate limits, optional Turnstile | 200 concurrent bookings of one slot give exactly 1 success; the route is on the public list |
| C4 | Mails and links: confirmation with `.ics`, reminders as jobs, single-use reschedule and cancel links | A link works once; a cancelled booking frees the slot; reminders do not fire after a cancel |
| C5 | "Lịch hẹn" in the app: list, cancel or move by the host, booking on the party's timeline | e2e: book from the public page, see it in the app, cancel it, the slot is free again |

Later steps (C6 external calendars, C7 meeting links, C8 team event types) get their issues when v1 is done.

### C7 as built (#1375): a Google Meet per booking

Narrowed by the OPC/SME gate: an event type's location can be a **Google Meet created per booking**, through the host's Google connection of C6, or, as before, a fixed link. No AI part, on purpose.
- **No new Google scope.** C6's `calendar.events.owned` (the write-back scope) covers the event insert that makes the Meet: Google's `events.insert` takes `conferenceDataVersion=1` and a `conferenceData.createRequest` of the type `hangoutsMeet` in the same call. So no runbook step is added to the OAuth consent screen.
- **The event type.** A new location kind `google_meet` (the fixed link in `location_value` is optional and is the fallback). Only the host picks it, for a one-host type, and only with an active Google connection that has write-back on: a connection is its member's alone (the database shows it to nobody else), so an owner or admin cannot pick it for someone else, and a team type cannot have it in this slice. A type that already has it keeps it when someone else edits the rest. A host without a Google connection sees the kind is unavailable and keeps phone, in person or the fixed link.
- **Where the Meet is made.** In the C6 write-back job. `crm.booking.confirm` confirms a booking of a `google_meet` type as `meeting_state = 'pending'` when the host's connection can write; its calendar event carries `conference = true`, the write-back plan hands the worker the flag, and the Google adapter inserts the event with the conference request (its `requestId` is the event's id, so a retry never makes a second Meet) and reads the join link back (`hangoutLink`, else the video entry point; a request Google has not finished is looked at again twice). Only a `https://meet.google.com/...` address is kept as a link, in the adapter, in the command and in a CHECK of the table. A 400 on the insert (an account that cannot host Meet) writes the event without a conference.
- **Stored on the booking.** `crove_crm.booking.meeting_state` (`none`, `pending`, `ready`, `failed`) and `meeting_url`, set by the system command `crm.booking.meeting_settle`, which the worker calls after the Google call and before it records the link (a crash between the two repeats a write that makes no second Meet), or the delayed job below. A move patches the same event (the same Meet); a cancel deletes it (the Meet goes with it).
- **Mails and `.ics`.** The confirmation mails of a Meet booking are queued when the outcome is known (seconds), so the first mail already carries the link in its text, its `.ics` `LOCATION`, `URL` and description; the host's private calendar feed shows it too. Reminders and moves read the booking as it is when they are sent. A cancelled booking names no link.
- **A Google failure leaves the booking valid.** No link, an address that is not a Meet one, or no outcome within 3 minutes (a worker that was down, an outage: the delayed job `crm-booking-meet`, queued when the booking is confirmed, settles it) settles the booking as `failed`: its event stops asking for a conference, the mails go out with the type's fixed link when it has one, and the host's mail and the bookings list say that the Meet could not be made. The visitor's mail says nothing of the failure.
- **After the review.** (1) A host who cannot make a Meet when a booking of a Meet type is confirmed (the connection is gone, or write-back is off) gets the booking `failed` from the start, not `none`, so the host's mail says the Meet could not be made and the screen shows the badge, and the visitor has the fixed link; the host's note is in the mail of a new booking only, not in reminders and moves. (2) A connection whose token is about to run out is left to the sweep by the write-back job, which would have missed the 3 minutes: the job now counts such connections, and the worker asks for a sweep at once (at most one a minute; the sweep is what renews and writes, so nothing crosses it; a request made inside the minute, while a sweep runs here, or while another worker process holds it, waits for its turn and is retried for about ten minutes, instead of being dropped). (3) A booking moved while its Meet is pending holds the move's mails too (nobody was told the first time); the confirmation sent when the Meet is settled names the new time and the current revision. (4) A settled booking's event stops asking for a conference in both outcomes: a ready one keeps the Meet Google made, and a later write does not send the request again. (5) A Meet address is `https://meet.google.com/<code>` or `https://meet.google.com/lookup/<code>` (the form Google gives some conferences made through the API), in the adapter, the contract and the database. (6) The join link is chosen from the booking's own state first, so a type switched away from Meet afterwards keeps the link in later mails; the `.ics` has a `URL` line for the Meet link only, and the host's booking feed shows a ready booking's link whatever kind the type has now; the host's failure note does not depend on the type's kind now either. (7) A reminder is skipped while the booking's Meet is pending (its confirmation, sent within minutes, is the first mail). (8) The bookings list is read again every 5 seconds while a listed booking waits for its Meet (the settle sends no stream hint). (9) A host with two Google connections that write back has the event written to both, but only the one connected first asks for the Meet, so a booking has one join link. (10) The event type form falls back to a link when the host or the assignment of a Meet type is changed away from the rule. (11) The kernel's `conference` column is its own kernel migration (`crove_kernel_calendar_event_conference`), apart from the crm one. Not done, as follow-ups: a conference Google has not finished after the adapter's two looks is settled as failed (the event may get its Meet moments later), and the booking feed's `SEQUENCE` does not rise when the link arrives.
- **What the AI part is.** None. Preparing a meeting brief from the deal and the conversation was a later item; it is built in #3115 ("Meeting brief as built" below).
- **Not in this slice:** Zoom and Teams, a Meet for a team type, the Meet of a booking made before the type was switched to it, and picking Meet for another host.

### Deal links as built (#3103): a booking linked to a deal

- **Stored on the booking.** `crove_crm.booking.deal_id` (nullable), keyed with the org: `FOREIGN KEY (org_id, deal_id) REFERENCES crove_crm.deal (org_id, id) ON DELETE SET NULL (deal_id)`, so a booking can never name another org's deal and a deal that is deleted leaves its bookings in place, unlinked. The RLS policies are unchanged; the org purge deletes bookings before deals, so it needed no change.
- **Two commands, both audited.** `crm.booking.link_deal` and `crm.booking.unlink_deal` (R1, internal, no mail, no calendar change) run through `Runtime.execute()`. Whoever may read a booking may link it: the host of its type, a host it holds, an owner or an admin; the deal is any deal of the org (a deal of another org, or one that does not exist, is `DEAL_NOT_FOUND`). Past and cancelled bookings can be linked, so the deal's history is whole; a request nobody decided yet is not a booking. A booking has one deal: linking another moves the link. The audit rows hold ids and flags only.
- **The deal panel.** `crm.deal.bookings` lists a deal's upcoming and past bookings (at most 50 each) with the screen's own reader rule: a member sees the bookings they host or hold, an owner or admin all of them, a viewer none. The list view and the board of Cơ hội each get a "Lịch hẹn" button, and a booking shows its deal (and "Gỡ liên kết") on the "Lịch hẹn" screen.
- **"Đặt lịch" starts from a deal.** The panel's button opens the same card as "Gợi ý giờ hẹn cho khách" (#1440), and the booking link it puts in the reply carries `?deal=<id>`. The public page copies only an id into its request; `crove_crm.booking_request_deal` runs the unchanged `booking_request` and, in the same call and transaction, stores the deal when it is a deal of the org. An id that names no deal of the org is dropped without a word, so the page cannot be used to find out which ids exist, and the visitor reads nothing of the deal. The definer is executable by the API's login alone.
- **What the AI part is.** Dy suggests, on a booking that has no deal (only the Lịch hẹn screen asks), the guest's open deals by a fixed rule and no model: the booking's contact is the deal's contact, or the guest's email equals the deal contact's email (without case), or the guest's phone equals the contact's phone (`phoneKey`, so `+84` and `0` are one number). Only deals in an open stage; strongest reason first, then the most recently changed, at most three, shown in the proposal style. Nothing is linked until a person presses "Liên kết". The core works with AI off.
- **CRM off.** The column and the commands belong to the crm module: with it off nothing of a deal link is registered, and the kernel calendar (hours, events, free time) is untouched (`module-enablement.db.test.ts`).
- **Not in this slice:** a way to link, from the screen, a booking none of the rules matched (the suggestion is the only link on the screen, and "Đặt lịch" makes the link of a new booking, not of an existing one; a deal picker is for later, though `crm.booking.link_deal` already takes any deal of the org), linking through a company's people, a booking made by a member on the guest's behalf.

### Free times for the coworker as built (#6490): Dy reads when a meeting can be held

- **What.** The MCP read `ludy_booking_slots` (`crm.mcp.booking_slots`, company grant, owner or admin; epic #3857, [ADR-0051](../adr/0051-vys-brain-is-a-dos-claw-agent-ludy-is-the-gate.md)) answers, for the org's active event types (at most 10), the lead host's zone and at most 3 free slots spread over different days within 14 days; optional `windows` (days and times of day in the type's zone) pick the slots inside them, else the next free ones (`inWindows` says which). No migration.
- **Same slots as the page.** It calls the slot function the public page and the screen's `crm.booking.suggest_slots` use (hours, dates off, holidays, busy time, buffers, notice, horizon, daily limit, team rule), so a time it names passes the booking command's own re-check when a person approves a move (one caveat: for a round-robin type the move keeps the booking's own host, so the approval may refuse a time only another host has free).
- **What never leaves.** No host or co-host, fixed video link or other location value, description, booking, guest, party or busy event. The title is typed text: one plain line, `tainted: true`.
- **What the AI part is.** Dy reads the free times and writes its proposal (`ludy_booking_move`, an R2 twin a person approves in Ludy) or a reply that offers times; the read changes nothing and makes no model call, so the core works with AI off and the AI budget meter is not involved.
- **Not in this slice:** a read of a member's own calendar, booking on a guest's behalf, and a slot read for a member-bound grant.

## 5. Exit criteria (v1)

- No double booking: 200 concurrent bookings of one slot give exactly 1 success.
- Times stored as UTC plus IANA zone; slots correct across zones, including one that changes offset inside the horizon.
- A visitor sees only free slots of the event type, nothing else about the host's calendar.
- Every write goes through `Runtime.execute()`; the public endpoint is rate limited and on the reasoned public list.
- `docker compose up` gives a working booking page with mails in Mailpit, with no external account.

## 6. Decisions and open questions

| # | Question | Default |
|---|---|---|
| CAL-1 | Change to the route-coverage invariant (a new public route). Adding to the reasoned public list is an invariant change: done in C3 with the security review, in two steps if the base copy refuses it | Two steps: the list entry first, the route after |
| CAL-2 | Turnstile on the booking page | Optional, on when keys are set; Cloud keys are an owner action |
| CAL-3 | Product name in the UI | "Lịch hẹn" inside CRM; sold with the `crm` entitlement (Decision 10) |
| CAL-4 | External calendars | Later (C6); needs Google and Microsoft OAuth apps, an owner action |

### Meeting brief as built (#3115): Dy prepares you before a booking linked to a deal

- **Where.** On the "Lịch hẹn" screen, a confirmed booking that has not ended and has a deal shows "Chuẩn bị cuộc hẹn". A person opens it; the brief is computed when it is read. Nothing is stored (no table, no migration) and nothing is sent: no message, mail or calendar change, and the read leaves no audit row.
- **The facts, by code** (`crm.booking.meeting_brief_source`, `modules/crm/src/meeting-brief.ts`): the meeting (kind, day and time in the booking's zone, the guest's name), the deal (title, stage, amount as a decimal string, expected close, contact's name), its open next steps, the deal's latest sent quote to that contact (number, total as a decimal string, status, validity, whether it lapsed) and the customer's latest 5 inbound messages. No email, phone, address, tax code, bank account or credential is read. Owners, admins and members only.
- **Who sees what.** The booking is read under the screen's own rule: a member sees the bookings they host or hold, an owner or an admin all of them; any other booking is "not found", a viewer is refused. The messages go through the member's own row-level security, the same as the conversation screens: a direct or email conversation is read by owners, admins and holders of the direct-message permission, and a member limited to some channels reads those channels only. A member who may not read the conversation gets the brief without its messages. A booking with no deal, a cancelled one or one that has ended has no brief.
- **What the AI part is.** Dy (the sales coworker) writes a one to three sentence summary and 2 to 3 points to raise, from those facts only (`packages/agent/src/meeting-brief.ts`, one model call metered as `crm.meeting_brief` in the CRM's budget line, outside any transaction, on the drafts' rate budget). The model is told no secret: no guest contact detail and no org setting; the customer's words and every name are fenced as untrusted data. The customer's words reach it only while the org's switch for AI on customers' words (`conversation_setting.auto_draft`) is on; the member still reads them in the facts list.
- **The output is tainted.** Deterministic checks decide: the whole brief is refused (nothing is cut or repaired) when it is empty, has fewer than 2 or more than 3 points, is over its length, holds a figure the facts do not hold (a digit run, a figure with a unit such as `15tr` or `20%`, a number said in words, a currency), holds an address, link or handle the facts do not hold, or writes a capitalised word mid-sentence that no fact holds (a name nobody gave it). The figures that count are the ones code built (the amounts, the dates, the time, the quote's number); a name or a title that a person typed is never a source of figures, links or addresses (a guest can type anything on the public page). A date must be one of the facts' dates and a grouped amount one of the deal's amount or the quote's total, in the forms code writes them (`1.250.000`, `20/11/2026`, `2026-11-20`); what a customer wrote gives back only a small number or a phone number, never a price. Text in a script other than Latin is refused too. The name check is a net with holes (a name at the start of a sentence or in lower case is not looked at; an amount of the deal given as the quote's is not told apart), so a person reads the brief before relying on it.
- **Fallbacks.** The model off (no endpoint), the AI budget spent, the member asking too often, a failed call or a refused brief each show the facts list with no prose and one line saying which (`ai`: `off`, `budget`, `busy`, `failed`). With AI off no call is made. The core works with AI off.
- **Not in this slice:** a brief for a past booking, a brief for a booking with no deal, sending the brief to anyone, storing it, and a brief for a team's bookings the member does not host.

### Booking prep as built (#6512, from #4995): Dy prepares a brief before a customer booking, on its own

- **Where.** On the "Lịch hẹn" screen, a confirmed booking with a known contact that has not ended and starts within a day shows what Dy prepared, for owners, admins and members who may read the booking. An owner or an admin turns it on in the sales process card ("Dy chuẩn bị bản tóm tắt trước lịch hẹn với khách"); it is **off by default**, and off again at any time (what was prepared stays). Nothing is sent to the customer.
- **When it runs.** A worker sweep (`crm-booking-prep`, every 15 minutes, only while the CRM is installed) finds, per org with the switch on, each confirmed booking with a contact that starts between 15 minutes and 18 hours from now and has no brief for that start time. It prepares each **once per start time** under a row lock (`booking.prep_starts_at`): a second pass finds nothing, a moved booking is prepared again for its new time, a cancelled one is never looked at. The brief is columns on the booking (`prep_state`, `prep_at`, `prep_summary`, `prep_points`), so the org purge and the erasure of the contact (which clears the words) need no new table.
- **Known contact.** A confirmed booking always creates a contact, so "known" means the contact has an open deal, another confirmed booking or a conversation. A contact nobody knows yet is marked `none` with no model call and the card shows nothing.
- **The facts, live, under the reader.** Open deals (at most 3 named, with the count), the latest sent quote, the earlier bookings the reader may read (counted up to 50) and the conversations the reader's own row-level security lets them read, as counts and links with the day of the latest one, never a message, email or phone. A member who may not read a private mail does not count it; a booking the member does not host is "not found", a viewer is refused.
- **What the AI part is.** Dy writes a short summary and 2 to 3 points from the contact's newest open deal, its open next steps and its latest sent quote only; no customer message, email or phone reaches the model (the contact's and the guest's names and the deal and quote details do, and the switch's hint says so). The store refuses when the booking's contact changed during the model call. One model call metered as `crm.meeting_brief` (the same ledger line as the on-demand brief, `systemMeter`), outside any transaction. The output is tainted: the same refusal checks as the on-demand brief decide, the whole brief or nothing.
- **AI off.** No model, a spent budget, a failed call or refused words store `plain`: the facts stand alone with one line saying so. The core works with AI off. A transient model failure is not retried (plain is stored once for that start time).
- **Audit.** The store command's audit row holds ids and the state, never Dy's words.
- **Limits.** The switch is per org (owner or admin), not per host; the sweep prepares at most 20 bookings per org per pass.

