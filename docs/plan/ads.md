# Ludy Ads: module plan

> Plan for the Ads module (`ads`, product name "Ludy Ads"), 2026-11-01. Owner request of 2026-11-01 (#2214): "add an Ads module, probably in a Marketing app or line". The Platform PO folded Social and Ads into one Marketing line ([#2215](https://github.com/DOS/Ludy/pull/2215)). Focus per the owner's decision of 2026-10-31: one-person companies and SMEs first, no enterprise features. **Nothing here is built, and nothing is built until the owner approves the first slice** (section 12). Decision record: [ADR-0040](../adr/0040-ads-read-only-sources.md). Vietnamese summary for the owner: [ads.vi.md](ads.vi.md). Ludy Cloud Ads management fee and transparent managed-spend attribution spec (2026-12-09, [#7747](https://github.com/DOS/Ludy/issues/7747)): [ads-management-fee.md](ads-management-fee.md).

How facts are tagged in this plan. Research was done on 2026-11-01 from the platforms' own pages and, where noted, from secondary sources:
- **[C]** stated on an official page that was read.
- **[S]** stated only by a secondary source (an accounting or consultancy blog, a search summary). Never a rule in the software.
- **[U]** could not be confirmed (page not readable, JavaScript-only, 404, or silent). A human checks it in the platform's own console before a build issue relies on it.

Several platform pages were fetched as summaries, so every number below is re-checked against the live page by the build issue that uses it.

## 1. Who it is for, and the problem

A one-person company or a small business in Vietnam spends money on Meta (Facebook and Instagram), Google and TikTok ads. Today the owner sees:
- the spend in three ad consoles, each with its own currency, time zone and definition of a "result";
- the same money again in the books, as card or bank lines and (sometimes) an invoice, weeks later.

Nobody puts the two side by side, so two questions are answered late or never: "what did ads cost me this month, and what did I get for it?" and "is every ad charge in my books, with its invoice?"

Ludy already holds the books (Finance), the bank and card lines, the documents and, through Social, the same platform logins. Ads adds the missing half: the platforms' own numbers, read-only, next to the books.

**Persona.** The owner-operator who runs ads herself (or through a freelancer) and whose accountant (internal or a firm) closes the month. Role fit: owners and admins connect and configure; finance roles and marketing members read. No agency features (client accounts, white-label reports, approval of budgets): those are enterprise work and wait.

## 2. Scope

### v1 (read only)

- Connect an ad account of a platform through OAuth (sealed credential, same channel layer as Social).
- Pull daily **spend, impressions, clicks, reach (where the platform gives it) and results** per ad account and per campaign, in the account's currency and time zone.
- Screens: an account list; month and range totals; spend, results and **cost per result** per campaign; a trend; the latest sync and its health.
- **Next to the books:** per month, the platform's spend beside what the ledger holds on the entity's advertising expense account (section 6). A difference is shown, never fixed by Ads.
- A `sandbox` ad platform (offline, deterministic) so the whole flow runs under `docker compose up` with no platform account.
- Owner and admin can disconnect, and can delete an account's stored history.

### Out of v1 (and stays out until the owner asks)

> **Amended 2026-11-01 (#2283):** the owner asked for users to run ads from Ludy, with full campaigns. Creating and editing campaigns, budgets, pausing and resuming, and Boost move from this list into [ads-write.md](ads-write.md) and [ADR-0043](../adr/0043-ads-write-running-ads.md) (proposed, behind an approval before any spend; no build issue opens until the owner approves its first slice). Audiences, custom audiences and conversion events stay out, as its section 6 says. The rest of this table stands.

| Out | Why |
|---|---|
| Creating or editing campaigns, ads, creatives | A write path to money. Needs its own risk model, approvals (R3, four-eyes) and each platform's write review |
| Budgets, bidding, pausing or resuming a campaign | Same: it moves money |
| Audiences, custom audiences, lookalikes, lead forms, conversion APIs, pixels | Personal data (section 9) and, for conversion APIs, sending customer data to a platform |
| Breakdowns by age, gender, region, device, placement | Aggregates, but small cells can single people out; adds nothing the first questions need |
| Invoices and receipts fetched from the platform | Slice D (section 11): the platforms differ (section 6), the first slice does not need them |
| VAT or foreign contractor tax (FCT) figures, declarations | Law changed in 2025 and 2026 and is only confirmed by secondary sources: needs the accountant (section 6, Q5) |
| Agents that read or act on ad data | No agent writes `crove_ads` (the write allowlist of ADR-0029 stays as it is); reading by an agent waits for a use case |
| Agency view (many client accounts, white label) | Not the OPC and SME focus |
| **Boost** (paying to promote an organic post from the composer or the post list) | It writes to the ad account and spends money; it also needs the write review of each platform. Hootsuite lists it next to Ads; Ludy does not in v1 |

### Where Ads sits in the app

> **Naming update (2026-11-18, [#3796](https://github.com/DOS/Ludy/issues/3796)):** The rail app below was renamed to **Engage** (`engage`), housing three switchable modules (`social` as "Hộp thư & Bài đăng" / "Inbox & Posts", `crm`, and `ads`); the Ads screens live in Engage's `Marketing` feature group (`packages/kernel-contract/src/apps.ts`).

Reference (the owner, 2026-11-01, a screenshot of Hootsuite's current dashboard): Ads is not a product of its own on the rail. It is a group inside its publishing product, next to Plan (calendar, drafts, content) and Analytics, with two items, Ads and Boost.

**Recommendation: a group inside the Social (posting) app on the rail, not a rail item of its own.** The same person reads the calendar and the ad numbers, the two share the platform connections (section 5.1), and a fourth or fifth rail item for a module with one or two screens crowds a small business's shell. Each group is shown **only when its module is enabled**: with `ads` out of `CROVE_MODULES` the Ads group does not appear and Social looks as it does today; with `social` out and `ads` in, the app still shows, with the Ads group alone (the shell keeps an app while any of its groups has an installed item), so no rail item of its own is needed.

How: the shell builds its apps, menus and module guard from each module's entry in `MODULE_SCREENS` (`packages/kernel-contract/src/screens.ts`), so Ads declares its own entry, `ADS_SCREENS`, with its routes, nav labels (Vietnamese and English) and permissions; the module guard already hides a module that is not enabled. A module's `nav` can place its items inside another module's app: a nav item declares `{ app, group, path, label }`, and `apps.ts` drops the groups of modules that are not enabled (checked in [conversations.md](conversations.md) section 3, which also covers Service and the app's name). Only the app id of the Social app is renamed, once, for all three groups. The product name stays "Ludy Ads" for the module; the group's label in the app is a copy decision for the owner and not blocking.

## 3. First slice (recommended): Meta ad account, read only, next to the books

**What a person sees after slice A.** An owner connects a Meta ad account. Ludy fetches the last 13 months of daily spend and results per campaign, and keeps them up to date every hour (today and yesterday) and every day (a trailing 28-day window, because Meta revises recent days). The Ads screen shows: this month's spend, results and cost per result; each campaign's share; and a line "Advertising expense in the books: X, platform spend: Y, difference: Z".

**Why Meta first.**
- Most Vietnamese SME ad spend runs on Meta (Facebook and Instagram), and one Marketing API covers both.
- The same Business login the owner already uses in Social (one login, several assets).
- Its docs are readable and its limits are documented (section 5).
- **No review needed for the owner's own ad accounts.** Standard (now "Limited") access is automatic for Business apps and is enough for the app owner's own accounts [C]. So the owner, a self-hoster and the first pilot can use it before any App Review. Only serving other businesses at scale (Ludy Cloud) needs Advanced ("Full") access, App Review and Business Verification [C].

**Why not Google first.** Google's scope `adwords` is **restricted**: Google's own Ads API page says "The OAuth 2.0 scope for the Google Ads API is classified as a restricted scope" and to complete OAuth app verification before productionizing [C, re-checked 2026-11-03]; a restricted-scope app that reaches user data through a third-party server needs a security assessment by Google-empanelled assessors, repeated at least every 12 months [C]. Developer tokens were sunset on 2026-09-09 and access levels now belong to the Google Cloud project that owns the OAuth client [C, re-checked 2026-11-03: the docs agree; the `developer-token` header is optional and ignored by the servers and Google will reject it in a future major version, so Ludy never sends it]. Google's pages say nothing about open-source tools where users bring their own credentials (an earlier version of this plan said they are not restricted: that is [U], not found on any Google page). What the pages do say is that verification is not required for personal use (an app used by a few users, all known personally to you), nor in development or testing, and that an unverified app shows a warning screen and has a cap on the accounts that can grant it access [C]. That fits a self-hoster with their own project and their own account, and Ludy Cloud badly. Google is slice B, bring-your-own project (Q3).

**Alternatives for the first slice** (full list in Q1): Google first; Meta and Google together; spend-only (no results).

## 4. Platforms, in order

Checked 2026-11-01. "Cloud" means Ludy Cloud with DOS-owned platform apps; "self-host" means an operator's own apps (ADR-0025 point 7).

| Order | Platform | API | Read-only access | Verdict |
|---|---|---|---|---|
| 1 | **Meta** (Facebook and Instagram ads) | Marketing API, Insights edge `/{ad-account-id}/insights`; `level` account, campaign, adset, ad; `time_range`, `time_increment` [C]. Graph API v26.0 (2026-07-29) is current; the code default is v24.0, so the build issue pins and tests one version [C] | `ads_read`: reports for accounts you own or were granted [C] | Slice A |
| 2 | **Google Ads** (Search, Display, YouTube, Performance Max) | Google Ads API, GAQL, REST and gRPC; v26.1 current [C] | Scope `https://www.googleapis.com/auth/adwords` (restricted) [C]; access level per Cloud project (re-checked 2026-11-03): Test (15,000 operations a day, test accounts only; the default once the API is enabled), Explorer (2,880 a day on production accounts; apply from the API Overview page in the Cloud Console, an automated review in most cases, no brand verification), Basic (15,000 a day; brand verification is a prerequisite), Standard (unlimited; a manual audit of about 10 business days and the Required Minimum Functionality) [C] | Slice B, self-host bring-your-own first |
| 3 | **TikTok Ads** | Marketing API reporting, `GET /open_api/v1.3/report/integrated/get/` [C]; the docs portal is JavaScript-only, so metrics, token life, review and limits are all [U] | Reporting scope (first-level permission) [U] | Slice C, after a human reads the portal |
| 4 | **Zalo Ads** (Adtima) | No public reporting API found. `ads.zalo.me` shows no API or export page [C that it was read]; the developer pages are JavaScript-only [U]. Zalo OA API and ZNS are different products and give no ad spend [C] | none | **Dropped by the owner (Q6, 2026-11-01):** no CSV import, no manual entry, nobody asks Adtima |
| 5 | **LinkedIn Ads** | Marketing API (`GET /rest/adAccounts`, `GET /rest/adAnalytics`, `GET /rest/adAccounts/:id/adCampaigns`, version `202605`) [C] | `r_ads`, `r_ads_reporting` [C] | Read-only adapter (`linkedin_ads`) and Connect UI built on owner request (#7926); live check awaits `CHANNEL_LINKEDIN_ADS_CLIENT_ID` and `CHANNEL_LINKEDIN_ADS_CLIENT_SECRET` |
| 6 | **X Ads** | X Ads API v12 (`GET /12/accounts`, `GET /12/stats/accounts/:id`; 7-day sync stats, 20 entity IDs per call, 250 requests per 15 minutes [C]) | OAuth 2.0 PKCE with `ads.read`, `offline.access`, `tweet.read`, `users.read` (`CHANNEL_X_ADS_CLIENT_ID` and `CHANNEL_X_ADS_CLIENT_SECRET`) | Read-only adapter (`x_ads`) and Connect UI built on owner request (#7925); live check awaits `CHANNEL_X_ADS_CLIENT_ID` / `CHANNEL_X_ADS_CLIENT_SECRET` |
| later | Microsoft Advertising (SOAP, async reports, developer token) [C] | | | After the first three, B2B only |
| not planned | Pinterest (low use in Vietnam, tiers [U]), Cốc Cốc (no public API found [U]) | | | Revisit on request |

YouTube ads are inside Google Ads, with no separate API [U, not checked on an official page].

### What each platform needs, and who does it

All of this is an `owner-action`: no agent creates a developer app, signs in or submits a review (AGENTS.md).

**Meta** (slice A):
1. A Meta app for ads, with the Marketing API use case (the owner reports on 2026-11-01 that an app made for Pages may not offer other APIs, #2212). The Marketing API has three use cases: capture and manage ad leads, create and manage ads, measure ad performance. **All three carry `ads_management`, `ads_read`, `business_management`, `pages_read_engagement`, `pages_show_list` and `public_profile` and none can be removed** [C]. So even "measure ad performance" asks for write permission (section 8, risk R1). Whether `ads_read` alone can be requested through another app type is [U].
2. Whether one app can carry both Pages publishing and the Marketing API is not stated [U]. The plan assumes a **separate ads app** (`CHANNEL_META_ADS_APP_ID` and `CHANNEL_META_ADS_APP_SECRET`), the same shape as the Instagram app of #2212. A use case cannot be removed after the app is created [C], so the safe default is a new app.
3. A Meta business portfolio (needed when the app reaches data the app owner does not own; it must be verified before running ads) [C].
4. **Self-host and the owner's own accounts:** app in development mode, the owner and testers with a role on the app, no review. Whether Live mode for a non-Consumer app keeps this is [U].
5. **Ludy Cloud, other businesses:** Business Verification of the DOS portfolio, App Review of `ads_read` (and the forced `ads_management`, `business_management`) with a screencast and a privacy policy, a **data deletion callback** (HTTPS URL or instructions page) [C]. Keeping Advanced access later needs at least 500 API calls in 15 days with an error rate under 15% [C], which the hourly sync meets for any real customer.

**Google** (slice B):
1. A Google Cloud project, the Google Ads API enabled (the project starts at Test access), an OAuth client, the consent screen, and an application for **Explorer** access from the API Overview page [C, corrected 2026-11-03: an earlier version asked for Basic with brand verification]. Explorer allows 2,880 operations a day against production accounts, and one `Search` or `SearchStream` request counts as one operation whatever its size, so one account read every hour with a few queries costs a few dozen operations: Explorer is enough for the owner's own accounts and a self-host with several. Basic (and with it brand verification, which needs the consent screen set to External and In production) is for a project that outgrows 2,880 operations a day [C]. No manager account is needed to use the API [C, the access requests moved from the manager account's API Center to the Cloud Console].
2. A consent screen that is External and in publishing status Testing issues refresh tokens that expire in 7 days [C]: unusable for a real owner, so even the owner's own account needs the consent screen in production. In production without Google's verification the person sees a warning screen once (Advanced, then "Go to the project (unsafe)", which Google's single-user page calls safe) and the number of accounts that can grant the app access is capped [C]; for one owner and a few people they know that is the personal-use case. Other ways a refresh token ends: unused for six months, and a limit of 100 refresh tokens per Google Account per OAuth client (the oldest is dropped without warning) [C]. Google requires the person to authenticate with a passkey when generating a refresh token, which the runbook tells the owner.
3. A vendor-held client for many customers needs OAuth verification and the security assessment (CASA) [C] and, at Standard access, the Required Minimum Functionality rules, whose permissible use for a reporting tool is read only `Search` and `SearchStream` [C]. Not planned for Cloud in v1 (Q3).
4. Whether one OAuth client can serve Calendar, YouTube, Business Profile and Ads together is [U]. The plan uses a separate client (`CHANNEL_GOOGLE_ADS_CLIENT_ID` and `CHANNEL_GOOGLE_ADS_CLIENT_SECRET`): a restricted scope on a client changes the verification of everything on it. There is no developer-token setting at all: access is the project's, so the config has the client id and secret and nothing else, and the adapter sends no `developer-token` header [C].
5. **Versions.** The Google Ads API is versioned `vN` and `vN.M`: v26 (2026-10-14) is the latest major and v26.1 (2026-10-28) the newest minor; a major lasts about 12 months (v26 sunsets in November 2027), at most five are available at a time, and a request to a sunset version fails [C, Google's sunset schedule, 2026-11-03]. The adapter pins one version and the build issue's test names it, as for Meta.

**TikTok** (slice C): a TikTok for Business developer app, approved for the Reporting scope [U], separate from the content-posting app of Social on `developers.tiktok.com` (whether it must be a separate app is [U]). Token lifetime is unclear: sources conflict (no expiry or 24 hours) [U], so the build issue verifies it against a real token.

**Zalo** (slice E): dropped by the owner (Q6, 2026-11-01); Zalo Ads is not supported and nobody contacts Adtima.

## 5. How data comes in

### 5.1 Adapters and the channel layer

- **A sibling package** `@crove/ad-platform`, built like `@crove/channel` and `@crove/bank-feed` ([ADR-0039](../adr/0039-bank-feed-connectors.md)): small capability interfaces, static capability data, a declared FQDN allowlist the adapter's fetch is bound to, and an offline `sandbox` adapter. It **reuses** `@crove/channel`'s OAuth building blocks (`OAuthConnector`, `newOAuthAttempt`, `allowlistedFetch`, `withCallSignal`) instead of copying them; whether they move to a shared file or are imported is a build detail.
- **Capabilities:** `connect` (authorize and exchange, listing the ad accounts the grant covers), `listAccounts` (id, name, currency, time zone, status), `readDaily` (a window of daily rows for one account at account and campaign level, with a cursor if the platform pages). **No write capability exists in the interface.** An adapter for a platform that also offers writes implements none of them, and review refuses a change that calls a write endpoint.
- **Connections and credentials** are the channel layer's, unchanged (ADR-0025): one `crove_kernel.channel_connection` per ad account (provider ids `meta_ads`, `google_ads`, `tiktok_ads`, `sandbox_ads`; unique per `(org_id, provider, external_account_id)`, ids allow no colon), the token sealed in `crove_kernel.credential` with `CREDENTIAL_KEY`, opened only by the worker, refused once the connecting member leaves. Connect and disconnect are `kernel.channel.connect` and `kernel.channel.disconnect` (R2, owner or admin). If the provider column has a CHECK or an enum, the build adds a migration for the new ids.
- **Self-host and Cloud:** a provider is enabled only when the deployment has its app credentials in env; without them it is hidden and `docker compose up` needs no platform account. The `sandbox` ad platform is on by default in development, as Social's.

### 5.2 Sync

- A worker job `ads.sync` per ad account, on a queue per provider that declares the platform's hosts (job egress invariant, #1653). The command that feeds it (a link or a manual refresh) declares an external effect, R2 at least, as the invariant requires.
- **Windows.** First link: backfill 13 months (Q4). Then: today and yesterday every hour, and a trailing 28-day window every day. Meta's Insights refresh every 15 minutes and stop changing after 28 days [C]; Google's cost has a one-hour target and can be revised for days, conversions for longer (about 3 hours for last-click, 15 hours for others) [C]. A day is **settled** once it is past the platform's revision window; a settled day is not read again.
- **Meta reads** use synchronous `GET` with `time_increment=1`, paged, one account at a time. An async report run is a `POST` that creates a job on Meta's side: allowed only for large windows (the 13-month backfill), listed explicitly, and the adapter's test pins the one `POST`.
- **Writes** into `crove_ads` happen on the command's transaction through `Runtime.execute()` (`ads.sync.record`, system, worker only): one write path (AGENTS.md rules). A sync run and its rows commit together, so a crash leaves the cursor where it was.

### 5.3 Rate limits and errors

- **Meta** [C]: the Development (Limited) tier has a score cap of 60 with a 300 s decay and block; Full has 9,000, a 60 s block. A read scores 1. Errors 17 and 613 mean the account score cap; 80000, 80003, 80004 and 80014 are the per-ad-account hourly limits (category `ads_insights`); error 4 with subcodes 1504022 or 1504039 is the app-level Insights throttle. Headers `X-Ad-Account-Usage`, `X-Business-Use-Case` and `x-fb-ads-insights-throttle` report usage. Insights with `date_preset=maximum` reach back 37 months at most (error 3018 beyond), and hourly breakdowns 13 months [C]. Since 2025-06-10 a breakdown query older than 13 months omits `reach` [C]; v1 uses no breakdown.
- **Google** [C, re-checked 2026-11-03]: `RESOURCE_EXHAUSTED` over the daily operations of the access level (a `Search` or `SearchStream` request counts one operation, a page fetched with a valid page token none; a request rejected with a `GoogleAdsFailure` still counts, a network failure does not), and the same code for a response over 64 MB; back off exponentially with jitter. `RESOURCE_TEMPORARILY_EXHAUSTED` over QPS per customer and per project, and the numbers for QPS and `RATE_EXCEEDED`, are [U]: Google's quota page lists QPS limits only for the planning and keyword services, which a report read does not use.
- **Mapping:** errors map to the channel layer's typed errors (`token_expired`, `permission`, `bad_request`, `rate_limited` with a retry time, `transient`, `unknown`), with Vietnamese and English text. A `rate_limited` result delays the account's next run to the retry time; the app never retries in a loop. Budget: at most one hourly run per account, and the total per app stays under the tier's score (the Development tier's 60 allows only a handful of accounts: documented for self-hosters).
- **Token end of life.** Meta user tokens are long-lived (about 60 days), exchanged server-side, with no refresh: a new login is needed [C]. The existing refresh sweep marks the connection `expired` and alerts the owner (as for LinkedIn); the sync pauses, nothing is lost. A system-user token does not expire [C] but belongs to assets of the app owner's own business; pasting one is not v1. Google keeps a refresh token; an expired or revoked one is recorded, not retried [C]; the passkey requirement when generating one [C] is told to the owner on connect.

### 5.4 Slice A2 as built (Meta, #2218)

Decisions taken in the build, on the owner's existing classic Meta app (section 4, "What each platform needs"):

- **The app.** `CHANNEL_META_ADS_APP_ID` and `CHANNEL_META_ADS_APP_SECRET`, both or neither, the id digits only, over https on a public `PUBLIC_URL`, as the Pages pair. A classic app holds Facebook Login and the Marketing API together, so the same id and secret may be given in both pairs; a separate app stays possible and is the cleaner choice, since a Meta user token holds every permission the person ever granted the app: with a shared app the sealed ads token can also hold Pages publishing, so the connection records the full granted set, and the runbook tells the owner (risk R1). The Graph version is `CHANNEL_META_GRAPH_VERSION` (default v24.0, pinned and tested; the newest listed in section 4 is a later one).
- **Connecting.** Provider id `meta_ads`, the channel layer's OAuth flow: Facebook Login with **`ads_read` alone** (never `ads_management`), the short-lived user token exchanged for a long-lived one (about 60 days, no refresh), `/me/adaccounts` listing the ad accounts the person can see, and **one connection per ad account**, each sealing the same token. The redirect address is `APP_URL/channels/oauth/meta_ads/callback`. Finishing the grant also links each account to the org's books (as `ads.account.link`, the entity the member reads by default), so the first sync starts at once. The runbook is [ads-live-check.md](../runbooks/ads-live-check.md), written for the deployment's `PUBLIC_URL` with the local stack as the default.
- **Reading.** Synchronous `GET` of the Insights edge of one account, `level` account then campaign, `time_increment=1`, by cursor, in the 31-day slices the sync already uses, so the 13-month backfill is about 14 slices of two calls each and **no async report `POST` is needed**: the adapter calls no endpoint that writes, and a test pins it (its source names no write method, and every recorded call is a GET). No breakdowns. Results come from `actions`: `purchase` is `omni_purchase`, `lead` is `lead`, `message` is `onsite_conversion.messaging_conversation_started_7d` [U: names read from Meta's documentation, confirmed by the live check].
- **Revision window.** 28 days: a day older than 28 days before today (in the account's time zone) is settled; the hourly sync reads the unsettled days again, so the trailing window is refreshed every hour, not once a day (one slice, two calls per account per hour).
- **Errors.** Meta's code maps to the channel layer's kinds: 190, 102 and the 458 to 467 subcodes `token_expired`; 4, 17, 32, 613 and 80000, 80003, 80004, 80014 `rate_limited` (the account is held 10 minutes for the score cap codes 17, 32 and 613, an hour for the others, since the Graph client does not return the usage headers [U on the exact times]); 10, 200 to 299 and HTTP 403 `permission`; 1, 2 and 5xx and a failed fetch `transient`; 100 and 3018 `bad_request`. Only the code is kept, never Meta's message.

**What the Limited tier allows.** Meta renamed its Marketing API access tiers on 2026-05-04: "Standard access" is now **Limited** (the default, granted when the Marketing API product is added to an app) and the upper tier **Full**, granted by App Review (the threshold went from 1,500 to 500 calls in 15 days) [C, Meta's changelog and authorization page]. An app that only reads its own owner's ad accounts needs the Limited tier with `ads_read`; an app that serves other people's accounts needs Full [C]. Limited is rate limited much harder than Full (section 5.3 gives the score caps) and Meta describes it as for development and the owner's own accounts [C for the caps, U for the wording of the limit per account]. So A2 reads each account with a handful of calls per run, never more than one run per account per hour, and holds an account back for the time a limit names. How many accounts one Limited app can read an hour before the cap bites is [U]; the live check records the first rate limit seen. Moving up a tier is an App Review of the app, outside this slice (section 4, item 5).

### 5.5 Slice A3 as built (paused accounts, delete history, the deletion callback, #2219)

- **Paused, and the owners told.** A refused token (Meta 190 and its subcodes) or a connection whose member left makes the sync mark the connection `expired` (`kernel.channel.mark_expired`, as in A2); the account is then **paused**: not read, not swept, not refreshed on request, its figures kept. The screen says why and since when (`pausedReason`, `pausedSince`, from the connection's own status and time) and offers an owner or admin "Kết nối lại với Meta"; a member is told an owner or admin must. The owners and admins get an in-app notice (`kernel.channel_expired`, from the kernel's own dispatch, once per expiry, for an ad platform's connection only; it carries the platform's id and nothing else) that opens the Ads screen. Social's dispatch of the same event now leaves ad platform connections out, so no notice points at Social's channels.
- **Reconnecting resumes with no day lost.** The connection made again for the same platform account takes over the account's row (A1), so the cursors and every stored day stay; the next sync plans from the day after the last final one to today, so the days between the pause and the reconnect are read then. A test stores 13 months, expires the connection, drops the last ten days as if missed, reconnects and checks that every day is back.
- **Delete history** (`ads.account.delete_history`, R2, owner and admin; owner answer Q4 of #2214). One definer (`crove_ads.account_history_delete`) removes every figure and sync run of the account and sets its cursors back, so a connected account reads its 13 months again; for an account whose connection is **closed** it also removes the account's row, so nothing is left. The books are not touched. The audit row names the account and the counts, never a figure.
- **Meta's data deletion callback** (`POST /api/ads/meta/data-deletion`, public by the route-coverage list with its reason). The API checks Meta's `signed_request` (HMAC-SHA256 under the app secret, constant time, algorithm and user id checked) before anything else, rate limits per address, stores no body, and writes a confirmation code (128 random bits) with a **keyed hash** of the Meta user id to `crove_ads.deletion_request` (a global machinery table, definers only; the API never holds an org's context for it). It answers `{url, confirmation_code}`; the status page (`GET` of the same path with `?code=`) says whether the request is being handled or done, and nothing of any org. **The worker** claims open requests and, for every ad account whose `granted_by_hash` is that hash (in any org, active orgs only), closes the connection and drops its token (`kernel.channel.revoke_by_platform`, system) and erases the account (`ads.account.erase`, system), then completes the request; every step is idempotent and a request that fails is tried again later. A request that names no account is completed with none.
- **The person who granted an account** is kept only as that keyed hash (`granted_by_hash`, set when the grant is finished, never the Meta user id), so a copy of the database says nothing about who the person is. An account linked before A3 has none, so a request cannot find it until it is connected again; a rotated app secret has the same effect. With a shared Meta app the callback erases the ad data only.
- **Not in A3:** the write token of #2283 (W0), Google's and TikTok's callbacks (their own slices), and a notice before the 60 days end (the token's own `expires_at` is recorded; warning ahead of it can come with a need). **Built (#3476):** the Ads account header says, 14 days ahead of the recorded end of an active connection that is not Google's, "The connection to the ad platform ends on {date}"; owners and admins get the reconnect button already used for a paused account, members the line that an owner or admin reconnects. A status line from a stored date only: no notification, no model call.

### 5.6 The spend flags (#2378)

Deterministic flags for owners and admins (they show spend), worked out from the stored figures and the caps in force with fixed rules, no model call, decimal arithmetic only, amounts of different currencies never added or compared. A flag moves no money and changes no campaign.

- **Pace against the cap.** Month-to-date spend through yesterday (the account's own time zone), projected linearly (spent x days in the month / days over), flagged when above a monthly cap once enough days of the month are over. An org cap sums the accounts' projections in the cap's currency.
- **A day over its share.** Yesterday's spend above a factor times the day's share of a cap (a daily cap is its own share, a monthly cap is spread over the month).
- **Cost-per-result jump.** A campaign whose cost per result over the last 3 days is above a factor times the median of its daily cost per result over the 14 days before, with a least number of results and of days with results so small numbers do not flag.
- An account that has not read through yesterday is not judged; an org flag says how many accounts it left out.
- **Thresholds are an org setting** (`crove_ads.ad_flag_setting`, one row per org, written by owners and admins by row policy and by `ads.flag_settings_set`, R1): days over before the pace is judged (3), the day factor (1.5), the cost-per-result factor (1.5), the least results (5) and history days (5). A threshold left empty is the default in code, so a safer default reaches every org that never set one. The table is not a column of `ad_org_setting`, whose guard stamps `updated_at` on every update, which the unblock-launches proposal compares with the time of the block.
- **Where they show.** `ads.flags` and the Ads screen ("Cảnh báo chi tiêu" with the numbers each flag is based on, and the thresholds form), and `ads.today`, the Ads line of Home's "Hôm nay cần bạn" (shared item shape of #2383, owners and admins only, titles `today.items.ads.*`, linking to the Ads screen; campaigns beyond the first 20 are one item with their count).

## 6. Where the money lands in Kế toán

**Ads never posts.** It is a reading module. The ledger's one write path, proposals and four-eyes are unchanged. There are four places the same money appears, and Ads only reads or points:

| Where | Today | What Ads does |
|---|---|---|
| **The platform's figure** (spend per day, in the account's currency) | nowhere in Ludy | stores it (section 7) |
| **The card or bank line** the platform charged | bank import and feeds, categorized by rules (the l10n rule maps text like "ads", "facebook", "google" to 6421) | shows the platform's charges next to the lines in v2 (slice D); v1 compares only totals |
| **The invoice or receipt** | the normal intake: upload, email, e-invoice portal sync | in slice D, says which month has no document; never creates one |
| **The expense in the books** | a voucher the accountant approves | v1 shows the ledger's total for the advertising expense account next to the platform's spend, per month |

**Expense account.** Advertising is a selling expense, but the account differs by regime:
- Circular 133 books (the chart Ludy ships as TT133 2026.1): the combined account 642, **6421** for selling [S]; the existing categorization rule already uses 6421.
- Circular 99/2025 books (TT99, in force from 2026-01-01 and optional for small enterprises): **641** "Chi phí bán hàng", where bought-in services are **6417** [S, chart appendix not read].
- So the account is **a setting per ad account** (`expense_account_code`, default from the legal entity's books regime, checked against that chart), not a constant. Which one is right per customer is the accountant's call (#61).

**Prepaid wallets.** Many SMEs top up a prepaid balance and the platform spends it later. Practice (an advance, then expensed as spent) was not confirmed [U]. v1 does not model it: it compares monthly platform spend with ledger expense, and shows the difference without explaining it.

**Currency.** Each ad account has a currency (`account_currency` on Meta [C]). Figures are stored and shown **in that currency, labeled**. Ads does no conversion. The books convert at the transaction-date rate or a bank rate and book exchange differences to 515 and 635 [S]; Ludy's finance domain owns that (`foreign-currency.ts`). The comparison strip therefore compares directly only for a VND account. For a USD account it shows USD spend and the ledger's VND total with a note that the rate and any card fee make them differ. A VND card paying a USD charge: handling is [U].

**VAT and foreign contractor tax (FCT).** The rules moved a lot in 2025 and 2026, and every statement found came from secondary sources or a vendor page, so **none is a rule in Ludy** and v1 shows no VAT or FCT figure (Q5). What the research found, for the accountant to confirm:

| Supplier | Finding | Source |
|---|---|---|
| Google | Google Vietnam Company Limited invoices Vietnamese-billed VND accounts as reseller from 2025-04-01 (new accounts from 2025-03-01); VAT 10%, 8% until 2026-12-31; a Vietnam tax code is needed for a valid tax invoice | Google Ads help [C] |
| TikTok | TikTok Pte. Ltd. is registered in Vietnam and reports and pays FCT (VAT and CIT) for Vietnam-billed accounts; VAT 10% from 2025-07-01; a tax code entered in Ads Manager shows on the invoice; whether it is a VAT invoice or a receipt is not stated | TikTok Ads help [C] |
| Meta | Contracts with Meta Platforms Ireland Limited outside the US and Canada [C]. Whether a Vietnamese entity or a local "sold by" entity invoices Vietnam is [U]. Blogs say Meta changed how it checks buyers' tax codes in autumn 2026 and that a VAT-deduction-method buyer may have to withhold FCT-VAT and FCT-CIT when Meta does not charge VAT; the start date differs between pages (23 Sep, 26 Sep, 12 Oct 2026) | [S], needs the accountant |
| Deduction | VAT deduction and the CIT expense need non-cash payment from 5 million VND per invoice under 2025 decrees (the older 20 million threshold is superseded) | [S] |
| Agency in Vietnam | A Vietnamese agency issues a domestic e-invoice and the buyer files no FCT | [S] |
| Household businesses | Lump-sum tax abolished from 2026-01-01, with new declaration rules; ad spend and FCT for households not confirmed | [S] / [U] |

Ludy's job in v1 is to hold the facts the accountant needs (supplier, currency, month, amount) and the documents (through the normal intake). The tax treatment waits for the accountant (Q5).

### 6.1 Slice D1 as built (months with spend and no document, #3416)

- **Where.** A "Documents" column on the books strip's table, so it shows exactly where the strip compares (finance on, an expense account code, an account in dong). Every role that reads the strip reads it; a member limited to one entity sees that entity's documents (the `le_scope` policy decides, as for the ledger).
- **How.** Composed in the app from two reads, as the strip already is: `ads.spend.summary` (the months) and `finance.documents.list` for the account's legal entity over the days of those months. Ads reads no finance table (section 7.1). A document counts for its month when it is a recorded purchase document, not voided, dated in the month, and its seller holds a name of the platform (`AD_PLATFORM_SELLER_NAMES` in `apps/app/src/lib/ads.ts`: whole words, marks and case set aside). The same constant is for slice D2 (the card and bank lines). The match is by seller name only: any purchase document of that seller counts (a Google Workspace invoice for a Google Ads account, or two ad accounts of one provider in one entity), so the column errs toward "has a document" and never toward a false "missing".
- **What it says.** A count per month, or "Chưa có chứng từ" with a link to the Inbox where a month with spend has none. A month with a document and no spend is not listed. When `finance.documents.list` returns a full page (1000 documents), it may have left some out, so no month is marked missing and the strip says so.
- **Not in D1.** Fetching invoices from a platform (`ad_invoice`, Google `ListInvoices`), the card and bank lines (D2), pending Inbox items (a document counts once recorded), any amount comparison or tax figure. It never creates, edits or posts a document.

### 6.2 Slice D2 as built (the bank and card lines that paid the platform, #3417)

- **Where.** Under the books strip's table, a group "Dòng ngân hàng và thẻ đã trả cho nền tảng": per month with spend, an expandable list of the statement lines of the account's legal entity, on any bank or card account (all accounts under 112 hold statement lines), whose description names the platform, each with its date, account and amount and a link to the bank screen (`?account=&month=`), and the month's total (money out less any money back) beside what the platform reports. A month with spend and no line says so. A line is a link only when the shell's chosen legal entity is the account's own (the bank screen opens on the chosen entity; the link carries the account and month, not the line). When the answer is cut at 500 lines, no month is called empty, the totals read "at least" and nothing is put beside the spend. Shown where the strip compares (finance on, an expense account code, months with spend).
- **How.** One new read-only Finance query, `finance.bank.platform_lines` (`modules/finance/src/bank.ts`, contract entry `bank.platformLines`): the lines of one legal entity in a range whose description holds one of the given names as whole words, with marks and case set aside (`crove_kernel.search_fold`, the search's own fold), newest first, at most 500 (`truncated` says more exist, and then no month is called empty). The names are `AD_PLATFORM_SELLER_NAMES`, the constant of D1; the app checks each line against them again with the same rule. Same roles as `finance.bank.lines`; the row policy and the entity scope decide what is seen, so a member limited to one entity sees only that entity's lines. Ads reads no finance table (section 7.1).
- **Foreign currency.** An account that is not in dong lists the lines and their total in dong, says that the exchange rate and the card's fee make the figures differ, and puts no figure beside them: no difference is shown.
- **Not in D2.** Matching a line to a document, card fee or exchange-difference logic, any tax figure, and anything written: nothing is categorized, matched or posted from here. A line that names the platform in other words (a card processor's text) is not found: the names are a constant, which the accountant may extend (#61).

## 7. Architecture and data model

### 7.1 Packages

| Path | Contents |
|---|---|
| `modules/ads` (`@crove/mod-ads`) | `dependsOn: ['kernel']` only. Domain (pure TS: day windows in the account's time zone, settled-day rule, cost per result with decimal strings), commands, queries, the sync job. No network in the module: only the job calls adapters |
| `packages/ad-platform` (`@crove/ad-platform`) | the capability interfaces, adapters (`sandbox`, `meta`, later `google`, `tiktok`), each with its host allowlist |
| `crove_kernel` (migration, if needed) | the new provider ids |
| `apps/app` | `/ads` screens; the books strip is composed here from an Ads query and a Finance query (below) |

**No cross-module reads.** `crove_ads` has no foreign key to `crove_finance` and no query reads Finance tables (tenant conventions, `control-plane-reads.test.ts`). The books strip is **two queries composed by the app**: `ads.spend.summary` and a Finance query for period totals per account (the build issue names the one that exists, or adds one in the same PR if none does).

### 7.2 Tables (`crove_ads`)

Every table has `org_id`, `PRIMARY KEY (org_id, id)` and RLS via `crove_kernel.apply_tenant_rls`; foreign keys are composite, led by `org_id` and backed by an index, and only point into `crove_ads` or `crove_kernel`; money columns are `numeric`; times are `timestamptz`; days are `date` in the account's own time zone. Every table is per legal entity like Finance (restrictive legal-entity scope), so a member limited to one entity reads only that entity's accounts.

| Table | Key columns |
|---|---|
| `ad_account` | `channel_connection_id` -> `crove_kernel.channel_connection` (unique), `provider`, `external_account_id`, `name`, `currency` (ISO 4217), `time_zone` (IANA, the platform's day boundary), `legal_entity_id`, `expense_account_code`, `result_kind` (which action type counts as a "result", chosen by the owner, section 7.3), `status` (`active`, `paused`, `error`), `backfill_from`, `synced_through`, `last_run_at`, `last_error_kind`, `next_run_at` |
| `ad_spend_day` | `ad_account_id`, `level` (`account`, `campaign`), `external_object_id`, `object_name`, `day`, `currency`, `spend numeric`, `impressions bigint`, `clicks bigint`, `reach bigint` (null when not given; **not additive**, never summed across days), `results jsonb` (action type -> count, only the types in the capability list), `fetched_at`, `settled_at`. Unique per `(org_id, ad_account_id, level, external_object_id, day)`; a restated day is updated in place (the latest figure is the one shown) |
| `ad_sync_run` | `ad_account_id`, `window_from`, `window_to`, `status`, `rows_written`, `error_kind`, `error_code`, `retry_at`, `started_at`, `finished_at`. Append-only; pruned after 90 days |

Slice D adds `ad_invoice` (platform invoice id, month, amount, currency, a link to a stored file). Nothing else is planned for v1.

### 7.3 Results and cost per result

Platforms define "result" by campaign objective, and their own cost-per-result figure is not confirmed as an API field [U]. So Ludy does its own: the owner picks, per ad account, which action type counts as a result (for example `purchase`, `lead`, or a messaging conversation started), the action counts come from the platform's `actions` [C], and **cost per result = spend / results**, computed in decimal on read, never stored and never a JS number. A day with no result shows no cost per result, not zero.

### 7.4 Commands and queries

| Command | Risk | Who |
|---|---|---|
| `kernel.channel.connect`, `kernel.channel.disconnect` | R2 | owner, admin (existing) |
| `ads.account.configure` (legal entity, result kind, expense account) | R1 | owner, admin |
| `ads.sync.request` (manual refresh, rate limited per account) | R1, external effect declared | owner, admin, finance and marketing members |
| `ads.account.delete_history` | R2 | owner, admin |
| `ads.sync.record` | system | the sync job only |

Queries: `ads.account.list`, `ads.spend.summary` (range, by month, by campaign, with cost per result), `ads.sync.status`. The roles in `roles.ts` grant nothing for ads yet; v1 reads follow the existing member and viewer rule plus the entity scope, and a dedicated role waits for a need.

### 7.5 Tenancy and agents

- Every row is under RLS and the legal-entity scope; the invariant suite gets matrix rows for the three tables, a redaction test (no token in rows, logs, audit, events or API output) and the entity-stamping rule of activity rows if Ads writes any.
- Agent contexts write no `crove_ads` table: the allowlist of ADR-0029 stays as it is, and the test that enumerates tables from the catalog refuses them.
- Module enablement (ADR-0031): with `ads` out of `CROVE_MODULES`, the kernel, Finance and Social run unchanged.

### 7.6 Egress

Each adapter's fetch is bound to its hosts and follows no redirect (`allowlistedFetch`): `graph.facebook.com` for Meta; `googleads.googleapis.com` and `oauth2.googleapis.com` for Google; `business-api.tiktok.com` for TikTok. The `ads.sync` queue declares them; the commands that feed it declare an external effect. No network from `modules/ads` or `packages/kernel`.

## 8. Credentials and risks specific to Ads

| # | Risk | Mitigation |
|---|---|---|
| R1 | **Meta's token carries write permission** even for "measure ad performance" (`ads_management` cannot be removed) [C]: a leaked token could edit campaigns or spend money | Sealed (ADR-0025), opened only by the worker, never in logs or output; the adapter has read methods only and a test pins that its source calls no write endpoint except the one listed async `POST`; the owner is told on connect which permission the platform forced; disconnect drops the credential at once |
| R2 | Token expiry (Meta about 60 days, no refresh) | The refresh sweep alerts; the screen says what is stale and since when |
| R3 | The platform revises recent days | Settled-day rule and a 28-day trailing window; the screen marks unsettled days |
| R4 | Platform rules or versions change (Graph versions last about 2 years 4 months with a new one every 4 to 5 months [C, derived from the changelog]; a Google version is disabled on its sunset date and all calls fail [C]) | One pinned version per adapter, a version check in the live-check runbook, recorded-answer tests |
| R5 | Review or approval blocks Ludy Cloud (Meta App Review and Business Verification, Google CASA) | Slice A works on the owner's own accounts and self-host with no review; Cloud reviews start only after the owner agrees (Q2, Q3) |
| R6 | Wrong or misleading comparison with the books | The strip only compares like with like (VND), labels everything else, and never edits the books |
| R7 | Platform terms: Meta counts aggregated spend as Platform Data and requires deleting it when no longer needed, when the product stops, or when Meta asks, plus a data deletion callback [C] | Section 9 |
| R8 | Meta app type or use-case confusion (#2212) | A separate ads app by default; written down in the live-check runbook |

## 9. Personal data

- **v1 stores none.** What is stored: account ids and names, campaign ids and names, and daily aggregate numbers. Ad audiences, custom audiences, lookalikes, lead forms, pixel and conversion events are personal data of third parties and are out of v1 (section 2). No Ludy table holds a person's identifier from an ad platform.
- Campaign and ad names are text the owner typed, and may in rare cases contain a person's name. They are classed as ordinary business text in the module manifest (the data classes of #1599); if a customer finds one, the normal erasure path applies.
- **No breakdowns** (age, gender, region) in v1. They are aggregates [U: no platform page states that no person-level rows are returned; the documented shape is aggregates only], but small cells can single people out.
- **Platform terms.** Meta treats spend and other aggregates as Platform Data, excepted from deletion on a user's request only when it cannot be linked to a user, browser or device [C]. Ludy therefore: (1) provides the **data deletion callback** the Meta app needs, which deletes the account's rows through a definer (the org-purge pattern); (2) offers `ads.account.delete_history`; (3) on disconnect keeps the stored figures by default as the org's own accounting record, with a clear choice to delete (Q4). Whether keeping aggregates after disconnect fits Meta's rule for Ludy Cloud is [U] and a legal read before Cloud launch.
- **Google's rules**: a third-party tool needs the client's written consent before transferring account data, must disassociate a client within 3 business days of notice, and loses access after 90 days unused [C]. A retention limit for stored data is [U].
- The privacy page ([docs/legal/privacy.md](../legal/privacy.md)) lists Ads data as a new data category when Ads ships (a docs change in slice A, not here).

## 10. Switched on at two levels

- **The deployment** enables a provider by its app credentials in env (`CHANNEL_META_ADS_APP_ID` and `_APP_SECRET`, `CHANNEL_GOOGLE_ADS_CLIENT_ID` and `_CLIENT_SECRET`, `CHANNEL_TIKTOK_ADS_APP_ID` and `_APP_SECRET`; names fixed in the build issues). Without them the provider is hidden; with `ads` out of `CROVE_MODULES` the module is absent.
- **The org**: an owner or admin connects accounts and maps each to a legal entity.
- `docker compose up` needs no ad platform. The `sandbox` ad platform makes the whole flow work offline.

## 11. Slices (one PR each, end to end), after the owner approves

| Slice | What a user sees | Notes |
|---|---|---|
| **A1** | `docker compose up`, connect the `sandbox` ad platform, see daily spend and results per campaign, month totals, cost per result and the books strip | module, migration, adapter interface, sandbox, screens. Protected paths: the migration, the manifest, the job queue list, `rls-matrix` rows; independent security review |
| **A2** | Connect a real Meta ad account and see real numbers | Meta adapter, OAuth connect through the channel layer, 13-month backfill, hourly and daily sync, errors and limits, recorded-answer tests, an `ads-live-check` runbook like [social-live-check.md](../runbooks/social-live-check.md) (the live run is the PO's with the owner) |
| **A3** | A stale or expired token pauses the account and says so; the owner is alerted; reconnecting resumes | refresh sweep integration, notifications, `delete_history`, the deletion callback |
| **B** | Google Ads, self-host bring-your-own project | adapter, the Cloud-project and consent-screen runbook ([ads-google-live-check.md](../runbooks/ads-google-live-check.md)), access-level notes |
| **C** | TikTok Ads | Built (#7924): `tiktok_ads` read-only adapter (`business-api.tiktok.com`, Marketing API v1.3, 30-day chunked reporting, `Decimal` spend) and Connect UI; live check awaits `CHANNEL_TIKTOK_ADS_APP_ID` and `CHANNEL_TIKTOK_ADS_APP_SECRET` |
| **D** | Which month has no invoice or receipt; platform charges beside card lines | `ad_invoice`, Google `ListInvoices` (needs monthly invoicing on the account) [C]; Meta has no invoice edge [C], so Meta documents come through normal intake |
| **E** | Zalo Ads by CSV or manual entry | **dropped by the owner (Q6, 2026-11-01)**; not built |

**Exit criteria for v1 (A1 to A3):**
1. On a fresh laptop with `docker compose up`: connect the sandbox ad platform, see spend and cost per result, and the books strip with its difference; Playwright covers it.
2. A restated day is updated in place, and a settled day is not read again.
3. A rate-limited or expired account pauses and recovers with no lost day (the cursor moves only with the rows).
4. Cross-org and cross-entity RLS tests cover every new table; tokens never appear in logs, audit rows, events or API output.
5. The adapter source calls no write endpoint (test), and `ads.sync` declares its hosts (job egress invariant).
6. With `CROVE_MODULES` excluding `ads`, the kernel, Finance and Social run unchanged.

## 12. Questions for JOY

**All six questions were answered by the owner on 2026-11-01 (comments on [#2214](https://github.com/DOS/Ludy/issues/2214)); the answer sits under each question, and the build issues are #2217 (A1), #2218 (A2), #2219 (A3) and #2220 (B).** Each question below keeps what was decided, why it matters, the options, the recommendation and what would have happened without an answer, as it was put to the owner.

**Q1. What is the first slice?** (Who acts: JOY.) It decides which platform's review and setup you do first and what the first build issues are.
- **A. Meta ad account, read only, next to the books (recommended).** Works on your own account without any review, covers Facebook and Instagram ads, readable docs.
- B. Google Ads first. Needs a Google Cloud project, production consent screen and brand verification before a real number shows (a restricted scope), and each self-hoster brings their own project.
- C. Meta and Google together. Doubles the setup before anything is seen.
- D. Spend only, no results or cost per result. Smaller, but the "what did I get" question stays open.

Without an answer: no build issue is opened (acceptance of #2214).

**Answer (JOY, 2026-11-01): "Meta cùng Google", option C.** Meta and Google together in the first slice, read only, next to the books: slices A1 to A3 (Meta, through the sandbox first) and B (Google, bring your own project).

**Q2. Start Meta Business Verification and App Review for Ludy Cloud now?** (Who acts: JOY, an `owner-action`.) It decides when other businesses can connect on Ludy Cloud rather than only you and self-hosters.
- **A. Not yet: do it after slice A2 works on your own account (recommended).** The review is easier with a working screen and a screencast, and Meta's rules may change before then.
- B. Start now. Reviews are slow and can be rejected; nothing to show yet.

Without an answer: Cloud customers cannot connect Meta ads; self-hosters and you can.

**Answer (JOY, 2026-11-01): "Tao có sẵn ứng dụng và business cơ mà?"** An existing Meta app and a Meta business portfolio already exist, so Business Verification may already be done (the owner checks the portfolio in Meta's Security Centre). App Review of Advanced Access to `ads_read` for other businesses still needs a working screen and a screencast, so it is requested once slice A2 runs on the owner's own ad account.

**Finding from the owner's screenshot of that app (2026-11-01):** it is a classic app (App type: None, products rather than use cases) on the business portfolio, with Facebook Login, Webhooks, Marketing API, Instagram Graph API and Messenger already added, and its Marketing API access tier is **Limited** ("App unapproved for Marketing API Access Tier"). So, for this app: the statement in section 3 that Standard access is automatic for Business-type apps does not apply; slice A2 must work on the Limited tier (the owner's own ad accounts, low rate limits, section 5.3) and checks what that tier allows [U] and how the app moves up a tier; and a classic app can hold Facebook Login, the Marketing API, Instagram and Messenger together, so for this app the separate ads app of section 4 and #2212 may not be needed (the use-case restriction applies to apps made with the new flow).

**Q3. Google Ads on Ludy Cloud: bring-your-own or DOS-held?** (Who acts: JOY.) It decides how heavy Google is.
- **A. Self-host bring-your-own project only in v1 (recommended).** Matches Google's policy for open-source tools; no CASA assessment for DOS.
- B. A DOS-held Cloud project for all Cloud customers. Needs CASA, Standard access and Required Minimum Functionality, and Google's policy says each advertiser needs their own project, so it is the riskier model.

Without an answer: slice B is built bring-your-own only.

**Answer (JOY, 2026-11-01): "Khách tự mang".** Each customer brings their own Google Cloud project and OAuth client; DOS holds no shared project in v1.

**Q4. How much history, and what happens to it on disconnect?** (Who acts: JOY.) It decides storage, privacy wording and what Meta's rules allow.
- **A. 13 months of history, kept after disconnect with a clear "delete" choice (recommended).** The numbers are the org's own accounting record; the owner can erase them.
- B. 13 months, deleted on disconnect. Safest for platform terms, but the books comparison loses its past.
- C. 3 months only. Smaller, but a month-end comparison for last quarter is missing.

Without an answer: A, and a legal read of Meta's terms before Ludy Cloud launches.

**Answer (JOY, 2026-11-01): "Đồng ý" (option A).** Daily figures are kept 13 months and kept after a disconnect, with an explicit "delete history" action (slice A3). A reading of Meta's terms on retention is still due before Ludy Cloud runs it (a lawyer or the owner).

**Q5. Tax (VAT and foreign contractor tax) on ad invoices: when?** (Who acts: the accountant, #61, through JOY.) It decides whether Ludy ever shows tax hints on ad spend.
- **A. v1 shows none; the accountant confirms the rules first (recommended).** 2025 and 2026 changes are confirmed only by secondary sources, and the platforms differ.
- B. Show hints from the findings in section 6. Risk of a wrong tax hint in front of an owner.

Without an answer: A.

**Answer (JOY, 2026-11-01): "Đồng ý" (option A).** v1 shows no VAT or foreign contractor tax figure; the pilot partner's accountant (#61) confirms the rules first.

**Q6. Zalo Ads: ask Adtima whether a reporting API exists?** (Who acts: JOY.) It decides whether Zalo Ads is an adapter or a CSV import.
- **A. Ask Adtima through its support contact on its website (recommended).** One message settles it.
- B. Plan CSV import now, without asking.

Without an answer: slice E waits; Zalo Ads is not covered.

**Answer (JOY, 2026-11-01): "Bỏ qua Zalo ads".** Zalo Ads is not supported: slice E is dropped and nobody contacts Adtima.

## 13. Plan Amendment: Meta Click-to-Message Attribution (Owner decision 2026-12-06, #6825)

Approved by the owner on 2026-12-06 (Engage PO popup) as part of epic #3857 (ADR-0051):

- **Inbound only, Meta only:** when a Messenger or Instagram DM webhook carries a Click-to-Message `referral.ad_id` (`item.referral` or `item.message.referral`), intake validates it as an opaque ASCII id (`^[A-Za-z0-9_-]{1,64}$`) and stores first-touch `referral_ad_id` on `ludy_kernel.conversation` (never overwriting an existing value). Zero conversion events, pixel calls, or customer data are sent back to Meta.
- **Org-scoped attribution report:** `ads.attribution.report` (human-readable, works with AI off for owners and admins) and `ads.mcp.attribution` (`ludy_ads_attribution`, company MCP grant of owner/admin only) join org Meta campaign spend and `ad_object` mappings with attributed conversations and CRM won deals (read through `crm.signals.won_deals`, never cross-module SQL) under RLS.
- **Money and AI coworker role:** `spend`, `wonAmount`, `costPerConversation`, and `costPerWonDeal` are computed in `decimal.js` as decimal strings (`null` when the count is zero); external names are scrubbed and marked `tainted: true`. Uy reads the report and proposes pausing or lowering budgets through the existing ads proposal tools, which a person approves.

