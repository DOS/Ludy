// The kernel module's manifest (plan §5.2, #1588, #1599): the tables it owns and the class of every column. A migration
// that adds or drops a table or column of these schemas changes this list in the same PR; apps/kernel/test/manifest.db.test.ts
// checks it against the catalog. A column is internal unless the second argument of columns() classifies it.
// ludy_meta is the migration runner's bookkeeping, and ludy_jobs the vendored pg-boss schema (its partitions are left
// out: pg-boss creates one per queue at runtime). The control-plane tables of ludy_kernel (plan §3.6) are not listed
// here: no source may name them (the control-plane-reads invariant), so the manifest test declares them itself.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const kernelManifest = defineModule({
  id: 'kernel',
  dependsOn: [],
  tables: {
    ludy_kernel: {
      activity: columns(['org_id', 'id', 'record_type', 'record_id', 'kind', 'actor_id', 'occurred_at', 'agent_id', 'legal_entity_id', 'actor_origin'], { summary: 'pii' }),
      agent: columns(['org_id', 'id', 'template_key', 'display_name', 'runtime', 'model_alias', 'status', 'max_risk', 'daily_run_cap', 'created_by', 'created_at', 'updated_at', 'kind', 'member_user_id']),
      agent_template: columns(['key', 'module', 'title', 'role_key', 'max_risk', 'job_description', 'subscribes', 'daily_run_cap']),
      agent_wakeup: columns(['org_id', 'id', 'agent_id', 'status', 'reasons', 'request_count', 'tainted', 'request_depth', 'run_id', 'created_at', 'updated_at']),
      ai_budget_reservation: columns(['org_id', 'id', 'module', 'agent_id', 'actor_user_id', 'feature', 'amount', 'expires_at', 'created_at']),
      ai_run: columns(['org_id', 'id', 'agent_id', 'module', 'status', 'tainted', 'request_depth', 'cost', 'started_at', 'expires_at', 'finished_at', 'error', 'private_read', 'feature']),
      ai_step: columns(['org_id', 'id', 'feature', 'module', 'agent_id', 'member_run_id', 'outcome', 'input_tokens', 'output_tokens', 'audio_seconds', 'cost', 'model_id', 'gateway_request_id', 'created_at']),
      approval_preset: columns(['key', 'ledger_chief_accountant_only']),
      archive_batch: columns(['seq', 'window_from', 'window_to', 'row_count', 'batch_sha256', 'chain_sha256', 'object_key', 'written_at']),
      archive_verification: columns(['id', 'ok', 'batches', 'rows_checked', 'problems', 'verified_at', 'excused', 'restore_ack']),
      audit_event: columns(['org_id', 'id', 'occurred_at', 'actor_type', 'actor_id', 'command', 'command_id', 'outcome', 'target_type', 'target_id', 'input_sha256', 'proposal_id', 'detail']),
      auth_session_org: columns(['org_id', 'user_id', 'session_id', 'status', 'first_seen_at', 'last_seen_at', 'revoked_at', 'revoked_by', 'reason']),
      availability_rule: columns(['org_id', 'id', 'user_id', 'weekday', 'start_minute', 'end_minute', 'time_zone', 'created_by', 'created_at']),
      budget_policy: columns(['org_id', 'id', 'scope', 'target', 'monthly_limit', 'warn_percent', 'hard_stop', 'updated_by', 'updated_at']),
      calendar_connection: columns(['org_id', 'id', 'user_id', 'provider', 'scopes', 'status', 'status_reason', 'expires_at', 'last_synced_at', 'write_back', 'write_back_todos', 'todo_write_back_titles', 'read_events', 'connected_at', 'updated_at'], { external_account: 'contact', display_name: 'contact', url_hash: 'sensitive' }),
      calendar_credential: columns(['org_id', 'id', 'key_id', 'created_at', 'sealed_at'], { envelope: 'sensitive' }),
      // A booking's event is titled "<event type>: <visitor name>", so the title is personal data (the erasure puts the event type's title back).
      calendar_event: columns(['org_id', 'id', 'user_id', 'starts_at', 'ends_at', 'time_zone', 'kind', 'status', 'created_by', 'created_at', 'cancelled_by', 'cancelled_at', 'source_id', 'external_id', 'conference'], { title: 'pii' }),
      calendar_event_link: columns(['org_id', 'id', 'connection_id', 'event_id', 'user_id', 'external_id', 'state', 'synced_hash', 'attempts', 'last_error', 'updated_at']),
      channel_access: columns(['org_id', 'id', 'user_id', 'channel_connection_id', 'created_by', 'created_at']),
      // chat_hook (#3132) is the capability half of a Telegram webhook's address: sensitive, so an export never carries it. chat_business (#3191) holds
      // the business accounts the bot is connected to (each account's Telegram user id and name): personal data of the org's own people.
      channel_connection: columns(['org_id', 'id', 'provider', 'scopes', 'status', 'status_reason', 'connected_by', 'expires_at', 'connected_at', 'updated_at', 'history_synced_at', 'gap_from', 'gap_to', 'history_requested_at', 'chat_state', 'chat_error', 'chat_bot_id', 'chat_changed_at', 'chat_hook_key_id', 'chat_displace_pending', 'chat_hook_rekey_after', 'chat_business_order', 'comments_enabled', 'quota_reset_at', 'quota_poll_units', 'quota_reply_units', 'quota_blocked_until', 'history_next_at', 'history_idle_polls', 'refresh_failures', 'refresh_last_error', 'refresh_next_at', 'hide_uncertain_cursor', 'place_id'], { external_account_id: 'pii', display_name: 'pii', granted_by_hash: 'sensitive', chat_hook: 'sensitive', chat_hook_next: 'sensitive', chat_business: 'pii', hide_uncertain_pages: 'pii' }),
      contact_point: columns(['org_id', 'id', 'party_id', 'kind', 'source_trust', 'verified_at', 'erased_at', 'created_by', 'created_at', 'updated_at'], { value_norm: 'contact' }),
      context_key: columns(['id', 'created_at'], { k_ipad: 'sensitive', k_opad: 'sensitive' }),
      context_token_key: columns(['slot', 'installed_at'], { k_ipad: 'sensitive', k_opad: 'sensitive' }),
      conversation: columns(['org_id', 'id', 'channel_connection_id', 'kind', 'parent_conversation_id', 'identity_id', 'party_id', 'party_linked_by', 'sender_unverified', 'status', 'assignee_user_id', 'last_seq', 'last_inbound_at', 'last_message_at', 'reply_window_until', 'opened_at', 'resolved_at', 'resolved_by', 'intent', 'intent_set_by', 'intent_set_at', 'referral_ad_id', 'away_reply_last_day', 'lead_form_name', 'lead_ad_name', 'lead_form_id', 'created_at', 'updated_at'], { external_thread_id: 'pii', external_post_id: 'pii', subject: 'pii' }),
      // A customer's image of a message (#2357): its platform address, or the reference its adapter turns into bytes with the connection's token (#3131), is personal
      // data (cleared when the bytes are stored), the rest is metadata.
      conversation_attachment: columns(
        ['org_id', 'id', 'message_id', 'channel_connection_id', 'kind', 'state', 'storage_key', 'generation', 'sha256', 'content_type', 'size_bytes', 'width', 'height', 'requested_at', 'fetch_attempts', 'created_at', 'stored_at'],
        { source_url: 'pii', source_ref: 'pii' },
      ),
      // The "you are replying" marker (CV3, #2306): who is typing and until when; ids and times only.
      conversation_composing: columns(['org_id', 'id', 'conversation_id', 'channel_connection_id', 'kind', 'user_id', 'expires_at', 'updated_at']),
      // A reply draft (#2310): its text exists only while the draft is live, tainted, derived from a customer's words (personal data of a third party).
      conversation_draft: columns(
        ['org_id', 'id', 'conversation_id', 'channel_connection_id', 'kind', 'basis_seq', 'source', 'requested_by', 'state', 'tainted', 'draft_length', 'final_length', 'edit_size', 'created_at', 'written_at', 'decided_at'],
        { body: 'pii' },
      ),
      conversation_identity: columns(['org_id', 'id', 'provider', 'account_scope', 'party_id', 'created_at', 'updated_at', 'erased_at', 'profile_checked_at', 'profile_requested_at'], { external_user_id: 'contact', display_name: 'pii' }),
      conversation_message: columns(['org_id', 'id', 'conversation_id', 'channel_connection_id', 'kind', 'seq', 'direction', 'sent_at', 'received_at', 'author_kind', 'author_user_id', 'attachments', 'author_identity_id', 'send_state', 'send_attempt', 'send_error_code', 'hidden_at', 'hidden_by', 'hide_request', 'hide_attempt', 'hide_error_code', 'hide_uncertain', 'hide_uncertain_at', 'hide_observed_at', 'hide_settled_at', 'hide_requested_at', 'hide_event_id', 'hide_active_calls', 'hide_overlap_attempt', 'hide_rejected', 'hide_uncheckable', 'hide_recheck_after', 'hide_call_seq', 'hide_contradicted', 'hide_call_started_at', 'hide_settled_call_started_at', 'platform_removed_at', 'tainted', 'sender_verified', 'is_auto_reply'], { external_message_id: 'pii', body: 'pii', email_refs: 'pii' }),
      conversation_note: columns(['org_id', 'id', 'conversation_id', 'author_user_id', 'created_at', 'actor_origin', 'tainted'], { body: 'pii' }),
      conversation_read: columns(['org_id', 'id', 'conversation_id', 'user_id', 'last_read_seq', 'updated_at']),
      conversation_setting: columns(['org_id', 'id', 'retention_months', 'auto_draft', 'wake_unanswered_hours', 'wake_reply_window_hours', 'wake_quote_days', 'away_reply_enabled', 'away_reply_text', 'away_reply_approved_at', 'away_reply_approved_by', 'away_reply_timezone', 'away_reply_work_days', 'away_reply_start_minute', 'away_reply_end_minute', 'away_reply_channels', 'set_by', 'created_at', 'updated_at']),
      credential: columns(['org_id', 'connection_id', 'key_id', 'created_at', 'sealed_at'], { envelope: 'sensitive' }),
      currency: columns(['code', 'minor_units']),
      ddl_event: columns(['id', 'occurred_at', 'session_role', 'set_role', 'command_tag', 'object_type', 'schema_name', 'object_identity', 'backend_pid', 'backend_start', 'alerted_at'], { client_addr: 'pii' }),
      external_call: columns(['org_id', 'id', 'key', 'module', 'target', 'step', 'retry_safety', 'request_hash', 'state', 'calls', 'external_ref', 'error_kind', 'error_code', 'started_at', 'finished_at', 'updated_at']),
      extraction: columns(['org_id', 'id', 'file_id', 'method', 'status', 'checks', 'error', 'tainted', 'created_at', 'version', 'requested_by', 'completed_at', 'entry_count', 'legal_entity_id', 'original_of_proposal_id', 'original_differs', 'recorded_by_system'], { result: 'pii' }),
      file: columns(['org_id', 'id', 'sha256', 'storage_key', 'content_type', 'size_bytes', 'source', 'created_by', 'created_at', 'generation', 'duration_ms', 'image_width', 'image_height', 'held_until', 'hold_attempted_at', 'hold_attempts', 'hold_error', 'upload_entity_id', 'inbound_message_id', 'original_deleted_at'], { filename: 'pii' }),
      file_upload: columns(['org_id', 'id', 'staging_key', 'created_by', 'max_bytes', 'created_at', 'expires_at', 'used_at', 'purpose']),
      idempotency_key: columns(['org_id', 'actor_key', 'key', 'command', 'request_sha256', 'created_at'], { response: 'pii' }),
      inbound_drop: columns(['org_id', 'address_id', 'dropped_count', 'first_dropped_at', 'last_dropped_at']),
      inbound_message: columns(['org_id', 'id', 'message_id', 'attachment_count', 'received_at'], { from_address: 'contact', subject: 'pii', body_text: 'pii' }),
      // detail holds the seller's lookup code of an original-needed item (#2286), which opens an invoice for anyone who has it.
      inbox_item: columns(['org_id', 'id', 'kind', 'dedupe_key', 'raised_at', 'dismissed_at', 'dismissed_by'], { detail: 'pii' }),
      kill_switch: columns(['org_id', 'id', 'scope', 'target', 'reason', 'engaged_by', 'engaged_at', 'released_by', 'released_at']),
      legal_entity: columns(['org_id', 'id', 'kind', 'parent_id', 'is_default', 'created_by', 'created_at', 'updated_by', 'updated_at'], { name: 'pii', tax_code: 'national_id_if_individual' }),
      mail_event: columns(['org_id', 'id', 'message_id', 'provider', 'provider_event_id', 'kind', 'occurred_at', 'created_at'], { detail: 'pii' }),
      mail_event_pending: columns(['seq', 'provider', 'provider_event_id', 'provider_message_id', 'kind', 'occurred_at', 'received_at'], { detail: 'pii' }),
      mail_hash_key: columns(['id', 'created_at'], { k_ipad: 'sensitive', k_opad: 'sensitive' }),
      mail_message: columns(['org_id', 'id', 'stream', 'source', 'source_id', 'template_key', 'template_version', 'to_hash', 'message_id_header', 'status', 'attempts', 'provider', 'provider_message_id', 'error_code', 'created_by', 'created_at', 'updated_at', 'sent_at'], { to_address: 'contact', subject: 'pii', payload: 'pii' }),
      mail_suppression: columns(['org_id', 'id', 'to_hash', 'scope', 'reason', 'source_message_id', 'last_unsubscribed_at', 'last_blocked_at', 'created_by', 'created_at', 'lifted_at', 'lifted_by', 'lift_reason']),
      // A member's availability for the inbox (CV3, #2306): available or away, which decides whom a new conversation is told to.
      mcp_member_table: columns(['table_name', 'mode', 'adr']),
      mcp_proposal_command: columns(['command', 'scope', 'kind', 'adr']),
      mcp_wake_event_type: columns(['type', 'scope', 'fields', 'adr']),
      // Meeting platforms a member connects (meetings integrations C1, #3173): the account is contact data, the sealed tokens sensitive, the recording's title is the platform's words (pii) and the
      // staging key is the random address of the bytes waiting for the member's own request (sensitive).
      meeting_platform_connection: columns(['org_id', 'id', 'user_id', 'provider', 'scopes', 'status', 'status_reason', 'expires_at', 'last_synced_at', 'connected_at', 'updated_at'], { external_account: 'contact', display_name: 'contact' }),
      meeting_platform_credential: columns(['org_id', 'id', 'key_id', 'created_at', 'sealed_at'], { envelope: 'sensitive' }),
      meeting_platform_recording: columns(
        ['org_id', 'id', 'connection_id', 'user_id', 'external_id', 'started_at', 'length_seconds', 'size_bytes', 'has_audio', 'has_video', 'has_transcript', 'status', 'meeting_id', 'meeting_key', 'staged_at', 'error_code', 'created_at', 'updated_at', 'picked_at'],
        // The Drive file id the member picked (#3174): sensitive like the staging key, it names a file in a member's Drive.
        { title: 'pii', staging_key: 'sensitive', picked_file_id: 'sensitive' },
      ),
      member_availability: columns(['org_id', 'id', 'user_id', 'status', 'until', 'updated_at']),
      member_briefing_table: columns(['table_name', 'mode', 'adr']),
      member_coworker_thread: columns(['org_id', 'id', 'member_user_id', 'coworker_key', 'external_agent_id', 'external_session_id', 'archived_at', 'created_at', 'updated_at'], { title: 'pii' }),
      member_home_layout: columns(['org_id', 'id', 'user_id', 'layout_json', 'updated_at']),
      member_invite: columns(['org_id', 'id', 'role', 'token_sha256', 'status', 'invited_by', 'created_at', 'expires_at', 'accepted_at', 'accepted_by', 'revoked_at', 'revoked_by', 'legal_entity_ids', 'role_key', 'role_scope'], { email: 'contact' }),
      member_permission_override: columns(['org_id', 'id', 'user_id', 'permission', 'allowed', 'set_by', 'set_by_owner', 'set_at']),
      member_vy_memory: columns(['org_id', 'id', 'member_user_id', 'created_at', 'updated_at'], { body: 'pii' }),
      member_vy_result: columns(['org_id', 'id', 'member_user_id', 'run_id', 'feature', 'subject_type', 'subject_id', 'status', 'error_code', 'source_revision', 'tainted', 'private_read', 'created_at', 'expires_at'], { body: 'pii' }),
      member_vy_system_feature: columns(['feature', 'module', 'adr', 'created_at']),
      member_vy_table: columns(['table_name', 'mode', 'adr']),
      native_push_device: columns(['org_id', 'id', 'user_id', 'session_id', 'platform', 'failure_count', 'generation', 'created_at', 'refreshed_at', 'last_used_at'], { token: 'sensitive', token_sha256: 'sensitive', label: 'pii' }),
      native_push_sent: columns(['org_id', 'id', 'notification_id', 'dispatched_at']),
      notification: columns(['org_id', 'id', 'user_id', 'kind', 'dedupe_key', 'event_id', 'subject_type', 'subject_id', 'detail', 'created_at', 'read_at', 'legal_entity_id']),
      notification_mute: columns(['org_id', 'user_id', 'kind', 'created_at']),
      number_allocation: columns(['org_id', 'id', 'series_id', 'legal_entity_id', 'number', 'target_type', 'target_id', 'allocated_by', 'allocated_at']),
      number_series: columns(['org_id', 'id', 'legal_entity_id', 'doc_type', 'period_key', 'next_number', 'created_at', 'last_doc_date']),
      number_series_policy: columns(['org_id', 'id', 'legal_entity_id', 'doc_type', 'reset', 'updated_by', 'updated_at', 'schedule']),
      number_void: columns(['org_id', 'id', 'allocation_id', 'legal_entity_id', 'reason', 'voided_by', 'voided_at']),
      oauth_state: columns(['org_id', 'id', 'user_id', 'provider', 'state_hash', 'created_at', 'expires_at', 'consumed_at'], { code_verifier: 'sensitive' }),
      org_coworker_entitlement: columns(['org_id', 'id', 'coworker_key', 'status', 'external_agent_id', 'external_grant_id', 'updated_at', 'updated_by']),
      org_external_link: columns(['org_id', 'id', 'external_issuer', 'external_org_id', 'external_slug', 'status', 'last_synced_at', 'created_at', 'updated_at']),
      org_usage: columns(['org_id', 'id', 'metric', 'amount', 'created_at', 'feature', 'module', 'agent_id', 'input_tokens', 'output_tokens']),
      outbox_archive: columns(['org_id', 'day', 'object_key', 'sha256', 'row_count', 'archived_at', 'purged_at', 'purged_rows']),
      outbox_event: columns(['org_id', 'id', 'type', 'actor_id', 'command_id', 'created_at', 'actor_type', 'agent_id', 'agent_run'], { payload: 'pii' }),
      outbox_held: columns(['org_id', 'id', 'event_id', 'module', 'held_at']),
      outbox_pending: columns(['seq', 'org_id', 'event_id', 'attempts', 'last_error', 'held_type', 'enqueued_at']),
      party: columns(['org_id', 'id', 'kind', 'source_trust', 'email_trust', 'email_source_conversation_id', 'phone_trust', 'phone_source_conversation_id', 'verified_at', 'verified_by', 'version', 'created_at', 'updated_at', 'duplicate_of', 'company_id', 'actor_origin', 'tainted', 'erased_at'], { name: 'pii', tax_code: 'national_id_if_individual', address: 'contact', email: 'contact', phone: 'contact', job_title: 'contact', website: 'contact', search: 'pii' }),
      permission_catalog: columns(['permission', 'grantable_to_viewer', 'entity_roles_count']),
      permission_default: columns(['base_role', 'permission']),
      position: columns(['org_id', 'id', 'title', 'module', 'role_key', 'reports_to', 'holder_user_id', 'holder_agent_id', 'le_scope', 'flags', 'job_description', 'status', 'created_at', 'updated_at']),
      prober_alert_state: columns(['id', 'problem', 'started_at', 'notified_at', 'updated_at']),
      proposal: columns(['org_id', 'id', 'kind', 'command', 'status', 'title', 'revision', 'source_file_id', 'extraction_id', 'duplicate_of', 'created_at', 'decided_by', 'decided_at', 'decision_note', 'executed_command_id', 'eligible_approvers', 'authors', 'co_authors', 'requested_by_agent', 'requested_by_run', 'source_task_id', 'request_event_id', 'tainted', 'policy_flags', 'decided_by_agent', 'reminded_at', 'escalated_at', 'resubmitted_from', 'legal_entity_id', 'requested_by_grant', 'mcp_client_name', 'mcp_client_host', 'approvers_told_at'], { payload: 'pii', result: 'pii', request_input: 'pii' }),
      proposal_policy: columns(['org_id', 'id', 'remind_after_days', 'escalate_after_days', 'updated_by', 'created_at', 'updated_at', 'expire_after_days']),
      push_subscription: columns(['org_id', 'id', 'user_id', 'failure_count', 'created_at', 'last_used_at'], { endpoint: 'sensitive', p256dh: 'sensitive', auth: 'sensitive', user_agent: 'pii' }),
      record_le: columns(['org_id', 'id', 'record_type', 'record_id', 'legal_entity_id', 'created_by', 'created_at']),
      refusal_tally: columns(['org_id', 'window_start', 'actor_key', 'command', 'code', 'refusals', 'audited', 'first_at', 'last_at']),
      role: columns(['key', 'module', 'scope']),
      role_assignment: columns(['org_id', 'id', 'user_id', 'role_key', 'legal_entity_id', 'scope', 'granted_by', 'granted_at']),
      role_permission: columns(['role_key', 'permission']),
      // An org's saved reply (#2310): its own text for a common answer, written by its members.
      saved_reply: columns(['org_id', 'id', 'title', 'body', 'keywords', 'use_count', 'created_by', 'created_at', 'updated_at']),
      // Free text a member writes that may name a person (#2250); never written to audit rows.
      saved_view: columns(['org_id', 'id', 'user_id', 'scope', 'sort', 'shared', 'created_at', 'updated_at'], { name: 'pii', filters: 'pii' }),
      security_event: columns(['id', 'window_start', 'caller', 'command', 'code', 'target_org', 'overflow', 'refusals', 'first_at', 'last_at']),
      security_signal_seen: columns(['signal', 'subject', 'alerted_at']),
      // The wrapped data key of one subject (ADR-0017, #2640): definer-only, no login role reads it. The ref names an id or a keyed hash, never a value.
      subject_key: columns(['org_id', 'id', 'ref', 'key_id', 'created_at'], { wrapped_key: 'sensitive' }),
      task: columns(['org_id', 'id', 'kind', 'assignee_position_id', 'parent_task_id', 'source', 'source_ref', 'source_event_id', 'created_by_type', 'created_by_id', 'created_by_run', 'status', 'done_at', 'completed_by', 'due', 'request_depth', 'tainted', 'checkout_run_id', 'lock_expires_at', 'fence', 'revision', 'created_at', 'updated_at', 'legal_entity_id'], { title: 'pii', description: 'pii', checklist: 'pii', pending_draft: 'pii' }),
      task_comment: columns(['org_id', 'id', 'task_id', 'author_type', 'author_id', 'run_id', 'tainted', 'created_at'], { body: 'pii' }),
      tax_lookup_cache: columns(['org_id', 'id', 'found', 'status_text', 'source', 'fetched_at', 'expires_at', 'created_at', 'updated_at'], { tax_code: 'national_id_if_individual', name: 'pii', address: 'contact' }),
      tax_obligation_done: columns(['org_id', 'id', 'obligation', 'period', 'done_by', 'done_at', 'legal_entity_id']),
      tax_profile: columns(['org_id', 'id', 'obligations', 'pit_filing_period', 'fiscal_year_end_month', 'updated_by', 'created_at', 'updated_at']),
      telegram_webhook_lock: columns(['lock_key', 'owner_id', 'locked_until']),
      tenant: columns(['org_id', 'slug', 'name', 'status', 'base_currency', 'created_by', 'created_at', 'vat_filing_period', 'missing_invoice_reminder_day', 'approval_preset', 'approval_policy_version', 'meeting_audio_retention_days', 'meeting_video_retention_days', 'meeting_text_retention_days', 'meeting_consent_policy', 'meeting_hooks', 'meeting_minutes_esign', 'meeting_minutes_link', 'hr_overtime_require_l1', 'hr_overtime_annual_cap_hours', 'hr_advance_cap_percent', 'hr_advance_cap_mode', 'hr_minutes_attach', 'mcp_member_grants', 'apps_off', 'apps_version', 'tax_lookup_enabled', 'marketplace_confirmed_profiles', 'projects_goals_enabled'], { inbound_token: 'sensitive', conversation_token: 'sensitive', tax_code: 'national_id_if_individual', address: 'contact', contact_email: 'contact' }),
      tenant_member: columns(['org_id', 'user_id', 'role', 'created_at']),
      // The members who opted in to the daily brief by email (#2406); last_sent_day is the Vietnam day of the last mail.
      today_mail: columns(['org_id', 'id', 'user_id', 'created_at', 'last_sent_day', 'language']),
      usage_deferral: columns(['org_id', 'id', 'metric', 'subject_type', 'subject_id', 'retry_at', 'notified', 'created_at']),
      worker_heartbeat: columns(['instance', 'beat_at', 'modules', 'build', 'build_time']),
    },
    ludy_meta: {
      deployment: columns(['key', 'value', 'updated_at']),
      pipeline_session: columns(['pid', 'backend_start', 'step', 'marked_at']),
      schema_migrations: columns(['version', 'name', 'sha256', 'applied_at']),
    },
    ludy_jobs: {
      bam: columns(['id', 'name', 'version', 'status', 'queue', 'table_name', 'command', 'error', 'created_on', 'started_on', 'completed_on']),
      instance: columns(['id', 'name', 'host', 'pid', 'version', 'node_version', 'application_name', 'heartbeat_seconds', 'supervise', 'schedule', 'migrate', 'persist_queue_stats', 'persist_warnings', 'pool_max', 'pool_total', 'pool_idle', 'pool_waiting', 'workers', 'metrics', 'config', 'crash_restarts', 'crash_restarts_since', 'started_on', 'heartbeat_on', 'stopped_on']),
      job: columns(['id', 'name', 'priority', 'state', 'retry_limit', 'retry_count', 'retry_delay', 'retry_backoff', 'retry_delay_max', 'expire_seconds', 'deletion_seconds', 'singleton_key', 'singleton_on', 'group_id', 'group_tier', 'start_after', 'created_on', 'started_on', 'completed_on', 'keep_until', 'dead_letter', 'policy', 'heartbeat_on', 'heartbeat_seconds', 'blocked', 'blocking', 'pending_dependencies', 'source_name', 'source_id', 'source_created_on', 'source_retry_count', 'source_root_id', 'trace_context', 'upsert_by_key'], { data: 'pii', output: 'pii', source_output: 'pii' }),
      job_dependency: columns(['child_name', 'child_id', 'parent_name', 'parent_id']),
      queue: columns(['name', 'policy', 'retry_limit', 'retry_delay', 'retry_backoff', 'retry_delay_max', 'expire_seconds', 'retention_seconds', 'deletion_seconds', 'dead_letter', 'partition', 'table_name', 'deferred_count', 'blocked_count', 'queued_count', 'ready_count', 'warning_queued', 'active_count', 'failed_count', 'total_count', 'retained_count', 'retained_on', 'created_delta', 'completed_delta', 'failed_delta', 'delta_on', 'delta_seconds', 'wait_bins', 'run_bins', 'ready_oldest_seconds', 'ready_history', 'heartbeat_seconds', 'notify', 'singletons_active', 'monitor_claim_on', 'monitor_on', 'maintain_on', 'created_on', 'updated_on']),
      queue_stats: columns(['id', 'name', 'deferred_count', 'queued_count', 'ready_count', 'active_count', 'failed_count', 'total_count', 'created_delta', 'completed_delta', 'failed_delta', 'delta_seconds', 'delta_on', 'wait_bins', 'run_bins', 'ready_oldest_seconds', 'captured_on']),
      schedule: columns(['name', 'key', 'kind', 'cron', 'timezone', 'data', 'options', 'created_on', 'updated_on', 'last_job_id']),
      subscription: columns(['event', 'name', 'created_on', 'updated_on']),
      version: columns(['version', 'cron_on', 'bam_on', 'flow_on', 'reindex_on', 'monitor_backoff_on']),
      warning: columns(['id', 'type', 'message', 'data', 'created_on']),
    },
  },
  // The approval commands name finance.proposal.approve, which the finance manifest declares. Its own: reading private messages
  // (#2303, plan docs/plan/conversations.md section 8), which conversation_access asks of the database. The Service inbox (CV3, #2306) seeds it
  // for desk.agent: owners, admins and the holders of that role read private messages, other members and viewers never.
  permissions: [
    { key: 'kernel.conversation.direct.read', risk: 'R1', defaultRoles: ['desk.agent'] },
    { key: 'kernel.conversation.direct.write', risk: 'R1', defaultRoles: ['desk.agent'] },
    // "Làm việc với Vy" (ADR-0049 decision 10): the base roles owner, admin and member hold it by default; these are the preset roles that grant it.
    { key: 'vy.use', risk: 'R1', defaultRoles: ['crm.sales', 'desk.agent', 'external_accountant', 'finance.accountant', 'finance.chief_accountant', 'hr.manager', 'social.marketer'] },
  ],
  // Its entities (#1656), each with its table: every type its commands name as their audit target, the records the
  // kernel numbers, and the records other code names by type; apps/kernel/test/manifest.db.test.ts checks them.
  entities: [
    { type: 'kernel.agent', table: 'agent', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.ai_run', table: 'ai_run', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.calendar_connection', table: 'calendar_connection', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.channel_connection', table: 'channel_connection', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.contact_point', table: 'contact_point', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.conversation', table: 'conversation', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.conversation_attachment', table: 'conversation_attachment', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.conversation_draft', table: 'conversation_draft', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.conversation_identity', table: 'conversation_identity', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.conversation_message', table: 'conversation_message', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.file', table: 'file', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.file_upload', table: 'file_upload', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.inbox_item', table: 'inbox_item', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.kill_switch', table: 'kill_switch', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.legal_entity', table: 'legal_entity', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.meeting_platform_connection', table: 'meeting_platform_connection', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.meeting_platform_recording', table: 'meeting_platform_recording', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.member_invite', table: 'member_invite', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.member_vy_memory', table: 'member_vy_memory', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.number_allocation', table: 'number_allocation', legalEntityScoped: true, audit: 'append_only' },
    { type: 'kernel.party', table: 'party', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.position', table: 'position', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.proposal', table: 'proposal', legalEntityScoped: true, audit: 'command' },
    { type: 'kernel.role_assignment', table: 'role_assignment', legalEntityScoped: true, audit: 'command' },
    { type: 'kernel.saved_reply', table: 'saved_reply', legalEntityScoped: false, audit: 'command' },
    { type: 'kernel.task', table: 'task', legalEntityScoped: true, audit: 'command' },
  ],
  // Its screens in the app and its menu items (#1652), kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.kernel,
});
