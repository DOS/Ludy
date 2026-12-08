<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Meeting bot, L4b-6: wiring the Zoom RTMS doorbell to the bot session (design note)

Issue #7112 (step A: a design note, no code). Status: **proposal for the Meetings PO's review.** It builds on [ADR-0052](../adr/0052-meeting-bot-and-live-notes.md) and the [operator runbook](../runbooks/meetings-zoom-bot.md), and settles the five points of the issue. Everything stays behind `MEETINGS_BOT` and `MEETINGS_BOT_ZOOM_RTMS`, both `off` by default; with them off nothing here runs and nothing else of Meetings changes.

## Fit and OPC/SME gate (docs/product/scope.md)

- **Fit:** a one-person company or a small team records a Zoom call at least monthly and wants live notes without installing anything on the call's laptop.
- **Smallest slice:** one recorder, one meeting, one bot, the defaults, no setup beyond the operator's one Zoom app (the runbook).
- **AI part named:** the bot only moves audio. The model work stays where L4a put it (live transcript and notes through the AI budget meter); with AI off the pieces are still sealed and the recording is still kept. A person approves each bot: the recorder's confirmed click starts it, and the recorder's click confirms the notice before any audio is kept.

## What exists today (read for this note)

| Piece | Where | State |
| --- | --- | --- |
| `bot_session`, capture grant, `bot_session_open`, `bot_grant_claim` (#6089) | `20270420040000_ludy_meetings_bot_session.sql` | built; the session stores only the SHA-256 of a one-time grant |
| Exchange, session token, `meetings.bot.chunk`, notice gate (#6081, #6083, #7098, #7106) | `auth-bot.ts`, `modules/meetings/src/bot.ts` | built |
| Sealed audio pieces (#6150) | `apps/kernel/src/http.ts` `takeLivePiece` | built |
| Signed webhook, `parseZoomNotice`, doorbell, `mintStreamGrant` (#6079, #6091, #6152, #6160, #7099) | `apps/kernel/src/zoom-*.ts`, `packages/channel` | built; the doorbell in `kernel.ts` binds a started stream to the waiting session and ends a stopped one through the definers (slice 3, #7112); it makes no grant (`mintStreamGrant` waits for the launch slice) |
| REST start and stop of the stream (#6096) | `packages/channel/src/meeting-platform-zoom-rtms.ts` | built, never called |
| `apps/bot` container (#6082) | `apps/bot`, compose service `ludy-bot` | built; reads one grant from stdin, runs one stream, exits; nothing starts it |

So four things are missing, and they are the five points below: who the stream belongs to, how the container gets a grant, how one notice fires once, and what starts and ends the container.

## 1. Mapping a stream to the bot session, without trusting the webhook body

**The body is a key into Ludy's own state, never a source of org, meeting or token.** Only Zoom can sign it (the HMAC check is the existing gate), but a signed notice says nothing about which org it belongs to: a Zoom user can be connected in more than one org.

Proposal, in the shape of the existing `meeting_platform_ring` (a definer called by the API login with no org context, which matches inside the database and returns only a count):

1. **Ludy makes the start.** After `meetings.bot.start`, a worker job opens the recorder's sealed Zoom token (ADR-0025) and calls `ZoomRtmsClient.setStatus(start)` (#6096) for the call's meeting number. On Zoom's 2xx the job stamps `bot_session.rtms_requested_at`. A session with no stamp can never be matched: a notice for a stream Ludy did not ask for finds nothing.
2. **The notice names the Zoom user who started it** (`operator_id`; the parser must be extended to read it, it only reads it for `rtms.concurrency_limited` today). `bot_rtms_ring(operator, uuid, stream_id, server_urls, event_ts)` (new definer, `ludy_app`, no org context) selects the sessions that are `waiting`, stamped within the last 10 minutes, whose recorder holds an active Zoom connection with `external_account = lower(operator)`, in an active org with Meetings on, the recorder still a member. **Exactly one match binds; zero or more than one binds nothing and the notice is dropped** (the same Zoom user connected in two orgs and started twice inside ten minutes is the only way to get two, and failing closed is right).
3. **Why one match is enough.** The recorder can hold one capture at a time (`CAPTURE_ALREADY_RUNNING`, the one-call-at-a-time rule), so a recorder has at most one live bot session; the operator id plus the stamp window therefore names one session.
4. **The org and the meeting come from the matched row.** Nothing from the body is stored but the stream key (point 3), the Zoom uuid and stream id needed for the handshake, and the addresses (cleared at launch, never logged or audited).

**Unverified, to confirm on the first live run (#6084):** that `meeting.rtms_started` carries `operator_id`, that it is the Zoom user id the connection stores in `external_account` (the recording import already treats `external_account` as the Zoom user id), and that it is the user whose token made the REST start. If any of that is wrong the fallback is a lookup from the meeting uuid to the meeting number with Zoom's meeting read (a second scope, `meeting:read:meeting`, an owner action on the app) compared with the number the session was started for; that needs the number held until the match (a definer-only column, cleared at match or end, digits only, never the join URL or passcode), which reverses the ADR's "never stored" line and is therefore the owner's call. I recommend not building the fallback until the live run shows it is needed.

**Two limits of the doorbell, known and accepted.** (1) A ring that fails inside the database (a pool or failover error) is lost: the route answers 200 and remembers the notice either way (one answer for every notice, no oracle), and Zoom only retries on a non-200, so the session never binds, lapses at its expiry and the recorder starts again. This fails closed. (2) A ring that finds no stamped session returns 0 and is remembered, so the start job (slice 4) must stamp `rtms_requested_at` BEFORE it calls Zoom's REST start, or `rtms_started` could arrive first and never bind. The live run's checklist is in the runbook (`docs/runbooks/meetings-zoom-bot.md`, "The first live run checklist"): it also confirms that RTMS auto-start is OFF for the app, which the binding relies on (with auto-start on, another meeting's stream of the same Zoom user inside the 10 minute window could bind to the waiting session).

## 2. Where the raw grant lives: nowhere, the kernel mints a fresh one at launch

The session keeps only a hash today, so the raw grant cannot be read back, and the recorder's browser must never hold the bot's credential once a bot is started by Zoom.

- **`meetings.bot.start` stops returning the grant** when the RTMS path is on (`zBotStarted` loses `grant`; no screen reads it, the app has no start button yet). It stores the hash of a random value that is never shown, so the session row stays valid and the existing definers are untouched.
- **At launch** (point 4) a definer, in one statement, claims the bound session and **replaces `grant_hash` with the hash of a fresh grant the kernel generated in that request**, only while the session is `waiting`, unexpired, bound and not yet launched. The raw grant exists in the memory of the API process for that one request and in the stdin of the container; it is not in a job payload, a queue row, a log or an audit row. `mintStreamGrant` (already built, #7099) then wraps it with the stream address, the Zoom meeting uuid and stream id, the handshake signature (the Zoom client secret never leaves the kernel), `meetingId` and the expiry.

## 3. Idempotency per (meeting uuid, stream id), across processes

- **At most one bind per stream** by construction: `bot_session.rtms_stream_key` (SHA-256 of `uuid|stream_id`, unique where set) is set by `bot_rtms_ring` with `UPDATE ... WHERE rtms_stream_key IS NULL` under the row lock. A second ring of the same notice (Zoom's retry, two kernels, a restart, the per-process replay cache missing it) finds the key already set and does nothing. No new table, nothing keyed by an org that is not yet known.
- **At most one launch per session:** `rtms_launched_at` is set by the launch definer in the same statement as the regrant, `WHERE rtms_launched_at IS NULL`, so two containers polling at once cannot both get the grant.
- **An empty stream id or uuid is refused** (`RTMS_FIELD_INVALID`, as the doorbell already does) before any definer is called.
- A notice for a stream that is not ours matches no session and writes nothing, so it is also idempotent for free.

## 4. What starts and ends the container

A container cannot start another one without the Docker socket, which a compose stack must not hand out. So **the bot becomes a small long-lived agent that asks for work**, and the doorbell never launches anything itself:

- **Doorbell (`onRtms`)** on `*.rtms_started`: validate the addresses (the existing fixed `.zoom.us` list), call `bot_rtms_ring`. That is all; the stub `resolveSinkToken` and `onGrant` are removed.
- **Launch claim:** a new edge route `POST /api/bot/launch`, authenticated by `BOT_AGENT_SECRET` (a deployment secret set on the API and on the bot service, compared in constant time as the SHA-256 of what was sent against the SHA-256 of the secret (fixed-length buffers, so `timingSafeEqual` cannot throw on a length mismatch and the raw secret is never compared or logged), off with the bot flags, one uniform 401, per-IP limited like the other bot routes). It calls the launch definer (point 2), mints the grant text and returns it, or 204 when nothing is waiting. This is a new protected edge route (`http.ts`), reviewed as such, and it loosens one line of ADR-0052 ("no secrets but a short-lived grant"): the container now holds one deployment secret that can only fetch a grant for a stream Zoom already announced.
- **Agent loop (`apps/bot`):** `restart: unless-stopped`, polls the route every few seconds (a 204 backs off briefly; a 401 is a configuration mismatch of `BOT_AGENT_SECRET` between the API and the bot service, so the agent logs one fixed-word critical line and backs off for minutes instead of hammering the route), runs `runSession` for one grant, exits the stream with the existing exit codes, then polls again. One stream per container; more concurrent meetings means more replicas (compose `--scale`), bounded by Zoom's own concurrency limit (`rtms.concurrency_limited`). Hardening stays as built (read-only, no capabilities, no database, only the kernel on its network, host allowlist).
- **Ending:**
  - `*.rtms_stopped`, `*.rtms_interrupted` and `rtms.concurrency_limited` (`onStreamEnded`) call `bot_rtms_end(stream_key, event)`, which ends the session and the capture (`lost` for an interruption, `stopped` otherwise) exactly as `meetings.bot.stream_ended` does for a worker today.
  - The recorder's stop (`meetings.bot.stop`) already clears the token, so the bot gets 401 on its next piece (15 s) and exits; a worker job also calls `setStatus(stop)` so Zoom ends the stream.
  - A container that dies leaves the capture's heartbeat to lapse (90 s), as built.
  - A start whose REST call failed (`connection_expired`, `platform_refused`, `platform_unavailable`) ends its capture and session at once and says why (the runbook lists this as planned).

## 5. Tests

- **Contract (bot side, no database):** doorbell notice to `bot_rtms_ring` arguments to minted grant to the container's `parseGrant` and `exchangeGrant` (extends `grant-contract.test.ts`, #7099).
- **Database tests (`*.db.test.ts`, run by CI):** exactly one match binds; zero and two matches bind nothing; a session with no `rtms_requested_at`, an expired stamp, another org's Zoom connection, a recorder who left or is disabled, an org with Meetings off, all drop the notice; a second ring of one stream is a no-op (also from a second connection); two launch claims at once, one wins; the regrant replaces the hash and the old grant no longer exchanges; `rtms_stopped` ends the session once and a replay does nothing; a notice for a stream that is not ours writes no row.
- **Route tests (mock database, as `meetings-bot-routes.test.ts`):** `/api/bot/launch` is 404 with the flags off, one uniform 401 for a missing, short or wrong secret, 204 when nothing waits, no body read before the secret is checked.
- **Agent tests (`apps/bot`):** the loop runs one stream per grant, backs off on 204 and 401, never logs the grant or the secret.
- **Invariant suite:** the new definers and the new route are registered in `test/invariant` first (the two-step rule), in their own PR, before the migration that creates them.

**Change found by CI in slice 2 (#7142): the launch claim moves to the launch slice.** `bot_rtms_launch_claim` must return the Zoom uuid, stream id and addresses as text, and the `ludy_meetings` definer-return rule (`meetings-readers.db.test.ts`, owner-locked exceptions, ADR-0047) refuses any other text, jsonb or array-of-text column. So the slice 2 migration holds the ring and the end only (both return a count), and no `rtms_launched_at` column; the launch claim, its column and the launch route come together, with a named ninth exception to that rule (`bot_rtms_launch_claim`: `zoom_uuid text`, `stream_id text`, `server_urls text[]`, the API login only) that is the owner's decision, put with Q9.

## Slices (code PRs after this note is reviewed)

1. Invariant registry: the three definers (`bot_rtms_ring`, `bot_rtms_launch_claim`, `bot_rtms_end`) and the route `POST /api/bot/launch`, pre-registered (protected paths).
2. Migration and definers: the `bot_session` columns (`rtms_requested_at`, `rtms_stream_key`, `rtms_server_urls`, `rtms_launched_at`), the three definers, `bot_session_open` unchanged (protected path, `supabase/migrations`).
3. Kernel: parser reads `operator_id`; the doorbell rings and ends; `/api/bot/launch`; `meetings.bot.start` drops the grant from its answer (protected: `http.ts`).
4. Worker jobs: REST start after `meetings.bot.start` and REST stop after `meetings.bot.stop` (the runbook's planned start job).
5. `apps/bot` agent loop, compose service, runbook update.

Each behind the flags, each its own PR. The org purge needs no change: the new columns are on `bot_session`, which cascades from the meeting.

## What needs a person (does not block code behind off flags; blocks turning the bot on)

- **#6084 (owner):** the Zoom General app with RTMS, its review, the one-app-or-two answer, the scopes, and the Q7 price and payer in writing. Nothing here can be tested against Zoom until that exists.
- **First live run (owner or operator, with a real call):** confirm the `operator_id` assumption in point 1, the payload shape, and the REST start and stop; this note's mapping rests on it.
- **`BOT_AGENT_SECRET`:** a secret the operator sets on the API and the bot service (Ludy Cloud: the owner, through the runbook). A person provides it; no agent does.
- **Q3, Q4, Q6, Q7, Q8** (the pending owner questions on the bot, including the lawyer's answer on the in-call notice, #62) stay as they are: they do not block this code, and they block turning the bot on.
- **Owner call, only if the fallback is ever needed:** whether the Zoom meeting number may be held in a definer-only column until the match.

## Addendum, 2026-12-08: what the owner's answers to Q9 and Q10 change, and who reviews the slices left

Added by w1 on the Meetings PO's instruction (docs only; no slice is changed by it). Q9 and Q10 are still open with the owner, and nothing below assumes an answer: each branch says what to build under it. Slices 2 and 3 (the ring, the end, the doorbell) are merged (#7142, #7146); the rest are listed in the table at the end.

### Q9: the launch route and the ninth ADR-0047 exception

Q9 holds two things the owner decides together, because the second follows from the first. **9a:** the bot container holds one deployment secret, `BOT_AGENT_SECRET`, which loosens the ADR-0052 line "no secrets but a short-lived grant". **9b:** `bot_rtms_launch_claim` returns `zoom_uuid text`, `stream_id text` and `server_urls text[]`, which the `ludy_meetings` definer-return rule (`apps/kernel/test/invariant/meetings-readers.db.test.ts`, owner-locked exceptions) refuses, so it needs a named ninth exception.

**If the owner says yes to both (this note's design, section 4).** Build it as written, with the Meetings PO's conditions on the PR #7113 review:
- The route `POST /api/bot/launch` is off with the bot flags and reachable only from the bot's network: an edge check on the source address, or a separate listener, not the secret alone.
- The secret is compared in constant time as a hash and never appears in a log or a config dump.
- One call returns at most one grant. The route is rate limited, and its audit row names the session id only.
- The exception is registered in the invariant fixtures first (the two-step rule) as exactly one function with exactly those three columns, granted to the API login only.
- The agent loop (slice 5) polls the route; more replicas mean more concurrent meetings, and an idle replica asks for work, so no scheduler is needed.

**If the owner says no to 9a (no secret in the container).** A pull route has nothing to authenticate with, so the container cannot ask. The other shape is a push: the doorbell mints the grant itself and hands it to the bot.
- The doorbell already holds the notice's uuid, stream id and addresses in memory when it rings. So `bot_rtms_ring` takes the hash of a fresh grant and, in the same statement that binds the session, replaces `grant_hash` (only while the session is `waiting` and unlaunched, which also sets `rtms_launched_at`). It returns the session's `meeting_id uuid` and `expires_at timestamptz` and no text, so **no ninth exception is needed** (uuid and timestamptz are allowed scalars; the slice's CI proves it).
- The kernel then calls the bot service over the compose network with the grant in the request body. The bot needs a small listener open only to that network, and an inbound surface on a container that has none today. A forged call would carry a grant the kernel never minted, which the exchange refuses.
- Costs, said plainly: the kernel must know which replica is free (compose service name resolves to one at a time, so concurrent meetings need an explicit pool), a push that fails is lost and the session lapses at its expiry (fail closed, as for a lost ring), and the container's listener is new attack surface the pull design avoids.
- Recommendation under this answer: build the push with one replica first, behind the flags, and keep the launch route and the secret out of the code entirely.

**If the owner says yes to 9a and no to 9b.** The pull route needs the text columns, so this combination is not buildable as designed. The push branch above is then the way, with the secret unused. Recommendation: say so to the owner, not build a workaround (for example returning the three values through a different type or a sealed column, which would only hide the same exception from the rule).

**My recommendation to the owner:** yes to both. The pull agent self-balances across replicas and holds only a secret that fetches a grant for a stream Zoom already announced; the exception is one function, one login, three named columns, and is the smaller change to the one rule we keep. Without an answer, slices 1 (registry), 2, 3a and 4 go on and the launch route (slice 3b) and the agent (slice 5) wait.

### Q10: a digits-only Zoom meeting number column

Today the join address is read into a capture key and never stored (ADR-0052). Zoom's REST start and stop take the numeric meeting number (nine to eleven digits, `ZoomRtmsClient`). The question is whether `bot_session` may hold that number from start until the session ends. Slice 4's decision A (the REST start runs in the API process right after the commit, the number only in memory) works with either answer; the answers differ for the stop, for a retry, and for the fallback in section 1.

**If the owner says yes.** Add `bot_session.rtms_meeting_number text`, `CHECK (rtms_meeting_number ~ '^[0-9]{9,11}$')`, with the table's rules unchanged: definer-only, no grant to any login role, never read by a reader, never in an error, a log or an audit row, never the join URL, the passcode or a host name.
- Set by the start path in the same transaction as the stamp, cleared by every end path (`meetings.bot.stop`, `bot_rtms_end`, `meetings.bot.stream_ended`, the expiry sweep). The meeting's purge already cascades.
- What it buys: the start can be a durable worker job that retries and survives an API restart; `meetings.bot.stop` can always tell Zoom to end the stream; and the meeting-read fallback of section 1 (uuid to number) becomes buildable if the live run shows `operator_id` is not what the note assumes.
- The migration is a protected path and reverses an ADR line, so it needs the owner's answer on record before it merges.

**If the owner says no.** Nothing is stored; build slice 4 as decision A says and accept three limits:
- **Stop after the stream is bound:** the session then holds `rtms_meeting_uuid`, so the stop can use it, if Zoom's `PATCH /live_meetings/{id}/rtms_app/status` takes a uuid. That is **unverified** (the client takes a number only); confirm it on the first live run (#6084) before relying on it. If it does not, the stop is the token kill alone: the bot gets 401 within 15 seconds and no audio is kept, but Zoom may keep an unattended stream open until the meeting ends, which participants can see in Zoom and which is billed (Q7).
- **Stop before the stream is bound, or a start that did not reach Zoom:** a stop in that window cannot reach Zoom; a later `rtms_started` finds no waiting session and is dropped, but the stream may already be open at Zoom. The same lapse limit as the lost ring.
- **No retry across a restart:** an API restart between the commit and the REST call loses the start; the session lapses at its expiry and the recorder starts again (fails closed).
- The fallback in section 1 stays unbuilt and the "never stored" line stands.

**My recommendation to the owner:** no for now. The stop is covered by the uuid (once confirmed) and the token kill, the flags are off, and no live Zoom exists yet (#6084), so nothing is lost by waiting. Ask again only if the live run shows an orphaned stream or a wrong `operator_id`; the yes branch is then one small migration. If the Meetings PO needs durable retries for the pilot, that is the case for yes.

### The slices left: protected paths and reviewers

"Line PO" is the Meetings PO's independent security review of a protected-path PR (a fresh-context flagship reviewer, never the session that wrote the change). "Shared core" is the Platform PO's review of the files named, under `docs/product-owner-config.md#shared-core-review`. Slice numbers are the list above.

| Slice | Content | Protected paths it touches | Reviews | Waits for |
| --- | --- | --- | --- | --- |
| 1, step 1 (#7148, draft) | pre-register `bot_rtms_request(uuid)` in `PENDING_EXEMPT` | `apps/kernel/test/invariant/` (invariant suite) | line PO. Only adds a two-step pending entry for the line's own function, so no shared-core review | nothing |
| 4 (migration) | `bot_rtms_request` definer and, only if Q10 is yes, `rtms_meeting_number` | `supabase/migrations/`; the invariant suite again when the entry moves from pending to exempt | line PO. Not shared core, provided it creates nothing in `ludy_kernel` and changes none of another line's tables | #7148 merged first (two-step rule); the column part waits for Q10 |
| 4 (code) | `meetings.bot.start` stamps then the API process calls Zoom; stop path | `modules/meetings/src/bot.ts` and `apps/kernel/src/zoom-rtms-*.ts` are not protected paths; any `http.ts` change is | line PO review as for any module change; `http.ts` only if touched (shared core) | slice 4 migration |
| 3b (launch claim and route, pull design) | `bot_rtms_launch_claim`, `rtms_launched_at`, `POST /api/bot/launch`, `BOT_AGENT_SECRET` | `supabase/migrations/`; `apps/kernel/src/http.ts` (HTTP edge); the invariant fixtures (`meetings-readers.db.test.ts` and the definer-return fixtures) | line PO, and the **Platform PO's shared-core review** of `http.ts` and of the exception (it loosens a rule) | **Q9 yes to both**; step 0 registry PR first |
| 3b (push design) | `bot_rtms_ring` takes a grant hash, binds and regrants in one statement | `supabase/migrations/` (a new migration, as an applied file is never edited), the invariant suite (the ring's signature changes) | line PO; shared core only if the bot's call path touches `http.ts` | **Q9 no to 9a** |
| 5 | `apps/bot` agent loop, compose service, runbook | none by path unless a `package.json` changes (then protected, line PO) | line PO; Platform PO only for a `tools/deploy/**` change | slice 3b for the pull design; Q9 either way |

Every code slice stays behind `MEETINGS_BOT` and `MEETINGS_BOT_ZOOM_RTMS`, both `off` by default, and each is its own PR with the issue's claim kept by w3 (the Meetings PO assigns the slices).
