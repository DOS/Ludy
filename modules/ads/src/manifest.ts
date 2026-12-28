// SPDX-License-Identifier: AGPL-3.0-only
// The ads module's manifest (plan §5.2, #1588, #1599; ads plan docs/plan/ads.md section 7): the tables it owns and the
// class of every column. A migration that adds or drops a table or column of ludy_ads changes this list in the same PR;
// apps/kernel/test/manifest.db.test.ts checks it against the catalog. A column is internal unless the second argument of
// columns() classifies it. The module stores no personal data (plan section 9): the figures are aggregates, and the names
// of accounts and campaigns are text the owner typed on the platform, so internal.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const adsManifest = defineModule({
  id: 'ads',
  dependsOn: ['kernel'],
  tables: {
    ludy_ads: {
      // granted_by_hash: a keyed hash of the platform user who granted the connection, which the platform's deletion callback
      // finds the account by (plan section 9); never the platform's id of the person. write_granted_by_hash is the same for the
      // write connection (W0b), kept apart because a read link overwrites the first and the write app may not be the read app.
      ad_account: columns(
        [
          'org_id', 'id', 'legal_entity_id', 'channel_connection_id', 'provider', 'external_account_id', 'name', 'currency', 'time_zone', 'expense_account_code', 'result_kind',
          'backfill_from', 'settled_through', 'synced_through', 'last_requested_at', 'last_run_at', 'last_error_kind', 'next_run_at', 'created_by', 'created_at', 'updated_at', 'write_enabled', 'write_connection_id', 'optimization_snapshot',
        ],
        { granted_by_hash: 'sensitive', write_granted_by_hash: 'sensitive' },
      ),
      // The posts a rule dealt with, one row per post (exactly once): the post's id only, no words, and where its boost went (a launch, or a draft waiting for a person).
      ad_autoboost_post: columns(['org_id', 'id', 'rule_id', 'ad_account_id', 'legal_entity_id', 'post_id', 'outcome', 'draft_id', 'launch_id', 'amount', 'created_at', 'refusal']),
      // An automatic Boost rule of an ad account (W6, #6511): the values an approval froze (the month's cap, one boost's budget and days, the goal, the audience preset, the Page, what qualifies), the hash and the
      // approval that stamped them, and when it lapses. Ids, amounts, codes and dates only, in the account's legal entity.
      ad_autoboost_rule: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'enabled', 'currency', 'monthly_cap', 'daily_budget', 'days', 'objective', 'audience', 'page_connection_id', 'threshold', 'within_days',
        'rule_hash', 'proposal_id', 'approved_by', 'approved_at', 'expires_at', 'switched_off_by', 'switched_off_at', 'created_at', 'updated_at',
      ]),
      // Uy Autopilot autonomous non-increasing action and escalation log (Wave K4, #13209): ids, decimal spend delta, closed reason code, aggregate metrics snapshot, and optional Uy note (no customer PII).
      ad_autopilot_action: columns([
        'org_id', 'id', 'policy_id', 'ad_account_id', 'legal_entity_id', 'idempotency_key', 'action_kind', 'target_object_ids', 'spend_delta', 'reason_code', 'metrics_snapshot',
        'manage_change_ids', 'proposal_id', 'policy_hash', 'policy_proposal_id', 'ai_note', 'state', 'created_at', 'updated_at',
      ]),
      // Uy Autopilot standing guardrail policy per ad account (Wave K4, #13209): R3-approved caps, CPA/ROAS stop-loss thresholds, rebalance shift ceiling, and canonical policy hash.
      ad_autopilot_policy: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'weekly_cap', 'monthly_cap', 'currency', 'result_kind', 'target_cpa', 'target_roas', 'max_zero_result_spend',
        'auto_pause_enabled', 'auto_rebalance_enabled', 'max_shift_pct', 'status', 'paused_reason', 'policy_hash', 'proposal_id', 'approved_by', 'approved_at', 'expires_at',
        'created_at', 'updated_at',
      ]),
      // A campaign draft (W1, #2295): one campaign with its ad set and ad, in the account's legal entity. The names and texts are business text the
      // owner or the AI coworker wrote for an ad, never a customer's, so internal.
      ad_campaign_draft: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'bundle_id', 'name', 'objective', 'status', 'revision', 'daily_budget', 'start_on', 'end_on', 'targeting', 'link_url',
        'page_connection_id', 'source_post_id', 'media_file_id', 'variants', 'origin', 'ai_fields', 'max_spend', 'proposal_id', 'approved_at', 'created_by', 'updated_by',
        'created_at', 'updated_at',
      ]),
      // A member's request to the AI coworker for a campaign draft (W1b, #2295): the member's brief (their own words about what to promote, never a
      // customer's, so internal), the state and, when there is no draft, the code that says why.
      ad_campaign_request: columns(['org_id', 'id', 'ad_account_id', 'legal_entity_id', 'objective', 'brief', 'source_post_id', 'state', 'code', 'draft_id', 'requested_by', 'requested_at', 'settled_at']),
      // AI Creative Asset Studio visual + multi-variant copy assets (Wave K2, #13207): business marketing copy and file references, never customer personal data.
      ad_creative_asset: columns([
        'org_id', 'id', 'file_id', 'aspect_ratio', 'headline', 'primary_text', 'cta', 'copy_variants', 'prompt_summary', 'origin', 'status', 'style_profile_id', 'created_by', 'updated_by', 'created_at', 'updated_at',
      ]),
      // Async member request for AI or deterministic template creative generation (Wave K2, #13207): member's marketing brief and settlement state.
      ad_creative_request: columns([
        'org_id', 'id', 'objective', 'aspect_ratio', 'mode', 'brief', 'source_post_id', 'style_profile_id', 'state', 'code', 'asset_id', 'requested_by', 'requested_at', 'settled_at',
      ]),
      // The org's thresholds of the spend flags (#2378) and Uy Slice 2 optimization guardrails (#13467): org-wide, no legal entity; NULL is the default.
      ad_flag_setting: columns(['org_id', 'id', 'pace_min_days', 'day_factor', 'cpr_factor', 'cpr_min_results', 'cpr_min_history_days', 'optimization_guardrails', 'set_by', 'updated_at']),
      // Platform-issued monthly billing invoices per ad account (Ads slice D, #6735): ids, billing month, dates, amount, currency, optional PDF URL and stored file link.
      ad_invoice: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'external_invoice_id', 'month', 'issue_date', 'due_date', 'amount', 'currency', 'invoice_type', 'pdf_url', 'file_id', 'fetched_at',
      ]),
      // The launch ledger (W2-2, #2296): an approved plan's commitment against the caps and where its launch stands. Ids, amounts, dates and codes only,
      // never the plan's text (that stays in the draft and the proposal); in the account's legal entity.
      ad_launch: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'draft_id', 'proposal_id', 'plan_hash', 'tag', 'state', 'attempt', 'step', 'currency', 'daily_budget',
        'start_on', 'end_on', 'amount', 'commit_until', 'stop_reason', 'created_by', 'updated_by', 'created_at', 'updated_at', 'started_at', 'finished_at',
        // The wind-down of a stopped launch (W2-4a): when its objects were paused at the platform, the runs begun and when the next is due, and why Ludy gave up.
        'wound_down_at', 'wind_down_tries', 'wind_down_next_at', 'wind_down_code',
        // The person's request to run a launch that needs attention again (W2-4b): who asked and when; the launch job takes it with the move.
        'retry_requested_at', 'retry_requested_by',
        // The automatic Boost rule whose standing approval queued this launch (W6, #6511); null for a launch a person's own proposal approved.
        'autoboost_rule_id',
      ]),
      // The changes of a running ad (W4, #3835): what a person asked (pause, resume, archive, a lower or raised daily budget, a shorter or longer schedule) for a live launch's
      // campaign, ad set or ad, and where it stands. Ids, amounts, dates and codes only, never text; in the account's legal entity.
      ad_manage_change: columns([
        'org_id', 'id', 'seq', 'ad_account_id', 'legal_entity_id', 'launch_id', 'kind', 'slot', 'level', 'object_id', 'family', 'state', 'from_budget', 'to_budget',
        'from_end_on', 'to_end_on', 'proposal_id', 'code', 'settled_on', 'requested_by', 'created_at', 'updated_at', 'settled_at', 'autopilot_action_id',
      ]),
      // What a launch created at the platform (W2-3, #2296): the platform's ids of the campaign, ad set, creatives and ads, and the names sent (business text
      // that carries the launch's tag), in the account's legal entity. What the platform last reported about each (W2-4's sync) is a status and a reason.
      ad_object: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'launch_id', 'slot', 'level', 'external_id', 'name', 'configured_status', 'effective_status', 'review_reason',
        'last_seen_at', 'created_at', 'updated_at',
      ]),
      // The org's switches of running ads (ADR-0043, #2294): org-wide, no legal entity.
      ad_org_setting: columns(['org_id', 'id', 'write_enabled', 'launches_blocked', 'updated_by', 'updated_at']),
      // A spend cap of the org or of one ad account, a row per change (the history).
      ad_spend_cap: columns(['org_id', 'id', 'scope', 'ad_account_id', 'period', 'amount', 'currency', 'set_by', 'set_at']),
      ad_spend_day: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'level', 'external_object_id', 'object_name', 'day', 'currency', 'spend', 'impressions', 'clicks', 'reach', 'results',
        'fetched_at', 'settled_at',
      ]),
      // Lightweight PDPL-safe org ad-draft style preference memory for Uy (#2474): brand_tagline is optional user-typed free text (pii); tone/headline_length/cta_style/style_hints are closed-vocabulary internal preferences.
      ad_style_profile: columns(
        ['org_id', 'id', 'tone', 'headline_length', 'cta_style', 'style_hints', 'updated_by', 'created_at', 'updated_at'],
        { brand_tagline: 'pii' },
      ),
      ad_sync_run: columns([
        'org_id', 'id', 'ad_account_id', 'legal_entity_id', 'status', 'window_from', 'window_to', 'rows_written', 'error_kind', 'error_code', 'retry_at', 'started_at', 'finished_at',
      ]),
      // The revoke at the platform of the token of a closed ads connection (W2-1, #2296): ids, states, counts and error codes, org-wide, no legal entity.
      // grantor_hash: a keyed hash of the platform user who granted the connection, as in ad_account, which the revoke checks before it cuts a grant another live
      // connection of the same person needs; never the platform's id of the person.
      ad_token_revoke: columns(
        [
          'org_id', 'id', 'connection_id', 'ad_account_id', 'provider', 'external_account_id', 'kind', 'reason', 'connected_by', 'state', 'how_done', 'give_up', 'attempts', 'next_attempt_at',
          'last_error_kind', 'last_error_code', 'created_at', 'settled_at',
        ],
        { grantor_hash: 'pii' },
      ),
      // The sealed copy of that token, kept at most 7 days and opened by the revoke worker alone: definer-only machinery, no grant to any role.
      ad_token_seal: columns(['org_id', 'revoke_id', 'key_id', 'sealed_at', 'lease_until', 'lease_token'], { envelope: 'sensitive' }),
      // Outbound Ad Conversions API destinations (Wave J1, #13108): org-scoped pixel/dataset config, milestone toggles, test-event mode, and health counters; tokens live in conversion_destination_secret.
      conversion_destination: columns([
        'org_id', 'id', 'ad_account_id', 'platform', 'label', 'pixel_or_dataset_id', 'conversion_action_id', 'test_mode', 'test_event_code', 'enabled',
        'trigger_sales_order_paid', 'trigger_deal_won', 'trigger_booking_scheduled', 'has_secret', 'masked_token_suffix', 'consecutive_failures', 'last_sent_at', 'last_error_code',
        'created_by', 'updated_by', 'created_at', 'updated_at',
      ]),
      // Definer-only MACHINERY table holding CredentialBroker-sealed API access tokens for outbound Ad Conversions API destinations (#13108).
      conversion_destination_secret: columns(['org_id', 'id', 'destination_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      // Idempotent hashed outbound Ad Conversions API delivery log (#13108): SHA-256 hashed normalized phone/email, optional click ID, decimal NUMERIC value, VN PDPL consent gate status, sanitized response summary.
      conversion_event_log: columns([
        'org_id', 'id', 'destination_id', 'source_type', 'source_id', 'party_id', 'event_id', 'event_name', 'event_time', 'value_amount', 'currency',
        'email_sha256', 'phone_sha256', 'click_id', 'click_id_kind', 'has_email_hash', 'has_phone_hash', 'has_click_id',
        'status', 'transport_mode', 'attempt_count', 'next_attempt_at', 'sent_at', 'response_status', 'response_summary', 'last_error_code',
        'created_at', 'updated_at',
      ]),
      // Meta's data deletion requests (plan section 9): a global machinery table, no org_id and nothing about an org; only the
      // definers touch it. user_hash is the keyed hash of the Meta user who asked, never the id;
      // request_hash is a keyed hash of the signed request (replay refusal, #2312), classed like it.
      deletion_request: columns(['code', 'requested_at', 'completed_at', 'accounts', 'sibling_codes', 'next_attempt_at'], { user_hash: 'pii', request_hash: 'pii' }),
      // Per-request deduplicated erased-account markers (salted SHA-256 of code:org_id:ad_account_id; #5508).
      deletion_request_erased: columns(['code', 'account_hash', 'erased_at']),
      // Every signed_request hash that opened or joined a Meta Ads deletion request (replay refusal, #5508).
      deletion_request_hash: columns(['code', 'seen_at'], { request_hash: 'pii', user_hash: 'pii' }),
      // Explicit per-party VN PDPL marketing/analytics consent state for outbound Ad Conversions API transmission (#13108).
      party_conversion_consent: columns(['org_id', 'id', 'party_id', 'consent_status', 'consent_source', 'recorded_by', 'granted_at', 'revoked_at', 'created_at', 'updated_at']),
    },
  },
  // It owns no permission: access comes from the base role (owners and admins connect and configure, members refresh,
  // everyone who reads an entity reads its accounts).
  permissions: [],
  // Its entities (#1656): the ad account, which every command that changes it names as its audit target, and the request to the AI coworker for a
  // campaign draft (W1b), which the job's answer names.
  entities: [
    { type: 'ads.ad_account', table: 'ad_account', legalEntityScoped: true, audit: 'command' },
    // The automatic Boost rule, which its run names as its audit target (W6).
    { type: 'ads.ad_autoboost_rule', table: 'ad_autoboost_rule', legalEntityScoped: true, audit: 'command' },
    // Uy Autopilot action and policy rows (Wave K4, #13209).
    { type: 'ads.ad_autopilot_action', table: 'ad_autopilot_action', legalEntityScoped: true, audit: 'command' },
    { type: 'ads.ad_autopilot_policy', table: 'ad_autopilot_policy', legalEntityScoped: true, audit: 'command' },
    { type: 'ads.ad_campaign_request', table: 'ad_campaign_request', legalEntityScoped: true, audit: 'command' },
    // AI Creative Asset Studio assets and async generation requests (Wave K2, #13207).
    { type: 'ads.ad_creative_asset', table: 'ad_creative_asset', legalEntityScoped: false, audit: 'command' },
    { type: 'ads.ad_creative_request', table: 'ad_creative_request', legalEntityScoped: false, audit: 'command' },
    // The launch ledger row, which the launch job's two commands name as their audit target (W2-3).
    { type: 'ads.ad_launch', table: 'ad_launch', legalEntityScoped: true, audit: 'command' },
    // The change of a running ad, which the manage job's two commands name as their audit target (W4).
    { type: 'ads.ad_manage_change', table: 'ad_manage_change', legalEntityScoped: true, audit: 'command' },
    // Outbound Ad Conversions API destination (Wave J1, #13108).
    { type: 'ads.conversion_destination', table: 'conversion_destination', legalEntityScoped: false, audit: 'command' },
  ],
  // Its screens in the app and its menu items (#1652), kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.ads,
});
