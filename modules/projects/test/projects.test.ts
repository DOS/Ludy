// SPDX-License-Identifier: AGPL-3.0-only
// Manifest, column classification and command/query contract checks for @ludy/mod-projects (#2591).
import { MODULE_SCREENS, buildProjectGitBranchName } from '@ludy/kernel-contract';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import { describe, expect, it } from 'vitest';
import {
  classifyEmailSequenceEligibility,
  computePartyProjectProgressPct,
  hasDependencyPath,
  pickEarliestIsoDate,
  projectsCommands,
  projectsManifest,
  projectsQueries,
  renderPortalOtpMail,
} from '../src/index.ts';
import { assertCanSetPrivateVisibility, canManageProject, resolveCreateMemberIds } from '../src/shared.ts';

describe('@ludy/mod-projects (#2591)', () => {
  it('registers manifest tables, column classes, entity metadata and screen definitions', () => {
    expect(projectsManifest.id).toBe('projects');
    expect(projectsManifest.dependsOn).toEqual(['kernel']);
    expect(Object.keys(projectsManifest.tables.ludy_projects).sort()).toEqual([
      'github_project_binding',
      'github_project_repo',
      'github_sync_delivery',
      'github_task_link',
      'github_webhook_hook',
      'github_webhook_notice',
      'github_webhook_pending',
      'member_capacity',
      'portal_csat_rating',
      'portal_document_request',
      'portal_feedback',
      'portal_link',
      'portal_messaging_settings',
      'portal_notification',
      'portal_otp',
      'portal_task',
      'portal_update',
      'portal_zns_consent',
      'project',
      'project_automation_proposal',
      'project_automation_rule',
      'project_automation_run',
      'project_budget_line',
      'project_calendar_feed',
      'project_cash_advance',
      'project_cash_advance_settlement',
      'project_change_order',
      'project_column',
      'project_comms_attachment',
      'project_comms_bookmark',
      'project_comms_channel',
      'project_comms_message',
      'project_comms_read',
      'project_comms_thread',
      'project_custom_field',
      'project_cycle',
      'project_cycle_snapshot',
      'project_cycle_task_history',
      'project_deliverable_proof',
      'project_deliverable_proof_pin',
      'project_deliverable_proof_revision',
      'project_drawing_revisions',
      'project_drawings',
      'project_equipment_assets',
      'project_equipment_checkouts',
      'project_equipment_photos',
      'project_expense',
      'project_goal',
      'project_goal_link',
      'project_handover_pack',
      'project_handovers',
      'project_intake_form',
      'project_issue_template',
      'project_label',
      'project_material_issue',
      'project_material_receipt',
      'project_material_return',
      'project_member',
      'project_meta_field',
      'project_meta_field_value',
      'project_milestone',
      'project_punch_item_photos',
      'project_punch_items',
      'project_rfi_submittal',
      'project_rfi_submittal_entry',
      'project_saved_view',
      'project_site_log',
      'project_site_log_photo',
      'project_snag',
      'project_subcontract',
      'project_subcontract_cert',
      'project_task',
      'project_task_field_value',
      'project_task_label',
      'project_triage_item',
      'project_warranty',
      'project_work_order',
      'project_work_order_attachment',
      'project_work_order_submission',
      'roadmap_announcement',
      'roadmap_board',
      'roadmap_item',
      'roadmap_otp',
      'roadmap_signal',
      'roadmap_subscriber',
      'roadmap_vote',
      'sop_playbook',
      'sop_playbook_run',
      'task_attachment',
      'task_attachment_blob_cleanup',
      'task_dependency',
      'time_entry',
    ]);
    expect(projectsManifest.tables.ludy_projects.project_column.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_column.task_status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.column_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.roadmap_board.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_board.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_item.public_title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_item.public_summary).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_item.submitter_display_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_otp.email).toBe('contact');
    expect(projectsManifest.tables.ludy_projects.roadmap_otp.otp_sha256).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.roadmap_otp.claim_sha256).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.roadmap_subscriber.email_sealed).toBe('contact');
    expect(projectsManifest.tables.ludy_projects.roadmap_subscriber.unsubscribe_token_sha256).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.roadmap_subscriber.unsub_token_sealed).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.roadmap_subscriber.mail_hash).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.roadmap_announcement.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_announcement.body_md).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.roadmap_announcement.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project.template_tasks).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project.is_template).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project.visibility).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project.cycles_enabled).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project.cycle_duration_weeks).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project.points_enabled).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project.owner_user_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_cycle.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_cycle.goal).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_cycle.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_cycle_snapshot.task_status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_cycle_snapshot.story_points).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_cycle_task_history.left_reason).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_cycle_task_history.story_points).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_member.user_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.task_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.start_on).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.cycle_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.story_points).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.recurrence).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.priority).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.issue_type).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task.milestone_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_label.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_label.color_token).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_label.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_milestone.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_milestone.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_milestone.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_custom_field.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_custom_field.options).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_custom_field.field_type).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task_field_value.text_value).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_task_field_value.numeric_value).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_meta_field.label).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_meta_field.options_json).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_meta_field.field_type).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_meta_field.currency_code).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_meta_field_value.value_text).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_meta_field_value.value_money).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_task_label.label_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.task_dependency.blocker_task_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.task_dependency.blocked_task_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.time_entry.rejection_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.time_entry.approval_status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.finance_draft_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.hr_contractor_payout_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.hourly_rate).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.cost_rate).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.billable).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.billed_at).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.time_entry.invoice_ref).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_expense.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_expense.vendor_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_expense.note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_expense.invoice_ref).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_expense.amount).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_handover_pack.snapshot_json).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handover_pack.client_summary_md).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handover_pack.retro_what_went_well).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handover_pack.retro_what_to_improve).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handover_pack.retro_action_items).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handover_pack.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_change_order.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_change_order.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_change_order.decision_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_change_order.decided_by_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_change_order.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_change_order.tainted).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.decline_reason).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.priority).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.tainted).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.source_channel).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.source_message_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.sla_due_at).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.client_notified_at).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_triage_item.client_notified_by).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_automation_rule.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_automation_rule.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_automation_rule.conditions).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_automation_proposal.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_automation_proposal.reason).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_automation_proposal.payload).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_automation_proposal.decision_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_comms_message.search).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_comms_message.poll).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_comms_message.checkin).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_comms_message.scheduled_for).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_comms_message.published_at).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_comms_attachment.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_comms_attachment.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_comms_bookmark.user_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_comms_bookmark.message_id).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.sop_playbook.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.sop_playbook.steps).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.sop_playbook.schedule_config).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.sop_playbook.cadence).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.sop_playbook_run.run_key).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.sop_playbook_run.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.portal_csat_rating.author_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.portal_csat_rating.note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.portal_csat_rating.recovery_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.portal_csat_rating.recovery_status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.portal_csat_rating.tainted).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_work_order.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order.scope_md).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order.vendor_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order.vendor_contact).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order.vendor_tax_code).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order.token_hash).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.project_work_order.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_work_order_submission.delivery_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order_submission.deliverable_links).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order_submission.bank_info).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order_submission.ip_hash).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.project_work_order_submission.tainted).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_work_order_attachment.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_work_order_attachment.uploader_ip_hash).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.project_work_order_attachment.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof.decision_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof.decided_by_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof_revision.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof_revision.notes).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof_revision.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof_pin.body).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof_pin.author_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_deliverable_proof_pin.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_site_log.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log.summary).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log.work_completed).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log.blockers).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log.safety_notes).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_site_log_photo.caption).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log_photo.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_site_log_photo.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_subcontract.vendor_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_subcontract.vendor_contact).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_subcontract.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_subcontract.scope_summary).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_subcontract.contract_amount).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_subcontract.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_subcontract_cert.work_summary).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_subcontract_cert.inspection_notes).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_subcontract_cert.net_payable).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_subcontract_cert.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_material_receipt.material_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_material_receipt.supplier_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_material_receipt.supplier_contact).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_material_receipt.notes).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_material_receipt.total_amount).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_material_receipt.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_punch_items.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_punch_items.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_punch_items.location).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_punch_items.resolution_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_punch_items.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_punch_item_photos.caption).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_punch_item_photos.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_punch_item_photos.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_handovers.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handovers.scope_summary).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handovers.client_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handovers.client_contact).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handovers.signed_by_client_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_handovers.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_equipment_assets.name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_assets.serial_number).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_assets.vendor_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_assets.notes).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_assets.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_equipment_checkouts.custodian_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_checkouts.checkout_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_checkouts.return_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_checkouts.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_equipment_photos.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_photos.caption).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_equipment_photos.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_drawings.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_drawings.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_drawings.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_drawing_revisions.filename).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_drawing_revisions.change_summary).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_drawing_revisions.review_note).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_drawing_revisions.storage_key).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal.title).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal.description).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal.spec_section).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal.location).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal.decided_by_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal.status).toBe('internal');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal_entry.body).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal_entry.external_actor_name).toBe('pii');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal_entry.external_actor_email_hash).toBe('sensitive');
    expect(projectsManifest.tables.ludy_projects.project_rfi_submittal_entry.tainted).toBe('internal');
    expect(projectsManifest.entities).toEqual([
      { type: 'projects.github_task_link', table: 'github_task_link', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_csat_rating', table: 'portal_csat_rating', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_document_request', table: 'portal_document_request', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_feedback', table: 'portal_feedback', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_link', table: 'portal_link', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_messaging_settings', table: 'portal_messaging_settings', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_notification', table: 'portal_notification', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_task', table: 'portal_task', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_update', table: 'portal_update', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.portal_zns_consent', table: 'portal_zns_consent', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project', table: 'project', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_automation_proposal', table: 'project_automation_proposal', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_automation_rule', table: 'project_automation_rule', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_automation_run', table: 'project_automation_run', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_calendar_feed', table: 'project_calendar_feed', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_change_order', table: 'project_change_order', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_comms_attachment', table: 'project_comms_attachment', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_comms_bookmark', table: 'project_comms_bookmark', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_comms_channel', table: 'project_comms_channel', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_comms_message', table: 'project_comms_message', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_comms_read', table: 'project_comms_read', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_comms_thread', table: 'project_comms_thread', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_custom_field', table: 'project_custom_field', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_deliverable_proof', table: 'project_deliverable_proof', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_deliverable_proof_pin', table: 'project_deliverable_proof_pin', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_deliverable_proof_revision', table: 'project_deliverable_proof_revision', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_drawing_revisions', table: 'project_drawing_revisions', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_drawings', table: 'project_drawings', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_equipment_assets', table: 'project_equipment_assets', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_equipment_checkouts', table: 'project_equipment_checkouts', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_equipment_photos', table: 'project_equipment_photos', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_expense', table: 'project_expense', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_goal', table: 'project_goal', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_goal_link', table: 'project_goal_link', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_handover_pack', table: 'project_handover_pack', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_handovers', table: 'project_handovers', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_intake_form', table: 'project_intake_form', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_material_receipt', table: 'project_material_receipt', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_meta_field', table: 'project_meta_field', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_meta_field_value', table: 'project_meta_field_value', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_punch_item_photos', table: 'project_punch_item_photos', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_punch_items', table: 'project_punch_items', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_rfi_submittal', table: 'project_rfi_submittal', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_rfi_submittal_entry', table: 'project_rfi_submittal_entry', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_saved_view', table: 'project_saved_view', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_site_log', table: 'project_site_log', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_site_log_photo', table: 'project_site_log_photo', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_snag', table: 'project_snag', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_subcontract', table: 'project_subcontract', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_subcontract_cert', table: 'project_subcontract_cert', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_triage_item', table: 'project_triage_item', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_warranty', table: 'project_warranty', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_work_order', table: 'project_work_order', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_work_order_attachment', table: 'project_work_order_attachment', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.project_work_order_submission', table: 'project_work_order_submission', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.roadmap_announcement', table: 'roadmap_announcement', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.roadmap_board', table: 'roadmap_board', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.roadmap_item', table: 'roadmap_item', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.roadmap_signal', table: 'roadmap_signal', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.sop_playbook', table: 'sop_playbook', legalEntityScoped: false, audit: 'command' },
      { type: 'projects.sop_playbook_run', table: 'sop_playbook_run', legalEntityScoped: false, audit: 'command' },
    ]);
    expect(projectsManifest.routes).toEqual(MODULE_SCREENS.projects.routes);
    expect(projectsManifest.nav).toEqual(MODULE_SCREENS.projects.nav);
  });

  it('exports all 272 commands and 172 queries with consistent module prefix', () => {
    expect(projectsCommands.map((c) => c.name).sort()).toEqual([
      'projects.attachment.set_portal_curated',
      'projects.automation.dispatch',
      'projects.automation.proposal.approve',
      'projects.automation.proposal.create',
      'projects.automation.proposal.reject',
      'projects.automation.proposal.update_draft',
      'projects.automation.queue_wake',
      'projects.automation.queue_webhook',
      'projects.automation.record_esign_completed',
      'projects.automation.rule.create',
      'projects.automation.rule.delete',
      'projects.automation.rule.update',
      'projects.automation.run.retry',
      'projects.budget_line.batch_assign',
      'projects.budget_line.bulk_upsert',
      'projects.budget_line.create',
      'projects.budget_line.delete',
      'projects.budget_line.reorder',
      'projects.budget_line.update',
      'projects.calendar_feed.revoke',
      'projects.calendar_feed.rotate',
      'projects.calendar_feed.upsert',
      'projects.capacity.upsert',
      'projects.cash_advance.cancel',
      'projects.cash_advance.create',
      'projects.cash_advance.link_finance_advance',
      'projects.cash_advance.propose_finance_advance',
      'projects.cash_advance.propose_finance_settlement',
      'projects.cash_advance.record_cash_return',
      'projects.cash_advance.reset_finance_link',
      'projects.cash_advance.settle_expense',
      'projects.cash_advance.update',
      'projects.change_order.apply',
      'projects.change_order.cancel',
      'projects.change_order.create',
      'projects.change_order.link_esign',
      'projects.change_order.record_internal_decision',
      'projects.change_order.send_to_portal',
      'projects.change_order.sync_esign',
      'projects.change_order.update',
      'projects.column.create',
      'projects.column.delete',
      'projects.column.init_defaults',
      'projects.column.reorder',
      'projects.column.update',
      'projects.comms.attachment.create',
      'projects.comms.attachment.delete',
      'projects.comms.bookmark_add',
      'projects.comms.bookmark_remove',
      'projects.comms.channel.create',
      'projects.comms.channel.update',
      'projects.comms.checkin.create',
      'projects.comms.message.convert_to_task',
      'projects.comms.message.create',
      'projects.comms.message.react',
      'projects.comms.message.update',
      'projects.comms.poll.close',
      'projects.comms.poll.create',
      'projects.comms.poll.vote',
      'projects.comms.scheduled.cancel',
      'projects.comms.scheduled.publish_due',
      'projects.comms.scheduled.update',
      'projects.comms.thread.create',
      'projects.comms.thread.mark_read',
      'projects.comms.thread.update',
      'projects.custom_field.archive',
      'projects.custom_field.create',
      'projects.custom_field.reorder',
      'projects.custom_field.update',
      'projects.cycle.complete',
      'projects.cycle.create',
      'projects.cycle.delete',
      'projects.cycle.start',
      'projects.cycle.update',
      'projects.dependency.add',
      'projects.dependency.remove',
      'projects.drawing.archive',
      'projects.drawing.create',
      'projects.drawing.delete',
      'projects.drawing.update',
      'projects.drawing_revision.approve_ifc',
      'projects.drawing_revision.create',
      'projects.drawing_revision.delete',
      'projects.drawing_revision.supersede',
      'projects.equipment_advisor.apply_proposal',
      'projects.equipment_asset.create',
      'projects.equipment_asset.delete',
      'projects.equipment_asset.update',
      'projects.equipment_checkout.cancel',
      'projects.equipment_checkout.create',
      'projects.equipment_checkout.return',
      'projects.equipment_checkout.update',
      'projects.equipment_photo.attach',
      'projects.equipment_photo.delete',
      'projects.expense.create',
      'projects.expense.create_passthrough_invoice_draft',
      'projects.expense.delete',
      'projects.expense.propose_finance_voucher',
      'projects.expense.reset_rejected_proposal',
      'projects.expense.unmark_billed',
      'projects.expense.update',
      'projects.flow.create_project_from_template',
      'projects.flow.create_task',
      'projects.github.apply_inbound_event',
      'projects.github.binding.save',
      'projects.github.create_issue',
      'projects.github.hook_set',
      'projects.github.installation_sync',
      'projects.github.link.add',
      'projects.github.link.remove',
      'projects.github.outbound_enqueue',
      'projects.github.outbound_enqueue_system',
      'projects.github.record_created_issue',
      'projects.github.record_outbound',
      'projects.github.repo.bind',
      'projects.github.repo.unbind',
      'projects.goal.checkin',
      'projects.goal.create',
      'projects.goal.delete',
      'projects.goal.link',
      'projects.goal.unlink',
      'projects.goal.update',
      'projects.handover.create',
      'projects.handover.delete',
      'projects.handover.mark_ready',
      'projects.handover.sign',
      'projects.handover.update',
      'projects.handover.void',
      'projects.handover_pack.approve',
      'projects.handover_pack.generate_draft',
      'projects.handover_pack.link_esign',
      'projects.handover_pack.publish_to_portal',
      'projects.handover_pack.save_retro_to_wiki',
      'projects.handover_pack.sync_esign',
      'projects.handover_pack.update',
      'projects.intake_form.create',
      'projects.intake_form.revoke',
      'projects.intake_form.update',
      'projects.issue_template.create',
      'projects.issue_template.delete',
      'projects.issue_template.update',
      'projects.kickoff_from_note.confirm',
      'projects.label.create',
      'projects.label.delete',
      'projects.label.update',
      'projects.material.issue',
      'projects.material.link_finance_move',
      'projects.material.return',
      'projects.material.sync_finance_costs',
      'projects.material.update_manual',
      'projects.material_receipt.apply_proposal',
      'projects.material_receipt.create',
      'projects.material_receipt.decide',
      'projects.material_receipt.delete',
      'projects.material_receipt.update',
      'projects.member.add',
      'projects.member.remove',
      'projects.meta_field.archive',
      'projects.meta_field.create',
      'projects.meta_field.reorder',
      'projects.meta_field.set_value',
      'projects.meta_field.update',
      'projects.milestone.create',
      'projects.milestone.delete',
      'projects.milestone.link_acceptance_envelope',
      'projects.milestone.request_billing_proposal',
      'projects.milestone.sync_collection_from_event',
      'projects.milestone.update',
      'projects.milestone.update_billing',
      'projects.portal.csat.resolve',
      'projects.portal.doc_request.create',
      'projects.portal.doc_request.delete',
      'projects.portal.doc_request.review',
      'projects.portal.feedback.convert_to_task',
      'projects.portal.feedback.reopen',
      'projects.portal.feedback.reply',
      'projects.portal.feedback.resolve',
      'projects.portal.feedback.share_to_comms',
      'projects.portal.link.create',
      'projects.portal.link.revoke',
      'projects.portal.link.rotate',
      'projects.portal.link.update',
      'projects.portal.messaging_settings.set',
      'projects.portal.notification.approve_send',
      'projects.portal.notification.create_and_send',
      'projects.portal.notification.dismiss',
      'projects.portal.notification.scan_due',
      'projects.portal.notification.zns_claim',
      'projects.portal.notification.zns_settle',
      'projects.portal.notification.zns_stale_settle',
      'projects.portal.otp_mail_data',
      'projects.portal.task.add',
      'projects.portal.task.remove',
      'projects.portal.task.reorder',
      'projects.portal.task.update',
      'projects.portal.update.delete',
      'projects.portal.update.publish',
      'projects.portal.update.save_draft',
      'projects.portal.zns_consent.confirm',
      'projects.portal.zns_consent.revoke',
      'projects.project.archive',
      'projects.project.create',
      'projects.project.create_from_crm_quote',
      'projects.project.create_from_template',
      'projects.project.import',
      'projects.project.set_owner',
      'projects.project.set_status',
      'projects.project.update',
      'projects.proof.apply_proposal',
      'projects.proof.archive',
      'projects.proof.create',
      'projects.proof.decide',
      'projects.proof.pin_create',
      'projects.proof.pin_link_task',
      'projects.proof.pin_resolve',
      'projects.proof.revision_add',
      'projects.proof.update',
      'projects.punch_handover.apply_proposal',
      'projects.punch_item.create',
      'projects.punch_item.delete',
      'projects.punch_item.photo_attach',
      'projects.punch_item.photo_delete',
      'projects.punch_item.transition',
      'projects.punch_item.update',
      'projects.recurring.advance',
      'projects.retainer.batch_month_end_rollover',
      'projects.retainer.batch_request_billing_proposals',
      'projects.retainer.batch_spawn_next_month_tasks',
      'projects.retainer.rollover_cycle',
      'projects.retainer.update_config',
      'projects.rfi_submittal.close',
      'projects.rfi_submittal.create',
      'projects.rfi_submittal.entry_add',
      'projects.rfi_submittal.handoff',
      'projects.rfi_submittal.update',
      'projects.rfi_submittal.void',
      'projects.roadmap.announcement.create',
      'projects.roadmap.announcement.delete',
      'projects.roadmap.announcement.publish',
      'projects.roadmap.announcement.send_notifications',
      'projects.roadmap.announcement.update',
      'projects.roadmap.board.create',
      'projects.roadmap.board.update',
      'projects.roadmap.item.convert_to_task',
      'projects.roadmap.item.create',
      'projects.roadmap.item.merge',
      'projects.roadmap.item.moderate',
      'projects.roadmap.item.sync_stage',
      'projects.roadmap.otp_mail_data',
      'projects.roadmap.signal.create',
      'projects.roadmap.signal.delete',
      'projects.saved_view.delete',
      'projects.saved_view.rename',
      'projects.saved_view.save',
      'projects.saved_view.set_shared',
      'projects.settings.goals_toggle',
      'projects.site_log.apply_proposal',
      'projects.site_log.create',
      'projects.site_log.delete',
      'projects.site_log.photo_attach',
      'projects.site_log.photo_delete',
      'projects.site_log.photo_update',
      'projects.site_log.publish',
      'projects.site_log.update',
      'projects.snag.create',
      'projects.snag.delete',
      'projects.snag.dispatch_work_order',
      'projects.snag.link_task',
      'projects.snag.transition',
      'projects.snag.update',
      'projects.sop_playbook.archive',
      'projects.sop_playbook.create',
      'projects.sop_playbook.run_now',
      'projects.sop_playbook.update',
      'projects.subcontract.apply_proposal',
      'projects.subcontract.create',
      'projects.subcontract.create_cert',
      'projects.subcontract.decide_cert',
      'projects.subcontract.delete',
      'projects.subcontract.delete_cert',
      'projects.subcontract.update',
      'projects.subcontract.update_cert',
      'projects.task.add',
      'projects.task.attachment.create',
      'projects.task.attachment.delete',
      'projects.task.bulk_update',
      'projects.task.create',
      'projects.task.create_sub_issue',
      'projects.task.from_messenger_message',
      'projects.task.move_column',
      'projects.task.recurrence.clear',
      'projects.task.recurrence.set',
      'projects.task.remove',
      'projects.task.reorder',
      'projects.task.set_custom_field',
      'projects.task.set_cycle',
      'projects.task.set_dates',
      'projects.task.set_estimate',
      'projects.task.set_metadata',
      'projects.task.set_parent',
      'projects.task.set_points',
      'projects.tasks_from_note.confirm',
      'projects.tasks_from_note.start',
      'projects.tasks_from_source.confirm',
      'projects.tasks_from_source.start',
      'projects.template.archive',
      'projects.template.create',
      'projects.time.batch_approve',
      'projects.time.batch_submit',
      'projects.time.create_finance_invoice_draft',
      'projects.time.delete',
      'projects.time.handoff_hr_contractor_payout',
      'projects.time.log',
      'projects.time.mark_billed',
      'projects.time.start',
      'projects.time.stop',
      'projects.time.unmark_billed',
      'projects.time.unmark_finance_draft',
      'projects.time.unmark_hr_payout',
      'projects.time.update',
      'projects.triage.accept',
      'projects.triage.create',
      'projects.triage.decline',
      'projects.triage.mark_client_notified',
      'projects.triage.merge',
      'projects.triage.reopen',
      'projects.triage.snooze',
      'projects.warranty.create',
      'projects.warranty.delete',
      'projects.warranty.mark_retention_status',
      'projects.warranty.request_retention_release',
      'projects.warranty.spawn_maintenance_task',
      'projects.warranty.update',
      'projects.weekly_status.send_mail',
      'projects.weekly_status.share_note',
      'projects.work_order.accept',
      'projects.work_order.cancel',
      'projects.work_order.create',
      'projects.work_order.request_revision',
      'projects.work_order.revoke_link',
      'projects.work_order.rotate_link',
      'projects.work_order.update',
      'projects.workload.rebalance',
      'projects.workload.rebalance_batch',
    ]);
    expect(projectsQueries.map((q) => q.name).sort()).toEqual([
      'projects.ai_meta',
      'projects.automation.draft_source',
      'projects.automation.proposal.list',
      'projects.automation.recommendations',
      'projects.automation.rule.list',
      'projects.automation.runs.list',
      'projects.automation.simulate',
      'projects.automation.sla_summary',
      'projects.automation.vy_suggest_source',
      'projects.board',
      'projects.board_snapshots',
      'projects.budget.health_inputs',
      'projects.budget.retainer_rollover',
      'projects.budget_line.advisor_inputs',
      'projects.budget_line.list',
      'projects.budget_line.variance_summary',
      'projects.calendar_feed.get',
      'projects.cash_advance.get',
      'projects.cash_advance.list',
      'projects.cash_advance.live_finance_status',
      'projects.cash_forecast.upcoming_inflows',
      'projects.cash_gap.brief_inputs',
      'projects.change_order.draft_source',
      'projects.change_order.esign_status',
      'projects.change_order.get',
      'projects.change_order.list',
      'projects.comms.ai_digest_source',
      'projects.comms.attachment.download_meta',
      'projects.comms.attachment.list',
      'projects.comms.bookmarks_list',
      'projects.comms.channel.list',
      'projects.comms.checkin.blocker_summary_source',
      'projects.comms.checkin.list',
      'projects.comms.inbox.list',
      'projects.comms.message.origin_for_task',
      'projects.comms.scheduled.list',
      'projects.comms.search',
      'projects.comms.thread.get',
      'projects.comms.thread.list',
      'projects.cost_control.audit_source',
      'projects.custom_field.ai_fill_source',
      'projects.custom_field.ai_schema_source',
      'projects.custom_field.list',
      'projects.cycle.list',
      'projects.cycle.metrics',
      'projects.cycle_summary_source',
      'projects.dependency.list',
      'projects.drawing.get',
      'projects.drawing.list',
      'projects.drawing_advisor.source',
      'projects.drawing_revision.download_meta',
      'projects.drawing_revision.find_by_upload_token',
      'projects.drawing_revision.list',
      'projects.embeds.resolve',
      'projects.equipment_advisor.source',
      'projects.equipment_asset.get',
      'projects.equipment_asset.list',
      'projects.equipment_checkout.get',
      'projects.equipment_checkout.list',
      'projects.equipment_checkout.summary',
      'projects.equipment_photo.download_meta',
      'projects.esign_handoff.vy_draft_source',
      'projects.expense.cost_audit_source',
      'projects.expense.list',
      'projects.expense.live_finance_status',
      'projects.expense.passthrough_handoff',
      'projects.github.account_source',
      'projects.github.accounts',
      'projects.github.ai_issue_match_source',
      'projects.github.ai_pr_summary_source',
      'projects.github.binding.get',
      'projects.github.create_issue_context',
      'projects.github.hook_status',
      'projects.github.link.prepare',
      'projects.github.outbound_context',
      'projects.github.sync_log',
      'projects.github.task_links',
      'projects.goal.ai_checkin_source',
      'projects.goal.checkins',
      'projects.goal.list',
      'projects.handover.email_enroll_options',
      'projects.handover.get',
      'projects.handover.list',
      'projects.handover_pack.esign_status',
      'projects.handover_pack.get',
      'projects.handover_pack.list',
      'projects.handover_pack.vy_client_summary_source',
      'projects.handover_pack.vy_retrospective_source',
      'projects.import.seats',
      'projects.import_assist.source',
      'projects.intake_form.list',
      'projects.issue.triage_suggest_source',
      'projects.issue_template.list',
      'projects.kickoff_from_note.status',
      'projects.label.list',
      'projects.material.finance_catalog',
      'projects.material.get',
      'projects.material.list',
      'projects.material_receipt.advisor_source',
      'projects.material_receipt.get',
      'projects.material_receipt.list',
      'projects.material_receipt.summary',
      'projects.mcp.roadmap_demand_summary',
      'projects.mcp.roadmap_ideas',
      'projects.mcp.triage_summary',
      'projects.member_completed_tasks',
      'projects.messenger.card_preview',
      'projects.messenger.thread_actions_source',
      'projects.meta_field.ai_schema_source',
      'projects.meta_field.list',
      'projects.milestone.list',
      'projects.milestone.live_billing_status',
      'projects.mobile.daily_brief_status',
      'projects.okr.linked_projects',
      'projects.okr.risk_brief_inputs',
      'projects.portal.cash_csat_vy_source',
      'projects.portal.csat.list',
      'projects.portal.doc_request.download_meta',
      'projects.portal.doc_request.list',
      'projects.portal.doc_request.reminder_source',
      'projects.portal.feedback.digest_source',
      'projects.portal.feedback.list',
      'projects.portal.feedback.reply_draft_source',
      'projects.portal.link.list',
      'projects.portal.messaging_settings.get',
      'projects.portal.notification.list',
      'projects.portal.notification.recipients',
      'projects.portal.notification.vy_draft_source',
      'projects.portal.notification.zns_read',
      'projects.portal.payment_bank_options',
      'projects.portal.status_draft_source',
      'projects.portfolio.executive_brief_inputs',
      'projects.portfolio.margin_audit_inputs',
      'projects.portfolio.overview',
      'projects.portfolio.profitability',
      'projects.portfolio.utilization',
      'projects.project.by_crm_source',
      'projects.project.by_party',
      'projects.project.client_delivery_brief_source',
      'projects.project.crm_kickoff_plan_source',
      'projects.project.delivery_analytics',
      'projects.project.delivery_insights_source',
      'projects.project.extension_link_targets',
      'projects.project.get',
      'projects.project.list',
      'projects.project.titles',
      'projects.proof.advisor_source',
      'projects.proof.get',
      'projects.proof.list',
      'projects.proof.revision_download_meta',
      'projects.punch_handover.advisor_source',
      'projects.punch_item.get',
      'projects.punch_item.list',
      'projects.punch_item.photo_download_meta',
      'projects.punch_item.summary',
      'projects.retainer.advisor_inputs',
      'projects.retainer.month_end_brief_inputs',
      'projects.retainer.month_end_console',
      'projects.retainer.status',
      'projects.rfi_submittal.get',
      'projects.rfi_submittal.list',
      'projects.roadmap.ai_changelog_source',
      'projects.roadmap.ai_dedupe_source',
      'projects.roadmap.ai_signal_match_source',
      'projects.roadmap.announcement_from_event',
      'projects.roadmap.board.get',
      'projects.roadmap.boards',
      'projects.roadmap.shipped_mail_data',
      'projects.roadmap.signal.list',
      'projects.roadmap.signal.rollup',
      'projects.saved_view.list',
      'projects.settings.get',
      'projects.site_log.advisor_source',
      'projects.site_log.get',
      'projects.site_log.list',
      'projects.site_log.photo_download_meta',
      'projects.snag.get',
      'projects.snag.list',
      'projects.sop_playbook.advisor_inputs',
      'projects.sop_playbook.bottlenecks',
      'projects.sop_playbook.list',
      'projects.sop_playbook.preview_from_note',
      'projects.sop_playbook.runs',
      'projects.subcontract.advisor_source',
      'projects.subcontract.get',
      'projects.subcontract.list',
      'projects.subcontract.summary',
      'projects.task.attachment.download_meta',
      'projects.task.attachment.list',
      'projects.task.bulk_triage_source',
      'projects.task.goal_alignment',
      'projects.task.list_sub_issues',
      'projects.task.recurrence.get',
      'projects.task_projects',
      'projects.tasks_from_note.seats',
      'projects.tasks_from_note.status',
      'projects.tasks_from_source.seats',
      'projects.tasks_from_source.status',
      'projects.template.list',
      'projects.time.billing_audit_source',
      'projects.time.export_csv',
      'projects.time.invoice_handoff',
      'projects.time.summary',
      'projects.time.weekly_grid',
      'projects.timeline',
      'projects.today',
      'projects.triage.by_conversation',
      'projects.triage.list',
      'projects.triage.resolution_draft_source',
      'projects.triage.thread_extract_source',
      'projects.triage.vy_inputs',
      'projects.triage_assist_source',
      'projects.unassigned_tasks',
      'projects.voice_capture.context',
      'projects.warranty.advisor_source',
      'projects.warranty.list',
      'projects.warranty.summary',
      'projects.weekly_status_source',
      'projects.work_order.attachment.download_meta',
      'projects.work_order.audit_submission_source',
      'projects.work_order.draft_brief_source',
      'projects.work_order.get',
      'projects.work_order.list',
      'projects.workload.export_csv',
      'projects.workload.rebalance_assist_source',
      'projects.workload.summary',
    ]);
    for (const command of projectsCommands) {
      if (
        command.name === 'projects.automation.proposal.approve' ||
        command.name === 'projects.automation.queue_wake' ||
        command.name === 'projects.automation.queue_webhook' ||
        command.name === 'projects.automation.run.retry' ||
        command.name === 'projects.weekly_status.send_mail' ||
        command.name === 'projects.roadmap.announcement.send_notifications' ||
        command.name === 'projects.github.binding.save' ||
        command.name === 'projects.github.create_issue' ||
        command.name === 'projects.github.repo.bind' ||
        command.name === 'projects.github.hook_set' ||
        command.name === 'projects.github.link.add' ||
        command.name === 'projects.handover_pack.publish_to_portal' ||
        (command.name.startsWith('projects.portal.') &&
          command.name !== 'projects.portal.otp_mail_data' &&
          command.name !== 'projects.portal.csat.resolve' &&
          command.name !== 'projects.portal.feedback.share_to_comms' &&
          command.name !== 'projects.portal.feedback.convert_to_task' &&
          command.name !== 'projects.portal.feedback.resolve' &&
          command.name !== 'projects.portal.feedback.reopen' &&
          command.name !== 'projects.portal.zns_consent.confirm' &&
          command.name !== 'projects.portal.zns_consent.revoke' &&
          command.name !== 'projects.portal.notification.dismiss' &&
          command.name !== 'projects.portal.notification.scan_due' &&
          command.name !== 'projects.portal.notification.zns_claim' &&
          command.name !== 'projects.portal.notification.zns_settle' &&
          command.name !== 'projects.portal.notification.zns_stale_settle')
      ) {
        expect(command.risk).toBe('R2');
        expect(command.sideEffect).toBe('external');
      } else if (
        command.name === 'projects.roadmap.board.create' ||
        command.name === 'projects.roadmap.board.update' ||
        command.name === 'projects.change_order.apply' ||
        command.name === 'projects.material.issue' ||
        command.name === 'projects.material.return'
      ) {
        expect(command.risk).toBe('R2');
        expect(command.sideEffect).toBe('internal');
      } else {
        expect(command.risk).toBe('R1');
        expect(command.sideEffect).toBe('internal');
      }
      if (
        command.name === 'projects.automation.dispatch' ||
        command.name === 'projects.automation.proposal.approve' ||
        command.name === 'projects.automation.run.retry' ||
        command.name === 'projects.task.create' ||
        command.name === 'projects.task.create_sub_issue' ||
        command.name === 'projects.task.from_messenger_message' ||
        command.name === 'projects.task.move_column' ||
        command.name === 'projects.task.bulk_update' ||
        command.name === 'projects.column.delete' ||
        command.name === 'projects.project.create_from_crm_quote' ||
        command.name === 'projects.project.create_from_template' ||
        command.name === 'projects.project.import' ||
        command.name === 'projects.recurring.advance' ||
        command.name === 'projects.retainer.rollover_cycle' ||
        command.name === 'projects.retainer.batch_month_end_rollover' ||
        command.name === 'projects.retainer.batch_spawn_next_month_tasks' ||
        command.name === 'projects.sop_playbook.run_now' ||
        command.name === 'projects.roadmap.item.convert_to_task' ||
        command.name === 'projects.comms.message.convert_to_task' ||
        command.name === 'projects.portal.feedback.convert_to_task' ||
        command.name === 'projects.triage.accept' ||
        command.name === 'projects.triage.create' ||
        command.name === 'projects.github.hook_set' ||
        command.name === 'projects.github.installation_sync' ||
        command.name === 'projects.github.apply_inbound_event' ||
        command.name === 'projects.github.create_issue' ||
        command.name === 'projects.workload.rebalance' ||
        command.name === 'projects.workload.rebalance_batch' ||
        command.name.startsWith('projects.tasks_from_note.') ||
        command.name.startsWith('projects.tasks_from_source.') ||
        command.name.startsWith('projects.kickoff_from_note.') ||
        command.name.startsWith('projects.weekly_status.') ||
        command.name === 'projects.handover_pack.save_retro_to_wiki' ||
        command.name === 'projects.expense.propose_finance_voucher' ||
        command.name === 'projects.expense.create_passthrough_invoice_draft' ||
        command.name === 'projects.time.create_finance_invoice_draft' ||
        command.name === 'projects.work_order.accept' ||
        command.name === 'projects.cash_advance.propose_finance_advance' ||
        command.name === 'projects.cash_advance.propose_finance_settlement' ||
        command.name === 'projects.cash_advance.reset_finance_link' ||
        command.name === 'projects.material.issue' ||
        command.name === 'projects.material.return' ||
        command.name === 'projects.snag.link_task' ||
        command.name === 'projects.proof.pin_link_task' ||
        command.name === 'projects.proof.apply_proposal' ||
        command.name === 'projects.site_log.apply_proposal' ||
        command.name === 'projects.subcontract.apply_proposal' ||
        command.name === 'projects.material_receipt.apply_proposal' ||
        command.name === 'projects.punch_handover.apply_proposal' ||
        command.name === 'projects.equipment_advisor.apply_proposal' ||
        command.name === 'projects.warranty.request_retention_release' ||
        command.name === 'projects.warranty.spawn_maintenance_task' ||
        command.name === 'projects.flow.create_project_from_template' ||
        command.name === 'projects.flow.create_task'
      ) {
        expect(command.writes).toBeUndefined();
      } else {
        expect((command.writes ?? []).length).toBeGreaterThan(0);
      }
    }
    for (const query of projectsQueries) {
      expect(query.name.startsWith('projects.')).toBe(true);
    }
  });

  it('detects direct and transitive dependency cycles while allowing diamond DAGs (#2601)', () => {
    const A = '01900000-0000-7000-8000-000000000001';
    const B = '01900000-0000-7000-8000-000000000002';
    const C = '01900000-0000-7000-8000-000000000003';
    const D = '01900000-0000-7000-8000-000000000004';
    const chain = [
      { blocker_task_id: A, blocked_task_id: B },
      { blocker_task_id: B, blocked_task_id: C },
    ];
    // Self-loop and direct 2-cycle and transitive A->B->C->A all close a cycle.
    expect(hasDependencyPath(chain, A, A)).toBe(true);
    expect(hasDependencyPath(chain, A, B)).toBe(true);
    expect(hasDependencyPath(chain, A, C)).toBe(true);
    // Reverse C->D or adding D->A or diamond A->C, B->D->E stay acyclic.
    expect(hasDependencyPath(chain, C, A)).toBe(false);
    const diamond = [
      { blocker_task_id: A, blocked_task_id: B },
      { blocker_task_id: A, blocked_task_id: C },
      { blocker_task_id: B, blocked_task_id: D },
    ];
    expect(hasDependencyPath(diamond, D, C)).toBe(false);
    expect(hasDependencyPath(diamond, B, A)).toBe(false);
  });

  it('prevents self-lockout on private project creation and gates private visibility ownership (#2604)', () => {
    expect(resolveCreateMemberIds('private', [], 'u-creator', 'u-owner')).toEqual(['u-creator', 'u-owner']);
    expect(resolveCreateMemberIds('private', ['u-other'], 'u-creator', 'u-creator')).toEqual(['u-other', 'u-creator']);
    expect(resolveCreateMemberIds('org', [], 'u-creator', 'u-owner')).toEqual([]);

    expect(canManageProject('owner', 'u1', 'u2')).toBe(true);
    expect(canManageProject('admin', 'u1', 'u2')).toBe(true);
    expect(canManageProject('member', 'u1', 'u1')).toBe(true);
    expect(canManageProject('member', 'u1', 'u2')).toBe(false);
    expect(canManageProject('viewer', 'u1', 'u1')).toBe(false);

    const memberCtx = { role: 'member' } as unknown as CommandContext;
    const adminCtx = { role: 'admin' } as unknown as CommandContext;
    expect(() => assertCanSetPrivateVisibility(memberCtx, 'u1', 'u1', 'private')).not.toThrow();
    expect(() => assertCanSetPrivateVisibility(adminCtx, 'u2', 'u1', 'private')).not.toThrow();
    expect(() => assertCanSetPrivateVisibility(memberCtx, 'u2', 'u1', 'org')).not.toThrow();
    expect(() => assertCanSetPrivateVisibility(memberCtx, 'u2', 'u1', 'private')).toThrow(DomainError);
  });

  it('renders VI and EN client portal OTP emails safely with HTML escaping (#5894)', () => {
    const basePayload = {
      orgName: 'Studio <Acme>',
      portalLinkId: '00000000-0000-4000-8000-000000000101',
      portalLabel: 'Q4 <Portal>',
      otpId: '00000000-0000-4000-8000-000000000202',
      expiresAt: '2026-12-31T00:00:00.000Z',
    };
    const viMail = renderPortalOtpMail({ ...basePayload, lang: 'vi' }, { brand: 'Ludy', code: '482910' });
    expect(viMail.text).toContain('482910');
    expect(viMail.html).toContain('482910');
    expect(viMail.html).toContain('&lt;Portal&gt;');
    expect(viMail.html).not.toContain('<Portal>');

    const enMail = renderPortalOtpMail({ ...basePayload, lang: 'en' }, { code: '193847' });
    expect(enMail.text).toContain('193847');
    expect(enMail.html).toContain('Verification code');
    expect(enMail.html).toContain('Studio &lt;Acme&gt;');
  });

  it('builds deterministic ASCII git branch slugs across Vietnamese titles and issue types (#6488)', () => {
    expect(
      buildProjectGitBranchName({
        issueType: 'bug',
        taskKey: 'WEB-42',
        title: 'Sửa lỗi đăng nhập Đặng Văn A!!',
      }),
    ).toBe('fix/WEB-42-sua-loi-dang-nhap-dang-van-a');

    expect(
      buildProjectGitBranchName({
        issueType: 'feature',
        taskKey: 'CORE-7',
        title: 'Thêm đồng bộ GitHub 2 chiều',
      }),
    ).toBe('feat/CORE-7-them-dong-bo-github-2-chieu');

    expect(
      buildProjectGitBranchName({
        issueType: 'task',
        taskKey: 'OPS-9',
        title: '!!! @@@',
      }),
    ).toBe('chore/OPS-9-task');
  });

  it('computes Customer 360 progress, earliest due date, and Email enrollment eligibility deterministically (#10399)', () => {
    // Progress prefers tasks when present, falls back to milestones, clamps out-of-range ratios.
    expect(
      computePartyProjectProgressPct({ taskCount: 4, doneTaskCount: 3, milestoneCount: 2, completedMilestoneCount: 0 }),
    ).toBe(75);
    expect(
      computePartyProjectProgressPct({ taskCount: 0, doneTaskCount: 0, milestoneCount: 3, completedMilestoneCount: 1 }),
    ).toBe(33);
    expect(
      computePartyProjectProgressPct({ taskCount: 0, doneTaskCount: 0, milestoneCount: 0, completedMilestoneCount: 0 }),
    ).toBe(0);
    expect(
      computePartyProjectProgressPct({ taskCount: 2, doneTaskCount: 5, milestoneCount: 0, completedMilestoneCount: 0 }),
    ).toBe(100);
    expect(
      computePartyProjectProgressPct({ taskCount: 2, doneTaskCount: -1, milestoneCount: 0, completedMilestoneCount: 0 }),
    ).toBe(0);

    // Earliest ISO date ignores nulls/blanks and compares lexicographically.
    expect(pickEarliestIsoDate([null, undefined, '', '   '])).toBeNull();
    expect(pickEarliestIsoDate(['2026-12-25', null, '2026-12-10', '2027-01-02'])).toBe('2026-12-10');

    // Eligibility precedence: no_client_party > erased > no_email > suppressed > already_subscribed > pending_double_opt_in > eligible.
    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: false,
        erased: true,
        email: null,
        suppressed: true,
        subscriptionStatus: 'subscribed',
      }),
    ).toEqual({ eligible: false, ineligibleReason: 'no_client_party' });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: true,
        email: null,
        suppressed: true,
        subscriptionStatus: 'subscribed',
      }),
    ).toEqual({ eligible: false, ineligibleReason: 'erased' });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: false,
        email: '   ',
        suppressed: true,
        subscriptionStatus: 'subscribed',
      }),
    ).toEqual({ eligible: false, ineligibleReason: 'no_email' });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: false,
        email: 'client@example.com',
        suppressed: true,
        subscriptionStatus: 'subscribed',
      }),
    ).toEqual({ eligible: false, ineligibleReason: 'suppressed' });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: false,
        email: 'client@example.com',
        suppressed: false,
        subscriptionStatus: 'subscribed',
      }),
    ).toEqual({ eligible: false, ineligibleReason: 'already_subscribed' });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: false,
        email: 'client@example.com',
        suppressed: false,
        subscriptionStatus: 'pending',
      }),
    ).toEqual({ eligible: false, ineligibleReason: 'pending_double_opt_in' });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: false,
        email: 'client@example.com',
        suppressed: false,
        subscriptionStatus: null,
      }),
    ).toEqual({ eligible: true, ineligibleReason: null });

    expect(
      classifyEmailSequenceEligibility({
        hasClientParty: true,
        erased: false,
        email: 'client@example.com',
        suppressed: false,
        subscriptionStatus: 'unsubscribed',
      }),
    ).toEqual({ eligible: true, ineligibleReason: null });
  });
});
