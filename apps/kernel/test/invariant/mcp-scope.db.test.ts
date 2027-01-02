// SPDX-License-Identifier: AGPL-3.0-only
// What an MCP grant can reach once it is past the HTTP edge (ADR-0051 decision 2, ADR-0032, issue #2975), through the runtime every command and query runs on:
// - exactly the commands WRITES and ENGAGE_WRITES run for a grant (the two Social draft commands of #3227 and #6510, owner decisions 2026-11-14 and 2026-12-04, and the eighteen Engage R1 twins of #3861, #6441, #6626, #6590 and #6624), each pinned to its scope and to the narrow shape
//   the sealed write context runs (R1, internal, owners and admins, no permission, extension, agent or member-mode declaration), and a grant runs no other command, whatever the command declares; the only other
//   commands that carry `mcp` are the proposal-only Engage twins of E4 (#3863, #4181, #4148), each declared `{ scope, mode: 'proposal' }`: a call to one never runs it, it leaves a pending proposal a person approves
//   (pinned below, and in mcp-proposals.db.test.ts);
// - a grant reaches a query only if that query declares the scope (`mcp`), the set of queries that do is pinned here (a new one is a change to this protected
//   file), and none of them is sensitive or open to member mode or an extension token (member-private queries under `ludy.member.read` are strictly limited to the three pinned reads of #7647);
// - the grant's standing is read in the transaction of every call, with no session check configured: a revoked or expired grant, a consenting user who is no
//   longer an owner or admin, who was removed or disabled, an org that is stopped (its "Dung AI") or the deployment's AI switch refuses the very next call, 401;
// - the grant tables and the authorization server's storage are reachable by no login role except through the API's definers, and the worker reaches none.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { adsCommands, adsQueries } from '@ludy/mod-ads';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Every query an MCP grant may run, with its scope. Adding one is a security change: read what it returns first, and keep member-private data out.
const REACHABLE = [
  'kernel.mcp.about:ludy.read',
  'kernel.mcp.parties:ludy.read',
  'finance.mcp.invoices:ludy.read',
  // Tool 1 of #3849 (`ludy_finance_overview`): four money figures of a period; pinned in test/invariant/mcp-overview-projection.db.test.ts.
  'finance.mcp.overview:ludy.read',
  // Tool 2 of #3849 (`ludy_finance_open_balances`): per party the open amount and its age buckets; pinned in test/invariant/mcp-open-balances-projection.db.test.ts.
  'finance.mcp.open_balances:ludy.read',
  // Tool 3 of #3849 (`ludy_payment_reminder_draft`): one overdue customer's reminder draft with the fixed template words; pinned in test/invariant/mcp-payment-reminder-projection.db.test.ts.
  'finance.mcp.payment_reminder:ludy.read',
  // The two finance reads of #5346 (`ludy_finance_cash_forecast`: the whole-org 90-day forecast figures and only a COUNT of the items the owner entered, never their label or category, and no `notIncluded`;
  // `ludy_finance_month_close`: the month-close checklist of one month as counts). Step 2 of the two-step landing, now that their queries are registered (#5350): a company grant of an owner or admin only, refused a member-bound
  // grant and, with SIGNAL_PARTIAL_VIEW, a partial view or more than one legal entity. Pinned in test/invariant/mcp-cash-forecast-projection.db.test.ts and test/invariant/mcp-month-close-projection.db.test.ts.
  'finance.mcp.cash_forecast:ludy.read',
  'finance.mcp.month_close:ludy.read',
  // Linked marketplace order read for Dy (#8186, graduated from FINANCE_READS in Step 1): read-only status and item lines of one order from `ludy_finance.channel_order` / `channel_order_line` (decimal strings, `tainted: true`, zero buyer PII or internal columns), for a company grant of an owner or admin only. Pinned in test/invariant/mcp-marketplace-order.db.test.ts.
  'finance.mcp.marketplace_order:ludy.read',
  // Narrow Finance stock read port backing CRM `ludy_items_list` (#6821, graduated from FINANCE_READS in Step 1, step 0 was #11835): owner/admin company grants holding `ludy.engage.write` only; projects strictly `{ id, sku, name, unit, onHand, tainted: true }` with zero cost/margin/accounts. Pinned in test/invariant/mcp-crm-items.db.test.ts.
  'finance.mcp.stock_items:ludy.read',
  // The two Social reads (#3227, plan section 3.8: `ludy_social_posts_list` and `ludy_social_review_queue`). Their privacy review is the comment at the top of modules/social/src/mcp.ts; neither is
  // sensitive, and the checks below apply to them as to every query.
  'social.mcp.posts:ludy.read',
  'social.mcp.review_queue:ludy.read',
  // Media library metadata and brand context reads for Uy (#6819, owner decision 2026-12-06, epic #3857; graduated from SOCIAL_READS in step 1): company grants holding `ludy.social.draft` only
  // (refused to `ludy.read`-only and member-bound grants at both the query handler and the MCP endpoint). Pinned in test/invariant/mcp-social-media-brand.db.test.ts.
  'social.mcp.media_library:ludy.read',
  'social.mcp.brand_context:ludy.read',
  // The campaign pack's occasion read (#8177, graduated from SOCIAL_READS in step 1): the pack's occasions as an id, a day, days away and a label name from the date rules, for a company grant holding `ludy.social.draft`; no tenant row. Pinned in test/invariant/mcp-social-occasions.db.test.ts.
  'social.mcp.occasions:ludy.read',
  // The campaign pack's label and queue slot reads for Uy (#8177, graduated from SOCIAL_READS in step 1): the org's labels (id, plain-line name, colour, period, post count; the name marked tainted) and the open queue slots of one channel
  // the grant may use (at most 500 slots in 31 days), for a company grant holding `ludy.social.draft`; refused to `ludy.read`-only and member-bound grants. Pinned in test/invariant/mcp-social-pack-reads.db.test.ts.
  'social.mcp.labels:ludy.read',
  'social.mcp.queue_slots:ludy.read',
  // The two Meetings reads of a company grant (#3731, owner decision 2026-11-18, Meetings PO design review): the published results of meetings whose visibility is 'org', nothing else. Their privacy pins
  // are in test/invariant/mcp-meetings-company.db.test.ts and the projection test of the read.
  'meetings.mcp.list:ludy.read',
  'meetings.mcp.minutes:ludy.read',
  // The Meetings read of the open action items across those same meetings (#3804, step 3 of the two-step landing): published, unflagged items no task was made from, of org-visible meetings inside their
  // text period, for a company grant only. Its projection pins are in test/invariant/meetings-mcp-projection.db.test.ts.
  'meetings.mcp.open_actions:ludy.read',
  // The Meetings read of the open action items of one series of meetings (#3837, step 3 of the two-step landing): keyed on a meeting, never on a series id, over the same readable meetings as the two reads
  // above, for a company grant only. Its projection pins are in test/invariant/meetings-mcp-projection.db.test.ts.
  'meetings.mcp.series_open_items:ludy.read',
  // The Meetings read of the published decisions of the last 7, 14 or 30 days (#4016, step 3 of the three-step landing): the decisions of the same readable meetings as the reads above, started inside the
  // window, for a company grant only. Its projection pins are in test/invariant/meetings-mcp-projection.db.test.ts.
  'meetings.mcp.decisions:ludy.read',
  // The Meetings read that searches the published minutes (#4030, step 3 of the three-step landing): it matches only the views the minutes tool can return, of the same readable meetings as the reads above,
  // for a company grant only; the typed words never reach SQL. Its projection pins are in test/invariant/meetings-mcp-projection.db.test.ts.
  'meetings.mcp.search:ludy.read',
  // Internal company-grant batch visibility check called by projects.mcp.triage_summary via ctx.query (#4493, graduated from SIGNALS in PR #4497); returns only { visibleIds } for org-visible published meetings inside text retention, never exposed as a public MCP tool.
  'meetings.mcp.visible_ids:ludy.read',
  // The Engage reads of epic #3857, E1 (#3860, owner decision 2026-11-19: Dy and Uy work Engage through MCP; step 3 of the three-step landing, #4052 and #4068 before it). A missing name now fails.
  // Results of Social and Ads, for a company grant only (their privacy review is the comment at the top of each query's file; the output is pinned in the DB tests engage-mcp-results.db.test.ts):
  'social.mcp.metrics_summary:ludy.read',
  'social.mcp.metrics_totals:ludy.read',
  'ads.mcp.spend:ludy.read',
  'ads.mcp.today:ludy.read',
  'ads.mcp.flags:ludy.read',
  // The Ads read of the ad launches that have started (#4147, E4b of epic #3857; step 3 of the three-step landing, #4175 and #4176 before it): the ids the proposal tools that stop or reduce spend need, for a company
  // grant's owner or admin only. Its projection pins (ids, names, state, budgets as decimal strings, the end day; no proposal, plan hash, creator, platform id or token) are in engage-mcp-launches.db.test.ts. A missing name now fails.
  'ads.mcp.launches:ludy.read',
  // The Ads read of the org's active Facebook Pages (#4367, follow-up of #3864; step 3 of the three-step landing, #4384 and #4385 before it): the ids a campaign draft names as `pageConnectionId`, for a company
  // grant's owner or admin only. Its projection pins (an id and a plain-line name per Page; no connection, token, platform id, status or other provider's channel; another org's Pages never) are in the DB test
  // engage-mcp-results.db.test.ts.
  'ads.mcp.pages:ludy.read',
  // The Ads draft read for Uy (#6708, owner decision 2026-12-05; graduated from ADS_READS in step 1): for a company grant's owner or admin only, lists non-discarded campaign drafts (`draft`, `waiting`, `approved`)
  // with currency, decimal budgets, `hasProposal`, and `{ code, severity, field }` validation issues, `tainted: true`; omits `created_by`, `targeting`, `variants`, `link_url`, `media_file_id`, `proposal_id`,
  // `ad_campaign_request` prompts, credentials, platform account IDs, and discarded drafts. Pinned in test/invariant/mcp-ads-drafts.db.test.ts.
  'ads.mcp.drafts:ludy.read',
  // The Meta ad attribution read for Uy (#6825, owner decision 2026-12-06; graduated from ADS_READS in step 1): for a company grant's owner or admin only, joins org Meta ad spend/campaigns with inbound
  // Click-to-Message conversations (`referral_ad_id`) and won deals (`crm.signals.won_deals`) under RLS, returning decimal-string costs (`costPerConversation`, `costPerWonDeal`, null when zero), `tainted: true`;
  // inbound only (nothing sent to Meta), omits all customer PII, messages, deal titles, credentials, and platform account numbers. Pinned in test/invariant/mcp-ads-attribution.db.test.ts.
  'ads.mcp.attribution:ludy.read',
  // #13108 (Wave J1, graduated from Step 0 #13117): zero-PII outbound Ad Conversions API health, EMQ, and delivery status read for Uy (owner/admin company grants only). Pinned in test/invariant/ads-conversions.db.test.ts.
  'ads.mcp.conversions_health:ludy.read',
  // Actionable automated Boost refusal wake read for Uy (#8427, graduated from ADS_READS in Step 1, Step 0 was #8664): ids-only company-grant wake read for `ads.autoboost_refused`
  // (`ruleId`, `adAccountId`, `postId`, closed actionable refusal reason `link_needed` | `missing_field`, and `refusedAt` instant only; zero post text, links, account names, or PII),
  // owner/admin company grants alone. Pinned in test/invariant/mcp-wake-ads-autoboost-refused.db.test.ts.
  'ads.wake.autoboost_refusals:ludy.read',
  // #13209 (Wave K4, graduated from Step 0 #13223): ids-only company-grant wake read for applied Uy Autopilot stop-loss pauses and cap/fatigue escalations (policyId, adAccountId, actionId, closed reason/kind enum, timestamp only; zero campaign names, notes, or PII), owner/admin company grants alone.
  'ads.wake.autopilot:ludy.read',
  // The kernel read of the org chart's active seats (#4369, follow-up of #4148; step 3 of the three-step landing, #4412 and #4413 before it): the ids a proposed follow-up task names as `assigneePositionId`, for a
  // company grant's owner or admin only. Its projection pins (an id and a plain-line title per seat; no holder, role, module, job description or reporting line; paused and archived seats and other orgs' never) are
  // in the DB test engage-mcp-results.db.test.ts. Named `kernel.mcp.*` like the conversation reads, so the check below that keeps the screens' own `kernel.*` queries out of a grant's reach still holds.
  'kernel.mcp.seats:ludy.read',
  // The kernel read of the org's saved replies (#6609, epic #3857; step 2 of the two-step landing, step 0 was #6610): the business's own answers a coworker reuses when it proposes a reply, for a company grant's
  // owner or admin only. Its projection pins (an id, a plain-line title, the body, keywords and use count per reply, all tainted; no author, time, conversation or other org's reply) are in the DB test
  // engage-mcp-results.db.test.ts.
  'kernel.mcp.saved_replies:ludy.read',
  // What became of the proposals this very grant made (#6817, step 1 of the two-step landing, step 0 was #6848): the grant's own rows only, the person's note cut at 500 characters and marked tainted. Its own-grant isolation, projection and refusals are pinned in test/invariant/mcp-my-proposals.db.test.ts.
  'kernel.mcp.my_proposals:ludy.read',
  // The contact timeline read for Dy (#6625, epic #3857; step 1 of the two-step landing, step 0 was #6636): bounded allowlist of non-sensitive org activity rows on a party (id, at, kind, plainLine summary, actorType,
  // actorOrigin; all tainted) for a company grant's owner or admin holding `ludy.engage.write` only; never private notes, member names/emails, raw actor ids, unlisted kinds, or another org's records.
  // Pinned in test/invariant/mcp-party-timeline.db.test.ts.
  'kernel.mcp.party_timeline:ludy.read',
  // The CRM records: deals, quotes and sales orders for every role (the CRM tables carry the org policy only, so a member-bound grant reads the whole org's, as that member does in the app); the bookings, a guest's
  // contact details, for a company grant only. Pinned in engage-mcp-crm.db.test.ts and mcp-sales-orders.db.test.ts.
  'crm.mcp.deals:ludy.read',
  'crm.mcp.deal:ludy.read',
  'crm.mcp.quotes:ludy.read',
  'crm.mcp.quote:ludy.read',
  'crm.mcp.sales_orders:ludy.read',
  'crm.mcp.sales_order:ludy.read',
  'crm.mcp.bookings:ludy.read',
  // The free times of the booking event types (#6490), for a company grant's owner or admin only: per active type its id, slug, title, duration, assignment, location kind, the lead host's zone and at most three
  // free slots, the slots the public booking page offers; never a host or co-host id, a location value, a description, a booking, a guest or a busy event. Pinned in engage-mcp-crm.db.test.ts.
  'crm.mcp.booking_slots:ludy.read',
  // Customer Support Help Center published articles search read for Dy (#13307, Slice 2, graduated from Step 0 #13336): owner/admin company grants holding `ludy.read` only; returns bounded published public FAQ articles (<= 10, excerpt <= 2000 chars, canonical public URL, `tainted: true`) only when Help Center is enabled; zero drafts, archived content, or PII. Pinned in test/invariant/mcp-help-articles.db.test.ts.
  'crm.mcp.help_articles:ludy.read',
  // Shared Zalo ZNS cap/usage/enabled order notice types for a company grant's owner or admin only (#8178; graduated from CRM_READS in Step 1). Pinned in test/invariant/mcp-zns-status.db.test.ts.
  'crm.mcp.zns_status:ludy.read',
  // Deterministic weekly sales summary (#8181; graduated from CRM_READS in Step 1, step 0 was #8497): Monday..Sunday Vietnam-calendar counts, decimal-string money per currency, open deals by stage, and top 5 largest stale deal IDs (zero PII); member-bound grants read strictly what their member may read under RLS. Pinned in test/invariant/mcp-sales-week-summary.db.test.ts.
  'crm.mcp.sales_week_summary:ludy.read',
  // Reusable CRM quote item presets (#9084; graduated from CRM_READS in Step 1, step 0 was #9094): read-only list of org quote item presets (id, name, description, unit, unitPrice decimal string, vatRate, active, tainted: true; zero customer PII) for all roles matching crm.mcp.quotes.
  'crm.mcp.quote_presets:ludy.read',
  // Lightweight non-PII per-rep writing style memory read for Dy drafts (#9314; graduated from CRM_READS in Step 1, step 0 was #9697): salutation, lengthPref, scrubbed defaultSignOff <= 120 chars, closed-vocabulary styleHints, tainted: true; gated to company grants of owner/admin holding `ludy.engage.write`.
  'crm.mcp.rep_style_get:ludy.read',
  // Customer-facing item price and provisional on-hand stock read for Dy (`ludy_items_list`, #6821; graduated from CRM_READS in Step 1, step 0 was #11835): owner/admin company grants holding `ludy.engage.write` only; delegates stock reads to `finance.mcp.stock_items` when Finance is enabled, enriches with CRM `lastSoldPrice`, zero cost/margin, `stockStatusNote: 'on_hand_now'`, `tainted: true`. Pinned in test/invariant/mcp-crm-items.db.test.ts.
  'crm.mcp.items_list:ludy.read',
  // CRM custom field definitions and data-class-gated values read for Dy (`ludy_crm_custom_fields`, #12122; graduated from CRM_READS in Step 1, step 0 was #12140): owner/admin company grants holding `ludy.read` only; redacts `data_class = 'pii'` values at the MCP boundary (returning `isSet` boolean only, never raw PII), `tainted: true`. Pinned in test/invariant/crm-custom-fields.db.test.ts.
  'crm.mcp.custom_fields:ludy.read',
  // Customer loyalty tier & repeat-buyer LTV status read (`ludy_crm_loyalty_status`) and zero-PII loyalty tier upgrade / near-tier wake read (`crm.wake.loyalty`) for Dy (#12391; graduated from CRM_READS in Step 1, step 0 was #12405): owner/admin company grants holding `ludy.read` only; zero customer PII (never returns names, emails, phones, addresses, or manual override reasons), `tainted: true`. Pinned in test/invariant/crm-loyalty-tiers.db.test.ts.
  'crm.mcp.loyalty_status:ludy.read',
  'crm.wake.loyalty:ludy.read',
  // Internal CRM read port backing loyalty-filtered Email audience counts in `email.mcp.audiences` / `computeAudienceCounts()` (#14389, from #12499 item 6; graduated from CRM_READS in Step 1, step 0 was #14390): returns only org-scoped non-erased party UUIDs (canonical + merged duplicates, bounded LIMIT, zero PII/amounts) and is never exposed as a public MCP tool. Keeps `access: ['owner', 'admin', 'member']` so human members can preview loyalty segments in the app while refusing member-bound MCP grants and non-owner/admin MCP actors with 403 in the handler; `email.mcp.audiences` masks loyalty segments below EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE. Pinned in test/invariant/crm-loyalty-tiers.db.test.ts.
  'crm.segment.loyalty_parties:ludy.read',
  // Customer referral status read (`ludy_crm_referral_status`) and zero-PII referral reward-earned wake read (`crm.wake.referral_rewards`) for Dy (#12507; graduated from CRM_READS in Step 1, step 0 was #12529): owner/admin company grants holding `ludy.read` only; zero customer PII, `tainted: true`. Pinned in test/invariant/crm-referral-rewards.db.test.ts.
  'crm.mcp.referral_status:ludy.read',
  'crm.wake.referral_rewards:ludy.read',
  // Zero-PII wake read for pending or unpaid self-service landing-page Sales Orders with Wave F5 VIP tier badge (`crm.wake.self_service_orders`, #12504; graduated from CRM_READS in Step 1, step 0 was #12533): owner/admin company grants holding `ludy.read` only; returns ids, status, dates, decimal amounts, currency, and VIP tier slug only (never buyer name, phone, email, or address). Pinned in test/invariant/landing-page-catalog.db.test.ts.
  'crm.wake.self_service_orders:ludy.read',
  // Sales order payment milestone schedule read (`ludy_order_milestones` -> `crm.mcp.order_milestones`) and due/overdue milestone wake read (`crm.wake.order_milestones`, #12627; graduated from CRM_READS in Step 1, step 0 was #12639): owner/admin company grants holding `ludy.read` only; zero customer PII, zero internal paid/waived notes, `tainted: true` on MCP read. Pinned in test/invariant/crm-payment-milestones.db.test.ts.
  'crm.mcp.order_milestones:ludy.read',
  'crm.wake.order_milestones:ludy.read',
  // The Hộp thư conversations, read inside the sealed grant contexts of #3858 slice b (a company grant the whole org, a member-bound grant what its member may read), as paged allowlist projections. They are
  // named `kernel.mcp.*` on purpose: the check below keeps every `kernel.conversation.*` and `kernel.inbox*` name, the screens' own queries, out of a grant's reach. Pinned in
  // test/invariant/mcp-conversation-reads.db.test.ts.
  'kernel.mcp.conversations:ludy.read',
  'kernel.mcp.conversation:ludy.read',
  // The wake rules of Engage (#3862, E3 of epic #3857; ADR-0051 decision 13): the two reads the wake sweep runs as a company grant, in its sealed context, to tell an AI coworker there is work, and that Home runs as
  // the member. Ids, a kind, instants, days and an amount, with exactly those keys, and none of the words a customer, a deal or a guest wrote; a company grant reads its own org's rows only and a member-bound grant
  // is refused by both, the CRM read for a plain member too. Pinned in test/invariant/mcp-wake-engage-reach.db.test.ts and mcp-wake-engage.test.ts.
  'kernel.wake.conversations:ludy.read',
  'crm.wake.facts:ludy.read',
  // Wake wave 2 for Dy and Uy (#6818, ADR-0051 decision 13), graduated from step 0 (#6859): three more ids-only wake reads, run by the wake sweep as a company grant in its sealed context. `crm.wake.signals`: the ids of sent
  // quotes a customer opened and of the deals whose follow-up the CRM raised because they went quiet or passed their close. `social.wake.facts`: the ids of posts that failed to publish and of queues that are low (only queues
  // with `low_days` set). `kernel.wake.channels`: the ids of Social sign-ins that expired or broke. Each with an instant or a day, never a name, a title, a message, a quote's number, a link or a token; a company grant
  // reads its own org's rows only, and a member-bound grant and a person's own session are refused. Pinned in test/invariant/mcp-wake-engage-wave2.db.test.ts.
  'crm.wake.signals:ludy.read',
  // GHN shipment tracking wake read (#8176, ADR-0051 decision 13), graduated from step 0 (#8210): ids, closed tracking status word, and Vietnam days only for engage.shipment_update and engage.order_unshipped.
  // Never returns tracking codes, customer names, phone numbers, addresses, or money; company grants alone. Pinned in test/invariant/mcp-wake-crm-shipments.db.test.ts.
  'crm.wake.shipments:ludy.read',
  // Google review ask wake read and review link read (#8180, graduated from step 0 #8303):
  // - `crm.wake.review_asks`: ids, closed source enum (`order` | `booking`), and Vietnam calendar day only for `engage.review_ask_due` (never customer names, review links, messages, ratings, or sentiment).
  // - `kernel.mcp.review_links`: active Google Business Profile location review links (`https://search.google.com/local/writereview?placeid=<id>`) with `tainted: true` only (never tokens, external account ids, or customer PII).
  // Both are owner/admin company grants alone; pinned in test/invariant/mcp-wake-crm-review-asks.db.test.ts.
  'crm.wake.review_asks:ludy.read',
  // Customer due-back reminder wake read (#8179, graduated from Step 0 #8413): ids and Vietnam dueOn calendar day only for `engage.customer_due_back`
  // (never customer names, contact details, booking notes, or event type titles). Owner/admin company grants alone; pinned in test/invariant/mcp-wake-crm-due-back.db.test.ts.
  'crm.wake.due_back:ludy.read',
  // Referral won wake read (#8184, graduated from Step 0 #8520): deal id, referrer party id, and Vietnam wonOn calendar day only for `engage.referral_won`
  // (never customer names, referrer names, deal titles, or amounts). Owner/admin company grants alone; pinned in test/invariant/mcp-wake-crm-referrals.db.test.ts.
  'crm.wake.referrals:ludy.read',
  'kernel.mcp.review_links:ludy.read',
  'social.wake.facts:ludy.read',
  // Per-org switched-off campaign pack occasions (#8318, graduated from Step 0 #8377): ids-only list of switched-off occasion words (`tet`, `women_day`, `vietnam_women_day`, `black_friday`), for a company grant of an owner or admin only (never tenant text or another org's switches). Pinned in test/invariant/mcp-wake-social-occasions.db.test.ts.
  'social.wake.occasions:ludy.read',
  'kernel.wake.channels:ludy.read',
  // Meta Lead Ads wake read for Dy (#8175 PR 2, graduated from Step 0 #8246): newly arrived open `kind = 'lead'` threads in the last 24 hours,
  // returning conversation id and opened timestamp only (never customer name, phone, email, or form answers). Company grants alone; pinned in test/invariant/mcp-wake-lead-new.db.test.ts.
  'kernel.wake.leads:ludy.read',
  // The four eSign read-only projections for a company grant (#4438 / #4441, Slice 5c): non-confidential envelopes, single envelope progress with confirmed obligations,
  // upcoming renewals, and reusable templates. Never returns hr_contract or meeting_minutes envelopes, signing tokens, OTPs, counterparty names, or signer emails/phones;
  // pinned in test/invariant/mcp-sign-company.db.test.ts.
  'sign.mcp.envelopes:ludy.read',
  'sign.mcp.envelope_get:ludy.read',
  'sign.mcp.renewals:ludy.read',
  'sign.mcp.templates:ludy.read',
  // The six Email reads of a company grant (#6441, epic #3857, ADR-0051; Uy works Email campaigns through MCP), for an owner or admin only, as every Engage read. `email.mcp.senders`: the org's sender domains and what the last DNS check found (a state and four yes-or-no flags), never the proof-of-control token, the DKIM selector or key, or a DNS error text. `email.mcp.templates`: name, kind, slot, locale, state and the day it changed, never the blocks. `email.mcp.topics`: the id and name of each marketing topic. `email.mcp.audiences`: lists and segments with a member COUNT and the segment's structured filter without its free-text search, never a member or an address. `email.mcp.campaigns`: status, topic, audience, time, counts, the approval state and the guard's pause, never a recipient, the blocks, who wrote it or who decided. `email.mcp.campaign_results`: delivered, bounced, complained and unsubscribed counts of one campaign, and clicks only when the org turned click tracking on, never an address, a link target, consent evidence or a token. Step 2 of the two-step landing, now that their queries are registered; pinned in test/invariant/mcp-email-reads.db.test.ts.
  'email.mcp.senders:ludy.read',
  'email.mcp.templates:ludy.read',
  'email.mcp.topics:ludy.read',
  'email.mcp.audiences:ludy.read',
  'email.mcp.campaigns:ludy.read',
  'email.mcp.campaign_results:ludy.read',
  // What a person asked to change on a campaign draft this grant's own app made and a person sent back (#6590, owner decision 2026-12-05): the reviewer's note and the draft's content, only for the asking grant's own sent-back drafts, never who decided; pinned in test/invariant/mcp-email-campaign-revise.db.test.ts.
  'email.mcp.change_requests:ludy.read',
  // Email preset behaviour segments for Uy (#6824, owner decision 2026-12-06): counts only for bought, quoted and booked over the last N days, masking presets below the minimum segment size, plus the internal CRM read port returning only deduplicated org-scoped party ids (never exposed as an MCP tool). Pinned in test/invariant/mcp-email-segment-presets.db.test.ts.
  'email.mcp.segment_presets:ludy.read',
  'crm.segment.behaviour_parties:ludy.read',
  // Member-private MCP reads (#7647 step 2, graduated from MEMBER_PRIVATE_READS): the three read-only queries a member-bound grant with `ludy.member.read` runs in its sealed `mcp_member` context (own seat tasks, own published meetings/minutes/action items with unexpired text retention, and metadata-only `ludy_notes.note_meta` without note body). Pinned in test/invariant/mcp-member-private.db.test.ts and apps/kernel/test/mcp-member-private-tools.db.test.ts.
  'kernel.mcp.my_tasks:ludy.member.read',
  'meetings.mcp.my_meetings:ludy.member.read',
  'notes.mcp.my_notes:ludy.member.read',
  // Zalo OA follower broadcast counts-only audience read (#8182, graduated from KERNEL_READS_PENDING): company grants (owner/admin) only; pinned in mcp-zalo-broadcast.db.test.ts.
  'kernel.mcp.zalo_audience:ludy.read',
  // Zalo OA share-info card wake read (#8183, graduated from KERNEL_WAKE_READS_PENDING): ids and sharedAt only for engage.contact_shared (never phone, name, address, or purpose text); company grants (owner/admin) alone; pinned in mcp-zalo-share-info.db.test.ts.
  'kernel.wake.contact_shares:ludy.read',
  // Email missing-welcome wake read (#8187, graduated from EMAIL_READS): ids and Vietnam week Monday only for engage.email_welcome_missing (zero PII); company grants (owner/admin) alone; pinned in mcp-email-welcome-optout.db.test.ts.
  'email.wake.facts:ludy.read',
  // Email drip sequences and External Email API v1 status reads (#10369, graduated from Step 0 #10459 EMAIL_READS): owner/admin company MCP reads; zero PII and strict source = email.api_v1 isolation; pinned in test/invariant/mcp-email-reads.db.test.ts.
  'email.mcp.sequences:ludy.read',
  'email.mcp.api_messages:ludy.read',
  // Zalo ZNS unknown-send wake read (#8428, graduated from Step 0 #8663): ids and Vietnam settled calendar day only for engage.zns_send_unknown (zero phone numbers, names, error text, or provider IDs); company grants (owner/admin) alone; pinned in mcp-wake-crm-zns-unknown.db.test.ts.
  'crm.wake.zns_unknown:ludy.read',
  // Composite Dy deal and conversation context reads (#9313, graduated from CRM_READS and KERNEL_READS_PENDING in Step 1): company grants of owner/admin holding `ludy.engage.write` only, `tainted: true`, control-char scrubbed (`plainLine`/`plainText`).
  'crm.mcp.deal_context:ludy.read',
  'kernel.mcp.conversation_context:ludy.read',
  // WhatsApp Business outbound template status read (#9795, graduated from CRM_READS in Step 1; Step 0 was #9801): company grants (owner/admin) holding `ludy.read` only; decimal-string monthly VND cap/spend/remaining, counts, and enabled fixed notice types (zero PII, tokens, or template preview text). Pinned in test/invariant/mcp-whatsapp-template-status.db.test.ts.
  'crm.mcp.whatsapp_template_status:ludy.read',
  // Prepaid service package status read and low-session/expiring wake read (#12506, Wave G2, graduated from Step 0 #12528): company grants (owner/admin) holding `ludy.read` only, `tainted: true`, zero customer PII or internal notes. Pinned in test/invariant/crm-service-packs.db.test.ts.
  'crm.mcp.service_packs:ludy.read',
  'crm.wake.service_packs:ludy.read',
  // Post-order/post-booking CSAT recovery alerts and testimonial moderation reads (#12508, Wave G4, graduated from Step 0 #12532): zero-PII CSAT status read (`crm.mcp.feedback_list`) and zero-PII 1-3 star low-CSAT wake read (`crm.wake.csat_low`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/crm-csat-testimonials.db.test.ts.
  'crm.mcp.feedback_list:ludy.read',
  'crm.wake.csat_low:ludy.read',
  // Group classes, workshops, and waitlist reads (#12628, Wave H2, graduated from Step 0 #12646): zero-PII group session capacity/waitlist MCP read (`crm.mcp.group_sessions`) and zero-PII cancellation waitlist-opening wake read (`crm.wake.group_sessions`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/crm-group-sessions.db.test.ts.
  'crm.mcp.group_sessions:ludy.read',
  'crm.wake.group_sessions:ludy.read',
  // Sales order returns, exchanges, and warranty claims reads (#12631, Wave H5, graduated from Step 0 #12635): zero-PII claims + SKU defect spike read (`crm.mcp.order_return_claims`) and zero-PII claim-received wake read (`crm.wake.order_return_claims`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/crm-order-returns-warranty.db.test.ts.
  'crm.mcp.order_return_claims:ludy.read',
  'crm.wake.order_return_claims:ludy.read',
  // Digital gift cards and prepaid store credit wallets (#12629, Wave H3, graduated from Step 0 #12638): zero-PII gift card status read (`crm.mcp.gift_cards`) and zero-PII expiry wake read (`crm.wake.gift_cards`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/crm-gift-cards.db.test.ts.
  'crm.mcp.gift_cards:ludy.read',
  'crm.wake.gift_cards:ludy.read',
  // Unified multi-channel marketing campaign workspace read (#12848, Wave I4, graduated from Step 0 #12854): zero-PII campaign list, pre-launch readiness counts, and currency-grouped ROI metrics (`social.mcp.campaigns`), strictly gated to owner/admin company grants holding `ludy.read`, `tainted: true`. Pinned in test/invariant/social-campaigns.db.test.ts.
  'social.mcp.campaigns:ludy.read',
  // External collaborator (CTV / KOC) affiliate tracking and monthly commissions (#12847, Wave I3, graduated from Step 0 #12853): zero-PII affiliate performance & payout summary MCP read (`crm.mcp.affiliates`) and zero-PII settlement/clawback wake read (`crm.wake.affiliates`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/crm-affiliate-ctv.db.test.ts.
  'crm.mcp.affiliates:ludy.read',
  'crm.wake.affiliates:ludy.read',
  // Customer birthday perks and consumable product reorder cadence (#12846, Wave I2, graduated from Step 0 #12856): zero-PII lifecycle due-window MCP read (`crm.mcp.lifecycle_due`) and sweep wake read (`crm.wake.lifecycle_due`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/crm-birthday-reorder.db.test.ts.
  'crm.mcp.lifecycle_due:ludy.read',
  'crm.wake.lifecycle_due:ludy.read',
  // Facebook/Instagram Comment Anti-Sniping Auto-Hide and Keyword Comment-to-DM Funnel (#12845, Wave I1, graduated from Step 0 #12857): zero-PII org comment automation status/rules/suggestions/pending-lead read (`kernel.mcp.comment_automation`, `tainted: true`) and zero-PII hidden-phone lead wake read (`kernel.wake.comment_leads`: logId, conversationId, on only; never raw phone numbers, commenter names, or comment bodies), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/conversation-comment-automation.db.test.ts.
  'kernel.mcp.comment_automation:ludy.read',
  'kernel.wake.comment_leads:ludy.read',
  // Time-boxed flash sales, limited-quantity drops, and restock waitlist alerts (#12849, Wave I5, graduated from Step 0 #12884): zero-PII restock waitlist MCP read (`crm.mcp.restock_waitlist`) and zero-PII restocked-item wake read (`crm.wake.restock_waitlist`), strictly gated to owner/admin company grants holding `ludy.read`. Pinned in test/invariant/flash-sales-restock-waitlist.db.test.ts.
  'crm.mcp.restock_waitlist:ludy.read',
  'crm.wake.restock_waitlist:ludy.read',
  // Company-grant workspace reads for Vy (#13268, graduated from Step 0 #13270): self-contained Today summary (`kernel.mcp.today`), Approval Inbox proposals list (`kernel.mcp.proposals`), and org/standalone tasks list (`kernel.mcp.tasks`), strictly gated to owner/admin company grants holding `ludy.read`, `tainted: true`. Pinned in test/invariant/mcp-vy-workspace-reads.db.test.ts.
  'kernel.mcp.today:ludy.read',
  'kernel.mcp.proposals:ludy.read',
  'kernel.mcp.tasks:ludy.read',
  // Wave 37-3 PDPL-safe HRM read-only company-grant MCP queries (#13753, graduated from Step 0 #13759): counts, masked aliases (E1..En), and day buckets only; strictly owner/admin company grants under `ludy.read`, zero salary/ID/bank/contact PII, zero sensitive or pre-exit undisclosed journey items, zero HR write tools. Pinned in test/invariant/mcp-hr-pdpl.db.test.ts.
  'hr.mcp.pending_approvals:ludy.read',
  'hr.mcp.lifecycle_alerts:ludy.read',
  'hr.mcp.journey_gaps:ludy.read',
];
// The cross-app signals (Vy V4 and V5, #2967 and #2969) may join the set, each one when its line has reviewed what it returns: the kernel rules and the line reads they
// call (a query run inside a query keeps the caller's identity, so a rule over MCP needs every read it calls to declare the scope as well). They are optional here so each can land
// on its own; a name outside this list still fails, and so does a missing name of REACHABLE.
const SIGNALS = [
  'kernel.signals.deal_without_invoice:ludy.read',
  'kernel.signals.receivable_with_open_deal:ludy.read',
  'kernel.signals.supplier_bank_changed:ludy.read',
  // The fourth rule (#3124, #7235): a customer conversation unanswered past its reply window on an open deal. The screens' own conversation read (`kernel.conversation.*`) stays banned from MCP scope;
  // Step 1 of 2 for #7235 (owner decision 2026-12-14, Option B): pre-register dedicated read-only company-grant query `kernel.mcp.signals_unanswered` (`ludy.read`, owner/admin company grants only,
  // zero PII: returns only `{ partyId, conversationId, since }`) so rule 4 runs for whole-org company grants while keeping the `kernel.conversation.` MCP-scope prefix ban intact.
  'kernel.signals.conversation_unanswered:ludy.read',
  'kernel.mcp.signals_unanswered:ludy.read',
  'finance.signals.sales:ludy.read',
  'finance.signals.overdue_receivables:ludy.read',
  'finance.signals.supplier_bank_changes:ludy.read',
  'finance.signals.supplier_payments_waiting:ludy.read',
  'crm.signals.won_deals:ludy.read',
  'crm.signals.open_deals:ludy.read',
  // Step 1 of 2 for #4994 (SG2 Home contact attention): IDs, enum kind, and timestamps only.
  'kernel.signals.contact_attention:ludy.read',
  'crm.signals.attention:ludy.read',
  'sign.signals.opened:ludy.read',
  // The one query behind the `ludy_signals` tool (step S4): it runs the three rules above as the grant and returns their items.
  'kernel.mcp.signals:ludy.read',
];

// The finance reads of the connected coworker (#3849, plan docs/plan/vy.md section 5 C2 and C3, owner decision 2026-11-18): the overview figures, the open receivables and payables per party, and one payment
// reminder draft. They may join the set one at a time, each when its line and the PO's security review have read what it returns (step 1 of the landing, like the signals above: this list lets a name in, it
// does not require it). A name outside this list still fails, and so do the checks below on every query that carries `mcp`: never sensitive, streamed, role-less or open to member mode or an extension token.
// Must never be returned by any of them (each tool PR pins it under test/invariant/): a customer's email or phone, the org's bank account numbers or holders (the reminder read leaves out `payTo`), the lines of an invoice, anything from a query that is `sensitive`.
// Graduated into REACHABLE in #8186 Step 1 (`finance.mcp.marketplace_order:ludy.read`, step 0 was #8315) and #6821 Step 1 (`finance.mcp.stock_items:ludy.read`, step 0 was #11835); the list stays, empty, as the other graduated lists do.
const FINANCE_READS: readonly string[] = [];

// Graduated into REACHABLE in #4441 (Slice 5c).
const SIGN_READS: readonly string[] = [];

// The Social channel list (#3250, follow-up of #3227, plan section 3.8): step 1 of the landing, so the query can be registered in the next PR without the base copy of this test rejecting it. The query
// lists the org's active channels as an id, provider, display name and status for a company grant's owner or admin (a first draft names a channel by that id). Optional here like the lists above: a name
// outside REACHABLE and these lists still fails, and so do all the checks below on every query that carries `mcp`. It graduates into REACHABLE in a later step, when a missing name starts to fail.
// `social.mcp.change_requests` (#6510, step 0): what a person asked to change on the AI drafts that a grant's own person got from an AI app, so the coworker knows what to revise: for the drafts of origin ai from MCP
// authored by the grant's person whose every channel is sent back, the post's id, revision, title and text and per channel its id, connection, provider, name, text, title and revision with the reviewer's note on that
// channel (one plain line, cut at 500 characters) and the day it was written; never who decided, a checklist, an internal comment, a person's own draft, or a post that is not sent back. Its projection pins land under
// test/invariant/ with the query (a test that fails or is skipped before its query exists would fail the invariant job for every later protected PR).
// `social.mcp.media_library` and `social.mcp.brand_context` (#6819): graduated into REACHABLE in step 1; pinned in test/invariant/mcp-social-media-brand.db.test.ts.
// `social.mcp.occasions` (#8177, step 0): the upcoming Vietnamese occasions of the pack (Tết, 8/3, 20/10, Black Friday; at most 90 days ahead) as an id, a day, the days to go and the name of the pack label, for a company grant holding `ludy.social.draft`
// (the same listing rule as `ludy_social_brand_context`); every date comes from `occasions.ts`, never typed, and it reads no tenant row. Optional here before Step 1 registers it; graduated into REACHABLE in step 1 (#8177).
// `social.wake.occasions` (#8318): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-wake-social-occasions.db.test.ts.
// `social.mcp.campaigns` (#12848, Wave I4, graduated from Step 0 #12854): graduated into REACHABLE in Step 1; pinned in test/invariant/social-campaigns.db.test.ts.
const SOCIAL_READS: readonly string[] = [
  'social.mcp.channels:ludy.read',
  'social.mcp.change_requests:ludy.read',
];

// Graduated into REACHABLE in #6824, #8187 step 1 (`email.wake.facts:ludy.read`), and #10369 Slice 2 (`email.mcp.sequences:ludy.read`, `email.mcp.api_messages:ludy.read`, Step 0 #10459).
const EMAIL_READS: readonly string[] = [];

// Graduated into REACHABLE in #6825 step 1 (pinned in test/invariant/mcp-ads-attribution.db.test.ts), #8427 step 1 (`ads.wake.autoboost_refusals:ludy.read`, step 0 was #8664; pinned in test/invariant/mcp-wake-ads-autoboost-refused.db.test.ts), #13108 step 1 (`ads.mcp.conversions_health:ludy.read`, step 0 was #13117; pinned in test/invariant/ads-conversions.db.test.ts), and #13209 step 1 (`ads.wake.autopilot:ludy.read`, step 0 was #13223).
const ADS_READS: readonly string[] = [];

// Graduated into REACHABLE in #6625 step 1.

// Graduated into REACHABLE in #6817 step 1 (`kernel.mcp.my_proposals`, step 0 was #6848); the list stays, empty, as the other graduated lists do.
const PROPOSAL_READS: readonly string[] = [];

// #6823 (GHN shipment from a sales order, step 0): read-only projection of an order's shipments (carrier, status, quoted/actual fee as decimal strings, tracking code, timestamps; never tokens or recipient PII) so Dy can draft the "shipped, tracking code" message after approval. Optional here before Step 1 registers it; graduates into REACHABLE in a follow-up.
// `crm.wake.shipments:ludy.read` (#8176): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-wake-crm-shipments.db.test.ts.
// `crm.mcp.zns_status:ludy.read` (#8178): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-zns-status.db.test.ts.
// `crm.wake.review_asks:ludy.read` (#8180): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-wake-crm-review-asks.db.test.ts.
// `crm.wake.due_back:ludy.read` (#8179): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-wake-crm-due-back.db.test.ts.
// `crm.mcp.sales_week_summary:ludy.read` (#8181): graduated into REACHABLE in Step 1 (Step 0 was #8497); pinned in test/invariant/mcp-sales-week-summary.db.test.ts.
// `crm.wake.referrals:ludy.read` (#8184): graduated into REACHABLE in Step 1 (Step 0 was #8520); pinned in test/invariant/mcp-wake-crm-referrals.db.test.ts.
// `crm.wake.zns_unknown:ludy.read` (#8428): graduated into REACHABLE in Step 1 (Step 0 was #8663); pinned in test/invariant/mcp-wake-crm-zns-unknown.db.test.ts.
// `crm.mcp.quote_presets:ludy.read` (#9084): graduated into REACHABLE in Step 1 (Step 0 was #9094).
// `crm.mcp.deal_context:ludy.read` (#9313): graduated into REACHABLE in Step 1.
// `crm.mcp.rep_style_get:ludy.read` (#9314, step 0 #9697): graduated into REACHABLE in Step 1.
// `crm.mcp.whatsapp_template_status:ludy.read` (#9795, step 0 #9801): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-whatsapp-template-status.db.test.ts.
// `crm.mcp.items_list:ludy.read` (#6821, step 0 #11835): graduated into REACHABLE in Step 1; pinned in test/invariant/mcp-crm-items.db.test.ts.
// `crm.mcp.custom_fields:ludy.read` (#12122, step 0 #12140): graduated into REACHABLE in Step 1; pinned in test/invariant/crm-custom-fields.db.test.ts.
// `crm.mcp.loyalty_status:ludy.read` and `crm.wake.loyalty:ludy.read` (#12391, step 0 #12405): graduated into REACHABLE in Step 1; pinned in test/invariant/crm-loyalty-tiers.db.test.ts.
// `crm.wake.self_service_orders:ludy.read` (#12504, step 0 #12533): graduated into REACHABLE in Step 1; pinned in test/invariant/landing-page-catalog.db.test.ts.
// `crm.mcp.service_packs:ludy.read` and `crm.wake.service_packs:ludy.read` (#12506, step 0 #12528): graduated into REACHABLE in Step 1; pinned in test/invariant/crm-service-packs.db.test.ts.
// `crm.mcp.feedback_list:ludy.read` and `crm.wake.csat_low:ludy.read` (#12508, step 0 #12532): graduated into REACHABLE in Step 1; pinned in test/invariant/crm-csat-testimonials.db.test.ts.
// `crm.mcp.group_sessions:ludy.read` and `crm.wake.group_sessions:ludy.read` (#12628, step 0 #12646): graduated into REACHABLE in Step 1; pinned in test/invariant/crm-group-sessions.db.test.ts.
const CRM_READS: readonly string[] = [
  'crm.mcp.order_shipments:ludy.read',
  // #9552 (Step 0): partner pitch deck company dossier summary read (identifiers, deck claim topics, unverified gaps, tainted: true; zero personal PII) gated to company grants holding `ludy.engage.write`.
  'crm.mcp.dossier_get:ludy.read',
  // #12507 (Wave G3, graduated from Step 0 #12529): crm.mcp.referral_status and crm.wake.referral_rewards moved to REACHABLE.
  // #12628 (Wave H2, graduated from Step 0 #12646): crm.mcp.group_sessions and crm.wake.group_sessions moved to REACHABLE.
  // #12631 (Wave H5, graduated from Step 0 #12635): crm.mcp.order_return_claims and crm.wake.order_return_claims moved to REACHABLE.
  // #12627 (Wave H1, graduated from Step 0 #12639): crm.mcp.order_milestones and crm.wake.order_milestones moved to REACHABLE.
  // #12629 (Wave H3, graduated from Step 0 #12638): crm.mcp.gift_cards and crm.wake.gift_cards moved to REACHABLE.
  // #12847 (Wave I3, graduated from Step 0 #12853): crm.mcp.affiliates and crm.wake.affiliates moved to REACHABLE.
  // #12846 (Wave I2, graduated from Step 0 #12856): crm.mcp.lifecycle_due and crm.wake.lifecycle_due moved to REACHABLE.
  // #12849 (Wave I5, graduated from Step 0 #12884): crm.mcp.restock_waitlist and crm.wake.restock_waitlist moved to REACHABLE.
  // #13307 (Help Center Slice 2, graduated from Step 0 #13336): crm.mcp.help_articles moved to REACHABLE.
  // #14389 (graduated from Step 0 #14390): crm.segment.loyalty_parties moved to REACHABLE.
];

// `kernel.wake.leads:ludy.read` (#8175 PR 2), `kernel.wake.contact_shares:ludy.read` (#8183), and `kernel.wake.comment_leads:ludy.read` (#12845, Step 0 #12857) graduated into REACHABLE in Step 1; the list stays, empty, as the other graduated lists do.
const KERNEL_WAKE_READS_PENDING: readonly string[] = [];

// `kernel.mcp.review_links:ludy.read` (#8180), `kernel.mcp.zalo_audience:ludy.read` (#8182), `kernel.mcp.conversation_context:ludy.read` (#9313), `kernel.mcp.comment_automation:ludy.read` (#12845, Step 0 #12857), and `kernel.mcp.today:ludy.read` / `kernel.mcp.proposals:ludy.read` / `kernel.mcp.tasks:ludy.read` (#13268, Step 0 #13270) graduated into REACHABLE in Step 1.
const KERNEL_READS_PENDING: readonly string[] = [];

// Graduated into REACHABLE in Step 1 (#13753, Wave 37-3; Step 0 was #13759); the list stays, empty, as the other graduated lists do.
const HR_READS: readonly string[] = [];

// Graduated into REACHABLE in #7647 step 2 (step 0c was #8249); the list stays, empty, as the other graduated lists do.
const MEMBER_PRIVATE_READS: readonly string[] = [];

// The commands an MCP grant may run under the Social draft scope (#3227, step 3, owner decision 2026-11-14: one new write scope and one command, "create a draft post for a person to review"). Exactly these,
// with exactly this scope: another command that carries `mcp`, or one of these with another scope, fails, and so does its absence.
// The second command is the narrow revision of an AI draft a person sent back (#6510, owner decision 2026-12-04, "Cho sửa, phạm vi hẹp"; docs/plan/social.md section 3.8), under the same scope, no new one: the database lets
// the sealed `mcp_company_draft` context UPDATE the text of an AI draft the grantor's own grant made while every live channel of it is sent back, and nothing else (test/invariant/mcp-social-draft-revise.db.test.ts).
const WRITES = [
  'social.mcp.draft_create:ludy.social.draft',
  'social.mcp.draft_revise:ludy.social.draft',
  // #8182 (Zalo OA follower broadcast, graduated from SOCIAL_WRITES_PENDING): R1 internal direct write saving a tainted AI broadcast draft only in the sealed mcp_company_draft context; pinned in mcp-zalo-broadcast.db.test.ts.
  'kernel.mcp.zalo_broadcast_draft_save:ludy.social.draft',
];
// The R1 write twins of the Engage coworkers (epic #3857, E2, issue #3861, #6441, #6626, #6590, #6624; ADR-0051 decisions 10 and 11, owner decisions 2026-11-19 and 2026-12-05): each runs the same steps a person's click runs for the app's own
// command (assign, resolve, reopen, note, link a contact, new contact, fill missing contact email/phone, new deal, move a deal, edit a deal it made, save or revise a draft quote, mark a next step done or snoozed, save an ads draft), under
// `ludy.engage.write` (the ads draft under `ludy.ads.draft`), each in its own sealed write context (test/invariant/mcp-engage-write.db.test.ts and mcp-party-fill-contact.db.test.ts pin the database side). This list is exact: all eighteen
// carry `mcp`, none else does, and each with the scope named here. (`kernel.conversation.follow_up` has no R1 twin: its task is an event and wakes an agent, which the sealed context does not allow; a coworker asks for it as a proposal, #4148.)
const ENGAGE_WRITES: readonly string[] = [
  'kernel.mcp.conversation_assign:ludy.engage.write',
  'kernel.mcp.conversation_resolve:ludy.engage.write',
  'kernel.mcp.conversation_reopen:ludy.engage.write',
  'kernel.mcp.conversation_note:ludy.engage.write',
  'kernel.mcp.conversation_link_contact:ludy.engage.write',
  // Meta Lead Ads intent tagging (#8175 PR 2, graduated from Step 0 #8246): sets or clears closed-enum intent in the grantor's name inside the sealed engage write context; pinned in mcp-engage-write.db.test.ts and mcp-wake-lead-new.db.test.ts.
  'kernel.mcp.conversation_set_intent:ludy.engage.write',
  'kernel.mcp.party_create:ludy.engage.write',
  'kernel.mcp.party_fill_contact:ludy.engage.write',
  'crm.mcp.deal_create:ludy.engage.write',
  'crm.mcp.deal_move:ludy.engage.write',
  // The edit of a deal that this very grant made (#6624, step 2 of the two-step landing, step 0 was #6631; owner decision 2026-12-05): the title, amount and expected close day, nothing else. The database side
  // (`ai_grant_id`, the stamp and the grant check) is pinned in test/invariant/mcp-deal-update.db.test.ts.
  'crm.mcp.deal_update:ludy.engage.write',
  'crm.mcp.quote_save:ludy.engage.write',
  'crm.mcp.quote_revise:ludy.engage.write',
  'crm.mcp.next_step_done:ludy.engage.write',
  'crm.mcp.next_step_snooze:ludy.engage.write',
  // Proposal-free GHN fee quote request (#8195, S3; graduated from step 0 #8232): inserts a `status = 'quoting'` row on `ludy_crm.sales_order_shipment` (no outbox emit, no carrier create) so Dy reads a server-owned GHN quote before proposing shipment creation.
  'crm.mcp.order_shipment_quote:ludy.engage.write',
  // Booking no-show mark/undo and manual deal link (#8185, graduated from step 0 #8418): narrow R1 internal updates on `ludy_crm.booking`; pinned in mcp-engage-write.db.test.ts.
  'crm.mcp.booking_mark_no_show:ludy.engage.write',
  'crm.mcp.booking_link_deal:ludy.engage.write',
  // Partner pitch deck & company profile analyzer external MCP cited research append (#9552, graduated from step 0 #9611): narrow R1 internal UPDATE-only append of tainted mcpResearch findings on `ludy_crm.company_dossier`; pinned in mcp-engage-write.db.test.ts.
  'crm.dossier.attach_research:ludy.engage.write',
  // External BYO / MCP enrichment staging (#9548, graduated from Step 0 #9557): INSERT-only staging into ludy_crm.enrichment_external_proposal for explicit human review (pinned in mcp-engage-write.db.test.ts).
  'crm.mcp.enrichment_propose_external:ludy.engage.write',
  'email.mcp.campaign_draft_save:ludy.engage.write',
  'email.mcp.template_draft_save:ludy.engage.write',
  // The narrow revision of an AI campaign draft a person sent back (#6590, owner decision 2026-12-05; test/invariant/mcp-email-campaign-revise.db.test.ts): the guard lets the sealed context UPDATE the subject and blocks of a draft this very grant made, while it is sent back.
  'email.mcp.campaign_revise:ludy.engage.write',
  // Narrow R1 opt-out-only write twin (#8187, graduated from Step 0 #8512; test/invariant/mcp-email-welcome-optout.db.test.ts): records chat refusal with inbound messageId evidence and suppresses marketing email; never opts anyone in.
  'email.mcp.opt_out:ludy.engage.write',
  // Event-driven Dy pre-staged action bundle write twin (#9313, graduated from ENGAGE_WRITES_PENDING in Step 1): inserts one pending tainted sales bundle under sealed `mcp_engage_write` with idempotency key; never executes or sends.
  'crm.mcp.dy_bundle_stage:ludy.engage.write',
  // Bounded Mode B Vy Routines MCP commands (#13418, graduated from Step 0 #13385 / #13397, Refs #13366): R1 internal, owner/admin only under ludy.engage.write.
  'kernel.mcp.routine_link_proposal:ludy.engage.write',
  'kernel.mcp.routine_step_record:ludy.engage.write',
  // BYO social listening & review MCP ingest (#9894, graduated from Step 0 #10002): INSERT-only staging of open tainted mcp_external listening items into ludy_social.listening_item; never updates, deletes, or forges triage status.
  'social.mcp.listening_ingest:ludy.engage.write',
  'ads.mcp.campaign_draft_save:ludy.ads.draft',
];
// Step 0 two-step allowance (#6826, owner decision 2026-12-06, cross-line approved by Projects & Notes PO): create-only AI draft note command under the narrow `ludy.notes.draft_write` scope.
// Optional before Step 1 registers it; graduates into the exact required list after Step 1 lands. Any unlisted command or wrong scope/shape still fails.
const NOTES_WRITES_PENDING: readonly string[] = ['notes.mcp.draft_create:ludy.notes.draft_write'];
// Graduated into ENGAGE_WRITES in #8187 Step 1 (`email.mcp.opt_out:ludy.engage.write`), #9548 Step 1 (`crm.mcp.enrichment_propose_external:ludy.engage.write`), #9552 Step 1 (`crm.dossier.attach_research:ludy.engage.write`), #9313 Step 1 (`crm.mcp.dy_bundle_stage:ludy.engage.write`), #9894 Slice 1 (`social.mcp.listening_ingest:ludy.engage.write`), and #13418 Step 1 (`kernel.mcp.routine_link_proposal:ludy.engage.write`, `kernel.mcp.routine_step_record:ludy.engage.write`).
const ENGAGE_WRITES_PENDING: readonly string[] = [];
// Graduated into WRITES in #8182 Step 1 (`kernel.mcp.zalo_broadcast_draft_save:ludy.social.draft`); the list stays, empty, as the other graduated lists do.
const SOCIAL_WRITES_PENDING: readonly string[] = [];
const commands = [...kernelCommands, ...financeCommands, ...meetingsCommands, ...socialCommands, ...adsCommands, ...crmCommands, ...hrCommands, ...notesCommands, ...signCommands, ...emailCommands];
const queries = [...kernelQueries({ inboundDomain: 'in.test' }), ...financeQueries, ...meetingsQueries, ...socialQueries, ...adsQueries, ...crmQueries, ...hrQueries, ...notesQueries, ...signQueries, ...emailQueries];

describe('which definitions an MCP grant can reach (#2975)', () => {
  it('has exactly the commands that run for a grant that WRITES and ENGAGE_WRITES name, with their scope, and each is R1, internal and for owners and admins', () => {
    // A command of mode 'proposal' (Engage E4, #3863) or 'prepared_proposal' (Wave K3, #13208) never runs for a grant: both are pinned in the tests below and in mcp-proposals.db.test.ts.
    const carrying = commands.filter((c) => {
      const mcp = (c as { mcp?: { mode?: string } }).mcp;
      return mcp !== undefined && mcp.mode !== 'proposal' && mcp.mode !== 'prepared_proposal';
    });
    const named = carrying.map((c) => `${c.name}:${(c as { mcp: { scope: string } }).mcp.scope}`).sort();
    const required = [...WRITES, ...ENGAGE_WRITES].sort();
    const pending = [...NOTES_WRITES_PENDING, ...ENGAGE_WRITES_PENDING, ...SOCIAL_WRITES_PENDING];
    const allowed = [...WRITES, ...ENGAGE_WRITES, ...pending];
    expect(named.filter((n) => !pending.includes(n))).toStrictEqual(required);
    expect(named.filter((n) => !allowed.includes(n))).toEqual([]);
    for (const c of carrying) {
      expect([c.risk, c.sideEffect, c.access], c.name).toEqual(['R1', 'internal', ['owner', 'admin']]);
      const scope = (c as { mcp: { scope: string } }).mcp.scope;
      // Only the scope, in the mode that runs the command (a command of mode 'proposal' is R2 or R3, and is pinned in mcp-proposals.db.test.ts).
      expect((c as { mcp: unknown }).mcp, c.name).toStrictEqual({ scope });
      expect(allowed, c.name).toContain(`${c.name}:${scope}`);
      expect(c.permission, c.name).toBeUndefined();
      expect(c.extension, c.name).toBeUndefined();
      expect(c.agent, c.name).toBeUndefined();
      expect(c.memberVy, c.name).toBeUndefined();
      expect(c.bootstrap, c.name).toBeUndefined();
      expect(c.sealedInput, c.name).toBeUndefined();
      expect((c as { sensitive?: unknown }).sensitive, c.name).toBeUndefined();
    }
  });

  // The commands a grant reaches only as a proposal (#3858 slice d; Engage E4, #3863): proposal-only twins of the Engage commands, R2, never run for a grant (the proposer runs in their place), each under its line's scope.
  const PROPOSALS: Record<string, string> = {
    'kernel.conversation.reply_approved': 'ludy.engage.write',
    'kernel.conversation.reply_privately_approved': 'ludy.engage.write',
    'kernel.conversation.hide_approved': 'ludy.engage.write',
    'crm.quote.send_approved': 'ludy.engage.write',
    'crm.booking.move_approved': 'ludy.engage.write',
    'crm.booking.cancel_approved': 'ludy.engage.write',
    'social.post.submit_approved': 'ludy.engage.write',
    'social.variant.schedule_approved': 'ludy.engage.write',
    'ads.launch.stop_approved': 'ludy.ads.draft',
    'ads.pause_all_approved': 'ludy.ads.draft',
    'ads.object.pause_approved': 'ludy.ads.draft',
    'ads.object.archive_approved': 'ludy.ads.draft',
    'ads.budget.lower_approved': 'ludy.ads.draft',
    'ads.schedule.shorten_approved': 'ludy.ads.draft',
    // Step 1 of 2 for #4181: the twin that cancels a queued raise of a running ad; the change that adds it is the next PR.
    'ads.manage.cancel_approved': 'ludy.ads.draft',
    // Step 1 of 2 for #4148: the twin that creates a team task linked to a thread, run as the approver; the change that adds it is the next PR.
    'kernel.conversation.follow_up_approved': 'ludy.engage.write',
    // #6441 (#6535): the twin that schedules an approved Email campaign to send, run as the approver.
    'email.campaign.schedule_approved': 'ludy.engage.write',
    // #6576: the twin that books a meeting for a known contact on an event type, run as the approver once approved.
    'crm.booking.create_approved': 'ludy.engage.write',
    // #6820: the twin that records a customer's acceptance of a quote, citing the customer's message; it runs only from an approved proposal, as the approver.
    'crm.quote.accept_approved': 'ludy.engage.write',
    // #6829: the twin that sends a one-off Zalo ZNS booking reminder from the org's approved template within the monthly cap; it runs only from an approved proposal, as the approver.
    'crm.booking.zns_remind_approved': 'ludy.engage.write',
    // #6823: the twin that creates a GHN shipment from a confirmed sales order with the quoted fee shown on the approval card; it runs only from an approved proposal, as the approver.
    'crm.order.shipment_create_approved': 'ludy.engage.write',
    // #8176: proposal-only twins that record sales order delivery (delivery only, no stock move or COD posting) or cancel an order, run as the approver once approved.
    'crm.sales_order.deliver_approved': 'ludy.engage.write',
    'crm.sales_order.cancel_approved': 'ludy.engage.write',
    // #8178: proposal-only twin that sends a one-off Zalo ZNS order notice (order_confirmed, order_shipped, order_delivered) from the org's approved template within the shared monthly VND cap; it runs only from an approved proposal, as the approver.
    'crm.order.zns_notify_approved': 'ludy.engage.write',
    // #8182 (graduated from PROPOSALS_PENDING): the twin that sends an approved Zalo OA follower broadcast within the owner-set monthly VND cap and 7-day per-OA cooldown; it runs only from an approved proposal, as the approver.
    'kernel.zalo.broadcast_send_approved': 'ludy.engage.write',
    // #8177: the pack-level twin that applies an approved occasion campaign pack (the label on draft or queued posts, calendar notes, ideas) in one approval; it runs only from an approved proposal, as the approver.
    'social.occasion.pack_apply_approved': 'ludy.engage.write',
    // #8183 (graduated from PROPOSALS_PENDING): the twin that sends the fixed Zalo OA share-info card (owner-configured title/subtitle, never AI text) inside the active 48h free reply window; it runs only from an approved proposal, as the approver.
    'kernel.conversation.request_info_approved': 'ludy.engage.write',
    // #8185 (graduated from PROPOSALS_PENDING): the twin that queues one rebook invite email for a no-show or cancelled booking; it runs only from an approved proposal, as the approver.
    'crm.booking.rebook_invite_approved': 'ludy.engage.write',
    // #8207 (graduated from PROPOSALS_PENDING): the twin that creates a booking event type (default 30-minute type for a one-person shop, hosted by the approving owner or admin); it runs only from an approved proposal, as the approver.
    'crm.event_type.create_approved': 'ludy.engage.write',
    // #8187 (graduated from PROPOSALS_PENDING): the twin that queues one double opt-in invitation email for a chat contact (basis `double_opt_in` only, subscription stays `pending` until confirmed); it runs only from an approved proposal, as the approver.
    'email.contact.invite_approved': 'ludy.engage.write',
    // #8311 (graduated from PROPOSALS_PENDING): proposal-only twin for Dy to propose filling a missing contact email or phone from an Inbox thread (including unlinked or AI-linked threads), verified against thread evidence and confirmed by a person in one click.
    'kernel.party.fill_contact_approved': 'ludy.engage.write',
    // #9795 (Step 0): proposal-only twin that sends one fixed approved WhatsApp Business outbound template notice (booking_confirmation, booking_reminder, order_confirmation, payment_receipt) within the monthly VND cap and proven PDPL consent; runs only from an approved proposal, as the approver.
    'crm.whatsapp.template_send_approved': 'ludy.engage.write',
    // #10763 (Step 0): proposal-only twins for Uy and external AI agents to propose a new draft drip sequence (status = draft, ai_drafted = true, approved_content_hash = NULL) or an emergency pause of an active sequence or scheduled/sending campaign; runs only from an approved proposal, as the approver.
    'email.sequence.create_approved': 'ludy.engage.write',
    'email.sequence.pause_approved': 'ludy.engage.write',
    'email.campaign.pause_approved': 'ludy.engage.write',
    // #12121 (graduated from Step 0 #12139): proposal-only twin for Dy to propose creating a direct Sales Order from an Inbox conversation (without a quote); runs only from an approved proposal, as the approver.
    'crm.sales_order.create_direct_approved': 'ludy.engage.write',
    // #12122 (Wave D2, graduated from Step 0 #12140): proposal-only twin for Dy to propose filling CRM custom field values on a contact, company, or deal with source citations; runs only from an approved proposal, as the approver, and never silently overwrites human-verified values.
    'crm.custom_field.fill_approved': 'ludy.engage.write',
    // #12303 (Wave E1, graduated from Step 0 #12323): proposal-only twin for Dy to propose sending a confirmed unpaid Sales Order's public tracking/payment link and VietQR reminder to the customer in Inbox; runs only from an approved proposal, as the approver.
    'crm.sales_order.send_payment_link_approved': 'ludy.engage.write',
    // #12388 (Wave F2, Step 0): proposal-only twin for Dy to propose sending one deposit payment reminder email for a booking awaiting deposit hold; runs only from an approved proposal, as the approver.
    'crm.booking.send_deposit_reminder_approved': 'ludy.engage.write',
    // #12504 (Wave G1, graduated from Step 0 #12533): proposal-only twin for Dy to propose confirming a pending self-service landing-page Sales Order; runs only from an approved proposal, as the approver, and never auto-posts ledger, invoice, or stock.
    'crm.sales_order.confirm_approved': 'ludy.engage.write',
    // #12506 (Wave G2, Step 0): proposal-only twin for Dy to propose sending a grounded prepaid service package renewal reminder/offer for a low-session or expiring pack; runs only from an approved proposal, as the approver.
    'crm.service_pack.send_renewal_approved': 'ludy.engage.write',
    // #12628 (Wave H2, graduated from Step 0 #12646): proposal-only twin for Dy to propose sending a grounded waitlist seat-offer message to the next waitlisted attendee after a cancellation opening; runs only from an approved proposal, as the approver.
    'crm.group_session.send_waitlist_offer_approved': 'ludy.engage.write',
    // #12629 (Wave H3, Step 0): proposal-only twin for Dy to propose sending a grounded gift card or store credit expiry reminder before expiration; runs only from an approved proposal, as the approver.
    'crm.gift_card.send_expiry_reminder_approved': 'ludy.engage.write',
    // #12847 (Wave I3, Step 0): proposal-only twin for Dy to propose sending a grounded monthly CTV/KOC commission settlement summary message; runs only from an approved proposal, as the approver.
    'crm.affiliate.send_settlement_notice_approved': 'ludy.engage.write',
    // #12846 (Wave I2, graduated from Step 0 #12856): proposal-only twin for Dy to propose sending a grounded 1-to-1 birthday perk or consumable reorder reminder with optional single-use voucher and /p/<slug> checkout link; runs only from an approved proposal, as the approver.
    'crm.lifecycle.send_reminder_approved': 'ludy.engage.write',
    // #12849 (Wave I5, graduated from Step 0 #12884): proposal-only twin for Dy to propose sending a back-in-stock notice to one opted-in restock waitlist contact (R2: runs only from an approved proposal, as the approver).
    'crm.restock_waitlist.send_notice_approved': 'ludy.engage.write',
    // #13108 (Wave J1, graduated from Step 0 #13117): proposal-only twin for Uy to propose pausing/resuming a degraded outbound Ad Conversions API destination or updating its conversion milestone triggers (R2: runs only from an approved proposal, as the approver).
    'ads.conversion.destination_action_approved': 'ludy.ads.draft',
  };
  it('has only the proposal-only twins of the Engage commands (E4) as commands a grant reaches as a proposal, each R2, access proposal, under its scope', () => {
    const proposing = commands.filter((c) => (c as { mcp?: { mode?: string } }).mcp?.mode === 'proposal');
    expect(proposing.filter((c) => !Object.hasOwn(PROPOSALS, c.name)).map((c) => c.name)).toEqual([]);
    for (const c of proposing) {
      // Exactly the scope and the mode, nothing more (a command that runs for a grant carries the scope alone).
      expect((c as { mcp: unknown }).mcp, c.name).toStrictEqual({ scope: PROPOSALS[c.name], mode: 'proposal' });
      expect([c.risk, c.access], c.name).toEqual(['R2', 'proposal']);
      expect(c.permission, c.name).toBeUndefined();
      expect(c.extension, c.name).toBeUndefined();
      expect(c.agent, c.name).toBeUndefined();
      expect(c.memberVy, c.name).toBeUndefined();
      expect(c.bootstrap, c.name).toBeUndefined();
      expect(c.sealedInput, c.name).toBeUndefined();
      expect((c as { sensitive?: unknown }).sensitive, c.name).toBeUndefined();
    }
  });

  // Server-prepared R3 MCP proposal commands (Wave K3, #13208, graduated from Step 0 #13218): `ads.campaign.launch` under `ludy.ads.draft`.
  // Unlike raw `mode: 'proposal'` twins, a `prepared_proposal` command never accepts client/AI-supplied spend or plan fields: `kernel.mcp.propose`
  // runs its server-side preparer (`ads.campaign.prepare_launch`) to compute and lock `maxSpend`, `planHash`, `legalEntityId`, write switches,
  // and spend caps exclusively server-side on a pending tainted R3 human-approval proposal.
  const PREPARED_PROPOSALS: Record<string, string> = {
    'ads.campaign.launch': 'ludy.ads.draft',
  };
  it('pins the exact commands that declare mode prepared_proposal (Wave K3, #13208), each R3 financial, access proposal, with a proposalKind, under its scope', () => {
    const prepared = commands.filter((c) => (c as { mcp?: { mode?: string } }).mcp?.mode === 'prepared_proposal');
    expect(prepared.map((c) => c.name).sort()).toStrictEqual(Object.keys(PREPARED_PROPOSALS).sort());
    for (const c of prepared) {
      expect((c as { mcp: unknown }).mcp, c.name).toStrictEqual({ scope: PREPARED_PROPOSALS[c.name], mode: 'prepared_proposal' });
      expect([c.risk, c.sideEffect, c.access], c.name).toEqual(['R3', 'financial', 'proposal']);
      expect(typeof c.proposalKind === 'string' && c.proposalKind.length > 0, c.name).toBe(true);
      expect(c.permission, c.name).toBeUndefined();
      expect(c.extension, c.name).toBeUndefined();
      expect(c.agent, c.name).toBeUndefined();
      expect(c.memberVy, c.name).toBeUndefined();
      expect(c.bootstrap, c.name).toBeUndefined();
      expect(c.sealedInput, c.name).toBeUndefined();
      expect((c as { sensitive?: unknown }).sensitive, c.name).toBeUndefined();
    }
  });

  it('pins the queries that carry `mcp`, and none is sensitive, streamed, role-less or open to member mode or an extension token', () => {
    const carrying = queries.filter((q) => (q as { mcp?: unknown }).mcp !== undefined);
    const names = carrying.map((q) => `${q.name}:${(q as { mcp: { scope: string } }).mcp.scope}`).sort();
    expect(names.filter((n) => !SIGNALS.includes(n) && !FINANCE_READS.includes(n) && !SIGN_READS.includes(n) && !SOCIAL_READS.includes(n) && !EMAIL_READS.includes(n) && !ADS_READS.includes(n) && !CRM_READS.includes(n) && !PROPOSAL_READS.includes(n) && !KERNEL_WAKE_READS_PENDING.includes(n) && !KERNEL_READS_PENDING.includes(n) && !MEMBER_PRIVATE_READS.includes(n) && !HR_READS.includes(n))).toStrictEqual([...REACHABLE].sort());
    for (const q of carrying) {
      expect(Array.isArray(q.access), q.name).toBe(true);
      expect(q.sensitive === true, q.name).toBe(false);
      expect(q.stream === true, q.name).toBe(false);
      expect(q.memberVy, q.name).toBeUndefined();
      expect(q.extension, q.name).toBeUndefined();
      // Member-private data (ADR-0049, ADR-0037): no screen notes query, member Vy result/memory, or inbox/conversation screen query ever carries `mcp`. Only the narrow metadata-only `notes.mcp.my_notes` (reading `ludy_notes.note_meta`, never note body, strictly under `ludy.member.read`) may carry `mcp` under the `notes.` prefix.
      const disallowedNotes = q.name.startsWith('notes.') && q.name !== 'notes.mcp.my_notes';
      expect(disallowedNotes || q.name.startsWith('kernel.member_vy.') || q.name.startsWith('kernel.inbox') || q.name.startsWith('kernel.conversation.'), q.name).toBe(false);
      if (q.name === 'notes.mcp.my_notes') expect((q as { mcp: { scope: string } }).mcp.scope, q.name).toBe('ludy.member.read');
      if (q.name === 'ads.mcp.conversions_health' || q.name === 'ads.wake.autoboost_refusals' || q.name === 'ads.wake.autopilot' || q.name === 'crm.mcp.affiliates' || q.name === 'crm.mcp.custom_fields' || q.name === 'crm.mcp.deal_context' || q.name === 'crm.mcp.dossier_get' || q.name === 'crm.mcp.feedback_list' || q.name === 'crm.mcp.gift_cards' || q.name === 'crm.mcp.group_sessions' || q.name === 'crm.mcp.help_articles' || q.name === 'crm.mcp.items_list' || q.name === 'crm.mcp.lifecycle_due' || q.name === 'crm.mcp.loyalty_status' || q.name === 'crm.mcp.order_milestones' || q.name === 'crm.mcp.order_return_claims' || q.name === 'crm.mcp.referral_status' || q.name === 'crm.mcp.rep_style_get' || q.name === 'crm.mcp.restock_waitlist' || q.name === 'crm.mcp.service_packs' || q.name === 'crm.mcp.whatsapp_template_status' || q.name === 'crm.mcp.zns_status' || q.name === 'crm.wake.affiliates' || q.name === 'crm.wake.csat_low' || q.name === 'crm.wake.gift_cards' || q.name === 'crm.wake.group_sessions' || q.name === 'crm.wake.lifecycle_due' || q.name === 'crm.wake.loyalty' || q.name === 'crm.wake.order_milestones' || q.name === 'crm.wake.order_return_claims' || q.name === 'crm.wake.referral_rewards' || q.name === 'crm.wake.self_service_orders' || q.name === 'crm.wake.review_asks' || q.name === 'crm.wake.due_back' || q.name === 'crm.wake.referrals' || q.name === 'crm.wake.restock_waitlist' || q.name === 'crm.wake.service_packs' || q.name === 'crm.wake.zns_unknown' || q.name === 'hr.mcp.journey_gaps' || q.name === 'hr.mcp.lifecycle_alerts' || q.name === 'hr.mcp.pending_approvals' || q.name === 'kernel.mcp.comment_automation' || q.name === 'kernel.mcp.conversation_context' || q.name === 'kernel.mcp.proposals' || q.name === 'kernel.mcp.review_links' || q.name === 'kernel.mcp.signals_unanswered' || q.name === 'kernel.mcp.tasks' || q.name === 'kernel.mcp.today' || q.name === 'kernel.mcp.zalo_audience' || q.name === 'kernel.wake.comment_leads' || q.name === 'finance.mcp.marketplace_order' || q.name === 'finance.mcp.stock_items' || q.name === 'social.mcp.campaigns' || q.name === 'social.wake.occasions' || q.name === 'kernel.wake.contact_shares' || q.name === 'email.wake.facts' || q.name === 'email.mcp.sequences' || q.name === 'email.mcp.api_messages') expect(q.access, q.name).toEqual(['owner', 'admin']);
    }
  });

  it('refuses at register() a command that declares `mcp`, and a query that is sensitive or open to member mode with it', () => {
    const base = { name: 'kernel.test.x', input: z.strictObject({}), risk: 'R1', sideEffect: 'internal', access: ['owner'] };
    const rt = new Runtime({} as never, { manifests: TEST_MANIFESTS });
    // A command may declare only a write scope, and only as the narrow kind the sealed write context runs; a read scope on a command, and a write scope on a query, are refused.
    expect(() => rt.register({ commands: [{ ...base, mcp: { scope: 'ludy.read' }, handler: async () => ({}) } as never], queries: [] })).toThrow(/scope/);
    const draft = { ...base, access: ['owner', 'admin'], mcp: { scope: 'ludy.social.draft' }, handler: async () => ({}) };
    expect(() => new Runtime({} as never, { manifests: TEST_MANIFESTS }).register({ commands: [draft as never], queries: [] })).not.toThrow();
    for (const bad of [{ risk: 'R2', sideEffect: 'external' }, { access: ['owner', 'member'] }, { access: ['member'] }, { access: [] }, { access: 'system' }, { sensitive: true }, { permission: 'finance.post' }, { extension: { scope: 'meetings.record' } }, { mcp: { scope: 'ludy.social.write' } }]) {
      expect(() => new Runtime({} as never, { manifests: TEST_MANIFESTS }).register({ commands: [{ ...draft, ...bad } as never], queries: [] }), JSON.stringify(bad)).toThrow();
    }
    expect(() => new Runtime({} as never, { manifests: TEST_MANIFESTS }).register({ commands: [], queries: [{ name: 'kernel.test.w', input: z.strictObject({}), access: ['owner'], mcp: { scope: 'ludy.social.draft' }, handler: async () => ({}) } as never] })).toThrow(/scope/);
    const q = { name: 'kernel.test.q', input: z.strictObject({}), access: ['owner'], mcp: { scope: 'ludy.read' }, handler: async () => ({}) };
    expect(() => new Runtime({} as never, { manifests: TEST_MANIFESTS }).register({ commands: [], queries: [{ ...q, sensitive: true } as never] })).toThrow(/MCP grant/);
    expect(() => new Runtime({} as never, { manifests: TEST_MANIFESTS }).register({ commands: [], queries: [{ ...q, memberVy: { reads: [] }, name: 'kernel.member_vy.q' } as never] })).toThrow(/MCP grant/);
    expect(() => new Runtime({} as never, { manifests: TEST_MANIFESTS }).register({ commands: [], queries: [{ ...q, mcp: { scope: 'ludy.write' } } as never] })).toThrow(/scope/);
  });
});

suite('an MCP grant past the HTTP edge: scope, standing and storage (#2975)', () => {
  const dbName = `ludy_test_mcp_scope_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  const runtimeQueries = [...kernelQueries({ inboundDomain: 'in.test' }), ...crmQueries, ...financeQueries, ...meetingsQueries, ...signQueries, ...socialQueries];
  let orgA = '';
  let orgB = '';
  const users = { ownerA: '', adminA: '', memberA: '', ownerB: '' };

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const mcp = (userId: string, grantId: string, scopes: readonly string[] = ['ludy.read']): UserActor => ({ type: 'user', userId, aal: 'aal1', mcp: { grantId, clientId: 'client-1', clientName: 'Test client', scopes } });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function insertGrant(orgId: string, userId: string, extra = '') {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read'], $4, now() ${extra}, now() ${extra} + interval '30 days', $3)`,
        [orgId, id, userId, `oauth-${id}`, `client-${id}`],
      ),
    );
    return id;
  }

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    const pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    // No session source: a grant's standing is checked whatever the deployment's session mode.
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...meetingsCommands, ...signCommands],
      queries: runtimeQueries,
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-scope', subject: key, email: `${key}@mcp-scope.test`, name: null });
    }
    orgA = (await createOrg(runtime, browser(users.ownerA), 'Org A')).orgId;
    orgB = (await createOrg(runtime, browser(users.ownerB), 'Org B')).orgId;
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.adminA, users.memberA]));
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('runs a query that declares the scope, as the consenting user, and no other', async () => {
    const grant = await insertGrant(orgA, users.ownerA);
    const about = await runtime.query<{ orgName: string; clientName: string }>('kernel.mcp.about', {}, { actor: mcp(users.ownerA, grant), orgId: orgA });
    expect(about).toMatchObject({ orgName: 'Org A', clientName: 'Test client' });
    // Every other registered query that takes an empty input is closed (rule mcp_scope), whoever the user is and whatever their role: the check precedes the role check.
    const registered = runtimeQueries.map((q) => q.name);
    const closed = queries.filter((q) => registered.includes(q.name) && (q as { mcp?: unknown }).mcp === undefined && q.input.safeParse({}).success && q.stream !== true);
    expect(closed.length).toBeGreaterThan(20);
    for (const q of closed) {
      const error = await refusal(runtime.query(q.name, {}, { actor: mcp(users.ownerA, grant), orgId: orgA }));
      expect(error.code, q.name).toBe('FORBIDDEN');
      expect(error.details, q.name).toMatchObject({ rule: 'mcp_scope' });
    }
    // A grant without the scope reaches nothing, not even the query that declares it.
    expect((await refusal(runtime.query('kernel.mcp.about', {}, { actor: mcp(users.ownerA, grant, []), orgId: orgA }))).details).toMatchObject({ rule: 'mcp_scope' });
    // #8182: once `kernel.mcp.zalo_audience` is registered, pin that a company grant of an owner/admin succeeds while a member-bound grant of the same owner (holding `ludy.read`) and a browser session are both refused.
    if (queries.some((q) => q.name === 'kernel.mcp.zalo_audience')) {
      await expect(runtime.query('kernel.mcp.zalo_audience', {}, { actor: mcp(users.ownerA, grant), orgId: orgA })).resolves.toBeDefined();
      const memberGrant = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $5, 'Member client', 'client.example.com', ARRAY['ludy.read'], $4, now(), now() + interval '30 days', $3, 'member', $3)`,
          [orgA, memberGrant, users.ownerA, `oauth-${memberGrant}`, `client-${memberGrant}`],
        ),
      );
      const memberActor: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1', mcp: { grantId: memberGrant, clientId: `client-${memberGrant}`, clientName: 'Member client', scopes: ['ludy.read'], kind: 'member' } };
      expect((await refusal(runtime.query('kernel.mcp.zalo_audience', {}, { actor: memberActor, orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('kernel.mcp.zalo_audience', {}, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);
    }
    // #8186: pin that a company grant of the owner reads finance.mcp.marketplace_order while the same owner's member-bound grant and browser session are refused 403.
    {
      const orderId = randomUUID();
      const orderNo = `TT-${randomUUID().slice(0, 12)}`;
      const memberGrant = randomUUID();
      await admin(async (c) => {
        await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
          [orgA, memberGrant, users.ownerA, `client-member-${memberGrant}`, `oauth-member-${memberGrant}`],
        );
        await c.query(`INSERT INTO ludy_finance.channel_order (org_id, id, platform, order_no) VALUES ($1, $2, 'tiktok_shop', $3)`, [orgA, orderId, orderNo]);
        await c.query(`INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, item_name, quantity, stage) VALUES ($1, $2, 'SKU-1', 'Sản phẩm thử', 1, 'placed')`, [orgA, orderId]);
      });
      try {
        const companyGrant: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1', mcp: { grantId: grant, clientId: 'client-1', clientName: 'Test client', scopes: ['ludy.read'], kind: 'company' } };
        const memberOwner: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1', mcp: { grantId: memberGrant, clientId: `client-member-${memberGrant}`, clientName: 'Test client', scopes: ['ludy.read'], kind: 'member' } };
        await expect(runtime.query('finance.mcp.marketplace_order', { platform: 'tiktok_shop', orderNo }, { actor: companyGrant, orgId: orgA })).resolves.toBeDefined();
        expect((await refusal(runtime.query('finance.mcp.marketplace_order', { platform: 'tiktok_shop', orderNo }, { actor: memberOwner, orgId: orgA }))).status).toBe(403);
        expect((await refusal(runtime.query('finance.mcp.marketplace_order', { platform: 'tiktok_shop', orderNo }, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);
      } finally {
        await admin(async (c) => {
          await c.query(`DELETE FROM ludy_finance.channel_order_line WHERE org_id = $1 AND order_id = $2`, [orgA, orderId]);
          await c.query(`DELETE FROM ludy_finance.channel_order WHERE org_id = $1 AND id = $2`, [orgA, orderId]);
          await c.query(`DELETE FROM ludy_kernel.agent_grant WHERE org_id = $1 AND id = $2`, [orgA, memberGrant]);
          await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [orgA]);
        });
      }
    }
    // Step 1 (#8318, graduated from #8377): pin that a company grant of the owner reads the org's switched-off occasions while the same owner's member-bound grant and browser sessions (owner and member) are refused 403.
    {
      const memberGrant = randomUUID();
      await admin(async (c) => {
        await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
        await c.query(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
           VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
          [orgA, memberGrant, users.ownerA, `client-member-${memberGrant}`, `oauth-member-${memberGrant}`],
        );
      });
      try {
        const companyGrant: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1', mcp: { grantId: grant, clientId: 'client-1', clientName: 'Test client', scopes: ['ludy.read'], kind: 'company' } };
        const memberOwner: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal1', mcp: { grantId: memberGrant, clientId: `client-member-${memberGrant}`, clientName: 'Test client', scopes: ['ludy.read'], kind: 'member' } };
        await expect(runtime.query('social.wake.occasions', {}, { actor: companyGrant, orgId: orgA })).resolves.toBeDefined();
        expect((await refusal(runtime.query('social.wake.occasions', {}, { actor: memberOwner, orgId: orgA }))).status).toBe(403);
        expect((await refusal(runtime.query('social.wake.occasions', {}, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);
        expect((await refusal(runtime.query('social.wake.occasions', {}, { actor: browser(users.memberA), orgId: orgA }))).status).toBe(403);
      } finally {
        await admin(async (c) => {
          await c.query(`DELETE FROM ludy_kernel.agent_grant WHERE org_id = $1 AND id = $2`, [orgA, memberGrant]);
          await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [orgA]);
        });
      }
    }
  });

  it('runs no command, whatever the command declares', async () => {
    const grant = await insertGrant(orgA, users.ownerA);
    const inputs: Record<string, unknown> = {
      'kernel.mcp.grant.revoke': { grantId: randomUUID() },
      'kernel.mcp.grant.approve': { clientId: 'c', clientName: 'c', clientHost: 'c.example.com', scopes: ['ludy.read'], oauthGrantId: 'g' },
      'kernel.extension.token.revoke': { tokenId: randomUUID() },
    };
    for (const [name, input] of Object.entries(inputs)) {
      const error = await refusal(runtime.execute(name, input, { actor: mcp(users.ownerA, grant), orgId: orgA }));
      expect(error.code, name).toBe('FORBIDDEN');
      expect(error.details, name).toMatchObject({ rule: 'mcp_scope' });
    }
    // And it cannot write by a read: the query runs in a read-only transaction (a write through it fails at the database).
    expect(await admin((c) => c.query(`SELECT count(*)::int AS n FROM ludy_kernel.agent_grant WHERE org_id = $1 AND revoked_at IS NOT NULL`, [orgA]).then((r) => r.rows[0].n))).toBe(0);
  });

  it('refuses the very next call when the grant is revoked, expired or for another org or user', async () => {
    const grant = await insertGrant(orgA, users.ownerA);
    const call = (actor: UserActor, orgId = orgA) => runtime.query('kernel.mcp.about', {}, { actor, orgId });
    await call(mcp(users.ownerA, grant));
    // Another org's id, another user's id: 401, as for an unknown grant.
    // Each call starts when its turn comes: a rejected promise nobody awaits yet is an unhandled rejection.
    for (const refused of [() => call(mcp(users.ownerA, grant), orgB), () => call(mcp(users.adminA, grant)), () => call(mcp(users.ownerA, randomUUID()))]) {
      const error = await refusal(refused());
      expect(error.status).toBe(401);
      expect(error.code).toBe('MCP_GRANT_INVALID');
    }
    await admin((c) => c.query(`UPDATE ludy_kernel.agent_grant SET expires_at = now() - interval '1 second' WHERE id = $1 AND false`, [grant]));
    await admin((c) => c.query(`UPDATE ludy_kernel.agent_grant SET revoked_at = now() WHERE id = $1`, [grant]));
    expect((await refusal(call(mcp(users.ownerA, grant)))).status).toBe(401);
    const expired = await insertGrant(orgA, users.ownerA, '- interval \'31 days\'');
    expect((await refusal(call(mcp(users.ownerA, expired)))).status).toBe(401);
  });

  it('refuses the very next call when the consenting user is no longer an owner or admin, was removed or disabled, or the org is stopped', async () => {
    const call = (actor: UserActor) => runtime.query('kernel.mcp.about', {}, { actor, orgId: orgA });
    let grant = await insertGrant(orgA, users.adminA);
    await call(mcp(users.adminA, grant));
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [orgA, users.adminA]));
    expect((await refusal(call(mcp(users.adminA, grant)))).code).toBe('MCP_GRANT_INVALID');
    // The end is for good: restoring the role does not revive the grant (a trigger revoked it when the role dropped), and a new consent is needed.
    await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [orgA, users.adminA]));
    expect((await refusal(call(mcp(users.adminA, grant)))).code).toBe('MCP_GRANT_INVALID');
    expect(await admin((c) => c.query(`SELECT revoked_at FROM ludy_kernel.agent_grant WHERE id = $1`, [grant]).then((r) => r.rows[0].revoked_at))).not.toBeNull();
    grant = await insertGrant(orgA, users.adminA);
    await call(mcp(users.adminA, grant));
    // A member (never an owner or admin) cannot hold a grant: it is refused even when a row exists for them.
    const memberGrant = await insertGrant(orgA, users.memberA);
    expect((await refusal(call(mcp(users.memberA, memberGrant)))).code).toBe('MCP_GRANT_INVALID');
    // Disabled user.
    await admin((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [users.adminA]));
    expect((await refusal(call(mcp(users.adminA, grant)))).code).toBe('MCP_GRANT_INVALID');
    await admin((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [users.adminA]));
    // Re-enabling does not revive it either.
    expect((await refusal(call(mcp(users.adminA, grant)))).code).toBe('MCP_GRANT_INVALID');
    grant = await insertGrant(orgA, users.adminA);
    // Removed.
    await call(mcp(users.adminA, grant));
    await admin((c) => c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [orgA, users.adminA]));
    expect((await refusal(call(mcp(users.adminA, grant)))).code).toBe('MCP_GRANT_INVALID');
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgA, users.adminA]));
    // Re-adding does not revive the grant (the membership is newer than the grant).
    expect((await refusal(call(mcp(users.adminA, grant)))).code).toBe('MCP_GRANT_INVALID');
    // The org's "Dung AI" and the deployment's AI switch.
    const ownerGrant = await insertGrant(orgA, users.ownerA);
    await call(mcp(users.ownerA, ownerGrant));
    await admin((c) => c.query(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'org', '*', $2)`, [orgA, users.ownerA]));
    expect((await refusal(call(mcp(users.ownerA, ownerGrant)))).code).toBe('MCP_GRANT_INVALID');
    await admin((c) => c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND released_at IS NULL`, [orgA]));
    await call(mcp(users.ownerA, ownerGrant));
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'test', 'test')`));
    expect((await refusal(call(mcp(users.ownerA, ownerGrant)))).code).toBe('MCP_GRANT_INVALID');
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'test', 'test')`));
    await call(mcp(users.ownerA, ownerGrant));
  });

  it('refuses a grant used with no org', async () => {
    const grant = await insertGrant(orgA, users.ownerA);
    const error = await refusal(runtime.orgless(async () => runtime.execute('kernel.mcp.grant.revoke', { grantId: grant }, { actor: mcp(users.ownerA, grant), orgId: orgA })));
    expect(error.code).toBe('FORBIDDEN');
  });

  it('keeps kernel.wake.contact_shares strictly to company grants of owners/admins, refusing owner member-bound grants and browser sessions (#8183)', async () => {
    if (!queries.some((q) => q.name === 'kernel.wake.contact_shares')) return;
    const companyGrant = await insertGrant(orgA, users.ownerA);
    const memberGrantId = randomUUID();
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
        [orgA, memberGrantId, users.ownerA, `client-member-${memberGrantId}`, `oauth-member-${memberGrantId}`],
      );
    });
    try {
      await expect(runtime.query('kernel.wake.contact_shares', {}, { actor: mcp(users.ownerA, companyGrant), orgId: orgA })).resolves.toBeDefined();
      const memberActor: UserActor = {
        type: 'user',
        userId: users.ownerA,
        aal: 'aal1',
        mcp: { grantId: memberGrantId, clientId: `client-member-${memberGrantId}`, clientName: 'Test client', scopes: ['ludy.read'], kind: 'member' },
      };
      expect((await refusal(runtime.query('kernel.wake.contact_shares', {}, { actor: memberActor, orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('kernel.wake.contact_shares', {}, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);
    } finally {
      await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [orgA]));
    }
  });

  it('pins crm.mcp.deal_context and kernel.mcp.conversation_context to company grants with ludy.engage.write, tainted scrubbing, and cross-org/secret isolation (#9313)', async () => {
    const readOnlyGrant = await insertGrant(orgA, users.ownerA);
    const engageGrant = randomUUID();
    const memberGrant = randomUUID();
    const partyA = randomUUID();
    const stageA = randomUUID();
    const dealA = randomUUID();
    const connA = randomUUID();
    const convA = randomUUID();
    const bundleA = randomUUID();
    const partyB = randomUUID();
    const stageB = randomUUID();
    const dealB = randomUUID();
    const connB = randomUUID();
    const convB = randomUUID();
    const secretNote = 'SECRET-INTERNAL-NOTE-9313';
    const secretDraft = 'SECRET-INTERNAL-DRAFT-9313';

    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Engage client', 'client.example.com', ARRAY['ludy.read', 'ludy.engage.write'], $5, now(), now() + interval '30 days', $3, 'company')`,
        [orgA, engageGrant, users.ownerA, `client-engage-${engageGrant}`, `oauth-engage-${engageGrant}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $4, 'Member read client', 'client.example.com', ARRAY['ludy.read', 'ludy.member.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
        [orgA, memberGrant, users.ownerA, `client-member-eng-${memberGrant}`, `oauth-member-eng-${memberGrant}`],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
         VALUES ($1, $2, 'person', $3, 'alice9313@example.test', 'user'), ($4, $5, 'person', 'Org B Party', 'bob9313@example.test', 'user')`,
        [orgA, partyA, 'Alice\r\n\u0007Control', orgB, partyB],
      );
      await c.query(
        `INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position)
         VALUES ($1, $2, $3, 'open', 1), ($4, $5, 'Stage B', 'open', 1)`,
        [orgA, stageA, 'Thương\u0007lượng', orgB, stageB],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'facebook_page', $3, 'Page A', $4), ($5, $6, 'facebook_page', $7, 'Page B', $8)`,
        [orgA, connA, `ext-a-${connA}`, users.ownerA, orgB, connB, `ext-b-${connB}`, users.ownerB],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, sender_unverified, subject, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, 'direct', $4, $5, false, $6, 1, now(), now()),
                ($7, $8, $9, 'direct', $10, $11, false, 'Org B Subject', 1, now(), now())`,
        [orgA, convA, connA, `th-a-${convA}`, partyA, 'Tiêu\r\n\u0007đề', orgB, convB, connB, `th-b-${convB}`, partyB],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, author_kind, body, sent_at, tainted)
         VALUES ($1, $2, $3, $4, 'direct', 1, 'in', 'contact', $5, now(), true)`,
        [orgA, randomUUID(), convA, connA, 'Chào shop\u0007\ncho mình hỏi giá'],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body)
         VALUES ($1, $2, $3, $4, $5)`,
        [orgA, randomUUID(), convA, users.ownerA, secretNote],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_draft (org_id, id, conversation_id, channel_connection_id, kind, basis_seq, source, state, body, written_at)
         VALUES ($1, $2, $3, $4, 'direct', 1, 'asked', 'live', $5, now())`,
        [orgA, randomUUID(), convA, connA, secretDraft],
      );
      await c.query(
        `INSERT INTO ludy_kernel.saved_reply (org_id, id, title, body, keywords, use_count, created_by)
         VALUES ($1, $2, $3, $4, ARRAY['hỏi\u0007giá']::text[], 3, $5)`,
        [orgA, randomUUID(), 'Bảng\r\n\u0007giá', 'Giá gói\u0007năm 2026', users.ownerA],
      );
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, amount, stage_id, sort_key, source_conversation_id, created_by)
         VALUES ($1, $2, $3, $4, 5000000, $5, 'A', $6, $7),
                ($8, $9, $10, 'Secret Org B Deal', 9000000, $11, 'A', $12, $13)`,
        [orgA, dealA, partyA, 'Deal\u0007\nChào hàng', stageA, convA, users.ownerA, orgB, dealB, partyB, stageB, convB, users.ownerB],
      );
      await c.query(
        `INSERT INTO ludy_crm.dy_action_bundle (
           org_id, id, deal_id, party_id, conversation_id, source_kind, source_id, source_occurred_at,
           origin, coworker, tainted, status, items, expires_at
         ) VALUES ($1, $2, $3, $4, $5, 'deal_inbound', $6, now(), 'builtin', 'sales', true, 'pending', $7::jsonb, now() + interval '7 days')`,
        [orgA, bundleA, dealA, partyA, convA, randomUUID(), JSON.stringify({ dealNote: { summary: 'Note', nextStep: null, dueOn: null }, replyDraft: null, proposedTask: null })],
      );
    });

    try {
      const engageActor: UserActor = {
        type: 'user',
        userId: users.ownerA,
        aal: 'aal1',
        mcp: { grantId: engageGrant, clientId: `client-engage-${engageGrant}`, clientName: 'Engage client', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
      };
      const memberActor: UserActor = {
        type: 'user',
        userId: users.ownerA,
        aal: 'aal1',
        mcp: { grantId: memberGrant, clientId: `client-member-eng-${memberGrant}`, clientName: 'Member read client', scopes: ['ludy.read', 'ludy.member.read'], kind: 'member' },
      };
      const memberSpoofedActor: UserActor = {
        type: 'user',
        userId: users.ownerA,
        aal: 'aal1',
        mcp: { grantId: memberGrant, clientId: `client-member-eng-${memberGrant}`, clientName: 'Member read client', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'member' },
      };

      // 403 refusals for read-only grant, member-bound grant (both valid and spoofed scopes), and browser session.
      expect((await refusal(runtime.query('crm.mcp.deal_context', { dealId: dealA }, { actor: mcp(users.ownerA, readOnlyGrant), orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('crm.mcp.deal_context', { dealId: dealA }, { actor: memberActor, orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('crm.mcp.deal_context', { dealId: dealA }, { actor: memberSpoofedActor, orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('crm.mcp.deal_context', { dealId: dealA }, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('kernel.mcp.conversation_context', { conversationId: convA }, { actor: mcp(users.ownerA, readOnlyGrant), orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('kernel.mcp.conversation_context', { conversationId: convA }, { actor: memberActor, orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('kernel.mcp.conversation_context', { conversationId: convA }, { actor: memberSpoofedActor, orgId: orgA }))).status).toBe(403);
      expect((await refusal(runtime.query('kernel.mcp.conversation_context', { conversationId: convA }, { actor: browser(users.ownerA), orgId: orgA }))).status).toBe(403);

      // Cross-org isolation: org A company grant cannot see org B deal or conversation.
      expect((await refusal(runtime.query('crm.mcp.deal_context', { dealId: dealB }, { actor: engageActor, orgId: orgA }))).status).toBe(404);
      expect((await refusal(runtime.query('kernel.mcp.conversation_context', { conversationId: convB }, { actor: engageActor, orgId: orgA }))).status).toBe(404);

      const dealCtx = await runtime.query<Record<string, unknown>>('crm.mcp.deal_context', { dealId: dealA }, { actor: engageActor, orgId: orgA });
      expect(dealCtx.tainted).toBe(true);
      expect(Array.isArray(dealCtx.publishedMeetings)).toBe(true);
      const dealText = JSON.stringify(dealCtx);
      expect(dealText).not.toContain('\\u0007');
      expect(dealText).not.toContain('\\r');
      expect(dealText).not.toContain('\\n');
      expect(dealText).not.toContain('Org B');
      expect((dealCtx.deal as Record<string, unknown>)?.title).toBe('Deal Chào hàng');
      expect((dealCtx.party as Record<string, unknown>)?.name).toBe('Alice Control');

      const convCtx = await runtime.query<Record<string, unknown>>('kernel.mcp.conversation_context', { conversationId: convA }, { actor: engageActor, orgId: orgA });
      expect(convCtx.tainted).toBe(true);
      expect(typeof convCtx.sourceSnapshotToken).toBe('string');
      expect(String(convCtx.sourceSnapshotToken)).toMatch(/^dy_snap_v1:[0-9a-f]{64}$/);
      const convText = JSON.stringify(convCtx);
      expect(convText).not.toContain(secretNote);
      expect(convText).not.toContain(secretDraft);
      expect(convText).not.toContain('Org B');
      expect(convText).not.toContain('\\u0007');
      expect(convText).not.toContain('\\r');
      expect((convCtx.openDeals as Array<Record<string, unknown>>)?.[0]?.title).toBe('Deal Chào hàng');
    } finally {
      await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [orgA]));
    }
  });

  it('names the grant and the client in every audit row of a refusal, never the person alone', async () => {
    const grant = await insertGrant(orgA, users.ownerA);
    await refusal(runtime.execute('kernel.org.set_approval_preset', { preset: 'x' }, { actor: mcp(users.ownerA, grant), orgId: orgA }));
    const rows = await admin((c) => c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail ->> 'mcpGrant' = $2`, [orgA, grant]));
    expect(rows.rowCount).toBeGreaterThan(0);
    expect(rows.rows[0].detail).toMatchObject({ mcpCall: true, mcpGrant: grant, mcpClient: 'client-1', mcpClientName: 'Test client' });
    // The org's audit log reads those rows as the AI app, never as the owner's own action (#2975).
    const log = await runtime.query<{ items: Array<{ command: string; via: { kind: string; clientName: string } | null }> }>('kernel.audit.list', {}, { actor: { type: 'user', userId: users.ownerA, aal: 'aal1' }, orgId: orgA });
    const viaRows = log.items.filter((i) => i.via !== null);
    expect(viaRows.length).toBeGreaterThan(0);
    for (const row of viaRows) expect(row.via).toEqual({ kind: 'mcp', clientName: 'Test client' });
  });

  it('lets the API login reach the grant tables and the authorization storage only through the definers, and the worker not at all', async () => {
    const app = createDbClient({ connectionString: appUrl }, dbIds);
    await app.connect();
    try {
      for (const table of ['ludy_kernel.agent_grant', 'ludy_kernel.oauth_record']) {
        await expect(app.query(`SELECT 1 FROM ${table} LIMIT 1`)).rejects.toMatchObject({ code: '42501' });
        await expect(app.query(`DELETE FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await app.end();
    }
    const functions = [
      'mcp_grant_approve(text, text, text, text[], text, timestamptz)',
      'mcp_grant_verify(uuid, text)',
      'mcp_grant_check(uuid, uuid, uuid)',
      'mcp_grant_for_oauth(text)',
      'mcp_call_audit(uuid, uuid, text, text, text)',
      'mcp_rows_charge(uuid, uuid, integer, integer)',
      'mcp_grant_list()',
      'mcp_grant_revoke(uuid)',
      'mcp_grant_standing(uuid, uuid, uuid)',
      'oauth_record_upsert(text, bytea, jsonb, text, text, timestamptz)',
      'oauth_record_find(text, bytea)',
      'oauth_record_find_by_uid(text, text)',
      'oauth_record_consume(text, bytea)',
      'oauth_record_destroy(text, bytea)',
      'oauth_record_revoke_by_grant(text)',
    ];
    for (const fn of functions) {
      const row = await admin((c) =>
        c.query<{ app: boolean; worker: boolean; tenant: boolean; pub: boolean }>(
          `SELECT has_function_privilege('ludy_app', 'ludy_kernel.${fn}', 'EXECUTE') AS app, has_function_privilege('ludy_worker', 'ludy_kernel.${fn}', 'EXECUTE') AS worker,
                  has_function_privilege('ludy_tenant', 'ludy_kernel.${fn}', 'EXECUTE') AS tenant, has_function_privilege('public', 'ludy_kernel.${fn}', 'EXECUTE') AS pub`,
        ),
      );
      expect(row.rows[0], fn).toEqual({ app: true, worker: false, tenant: false, pub: false });
    }
  });
});
