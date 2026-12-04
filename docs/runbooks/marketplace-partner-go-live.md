# Runbook: switching on Ludy's own marketplace partner apps (Lazada, TikTok Shop, Shopee)

Why this exists: each platform gets one app registered by Ludy Cloud ([#5491](https://github.com/DOS/Ludy/issues/5491), the owner's registration is [#2523](https://github.com/DOS/Ludy/issues/2523)), so a seller only presses Connect and Authorize. The code for all three is merged and dormant. Between "the owner has the keys" and "a real seller can connect and gets their orders" there are steps on a production deployment, a platform console and the owner's own shop. This runbook is the ordered list, each step with who does it, how to know it worked and how to take it back. It follows the rule for [production, secret and credential steps](../contributing.md#production-secret-and-credential-steps): the coordinator shows the owner the concrete step list in its chat, the owner approves it there, and the coordinator runs exactly that list and stops at the first failure. Nobody else runs a step that holds a key.

Status: **a plan, not run.** Nothing here has been done on any platform or deployment. Platform behaviour named below is from the plan and the registration guide read on 2026-11-29, not from a console; the live check ([#2522](https://github.com/DOS/Ludy/issues/2522)) is what settles it, and a difference found there is a finding, not a reason to skip a step.

Companion pages: [the owner's checklist (Vietnamese)](../guides/owner-integration-steps.vi.md), [the registration guide (Vietnamese)](../guides/marketplace-partner-registration.vi.md), [pilot-readiness.md, section 7b](pilot-readiness.md), [the plan](../plan/stock-and-marketplaces.md).

## Who does what

| Actor | Does | Never does |
|---|---|---|
| The owner | Registers the partner account and the app, signs the developer terms, clicks Go Live and Authorize in the platform consoles, approves the step list and any spend in the coordinator's chat, and presses Authorize on their own shop. | Pastes a key, a password, a verification code or an authorization code into chat, an issue or an email. Runs a command. |
| The coordinator | Receives the keys through the secret procedure, sets the deployment's values in the private Ludy Cloud layer, restarts, runs `pnpm pilot:check`, runs the live check, writes the result on the issue, and runs every rollback below. | Runs a step the owner did not approve in its own chat, or one another session asked for. |
| The Accounting PO | Decides the order when a platform is late, reads the live-check result and says whether the push or the income leg may go on. | Holds a key. |
| A worker agent (like the one that wrote this) | Writes and updates this page, fixes findings as issues and PRs. | Runs any step here. |

## Rules for every step

- **Secrets only through the secret procedure.** The owner tells the coordinator that the keys exist, never the keys. The coordinator enters them into the Cloud layer from the owner's approved list. No key, secret, partner key, authorization code or token appears in a PR, an issue comment, this page, a log line or a screenshot.
- **Cloud values by reference only.** This public page names the setting (for example `MARKETPLACE_LAZADA_APP_SECRET`) and says "the Cloud secret entry for it". The real values, hosts, project refs and internal addresses live in the private Ludy Cloud layer and are never copied here or into an issue.
- **One platform at a time**, in the owner's order (decided 2026-11-20 and 2026-11-21 on [#2523](https://github.com/DOS/Ludy/issues/2523)): Lazada, then TikTok Shop, then Shopee. A platform's later step does not start until its earlier step's check is written on the issue.
- **Never on the pilot host for a test.** Phase A tests run on the owner-approved test machine (renting it is new spend the owner approves in the coordinator's chat first).
- **Names exactly as the code reads them.** The settings are in [`.env.example`](../../.env.example) and [`docker-compose.yml`](../../docker-compose.yml); `pnpm pilot:check` reads them (names and set or unset only, never a value) and gives the exact addresses to register.

## The two phases

A real seller cannot authorize an app that is not live on the platform, so each platform has two phases (registration guide, read 2026-11-29):

- **Phase A, before the platform's go-live:** the platform's test state (TikTok Development Shop, Shopee test partner id and key, Lazada test authorization). No real shop needed. It checks consent, return, token, reads and the push signature.
- **Phase B, after go-live:** the owner's own shop with the production app. It checks the real token behaviour, renewal and a real order push.

Two go-live facts the owner must know before clicking (guide, not verified on a console): on Lazada the app moves from "user login" to "subscriber" authorization with no way back, and a Vietnamese seller must then subscribe in the Service Market first; on TikTok Shop a real seller cannot authorize a Public app until the reviews pass.

## Steps

Every step has **Actor**, **Do**, **Check** and **Rollback**. "Check" is evidence the coordinator writes on [#2522](https://github.com/DOS/Ludy/issues/2522) or [#2523](https://github.com/DOS/Ludy/issues/2523) (words and a date, no value).

### 1. The owner has the keys, and says so

- **Actor:** the owner.
- **Do:** finish the registration in [the owner's checklist](../guides/owner-integration-steps.vi.md), step 2, for this platform. Tell the coordinator in its chat that the keys exist, and which state the app is in (test or live). Lazada: App Key and App Secret. TikTok Shop: App Key, App Secret, Service ID. Shopee: Live Partner ID and Live Partner Key (the Test pair only for phase A).
- **Check:** the owner's statement in the coordinator's chat, and the app's status shown in the owner's own console view. The coordinator writes "keys exist, state <test or live>, <date>" on the issue.
- **Rollback:** nothing was changed in Ludy. A key the owner suspects is exposed is reset in the platform console by the owner (step 9).

### 2. Hand the values over through the secret procedure

- **Actor:** the owner hands over, the coordinator receives.
- **Do:** the coordinator shows the owner the step list for this platform (steps 2 to 4 and their rollbacks) in its chat; the owner approves it there; the values travel the way the secret procedure says, never through chat text. The coordinator enters them as the Cloud layer's entries for the names in the table.

| Platform | Settings (the deployment's names) | Secret ones |
|---|---|---|
| Lazada | `MARKETPLACE_LAZADA_APP_KEY`, `MARKETPLACE_LAZADA_APP_SECRET` | the secret |
| TikTok Shop | `MARKETPLACE_TIKTOK_APP_KEY`, `MARKETPLACE_TIKTOK_APP_SECRET`, `MARKETPLACE_TIKTOK_SERVICE_ID` | the secret and the key |
| Shopee | `MARKETPLACE_SHOPEE_PARTNER_ID`, `MARKETPLACE_SHOPEE_PARTNER_KEY` | the key |

- **Check:** `pnpm pilot:check` on the target's settings shows the item `Secrets` with no FAIL (a sample value or a part set is a FAIL, and the server refuses to start with a part of an app set). Only names are shown.
- **Rollback:** the coordinator removes the entries from the Cloud layer, restarts, and runs `pnpm pilot:check` again: with no app set the item says each seller registers their own (the self-hosted model).

### 3. Name the adapter and read the addresses

- **Actor:** the coordinator.
- **Do:** add the adapter to `MARKETPLACE_PROVIDERS` (`lazada`, `tiktok_shop`, `shopee`; a typo offers nothing). Leave `MARKETPLACE_APP_PUSH` and `MARKETPLACE_INCOME_PROVIDERS` as they are: unset push means `lazada` only, empty income means off. Apply the settings the way the deployment applies any (for the compose stack, `docker compose up -d` runs the migration first and recreates what changed, with about 15 seconds of downtime, so pick a quiet time; see [deploy.md](deploy.md)).
- **Check:** `pnpm pilot:check` gives the item `Marketplace partner app (<adapter>)` as a manual line with the **redirect address** (`<APP_URL>/marketplace/oauth/<adapter>/callback`; for Shopee the domain) and, when the push is on, the **push address** (`<PUBLIC_URL>/api/marketplace/<adapter>/webhook`). No FAIL line. The two addresses can be on different hosts; the coordinator copies them from this output, never from memory. The "Marketplace partner app" card appears in Settings, Integrations for this adapter on the deployment.
- **Rollback:** remove the adapter from `MARKETPLACE_PROVIDERS` and apply. This is a pause, not only an offer withdrawn: new connections are refused and existing ones are neither read nor renewed until the adapter is named again (see "What a rollback leaves behind"). To stop only the push, use step 7's rollback instead.

### 4. The owner registers the two addresses

- **Actor:** the owner, from the coordinator's copy of the two addresses.
- **Do:** register the redirect address on the app, and the push address as the app's one push callback (Shopee: exactly the string, because Shopee signs the address it calls). Registering the push address turns nothing on in Ludy.
- **Check:** the platform console accepts both (HTTPS, its own address check), and the owner says so in the coordinator's chat. A wrong address shows later as "callback does not match" at the seller's last step, so the coordinator re-reads both against the `pilot:check` output.
- **Rollback:** the owner removes or changes the address in the console. Nothing in Ludy depends on it until step 7.

### 5. Phase A: the live check on a test machine

- **Actor:** the coordinator, on the owner-approved test machine; the owner approves any spend first.
- **Do:** run the live-check list of [#2522](https://github.com/DOS/Ludy/issues/2522) for this platform in its phase A: consent, return with `state`, token answer, reads from the test shop, the signature of a test push. Platform words that Ludy does not know (a return status, for example) refuse the page visibly; each is a finding.
- **Check:** each item of the list is written on the issue as seen or not seen, in words, with the date. The list ends with an explicit "phase A passed" or the findings that block it. A platform that fails it does not go to step 6.
- **Rollback:** delete the test machine's data or the machine; nothing on the production deployment changed.

### 6. Phase B: the owner's own shop after go-live

- **Actor:** the owner presses Connect, Authorize and signs in to the platform; the coordinator watches and records.
- **Do:** the owner clicks Go Live (or the platform's equivalent) when the coordinator says phase A passed. Then on the production deployment the owner connects their own shop, TikTok Shop first (decided 2026-11-21). The owner never types a key into Ludy for a partner app.
- **Check:** the card shows the shop as connected, `Test` succeeds, orders arrive by the 15-minute poll (push is still off for TikTok Shop and Shopee). Items A to E of the live check pass, with the renewal questions (what a production token does at refresh, and a revoke followed by `Test`) written on [#2522](https://github.com/DOS/Ludy/issues/2522). The card must say "authorize again" or "connect again", never "check the App Key".
- **Rollback:** the owner disconnects the shop in Ludy (that drops the credential and removes the connection row) and revokes the authorization in the platform's seller console. See "What a rollback leaves behind".

### 7. Operator gates, then the push

- **Actor:** the coordinator.
- **Do, before any partner app's push is on:** confirm `TRUSTED_PROXY_HOPS` equals the real proxy chain and that the API is reachable only through the proxy, with `pnpm pilot:check --url <public URL>` showing the effect on a real request (otherwise every platform address shares one rate-limit bucket and one flood of junk can silence every seller's real pushes; the 15-minute poll is the safety net). Then add the adapter to `MARKETPLACE_APP_PUSH` (an explicit comma list: `lazada` stays in it while it should keep its push) and apply. TikTok Shop and Shopee are added only after the push items of the live check pass and [#5550](https://github.com/DOS/Ludy/issues/5550) L6 is settled.
- **Check:** `pnpm pilot:check` shows the item `Marketplace push` without FAIL (it fails when a listed adapter is not named in `MARKETPLACE_PROVIDERS` or has no app: the push would be silently off). One real order on the owner's shop shows in Ludy within about a minute, and the log shows no rejected signature. The card says "Ludy receives notifications".
- **Rollback:** remove the adapter from `MARKETPLACE_APP_PUSH` and apply. The push route and the card are off for it; orders keep arriving every 15 minutes. This is the first thing to do when pushes misbehave.

### 8. The income leg (only when the Accounting PO asks)

- **Actor:** the coordinator, after the Accounting PO's go.
- **Do:** add the adapter to `MARKETPLACE_INCOME_PROVIDERS` only after the finance items (TikTok Shop C1, Lazada C2 of the live check) pass on the owner's own shop and the accountant ([#61](https://github.com/DOS/Ludy/issues/61)) has looked at one settlement.
- **Check:** the accountant's written yes on the issue; one settlement matches the platform's own statement.
- **Rollback:** empty the setting or remove the adapter and apply. Settlements already booked stay (accounting law); only new reads stop.

### 9. Open to real sellers

- **Actor:** the Accounting PO decides, the owner approves in the coordinator's chat.
- **Do:** tell design partners the platform is available. Until this step the platform appears only where the deployment offers it and only the owner's shop is connected.
- **Check:** the first partner connects with only Connect and Authorize; their first order arrives. Written on the issue.
- **Rollback:** step 7's rollback (push off), then remove the adapter from `MARKETPLACE_PROVIDERS` only if the platform must stop for everyone: that also stops reading and renewing the connections sellers already have (step 3's rollback). This page knows of no setting that stops only new connections (not verified); ask the Accounting PO. Tell the affected sellers first.

## If a key may be exposed

- **Actor:** the owner resets, the coordinator replaces.
- **Do:** the owner resets the secret in the platform console (Lazada App Secret, TikTok App Secret, Shopee Partner Key) and tells the coordinator it was reset; the new value goes through the secret procedure into the Cloud entry, and the deployment is restarted. Until it is, sellers' calls on that platform fail.
- **Check:** `pnpm pilot:check` has no FAIL; `Test` on the owner's shop succeeds; the old value no longer works on the platform (the owner or coordinator tries one call and reads the refusal).
- **Rollback:** none after a reset; the old value is dead.

## What a rollback leaves behind

| Change undone | What stays | What goes |
|---|---|---|
| Push off (adapter out of `MARKETPLACE_APP_PUSH`) | every connection, every order, the 15-minute poll | the push route and the "Ludy receives notifications" card for that adapter |
| Adapter out of `MARKETPLACE_PROVIDERS` | connection rows and the sealed credentials, unchanged: a poll, a `Test` and an authorize of such a connection each end `skipped` (`provider_off`) with nothing sent and the record left as it was (`marketplace-poll-job.ts`); the token renewal sweep does not look at them either (`kernel.ts`, `channel-refresh.ts`), so nothing renews, fails or expires while the adapter is off. A connection whose adapter is off has no Authorize button, and the card tells the seller to disconnect and connect again (plan, S3b) | the adapter's offer for new connections, its push route (`marketplacePush.adapters` is built from the offered providers), and every read and renewal for its existing connections: orders stop arriving, not only the push |
| Seller disconnects, or the platform authorization is revoked | the orders a member already booked (accounting law) | the credential, the connection row, and, within the retention rules below, what no member booked |
| App values removed from the Cloud layer | nothing in Ludy's data | Ludy's own app (the deployment falls back to the seller's own app) |

Data retention after a connection is gone (plan, #4284): what no member booked is destroyed after `MARKETPLACE_PURGE_GRACE_DAYS` (7 days, the database accepts 7 to 14, the nightly worker run deletes it), and a channel that stays `expired` for `MARKETPLACE_PURGE_EXPIRED_DAYS` (30 days) with no new authorization counts as revoked. Lazada's terms ask for destruction within 14 days of revocation. Say this to the seller when they disconnect.

## Not verified

- Nothing in this runbook has been run. The behaviour of each platform at go-live, at refresh and for a push is from documents (the plan, the registration guide of 2026-11-29), not from a console.
- Removing an adapter from `MARKETPLACE_PROVIDERS` stops the poll, `Test` and authorize of its existing connections (code read: `marketplace-poll-job.ts`, `provider_off`) and their token renewal (`channel-refresh.ts` asks the database only for providers that have a refresher, and `kernel.ts` registers one only for a named adapter). What this page does not know: whether a long pause outlasts a platform's refresh token, so that the seller must authorize again once the adapter is named again. That depends on the real token lifetimes (items A4 and E2 of the live check), not on code; until they are known, treat any pause as possibly ending the authorization.
- Fees, the signer of each platform's terms, and TikTok Shop's and Shopee's review times for Vietnam are open (registration guide, "what is not known").
