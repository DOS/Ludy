// The finance module's manifest (plan §5.2, #1588, #1599, #1630): the tables it owns, the class of every column, and the
// permissions it owns. A migration that adds or drops a table or column of these schemas, or a role_permission row,
// changes this list in the same PR; apps/kernel/test/manifest.db.test.ts checks it against the catalog. A column is
// internal unless the second argument of columns() classifies it.
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const financeManifest = defineModule({
  id: 'finance',
  dependsOn: ['kernel'],
  tables: {
    ludy_finance: {
      account: columns(['code', 'name', 'parent_code', 'standard']),
      ad_invoice_posting: columns(['org_id', 'id', 'legal_entity_id', 'ad_invoice_id', 'journal_voucher_id', 'proposal_id', 'created_at']),
      balance_confirmation_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'party_id', 'direction', 'from_date', 'as_of_date', 'currency', 'opening_balance', 'period_debit', 'period_credit', 'closing_balance', 'unlinked_balance', 'open_invoices', 'status', 'link_token_hash', 'link_expires_at', 'link_revoked_at', 'link_issued_by', 'viewed_at', 'responded_at', 'dispute_note', 'dispute_claimed_amount', 'triage_status', 'triage_result', 'triaged_at', 'note', 'created_by', 'created_at', 'updated_at'],
        { entity_name: 'pii', entity_tax_code: 'national_id_if_individual', party_name: 'pii', party_tax_code: 'national_id_if_individual', responder_name: 'pii' },
      ),
      bank_account_number: columns(['org_id', 'id', 'legal_entity_id', 'bank_code', 'created_by', 'created_at'], { bank_account: 'payment', account_number: 'payment' }),
      bank_account_rule: columns(['org_id', 'id', 'legal_entity_id', 'key_version', 'account_code', 'confirmed_by', 'confirmed_at', 'source_voucher_id', 'created_at'], { key_hash: 'pii' }),
      bank_feed_account: columns(['org_id', 'id', 'legal_entity_id', 'channel_connection_id', 'cursor', 'last_synced_at', 'created_by', 'created_at', 'feed_from', 'last_pull_outcome', 'last_pull_outcome_at', 'last_pull_item', 'removed_line_ids'], { bank_account: 'payment', external_account_id: 'payment', account_number: 'payment' }),
      // The webhook hook key of a bank feed connection (#4203, Tingee S3): only the SHA-256 of the key in the address, the dates, generation/reject token (#4225), and the count of refused notices; definer-only.
      bank_feed_hook: columns(['org_id', 'id', 'channel_connection_id', 'key_sha256', 'generation', 'reject_token', 'created_at', 'rotated_at', 'last_seen_at', 'rejected_count', 'rejected_window_start', 'stopped_at']),
      bank_feed_listed_account: columns(['org_id', 'id', 'channel_connection_id', 'listed_at', 'currency'], { external_account_id: 'payment', display_name: 'pii', account_number: 'payment' }),
      bank_feed_notice_pending: columns(['seq', 'provider', 'received_at'], { external_account_id: 'payment' }),
      // Fixed 17-row backlog counter for bank_feed_webhook_notice (#4225): slot 0 tracks cumulative inserts,
      // slots 1..16 track sharded deletes via SKIP LOCKED under statement triggers; definer-only.
      bank_feed_webhook_backlog: columns(['slot', 'delta']),
      // A signed notice waiting for the worker (#4203): the request id, the provider's timestamp and signature, and the raw body (a payer's name and the transfer content: personal data), deleted on claim, and any notice older than ten minutes goes at the next claim or the nightly sweep (it can stay longer while the worker is down, or if Finance or the connector is switched off after it was stored, until the sweep runs again, an erasure or the org purge); definer-only.
      bank_feed_webhook_notice: columns(['org_id', 'id', 'hook_id', 'request_id', 'notice_timestamp', 'signature', 'received_at'], { body: 'pii' }),
      // MISA AMIS's callback results waiting for the worker (#3903): ids, codes and flags, and MISA's own capped text for a refusal (untrusted, never logged), deleted once the relay is done.
      bank_line: columns(['org_id', 'id', 'import_id', 'position', 'value_date', 'amount', 'running_balance', 'bank_ref', 'dedupe_key', 'ambiguous', 'created_by', 'created_at', 'legal_entity_id'], { bank_account: 'payment', counterparty_account: 'payment', description: 'pii' }),
      bank_line_voucher_link: columns(['org_id', 'id', 'legal_entity_id', 'bank_line_id', 'voucher_id', 'linked_by', 'linked_at', 'unlinked_by', 'unlinked_at']),
      bank_party_rule: columns(['org_id', 'id', 'legal_entity_id', 'kind', 'party_id', 'confirmed_by', 'confirmed_at', 'source_voucher_id', 'created_at'], { key_hash: 'pii', account_mask: 'payment' }),
      // The items an owner enters into the 90-day cash forecast (#5326): the label is the owner's own words and may name a person (a landlord, an employee), so it is classified pii: never sent to a model, never in an audit row.
      cash_forecast_item: columns(['org_id', 'id', 'legal_entity_id', 'category', 'direction', 'amount', 'first_date', 'recurrence', 'end_date', 'created_by', 'created_at', 'updated_at'], { label: 'pii' }),
      cash_voucher: columns(['org_id', 'id', 'voucher_type', 'number', 'voucher_date', 'cash_account', 'party_id', 'amount', 'proposal_id', 'created_by', 'created_at', 'bank_line_id', 'legal_entity_id', 'number_period', 'number_allocation_id', 'payroll_run_id', 'payroll_payment_kind', 'supplier_payment_id', 'fx_settlements', 'counter_bank_line_id', 'cost_object_kind', 'cost_object_code', 'cost_object_id'], { person_name: 'pii', description: 'pii' }),
      categorization_rule: columns(['org_id', 'id', 'vendor_party_id', 'match_kind', 'match_text', 'label', 'debit_account', 'confirmed_by', 'confirmed_at', 'source_document_id', 'created_at', 'legal_entity_id', 'direction']),
      channel_order: columns(['org_id', 'id', 'legal_entity_id', 'platform', 'order_no', 'ordered_at', 'created_at']),
      channel_order_line: columns(['org_id', 'id', 'legal_entity_id', 'order_id', 'line_key', 'sku', 'item_name', 'quantity', 'unit_price', 'amount', 'stage', 'lost_parcel', 'shipped_at', 'delivered_at', 'attempt', 'goods_back', 'goods_back_attempt', 'goods_back_by', 'goods_back_at', 'source_sha256', 'source_row', 'created_at', 'updated_at']),
      channel_settlement: columns(['org_id', 'id', 'legal_entity_id', 'platform', 'period_start', 'period_end', 'payout_ref', 'report_net', 'source_sha256', 'reversal_of', 'created_at']),
      channel_settlement_line: columns(['org_id', 'id', 'legal_entity_id', 'settlement_id', 'order_id', 'line_key', 'sales', 'seller_discount', 'commission', 'service_fee', 'payment_fee', 'shipping', 'tax_withheld', 'refund', 'other', 'net', 'source_row', 'adjustment', 'created_at']),
      chart: columns(['regime', 'version', 'name']),
      chart_account: columns(['regime', 'version', 'code', 'name', 'parent_code']),
      // What a person told Ludy about an entity and tax year for the CIT estimate (#6774) and Pair 7 tax risk audit (#8644): numbers, dates, flags, and carry-forward years/amounts, no names or free text.
      cit_year_input: columns(['org_id', 'id', 'legal_entity_id', 'tax_year', 'founded_on', 'filed_revenue', 'expected_revenue', 'related_company', 'has_related_party_transactions', 'prior_disallowed_interest_carryforward', 'registered_charter_capital', 'updated_by', 'created_at', 'updated_at']),
      collection_setting: columns(['org_id', 'id', 'terms_days', 'weekly_item', 'stock_lead_days', 'stock_expiry_warn_days', 'pre_due_days', 'enable_pre_due', 'enable_due_day', 'default_channel', 'set_by', 'created_at', 'updated_at']),
      cost_object_target: columns(['org_id', 'id', 'legal_entity_id', 'cost_object_kind', 'cost_object_code', 'target_budget', 'min_gross_margin_pct', 'created_by', 'created_at', 'updated_at']),
      customer_collection: columns(['org_id', 'id', 'party_id', 'terms_days', 'paused_until', 'set_by', 'created_at', 'updated_at']),
      depreciation_line: columns(['org_id', 'id', 'asset_id', 'month', 'amount', 'entry_id', 'created_at', 'legal_entity_id', 'generation']),
      // Tingee supplier batch payout / disbursement ("Chi ho") tables (#12946, Wave 26-1).
      disbursement_batch: columns(['org_id', 'id', 'legal_entity_id', 'provider', 'proposal_id', 'approved_by', 'approver_step_up_at', 'total_amount', 'currency', 'hold_until', 'status', 'cancelled_by', 'cancelled_at', 'cancel_reason', 'created_at', 'updated_at']),
      disbursement_batch_item: columns(['org_id', 'id', 'legal_entity_id', 'batch_id', 'supplier_payment_id', 'purchase_document_id', 'idempotency_key', 'amount', 'status', 'cap_date', 'submitting_at', 'dispatched_at', 'provider_tx_id', 'provider_code', 'settled_at', 'voucher_proposal_id', 'last_polled_at', 'created_at', 'updated_at']),
      disbursement_limit_policy: columns(['org_id', 'id', 'max_batch_amount_vnd', 'max_daily_amount_vnd', 'updated_by', 'updated_at', 'created_at']),
      disbursement_webhook_event: columns(['org_id', 'id', 'provider', 'external_tx_id', 'signature_sha512', 'processing_status', 'proposal_id', 'created_at']),
      disbursement_webhook_hook: columns(['org_id', 'id', 'channel_connection_id', 'hook_key_sha256', 'generation', 'created_at', 'rotated_at', 'last_seen_at', 'rejected_count', 'rejected_window_start', 'stopped_at']),
      disbursement_webhook_notice: columns(['org_id', 'id', 'hook_id', 'request_id', 'notice_timestamp', 'signature', 'received_at', 'next_attempt_at', 'attempt_count'], { body: 'pii' }),
      document_request: columns(['org_id', 'id', 'legal_entity_id', 'channel', 'status', 'due_date', 'remind_every_days', 'next_remind_at', 'last_reminded_at', 'note', 'link_token_hash', 'link_expires_at', 'link_revoked_at', 'link_issued_by', 'max_uploads', 'upload_count', 'general_file_ids', 'created_by', 'created_at', 'updated_at'], { recipient_name: 'pii', recipient_email: 'contact' }),
      document_request_item: columns(['org_id', 'id', 'legal_entity_id', 'request_id', 'bank_line_id', 'status', 'matched_document_id', 'resolved_at', 'received_file_ids', 'received_at', 'public_upload_count', 'created_at']),
      einvoice_connection: columns(['org_id', 'id', 'legal_entity_id', 'channel_connection_id', 'provider', 'last_test_state', 'last_tested_at', 'created_by', 'created_at'], { seller_tax_code: 'national_id_if_individual' }),
      einvoice_draft: columns(['org_id', 'id', 'legal_entity_id', 'state', 'series_id', 'invoice_date', 'currency', 'buyer_kind', 'buyer_party_id', 'subtotal', 'vat_amount', 'total', 'idempotency_key', 'provider_ref', 'issued_number', 'issued_at', 'authority_code', 'signed_file_id', 'pdf_file_id', 'error_code', 'submitted_at', 'next_check_at', 'check_attempts', 'channel_connection_id', 'created_by', 'created_at', 'updated_at', 'sale_date', 'buyer_identity_kind', 'correction_kind', 'original_draft_id', 'reason_code', 'agreement_file_id', 'correction_rate_basis', 'eod_transmission_state', 'eod_transmitted_at'], { pinned_seller_name: 'pii', buyer_tax_code: 'national_id_if_individual', buyer_name: 'pii', buyer_address: 'contact', buyer_email: 'contact', buyer_identity: 'national_id', buyer_nationality: 'national_id', late_reason: 'pii' }),
      einvoice_draft_line: columns(['org_id', 'id', 'legal_entity_id', 'draft_id', 'line_no', 'description', 'unit', 'quantity', 'unit_price', 'amount', 'vat_rate', 'vat_amount', 'source_kind', 'source_id', 'source_line_no']),
      einvoice_notice: columns(['org_id', 'id', 'legal_entity_id', 'draft_id', 'field', 'buyer_notice_state', 'buyer_notified_at', 'buyer_notice_mail_id', 'form_state', 'form_filed_at', 'created_by', 'created_at'], { correct_text: 'pii' }),
      einvoice_series: columns(['org_id', 'id', 'legal_entity_id', 'provider', 'template_no', 'symbol', 'description', 'is_default', 'created_by', 'created_at']),
      employee_advance: columns(
        ['org_id', 'id', 'legal_entity_id', 'party_id', 'advance_date', 'due_date', 'amount', 'settled_amount', 'currency', 'payout_account', 'status', 'proposal_id', 'payout_voucher_id', 'payout_journal_entry_id', 'created_by', 'created_at', 'updated_at'],
        { purpose: 'pii' },
      ),
      entry_review_mark: columns(['org_id', 'id', 'legal_entity_id', 'entry_id', 'rule', 'marked_by', 'created_at']),
      expense_budget: columns(['org_id', 'id', 'legal_entity_id', 'period_ym', 'category', 'budget_amount', 'warning_pct', 'created_by', 'created_at', 'updated_at']),
      expense_categorization_rule: columns(
        ['org_id', 'id', 'legal_entity_id', 'vendor_party_id', 'keyword', 'regime', 'expense_account_code', 'vat_rate_code', 'cost_object_kind', 'cost_object_code', 'cost_object_id', 'status', 'priority', 'evidence_count', 'source_kind', 'source_refs', 'created_by', 'approved_by', 'approved_at', 'rejected_by', 'rejected_at', 'disabled_by', 'disabled_at', 'created_at', 'updated_at'],
        { normalized_payee: 'pii', match_label: 'pii' },
      ),
      expense_claim: columns(
        ['org_id', 'id', 'legal_entity_id', 'party_id', 'kind', 'advance_id', 'claim_date', 'total_net', 'total_vat', 'total_amount', 'delta_amount', 'delta_mode', 'payout_account', 'has_vat_non_cash_risk', 'has_missing_invoice', 'ly_flags', 'status', 'proposal_id', 'settlement_journal_entry_id', 'delta_voucher_id', 'created_by', 'created_at', 'updated_at'],
        { title: 'pii' },
      ),
      expense_claim_line: columns(
        ['org_id', 'id', 'legal_entity_id', 'claim_id', 'line_no', 'expense_date', 'expense_account', 'amount_net', 'vat_amount', 'vat_deductible', 'total', 'payment_method', 'invoice_series', 'invoice_number', 'invoice_date', 'purchase_document_id', 'receipt_file_id', 'vat_non_cash_risk', 'missing_vat_invoice', 'cost_object_kind', 'cost_object_code', 'cost_object_id'],
        { description: 'pii', vendor_name: 'pii', vendor_tax_code: 'national_id_if_individual' },
      ),
      export_template: columns(['org_id', 'id', 'legal_entity_id', 'name', 'voucher_kind', 'sheet_name', 'date_format', 'columns', 'updated_by', 'created_by', 'created_at', 'updated_at']),
      fct_assessment: columns(['org_id', 'id', 'legal_entity_id', 'period', 'purchase_document_id', 'party_id', 'contract_mode', 'service_category', 'currency', 'foreign_amount', 'exchange_rate', 'base_vnd', 'cit_rate', 'vat_rate', 'cit_taxable_vnd', 'cit_amount_vnd', 'vat_taxable_vnd', 'vat_amount_vnd', 'deductible_vat', 'status', 'journal_entry_id', 'created_by', 'created_at', 'updated_at']),
      fixed_asset: columns(['org_id', 'id', 'kind', 'name', 'cost', 'asset_account', 'accumulated_account', 'expense_account', 'start_month', 'months', 'source_document_id', 'source_line_no', 'ended_month', 'end_reason', 'ended_by', 'created_by', 'created_at', 'legal_entity_id', 'regime', 'chart_version', 'brought_forward_amount', 'brought_forward_months']),
      fixed_asset_end_proposal: columns(['org_id', 'id', 'legal_entity_id', 'asset_id', 'proposal_id', 'created_at', 'created_by']),
      household_expense_group_map: columns(['expense_group', 'account_prefix', 'effective_from', 'source', 'status']),
      household_form_version: columns(['book', 'version', 'effective_from', 'name', 'pit_methods', 'source', 'status']),
      household_income_rate: columns(['revenue_over', 'effective_from', 'percent', 'source', 'status']),
      household_profile: columns(['org_id', 'id', 'legal_entity_id', 'effective_from', 'tax_group', 'pit_method', 'trades', 'einvoice_registered', 'vat_cut_eligible', 'created_by', 'created_at'], { representative_name: 'pii' }),
      // Per-line human confirm/override decisions on flagged non-deductible expenses in 02/CNKD-TNCN-QTT (#6782).
      household_qtt_expense_override: columns(['org_id', 'id', 'legal_entity_id', 'tax_year', 'entry_id', 'line_no', 'decision', 'decided_by', 'decided_at', 'created_at'], { note: 'pii' }),
      household_return_form_version: columns(['form', 'version', 'effective_from', 'name', 'pit_methods', 'source', 'status']),
      household_tax_reduction: columns(['kind', 'effective_from', 'cut_percent', 'revenue_ceiling', 'source', 'status']),
      household_threshold: columns(['code', 'effective_from', 'amount', 'source', 'status']),
      household_trade_rate: columns(['trade', 'effective_from', 'vat_percent', 'pit_percent', 'source', 'status']),
      input_vat_check: columns(['org_id', 'id', 'document_id', 'outcome', 'voucher_id', 'note', 'marked_by', 'created_at', 'legal_entity_id']),
      // Universal multi-file intake batches, Tier 1.5 learned classification rules, and per-file intake items (Wave 66a, #7989).
      intake_batch: columns(['org_id', 'id', 'legal_entity_id', 'status', 'created_by', 'created_at', 'updated_at'], { label: 'pii' }),
      intake_classification_rule: columns(['org_id', 'id', 'legal_entity_id', 'match_kind', 'match_text', 'target_kind', 'direction', 'confirmed_by', 'confirmed_at', 'source_item_id', 'created_at', 'updated_at']),
      intake_item: columns(['org_id', 'id', 'legal_entity_id', 'batch_id', 'file_id', 'content_type', 'status', 'target_kind', 'direction', 'confidence_tier', 'classifier_tier', 'warnings', 'matched_rule_id', 'routed_command', 'routed_entity_id', 'created_by', 'reclassified_by', 'reclassified_at', 'approved_by', 'approved_at', 'created_at', 'updated_at'], { filename: 'pii', reason: 'pii', extracted_preview: 'pii' }),
      journal_entry: columns(['org_id', 'id', 'entry_date', 'source_type', 'source_id', 'created_by', 'created_at', 'created_xact_id', 'created_xact_start', 'reverses_entry_id', 'search', 'source_revision', 'payload_sha256', 'legal_entity_id'], { description: 'pii' }),
      journal_line: columns(['org_id', 'entry_id', 'line_no', 'account_code', 'debit', 'credit', 'party_id', 'legal_entity_id', 'cost_object_kind', 'cost_object_code', 'cost_object_id'], { memo: 'pii' }),
      journal_voucher: columns(['org_id', 'id', 'number', 'voucher_date', 'proposal_id', 'created_by', 'created_at', 'closing_year', 'stock_closing_month', 'stock_count_id', 'payroll_run_id', 'settlement_id', 'payout_settlement_id', 'payout_bank_line_id', 'settlement_month', 'fee_document_id', 'surplus_count_id', 'legal_entity_id', 'number_period', 'number_allocation_id'], { description: 'pii' }),
      legal_entity_books: columns(['org_id', 'id', 'legal_entity_id', 'regime', 'chart_version', 'effective_from', 'created_by', 'created_at']),
      marketplace_column_check: columns(['org_id', 'id', 'file_id', 'platform', 'assignments', 'state', 'failure', 'refusal', 'requested_by', 'requested_at', 'finished_at', 'sheet'], { preview: 'pii' }),
      // The mapping of a marketplace report's columns a person confirmed (#4037): header texts of the mapped columns and their standard fields; no cell value, no sample, no buyer column.
      marketplace_column_profile: columns(['org_id', 'id', 'platform', 'header_row', 'columns', 'header_digest', 'confirmed_by', 'confirmed_at']),
      marketplace_connection: columns(['org_id', 'id', 'legal_entity_id', 'channel_connection_id', 'provider', 'platform', 'last_test_state', 'last_tested_at', 'poll_cursor', 'last_polled_at', 'last_poll_state', 'last_income_polled_at', 'last_income_poll_state', 'orders_waiting', 'created_by', 'created_at', 'app_key', 'authorize_state', 'authorize_state_hash', 'authorize_expires_at', 'authorize_by', 'authorize_code_key_id', 'reauthorize_by', 'authorize_pending_at', 'seller_ref', 'partner_app', 'auto_confirm', 'stock_writeback_enabled'], { authorize_code_envelope: 'sensitive' }),
      // The link between a marketplace connection and the staged file its poll ingested (#4250): ids and times only. It outlives the connection with no connection id and the time the connection went (#4284), so a purge can find the files.
      marketplace_connection_file: columns(['org_id', 'id', 'marketplace_connection_id', 'file_id', 'created_at', 'disconnected_at', 'ingested_by_system']),
      // A marketplace connection's push hook key (#4316, S1 of #4315): only the SHA-256 of the key in the address, the generation/token, the dates and the count of refused pushes; definer-only.
      marketplace_hook: columns(['org_id', 'id', 'marketplace_connection_id', 'kind', 'key_sha256', 'generation', 'reject_token', 'created_at', 'rotated_at', 'last_seen_at', 'rejected_count', 'rejected_window_start', 'stopped_at']),
      // A raw push waiting for the worker (#4316): the dedupe key, the header as sent and the body as bytes (treated as personal data), deleted when the worker claims it or after ten minutes; definer-only.
      marketplace_hook_notice: columns(['org_id', 'id', 'hook_id', 'dedupe_key', 'authorization_header', 'received_at'], { body: 'pii', request_url: 'pii' }),
      marketplace_party: columns(['org_id', 'id', 'legal_entity_id', 'platform', 'party_id', 'created_by', 'created_at']),
      marketplace_stock_listing: columns(['org_id', 'id', 'legal_entity_id', 'connection_id', 'item_id', 'warehouse_id', 'platform_item_id', 'platform_sku_id', 'platform_warehouse_id', 'seller_sku', 'safety_buffer', 'enabled', 'last_pushed_quantity', 'last_pushed_at', 'created_by', 'created_at', 'updated_at']),
      marketplace_stock_push_batch: columns(['org_id', 'id', 'legal_entity_id', 'connection_id', 'batch_digest', 'status', 'requested_by', 'requested_at', 'completed_at', 'total_items', 'succeeded_items', 'failed_items', 'ambiguous_items', 'created_at', 'updated_at']),
      marketplace_stock_push_item: columns(['org_id', 'id', 'legal_entity_id', 'batch_id', 'listing_id', 'item_id', 'warehouse_id', 'expected_on_hand', 'safety_buffer', 'pushed_quantity', 'status', 'error_code', 'provider_request_id', 'sent_at', 'completed_at', 'created_at', 'updated_at']),
      marketplace_vat_rate: columns(['org_id', 'id', 'legal_entity_id', 'effective_from', 'method', 'vat_percent', 'created_by', 'created_at']),
      micro_enterprise_profile: columns(['org_id', 'id', 'legal_entity_id', 'effective_from', 'enabled', 'vat_method', 'cit_method', 'created_by', 'created_at']),
      misa_amis_callback_pending: columns(['seq', 'org_refid', 'voucher_type', 'org_company_code', 'success', 'error_code', 'received_at', 'claimed_at', 'product'], { error_message: 'sensitive' }),
      // The item lookup columns (#4153): the typed search term and, for at most 10 minutes, the firm's own item codes and names are classified like a catalogue name (misa_amis_match.candidate_name); the member who asked, the dates and the fixed failure code are internal.
      misa_amis_connection: columns(['org_id', 'id', 'legal_entity_id', 'channel_connection_id', 'org_company_code', 'last_test_state', 'last_tested_at', 'created_by', 'created_at', 'product', 'default_service_item_code', 'default_sales_item_code', 'default_sales_stock_code', 'unit_aliases', 'item_lookup_state', 'item_lookup_requested_by', 'item_lookup_requested_at', 'item_lookup_expires_at', 'item_lookup_failure'], { item_lookup_term: 'pii', item_lookup_result: 'pii' }),
      // The check of a connection's vouchers against the firm's MISA catalogue (#4112): the last request, and what was found per party (its tax code) or item (its code). No catalogue name, address or tax code is kept.
      misa_amis_match: columns(['org_id', 'id', 'legal_entity_id', 'connection_id', 'kind', 'state', 'catalogue_code', 'catalogue_id', 'checked_at', 'confirmed_by', 'confirmed_at'], { match_key: 'national_id_if_individual', candidate_name: 'pii' }),
      misa_amis_match_check: columns(['org_id', 'id', 'legal_entity_id', 'connection_id', 'params', 'state', 'failure', 'requested_by', 'requested_at', 'finished_at']),
      misa_amis_push: columns(['org_id', 'id', 'legal_entity_id', 'connection_id', 'source_type', 'source_id', 'voucher_type', 'part', 'org_refid', 'org_refno', 'payload_digest', 'params', 'state', 'attempts', 'requested_by', 'requested_at', 'sent_at', 'answered_at', 'updated_at'], { reason: 'pii' }),
      misa_goods_code: columns(['org_id', 'id', 'account_code', 'item_code', 'warehouse_code', 'updated_by', 'updated_at']),
      misa_master_catalog: columns(['org_id', 'id', 'legal_entity_id', 'catalog_slot', 'entry_count', 'skipped_count', 'source_sha256', 'sync_mode', 'updated_by', 'created_at', 'updated_at', 'sync_status', 'pending_file_id', 'pending_mode', 'sync_error_code', 'sync_requested_at', 'sync_requested_by'], { catalog_entries: 'pii', pending_file_name: 'pii', sync_error_message: 'sensitive' }),
      // The open invoices behind an opening balance line of a customer or supplier (#6898): invoice numbers, dates and amounts, no names (the party is on the journal line they hang on).
      opening_invoice: columns(['org_id', 'id', 'legal_entity_id', 'entry_id', 'line_no', 'invoice_number', 'issue_date', 'due_date', 'amount', 'created_by', 'created_at']),
      org_account: columns(['org_id', 'id', 'code', 'name', 'parent_code', 'root_code', 'active', 'created_by', 'created_at', 'updated_by', 'updated_at']),
      // Append-only 1-page owner tax confirmation brief sign-offs (#8732, BRIEF-1): PII-free snapshot + SHA-256 fingerprints kept with the books.
      owner_tax_confirmation: columns(['org_id', 'id', 'legal_entity_id', 'period', 'ledger_fingerprint', 'brief_sha256', 'brief_snapshot', 'confirmed_by', 'confirmed_at', 'risk_level']),
      // Append-only tenant-isolated partner API access audit log (#11699, ADR-0070): structured endpoint, scope, status, and opaque request_ref only.
      partner_access_audit: columns(['org_id', 'id', 'grant_id', 'client_id', 'scope_used', 'http_method', 'endpoint', 'http_status', 'request_ref', 'created_at']),
      // Tingee payment collection and Virtual Accounts (VA) foundation (#9532) and live worker wiring (#12908):
      // collection intents, VA assignments, webhook event log, per-connection hook keys, and parked webhook notices.
      payment_collection_hook: columns(['org_id', 'id', 'channel_connection_id', 'key_sha256', 'generation', 'reject_token', 'created_at', 'rotated_at', 'last_seen_at', 'rejected_count', 'rejected_window_start', 'stopped_at']),
      payment_collection_intent: columns(['org_id', 'id', 'provider', 'reference_kind', 'reference_id', 'party_id', 'amount', 'currency', 'status', 'provider_intent_id', 'payment_url', 'qr_data', 'bank_code', 'expires_at', 'paid_at', 'cancelled_at', 'created_by', 'created_at', 'updated_at', 'legal_entity_id', 'paid_amount', 'dispatch_status', 'dispatch_error', 'channel_connection_id'], { virtual_account_number: 'payment', description: 'pii' }),
      payment_collection_webhook_event: columns(['org_id', 'id', 'provider', 'external_tx_id', 'intent_id', 'va_assignment_id', 'reference_id', 'amount', 'currency', 'paid_at', 'signature_sha512', 'processing_status', 'proposal_id', 'received_at', 'legal_entity_id'], { account_number: 'payment', raw_payload: 'pii' }),
      payment_collection_webhook_notice: columns(['org_id', 'id', 'hook_id', 'request_id', 'notice_timestamp', 'signature', 'received_at'], { body: 'pii' }),
      payment_reminder_log: columns(['org_id', 'id', 'legal_entity_id', 'party_id', 'channel', 'stage', 'notice_level', 'invoice_count', 'total', 'currency', 'memo', 'mail_message_id', 'external_message_id', 'status', 'sent_by', 'created_at']),
      // Single-row worker cursor tracking the last clean period balance verification pass (#1415); definer-only.
      period_balance_cursor: columns(['id', 'last_clean_at', 'last_full_pass_at', 'last_checked_entry_created_at', 'last_checked_entry_id', 'last_mode', 'last_checked_entries', 'updated_at']),
      period_balance_delta: columns(['org_id', 'id', 'entry_id', 'account_code', 'period_month', 'debit', 'credit', 'line_count', 'legal_entity_id']),
      // Month-end open-item carry-forward snapshots (#8732, BRIEF-1): PII-free metadata carried into next month on period lock.
      period_carry_forward: columns(['org_id', 'id', 'legal_entity_id', 'from_month', 'to_month', 'item_kind', 'source_ref', 'summary_code', 'metadata', 'status', 'created_at', 'resolved_at', 'resolved_by']),
      period_lock: columns(['org_id', 'id', 'locked_from', 'locked_through', 'updated_by', 'updated_at', 'legal_entity_id']),
      period_review_query: columns(['org_id', 'id', 'legal_entity_id', 'period_ym', 'voucher_id', 'bank_line_id', 'status', 'created_by', 'created_at', 'updated_at', 'resolved_by', 'resolved_at'], { subject: 'pii', question: 'pii', replies: 'pii' }),
      period_review_signoff: columns(['org_id', 'id', 'legal_entity_id', 'period_ym', 'status', 'reviewer_user_id', 'reviewer_role', 'signed_at', 'created_at', 'updated_at'], { notes: 'pii' }),
      portal_invoice_list: columns(['org_id', 'id', 'period', 'file_id', 'filename', 'status', 'error', 'row_count', 'list_from', 'list_to', 'skipped_count', 'created_by', 'created_at', 'recorded_at', 'removed_at', 'removed_by', 'own_sales_count', 'other_buyer_count', 'legal_entity_id', 'direction'], { buyer_tax_code: 'national_id_if_individual', skipped: 'pii' }),
      portal_invoice_row: columns(['org_id', 'list_id', 'row_no', 'template', 'series', 'number', 'issue_date', 'currency', 'subtotal', 'vat_amount', 'total', 'status', 'status_label', 'check_result', 'legal_entity_id'], { seller_tax_code: 'national_id_if_individual', buyer_tax_code: 'national_id_if_individual', seller_name: 'pii', buyer_name: 'pii' }),
      purchase_document: columns(['org_id', 'id', 'party_id', 'invoice_series', 'invoice_number', 'invoice_date', 'due_date', 'currency', 'subtotal', 'vat_amount', 'total', 'payment_method', 'tax_authority_code', 'source_file_id', 'proposal_id', 'created_by', 'created_at', 'replaces_document_id', 'direction', 'correction_kind', 'corrects_document_id', 'corrected_series', 'corrected_number', 'corrected_date', 'exchange_rate', 'exchange_rate_source', 'foreign_subtotal', 'foreign_vat_amount', 'foreign_total', 'legal_entity_id'], { search: 'pii' }),
      purchase_document_void: columns(['org_id', 'document_id', 'reversal_entry_id', 'reason', 'voided_by', 'created_at', 'legal_entity_id']),
      purchase_line: columns(['org_id', 'document_id', 'line_no', 'description', 'unit', 'quantity', 'unit_price', 'amount', 'vat_rate', 'vat_amount', 'debit_account', 'credit_account', 'legal_entity_id', 'source_kind', 'source_id', 'source_line_no', 'cost_object_kind', 'cost_object_code', 'cost_object_id']),
      purchase_tax_rate: columns(['org_id', 'document_id', 'row_no', 'vat_rate', 'taxable_amount', 'vat_amount', 'legal_entity_id']),
      // Recurring fixed-expense voucher generation log and templates (#7929, Wave 65a; Refs #7892): label is the owner's own words and may name a person (landlord, contractor), so it is classified pii.
      recurring_expense_generation: columns(['org_id', 'id', 'legal_entity_id', 'template_id', 'period_ym', 'proposal_id', 'template_editor_ids', 'created_by', 'created_at']),
      recurring_expense_template: columns(['org_id', 'id', 'legal_entity_id', 'category', 'voucher_type', 'amount', 'party_id', 'expense_account', 'cash_account', 'day_of_month', 'active', 'cost_object_kind', 'cost_object_code', 'created_by', 'editor_user_ids', 'created_at', 'updated_at'], { label: 'pii' }),
      // Recurring customer invoice templates and append-only period generation log (#12904, Wave 25-5): label is the owner's own words and may name a person, so it is classified pii.
      recurring_invoice_generation: columns(['org_id', 'id', 'legal_entity_id', 'template_id', 'period_ym', 'einvoice_draft_id', 'payment_collection_intent_id', 'created_by', 'created_at']),
      recurring_invoice_template: columns(['org_id', 'id', 'legal_entity_id', 'party_id', 'frequency', 'day_of_month', 'currency', 'lines_json', 'auto_payment_link', 'active', 'created_by', 'created_at', 'updated_at'], { label: 'pii' }),
      // Recurring sales invoice schedules and idempotent period run log (#10100, Wave 5C-A1; Refs #10099, #13038): name, buyer details, and note may name a person and are classified accordingly.
      recurring_sales_invoice: columns(['org_id', 'id', 'legal_entity_id', 'status', 'cadence', 'day_of_month', 'start_date', 'end_date', 'next_run_on', 'last_run_on', 'series_id', 'currency', 'buyer_kind', 'buyer_party_id', 'lines', 'attach_payment_link', 'created_by', 'created_at', 'updated_at'], { name: 'pii', buyer_tax_code: 'national_id_if_individual', buyer_name: 'pii', buyer_address: 'contact', buyer_email: 'contact', note: 'pii' }),
      recurring_sales_invoice_run: columns(['org_id', 'id', 'legal_entity_id', 'schedule_id', 'billing_period', 'run_date', 'trigger_kind', 'status', 'einvoice_draft_id', 'payment_collection_intent_id', 'error_code', 'created_by', 'created_at']),
      stock_alias: columns(['org_id', 'id', 'legal_entity_id', 'item_id', 'source', 'alias_key', 'factor', 'source_unit', 'created_by', 'created_at']),
      stock_costing_policy: columns(['org_id', 'id', 'legal_entity_id', 'fiscal_year', 'method', 'set_by', 'created_at', 'updated_at']),
      stock_count: columns(['org_id', 'id', 'legal_entity_id', 'count_date', 'status', 'note', 'loss_norm_percent', 'created_by', 'created_at', 'confirmed_by', 'confirmed_at', 'voucher_id', 'warehouse_id']),
      stock_count_line: columns(['org_id', 'id', 'legal_entity_id', 'count_id', 'item_id', 'counted_quantity', 'unit_cost', 'lot_id']),
      stock_item: columns(['org_id', 'id', 'legal_entity_id', 'code', 'name', 'unit', 'kind', 'stock_account', 'trade', 'active', 'track_lots', 'created_by', 'created_at', 'updated_at']),
      stock_lot: columns(['org_id', 'id', 'legal_entity_id', 'item_id', 'lot_code', 'manufacture_date', 'expiry_date', 'note', 'active', 'created_by', 'created_at', 'updated_at']),
      stock_move: columns(['org_id', 'id', 'legal_entity_id', 'item_id', 'move_date', 'quantity', 'source_type', 'document_id', 'line_no', 'line_attempt', 'order_line_id', 'order_move', 'order_attempt', 'count_line_id', 'amount', 'crm_order_id', 'crm_order_line_no', 'reverses_move_id', 'return_of_move_id', 'is_opening', 'warehouse_id', 'transfer_line_id', 'transfer_side', 'lot_id', 'created_by', 'created_at']),
      stock_period: columns(['org_id', 'id', 'legal_entity_id', 'period_month', 'voucher_id', 'total_cost', 'closed_by', 'closed_at', 'costing_method']),
      stock_period_item: columns(['org_id', 'id', 'legal_entity_id', 'period_id', 'item_id', 'opening_quantity', 'opening_value', 'in_quantity', 'in_value', 'out_quantity', 'out_value', 'closing_quantity', 'closing_value', 'unit_cost']),
      stock_period_layer: columns(['org_id', 'id', 'legal_entity_id', 'period_id', 'item_id', 'layer_seq', 'source_date', 'source_move_id', 'remaining_quantity', 'unit_cost', 'remaining_value']),
      stock_transfer: columns(['org_id', 'id', 'legal_entity_id', 'transfer_no', 'transfer_date', 'from_warehouse_id', 'to_warehouse_id', 'status', 'note', 'created_by', 'confirmed_by', 'confirmed_at', 'created_at', 'updated_at']),
      stock_transfer_line: columns(['org_id', 'id', 'legal_entity_id', 'transfer_id', 'line_no', 'item_id', 'quantity', 'lot_id']),
      stock_warehouse: columns(['org_id', 'id', 'legal_entity_id', 'code', 'name', 'address', 'is_default', 'active', 'created_by', 'created_at', 'updated_at']),
      supplier_bank_account: columns(['org_id', 'id', 'party_id', 'bank_name', 'hash_key_id', 'status', 'retired_at', 'created_by', 'created_at'], { account_holder_sealed: 'payment', number_sealed: 'payment', number_hash: 'payment', last4: 'payment' }),
      supplier_bank_account_change: columns(['org_id', 'id', 'party_id', 'account_id', 'kind', 'changed_by', 'changed_at', 'step_up_at'], { old_number_hash: 'payment', new_number_hash: 'payment' }),
      supplier_payment: columns(['org_id', 'id', 'legal_entity_id', 'party_id', 'purchase_document_id', 'amount', 'currency', 'bank_account_id', 'hash_key_id', 'status', 'proposal_id', 'approved_by', 'approved_at', 'approver_step_up_at', 'payable_after', 'hold_reason', 'confirmed_by', 'confirmed_at', 'confirmed_channel', 'stale_at', 'cancelled_by', 'cancelled_at', 'cancel_reason', 'paid_at', 'created_at', 'exported_by', 'exported_at', 'export_count', 'first_exported_at'], { number_hash: 'payment' }),
      // Archived electronic tax filing receipts (#7930, Wave 64b): append-only PDF/XML evidence kept with the books.
      tax_filing_receipt: columns(['org_id', 'id', 'legal_entity_id', 'period', 'return_kind', 'file_id', 'file_sha256', 'content_type', 'receipt_number', 'submitted_on', 'supersedes_receipt_id', 'recorded_by', 'created_at'], { file_name: 'pii' }),
      // Append-only versioned tax risk explanations (#8645, RISK-2): accountant explanations kept with the books.
      tax_risk_explanation: columns(['org_id', 'id', 'legal_entity_id', 'period', 'finding_key', 'finding_code', 'version', 'supersedes_id', 'disposition', 'evidence_fingerprint', 'evidence_snapshot', 'attachment_file_id', 'recorded_by', 'created_at'], { explanation: 'pii' }),
      vat_return_filed: columns(['org_id', 'id', 'period', 'status', 'source', 'carried_in_amount', 'deductible_amount', 'carried_out_amount', 'marked_by', 'created_at', 'legal_entity_id']),
      vendor_account_rule: columns(['org_id', 'party_id', 'debit_account', 'confirmed_by', 'updated_at']),
      virtual_account_assignment: columns(['org_id', 'id', 'provider', 'scope_kind', 'reference_id', 'party_id', 'bank_code', 'provider_va_id', 'expected_amount', 'currency', 'status', 'closed_at', 'created_by', 'created_at', 'updated_at', 'legal_entity_id', 'dispatch_status', 'dispatch_error', 'channel_connection_id'], { account_number: 'payment', account_name: 'pii' }),
    },
  },
  permissions: [
    // ADR-0021 section 3: a chief accountant reopens a locked month (finance.period.unlock, and unlock_period() again).
    // #1507: also for the months of one legal entity, through finance.entity_chief_accountant.
    { key: 'finance.period.unlock', risk: 'R3', defaultRoles: ['finance.chief_accountant', 'finance.entity_chief_accountant'] },
    // P12 (#1279): a chief accountant approves the ledger's proposals (kernel.proposal.approve and its bulk form, the
    // approval policy's LEDGER_APPROVE_PERMISSION, and the accountant preset's guard on the last chief accountant).
    { key: 'finance.proposal.approve', risk: 'R3', defaultRoles: ['finance.chief_accountant'] },
    // #1508: a chief accountant marks the VAT return filed (finance.vat.return_mark), every entity's for the org-wide
    // role, its own entities' for the entity role (#1507); vat_return_filed_guard checks the same again.
    { key: 'finance.vat.file', risk: 'R1', defaultRoles: ['finance.chief_accountant', 'finance.entity_chief_accountant'] },
  ],
  // Its entities (#1656), each with its table: every type its commands name as their audit target, the records the
  // kernel numbers, and the records other code names by type; apps/kernel/test/manifest.db.test.ts checks them.
  entities: [
    { type: 'finance.balance_confirmation_request', table: 'balance_confirmation_request', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.bank_account_rule', table: 'bank_account_rule', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.bank_party_rule', table: 'bank_party_rule', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.cash_voucher', table: 'cash_voucher', legalEntityScoped: true, numbering: { docType: 'finance.cash_voucher.<voucher_type>' }, audit: 'append_only' },
    { type: 'finance.categorization_rule', table: 'categorization_rule', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.channel_order_line', table: 'channel_order_line', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.cost_object_target', table: 'cost_object_target', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.customer_collection', table: 'customer_collection', legalEntityScoped: false, audit: 'command' },
    { type: 'finance.disbursement_batch', table: 'disbursement_batch', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.disbursement_batch_item', table: 'disbursement_batch_item', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.document_request', table: 'document_request', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.einvoice_connection', table: 'einvoice_connection', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.einvoice_draft', table: 'einvoice_draft', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.einvoice_notice', table: 'einvoice_notice', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.einvoice_series', table: 'einvoice_series', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.employee_advance', table: 'employee_advance', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.expense_categorization_rule', table: 'expense_categorization_rule', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.expense_claim', table: 'expense_claim', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.export_template', table: 'export_template', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.fct_assessment', table: 'fct_assessment', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.fixed_asset', table: 'fixed_asset', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.intake_batch', table: 'intake_batch', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.intake_classification_rule', table: 'intake_classification_rule', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.intake_item', table: 'intake_item', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.journal_entry', table: 'journal_entry', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.journal_voucher', table: 'journal_voucher', legalEntityScoped: true, numbering: { docType: 'finance.journal_voucher' }, audit: 'append_only' },
    { type: 'finance.marketplace_connection', table: 'marketplace_connection', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.micro_enterprise_profile', table: 'micro_enterprise_profile', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.misa_amis_connection', table: 'misa_amis_connection', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.misa_amis_push', table: 'misa_amis_push', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.misa_master_catalog', table: 'misa_master_catalog', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.owner_tax_confirmation', table: 'owner_tax_confirmation', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.payment_collection_intent', table: 'payment_collection_intent', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.payment_collection_webhook_event', table: 'payment_collection_webhook_event', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.payment_reminder_log', table: 'payment_reminder_log', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.period_carry_forward', table: 'period_carry_forward', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.period_review_query', table: 'period_review_query', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.period_review_signoff', table: 'period_review_signoff', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.purchase_document', table: 'purchase_document', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.recurring_invoice_generation', table: 'recurring_invoice_generation', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.recurring_invoice_template', table: 'recurring_invoice_template', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.recurring_sales_invoice', table: 'recurring_sales_invoice', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.recurring_sales_invoice_run', table: 'recurring_sales_invoice_run', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.stock_item', table: 'stock_item', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.stock_lot', table: 'stock_lot', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.stock_move', table: 'stock_move', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.stock_period', table: 'stock_period', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.stock_transfer', table: 'stock_transfer', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.stock_warehouse', table: 'stock_warehouse', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.supplier_bank_account', table: 'supplier_bank_account', legalEntityScoped: false, audit: 'command' },
    { type: 'finance.supplier_bank_account_change', table: 'supplier_bank_account_change', legalEntityScoped: false, audit: 'command' },
    { type: 'finance.supplier_payment', table: 'supplier_payment', legalEntityScoped: true, audit: 'command' },
    { type: 'finance.tax_filing_receipt', table: 'tax_filing_receipt', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.tax_risk_explanation', table: 'tax_risk_explanation', legalEntityScoped: true, audit: 'append_only' },
    { type: 'finance.virtual_account_assignment', table: 'virtual_account_assignment', legalEntityScoped: true, audit: 'command' },
  ],
  // Its screens in the app and its menu items (#1652), kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.finance,
});
