// SPDX-License-Identifier: AGPL-3.0-only
// The database side of "a translation is never a source" (meetings integrations E1, #3184): the follow-up mail's facts, the search across meetings and every definer that reads
// meeting text name the original rows only. The only migrations that name the translation table are the one that makes it (with the functions that delete from it), the org
// purge's list in each restatement of it, and the one that gives it its second kind and its transcript triggers (E2, #3185, which names it to widen the kind and to delete from it); a later migration that names it is a visible change here, which only an owner decision moves. The latest entry is #3194's: the 30-day purge of a removed member's Vy rows deletes the member's translations (the follow-up the E1 plan line recorded, promoted by the Meetings PO on 2026-11-17 under the owner's core-first direction); it reads only org_id, member_user_id and created_at, never the body, so the table is still never a source. The next two are #3584's, the follow-up of #3194 (promoted by the Meetings PO on 2026-11-17 under the owner's core-first direction): the owner's count of a member's translations and live preview lines, and the restatement of the purge and its due list that adds the preview lines; both read org_id, member_user_id and created_at plus a count, never the body. (The source side is modules/meetings/test/translation-isolation.test.ts.) The last two are #3186's (E3, translation into Chinese, Japanese and Korean, taken out of the Icebox by the owner on 2026-11-18 and approved by the Meetings PO): the first widens the target language CHECK and the second validates it; #3186 widens the target language CHECK only, never reads the table as a source.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

describe('a translation is never a source: the migrations (E1, #3184)', () => {
  it('no migration but the ones that make the table, purge it and give it the transcript kind names it, so no search definer, mail query or export reads it', () => {
    const naming = readdirSync(MIGRATIONS)
      .sort()
      .filter((name) => name.endsWith('.sql') && /(?:crove|ludy)_meetings\.translation\b/.test(readFileSync(join(MIGRATIONS, name), 'utf8')))
      .map((name) => name.replace(/^\d+_/, ''));
    // The org purge's list names every tenant table, so each later restatement of it (A5, #3163: the rough notes table; B1, #3165: the calendar cache; A6, #3164: the member's webhook tables; B4, #3168; C1, #3173: the meeting platform import tables; #2591: projects; #3323: sign; #3394: payroll_leave_entry; #3412: hr departments; #3310 C3b: outbox_held; #3526: sign templates; #3578: minutes templates; #3558: personal to-do lists) names this one too, as the list's entry and nothing else; the purge of a former member's Vy rows, which deletes by org and member and judges the latest exit by created_at (#3194), and the index that serves its reads sit before the last five restatements (the e-invoice notice's, the to-do lists', the supplier bank accounts' and the supplier payments' of #3113, the MISA AMIS connection's of #3875 and the MISA AMIS push table's of #3902).
    // #3844 (chapters): crove_meetings_chapters.sql restates personal_erase to reach chapter titles; the translation branch is unchanged (it deletes translations of touched meetings), never read as a source.
    expect(naming).toEqual([
      'crove_meetings_translation.sql',
      'crove_kernel_org_purge_translation.sql',
      'crove_kernel_org_purge_meeting_note.sql',
      'crove_meetings_translation_transcript.sql',
      'crove_kernel_org_purge_calendar_agenda.sql',
      'crove_kernel_org_purge_meeting_hook.sql',
      'crove_kernel_org_purge_meeting_chat.sql',
      'crove_kernel_org_purge_meeting_platform.sql',
      'crove_kernel_org_purge_projects.sql',
      'crove_kernel_org_purge_sign.sql',
      'crove_kernel_org_purge_hr_leave.sql',
      'crove_kernel_org_purge_hr_departments.sql',
      'crove_kernel_org_purge_outbox_held.sql',
      'crove_kernel_org_purge_hr_recruiting.sql',
      'crove_kernel_org_purge_sign_templates.sql',
      'crove_meetings_translation_member_idx.sql',
      'crove_kernel_member_vy_translation_purge.sql',
      'crove_kernel_org_purge_minutes_templates.sql',
      'crove_meetings_member_private_counts.sql',
      'crove_kernel_member_vy_live_line_purge.sql',
      'crove_kernel_org_purge_einvoice_notice.sql',
      'crove_kernel_org_purge_todo_list.sql',
      'crove_kernel_org_purge_supplier_bank_account.sql',
      'crove_kernel_org_purge_supplier_payment.sql',
      'crove_meetings_chapters.sql',
      'crove_kernel_org_purge_misa_amis_connection.sql',
      'crove_meetings_translation_targets.sql',
      'crove_meetings_translation_targets_validate.sql',
      'crove_kernel_org_purge_misa_amis_push.sql',
      // #3955 (morning notice): the purge restatement that adds crove_meetings.morning_notice restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_morning_notice.sql',
      // #4043 (glossary): the purge restatement that adds crove_meetings.glossary_term restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_glossary_term.sql',
      // #4112 (catalogue check): the purge restatement that adds crove_finance.misa_amis_match and its check table restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_misa_amis_match.sql',
      'crove_kernel_org_purge_marketplace_column_check.sql',
      // #3559 (notebooks): the purge restatement that adds crove_notes.notebook restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_notebooks.sql',
      // #3561 (note attachments): the purge restatement that adds crove_notes.attachment restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_notes_attachments.sql',
      // #3562 (notes templates and versions): the purge restatement that adds crove_notes.note_version and crove_notes.note_template restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_notes_templates_versions.sql',
      'crove_kernel_org_purge_marketplace_column_profile.sql',
      // #4203 (Tingee webhook): the purge restatement that adds crove_finance.bank_feed_hook and bank_feed_webhook_notice restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_bank_feed_hook.sql',
      'crove_kernel_org_purge_marketplace_connection_file.sql',
      // #3554 (eSign CA settings): the purge restatement that adds crove_sign.ca_signing_request and crove_sign.ca_connection restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_sign_ca.sql',
      // #4123 (capture sessions): the purge restatement that adds crove_meetings.capture_session restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_capture_session.sql',
      // #4316 (marketplace push hooks): the purge restatement that adds crove_finance.marketplace_hook and marketplace_hook_notice restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_marketplace_hook.sql',
      // #4303 (marketplace VAT rate): the purge restatement that adds crove_finance.marketplace_vat_rate restates the whole list, the translation table included; it is never read as a source.
      'crove_kernel_org_purge_marketplace_vat_rate.sql',
      // #3821 (eSign post-signature obligations): the purge restatement that adds crove_sign.envelope_obligation restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_sign_obligations.sql',
      // #3817 (eSign Slice 4a): the purge restatement that adds crove_sign.member_signature and crove_sign.org_stamp restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_sign_stamps.sql',
      // #4300 (HR leave requests): the purge restatement that adds crove_hr.leave_request restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_hr_leave_request.sql',
      // #2601 (Projects v2 dependencies): the purge restatement that adds crove_projects.task_dependency restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_projects_dependencies.sql',
      // #2605 (projects custom columns): the purge restatement that adds crove_projects.project_column restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_projects_columns.sql',
      // #4361 (Projects cycles): the purge restatement that adds crove_projects.project_cycle restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_projects_cycles.sql',
      // #4399 (Projects Public Roadmap Slice 1): the purge restatement that adds the 5 roadmap_* tables restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_projects_roadmap.sql',
      // #2600 (Projects v2 lean time tracking): the purge restatement that adds crove_projects.time_entry restates the whole list, the translation table included; its body is the previous one.
      'crove_kernel_org_purge_projects_time.sql',
      // #4400 (Projects Public Roadmap Slice 2): the purge restatement that adds crove_projects.roadmap_announcement restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_projects_announcements.sql',
      // #4447 (HR Attendance Stage 5C): the purge restatement that adds crove_hr.attendance_log and crove_hr.attendance_qr_config restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_hr_attendance.sql',
      // #4448 (HR Stage 5B): the purge restatement that adds onboarding_submission, overtime_request and probation_review restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_hr_stage5b.sql',
      // #4440 (eSign Slice 5b outbound webhooks): the purge restatement that adds crove_sign.webhook_delivery and crove_sign.webhook restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_sign_webhooks.sql',
      // #4442 (eSign Slice 5d playbook): the purge restatement that adds crove_sign.playbook_check and crove_sign.playbook_rule restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_sign_playbook.sql',
      // #4443 (eSign Slice 5e): the purge restatement that adds crove_sign.kyc_check restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_sign_kyc_check.sql',
      // #4441 (eSign Slice 5c): the purge restatement that adds crove_sign.api_key restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_sign_api_keys.sql',
      // #3736 (generic web push): the purge restatement that adds ludy_kernel.push_subscription restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_push_subscription.sql',
      // #4492 (Omnichannel Roadmap Signals): the purge restatement that adds crove_projects.roadmap_signal restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_projects_roadmap_signals.sql',
      // #4527 (HR Stage 6B): the purge restatement that adds ludy_hr.salary_advance_request, ludy_hr.payroll_adjustment_item, and ludy_hr.business_trip_request restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_hr_stage6b.sql',
      // #4493 (Slice 2): projects triage adds project_triage_item to org_purge.
      'ludy_kernel_org_purge_projects_triage.sql',
      // #4528 (HR Stage 6C): the purge restatement that adds ludy_hr.contract_addendum and ludy_hr.employee_asset_handover restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_hr_stage6c.sql',
      // #4529 (Stage 6D): the purge restatement that adds ludy_hr.okr_key_result and ludy_hr.okr_objective restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_hr_stage6d.sql',
      // #4431 (Projects cycles history & snapshots): the purge restatement that adds ludy_projects.project_cycle_snapshot and ludy_projects.project_cycle_task_history restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_projects_cycles_history.sql',
      // #4722 (eSign Slice 6c multi-document signing packet): the purge restatement that adds ludy_sign.envelope_document restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_sign_envelope_documents.sql',
      // #4723 (eSign Slice 6d): the purge restatement that adds ludy_sign.envelope_deposit and ludy_sign.deposit_profile restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_sign_deposit.sql',
      // #4818 (keyword trackers): the purge restatement that adds ludy_meetings.tracker_term restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_tracker_term.sql',
      // #4777 (bilingual minutes): the purge restatement that adds ludy_meetings.minutes_version restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_minutes_version.sql',
      // #3979 (AI meter concurrency): the purge restatement that adds ludy_kernel.ai_budget_reservation restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_ai_budget_reservation.sql',
      // #4822 (minutes link): the purge restatement that adds ludy_meetings.minutes_link restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_minutes_link.sql',
      // #4925 (Global Home layout): the purge restatement that adds ludy_kernel.member_home_layout restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_member_home_layout.sql',
      // #4857 (erasure drops the bilingual minutes version): ludy_meetings.personal_erase is restated with the one DELETE of minutes_version beside its existing translation DELETE, so the migration names the table; it is never read as a source.
      'ludy_meetings_personal_erase_minutes_version.sql',
      // #4955 (meeting labels): the purge restatement that adds ludy_meetings.meeting_label restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_meeting_label.sql',
      // #4964 (meeting labels are personal data): ludy_meetings.personal_erase is restated with the label lines, so the migration names the table in its translation DELETE; it is never read as a source.
      'ludy_meetings_personal_data_meeting_label.sql',
      // #4487 (HR Stage 5D follow-ups): the purge restatement that adds ludy_hr.candidate_stage_transition restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_hr_stage5d.sql',
      // #4967 (weekly meetings notice): the purge restatement that adds ludy_meetings.weekly_notice restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_weekly_notice.sql',
      // #4873 (tracker alerts): the purge restatement that adds ludy_meetings.tracker_alert restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_tracker_alert.sql',
      // #5014 (the place of a meeting is personal data): ludy_meetings.personal_erase is restated with the place lines, so the migration names the table in its translation DELETE; it is never read as a source.
      'ludy_meetings_personal_data_meeting_place.sql',
      // #2334 (original XML retention): the purge restatement extends v_keep_file with attached original XMLs and restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_original_xml_retention.sql',
      // #4883 (mobile native push): the purge restatement that adds ludy_kernel.native_push_device and native_push_sent restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_native_push.sql',
      // #5158 (Projects GitHub Integration Slice 1): the purge restatement that adds ludy_projects.github_* restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_projects_github.sql',
      // #5080 (member briefing Slice A1): personal_erase clears morning_brief_lines alongside translation on each touched meeting, and org_purge restates the whole list with morning_brief_lines added.
      'ludy_meetings_morning_briefing_schema.sql',
      'ludy_kernel_org_purge_morning_brief_lines.sql',
      // #5216 (HR Stage 7A): org_purge restates the full table list with shift_swap_request, shift_assignment, and shift_template added.
      'ludy_kernel_org_purge_hr_stage7a.sql',
      // #4991 (PM1): org_purge restates the full table list with meeting_brief_draft added.
      'ludy_kernel_org_purge_meeting_brief_draft.sql',
      // #4993 (SG1 contact attention seen): org_purge restates the full table list with ludy_crm.party_attention_seen added.
      'ludy_kernel_org_purge_party_attention_seen.sql',
      // #4988 (TC1 enterprise tax-code lookup): org_purge restates the full table list with ludy_kernel.tax_lookup_cache added.
      'ludy_kernel_tax_lookup_cache.sql',
      // #5326 (cash forecast items): org_purge restates the full table list with ludy_finance.cash_forecast_item added.
      'ludy_kernel_org_purge_cash_forecast_item.sql',
      // #5382 (HR Stage 7E): org_purge restates the full table list with ludy_hr.payslip_receipt and ludy_hr.policy_acknowledgement added.
      'ludy_kernel_org_purge_stage7e_payslip_policy.sql',
      // #4570 (contract step of #3736): org_purge restates the full table list with ludy_social.push_subscription removed.
      'ludy_social_drop_push_subscription.sql',
      // #5437 (eSign Slice 7a-2): org_purge restates the full table list with ludy_sign.template_document added.
      'ludy_kernel_org_purge_template_document.sql',
      // #5427 (Step 1): org_purge restates the full table list with ludy_finance.bank_account_rule added.
      'ludy_finance_bank_account_rule.sql',
      // #2209: org_purge restates the full table list to delete ludy_kernel.file before ludy_kernel.inbound_message.
      'ludy_kernel_file_link_guard_system_only.sql',
      // #5681 (Slice A of #5673): org_purge restates the full table list with ludy_kernel.member_coworker_thread and ludy_kernel.org_coworker_entitlement added.
      'ludy_kernel_coworker_chat.sql',
      // #5423 (HR Stage 8B): org_purge restates the full table list with ludy_hr.workplace_geofence added.
      'ludy_kernel_org_purge_stage8b_geofence.sql',
      // #5420 (HR Stage 8A): org_purge restates the full table list with ludy_hr.business_trip_expense added before business_trip_request.
      'ludy_kernel_org_purge_stage8a_trip_expense.sql',
      // #5461 (Projects Team Workload Slice 1): org_purge restates the full table list with ludy_projects.member_capacity added.
      'ludy_projects_workload_capacity.sql',
      // #5424 (HR Stage 8C): org_purge restates the full table list with ludy_hr.kpi_commission_entry and ludy_hr.recurring_allowance added.
      'ludy_kernel_org_purge_stage8c_allowances_commissions.sql',
      // #5383 (HR Stage 7F): org_purge restates the full table list with ludy_hr.interview_scorecard and ludy_hr.job_offer added.
      'ludy_kernel_org_purge_stage7f_careers_offers.sql',
      // #5425 (HR Stage 8D): org_purge restates the full table list with ludy_hr.offboarding_task, ludy_hr.one_on_one_note, ludy_hr.pulse_participation, ludy_hr.pulse_response, ludy_hr.pulse_survey_secret, and ludy_hr.pulse_survey added.
      'ludy_kernel_org_purge_stage8d_offboarding_pulse.sql',
      // #5888 (a procedure saved as a note from a meeting): ludy_meetings.personal_erase is restated with the one call that drops the notes made from the meeting's transcript, so the migration names the table in its translation DELETE; its body is the previous one, never read as a source.
      'ludy_meetings_procedure_note_derived_erasure.sql',
      // #6004 (live_line personal-data erasure): ludy_meetings.personal_erase is restated to redact live_line.text in-place, retaining the unchanged translation DELETE; its body is never read as a source.
      'ludy_meetings_live_line_personal_erase.sql',
      // #5893 (Projects Client Portals Slice 1): org_purge restates the full table list with ludy_projects.portal_task and ludy_projects.portal_link added.
      'ludy_projects_client_portal.sql',
      // #6023 (eSign Slice 7c-4): org_purge restates the full table list with ludy_sign.envelope_page_text added.
      'ludy_kernel_org_purge_sign_vault_pages.sql',
      // #6022 (eSign Slice 7c-2): org_purge restates the full table list with ludy_sign.envelope_comment added.
      'ludy_kernel_org_purge_sign_comments.sql',
      // #5914 (ADR-0063 Slice B): org_purge restates the full table list with ludy_hr.record_minutes and ludy_meetings.minutes_hr_link added.
      'ludy_kernel_org_purge_hr_record_minutes.sql',
      // #6124 (preserve morning_brief_lines for unchanged kept meetings): ludy_meetings.personal_erase is restated without its unconditional morning_brief_lines DELETE while retaining the unchanged translation DELETE; its body is never read as a source.
      'ludy_meetings_personal_erase_keep_brief_lines.sql',
      // #540 (Email E3): org_purge restates the full table list with ludy_email.dkim_key and ludy_email.sender_domain added.
      'ludy_kernel_org_purge_email.sql',
      // #6178 (meetings sample on first use): org_purge restates the full table list with ludy_meetings.sample_dismissal added.
      'ludy_kernel_org_purge_meetings_sample_dismissal.sql',
      // #6012 (HR Stage 9D): org_purge restates the full table list with ludy_hr.interview_booking_link added before ludy_hr.interview_scorecard.
      'ludy_kernel_org_purge_stage9d.sql',
      // #6010 (HR Stage 9B): org_purge restates the full table list with ludy_hr.dependent_request added.
      'ludy_kernel_org_purge_stage9b.sql',
      // #541 (Email E4): org_purge restates the full table list with ludy_email.template_version and ludy_email.template added.
      'ludy_kernel_org_purge_email_templates.sql',
      // #6009 (HR Stage 9A S9-1): org_purge restates the full table list with ludy_hr.attendance_correction_request and ludy_hr.comp_off_entry added.
      'ludy_kernel_org_purge_stage9a.sql',
      // #5894 (Projects Client Portals Slice 2): org_purge restates the full table list with ludy_projects.portal_otp, portal_feedback, and portal_update added.
      'ludy_projects_client_portal_slice2.sql',
      // #542 (Email E5): org_purge restates the full table list with ludy_email consent/signup tables and ludy_kernel.contact_point added.
      'ludy_kernel_org_purge_email_consent.sql',
      // #5309 (non-December fiscal year TT99 switch): org_purge restates the full table list with ludy_kernel.tax_profile deleted inside the ludy.org_purge window.
      'ludy_kernel_tax_profile_fiscal_year_guard_regime.sql',
      // #543 (Email E6): org_purge restates the full table list with ludy_email.unsubscribe_revocation deleted inside the ludy.org_purge window.
      'ludy_kernel_org_purge_email_unsubscribe.sql',
      // #6296 (eSign Slice 8a bulk send): org_purge restates the full table list with ludy_sign.bulk_send_recipient and ludy_sign.bulk_send added.
      'ludy_kernel_org_purge_sign_bulk.sql',
      // #544 (Email E7): org_purge restates the full table list with ludy_email E7 campaign/audience/marketing_setting tables added.
      'ludy_kernel_org_purge_email_campaigns.sql',
      // #545 (Email E8): org_purge restates the full table list with ludy_email.campaign_link added.
      'ludy_kernel_org_purge_email_analytics.sql',
      // #6346 (eSign Slice 9a pre-send internal approvals): org_purge restates the full table list with ludy_sign.envelope_approval_step and ludy_sign.template_approver added.
      'ludy_kernel_org_purge_sign_approval.sql',
      // #6080 (meeting bot session): the purge restatement that adds ludy_meetings.bot_session restates the whole list, the translation table included; its body is the previous one.
      'ludy_kernel_org_purge_bot_session.sql',
      // #6272 (finance reversal proposals): org_purge restates the full table list with the executed finance.journal.reverse proposal of a reversal entry kept, and the proposals a kept one resubmits.
      'ludy_kernel_org_purge_reversal_proposal.sql',
      // #6339 (Wave 11 Slice 1): org_purge restates the full table list with ludy_projects.project_task_label, ludy_projects.project_label, and ludy_projects.project_milestone added.
      'ludy_kernel_org_purge_projects_software_core_slice1.sql',
      // #6340 (Wave 11 Slice 2): org_purge restates the full table list adding task_attachment, task_attachment_blob_cleanup, project_issue_template, and projects/<org_id>/% blob collection.
      'ludy_kernel_org_purge_projects_software_core_slice2.sql',
      // #6410 (eSign Slice 10a): org_purge restates the full table list with ludy_sign.brand_settings added.
      'ludy_kernel_org_purge_sign_branding.sql',
      // #6408 (HR Stage 10D S10-4): org_purge restates the full table list with ludy_hr.employee_certificate deleted inside the ludy.org_purge GUC window.
      'ludy_kernel_org_purge_stage10d.sql',
      // #6407 (Stage 10C): org_purge restates the full table list deleting ludy_hr.employee_asset_handover before ludy_hr.onboarding_submission.
      'ludy_kernel_org_purge_stage10c.sql',
      // #6406 (HR Stage 10B S10-2): org_purge restates the full table list with ludy_hr.salary_advance_installment deleted inside the ludy.org_purge GUC window.
      'ludy_kernel_org_purge_stage10b.sql',
      // #2539 (HR Stage 10A S10-1): org_purge restates the full table list with ludy_hr.payslip_email_delivery added before payroll_run and payroll_employee.
      'ludy_kernel_org_purge_stage10a.sql',
      // #6495 (CRM enrichment Phase 1b): org_purge restates the full table list to also clear job_title and website on kept accounting-documented parties.
      'ludy_kernel_party_job_title_website.sql',
      // #6486 (Projects Delivery Pro Slice 1): org_purge restates the full table list with ludy_projects.project_saved_view added before project.
      'ludy_kernel_org_purge_projects_saved_views.sql',
      // #6514 (HR Stage 11B S11-2): org_purge restates the full table list with ludy_hr.leave_carryover_entry added before payroll_adjustment_item, payroll_leave_entry, and payroll_employee.
      'ludy_kernel_org_purge_stage11b.sql',
      // #6519 (eSign Slice 11a): org_purge restates the full table list with ludy_sign.reminder_settings added.
      'ludy_kernel_org_purge_sign_reminders.sql',
      // #6516 (HR Stage 11D S11-4): org_purge restates the full table list with ludy_hr.employee_recognition_discipline deleted ahead of payroll_adjustment_item and payroll_employee.
      'ludy_kernel_org_purge_stage11d.sql',
      // #6513 (HR Stage 11A S11-1): org_purge restates the full table list with ludy_hr.org_holiday_override deleted inside the ludy.org_purge GUC window.
      'ludy_kernel_org_purge_stage11a.sql',
      // #6515 (Stage 11C): org_purge restates the full table list with employee_profile_change_request and employment_letter_request ahead of payroll_employee.
      'ludy_kernel_org_purge_stage11c.sql',
      // #6619 (Wave 13 Slice 1): org_purge restates the full table list adding project_goal_link and project_goal before project_milestone and project.
      'ludy_kernel_org_purge_wave13_slice1.sql',
      // #6670 (Stage 12A): org_purge restates the full table list with ludy_hr.employee_document deleted ahead of payroll_employee.
      'ludy_kernel_org_purge_stage12a.sql',
      // #6673 (Stage 12D S12-4): org_purge restates the full table list with attendance_import_batch ahead of payroll_employee.
      'ludy_kernel_org_purge_stage12d.sql',
      // #6620 (Projects Pro Wave 13 Slice 2): org_purge restates the full table list with project_task_field_value before project_custom_field ahead of project.
      'ludy_kernel_org_purge_wave13_slice2.sql',
      // #6672 (Stage 12C): org_purge restates the full table list with candidate_email_delivery ahead of candidate and job_opening.
      'ludy_kernel_org_purge_stage12c.sql',
      // #6671 (Stage 12B S12-2): org_purge restates the full table list with ludy_hr.approval_delegation ahead of payroll_employee and tenant_member.
      'ludy_kernel_org_purge_stage12b.sql',
      // #6621 (Projects Pro Wave 13 Slice 3): org_purge restates the full table list adding project_automation_proposal, project_automation_run, and project_automation_rule before project_task and project.
      'ludy_kernel_org_purge_wave13_slice3.sql',
      // #6774 (CIT year inputs): org_purge restates the full table list with ludy_finance.cit_year_input added after cash_forecast_item.
      'ludy_kernel_org_purge_cit_year_input.sql',
      // #6782 (household QTT expense overrides): org_purge restates the full table list with ludy_finance.household_qtt_expense_override added after cit_year_input.
      'ludy_kernel_org_purge_household_qtt_expense_override.sql',
      // #6741 (HR Stage 13B S13-2): org_purge restates the full table list deleting ludy_hr.bhxh_c12_reconcile ahead of payroll_run and payroll_employee.
      'ludy_kernel_org_purge_stage13b.sql',
      // #6742 (HR Stage 13C S13-3): org_purge restates the full table list with ludy_hr.pit_finalization_item deleted inside the ludy.org_purge GUC window ahead of payroll_employee.
      'ludy_kernel_org_purge_stage13c.sql',
      // #6740 (HR Stage 13A S13-1): org_purge restates the full table list adding review_participant and review_cycle ahead of payroll_employee, department, and tenant_member.
      'ludy_kernel_org_purge_stage13a.sql',
      // #6752 (Wave 14A Slice 3): org_purge restates the full table list adding ludy_notes.todo_feed ahead of ludy_notes.link.
      'ludy_kernel_org_purge_notes_todo_feed.sql',
      // #6828 (bio page inquiry form): org_purge restates the full table list adding ludy_social.bio_inquiry ahead of ludy_social.bio_page.
      'ludy_kernel_org_purge_bio_inquiry.sql',
      // #6829 (Zalo ZNS booking reminders): org_purge restates the full table list adding ludy_crm.booking_zns_send and ludy_crm.booking_zns_config ahead of ludy_crm.booking.
      'ludy_kernel_org_purge_booking_zns.sql',
      // #6823 (GHN shipment from a sales order): org_purge restates the full table list adding ludy_crm.sales_order_shipment and ludy_crm.shipping_carrier_config ahead of ludy_crm.sales_order.
      'ludy_kernel_org_purge_order_shipment.sql',
      // #7126 (HR Stage 15 unified chat notifications): org_purge restates the full table list adding ludy_hr.chat_channel, ludy_hr.chat_channel_target, ludy_hr.chat_delivery, and ludy_hr.member_chat_link.
      'ludy_kernel_org_purge_hr_stage15.sql',
      // #7042 (Build 14d optional lot and expiry tracking): org_purge restates the full table list deleting unreferenced ludy_finance.stock_lot rows ahead of ludy_finance.stock_item.
      'ludy_finance_stock_lot.sql',
      // #7353 (eSign Slice 15a Folders & Starred): org_purge restates the full table list adding ludy_sign.envelope_star, ludy_sign.envelope_folder, and ludy_sign.folder ahead of ludy_sign.envelope.
      'ludy_kernel_org_purge_sign_folders.sql',
      // #7360 (Build 14e-1 marketplace stock write-back): org_purge restates the full table list deleting marketplace_stock_push_item, marketplace_stock_push_batch, and marketplace_stock_listing ahead of marketplace_connection and stock_item.
      'ludy_finance_marketplace_stock_writeback.sql',
      // #7279 (the per-call AI ledger): org_purge restates the full table list with ludy_kernel.ai_step added.
      'ludy_kernel_ai_step.sql',
      // #7731 (eSign Slice 20 Clause Snippets Library): org_purge restates the full table list with ludy_sign.clause_snippet added alongside ludy_sign.folder.
      'ludy_kernel_org_purge_sign_clause_snippets.sql',
      // #7717 (Wave 15G Slice 1): org_purge restates the full table list with project_comms_read, project_comms_message, project_comms_thread, and project_comms_channel before ludy_projects.project.
      'ludy_projects_comms_channels_threads.sql',
      // #7406 (HR Stage 16A contractor directory): org_purge restates the full table list adding ludy_hr.contractor_payout, ludy_hr.contractor_commitment, and ludy_hr.contractor ahead of ludy_hr.payroll_employee and ludy_hr.department.
      'ludy_kernel_org_purge_hr_stage16.sql',
      // #6735 (Ads slice D platform monthly invoices): org_purge restates the full table list adding ludy_ads.ad_invoice ahead of ludy_ads.ad_account.
      'ludy_ads_ad_invoice.sql',
      // #7795 (HR Stage 17B preboarding portal): org_purge restates the full table list adding ludy_hr.preboarding_invite ahead of candidate, job_offer, and payroll_employee.
      'ludy_hr_stage17b_preboarding.sql',
      // #7840 (eSign Wave 4B Slice 30 Multi-installment payment schedule): org_purge restates the full table list adding ludy_sign.envelope_installment ahead of ludy_sign.envelope.
      'ludy_kernel_org_purge_sign_installment.sql',
      // #7864 (HR Stage 18 S18-1): org_purge restates the full table list adding ludy_hr.shift_open_claim and ludy_hr.shift_open_slot before ludy_hr.shift_swap_request.
      'ludy_hr_stage18_smart_shifts.sql',
      // #7929 (Wave 65a; Refs #7892): org_purge restates the full table list deleting ludy_finance.recurring_expense_generation, recurring_expense_template, and expense_budget ahead of ludy_kernel.proposal.
      'ludy_kernel_org_purge_expense_budgets.sql',
      // #7930 (Wave 64b tax filing receipt archive): org_purge restates the full table list pinning ludy_finance.tax_filing_receipt.file_id in v_keep_file.
      'ludy_kernel_org_purge_tax_filing_receipt.sql',
      // #7985 (Wave 63b, Refs #7890): org_purge restates the full table list adding ludy_finance.payment_reminder_log before ludy_finance.customer_collection.
      'ludy_kernel_org_purge_payment_reminder_log.sql',
      // #7989 (Wave 66a universal intake): org_purge restates the full table list adding ludy_finance.intake_item, intake_classification_rule, and intake_batch before vendor_account_rule.
      'ludy_kernel_org_purge_finance_intake.sql',
      // #8036 (ADR-0068 Step 1, Refs #8026): org_purge restates the full table list adding ludy_kernel.org_external_link before ludy_kernel.member_invite.
      'ludy_kernel_org_external_link.sql',
      // #8005 (Stage 19 S19-1): org_purge restates the full table list adding ludy_hr.timesheet_confirmation and ludy_hr.timesheet_period before ludy_hr.payroll_employee.
      'ludy_hr_stage19_timesheet_signoff.sql',
      // #7990 (Wave 66c): org_purge restates the full table list adding ludy_finance.export_template.
      'ludy_kernel_org_purge_export_template.sql',
      // #7291 (hand-off queue of gateway agents): org_purge restates the full table list, adding one statement that moves a held gateway agent id to ludy_kernel.coworker_agent_end before the rows go.
      'ludy_kernel_coworker_agent_end.sql',
      // #7659 (retry state of the org provisioning sweep): org_purge restates the full table list with ludy_kernel.coworker_provision_retry added.
      'ludy_kernel_coworker_provision_retry.sql',
      // #7656 (member notes metadata): org_purge restates the full table list with ludy_notes.note_meta added before ludy_notes.note.
      'ludy_notes_note_meta.sql',
      // #8178 (Zalo ZNS order notices): org_purge restates the full table list adding ludy_crm.party_zns_consent and ludy_crm.order_zns_template before ludy_crm.booking_zns_config.
      'ludy_kernel_org_purge_order_zns.sql',
      // #8182 (Zalo OA follower broadcast): org_purge restates the full table list with zalo_broadcast, zalo_broadcast_opt_out, and zalo_broadcast_config added before conversation_identity and channel_connection.
      'ludy_kernel_org_purge_zalo_broadcast.sql',
      // #8350 (Wave 17C Slice 2): org_purge restates the full table list adding ludy_notes.todo_filter before ludy_notes.todo_feed.
      'ludy_notes_todo_filters.sql',
      // #8183 (Zalo OA share-info card): org_purge restates the full table list with ludy_kernel.contact_share_consent added before conversation_note, conversation, and conversation_identity.
      'ludy_kernel_org_purge_contact_share_consent.sql',
      // #8318 (per-org occasion pack wake switch): org_purge restates the full table list adding ludy_social.occasion_off.
      'ludy_kernel_org_purge_occasion_off.sql',
      // #8344 (Wave 17A Slice 2 public note share links): org_purge restates the full table list with ludy_notes.note_share_otp and ludy_notes.note_share_link added ahead of ludy_notes.note.
      'ludy_notes_share_links.sql',
      // #8342 (Wave 17F Client Portal v2): org_purge restates the full table list with ludy_projects.project_intake_form added before ludy_projects.project.
      'ludy_projects_portal_intake_deliverables.sql',
      // #8340 (Wave 17D Slice 2): org_purge restates the full table list adding ludy_projects.project_comms_attachment and ludy_projects.project_comms_bookmark ahead of project_comms_message and collecting Comms attachment blob keys.
      'ludy_projects_comms_v2_bookmarks_attachments.sql',
      // #8311 (party per-field contact trust marks): org_purge restates the full table list clearing email_trust, email_source_conversation_id, phone_trust, and phone_source_conversation_id on kept parties.
      'ludy_kernel_org_purge_party_contact_trust.sql',
      // #6293 (tax_profile purge gate locale pin): org_purge restates the full table list pinning lc_messages to C around the tax_profile delete and documenting tax_profile_purge_gate().
      'ludy_kernel_org_purge_tax_profile_gate_locale.sql',
      // #7317 (member erasure pseudonymisation for ai_step, ai_run and member_vy agent): restates member_vy_former_members_due and member_vy_member_data_purge.
      'ludy_kernel_member_vy_erasure_pseudonymise.sql',
      // #8645 (Upgrade 2 RISK-2 tax risk explanations): org_purge restates the full table list pinning ludy_finance.tax_risk_explanation.attachment_file_id in v_keep_file.
      'ludy_kernel_org_purge_tax_risk_explanation.sql',
      // #8778 (Wave 19B Slice 2, Refs #8774): org_purge restates the full table list adding ludy_notes.note_comment and ludy_notes.note_read_ack ahead of ludy_notes.note.
      'ludy_notes_comments_read_acks.sql',
      // #8770 (Email drip sequences): org_purge restates the full table list adding ludy_email.sequence_enrollment, ludy_email.sequence_step, and ludy_email.sequence ahead of ludy_email.signup_form and ludy_email.topic.
      'ludy_kernel_org_purge_email_drip_sequences.sql',
      // #9060 (Analytics V1 Wave 1 Slice 1): org_purge restates the full table list adding the six ludy_analytics core tables in child-before-parent order.
      'ludy_kernel_org_purge_analytics.sql',
      // #9084 (CRM quote presets): org_purge restates the full table list adding ludy_crm.quote_preset ahead of ludy_crm.quote_setting.
      'ludy_crm_quote_presets.sql',
      // #9230 (eSign Slice 95d / ADR-0069 hash anchor receipt): org_purge restates the full table list adding ludy_sign.envelope_anchor_receipt ahead of ludy_sign.envelope.
      'ludy_sign_envelope_anchor_receipt.sql',
      // #9174 (Cross-App Deep Linking Wave 1A-2): org_purge restates the full table list adding ludy_finance.ad_invoice_posting ahead of ludy_ads.ad_invoice.
      'ludy_finance_ad_invoice_posting.sql',
      // #9476 (Projects Wave 24 Slice 1, Refs #9475): org_purge restates the full table list adding ludy_projects.project_meta_field_value and ludy_projects.project_meta_field ahead of ludy_projects.project.
      'ludy_projects_meta_fields.sql',
      // #9415 (Wave 4B Step 1 document requests): org_purge restates the full table list adding ludy_finance.document_request_item and ludy_finance.document_request.
      'ludy_finance_document_request.sql',
      // #9550 (CRM manual activity log & unified deal timeline): org_purge restates the full table list adding ludy_crm.activity_log ahead of ludy_crm.deal.
      'ludy_crm_activity_log.sql',
      // #9546 (CRM batch B2B company enrichment): org_purge restates the full table list adding ludy_crm.enrichment_schedule and ludy_crm.enrichment_run ahead of ludy_crm.import_row.
      'ludy_crm_enrichment_batch.sql',
      // #9580 (Phase 2A Ludy Messenger core, Refs #9274): org_purge restates the full table list adding the five ludy_messenger core tables in child-before-parent order.
      'ludy_kernel_org_purge_messenger.sql',
      // #9532 (Tingee payment collection & VA foundation): org_purge restates the full table list adding ludy_finance.payment_collection_webhook_event, payment_collection_intent, and virtual_account_assignment.
      'ludy_finance_payment_collection.sql',
      // #9551 (Slice 2 Target Accounts & Sales Revenue Targets): org_purge restates the full table list adding ludy_crm.party_profile and ludy_crm.sales_target ahead of ludy_crm.party_attention_seen.
      'ludy_crm_targets_and_profiles.sql',
      // #9548 (BYO external enrichment connectors & proposals): org_purge restates the full table list adding ludy_crm.enrichment_external_proposal, enrichment_connector_secret, and enrichment_connector.
      'ludy_crm_enrichment_connector.sql',
      // #9552 (Partner pitch deck & company profile analyzer): org_purge restates the full table list adding ludy_crm.company_dossier ahead of ludy_crm.deal.
      'ludy_crm_company_dossier.sql',
      // #9313 (Event-driven Dy action bundles): org_purge restates the full table list adding ludy_crm.dy_action_bundle ahead of ludy_crm.deal, preserving the meetings translation policy intact.
      'ludy_kernel_dy_bundle_wake_and_queues.sql',
      // #9314 (Per-rep Dy writing style memory): org_purge restates the full table list adding ludy_crm.rep_style_profile ahead of ludy_crm.party_attention_seen, preserving the meetings translation policy intact.
      'ludy_crm_rep_style_profile.sql',
      // #9751 (Wake-driven Dy pre-meeting brief drafts): org_purge restates the full table list adding ludy_crm.pre_meeting_brief ahead of ludy_crm.deal, preserving the meetings translation policy intact.
      'ludy_crm_pre_meeting_brief_and_quiet_days.sql',
      // #2474 (Org Uy ad-draft preference memory): org_purge restates the full table list adding ludy_ads.ad_style_profile ahead of ludy_ads.ad_flag_setting, preserving the meetings translation policy intact.
      'ludy_ads_style_profile.sql',
      // #9795 (WhatsApp Business outbound templates): org_purge restates the full table list adding ludy_crm.party_whatsapp_consent, whatsapp_template_send, whatsapp_template, and whatsapp_template_config ahead of ludy_crm.booking, preserving the meetings translation policy intact.
      'ludy_crm_whatsapp_outbound_templates.sql',
      // #9861 (HR Stage 38A S38A-1): org_purge restates the full table list adding ludy_hr.shift_staffing_target and ludy_hr.work_location, preserving the meetings translation policy intact.
      'ludy_hr_stage38a_multibranch_shifts.sql',
      // #9888 (Wave 5B-1): org_purge restates the full table list with ludy_finance.balance_confirmation_request added before ludy_kernel.party.
      'ludy_finance_balance_confirmation_request.sql',
      // #9188 (CRM deal stage history): org_purge restates the full table list adding ludy_crm.deal_stage_history ahead of ludy_crm.deal, preserving the meetings translation policy intact.
      'ludy_crm_deal_stage_history.sql',
      // #9894 (BYO social listening & review monitoring): org_purge restates the full table list adding ludy_social.listening_item, listening_source_secret, and listening_source, preserving the meetings translation policy intact.
      'ludy_social_listening.sql',
      // #10102 (Wave 5C-B1): org_purge restates the full table list adding ludy_finance.expense_claim_line, ludy_finance.expense_claim, and ludy_finance.employee_advance before proposal & party, preserving the meetings translation policy intact.
      'ludy_finance_employee_advances_and_claims.sql',
      // #10092 (Projects Wave 31B Slice 1 SOP playbooks): org_purge restates the full table list adding ludy_projects.sop_playbook_run and ludy_projects.sop_playbook, preserving the meetings translation policy intact.
      'ludy_projects_sop_playbooks.sql',
      // #10100 (Wave 5C-A1 recurring sales invoices): org_purge restates the full table list adding ludy_finance.recurring_sales_invoice_run and recurring_sales_invoice ahead of einvoice_draft, preserving the meetings translation policy intact.
      'ludy_finance_recurring_sales_invoices.sql',
      // #10094 (HR Stage 38B S38B-1): org_purge restates the full table list adding ludy_hr.kiosk_offline_punch, employee_kiosk_pin, branch_qr_secret, and kiosk_device, preserving the meetings translation policy intact.
      'ludy_hr_stage38b_kiosk_rotating_qr.sql',
      // #10250 (Projects Wave 32B Slice 1): org_purge restates the full table list adding ludy_projects.portal_document_request and unioning its storage keys into v_project_attachment_keys, preserving the meetings translation policy intact.
      'ludy_projects_portal_document_requests.sql',
      // #10247 (eSign Wave 35B Slice 102): org_purge restates the full table list adding ludy_sign.messaging_delivery and ludy_sign.messaging_settings, preserving the meetings translation policy intact.
      'ludy_sign_messaging_zns_sms.sql',
      // #10368 (Unified org API keys and External Email API v1): org_purge restates the full table list adding ludy_email.api_send_idempotency, ludy_email.api_daily_usage, and ludy_kernel.api_key, preserving the meetings translation policy intact.
      'ludy_email_api_v1.sql',
      // #10359 (HR Stage 39A S39A-1): org_purge restates the full table list adding ludy_hr.payroll_branch_allocation and ludy_hr.attendance_bonus_policy, preserving the meetings translation policy intact.
      'ludy_hr_stage39a_attendance_pay_branch_cost.sql',
      // #10401 (Projects Wave 33B Slice 1): org_purge restates the full table list adding ludy_projects.project_change_order ahead of ludy_projects.portal_link, preserving the meetings translation policy intact.
      'ludy_projects_scope_change_orders.sql',
      // #10370 (External Email API v1.1 Slice 3 outbound webhooks): org_purge restates the full table list adding ludy_email.webhook_delivery and ludy_email.webhook_endpoint, preserving the meetings translation policy intact.
      'ludy_email_api_webhooks.sql',
      // #10619 (Wave 34D Slice 1 Notes multi-page Wiki share links & onboarding SOP packs): org_purge restates the full table list adding the five ludy_notes wiki/onboarding tables ahead of ludy_notes.note and ludy_notes.notebook, preserving the meetings translation policy intact.
      'ludy_notes_wiki_and_onboarding_packs.sql',
      // #10650 (HR Stage 39B S39B-1): org_purge restates the full table list adding ludy_hr.staff_expense_claim and ludy_hr.staff_expense_policy, preserving the meetings translation policy intact.
      'ludy_hr_stage39b_staff_expenses_petty_cash.sql',
      // #10803 (Projects Wave 35A Slice 1): org_purge restates the full table list adding ludy_projects.portal_csat_rating ahead of ludy_projects.portal_link, preserving the meetings translation policy intact.
      'ludy_projects_portal_cash_retainer_csat.sql',
      // #10855 (HR Stage 39C S39C-1): org_purge restates the full table list adding ludy_hr.commission_statement_line and ludy_hr.commission_plan, preserving the meetings translation policy intact.
      'ludy_hr_stage39c_sales_commission.sql',
      // #11031 (Projects Wave 36A Slice 1): org_purge restates the full table list adding ludy_projects.project_work_order_attachment, project_work_order_submission, and project_work_order ahead of ludy_projects.project and unioning attachment storage keys, preserving the meetings translation policy intact.
      'ludy_projects_subcontractor_work_orders.sql',
      // #11180 (Projects Wave 36B Slice 1): org_purge restates the full table list adding ludy_projects.portal_notification, portal_zns_consent, and portal_messaging_settings ahead of ludy_projects.portal_link, preserving the meetings translation policy intact.
      'ludy_projects_portal_notifications.sql',
      // #11285 (eSign Wave 37C Slice 105): org_purge restates the full table list adding ludy_sign.signer_page_view ahead of ludy_sign.signer, preserving the meetings translation policy intact.
      'ludy_sign_page_engagement.sql',
      // #11284 (eSign Wave 37A-2 Slice 103 Part 2): org_purge restates the full table list adding ludy_sign.template_catalog_source ahead of ludy_sign.template_direct_link, preserving the meetings translation policy intact.
      'ludy_sign_template_catalog_source.sql',
      // #11135 (HR Stage 39D S39D-1): org_purge restates the full table list adding ludy_hr.headcount_budget_line and ludy_hr.payroll_budget_plan ahead of ludy_hr.department and ludy_hr.work_location, preserving the meetings translation policy intact.
      'ludy_hr_stage39d_payroll_budget_planner.sql',
      // #11286 (eSign Wave 37D Slice 106): org_purge restates the full table list adding ludy_sign.org_seal_config next to ludy_sign.messaging_settings, preserving the meetings translation policy intact.
      'ludy_sign_org_seal_config.sql',
      // #11385 (Projects Wave 36C Slice 1): org_purge restates the full table list adding ludy_projects.project_cash_advance_settlement, project_cash_advance, project_material_return, and project_material_issue ahead of ludy_projects.project_expense and ludy_projects.project, preserving the meetings translation policy intact.
      'ludy_projects_cash_advance_materials.sql',
      // #11624 (HR Stage 40 S40-1): org_purge restates the full table list adding ludy_hr.global_deduction_rule ahead of ludy_hr.payroll_employee and ludy_kernel.legal_entity, preserving the meetings translation policy intact.
      'ludy_hr_stage40_global_mode_payroll.sql',
      // #11699 (Accounting Partner Connect Slice 1, ADR-0070): org_purge restates the full table list adding ludy_kernel.partner_grant next to ludy_kernel.agent_grant, preserving the meetings translation policy intact.
      'ludy_kernel_partner_connect.sql',
      // #11757 (Messenger Pillar 2): org_purge restates the full table list adding ludy_messenger.outgoing_webhook_delivery, outgoing_webhook, and incoming_webhook ahead of ludy_messenger.message, preserving the meetings translation policy intact.
      'ludy_messenger_apps_webhooks.sql',
      // #11758 (Pillar 3 External MCP Connectors): org_purge restates the full table list adding external_mcp_action_proposal, external_mcp_tool, external_mcp_server_secret, and external_mcp_server, preserving the meetings translation policy intact.
      'ludy_kernel_external_mcp_connectors.sql',
      // #11763 (Projects Wave 37A Slice 1): org_purge restates the full table list adding ludy_projects.project_budget_line after expenses/materials/work orders/cash advances and before change_order/milestone/project, preserving the meetings translation policy intact.
      'ludy_projects_budget_lines.sql',
      // #11829 (Projects Wave 37C Slice 1): org_purge restates the full table list adding ludy_projects.project_snag and ludy_projects.project_warranty ahead of work orders/portal_link/project and unioning snag photo storage keys, preserving the meetings translation policy intact.
      'ludy_projects_snags_warranty_retention.sql',
      // #11871 (eSign Wave 38B Slice 108): org_purge restates the full table list adding ludy_sign.envelope_change_request ahead of ludy_sign.signer and ludy_sign.envelope, preserving the meetings translation policy intact.
      'ludy_sign_envelope_change_request.sql',
      // #11938 (Wave C4 CRM-2 Multiple sales pipelines): org_purge restates the full table list adding ludy_crm.pipeline strictly after ludy_crm.pipeline_stage, preserving the meetings translation policy intact.
      'ludy_crm_multiple_pipelines.sql',
      // #11940 (Email Wave C5b): org_purge restates the full table list adding ludy_email.provider_event_pending, ludy_email.provider_account_secret, and ludy_email.provider_account ahead of ludy_email.sender_domain, preserving the meetings translation policy intact.
      'ludy_email_provider_account.sql',
      // #12078 (Projects Wave 38A Slice 1): org_purge restates the full table list adding ludy_projects.project_deliverable_proof_pin, project_deliverable_proof_revision, and project_deliverable_proof ahead of ludy_projects.project_task/project and unioning proof revision storage keys, preserving the meetings translation policy intact.
      'ludy_projects_deliverable_proofing.sql',
      // #12124 (Wave D4 Inbox smart routing): org_purge restates the full table list adding ludy_kernel.conversation_routing_cursor and ludy_kernel.conversation_routing_rule before channel_connection, preserving the meetings translation policy intact.
      'ludy_kernel_conversation_routing.sql',
      // #12196 (Phase A2): org_purge restates the full table list adding ludy_kernel.member_nav_prefs next to ludy_kernel.member_home_layout in v_kernel_first, preserving the meetings translation policy intact.
      'ludy_kernel_member_nav_prefs.sql',
      // #12122 (Wave D2 CRM custom fields): org_purge restates the full table list adding ludy_crm.custom_field_value and ludy_crm.custom_field_definition, preserving the meetings translation policy intact.
      'ludy_crm_custom_fields.sql',
      // #12123 (Wave D3 campaign landing pages): org_purge restates the full table list adding ludy_social.landing_page_submission ahead of ludy_social.landing_page, preserving the meetings translation policy intact.
      'ludy_social_landing_pages.sql',
      // #12328 (Projects Wave 39B Slice 1): org_purge restates the full table list adding ludy_projects.project_site_log_photo and project_site_log ahead of project_task/project and unioning site log photo storage keys, preserving the meetings translation policy intact.
      'ludy_projects_site_logs.sql',
      // #12304 (Wave E2 CRM recurring retainers): org_purge restates the full table list adding ludy_crm.retainer_cycle and ludy_crm.retainer ahead of ludy_crm.sales_order and ludy_crm.deal, preserving the meetings translation policy intact.
      'ludy_crm_recurring_retainers.sql',
      // #12306 (Wave E4 Inbox FAQ auto-replies): org_purge restates the full table list adding ludy_kernel.conversation_faq_hit and ludy_kernel.conversation_faq_suggestion ahead of conversation_message and ludy_kernel.conversation_faq_rule after conversation, preserving the meetings translation policy intact.
      'ludy_kernel_conversation_faq.sql',
      // #12303 (Wave E1 Sales Order VietQR & public payment/tracking link): org_purge restates the full table list adding ludy_crm.sales_order_link ahead of ludy_crm.sales_order, preserving the meetings translation policy intact.
      'ludy_crm_order_payment_link.sql',
      // #12307 (Wave E5 website live chat widget): org_purge restates the full table list adding ludy_kernel.web_chat_session and ludy_kernel.web_chat_widget in v_kernel_first, preserving the meetings translation policy intact.
      'ludy_kernel_web_chat_widget.sql',
      // #12415 (Projects Wave 40B Slice 1): org_purge restates the full table list adding ludy_projects.project_subcontract_cert and ludy_projects.project_subcontract ahead of project_site_log/project_expense/project_budget_line/project, preserving the meetings translation policy intact.
      'ludy_projects_subcontracts.sql',
      // #12390 (Wave F4 cross-channel attribution): org_purge restates the full table list adding ludy_crm.attribution_touch ahead of ludy_crm.deal, preserving the meetings translation policy intact.
      'ludy_crm_attribution.sql',
      // #12387 (Wave F1 promo and voucher codes): org_purge restates the full table list adding ludy_crm.promo_redemption ahead of ludy_crm.sales_order/quote and ludy_crm.promo_code after ludy_crm.quote, preserving the meetings translation policy intact.
      'ludy_crm_promo_codes.sql',
      // #12389 (Wave F3 Unified Customer Self-Service Hub): org_purge restates the full table list adding ludy_crm.customer_portal_link ahead of ludy_crm.sales_order_link, preserving the meetings translation policy intact.
      'ludy_crm_customer_portal.sql',
      // #12391 (Wave F5 customer loyalty tiers & repeat-buyer LTV): org_purge restates the full table list adding ludy_crm.party_loyalty and ludy_crm.loyalty_tier ahead of ludy_crm.party_profile, preserving the meetings translation policy intact.
      'ludy_crm_loyalty_tiers.sql',
      // #12483 (eSign Wave 43-CA Step 1): org_purge restates the full table list adding ludy_sign.member_ca_connection after ludy_sign.ca_signing_request, preserving the meetings translation policy intact.
      'ludy_sign_member_ca_connection.sql',
      // #12509 (Wave G5 customer-group & loyalty-tier price lists and combo bundles): org_purge restates the full table list adding ludy_crm.price_list_item, ludy_crm.price_list, ludy_crm.item_bundle_line, and ludy_crm.item_bundle, preserving the meetings translation policy intact.
      'ludy_crm_price_lists_bundles.sql',
      // #12504 (Wave G1 landing-page mini-catalog & direct checkout): org_purge restates the full table list adding ludy_social.landing_page_catalog_item ahead of ludy_social.landing_page, preserving the meetings translation policy intact.
      'ludy_social_landing_catalog_checkout.sql',
      // #12551 (Projects Wave 41B Slice 1): org_purge restates the full table list adding ludy_projects.project_material_receipt ahead of project_subcontract_cert/project_site_log/project_expense/project_budget_line/project, preserving the meetings translation policy intact.
      'ludy_projects_materials.sql',
      // #12518 (HR Stage 43 S43-1): org_purge restates the full table list deleting ludy_hr.employee_lifecycle_change and clearing payroll_employee.manager_employee_id ahead of payroll_employee, preserving the meetings translation policy intact.
      'ludy_hr_stage43_job_pay_changes.sql',
      // #12506 (Wave G2 prepaid service packages & session credit packs): org_purge restates the full table list adding ludy_crm.session_credit_ledger, ludy_crm.customer_service_pack, and ludy_crm.service_pack_template, preserving the meetings translation policy intact.
      'ludy_crm_service_packs.sql',
      // #12508 (Wave G4 CSAT collector & verified testimonials): org_purge restates the full table list adding ludy_crm.customer_feedback ahead of ludy_crm.booking, preserving the meetings translation policy intact.
      'ludy_crm_csat_testimonials.sql',
      // #12507 (Wave G3 customer referral codes & automated reward vouchers): org_purge restates the full table list adding ludy_crm.referral_conversion, ludy_crm.customer_referral_code, and ludy_crm.referral_program ahead of ludy_crm.promo_redemption, preserving the meetings translation policy intact.
      'ludy_crm_referral_rewards.sql',
      // #12631 (Wave H5 sales order returns, exchanges, and warranty claims): org_purge restates the full table list adding ludy_crm.order_return_claim ahead of ludy_crm.sales_order_delivery, preserving the meetings translation policy intact.
      'ludy_crm_order_returns_warranty.sql',
      // #12630 (Wave H4 Offline-to-Online Campaign QR Studio): org_purge restates the full table list adding ludy_social.campaign_qr_scan_daily and ludy_social.campaign_qr ahead of ludy_social.landing_page_submission, preserving the meetings translation policy intact.
      'ludy_social_campaign_qr_studio.sql',
      // #12627 (Wave H1 split-milestone & deposit VietQR payment schedules): org_purge restates the full table list adding ludy_crm.sales_order_payment_milestone and ludy_crm.quote_payment_milestone ahead of ludy_crm.sales_order and ludy_crm.quote, preserving the meetings translation policy intact.
      'ludy_crm_payment_milestones.sql',
      // #12670 (Projects Wave 42B Slice 1): org_purge restates the full table list adding ludy_projects.project_punch_item_photos, project_punch_items, and project_handovers ahead of project_subcontract/project_task/project, preserving the meetings translation policy intact.
      'ludy_projects_punch_handover.sql',
      // #7289 (multi-role coworker provisioning): org_purge restates the full table list to queue all 4 provisionable coworker roles (gm, finance, sales, marketing) into ludy_kernel.coworker_agent_end.
      'ludy_kernel_coworker_provision_roles.sql',
      // #12628 (Wave H2 group classes, workshops, and capacity-capped event registrations with waitlist): org_purge restates the full table list adding ludy_crm.group_session_registration and ludy_crm.group_session ahead of parents, preserving the meetings translation policy intact.
      'ludy_crm_group_sessions_waitlist.sql',
      // #12629 (Wave H3 digital gift cards & prepaid store credit wallets VND): org_purge restates the full table list adding ludy_crm.gift_card_ledger and ludy_crm.gift_card ahead of ludy_crm.sales_order/quote, preserving the meetings translation policy intact.
      'ludy_crm_gift_cards_store_credit.sql',
      // #12912 (Projects Wave 43B Slice 1): org_purge restates the full table list adding ludy_projects.project_equipment_photos, project_equipment_checkouts, and project_equipment_assets ahead of project_expense and project, preserving the meetings translation policy intact.
      'ludy_projects_equipment.sql',
      // #12904 (Wave 25-5 recurring customer invoices): org_purge restates the full table list adding ludy_finance.recurring_invoice_generation and ludy_finance.recurring_invoice_template ahead of ludy_finance.einvoice_draft, preserving the meetings translation policy intact.
      'ludy_finance_recurring_invoices.sql',
      // #12908 (Wave 25-1 Tingee live payment collection & VA worker wiring): org_purge restates the full table list adding ludy_finance.payment_collection_webhook_notice and ludy_finance.payment_collection_hook ahead of payment_collection_webhook_event, preserving the meetings translation policy intact.
      'ludy_finance_payment_collection_live.sql',
      // #12848 (Wave I4 Unified Multi-Channel Campaign Workspace): org_purge restates the full table list adding ludy_social.marketing_campaign_item and ludy_social.marketing_campaign ahead of ludy_social.campaign_qr_scan_daily, preserving the meetings translation policy intact.
      'ludy_social_marketing_campaigns.sql',
      // #12946 (Wave 26-1 Tingee supplier batch payout): org_purge restates the full table list adding the 6 ludy_finance.disbursement_* tables ahead of supplier_payment, preserving the meetings translation policy intact.
      'ludy_finance_supplier_disbursement.sql',
      // #12738 (Slice 1B open-core AiMeter commercial overage): org_purge restates the full table list adding ludy_kernel.ai_overage_event in v_kernel_first ahead of ludy_kernel.ai_step, preserving the meetings translation policy intact.
      'ludy_kernel_billing_ai_overage.sql',
      // #12847 (Wave I3 external CTV / KOC affiliate tracking links & monthly commission statements): org_purge restates the full table list adding ludy_crm.affiliate_commission_ledger and ludy_crm.affiliate_partner ahead of ludy_crm.sales_order/quote, preserving the meetings translation policy intact.
      'ludy_crm_affiliate_ctv_commissions.sql',
      // #12846 (Wave I2 customer birthday perks and product consumable reorder cadence): org_purge restates the full table list adding ludy_crm.lifecycle_reminder ahead of ludy_crm.party_profile, preserving the meetings translation policy intact.
      'ludy_crm_birthday_reorder_cadence.sql',
      // #12845 (Wave I1 comment anti-sniping auto-hide & keyword comment-to-DM funnel): org_purge restates the full table list adding ludy_kernel.conversation_comment_log, conversation_comment_suggestion, conversation_comment_opt_out, and conversation_comment_rule ahead of conversation_message/conversation_identity/conversation, preserving the meetings translation policy intact.
      'ludy_kernel_conversation_comment_automation.sql',
      // #13028 (Projects Wave 44B Slice 1): org_purge restates the full table list adding ludy_projects.project_drawing_revisions and project_drawings ahead of project and unioning revision storage keys into blob cleanup, preserving the meetings translation policy intact.
      'ludy_projects_drawing_revisions.sql',
      // #13039 (eSign Wave 54A Slice 189): org_purge restates the full table list adding ludy_sign.envelope_post_seal_state ahead of ludy_sign.envelope, preserving the meetings translation policy intact.
      'ludy_kernel_org_purge_post_seal_state.sql',
      // #12849 (Wave I5 flash sales & restock waitlist): org_purge restates the full table list adding ludy_crm.restock_waitlist ahead of landing_page_catalog_item and party, preserving the meetings translation policy intact.
      'ludy_social_flash_sales_restock_waitlist.sql',
      // #13109 (Wave J2 deterministic + AI lead scoring rules and hot-lead priority queue): org_purge restates the full table list adding ludy_crm.lead_score_snapshot and ludy_crm.lead_score_rule ahead of ludy_kernel.party, preserving the meetings translation policy intact.
      'ludy_crm_lead_scoring.sql',
      // #13114 (Vy chat attachments Slice 1b): org_purge restates the full table list adding ludy_kernel.member_coworker_attachment ahead of member_coworker_thread and collecting coworker/<org_id>/<sha256> blob keys, preserving the meetings translation policy intact.
      'ludy_kernel_member_coworker_attachment.sql',
      // #13110 (Wave J3 customer journey builder): org_purge restates the full table list adding ludy_email.journey_step_log, ludy_email.journey_enrollment, and ludy_email.journey, preserving the meetings translation policy intact.
      'ludy_email_customer_journeys.sql',
      // #13145 (Projects Wave 45B Slice 1): org_purge restates the full table list adding ludy_projects.project_rfi_submittal_entry and project_rfi_submittal ahead of project_drawing_revisions and project, preserving the meetings translation policy intact.
      'ludy_projects_rfi_submittals.sql',
      // #13108 (Wave J1 outbound Ad Conversions API): org_purge restates the full table list adding ludy_ads.conversion_destination_secret, conversion_event_log, conversion_destination, and party_conversion_consent, preserving the meetings translation policy intact.
      'ludy_ads_conversions_api.sql',
      // #13111 (Wave J4 2-way sales rep mailbox sync): org_purge restates the full table list adding ludy_crm.rep_mailbox_proposal, rep_mailbox_message, rep_mailbox_credential, and rep_mailbox_connection ahead of rep_style_profile, preserving the meetings translation policy intact.
      'ludy_crm_rep_mailbox_sync.sql',
      // #13207 (Wave K2 AI Creative Asset Studio): org_purge restates the full table list adding ludy_ads.ad_creative_request and ludy_ads.ad_creative_asset ahead of ad_style_profile, preserving the meetings translation policy intact.
      'ludy_ads_creative_assets.sql',
      // #13211 (Stage 47 S47-2 performance-linked compensation): org_purge restates the full table list moving ludy_hr.review_participant and review_cycle after employee_lifecycle_change and kpi_commission_entry, preserving the meetings translation policy intact.
      'ludy_hr_stage47_performance_comp.sql',
      // #13209 (Wave K4 Uy Autopilot): org_purge restates the full table list adding ludy_ads.ad_autopilot_action and ad_autopilot_policy ahead of ad_manage_change/ad_account, preserving the meetings translation policy intact.
      'ludy_ads_autopilot.sql',
      // #13278 (Vy Workspace v2 Slice 2): org_purge restates the full table list adding ludy_kernel.vy_activity_step ahead of external_mcp_action_proposal, task, and proposal, preserving the meetings translation policy intact.
      'ludy_kernel_vy_activity_step.sql',
      // #13257 (Unified Calendar Slice 2): org_purge restates the full table list adding ludy_kernel.calendar_event_attendee ahead of ludy_kernel.calendar_event, preserving the meetings translation policy intact.
      'ludy_kernel_calendar_event_attendees.sql',
      // #13306 (Customer Support Help Center Slice 1): org_purge restates the full table list adding ludy_crm.help_article, help_collection, and help_center_settings ahead of ludy_crm.event_type, preserving the meetings translation policy intact.
      'ludy_crm_help_center.sql',
      // #13308 (Customer Support Help Center Slice 3): org_purge restates the full table list adding ludy_crm.help_center_inquiry ahead of ludy_crm.help_center_settings, preserving the meetings translation policy intact.
      'ludy_crm_help_center_web_inquiry.sql',
      // #13357 (Wave 30-2 costing targets): org_purge restates the full table list adding ludy_finance.cost_object_target beside ludy_finance.expense_budget, preserving the meetings translation policy intact.
      'ludy_finance_cost_object_targets.sql',
      // #13375 (Wave 31-2 Ly self-learning expense categorization & costObject rules): org_purge restates the full table list adding ludy_finance.expense_categorization_rule ahead of ludy_finance.categorization_rule, preserving the meetings translation policy intact.
      'ludy_finance_expense_categorization_rules.sql',
      // #13414 (Ludy Mail Slice 1, Refs #13355): org_purge restates the full table list adding all 9 ludy_mail.* tables plus mail/<org_id>/ blob key cleanup, preserving the meetings translation policy intact.
      'ludy_mail_core.sql',
      // #13453 (Social scoped API keys /api/v1/social/*): org_purge restates the full table list adding ludy_social.api_key in v_social, preserving the meetings translation policy intact.
      'ludy_social_api_keys.sql',
      // #13401 (Wave 32-3 MISA 5-catalog master store): org_purge restates the full table list verbatim from 20270612040000_ludy_social_api_keys.sql adding ludy_finance.misa_master_catalog after ludy_finance.misa_amis_connection (keeping ludy_social.api_key, all 9 ludy_mail.* tables, mail/<org_id>/ blob cleanup, cost_object_target, and expense_categorization_rule), preserving the meetings translation policy intact.
      'ludy_finance_misa_master_catalog.sql',
      // #13441 (AI Coworker Employee Profile Slice 1b): org_purge restates the full table list adding ludy_kernel.agent_playbook ahead of ludy_kernel.org_coworker_entitlement, preserving the meetings translation policy intact.
      'ludy_kernel_agent_playbook.sql',
      // #13418 (Vy Routines Slice 1 Step 1): org_purge restates the full table list adding ludy_kernel.vy_routine_run_proposal, vy_routine_run, and vy_routine in child-to-parent order, preserving the meetings translation policy intact.
      'ludy_kernel_vy_routines.sql',
      // #13408 (Ludy Flows Slice 1b, Refs #13365): org_purge restates the full table list adding ludy_kernel.automation_flow_emitted_event, automation_flow_step_run, automation_flow_run, and automation_flow ahead of proposal, preserving the meetings translation policy intact.
      'ludy_kernel_automation_flows.sql',
      // #13551 (Ludy Mail Phase 2 Slice 5b, Refs #13355): org_purge restates the full table list adding ludy_mail.hosted_dkim_key and ludy_mail.hosted_domain after ludy_mail.mailbox_account, preserving the meetings translation policy intact.
      'ludy_mail_hosted_domains.sql',
      // #13588 (Vy Workspace v2 Slice 4 Step 1, Refs #13271): org_purge restates the full table list adding ludy_kernel.member_vy_channel immediately after ludy_kernel.member_coworker_thread, preserving the meetings translation policy intact.
      'ludy_kernel_member_vy_channel.sql',
      // #13619 (Rich post-meeting summary email Slice 3, Refs #13392): org_purge restates the full table list adding ludy_meetings.summary_mail_preview and ludy_meetings.summary_mail_setting after ludy_meetings.morning_notice, preserving the meetings translation policy intact.
      'ludy_kernel_summary_mail_briefing_context.sql',
      // #13812 (Outbound Inbox reply media attachments): org_purge restates the full table list adding ludy_kernel.conversation_outbound_staging and unioning unclaimed staging storage keys, preserving the meetings translation policy intact.
      'ludy_kernel_conversation_outbound_attachment.sql',
      // #13802 (Messenger Slice 2 isolated attachments): org_purge restates the full table list adding ludy_messenger.message_attachment ahead of ludy_messenger.message and collecting messenger/<org_id>/% storage keys, preserving the meetings translation policy intact.
      'ludy_messenger_attachments.sql',
    ]);
  });
});
