// The crm module's manifest (plan §5.2, #1588, #1599): the tables it owns and the class of every column. A migration
// that adds or drops a table or column of these schemas changes this list in the same PR; apps/kernel/test/manifest.db.test.ts
// checks it against the catalog. A column is internal unless the second argument of columns() classifies it.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const crmManifest = defineModule({
  id: 'crm',
  dependsOn: ['kernel'],
  tables: {
    ludy_crm: {
      activity_log: columns(['org_id', 'id', 'kind', 'channel', 'deal_id', 'party_id', 'occurred_at', 'duration_min', 'outcome', 'next_step_due_on', 'linked_task_id', 'created_by_user_id', 'created_at', 'updated_at', 'deleted_at'], { title: 'pii', attendees: 'pii', summary: 'pii', next_step_text: 'pii' }),
      // Cross-channel attribution touches per contact and immutable deal snapshots (#12390, Wave F4): sanitized UTM/source codes only, scrubbed on PDPL erasure while keeping source_kind for aggregates.
      attribution_touch: columns(['org_id', 'id', 'party_id', 'deal_id', 'touch_role', 'source_kind', 'source_ref_id', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'referrer_host', 'touched_at', 'created_at', 'updated_at']),
      booking: columns(['org_id', 'id', 'event_type_id', 'starts_at', 'ends_at', 'status', 'refusal', 'calendar_event_id', 'party_id', 'time_zone', 'request_token_sha256', 'created_at', 'decided_at', 'revision', 'manage_request_id', 'manage_action', 'manage_starts_at', 'manage_requested_at', 'manage_outcome', 'cancelled_at', 'hold_event_ids', 'meeting_state', 'meeting_url', 'deal_id', 'deal_link_source', 'deal_vouched_party_id', 'manage_ask_window_at', 'manage_ask_count', 'prep_starts_at', 'prep_at', 'prep_state', 'zns_consent_at', 'zns_consent_version', 'zns_consent_source', 'zns_consent_confirmed_by', 'zns_consent_confirmed_at', 'party_unverified', 'party_verified_by', 'party_verified_at', 'no_show_at', 'no_show_by', 'rebook_invited_at', 'rebook_invited_by', 'due_back_snoozed_until', 'attribution', 'deposit_amount', 'deposit_currency', 'deposit_status', 'deposit_payment_code', 'deposit_expires_at', 'deposit_expired_at', 'deposit_proposed_at', 'deposit_proposed_source', 'deposit_proposed_ref_id', 'deposit_proposed_amount', 'deposit_dismissed_source', 'deposit_dismissed_ref_id', 'deposit_dismissed_paired_ref_id', 'deposit_paid_at', 'deposit_paid_by', 'deposit_paid_source', 'deposit_paid_ref_id', 'deposit_paid_amount', 'deposit_refund_marked_at', 'deposit_refund_marked_by', 'deposit_refund_credits', 'deposit_reminded_at', 'deposit_reminded_by', 'attended_at', 'attended_by'], { visitor_name: 'pii', email: 'contact', phone: 'contact', note: 'pii', prep_summary: 'pii', prep_points: 'pii' }),
      booking_feed: columns(['org_id', 'id', 'user_id', 'token_sha256', 'created_at', 'revoked_at']),
      booking_zns_config: columns(['org_id', 'id', 'enabled', 'channel_connection_id', 'template_id', 'template_name', 'template_preview', 'unit_cost_vnd', 'monthly_cap_vnd', 'approved_by', 'approved_at', 'updated_by', 'updated_at']),
      booking_zns_send: columns(['org_id', 'id', 'booking_id', 'order_id', 'shipment_id', 'notice_type', 'channel_connection_id', 'template_id', 'month_key', 'lead', 'cost_vnd', 'status', 'provider_msg_id', 'error_code', 'proposal_id', 'requested_by', 'created_at', 'settled_at', 'phone_hash', 'claimed_at']),
      company_dossier: columns(['org_id', 'id', 'party_id', 'deal_id', 'source_file_id', 'status', 'created_by_user_id', 'created_at', 'updated_at'], { source_filename: 'pii', deck_claims: 'pii', public_verified: 'pii', unverified_and_questions: 'pii' }),
      // CRM custom fields (#12122, Wave D2): field labels, select option labels, and free-text values are classified pii for PDPL find/erase coverage.
      custom_field_definition: columns(['org_id', 'id', 'entity_type', 'key', 'field_type', 'data_class', 'position', 'archived_at', 'created_by', 'created_at', 'updated_at'], { name: 'pii', options: 'pii' }),
      custom_field_value: columns(['org_id', 'id', 'field_id', 'entity_type', 'entity_id', 'party_id', 'deal_id', 'numeric_value', 'date_value', 'bool_value', 'option_key', 'source', 'human_verified_at', 'updated_by', 'created_at', 'updated_at'], { text_value: 'pii' }),
      // Post-order and post-booking CSAT collector and verified testimonials (#12508, Wave G4): customer comment, optional public display name, and internal recovery note are pii for PDPL find/erase coverage.
      customer_feedback: columns(['org_id', 'id', 'party_id', 'source_kind', 'sales_order_id', 'booking_id', 'token_hash', 'expires_at', 'created_by', 'revoked_at', 'revoked_by', 'submitted_at', 'rating', 'public_consent', 'moderation_status', 'moderated_by', 'moderated_at', 'recovery_status', 'recovery_resolved_by', 'recovery_resolved_at', 'erased_at', 'created_at', 'updated_at'], { comment: 'pii', display_name: 'pii', recovery_note: 'pii' }),
      // The hash of a unified customer self-service hub capability token, optional expiry, revocation metadata, and view metrics (#12389): no free text.
      customer_portal_link: columns(['org_id', 'id', 'party_id', 'token_sha256', 'expires_at', 'created_by', 'created_at', 'revoked_at', 'revoked_by', 'first_viewed_at', 'last_viewed_at', 'views']),
      // Per-canonical-customer referral codes (#12507, Wave G3): structured uppercase codes and status only, no free text.
      customer_referral_code: columns(['org_id', 'id', 'party_id', 'code', 'status', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      // Customer prepaid service packages (#12506, Wave G2): custom name and staff notes are classified pii for PDPL find/erase coverage; session counts, money, and status are internal.
      customer_service_pack: columns(['org_id', 'id', 'party_id', 'template_id', 'sales_order_id', 'quote_id', 'total_sessions', 'remaining_sessions', 'price', 'currency', 'eligible_event_type_ids', 'granted_at', 'expires_at', 'status', 'renewal_reminded_at', 'renewal_reminded_by', 'created_by', 'created_at', 'updated_by', 'updated_at'], { name: 'pii', notes: 'pii' }),
      deal: columns(['org_id', 'id', 'party_id', 'amount', 'currency', 'stage_id', 'sort_key', 'expected_close', 'owner_user_id', 'closed_at', 'version', 'created_by', 'created_at', 'updated_by', 'updated_at', 'actor_origin', 'tainted', 'ai_grant_id', 'source_conversation_id', 'referred_by_party_id', 'referred_by_origin', 'referral_won_at'], { title: 'pii', lost_reason: 'pii' }),
      // A reason code, a state and dates: no text, so every column is internal (the deal's own title stays in ludy_crm.deal).
      deal_next_step: columns(['org_id', 'id', 'deal_id', 'reason', 'assignee_user_id', 'since_on', 'raised_at', 'status', 'snoozed_until', 'resolved_at', 'resolved_by', 'closed_reason']),
      deal_setting: columns(['org_id', 'id', 'stale_days', 'set_by', 'created_at', 'updated_at', 'booking_prep_on', 'quiet_customer_days']),
      // Append-only stage transition log for pipeline conversion analytics (#9188): IDs and timestamp only, no free text.
      deal_stage_history: columns(['org_id', 'id', 'deal_id', 'from_stage_id', 'to_stage_id', 'changed_by', 'changed_at']),
      dy_action_bundle: columns(['org_id', 'id', 'deal_id', 'party_id', 'conversation_id', 'source_kind', 'source_id', 'source_occurred_at', 'source_version', 'context_message_ids', 'idempotency_key', 'origin', 'coworker', 'tainted', 'ai_grant_id', 'agent_run_ref', 'wake_event_id', 'status', 'applied_items', 'edited_before_approve', 'decided_by', 'decided_at', 'expires_at', 'created_at', 'updated_at'], { items: 'pii' }),
      // BYO external enrichment connectors and human-reviewed external enrichment proposals (#9548):
      // connector API keys stay sealed in definer-only enrichment_connector_secret; external proposals stage tainted candidates.
      enrichment_connector: columns(['org_id', 'id', 'preset', 'name', 'endpoint_url', 'auth_mode', 'auth_header_name', 'masked_key_suffix', 'enabled', 'last_tested_at', 'last_test_status', 'last_error_code', 'created_by', 'updated_by', 'created_at', 'updated_at']),
      enrichment_connector_secret: columns(['org_id', 'id', 'connector_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      enrichment_external_proposal: columns(['org_id', 'id', 'party_id', 'connector_id', 'source', 'field', 'tainted', 'actor_origin', 'ai_grant_id', 'status', 'created_by', 'decided_by', 'decided_at', 'created_at', 'updated_at'], { source_label: 'pii', proposed_value: 'pii' }),
      enrichment_run: columns(['org_id', 'id', 'trigger_kind', 'status', 'requested_limit', 'include_mst', 'include_website', 'scanned_count', 'mst_hit_count', 'website_hit_count', 'logo_hit_count', 'suggestion_count', 'error_count', 'stop_reason', 'results', 'created_by', 'created_at', 'started_at', 'finished_at']),
      enrichment_schedule: columns(['org_id', 'id', 'cadence', 'next_run_at', 'last_run_at', 'last_run_id', 'updated_by', 'created_at', 'updated_at']),
      event_type: columns(['org_id', 'id', 'slug', 'title', 'description', 'duration_min', 'buffer_before_min', 'buffer_after_min', 'min_notice_min', 'horizon_days', 'daily_limit', 'location_kind', 'location_value', 'host_user_id', 'active', 'created_by', 'created_at', 'updated_by', 'updated_at', 'assignment', 'co_host_user_ids', 'due_back_days', 'deposit_required', 'deposit_amount', 'deposit_currency', 'deposit_hold_minutes', 'max_attendees', 'waitlist_enabled']),
      // Group classes, workshops, and capacity-capped event sessions with waitlist (#12628, Wave H2).
      group_session: columns(['org_id', 'id', 'event_type_id', 'host_user_id', 'calendar_event_id', 'title', 'description', 'starts_at', 'ends_at', 'max_attendees', 'waitlist_enabled', 'location_kind', 'location_text', 'status', 'cancelled_at', 'cancelled_by', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      group_session_registration: columns(['org_id', 'id', 'session_id', 'party_id', 'status', 'source', 'waitlist_position', 'service_pack_id', 'credit_ledger_id', 'deposit_status', 'deposit_amount', 'deposit_currency', 'deposit_payment_code', 'deposit_expires_at', 'deposit_paid_at', 'request_token_sha256', 'checked_in_at', 'checked_in_by', 'promoted_at', 'promoted_by', 'waitlist_offered_at', 'waitlist_offered_by', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'created_by', 'created_at', 'updated_by', 'updated_at'], { visitor_name: 'pii', email: 'contact', phone: 'contact', note: 'pii' }),
      import_batch: columns(['org_id', 'id', 'status', 'on_duplicate', 'total_rows', 'new_rows', 'duplicate_rows', 'conflict_rows', 'invalid_rows', 'created_rows', 'updated_rows', 'new_companies', 'created_companies', 'linked_rows', 'created_by', 'created_at', 'decided_at'], { filename: 'pii' }),
      import_row: columns(['org_id', 'id', 'batch_id', 'row_no', 'kind', 'outcome', 'reason', 'match_party_id', 'company_state', 'company_party_id'], { name: 'pii', company_name: 'pii', tax_code: 'national_id_if_individual', address: 'contact', email: 'contact', phone: 'contact', custom_fields: 'pii' }),
      // Multi-line combo bundles and component lines (#12509, Wave G5): org-configured catalog templates, no personal data.
      item_bundle: columns(['org_id', 'id', 'code', 'name', 'description', 'currency', 'pricing_mode', 'bundle_price', 'discount_percent', 'status', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      item_bundle_line: columns(['org_id', 'id', 'bundle_id', 'line_no', 'stock_item_id', 'quote_preset_id', 'description', 'unit', 'quantity', 'unit_price', 'vat_rate', 'created_at', 'updated_at']),
      // Customer loyalty tiers and per-party repeat-buyer LTV projection (#12391, Wave F5; optional price_list_id #12509, Wave G5): manual_override_reason is free text (pii) for PDPL find/erase coverage; tier names/thresholds/LTV figures are internal.
      loyalty_tier: columns(['org_id', 'id', 'code', 'name', 'min_spend', 'currency', 'window_mode', 'accent_color', 'position', 'price_list_id', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      order_zns_template: columns(['org_id', 'id', 'notice_type', 'enabled', 'template_id', 'template_name', 'template_preview', 'param_map', 'unit_cost_vnd', 'approved_by', 'approved_at', 'updated_by', 'updated_at']),
      party_attention_seen: columns(['org_id', 'id', 'user_id', 'party_id', 'kind', 'target_id', 'seen_event_at', 'seen_at']),
      party_loyalty: columns(['org_id', 'id', 'party_id', 'currency', 'ltv_total', 'window_spend', 'order_count', 'window_order_count', 'last_order_at', 'computed_tier_id', 'computed_tier_code', 'manual_tier_id', 'effective_tier_id', 'effective_tier_code', 'previous_tier_code', 'tier_upgraded_at', 'computed_at', 'updated_by', 'updated_at'], { manual_override_reason: 'pii' }),
      // Target Accounts, Contact Lifecycle Stage, Tags & Soft Archive (#9551 Slice 2, #11198; optional price_list_id #12509): free-text target_notes and tags are pii; stage/tier/owner/archive timestamps and price_list_id are internal.
      party_profile: columns(['org_id', 'id', 'party_id', 'lifecycle_stage', 'target_tier', 'target_owner_user_id', 'price_list_id', 'updated_by', 'created_at', 'updated_at', 'archived_at', 'archived_by'], { target_notes: 'pii', tags: 'pii' }),
      party_whatsapp_consent: columns(['org_id', 'id', 'party_id', 'phone_hash', 'consent_version', 'consent_source', 'consented_at', 'confirmed_by', 'confirmed_at', 'revoked_at', 'revoked_by']),
      party_zns_consent: columns(['org_id', 'id', 'party_id', 'phone_hash', 'consent_version', 'consent_source', 'consented_at', 'confirmed_by', 'confirmed_at', 'revoked_at', 'revoked_by']),
      pipeline: columns(['org_id', 'id', 'name', 'is_default', 'position', 'archived_at', 'created_at', 'updated_at']),
      pipeline_stage: columns(['org_id', 'id', 'pipeline_id', 'name', 'kind', 'position', 'win_probability', 'created_at', 'updated_at']),
      // Wake-driven Dy pre-meeting brief drafts for upcoming confirmed customer bookings and org-visible CRM-linked meetings (#9751):
      // summary, points, and facts may carry customer deal context and are classified pii for PDPL find/erase coverage.
      pre_meeting_brief: columns(['org_id', 'id', 'target_kind', 'target_id', 'target_starts_at', 'party_id', 'deal_id', 'status', 'origin', 'tainted', 'quiet_days', 'quiet_threshold_days', 'decided_by', 'decided_at', 'expires_at', 'created_at', 'updated_at'], { summary: 'pii', points: 'pii', facts: 'pii' }),
      // Customer-group and loyalty-tier price lists with per-item overrides and min-quantity breaks (#12509, Wave G5): org-configured catalog pricing, no personal data.
      price_list: columns(['org_id', 'id', 'code', 'name', 'description', 'currency', 'default_discount_percent', 'status', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      price_list_item: columns(['org_id', 'id', 'price_list_id', 'target_kind', 'stock_item_id', 'quote_preset_id', 'item_key', 'item_label', 'unit', 'min_quantity', 'pricing_mode', 'fixed_unit_price', 'discount_percent', 'floor_unit_price', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      // Promo and voucher codes for Quotes, Sales Orders, and Landing Pages (#12387, Wave F1; #12507 restricted_party_id): org-configured catalog strings and structured redemption accounting, no personal data.
      promo_code: columns(['org_id', 'id', 'code', 'name', 'description', 'discount_kind', 'discount_value', 'currency', 'min_order_amount', 'max_discount_amount', 'starts_at', 'expires_at', 'max_total_uses', 'max_uses_per_party', 'redemption_count', 'status', 'version', 'created_by', 'created_at', 'updated_by', 'updated_at', 'restricted_party_id']),
      promo_redemption: columns(['org_id', 'id', 'promo_code_id', 'target_kind', 'quote_id', 'sales_order_id', 'party_id', 'currency', 'order_subtotal', 'discount_amount', 'status', 'applied_by', 'applied_at', 'released_by', 'released_at', 'release_reason']),
      // The quote's free text is `remarks` (the API and the screens say notes): a column named `notes` is a personal-data fact of its own. Every text column is free text a
      // person typed and may name someone, so it is pii; the number, the status and the amounts are internal.
      quote: columns(['org_id', 'id', 'deal_id', 'party_id', 'number', 'revision', 'revises_id', 'status', 'valid_until', 'currency', 'sent_localization_pack', 'subtotal', 'vat_amount', 'total', 'promo_code_id', 'promo_code', 'promo_discount_amount', 'sent_at', 'sent_via', 'first_viewed_at', 'decided_at', 'accepted_envelope_id', 'accepted_at', 'accepted_line_nos', 'accepted_idempotency_key', 'customer_response_action', 'customer_response_reason_code', 'customer_response_at', 'customer_response_idempotency_key', 'sent_pdf_sha256', 'issuer_entity_id', 'version', 'created_by', 'created_at', 'updated_by', 'updated_at', 'seller_logo_file_id', 'seller_logo_frozen', 'actor_origin', 'tainted', 'payment_code', 'payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'], { remarks: 'pii', terms: 'pii', decline_reason: 'pii', accepted_by_name: 'pii', accepted_note: 'pii', customer_response_note: 'pii', buyer_name: 'pii', buyer_tax_code: 'national_id_if_individual', buyer_address: 'contact', buyer_email: 'contact', seller_name: 'pii', seller_tax_code: 'national_id_if_individual', seller_address: 'contact', seller_phone: 'contact', seller_email: 'contact', seller_bank_note: 'payment' }),
      quote_line: columns(['org_id', 'id', 'quote_id', 'line_no', 'kind', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'amount', 'vat_amount', 'stock_item_id', 'optional', 'selected', 'actor_origin', 'tainted'], { description: 'pii' }),
      // The hash of a public link's token, its expiry, who made and who revoked it, and how often it was opened: no text.
      quote_link: columns(['org_id', 'id', 'quote_id', 'token_sha256', 'expires_at', 'created_by', 'created_at', 'revoked_at', 'revoked_by', 'first_viewed_at', 'views']),
      quote_preset: columns(['org_id', 'id', 'name', 'description', 'unit', 'unit_price', 'vat_rate', 'active', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      quote_setting: columns(['org_id', 'id', 'valid_days', 'default_vat', 'set_by', 'created_at', 'updated_at', 'logo_file_id'], { default_terms: 'pii', phone: 'contact', email: 'contact', bank_note: 'payment' }),
      // Customer referral conversions and org referral program settings (#12507, Wave G3): structured IDs, amounts, and closed-enum codes only, no free text.
      referral_conversion: columns(['org_id', 'id', 'referral_code_id', 'referrer_party_id', 'referee_party_id', 'source_kind', 'source_ref_id', 'deal_id', 'sales_order_id', 'qualifying_amount', 'currency', 'status', 'rejection_reason', 'referee_promo_code_id', 'reward_promo_code_id', 'reward_issued_at', 'reward_month', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      referral_program: columns(['org_id', 'id', 'enabled', 'currency', 'referee_discount_kind', 'referee_discount_value', 'referee_max_discount_amount', 'referrer_reward_kind', 'referrer_reward_value', 'referrer_max_discount_amount', 'min_order_amount', 'monthly_reward_cap_per_referrer', 'voucher_validity_days', 'share_target_kind', 'share_target_slug', 'version', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      // Lightweight PDPL-safe per-rep writing style memory for Dy drafts (#9314): default_sign_off is user-typed free text (pii); salutation/length_pref/style_hints are closed-vocabulary internal preferences.
      rep_style_profile: columns(['org_id', 'id', 'user_id', 'salutation', 'length_pref', 'style_hints', 'created_at', 'updated_at'], { default_sign_off: 'pii' }),
      // Recurring retainers and auto-renewal cycle tracking (#12304, Wave E2): free-text title, notes, cancel_reason, and checkin_draft are classified pii for PDPL find/erase coverage.
      retainer: columns(['org_id', 'id', 'source_kind', 'source_deal_id', 'source_order_id', 'party_id', 'cadence', 'status', 'amount', 'currency', 'next_renewal_date', 'anchor_day', 'lead_days', 'target_pipeline_id', 'target_stage_id', 'owner_user_id', 'cycle_count', 'paused_at', 'cancelled_at', 'version', 'created_by', 'created_at', 'updated_by', 'updated_at'], { title: 'pii', notes: 'pii', cancel_reason: 'pii' }),
      retainer_cycle: columns(['org_id', 'id', 'retainer_id', 'cycle_no', 'renewal_date', 'renewal_deal_id', 'proposal_id', 'quote_id', 'status', 'proposal_skipped', 'ai_origin', 'opened_at', 'updated_at'], { checkin_draft: 'pii' }),
      // The sales order of an accepted quote, direct chat order, or self-service landing-page order (#2696, #12121, #12303, #12504, ADR-0050): the buyer snapshot is frozen at creation and classed as the quote's is; conversation_id, landing_page_id, source_channel, and payment fields are internal; the cancel reason is free text.
      sales_order: columns(['org_id', 'id', 'quote_id', 'deal_id', 'party_id', 'issuer_entity_id', 'number', 'order_date', 'status', 'currency', 'subtotal', 'vat_amount', 'total', 'promo_code_id', 'promo_code', 'promo_discount_amount', 'accepted_via', 'conversation_id', 'landing_page_id', 'source_channel', 'confirmed_at', 'cancelled_at', 'version', 'created_by', 'created_at', 'updated_by', 'updated_at', 'payment_code', 'payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'], { buyer_name: 'pii', buyer_tax_code: 'national_id_if_individual', buyer_address: 'contact', buyer_email: 'contact', cancel_reason: 'pii' }),
      // The delivery of a sales order line or its reversal (#2697, #11937, ADR-0050 point 4): ids, a line number, a kind, a numeric quantity and a day; no text.
      sales_order_delivery: columns(['org_id', 'id', 'order_id', 'line_no', 'kind', 'quantity', 'delivered_on', 'reverses_id', 'reverses_kind', 'created_by', 'created_at']),
      sales_order_line: columns(['org_id', 'id', 'order_id', 'line_no', 'kind', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'amount', 'vat_amount', 'stock_item_id'], { description: 'pii' }),
      // The hash of a public order payment/tracking link's token, its expiry, who made and who revoked it, and how often it was opened (#12303): no text.
      sales_order_link: columns(['org_id', 'id', 'order_id', 'token_sha256', 'expires_at', 'created_by', 'created_at', 'revoked_at', 'revoked_by', 'first_viewed_at', 'views']),
      // Multi-carrier shipping config and order shipments (#6823, #8176, #8195, #12305): carrier tokens live solely in ludy_kernel.credential; sender and recipient fields are classified as contact/pii.
      sales_order_shipment: columns(['org_id', 'id', 'order_id', 'channel_connection_id', 'carrier', 'status', 'status_at', 'status_history', 'quoted_fee_vnd', 'actual_fee_vnd', 'cod_amount_vnd', 'cod_collected_vnd', 'weight_grams', 'service_type_id', 'to_district_id', 'to_ward_code', 'to_province_id', 'tracking_code', 'carrier_order_id', 'expected_delivery_at', 'error_code', 'proposal_id', 'created_by', 'created_at', 'quoted_at', 'queued_at', 'claimed_at', 'settled_at', 'pii_redacted_at', 'last_polled_at', 'next_poll_after', 'poll_backoff_count', 'cancel_requested_at'], { recipient_name: 'pii', recipient_phone: 'contact', recipient_address: 'contact', to_province: 'contact', to_district: 'contact' }),
      // Monthly/quarterly org and member Sales Revenue Targets in VND (#9551 Slice 2): dates, scope, ids and NUMERIC target_amount only; no free text.
      sales_target: columns(['org_id', 'id', 'period_kind', 'period_start', 'period_end', 'scope_kind', 'user_id', 'target_amount', 'currency', 'created_by_user_id', 'updated_by_user_id', 'created_at', 'updated_at']),
      // Prepaid service package templates (#12506, Wave G2): org-configured catalog packages, no personal data.
      service_pack_template: columns(['org_id', 'id', 'name', 'total_sessions', 'price', 'currency', 'validity_days', 'eligible_event_type_ids', 'active', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      // Append-only session credit ledger (#12506, Wave G2): IDs, closed entry_kind/reason_code, integer deltas, and timestamps; no free text.
      session_credit_ledger: columns(['org_id', 'id', 'pack_id', 'party_id', 'booking_id', 'entry_kind', 'delta', 'balance_after', 'reversed_entry_id', 'reason_code', 'actor_user_id', 'occurred_at', 'created_at']),
      shipping_carrier_config: columns(['org_id', 'id', 'carrier', 'channel_connection_id', 'shop_id', 'enabled', 'from_district_id', 'from_ward_code', 'from_province', 'from_district', 'from_province_id', 'default_service_type_id', 'last_test_status', 'last_tested_at', 'last_error_code', 'updated_by', 'updated_at'], { from_name: 'pii', from_phone: 'contact', from_address: 'contact' }),
      whatsapp_template: columns(['org_id', 'id', 'notice_type', 'enabled', 'template_name', 'language_code', 'display_name', 'template_preview', 'param_map', 'unit_cost_vnd', 'approved_by', 'approved_at', 'updated_by', 'updated_at']),
      whatsapp_template_config: columns(['org_id', 'id', 'enabled', 'channel_connection_id', 'monthly_cap_vnd', 'default_unit_cost_vnd', 'approved_by', 'approved_at', 'updated_by', 'updated_at']),
      whatsapp_template_send: columns(['org_id', 'id', 'notice_type', 'party_id', 'booking_id', 'order_id', 'channel_connection_id', 'template_name', 'language_code', 'month_key', 'idempotency_key', 'cost_vnd', 'receipt_amount_vnd', 'receipt_date', 'status', 'transport_mode', 'provider_msg_id', 'error_code', 'proposal_id', 'requested_by', 'phone_hash', 'created_at', 'claimed_at', 'settled_at']),
    },
  },
  // It owns no permission: no command of the module declares one and no role grants one.
  permissions: [],
  // Its entities (#1656), each with its table: every type its commands name as their audit target, the records the
  // kernel numbers, and the records other code names by type; apps/kernel/test/manifest.db.test.ts checks them.
  entities: [
    { type: 'crm.activity', table: 'activity_log', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.attribution_touch', table: 'attribution_touch', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.booking', table: 'booking', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.company_dossier', table: 'company_dossier', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.custom_field', table: 'custom_field_definition', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.customer_feedback', table: 'customer_feedback', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.customer_referral_code', table: 'customer_referral_code', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.customer_service_pack', table: 'customer_service_pack', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.deal', table: 'deal', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.dy_bundle', table: 'dy_action_bundle', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.enrichment_connector', table: 'enrichment_connector', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.enrichment_external_proposal', table: 'enrichment_external_proposal', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.group_session', table: 'group_session', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.group_session_registration', table: 'group_session_registration', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.import', table: 'import_batch', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.item_bundle', table: 'item_bundle', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.loyalty_tier', table: 'loyalty_tier', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.party_loyalty', table: 'party_loyalty', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.party_profile', table: 'party_profile', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.pipeline', table: 'pipeline', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.pre_meeting_brief', table: 'pre_meeting_brief', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.price_list', table: 'price_list', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.promo_code', table: 'promo_code', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.quote', table: 'quote', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.quote_preset', table: 'quote_preset', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.referral_conversion', table: 'referral_conversion', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.referral_program', table: 'referral_program', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.retainer', table: 'retainer', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.sales_order', table: 'sales_order', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.sales_target', table: 'sales_target', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.service_pack_template', table: 'service_pack_template', legalEntityScoped: false, audit: 'command' },
    { type: 'crm.stage', table: 'pipeline_stage', legalEntityScoped: false, audit: 'command' },
  ],
  // Its screens in the app and its menu items (#1652), kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.crm,
});
