<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Runbook: live check of a Meta ad account (Ads)

Until now the Meta ad adapter (`packages/ad-platform/src/meta.ts`) ran only against recorded answers. This runbook takes a person with no coding background from nothing to the figures of one real Meta ad account on Ludy's Ads screen, read only, and says what to compare and what to record. It follows [social-live-check.md](social-live-check.md) and [docs/plan/ads.md](../plan/ads.md) sections 4, 5 and 8, and [ADR-0040](../adr/0040-ads-read-only-sources.md).

Public repository rule: no secret, app id, ad account id, token or internal host appears in this file, in an issue, in a PR or in chat. Every value is named by where it comes from.

## Who does what

Every step carries a tag.

- **[PERSON]** only the owner (JOY) can do it: it needs their Facebook, Meta Business or Ads Manager login, or it changes their Meta app. Nobody else does it for them, and no agent signs in.
- **[PO]** the Social Product Owner session runs it, after JOY approved the concrete step list in the PO's chat (AGENTS.md, "Production, secret and credential steps"). This runbook is not that approval.
- **[CHECK]** what must be true before going on, and what to do if it is not.

The app secret goes from the Meta app's settings page into the `.env` file of the stack, typed or pasted by the person at the keyboard. The agent never prints, reads back or sends it.

## Where the check runs

**Default: a throwaway stack from `docker compose up` on the machine of whoever runs the check, at `http://localhost:8080`, with its own database and no customer data.** The sandbox ad platform stays on in that stack (`ADS_SANDBOX` is on under compose for a local address), next to the real one, so the screen can be compared.

**Alternative, pending the owner's decision: the deployment's own `PUBLIC_URL`** (for example the pilot instance on its public address). Read "the deployment's `PUBLIC_URL`" wherever the steps below say `http://localhost:8080`. It needs more:

- `PUBLIC_URL` is https, and the Meta app lists `<APP_URL>/channels/oauth/meta_ads/callback` as a valid OAuth redirect URI.
- The module list includes `ads` (`LUDY_MODULES`; the pilot runs `finance` only, so it must be changed first, and Social's routes stay out unless asked for).
- `ADS_SANDBOX=false`: the server refuses `ADS_SANDBOX=true` on a public address when the Ads module runs.
- A credential key is set (`CREDENTIAL_KEY`), as for any connected channel.
- It then reads a real customer-facing instance's books beside real ad spend: nothing here writes to the books or to Meta, but record that decision.

## What is verified in code before you start

- The adapter makes GET requests to `graph.facebook.com` only, with `ads_read` as the one permission asked, and a test pins that its source names no write endpoint.
- The token (a long-lived user token, about 60 days, no refresh) is sealed with `CREDENTIAL_KEY`, opened by the worker alone, and appears in no log, audit row, event or answer (database test).
- A rate limit holds the account back until the time derived from the error code (10 minutes for the score cap codes 17, 32 and 613, an hour for the others), an expired token marks the connection expired, and connecting again resumes the same account with its history and no day lost (database test with recorded answers).

## Before you start

- **[PERSON]** The Meta app: the owner's existing classic app (App type None, products Facebook Login and Marketing API added), managed by the owner's business portfolio. Its Marketing API access tier is **Limited** ("App unapproved for Marketing API Access Tier"): that is enough for the ad accounts the person connecting can see **if** that person has a role on the app and the app is in development mode [C for own accounts, U for this exact app: this check is what proves it].
- **[PERSON]** The Facebook login that will connect has a role on the Meta app (admin, developer or tester) and can see the ad account in Ads Manager.
- **[CHECK]** Docker Desktop runs, and `docker compose up --build` works on this machine (README, "Run it").

## Steps

### 1. Add the redirect address to the Meta app **[PERSON]**

In the Meta app (developers.facebook.com, the app's dashboard): Facebook Login, Settings, "Valid OAuth Redirect URIs":

- **Direct self-hosted mode (AGPL default, `CHANNEL_OAUTH_HUB_URL` unset):** register `http://localhost:8080/channels/oauth/meta_ads/callback` (or `<APP_URL>/channels/oauth/meta_ads/callback` on a public deployment). For the write connection (step 13), register `<APP_URL>/channels/oauth/metawrite_ads/callback`.
- **External OAuth Hub mode (hosted deployments where `CHANNEL_OAUTH_HUB_URL` is set and `meta_ads` / `metawrite_ads` are in `CHANNEL_OAUTH_HUB_PROVIDERS`):** register `<CHANNEL_OAUTH_HUB_URL>/oauth/meta-ads/callback` (read) and `<CHANNEL_OAUTH_HUB_URL>/oauth/metawrite-ads/callback` (write) in Meta App Dashboard, and allow Ludy's return URI `<APP_URL>/channels/oauth/meta_ads/callback` and `<APP_URL>/channels/oauth/metawrite_ads/callback` in the OAuth Hub configuration.

Run `pilot-check` to print the exact effective callback URIs for the current `.env`, and run `node tools/deploy/live-preflight.mjs --env-file <path>` before testing live OAuth in hub mode to confirm `/oauth/meta-ads/connect` and `/oauth/metawrite-ads/connect` return a Meta `Location` header whose `redirect_uri` matches `<CHANNEL_OAUTH_HUB_URL>/oauth/<slug>/callback`.

Meta documents Strict Mode (an exact match) and an "Enforce HTTPS" switch; whether `http://localhost` is accepted is [U]: if the dialog refuses it, record the message and use a public https address instead.

In the same app, Settings, Advanced, Security: turn on **"Require App Secret"**. Ludy sends the proof of the app secret (`appsecret_proof`) with every Graph request it makes, so a leaked token alone cannot call the API once this is on; with it off, the proof is sent but not required. **[CHECK]** after turning it on, connecting (step 4) still works; if Meta then refuses, record the error.

While running ads is off, the connection also **refuses a token that holds `ads_management` or `business_management`** (a person who granted them to this app before): the screen says so and connects nothing. While running ads is on, the owner's reading connection accepts such a token and records the permission (step 13). Pages permissions (`pages_*`, `publish_*`) are accepted, recorded on the connection and shown on the Ads screen as permissions beyond reading reports; a separate Meta app for ads avoids both (step 2).

### 2. Give the server the app **[PERSON]**

From the app's Settings, Basic page take the App ID (digits) and the App Secret ("Show", asks the password). Put them in the `.env` of the stack:

```
CHANNEL_META_ADS_APP_ID=<the App ID>
CHANNEL_META_ADS_APP_SECRET=<the App Secret>
```

The same app may already be set as the Pages app (`CHANNEL_META_APP_ID` and `CHANNEL_META_APP_SECRET`): the same two values go in both places. **Know what that means:** a Meta user token holds every permission the person ever granted that app, not only the one asked for now, so with a shared app the sealed ads token can also hold Pages publishing (`pages_manage_posts`) and, if it was ever granted, `ads_management`. Ludy asks for `ads_read` only and records the full set on the connection; record in the results table which permissions the token held. A separate app avoids it. Both or neither: the server refuses to start with one of the pair, or with an App ID that is not digits.

### 3. Start the stack **[PO]**

`docker compose up --build`, then wait for the app at the address. **[CHECK]** `GET <address>/api/config` lists `meta_ads` under `channels.oauth`; if it does not, the pair is not set or the container was not restarted.

### 4. Connect the ad account **[PERSON]**

Sign in to Ludy, create an org, open Quảng cáo (Ads) in the Social app. As owner or admin the screen offers "Kết nối tài khoản quảng cáo Meta". Meta's dialog asks for one permission, reading ad reports (`ads_read`), and lets the person pick the ad accounts. **[CHECK]** the dialog lists only that permission; if it lists more, record exactly what, since Meta may force more on some app types (plan section 8, R1). Back in Ludy each account picked is listed on the Ads screen, with its currency and time zone, and its first sync starts.

### 5. Compare the figures **[PERSON]** with **[PO]**

The first sync reads 13 months and takes a few minutes ("Làm mới ngay" asks again after a minute). In Meta Ads Manager, for the same ad account, the same days and the account's own currency, compare: the spend of one finished month, the spend of the last 7 days, the results of one campaign, the number of campaigns. Ludy's figures are in the account's currency and time zone; a difference of days at the edges is the time zone. Write each pair in the results table.

### 6. Check the days Meta restates **[PO]**

The newest 28 days are marked "chưa chốt" (not final) and are read again every hour, older days are final. Compare the last day twice, an hour apart: Ludy follows Meta's change, and a final day never changes.

### 7. Check the result and cost per result **[PERSON]**

In the account's settings choose the result action (purchase, lead or message). The summary shows results and cost per result for that action. In Ads Manager read the same action for one campaign and compare. The action types the adapter sums are `omni_purchase`, `lead` and `onsite_conversion.messaging_conversation_started_7d` [U: read from Meta's documentation, not from a live account]; record the action types the account actually reports for its campaigns, from a test request in Graph API Explorer if needed.

### 8. Limits and errors **[PO]**

The Limited tier has a low rate limit [C: score cap, a block of minutes]. Watch the sync history of the account (Ads screen) for a `rate_limited` run and the time it sets for the next try, and record the Meta error code it names. Ludy never retries in a loop: one run an hour at most, and no run before the time the account is held until.

### 9. Expiry and reconnecting **[PERSON]**

In the Facebook account's settings (Apps and Websites), remove the app, or wait for the token to end. At the next sync the connection shows as paused ("hết hạn"), with the reason and the day it stopped; the figures stay, and the owners and admins get a notice in the bell (Notifications) that opens the Ads screen. A member sees that an owner or admin must connect again. Connect again as in step 4 (the screen offers "Kết nối lại với Meta" on the paused account): the same ad account returns with its history and settings, and the sync resumes with no day lost. **[CHECK]** the days between the pause and the reconnect are all there after the next sync, in Ludy and in Ads Manager. Record how long the token lasted if the check ran long enough, against the about 60 days the adapter assumes.

### 10. Disconnect **[PERSON]**

In the account's settings choose "Ngắt kết nối". The stored figures stay readable and the sync stops. Disconnecting one Meta ad account drops only that connection's sealed token in Ludy; other ad accounts connected from the same Meta login stay active. For a read-only `meta_ads` connection (`ads_read` only, without spend permissions), the user grant at Meta stays live until you remove the app in your Facebook settings (or until a spend-capable connection of the same Meta login closes as the last live connection from that grant, when Ludy calls `DELETE /me/permissions`).

### 11. Delete the stored history **[PERSON]**

In the account's settings choose "Xóa lịch sử đã lưu" and confirm. Every stored figure and the update log of the account go: on a connected account the next sync reads the 13 months again; on a disconnected one the account itself is deleted too, so nothing of it stays. **[CHECK]** the account's figures are gone from the Ads screen, and the books (Kế toán) are unchanged.

### 12. Meta's data deletion callback **[PERSON]** with **[PO]**

In the Meta app's dashboard, Settings, Basic: set "Data Deletion Request URL" to `<PUBLIC_URL>/api/ads/meta/data-deletion` (it must be https and public; Meta also asks for it before App Review). It is the **one** callback of all Meta connections: a request is also fanned out to the conversations of the Pages the person granted when `CHANNEL_META_APP_ID` and `_APP_SECRET` are set ([conversations-data-rights.md](conversations-data-rights.md) section 3). The route exists where `CHANNEL_META_ADS_APP_ID` and `_APP_SECRET`, or `CHANNEL_META_ADS_WRITE_APP_ID` and `_APP_SECRET`, are set with the Ads module on, or `CHANNEL_META_APP_ID` and `_APP_SECRET` are set; a request is verified against each of those secrets, and a request signed by the write app closes the connection that can run ads and leaves the account (the page then says no ad account is left and the permission to run ads was closed). With the app's own request tool (App Dashboard, "Test" for the callback, or removing the app from the Facebook account and asking for deletion of its data): **[CHECK]** Meta shows the confirmation code and a status link; the link opens a page that first says the request is being handled and, within a minute or so, that the ad data of the accounts the person granted was deleted; the person's ad accounts are gone from Ludy and their connections are closed. Record only the codes' presence, never the person's id.

What the callback can and cannot do: it finds the accounts by a keyed hash of the Meta user who granted them, stored when the account was connected (since this slice). **An account connected before this slice has no hash**, so a request does not find it until it is connected again; the owner deletes its history by hand (step 11). With a **shared Meta app** (the same app also posts to Pages) the one request erases the ad data and, under the same code, the conversations of the Pages the person granted. When rotating an app secret on a planned rotation, keep the old secret in `CHANNEL_META_ADS_APP_SECRET_PREVIOUS` / `CHANNEL_META_ADS_WRITE_APP_SECRET_PREVIOUS` ([secret-rotation.md](secret-rotation.md) section 5) until pre-rotation accounts are reconnected or erased; without `*_PREVIOUS` (for example after a secret leak), reconnect the accounts so their hashes use the new secret.

### 13. The write connection **[PERSON]** with **[PO]** (W0b: connecting only, nothing is launched)

This step checks the connection that can change campaigns, not any change: Ludy calls no write endpoint yet. Do it on the same throwaway stack, after step 4 (the account must be connected for reading first).

1. In the Meta app add the redirect address `<APP_URL>/channels/oauth/metawrite_ads/callback` (the same place as step 1). The write connection uses `CHANNEL_META_ADS_WRITE_APP_ID` and `CHANNEL_META_ADS_WRITE_APP_SECRET`: the **same Meta app** as reading (the same two values as the read pair; fine on the owner's own stack) or **an app of its own** (required on a deployment others reach, where the kernel refuses the read ads app or the Pages app as the write app). With one app, a Meta permission belongs to the pair of the app and the person: once the owner grants `ads_management`, the read connections of that same person can change campaigns too, though the Ads screen still shows them as read only; with an app of its own they cannot. An app of its own needs, in its dashboard, the redirect address above and the **same** "Data Deletion Request URL" as the read app (step 12 of this runbook), and Meta's callback then verifies a request against its secret too: **[CHECK]** removing the write app from the Facebook account and asking for deletion of its data closes the connection that can run ads and leaves the account and its reading connection; removing the read app erases the account. That check needs a callback address Meta can reach (step 12), which is a public deployment, so it runs with the app of its own. Before removing the write pair from the configuration, switch running ads off in every org: a deployment without the write secret answers the write app's requests with 401. **[CHECK]** the Ads screen offers "Connect to run ads" only after the org switch is on.
2. The org switch is turned on by a proposal the owner asks for on the Ads screen and an owner or admin approves in the Inbox. Then, as the **owner**, press "Connect to run ads" on the account. Meta's dialog now asks for `ads_management` too. **[CHECK]** the account shows "Can run ads", an admin sees the badge and no button, and the read figures still sync.
3. While the switch is on, connect the same ad account for reading again (the 60-day expiry does the same). **[CHECK]** it works: the token now holds `ads_management` too, which the reading connection accepts and shows among what it can also do, because running ads is on.
4. Switch running ads off. **[CHECK]** the screen says the connection that can run ads was closed and Ludy's copy of its token dropped, and that the Meta connections reading figures were closed too (with one Meta app their token can also change campaigns, and Ludy cannot tell whose it is for sure); each such account shows why and asks you to connect it again for reading. It tells you to remove the app in the Facebook account settings (Settings, Business integrations): until you do, Meta still honours the permission, because the revoke at Meta comes with the write queue. **[RECORD]** that you did it (removing the app also removes the other permissions you gave it, such as Pages).
5. **[CHECK]** before removing the app, connect an account for reading again with the login that granted the permission to run ads: Ludy refuses it (the token still holds `ads_management`) and says to remove the app. After removing the app in Facebook, connect for reading again: it works with `ads_read` only. A login that never granted the permission connects for reading at once. **[RECORD]** that a read-only reconnect works only after the app was removed. The permission is the person's for the app in every org of the deployment while the close is per org, so run this step on a stack with one org.
6. **[CHECK]** with the switch off, "Connect to run ads" is not offered and the write dialog is refused.
7. **Changing the write app.** The close of the Meta reading connections at a switch-off follows the configuration of the moment: with the write app as the read ads app or the Pages app it closes every Meta reading connection, with an app of its own it closes by recorded scopes only. A self-hosted deployment that moves from a shared write app to a write app of its own, or drops the write app, must **switch running ads off once before the configuration change**, or reconnect its Meta reading connections afterwards: reading tokens made while the app was shared may still hold the permission, and the narrowed close no longer sees them.

## Results to record

Record in the issue (#2218) without any id, name or amount of a real account:

| Item | Result |
|---|---|
| Redirect `http://localhost` accepted by Meta (U) | |
| Permissions the dialog asked for | |
| Permissions the token held after connecting (names only; more than ads_read means the app was shared) | |
| Campaigns of an older month add up to the account total (deleted or archived campaigns may be left out of the campaign level, U) | |
| Ad accounts listed by the grant (count only) | |
| Spend of a finished month: Ludy equals Ads Manager | |
| Spend of the last 7 days: equal | |
| Results of one campaign: equal | |
| Action types the account reports (names only) | |
| A day restated, followed by Ludy | |
| A `rate_limited` run: Meta's error code and the next try set | |
| Token lifetime seen | |
| Expired then reconnected: history kept, no day lost; the owners were told in the bell | |
| Stored history deleted: figures gone, books unchanged | |
| Data deletion callback: Meta accepted the URL (U), showed a code and a status page, and the accounts of the test person were erased | |
| Graph version used (`CHANNEL_META_GRAPH_VERSION`) | |
| Anything Meta showed that the plan does not say | |

## When something goes wrong

- **The app will not start:** the pair is incomplete or the App ID is not digits; the log names the variable. On a public address the log can also name `ADS_SANDBOX=true` or a plain http `PUBLIC_URL`.
- **Meta says the redirect URI is not allowed (`redirect_uri_mismatch` / Meta error 191, 1349168, 1349195):** the OAuth callback dialog shows the sanitized error code and checklist. In direct mode, verify Valid OAuth Redirect URIs matches `<APP_URL>/channels/oauth/<provider>/callback` character for character (`meta_ads` or `metawrite_ads`). In OAuth Hub mode, verify Meta App Dashboard lists `<CHANNEL_OAUTH_HUB_URL>/oauth/<slug>/callback` (`meta-ads` or `metawrite-ads`) and run `node tools/deploy/live-preflight.mjs --env-file <path>` to confirm the hub's `/connect` `Location` `redirect_uri` matches.
- **Meta says the app is not active or misconfigured (`app_configuration` / Meta error 101, 1349125, 1349174):** confirm the connecting Facebook account has an Admin, Developer, or Tester role while the Meta app is in development mode, or that Live mode and Marketing API access are enabled.
- **Meta rejects requested scopes (`scope_permission` / Meta error 10, 200) or denies access (`access_denied`):** confirm the Meta app has Marketing API enabled (`ads_read` for `meta_ads`; `ads_management` + `ads_read` for `metawrite_ads`) and the user holds ad account access.
- **The connect button is missing:** `/api/config` does not list `meta_ads` (step 3), the Ads module is off, or the person is not an owner or admin.
- **"Không có tài khoản nào" after the dialog:** the person has no ad account on the app's business, or did not tick one; record it.
- **A run fails with `permission` (Meta codes 10, 200 to 299):** the person lost access to the ad account or the app lacks the Marketing API product; the connection stays and the error is shown.
- **A run fails with `token_expired` (190):** connect again (step 9).
- **A run fails with `bad_request` (100):** record the code; the plan's pinned Graph version may be too old or new (`CHANNEL_META_GRAPH_VERSION`).

## Cleanup

`docker compose down -v` removes the throwaway stack and its database (and the sealed token with it). In the Facebook account's settings remove the app's access, and in the Meta app delete the redirect address added for the check, unless it stays in use.
