<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# The Zoom meeting bot (RTMS): what an operator sets up (DRAFT)

> **Status: draft, nothing here is switched on.** The meeting bot ([ADR-0052](../adr/0052-meeting-bot-and-live-notes.md), L4b) is built in slices behind `MEETINGS_BOT` (off by default). This page is written from Zoom's own documentation as the ADR read it on 2026-12-02 and has never been run against a real Zoom account. Everything marked **OPEN** is an owner action or an unanswered question; a deployment must not turn the bot on before they are answered. Ludy Cloud's own shared app is the owner's step and is not described here: this page is for a **self-hosting operator who uses their own Zoom app**, which needs no Ludy Cloud account.

What the bot is, in one paragraph: a recorder (and only the recorder of a meeting of their own) confirms a click, Ludy asks Zoom to start the real-time media stream (RTMS) of that live Zoom meeting for the operator's app, and the audio arrives as sealed pieces of the live notes (L4a). One meeting at a time, no calendar auto-join, Zoom only. The meeting's host (or an account admin) can still refuse the app in the call: no code can change that.

## Open questions (owner actions, none answered yet)

1. **One Zoom app or two: OPEN.** The recording import ([meetings-zoom.md](meetings-zoom.md)) uses a **User-managed OAuth app**. RTMS needs a **General app** with RTMS enabled. Whether one General app can serve both (and share one webhook secret token) or the operator needs two apps is **not verified on Zoom's own pages**. Owner action: ask Zoom in writing (Zoom sales / developer support). Until answered, set the two apps up separately; do not point the recording import's `ZOOM_OAUTH_CLIENT_ID` at the RTMS app.
2. **Q7, who pays: OPEN.** RTMS is billed through Zoom's Developer Pack credits per streamed minute (the ADR's figures are unverified), and which account is charged when an app streams a meeting of another account is **unknown until Zoom answers in writing**. Owner action: get the price and the payer in writing before any operator or customer turns the bot on. This is new spending and an owner decision.
3. **In-call notice (Q8 and #6083): OPEN.** Ludy stores no audio before the notice has been confirmed (#7098): the kernel refuses a piece (409 `BOT_NOTICE_PENDING`) until the recorder confirms, and after that refuses a piece whose audio began before the confirmation (409 `BOT_PIECE_BEFORE_NOTICE`; the bot says how long before the send its audio began, `startedAgoMs`, so no clock of the bot's is compared with the kernel's). The route refuses before it reads the body (#7106: the session says how long ago the notice was confirmed, by the database's clock), so nothing of a pre-notice piece is sealed or stored; the check in the transaction stays as a second gate. The bot drops a refused piece and does not send it again, keeps going with 10 second pieces, and its first piece after the confirmation is one that began after it, so up to about 10 seconds just after the click are not kept. The notice mechanism and the lawyer's answer (#62) are not settled; the first live run needs a real call to see Zoom's own disclosure.

## What the operator does (once per deployment), when the questions above are answered

1. In the [Zoom App Marketplace](https://marketplace.zoom.us/) (Develop, Build App) create a **General app** (user-managed). Turn **RTMS** on for it (Zoom's own page says what plan or Developer Pack that needs: see Q7). A private app in your own Zoom account needs no Zoom review; a public listing does.
2. **Scopes:** add `meeting:update:participant_rtms_app_status` (the one the REST start call needs) and the recording-import scopes only if this app also serves the import (see question 1).
3. **Event subscription:** turn on Event Subscriptions and subscribe to the four RTMS events: `meeting.rtms_started`, `meeting.rtms_stopped`, `meeting.rtms_interrupted` and `rtms.concurrency_limited`. The endpoint is the API's webhook route (the address of the **API**, not of the web app), the same `<API address>/api/meeting-platform/zoom/webhook` as the recording import, once the RTMS doorbell (#6079) is built. Copy the app's **Secret Token** into `ZOOM_WEBHOOK_SECRET_TOKEN`; the notices are signed with it (`x-zm-signature`, `v0=` and the hex HMAC SHA-256 of `v0:<timestamp>:<body>`), and an unsigned or stale one is refused.
4. **Settings (API and worker):** `ZOOM_OAUTH_CLIENT_ID` and `ZOOM_OAUTH_CLIENT_SECRET` (the app's client id and secret; set both or neither), `ZOOM_WEBHOOK_SECRET_TOKEN` (step 3), and the two bot switches below. Restart the API and the worker.
5. In Zoom, the **account admin** sets the app's sharing toggle at account, group or user level and chooses between "Always ask" and "Always allow" for the app. With "Always ask" the **host** is asked in the call and can say no.
6. **Turn RTMS auto-start OFF for the app (required).** In the Zoom app's RTMS settings, and in the account's own app settings where the admin controls it, leave the app's *auto-start* of a stream off, so that a stream starts only when Ludy asks Zoom for it (the REST start of the recorder's own click). Why: Ludy binds the stream named by a `meeting.rtms_started` notice to the one bot session that is waiting for it, by the Zoom user who started it and by the time Ludy asked (within 10 minutes). A notice cannot say which meeting Ludy meant, only which Zoom user's stream began. With auto-start on, a stream the app began by itself in **another** meeting of the same Zoom user, inside that 10 minute window, would look the same and could bind to the waiting session, and the bot would then record the wrong meeting. With auto-start off no stream exists that Ludy did not ask for. This is checked again at the first live run (see the checklist below).

## The first live run checklist (#6084)

Do these on the first real call, before anyone relies on the bot. Each is a yes or no on the real Zoom; write the answer on #6084.

- [ ] **`operator_id` is in the notice.** The `meeting.rtms_started` notice carries `operator_id`, it is the same Zoom user id that Ludy stored when the recorder connected their Zoom (`external_account` of the Zoom connection; the recording import already treats it as the Zoom user id), and it is the user whose token made the REST start. The wiring (docs/plan/meetings-bot-rtms-wiring.md) binds a stream to the waiting bot session by this id. If it is missing or different, no session binds (nothing is recorded wrongly) and the fallback of the design note is the owner's call.
- [ ] **RTMS auto-start is OFF for the app** (step 6 above), checked in the Zoom app's own settings and in the account admin's settings for the app, not assumed. Then start a second Zoom meeting with the same Zoom user while a bot session of the first is waiting, and confirm Zoom does not begin a stream for it by itself.
- [ ] Zoom's in-call notice and the host's "ask" prompt look as the runbook says (#6083).

## The switches

| Setting | Default | What it does |
| --- | --- | --- |
| `MEETINGS_BOT` | `off` | The whole bot. Remains `off` by default until #6083 (in-call notice confirmation) and #6084 (Zoom app review and Q7 billing confirmation) are resolved; with it off, `meetings.bot.start` refuses with `BOT_OFF` and nothing else of Meetings changes. |
| `MEETINGS_BOT_ZOOM_RTMS` | `off` (default) | The Zoom RTMS switch, defined by the webhook doorbell (#6079) and wired to `createZoomRtmsDoorbell` (#6152, #7112): `on` lets the signed webhook take RTMS notices, filter `srt://`, enforce the `.zoom.us` `wss://` allowlist, bind a started stream to the one waiting bot session (by the Zoom user who started it, and only when Ludy asked Zoom for it) and end a session whose stream Zoom stopped; it also makes `meetings.bot.start` answer without a grant (the kernel makes the grant itself when an agent launches the stream, a later step, so nothing launches yet), and the REST start of the stream (a later step) is made only with it `on`. Both the doorbell and the REST start also need `MEETINGS_BOT=on` (the whole-bot switch above, which this one does not replace), the Zoom app settings of step 4 and `ZOOM_WEBHOOK_SECRET_TOKEN`, and a member who connected their Zoom (Settings, Meeting platforms). With it off no request is made to Zoom. |
| `ZOOM_WEBHOOK_SECRET_TOKEN` | unset | Signs and validates Zoom's notices (the same setting as the recording import's webhook). |

## What leaves the deployment, and what never does

- The only host the start call reaches is `api.zoom.us` (https, no redirect followed), with the connected member's own token, opened only by a worker job (ADR-0025). The call names the live meeting by its meeting number and the app by its client id.
- No token, no meeting number and no Zoom answer is logged, audited or returned: a failure is a short code (`connection_expired`, `platform_refused`, `platform_unavailable`).
- Zoom answering 200, 202 or 204 means "taken", not "streaming": the stream is announced by the `meeting.rtms_started` notice, and the host may still refuse.

## The bot container's network (#7100)

- The container needs a firewall rule of its own: outbound only to the Zoom media hosts (`.zoom.us`, port 443) and to the kernel. `BOT_ALLOWED_HOSTS` is a check inside the program, not a fence: the rule is the fence.
- `BOT_KERNEL_URL` should be `https`. Plain `http` is accepted, but it fits only the internal bridge of the compose stack, never a network a stranger shares (the session token travels in the clear).
- An allowlist entry that is a suffix (`.zoom.us`) never matches an IP address, and a stream address with a `#` fragment is refused, by the kernel when it signs the grant and again by the bot.
- The bot stops with exit code 14 (`CHUNK_REJECTED`) when the kernel calls a piece malformed (HTTP 400), so it can be told apart from a refused grant. It follows a `retry-after` of up to 30 seconds from a busy kernel, stops at 1000 pieces (the kernel's limit), and gives up after 20 reconnects in one run.

## The egress guard (#7100, #7117)

Two gates stop the bot from connecting to an address that is not a public one, for the stream addresses (signaling and media) and nothing else:

- **Before the socket opens**, the bot resolves the host and refuses the connection when any answer is a private, loopback, link-local (the cloud metadata address included), CGNAT, unspecified, multicast, ULA, IPv4-mapped or IPv4-carrying IPv6 address. This also covers an IP address written in the stream address, which a connect never resolves. The run then ends as `BAD_SERVER_URL` (exit code 12), with no reconnect loop. A lookup that fails or takes more than 5 seconds counts as a failed connection and is retried like a dropped stream.
- **At connect time**, the socket's own connect resolves the name through the same check and is handed only the answers that passed, so the address that is connected to is the address that was checked: a DNS answer that changes between two lookups (rebinding) is refused the second time, again as `BAD_SERVER_URL`. The bot uses `undici` for this (pinned in the workspace catalog), because Node's built-in WebSocket takes no lookup hook.

The firewall rule above stays required as a second layer, not as the only fence. The guard is not applied to `BOT_KERNEL_URL` (the kernel sits on the private bot network), and an operator-listed IP in `BOT_ALLOWED_HOSTS` gets no exception: a private address is refused even when listed.

## When something fails

- `connection_expired`: the member's Zoom grant is gone or refused; the member connects Zoom again.
- `platform_refused`: the meeting is not live, the app is not allowed to stream it, or the scope is missing from the app. Check the app's scopes and the admin's sharing toggle.
- `platform_unavailable`: Zoom is busy or unreachable; the recorder may try again. (Planned with the wiring of the start job, not built yet: a start whose call failed ends its capture and session and is refused cleanly, so nothing stays open.)
- A started stream binds to nothing and the log shows no failure line: the database refuses an address that is not `wss://` on a host below `zoom.us` (the bare host `zoom.us` and a path with characters such as `@` are refused there, a little stricter than the kernel's own check) and a notice older than 30 minutes, and answers a count of 0. The first live run shows which one.
- Nothing arrives after a successful start: the host did not allow the app, the sharing toggle is off, `rtms.concurrency_limited` fired (Zoom's own limit), or the webhook is not validated. The capture ends by itself when no piece arrives.
