// The personal-data registry's per-row handling (#1312): a legal entity the org keeps books for (a client, a household
// whose name and 12-digit code are a person's) is kept by law, and only the org's default entity is the org's own.
import { describe, expect, it } from 'vitest';
import { PERSONAL_DATA_COLUMNS, PERSONAL_DATA_KINDS, PERSONAL_DATA_PENDING, PERSONAL_DATA_SCHEMAS, SEALED_COLUMNS, kernelManifest, personalDataProbe, rowHandling, type PersonalDataColumn } from '@ludy/kernel';
import { BANK_PARTY_ACCOUNT_KEY_VERSION, bankAccountRuleKey, personalDataProbe as contractPersonalDataProbe } from '@ludy/kernel-contract';
import { crmManifest } from '@ludy/mod-crm';
import { financeManifest } from '@ludy/mod-finance';
import { hrManifest } from '@ludy/mod-hr';
import { meetingsManifest } from '@ludy/mod-meetings';
import { notesManifest } from '@ludy/mod-notes';
import { projectsManifest } from '@ludy/mod-projects';
import { signManifest } from '@ludy/mod-sign';

const entries = PERSONAL_DATA_COLUMNS as Record<string, PersonalDataColumn>;

describe('personal-data registry: legal entities (#1312)', () => {
  it('registers the name and the tax code of a legal entity, kept by law', () => {
    expect(entries['ludy_kernel.legal_entity.name']).toMatchObject({ kind: 'name', handling: 'keep_legal' });
    expect(entries['ludy_kernel.legal_entity.tax_code']).toMatchObject({ kind: 'tax_code', handling: 'keep_legal' });
  });

  it("keeps a non-default entity by law and the default one as the org's own", () => {
    for (const key of ['ludy_kernel.legal_entity.name', 'ludy_kernel.legal_entity.tax_code']) {
      const entry = entries[key] as PersonalDataColumn;
      expect(rowHandling(entry, { kind: 'household', is_default: false }), key).toEqual({ handling: 'keep_legal', reason: entry.reason });
      expect(rowHandling(entry, { kind: 'household', is_default: true }).handling, key).toBe('keep_org');
      // Anything but a true flag keeps the column's own handling.
      expect(rowHandling(entry, { is_default: 'true' }).handling, key).toBe('keep_legal');
      expect(rowHandling(entry, {}).handling, key).toBe('keep_legal');
    }
  });

  it('leaves columns without an override as they are', () => {
    const tenantCode = entries['ludy_kernel.tenant.tax_code'] as PersonalDataColumn;
    expect(rowHandling(tenantCode, { is_default: true })).toEqual({ handling: 'keep_org', reason: tenantCode.reason });
    const partyEmail = entries['ludy_kernel.party.email'] as PersonalDataColumn;
    expect(rowHandling(partyEmail, { is_default: true }).handling).toBe('erase');
  });

  it('finds a household by its 12-digit national ID number', () => {
    expect(personalDataProbe('0790 9100 1234')).toEqual({ kind: 'digits', digits: '079091001234' });
  });

  it('finds a bank account number of 8 to 20 digits, and no shorter or longer value (#2402)', () => {
    expect(personalDataProbe('1234 5678 9012 3456 78')).toEqual({ kind: 'digits', digits: '123456789012345678' });
    expect(personalDataProbe('12345678901234567890')?.kind).toBe('digits');
    expect(personalDataProbe('123456789012345678901')).toBeNull();
    expect(personalDataProbe('1234567')).toBeNull();
  });
});

// Learned bank rules and staged statement results (#2484).
describe('personal-data registry: bank rules and extraction results (#2484)', () => {
  it('registers the learned rule key as a keyed hash found by no probe', () => {
    expect(entries['ludy_finance.bank_party_rule.key_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_finance.bank_party_rule.account_mask']).toMatchObject({ kind: 'other', handling: 'erase' });
  });

  it('registers the proposal payload as a record found by counts only, and says what is counted (#6389)', () => {
    expect(entries['ludy_kernel.proposal.payload']).toMatchObject({ kind: 'other', handling: 'keep_record' });
    expect(entries['ludy_kernel.proposal.payload']?.reason).toContain('#61');
    expect(entries['ludy_kernel.extraction.result']?.reason).toContain('#61');
    // The registry loop never lists them as rows: kind 'other' matches no probe, and the counts come from the invoice-read scan alone.
    expect(entries['ludy_kernel.extraction.result']?.kind).toBe('other');
  });

  it('registers the file name as personal data counted for invoice files only, and the manifest classes it pii (#6403)', () => {
    const entry = entries['ludy_kernel.file.filename'];
    expect(entry).toMatchObject({ kind: 'other', handling: 'keep_record' });
    expect(entry?.reason).toContain('invoice');
    expect(entry?.reason).toContain('not searched');
    expect(entry?.reason).toContain('#61');
    expect(kernelManifest.tables.ludy_kernel.file.filename).toBe('pii');
  });

  it('keeps extraction.result as a record, with a reason for bank statement versions that names #2195, 90 days and the follow-up for other kinds', () => {
    const entry = entries['ludy_kernel.extraction.result'];
    expect(entry).toMatchObject({ kind: 'other', handling: 'keep_record' });
    expect(entry?.reason).toContain('#2195');
    expect(entry?.reason).toContain('90 days');
    expect(entry?.reason).toContain('#6389');
  });

  it('builds the account rule key from one version constant (the finance learner imports it too; the DB test learns and erases through both)', () => {
    expect(bankAccountRuleKey('123456789012')).toBe(`${BANK_PARTY_ACCOUNT_KEY_VERSION}:123456789012`);
  });
});

// Notes and to-dos (#1874): ludy_notes is in the schemas the invariant scan covers, and every column the notes
// manifest classifies as personal data is either registered or waits for notes step N9 (#1678), so a new one needs a
// decision too, whatever its name.
describe('personal-data registry: notes (#1874)', () => {
  const classified = Object.entries(notesManifest.tables.ludy_notes).flatMap(([table, cols]) =>
    Object.entries(cols as Record<string, string>)
      .filter(([, cls]) => cls !== 'internal')
      .map(([column]) => `ludy_notes.${table}.${column}`),
  );

  it('scans ludy_notes for columns named like personal data', () => {
    expect(PERSONAL_DATA_SCHEMAS).toContain('ludy_notes');
  });

  it('registers every personal-data column of ludy_notes, or lists it as waiting for notes step N9', () => {
    expect(classified.length).toBeGreaterThan(0);
    const undecided = classified.filter((key) => !(key in PERSONAL_DATA_COLUMNS) && !(key in PERSONAL_DATA_PENDING));
    expect(undecided, 'register these in PERSONAL_DATA_COLUMNS, or list them in PERSONAL_DATA_PENDING with the step that will').toEqual([]);
  });

  it('lists as waiting only columns the manifests classify, and none that is also registered', () => {
    const pending = Object.keys(PERSONAL_DATA_PENDING);
    expect(pending.filter((key) => !classified.includes(key))).toEqual([]);
    expect(pending.filter((key) => key in PERSONAL_DATA_COLUMNS)).toEqual([]);
  });

  it('registers ludy_notes.todo_filter name and criteria as private free_text erased after notice (#8350)', () => {
    expect(entries['ludy_notes.todo_filter.name']).toMatchObject({ kind: 'free_text', handling: 'erase', privateRows: 'always' });
    expect(entries['ludy_notes.todo_filter.icon']).toMatchObject({ kind: 'other', handling: 'not_personal' });
    expect(entries['ludy_notes.todo_filter.criteria']).toMatchObject({ kind: 'free_text', handling: 'erase', privateRows: 'always' });
  });

  it('registers ludy_notes.note_comment body and section_heading as free_text erased in place (#8778)', () => {
    expect(entries['ludy_notes.note_comment.body']).toMatchObject({ kind: 'free_text', handling: 'erase' });
    expect(entries['ludy_notes.note_comment.section_heading']).toMatchObject({ kind: 'free_text', handling: 'erase' });
  });
});

// Meetings (ADR-0047 point 7, #2578): ludy_meetings is scanned, and every column its manifest classifies as personal data
// (a title, the transcript's text and speaker label) is registered with its handling, so a new one needs a decision too.
describe('personal-data registry: meetings (#2578)', () => {
  const personal = Object.entries(meetingsManifest.tables.ludy_meetings).flatMap(([table, cols]) =>
    Object.entries(cols as Record<string, string>)
      .filter(([, cls]) => cls === 'pii' || cls === 'contact' || cls === 'national_id' || cls === 'payment')
      .map(([column]) => `ludy_meetings.${table}.${column}`),
  );

  it('scans ludy_meetings and registers every personal-data column of it, the transcript included', () => {
    expect(PERSONAL_DATA_SCHEMAS).toContain('ludy_meetings');
    expect(personal).toEqual(expect.arrayContaining(['ludy_meetings.meeting.title', 'ludy_meetings.transcript_segment.text', 'ludy_meetings.transcript_segment.speaker_label']));
    expect(personal.filter((key) => !(key in PERSONAL_DATA_COLUMNS) && !(key in PERSONAL_DATA_PENDING)), 'register these in PERSONAL_DATA_COLUMNS').toEqual([]);
    // The finder searches every meeting text column as free text (#2594): the rows an actor reads are listed, the rest counted per recorder.
    for (const key of [
      'ludy_meetings.meeting.title',
      'ludy_meetings.meeting.place',
      'ludy_meetings.transcript_segment.text',
      'ludy_meetings.transcript_segment.speaker_label',
      'ludy_meetings.meeting_result.summary',
      'ludy_meetings.meeting_result.decisions',
      'ludy_meetings.action_item.title',
      'ludy_meetings.action_item.who_drafted',
      'ludy_meetings.action_item.when_drafted',
    ]) {
      expect(entries[key], key).toMatchObject({ kind: 'free_text', handling: 'erase' });
      expect(entries[key]!.reason.length, key).toBeGreaterThan(20);
    }
  });
});

describe('sealed columns (ADR-0017, #2640)', () => {
  it('lists each sealed column by its place, with the shred handling and a reason, and in no registry that clears a value in a mutable row', () => {
    for (const [place, entry] of Object.entries(SEALED_COLUMNS)) {
      expect(place, place).toMatch(/^[a-z][a-z0-9_]*.[a-z][a-z0-9_]*.[a-z][a-z0-9_]*$/);
      expect(entry.handling, place).toBe('shred');
      expect(entry.reason.length, place).toBeGreaterThan(10);
      expect(place in entries, `${place} is sealed: it is erased by its subject's key, not by the finder's clear`).toBe(false);
      expect(place in PERSONAL_DATA_PENDING, place).toBe(false);
    }
  });
});

// The people payroll is run for (#2530): ludy_hr is scanned, and every column its manifest classifies as personal data (pii, a national id, a payment account) is either
// registered with its handling or sealed under the person's key and listed as such, never both and never neither. The wage is `sensitive`, an amount that ties to no
// person once the name is gone, so it is in neither.
describe('personal-data registry: payroll people (#2530)', () => {
  const personal = Object.entries(hrManifest.tables.ludy_hr).flatMap(([table, cols]) =>
    Object.entries(cols as Record<string, string>)
      .filter(([, cls]) => cls === 'pii' || cls === 'national_id' || cls === 'payment' || cls === 'contact')
      .map(([column]) => `ludy_hr.${table}.${column}`),
  );

  it('scans ludy_hr for columns named like personal data', () => {
    expect(PERSONAL_DATA_SCHEMAS).toContain('ludy_hr');
  });

  it('registers or seals every personal-data column of ludy_hr, and none twice', () => {
    expect(personal.length).toBeGreaterThan(0);
    for (const key of personal) {
      const registered = key in PERSONAL_DATA_COLUMNS;
      const sealed = key in SEALED_COLUMNS;
      expect(registered || sealed, `${key} needs a decision: register it in PERSONAL_DATA_COLUMNS, or seal it and list it in SEALED_COLUMNS`).toBe(true);
      expect(registered && sealed, `${key} is both registered and sealed`).toBe(false);
    }
  });

  it('seals the two numbers, and clears the names and the address with the employee erasure', () => {
    expect(Object.keys(SEALED_COLUMNS).sort()).toEqual([
      'ludy_finance.supplier_bank_account.account_holder_sealed',
      'ludy_finance.supplier_bank_account.number_sealed',
      'ludy_hr.contractor.bank_account_sealed',
      'ludy_hr.contractor.national_id_sealed',
      'ludy_hr.contractor.tax_code_sealed',
      'ludy_hr.dependent_request.national_id_sealed',
      'ludy_hr.dependent_request.tax_code_sealed',
      'ludy_hr.employee_profile_change_request.proposed_bank_account_sealed',
      'ludy_hr.onboarding_submission.bank_account_sealed',
      'ludy_hr.onboarding_submission.insurance_number_sealed',
      'ludy_hr.onboarding_submission.national_id_sealed',
      'ludy_hr.onboarding_submission.tax_code_sealed',
      'ludy_hr.payroll_dependent.national_id_sealed',
      'ludy_hr.payroll_dependent.tax_code_sealed',
      'ludy_hr.payroll_employee.bank_account_sealed',
      'ludy_hr.payroll_employee.insurance_number_sealed',
      'ludy_hr.payroll_employee.national_id_sealed',
      'ludy_hr.payroll_employee.tax_code_sealed',
      'ludy_hr.payroll_employee.work_permit_number_sealed',
      'ludy_hr.preboarding_invite.bank_account_sealed',
      'ludy_hr.preboarding_invite.insurance_number_sealed',
      'ludy_hr.preboarding_invite.national_id_sealed',
      'ludy_hr.preboarding_invite.tax_code_sealed',
    ]);
    for (const key of ['ludy_hr.payroll_employee.display_name', 'ludy_hr.payroll_employee.address', 'ludy_hr.payroll_dependent.display_name']) {
      expect(entries[key]?.handling, key).toBe('erase');
    }
  });
});

describe('personal-data registry: projects (#2591)', () => {
  const personal = Object.entries(projectsManifest.tables.ludy_projects).flatMap(([table, cols]) =>
    Object.entries(cols as Record<string, string>)
      .filter(([, cls]) => cls === 'pii' || cls === 'national_id' || cls === 'payment' || cls === 'contact')
      .map(([column]) => `ludy_projects.${table}.${column}`),
  );

  it('scans ludy_projects for columns named like personal data', () => {
    expect(PERSONAL_DATA_SCHEMAS).toContain('ludy_projects');
  });

  it('registers every personal-data column of ludy_projects for erasure', () => {
    expect(personal.length).toBe(196);
    expect(personal).toEqual(
      expect.arrayContaining([
        'ludy_projects.project_rfi_submittal.title',
        'ludy_projects.project_rfi_submittal.description',
        'ludy_projects.project_rfi_submittal.spec_section',
        'ludy_projects.project_rfi_submittal.location',
        'ludy_projects.project_rfi_submittal.decided_by_name',
        'ludy_projects.project_rfi_submittal_entry.body',
        'ludy_projects.project_rfi_submittal_entry.external_actor_name',
        'ludy_projects.project_drawings.title',
        'ludy_projects.project_drawings.description',
        'ludy_projects.project_drawing_revisions.filename',
        'ludy_projects.project_drawing_revisions.change_summary',
        'ludy_projects.project_drawing_revisions.review_note',
        'ludy_projects.project_equipment_assets.name',
        'ludy_projects.project_equipment_assets.serial_number',
        'ludy_projects.project_equipment_assets.vendor_name',
        'ludy_projects.project_equipment_assets.notes',
        'ludy_projects.project_equipment_checkouts.custodian_name',
        'ludy_projects.project_equipment_checkouts.checkout_note',
        'ludy_projects.project_equipment_checkouts.return_note',
        'ludy_projects.project_equipment_photos.caption',
        'ludy_projects.project_equipment_photos.filename',
        'ludy_projects.project_punch_items.title',
        'ludy_projects.project_punch_items.description',
        'ludy_projects.project_punch_items.location',
        'ludy_projects.project_punch_items.resolution_note',
        'ludy_projects.project_punch_item_photos.caption',
        'ludy_projects.project_punch_item_photos.filename',
        'ludy_projects.project_handovers.title',
        'ludy_projects.project_handovers.scope_summary',
        'ludy_projects.project_handovers.client_name',
        'ludy_projects.project_handovers.client_contact',
        'ludy_projects.project_handovers.signed_by_client_name',
        'ludy_projects.portal_notification.recipient_masked',
        'ludy_projects.portal_notification.subject',
        'ludy_projects.portal_notification.body_text',
        'ludy_projects.portal_notification.zns_params_json',
        'ludy_projects.portal_zns_consent.phone_last3',
        'ludy_projects.project_work_order.vendor_name',
        'ludy_projects.project_work_order.vendor_contact',
        'ludy_projects.project_work_order.vendor_tax_code',
        'ludy_projects.project_work_order.title',
        'ludy_projects.project_work_order.scope_md',
        'ludy_projects.project_work_order_submission.delivery_note',
        'ludy_projects.project_work_order_submission.deliverable_links',
        'ludy_projects.project_work_order_submission.bank_info',
        'ludy_projects.project_work_order_submission.invoice_ref',
        'ludy_projects.project_work_order_submission.submitter_name',
        'ludy_projects.project_work_order_submission.decision_note',
        'ludy_projects.project_work_order_attachment.filename',
        'ludy_projects.project_cash_advance.recipient_name',
        'ludy_projects.project_cash_advance.purpose',
        'ludy_projects.project_cash_advance.note',
        'ludy_projects.project_cash_advance_settlement.note',
        'ludy_projects.project_material_issue.item_name',
        'ludy_projects.project_material_issue.note',
        'ludy_projects.project_material_return.return_note',
        'ludy_projects.project_budget_line.name',
        'ludy_projects.project_budget_line.note',
        'ludy_projects.project_warranty.title',
        'ludy_projects.project_warranty.scope_md',
        'ludy_projects.project_warranty.note',
        'ludy_projects.project_snag.title',
        'ludy_projects.project_snag.description',
        'ludy_projects.project_snag.location',
        'ludy_projects.project_snag.reporter_name',
        'ludy_projects.project_snag.reporter_contact',
        'ludy_projects.project_snag.photo_filename',
        'ludy_projects.project_snag.resolution_note',
        'ludy_projects.project_deliverable_proof.title',
        'ludy_projects.project_deliverable_proof.description',
        'ludy_projects.project_deliverable_proof.decision_note',
        'ludy_projects.project_deliverable_proof.decided_by_name',
        'ludy_projects.project_deliverable_proof_revision.filename',
        'ludy_projects.project_deliverable_proof_revision.notes',
        'ludy_projects.project_deliverable_proof_pin.body',
        'ludy_projects.project_deliverable_proof_pin.author_name',
        'ludy_projects.project_site_log.title',
        'ludy_projects.project_site_log.summary',
        'ludy_projects.project_site_log.work_completed',
        'ludy_projects.project_site_log.blockers',
        'ludy_projects.project_site_log.safety_notes',
        'ludy_projects.project_site_log_photo.caption',
        'ludy_projects.project_site_log_photo.filename',
        'ludy_projects.project_subcontract.vendor_name',
        'ludy_projects.project_subcontract.vendor_contact',
        'ludy_projects.project_subcontract.title',
        'ludy_projects.project_subcontract.scope_summary',
        'ludy_projects.project_subcontract_cert.work_summary',
        'ludy_projects.project_subcontract_cert.inspection_notes',
        'ludy_projects.project_material_receipt.material_name',
        'ludy_projects.project_material_receipt.supplier_name',
        'ludy_projects.project_material_receipt.supplier_contact',
        'ludy_projects.project_material_receipt.notes',
        'ludy_projects.portal_csat_rating.author_name',
        'ludy_projects.portal_csat_rating.note',
        'ludy_projects.portal_csat_rating.recovery_note',
        'ludy_projects.portal_document_request.title',
        'ludy_projects.portal_document_request.description',
        'ludy_projects.portal_document_request.reupload_note',
        'ludy_projects.portal_document_request.filename',
        'ludy_projects.portal_document_request.uploader_name',
        'ludy_projects.project_change_order.title',
        'ludy_projects.project_change_order.description',
        'ludy_projects.project_change_order.decision_note',
        'ludy_projects.project_change_order.decided_by_name',
        'ludy_projects.project_handover_pack.snapshot_json',
        'ludy_projects.project_handover_pack.client_summary_md',
        'ludy_projects.project_handover_pack.retro_what_went_well',
        'ludy_projects.project_handover_pack.retro_what_to_improve',
        'ludy_projects.project_handover_pack.retro_action_items',
        'ludy_projects.portal_feedback.author_name',
        'ludy_projects.portal_feedback.body',
        'ludy_projects.portal_feedback.reply_body',
        'ludy_projects.portal_feedback.resolution_note',
        'ludy_projects.portal_link.label',
        'ludy_projects.portal_link.brand_name',
        'ludy_projects.portal_link.allowed_emails',
        'ludy_projects.portal_notification.recipient_masked',
        'ludy_projects.portal_notification.subject',
        'ludy_projects.portal_notification.body_text',
        'ludy_projects.portal_notification.zns_params_json',
        'ludy_projects.portal_otp.email',
        'ludy_projects.portal_task.client_title',
        'ludy_projects.portal_task.client_summary',
        'ludy_projects.portal_update.title',
        'ludy_projects.portal_update.body_md',
        'ludy_projects.portal_zns_consent.phone_last3',
        'ludy_projects.project.name',
        'ludy_projects.project.description',
        'ludy_projects.project.template_tasks',
        'ludy_projects.sop_playbook.name',
        'ludy_projects.sop_playbook.steps',
        'ludy_projects.sop_playbook.schedule_config',
        'ludy_projects.sop_playbook_run.run_key',
        'ludy_projects.project_intake_form.title',
        'ludy_projects.project_intake_form.description',
        'ludy_projects.project_intake_form.custom_questions',
        'ludy_projects.project_automation_rule.name',
        'ludy_projects.project_automation_rule.description',
        'ludy_projects.project_automation_proposal.title',
        'ludy_projects.project_automation_proposal.reason',
        'ludy_projects.project_automation_proposal.payload',
        'ludy_projects.project_automation_proposal.decision_note',
        'ludy_projects.project_column.name',
        'ludy_projects.project_comms_channel.name',
        'ludy_projects.project_comms_channel.description',
        'ludy_projects.project_comms_thread.title',
        'ludy_projects.project_comms_message.body',
        'ludy_projects.project_comms_message.search',
        'ludy_projects.project_comms_message.poll',
        'ludy_projects.project_comms_message.checkin',
        'ludy_projects.project_comms_attachment.filename',
        'ludy_projects.project_custom_field.name',
        'ludy_projects.project_custom_field.options',
        'ludy_projects.project_meta_field.label',
        'ludy_projects.project_meta_field.options_json',
        'ludy_projects.project_meta_field_value.value_text',
        'ludy_projects.project_cycle.name',
        'ludy_projects.project_cycle.goal',
        'ludy_projects.project_issue_template.name',
        'ludy_projects.project_issue_template.title_prefix',
        'ludy_projects.project_issue_template.body_template',
        'ludy_projects.project_label.name',
        'ludy_projects.project_label.description',
        'ludy_projects.project_milestone.name',
        'ludy_projects.project_milestone.description',
        'ludy_projects.project_milestone.invoice_ref',
        'ludy_projects.project_goal.title',
        'ludy_projects.project_goal.description',
        'ludy_projects.project_goal.last_checkin_note',
        'ludy_projects.project_saved_view.name',
        'ludy_projects.project_saved_view.filters',
        'ludy_projects.project_task_field_value.text_value',
        'ludy_projects.task_attachment.filename',
        'ludy_projects.roadmap_board.title',
        'ludy_projects.roadmap_board.description',
        'ludy_projects.roadmap_item.public_title',
        'ludy_projects.roadmap_item.public_summary',
        'ludy_projects.roadmap_item.submitter_display_name',
        'ludy_projects.roadmap_signal.account_label',
        'ludy_projects.roadmap_signal.quote_excerpt',
        'ludy_projects.roadmap_announcement.title',
        'ludy_projects.roadmap_announcement.body_md',
        'ludy_projects.roadmap_otp.email',
        'ludy_projects.roadmap_subscriber.email_sealed',
        'ludy_projects.time_entry.note',
        'ludy_projects.time_entry.invoice_ref',
        'ludy_projects.time_entry.rejection_note',
        'ludy_projects.project_expense.title',
        'ludy_projects.project_expense.vendor_name',
        'ludy_projects.project_expense.note',
        'ludy_projects.project_expense.invoice_ref',
        'ludy_projects.project_handover_pack.snapshot_json',
        'ludy_projects.project_handover_pack.client_summary_md',
        'ludy_projects.project_handover_pack.retro_what_went_well',
        'ludy_projects.project_handover_pack.retro_what_to_improve',
        'ludy_projects.project_handover_pack.retro_action_items',
        'ludy_projects.project_triage_item.title',
        'ludy_projects.project_triage_item.description',
        'ludy_projects.project_triage_item.decline_reason',
        'ludy_projects.project_triage_item.custom_answers',
        'ludy_projects.github_task_link.external_title',
        'ludy_projects.github_task_link.author_login',
        'ludy_projects.github_webhook_notice.body',
        'ludy_projects.github_webhook_pending.body',
      ]),
    );
    for (const key of personal) {
      if (
        key === 'ludy_projects.roadmap_otp.email' ||
        key === 'ludy_projects.roadmap_subscriber.email_sealed' ||
        key === 'ludy_projects.portal_otp.email'
      ) {
        expect(entries[key]).toMatchObject({ kind: 'email', handling: 'erase', machinery: true });
      } else if (key === 'ludy_projects.portal_link.allowed_emails') {
        expect(entries[key]).toMatchObject({ kind: 'email_list', handling: 'erase' });
      } else if (
        key === 'ludy_projects.project_comms_message.search' ||
        key === 'ludy_projects.portal_notification.recipient_masked' ||
        key === 'ludy_projects.portal_zns_consent.phone_last3'
      ) {
        expect(entries[key]).toMatchObject({ kind: 'other', handling: 'erase' });
      } else if (
        key === 'ludy_projects.project_handovers.signed_by_client_name' ||
        key === 'ludy_projects.project_rfi_submittal_entry.body' ||
        key === 'ludy_projects.project_rfi_submittal_entry.external_actor_name'
      ) {
        expect(entries[key]).toMatchObject({ kind: 'free_text', handling: 'keep_record' });
      } else {
        expect(entries[key]).toMatchObject({ kind: 'free_text', handling: 'erase' });
      }
    }
    expect(entries['ludy_projects.portal_csat_rating.submitter_email_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.portal_feedback.submitter_email_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.portal_notification.recipient_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.portal_zns_consent.phone_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.portal_otp.email_hash']).toMatchObject({ kind: 'other', handling: 'hashed', machinery: true });
    expect(entries['ludy_projects.roadmap_vote.voter_email_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.roadmap_subscriber.mail_hash']).toMatchObject({ kind: 'other', handling: 'hashed', machinery: true });
    expect(entries['ludy_projects.project_work_order.token_hash']).toMatchObject({ kind: 'other', handling: 'hashed', machinery: true });
    expect(entries['ludy_projects.project_work_order_submission.ip_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.project_work_order_attachment.uploader_ip_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    expect(entries['ludy_projects.project_rfi_submittal_entry.external_actor_email_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
  });
});

describe('personal-data registry: sign (#3323)', () => {
  const personal = Object.entries(signManifest.tables.ludy_sign).flatMap(([table, cols]) =>
    Object.entries(cols as Record<string, string>)
      .filter(([, cls]) => cls === 'pii' || cls === 'contact' || cls === 'national_id' || cls === 'payment' || cls === 'sensitive')
      .map(([column]) => `ludy_sign.${table}.${column}`),
  );

  it('scans ludy_sign and registers every personal-data and hashed column', () => {
    expect(PERSONAL_DATA_SCHEMAS).toContain('ludy_sign');
    expect(personal).toEqual(
      expect.arrayContaining([
        'ludy_sign.signer.name',
        'ludy_sign.signer.email',
        'ludy_sign.signer.phone',
        'ludy_sign.signing_otp.email',
        'ludy_sign.signing_event.actor_label',
      ]),
    );
    const nonToken = personal.filter((key) => key !== 'ludy_sign.signing_token.token_sha256' && key !== 'ludy_sign.signing_otp.otp_sha256');
    expect(nonToken.filter((key) => !(key in PERSONAL_DATA_COLUMNS) && !(key in PERSONAL_DATA_PENDING))).toEqual([]);
    expect(entries['ludy_sign.signing_otp.email']).toMatchObject({ kind: 'email', handling: 'erase', machinery: true });
    expect(entries['ludy_sign.signer.email']).toMatchObject({ kind: 'email', handling: 'keep_record' });
    expect(entries['ludy_sign.signer.phone']).toMatchObject({ kind: 'phone', handling: 'keep_record' });
    expect(entries['ludy_sign.signer.email']?.reason).toContain('unsealed envelope is erased');
  });
});

describe('personal-data registry: conversations (#3669)', () => {
  it('keeps conversation_identity name and external id as keep_record and shares personalDataProbe with kernel-contract', () => {
    expect(entries['ludy_kernel.conversation_identity.display_name']).toMatchObject({ kind: 'name', handling: 'keep_record' });
    expect(entries['ludy_kernel.conversation_identity.external_user_id']).toMatchObject({ kind: 'email', handling: 'keep_record' });
    expect(personalDataProbe).toBe(contractPersonalDataProbe);
    expect(contractPersonalDataProbe('  Alice@Example.TEST  ')).toEqual({ kind: 'email', email: 'alice@example.test' });
    expect(contractPersonalDataProbe('+84 912 345 678')).toEqual({ kind: 'digits', digits: '84912345678' });
    expect(contractPersonalDataProbe('ab')).toBeNull();
  });
});

// The three finance columns the manifest classes pii and the registry lacked (#6648): each has a handling and a reason, and none is erased (no tenant role may update or delete a notice, and a rule hash cannot be matched to a person).
describe('personal-data registry: e-invoice notice text, late reason and account-rule hash (#6648)', () => {
  const keys = ['ludy_finance.einvoice_notice.correct_text', 'ludy_finance.einvoice_draft.late_reason', 'ludy_finance.bank_account_rule.key_hash'] as const;

  it('registers each column with a handling and a reason', () => {
    expect(entries['ludy_finance.einvoice_notice.correct_text']).toMatchObject({ kind: 'free_text', handling: 'keep_legal' });
    expect(entries['ludy_finance.einvoice_draft.late_reason']).toMatchObject({ kind: 'free_text', handling: 'keep_legal' });
    expect(entries['ludy_finance.bank_account_rule.key_hash']).toMatchObject({ kind: 'other', handling: 'hashed' });
    for (const key of keys) expect((entries[key] as PersonalDataColumn).reason.length, key).toBeGreaterThan(40);
  });

  it('agrees with the finance manifest, which classes all three as pii', () => {
    const tables = financeManifest.tables.ludy_finance;
    expect(tables.einvoice_notice.correct_text).toBe('pii');
    expect(tables.einvoice_draft.late_reason).toBe('pii');
    expect(tables.bank_account_rule.key_hash).toBe('pii');
  });

  it('erases none of them: a handling that cannot be erased is never `erase`', () => {
    for (const key of keys) expect((entries[key] as PersonalDataColumn).handling, key).not.toBe('erase');
  });
});

describe('personal-data registry: buyer identity CCCD (#3682)', () => {
  it('registers national_id kind and maps einvoice_draft.buyer_identity as national_id with keep_legal', () => {
    expect(PERSONAL_DATA_KINDS).toContain('national_id');
    expect(entries['ludy_finance.einvoice_draft.buyer_identity']).toMatchObject({ kind: 'national_id', handling: 'keep_legal' });
    expect(financeManifest.tables.ludy_finance.einvoice_draft.buyer_identity).toBe('national_id');
    expect(personalDataProbe('0790-9200-0111')).toEqual({ kind: 'digits', digits: '079092000111' });
  });

  it('registers portal_invoice_row.buyer_name as name/keep_legal with pii in finance manifest (#2151)', () => {
    expect(entries['ludy_finance.portal_invoice_row.buyer_name']).toMatchObject({ kind: 'name', handling: 'keep_legal' });
    expect(financeManifest.tables.ludy_finance.portal_invoice_row.buyer_name).toBe('pii');
  });

  it('registers import_batch.filename as free_text/erase with pii in crm manifest (#2256)', () => {
    expect(entries['ludy_crm.import_batch.filename']).toMatchObject({ kind: 'free_text', handling: 'erase' });
    expect(crmManifest.tables.ludy_crm.import_batch.filename).toBe('pii');
  });
});
