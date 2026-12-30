// SPDX-License-Identifier: AGPL-3.0-only
// The HR module's manifest (plan §5.2, #2530; payroll plan docs/plan/payroll.md §6.1 and §6.6): the tables it owns and the class of every column. A migration that adds or
// drops a table or column of ludy_hr changes this list in the same PR; apps/kernel/test/manifest.db.test.ts checks it against the catalog. A column is internal unless the
// second argument of columns() classifies it. The identity number and the bank account number are stored sealed under the person's own key (ADR-0017), so their columns are
// classified as what they hold (national_id, payment) and are registered in SEALED_COLUMNS (@ludy/kernel), not in the personal-data registry. The wage is sensitive: chosen to
// restrict and audit, not as a legal conclusion (payroll plan 6.6).
import { MODULE_SCREENS, columns, defineModule } from '@ludy/kernel-contract';

export const hrManifest = defineModule({
  id: 'hr',
  dependsOn: ['kernel'],
  tables: {
    ludy_hr: {
      // Out-of-office date-bounded operational HR approval delegations (#6671 Stage 12B).
      approval_delegation: columns(
        [
          'org_id',
          'legal_entity_id',
          'id',
          'delegator_user_id',
          'delegate_user_id',
          'starts_on',
          'ends_on',
          'scope',
          'status',
          'revoked_by',
          'revoked_at',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { note: 'pii' },
      ),
      // Attendance bonus (Chuyen can) qualification policies per legal entity / optional branch / optional department (#10359 Stage 39A S39A-1).
      attendance_bonus_policy: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'name',
          'max_late_count',
          'max_early_leave_count',
          'max_unpaid_leave_days',
          'min_worked_days',
          'allow_missing_checkout',
          'work_location_id',
          'department_id',
          'active',
          'effective_from',
          'effective_to',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { bonus_amount: 'sensitive' },
      ),
      // Self-service missed-punch or client-visit attendance correction requests with L1 -> final approval (#6009 Stage 9A).
      attendance_correction_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'attendance_log_id', 'kind', 'attendance_date', 'requested_check_in', 'requested_check_out', 'status', 'l1_approver_user_id', 'l1_acted_at', 'final_acted_by', 'final_acted_at', 'created_by', 'created_at', 'updated_at'],
        { reason: 'pii', decision_note: 'pii' },
      ),
      // Attendance machine Excel/CSV punch import batches (#6673 Stage 12D): biometric-free batch metadata & SHA-256 idempotency.
      attendance_import_batch: columns(
        ['org_id', 'id', 'legal_entity_id', 'vendor_format', 'file_sha256', 'period_month', 'total_rows', 'matched_employees', 'imported_logs', 'skipped_duplicates', 'anomaly_count', 'error_count', 'status', 'imported_by', 'committed_at', 'created_at', 'updated_at'],
        { source_filename: 'pii' },
      ),
      // Daily attendance check-in/out logs (#4447 Stage 5C, #5423 Stage 8B, #9861 Stage 38A, #10094 Stage 38B): note is optional free-text cleared on employee erasure; geofence columns store pass/out-of-zone summary only (zero coordinates or BSSID).
      attendance_log: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'work_date', 'checked_in_at', 'checked_out_at', 'check_in_method', 'worked_minutes', 'status', 'geofence_id', 'geofence_status', 'geofence_distance_meters', 'wifi_verified', 'checkout_geofence_status', 'checkout_distance_meters', 'checkout_wifi_verified', 'exception_status', 'exception_decided_by', 'exception_decided_at', 'work_location_id', 'kiosk_device_id', 'offline_queued', 'qr_mode', 'created_by', 'created_at', 'updated_at'],
        { note: 'pii' },
      ),
      // Office attendance QR secret hashes per legal entity (#4447 Stage 5C): SHA-256 secret hashes, owner/admin only.
      attendance_qr_config: columns(['org_id', 'id', 'legal_entity_id', 'active', 'created_by', 'created_at', 'updated_at'], { qr_secret_hash: 'sensitive' }),
      // Monthly BHXH C12 Excel/CSV reconciliation against Ludy payroll (#6741 Stage 13B): counts, decimal totals, and anonymized discrepancy rows only; owner/admin only.
      bhxh_c12_reconcile: columns(
        ['org_id', 'id', 'legal_entity_id', 'period_month', 'payroll_run_id', 'file_sha256', 'total_c12_rows', 'matched_count', 'base_mismatch_count', 'missing_on_ludy_count', 'missing_on_c12_count', 'status', 'reconciled_by', 'confirmed_at', 'created_at', 'updated_at'],
        {
          source_filename: 'pii',
          c12_total_wage: 'sensitive',
          c12_total_employee_contrib: 'sensitive',
          c12_total_employer_contrib: 'sensitive',
          ludy_total_wage: 'sensitive',
          ludy_total_employee_contrib: 'sensitive',
          ludy_total_employer_contrib: 'sensitive',
          discrepancies_json: 'sensitive',
        },
      ),
      // Per-branch rotating anti-buddy-punch QR HMAC secrets (#10094 Stage 38B S38B-1): definer-only MACHINERY, zero login-role grants.
      branch_qr_secret: columns(
        ['org_id', 'id', 'legal_entity_id', 'work_location_id', 'rotation_seconds', 'active', 'created_by', 'created_at', 'updated_at'],
        { hmac_key: 'sensitive' },
      ),
      // Post-trip expense reimbursement line items (#5420 Stage 8A): `amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`), omitted from `ctx.audit` so employee figures never enter WORM `audit_event`.
      business_trip_expense: columns(
        ['org_id', 'id', 'legal_entity_id', 'trip_request_id', 'employee_id', 'department_id', 'category', 'expense_on', 'amount', 'receipt_mime_type', 'receipt_size_bytes', 'receipt_sha256', 'ocr_suggested', 'status', 'settlement_mode', 'settlement_month', 'payroll_run_id', 'finance_proposal_id', 'reviewed_by', 'reviewed_at', 'created_by', 'created_at', 'updated_at'],
        { vendor_name: 'pii', invoice_number: 'pii', description: 'pii', receipt_filename: 'pii', decision_note: 'pii' },
      ),
      // Employee business trip requests with 2-level approval (#4527 Stage 6B).
      business_trip_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'start_on', 'end_on', 'status', 'l1_approver_user_id', 'l1_acted_at', 'final_acted_by', 'final_acted_at', 'created_by', 'created_at', 'updated_at'],
        { estimated_allowance: 'sensitive', destination: 'pii', purpose: 'pii', decision_note: 'pii' },
      ),
      // Lightweight recruiting candidates (#3425, #5383): readable by owners and admins only, with applicant PII, CV filename, and wage notes classified.
      candidate: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'opening_id',
          'referred_by_employee_id',
          'applied_via_careers',
          'pdpl_consented_at',
          'pdpl_consent_version',
          'cv_mime_type',
          'cv_size_bytes',
          'cv_sha256',
          'cv_storage_key',
          'cv_storage_generation',
          'stage',
          'source',
          'source_channel',
          'years_experience',
          'matched_skills',
          'planned_start_on',
          'interview_event_id',
          'interview_starts_at',
          'interview_ends_at',
          'hired_employee_id',
          'hired_at',
          'erased_at',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          display_name: 'pii',
          email: 'contact',
          phone: 'contact',
          notes: 'pii',
          cv_filename: 'pii',
          expected_wage: 'sensitive',
          agreed_wage: 'sensitive',
        },
      ),
      // Lightweight recruiting candidate email delivery log (#6672 Stage 12C): owner/admin only; recipient_email, subject, body_preview, and failure_reason scrubbed on candidate PDPL erase.
      candidate_email_delivery: columns(
        [
          'org_id',
          'legal_entity_id',
          'id',
          'candidate_id',
          'opening_id',
          'template_kind',
          'include_booking_link',
          'outbox_id',
          'provider_message_id',
          'status',
          'sent_by',
          'sent_at',
          'erased_at',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          recipient_email: 'contact',
          subject: 'pii',
          body_preview: 'pii',
          failure_reason: 'pii',
        },
      ),
      // Append-only stage-entry transition history for recruiting funnel BI (#4487): internal IDs and stage codes only, readable by owners and admins only.
      candidate_stage_transition: columns([
        'org_id',
        'id',
        'seq',
        'legal_entity_id',
        'candidate_id',
        'from_stage',
        'to_stage',
        'occurred_at',
        'created_by',
        'created_at',
      ]),
      // HR Stage 15 / Stage 37 org-level Telegram Bot, Slack webhook, Zalo OA & Ludy Messenger notification channels (#7126, #9728).
      chat_channel: columns(['org_id', 'id', 'kind', 'label', 'enabled', 'saved_by', 'messenger_channel_id', 'created_at', 'updated_at']),
      // HR Stage 15 sealed channel credentials (#7126): definer-only, opened by the worker's job (the API seals and never opens).
      chat_channel_target: columns(['org_id', 'id', 'channel_id', 'key_id', 'sealed_at'], { envelope: 'sensitive' }),
      // HR Stage 15 PDPL-safe link-only chat delivery log (#7126): no salary, tax, or bank values.
      chat_delivery: columns([
        'org_id',
        'id',
        'channel_id',
        'recipient_user_id',
        'kind',
        'dedupe_key',
        'deep_link_path',
        'summary_meta',
        'status',
        'attempts',
        'next_attempt_at',
        'attempt_started_at',
        'http_status',
        'last_error_code',
        'created_at',
        'sent_at',
      ]),
      // Sales commission plans per legal entity / optional department / optional employee (#10855 Stage 39C S39C-1).
      commission_plan: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'name',
          'preset_kind',
          'recognition_basis',
          'revenue_basis',
          'flat_rate_pct',
          'tiers_json',
          'default_clawback_enabled',
          'department_id',
          'employee_id',
          'is_default',
          'active',
          'effective_from',
          'effective_to',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { note: 'pii' },
      ),
      // Monthly sales commission, clawback, and adjustment statement lines (#10855 Stage 39C S39C-1): numeric VND columns stay internal in the manifest and are omitted from ctx.audit so raw VND figures never enter WORM audit_event.
      commission_statement_line: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'period_month',
          'employee_id',
          'plan_id',
          'department_id',
          'line_kind',
          'source_kind',
          'source_order_id',
          'source_deal_id',
          'order_date',
          'settlement_state',
          'split_pct',
          'eligible_revenue_vnd',
          'quota_target_vnd',
          'quota_attainment_pct',
          'effective_rate_pct',
          'commission_amount_vnd',
          'clawback_of_line_id',
          'status',
          'reviewed_by',
          'reviewed_at',
          'cancelled_by',
          'payroll_run_id',
          'synced_at',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { source_order_number: 'pii', note: 'pii', decision_note: 'pii' },
      ),
      // OT compensatory leave credit/debit ledger per employee (#6009 Stage 9A): hours_delta holds plain hour counts (no money or PII), note cleared on employee erasure.
      comp_off_entry: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'hours_delta', 'source_kind', 'overtime_request_id', 'leave_request_id', 'work_date', 'expires_on', 'status', 'created_by', 'created_at', 'updated_at'],
        { note: 'pii' },
      ),
      // Labor contract addendums (#4528 Stage 6C, #8479 Stage 23): owners/admins only; wage deltas are sensitive, free-text summaries/titles are PII.
      contract_addendum: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'employment_id', 'addendum_number', 'effective_on', 'status', 'issued_at', 'voided_at', 'sign_envelope_id', 'signed_pdf_file_id', 'esign_status', 'synced_employment_id', 'synced_at', 'created_by', 'created_at', 'updated_at'],
        { change_summary: 'pii', previous_pay_rate: 'sensitive', new_pay_rate: 'sensitive', previous_title: 'pii', new_title: 'pii', void_reason: 'pii' },
      ),
      // CTV/freelancer/seasonal contractors (#7406 Stage 16a): owners/admins only, SubjectVault sealed PII + 10-year retention guard.
      contractor: columns(
        ['org_id', 'id', 'legal_entity_id', 'residency_status', 'service_category', 'has_tax_code', 'status', 'ended_on', 'erased_at', 'created_by', 'created_at', 'updated_at'],
        {
          display_name: 'pii',
          email: 'contact',
          phone: 'contact',
          bank_code: 'payment',
          national_id_sealed: 'national_id',
          tax_code_sealed: 'national_id',
          bank_account_sealed: 'payment',
          notes: 'pii',
        },
      ),
      // Annual 08/CK-TNCN tax exemption commitments for resident contractors with a personal tax code (#7406 Stage 16a).
      contractor_commitment: columns(
        ['org_id', 'id', 'contractor_id', 'tax_year', 'commitment_code', 'signed_on', 'estimated_annual_income_below_threshold', 'status', 'revoked_at', 'created_by', 'created_at', 'updated_at'],
        { notes: 'pii' },
      ),
      // Contractor service payouts and PIT 10%/20% withholding records (#7406 Stage 16a schema; payout commands in S16-2).
      contractor_payout: columns(
        ['org_id', 'id', 'legal_entity_id', 'contractor_id', 'payout_month', 'payout_date', 'cost_function', 'exemption_commitment_id', 'split_payment_warning', 'status', 'approved_by', 'approved_at', 'paid_on', 'payment_method', 'finance_proposal_id', 'created_by', 'created_at', 'updated_at', 'currency', 'localization_pack'],
        {
          description: 'pii',
          gross_amount: 'sensitive',
          pit_rate: 'sensitive',
          pit_amount: 'sensitive',
          net_amount: 'sensitive',
          notes: 'pii',
        },
      ),
      // Departments per legal entity (#3412, #4300): optional team structure with default pay_function and optional L1 leave manager. Org master data: internal.
      department: columns(['org_id', 'id', 'legal_entity_id', 'name', 'code', 'pay_function', 'manager_user_id', 'archived_at', 'created_by', 'created_at', 'updated_at']),
      // Employee self-service PIT dependent registration drafts (#6010 Stage 9B): reviewed by owner/admin before writing payroll_dependent.
      dependent_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'relationship', 'registered_on', 'status', 'reviewed_by', 'reviewed_at', 'payroll_dependent_id', 'created_by', 'created_at', 'updated_at'],
        {
          full_name: 'pii',
          birth_date: 'pii',
          national_id_sealed: 'national_id',
          tax_code_sealed: 'national_id',
          note: 'pii',
          decision_note: 'pii',
        },
      ),
      // Employee hardware/asset handover checklist (#4528 Stage 6C, #6407 Stage 10C): owners/admins manage, linked employee reads and acknowledges own items.
      employee_asset_handover: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'employee_id',
          'asset_code',
          'asset_name',
          'condition_on_issue',
          'condition_on_return',
          'warranty_expires_on',
          'return_due_on',
          'acknowledged_by_employee_at',
          'onboarding_submission_id',
          'handed_over_on',
          'returned_on',
          'status',
          'cleared_by',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { serial_number: 'pii', notes: 'pii', acknowledged_note: 'pii' },
      ),
      // Employee training courses, skills matrix, and mandatory certificate/license expiry tracking (#6408 Stage 10D, #13210 Stage 47-1): owners/admins manage, linked employee reads own items.
      employee_certificate: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'category', 'record_kind', 'proficiency_level', 'training_hours', 'completion_status', 'is_mandatory', 'file_id', 'previous_file_ids', 'issued_on', 'expires_on', 'renewal_reminder_days', 'status', 'renewed_from_id', 'revoked_at', 'revoked_by', 'created_by', 'created_at', 'updated_at'],
        { title: 'pii', issuer: 'pii', certificate_no: 'pii', skill_area: 'pii', note: 'pii', revoke_reason: 'pii' },
      ),
      // Employee document vault & onboarding mandatory file checklist (#6670 Stage 12A S12-1): owners/admins manage, linked active employee submits/updates pending uploads.
      employee_document: columns(
        [
          'org_id',
          'legal_entity_id',
          'id',
          'employee_id',
          'uploaded_by',
          'document_kind',
          'file_id',
          'previous_file_ids',
          'issued_on',
          'expires_on',
          'status',
          'reviewed_by',
          'reviewed_at',
          'erased_at',
          'created_at',
          'updated_at',
        ],
        { title: 'pii', issuer: 'pii', notes: 'pii' },
      ),
      // Visual Onboarding Day 1-90 & Exit checklist journey items (#13685 Wave 36-3): HR/owner/admin manage; employees view own non-sensitive items only.
      employee_journey_item: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'employee_id',
          'journey_kind',
          'milestone',
          'category',
          'template_key',
          'owner_role',
          'assigned_user_id',
          'anchor_date',
          'due_on',
          'status',
          'is_sensitive',
          'sort_order',
          'completed_at',
          'completed_by',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { title: 'pii', description: 'pii' },
      ),
      // Salted scrypt employee kiosk PIN credentials (#10094 Stage 38B S38B-1): definer-only MACHINERY, zero login-role grants, wiped on employee erasure.
      employee_kiosk_pin: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'employee_id',
          'kiosk_code',
          'failed_attempts',
          'pending_attempts',
          'pending_claimed_at',
          'lockout_count',
          'locked_until',
          'updated_by',
          'created_at',
          'updated_at',
        ],
        { pin_salt: 'sensitive', pin_hash: 'sensitive' },
      ),
      // Effective-dated job and pay change requests per employee (#12518 Stage 43 S43-1): strict owner/admin-only direct table access; amounts stay internal and omitted from ctx.audit.
      employee_lifecycle_change: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'employee_id',
          'change_kind',
          'effective_on',
          'status',
          'currency',
          'previous_department_id',
          'new_department_id',
          'previous_home_location_id',
          'new_home_location_id',
          'previous_manager_employee_id',
          'new_manager_employee_id',
          'previous_pay_basis',
          'new_pay_basis',
          'previous_base_wage',
          'new_base_wage',
          'previous_hourly_rate',
          'new_hourly_rate',
          'previous_piece_rate',
          'new_piece_rate',
          'reason_code',
          'contract_addendum_id',
          'review_participant_id',
          'applied_employment_id',
          'approved_by',
          'approved_at',
          'rejected_by',
          'rejected_at',
          'applied_by',
          'applied_at',
          'cancelled_by',
          'cancelled_at',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          previous_job_title: 'pii',
          new_job_title: 'pii',
          note: 'pii',
          decision_note: 'pii',
          allowance_changes: 'sensitive',
        },
      ),
      // Employee self-service profile and bank-account change requests (#6515 Stage 11C S11-3): linked employee submits/cancels, HR owner/admin reviews (with step-up MFA on bank_account approval).
      employee_profile_change_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'requester_user_id', 'request_kind', 'status', 'decided_by', 'decided_at', 'created_by', 'created_at', 'updated_at'],
        {
          proposed_bank_code: 'payment',
          proposed_bank_name: 'payment',
          proposed_bank_account_masked: 'payment',
          proposed_bank_account_sealed: 'payment',
          proposed_phone: 'contact',
          proposed_address: 'contact',
          proposed_emergency_contact: 'pii',
          reason: 'pii',
          decision_note: 'pii',
        },
      ),
      // Employee recognition, kudos and Labor Code Arts. 122-126 discipline records (#6516 Stage 11D S11-4): owners/admins manage, peers submit/read active kudos, linked employee reads own records.
      employee_recognition_discipline: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'employee_id',
          'entry_kind',
          'discipline_form',
          'spot_bonus_amount',
          'payroll_adjustment_id',
          'adjustment_month',
          'issued_on',
          'hearing_held_on',
          'expunged_after_on',
          'expunged_at',
          'expunged_by',
          'revoked_at',
          'revoked_by',
          'status',
          'recorded_by',
          'created_at',
          'updated_at',
        ],
        { title: 'pii', summary: 'pii', hearing_reference: 'pii', revoke_reason: 'pii' },
      ),
      // Employee self-service employment/income verification letter requests (#6515 Stage 11C S11-3): HR approves/issues PDF and optionally hands off to Ludy Ky ket eSign.
      employment_letter_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'requester_user_id', 'letter_kind', 'include_salary', 'status', 'decided_by', 'decided_at', 'sign_envelope_id', 'pdf_file_id', 'created_by', 'created_at', 'updated_at'],
        { purpose: 'pii', decision_note: 'pii' },
      ),
      // Global Mode voluntary payroll deduction rules per legal entity or employee (#11624 Stage 40 S40-1): strict owner/admin-only direct table access; amounts stay internal and omitted from ctx.audit.
      global_deduction_rule: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'code',
          'kind',
          'calc_mode',
          'flat_amount',
          'rate_pct',
          'currency',
          'applies_to_all',
          'employee_id',
          'active',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { label: 'pii', note: 'pii' },
      ),
      // Approved headcount budget lines per legal entity / department / work location (#11135 Stage 39D S39D-1): strict owner/admin-only direct table access; raw VND columns stay internal and omitted from ctx.audit.
      headcount_budget_line: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'fiscal_year',
          'scope_type',
          'department_id',
          'work_location_id',
          'role_title',
          'approved_headcount',
          'planned_monthly_gross_vnd',
          'planned_start_month',
          'status',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { note: 'pii' },
      ),
      // Standardized 3-to-5-criterion interview scorecards (#5383 Stage 7F): owners/admins only; notes cleared on candidate PDPL erase.
      interview_booking_link: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'candidate_id',
          'job_opening_id',
          'interviewer_user_id',
          'slot_options',
          'time_zone',
          'expires_at',
          'status',
          'chosen_starts_at',
          'chosen_ends_at',
          'booked_event_id',
          'booked_at',
          'cancelled_at',
          'cancelled_by',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { token_hash: 'sensitive' },
      ),
      interview_scorecard: columns(
        ['org_id', 'id', 'legal_entity_id', 'candidate_id', 'interviewer_user_id', 'criteria', 'recommendation', 'created_by', 'created_at', 'updated_at'],
        { notes: 'pii' },
      ),
      // Offer Letter PDF records (#5383 Stage 7F): owners/admins only; compensation figures are sensitive, notes cleared on candidate PDPL erase.
      job_offer: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'candidate_id',
          'opening_id',
          'offer_number',
          'job_title',
          'department_name',
          'contract_type',
          'probation_months',
          'start_on',
          'expires_on',
          'status',
          'approved_by',
          'approved_at',
          'sent_at',
          'decided_at',
          'sign_envelope_id',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          offered_base_wage: 'sensitive',
          probation_wage: 'sensitive',
          allowances_wage: 'sensitive',
          notes: 'pii',
        },
      ),
      // Lightweight recruiting job openings (#3425, #5383): role requirements, pay bands, and opt-in public careers metadata per legal entity.
      job_opening: columns([
        'org_id',
        'id',
        'legal_entity_id',
        'department_id',
        'title',
        'department_name',
        'contract_type',
        'region',
        'pay_function',
        'budget_min_wage',
        'budget_max_wage',
        'required_skills',
        'public_enabled',
        'public_description',
        'work_location',
        'status',
        'closed_at',
        'created_by',
        'created_at',
        'updated_at',
      ]),
      // Paired branch kiosk devices (#10094 Stage 38B S38B-1): SHA-256 token hash only, owner/admin or branch manager scoped.
      kiosk_device: columns(
        ['org_id', 'id', 'legal_entity_id', 'work_location_id', 'device_name', 'pin_enabled', 'qr_enabled', 'status', 'last_seen_at', 'revoked_at', 'revoked_by', 'created_by', 'created_at', 'updated_at'],
        { token_sha256: 'sensitive' },
      ),
      // Offline kiosk punch staging queue (#10094 Stage 38B S38B-1): inserted only via public_kiosk_offline_enqueue definer, reviewed by owner/admin or branch manager; review_note cleared on employee erasure.
      kiosk_offline_punch: columns(
        ['org_id', 'id', 'legal_entity_id', 'kiosk_device_id', 'employee_id', 'client_punch_id', 'punch_kind', 'device_recorded_at', 'server_received_at', 'clock_skew_seconds', 'pin_verified', 'review_status', 'reviewed_by', 'reviewed_at', 'attendance_log_id', 'created_at', 'updated_at'],
        { review_note: 'pii' },
      ),
      // KPI bonus and sales commission entries reviewed by owner/admin before rolling into draft payroll (#5424 Stage 8C).
      // `amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`): Stage 8C commands omit raw `amount` from `ctx.audit` so employee monetary figures never enter WORM `audit_event`, while DB RLS, `sensitive: true` read queries, and `OWNER_RUN_EXPORT_TABLES` restrict access.
      kpi_commission_entry: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'period_month', 'kind', 'amount', 'status', 'reviewed_by', 'reviewed_at', 'payroll_run_id', 'review_participant_id', 'created_by', 'created_at', 'updated_at'],
        { title: 'pii', note: 'pii', decision_note: 'pii' },
      ),
      // Annual leave year-end carry-over, Q1 expiry, and unused-leave payout settlement ledger (#6514 Stage 11B).
      // `payout_amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`): Stage 11B commands omit raw day counts and `payout_amount` from `ctx.audit` so employee figures never enter WORM `audit_event`, while DB RLS (`owner_admin`, `le_scope`), `sensitive: true` read queries, and `OWNER_RUN_EXPORT_TABLES` restrict access.
      leave_carryover_entry: columns([
        'org_id',
        'id',
        'legal_entity_id',
        'employee_id',
        'from_year',
        'to_year',
        'unused_days',
        'carried_days',
        'used_carried_days',
        'expires_on',
        'payout_days',
        'payout_amount',
        'max_carryover_days',
        'annual_days_default',
        'status',
        'payroll_adjustment_id',
        'adjustment_month',
        'created_by',
        'committed_by',
        'committed_at',
        'created_at',
        'updated_at',
      ]),
      // Employee leave requests with L1 -> final approval state machine (#4300, #6010 Stage 9B): reason, decision_note, and BHXH claim metadata hold user-written PII/text.
      leave_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'month', 'start_on', 'end_on', 'kind', 'days', 'status', 'l1_approver_user_id', 'l1_acted_at', 'final_acted_by', 'final_acted_at', 'payroll_leave_entry_id', 'created_by', 'created_at', 'updated_at'],
        { reason: 'pii', decision_note: 'pii', hospital_discharge_on: 'pii', bhxh_certificate_no: 'pii' },
      ),
      // HR Stage 15 employee self-service Telegram opt-in and PDPL consent links (#7126).
      member_chat_link: columns(
        ['org_id', 'id', 'user_id', 'channel_id', 'kind', 'consent_given_at', 'revoked_at', 'created_at', 'updated_at'],
        { external_chat_id: 'contact' },
      ),
      // Employee offboarding checklist tasks linking Stage 6C assets, workspace access revocation, and final leave/severance settlement (#5425 Stage 8D).
      // `settlement_amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`): commands omit raw `settlement_amount` from `ctx.audit` so employee figures never enter WORM `audit_event`.
      offboarding_task: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'title', 'category', 'status', 'linked_asset_id', 'settlement_amount', 'due_on', 'completed_by', 'completed_at', 'created_by', 'created_at', 'updated_at'],
        { note: 'pii' },
      ),
      // Lightweight quarterly OKR key results linked optionally to Ludy Cong tac project tasks (#4529 Stage 6D); last_checkin_note cleared on employee erasure.
      okr_key_result: columns(
        ['org_id', 'id', 'legal_entity_id', 'objective_id', 'title', 'metric_type', 'target_value', 'current_value', 'unit', 'linked_project_id', 'linked_task_ids', 'progress_pct', 'last_checkin_at', 'last_checkin_by', 'created_by', 'created_at', 'updated_at'],
        { last_checkin_note: 'pii' },
      ),
      // Lightweight quarterly OKR objectives in a Company -> Department -> Individual tree (#4529 Stage 6D); individual titles redacted on employee erasure.
      okr_objective: columns(
        ['org_id', 'id', 'legal_entity_id', 'quarter', 'scope', 'owner_employee_id', 'department_id', 'parent_objective_id', 'status', 'created_by', 'created_at', 'updated_at'],
        { title: 'pii' },
      ),
      // Employee self-service onboarding checklist and HR-reviewed PII updates (#4448 Stage 5B).
      onboarding_submission: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'status', 'contact_confirmed', 'id_confirmed', 'bank_confirmed', 'handbook_confirmed', 'reviewed_by', 'reviewed_at', 'created_by', 'created_at', 'updated_at'],
        {
          address: 'contact',
          birth_date: 'pii',
          national_id_sealed: 'national_id',
          bank_code: 'payment',
          bank_account_sealed: 'payment',
          tax_code_sealed: 'national_id',
          insurance_number_sealed: 'national_id',
          note: 'pii',
          decision_note: 'pii',
        },
      ),
      // Manager-employee 1:1 OKR check-in notes scoped to participant/manager/admin chain (#5425 Stage 8D); scrubbed on employee erasure.
      one_on_one_note: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'manager_member_id', 'okr_objective_id', 'quarter', 'note_date', 'created_by', 'created_at', 'updated_at'],
        { summary: 'pii', action_items: 'pii', employee_reflection: 'pii' },
      ),
      // Org-level holiday & compensatory workday calendar overrides per legal entity (#6513 Stage 11A S11-1, Refs #6385).
      org_holiday_override: columns([
        'org_id',
        'id',
        'legal_entity_id',
        'override_date',
        'kind',
        'label',
        'note',
        'created_by',
        'created_at',
        'updated_at',
      ]),
      // 2-level overtime requests feeding draft payroll runs (#4448 Stage 5B, #6009 Stage 9A comp-off toggle).
      overtime_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'month', 'work_date', 'hours', 'day_type', 'is_night', 'credit_to_comp_off', 'status', 'l1_approver_user_id', 'l1_acted_at', 'final_acted_by', 'final_acted_at', 'created_by', 'created_at', 'updated_at'],
        { reason: 'pii', decision_note: 'pii' },
      ),
      // Retro pay and offset deduction items reviewed by owner/admin before rolling into draft payroll (#4527 Stage 6B).
      // `amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`): HR Stage 6B commands omit raw `amount` from `ctx.audit` so employee monetary figures never enter WORM `audit_event`, while DB RLS (`owner_admin`, `le_scope`), `sensitive: true` read queries, and `OWNER_RUN_EXPORT_TABLES` restrict access.
      payroll_adjustment_item: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'month', 'kind', 'amount', 'status', 'reviewed_by', 'reviewed_at', 'payroll_run_id', 'created_by', 'created_at', 'updated_at'],
        { reason: 'pii', decision_note: 'pii' },
      ),
      // The layout of one bank's bulk-salary file (#2532): the columns, their headers and the content text. Configuration, no person's data: internal.
      payroll_bank_template: columns(['org_id', 'id', 'legal_entity_id', 'name', 'layout', 'created_by', 'created_at', 'updated_at']),
      // Actual multi-branch payroll cost & cross-branch floater allocation per payroll run and optional branch (#10359 Stage 39A S39A-1): owner/admin only, zero individual PII.
      payroll_branch_allocation: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'run_id',
          'month',
          'work_location_id',
          'employee_count',
          'floater_hours_lent',
          'floater_hours_borrowed',
          'allocation_method',
          'computed_at',
          'frozen_at',
          'created_at',
          'updated_at',
        ],
        {
          gross_vnd: 'sensitive',
          employer_bhxh_vnd: 'sensitive',
          employer_bhyt_vnd: 'sensitive',
          employer_bhtn_vnd: 'sensitive',
          employer_union_vnd: 'sensitive',
          overtime_vnd: 'sensitive',
          attendance_bonus_vnd: 'sensitive',
          per_day_allowance_vnd: 'sensitive',
          net_vnd: 'sensitive',
          employer_cost_vnd: 'sensitive',
          floater_cost_lent_vnd: 'sensitive',
          floater_cost_borrowed_vnd: 'sensitive',
        },
      ),
      // Annual and monthly payroll budget caps per legal entity / department / work location (#11135 Stage 39D S39D-1): strict owner/admin-only direct table access; raw VND columns stay internal and omitted from ctx.audit.
      payroll_budget_plan: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'fiscal_year',
          'period_month',
          'scope_type',
          'department_id',
          'work_location_id',
          'payroll_cap_vnd',
          'target_revenue_vnd',
          'target_payroll_pct_of_revenue',
          'employer_burden_included',
          'status',
          'created_by',
          'created_at',
          'updated_at',
        ],
        { note: 'pii' },
      ),
      payroll_dependent: columns(['org_id', 'id', 'legal_entity_id', 'employee_id', 'relation', 'registered_on', 'ended_on', 'created_by', 'created_at'], {
        display_name: 'pii',
        birth_date: 'pii',
        national_id_sealed: 'national_id',
        tax_code_sealed: 'national_id',
      }),
      payroll_employee: columns(['org_id', 'id', 'legal_entity_id', 'department_id', 'home_location_id', 'manager_employee_id', 'allow_cross_branch_shifts', 'job_title', 'user_id', 'status', 'ended_on', 'erased_at', 'finalization_authorized_years', 'is_foreign', 'work_permit_exempt', 'advance_terms_snapshot', 'created_by', 'created_at', 'updated_at'], {
        display_name: 'pii',
        // The code of the bank the person is paid at (#2897): a plain column (a bank's code alone identifies no one), read only by the audited sensitive paths, cleared by the erasure.
        bank_code: 'payment',
        birth_date: 'pii',
        // The tax code and the social insurance number are in most cases the identity number (since 2025-07-01): sealed and classified like it (#2533).
        tax_code_sealed: 'national_id',
        insurance_number_sealed: 'national_id',
        address: 'contact',
        phone: 'contact',
        emergency_contact: 'pii',
        national_id_sealed: 'national_id',
        bank_account_sealed: 'payment',
        work_permit_expires_on: 'pii',
        work_permit_number_sealed: 'national_id',
      }),
      payroll_employment: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'effective_from', 'contract_type', 'contract_form', 'term_months', 'contract_end_on', 'fixed_term_sequence', 'probation_role_tier', 'probation_end_on', 'region', 'pay_function', 'pay_basis', 'scheduled_hours_per_day', 'tax_resident', 'created_by', 'created_at'],
        { base_wage: 'sensitive', probation_wage: 'sensitive', hourly_rate: 'sensitive', piece_rate: 'sensitive' },
      ),
      // Monthly employee leave ledger (#3394, #3411, #2540 slice 1c-2): opening balance, annual leave, personal paid leave and unpaid leave.
      // Kept `internal` (unlike `payroll_line.inputs`, which holds VND pay amounts): `days` holds plain day counts (0..366) with no money, PII or free text,
      // `leaveSet` and `leaveDelete` omit raw day counts from `ctx.audit` facts so they never enter WORM `audit_event`, database RLS (`owner_admin`, `le_scope`)
      // and `sensitive: true` read queries (`hr.payroll.leave.balance`, `hr.payroll.run.sheet`) restrict access to owners and admins, offboarding uses
      // `OWNER_RUN_EXPORT_TABLES`, and under Accounting Law 88/2015 Art. 41 (`HR_RETENTION_YEARS = 10`) rows stay as anonymized day counts once
      // `hr.payroll.employee.erase` clears employee PII and shreds `subject_key` (and `org_purge` deletes them on org closure).
      payroll_leave_entry: columns(['org_id', 'id', 'legal_entity_id', 'employee_id', 'month', 'kind', 'days', 'approved', 'created_by', 'created_at', 'updated_at']),
      // The pay run (#2531): one month of one legal entity, and a line per person. The wage figures, the month's inputs, the breakdown and an adjustment line's free-text note are
      // sensitive like the wage they come from (on an approved run a frozen line's note survives employee erasure under Accounting Law 88/2015 Art. 41 10-year retention until org_purge, #2720);
      // the approval record holds the totals, so it is too. The ids, the status and the dates are internal.
      payroll_line: columns(['org_id', 'id', 'legal_entity_id', 'run_id', 'employee_id', 'employment_id', 'kind', 'status', 'checks', 'rules_used', 'refusal', 'adjusts_run_id', 'created_by', 'created_at', 'updated_at'], {
        inputs: 'sensitive',
        gross: 'sensitive',
        employee_insurance: 'sensitive',
        employer_insurance: 'sensitive',
        union_fee: 'sensitive',
        taxable_income: 'sensitive',
        pit: 'sensitive',
        net: 'sensitive',
        employer_cost: 'sensitive',
        breakdown: 'sensitive',
        note: 'sensitive',
      }),
      payroll_run: columns(['org_id', 'id', 'legal_entity_id', 'month', 'status', 'working_days', 'approved_by', 'approved_at', 'created_by', 'created_at', 'updated_at', 'currency', 'localization_pack'], { approval: 'sensitive' }),
      // Link-only PDPL-safe payslip and 03/TNCN notification email delivery log (#2539 Stage 10A): zero salary columns; masked hint/error metadata scrubbed on PDPL employee erase.
      payslip_email_delivery: columns(
        ['org_id', 'id', 'legal_entity_id', 'run_id', 'employee_id', 'notice_kind', 'status', 'mail_message_id', 'provider_message_id', 'error_code', 'queued_at', 'sent_at', 'failed_at', 'sent_by', 'created_by', 'created_at', 'updated_at'],
        { recipient_hint: 'pii' },
      ),
      // Internal payslip publishing receipts (#5382 Stage 7E): zero money columns; dispute/resolution notes scrubbed on PDPL employee erase.
      payslip_receipt: columns(
        ['org_id', 'id', 'legal_entity_id', 'run_id', 'employee_id', 'status', 'viewed_at', 'confirmed_at', 'disputed_at', 'disputed_by', 'resolved_by', 'resolved_at', 'published_by', 'published_at', 'created_by', 'created_at', 'updated_at'],
        { dispute_reason: 'pii', resolution_note: 'pii' },
      ),
      // Annual PIT finalization checklist & 08/UQ-QTT-TNCN authorization to Ludy Sign (#6742 Stage 13C): sealed-closed to MCP and member_vy; member updates own attestation only, notes scrubbed on PDPL erase.
      pit_finalization_item: columns(
        ['org_id', 'id', 'legal_entity_id', 'tax_year', 'employee_id', 'eligibility_status', 'continuous_12m', 'single_income_attested', 'authorization_status', 'sign_envelope_id', 'signed_pdf_file_id', 'certificate_03_issued', 'attested_at', 'decided_by', 'decided_at', 'erased_at', 'created_at', 'updated_at'],
        { certificate_03_ref: 'pii', employee_note: 'pii', hr_note: 'pii' },
      ),
      // Audited handbook/policy read acknowledgements (#5382 Stage 7E).
      policy_acknowledgement: columns(['org_id', 'id', 'legal_entity_id', 'employee_id', 'note_id', 'policy_title', 'policy_version', 'status', 'acknowledged_at', 'created_by', 'created_at', 'updated_at']),
      // Public pre-boarding capability invites (#7795 Stage 17B): SHA-256 token_hash only; SubjectVault sealed identity/tax/insurance/bank columns until approved to payroll_employee.
      preboarding_invite: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'candidate_id',
          'job_offer_id',
          'employee_id',
          'token_hash',
          'status',
          'expires_at',
          'welcome_note',
          'expected_start_date',
          'invite_kind',
          'requested_fields',
          'staging_subject_ref',
          'pdpl_consent_at',
          'pdpl_notice_version',
          'submitted_at',
          'reviewed_at',
          'reviewed_by',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          display_name: 'pii',
          email: 'contact',
          phone: 'contact',
          address: 'contact',
          emergency_contact: 'contact',
          birth_date: 'pii',
          bank_code: 'payment',
          bank_name: 'payment',
          bank_routing_code: 'payment',
          national_id_sealed: 'national_id',
          tax_code_sealed: 'national_id',
          insurance_number_sealed: 'national_id',
          bank_account_sealed: 'payment',
          dependents_json: 'pii',
        },
      ),
      // End-of-probation reviews with Projects/attendance evidence snapshot and optional editable Ly draft (#4448 Stage 5B).
      probation_review: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'reviewer_user_id', 'probation_end_on', 'period_start', 'period_end', 'completed_tasks_count', 'projects_available', 'decision', 'extended_until', 'decided_at', 'created_by', 'created_at', 'updated_at'],
        { completed_tasks_snapshot: 'pii', attendance_snapshot: 'pii', review_note: 'pii', ai_draft_note: 'pii' },
      ),
      // Per-survey HMAC-SHA256 participation tokens preventing duplicate pulse submissions without linking respondents (#5425 Stage 8D): definer-only machinery, zero runtime grants.
      pulse_participation: columns(
        ['org_id', 'id', 'survey_id'],
        { participant_hmac: 'pii' },
      ),
      // De-identified anonymous employee pulse eNPS survey responses (#5425 Stage 8D): zero respondent link, zero timestamps, definer-only machinery; aggregate unlocked only on closed surveys with >= 5 responses.
      pulse_response: columns(
        ['org_id', 'id', 'survey_id', 'score'],
        { comment: 'pii' },
      ),
      // Anonymous pulse eNPS surveys per legal entity/department (#5425 Stage 8D).
      pulse_survey: columns(
        ['org_id', 'id', 'legal_entity_id', 'title', 'quarter', 'question_prompt', 'department_id', 'status', 'opens_on', 'closes_on', 'closed_at', 'created_by', 'created_at', 'updated_at'],
      ),
      // Per-survey 256-bit random HMAC key (#5425 Stage 8D): definer-only machinery, zero runtime grants.
      pulse_survey_secret: columns(
        ['org_id', 'id', 'survey_id'],
        { hmac_key: 'sensitive' },
      ),
      // Frozen HR copy of published meeting minutes on a candidate or employee record with its own consent metadata (#5914, ADR-0063): owners and admins only.
      record_minutes: columns(
        [
          'org_id',
          'id',
          'legal_entity_id',
          'kind',
          'candidate_id',
          'employee_id',
          'meeting_id',
          'language',
          'minutes_key',
          'feature',
          'consent_method',
          'consent_confirmed_by',
          'consent_confirmed_at',
          'consent_notice_version',
          'erased_at',
          'created_by',
          'created_at',
          'updated_at',
        ],
        {
          summary: 'pii',
          decisions: 'pii',
          action_items: 'pii',
          consent_subject_name: 'pii',
        },
      ),
      // Recurring monthly or per-worked-day contract allowances split between PIT-exempt and taxable parts (#5424 Stage 8C, #10359 Stage 39A).
      // `amount` and `tax_exempt_amount` stay out of `ctx.audit` so monetary figures never enter WORM `audit_event`; custom `label` and `note` are redacted on PDPL employee erase.
      recurring_allowance: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'code', 'amount', 'tax_exempt_amount', 'calc_basis', 'prorate_cap_days', 'named_in_contract', 'active', 'effective_from', 'effective_to', 'created_by', 'created_at', 'updated_at'],
        { label: 'pii', note: 'pii' },
      ),
      // Lightweight 3-step SME performance appraisal cycles (#6740 Stage 13A).
      review_cycle: columns(
        ['org_id', 'id', 'legal_entity_id', 'title', 'period_label', 'okr_quarter', 'starts_on', 'ends_on', 'self_due_on', 'manager_due_on', 'status', 'created_by', 'closed_by', 'closed_at', 'created_at', 'updated_at'],
      ),
      // Lightweight 3-step SME performance appraisal participant reviews (#6740 Stage 13A): free-text notes & links scrubbed on PDPL employee erase.
      review_participant: columns(
        ['org_id', 'id', 'legal_entity_id', 'cycle_id', 'employee_id', 'department_id', 'step_status', 'self_rating_band', 'self_submitted_at', 'manager_rating_band', 'manager_submitted_at', 'final_rating_band', 'final_outcome', 'linked_okr_objective_ids', 'linked_recognition_ids', 'finalized_by', 'finalized_at', 'erased_at', 'created_at', 'updated_at'],
        {
          self_summary: 'pii',
          self_highlights: 'pii',
          self_challenges: 'pii',
          manager_summary: 'pii',
          manager_strengths: 'pii',
          manager_growth: 'pii',
          final_note: 'pii',
        },
      ),
      // Employee salary advance installment offset schedule (#6406 Stage 10B): <= 1 installment per month per request, feeding monthly draft payroll deduction Cr 141.
      salary_advance_installment: columns(
        ['org_id', 'id', 'legal_entity_id', 'request_id', 'employee_id', 'installment_no', 'month', 'amount', 'status', 'payroll_run_id', 'created_by', 'created_at', 'updated_at'],
        { note: 'pii' },
      ),
      // Employee salary advance requests with 2-level approval feeding monthly draft payroll deduction Cr 141 (#4527 Stage 6B, #6406 Stage 10B).
      // `amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`): HR Stage 6B commands omit raw `amount` from `ctx.audit` so employee monetary figures never enter WORM `audit_event`, while DB RLS, `sensitive: true` read queries, and `OWNER_RUN_EXPORT_TABLES` restrict access.
      salary_advance_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'month', 'amount', 'installment_months', 'advance_reason_kind', 'cap_policy_percent', 'cap_warning', 'status', 'l1_approver_user_id', 'l1_acted_at', 'final_acted_by', 'final_acted_at', 'payroll_run_id', 'created_by', 'created_at', 'updated_at'],
        { reason: 'pii', decision_note: 'pii', cap_override_note: 'pii' },
      ),
      // Weekly employee shift roster assignments (#5216 Stage 7A, #7864 Stage 18 S18-1 draft/published, #9861 Stage 38A multi-branch).
      shift_assignment: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'work_location_id', 'shift_template_id', 'work_date', 'publish_status', 'published_at', 'created_by', 'created_at', 'updated_at'],
        { note: 'pii' },
      ),
      // Employee self-pickup claims on open shift slots (#7864 Stage 18).
      shift_open_claim: columns(
        ['org_id', 'id', 'legal_entity_id', 'open_slot_id', 'employee_id', 'status', 'reviewed_by', 'reviewed_at', 'created_by', 'created_at', 'updated_at'],
        { note: 'pii', review_note: 'pii' },
      ),
      // Manager-posted open shift slots for self-pickup (#7864 Stage 18, #9861 Stage 38A multi-branch).
      shift_open_slot: columns(
        ['org_id', 'id', 'legal_entity_id', 'department_id', 'work_location_id', 'cross_branch_allowed', 'shift_template_id', 'work_date', 'slots_needed', 'status', 'note', 'created_by', 'created_at', 'updated_at'],
      ),
      // Shift staffing headcount targets per legal entity / optional branch / department / template / day of week (#9861 Stage 38A S38A-1).
      shift_staffing_target: columns(
        ['org_id', 'id', 'legal_entity_id', 'work_location_id', 'department_id', 'shift_template_id', 'day_of_week', 'min_headcount', 'target_headcount', 'archived_at', 'created_by', 'created_at', 'updated_at'],
      ),
      // 1-step shift swap requests approved by active L1 department manager or HR admin (#5216 Stage 7A).
      shift_swap_request: columns(
        ['org_id', 'id', 'legal_entity_id', 'requester_employee_id', 'target_employee_id', 'requester_assignment_id', 'target_assignment_id', 'department_id', 'work_date', 'status', 'decided_by', 'decided_at', 'created_by', 'created_at', 'updated_at'],
        { reason: 'pii', decision_note: 'pii' },
      ),
      // SME configurable shift templates including overnight crosses_midnight support (#5216 Stage 7A).
      shift_template: columns(
        ['org_id', 'id', 'legal_entity_id', 'code', 'name', 'start_minute', 'end_minute', 'break_minutes', 'grace_late_minutes', 'grace_early_minutes', 'crosses_midnight', 'archived_at', 'created_by', 'created_at', 'updated_at'],
      ),
      // Non-trip staff daily operating expense and petty-cash reimbursement claims (#10650 Stage 39B S39B-1): `amount` stays `internal` in the global bare-column map (`audit-facts.test.ts`), omitted from `ctx.audit` so raw VND figures never enter WORM `audit_event`.
      staff_expense_claim: columns(
        ['org_id', 'id', 'legal_entity_id', 'employee_id', 'department_id', 'work_location_id', 'category', 'expense_on', 'amount', 'has_vat_invoice', 'receipt_mime_type', 'receipt_size_bytes', 'receipt_sha256', 'ocr_suggested', 'status', 'settlement_mode', 'settlement_month', 'payroll_run_id', 'finance_proposal_id', 'settled_at', 'reviewed_by', 'reviewed_at', 'created_by', 'created_at', 'updated_at'],
        { vendor_name: 'pii', invoice_number: 'pii', description: 'pii', receipt_filename: 'pii', decision_note: 'pii' },
      ),
      // Per-legal-entity and optional branch soft-cap and VAT threshold policies for staff daily expenses (#10650 Stage 39B S39B-1).
      staff_expense_policy: columns(
        ['org_id', 'id', 'legal_entity_id', 'work_location_id', 'category', 'monthly_soft_cap_vnd', 'branch_manager_max_approve_vnd', 'vat_invoice_threshold_vnd', 'require_receipt', 'active', 'created_by', 'created_at', 'updated_at'],
      ),
      // Employee monthly timesheet sign-off confirmation & dispute snapshots (#8005 Stage 19 S19-1): dispute/resolution notes scrubbed on PDPL erase.
      timesheet_confirmation: columns(
        ['org_id', 'id', 'legal_entity_id', 'period_id', 'employee_id', 'department_id', 'standard_days', 'worked_days', 'worked_hours', 'paid_leave_days', 'unpaid_days', 'ot_weekday_hours', 'ot_weekend_hours', 'ot_holiday_hours', 'night_hours', 'late_count', 'early_leave_count', 'missing_checkout_count', 'status', 'confirmed_at', 'confirmed_by', 'disputed_at', 'correction_id', 'resolved_at', 'resolved_by', 'snapshot_at', 'created_at', 'updated_at'],
        { dispute_reason: 'pii', resolution_note: 'pii' },
      ),
      // Monthly timesheet sign-off review period per legal entity (#8005 Stage 19 S19-1).
      timesheet_period: columns(
        ['org_id', 'id', 'legal_entity_id', 'month', 'status', 'deadline_at', 'published_at', 'published_by', 'locked_at', 'locked_by', 'lock_note', 'reopened_at', 'reopened_by', 'reopen_reason', 'created_by', 'created_at', 'updated_at'],
      ),
      // Multi-branch work locations per legal entity (#9861 Stage 38A S38A-1): address marked pii (kept with org, removed on offboarding).
      work_location: columns(
        ['org_id', 'id', 'legal_entity_id', 'code', 'name', 'manager_user_id', 'archived_at', 'created_by', 'created_at', 'updated_at'],
        { address: 'pii' },
      ),
      // Opt-in workplace GPS & WiFi geofence configuration per legal entity (#5423 Stage 8B, #9861 Stage 38A): office/branch master config, no individual PII.
      workplace_geofence: columns(
        ['org_id', 'id', 'legal_entity_id', 'work_location_id', 'name', 'latitude', 'longitude', 'radius_meters', 'wifi_bssid', 'wifi_ssid', 'enforcement_mode', 'require_on_checkout', 'enabled', 'created_by', 'created_at', 'updated_at'],
      ),
    },
  },
  // The one permission a command can name. Its risk is that of the highest command that names it: approving a month is R3. Declared with no default role: owners and admins pass by their base role, and the database's owner_admin policy enforces the same, so
  // a holder of the permission who is neither would still see no row. Who else may read or run payroll is the owner's open question (#2538), and a read permission waits for
  // a query that can name one (the sensitive queries here are gated by the base role only).
  permissions: [{ key: 'hr.payroll.run', risk: 'R3', defaultRoles: [] }],
  // Its entities (#1656): the records its commands name as their audit target. The employment rows are written by the commands of their employee and are never a target; their
  // table is append-only with the purge-aware guard (a closing org's purge deletes them), not reject_mutation, which is what audit: append_only stands for.
  entities: [
    // Out-of-office L1 operational approval delegations (#6671 Stage 12B).
    { type: 'hr.approval_delegation', table: 'approval_delegation', legalEntityScoped: true, audit: 'command' },
    // Attendance bonus (Chuyen can) qualification policies (#10359 Stage 39A).
    { type: 'hr.attendance_bonus_policy', table: 'attendance_bonus_policy', legalEntityScoped: true, audit: 'command' },
    // Daily attendance logs, correction requests, and office QR config (#4447 Stage 5C, #6009 Stage 9A).
    { type: 'hr.attendance_correction_request', table: 'attendance_correction_request', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.attendance_import_batch', table: 'attendance_import_batch', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.attendance_log', table: 'attendance_log', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.attendance_qr_config', table: 'attendance_qr_config', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.bhxh_c12_reconcile', table: 'bhxh_c12_reconcile', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.branch_qr_secret', table: 'branch_qr_secret', legalEntityScoped: true, audit: 'command' },
    // Employee business trip requests and post-trip expense reimbursements (#4527 Stage 6B, #5420 Stage 8A).
    { type: 'hr.business_trip_expense', table: 'business_trip_expense', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.business_trip_request', table: 'business_trip_request', legalEntityScoped: true, audit: 'command' },
    // Lightweight recruiting candidates and job openings (#3425): edited by owners and admins, audited as commands.
    { type: 'hr.candidate', table: 'candidate', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.candidate_email_delivery', table: 'candidate_email_delivery', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.chat_channel', table: 'chat_channel', legalEntityScoped: false, audit: 'command' },
    { type: 'hr.chat_delivery', table: 'chat_delivery', legalEntityScoped: false, audit: 'command' },
    { type: 'hr.commission_plan', table: 'commission_plan', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.commission_statement_line', table: 'commission_statement_line', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.comp_off_entry', table: 'comp_off_entry', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.contract_addendum', table: 'contract_addendum', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.contractor', table: 'contractor', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.contractor_commitment', table: 'contractor_commitment', legalEntityScoped: false, audit: 'command' },
    { type: 'hr.contractor_payout', table: 'contractor_payout', legalEntityScoped: true, audit: 'command' },
    // Departments per legal entity (#3412): edited and archived by commands, so it is their audit target.
    { type: 'hr.department', table: 'department', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.dependent_request', table: 'dependent_request', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employee_asset_handover', table: 'employee_asset_handover', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employee_certificate', table: 'employee_certificate', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employee_document', table: 'employee_document', legalEntityScoped: true, audit: 'command' },
    // Visual Onboarding Day 1-90 & Exit checklist journey items (#13685 Wave 36-3).
    { type: 'hr.employee_journey_item', table: 'employee_journey_item', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employee_kiosk_pin', table: 'employee_kiosk_pin', legalEntityScoped: true, audit: 'command' },
    // Effective-dated job and pay change requests (#12518 Stage 43 S43-1).
    { type: 'hr.employee_lifecycle_change', table: 'employee_lifecycle_change', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employee_profile_change_request', table: 'employee_profile_change_request', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employee_recognition_discipline', table: 'employee_recognition_discipline', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.employment_letter_request', table: 'employment_letter_request', legalEntityScoped: true, audit: 'command' },
    // Global Mode voluntary payroll deduction rules (#11624 Stage 40 S40-1).
    { type: 'hr.global_deduction_rule', table: 'global_deduction_rule', legalEntityScoped: true, audit: 'command' },
    // Approved headcount budget lines (#11135 Stage 39D S39D-1).
    { type: 'hr.headcount_budget_line', table: 'headcount_budget_line', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.interview_booking_link', table: 'interview_booking_link', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.interview_scorecard', table: 'interview_scorecard', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.job_offer', table: 'job_offer', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.job_opening', table: 'job_opening', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.kiosk_device', table: 'kiosk_device', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.kiosk_offline_punch', table: 'kiosk_offline_punch', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.kpi_commission_entry', table: 'kpi_commission_entry', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.leave_carryover_entry', table: 'leave_carryover_entry', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.leave_request', table: 'leave_request', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.member_chat_link', table: 'member_chat_link', legalEntityScoped: false, audit: 'command' },
    { type: 'hr.offboarding_task', table: 'offboarding_task', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.okr_key_result', table: 'okr_key_result', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.okr_objective', table: 'okr_objective', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.onboarding_submission', table: 'onboarding_submission', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.one_on_one_note', table: 'one_on_one_note', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.org_holiday_override', table: 'org_holiday_override', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.overtime_request', table: 'overtime_request', legalEntityScoped: true, audit: 'command' },
    // Retro pay and offset deduction payroll adjustment items (#4527 Stage 6B).
    { type: 'hr.payroll_adjustment_item', table: 'payroll_adjustment_item', legalEntityScoped: true, audit: 'command' },
    // The saved layout of a bank's bulk-salary file (#2893): edited and deleted by commands, so it is their audit target.
    { type: 'hr.payroll_bank_template', table: 'payroll_bank_template', legalEntityScoped: true, audit: 'command' },
    // Multi-branch payroll cost & cross-branch floater allocations (#10359 Stage 39A).
    { type: 'hr.payroll_branch_allocation', table: 'payroll_branch_allocation', legalEntityScoped: true, audit: 'command' },
    // Annual and monthly payroll budget caps (#11135 Stage 39D S39D-1).
    { type: 'hr.payroll_budget_plan', table: 'payroll_budget_plan', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payroll_dependent', table: 'payroll_dependent', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payroll_employee', table: 'payroll_employee', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payroll_leave_entry', table: 'payroll_leave_entry', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payroll_line', table: 'payroll_line', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payroll_run', table: 'payroll_run', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payslip_email_delivery', table: 'payslip_email_delivery', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.payslip_receipt', table: 'payslip_receipt', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.pit_finalization_item', table: 'pit_finalization_item', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.policy_acknowledgement', table: 'policy_acknowledgement', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.preboarding_invite', table: 'preboarding_invite', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.probation_review', table: 'probation_review', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.pulse_survey', table: 'pulse_survey', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.record_minutes', table: 'record_minutes', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.recurring_allowance', table: 'recurring_allowance', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.review_cycle', table: 'review_cycle', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.review_participant', table: 'review_participant', legalEntityScoped: true, audit: 'command' },
    // Employee salary advance requests and installment schedules (#4527 Stage 6B, #6406 Stage 10B).
    { type: 'hr.salary_advance_installment', table: 'salary_advance_installment', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.salary_advance_request', table: 'salary_advance_request', legalEntityScoped: true, audit: 'command' },
    // SME shift templates, weekly roster assignments, open-shift slots/claims, staffing targets, and 1-step shift swap requests (#5216 Stage 7A, #7864 Stage 18, #9861 Stage 38A).
    { type: 'hr.shift_assignment', table: 'shift_assignment', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.shift_open_claim', table: 'shift_open_claim', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.shift_open_slot', table: 'shift_open_slot', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.shift_staffing_target', table: 'shift_staffing_target', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.shift_swap_request', table: 'shift_swap_request', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.shift_template', table: 'shift_template', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.staff_expense_claim', table: 'staff_expense_claim', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.staff_expense_policy', table: 'staff_expense_policy', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.timesheet_confirmation', table: 'timesheet_confirmation', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.timesheet_period', table: 'timesheet_period', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.work_location', table: 'work_location', legalEntityScoped: true, audit: 'command' },
    { type: 'hr.workplace_geofence', table: 'workplace_geofence', legalEntityScoped: true, audit: 'command' },
  ],
  // Its screens in the app and its menu items (#1652), kept with the other modules' in @ludy/kernel-contract.
  ...MODULE_SCREENS.hr,
});

// Shared write-column list for `ludy_hr.payroll_branch_allocation` (defined in the leaf manifest
// module so `payroll-run.ts`, `attendance-pay.ts`, and `branch-payroll-cost.ts` never hit a
// circular ESM top-level TDZ when registering command writes).
export const BRANCH_ALLOCATION_WRITE_COLUMNS = [
  'id',
  'legal_entity_id',
  'run_id',
  'month',
  'work_location_id',
  'employee_count',
  'gross_vnd',
  'employer_bhxh_vnd',
  'employer_bhyt_vnd',
  'employer_bhtn_vnd',
  'employer_union_vnd',
  'overtime_vnd',
  'attendance_bonus_vnd',
  'per_day_allowance_vnd',
  'net_vnd',
  'employer_cost_vnd',
  'floater_hours_lent',
  'floater_hours_borrowed',
  'floater_cost_lent_vnd',
  'floater_cost_borrowed_vnd',
  'allocation_method',
  'computed_at',
  'frozen_at',
  'updated_at',
] as const;
