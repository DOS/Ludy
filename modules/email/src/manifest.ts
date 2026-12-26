// SPDX-License-Identifier: AGPL-3.0-only
// The email module's manifest (plan §5.2; email plan docs/plan/email.md section 3.1): the tables it owns and the class of every
// column. A migration that adds or drops a table or column of ludy_email changes this list in the same PR;
// apps/kernel/test/manifest.db.test.ts checks it against the catalog. The module stores no personal data: a domain name is the
// org's business, and the DKIM public key is public by design.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const emailManifest = defineModule({
  id: 'email',
  dependsOn: ['kernel'],
  tables: {
    ludy_email: {
      // Per-org daily UTC send counter for External Email API v1 (#10368): definer-only machinery.
      api_daily_usage: columns(['org_id', 'id', 'day', 'sent_count', 'updated_at']),
      // Marketing recipient lists and saved-filter segments (#544).
      audience: columns(['org_id', 'id', 'kind', 'name', 'description', 'filter', 'archived_at', 'created_by', 'created_at', 'updated_at']),
      audience_member: columns(['org_id', 'id', 'audience_id', 'contact_point_id', 'added_by', 'created_at']),
      campaign: columns([
        'org_id', 'id', 'name', 'topic_id', 'audience_id', 'locale', 'from_local_part', 'reply_to',
        'subject', 'preheader', 'blocks', 'revision', 'content_hash', 'status', 'ai_drafted',
        'scheduled_at', 'started_at', 'sent_at', 'paused_at', 'pause_reason', 'cancelled_at',
        'recipient_snapshot_done', 'total_recipients', 'queued_count', 'skipped_count',
        'created_by', 'updated_by', 'created_at', 'updated_at', 'ai_grant_id',
        'ab_enabled', 'ab_subject_b', 'ab_preheader_b', 'ab_split_percent', 'ab_wait_hours',
        'ab_winner_metric', 'ab_test_started_at', 'ab_winner', 'ab_winner_decided_at', 'ab_winner_reason',
        'utm_enabled', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'open_count',
      ]),
      campaign_approval: columns([
        'org_id', 'id', 'campaign_id', 'revision', 'content_hash', 'decision', 'decided_by', 'reason', 'snapshot', 'created_at',
      ]),
      campaign_link: columns([
        'org_id', 'id', 'campaign_id', 'revision', 'url_sha256', 'target_url', 'click_count', 'last_clicked_at', 'created_at', 'updated_at', 'ab_variant',
      ]),
      campaign_recipient: columns([
        'org_id', 'id', 'campaign_id', 'contact_point_id', 'status', 'mail_message_id', 'skip_reason', 'queued_at', 'sent_at', 'created_at', 'updated_at',
        'ab_variant', 'ab_phase',
      ]),
      // Append-only consent ledger (email plan section 3.6, ADR-0034): non-PII contact_point_id, bounded source origin tag, and legal consent text version / metadata hash.
      consent_event: columns(['org_id', 'id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at', 'created_at']),
      // The sealed DKIM private key of a domain: definer-only machinery (dkim_key_put), no grant to any login role.
      dkim_key: columns(['org_id', 'id', 'sender_domain_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      marketing_setting: columns([
        'org_id', 'id', 'qc_label_enabled', 'four_eyes_above', 'four_eyes_enabled', 'click_tracking_enabled',
        'open_tracking_enabled', 'monthly_send_cap', 'api_daily_send_cap',
        'warmup_daily_cap', 'warmup_last_scaled_on', 'max_daily_cap',
        'guard_paused_at', 'guard_pause_reason', 'guard_complaint_rate', 'guard_bounce_rate',
        'guard_resumed_at', 'guard_resumed_by', 'guard_resume_reason',
        'api_guard_paused_at', 'api_guard_pause_reason', 'api_guard_resumed_at',
        'api_guard_complaint_rate', 'api_guard_bounce_rate', 'byo_complaints_supported', 'byo_provider', 'created_at', 'updated_at',
      ]),
      // Single-use SHA-256 hashes of pending double opt-in confirmation tokens: definer-only machinery (signup_form_* and opt_in_token_put), never raw tokens.
      opt_in_token: columns(['org_id', 'id', 'contact_point_id', 'topic_id', 'consent_event_id', 'mail_id', 'to_hash', 'token_sha256', 'source', 'consent_text_version', 'expires_at', 'consumed_at', 'created_at']),
      // Per-org opt-in BYO email provider accounts (Wave C5b, #11940): non-secret metadata only.
      provider_account: columns([
        'org_id',
        'id',
        'provider',
        'is_active',
        'status',
        'webhook_key',
        'webhook_configured',
        'masked_key_hint',
        'credential_generation',
        'ses_region',
        'ses_configuration_set',
        'ses_sns_topic_arn',
        'postmark_message_stream',
        'postmark_broadcast_stream',
        'postmark_webhook_secret_header',
        'last_health_check_at',
        'last_health_check_status',
        'last_error_code',
        'last_error_at',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
      ]),
      // Sealed BYO email provider credentials: definer-only MACHINERY table (zero grants to login roles).
      provider_account_secret: columns(['org_id', 'id', 'provider_account_id', 'purpose', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      // Org-bound BYO email provider webhook event pending queue: definer-only MACHINERY table.
      provider_event_pending: columns([
        'org_id',
        'id',
        'seq',
        'provider',
        'provider_event_id',
        'provider_message_id',
        'kind',
        'occurred_at',
        'detail',
        'received_at',
      ]),
      // A domain an org sends from and what the last DNS check found. verify_token is the value of the proof-of-control TXT record, published in
      // DNS by design, so internal.
      sender_domain: columns([
        'org_id', 'id', 'domain', 'status', 'is_default', 'verify_token', 'dkim_selector', 'dkim_public_key', 'txt_ok', 'spf_ok', 'spf_checked_include', 'dkim_ok', 'dmarc_present', 'dmarc_policy', 'check_error',
        'held_elsewhere', 'verified_at', 'failing_since', 'unavailable_since', 'checked_at', 'check_requested_at', 'next_check_at', 'created_by', 'created_at', 'updated_at',
      ]),
      // Multi-branch visual customer journey definitions, enrollments, and append-only step logs (#13110).
      journey: columns([
        'org_id', 'id', 'name', 'description', 'template_key', 'topic_id', 'trigger_kind', 'status',
        'graph', 'quiet_hours_enabled', 'quiet_start_hour', 'quiet_end_hour',
        'max_steps_per_enrollment', 'max_sends_per_24h', 'requires_external_approval',
        'content_hash', 'approved_content_hash', 'approved_by', 'approved_at',
        'ai_drafted', 'created_by', 'updated_by', 'created_at', 'updated_at',
      ]),
      journey_enrollment: columns([
        'org_id', 'id', 'journey_id', 'contact_point_id', 'party_id', 'current_node_id',
        'status', 'exit_reason', 'next_run_at', 'step_count', 'context_snapshot',
        'enrolled_at', 'completed_at', 'updated_at',
      ]),
      journey_step_log: columns([
        'org_id', 'id', 'journey_id', 'enrollment_id', 'node_id', 'node_type',
        'step_index', 'outcome', 'next_node_id', 'detail', 'executed_at',
      ]),
      // Hosted email signup forms served orglessly at /-/f/<slug>.
      sequence: columns([
        'org_id', 'id', 'name', 'topic_id', 'trigger_kind', 'trigger_config', 'status',
        'stop_on_reply', 'stop_on_unsubscribe', 'approved_content_hash', 'approved_by', 'approved_at',
        'ai_drafted', 'created_by', 'updated_by', 'created_at', 'updated_at',
        'utm_enabled', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content',
      ]),
      sequence_enrollment: columns([
        'org_id', 'id', 'sequence_id', 'contact_point_id', 'status', 'current_step',
        'next_send_at', 'enrolled_at', 'completed_at', 'stopped_at', 'updated_at',
      ]),
      sequence_step: columns([
        'org_id', 'id', 'sequence_id', 'step_order', 'delay_hours', 'locale',
        'subject', 'preheader', 'blocks', 'content_hash', 'created_at', 'updated_at',
      ]),
      signup_form: columns([
        'org_id', 'id', 'slug', 'title', 'description', 'topic_id', 'consent_text', 'consent_text_version',
        'double_opt_in', 'enabled', 'created_by', 'created_at', 'updated_at',
        'embed_enabled', 'embed_allowed_origins', 'button_label', 'accent_preset',
        'collect_phone', 'collect_company', 'redirect_url',
      ]),
      // Derived current subscription status per (contact_point, topic), pointing to latest consent_event, plus mutable PDPL-erasable operator_note.
      subscription: columns(['org_id', 'id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at', 'welcome_sent_at'], { operator_note: 'pii' }),
      template: columns([
        'org_id', 'id', 'kind', 'slot', 'api_slug', 'locale', 'name', 'subject', 'preheader', 'blocks',
        'published_version', 'archived_at', 'ai_drafted', 'created_by', 'created_at', 'updated_at',
      ]),
      template_version: columns([
        'org_id', 'id', 'template_id', 'version', 'subject', 'preheader', 'blocks',
        'text_body', 'content_sha256', 'published_by', 'published_at',
      ]),
      // Marketing consent topics shown in forms and preference center.
      topic: columns(['org_id', 'id', 'name', 'preference_text', 'is_default', 'archived_at', 'created_by', 'created_at', 'updated_at', 'welcome_template_id']),
      // Revocation tombstones for signed Email E6 unsubscribe tokens: definer-only machinery, SHA-256 hash only.
      unsubscribe_revocation: columns(
        ['org_id', 'id', 'contact_point_id', 'mail_id', 'reason', 'revoked_by', 'revoked_at', 'created_at'],
        { token_sha256: 'sensitive' },
      ),
      // External Email API v1.1 Slice 3 (#10370): definer-only MACHINERY tables for signed outbound delivery webhooks.
      webhook_delivery: columns([
        'org_id',
        'id',
        'endpoint_id',
        'message_id',
        'contact_point_id',
        'event_type',
        'status',
        'payload_json',
        'attempts',
        'last_code',
        'handed_at',
        'sent_at',
        'replayed_from_id',
        'is_replay',
        'created_at',
      ]),
      webhook_endpoint: columns(
        [
          'org_id',
          'id',
          'url',
          'events',
          'enabled',
          'key_id',
          'secret_hint',
          'previous_key_id',
          'previous_expires_at',
          'consecutive_failures',
          'failing_since',
          'paused_reason',
          'last_delivery_at',
          'last_status',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          secret_envelope: 'sensitive',
          previous_secret_envelope: 'sensitive',
        },
      ),
    },
  },
  // It owns no permission: owners and admins manage domains, templates, topics, and forms; members manage contacts and imports.
  permissions: [],
  // consent_event is append-only under a purge-aware row trigger (org_purge deletes closing orgs), not reject_mutation,
  // which is what audit: append_only stands for in manifest.db.test.ts.
  entities: [
    { type: 'email.audience', table: 'audience', legalEntityScoped: false, audit: 'command' },
    { type: 'email.campaign', table: 'campaign', legalEntityScoped: false, audit: 'command' },
    { type: 'email.campaign_approval', table: 'campaign_approval', legalEntityScoped: false, audit: 'command' },
    { type: 'email.consent_event', table: 'consent_event', legalEntityScoped: false, audit: 'command' },
    { type: 'email.journey', table: 'journey', legalEntityScoped: false, audit: 'command' },
    { type: 'email.journey_enrollment', table: 'journey_enrollment', legalEntityScoped: false, audit: 'command' },
    { type: 'email.journey_step_log', table: 'journey_step_log', legalEntityScoped: false, audit: 'command' },
    { type: 'email.marketing_setting', table: 'marketing_setting', legalEntityScoped: false, audit: 'command' },
    { type: 'email.provider_account', table: 'provider_account', legalEntityScoped: false, audit: 'command' },
    { type: 'email.sender_domain', table: 'sender_domain', legalEntityScoped: false, audit: 'command' },
    { type: 'email.sequence', table: 'sequence', legalEntityScoped: false, audit: 'command' },
    { type: 'email.sequence_enrollment', table: 'sequence_enrollment', legalEntityScoped: false, audit: 'command' },
    { type: 'email.signup_form', table: 'signup_form', legalEntityScoped: false, audit: 'command' },
    { type: 'email.subscription', table: 'subscription', legalEntityScoped: false, audit: 'command' },
    { type: 'email.template', table: 'template', legalEntityScoped: false, audit: 'command' },
    { type: 'email.topic', table: 'topic', legalEntityScoped: false, audit: 'command' },
    { type: 'email.webhook_delivery', table: 'webhook_delivery', legalEntityScoped: false, audit: 'command' },
    { type: 'email.webhook_endpoint', table: 'webhook_endpoint', legalEntityScoped: false, audit: 'command' },
  ],
  // Its screens in the app and its menu items, kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.email,
});
