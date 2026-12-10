# Record of processing: what personal data Crove holds, where, and for how long

**Status: DRAFT, not reviewed by a lawyer (#1012, #62).** This is the fact base for the PDPL package. It describes what the code does on `main` today, each statement with the file that shows it. The Vietnamese documents ([impact-assessment.vi.md](impact-assessment.vi.md), [transfer-assessment.vi.md](transfer-assessment.vi.md), [dpa.vi.md](dpa.vi.md), [sub-processors.vi.md](sub-processors.vi.md)) take their facts from here. When the code changes, this file changes in the same PR.

Paths are relative to the repository root. Migrations are in `supabase/migrations/`.

## 1. Roles

- **The org** (an accounting firm, or a company using Crove for itself) is the controller of the personal data in its documents and books.
- **The operator** of the Crove instance processes that data on the org's instructions.
- For the account data of its users, the operator is the controller.

The terms and privacy drafts use the same split (`docs/legal/README.md`, "Roles").

## 2. Categories of personal data

### 2.1 In an org's books (the org is the controller)

The personal-data registry `PERSONAL_DATA_COLUMNS` (`packages/kernel/src/personal-data.ts`) lists every column of the tenant schemas that holds data about a person, with what an erasure does to it. An invariant test (`apps/kernel/test/invariant/personal-data.db.test.ts`) fails CI when a new column whose name looks like personal data is not classified. In short:

| Data | Where | On erasure |
|---|---|---|
| Name, tax code, email, phone, address, job title and website of parties (suppliers, customers, people) | `crove_kernel.party` | contact fields (email, phone, address, job title, website) erased; name and tax code kept while a recorded document names the party (Accounting Law 88/2015, Art. 41) |
| Payer or payee named on a cash voucher | `crove_finance.cash_voucher.person_name` | kept (accounting voucher) |
| The tax portal's invoice lists | `crove_finance.portal_invoice_list`, `portal_invoice_row` | kept, like the books |
| Invoice files, PDFs, photos and their extracted fields | object storage `org/<org_id>/<sha256>`, `crove_kernel.file`, `extraction.result` | kept with the books; see section 5 of the runbook below |
| Sender of a forwarded mail | `crove_kernel.inbound_message.from_address` | erased |
| Recipient of a mail Crove sent | `crove_kernel.mail_message.to_address` (a keyed hash stays) | erased |
| The org's contact email | `crove_kernel.tenant.contact_email` | erased |
| Social report recipients, a client reviewer's name, a connected social account's name | `crove_social.report_schedule`, `review_feedback`, `crove_kernel.channel_connection` | erased, or kept as an append-only record |

Free text (journal descriptions, comments, posts) and stored files are not searched by the tools yet (`docs/runbooks/personal-data-requests.md` §5).

### 2.2 About the users of the org (the operator is the controller)

| Data | Where | Kind of table |
|---|---|---|
| Email and display name | `crove_kernel.user_account` (`20261013120000_crove_kernel_bootstrap.sql`) | control plane: tenant code never reads it (`control-plane-reads.test.ts`) |
| Password hash, MFA factors, Supabase sessions | Supabase Auth's `auth` schema (not defined in this repository) | identity provider |
| Sessions | `auth_session` and `auth_session_org` (`20261015090000_crove_kernel_auth_sessions.sql`) | control plane, the revocation list |
| Membership and role | `crove_kernel.tenant_member` | tenant |
| Invited email | `crove_kernel.member_invite` | tenant |
| Who did what, when | `crove_kernel.audit_event.actor_id` (append-only, bootstrap migration) | tenant |
| Refused requests, counted per caller | `crove_kernel.refusal_tally` (`actor_key = user:<id>`, `20261017040000_crove_kernel_refusal_tally.sql`) | per-org machinery, no tenant grant |
| Security events, counted per caller | `crove_kernel.security_event` (`caller = user:<id>`, `20261027140000_crove_kernel_security_event.sql`) | machinery, no tenant grant |
| Sign-in email budget | `crove_kernel.auth_email_send`: SHA-256 of the client address and of the recipient, never the raw values (`20261017030000_crove_kernel_auth_email_limit.sql`) | machinery |
| Notifications | `notification.user_id` (`packages/kernel/src/notifications.ts`) | tenant |

No Crove table stores an IP address or a user agent. The user agent is read only to decide whether a short-link click is counted (`apps/kernel/src/short-link.ts`).

`refusal_tally` and `security_event` hold a user id and codes, never an email or a name. The personal-data erase does not clear them, because it identifies a person by email, phone or tax code, and tenant code may not map those to a user id. They are a kept security log, removed by the retention below (7 and 30 days). This settles #1008.

### 2.3 Ads (the org is the controller; #3472)

Ads (`modules/ads`, plan `docs/plan/ads.md`, `docs/plan/ads-write.md`) reads an org's ad accounts at Meta and Google and, when the org turns writing on, creates paused campaigns at Meta that a person approved. The module stores no identifier of a person from an ad platform, no ad audience, lead form, pixel or conversion event and no breakdown by age, gender or region (plan section 9; `modules/ads/src/manifest.ts`). What it does store, from the code on `main`:

| Data | Where | Class and retention |
|---|---|---|
| A keyed hash of the platform user who granted a connection (never the platform's id of the person), used to find the accounts a Meta deletion request names and to cut a grant another live connection of the same person needs | `ludy_ads.ad_account.granted_by_hash`, `write_granted_by_hash`; `ad_token_revoke.grantor_hash`; `deletion_request.user_hash`, `request_hash`, `deletion_request_hash` | sensitive or pii in the manifest; the hashes go with the account (`ads.account.erase`) or the org purge; a Meta deletion request row 90 days after it completes (`20261116120000_crove_ads_a3.sql`) |
| The ad account: platform id, name, currency, time zone | `ludy_ads.ad_account` | internal; kept after a disconnect until the owner or an admin deletes the history of a closed account (`ads.account.delete_history`, owner answer Q4 of #2214) or the org is purged |
| Daily figures per account and campaign (spend, impressions, clicks, reach, results) and the campaign's name and id | `ludy_ads.ad_spend_day`, `ad_sync_run` | internal aggregates. A connected account keeps 13 months, older days are dropped by the sync (`modules/ads/src/sync.ts`); after a disconnect the figures stay as the org's own accounting record until the history is deleted or the org is purged. A campaign name is text the owner typed on the platform and may in rare cases name a person; the normal erasure path then applies |
| What the AI coworker or a member wrote for a campaign: the member's brief (at most 1,000 characters, their own words, which may include text pasted from a post), a name, the texts of one to three variants, a link and the targeting (countries, regions, an age range, a gender choice, interests) | `ludy_ads.ad_campaign_request`, `ad_campaign_draft` | internal business text, never a customer's by design; no automatic deletion found, removed by the org purge (`20261121120000_crove_ads_campaign_draft.sql` and the purge migrations after it) |
| What a launch created at the platform: the platform's ids and the names sent (business text carrying the launch's tag), the ledger of the launch and of the changes to a running ad (a pause, a budget change), each with ids, amounts, dates and codes only | `ludy_ads.ad_launch`, `ad_object`, `ad_manage_change` | internal; no scheduled deletion; they go with the ad account's row (their foreign keys cascade), which is deleted when the history of a closed account is deleted or the org is purged. The platform's last answers about an object (`ads.state:*` rows of `ludy_kernel.external_call`) are pruned after 30 days (`ADS_STATE_READ_RETENTION_DAYS`, `modules/ads/src/state-read-prune.ts`) |
| The automatic Boost rule of an ad account (#6511, slice 1) and the posts it dealt with: the values an approval froze (cap, budget, days, goal, audience preset, Page, threshold, window), the hash and the approval, and for each post its id, the outcome and where it went. A post's words and link reach the rule in the command's input and only the post's id is kept | `ludy_ads.ad_autoboost_rule`, `ad_autoboost_post` | internal; the rule lapses 90 days after its approval and launches nothing until it is approved again; the rows go with the ad account's row (cascade), as the launch ledger does |
| The connection's token, sealed apart for a read and for a write connection (ADR-0025, opened by the worker alone); a second sealed copy for the revoke at the platform | channel layer tables, `ludy_ads.ad_token_seal` | sensitive. The revoke copy is kept at most 7 days or 10 tries and is never kept for ever (`modules/ads/src/token-revoke.ts`) |

The automated Boost is a rule, not a decision about a person: it works on a post's engagement against a threshold, inside a spend cap that an owner or an admin approved with a fresh second factor, with AI off. A model, when it is added to the run (slice 2, #6539), only ranks and words posts through the AI budget meter, and a run whose words the model changed is never launched by the rule: a person approves that draft. The Ads tables are not in the personal-data registry because no column of them holds data about a person by design; a person's name found in a campaign name is cleared by editing it.

## 3. Retention

### 3.1 Automatic

Daily job `kernel-retention-purge`, 02:30 Asia/Ho_Chi_Minh (`apps/kernel/src/retention.ts`, `apps/kernel/src/worker.ts`):

| What | Kept for | Source |
|---|---|---|
| Idempotency keys | 7 days | `crove_kernel.retention_purge()`, `20261018060000_crove_kernel_file_upload_retention.sql` |
| Dropped inbound mail records | 30 days after the last drop | same |
| Member invites (the invited email) | 90 days after accepted, revoked or expired; pending ones until they expire | same |
| Browser upload grants | 7 days after creation, once used or expired | same |
| Tax-code lookup cache (`ludy_kernel.tax_lookup_cache`) | 24 hours (found) or 1 hour (not found); household results never cached | `ludy_kernel.retention_purge()`, `20270402200000_ludy_kernel_tax_lookup_cache.sql` |
| Address and subject of sent mail | 13 months; a keyed hash of the address stays | `mail_retention_purge()`, `20261022050000_crove_kernel_mail_queue.sql` |
| Merge data of sent mail | 30 days after its final status | same |
| Refusal tallies | 7 days (`REFUSAL_TALLY_RETENTION_DAYS`) | `apps/kernel/src/worker.ts` |
| Security events | 30 days | `apps/kernel/src/worker.ts` |
| Upload staging objects | 1 hour | `apps/kernel/src/retention.ts` |
| Raw inbound messages | deleted once filed or dropped; after the last failed attempt, 30 days | `apps/kernel/src/worker.ts`, `retention.ts` |
| Org export files | 1 day after the export expires (35 to 90 days, `EXPORT_RETENTION_DAYS`) | `docs/runbooks/org-offboarding.md` |
| Sign-in email budget rows | 1 hour | `20261017030000_crove_kernel_auth_email_limit.sql` |
| Notifications | read ones 30 days, all at most 90 days | `packages/kernel/src/notifications.ts` |
| Background job rows | 7 days after completion | `20261019034500_crove_jobs_pgboss_v46.sql` |
| Outbox events (business facts: ids and codes) | 30 days in the database, then 13 months in the WORM archive store | `20261028100000_crove_kernel_outbox_retention.sql`, `apps/kernel/src/outbox-retention.ts` |
| Ads: the platform's last answers about an ad object | 30 days, the newest of each launch kept | `modules/ads/src/state-read-prune.ts` (`ADS_STATE_READ_RETENTION_DAYS`) |
| Ads: the sealed copy of a token for its revoke at the platform | at most 7 days or 10 tries | `modules/ads/src/token-revoke.ts` |
| Ads: a Meta data deletion request | 90 days after it completes | `20261116120000_crove_ads_a3.sql` |
| Ads: daily figures of a connected account | 13 months (older days dropped by the sync); kept after a disconnect until the history is deleted, see section 3.2 | `modules/ads/src/sync.ts` |

### 3.2 Kept on purpose, with no automatic deletion

- The books (every `crove_finance` table), the files behind recorded entries, and `audit_event`: at least 10 years after the org leaves (`docs/runbooks/org-offboarding.md`, Accounting Law 88/2015 Art. 41). On S3 with Object Lock, the original file of every posted invoice is also held in the bucket for `EVIDENCE_LOCK_DAYS` (default 10 years) from its posting, in GOVERNANCE mode; erasure and offboarding leave held files in place and say so (#1009, `docs/runbooks/evidence-holds.md`).
- The WORM archive of the books and the audit log: `ARCHIVE_RETENTION_DAYS`, default 3650 days, under S3 Object Lock (`docs/runbooks/worm-archive.md`).
- Sessions (`auth_session`), inbound addresses and context keys.
- Ads figures after a disconnect: kept as the org's own accounting record until an owner or an admin deletes the history (`ads.account.delete_history`) or the org is purged (owner answer Q4 of #2214). Whether keeping aggregates after a disconnect fits Meta's rule for platform data is a legal read before a hosted launch (`docs/plan/ads.md` section 9).

### 3.3 Backups

- **Schedule and scope:** nightly. Each run copies the whole database (the Supabase `auth` schema included) and every file (`docs/runbooks/backup-and-restore.md`).
- **Where:** a bucket in another place than the server and the files bucket.
- **Retention:** 30 days (`BACKUP_KEEP_DAYS`).
- **Encryption:** AES-256-GCM when `BACKUP_ENCRYPTION_KEY` is set.
- **Recovery:** no point-in-time recovery in the pilot setup.

A restore brings erased data back. The runbook says to run the recorded erasures again after one (`docs/runbooks/personal-data-requests.md` §5).

### 3.4 When an org leaves

The owner runs `org.offboard` (R3) and gets a sealed export (`crove.org-export.v2`). Final deletion is run by staff after the export and any notice period. It is not automated.

| Kept | Deleted or anonymized |
|---|---|
| The books for at least 10 years | other files |
| | parties, mail and inbound records |
| | members and invites |
| | AI run records |

The tenant row stays, marked `closed` (`docs/runbooks/org-offboarding.md`).

## 4. Processing by other services

| Service | What it receives | Source |
|---|---|---|
| AI endpoint (`AI_BASE_URL`; D9: the DOS.AI gateway) | Finance: the text of PDFs (at most 60,000 characters) and the bytes of photos. Social: post briefs, drafts and images for alt text. Ads: a member's campaign brief (at most 1,000 characters, which may include text pasted from a post) and the org's name, to draft a campaign (#2295; the draft is stored, a person approves it; `packages/agent/src/ads-campaign.ts`). CRM: a client's message a member pastes for booking suggestions (at most 4,000 characters, #1440), which may name the client. XML e-invoices never go to it. No redaction before sending. Prompts and raw answers are not stored: `ai_run` keeps status, cost and taint only. | `modules/finance/src/extract.ts`, `packages/agent/src/index.ts`, `packages/agent/src/social.ts`, `packages/agent/src/scheduling.ts`, `packages/agent/src/ads-campaign.ts`, `20261018050000_crove_kernel_agents_org_chart.sql` |
| SMTP or Resend | recipient address and content of sign-in mails, invites and reports | `.env.example` (`SMTP_*`) |
| S3-compatible storage | every file, export, archive and backup | `.env.example` (`S3_*`), `docs/runbooks/provision-pilot.md` |
| Cloudflare Email Routing and a mail worker | the raw message of every mail sent to an org's inbound address, attachments included, relayed to Crove | `tools/inbound-mail/worker.js`, `docs/runbooks/provision-pilot.md` |
| Alert webhook (Telegram, Slack or Discord) | operations alerts carry check names and counts. Security alerts carry ids and counts, with user and org ids but no email, name or token. A Social team-chat alert, set up per org, carries up to 400 characters of a post. | `apps/kernel/src/security-signals.ts`, `modules/social/src/chat-alerts.ts` |
| Uptime check and heartbeat monitor | a request to `/healthz`, or a ping; no data | `docs/runbooks/alerts.md` |
| Tax code lookup (`TAX_CODE_LOOKUP_URL`, opt-in `TAX_LOOKUP_PROVIDER=casso`) | enterprise tax codes users type (`casso` is `off` by default; 12-digit citizen IDs refused and never sent) | `.env.example` |
| Tax portal hoadondientu.gdt.gov.vn (`TAX_PORTAL_SYNC`, #325), when an accountant runs the assisted sync | the client's tax code, the portal password and CAPTCHA answer the accountant types (used for that one login, never stored); the client's purchase invoices come back, which may name individual sellers. The portal's answer is stored as the list's evidence file | `apps/kernel/src/portal-sync.ts`, `docs/integrations/tax-portal-sync.md` |
| The browsers' push services (Google, Mozilla, Apple, Microsoft), when the deployment sets the VAPID keys and a member turns push on for a device (#1238) | an encrypted message (RFC 8291) with the product name, a short line naming the kind of notice and the app path it opens, never the text of what it is about (Social's notices, #1238, and the kernel's, #3736); the push service sees the endpoint it issued, the time and the size | `apps/kernel/src/web-push.ts` |
| Pexels (`MEDIA_PEXELS_API_KEY`), when the deployment turns stock photos on | the search terms members type and the ids of the photos they save, sent by the API only (never from a browser); the photos and their credits come back | `apps/kernel/src/stock-photos.ts` |
| Google (Calendar API and OAuth, when a member connects their own calendar, #2123/#2144) | out: the OAuth code exchange, token renewals, a free/busy request for a time range (no personal data about others) and, on disconnect, a revoke of the grant; in: the account's verified email and busy ranges (start and end only, never titles or attendees); and, only when the member turns on write-back (#2124), out: one event per confirmed booking in the member's own calendar (insert, change, delete), titled with the event type and the visitor's name, with the booking's start and end and no email, phone or attendee, kept in the calendar after a disconnect. The member's own grant, with a consent screen naming the free/busy scope; the sealed token is opened only by the worker; on disconnect the busy ranges go at once and, within about 15 minutes, the worker revokes the grant at Google and deletes the address and the sealed token; no revoke is made when Google refuses for 3 days, when the token can no longer be opened, when the connection had already expired (its token is gone) or when the org is closed by the purge (an org being offboarded is not swept at all: its sealed tokens and addresses stay until the purge or a reopening, #2148), and the audit row of a finished disconnect says `revoked: false` with the reason. An erasure renames the booking's event in Ludy to the event type alone (#6556); a copy already written to the member's calendar before a disconnect is not renamed there, and the member removes it | `packages/channel/src/calendar-google.ts`, `apps/kernel/src/calendar-sync.ts`, `20261109090000_crove_kernel_calendar_connection.sql`, `20261110090000_crove_kernel_calendar_disconnecting.sql` |
| Microsoft (identity platform and Graph, when a member connects their own Outlook or Microsoft 365 calendar, #3167/#2125) | out: the OAuth code exchange, token renewals, a read of the member's calendar view (start, end and availability only unless the member turns on the meetings read, #3167) and, only when the member turns on write-back (#2125), one event per confirmed booking in the member's own primary calendar (create, change, delete), private and shown as busy, titled with the event type and the visitor's name, with the booking's start and end and no email, phone, attendee or online meeting, kept in the calendar after a disconnect; in: the account's sign-in name and the busy ranges. The member's own delegated grant (`Calendars.ReadBasic`, or `Calendars.ReadWrite` after the member opts in to write-back, on a Microsoft consent screen; a Microsoft 365 tenant may ask its administrator to allow the app); the sealed token is opened only by the worker; Microsoft has no revoke endpoint for one app's grant, so on disconnect the busy ranges go at once, the worker deletes the address and the sealed token, the audit row says `revoked: false` with the reason `no_provider_revoke`, and the member removes the app's access in their Microsoft account | `packages/channel/src/calendar-microsoft.ts`, `apps/kernel/src/calendar-sync.ts` |
| A CalDAV service the member names (Nextcloud, Fastmail, Baikal and others), when a member connects their own CalDAV calendar, #2126 | out: the member's user name and app password in a Basic authorization header on every request (the address is typed by the member, reached only through the egress guard: https, public addresses, the default port, no redirect followed), a free-busy-query REPORT for a time range (the answer is a free and busy list: no title, attendee or location, and the request names no event property) and, only when the member turns on write-back, one event per confirmed booking (PUT, DELETE) in the member's own calendar, private and shown as busy, titled with the event type and the visitor's name, with the booking's start and end and no email, phone, attendee or alarm, kept in the calendar after a disconnect; in: the busy ranges. The member's own app password, sealed under the tenant's key (the API seals it on connect and never reads it back; only the worker opens it); there is no grant to revoke, so on disconnect the busy ranges go at once, the worker deletes the address, user name and sealed password, the audit row says `revoked: false` with the reason `no_provider_revoke`, and the member deletes the app password at their calendar provider | `packages/channel/src/calendar-caldav.ts`, `packages/kernel-runtime/src/egress.ts`, `apps/kernel/src/calendar-sync.ts` |
| The calendar app a member subscribes with (Google Calendar, Outlook, Apple Calendar and others), when the member makes a booking feed address (#1382) | the member's confirmed bookings from 30 days back to 90 ahead, fetched by that provider from `/cal/<token>.ics`: times, the event type and its location, and each visitor's name; never the visitor's email, phone or note. The member's own subscription; the address stops when it is revoked or replaced, the member leaves the org or becomes a viewer, or the account is disabled | `apps/kernel/src/booking-feed.ts`, `20261102040000_crove_crm_booking_feed.sql` |
| Social networks (Meta, Zalo, Threads, LinkedIn, YouTube, TikTok, X, Pinterest and others), when an org connects one | the posts and media the org publishes; the account's identity comes back | `.env.example`, `packages/channel/src/` |
| Meta (Marketing and Graph API, when an org connects a Meta ad account; Facebook Login with `ads_read`, a separate sealed write connection when the org turns writing on, #2218, #2296) | out: the OAuth code exchange, the sealed token on every call with `appsecret_proof`, reads of the account list and the Insights edge (daily figures per account and campaign, no breakdowns), and, only for an org that turned writing on and a launch a person approved, one campaign, ad set, creative and ad created PAUSED (the campaign name with the launch's tag, the budget and dates, the targeting as countries, regions, an age range, a gender choice and interests, the texts, the link and the Page) and later pauses, resumes and budget or schedule changes of that launch; on disconnect a revoke of the person's grant for the app (`DELETE /me/permissions`, which removes it for that person in every org of the app); in: the account list, the figures and the status and review reason of each object. The platform's own account holders and audiences are not read. Meta's data deletion callback (`POST /api/ads/meta/data-deletion`) checks Meta's signed request and erases the ad data of every account that user granted (a keyed hash is compared, never the id). The org's own Meta app and consent screen | `packages/ad-platform/src/meta.ts`, `packages/ad-platform/src/meta-write.ts`, `apps/kernel/src/ads-deletion.ts` (the callback), `modules/ads/src/token-revoke.ts` |
| Google Ads (Google Ads API and OAuth, when an org connects a Google Ads account; each deployment brings its own Google Cloud project, #2220) | out: the OAuth code exchange and token renewals with the restricted `adwords` scope (offline access), the account list and fixed read queries of daily figures per account and campaign. No write call exists: a test pins that no query changes anything; in: the account's id, name, currency, time zone and the figures. Google's rule that a client's account data is not transferred without consent and a client is disassociated within 3 business days of notice is the org's to meet; no Google deletion callback is built | `packages/ad-platform/src/google.ts`, `docs/plan/ads.md` sections 5 and 9 |
| TikTok Ads (Marketing API v1.3 and OAuth, when an org connects a TikTok Ads account; enabled only when `CHANNEL_TIKTOK_ADS_APP_ID` and `CHANNEL_TIKTOK_ADS_APP_SECRET` are set, #7924) | out: the OAuth `auth_code` exchange (`oauth2/access_token/`), and read-only GETs of advertiser info (`advertiser/info/`), daily aggregate reports (`report/integrated/get/`, no audience or demographic breakdowns), and campaign names (`campaign/get/`) to `business-api.tiktok.com` only; in: the advertiser's id, name, currency, time zone, campaign names, and daily aggregate spend and result figures. A TikTok account for Social is the Social networks row above, which is a different connection | `packages/ad-platform/src/tiktok.ts`, `docs/plan/ads.md` sections 5 and 9 |

## 5. Rights of the people concerned

| Right | How it is served |
|---|---|
| See, and get a copy | an owner or admin finds a person's data by email, phone or tax code and downloads it as JSON (`kernel.personal_data.find`, #975) |
| Erasure | an owner erases it, R3 with a fresh second factor; what the law keeps is kept and listed with its reason (`kernel.personal_data.erase`, #995) |
| Correction | ordinary edits; a wrong invoice is corrected by its issuer |

The procedure is `docs/runbooks/personal-data-requests.md`.

## 6. Security measures in code

| Measure | Source |
|---|---|
| Org isolation in the database (row-level security), with a generated cross-org test for every tenant table | `crove_kernel.apply_tenant_rls`; `apps/kernel/test/invariant/` (gate T8) |
| A second factor within 5 minutes for every R3 action (posting, erasure, role changes); refused on a public URL when switched off | `packages/kernel-runtime/src/runtime.ts`, `apps/kernel/src/config.ts` |
| A sealed request context that SQL cannot forge | `20261015170000_crove_kernel_sealed_context.sql` (gate T11) |
| Social channel tokens sealed with AES-256-GCM, under a key kept outside the database | `packages/kernel-runtime/src/vault.ts` |
| Sealed exports and backups (AES-256-GCM) | `apps/kernel/src/export-seal.ts`, `docs/runbooks/backup-and-restore.md` |
| TLS on a public URL; the API bound to loopback behind the TLS proxy | `apps/kernel/src/config.ts`, `docker-compose.yml` |
| Files parsed in a sandbox with no network route and no secrets | `docker-compose.yml`, `apps/extract/src/sandbox.ts` (gate T12) |
| Append-only audit log, chained into a WORM archive and verified nightly | bootstrap migration, `docs/runbooks/worm-archive.md` |
| Rate limits on the API, on sign-in mail and on org creation | `apps/kernel/src/config.ts`, `20261017030000_crove_kernel_auth_email_limit.sql` |
| Alerts on refusal spikes, one user in many orgs, and new owners or admins | `apps/kernel/src/security-signals.ts` (#996) |
| AI output never posts by itself: deterministic checks, then a person approves | `AGENTS.md` ("AI"), the proposal flow |

## 7. Known gaps

These are stated here and in the questions for the lawyer ([README.md](README.md)) rather than hidden:

- Free text and stored files are not covered by the find and erase tools.
- Final deletion after offboarding is run by hand.
- No crypto-shredding yet: data inside append-only records stays as long as the records do (ADR-0017).
- Document content goes to the AI endpoint without redaction.
- Retention holds on evidence files need an S3 bucket with Object Lock; on local disk, or a bucket without it, posted files are not held (#1009). Which files and from when awaits the accountant's confirmation; today the default is 10 years from the posting.
