// The personal-data registry (issue #923, PDPL: Law 91/2025 and Decree 356/2025, plan §7.9 deletion map): every column
// of a tenant schema that holds data about a person, and what an erasure request does to it. The finder and the erase
// command (kernel.personal_data.*) work from this list only. An invariant test
// (apps/kernel/test/invariant/personal-data.db.test.ts) compares it with the database catalog: a column whose name looks
// like personal data (an email, a phone, an address, a tax code, a person's name, a recipient) must be listed here,
// and every listed column must exist, so a new column cannot slip past an erasure unclassified.
//
// handling:
// - erase: cleared (set to null, or the person's entry removed from a list) when the person asks.
// - keep_legal: kept, because accounting or tax law requires it (Accounting Law 88/2015, Art. 41: at least 10 years);
//   the erasure reports it with its reason.
// - keep_org: the tenant's own identity (the business, not a person), kept while the org exists.
// - keep_record: part of an append-only record (an invite, a client's review feedback) that the erase command cannot
//   change; it goes with the org (offboarding), and crypto-shredding (ADR-0017) is the later answer.
// - hashed: a keyed hash, not the value; kept so a suppression still holds after the address itself is gone.
// - not_personal: the name matches the pattern but the column holds no data about a person.
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole, VyActivitySubjectType } from '@ludy/db';
import { lockVyActivityParent } from './vy-activity.ts';
import {
  AGENT_PLAYBOOK_INSTRUCTIONS_MAX,
  AGENT_PLAYBOOK_TITLE_MAX,
  bankAccountRuleKey,
  CASH_FORECAST_ITEM_LABEL_MAX,
  CRM_ACTIVITY_ATTENDEE_NAME_MAX,
  CRM_ACTIVITY_ATTENDEE_ROLE_MAX,
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  DY_BUNDLE_ERASED_SOURCE_ID,
  DY_BUNDLE_SENTINEL_ITEMS_JSON,
  dyBundlePartyEraseAdvisoryKey,
  isScrubbedDyBundleItems,
  RECURRING_EXPENSE_TEMPLATE_LABEL_MAX,
  FOLLOWUP_MAIL_SOURCE,
  TRACKER_ALERT_MAIL_SOURCE,
  NOTE_BODY_MAX,
  NOTE_COMMENT_BODY_MAX,
  NOTE_COMMENT_SECTION_HEADING_MAX,
  NOTE_SOP_SIGNOFF_NOTE_MAX,
  NOTE_TEMPLATE_NAME_MAX,
  NOTE_TITLE_MAX,
  NOTEBOOK_NAME_MAX,
  NOTEBOOK_STACK_MAX,
  SOP_ONBOARDING_PACK_DESC_MAX,
  SOP_ONBOARDING_PACK_ROLE_MAX,
  SOP_ONBOARDING_PACK_TITLE_MAX,
  PROJECT_AUTOMATION_DECISION_NOTE_MAX,
  PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX,
  PROJECT_AUTOMATION_REASON_MAX,
  PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX,
  PROJECT_AUTOMATION_RULE_NAME_MAX,
  PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX,
  PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX,
  PROJECT_CHANGE_ORDER_DESCRIPTION_MAX,
  PROJECT_CHANGE_ORDER_TITLE_MAX,
  PROJECT_WORK_ORDER_DECISION_NOTE_MAX,
  PROJECT_WORK_ORDER_DELIVERY_NOTE_MAX,
  PROJECT_WORK_ORDER_FILENAME_MAX,
  PROJECT_WORK_ORDER_INVOICE_REF_MAX,
  PROJECT_WORK_ORDER_SCOPE_MD_MAX,
  PROJECT_WORK_ORDER_SUBMITTER_NAME_MAX,
  PROJECT_WORK_ORDER_TITLE_MAX,
  PROJECT_WORK_ORDER_VENDOR_CONTACT_MAX,
  PROJECT_WORK_ORDER_VENDOR_NAME_MAX,
  PROJECT_WORK_ORDER_VENDOR_TAX_CODE_MAX,
  PROJECT_CASH_ADVANCE_NOTE_MAX,
  PROJECT_CASH_ADVANCE_PURPOSE_MAX,
  PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX,
  PROJECT_CASH_ADVANCE_SETTLEMENT_NOTE_MAX,
  PROJECT_BUDGET_LINE_NAME_MAX,
  PROJECT_BUDGET_LINE_NOTE_MAX,
  PROJECT_PROOF_AUTHOR_NAME_MAX,
  PROJECT_PROOF_DECISION_NOTE_MAX,
  PROJECT_PROOF_DESCRIPTION_MAX,
  PROJECT_PROOF_PIN_BODY_MAX,
  PROJECT_PROOF_REVISION_FILENAME_MAX,
  PROJECT_PROOF_REVISION_NOTES_MAX,
  PROJECT_PROOF_TITLE_MAX,
  PROJECT_SITE_LOG_BLOCKERS_MAX,
  PROJECT_SITE_LOG_PHOTO_CAPTION_MAX,
  PROJECT_SITE_LOG_PHOTO_FILENAME_MAX,
  PROJECT_SITE_LOG_SAFETY_NOTES_MAX,
  PROJECT_SITE_LOG_SUMMARY_MAX,
  PROJECT_SITE_LOG_TITLE_MAX,
  PROJECT_SITE_LOG_WORK_COMPLETED_MAX,
  PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX,
  PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX,
  PROJECT_SUBCONTRACT_TITLE_MAX,
  PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX,
  PROJECT_SUBCONTRACT_VENDOR_NAME_MAX,
  PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX,
  PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX,
  PROJECT_MATERIAL_RECEIPT_NOTES_MAX,
  PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX,
  PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX,
  PROJECT_PUNCH_ITEM_DESCRIPTION_MAX,
  PROJECT_PUNCH_ITEM_LOCATION_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX,
  PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX,
  PROJECT_PUNCH_ITEM_TITLE_MAX,
  PROJECT_HANDOVER_CLIENT_CONTACT_MAX,
  PROJECT_HANDOVER_CLIENT_NAME_MAX,
  PROJECT_HANDOVER_SCOPE_SUMMARY_MAX,
  PROJECT_HANDOVER_TITLE_MAX,
  PROJECT_DRAWING_DESCRIPTION_MAX,
  PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX,
  PROJECT_DRAWING_REVISION_FILENAME_MAX,
  PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX,
  PROJECT_DRAWING_TITLE_MAX,
  PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX,
  PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX,
  PROJECT_RFI_SUBMITTAL_LOCATION_MAX,
  PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX,
  PROJECT_RFI_SUBMITTAL_TITLE_MAX,
  PROJECT_EQUIPMENT_ASSET_NAME_MAX,
  PROJECT_EQUIPMENT_ASSET_NOTES_MAX,
  PROJECT_EQUIPMENT_ASSET_SERIAL_MAX,
  PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX,
  PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX,
  PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX,
  PROJECT_SNAG_DESCRIPTION_MAX,
  PROJECT_SNAG_LOCATION_MAX,
  PROJECT_SNAG_PHOTO_FILENAME_MAX,
  PROJECT_SNAG_REPORTER_CONTACT_MAX,
  PROJECT_SNAG_REPORTER_NAME_MAX,
  PROJECT_SNAG_RESOLUTION_NOTE_MAX,
  PROJECT_SNAG_TITLE_MAX,
  PROJECT_WARRANTY_NOTE_MAX,
  PROJECT_WARRANTY_SCOPE_MD_MAX,
  PROJECT_WARRANTY_TITLE_MAX,
  PROJECT_MATERIAL_ITEM_NAME_MAX,
  PROJECT_MATERIAL_NOTE_MAX,
  PROJECT_MATERIAL_RETURN_NOTE_MAX,
  PROJECT_COLUMN_NAME_MAX,
  CRM_CUSTOM_FIELD_NAME_MAX,
  CRM_CUSTOM_FIELD_TEXT_MAX,
  PROJECT_CUSTOM_FIELD_NAME_MAX,
  PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES,
  PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX,
  PROJECT_CUSTOM_FIELD_TEXT_MAX,
  PROJECT_META_FIELD_LABEL_MAX,
  PROJECT_META_FIELD_TEXT_MAX,
  PROJECT_CYCLE_GOAL_MAX,
  PROJECT_CYCLE_NAME_MAX,
  PROJECT_DESCRIPTION_MAX,
  PROJECT_EXPENSE_INVOICE_REF_MAX,
  PROJECT_EXPENSE_NOTE_MAX,
  PROJECT_EXPENSE_TITLE_MAX,
  PROJECT_EXPENSE_VENDOR_MAX,
  PROJECT_GOAL_CHECKIN_NOTE_MAX,
  PROJECT_GOAL_DESCRIPTION_MAX,
  PROJECT_GOAL_TITLE_MAX,
  PROJECT_HANDOVER_PACK_ACTION_OWNER_MAX,
  PROJECT_HANDOVER_PACK_ACTION_TITLE_MAX,
  PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX,
  PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX,
  PROJECT_ISSUE_TEMPLATE_BODY_MAX,
  PROJECT_ISSUE_TEMPLATE_NAME_MAX,
  PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX,
  PROJECT_LABEL_DESCRIPTION_MAX,
  PROJECT_LABEL_NAME_MAX,
  PROJECT_MILESTONE_DESCRIPTION_MAX,
  PROJECT_MILESTONE_INVOICE_REF_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_NAME_MAX,
  PROJECT_PORTAL_BRAND_NAME_MAX,
  PROJECT_PORTAL_CSAT_AUTHOR_MAX,
  PROJECT_PORTAL_CSAT_NOTE_MAX,
  PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX,
  PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX,
  PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX,
  PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX,
  PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX,
  PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX,
  PROJECT_PORTAL_FEEDBACK_BODY_MAX,
  PROJECT_PORTAL_FEEDBACK_RESOLUTION_NOTE_MAX,
  PROJECT_PORTAL_LABEL_MAX,
  PROJECT_PORTAL_TASK_SUMMARY_MAX,
  PROJECT_PORTAL_TASK_TITLE_MAX,
  PROJECT_PORTAL_UPDATE_BODY_MAX,
  PROJECT_PORTAL_UPDATE_TITLE_MAX,
  SOP_PLAYBOOK_NAME_MAX,
  SOP_PLAYBOOK_RUN_KEY_MAX,
  SOP_PLAYBOOK_SCHEDULE_CONFIG_MAX_BYTES,
  SOP_PLAYBOOK_STEP_CHECKLIST_ITEM_MAX,
  SOP_PLAYBOOK_STEP_DESCRIPTION_MAX,
  SOP_PLAYBOOK_STEP_TITLE_MAX,
  PORTAL_NOTIFICATION_BODY_MAX,
  PORTAL_NOTIFICATION_MAIL_SOURCE,
  PORTAL_NOTIFICATION_SUBJECT_MAX,
  PORTAL_OTP_MAIL_SOURCE,
  normalizeVietnamZnsPhone,
  PROJECT_SAVED_VIEW_FILTERS_MAX_BYTES,
  PROJECT_SAVED_VIEW_NAME_MAX,
  PROJECT_TASK_TITLE_MAX,
  PROJECT_TEMPLATE_TASK_DESCRIPTION_MAX,
  PROJECT_TIME_INVOICE_REF_MAX,
  PROJECT_TIME_NOTE_MAX,
  PROJECT_TIME_REJECTION_NOTE_MAX,
  PROJECT_WEEKLY_STATUS_MAIL_SOURCE,
  ROADMAP_ANNOUNCEMENT_BODY_MAX,
  ROADMAP_ANNOUNCEMENT_TITLE_MAX,
  ROADMAP_DESCRIPTION_MAX,
  ROADMAP_ITEM_SUMMARY_MAX,
  ROADMAP_ITEM_TITLE_MAX,
  ROADMAP_SHIPPED_MAIL_SOURCE,
  ROADMAP_SIGNAL_ACCOUNT_LABEL_MAX,
  ROADMAP_SIGNAL_QUOTE_EXCERPT_MAX,
  ROADMAP_TITLE_MAX,
  zPersonalDataQuery,
  personalDataProbe,
  type Probe,
  type PersonalDataErasure,
  type PersonalDataNotice,
  type PersonalDataReadCount,
  type PersonalDataResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type QueryContext } from '@ludy/kernel-runtime';
import { computeMeetingMinutesVersion, parseMeetingActionPairs } from './dy-bundle-snapshot.ts';
import { mailAddressHash } from './mail.ts';
import { memberProfiles } from './profiles.ts';
import { znsPhoneHashInput } from './zns-consent.ts';
import { EXPORT_FORMAT, EXPORT_RETENTION_MAX_DAYS, MAIL_SOURCES_LEFT_OUT } from './offboarding.ts';

export { personalDataProbe, type Probe };

const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const OWNERS: readonly MemberRole[] = ['owner'];

export const PERSONAL_DATA_HANDLINGS = ['erase', 'keep_legal', 'keep_org', 'keep_record', 'hashed', 'not_personal'] as const;
export type PersonalDataHandling = (typeof PERSONAL_DATA_HANDLINGS)[number];

// What a value is, for the finder: which columns a searched email, phone or code is compared with. free_text: words
// among which a value may be written (a note's body, an activity line, a comment, a description; #1678, #1948), matched
// by freeTextMatch below.
// account_number: a bank account number kept as its digits (6 to 20), compared with a searched code of digits (#2402).
// national_id: a person's national ID (CCCD, 12 digits) matched by digits (#3682); ASCII letters stay significant so alphanumeric IDs (passports) do not match digit probes.
export const PERSONAL_DATA_KINDS = ['email', 'phone', 'address', 'name', 'tax_code', 'email_list', 'free_text', 'account_number', 'national_id', 'other'] as const;
export type PersonalDataKind = (typeof PERSONAL_DATA_KINDS)[number];

// The handlings of personal data held in the org's own tables: what the finder reports and an erasure reads.
const SEARCHABLE_HANDLINGS = ['erase', 'keep_legal', 'keep_org', 'keep_record'] as const;
type SearchableHandling = (typeof SEARCHABLE_HANDLINGS)[number];
const searchable = (handling: PersonalDataHandling): handling is SearchableHandling => (SEARCHABLE_HANDLINGS as readonly string[]).includes(handling);

export interface PersonalDataColumn {
  kind: PersonalDataKind;
  handling: PersonalDataHandling;
  reason: string;
  // A row whose boolean column `when` is true is handled as this says instead (the org's default legal entity is the
  // business itself; the other entities are the businesses and households it keeps books for).
  override?: { when: string; handling: SearchableHandling; reason: string };
  // Private items (ADR-0037): the finder lists a row only when it is shared ('unless_shared': its visibility is 'org'),
  // or never ('always'); private ones are counted per author through ludy_notes.private_matches instead, with no text.
  privateRows?: 'unless_shared' | 'always';
  // A machinery table closed to ludy_tenant (such as ludy_sign.signing_otp): findPersonalData skips direct SELECT,
  // while erase invokes the table's narrow SECURITY DEFINER helper.
  machinery?: true;
  // A text[] column searched as its items joined by a space, as ludy_notes.private_matches reads a note's tags.
  list?: true;
  // A jsonb array of { text, done } steps searched by joining each step's text, keeping adjacent numbers separate.
  jsonbSteps?: true;
}

// Keyed by schema.table.column.
export const PERSONAL_DATA_COLUMNS = {
  // Parties: suppliers, customers and other counterparties, people among them.
  'ludy_kernel.party.name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: 'The legal name of a party on recorded invoices and vouchers is part of the accounting records; a party with no document is erased',
  },
  'ludy_kernel.party.tax_code': {
    kind: 'tax_code',
    handling: 'keep_legal',
    reason: 'The tax code of a party on recorded invoices and vouchers is part of the accounting records; a party with no document is erased',
  },
  'ludy_kernel.party.email': { kind: 'email', handling: 'erase', reason: 'Contact detail, not part of the books' },
  'ludy_kernel.party.email_trust': { kind: 'other', handling: 'not_personal', reason: 'Trust provenance mark (unverified or null) for party.email; holds no personal data and is cleared when party.email is erased' },
  'ludy_kernel.party.email_source_conversation_id': { kind: 'other', handling: 'not_personal', reason: 'Internal UUID of the conversation that supplied an unverified party.email; holds no personal data and is cleared on erasure or conversation deletion' },
  'ludy_kernel.party.phone': { kind: 'phone', handling: 'erase', reason: 'Contact detail, not part of the books' },
  'ludy_kernel.party.phone_trust': { kind: 'other', handling: 'not_personal', reason: 'Trust provenance mark (unverified or null) for party.phone; holds no personal data and is cleared when party.phone is erased' },
  'ludy_kernel.party.phone_source_conversation_id': { kind: 'other', handling: 'not_personal', reason: 'Internal UUID of the conversation that supplied an unverified party.phone; holds no personal data and is cleared on erasure or conversation deletion' },
  'ludy_kernel.contact_point.value_norm': {
    kind: 'email',
    handling: 'erase',
    reason: 'Contact point address; cleared on PDPL erasure while keeping the keyed suppression hash in mail_suppression',
  },
  // Zalo OA share-info card Decree 13 consent and pending contact suggestion (#8183): deleted whole (shared values and consent record) on erasure.
  'ludy_kernel.contact_share_consent.pending_phone': {
    kind: 'phone',
    handling: 'erase',
    reason: 'Phone number shared via Zalo OA share-info card pending confirmation; deleted with its consent record on contact erasure',
  },
  'ludy_kernel.contact_share_consent.pending_name': {
    kind: 'name',
    handling: 'erase',
    reason: 'Name shared via Zalo OA share-info card pending confirmation; deleted with its consent record on contact erasure',
  },
  'ludy_kernel.contact_share_consent.pending_address': {
    kind: 'address',
    handling: 'erase',
    reason: 'Address shared via Zalo OA share-info card pending confirmation; deleted with its consent record on contact erasure',
  },
  'ludy_kernel.contact_share_consent.pending_phone_status': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Closed workflow state (none, pending, accepted, dismissed) for a suggested phone change; holds no phone number',
  },
  'ludy_email.subscription.operator_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional operator note on an email subscription; cleared on PDPL erasure of the contact or any person mentioned in the note',
  },
  // A visitor's booking on a public booking page (#1318).
  'ludy_crm.booking.visitor_name': { kind: 'name', handling: 'erase', reason: 'The name a visitor gave when booking a meeting' },
  'ludy_crm.booking.email': { kind: 'email', handling: 'erase', reason: 'The address a visitor gave when booking a meeting' },
  'ludy_crm.booking.phone': { kind: 'phone', handling: 'erase', reason: 'The number a visitor gave when booking a meeting' },
  'ludy_crm.booking.note': { kind: 'other', handling: 'erase', reason: 'Free text a visitor wrote when booking a meeting, which may name or describe them' },
  // Dy's words before a booking (#6512): written from the contact's deals and quote, so they may name the contact or a deal of theirs.
  'ludy_crm.booking.prep_summary': { kind: 'other', handling: 'erase', reason: "Dy's summary before a booking, written from the contact's deals and quote, which may name them" },
  'ludy_crm.booking.prep_points': { kind: 'other', handling: 'erase', reason: "Dy's points to raise before a booking, written from the contact's deals and quote, which may name them" },
  // A visitor's registration on a group class or workshop session (#12628, Wave H2).
  'ludy_crm.group_session_registration.visitor_name': { kind: 'name', handling: 'erase', reason: 'The name a visitor gave when registering for a group session' },
  'ludy_crm.group_session_registration.email': { kind: 'email', handling: 'erase', reason: 'The email address a visitor gave when registering for a group session' },
  'ludy_crm.group_session_registration.phone': { kind: 'phone', handling: 'erase', reason: 'The phone number a visitor gave when registering for a group session' },
  'ludy_crm.group_session_registration.note': { kind: 'other', handling: 'erase', reason: 'Free text a visitor wrote when registering for a group session, which may name or describe them' },
  // Manual CRM activity logs (#9550): free text and attendee lists on meetings, calls, and deal notes, scrubbed for an erased person and redacted on free-text match.
  'ludy_crm.activity_log.title': { kind: 'free_text', handling: 'erase', reason: 'Title of a CRM activity log entry, which may name or describe a person; cleared for an erased person contact and redacted in place on free-text match' },
  'ludy_crm.activity_log.attendees': { kind: 'free_text', handling: 'erase', reason: 'Attendee names and roles on a CRM activity log entry, which may name a person; cleared for an erased person contact and redacted in place on free-text match' },
  'ludy_crm.activity_log.summary': { kind: 'free_text', handling: 'erase', reason: 'Summary text on a CRM activity log entry, which may quote a person; cleared for an erased person contact and redacted in place on free-text match' },
  'ludy_crm.activity_log.next_step_text': { kind: 'free_text', handling: 'erase', reason: 'Follow-up next step text on a CRM activity log entry, which may quote a person; cleared for an erased person contact and redacted in place on free-text match' },
  'ludy_crm.dy_action_bundle.items': {
    kind: 'free_text',
    handling: 'erase',
    reason: "Pre-staged Dy action bundle items (deal note, reply draft, proposed task), which may name a person or carry personal details: cleared on contact erasure or redacted on text match (#9313)",
  },
  // Wake-driven Dy pre-meeting brief drafts (#9751): summary, talking points, and structured facts snapshot may name a person; cleared for erased persons or redacted on free-text match.
  'ludy_crm.pre_meeting_brief.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Summary text of a wake-driven Dy pre-meeting brief draft that may name a person; cleared on contact erasure or redacted on free-text match (#9751)',
  },
  'ludy_crm.pre_meeting_brief.points': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Talking points array of a wake-driven Dy pre-meeting brief draft that may name a person; cleared on contact erasure or redacted on free-text match (#9751)',
  },
  'ludy_crm.pre_meeting_brief.facts': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Structured deal/activity facts snapshot of a wake-driven Dy pre-meeting brief draft that may name a person; cleared on contact erasure or redacted on free-text match (#9751)',
  },
  // Partner pitch deck & company profile 3-column verifiable dossiers (#9552): uploaded filename and extracted/verified/gap JSON blobs may quote a person or contact details; cleared for an erased person or on free-text match.
  'ludy_crm.company_dossier.source_filename': { kind: 'free_text', handling: 'erase', reason: 'Uploaded filename of a CRM partner dossier, which may name a person; cleared for an erased person contact and redacted in place on free-text match' },
  'ludy_crm.company_dossier.deck_claims': { kind: 'free_text', handling: 'erase', reason: 'Self-reported deck claims extracted from a partner pitch deck, which may quote a person; cleared for an erased person contact or on free-text match' },
  'ludy_crm.company_dossier.public_verified': { kind: 'free_text', handling: 'erase', reason: 'Publicly verified facts and MCP-attached research on a partner dossier, which may quote a person; cleared for an erased person contact or on free-text match' },
  'ludy_crm.company_dossier.unverified_and_questions': { kind: 'free_text', handling: 'erase', reason: 'Unverified gaps and meeting questions on a partner dossier, which may quote a person; cleared for an erased person contact or on free-text match' },
  // Per-phone monthly Zalo ZNS ceiling (#8197): org-scoped keyed hash only, never raw phone numbers.
  'ludy_crm.booking_zns_send.phone_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed hash of the normalized Vietnam ZNS mobile number (ludy_kernel.mail_address_hash) for the per-phone monthly ZNS ceiling; never stores the raw phone number',
  },
  // Proven customer Zalo ZNS notice consent (#8178): org-scoped keyed hash binding consent to the verified phone, never raw phone numbers.
  'ludy_crm.party_zns_consent.phone_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed hash of the normalized Vietnam ZNS mobile number (ludy_kernel.mail_address_hash) binding proven customer Zalo notice consent to the verified phone; never stores the raw phone number',
  },
  // WhatsApp Business outbound template sends and PDPL consent (#9795): org-scoped keyed hashes only, never raw phone numbers.
  'ludy_crm.party_whatsapp_consent.phone_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed hash of the normalized WhatsApp phone number (ludy_kernel.mail_address_hash) binding proven PDPL opt-in consent and opt-out suppression; never stores the raw phone number (#9795)',
  },
  'ludy_crm.whatsapp_template_send.phone_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed hash of the normalized WhatsApp phone number (ludy_kernel.mail_address_hash) for the per-phone monthly WhatsApp template ceiling; never stores the raw phone number (#9795)',
  },
  'ludy_crm.whatsapp_template.display_name': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Admin-configured label for a fixed server-owned WhatsApp Business outbound template (not a person name) (#9795)',
  },
  // CRM Target Account & Contact Lifecycle Stage free-text notes (#9551 Slice 2): cleared for erased persons and mention-redacted when referencing a person's contact details.
  'ludy_crm.party_profile.target_notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Free-text notes on a contact or target account profile that may name or hold contact details of a person (#9551)',
  },
  // Customer Birthday Perks (#12846, Wave I2): optional birth month/day/year on ludy_crm.party_profile and birthday due_on on ludy_crm.lifecycle_reminder; cleared on PDPL erasure of the person contact.
  'ludy_crm.party_profile.birth_month': {
    kind: 'other',
    handling: 'erase',
    reason: 'Optional customer birth month recorded for birthday perks; cleared on PDPL erasure of the person contact (#12846)',
  },
  'ludy_crm.party_profile.birth_day': {
    kind: 'other',
    handling: 'erase',
    reason: 'Optional customer birth day recorded for birthday perks; cleared on PDPL erasure of the person contact (#12846)',
  },
  'ludy_crm.party_profile.birth_year': {
    kind: 'other',
    handling: 'erase',
    reason: 'Optional customer birth year recorded for birthday perks; cleared on PDPL erasure of the person contact (#12846)',
  },
  'ludy_crm.lifecycle_reminder.due_on': {
    kind: 'other',
    handling: 'erase',
    reason: 'Birthday reminder due date on a customer lifecycle reminder row; cleared with cycle_key scrubbing on PDPL erasure of the person contact (#12846)',
  },
  // Customer loyalty manual VIP override reason (#12391, Wave F5): free text cleared for erased person contacts and mention-redacted on free-text match.
  'ludy_crm.party_loyalty.manual_override_reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional free-text reason recorded for a manual customer loyalty tier override; cleared on PDPL erasure of the person contact or redacted on free-text match (#12391)',
  },
  // Prepaid customer service pack custom name & internal notes (#12506, Wave G2): cleared/scrubbed for erased person contacts and mention-redacted on free-text match.
  'ludy_crm.customer_service_pack.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Custom package name on a customer prepaid service package that may name or identify a person; scrubbed on PDPL erasure of the person contact or redacted on free-text match (#12506)',
  },
  'ludy_crm.customer_service_pack.notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional staff free-text notes on a customer prepaid service package; cleared on PDPL erasure of the person contact or redacted on free-text match (#12506)',
  },
  // Digital gift cards & store credit wallets (#12629, Wave H3): recipient_label and note are cleared/redacted and public token revoked on PDPL erasure; ledger note is append-only keep_record.
  'ludy_crm.gift_card.recipient_label': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional recipient dedication label on a digital gift card or store credit wallet; cleared and public token revoked on PDPL erasure of the person contact or redacted on free-text match (#12629)',
  },
  'ludy_crm.gift_card.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal staff note on a digital gift card or store credit wallet; cleared on PDPL erasure of the person contact or redacted on free-text match (#12629)',
  },
  'ludy_crm.gift_card.void_reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal staff void reason on a digital gift card or store credit wallet; cleared on PDPL erasure of the person contact or redacted on free-text match (#12629)',
  },
  'ludy_crm.gift_card_ledger.note': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Optional internal note on an append-only gift card balance ledger entry; immutable accounting/balance audit trail removed with the org (#12629)',
  },
  // External collaborator (CTV / KOC) affiliate partners and append-only VND commission ledger (#12847, Wave I3).
  'ludy_crm.affiliate_partner.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal staff note on an affiliate partner record; cleared and partner paused on PDPL erasure of the person contact or redacted on free-text match (#12847)',
  },
  'ludy_crm.affiliate_partner.finance_handoff_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional finance handoff note on an affiliate partner record; cleared on PDPL erasure of the person contact or redacted on free-text match (#12847)',
  },
  'ludy_crm.affiliate_commission_ledger.note': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Optional internal note on an append-only affiliate commission ledger entry; immutable settlement audit trail removed with the org (#12847)',
  },
  'ludy_crm.affiliate_commission_ledger.finance_handoff_note': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Optional finance handoff note on an append-only affiliate commission ledger entry; immutable settlement audit trail removed with the org (#12847)',
  },
  'ludy_crm.affiliate_commission_ledger.payout_ref': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Payout reference recorded on an append-only affiliate commission settlement ledger entry; immutable settlement audit trail removed with the org (#12847)',
  },
  // Post-order and post-booking CSAT collector and verified testimonials (#12508, Wave G4): customer comment, optional public display name, and internal recovery note are scrubbed, unpublished, and token-revoked on PDPL erasure and redacted on free-text match.
  'ludy_crm.customer_feedback.comment': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Customer-submitted CSAT feedback comment; scrubbed and unpublished on PDPL erasure of the contact or redacted on free-text match (#12508)',
  },
  'ludy_crm.customer_feedback.display_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional customer-provided display name or initials on a CSAT testimonial; scrubbed and unpublished on PDPL erasure of the contact or redacted on free-text match (#12508)',
  },
  'ludy_crm.customer_feedback.recovery_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal staff recovery note on a 1-3 star CSAT alert; scrubbed on PDPL erasure of the contact or redacted on free-text match (#12508)',
  },
  // Sales Order returns, exchanges, and warranty claims (#12631, Wave H5): customer reason, evidence note, and staff resolution note are scrubbed on PDPL erasure and redacted on free-text match while retaining order/accounting links.
  'ludy_crm.order_return_claim.reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Customer-submitted reason on a sales order return, exchange, or warranty claim; scrubbed to [REDACTED] on PDPL erasure of the contact or redacted on free-text match (#12631)',
  },
  'ludy_crm.order_return_claim.evidence_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional customer evidence note on a sales order return, exchange, or warranty claim; cleared on PDPL erasure of the contact or redacted on free-text match (#12631)',
  },
  'ludy_crm.order_return_claim.resolution_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal staff resolution note on a sales order return, exchange, or warranty claim; cleared on PDPL erasure of the contact or redacted on free-text match (#12631)',
  },
  // CRM Contact & Company profile tags (#11198): free-text labels cleared for erased persons and matching tags removed on mention redaction.
  'ludy_crm.party_profile.tags': {
    kind: 'free_text',
    handling: 'erase',
    list: true,
    reason: 'Free-text tags on a contact or company profile that may name or hold contact details of a person (#11198)',
  },
  // CRM Custom Fields (#12122): field names, select option labels, and custom field values. Values of data_class = 'pii' on an erased person contact (or their deals) are deleted on erasure; matching free-text mentions are redacted in place.
  'ludy_crm.custom_field_definition.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A CRM custom field's label, which may mention a person: mentions are replaced with a redaction marker (#12122)",
  },
  'ludy_crm.custom_field_definition.options': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Select option labels stored on a CRM custom field, which may mention a person: matching option labels are replaced with a redaction marker (#12122)',
  },
  'ludy_crm.custom_field_value.text_value': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Custom field value stored on a CRM Contact, Company, or Deal: values for data_class = pii fields on an erased person (or their deals) are deleted, and matching free-text mentions are redacted (#12122)',
  },
  // CRM Recurring Retainers (#12304, Wave E2): free-text title, notes, cancel_reason, and Dy renewal check-in drafts that may name a person.
  'ludy_crm.retainer.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Recurring retainer title that may name a person: matching mentions are replaced with a redaction marker (#12304)',
  },
  'ludy_crm.retainer.notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Recurring retainer internal notes that may name or hold contact details of a person: cleared for an erased person and matching mentions are redacted (#12304)',
  },
  'ludy_crm.retainer.cancel_reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Recurring retainer cancellation reason that may name a person: cleared for an erased person and matching mentions are redacted (#12304)',
  },
  'ludy_crm.retainer_cycle.checkin_draft': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Dy renewal check-in draft stored on a retainer cycle that greets the customer by name: cleared for an erased person and matching mentions are redacted (#12304)',
  },
  // Per-rep Dy writing style optional sign-off (#9314): user-typed short sign-off line (<= 120 chars) that may hold a person's name, phone, or email.
  'ludy_crm.rep_style_profile.default_sign_off': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional per-rep default sign-off text in Dy writing style preferences that may hold a person name, phone, or email (#9314)',
  },
  // 2-Way Sales Rep Mailbox Sync (#13111, Wave J4): own-rep connection email/name and synced Contact/Deal email & proposal text.
  'ludy_crm.rep_mailbox_connection.mailbox_email': {
    kind: 'email',
    handling: 'keep_record',
    reason: "The sales rep's own connected Gmail or Microsoft 365 address (#13111): its own-member row policy hides it from other members, so generic erasure leaves active connections intact and reports the owner's own matching connection in kept; the member removes it via crm.rep_mailbox.disconnect, and member removal or org offboarding revokes and deletes it",
  },
  'ludy_crm.rep_mailbox_connection.display_name': {
    kind: 'name',
    handling: 'keep_record',
    reason: "The sales rep's own connected mailbox display name (#13111): its own-member row policy hides it from other members, so generic erasure leaves active connections intact and reports the owner's own matching connection in kept; the member removes it via crm.rep_mailbox.disconnect, and member removal or org offboarding revokes and deletes it",
  },
  'ludy_crm.rep_mailbox_message.from_email': {
    kind: 'email',
    handling: 'erase',
    reason: 'Sender email address on a synced sales rep CRM email thread; redacted on PDPL erasure for shared rows and own rows (#13111)',
  },
  'ludy_crm.rep_mailbox_message.to_emails': {
    kind: 'email_list',
    handling: 'erase',
    reason: 'Recipient email addresses on a synced sales rep CRM email thread; matching addresses are scrubbed on PDPL erasure (#13111)',
  },
  'ludy_crm.rep_mailbox_message.subject': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Email subject line on a synced sales rep CRM email thread; redacted on PDPL erasure (#13111)',
  },
  'ludy_crm.rep_mailbox_message.snippet': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Email snippet on a synced sales rep CRM email thread; redacted on PDPL erasure (#13111)',
  },
  'ludy_crm.rep_mailbox_message.body_text': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Sanitized plain-text body on a synced sales rep CRM email thread; redacted on PDPL erasure (#13111)',
  },
  'ludy_crm.rep_mailbox_proposal.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Dy extracted next-step or commitment summary from a synced sales email; redacted on PDPL erasure (#13111)',
  },
  'ludy_crm.rep_mailbox_proposal.proposed_task_title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Dy proposed follow-up task title from a synced sales email; redacted on PDPL erasure (#13111)',
  },
  // Ludy Mail (#13414, #13487, ADR-0071): connected mailbox metadata and synced/draft message & thread content.
  'ludy_mail.mailbox_account.email_address': {
    kind: 'email',
    handling: 'keep_record',
    reason: 'Connected Ludy Mail mailbox address (#13487): private mailboxes are hidden from other members by RLS and removed via mail.mailbox.disconnect, member removal, or org offboarding',
  },
  'ludy_mail.mailbox_account.display_name': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Connected Ludy Mail mailbox display name (#13487): removed via mail.mailbox.disconnect, member removal, or org offboarding',
  },
  'ludy_mail.mailbox_account.signature_markdown': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Connected Ludy Mail mailbox signature text (#13487): owned by the mailbox and cleared when the mailbox is disconnected or purged',
  },
  'ludy_mail.message.from_address': {
    kind: 'email',
    handling: 'erase',
    reason: 'Sender email address on a Ludy Mail message; redacted on PDPL erasure for accessible shared and own rows (#13487)',
  },
  'ludy_mail.message.from_name': {
    kind: 'name',
    handling: 'erase',
    reason: 'Sender display name on a Ludy Mail message; cleared on PDPL erasure (#13487)',
  },
  'ludy_mail.message.to_addresses': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'To recipient address list JSONB on a Ludy Mail message; matching mentions are redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.message.cc_addresses': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Cc recipient address list JSONB on a Ludy Mail message; matching mentions are redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.message.bcc_addresses': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Bcc recipient address list JSONB on a Ludy Mail message; matching mentions are redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.message.reply_to_addresses': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Reply-To address list JSONB on a Ludy Mail message; matching mentions are redacted on PDPL erasure (#13785)',
  },
  'ludy_mail.message.subject': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Subject line on a Ludy Mail message; redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.message.body_text': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Plain-text body on a Ludy Mail message; redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.thread.subject': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Subject line on a Ludy Mail thread; redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.thread.snippet': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Preview snippet on a Ludy Mail thread; redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.thread.participants': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Participant address list JSONB on a Ludy Mail thread; matching mentions are redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.thread.ai_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'AI summary on a Ludy Mail thread; redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.thread.ai_action_items': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'AI action items JSONB on a Ludy Mail thread; redacted on PDPL erasure (#13487)',
  },
  'ludy_mail.message_attachment.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Attachment filename on a Ludy Mail message; redacted on PDPL erasure (#13487)',
  },
  // Org Uy ad-draft style optional brand-voice tagline (#2474): user-typed short tagline (<= 120 chars) that may hold a person's name, phone, or email.
  'ludy_ads.ad_style_profile.brand_tagline': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional org brand-voice tagline in Uy ad-draft style preferences that may hold a person name, phone, or email (#2474)',
  },
  // Outbound Ad Conversions API hashed delivery log (#13108, Wave J1): SHA-256 hex digests of normalized email/phone only, never raw PII; scrubbed on PDPL erasure.
  'ludy_ads.conversion_event_log.email_sha256': {
    kind: 'other',
    handling: 'hashed',
    reason: 'SHA-256 hex digest of lowercase trimmed email for outbound Ad Conversions API match quality; never stores raw email (#13108)',
  },
  'ludy_ads.conversion_event_log.phone_sha256': {
    kind: 'other',
    handling: 'hashed',
    reason: 'SHA-256 hex digest of normalized E.164 phone for outbound Ad Conversions API match quality; never stores raw phone (#13108)',
  },
  'ludy_ads.conversion_event_log.has_email_hash': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean coverage flag indicating whether a hashed email signal was attached for Event Match Quality metrics (#13108)',
  },
  'ludy_ads.conversion_event_log.has_phone_hash': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean coverage flag indicating whether a hashed phone signal was attached for Event Match Quality metrics (#13108)',
  },
  // Uy Autopilot autonomous action summary note (#13209, Wave K4): operational Vietnamese summary of ad spend/CPA/ROAS guardrail actions only; never stores customer PII.
  'ludy_ads.ad_autopilot_action.ai_note': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Operational Uy summary of deterministic ad budget/stop-loss guardrail actions on aggregate campaign metrics; contains no customer PII (#13209)',
  },
  // Zalo OA follower broadcast opt-outs (#8182): org-scoped keyed hash only, never raw follower IDs or names.
  'ludy_kernel.zalo_broadcast_opt_out.external_user_id_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed hash of the Zalo follower external_user_id (ludy_kernel.mail_address_hash) so unfollows and stop requests stay excluded without holding raw follower identifiers',
  },
  // Facebook/Instagram comment-to-DM opt-outs (#12845): org-scoped keyed hash only, never raw external user IDs or names.
  'ludy_kernel.conversation_comment_opt_out.external_user_id_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed hash of the Meta commenter external_user_id (ludy_kernel.mail_address_hash) so STOP requests and recipient-unavailable opt-outs stay excluded without holding raw user identifiers',
  },
  'ludy_kernel.conversation_setting.comment_auto_hide_phone_enabled': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Org-level boolean toggle enabling deterministic anti-sniping auto-hide on Facebook/Instagram comments containing Vietnamese phone numbers (#12845); holds no personal data',
  },
  // The title of the calendar event a booking holds is "<event type>: <visitor name>" (modules/crm/src/bookings.ts); the erasure puts the event type's title back when it clears the booking.
  'ludy_kernel.calendar_event.title': { kind: 'other', handling: 'erase', reason: "A booking's calendar event is titled with the event type and the visitor's name; the title goes back to the event type's alone when the booking's guest fields are cleared" },
  // Rows and filename of a contact import waiting for the member's go-ahead (#2229, #2256): the contact as read from the file.
  // Rows are deleted and the batch filename is cleared on commit, on cancel and once the batch is 7 days old (on the next import
  // command of the org, or by the daily sweep); the erasure removes matching staged rows and clears matching filenames sooner.
  'ludy_crm.import_batch.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'The filename of a staged contact import, which may name a person or carry an address or number; cleared on commit, on cancel, once the batch is 7 days old, and on matching erasure',
  },
  'ludy_crm.import_row.email': { kind: 'email', handling: 'erase', reason: 'The address as read from a contact file waiting to be imported; the row is deleted on commit, on cancel and once the batch is 7 days old (on the next import command of the org, or by the daily sweep)' },
  'ludy_crm.import_row.phone': { kind: 'phone', handling: 'erase', reason: 'The number as read from a contact file waiting to be imported; the row is deleted on commit, on cancel and once the batch is 7 days old (on the next import command of the org, or by the daily sweep)' },
  'ludy_crm.import_row.tax_code': { kind: 'tax_code', handling: 'erase', reason: 'The tax code as read from a contact file waiting to be imported; the row is deleted on commit, on cancel and once the batch is 7 days old (on the next import command of the org, or by the daily sweep)' },
  'ludy_crm.import_row.address': { kind: 'address', handling: 'erase', reason: 'The address as read from a contact file waiting to be imported; the row is deleted on commit, on cancel and once the batch is 7 days old (on the next import command of the org, or by the daily sweep)' },
  'ludy_crm.import_row.custom_fields': { kind: 'free_text', handling: 'erase', reason: 'Staged custom field values as read from a contact file waiting to be imported; the row is deleted on commit, on cancel, once the batch is 7 days old, and on matching erasure' },
  'ludy_crm.enrichment_external_proposal.proposed_value': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External BYO connector or MCP staged enrichment candidate value waiting for or decided by human review (#9548); redacted on contact erasure',
  },
  'ludy_crm.enrichment_external_proposal.source_label': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External BYO connector or MCP staged enrichment source label (#9548); redacted when containing or tied to erased personal data',
  },
  'ludy_kernel.party.address': {
    kind: 'address',
    handling: 'erase',
    reason: 'Contact detail; the address printed on an invoice stays in the stored invoice file',
  },
  'ludy_kernel.party.job_title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Contact job title, not part of the books',
  },
  'ludy_kernel.party.website': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Contact website, not part of the books',
  },
  // Invites and mail.
  'ludy_kernel.member_invite.email': {
    kind: 'email',
    handling: 'keep_record',
    reason: 'An invite is an append-only record of who was invited by whom; the retention purge deletes it 90 days after it is accepted, revoked or expired',
  },
  'ludy_kernel.mail_message.to_address': {
    kind: 'email',
    handling: 'erase',
    reason: 'The recipient of a mail Ludy sent; the keyed hash stays so a suppression still holds. A mail already delivered cannot be recalled: the erasure drops the copy Ludy holds (and, for a meeting follow-up mail, the copy of its text), not the copies in the recipients\' mailboxes',
  },
  'ludy_kernel.mail_message.to_hash': { kind: 'other', handling: 'hashed', reason: 'Keyed hash of the recipient (ludy_kernel.mail_address_hash), not the address' },
  'ludy_kernel.mail_suppression.to_hash': { kind: 'other', handling: 'hashed', reason: 'Keyed hash; keeps a bounced or unsubscribed address suppressed after erasure' },
  'ludy_kernel.inbound_message.from_address': { kind: 'email', handling: 'erase', reason: 'The sender of a forwarded mail; the stored file keeps the document itself' },
  'ludy_kernel.inbound_message.body_text': { kind: 'other', handling: 'erase', reason: 'The text of a forwarded mail (#779), which may name or describe its sender; erased with the address of its sender' },
  'ludy_kernel.conversation_identity.display_name': {
    kind: 'name',
    handling: 'keep_record',
    reason:
      'The name a platform gave for a customer who commented or wrote to the org (#2303): the erasure of that contact (kernel.conversation.erase_contact), the retention purge, the data deletion callback of Meta and the offboarding of the org delete the identity with its threads, so the generic erase leaves it alone',
  },
  'ludy_kernel.conversation_identity.external_user_id': {
    kind: 'email',
    handling: 'keep_record',
    reason:
      "For an email conversation the customer's address (#2439), found by a search of that address: erased with its threads by kernel.conversation.erase_contact, the retention purge and the offboarding of the org, as the display name is, so the generic erase leaves it alone",
  },
  'ludy_kernel.conversation_identity.avatar_data_url': {
    kind: 'other',
    handling: 'erase',
    reason:
      'Verified raster customer avatar cached from the messaging platform (#11991): cleared to NULL by kernel.conversation.erase_contact, cleared inline under owner RLS by kernel.personal_data.erase on linked-person erasure, and omitted from org offboarding exports',
  },
  'ludy_kernel.conversation_message.email_refs': {
    kind: 'other',
    handling: 'not_personal',
    reason:
      'The Message-IDs a mail answers (#2439), kept only to join a reply to its thread: opaque ids made by mail programs, not addresses or text. They go with the message when the contact is erased, the retention purge runs or the org is offboarded',
  },
  'ludy_kernel.conversation_message.external_message_ids': {
    kind: 'other',
    handling: 'erase',
    reason:
      'Platform message IDs produced by a multi-part outbound reply (#13812), kept for echo deduplication and partial delivery failure tracking; deleted with the message on contact erasure, retention purge, or org offboarding',
  },
  'ludy_kernel.conversation_attachment.file_name': {
    kind: 'free_text',
    handling: 'erase',
    reason:
      'Customer-supplied attachment filename in Hộp thư (#9833), which may name a person; deleted (with its stored blob queued for removal) via ludy_kernel.personal_data_erase_conversation_attachments on linked-person erasure or free-text match',
  },
  'ludy_kernel.conversation_attachment.ai_note': {
    kind: 'free_text',
    handling: 'erase',
    reason:
      'Dy tainted voice-note transcript or document summary derived from a customer attachment in Hộp thư (#9833), which may repeat personal data; deleted (with its stored blob queued for removal) via ludy_kernel.personal_data_erase_conversation_attachments on linked-person erasure or free-text match',
  },
  'ludy_kernel.conversation_outbound_staging.file_name': {
    kind: 'free_text',
    handling: 'erase',
    reason:
      'Member-uploaded outbound attachment filename staged in Hộp thư (#13812), which may name a person; deleted (and unclaimed blobs queued for removal) via ludy_kernel.personal_data_erase_conversation_attachments on linked-person erasure or free-text match',
  },
  'ludy_kernel.inbound_drop.address_id': { kind: 'other', handling: 'not_personal', reason: 'The id of an inbound address row' },
  // The org itself.
  'ludy_kernel.tenant.tax_code': { kind: 'tax_code', handling: 'keep_org', reason: "The business's own tax code" },
  'ludy_kernel.tenant.address': { kind: 'address', handling: 'keep_org', reason: "The business's registered address, printed on its returns" },
  'ludy_kernel.tenant.contact_email': { kind: 'email', handling: 'erase', reason: 'A contact person of the business' },
  // External OIDC organization link (#8036, ADR-0068): directory binding metadata for the org itself, not a natural person.
  'ludy_kernel.org_external_link.external_issuer': { kind: 'other', handling: 'not_personal', reason: 'OIDC issuer URL of the external identity provider managing the organization' },
  'ludy_kernel.org_external_link.external_org_id': { kind: 'other', handling: 'not_personal', reason: 'Immutable external organization identifier from the OIDC identity provider' },
  'ludy_kernel.org_external_link.external_slug': { kind: 'other', handling: 'not_personal', reason: 'External organization slug synced from the OIDC identity provider' },
  // Org-scoped tax-code lookup cache (#4988, TC1): caches enterprise lookups only (household businesses are never cached),
  // expires within 24h (hit) or 1h (not found), and deletes on matching erasure or org purge.
  'ludy_kernel.tax_lookup_cache.tax_code': {
    kind: 'tax_code',
    handling: 'erase',
    reason: 'Cached tax-code lookup entry; deleted when erasing matching tax code, name or address and by retention or org purge',
  },
  'ludy_kernel.tax_lookup_cache.name': {
    kind: 'name',
    handling: 'erase',
    reason: 'Cached company name from tax-code lookup; deleted with the cache row on erasure and by retention or org purge',
  },
  'ludy_kernel.tax_lookup_cache.address': {
    kind: 'address',
    handling: 'erase',
    reason: 'Cached business address from tax-code lookup; deleted with the cache row on erasure and by retention or org purge',
  },
  // Legal entities (#1278): the companies, branches and household businesses the org keeps books for. In an accounting
  // firm's org they are its clients, and a household's name and 12-digit code are usually its owner's name and national
  // ID number, so only the default entity, the org itself, is the org's own identity (#1312).
  'ludy_kernel.legal_entity.name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: "The legal name of a business or household the org keeps books for; a household's is usually its owner's name. Kept with its books",
    override: { when: 'is_default', handling: 'keep_org', reason: "The name of the org's default legal entity, the business itself" },
  },
  'ludy_kernel.legal_entity.tax_code': {
    kind: 'tax_code',
    handling: 'keep_legal',
    reason: "The tax code of a business or household the org keeps books for; a household's is its owner's national ID number. Kept with its books",
    override: { when: 'is_default', handling: 'keep_org', reason: "The tax code of the org's default legal entity, the org's own" },
  },
  // The household business profile (#2517): the name printed with the signature place of the household's books (Circular 152), usually its owner's. It is part of those books, so it is kept with
  // them; the profile rows go with the org (offboarding) and are never edited, a correction being a later row.
  'ludy_finance.household_profile.representative_name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: "The name of the household's representative, printed on its books of Circular 152 beside the signature; part of the accounting records, kept with them and removed with the org",
  },
  // An item the owner entered into the 90-day cash forecast (#5326): the owner's own words for it, which may name a person (a landlord, an employee). Unlike the books it is a plan the owner can change or delete,
  // so an erasure edits the value out of the label and the item stays. It is never written to an audit row or sent to a model.
  'ludy_finance.cash_forecast_item.label': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The owner's own name for an expected cost or receipt in the cash forecast, which may name a person: mentions are replaced with a redaction marker",
  },
  // Monthly recurring fixed-expense voucher templates (#7929, Wave 65a; Refs #7892): the owner's own label may name an individual landlord or contractor,
  // so an erasure redacts mentions out of the label while keeping the template. Never copied to audit_event, idempotency responses, or LLM prompts.
  'ludy_finance.recurring_expense_template.label': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The owner's own label for a monthly recurring fixed-expense voucher template, which may name a person: mentions are replaced with a redaction marker",
  },
  // Recurring customer invoice templates (#12904, Wave 25-5): the owner's own label may name an individual customer or contact,
  // so an erasure redacts mentions out of the label while keeping the template. Never copied to audit_event or LLM prompts.
  'ludy_finance.recurring_invoice_template.label': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The owner's own label for a recurring customer invoice template, which may name a person: mentions are replaced with a redaction marker",
  },
  // Stock warehouses (#7040, Refs #2525): street address of the org's own warehouse or stock location.
  'ludy_finance.stock_warehouse.address': {
    kind: 'address',
    handling: 'keep_org',
    reason: "The street address of the org's own warehouse or stock location, kept with the org and removed on offboarding (#7040)",
  },
  // HR multi-branch work locations (#9861, Stage 38A S38A-1): street address of the org's own branch or store.
  'ludy_hr.work_location.address': {
    kind: 'address',
    handling: 'keep_org',
    reason: "The street address of the org's own branch or work location, kept with the org and removed on offboarding (#9861)",
  },
  // Transaction-linked document requests on bank lines (#9415): counterparty contact details for missing voucher follow-ups, removed with the org on offboarding.
  'ludy_finance.document_request.recipient_name': {
    kind: 'name',
    handling: 'keep_org',
    reason: 'Name of the counterparty or person asked to supply missing supporting documents for a bank statement line (#9415); operational accounting trail kept with the org and deleted on offboarding',
  },
  'ludy_finance.document_request.recipient_email': {
    kind: 'email',
    handling: 'keep_org',
    reason: 'Email address used to request missing supporting documents for a bank statement line (#9415); operational accounting trail kept with the org and deleted on offboarding',
  },
  // Online balance confirmation snapshots (#9888): frozen entity and counterparty names/tax codes and responder name on accounting balance confirmation letters, kept with accounting records and deleted on org purge.
  'ludy_finance.balance_confirmation_request.entity_name': {
    kind: 'name',
    handling: 'keep_org',
    reason: "The legal entity's own name frozen on a balance confirmation letter (#9888)",
  },
  'ludy_finance.balance_confirmation_request.entity_tax_code': {
    kind: 'tax_code',
    handling: 'keep_org',
    reason: "The legal entity's own tax code frozen on a balance confirmation letter (#9888)",
  },
  'ludy_finance.balance_confirmation_request.party_name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: 'Frozen legal name of a customer or supplier on an accounting balance confirmation letter (#9888); part of accounting records and deleted on org purge',
  },
  'ludy_finance.balance_confirmation_request.party_tax_code': {
    kind: 'tax_code',
    handling: 'keep_legal',
    reason: 'Frozen tax code of a customer or supplier on an accounting balance confirmation letter (#9888); part of accounting records and deleted on org purge',
  },
  'ludy_finance.balance_confirmation_request.responder_name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: 'Name of the counterparty representative who confirmed or disputed an accounting balance confirmation letter (#9888); audit evidence kept with accounting records and deleted on org purge',
  },
  // Standalone TK 141 employee advances and multi-line expense claims (#10102, Wave 5C-B1; Refs #10099).
  'ludy_finance.employee_advance.purpose': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered business purpose on a TK 141 employee cash advance (#10102), which may name a person: mentions are replaced with a redaction marker on erasure',
  },
  'ludy_finance.expense_claim.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered title on an expense claim or advance settlement (#10102), which may name a person: mentions are replaced with a redaction marker on erasure',
  },
  'ludy_finance.expense_claim_line.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered line-item expense description on an expense claim (#10102), which may name a person: mentions are replaced with a redaction marker on erasure',
  },
  'ludy_finance.expense_claim_line.vendor_name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: 'Supplier name recorded on an expense claim line for VAT deductibility and accounting audit trail (#10102); kept with accounting records and deleted on org purge',
  },
  'ludy_finance.expense_claim_line.vendor_tax_code': {
    kind: 'tax_code',
    handling: 'keep_legal',
    reason: 'Supplier tax code recorded on an expense claim line for 5M VND non-cash VAT grouping and accounting audit trail (#10102); kept with accounting records and deleted on org purge',
  },
  // Ly self-learning expense categorization & costObject rules (#13375, Wave 31-2):
  // normalized_payee and match_label are immutable after insert (UPDATE revoked) to preserve rule provenance; removed on rule delete or org purge.
  'ludy_finance.expense_categorization_rule.normalized_payee': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Immutable normalized payee matcher on a self-learning expense categorization rule (#13375); cannot be mutated after insert and is removed on rule deletion or org purge',
  },
  'ludy_finance.expense_categorization_rule.match_label': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Immutable display label on a self-learning expense categorization rule (#13375); cannot be mutated after insert and is removed on rule deletion or org purge',
  },
  // Agents and connected accounts.
  'ludy_kernel.agent.display_name': { kind: 'other', handling: 'not_personal', reason: 'The name of an AI agent' },
  'ludy_kernel.agent_playbook.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title of a coworker Company Playbook / SOP (#13441); matching personal data is redacted in place while keeping the playbook usable',
  },
  'ludy_kernel.agent_playbook.instructions': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Operating instructions prose of a coworker Company Playbook / SOP (#13441); matching personal data is redacted in place on erasure',
  },
  'ludy_kernel.channel_connection.display_name': {
    kind: 'name',
    handling: 'erase',
    reason: 'The name of a connected social account, which may be a person; disconnecting removes the account',
  },
  // The sealed secrets of connected accounts (#3854, #3875): the MISA AMIS access code is one of them, a credential of the org's own account that may name a person who made it. The column holds only the sealed
  // envelope (sealed with the channel broker's key, bound to the org, the provider and the entity); it is closed to the tenant role, so the finder does not read it, and it is deleted when the connection is closed.
  'ludy_kernel.credential.envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The sealed secret of a connected account (a social token, the MISA AMIS access code); never readable by the tenant, deleted when the connection is closed (disconnect) and with the org',
  },
  // A member's connected outside calendar (#2123): the member's own account address, kept only for them.
  'ludy_kernel.calendar_connection.display_name': {
    kind: 'email',
    handling: 'erase',
    reason: "The member's own address in an outside calendar (their Google account), the same value as external_account; disconnecting removes it, and it is not exported with the org",
  },
  'ludy_kernel.calendar_connection.external_account': {
    kind: 'email',
    handling: 'erase',
    reason: "The member's own address in an outside calendar (their Google account); disconnecting removes it, and it is not exported with the org. Its row policy hides it from the admin who runs an erasure: the member disconnects it",
  },
  'ludy_kernel.calendar_connection.url_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed HMAC-SHA256 hash of the CalDAV calendar URL (pre-upgrade SHA-256 rows are upgraded on reconnect, refresh, or credential reseal); used only to detect URL changes on reconnect, removed on disconnect, and not exported with the org',
  },
  // A member's connected meeting platform (meetings integrations C1, #3173): the member's own account on Google Meet, Zoom or Microsoft Teams, kept only for them.
  'ludy_kernel.meeting_platform_connection.display_name': {
    kind: 'email',
    handling: 'erase',
    reason: "The member's own account on a meeting platform (their address there), the same value as external_account; disconnecting removes it, and it is not exported with the org",
  },
  'ludy_kernel.meeting_platform_connection.external_account': {
    kind: 'email',
    handling: 'erase',
    reason: "The member's own account on a meeting platform; disconnecting removes it, and it is not exported with the org. Its row policy hides it from the admin who runs an erasure: the member disconnects it",
  },
  // The title of a recording the platform offers to import: the platform's words, which may name or describe a person. Read by the member alone (row security), kept as a suggestion for at most
  // The title of a recording a meeting platform offers the member (meetings integrations C1, #3173), read by that member alone through row security. A suggested or dismissed row is deleted 14 days after the
  // recording's date; a failed or imported row keeps it until the member disconnects the platform, the org is purged or the retry is dismissed; an import also starts the new meeting's own title as a copy of it, and
  // that copy follows the meeting's text rules, not this row's.
  'ludy_kernel.meeting_platform_recording.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The title of a recording a meeting platform offers the member, which may name or describe a person: read by that member alone; a suggestion is deleted 14 days after the recording, a failed or imported row keeps it until the member disconnects the platform or the org is purged, and an import copies it into the new meeting's own title",
  },
  // Bank feeds (ADR-0039, #2044): the accounts a connection reaches, as the worker listed them; not the books.
  'ludy_finance.bank_feed_listed_account.display_name': {
    kind: 'name',
    handling: 'erase',
    reason: "A bank's account label for an account a bank feed reaches, which may hold the holder's name and embed the account number; the next listing replaces it and disconnecting removes it",
  },
  'ludy_finance.bank_feed_listed_account.external_account_id': {
    kind: 'other',
    handling: 'erase',
    reason: "The provider's id of a bank account a bank feed reaches, which may be its number; the next listing replaces it and disconnecting removes it",
  },
  // The number a provider that names its accounts by an opaque id (SePay) reported for an account a bank feed reaches (#5492, #2183): the digits of the account number, or '' when none was reported. The listing keeps the last one,
  // the mapping the one it was made with. Both go with the connection (the listing when it is revoked, the mapping when it is removed) and with the org; the next listing replaces the listing's.
  'ludy_finance.bank_feed_listed_account.account_number': {
    kind: 'account_number',
    handling: 'erase',
    reason: "The account number a bank feed provider reported for an account it reaches (digits, or empty when none was reported); the next listing replaces it and disconnecting removes it",
  },
  'ludy_finance.bank_feed_account.account_number': {
    kind: 'account_number',
    handling: 'erase',
    reason: "The account number a bank feed mapping was made with, copied from the provider's listing (digits, or empty when none was reported); an unmap removes the mapping and with it the number",
  },
  // Tingee payment collection and Virtual Accounts (VA) foundation (#9532).
  'ludy_finance.payment_collection_intent.virtual_account_number': {
    kind: 'account_number',
    handling: 'erase',
    reason: 'Virtual account number assigned to a payment collection intent; removed on org purge',
  },
  'ludy_finance.payment_collection_intent.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Free-text payment description on a collection intent; removed on org purge',
  },
  'ludy_finance.payment_collection_webhook_event.account_number': {
    kind: 'account_number',
    handling: 'erase',
    reason: 'Destination virtual account number reported in an inbound payment webhook; removed on org purge',
  },
  'ludy_finance.payment_collection_webhook_event.raw_payload': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Inbound payment webhook payload retained for deduplication and reconciliation; removed on org purge',
  },
  'ludy_finance.virtual_account_assignment.account_number': {
    kind: 'account_number',
    handling: 'erase',
    reason: 'Virtual account number assigned to a partner or invoice; removed on org purge',
  },
  'ludy_finance.virtual_account_assignment.account_name': {
    kind: 'name',
    handling: 'erase',
    reason: 'Account holder display name for a virtual account assignment; removed on org purge',
  },
  // Finance records.
  'ludy_finance.cash_voucher.person_name': {
    kind: 'name',
    handling: 'keep_legal',
    reason: 'The payer or payee named on a phiếu thu or phiếu chi is part of the accounting voucher',
  },
  // A sales e-invoice draft (#2500): the buyer as the person typed it or took it from a customer. A draft becomes the record of an invoice, kept like the books.
  // An e-invoice provider connection (#2501): the tax code of the entity it issues for, which is a household's owner's national ID when the entity is a household. The row
  // is deleted when the connection is closed and with the org's working rows, so there is nothing to keep.
  'ludy_finance.einvoice_connection.seller_tax_code': { kind: 'tax_code', handling: 'erase', reason: "The tax code of the legal entity an e-invoice provider connection issues for; a household's is its owner's national ID number. Deleted when the connection is closed" },
  'ludy_finance.einvoice_draft.pinned_seller_name': { kind: 'name', handling: 'keep_legal', reason: 'The seller legal entity name pinned at approval on a sales e-invoice draft, which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41)' },
  'ludy_finance.einvoice_draft.buyer_tax_code': { kind: 'tax_code', handling: 'keep_legal', reason: 'The buyer on a sales e-invoice draft, which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41)' },
  'ludy_finance.einvoice_draft.buyer_name': { kind: 'name', handling: 'keep_legal', reason: 'The buyer on a sales e-invoice draft, which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41)' },
  'ludy_finance.einvoice_draft.buyer_address': { kind: 'address', handling: 'keep_legal', reason: 'The buyer on a sales e-invoice draft, which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41)' },
  'ludy_finance.einvoice_draft.buyer_identity': { kind: 'national_id', handling: 'keep_legal', reason: "The CCCD, passport number or budget-relation unit code an individual buyer gave on a sales e-invoice draft, which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41)" },
  'ludy_finance.einvoice_draft.buyer_nationality': { kind: 'other', handling: 'keep_legal', reason: "The nationality a foreign buyer gave with a passport on a sales e-invoice draft (Decree 254 Appendix point 4.b, #3709), which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41); it is classified with the identity it belongs to" },
  'ludy_finance.einvoice_draft.buyer_email': { kind: 'email', handling: 'keep_legal', reason: 'Where the buyer asked for the invoice on a sales e-invoice draft, which becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41)' },
  // The reason a person typed for an invoice issued after the next working day (Decree 254 Art. 9): free text on the draft, which becomes the record of an invoice kept by law. Found by an email or a number it mentions.
  'ludy_finance.einvoice_draft.late_reason': { kind: 'free_text', handling: 'keep_legal', reason: 'The reason a person typed for issuing a sales e-invoice after the next working day (Decree 254 Art. 9), kept with the draft that becomes the record of an invoice kept by law (Accounting Law 88/2015, Art. 41); free text, so it may mention a person' },
  // Recurring sales invoice schedules (#10100, Wave 5C-A1; Refs #10099): mutable operational billing templates (not issued Accounting Law 88/2015 records) that support individual buyers; erasure redacts schedule name and nulls matched buyer fields and note so future sweeps never copy erased PII.
  'ludy_finance.recurring_sales_invoice.name': { kind: 'free_text', handling: 'erase', reason: 'Schedule label entered by the org for a recurring sales invoice (#10100), which may mention a person; mentions are replaced with a redaction marker' },
  'ludy_finance.recurring_sales_invoice.buyer_tax_code': { kind: 'tax_code', handling: 'erase', reason: 'Buyer tax code stored on a mutable recurring sales invoice schedule (#10100); cleared on erasure' },
  'ludy_finance.recurring_sales_invoice.buyer_name': { kind: 'name', handling: 'erase', reason: 'Buyer name stored on a mutable recurring sales invoice schedule (#10100); cleared on erasure' },
  'ludy_finance.recurring_sales_invoice.buyer_address': { kind: 'address', handling: 'erase', reason: 'Buyer address stored on a mutable recurring sales invoice schedule (#10100); cleared on erasure' },
  'ludy_finance.recurring_sales_invoice.buyer_email': { kind: 'email', handling: 'erase', reason: 'Buyer email stored on a mutable recurring sales invoice schedule (#10100); cleared on erasure' },
  'ludy_finance.recurring_sales_invoice.note': { kind: 'free_text', handling: 'erase', reason: 'Internal note entered on a mutable recurring sales invoice schedule (#10100), which may mention a person; cleared on erasure' },
  // The corrected text of a 04/SS notice (#6648): the buyer name or address as it should read on the issued invoice, or the amount in words. A notice is immutable for the tenant role (no update, no delete), so the erasure reports it as kept. A notice
  // carries no tax code, email or phone of its own, so the finder also returns the notices of every e-invoice draft it matched (see findPersonalData).
  'ludy_finance.einvoice_notice.correct_text': { kind: 'free_text', handling: 'keep_legal', reason: 'The corrected buyer name or address (or the amount in words) of a 04/SS notice about an issued e-invoice: part of the record of an invoice kept by law (Accounting Law 88/2015, Art. 41), immutable once written, so it is reported as kept and never erased' },
  // A sent quote (#2694): the buyer as the customer's contact was when the quote was sent. The quote is frozen once sent (a guard trigger), so the erase command cannot change it;
  // it goes with the org. The seller's own letterhead on the org's quote settings is the business's, not a person's.
  'ludy_crm.quote.buyer_name': { kind: 'name', handling: 'keep_record', reason: 'The buyer on a sent quote, a frozen document the customer holds; it cannot be changed after it was sent' },
  'ludy_crm.quote.buyer_tax_code': { kind: 'tax_code', handling: 'keep_record', reason: 'The buyer on a sent quote, a frozen document the customer holds; it cannot be changed after it was sent' },
  'ludy_crm.quote.buyer_address': { kind: 'address', handling: 'keep_record', reason: 'The buyer on a sent quote, a frozen document the customer holds; it cannot be changed after it was sent' },
  'ludy_crm.quote.buyer_email': { kind: 'email', handling: 'keep_record', reason: 'Where the buyer was written to on a sent quote, a frozen document the customer holds; it cannot be changed after it was sent' },
  'ludy_crm.quote.accepted_by_name': { kind: 'name', handling: 'keep_record', reason: 'The name a customer submitted when self-accepting a sent quote (#9750); part of the frozen acceptance record kept with the org' },
  'ludy_crm.quote.accepted_note': { kind: 'free_text', handling: 'keep_record', reason: 'Optional free-text note a customer submitted when self-accepting a sent quote (#9750); part of the frozen acceptance record kept with the org' },
  'ludy_crm.quote.customer_response_note': { kind: 'free_text', handling: 'keep_record', reason: 'Optional free-text note a customer submitted when declining or requesting a revision on a sent quote (#11935); part of the frozen customer response record kept with the org' },
  'ludy_crm.quote.seller_name': { kind: 'name', handling: 'keep_org', reason: "The seller on a sent quote, the business's own letterhead frozen when it was sent; it cannot be changed after it was sent" },
  'ludy_crm.quote.seller_tax_code': { kind: 'tax_code', handling: 'keep_org', reason: "The seller on a sent quote, the business's own letterhead frozen when it was sent; it cannot be changed after it was sent" },
  'ludy_crm.quote.seller_address': { kind: 'address', handling: 'keep_org', reason: "The seller on a sent quote, the business's own letterhead frozen when it was sent; it cannot be changed after it was sent" },
  'ludy_crm.quote.seller_phone': { kind: 'phone', handling: 'keep_org', reason: "The seller on a sent quote, the business's own letterhead frozen when it was sent; it cannot be changed after it was sent" },
  'ludy_crm.quote.seller_email': { kind: 'email', handling: 'keep_org', reason: "The seller on a sent quote, the business's own letterhead frozen when it was sent; it cannot be changed after it was sent" },
  // A sales order (#2696): the frozen copy of the buyer on the quote it was made from.
  'ludy_crm.sales_order.buyer_name': { kind: 'name', handling: 'keep_record', reason: 'The buyer on a sales order, a frozen copy of the sent quote it was made from; the order is not changed after it is made. Whether the copy is redacted or kept on an erasure request stays open under #2820' },
  'ludy_crm.sales_order.buyer_tax_code': { kind: 'tax_code', handling: 'keep_record', reason: 'The buyer on a sales order, a frozen copy of the sent quote it was made from; the order is not changed after it is made. Whether the copy is redacted or kept on an erasure request stays open under #2820' },
  'ludy_crm.sales_order.buyer_address': { kind: 'address', handling: 'keep_record', reason: 'The buyer on a sales order, a frozen copy of the sent quote it was made from; the order is not changed after it is made. Whether the copy is redacted or kept on an erasure request stays open under #2820' },
  'ludy_crm.sales_order.buyer_email': { kind: 'email', handling: 'keep_record', reason: 'The buyer on a sales order, a frozen copy of the sent quote it was made from; the order is not changed after it is made. Whether the copy is redacted or kept on an erasure request stays open under #2820' },
  'ludy_crm.quote_setting.phone': { kind: 'phone', handling: 'keep_org', reason: "The business's own phone number, printed on its quotes" },
  'ludy_crm.quote_setting.email': { kind: 'email', handling: 'keep_org', reason: "The business's own email address, printed on its quotes" },
  'ludy_crm.help_center_settings.support_email': { kind: 'email', handling: 'keep_org', reason: "The business's own support email address, shown on its public help center (#13306)" },
  'ludy_crm.shipping_carrier_config.from_name': { kind: 'name', handling: 'keep_org', reason: "The business's own default sender name for shipping carrier pickups" },
  'ludy_crm.shipping_carrier_config.from_phone': { kind: 'phone', handling: 'keep_org', reason: "The business's own default pickup phone number for shipping carriers" },
  'ludy_crm.shipping_carrier_config.from_address': { kind: 'address', handling: 'keep_org', reason: "The business's own default pickup address for shipping carriers" },
  'ludy_crm.sales_order_shipment.recipient_name': { kind: 'name', handling: 'keep_record', reason: 'The recipient name on a carrier shipment linked to a confirmed sales order; kept only for created/shipped fulfillment records (removed on org offboarding), while failed, cancelled, and abandoned quoted rows are redacted immediately on settle or by crm.order.shipment_pii_redact (#8195)' },
  'ludy_crm.sales_order_shipment.recipient_phone': { kind: 'phone', handling: 'keep_record', reason: 'The recipient phone on a carrier shipment linked to a confirmed sales order; kept only for created/shipped fulfillment records (removed on org offboarding), while failed, cancelled, and abandoned quoted rows are redacted immediately on settle or by crm.order.shipment_pii_redact (#8195)' },
  'ludy_crm.sales_order_shipment.recipient_address': { kind: 'address', handling: 'keep_record', reason: 'The recipient delivery address on a carrier shipment linked to a confirmed sales order; kept only for created/shipped fulfillment records (removed on org offboarding), while failed, cancelled, and abandoned quoted rows are redacted immediately on settle or by crm.order.shipment_pii_redact (#8195)' },
  'ludy_crm.sales_order_shipment.to_province': { kind: 'address', handling: 'keep_record', reason: 'The recipient destination province on a carrier shipment linked to a confirmed sales order; kept only for created/shipped fulfillment records (removed on org offboarding), while failed, cancelled, and abandoned quoted rows are redacted alongside recipient_address (#12305)' },
  'ludy_crm.sales_order_shipment.to_district': { kind: 'address', handling: 'keep_record', reason: 'The recipient destination district on a carrier shipment linked to a confirmed sales order; kept only for created/shipped fulfillment records (removed on org offboarding), while failed, cancelled, and abandoned quoted rows are redacted alongside recipient_address (#12305)' },
  'ludy_finance.portal_invoice_list.buyer_tax_code': { kind: 'tax_code', handling: 'keep_legal', reason: "The tax portal's invoice list, kept like the books" },
  'ludy_finance.portal_invoice_row.buyer_tax_code': { kind: 'tax_code', handling: 'keep_legal', reason: "The tax portal's invoice list, kept like the books" },
  'ludy_finance.portal_invoice_row.seller_tax_code': { kind: 'tax_code', handling: 'keep_legal', reason: "The tax portal's invoice list, kept like the books" },
  'ludy_finance.portal_invoice_row.seller_name': { kind: 'name', handling: 'keep_legal', reason: "The tax portal's invoice list, kept like the books" },
  'ludy_finance.portal_invoice_row.buyer_name': { kind: 'name', handling: 'keep_legal', reason: "The tax portal's invoice list, kept like the books" },
  'ludy_finance.tax_filing_receipt.file_name': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'Filename of an archived electronic tax filing receipt, append-only and kept by law (Accounting Law 88/2015, Art. 41)',
  },
  'ludy_finance.tax_risk_explanation.explanation': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'Append-only accountant explanation for a tax risk audit finding, kept with the books by law (Accounting Law 88/2015, Art. 41) (#8645)',
  },
  'ludy_finance.period_review_query.subject': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'External accountant period review query subject tied to books periods/vouchers, kept with the books by law (Accounting Law 88/2015, Art. 41) (#12905)',
  },
  'ludy_finance.period_review_query.question': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'External accountant period review query details tied to books periods/vouchers, kept with the books by law (Accounting Law 88/2015, Art. 41) (#12905)',
  },
  'ludy_finance.period_review_query.replies': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'Structured period review query replies between business and external accountant, kept with the books by law (Accounting Law 88/2015, Art. 41) (#12905)',
  },
  'ludy_finance.period_review_signoff.notes': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'Per-entity external accountant period review sign-off notes, kept with the books by law (Accounting Law 88/2015, Art. 41) (#12905)',
  },
  // Free text that can name a person (#1948): searched for the value anywhere inside it. Social's posts and comments
  // are left out while Social is paused (decision D5).
  'ludy_kernel.activity.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A line of a record's timeline, which may quote a person's email or phone; the value is replaced inside it",
  },
  'ludy_kernel.task_comment.body': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'A comment on a task is an append-only record of the work, which the erase command cannot change; it goes with the org',
  },
  'ludy_finance.journal_entry.description': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'The description of a posted journal entry is part of the books, append-only and anchored in the WORM archive',
  },
  'ludy_finance.cash_voucher.description': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'The reason written on a phiếu thu or phiếu chi is part of the accounting voucher, append-only and kept by law (Accounting Law 88/2015, Art. 41)',
  },
  'ludy_finance.journal_voucher.description': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'The reason written on a journal voucher is part of the accounting voucher, append-only and kept by law (Accounting Law 88/2015, Art. 41)',
  },
  // MISA AMIS's own text for a voucher it refused (#4015): untrusted, at most 500 characters, and it may quote a party's name, tax code or an invoice number. An erasure clears the whole text of a refused row that
  // mentions the value and keeps the row and its state (ludy_finance.personal_data_clear_misa_amis_push_reason); a short number is left and listed, as in the activity lines.
  'ludy_finance.misa_amis_push.reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: "MISA AMIS's own words for a voucher it refused, which may quote a party or an invoice; an erasure clears the text of a refused row that mentions the value and keeps the row's state",
  },
  // The tax code a MISA catalogue check looked a party up by (#4112): the key of one stored result (matched, unknown or ambiguous) per party of a connection's batch. An erasure deletes the party's rows
  // whole (the row holds nothing but the key, the state and the matched entry's code and id), and the next check files them anew. Item rows hold an item code and are not matched.
  'ludy_finance.misa_amis_match.match_key': {
    kind: 'tax_code',
    handling: 'erase',
    reason: "The tax code a check of a MISA AMIS connection looked a party up by; an erasure deletes the party's stored results and the next check makes them anew",
  },
  // The name of the catalogue entry a MISA catalogue check proposed for a party with no tax code (#4124): it can be a person's name (a household business), so it is kept on the proposal row alone, cleared when a
  // person confirms it (the row is replaced by one that holds the code only) and deleted with the party it was proposed for when an erasure reaches that party (a name is never a probe); the next check proposes the
  // entry anew if the books still carry the party.
  'ludy_finance.misa_amis_match.candidate_name': {
    kind: 'name',
    handling: 'erase',
    reason: "The name of the MISA catalogue entry proposed for a party with no tax code; an erasure that reaches the party deletes its name matches and the next check makes them anew",
  },
  // The preview of a column check on an unrecognised marketplace order report (#4036): at most 20 parsed lines (order no, line key, SKU, item name, variation, quantity, amount, status) a member looks at before
  // anything is saved. A line can carry a buyer's text when an unflagged column is mapped to a text field (the limit stated in #4178). An erasure deletes the check whose preview quotes the value (the file stays; the
  // person asks again); the preview is also deleted with its file, with the org, and by the nightly retention seven days after the check finished.
  'ludy_finance.marketplace_column_check.preview': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The preview of an order report's parsed lines, which may quote a buyer when a column was mapped by hand; an erasure deletes the check that quotes the value and the member asks again",
  },
  // The raw body of a bank feed provider's signed notice waiting for the worker (#4203, Tingee S3): the transfer content and the payer's name as the provider sent them. A claim deletes it when the worker takes it; any notice
  // older than ten minutes is deleted by the next claim or the nightly sweep (so a worker that is down leaves it until then); it is never logged, is deleted by an erasure that its text mentions, and goes with the hook, the connection and the org.
  'ludy_finance.bank_feed_webhook_notice.body': {
    kind: 'free_text',
    handling: 'erase',
    // A machinery table closed to the tenant role: the finder does not read it, and the erasure goes through ludy_finance.personal_data_erase_bank_feed_notice.
    machinery: true,
    reason: "The raw body of a bank feed provider's signed notice, which carries the transfer content and the payer's name: deleted when the worker claims it, and any notice older than ten minutes by the next claim or the nightly sweep; also deleted by an erasure whose value its text mentions, and with the connection and the org",
  },
  // The raw body of a payment collection provider's signed webhook notice waiting for the worker (#12908, Wave 25-1): carries payer/transfer text; deleted on worker claim or 10-minute sweep and via personal_data_erase_payment_collection_notice.
  'ludy_finance.payment_collection_webhook_notice.body': {
    kind: 'free_text',
    handling: 'erase',
    machinery: true,
    reason: "The raw body of a payment collection provider's signed webhook notice waiting for the worker (#12908): deleted when the worker claims it, and any notice older than ten minutes by the next claim or the nightly sweep; also deleted by an erasure whose value its text mentions, and with the connection and the org",
  },
  // The raw body of a marketplace push waiting for the worker (#4316, S1 of #4315): ids, statuses and times in the subscribed order, return and authorization topics, but a seller can subscribe chat or address topics, so
  // it is treated as personal data. A claim deletes it when the worker takes it; any push older than ten minutes is deleted by the next claim or the nightly sweep; it is never logged, is deleted by an erasure that its text
  // mentions, and goes with the hook, the connection and the org.
  'ludy_finance.marketplace_hook_notice.body': {
    kind: 'free_text',
    handling: 'erase',
    // A machinery table closed to the tenant role: the finder does not read it, and the erasure goes through ludy_finance.personal_data_erase_marketplace_hook_notice.
    machinery: true,
    reason: "The raw body of a marketplace's signed push, which holds ids, statuses and times (and could hold a buyer's message or address if a seller subscribed such a topic): deleted when the worker claims it, and any push older than ten minutes by the next claim or the nightly sweep; also deleted by an erasure whose value its text mentions, and with the hook, the connection and the org",
  },
  // More free text (#1961): a task's title and description, which members and agents write, are replaced where they
  // quote the value; a bank statement line and a journal line's memo are kept.
  'ludy_kernel.task.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A task's title, which may quote a person's email or phone; the value is replaced inside it",
  },
  'ludy_kernel.task.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A task's description, which may quote a person's email or phone; the value is replaced inside it",
  },
  'ludy_kernel.task.checklist': {
    kind: 'free_text',
    handling: 'erase',
    jsonbSteps: true,
    reason: "A task's checklist steps, which may quote a person's email or phone; each matching step text is redacted in place",
  },
  // Structured Vy workspace activity timeline steps (#13278): summary is bounded free text that may quote a person's email or phone and is redacted in place; detail holds IDs/codes/counts only.
  'ludy_kernel.vy_activity_step.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A Vy workspace activity timeline step's summary, which may quote a person's email or phone; the value is replaced inside it (#13278)",
  },
  // Personal Vy topic channels (#13588): name is bounded free text private to its member (own_member_vy_channel).
  // Org-wide PDPL erasure redacts matching names across all members in place via the owner-only
  // ludy_kernel.personal_data_redact_vy_channels definer without exposing other members' channel text, and
  // reports other members' matches by count only via ludy_kernel.personal_data_count_vy_channels.
  'ludy_kernel.member_vy_channel.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A member's own Vy topic channel name, which may quote a person's email or phone; org-wide PDPL erasure redacts matching rows across all members in place via an owner-only definer without disclosing other members' channel text, and rows go with the member or org (#13588)",
  },
  // Recurring Vy routines (#13418): free-text name, description, instruction, and non-private run summaries may quote a person's email or phone and are redacted in place; member email erasure also halts routines owned by that member and clears triggered_by_user_id.
  'ludy_kernel.vy_routine.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A Vy routine's name, which may quote a person's email or phone; the value is replaced inside it (#13418)",
  },
  'ludy_kernel.vy_routine.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A Vy routine's description, which may quote a person's email or phone; the value is replaced inside it (#13418)",
  },
  'ludy_kernel.vy_routine.instruction': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A Vy routine's instruction prompt, which may quote a person's email or phone; the value is replaced inside it (#13418)",
  },
  'ludy_kernel.vy_routine_run.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A Vy routine run's executive summary, which may quote a person's email or phone; the value is replaced inside it (#13418)",
  },
  'ludy_finance.bank_line.description': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: "A line of an imported bank statement as the bank wrote it, evidence for the books; append-only and kept by law (Accounting Law 88/2015, Art. 41)",
  },
  'ludy_finance.bank_line.counterparty_account': {
    kind: 'account_number',
    handling: 'keep_legal',
    reason: "The other side's account number (its digits) on an imported bank statement line (#2402); evidence for the books, append-only and kept by law (Accounting Law 88/2015, Art. 41). Found by a code of 8 to 20 digits: an account of 6 or 7 digits cannot be searched, since such a short value would also match amounts in free text. The learned rule that points at a party by it holds only a keyed hash, and goes when the erasure reaches the party",
  },
  // The learned rule behind a statement line (#2402, #2484): only a keyed HMAC of a payer's name or of a counterparty account number, never the value. Found by no probe (kind 'other' matches nothing),
  // removed by the erasure in two ways: with the party it points at, and by the digits of an account number (8 to 20, the finder's own gate), which also drops a rule whose party never matched.
  'ludy_finance.bank_party_rule.key_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: "Keyed HMAC-SHA256 of the payer name or the counterparty account number a learned bank-line rule points at a party by (never the value itself). The erasure deletes the rules of a party it removes, and the rule of an account number it is given (8 to 20 digits); it appears in no export and no audit detail",
  },
  'ludy_finance.bank_party_rule.account_mask': {
    kind: 'other',
    handling: 'erase',
    reason: 'Masked counterparty account tail (at most 4 trailing digits, e.g. ****1234) on a learned account bank-line rule (#6432). Non-searchable under kind other; deleted whole when the rule is removed by party or account-number erasure',
  },
  // The learned account rule behind a statement line with no party (#5427): only an org-bound keyed HMAC of the line's distinctive words (often a payer's name), never the words. No probe reaches it (the finder searches by email, phone or digits, and
  // kind 'other' matches nothing), and no party links it to a person, so an erasure does not touch it; the line it was learned from is kept by law, and an owner or admin removes a rule in Settings (finance.bank_account_rule.remove, audited).
  'ludy_finance.bank_account_rule.key_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: "Org-bound keyed HMAC-SHA256 of the distinctive words of a bank statement line with no party, which may be a payer's name (never the words themselves), pointing at a chart account (#5427). It cannot be searched or matched back to a person, so an erasure does not delete it; the statement line it was learned from is evidence kept by law (Accounting Law 88/2015, Art. 41), and an owner or admin can remove a rule in Settings. It appears in no export and no audit detail, and goes with the org",
  },
  // The result of an extraction (#2484): the text and figures read from an uploaded file. Staged bank statement versions are the ones that hold a person's data (payer names and account numbers) before a person decides them.
  'ludy_kernel.extraction.result': {
    kind: 'other',
    handling: 'keep_record',
    reason: "The result of reading an uploaded file. A bank statement version is staged until a person decides it (or the org leaves) and the staged version is deleted 90 days after the decision (#2195, finance.bank.statement_rows_purge); the erasure does not search or remove a staged version and never says it found or removed one. An invoice read (e-invoice XML, PDF, image) copies the seller's and the buyer's name, tax code, address, email, phone and bank account: the finder and the erasure COUNT the reads that hold a searched tax code, email, phone or account number (never a name) and report them as kept, never listed or removed (#6389): keep_legal when the invoice is posted or its original file is under an evidence hold, keep_record otherwise. No retention exists yet for the reads of invoices that are not posted (asked of the accountant, #61)",
  },
  // The proposal raised from an invoice read (#6389): the same seller and buyer, counted and reported as kept by the finder and the erasure like the read itself, never listed or removed.
  'ludy_kernel.proposal.payload': {
    kind: 'other',
    handling: 'keep_record',
    reason: "The payload of a proposal: for an invoice, the seller's and the buyer's name, tax code, address, email, phone and bank account as read. The finder and the erasure COUNT the proposals that hold a searched tax code, email, phone or account number (never a name) and report them as kept, never listed or removed (#6389): keep_legal when the invoice is posted (the approval trail the books keep), keep_record otherwise, with no retention yet for an invoice that is not posted (asked of the accountant, #61)",
  },

  // The name of a stored file (#6403, found by #6398): an invoice scan is often named after its seller (a tax code, a name), so the column holds personal data, classed pii in the kernel manifest.
  'ludy_kernel.file.filename': {
    kind: 'other',
    handling: 'keep_record',
    reason: "The name a file was uploaded under, which can carry a person's name, tax code, email or account number (an invoice scan named after its seller). The finder and the erasure COUNT the files of invoices (a file an invoice read was made from, or one a purchase document names) whose name holds a searched email or digits and report them as kept, never listed or changed (#6398): keep_legal when the invoice is posted or its original is under an evidence hold, keep_record otherwise. The name of any other file is not searched here (a note attachment's name has its own entry in ludy_notes). No retention exists yet for the files of invoices that are not posted (asked of the accountant, #61)",
  },
  'ludy_finance.journal_line.memo': {
    kind: 'free_text',
    handling: 'keep_legal',
    reason: 'The memo of a posted journal line is part of the books, append-only and anchored in the WORM archive with its entry',
  },
  // Social.
  'ludy_social.report_branding.display_name': { kind: 'name', handling: 'keep_org', reason: "The agency's name on its white-label client reports (#1053), the business itself" },
  'ludy_social.report_schedule.recipients': { kind: 'email_list', handling: 'erase', reason: 'Addresses a scheduled client report is mailed to' },
  'ludy_social.review_feedback.reviewer_name': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Review feedback is an append-only record of what a client said about a post; it is removed with the org',
  },
  'ludy_social.review_feedback.body': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Review feedback comment text (including pinned feedback on public review links, #9796) is an append-only record of what a client said about a post; it is removed with the org',
  },
  // Social listening mentions and reviews (#9894): author and free-text fields redacted in place on erasure while keeping the row and triage status intact.
  'ludy_social.listening_item.author_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Author display name on an ingested social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  'ludy_social.listening_item.author_handle': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Author social handle on an ingested social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  'ludy_social.listening_item.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional title on an ingested social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  'ludy_social.listening_item.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Mention or review body on an ingested social listening item (#9894): replaced with the erasure mark while keeping the row structure',
  },
  'ludy_social.listening_item.external_url': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Source URL on an ingested social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  'ludy_social.listening_item.triage_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Human triage note on a social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  'ludy_social.listening_item.ai_reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uy AI triage rationale on a social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  'ludy_social.listening_item.ai_reply_draft': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uy AI suggested reply draft on a social listening mention or review (#9894): cleared on erasure while keeping the row structure',
  },
  // Campaign landing pages and PII-free submission metadata (#12123): visitor PII lives only in Hộp thư conversation and CRM party.
  'ludy_social.landing_page.email_consent_label': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Org-configured email opt-in checkbox copy on a campaign landing page (#12123), not personal data of a person',
  },
  'ludy_social.landing_page.email_sequence_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'UUID reference to an org-configured email sequence on a campaign landing page (#12123), not personal data',
  },
  'ludy_social.landing_page_submission.email_contact_point_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'UUID reference to ludy_kernel.contact_point (#12123); the email value itself lives on contact_point and is erased there',
  },
  'ludy_social.landing_page_submission.email_sequence_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Snapshot UUID of the email sequence selected on the landing page at submission time (#12123), not personal data',
  },
  'ludy_social.landing_page_submission.email_enrollment_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'UUID reference to ludy_email.sequence_enrollment (#12123), not personal data',
  },
  'ludy_social.landing_page_submission.email_marketing_consent': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean marketing opt-in flag on a PII-free landing page submission row (#12123), not personal data',
  },
  // Notes and to-dos (#1678, notes step N9, ADR-0037 section 5): free text a member wrote, which may name or describe a
  // person. A shared note is listed with its text; a private note and every to-do (always private) are counted per
  // author, never shown, and the erasure deletes them once their author was told. The folded search words are rebuilt
  // from the text, so they are not searched themselves.
  'ludy_notes.note.title': { kind: 'free_text', handling: 'erase', reason: 'A shared note: the erasure edits the value out of its title, body and tags, and the note stays', privateRows: 'unless_shared' },
  'ludy_notes.note.body': { kind: 'free_text', handling: 'erase', reason: 'A shared note: the erasure edits the value out of its title, body and tags, and the note stays', privateRows: 'unless_shared' },
  'ludy_notes.note.tags': { kind: 'free_text', handling: 'erase', reason: 'A shared note: the erasure edits the value out of its title, body and tags, and the note stays', privateRows: 'unless_shared', list: true },
  'ludy_notes.note.verified_signoff_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional SOP sign-off note (#11751): on a shared note, the erasure redacts the value out of it in place (or clears all sign-off fields when title or body changed); on a private note, counted per author and deleted once the author was told',
    privateRows: 'unless_shared',
  },
  // Review comments on shared org notes (#8778, Wave 19B Slice 2): free text redacted in place on erasure.
  'ludy_notes.note_comment.section_heading': { kind: 'free_text', handling: 'erase', reason: 'Optional section heading anchor on a shared note review comment (#8778): the erasure redacts the value out of it and clears it if empty' },
  'ludy_notes.note_comment.body': { kind: 'free_text', handling: 'erase', reason: 'Review comment text on a shared note (#8778): the erasure redacts the value out of it in place while keeping the thread structure' },
  // The metadata copy of a member's live notes for the member-bound MCP grant (#7656): a trigger on ludy_notes.note rewrites it whenever the note's title or tags change, so the erasure of a
  // shared note edits the copy with it, and a private note's copy goes when the note is deleted. The finder reads the notes themselves, so it skips the copy.
  'ludy_notes.note_meta.title': { kind: 'free_text', handling: 'erase', machinery: true, reason: "A trigger-kept copy of a note's title: the erasure edits the note and the trigger rewrites the copy; a private note's copy goes with the note" },
  'ludy_notes.note_meta.tags': { kind: 'free_text', handling: 'erase', machinery: true, list: true, reason: "A trigger-kept copy of a note's tags: the erasure edits the note and the trigger rewrites the copy; a private note's copy goes with the note" },
  'ludy_notes.note.search': { kind: 'other', handling: 'erase', reason: "The folded search words of a note's title, tags, body and attachments, rebuilt from them" },
  'ludy_notes.attachment.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Filename of a note attachment: on a shared note, the erasure deletes the attachment and queues its blob; on a private note, counted per author and deleted once the author was told',
    privateRows: 'unless_shared',
  },
  'ludy_notes.attachment.extracted_text': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Extracted text of a note attachment: on a shared note, the erasure deletes the attachment and queues its blob; on a private note, counted per author and deleted once the author was told',
    privateRows: 'unless_shared',
  },
  'ludy_notes.attachment.search': { kind: 'other', handling: 'erase', reason: "The folded search words of a note attachment's filename and extracted text, rebuilt from them" },
  'ludy_notes.notebook.name': { kind: 'free_text', handling: 'erase', reason: 'A shared notebook: the erasure edits the value out of its name and stack name, and the notebook stays; a private notebook is counted per author and deleted once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.notebook.stack_name': { kind: 'free_text', handling: 'erase', reason: 'A shared notebook stack name: the erasure edits the value out of its name and stack name, and the notebook stays; a private notebook is counted per author and deleted once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.todo.title': { kind: 'free_text', handling: 'erase', reason: 'Free text of a to-do, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.todo.details': { kind: 'free_text', handling: 'erase', reason: 'Free text of a to-do, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.todo.checklist': { kind: 'free_text', handling: 'erase', reason: 'Steps of a to-do, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.todo.tags': { kind: 'free_text', handling: 'erase', reason: 'Tags of a to-do, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always', list: true },
  'ludy_notes.todo.search': { kind: 'other', handling: 'erase', reason: "The folded search words of a to-do's title, details, tags and steps, rebuilt from them" },
  'ludy_notes.todo_list.name': { kind: 'free_text', handling: 'erase', reason: 'Name of a personal to-do list, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.todo_list.sections': { kind: 'free_text', handling: 'erase', reason: 'Section names of a personal to-do list, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.todo_filter.name': { kind: 'free_text', handling: 'erase', reason: 'Name of a personal saved smart filter, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.todo_filter.icon': { kind: 'other', handling: 'not_personal', reason: 'Strict lowercase-letter/hyphen icon slug (^[a-z][a-z-]{0,31}$, no digits or @), never holds personal data' },
  'ludy_notes.todo_filter.criteria': { kind: 'free_text', handling: 'erase', reason: 'Search query and tag criteria of a personal saved smart filter, private to its owner: counted per owner, never shown, and deleted by the erasure once the owner was told', privateRows: 'always' },
  'ludy_notes.note_template.name': { kind: 'free_text', handling: 'erase', reason: 'A shared note template: the erasure edits the value out of its name, title, body and tags, and the template stays; a private template is counted per author and deleted once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.note_template.title': { kind: 'free_text', handling: 'erase', reason: 'A shared note template: the erasure edits the value out of its name, title, body and tags, and the template stays; a private template is counted per author and deleted once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.note_template.body': { kind: 'free_text', handling: 'erase', reason: 'A shared note template: the erasure edits the value out of its name, title, body and tags, and the template stays; a private template is counted per author and deleted once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.note_template.tags': { kind: 'free_text', handling: 'erase', reason: 'A shared note template: the erasure edits the value out of its name, title, body and tags, and the template stays; a private template is counted per author and deleted once the author was told', privateRows: 'unless_shared', list: true },
  'ludy_notes.note_version.title': { kind: 'free_text', handling: 'erase', reason: 'A version snapshot of a shared note: the erasure deletes matching snapshots; snapshots of a private note are counted with the note and deleted with it once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.note_version.body': { kind: 'free_text', handling: 'erase', reason: 'A version snapshot of a shared note: the erasure deletes matching snapshots; snapshots of a private note are counted with the note and deleted with it once the author was told', privateRows: 'unless_shared' },
  'ludy_notes.note_version.tags': { kind: 'free_text', handling: 'erase', reason: 'A version snapshot of a shared note: the erasure deletes matching snapshots; snapshots of a private note are counted with the note and deleted with it once the author was told', privateRows: 'unless_shared', list: true },
  'ludy_notes.note_share_link.allowed_emails': {
    kind: 'email_list',
    handling: 'erase',
    reason: 'Optional reader email allowlist on a shared note public link (#8344); erased on matching email (and revokes the link if empty)',
  },
  'ludy_notes.note_share_otp.email': {
    kind: 'email',
    handling: 'erase',
    machinery: true,
    reason: 'Ephemeral public note share link OTP challenge address (#8344); erased by ludy_notes.personal_erase_note_share_machinery and swept nightly',
  },
  'ludy_notes.note_share_otp.email_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'Keyed SHA-256 hash on ephemeral public note share link OTP row (#8344); row is deleted together with note_share_otp.email on erasure',
  },
  'ludy_notes.notebook_share_link.allowed_emails': {
    kind: 'email_list',
    handling: 'erase',
    reason: 'Optional reader email allowlist on a shared multi-page wiki notebook link (#10619); erased on matching email (and revokes the link if empty)',
  },
  'ludy_notes.notebook_share_otp.email': {
    kind: 'email',
    handling: 'erase',
    machinery: true,
    reason: 'Ephemeral public wiki notebook share link OTP challenge address (#10619); erased by ludy_notes.personal_erase_notebook_share_machinery and swept nightly',
  },
  'ludy_notes.notebook_share_otp.email_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'Keyed SHA-256 hash on ephemeral public wiki notebook share link OTP row (#10619); row is deleted together with notebook_share_otp.email on erasure',
  },
  'ludy_notes.sop_onboarding_pack.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title of an onboarding SOP pack (#10619); matching personal data is redacted in place while keeping the pack usable',
  },
  'ludy_notes.sop_onboarding_pack.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional description of an onboarding SOP pack (#10619); matching personal data is redacted in place or cleared if empty',
  },
  'ludy_notes.sop_onboarding_pack.role_label': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional role label on an onboarding SOP pack (#10619); matching personal data is redacted in place or cleared if empty',
  },
  // Meetings (ADR-0047 points 7 and 11, issues #2579, #2594): a recording holds voices (its file references are not classified: a column named file_id is shared by every table, and a class on that name would force auditValue on every file fact of the books), and
  // what was said, summarized and promised may name or describe a person. The text columns are free text the finder searches (freeTextMatch): the rows an actor reads
  // are listed like any other (row security keeps an attendees-only meeting and every draft to its readers), and what the owner cannot read is counted per recorder through
  // ludy_meetings.personal_matches, never listed. A person's request is also answered by deleting the meeting, which the recorder does (meetings.meeting.delete) and an
  // owner may do without reading it (meetings.meeting.owner_delete, R3); the nightly job deletes every meeting at its own text date and shreds audio and video at theirs.
  'ludy_meetings.meeting.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A meeting's title, which may name a person: found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting (its recorder, an owner for a personal-data request, or the retention job)",
  },
  // The place of a meeting (#5013, #5014): one line the recorder types for the biên bản ("Phòng họp tầng 3, 12 Nguyễn Huệ"), which may name or describe a person or an address. It is handled as the title is: the finder
  // lists it where the actor reads the meeting (ludy_meetings.personal_row_ids, with the title as one hit of kind 4), counts it per recorder where the owner cannot (ludy_meetings.personal_matches, as a title), and the
  // erasure redacts the value in it by the rule of the title (ludy_meetings.personal_erase, counted in the titles, cut to 200 characters). A place the owner cannot read is part of the stamp of the notice (ludy_meetings.text_stamp),
  // so a place added or changed after a notice is not covered by it; a meeting with no place keeps the stamp it had. It goes with the meeting (the recorder's delete, an owner's delete, the retention job, the org purge).
  'ludy_meetings.meeting.place': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The place of a meeting, which may name or describe a person or an address: found where the actor reads the meeting; counted per recorder where the owner cannot; the owner's erasure edits the value out of it as out of a meeting title; deleted with the meeting (its recorder, an owner for a personal-data request, the retention job or the org purge)",
  },
  // The transcript (ADR-0047 point 7, issue #2578): what was said and who it is attributed to. A draft is the recorder's alone and
  // a published line is read by the meeting's readers.
  'ludy_meetings.transcript_segment.text': {
    kind: 'free_text',
    handling: 'erase',
    reason: "What was said in a meeting, which may name or describe a person: found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting (its recorder, an owner, or the retention job)",
  },
  // The live preview of a meeting being recorded or not yet replaced by a batch transcript (ADR-0052 L4a-2, #3110, #6004):
  // persisted up to 30 days via meeting_draft_purge and readable only by the recorder. The finder lists matching lines for
  // the recorder (personal_row_ids kind 8) and counts unreadable matches per recorder (personal_matches); personal_erase
  // redacts live_line.text in-place (preserving seq and created_at so active capture windows stay monotonic), either
  // immediately for the recorder or after a 24h notice for other owners.
  'ludy_meetings.live_line.text': {
    kind: 'free_text',
    handling: 'erase',
    reason:
      'What was said in a live recording preview before batch transcription replaced it, which may name or describe a person: found for its recorder, counted per recorder where the owner cannot read, redacted in place on request, and auto-purged after 30 days, on meeting deletion, or 30 days after the recorder is removed',
  },
  // Short-lived Vy daily briefing prep lines (#5080, ADR-0049): held privately for the opted-in member for at most 36 hours.
  // No finder reads them; counts per org are reported via morning_brief_lines_counts(), matching rows are erased via
  // morning_brief_lines_erase() and personal_erase(), and rows cascade with meeting deletion, member removal, retention purge, and org purge.
  'ludy_meetings.morning_brief_lines.lines': {
    kind: 'free_text',
    handling: 'erase',
    privateRows: 'always',
    reason: 'Short-lived Vy daily briefing prep lines of each member (auto-expire within 36 hours): held privately for that member, deleted on meeting delete, member removal, retention purge, archive shred, org purge, or personal-data erasure',
  },
  // Short-lived 36h post-meeting AI summary email previews (#13619, ADR-0049): held privately for render-time sealed delivery.
  // No finder reads them; counts per org are reported via summary_mail_preview_counts(), matching rows are erased via
  // summary_mail_preview_erase_for(), and rows cascade on expiry, redaction, meeting deletion, member removal, draft/text purge, and org purge.
  'ludy_meetings.summary_mail_preview.summary': {
    kind: 'free_text',
    handling: 'erase',
    privateRows: 'always',
    reason: 'Short-lived post-meeting AI summary preview text held for at most 36 hours for sealed mail rendering: deleted on expiry, redaction, meeting delete, member removal, draft/text purge, org purge, or personal-data erasure',
  },
  'ludy_meetings.summary_mail_preview.decisions': {
    kind: 'free_text',
    handling: 'erase',
    privateRows: 'always',
    reason: 'Short-lived post-meeting AI summary preview decisions held for at most 36 hours for sealed mail rendering: deleted on expiry, redaction, meeting delete, member removal, draft/text purge, org purge, or personal-data erasure',
  },
  'ludy_meetings.summary_mail_preview.action_items': {
    kind: 'free_text',
    handling: 'erase',
    privateRows: 'always',
    reason: 'Short-lived post-meeting AI summary preview action items held for at most 36 hours for sealed mail rendering: deleted on expiry, redaction, meeting delete, member removal, draft/text purge, org purge, or personal-data erasure',
  },
  // Pre-meeting facts draft of a member for an event or booking tied to a contact (#4991 PM1): held privately for that member alone,
  // erased via ludy_meetings.meeting_brief_draft_erase() when matching the probe text or a matched contact, and cascaded on contact delete,
  // member removal, meeting deletion, and org purge.
  'ludy_meetings.meeting_brief_draft.body': {
    kind: 'free_text',
    handling: 'erase',
    privateRows: 'always',
    reason: 'Pre-meeting facts draft of each member tied to a contact and event: held privately for that member, deleted on contact deletion, member removal, meeting deletion, org purge, or personal-data erasure',
  },
  // The machine translation of a meeting's summary (meetings integrations E1, issue #3184): a member's own Vy's translation of the summary, its decisions and its item titles, private to the
  // member who asked. No finder, owner or admin reads it; it goes with the meeting, with the summary it translated, and an erasure that touches the meeting DROPS it (never redacts it:
  // a name cannot be located reliably in another language), so a request is answered the way it is for the transcript.
  'ludy_meetings.translation.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A machine translation of a meeting's summary, which may name or describe a person: read by the member who asked alone, deleted with the meeting (its recorder, an owner, the retention job or the org purge), with the summary it translated, and 30 days after the member who asked was removed (the former-member purge of their Vy data), and dropped, not redacted, by an erasure that touches the meeting",
  },
  // The second-language version of a meeting's published minutes (Meetings, issue #4777): the text the recorder reviewed, edited and published beside the original, read by every reader of the
  // meeting. It holds no figure, link, address or number that identifies someone (8 digits or more) that its original does not hold ITSELF, each one by name: the publish command (versionTextProblem,
  // modules/meetings/src/minutes-version.ts) holds the text to the database's own matching (text_mention_pattern, here the probe's), from the safe side: on the texts as stored and on their NFKC fold, an address is a
  // whole word with an "@" (the characters the pattern refuses beside an address stay part of it) and a number is each run of 8 to 20 digits the pattern can find, with its own boundary rules and
  // leading zeros kept, so what the pattern finds in a version it finds in the original (a db test holds the code to the real function). So the finder reads the person's value in the original and a
  // redaction of the original reaches the version by the database: it DROPS the version (never redacts it: a name cannot be located reliably in another language) the moment the published
  // summary, a decision or an action item title changes, is replaced or is unpublished, and it goes with the meeting (the recorder, an owner, the retention job or the org purge). ludy_meetings.personal_erase also
  // DROPS it directly (#4857), for every meeting the erasure touches and whether or not the original could be redacted, so no path depends on those triggers alone.
  'ludy_meetings.minutes_version.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The recorder's reviewed translation of a meeting's published minutes, which may name or describe a person: read where the actor reads the meeting, deleted with the meeting (its recorder, an owner, the retention job or the org purge) and with the minutes it sits beside, and dropped, not redacted, by an erasure that touches the meeting",
  },
  // The body of a minutes-webhook event waiting to be sent (meetings integrations A6, issue #3164): the title, summary, decisions and action items the recorder ticked, copied at publish and kept
  // only while the event waits. The database wipes it (sets it to NULL) the moment the delivery settles, and drops a waiting event, wiping it, when the meeting's title, its published summary or
  // decisions or an action item change (which is what the erasure's redaction does), when the hook is turned off or its address changes, when the member leaves, the owner turns the feature off, or
  // the meeting is deleted. No finder reads it; a copy already sent leaves Ludy and cannot be recalled (the screen says so).
  'ludy_meetings.hook_delivery.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The text of minutes the recorder chose to send to their own address, which may name or describe a person: kept only while the event waits (minutes, at most 8 hours), wiped when it is sent, fails or is dropped, and dropped, wiped, by an erasure that touches the meeting's text, by the member turning the hook off or changing its address, and with the meeting, the member and the org; a copy already sent cannot be recalled",
  },
  // The recorder's own rough notes of a meeting (meetings integrations A5, issue #3163): typed by the recorder, read, written and deleted by the recorder alone (row security: an owner, an
  // admin, an attendee, an agent and the system context read none). The finder lists the row for the recorder acting as owner (ludy_meetings.personal_row_ids, kind 5) and counts the notes of
  // other recorders per recorder (ludy_meetings.personal_note_counts), never listing them. The org is the data controller: the owner's erasure redacts the value in the notes of every recorder
  // (ludy_meetings.personal_note_erase) and reports the count per recorder, as it deletes every member's translations of a touched meeting.
  'ludy_meetings.meeting_note.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The recorder's own rough notes of a meeting, which may name or describe a person: read by the recorder alone; the owner's erasure edits the value out of every recorder's notes and counts them per recorder; deleted with the meeting (its recorder, an owner for a personal-data request, the retention job or the org purge)",
  },
  // The chapters (table of contents) of a meeting (#3844): a short title and the second of the transcript line it starts at, typed by the recorder (or copied from a run of their own Vy, tainted until
  // they review it), a draft that only the recorder reads until they publish it with the minutes, then read by the readers of the meeting. A title may name a person, so it is handled as the title of a
  // meeting is, whatever the probes can match (the command refuses an email address and a run of eight or more digits in it, but nothing here rests on that): the finder lists it where the actor reads
  // the meeting (ludy_meetings.personal_row_ids, kind 6), counts it per recorder where the owner cannot (ludy_meetings.personal_matches, as a title), and the erasure redacts the value in it by the rule
  // of the other meeting rows (ludy_meetings.personal_erase, counted in the titles). It goes with the meeting, and a draft after 30 days.
  'ludy_meetings.meeting_chapter.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A chapter title of a meeting, which may name or describe a person: read by the recorder alone until published, then by the meeting's readers; the owner's erasure edits the value out of it as out of a meeting title; deleted with the meeting (its recorder, an owner for a personal-data request, the retention job or the org purge), and a draft 30 days after it was made",
  },
  // The labels the recorder puts on a meeting (#4955, #4964): up to five short plain-text tags ("Khách Hoa Sen", "Họp tuần") that the meetings list filters by. A label may still name a person (the
  // command refuses an "@", a line break and a run of seven digits, but nothing here rests on that), so it is handled as the title of a meeting is: the finder lists it where the actor reads the meeting
  // (ludy_meetings.personal_row_ids, kind 7), counts it per recorder where the owner cannot (ludy_meetings.personal_matches, as a title), and the erasure redacts the value in it by the rule of the title
  // (ludy_meetings.personal_erase, counted in the titles); a redaction that would leave two labels alike on one meeting drops the later one, so the label list never holds the same text twice. A label
  // that an owner cannot read is part of the stamp of the notice, so a label added after a notice is not covered by it. It goes with the meeting (the recorder's delete, an owner's delete, the org purge).
  'ludy_meetings.meeting_label.label': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A label the recorder put on a meeting, which may name or describe a person: read by the recorder and the meeting's readers; the owner's erasure edits the value out of it as out of a meeting title (or drops the label when the edit would repeat another label of the meeting); deleted with the meeting (its recorder, an owner for a personal-data request, the retention job or the org purge)",
  },
  // The title of an event of a member's own Google Calendar (meetings B1, issue #3165; widened for Unified Calendar #13243): a 52-day cache (7 days back to 45 ahead) kept only while the member's switch "Cho Ludy đọc tên và giờ
  // cuộc họp trong lịch" is on. Read by that member alone (row security: an owner, an admin, another member, an agent and the system context read none), so there is no finder and no
  // erasure of a value inside it: a request is answered the way it is for the live preview, by the member turning the read off, which deletes it at once, or by disconnecting the calendar.
  'ludy_meetings.calendar_agenda.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The title of an event of a member's own calendar, which may name or describe a person: a cache of the next 45 days and the last 7 days, read by that member alone, deleted at once when they switch the read off or disconnect the calendar, 7 days after the event ended at the next sync (a row the member linked to a meeting stays until that meeting goes), and with the org",
  },
  'ludy_meetings.calendar_agenda.attendee_email_hashes': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Keyed HMAC-SHA256 hashes (ludy_kernel.email_exact_hash) of synced calendar invitee emails used only to match CRM contacts (#4991 PM1); no raw email address is stored',
  },
  // The message of a post of approved minutes to a Slack or Teams channel waiting to be sent (meetings integrations B4, issue #3168): the title, day, summary, decisions, action items and link back, copied at
  // the recorder's click and kept only while the post is queued. The database DELETES the row the moment the post settles, and drops a queued post, deleting it, when the meeting's title, its published summary
  // or decisions or an action item change (which is what the erasure's redaction does), when the channel is removed or its saver stops standing (the job drops it), and with the meeting and the org. No finder
  // reads it; a copy already sent leaves Ludy and cannot be recalled (the dialog says so).
  'ludy_meetings.chat_post_body.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The text of minutes the recorder chose to post to a channel of the org, which may name or describe a person: kept only while the post waits (a minute or so, and at most 8 hours while the worker runs), deleted when it is sent, fails, is dropped or expires, dropped by an erasure that touches the meeting's text, and deleted with the channel, the meeting and the org; a copy already sent to the channel cannot be recalled and the dialog says so.",
  },
  'ludy_meetings.transcript_segment.speaker_label': {
    kind: 'free_text',
    handling: 'erase',
    reason: "The name a transcript line is attributed to (the recorder may set it to a real name): found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting",
  },
  // The folded words of a line's text (search across meetings, L2 #2589): a generated column rebuilt from the text by every UPDATE of it, so the erasure of a mention in a line
  // takes it out of the words in the same statement, and it goes with its row. Not searched itself.
  'ludy_meetings.transcript_segment.search': { kind: 'other', handling: 'erase', reason: "The folded search words of a transcript line's text, rebuilt from it by the database (a generated column): an erasure of a mention in the text takes it out of the words in the same statement, and they go with the line" },
  // The summary, the decisions and the action items (issue #2580): what was said, drafted by the recorder or copied from the result of their own Vy.
  'ludy_meetings.meeting_result.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A meeting's summary, which may name or describe a person: found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting (its recorder, an owner, or the retention job)",
  },
  'ludy_meetings.meeting_result.decisions': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A meeting's decisions, which may name or describe a person: found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting",
  },
  'ludy_meetings.action_item.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "What somebody said they would do, which may name a person: found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting (a task made from it keeps the title its confirmer saw, as the org's own work record)",
  },
  'ludy_meetings.action_item.who_drafted': {
    kind: 'free_text',
    handling: 'erase',
    reason: "Who, as said in the meeting, an action item was for: found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting",
  },
  'ludy_meetings.action_item.when_drafted': {
    kind: 'free_text',
    handling: 'erase',
    reason: "When, as said in the meeting, an action item was due (free words): found where the actor reads the meeting; counted per recorder where the owner cannot; deleted with the meeting",
  },
  'ludy_meetings.media_key.wrapped_key': {
    kind: 'other',
    handling: 'erase',
    reason: "The wrapped data key of a meeting's audio or video: deleting it is the shredding, and no copy of the ciphertext opens without it",
  },
  // The people payroll is run for (#2530, payroll plan 6.6). Their names and addresses are cleared by the owner's erasure of an ended employee after the retention
  // (hr.payroll.employee.erase), which also deletes the person's key; the finder does not match them by an email, a phone or a number (their numbers are sealed, below).
  'ludy_hr.payroll_employee.display_name': { kind: 'name', handling: 'erase', reason: "An employee's name; hr.payroll.employee.erase replaces it with a placeholder once the retention after the last day of work has passed" },
  'ludy_hr.payroll_employee.address': { kind: 'address', handling: 'erase', reason: "An employee's address; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_employee.birth_date': { kind: 'other', handling: 'erase', reason: "An employee's birth date; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_employee.bank_code': { kind: 'other', handling: 'erase', reason: "The code of the bank an employee is paid at (#2897); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_employee.phone': { kind: 'phone', handling: 'erase', reason: "An employee's contact phone number (#6515 Stage 11C); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_employee.emergency_contact': { kind: 'other', handling: 'erase', reason: "An employee's emergency contact note (#6515 Stage 11C); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_employee.work_permit_expires_on': { kind: 'other', handling: 'erase', reason: "A foreign employee's work permit expiry date; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_dependent.display_name': { kind: 'name', handling: 'erase', reason: "A dependent's name; hr.payroll.employee.erase replaces it with a placeholder together with its employee's record" },
  'ludy_hr.payroll_dependent.birth_date': { kind: 'other', handling: 'erase', reason: "A dependent's optional birth date; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.dependent_request.full_name': { kind: 'name', handling: 'erase', reason: "A dependent's name on a self-service registration draft; hr.payroll.employee.erase replaces it with a placeholder once the retention after the last day of work has passed" },
  'ludy_hr.dependent_request.birth_date': { kind: 'other', handling: 'erase', reason: "A dependent's birth date on a self-service registration draft; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.dependent_request.note': { kind: 'other', handling: 'erase', reason: "An employee's note on a dependent registration draft; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.dependent_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on a dependent registration draft; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.leave_request.reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text leave reason; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.leave_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's leave request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.leave_request.hospital_discharge_on': { kind: 'other', handling: 'erase', reason: "An employee's optional BHXH hospital discharge date on a sickness/maternity leave request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.leave_request.bhxh_certificate_no': { kind: 'other', handling: 'erase', reason: "An employee's optional BHXH certificate reference on a sickness/maternity leave request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.attendance_import_batch.source_filename': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Uploaded attendance machine file name on an import batch (no employee FK, immutable under attendance_import_batch_write_guard, deleted on org purge)',
  },
  'ludy_hr.bhxh_c12_reconcile.source_filename': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Uploaded BHXH C12 notice file name on a monthly reconciliation record (no employee FK, immutable under bhxh_c12_reconcile_write_guard, deleted on org purge)',
  },
  'ludy_hr.attendance_log.note': { kind: 'other', handling: 'erase', reason: "An employee's or HR admin's free-text note on a daily attendance log; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.attendance_correction_request.reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text attendance correction reason; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.attendance_correction_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's decision note on an employee's attendance correction request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.comp_off_entry.note': { kind: 'other', handling: 'erase', reason: "Optional manager or system note on an employee's comp-off ledger entry; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.attendance_qr_config.qr_secret_hash': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'Org/entity-scoped SHA-256 hash of the office attendance QR check-in token; identifies an office entity only, never an individual' },
  'ludy_hr.onboarding_submission.address': { kind: 'address', handling: 'erase', reason: "An employee's submitted onboarding address; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.onboarding_submission.birth_date': { kind: 'other', handling: 'erase', reason: "An employee's submitted onboarding birth date; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.onboarding_submission.bank_code': { kind: 'other', handling: 'erase', reason: "An employee's submitted bank code; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.onboarding_submission.note': { kind: 'other', handling: 'erase', reason: "An employee's onboarding checklist note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.onboarding_submission.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an onboarding submission; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.overtime_request.reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text overtime reason; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.overtime_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's overtime request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.probation_review.completed_tasks_snapshot': { kind: 'other', handling: 'erase', reason: "Task evidence snapshot recorded during an employee's probation review; hr.payroll.employee.erase resets it once the retention after the last day of work has passed" },
  'ludy_hr.probation_review.attendance_snapshot': { kind: 'other', handling: 'erase', reason: "Attendance evidence snapshot recorded during an employee's probation review; hr.payroll.employee.erase resets it once the retention after the last day of work has passed" },
  'ludy_hr.probation_review.review_note': { kind: 'other', handling: 'erase', reason: "Human reviewer note on an employee's probation evaluation; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.probation_review.ai_draft_note': { kind: 'other', handling: 'erase', reason: "Optional AI summary draft saved on an employee's probation evaluation; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.salary_advance_request.reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text salary advance reason; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.salary_advance_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's salary advance request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.salary_advance_request.cap_override_note': { kind: 'other', handling: 'erase', reason: "An optional note explaining a salary advance cap override; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.salary_advance_installment.note': { kind: 'other', handling: 'erase', reason: "Optional note on an employee's salary advance installment schedule entry; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_adjustment_item.reason': { kind: 'other', handling: 'erase', reason: "A manager's free-text note on an employee's retro pay or offset deduction item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_adjustment_item.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's payroll adjustment item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_request.destination': { kind: 'other', handling: 'erase', reason: "An employee's business trip destination text; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_request.purpose': { kind: 'other', handling: 'erase', reason: "An employee's free-text business trip purpose; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's business trip request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_expense.vendor_name': { kind: 'other', handling: 'erase', reason: "Merchant or supplier name on an employee's business trip expense receipt; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_expense.invoice_number': { kind: 'other', handling: 'erase', reason: "Invoice or receipt reference number on an employee's business trip expense item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_expense.description': { kind: 'other', handling: 'erase', reason: "An employee's free-text note on a business trip expense item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_expense.receipt_filename': { kind: 'other', handling: 'erase', reason: "Uploaded receipt filename on an employee's business trip expense item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.business_trip_expense.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's business trip expense item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.staff_expense_claim.vendor_name': { kind: 'other', handling: 'erase', reason: "Merchant or supplier name on an employee's staff expense claim; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.staff_expense_claim.invoice_number': { kind: 'other', handling: 'erase', reason: "Invoice or receipt reference number on an employee's staff expense claim; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.staff_expense_claim.description': { kind: 'other', handling: 'erase', reason: "An employee's free-text note on a staff expense claim; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.staff_expense_claim.receipt_filename': { kind: 'other', handling: 'erase', reason: "Uploaded receipt filename on an employee's staff expense claim; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.staff_expense_claim.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's note on an employee's staff expense claim; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.commission_plan.note': { kind: 'other', handling: 'erase', reason: "Optional note on a sales commission plan (which may be scoped to a single employee); hr.payroll.employee.erase clears it on employee-scoped plans once the retention after the last day of work has passed" },
  'ludy_hr.commission_statement_line.source_order_number': { kind: 'other', handling: 'erase', reason: "Reference label on a manual commission statement line; hr.payroll.employee.erase clears it on manual_batch lines while keeping CRM order numbers for statutory accounting audit trails" },
  'ludy_hr.commission_statement_line.note': { kind: 'other', handling: 'erase', reason: "Optional free-text note on an employee's sales commission statement line; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.commission_statement_line.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's decision note on an employee's sales commission statement line; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payroll_budget_plan.note': { kind: 'other', handling: 'keep_record', reason: 'Optional planning note on a legal-entity, department, or branch payroll budget cap (#11135 Stage 39D); has no employee link and is deleted with the org by org_purge' },
  'ludy_hr.headcount_budget_line.note': { kind: 'other', handling: 'keep_record', reason: 'Optional planning note on an approved headcount budget line (#11135 Stage 39D); has no employee link and is deleted with the org by org_purge' },
  'ludy_hr.global_deduction_rule.label': { kind: 'other', handling: 'erase', reason: "Display label on a Global Mode voluntary payroll deduction rule (#11624 Stage 40, which may reference an employee-specific reason); hr.payroll.employee.erase replaces it with a neutral constant on employee-scoped rules once retention has passed" },
  'ludy_hr.global_deduction_rule.note': { kind: 'other', handling: 'erase', reason: "Optional note on a Global Mode voluntary payroll deduction rule (#11624 Stage 40, which may be scoped to a single employee); hr.payroll.employee.erase deactivates and clears it on employee-scoped rules once the retention after the last day of work has passed" },
  'ludy_hr.employee_lifecycle_change.previous_job_title': { kind: 'other', handling: 'erase', reason: "Previous job title snapshot recorded on an employee's job/pay lifecycle change (#12518 Stage 43); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_lifecycle_change.new_job_title': { kind: 'other', handling: 'erase', reason: "New job title snapshot recorded on an employee's job/pay lifecycle change (#12518 Stage 43); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_lifecycle_change.reason_code': { kind: 'other', handling: 'not_personal', reason: 'Structured lifecycle change reason code (for example merit, promotion, restructure); describes the HR workflow category, not personal data' },
  'ludy_hr.employee_lifecycle_change.note': { kind: 'other', handling: 'erase', reason: "Free-text requester note on an employee's job/pay lifecycle change (#12518 Stage 43); hr.payroll.employee.erase redacts it to '[erased]' once the retention after the last day of work has passed" },
  'ludy_hr.employee_lifecycle_change.decision_note': { kind: 'other', handling: 'erase', reason: "Free-text approver decision note on an employee's job/pay lifecycle change (#12518 Stage 43); hr.payroll.employee.erase redacts it to '[erased]' once the retention after the last day of work has passed" },
  'ludy_hr.contract_addendum.change_summary': { kind: 'other', handling: 'erase', reason: "Free-text contract amendment summary on an employee's addendum; hr.payroll.employee.erase redacts it once the retention after the last day of work has passed" },
  'ludy_hr.contract_addendum.previous_title': { kind: 'other', handling: 'erase', reason: "Previous role title recorded on an employee's contract addendum; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.contract_addendum.new_title': { kind: 'other', handling: 'erase', reason: "New role title recorded on an employee's contract addendum; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.contract_addendum.void_reason': { kind: 'other', handling: 'erase', reason: "Optional void reason recorded on an employee's contract addendum; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_asset_handover.serial_number': { kind: 'other', handling: 'erase', reason: "Assigned equipment serial number linked to an employee handover row; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_asset_handover.condition_on_issue': { kind: 'other', handling: 'not_personal', reason: 'Equipment physical condition recorded at handover; describes hardware state only, not personal data' },
  'ludy_hr.employee_asset_handover.condition_on_return': { kind: 'other', handling: 'not_personal', reason: 'Equipment physical condition recorded on return/waiver; describes hardware state only, not personal data' },
  'ludy_hr.employee_asset_handover.notes': { kind: 'other', handling: 'erase', reason: "Free-text handover/return note on an employee asset checklist row; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_asset_handover.acknowledged_note': { kind: 'other', handling: 'erase', reason: "Employee's free-text receipt acknowledgement note on an assigned asset row; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.approval_delegation.note': { kind: 'other', handling: 'keep_record', reason: 'Optional manager or admin handoff note on an out-of-office L1 operational approval delegation (#6671); immutable once revoked, has no employee link, and is deleted with the org by org_purge' },
  'ludy_hr.employee_certificate.title': { kind: 'other', handling: 'erase', reason: "Training course or certificate title linked to an employee; hr.payroll.employee.erase redacts it to '[erased]' once the retention after the last day of work has passed" },
  'ludy_hr.employee_certificate.issuer': { kind: 'other', handling: 'erase', reason: "Issuing organization name on an employee certificate; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_certificate.certificate_no': { kind: 'other', handling: 'erase', reason: "Certificate or license reference number linked to an employee; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_certificate.skill_area': { kind: 'other', handling: 'erase', reason: "Skill or competency label linked to an employee certificate/training row (#13210); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_certificate.note': { kind: 'other', handling: 'erase', reason: "Free-text remark on an employee training/certificate row; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_certificate.revoke_reason': { kind: 'other', handling: 'erase', reason: "Optional revocation note on an employee certificate; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_document.title': { kind: 'other', handling: 'erase', reason: "Document title in an employee's HR vault (#6670); hr.payroll.employee.erase redacts it to '[Đã xóa PDPL]' once the retention after the last day of work has passed" },
  'ludy_hr.employee_document.issuer': { kind: 'other', handling: 'erase', reason: "Issuing organization name on an employee vault document (#6670); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_document.notes': { kind: 'other', handling: 'erase', reason: "Free-text review or filing note on an employee vault document (#6670); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.proposed_bank_code': { kind: 'other', handling: 'erase', reason: "Proposed bank code on a self-service profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.proposed_bank_name': { kind: 'other', handling: 'erase', reason: "Proposed bank name on a self-service profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.proposed_bank_account_masked': { kind: 'other', handling: 'erase', reason: "Masked last-4 bank account hint on a self-service profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.proposed_phone': { kind: 'phone', handling: 'erase', reason: "Proposed contact phone number on a self-service profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.proposed_address': { kind: 'address', handling: 'erase', reason: "Proposed home address on a self-service profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.proposed_emergency_contact': { kind: 'other', handling: 'erase', reason: "Proposed emergency contact details on a self-service profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text reason on a profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_profile_change_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's decision note on a profile change request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_recognition_discipline.title': { kind: 'other', handling: 'erase', reason: "Title on an employee recognition, kudos, or discipline record; hr.payroll.employee.erase redacts it to '[erased]' once the retention after the last day of work has passed" },
  'ludy_hr.employee_recognition_discipline.summary': { kind: 'other', handling: 'erase', reason: "Free-text note on an employee recognition, kudos, or discipline record; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_recognition_discipline.hearing_reference': { kind: 'other', handling: 'erase', reason: "Disciplinary hearing minutes reference linked to an employee record; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_recognition_discipline.revoke_reason': { kind: 'other', handling: 'erase', reason: "Optional revocation note on an employee recognition or discipline record; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employment_letter_request.purpose': { kind: 'other', handling: 'erase', reason: "An employee's free-text purpose on an employment/income verification letter request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employment_letter_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's decision note on an employment/income verification letter request (#6515); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.pit_finalization_item.certificate_03_ref': { kind: 'other', handling: 'erase', reason: "External 03/TNCN withholding certificate reference linked to an employee's annual PIT finalization row (#6742); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.pit_finalization_item.employee_note': { kind: 'other', handling: 'erase', reason: "An employee's free-text single-income attestation note on an annual PIT finalization row (#6742); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.pit_finalization_item.hr_note': { kind: 'other', handling: 'erase', reason: "An HR or admin note on an employee's annual PIT finalization row (#6742); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.okr_objective.title': { kind: 'other', handling: 'erase', reason: "Quarterly OKR objective title; hr.payroll.employee.erase redacts scope = 'individual' titles to '[erased]' once retention after the last day of work has passed (company and department objectives hold organizational goals)" },
  'ludy_hr.okr_key_result.last_checkin_note': { kind: 'other', handling: 'erase', reason: "Optional human check-in note on an employee's quarterly OKR key result; hr.payroll.employee.erase clears it once retention after the last day of work has passed" },
  'ludy_hr.shift_assignment.note': { kind: 'other', handling: 'erase', reason: "Optional manager or coordinator note on a scheduled shift assignment; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.shift_open_claim.note': { kind: 'other', handling: 'erase', reason: "An employee's free-text note on an open shift claim (#7864 Stage 18); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.shift_open_claim.review_note': { kind: 'other', handling: 'erase', reason: "An approver's review note on an open shift claim (#7864 Stage 18); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.timesheet_confirmation.dispute_reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text monthly timesheet dispute reason (#8005 Stage 19); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.timesheet_confirmation.resolution_note': { kind: 'other', handling: 'erase', reason: "A manager or HR resolution note on a monthly timesheet dispute (#8005 Stage 19); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.shift_swap_request.reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text reason on a shift swap request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.shift_swap_request.decision_note': { kind: 'other', handling: 'erase', reason: "An approver's decision note on a shift swap request; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payslip_email_delivery.recipient_hint': { kind: 'other', handling: 'erase', reason: "Masked recipient email hint on a link-only payslip notification delivery row; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payslip_receipt.dispute_reason': { kind: 'other', handling: 'erase', reason: "An employee's free-text payslip dispute note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.payslip_receipt.resolution_note': { kind: 'other', handling: 'erase', reason: "An HR or admin resolution note on a payslip dispute; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.recurring_allowance.label': { kind: 'other', handling: 'erase', reason: "Recurring contract allowance label; hr.payroll.employee.erase redacts custom labels to 'Phụ cấp' once the retention after the last day of work has passed" },
  'ludy_hr.recurring_allowance.note': { kind: 'other', handling: 'erase', reason: "Optional manager note on an employee's recurring allowance; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.kpi_commission_entry.title': { kind: 'other', handling: 'erase', reason: "Optional title on an employee's KPI bonus or sales commission entry; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.kpi_commission_entry.note': { kind: 'other', handling: 'erase', reason: "Optional note on an employee's KPI bonus or sales commission entry; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.kpi_commission_entry.decision_note': { kind: 'other', handling: 'erase', reason: "Approver's decision note on an employee's KPI bonus or sales commission entry; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.offboarding_task.note': { kind: 'other', handling: 'erase', reason: "An HR or admin note on an employee's offboarding checklist task; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.employee_journey_item.title': { kind: 'other', handling: 'erase', reason: "Title on an employee's onboarding or exit journey checklist item; hr.payroll.employee.erase redacts it to '[erased]' once the retention after the last day of work has passed" },
  'ludy_hr.employee_journey_item.description': { kind: 'other', handling: 'erase', reason: "Optional description on an employee's onboarding or exit journey checklist item; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.one_on_one_note.summary': { kind: 'other', handling: 'erase', reason: "Summary of a manager-employee 1:1 check-in note; hr.payroll.employee.erase redacts it to '[erased]' once the retention after the last day of work has passed" },
  'ludy_hr.one_on_one_note.action_items': { kind: 'other', handling: 'erase', reason: "Optional action items recorded on a manager-employee 1:1 check-in note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.one_on_one_note.employee_reflection': { kind: 'other', handling: 'erase', reason: "Optional employee reflection recorded on a 1:1 check-in note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.self_summary': { kind: 'other', handling: 'erase', reason: "Employee self-appraisal summary; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.self_highlights': { kind: 'other', handling: 'erase', reason: "Employee self-appraisal highlights; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.self_challenges': { kind: 'other', handling: 'erase', reason: "Employee self-appraisal challenges; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.manager_summary': { kind: 'other', handling: 'erase', reason: "Manager qualitative appraisal summary; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.manager_strengths': { kind: 'other', handling: 'erase', reason: "Manager appraisal strengths note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.manager_growth': { kind: 'other', handling: 'erase', reason: "Manager appraisal growth note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.review_participant.final_note': { kind: 'other', handling: 'erase', reason: "HR/owner final appraisal note; hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.pulse_participation.participant_hmac': { kind: 'other', handling: 'hashed', machinery: true, reason: 'Per-survey HMAC-SHA256 participation token preventing duplicate pulse eNPS submissions without linking respondents to answers; closed to tenant roles and deleted on org purge' },
  'ludy_hr.pulse_response.comment': { kind: 'other', handling: 'keep_record', machinery: true, reason: 'De-identified anonymous pulse eNPS comment stored with zero respondent link and zero timestamps; closed to tenant roles, released only in closed survey aggregates of >= 5 responses, and deleted on org purge' },
  'ludy_hr.pulse_survey_secret.hmac_key': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'Per-survey 256-bit random HMAC secret for anonymous pulse participation tokens; closed to tenant roles, holds no personal data, and deleted on org purge' },
  'ludy_hr.branch_qr_secret.hmac_key': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'Per-branch 256-bit random HMAC secret for rotating anti-buddy-punch attendance QR tokens (#10094 Stage 38B); closed to tenant roles, holds no personal data, and deleted on org purge' },
  'ludy_hr.employee_kiosk_pin.pin_salt': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'Random 16-byte scrypt salt for an employee kiosk PIN credential (#10094 Stage 38B); closed to tenant roles, cleared immediately by hr.payroll.employee.erase, and deleted on org purge' },
  'ludy_hr.employee_kiosk_pin.pin_hash': { kind: 'other', handling: 'hashed', machinery: true, reason: 'Salted scrypt hash of an employee 4-6 digit kiosk attendance PIN (#10094 Stage 38B); closed to tenant roles, cleared immediately by hr.payroll.employee.erase, and deleted on org purge' },
  'ludy_hr.kiosk_device.token_sha256': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'SHA-256 hash of a paired branch kiosk device bearer token (#10094 Stage 38B); omitted from org exports, holds no personal data, and deleted on org purge' },
  'ludy_hr.kiosk_offline_punch.review_note': { kind: 'other', handling: 'erase', reason: "An approver's review note on an offline kiosk attendance punch (#10094 Stage 38B); hr.payroll.employee.erase clears it once the retention after the last day of work has passed" },
  'ludy_hr.candidate.display_name': { kind: 'name', handling: 'erase', reason: 'A job applicant name; erased by personal-data erasure or hr.recruiting.candidate.erase' },
  'ludy_hr.candidate.email': { kind: 'email', handling: 'erase', reason: 'A job applicant email; erased by personal-data erasure or hr.recruiting.candidate.erase' },
  'ludy_hr.candidate.phone': { kind: 'phone', handling: 'erase', reason: 'A job applicant phone number; erased by personal-data erasure or hr.recruiting.candidate.erase' },
  'ludy_hr.candidate.notes': { kind: 'free_text', handling: 'erase', reason: 'Recruiting notes for a candidate, which may mention personal details: cleared on direct erasure and mentions redacted on text match' },
  'ludy_hr.candidate.cv_filename': { kind: 'free_text', handling: 'erase', reason: 'Uploaded CV filename for a candidate, which may name the applicant: cleared on direct erasure and mentions redacted on text match' },
  'ludy_hr.candidate_email_delivery.recipient_email': { kind: 'email', handling: 'erase', reason: 'Recipient email address snapshot on a candidate recruiting email delivery row (#6672 Stage 12C): cleared on candidate erasure' },
  'ludy_hr.candidate_email_delivery.subject': { kind: 'free_text', handling: 'erase', reason: 'Email subject snapshot on a candidate recruiting email delivery row (#6672 Stage 12C): cleared on candidate erasure' },
  'ludy_hr.candidate_email_delivery.body_preview': { kind: 'free_text', handling: 'erase', reason: 'Email body preview snapshot on a candidate recruiting email delivery row (#6672 Stage 12C): cleared on candidate erasure' },
  'ludy_hr.candidate_email_delivery.failure_reason': { kind: 'free_text', handling: 'erase', reason: 'Delivery failure detail on a candidate recruiting email delivery row (#6672 Stage 12C): cleared on candidate erasure' },
  'ludy_hr.interview_booking_link.token_hash': { kind: 'other', handling: 'hashed', machinery: true, reason: 'SHA-256 hash of a 1-time candidate interview slot-picker capability link; contains no personal data, cancelled on candidate erasure, and deleted on org purge' },
  'ludy_hr.preboarding_invite.display_name': { kind: 'name', handling: 'erase', reason: "A pre-boarding invitee's display name (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.email': { kind: 'email', handling: 'erase', reason: "A pre-boarding invitee's email address (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.phone': { kind: 'phone', handling: 'erase', reason: "A pre-boarding invitee's phone number (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.address': { kind: 'address', handling: 'erase', reason: "A pre-boarding invitee's home address (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.emergency_contact': { kind: 'other', handling: 'erase', reason: "A pre-boarding invitee's emergency contact name and phone (#11944 Stage 41); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.birth_date': { kind: 'other', handling: 'erase', reason: "A pre-boarding invitee's birth date (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.bank_code': { kind: 'other', handling: 'erase', reason: "A pre-boarding invitee's bank code (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.bank_name': { kind: 'other', handling: 'erase', reason: "A pre-boarding invitee's bank name (#11944 Stage 41); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.bank_routing_code': { kind: 'other', handling: 'erase', reason: "A pre-boarding invitee's bank routing or SWIFT/BIC code (#11944 Stage 41); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.dependents_json': { kind: 'other', handling: 'erase', reason: "A pre-boarding invitee's dependent summary metadata (#7795 Stage 17B); cleared on candidate, employee, or personal-data erasure" },
  'ludy_hr.preboarding_invite.token_hash': { kind: 'other', handling: 'hashed', machinery: true, reason: 'SHA-256 hash of a 1-time public pre-boarding capability link (#7795 Stage 17B); contains no personal data, revoked on erasure, and deleted on org purge' },
  'ludy_hr.interview_scorecard.notes': { kind: 'free_text', handling: 'erase', reason: 'Interviewer notes on a candidate scorecard, which may mention personal details: cleared on candidate erasure and mentions redacted on text match' },
  'ludy_hr.job_offer.notes': { kind: 'free_text', handling: 'erase', reason: 'Optional terms or remarks on a candidate job offer, which may mention personal details: cleared on candidate erasure and mentions redacted on text match' },
  'ludy_hr.record_minutes.summary': { kind: 'free_text', handling: 'erase', reason: 'Published meeting summary copied to an HR candidate or employee record (#5914, ADR-0063): cleared on candidate or employee erasure and mentions redacted on text match' },
  'ludy_hr.record_minutes.decisions': { kind: 'free_text', handling: 'erase', reason: 'Published meeting decisions copied to an HR candidate or employee record (#5914, ADR-0063): cleared on candidate or employee erasure and mentions redacted on text match' },
  'ludy_hr.record_minutes.action_items': { kind: 'free_text', handling: 'erase', reason: 'Published meeting action items copied to an HR candidate or employee record (#5914, ADR-0063): cleared on candidate or employee erasure and mentions redacted on text match' },
  'ludy_hr.record_minutes.consent_subject_name': { kind: 'name', handling: 'erase', reason: 'Data subject name recorded on an HR minutes-copy consent record (#5914, ADR-0063): redacted on candidate or employee erasure' },
  'ludy_hr.chat_delivery.recipient_user_id': { kind: 'other', handling: 'not_personal', reason: 'Optional tenant user UUID receiving a link-only HR chat notification (#7126 Stage 15); holds an internal org member UUID only, never an email, phone, or external chat ID' },
  'ludy_hr.member_chat_link.external_chat_id': { kind: 'other', handling: 'erase', reason: "Employee's self-service Telegram or Zalo OA chat ID linked with explicit PDPL consent (#7126 Stage 15, #7794 Stage 17a); hr.payroll.employee.erase revokes the active link once the retention after the last day of work has passed" },
  'ludy_hr.contractor.display_name': { kind: 'name', handling: 'erase', reason: "A CTV/freelancer contractor's name (#7406 Stage 16a); hr.contractor.erase replaces it with a placeholder once the 10-year retention after end and latest payout has passed" },
  'ludy_hr.contractor.email': { kind: 'email', handling: 'erase', reason: "A CTV/freelancer contractor's email (#7406 Stage 16a); hr.contractor.erase clears it once the 10-year retention has passed" },
  'ludy_hr.contractor.phone': { kind: 'phone', handling: 'erase', reason: "A CTV/freelancer contractor's phone number (#7406 Stage 16a); hr.contractor.erase clears it once the 10-year retention has passed" },
  'ludy_hr.contractor.bank_code': { kind: 'other', handling: 'erase', reason: "The code of the bank a CTV/freelancer contractor is paid at (#7406 Stage 16a); hr.contractor.erase clears it once the 10-year retention has passed" },
  'ludy_hr.contractor.has_tax_code': { kind: 'other', handling: 'not_personal', reason: 'Boolean presence indicator for whether a contractor has a sealed personal tax code (#7406 Stage 16a); stores no tax code digits and hr.contractor.erase resets it to false' },
  'ludy_hr.contractor.notes': { kind: 'free_text', handling: 'erase', reason: "Optional free-text notes on a CTV/freelancer contractor record (#7406 Stage 16a); hr.contractor.erase clears it once the 10-year retention has passed" },
  'ludy_hr.contractor_commitment.notes': { kind: 'free_text', handling: 'erase', reason: "Optional free-text notes on a contractor 08/CK-TNCN commitment (#7406 Stage 16a); hr.contractor.erase clears it once the 10-year retention has passed" },
  'ludy_hr.contractor_payout.description': { kind: 'free_text', handling: 'keep_legal', reason: "Accounting service voucher description on a contractor payout (#7406 Stage 16a); kept for 10 years under Accounting Law 88/2015 Art. 41 without tying to the erased contractor's identity" },
  'ludy_hr.contractor_payout.notes': { kind: 'free_text', handling: 'erase', reason: "Optional free-text notes on a contractor payout (#7406 Stage 16a); hr.contractor.erase clears it once the 10-year retention has passed" },
  'ludy_projects.project.name': { kind: 'free_text', handling: 'erase', reason: "A project's title, which may name a person: mentions are replaced with a redaction marker" },
  'ludy_projects.project.description': { kind: 'free_text', handling: 'erase', reason: "A project's description, which may name a person: mentions are replaced with a redaction marker" },
  'ludy_projects.project.health_status': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Project portfolio health status enum (on_track, at_risk, off_track); describes project delivery state, not personal data',
  },
  'ludy_projects.project.start_on': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Optional project schedule start calendar date; describes project timeline, not personal data',
  },
  'ludy_projects.project.target_on': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Optional project schedule target calendar date; describes project timeline, not personal data',
  },
  'ludy_projects.project.template_tasks': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Template task titles and descriptions in a project template, which may mention a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.sop_playbook.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "An SOP playbook's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.sop_playbook.steps': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Step titles, descriptions, and checklist items in an SOP playbook, which may mention a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.sop_playbook.schedule_config': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional default milestone prefix in an SOP playbook schedule config, which may mention a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.sop_playbook_run.run_key': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-provided run key on an SOP playbook run, which may mention a person: matching run keys are replaced with a unique redaction marker',
  },
  'ludy_projects.project_automation_rule.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "An automation rule's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_automation_rule.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "An automation rule's description, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_automation_proposal.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "An automation proposal's title, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_automation_proposal.reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: "An automation proposal's reason text, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_automation_proposal.payload': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Text values stored in a pending or decided automation proposal payload, which may mention a person: matching strings are replaced with a redaction marker',
  },
  'ludy_projects.project_automation_proposal.decision_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A human reviewer's decision note on an automation proposal, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_column.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project board column's name, which may name a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_comms_channel.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project comms channel's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_comms_channel.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project comms channel's description, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_comms_thread.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project comms thread's title, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_comms_message.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project comms message's body text, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_comms_message.search': {
    kind: 'other',
    handling: 'erase',
    reason: "The folded search words of a project comms message's body, rebuilt from it by the database (a generated column): an erasure of a mention in the body takes it out of the words in the same statement, and they go with the row",
  },
  'ludy_projects.project_comms_message.poll': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Quick poll question and option labels stored on a project comms message, which may mention a person: matching text fields are replaced with a redaction marker while preserving poll structure',
  },
  'ludy_projects.project_comms_message.checkin': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Async check-in progress, plan, and blocker notes stored on a project comms message, which may mention a person: matching text fields are replaced with a redaction marker while preserving check-in structure',
  },
  'ludy_projects.project_comms_attachment.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project comms message attachment's filename, which may mention a person: matching attachments are deleted and queued for blob cleanup",
  },
  'ludy_projects.project_custom_field.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project custom field's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_custom_field.options': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Select option labels stored on a project custom field, which may mention a person: matching option labels are replaced with a redaction marker',
  },
  'ludy_projects.project_task_field_value.text_value': {
    kind: 'free_text',
    handling: 'erase',
    reason: "Text or URL value stored in a task's custom field, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_meta_field.label': {
    kind: 'free_text',
    handling: 'erase',
    reason: "An organization-wide project meta field's label, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_meta_field.options_json': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Select option labels stored on a project meta field, which may mention a person: matching option labels are replaced with a redaction marker',
  },
  'ludy_projects.project_meta_field_value.value_text': {
    kind: 'free_text',
    handling: 'erase',
    reason: "Text value stored in a project's org-wide meta field, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_cycle.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project cycle's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_cycle.goal': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project cycle's goal, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_label.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project label's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_label.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project label's description, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_milestone.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project milestone's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_milestone.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project milestone's description, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_milestone.invoice_ref': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project milestone's invoice reference, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_goal.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project goal's title, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_goal.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project goal's description, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_goal.last_checkin_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project goal's latest check-in note, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_saved_view.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project saved view's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_saved_view.filters': {
    kind: 'free_text',
    handling: 'erase',
    reason: "Filter text stored in a project saved view, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_issue_template.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project issue template's name, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_issue_template.title_prefix': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project issue template's title prefix, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.project_issue_template.body_template': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project issue template's body template, which may mention a person: mentions are replaced with a redaction marker",
  },
  'ludy_projects.task_attachment.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: "A project task attachment's filename, which may mention a person: matching attachments are deleted and queued for blob cleanup",
  },
  'ludy_projects.portal_link.label': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client portal link label, which may name a person or carry an email or number; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_link.brand_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional custom brand display name on a project client portal link, which may name a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_link.allowed_emails': {
    kind: 'email_list',
    handling: 'erase',
    reason: 'Optional client email allowlist on a project client portal link; erased on matching email (and revokes the link if empty)',
  },
  'ludy_projects.project_intake_form.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Shareable project intake form title, which may name a person or carry an email or number; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_intake_form.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional shareable project intake form description; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_intake_form.custom_questions': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Custom typed questions JSONB array on a project intake form (label, placeholder, and select options); matching text is replaced with a redaction marker while preserving valid array structure (#8700)',
  },
  'ludy_projects.portal_task.client_title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional client-facing deliverable title override on a portal task; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_task.client_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional client-facing deliverable summary on a portal task; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_csat_rating.author_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External client display name on a client portal CSAT rating; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_csat_rating.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional external client CSAT feedback note on a client portal; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_csat_rating.recovery_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal recovery triage note on a low CSAT rating; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_csat_rating.submitter_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on client portal CSAT submit without storing an address',
  },
  'ludy_projects.portal_document_request.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client portal document request title, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_document_request.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional client portal document request instructions, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_document_request.reupload_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal reupload request note on a client portal document request, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_document_request.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uploaded filename on a client portal document request, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_document_request.uploader_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional external uploader display name on a client portal document request; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_document_request.uploader_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on client portal document request upload without storing an address',
  },
  'ludy_projects.project_change_order.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Scope change order title, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_change_order.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional scope change order description, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_change_order.decision_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional client or internal decision note on a scope change order, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_change_order.decided_by_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client or member display name recorded on a scope change order decision; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_change_order.decided_by_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on client portal change order decision without storing an address',
  },
  'ludy_projects.project_work_order.vendor_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External subcontractor or freelancer name on a work order (#11031); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order.vendor_contact': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional subcontractor contact info on a work order (#11031); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order.vendor_tax_code': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional subcontractor tax code on a work order (#11031); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Work order title (#11031) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order.scope_md': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional work order scope markdown (#11031) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order.token_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'SHA-256 hash of a work order zero-login magic-link capability token (#11031); contains no personal data and is deleted on org purge',
  },
  'ludy_projects.project_work_order_submission.delivery_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External subcontractor delivery note (#11031) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order_submission.deliverable_links': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External subcontractor deliverable links JSONB (#11031) which may mention a person; cleared to empty array on free-text match',
  },
  'ludy_projects.project_work_order_submission.bank_info': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional external subcontractor bank payout details JSONB (#11031); cleared to null on free-text match',
  },
  'ludy_projects.project_work_order_submission.invoice_ref': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional subcontractor invoice reference (#11031) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order_submission.submitter_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External subcontractor submitter display name (#11031); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order_submission.decision_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Manager revision or acceptance decision note on a work order submission (#11031); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order_submission.ip_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'SHA-256 hash of external submitter IP address preserved for rate-limit and submission integrity without storing raw IP',
  },
  'ludy_projects.project_work_order_attachment.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uploaded deliverable attachment filename on a work order (#11031) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_work_order_attachment.uploader_ip_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'SHA-256 hash of external uploader IP address preserved for upload integrity without storing raw IP',
  },
  'ludy_projects.project_cash_advance.recipient_user_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal UUID reference to tenant_member on a project cash advance (#11385); cleared via ON DELETE SET NULL and holds no personal text directly',
  },
  'ludy_projects.project_cash_advance.recipient_party_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal UUID reference to ludy_kernel.party on a project cash advance (#11385); cleared via ON DELETE SET NULL and holds no personal text directly',
  },
  'ludy_projects.project_cash_advance.recipient_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Recipient display name on a project cash advance (#11385); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_cash_advance.purpose': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered purpose on a project cash advance (#11385) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_cash_advance.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional note on a project cash advance (#11385) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_cash_advance_settlement.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional note on a project cash advance settlement (#11385) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_issue.item_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered material item name on a project material issue (#11385) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_issue.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional note on a project material issue (#11385) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_return.return_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional note on a project material return (#11385) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_budget_line.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered BOQ budget line name (#11763) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_budget_line.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional note on a project BOQ budget line (#11763) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_warranty.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'User-entered title on a project warranty record (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_warranty.scope_md': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional scope markdown on a project warranty record (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_warranty.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal note on a project warranty record (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a project snag or warranty defect (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional description on a project snag or warranty defect (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.location': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional site location on a project snag or warranty defect (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.reporter_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Reporter display name on a project snag or portal warranty defect (#11829); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.reporter_contact': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional reporter contact string on a project snag or portal warranty defect (#11829); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.reporter_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on a portal warranty defect without storing an address (#11829)',
  },
  'ludy_projects.project_snag.photo_filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uploaded defect photo filename (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_snag.resolution_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional resolution note on a project snag or warranty defect (#11829) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a project deliverable proof (#12078) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional description on a project deliverable proof (#12078) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof.decision_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional sign-off decision note on a project deliverable proof (#12078) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof.decided_by_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client or member display name recorded on a project deliverable proof decision (#12078); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof.decided_by_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on a portal deliverable proof decision without storing an address (#12078)',
  },
  'ludy_projects.project_deliverable_proof_revision.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uploaded deliverable proof revision filename (#12078) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof_revision.notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional revision notes on a project deliverable proof revision (#12078) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof_pin.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Pinned markup comment text on a project deliverable proof revision (#12078) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof_pin.author_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Author display name on a project deliverable proof pin (#12078); mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_deliverable_proof_pin.author_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on a portal deliverable proof pin without storing an address (#12078)',
  },
  'ludy_projects.project_site_log.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a daily project site log (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_site_log.summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client-facing progress summary on a daily project site log (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_site_log.work_completed': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Work completed notes on a daily project site log (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_site_log.blockers': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal blockers text on a daily project site log (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_site_log.safety_notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal safety notes on a daily project site log (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_site_log_photo.caption': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Caption on a daily project site log photo (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_site_log_photo.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Uploaded daily project site log photo filename (#12328) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_subcontract.vendor_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Subcontractor display name on a project subcontract package (#12415) which may name an individual contractor; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_subcontract.vendor_contact': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Subcontractor contact detail on a project subcontract package (#12415) which may carry a phone or email; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_subcontract.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Work package title on a project subcontract (#12415) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_subcontract.scope_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Scope summary notes on a project subcontract (#12415) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_subcontract_cert.work_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Work summary on a project subcontract progress acceptance certificate (#12415) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_subcontract_cert.inspection_notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Inspection notes on a project subcontract progress acceptance certificate (#12415) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_receipt.material_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Material description on a project site material delivery receipt (#12551) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_receipt.supplier_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Supplier display name on a project site material delivery receipt (#12551) which may name an individual supplier; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_receipt.supplier_contact': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Supplier contact detail on a project site material delivery receipt (#12551) which may carry a phone or email; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_material_receipt.notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Delivery notes on a project site material delivery receipt (#12551) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_punch_items.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a project punch-list item (#12670) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_punch_items.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Description on a project punch-list item (#12670) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_punch_items.location': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Site location label on a project punch-list item (#12670) which may mention a person or unit; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_punch_items.resolution_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Resolution note on a project punch-list item (#12670) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_punch_item_photos.caption': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Caption on a project punch-list verification photo (#12670) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_punch_item_photos.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Filename on a project punch-list verification photo (#12670) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_handovers.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a project client handover (#12670) which may mention a person; draft, ready, and voided handovers are redacted in place while signed handovers remain immutable until org purge',
  },
  'ludy_projects.project_handovers.scope_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Scope summary on a project client handover (#12670) which may mention a person; draft, ready, and voided handovers are redacted in place while signed handovers remain immutable until org purge',
  },
  'ludy_projects.project_handovers.client_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client display name on a project client handover (#12670) which may name an individual; draft, ready, and voided handovers are redacted in place while signed handovers remain immutable until org purge',
  },
  'ludy_projects.project_handovers.client_contact': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client contact detail on a project client handover (#12670) which may carry a phone or email; draft, ready, and voided handovers are redacted in place while signed handovers remain immutable until org purge',
  },
  'ludy_projects.project_handovers.signed_by_client_name': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Client signatory name on an immutable signed project handover record (#12670); signed handovers cannot be altered in place and are removed on org purge',
  },
  'ludy_projects.project_equipment_assets.name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Equipment asset name (#12912) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_assets.serial_number': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Equipment serial or plate identifier (#12912) which may contain personal identifier text; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_assets.vendor_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Equipment vendor or rental supplier name (#12912) which may name an individual; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_assets.notes': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Free-text notes on a project equipment asset (#12912) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_checkouts.custodian_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Custodian name on a project equipment checkout (#12912) which names an individual; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_checkouts.checkout_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Checkout dispatch note on a project equipment checkout (#12912) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_checkouts.return_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Return or damage note on a project equipment checkout (#12912) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_photos.caption': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Caption on a project equipment condition verification photo (#12912) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_equipment_photos.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Filename on a project equipment condition verification photo (#12912) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_drawings.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a project drawing register entry (#13028) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_drawings.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Description on a project drawing register entry (#13028) which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_drawing_revisions.filename': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Filename on a project drawing revision (#13028) which may mention a person; draft and in_review revisions are redacted in place while approved_ifc and superseded revisions remain immutable until org purge',
  },
  'ludy_projects.project_drawing_revisions.change_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Change summary on a project drawing revision (#13028) which may mention a person; draft and in_review revisions are redacted in place while approved_ifc and superseded revisions remain immutable until org purge',
  },
  'ludy_projects.project_drawing_revisions.review_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal review note on a project drawing revision (#13028) which may mention a person; draft and in_review revisions are redacted in place while approved_ifc and superseded revisions remain immutable until org purge',
  },
  'ludy_projects.project_rfi_submittal.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Title on a project RFI or submittal register entry (#13145) which may mention a person; active entries are redacted in place while closed and void entries remain immutable until org purge',
  },
  'ludy_projects.project_rfi_submittal.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Description on a project RFI or submittal register entry (#13145) which may mention a person; active entries are redacted in place while closed and void entries remain immutable until org purge',
  },
  'ludy_projects.project_rfi_submittal.spec_section': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Specification section reference on a project RFI or submittal register entry (#13145) which may mention a person; active entries are redacted in place while closed and void entries remain immutable until org purge',
  },
  'ludy_projects.project_rfi_submittal.location': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Site location text on a project RFI or submittal register entry (#13145) which may mention a person; active entries are redacted in place while closed and void entries remain immutable until org purge',
  },
  'ludy_projects.project_rfi_submittal.decided_by_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Reviewer display name recorded on a project RFI or submittal sign-off (#13145); active entries are redacted in place while closed and void entries remain immutable until org purge',
  },
  'ludy_projects.project_rfi_submittal_entry.body': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Append-only RFI/submittal Q&A, handoff, and client decision log body (#13145); immutable audit record preserved until org purge',
  },
  'ludy_projects.project_rfi_submittal_entry.external_actor_name': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Client reviewer display name on an append-only RFI/submittal decision log entry (#13145); immutable audit record preserved until org purge',
  },
  'ludy_projects.project_rfi_submittal_entry.external_actor_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on a client portal RFI/submittal decision entry without storing an address (#13145)',
  },
  'ludy_projects.portal_feedback.author_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client display name on project client portal feedback; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_feedback.submitter_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Server-keyed HMAC-SHA256 hash when OTP-verified on client portal feedback without storing an address',
  },
  'ludy_projects.portal_feedback.body': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client note text on project client portal feedback; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_feedback.reply_body': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal team reply text on project client portal feedback; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_feedback.resolution_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional internal resolution note on project client portal feedback, which may mention a person; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_update.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client portal status update headline; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_update.body_md': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client portal status update Markdown body; mentions are replaced with a redaction marker',
  },
  'ludy_projects.portal_notification.recipient_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed HMAC-SHA256 hash of normalized portal notification recipient email or Zalo ZNS mobile number for cooldown and audit deduplication without storing raw contact details',
  },
  'ludy_projects.portal_notification.recipient_masked': {
    kind: 'other',
    handling: 'erase',
    reason: 'Masked display label of a client portal notification recipient (such as a***@domain.vn or ***123); redacted on erasure for the matched person',
  },
  'ludy_projects.portal_notification.subject': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client portal notification email subject line; redacted for the matched recipient and mention-redacted when naming a person',
  },
  'ludy_projects.portal_notification.body_text': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client portal notification message body or manual Zalo share script; redacted for the matched recipient and mention-redacted when naming a person',
  },
  'ludy_projects.portal_notification.zns_params_json': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Server-derived Zalo ZNS template parameter payload on a client portal notification; cleared on erasure for the matched recipient or when referencing a person',
  },
  'ludy_projects.portal_zns_consent.phone_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed HMAC-SHA256 hash of normalized Vietnam mobile number binding portal ZNS consent without storing the raw phone number',
  },
  'ludy_projects.portal_zns_consent.phone_last3': {
    kind: 'other',
    handling: 'erase',
    reason: 'Last three digits of a client mobile number shown in portal ZNS consent badges; scrubbed to *** and consent revoked on erasure',
  },
  'ludy_projects.portal_otp.email': {
    kind: 'email',
    handling: 'erase',
    machinery: true,
    reason: 'Ephemeral client portal OTP challenge address; erased by ludy_projects.personal_erase_portal_machinery and swept nightly',
  },
  'ludy_projects.portal_otp.email_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'Keyed SHA-256 hash on ephemeral client portal OTP row; row is deleted together with portal_otp.email on erasure',
  },
  'ludy_projects.roadmap_board.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Public roadmap board title, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_board.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Public roadmap board description, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_item.public_title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Public roadmap item title, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_item.public_summary': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Public roadmap item summary, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_item.submitter_display_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional public submitter display name on a roadmap item; erased on personal-data match',
  },
  'ludy_projects.roadmap_signal.account_label': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal roadmap signal customer attribution label, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_signal.quote_excerpt': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal roadmap signal customer quote excerpt, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_announcement.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Public roadmap changelog announcement title, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_announcement.body_md': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Public roadmap changelog announcement Markdown body, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.roadmap_vote.voter_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped keyed HMAC-SHA256 hash of voter email preserving anonymous vote deduplication without storing an address',
  },
  'ludy_projects.roadmap_otp.email': {
    kind: 'email',
    handling: 'erase',
    machinery: true,
    reason: 'Ephemeral public roadmap email OTP challenge address; erased by ludy_projects.personal_erase_roadmap_machinery and swept nightly',
  },
  'ludy_projects.roadmap_otp.email_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'Org-scoped keyed hash on ephemeral OTP row; row is deleted together with roadmap_otp.email on erasure',
  },
  'ludy_projects.roadmap_subscriber.voter_email_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'Org-scoped keyed hash of subscriber email; row is deleted together with roadmap_subscriber.email_sealed on erasure',
  },
  'ludy_projects.roadmap_subscriber.email_sealed': {
    kind: 'email',
    handling: 'erase',
    machinery: true,
    reason: 'Sealed subscriber email for opt-in shipped notifications; erased by ludy_projects.personal_erase_roadmap_machinery',
  },
  'ludy_projects.roadmap_subscriber.mail_hash': {
    kind: 'other',
    handling: 'hashed',
    machinery: true,
    reason: 'Keyed mail hash on roadmap_subscriber used to enforce org mail suppressions; row is deleted on erasure',
  },
  'ludy_projects.time_entry.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'A project time entry note written by a member, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.time_entry.invoice_ref': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Draft sales invoice reference written by a member on a billed time entry (#8347), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.time_entry.rejection_note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Manager rejection note written when returning a timesheet entry to draft (#10397), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_expense.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'A project expense title written by a member (#9539), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_expense.vendor_name': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'A project expense vendor or contractor name written by a member (#9539), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_expense.note': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional project expense note written by a member (#9539), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_expense.invoice_ref': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Optional project expense invoice reference written by a member (#9539), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_handover_pack.snapshot_json': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Frozen handover pack snapshot JSONB (#10093) that may quote a person in project, milestone, or deliverable names: cleared to empty object on free-text match',
  },
  'ludy_projects.project_handover_pack.client_summary_md': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Client-facing handover pack summary written by a member (#10093), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_handover_pack.retro_what_went_well': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal project retrospective note (what went well, #10093), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_handover_pack.retro_what_to_improve': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal project retrospective note (what to improve, #10093), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_handover_pack.retro_action_items': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Internal project retrospective action items JSONB array (#10093) containing title and owner labels: matching text is replaced with a redaction marker while preserving valid array structure',
  },
  'ludy_projects.project_triage_item.title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'A project triage item title (internal or external signal), which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_triage_item.description': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'A project triage item description, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_triage_item.decline_reason': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'A project triage item decline reason written by a member, which may name a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.project_triage_item.custom_answers': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Tainted custom answers JSONB array submitted via a public project intake form (label and value); matching text is replaced with a redaction marker while preserving valid array structure (#8700)',
  },
  // Projects GitHub integration (#5158, ADR-0060): repository slugs are org operational configuration, whereas
  // external GitHub titles/authors and buffered PAT notices may quote a person and erase when matched.
  'ludy_projects.github_project_repo.repo_full_name': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Bound GitHub repository slug (owner/repo) configured for project sync, not a personal-data record',
  },
  'ludy_projects.github_task_link.repo_full_name': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Bound GitHub repository slug (owner/repo) on a linked issue or pull request, not a personal-data record',
  },
  'ludy_projects.github_sync_delivery.repo_full_name': {
    kind: 'other',
    handling: 'not_personal',
    machinery: true,
    reason: 'Definer-only delivery ledger repository slug (owner/repo), not a personal-data record',
  },
  'ludy_projects.github_task_link.external_title': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Linked GitHub issue or pull request title, which may quote a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.github_task_link.author_login': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'External GitHub handle on a linked issue or pull request; cleared to NULL when matched by an erasure probe',
  },
  'ludy_projects.github_task_link.latest_commit_message': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Latest commit subject line on a linked Git MR/PR, which may quote a person: mentions are replaced with a redaction marker',
  },
  'ludy_projects.github_webhook_notice.body': {
    kind: 'free_text',
    handling: 'erase',
    machinery: true,
    reason: 'Transient raw PAT GitHub webhook body deleted on claim and 10m sweep; deleted on erasure via ludy_projects.personal_data_erase_github_notice',
  },
  'ludy_projects.github_webhook_pending.body': {
    kind: 'free_text',
    handling: 'erase',
    machinery: true,
    reason: 'Transient orgless GitHub App webhook payload deleted on worker claim and within 10 minutes by github_webhook_sweep',
  },
  // eSign (#3323, #3427): unsealed signers (draft, voided, expired, or declined with sealed_file_id IS NULL) are removed on erasure; active, completed, and sealed signer records and append-only audit events stay for statutory verification; ephemeral email OTP rows erase via definer.
  'ludy_sign.signer.name': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Signer legal name preserved on active, completed, or sealed e-signature envelope and audit certificate under statutory e-transaction evidence retention; a signer on an unsealed envelope is erased',
  },
  'ludy_sign.signer.email': {
    kind: 'email',
    handling: 'keep_record',
    reason: 'Signer email address preserved on active, completed, or sealed e-signature envelope and audit certificate under statutory e-transaction evidence retention; a signer on an unsealed envelope is erased',
  },
  'ludy_sign.signer.phone': {
    kind: 'phone',
    handling: 'keep_record',
    reason: 'Signer phone number preserved on active, completed, or sealed e-signature envelope record under statutory e-transaction evidence retention; a signer on an unsealed envelope is erased',
  },
  'ludy_sign.signer.delegated_from_name': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Delegator legal name preserved on active, completed, or sealed e-signature envelope and audit certificate under statutory e-transaction evidence retention; delegation provenance on an unsealed envelope is erased',
  },
  'ludy_sign.signer.delegated_from_email': {
    kind: 'email',
    handling: 'keep_record',
    reason: 'Delegator email address preserved on active, completed, or sealed e-signature envelope and audit certificate under statutory e-transaction evidence retention; delegation provenance on an unsealed envelope is erased',
  },
  'ludy_sign.signer.delegation_reason': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Audited delegation reason preserved on active, completed, or sealed e-signature envelope record under statutory e-transaction evidence retention; delegation provenance on an unsealed envelope is erased',
  },
  'ludy_sign.signer.signature_typed_text': { kind: 'name', handling: 'keep_record', reason: 'Typed signature representation preserved on executed e-signature signer record' },
  'ludy_sign.signer.signer_user_agent': { kind: 'other', handling: 'keep_record', reason: 'Device user-agent string preserved in execution evidence for e-signature dispute resolution' },
  'ludy_sign.signer.signer_ip_hash': { kind: 'other', handling: 'hashed', reason: 'Keyed SHA-256 hash of signer IP address preserved for execution integrity without storing raw IP' },
  'ludy_sign.signer.passcode_hash': { kind: 'other', handling: 'hashed', reason: 'Salted scrypt hash of optional signer access PIN; never stores raw PIN and is erased with unsealed signer rows' },
  'ludy_sign.signer.require_email_otp': { kind: 'other', handling: 'not_personal', reason: 'Boolean flag configuring whether email OTP is required to view and sign' },
  'ludy_sign.signer.user_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key (classified as internal in modules/sign/src/manifest.ts); erased with unsealed signer rows',
  },
  'ludy_sign.field.signature_png_base64': { kind: 'other', handling: 'keep_record', reason: 'Handwritten signature bitmap embedded inside sealed e-signature document and evidence record' },
  'ludy_sign.signing_otp.email': { kind: 'email', handling: 'erase', machinery: true, reason: 'Ephemeral email OTP target address; erased by ludy_sign.personal_erase_otp and swept within 24 hours' },
  'ludy_sign.signing_otp.claim_sha256': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'SHA-256 hash of short-lived pre-envelope direct-link OTP verification claim token' },
  'ludy_sign.signing_event.actor_label': { kind: 'other', handling: 'keep_record', reason: 'Append-only hash-chained signing_event actor label retained for statutory verification' },
  'ludy_sign.signing_event.ip_hash': { kind: 'other', handling: 'hashed', reason: 'Keyed SHA-256 hash of event actor IP address preserved in append-only hash-chained signing_event' },
  'ludy_sign.signing_event.user_agent': { kind: 'other', handling: 'keep_record', reason: 'Event actor user-agent string preserved in append-only hash-chained signing_event for dispute resolution' },
  'ludy_sign.template_role.require_email_otp': { kind: 'other', handling: 'not_personal', reason: 'Boolean flag configuring whether template role signers require email OTP' },
  'ludy_sign.template_role.fixed_user_id': {
    kind: 'other',
    handling: 'not_personal',
    machinery: true,
    reason: 'Internal org member user_account UUID foreign key pre-assigning a fixed countersigner on a template role (classified as internal in modules/sign/src/manifest.ts); cleared to NULL on email erasure via ludy_sign.personal_erase_unsealed_signers',
  },
  'ludy_sign.template_direct_link.require_email_otp': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'Boolean flag configuring whether template direct signing links require email OTP' },
  'ludy_sign.template_direct_link.token_sha256': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'SHA-256 hash of reusable template direct signing capability token' },
  'ludy_kernel.api_key.key_sha256': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'SHA-256 hash of scoped unified org REST API key (#10368)' },
  'ludy_sign.api_key.key_sha256': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'SHA-256 hash of scoped org eSign REST API key' },
  'ludy_social.api_key.key_sha256': { kind: 'other', handling: 'not_personal', machinery: true, reason: 'SHA-256 hash of scoped org Social REST API key (#13453)' },
  'ludy_sign.ca_connection.secret_envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The sealed credentials of an org CA provider connection (sealed with CredentialBroker, bound to org, provider, and connection id); never readable by the tenant, wiped on disable, and deleted with the org',
  },
  'ludy_sign.member_ca_connection.secret_envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The sealed personal Remote Signing CA credentials of a workspace member (sealed with CredentialBroker, bound to org, sign_member_ca:provider, and connection id); author-only definer access, never readable by other members or admins, wiped on disable or member removal from the org, and deleted with the org (#12483)',
  },
  'ludy_sign.webhook.secret_envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The sealed HMAC signing secret of an org eSign webhook endpoint (sealed with CredentialBroker, bound to org, provider, and webhook id); never readable by the tenant and deleted with the webhook or org',
  },
  'ludy_sign.template_catalog_source.credential_ciphertext': {
    kind: 'other',
    handling: 'keep_org',
    reason: 'The sealed optional bearer API key of an org external template catalog source (sealed with CredentialBroker, bound to org and base_url); never returned in API responses and deleted with the source or org',
  },
  'ludy_sign.webhook.previous_secret_envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The previous sealed HMAC signing secret kept during a 24-hour rotation grace window (sealed with CredentialBroker, bound to org, provider, and webhook id); never readable by the tenant and deleted with the webhook or org',
  },
  'ludy_email.webhook_endpoint.secret_envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The sealed HMAC signing secret of an org External Email API webhook endpoint (sealed with CredentialBroker, bound to org, provider, and endpoint id); never readable by the tenant and deleted with the endpoint or org',
  },
  'ludy_email.webhook_endpoint.previous_secret_envelope': {
    kind: 'other',
    handling: 'keep_org',
    machinery: true,
    reason: 'The previous sealed HMAC signing secret kept during a 24-hour rotation grace window (sealed with CredentialBroker, bound to org, provider, and endpoint id); never readable by the tenant and deleted with the endpoint or org',
  },
  'ludy_sign.envelope_obligation.counterparty_name': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Counterparty name on post-signature contract obligation record preserved alongside executed agreement terms; purged on org deletion',
  },
  'ludy_sign.envelope_obligation.counterparty_tax_code': {
    kind: 'tax_code',
    handling: 'keep_record',
    reason: 'Counterparty tax code (MST) on post-signature contract obligation record preserved alongside executed agreement terms; purged on org deletion',
  },
  'ludy_sign.envelope_page_text.page_text': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Extracted per-page contract PDF/DOCX text indexed for Contract Vault search; retained with the agreement record and purged on org deletion',
  },
  'ludy_sign.kyc_check.findings_json': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Sender-side KYC attachment verification findings (extracted tax IDs, CCCD numbers, or signer/entity names under Vietnam PDPL Law 91/2025/QH15): an erasure deletes any kyc_check row whose findings quote the value while leaving sealed agreement files intact, and a member may run the check again',
  },
  // ludy_sign.kyc_check.file_id stays unclassified as internal in manifest (shared `file_id` column name, see line 428);
  // deleted kyc_check attachment link counts are still reported in personalDataErase via `ludy_sign.kyc_check.file_id`.
  'ludy_sign.field.attachment_file_id': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Uploaded signer KYC attachment link on an e-signature field: cleared on unsealed envelopes when its KYC findings are erased so reads block immediately, while completed/sealed envelope evidence remains intact',
  },
  'ludy_sign.member_signature.signature_typed_text': {
    kind: 'other',
    handling: 'erase',
    privateRows: 'always',
    reason: "A member's own saved typed signature text, readable and deletable by that member alone and removed when the member leaves the org",
  },
  'ludy_sign.member_signature.signature_png_base64': {
    kind: 'other',
    handling: 'erase',
    privateRows: 'always',
    reason: "A member's own saved signature or initials PNG image, readable and deletable by that member alone and removed when the member leaves the org",
  },
  'ludy_sign.deposit_profile.bank_code': {
    kind: 'other',
    handling: 'keep_org',
    reason: "Organization's own VietQR deposit bank code configured in eSign settings; deleted with the profile or org",
  },
  'ludy_sign.deposit_profile.account_number': {
    kind: 'account_number',
    handling: 'keep_org',
    reason: "Organization's own bank account number configured to receive eSign post-sign deposits; deleted with the profile or org",
  },
  'ludy_sign.deposit_profile.account_holder': {
    kind: 'name',
    handling: 'keep_org',
    reason: "Organization's own bank account holder name configured to receive eSign post-sign deposits; deleted with the profile or org",
  },
  'ludy_sign.brand_settings.display_name': {
    kind: 'name',
    handling: 'keep_org',
    reason: "Organization's own public eSign branding display name (#6410); deleted on reset or org purge",
  },
  'ludy_sign.brand_settings.default_email_greeting': {
    kind: 'free_text',
    handling: 'keep_org',
    reason: "Organization's own default eSign email greeting template (#6410); deleted on reset or org purge",
  },
  'ludy_sign.reminder_settings.default_reminder_note': {
    kind: 'free_text',
    handling: 'keep_org',
    reason: "Organization's own default eSign auto-reminder note (#6519); deleted on reset or org purge",
  },
  'ludy_sign.envelope.reminder_custom_note': {
    kind: 'free_text',
    handling: 'keep_org',
    reason: 'Sender-configured reminder note attached to an eSign envelope (#6519); purged on org deletion',
  },
  'ludy_sign.envelope.seller_contact_json': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Opt-in public seller contact snapshot (name, role, phone, Zalo URL, email) shown to external signers on a commercial eSign envelope (#13136); retained with the envelope record and purged on org deletion',
  },
  'ludy_sign.envelope_deposit.snapshot_bank_code': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Immutable send-time bank code snapshot shown to signer on an executed eSign deposit request; purged on org deletion',
  },
  'ludy_sign.envelope_deposit.snapshot_account_number': {
    kind: 'account_number',
    handling: 'keep_record',
    reason: 'Immutable send-time receiving bank account number snapshot on an executed eSign deposit request; purged on org deletion',
  },
  'ludy_sign.envelope_deposit.snapshot_account_holder': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Immutable send-time receiving account holder snapshot on an executed eSign deposit request; purged on org deletion',
  },
  'ludy_sign.envelope_deposit.snapshot_emvco_payload': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Immutable send-time EMVCo VietQR payload snapshot containing receiving bank account details; purged on org deletion',
  },
  'ludy_sign.envelope_deposit.signer_ip_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Keyed SHA-256 hash of signer IP address recorded on post-sign deposit transfer notice without storing raw IP',
  },
  'ludy_sign.envelope_change_request.clause_excerpt': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Contract clause excerpt cited in counterparty pre-sign change request; purged on org deletion',
  },
  'ludy_sign.envelope_change_request.comment': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Counterparty pre-sign clause change request note retained with envelope history; purged on org deletion',
  },
  'ludy_sign.envelope_change_request.author_label': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Author display label snapshot recorded on counterparty pre-sign change request; purged on org deletion',
  },
  'ludy_sign.envelope_change_request.signer_identity_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Keyed SHA-256 identity epoch digest binding pre-sign change requests to a single recipient identity',
  },
  'ludy_sign.envelope_change_request.author_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped SHA-256 hash of signer email enabling PDPL erasure across delegation',
  },
  'ludy_sign.envelope_comment.quote_excerpt': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Contract clause excerpt quoted in signer Q&A negotiation thread; purged on org deletion',
  },
  'ludy_sign.envelope_comment.author_label': {
    kind: 'name',
    handling: 'keep_record',
    reason: 'Comment author display label on signer Q&A negotiation thread; purged on org deletion',
  },
  'ludy_sign.envelope_comment.body': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Clause Q&A negotiation message body retained with envelope history; purged on org deletion',
  },
  'ludy_sign.envelope_comment.ip_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Keyed SHA-256 hash of signer IP address recorded on clause Q&A submission without storing raw IP',
  },
  'ludy_sign.envelope_comment.signer_identity_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Keyed SHA-256 identity epoch digest binding signer Q&A threads to a single recipient identity',
  },
  'ludy_sign.envelope_comment.author_email_hash': {
    kind: 'other',
    handling: 'hashed',
    reason: 'Org-scoped SHA-256 hash of signer email enabling PDPL erasure across multi-hop delegation',
  },
  'ludy_sign.envelope_comment.user_agent': {
    kind: 'other',
    handling: 'keep_record',
    reason: 'Device user-agent string recorded on clause Q&A submission; purged on org deletion',
  },
  'ludy_sign.bulk_send.recipient_count': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Integer count of recipients in a bulk send batch, not personal data',
  },
  'ludy_sign.bulk_send.require_email_otp': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean flag configuring whether recipients of a bulk send batch require email OTP verification',
  },
  'ludy_sign.bulk_send_recipient.recipient_name': {
    kind: 'name',
    handling: 'erase',
    reason: 'Recipient display name staged on a bulk send dispatch row; redacted to [erased] on personal data erasure while executed envelope signer evidence follows statutory retention',
  },
  'ludy_sign.bulk_send_recipient.recipient_email': {
    kind: 'email',
    handling: 'erase',
    reason: 'Recipient email address staged on a bulk send dispatch row; cleared to NULL on personal data erasure',
  },
  'ludy_sign.bulk_send_recipient.recipient_phone': {
    kind: 'phone',
    handling: 'erase',
    reason: 'Recipient phone number staged on a bulk send dispatch row; cleared to NULL on personal data erasure',
  },
  'ludy_sign.bulk_send_recipient.merge_values_json': {
    kind: 'free_text',
    handling: 'erase',
    reason: 'Per-recipient template merge values staged for bulk .docx rendering; cleared to NULL on personal data erasure and after 30 days on abandoned or failed rows',
  },
  'ludy_sign.envelope.approval_requested_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key recording who requested pre-send approval on the draft envelope',
  },
  'ludy_sign.envelope.scheduled_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key recording who scheduled a draft envelope to send later (#8503)',
  },
  'ludy_sign.envelope_approval_step.approver_user_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key assigning a pre-send internal approver',
  },
  'ludy_sign.envelope_approval_step.decided_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key recording which approver decided the pre-send approval step',
  },
  'ludy_sign.envelope_approval_step.decision_note': {
    kind: 'free_text',
    handling: 'keep_record',
    reason: 'Internal pre-send approver decision note retained on executed or sealed envelopes; cleared on unsealed envelopes via ludy_sign.personal_erase_unsealed_signers',
  },
  'ludy_sign.template_approver.approver_user_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key configuring a default pre-send approver on a template; removed on email erasure via ludy_sign.personal_erase_unsealed_signers',
  },
  'ludy_sign.folder.name': {
    kind: 'name',
    handling: 'keep_org',
    reason: "Organization's own eSign folder label (#7353); deleted with the folder or on org purge",
  },
  'ludy_sign.folder.color': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Fixed palette token for eSign folder badge color (#7353); contains no personal data',
  },
  'ludy_sign.folder.created_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key recording who created an eSign folder (#7353); ON DELETE SET NULL',
  },
  'ludy_sign.clause_snippet.title': {
    kind: 'other',
    handling: 'not_personal',
    reason: "Organization's reusable contract clause snippet title (#7731); deleted with the snippet or on org purge",
  },
  'ludy_sign.clause_snippet.category': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Fixed category token for eSign clause snippet (#7731); contains no personal data',
  },
  'ludy_sign.clause_snippet.body': {
    kind: 'other',
    handling: 'keep_org',
    reason: "Organization's reusable contract clause snippet body text (#7731); deleted with the snippet or on org purge",
  },
  'ludy_sign.clause_snippet.template_kinds': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Starter contract template kind tags for eSign clause snippet (#7731); contains no personal data',
  },
  'ludy_sign.clause_snippet.created_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID recording who created an eSign clause snippet (#7731)',
  },
  'ludy_sign.clause_snippet.updated_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID recording who last updated an eSign clause snippet (#7731)',
  },
  'ludy_sign.envelope_folder.assigned_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key recording who filed an envelope into a folder (#7353); ON DELETE SET NULL',
  },
  'ludy_sign.envelope_star.user_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID foreign key owning a per-user starred eSign envelope bookmark (#7353); ON DELETE CASCADE',
  },
  'ludy_sign.envelope_anchor_receipt.sealed_sha256': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'One-way SHA-256 digest of a sealed PDF for independent hash anchoring (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.provider_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Hash anchor provider identifier (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.provider_kind': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Hash anchor provider kind enum (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.status': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Hash anchor receipt lifecycle status (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.tx_id': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'External ledger or TSA transaction reference ID for a Merkle root batch (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.block_ref': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Optional external block or timestamp reference for a Merkle root batch (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.merkle_root': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Domain-separated SHA-256 Merkle root of a batch of sealed PDF digests (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.merkle_proof_json': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Domain-separated SHA-256 Merkle inclusion proof steps (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.explorer_url_template': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Validated public HTTPS explorer URL template containing {txId} (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.anchored_at': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'UTC timestamp when the external hash anchor settled (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_anchor_receipt.error_message': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Sanitized static failure category code from a failed anchor attempt (ADR-0069, #9230); contains no personal data',
  },
  'ludy_sign.envelope_installment.seq': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Integer milestone sequence number in an envelope installment schedule (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.label': {
    kind: 'other',
    handling: 'keep_org',
    reason: 'Contract payment milestone label in an envelope installment schedule (#7840); deleted with the envelope or on org purge',
  },
  'ludy_sign.envelope_installment.amount': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Numeric VND milestone payment amount (#7840); business contract value, not personal data',
  },
  'ludy_sign.envelope_installment.currency': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'ISO currency code (VND) for contract installment milestone (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.percent': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Optional percentage share of contract value for installment milestone (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.due_date': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Optional calendar due date for contract installment milestone (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.due_trigger': {
    kind: 'other',
    handling: 'keep_org',
    reason: 'Optional milestone trigger description in an envelope installment schedule (#7840); deleted with the envelope or on org purge',
  },
  'ludy_sign.envelope_installment.memo_token': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Random CK-<code> bank transfer matching token for an installment milestone (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.status': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Installment payment lifecycle state (pending/paid/waived) (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.paid_at': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Timestamp when an installment milestone was marked paid (#7840); contains no personal data',
  },
  'ludy_sign.envelope_installment.paid_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID who marked an installment paid or waived (#7840)',
  },
  'ludy_sign.envelope_installment.paid_note': {
    kind: 'other',
    handling: 'keep_org',
    reason: 'Optional internal payment reconciliation note on an installment milestone (#7840); deleted with the envelope or on org purge',
  },
  'ludy_sign.envelope_installment.created_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID who created an installment milestone (#7840)',
  },
  'ludy_sign.envelope_installment.updated_by': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Internal org member user_account UUID who last updated an installment milestone (#7840)',
  },
  'ludy_sign.envelope_installment.auto_remind_enabled': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean opt-in flag enabling automated installment payment reminder emails (#7852); contains no personal data',
  },
  'ludy_sign.envelope_installment.pre_due_reminded_at': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Timestamp when the 3-day pre-due installment reminder email was queued (#7852); contains no personal data',
  },
  'ludy_sign.envelope_installment.overdue_reminded_at': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Timestamp when the overdue installment reminder email was queued (#7852); contains no personal data',
  },
  'ludy_sign.envelope_installment.last_reminded_at': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Timestamp of the most recent installment payment reminder (automated or manual) (#7852); contains no personal data',
  },
  'ludy_sign.envelope_installment.reminder_count': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Integer count of payment reminders sent or recorded for an installment milestone (#7852); contains no personal data',
  },
  'ludy_email.campaign.recipient_snapshot_done': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean marker indicating whether campaign recipient rows were snapshotted; contains no personal data',
  },
  'ludy_email.campaign.total_recipients': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Integer count of snapshotted campaign recipients; contains no personal data',
  },
  'ludy_email.signup_form.collect_phone': {
    kind: 'other',
    handling: 'not_personal',
    reason: 'Boolean form configuration flag controlling whether a hosted or embedded signup form shows an optional phone input (#8946); contains no personal data',
  },
} as const satisfies Record<string, PersonalDataColumn>;

export type PersonalDataColumnKey = keyof typeof PERSONAL_DATA_COLUMNS;

// Columns that hold personal data the finder and the erasure cannot handle yet, with the step that registers them
// (#1874). Empty since notes step N9 registered the notes' text (#1678); a column a module classifies as pii before the
// finder can reach it waits here. apps/kernel/test/personal-data.test.ts asks every pii column of ludy_notes to be in
// one list or the other.
export const PERSONAL_DATA_PENDING: Readonly<Record<string, string>> = {};

// Columns that hold a value sealed under its subject's key (ADR-0017, #2640; `<schema>.<table>.<column>`, the place ctx.seal takes). An erasure
// deletes the subject's key (ludy_kernel.subject_key_shred), so the value stays in its row, byte for byte, and can no longer be opened: handling
// `shred`, never the clear the finder's erase makes in a mutable row. Empty until the first product use (#2530) seals a column; a column listed
// here is in no other registry above (apps/kernel/test/personal-data.test.ts).
export const SEALED_COLUMNS: Readonly<Record<string, { handling: 'shred'; reason: string }>> = {
  'ludy_hr.payroll_employee.national_id_sealed': {
    handling: 'shred',
    reason: "An employee's identity number, sealed under the subject key employee:<id>; hr.payroll.employee.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.payroll_employee.tax_code_sealed': {
    handling: 'shred',
    reason: "An employee's tax code (in most cases the identity number), sealed under the subject key employee:<id>; hr.payroll.employee.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.payroll_employee.insurance_number_sealed': {
    handling: 'shred',
    reason: "An employee's social insurance number, sealed under the subject key employee:<id>; hr.payroll.employee.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.payroll_employee.bank_account_sealed': {
    handling: 'shred',
    reason: "An employee's bank account number, sealed under the subject key employee:<id>; hr.payroll.employee.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.payroll_employee.work_permit_number_sealed': {
    handling: 'shred',
    reason: "A foreign employee's work permit number, sealed under the subject key employee:<id>; hr.payroll.employee.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.contractor.national_id_sealed': {
    handling: 'shred',
    reason: "A contractor's identity number, sealed under the subject key contractor:<id>; hr.contractor.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.contractor.tax_code_sealed': {
    handling: 'shred',
    reason: "A contractor's personal tax code, sealed under the subject key contractor:<id>; hr.contractor.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.contractor.bank_account_sealed': {
    handling: 'shred',
    reason: "A contractor's bank account number, sealed under the subject key contractor:<id>; hr.contractor.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_hr.dependent_request.national_id_sealed': {
    handling: 'shred',
    reason: "A dependent's submitted identity number, sealed under the employee's subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.dependent_request.tax_code_sealed': {
    handling: 'shred',
    reason: "A dependent's submitted tax code, sealed under the employee's subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.payroll_dependent.national_id_sealed': {
    handling: 'shred',
    reason: "A dependent's identity number, sealed under the employee's subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.payroll_dependent.tax_code_sealed': {
    handling: 'shred',
    reason: "A dependent's tax code, sealed under the employee's subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.onboarding_submission.national_id_sealed': {
    handling: 'shred',
    reason: "An employee's submitted identity number, sealed under the subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.onboarding_submission.tax_code_sealed': {
    handling: 'shred',
    reason: "An employee's submitted personal tax code, sealed under the subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.onboarding_submission.insurance_number_sealed': {
    handling: 'shred',
    reason: "An employee's submitted social insurance number, sealed under the subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.onboarding_submission.bank_account_sealed': {
    handling: 'shred',
    reason: "An employee's submitted bank account number, sealed under the subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.employee_profile_change_request.proposed_bank_account_sealed': {
    handling: 'shred',
    reason: "An employee's proposed bank account number on a self-service profile change request (#6515), sealed under the subject key employee:<id>; hr.payroll.employee.erase clears the column and deletes the key",
  },
  'ludy_hr.preboarding_invite.national_id_sealed': {
    handling: 'shred',
    reason: "A pre-boarding invitee's identity number (#7795 Stage 17B), sealed under the subject key employee:<id>; erasure clears the column and deletes the key",
  },
  'ludy_hr.preboarding_invite.tax_code_sealed': {
    handling: 'shred',
    reason: "A pre-boarding invitee's personal tax code (#7795 Stage 17B), sealed under the subject key employee:<id>; erasure clears the column and deletes the key",
  },
  'ludy_hr.preboarding_invite.insurance_number_sealed': {
    handling: 'shred',
    reason: "A pre-boarding invitee's social insurance number (#7795 Stage 17B), sealed under the subject key employee:<id>; erasure clears the column and deletes the key",
  },
  'ludy_hr.preboarding_invite.bank_account_sealed': {
    handling: 'shred',
    reason: "A pre-boarding invitee's bank account number (#7795 Stage 17B), sealed under the subject key employee:<id>; erasure clears the column and deletes the key",
  },
  'ludy_finance.supplier_bank_account.account_holder_sealed': {
    handling: 'shred',
    reason: "A supplier's account holder name, sealed under the subject key supplier:<party_id>; finance.supplier_bank_account.erase deletes the key, so the text that stays in the row can never be opened again",
  },
  'ludy_finance.supplier_bank_account.number_sealed': {
    handling: 'shred',
    reason: "A supplier's bank account number, sealed under the subject key supplier:<party_id>; finance.supplier_bank_account.erase deletes the key, so the text that stays in the row can never be opened again",
  },
};

// Manifest data classes that denote personal data (#6736): every column classified with one of these in an enforced
// schema must appear in PERSONAL_DATA_COLUMNS, SEALED_COLUMNS, PERSONAL_DATA_PENDING, or PERSONAL_DATA_EXEMPT_COLUMNS.
export const PERSONAL_DATA_CLASSES = ['pii', 'contact', 'national_id', 'national_id_if_individual', 'payment'] as const;
export type PersonalDataClass = (typeof PERSONAL_DATA_CLASSES)[number];

// Schemas whose manifests enforce the reverse manifest-to-registry check (#6736): a new column with a personal class
// fails CI until it is registered in PERSONAL_DATA_COLUMNS / SEALED_COLUMNS / PERSONAL_DATA_PENDING or explicitly
// exempted in PERSONAL_DATA_EXEMPT_COLUMNS with a written reason. Finance was added first (#6736) alongside the
// modules already at zero unregistered columns; remaining modules (ludy_kernel, ludy_jobs, ludy_social, ludy_ads,
// ludy_crm) opt in per module.
export const PERSONAL_DATA_REVERSE_CHECK_SCHEMAS = [
  'ludy_finance',
  'ludy_email',
  'ludy_notes',
  'ludy_meetings',
  'ludy_projects',
  'ludy_sign',
  'ludy_hr',
] as const;

// Columns whose manifest classifies them with a personal data class (pii, contact, national_id,
// national_id_if_individual, payment) that are intentionally outside PERSONAL_DATA_COLUMNS and SEALED_COLUMNS (#6736).
// Each entry carries a one-line reason explaining why the finder and erasure do not touch it. Keep keys sorted
// alphabetically; a column listed here must still exist with a personal class in its manifest and must not also appear
// in PERSONAL_DATA_COLUMNS, SEALED_COLUMNS, or PERSONAL_DATA_PENDING.
export const PERSONAL_DATA_EXEMPT_COLUMNS: Readonly<Record<string, { reason: string }>> = {
  'ludy_finance.bank_account_number.account_number': {
    reason: "The org's own bank account number mapped to a 112 chart account for statement matching (#2183), not a counterparty's personal data",
  },
  'ludy_finance.bank_account_number.bank_account': {
    reason: "The org's own 112 chart account code mapped to a bank account number (#2183), not a counterparty's personal data",
  },
  'ludy_finance.bank_feed_account.bank_account': {
    reason: "The org's own 112 chart account code linked to a bank feed connection, not a counterparty's personal data",
  },
  'ludy_finance.bank_feed_account.external_account_id': {
    reason: "The bank feed provider's external account identifier for the org's own mapped bank account; removed when the mapping or connection is deleted",
  },
  'ludy_finance.bank_feed_notice_pending.external_account_id': {
    reason: "Global machinery queue (no org_id) holding a provider's external account id only until the worker relay claims it (#2044)",
  },
  'ludy_finance.bank_line.bank_account': {
    reason: "The org's own 112 chart account code on an imported bank statement line (counterparty_account is registered separately)",
  },
  'ludy_finance.disbursement_webhook_notice.body': {
    reason: "Short-lived definer-only machinery queue holding a signed Tingee disbursement callback payload until claimed by the worker or swept after 10 minutes (#12946); deleted with the hook, connection, and org purge",
  },
  'ludy_finance.household_qtt_expense_override.note': {
    reason: 'Short human note on an annual 02/CNKD-TNCN-QTT non-deductible expense override (#6782); part of the tax filing worksheet kept with the org until org purge',
  },
  'ludy_finance.intake_batch.label': {
    reason: 'Optional user label on a multi-file finance intake batch (#7989); staged intake metadata not yet wired into PDPL free-text erasure, goes with the org',
  },
  'ludy_finance.intake_item.extracted_preview': {
    reason: 'Structured preview object staged during multi-file finance intake classification (#7989); staged intake metadata not yet wired into PDPL erasure, goes with the org',
  },
  'ludy_finance.intake_item.filename': {
    reason: 'Uploaded file name copied onto a multi-file finance intake item (#7989), mirroring ludy_kernel.file.filename; goes with the org',
  },
  'ludy_finance.intake_item.reason': {
    reason: 'Short classification or routing reason on a multi-file finance intake item (#7989); staged intake metadata not yet wired into PDPL erasure, goes with the org',
  },
  'ludy_finance.marketplace_hook_notice.request_url': {
    reason: 'Raw request URL on a short-lived definer-only marketplace webhook notice (#4316); deleted on worker claim, after 10 minutes, or when body erasure deletes the notice row',
  },
  'ludy_finance.misa_amis_connection.item_lookup_result': {
    reason: "Short-lived (at most 10 minutes) MISA AMIS lookup result holding the firm's own item codes and names (#4153)",
  },
  'ludy_finance.misa_amis_connection.item_lookup_term': {
    reason: "Short-lived (at most 10 minutes) search term typed for the firm's own MISA AMIS item catalogue (#4153)",
  },
  'ludy_finance.misa_master_catalog.catalog_entries': {
    reason: 'Imported MISA 5-catalog master snapshot (partners, items, units, accounts, general_ledger) scoped per (org_id, legal_entity_id, catalog_slot) for Excel export code mapping (#13401); cleared via finance.misa_master_catalog.clear or removed on org purge',
  },
  'ludy_finance.misa_master_catalog.pending_file_name': {
    reason: 'Uploaded Excel filename shown while a MISA catalog async sync is pending or failed (#13538); cleared on completion or org purge',
  },
  'ludy_finance.portal_invoice_list.skipped': {
    reason: 'Array of { rowNo, reason } parse-failure markers on an imported tax portal invoice list (#465); holds row numbers and failure reasons, no buyer or seller identity',
  },
  'ludy_finance.purchase_document.search': {
    reason: "Derived folded search tokens of invoice series and number on a purchase document (20261023060000); holds no person's name, email, phone or tax code",
  },
  'ludy_finance.supplier_bank_account.last4': {
    reason: "Last 4 trailing digits of a supplier's bank account number for display (#3113); non-identifying tail while full number and holder are in SEALED_COLUMNS",
  },
  'ludy_finance.supplier_bank_account.number_hash': {
    reason: "Non-reversible keyed HMAC-SHA256 of a supplier's bank account digits for change detection (#3113); full number is in SEALED_COLUMNS",
  },
  'ludy_finance.supplier_bank_account_change.new_number_hash': {
    reason: 'Append-only audit trail keyed HMAC-SHA256 of a new supplier bank account number (#3113); non-reversible hash only',
  },
  'ludy_finance.supplier_bank_account_change.old_number_hash': {
    reason: 'Append-only audit trail keyed HMAC-SHA256 of a retired supplier bank account number (#3113); non-reversible hash only',
  },
  'ludy_finance.supplier_payment.number_hash': {
    reason: 'Keyed HMAC-SHA256 of the supplier bank account digits pinned on a supplier payment record (#3113); non-reversible hash only',
  },
};

// The column names the invariant test treats as personal data. A column of ludy_kernel, ludy_finance, ludy_social,
// ludy_crm, ludy_notes, ludy_hr or ludy_meetings whose name matches must be in PERSONAL_DATA_COLUMNS. Control-plane tables (the user's own
// sign-in account and the deployment's own records) are not tenant data and are left out: the identity provider
// handles a user's own account, and no tenant code reads them (control-plane-reads.test.ts).
export const PERSONAL_DATA_NAME_PATTERN =
  '(^|_)(email|emails|phone|phones|address|addresses|tax_code|recipient|recipients|person_name|reviewer_name|display_name|from_address|to_address|national_id|id_number|birth_date|full_name)($|_)';
export const PERSONAL_DATA_SCHEMAS = ['ludy_kernel', 'ludy_finance', 'ludy_social', 'ludy_crm', 'ludy_email', 'ludy_mail', 'ludy_notes', 'ludy_hr', 'ludy_meetings', 'ludy_projects', 'ludy_sign'] as const;

// The finder (#923): an owner or admin looks up one person by email address, phone number, or tax code or national ID
// (digits), across the columns above that hold such a value, and gets every matching row as JSON (the search column
// left out). Read in the org's context, so row security keeps it to the org. Each column returns at most
// PERSONAL_DATA_ROW_LIMIT rows; `truncated` says when one had more.
export const PERSONAL_DATA_ROW_LIMIT = 200;

// Free text (#1678, shared with #1948): whether a text column mentions the probe's email address or digits among other
// words, and the text with every mention replaced by a mark. Both go through ludy_kernel.text_mentions and
// text_redact (20261106200000), which hold the one pattern: a whole address, not part of a longer one; digits with the
// spaces, dots, brackets or dashes people write between them, and a phone with or without +84. A column of another
// type is read as text (an array or jsonb as its text form, where an address or a number reads as itself).
export function freeTextMatch(probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> {
  return sql<boolean>`ludy_kernel.text_mentions(${column}::text, ${probe.kind}, ${probeValue(probe)})`;
}

export function freeTextRedact(probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<string> {
  return sql<string>`ludy_kernel.text_redact(${column}::text, ${probe.kind}, ${probeValue(probe)}, ${mark})`;
}

const LEGACY_CONSENT_EVENT_REASON =
  'Append-only email consent event recorded before structured source/evidence rules took effect: preserved for auditability and cannot be rewritten in place';
const LEGACY_CONSENT_EVENT_SOURCE_RE =
  '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$';

function liveContactPointExistsSql(
  probe: Probe,
  orgScope: RawBuilder<unknown>,
  cpRef: RawBuilder<unknown>,
): RawBuilder<boolean> {
  const never = sql<boolean>`false`;
  const cpPartyMatch = sql<boolean>`(${columnMatch('email', probe, sql.ref('p.email')) ?? never} OR ${columnMatch('phone', probe, sql.ref('p.phone')) ?? never} OR ${columnMatch('tax_code', probe, sql.ref('p.tax_code')) ?? never})`;
  const cpDirectMatch =
    probe.kind === 'email'
      ? sql<boolean>`(cp.kind = 'email' AND pg_catalog.lower(cp.value_norm) = ${probe.email})`
      : probe.kind === 'digits'
        ? sql<boolean>`(cp.kind = 'phone' AND ${columnMatch('phone', probe, sql.ref('cp.value_norm')) ?? never})`
        : never;
  return sql<boolean>`EXISTS (
    SELECT 1
      FROM ludy_kernel.contact_point cp
      LEFT JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
     WHERE cp.org_id = ${orgScope}
       AND cp.id = ${cpRef}
       AND ((cp.erased_at IS NULL AND ${cpDirectMatch}) OR (p.id IS NOT NULL AND ${cpPartyMatch}))
  )`;
}

function legacyConsentEventMatch(probe: Probe, cpIds: readonly string[] | null): RawBuilder<boolean> {
  // Partial index superset predicate matching consent_event_legacy_unstructured_idx verbatim so every invalid row matches and clean orgs prune in O(1).
  const indexPredicate = sql<boolean>`(
    (
      ce.source NOT IN (
        'backfill:party', 'erasure:pdpl', 'double_opt_in', 'api', 'in_person', 'manual', 'member', 'import:system',
        'unsubscribe:one_click', 'unsubscribe:all', 'unsubscribe:preferences', 'unsubscribe:preference',
        'unsubscribe:mailto', 'unsubscribe:list_header',
        'origin:front_desk', 'origin:trade_show', 'origin:paper_form', 'origin:phone_call', 'origin:checkout',
        'origin:web_form', 'origin:api', 'origin:crm_sync', 'origin:other'
      )
      AND NOT (ce.source ~ '^member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(ce.source) = 43)
      AND NOT (ce.source ~ '^import:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(ce.source) = 43)
      AND NOT (ce.source ~ '^form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(ce.source) = 44)
    )
    OR pg_catalog.jsonb_typeof(ce.evidence) <> 'object'
    OR (
      ce.evidence - 'channel' - 'origin' - 'attestedOrigin' - 'attestedBasis' - 'declaredBasis'
                  - 'consentTextVersion' - 'metaHash' - 'preferenceTextSha256' - 'tokenId' - 'mailId'
                  - 'recordedBy' - 'importedBy' - 'consentedAt' - 'erasedAt' - 'legalConfirmed'
    ) <> '{}'::jsonb
    OR (
      ce.evidence ? 'channel'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'channel') <> 'string'
        OR COALESCE(ce.evidence ->> 'channel', '') NOT IN (
          'web_form', 'csv_import', 'import_double_opt_in', 'manual', 'api', 'erasure', 'unsubscribe'
        )
      )
    )
    OR (
      ce.evidence ? 'origin'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'origin') <> 'string'
        OR COALESCE(ce.evidence ->> 'origin', '') NOT IN (
          'front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other'
        )
      )
    )
    OR (
      ce.evidence ? 'attestedOrigin'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'attestedOrigin') <> 'string'
        OR COALESCE(ce.evidence ->> 'attestedOrigin', '') NOT IN (
          'front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other'
        )
      )
    )
    OR (
      ce.evidence ? 'attestedBasis'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'attestedBasis') <> 'string'
        OR COALESCE(ce.evidence ->> 'attestedBasis', '') NOT IN ('form', 'in_person', 'api')
      )
    )
    OR (
      ce.evidence ? 'declaredBasis'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'declaredBasis') <> 'string'
        OR COALESCE(ce.evidence ->> 'declaredBasis', '') NOT IN ('form', 'in_person', 'api')
      )
    )
    OR (
      ce.evidence ? 'consentTextVersion'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'consentTextVersion') <> 'string'
        OR NOT (
          (COALESCE(ce.evidence ->> 'consentTextVersion', '') ~ '^v[1-9][0-9]{0,5}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'consentTextVersion', '')) BETWEEN 2 AND 7 AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(ce.evidence ->> 'consentTextVersion', ''), 2), '0123456789') = '')
          OR (COALESCE(ce.evidence ->> 'consentTextVersion', '') ~ '^import-attestation-v[1-9][0-9]{0,3}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'consentTextVersion', '')) BETWEEN 21 AND 24 AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(ce.evidence ->> 'consentTextVersion', ''), 21), '0123456789') = '')
          OR (COALESCE(ce.evidence ->> 'consentTextVersion', '') ~ '^pos-v[1-9][0-9]{0,3}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'consentTextVersion', '')) BETWEEN 6 AND 9 AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(ce.evidence ->> 'consentTextVersion', ''), 6), '0123456789') = '')
          OR (COALESCE(ce.evidence ->> 'consentTextVersion', '') ~ '^legacy-[0-9a-f]{16}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'consentTextVersion', '')) = 23)
        )
      )
    )
    OR (
      ce.evidence ? 'metaHash'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'metaHash') <> 'string'
        OR NOT (COALESCE(ce.evidence ->> 'metaHash', '') ~ '^[0-9a-f]{64}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'metaHash', '')) = 64)
      )
    )
    OR (
      ce.evidence ? 'preferenceTextSha256'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'preferenceTextSha256') <> 'string'
        OR NOT (COALESCE(ce.evidence ->> 'preferenceTextSha256', '') ~ '^[0-9a-f]{64}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'preferenceTextSha256', '')) = 64)
      )
    )
    OR (
      ce.evidence ? 'tokenId'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'tokenId') <> 'string'
        OR NOT (COALESCE(ce.evidence ->> 'tokenId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'tokenId', '')) = 36)
      )
    )
    OR (
      ce.evidence ? 'mailId'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'mailId') <> 'string'
        OR NOT (COALESCE(ce.evidence ->> 'mailId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'mailId', '')) = 36)
      )
    )
    OR (
      ce.evidence ? 'recordedBy'
      AND pg_catalog.jsonb_typeof(ce.evidence -> 'recordedBy') <> 'null'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'recordedBy') <> 'string'
        OR NOT (COALESCE(ce.evidence ->> 'recordedBy', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'recordedBy', '')) = 36)
      )
    )
    OR (
      ce.evidence ? 'importedBy'
      AND pg_catalog.jsonb_typeof(ce.evidence -> 'importedBy') <> 'null'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'importedBy') <> 'string'
        OR NOT (COALESCE(ce.evidence ->> 'importedBy', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(ce.evidence ->> 'importedBy', '')) = 36)
      )
    )
    OR (
      ce.evidence ? 'consentedAt'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'consentedAt') <> 'string'
        OR COALESCE(ce.evidence ->> 'consentedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})'
        OR COALESCE(ce.evidence ->> 'consentedAt', '') ~ '[^0-9TZ:.+-]'
        OR pg_catalog.regexp_replace(pg_catalog.substr(COALESCE(ce.evidence ->> 'consentedAt', ''), 20), '[^Z+-]', '', 'g') NOT IN ('Z', '+', '-')
        OR (
          pg_catalog.right(COALESCE(ce.evidence ->> 'consentedAt', ''), 1) <> 'Z'
          AND pg_catalog.right(COALESCE(ce.evidence ->> 'consentedAt', ''), 6) !~ '^[+-][0-9]{2}:[0-9]{2}'
        )
      )
    )
    OR (
      ce.evidence ? 'erasedAt'
      AND (
        pg_catalog.jsonb_typeof(ce.evidence -> 'erasedAt') <> 'string'
        OR COALESCE(ce.evidence ->> 'erasedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})'
        OR COALESCE(ce.evidence ->> 'erasedAt', '') ~ '[^0-9TZ:.+-]'
        OR pg_catalog.regexp_replace(pg_catalog.substr(COALESCE(ce.evidence ->> 'erasedAt', ''), 20), '[^Z+-]', '', 'g') NOT IN ('Z', '+', '-')
        OR (
          pg_catalog.right(COALESCE(ce.evidence ->> 'erasedAt', ''), 1) <> 'Z'
          AND pg_catalog.right(COALESCE(ce.evidence ->> 'erasedAt', ''), 6) !~ '^[+-][0-9]{2}:[0-9]{2}'
        )
      )
    )
    OR (
      ce.evidence ? 'legalConfirmed'
      AND (ce.evidence -> 'legalConfirmed') <> 'true'::jsonb
    )
  )`;
  const cpMatch =
    cpIds === null
      ? liveContactPointExistsSql(probe, sql.ref('ce.org_id'), sql.ref('ce.contact_point_id'))
      : cpIds.length > 0
        ? sql<boolean>`ce.contact_point_id = ANY(${cpIds}::uuid[])`
        : sql<boolean>`false`;
  const textMatch = sql<boolean>`(
    (ce.source !~ ${LEGACY_CONSENT_EVENT_SOURCE_RE} AND coalesce(${freeTextMatch(probe, sql.ref('ce.source'))}, false))
    OR (
      ludy_email.consent_event_evidence_ok(ce.evidence) IS NOT TRUE
      AND (
        EXISTS (
          SELECT 1
            FROM pg_catalog.jsonb_path_query(ce.evidence, '$.** ? (@.type() == "string")') AS s(val)
           WHERE coalesce(${freeTextMatch(probe, sql`(s.val #>> '{}')`)}, false)
        )
        OR coalesce(${freeTextMatch(probe, sql`ce.evidence::text`)}, false)
      )
    )
  )`;
  return sql<boolean>`(
    ${indexPredicate}
    AND (ce.source !~ ${LEGACY_CONSENT_EVENT_SOURCE_RE} OR ludy_email.consent_event_evidence_ok(ce.evidence) IS NOT TRUE)
    AND (${cpMatch} OR ${textMatch})
  )`;
}

// Once both structured CHECK constraints on ludy_email.consent_event are VALID, pre-#6306 legacy rows cannot exist,
// so findPersonalData and personalDataErase skip scanning ludy_email.consent_event completely.
async function hasUnvalidatedLegacyConsentEvents(trx: QueryContext['trx']): Promise<boolean> {
  const { rows } = await sql<{ validated_count: string }>`
    SELECT pg_catalog.count(*)::text AS validated_count
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname IN ('consent_event_source_structured_ck', 'consent_event_evidence_structured_ck')
       AND convalidated`.execute(trx);
  return Number(rows[0]?.validated_count ?? 0) < 2;
}

const templateTasksMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS item
     WHERE ${freeTextMatch(probe, sql`item ->> 'title'`)}
        OR (pg_catalog.jsonb_typeof(item -> 'description') = 'string'
            AND ${freeTextMatch(probe, sql`item ->> 'description'`)})
  )`;

const sopPlaybookScheduleConfigMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  pg_catalog.jsonb_typeof(${column}) = 'object'
  AND pg_catalog.jsonb_typeof(${column} -> 'defaultMilestonePrefix') = 'string'
  AND ${freeTextMatch(probe, sql`(${column} ->> 'defaultMilestonePrefix')`)}`;

const sopPlaybookStepsMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  pg_catalog.jsonb_typeof(${column}) = 'array'
  AND EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS item
     WHERE (pg_catalog.jsonb_typeof(item -> 'title') = 'string'
            AND ${freeTextMatch(probe, sql`item ->> 'title'`)})
        OR (pg_catalog.jsonb_typeof(item -> 'description') = 'string'
            AND ${freeTextMatch(probe, sql`item ->> 'description'`)})
        OR (
          pg_catalog.jsonb_typeof(item -> 'checklistItems') = 'array'
          AND EXISTS (
            SELECT 1
              FROM pg_catalog.jsonb_array_elements_text(item -> 'checklistItems') AS ci(val)
             WHERE ${freeTextMatch(probe, sql`ci.val`)}
          )
        )
  )`;

const recordMinutesDecisionsMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS d(val)
     WHERE pg_catalog.jsonb_typeof(d.val) = 'string'
       AND ${freeTextMatch(probe, sql`(d.val #>> '{}')`)}
  )`;

const recordMinutesActionItemsMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS a(val)
     WHERE (pg_catalog.jsonb_typeof(a.val) = 'string' AND ${freeTextMatch(probe, sql`(a.val #>> '{}')`)})
        OR (
          pg_catalog.jsonb_typeof(a.val) = 'object'
          AND EXISTS (
            SELECT 1
              FROM pg_catalog.jsonb_each(a.val) AS kv(key, value)
             WHERE pg_catalog.jsonb_typeof(kv.value) = 'string'
               AND ${freeTextMatch(probe, sql`(kv.value #>> '{}')`)}
          )
        )
  )`;

const crmActivityAttendeesMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  pg_catalog.jsonb_typeof(${column}) = 'array'
  AND EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS att(val)
     WHERE pg_catalog.jsonb_typeof(att.val) = 'object'
       AND (
         (pg_catalog.jsonb_typeof(att.val -> 'name') = 'string' AND ${freeTextMatch(probe, sql`att.val ->> 'name'`)})
         OR (pg_catalog.jsonb_typeof(att.val -> 'role') = 'string' AND ${freeTextMatch(probe, sql`att.val ->> 'role'`)})
       )
  )`;

const templateTasksRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  COALESCE(
    (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_strip_nulls(
          pg_catalog.jsonb_build_object(
            'title',
            COALESCE(
              NULLIF(pg_catalog.btrim(pg_catalog.left(
                CASE
                  WHEN ${freeTextMatch(probe, sql`elem.item ->> 'title'`)}
                    THEN ${freeTextRedact(probe, sql`elem.item ->> 'title'`, mark)}
                  ELSE elem.item ->> 'title'
                END,
                ${PROJECT_TASK_TITLE_MAX}::int
              )), ''),
              ${mark}
            ),
            'description',
            CASE
              WHEN pg_catalog.jsonb_typeof(elem.item -> 'description') = 'string' THEN
                pg_catalog.left(
                  CASE
                    WHEN ${freeTextMatch(probe, sql`elem.item ->> 'description'`)}
                      THEN ${freeTextRedact(probe, sql`elem.item ->> 'description'`, mark)}
                    ELSE elem.item ->> 'description'
                  END,
                  ${PROJECT_TEMPLATE_TASK_DESCRIPTION_MAX}::int
                )
              ELSE NULL
            END,
            'dueOffsetDays',
            CASE
              WHEN pg_catalog.jsonb_typeof(elem.item -> 'dueOffsetDays') = 'number'
                THEN elem.item -> 'dueOffsetDays'
              ELSE NULL
            END,
            'tainted',
            CASE
              WHEN pg_catalog.jsonb_typeof(elem.item -> 'tainted') = 'boolean'
                THEN elem.item -> 'tainted'
              ELSE NULL
            END
          )
        )
        ORDER BY elem.ord
      )
      FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS elem(item, ord)
    ),
    '[]'::jsonb
  )`;

const sopPlaybookScheduleConfigRedact = (
  probe: Probe,
  column: RawBuilder<unknown>,
  mark: string,
): RawBuilder<unknown> => sql`
  (
    WITH redacted_cfg AS (
      SELECT CASE
               WHEN pg_catalog.jsonb_typeof(${column}) = 'object'
                    AND pg_catalog.jsonb_typeof(${column} -> 'defaultMilestonePrefix') = 'string'
                    AND ${freeTextMatch(probe, sql`(${column} ->> 'defaultMilestonePrefix')`)}
                 THEN pg_catalog.jsonb_set(
                   ${column},
                   '{defaultMilestonePrefix}'::text[],
                   pg_catalog.to_jsonb(
                     COALESCE(
                       NULLIF(
                         pg_catalog.btrim(
                           pg_catalog.left(${freeTextRedact(probe, sql`(${column} ->> 'defaultMilestonePrefix')`, mark)}, 80)
                         ),
                         ''
                       ),
                       ${mark}
                     )
                   ),
                   false
                 )
               ELSE ${column}
             END AS next_cfg
    )
    SELECT CASE
             WHEN pg_catalog.jsonb_typeof(next_cfg) = 'object'
                  AND pg_catalog.octet_length(next_cfg::text) <= ${SOP_PLAYBOOK_SCHEDULE_CONFIG_MAX_BYTES}::int
               THEN next_cfg
             WHEN pg_catalog.jsonb_typeof(${column}) = 'object'
                  AND pg_catalog.octet_length(
                    pg_catalog.jsonb_set(
                      ${column},
                      '{defaultMilestonePrefix}'::text[],
                      pg_catalog.to_jsonb(${mark}::text),
                      false
                    )::text
                  ) <= ${SOP_PLAYBOOK_SCHEDULE_CONFIG_MAX_BYTES}::int
               THEN pg_catalog.jsonb_set(
                 ${column},
                 '{defaultMilestonePrefix}'::text[],
                 pg_catalog.to_jsonb(${mark}::text),
                 false
               )
             ELSE '{}'::jsonb
           END
      FROM redacted_cfg
  )`;

const sopPlaybookStepsRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH redacted_steps AS (
      SELECT COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'title',
              COALESCE(
                NULLIF(pg_catalog.btrim(pg_catalog.left(
                  CASE
                    WHEN pg_catalog.jsonb_typeof(elem.item -> 'title') = 'string'
                         AND ${freeTextMatch(probe, sql`elem.item ->> 'title'`)}
                      THEN ${freeTextRedact(probe, sql`elem.item ->> 'title'`, mark)}
                    ELSE elem.item ->> 'title'
                  END,
                  ${SOP_PLAYBOOK_STEP_TITLE_MAX}::int
                )), ''),
                ${mark}
              ),
              'description',
              CASE
                WHEN pg_catalog.jsonb_typeof(elem.item -> 'description') = 'string' THEN
                  pg_catalog.left(
                    CASE
                      WHEN ${freeTextMatch(probe, sql`elem.item ->> 'description'`)}
                        THEN ${freeTextRedact(probe, sql`elem.item ->> 'description'`, mark)}
                      ELSE elem.item ->> 'description'
                    END,
                    ${SOP_PLAYBOOK_STEP_DESCRIPTION_MAX}::int
                  )
                ELSE NULL
              END,
              'relativeWorkingDays',
              CASE
                WHEN pg_catalog.jsonb_typeof(elem.item -> 'relativeWorkingDays') = 'number'
                  THEN elem.item -> 'relativeWorkingDays'
                ELSE pg_catalog.to_jsonb(0)
              END,
              'checklistItems',
              CASE
                WHEN pg_catalog.jsonb_typeof(elem.item -> 'checklistItems') = 'array' THEN
                  COALESCE(
                    (
                      SELECT pg_catalog.jsonb_agg(
                        pg_catalog.to_jsonb(
                          COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(
                              CASE
                                WHEN ${freeTextMatch(probe, sql`ci.val`)}
                                  THEN ${freeTextRedact(probe, sql`ci.val`, mark)}
                                ELSE ci.val
                              END,
                              ${SOP_PLAYBOOK_STEP_CHECKLIST_ITEM_MAX}::int
                            )), ''),
                            ${mark}
                          )
                        )
                        ORDER BY ci.ord
                      )
                      FROM pg_catalog.jsonb_array_elements_text(elem.item -> 'checklistItems') WITH ORDINALITY AS ci(val, ord)
                    ),
                    '[]'::jsonb
                  )
                ELSE '[]'::jsonb
              END,
              'defaultAssigneePositionId',
              CASE
                WHEN pg_catalog.jsonb_typeof(elem.item -> 'defaultAssigneePositionId') = 'string'
                  THEN elem.item -> 'defaultAssigneePositionId'
                ELSE NULL
              END
            )
            ORDER BY elem.ord
          )
          FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS elem(item, ord)
        ),
        pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'title', pg_catalog.to_jsonb(${mark}::text),
            'description', NULL,
            'relativeWorkingDays', pg_catalog.to_jsonb(0),
            'checklistItems', '[]'::jsonb,
            'defaultAssigneePositionId', NULL
          )
        )
      ) AS next_steps
    )
    SELECT CASE
             WHEN pg_catalog.jsonb_typeof(next_steps) = 'array'
                  AND pg_catalog.jsonb_array_length(next_steps) BETWEEN 1 AND 100
                  AND pg_catalog.octet_length(next_steps::text) <= 131072
               THEN next_steps
             ELSE pg_catalog.jsonb_build_array(
               pg_catalog.jsonb_build_object(
                 'title', pg_catalog.to_jsonb(${mark}::text),
                 'description', NULL,
                 'relativeWorkingDays', pg_catalog.to_jsonb(0),
                 'checklistItems', '[]'::jsonb,
                 'defaultAssigneePositionId', NULL
               )
             )
           END
      FROM redacted_steps
  )`;

const projectIntakeCustomQuestionsMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  pg_catalog.jsonb_typeof(${column}) = 'array'
  AND EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS q(elem)
     WHERE pg_catalog.jsonb_typeof(q.elem) = 'object'
       AND (
         (
           pg_catalog.jsonb_typeof(q.elem -> 'label') = 'string'
           AND ${freeTextMatch(probe, sql`(q.elem ->> 'label')`)}
         )
         OR (
           pg_catalog.jsonb_typeof(q.elem -> 'placeholder') = 'string'
           AND ${freeTextMatch(probe, sql`(q.elem ->> 'placeholder')`)}
         )
         OR EXISTS (
           SELECT 1
             FROM pg_catalog.jsonb_array_elements(
                    CASE
                      WHEN pg_catalog.jsonb_typeof(q.elem -> 'options') = 'array' THEN q.elem -> 'options'
                      ELSE '[]'::jsonb
                    END
                  ) AS opt(elem)
            WHERE pg_catalog.jsonb_typeof(opt.elem) = 'string'
              AND ${freeTextMatch(probe, sql`(opt.elem #>> '{}'::text[])`)}
         )
       )
  )`;

const projectIntakeCustomQuestionsRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH redacted_qs AS (
      SELECT COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            CASE
              WHEN pg_catalog.jsonb_typeof(q.elem) = 'object' THEN
                pg_catalog.jsonb_strip_nulls(
                  pg_catalog.jsonb_build_object(
                    'key', q.elem -> 'key',
                    'label', CASE
                      WHEN pg_catalog.jsonb_typeof(q.elem -> 'label') = 'string'
                        AND ${freeTextMatch(probe, sql`(q.elem ->> 'label')`)}
                      THEN pg_catalog.to_jsonb(
                        COALESCE(
                          NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`(q.elem ->> 'label')`, mark)}, 100)), ''),
                          ${mark}::text
                        )
                      )
                      ELSE q.elem -> 'label'
                    END,
                    'type', q.elem -> 'type',
                    'required', COALESCE(q.elem -> 'required', 'false'::jsonb),
                    'options', CASE
                      WHEN pg_catalog.jsonb_typeof(q.elem -> 'options') = 'array' THEN COALESCE(
                        (
                          SELECT pg_catalog.jsonb_agg(
                            CASE
                              WHEN pg_catalog.jsonb_typeof(opt.elem) = 'string'
                                AND ${freeTextMatch(probe, sql`(opt.elem #>> '{}'::text[])`)}
                              THEN pg_catalog.to_jsonb(
                                COALESCE(
                                  NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`(opt.elem #>> '{}'::text[])`, mark)}, 80)), ''),
                                  ${mark}::text
                                )
                              )
                              ELSE opt.elem
                            END
                            ORDER BY opt.ord
                          )
                          FROM pg_catalog.jsonb_array_elements(q.elem -> 'options') WITH ORDINALITY AS opt(elem, ord)
                        ),
                        '[]'::jsonb
                      )
                      ELSE NULL
                    END,
                    'placeholder', CASE
                      WHEN pg_catalog.jsonb_typeof(q.elem -> 'placeholder') = 'string'
                        AND ${freeTextMatch(probe, sql`(q.elem ->> 'placeholder')`)}
                      THEN pg_catalog.to_jsonb(
                        COALESCE(
                          NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`(q.elem ->> 'placeholder')`, mark)}, 120)), ''),
                          ${mark}::text
                        )
                      )
                      WHEN pg_catalog.jsonb_typeof(q.elem -> 'placeholder') = 'string' THEN q.elem -> 'placeholder'
                      ELSE NULL
                    END
                  )
                )
              ELSE q.elem
            END
            ORDER BY q.ord
          )
          FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS q(elem, ord)
        ),
        '[]'::jsonb
      ) AS next_qs
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_qs::text) <= 8192 THEN next_qs
             ELSE COALESCE(
               (
                 SELECT pg_catalog.jsonb_agg(
                   pg_catalog.jsonb_strip_nulls(
                     pg_catalog.jsonb_build_object(
                       'key', q.elem -> 'key',
                       'label', pg_catalog.to_jsonb(${mark}::text),
                       'type', q.elem -> 'type',
                       'required', COALESCE(q.elem -> 'required', 'false'::jsonb),
                       'options', CASE
                         WHEN (q.elem ->> 'type') = 'select'
                           THEN pg_catalog.jsonb_build_array(${mark}::text || ' 1', ${mark}::text || ' 2')
                         ELSE NULL
                       END
                     )
                   )
                   ORDER BY q.ord
                 )
                 FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS q(elem, ord)
                 WHERE pg_catalog.jsonb_typeof(q.elem) = 'object'
               ),
               '[]'::jsonb
             )
           END
      FROM redacted_qs
  )`;

const projectTriageCustomAnswersMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  ${column} IS NOT NULL
  AND pg_catalog.jsonb_typeof(${column}) = 'array'
  AND EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS a(elem)
     WHERE pg_catalog.jsonb_typeof(a.elem) = 'object'
       AND (
         (
           pg_catalog.jsonb_typeof(a.elem -> 'label') = 'string'
           AND ${freeTextMatch(probe, sql`(a.elem ->> 'label')`)}
         )
         OR (
           pg_catalog.jsonb_typeof(a.elem -> 'value') = 'string'
           AND ${freeTextMatch(probe, sql`(a.elem ->> 'value')`)}
         )
       )
  )`;

const projectTriageCustomAnswersRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH redacted_ans AS (
      SELECT COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            CASE
              WHEN pg_catalog.jsonb_typeof(a.elem) = 'object' THEN
                pg_catalog.jsonb_build_object(
                  'key', a.elem -> 'key',
                  'label', CASE
                    WHEN pg_catalog.jsonb_typeof(a.elem -> 'label') = 'string'
                      AND ${freeTextMatch(probe, sql`(a.elem ->> 'label')`)}
                    THEN pg_catalog.to_jsonb(
                      COALESCE(
                        NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`(a.elem ->> 'label')`, mark)}, 100)), ''),
                        ${mark}::text
                      )
                    )
                    ELSE a.elem -> 'label'
                  END,
                  'type', a.elem -> 'type',
                  'value', CASE
                    WHEN pg_catalog.jsonb_typeof(a.elem -> 'value') = 'string'
                      AND ${freeTextMatch(probe, sql`(a.elem ->> 'value')`)}
                    THEN pg_catalog.to_jsonb(
                      COALESCE(
                        NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`(a.elem ->> 'value')`, mark)}, 500)), ''),
                        ${mark}::text
                      )
                    )
                    ELSE a.elem -> 'value'
                  END
                )
              ELSE a.elem
            END
            ORDER BY a.ord
          )
          FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS a(elem, ord)
        ),
        '[]'::jsonb
      ) AS next_ans
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_ans::text) <= 8192 THEN next_ans
             ELSE COALESCE(
               (
                 SELECT pg_catalog.jsonb_agg(
                   pg_catalog.jsonb_build_object(
                     'key', a.elem -> 'key',
                     'label', pg_catalog.to_jsonb(${mark}::text),
                     'type', a.elem -> 'type',
                     'value', pg_catalog.to_jsonb(${mark}::text)
                   )
                   ORDER BY a.ord
                 )
                 FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS a(elem, ord)
                 WHERE pg_catalog.jsonb_typeof(a.elem) = 'object'
               ),
               '[]'::jsonb
             )
           END
      FROM redacted_ans
  )`;

const projectCustomFieldOptionsMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_array_elements(${column}) AS opt(elem)
     WHERE pg_catalog.jsonb_typeof(opt.elem) = 'object'
       AND pg_catalog.jsonb_typeof(opt.elem -> 'label') = 'string'
       AND ${freeTextMatch(probe, sql`opt.elem ->> 'label'`)}
  )`;

const projectCustomFieldOptionsRedact = (
  probe: Probe,
  column: RawBuilder<unknown>,
  mark: string,
  fallbackColorToken = 'neutral',
): RawBuilder<unknown> => sql`
  (
    WITH redacted_opts AS (
      SELECT COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            CASE
              WHEN pg_catalog.jsonb_typeof(opt.elem) = 'object'
                AND pg_catalog.jsonb_typeof(opt.elem -> 'label') = 'string'
                AND ${freeTextMatch(probe, sql`opt.elem ->> 'label'`)}
              THEN pg_catalog.jsonb_set(
                opt.elem,
                '{label}',
                pg_catalog.to_jsonb(
                  COALESCE(
                    NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`opt.elem ->> 'label'`, mark)}, ${PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX}::int)), ''),
                    ${mark}::text
                  )
                )
              )
              ELSE opt.elem
            END
            ORDER BY opt.ord
          )
          FROM pg_catalog.jsonb_array_elements(${column}) WITH ORDINALITY AS opt(elem, ord)
        ),
        ${column}
      ) AS next_opts
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_opts::text) <= ${PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES}::int THEN next_opts
             ELSE pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('key', 'redacted', 'label', ${mark}::text, 'colorToken', ${fallbackColorToken}::text))
           END
      FROM redacted_opts
  )`;

const projectCommsMessagePollMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  pg_catalog.jsonb_typeof(${column}) = 'object'
  AND (
    (
      pg_catalog.jsonb_typeof(${column} -> 'question') = 'string'
      AND ${freeTextMatch(probe, sql`${column} ->> 'question'`)}
    )
    OR EXISTS (
      SELECT 1
        FROM pg_catalog.jsonb_array_elements(
               CASE
                 WHEN pg_catalog.jsonb_typeof(${column} -> 'options') = 'array' THEN ${column} -> 'options'
                 ELSE '[]'::jsonb
               END
             ) AS opt(elem)
       WHERE pg_catalog.jsonb_typeof(opt.elem) = 'object'
         AND pg_catalog.jsonb_typeof(opt.elem -> 'label') = 'string'
         AND ${freeTextMatch(probe, sql`opt.elem ->> 'label'`)}
    )
  )`;

const projectCommsMessagePollRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH next_question AS (
      SELECT CASE
               WHEN pg_catalog.jsonb_typeof(${column} -> 'question') = 'string'
                 AND ${freeTextMatch(probe, sql`${column} ->> 'question'`)}
               THEN pg_catalog.jsonb_set(
                 ${column},
                 '{question}',
                 pg_catalog.to_jsonb(
                   COALESCE(
                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`${column} ->> 'question'`, mark)}, 200)), ''),
                     ${mark}::text
                   )
                 )
               )
               ELSE ${column}
             END AS poll_q
    ),
    next_poll_cte AS (
      SELECT CASE
               WHEN pg_catalog.jsonb_typeof(nq.poll_q -> 'options') = 'array'
               THEN pg_catalog.jsonb_set(
                 nq.poll_q,
                 '{options}',
                 COALESCE(
                   (
                     SELECT pg_catalog.jsonb_agg(
                       CASE
                         WHEN pg_catalog.jsonb_typeof(opt.elem) = 'object'
                           AND pg_catalog.jsonb_typeof(opt.elem -> 'label') = 'string'
                           AND ${freeTextMatch(probe, sql`opt.elem ->> 'label'`)}
                         THEN pg_catalog.jsonb_set(
                           opt.elem,
                           '{label}',
                           pg_catalog.to_jsonb(
                             COALESCE(
                               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`opt.elem ->> 'label'`, mark)}, 120)), ''),
                               ${mark}::text
                             )
                           )
                         )
                         ELSE opt.elem
                       END
                       ORDER BY opt.ord
                     )
                     FROM pg_catalog.jsonb_array_elements(nq.poll_q -> 'options') WITH ORDINALITY AS opt(elem, ord)
                   ),
                   '[]'::jsonb
                 )
               )
               ELSE nq.poll_q
             END AS next_poll
        FROM next_question nq
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_poll::text) <= 32768 THEN next_poll
             ELSE pg_catalog.jsonb_build_object(
               'question', ${mark}::text,
               'allowMultiple', COALESCE((${column} -> 'allowMultiple'), 'false'::jsonb),
               'options', '[]'::jsonb,
               'closedAt', COALESCE((${column} -> 'closedAt'), 'null'::jsonb),
               'closedBy', COALESCE((${column} -> 'closedBy'), 'null'::jsonb)
             )
           END
      FROM next_poll_cte
  )`;

const projectCommsMessageCheckinMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  pg_catalog.jsonb_typeof(${column}) = 'object'
  AND (
    (
      pg_catalog.jsonb_typeof(${column} -> 'doneText') = 'string'
      AND (${column} ->> 'doneText') <> ''
      AND ${freeTextMatch(probe, sql`${column} ->> 'doneText'`)}
    )
    OR (
      pg_catalog.jsonb_typeof(${column} -> 'nextText') = 'string'
      AND (${column} ->> 'nextText') <> ''
      AND ${freeTextMatch(probe, sql`${column} ->> 'nextText'`)}
    )
    OR (
      pg_catalog.jsonb_typeof(${column} -> 'blockerText') = 'string'
      AND (${column} ->> 'blockerText') <> ''
      AND ${freeTextMatch(probe, sql`${column} ->> 'blockerText'`)}
    )
  )`;

const projectCommsMessageCheckinRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH step1 AS (
      SELECT CASE
               WHEN pg_catalog.jsonb_typeof(${column} -> 'doneText') = 'string'
                 AND (${column} ->> 'doneText') <> ''
                 AND ${freeTextMatch(probe, sql`${column} ->> 'doneText'`)}
               THEN pg_catalog.jsonb_set(
                 ${column},
                 '{doneText}',
                 pg_catalog.to_jsonb(
                   COALESCE(
                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`${column} ->> 'doneText'`, mark)}, 1500)), ''),
                     ${mark}::text
                   )
                 )
               )
               ELSE ${column}
             END AS c1
    ),
    step2 AS (
      SELECT CASE
               WHEN pg_catalog.jsonb_typeof(s1.c1 -> 'nextText') = 'string'
                 AND (s1.c1 ->> 'nextText') <> ''
                 AND ${freeTextMatch(probe, sql`s1.c1 ->> 'nextText'`)}
               THEN pg_catalog.jsonb_set(
                 s1.c1,
                 '{nextText}',
                 pg_catalog.to_jsonb(
                   COALESCE(
                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`s1.c1 ->> 'nextText'`, mark)}, 1500)), ''),
                     ${mark}::text
                   )
                 )
               )
               ELSE s1.c1
             END AS c2
        FROM step1 s1
    ),
    step3 AS (
      SELECT CASE
               WHEN pg_catalog.jsonb_typeof(s2.c2 -> 'blockerText') = 'string'
                 AND (s2.c2 ->> 'blockerText') <> ''
                 AND ${freeTextMatch(probe, sql`s2.c2 ->> 'blockerText'`)}
               THEN pg_catalog.jsonb_set(
                 s2.c2,
                 '{blockerText}',
                 pg_catalog.to_jsonb(
                   COALESCE(
                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql`s2.c2 ->> 'blockerText'`, mark)}, 1500)), ''),
                     ${mark}::text
                   )
                 )
               )
               ELSE s2.c2
             END AS next_checkin
        FROM step2 s2
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_checkin::text) <= 16384 THEN next_checkin
             ELSE pg_catalog.jsonb_build_object(
               'cadence', COALESCE((${column} -> 'cadence'), '"daily"'::jsonb),
               'periodKey', COALESCE((${column} -> 'periodKey'), '"1970-01-01"'::jsonb),
               'mood', COALESCE((${column} -> 'mood'), '"on_track"'::jsonb),
               'doneText', ${mark}::text,
               'nextText', ''::text,
               'blockerText', ''::text
             )
           END
      FROM step3
  )`;

const projectSavedViewFiltersMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  EXISTS (
    SELECT 1
      FROM pg_catalog.jsonb_path_query(${column}, '$.** ? (@.type() == "string")') AS s(val)
     WHERE ${freeTextMatch(probe, sql`(s.val #>> '{}')`)}
  )`;

const dyBundleItemsMatch = (probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`
  (
    (pg_catalog.jsonb_typeof(${column} -> 'dealNote' -> 'summary') = 'string'
      AND ${freeTextMatch(probe, sql`(${column} -> 'dealNote' ->> 'summary')`)})
    OR (pg_catalog.jsonb_typeof(${column} -> 'dealNote' -> 'nextStep') = 'string'
      AND ${freeTextMatch(probe, sql`(${column} -> 'dealNote' ->> 'nextStep')`)})
    OR (pg_catalog.jsonb_typeof(${column} -> 'replyDraft' -> 'subject') = 'string'
      AND ${freeTextMatch(probe, sql`(${column} -> 'replyDraft' ->> 'subject')`)})
    OR (pg_catalog.jsonb_typeof(${column} -> 'replyDraft' -> 'body') = 'string'
      AND ${freeTextMatch(probe, sql`(${column} -> 'replyDraft' ->> 'body')`)})
    OR (pg_catalog.jsonb_typeof(${column} -> 'proposedTask' -> 'title') = 'string'
      AND ${freeTextMatch(probe, sql`(${column} -> 'proposedTask' ->> 'title')`)})
    OR (pg_catalog.jsonb_typeof(${column} -> 'proposedTask' -> 'description') = 'string'
      AND ${freeTextMatch(probe, sql`(${column} -> 'proposedTask' ->> 'description')`)})
  )`;

function buildDyBundleErasePredicate(
  probe: Probe,
  prepPartyIds: readonly string[],
  shortNumber: boolean,
): { active: boolean; pass1Cond: RawBuilder<boolean>; pass2Cond: RawBuilder<boolean> } {
  const active = prepPartyIds.length > 0 || !shortNumber;
  const partyScopeCond =
    prepPartyIds.length > 0
      ? sql<boolean>`(
          dab.party_id = ANY(${prepPartyIds}::uuid[])
          OR EXISTS (
            SELECT 1
              FROM ludy_crm.deal d
             WHERE d.org_id = dab.org_id
               AND d.id = dab.deal_id
               AND d.party_id = ANY(${prepPartyIds}::uuid[])
          )
          OR (
            dab.conversation_id IS NOT NULL
            AND EXISTS (
              SELECT 1
                FROM ludy_kernel.conversation c
               WHERE c.org_id = dab.org_id
                 AND c.id = dab.conversation_id
                 AND c.party_id = ANY(${prepPartyIds}::uuid[])
            )
          )
        )`
      : sql<boolean>`false`;
  const pass1Cond =
    prepPartyIds.length > 0
      ? sql<boolean>`(${partyScopeCond} AND (dab.status = 'pending' OR dab.conversation_id IS NOT NULL OR dab.source_id <> ${DY_BUNDLE_ERASED_SOURCE_ID}::uuid OR dab.source_version IS NOT NULL OR pg_catalog.cardinality(dab.context_message_ids) > 0 OR dab.idempotency_key IS NOT NULL OR dab.items <> ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb))`
      : sql<boolean>`false`;
  const bundleItemsMatch = !shortNumber ? dyBundleItemsMatch(probe, sql.ref('dab.items')) : null;
  const pass2Cond = bundleItemsMatch
    ? sql<boolean>`(NOT (${partyScopeCond}) AND coalesce(${bundleItemsMatch}, false))`
    : sql<boolean>`false`;
  return { active, pass1Cond, pass2Cond };
}

const projectAutomationProposalPayloadRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH transformed AS (
      SELECT COALESCE(
        (
          SELECT pg_catalog.jsonb_object_agg(
            kv.key,
            CASE
              WHEN pg_catalog.jsonb_typeof(kv.value) = 'string'
                AND ${freeTextMatch(probe, sql`(kv.value #>> '{}')`)}
              THEN pg_catalog.to_jsonb(${freeTextRedact(probe, sql`(kv.value #>> '{}')`, mark)})
              WHEN pg_catalog.jsonb_typeof(kv.value) = 'array'
              THEN COALESCE(
                (
                  SELECT pg_catalog.jsonb_agg(
                    CASE
                      WHEN pg_catalog.jsonb_typeof(el.val) = 'string'
                        AND ${freeTextMatch(probe, sql`(el.val #>> '{}')`)}
                      THEN pg_catalog.to_jsonb(${freeTextRedact(probe, sql`(el.val #>> '{}')`, mark)})
                      ELSE el.val
                    END
                    ORDER BY el.ord
                  )
                  FROM pg_catalog.jsonb_array_elements(kv.value) WITH ORDINALITY AS el(val, ord)
                ),
                '[]'::jsonb
              )
              ELSE kv.value
            END
          )
          FROM pg_catalog.jsonb_each(${column}) AS kv(key, value)
        ),
        '{}'::jsonb
      ) AS next_val
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_val::text) <= 16384 THEN next_val
             ELSE '{}'::jsonb
           END
      FROM transformed
  )`;

const projectSavedViewFiltersRedact = (probe: Probe, column: RawBuilder<unknown>, mark: string): RawBuilder<unknown> => sql`
  (
    WITH transformed AS (
      SELECT COALESCE(
        (
          SELECT pg_catalog.jsonb_object_agg(
            kv.key,
            CASE
              WHEN kv.key = 'bar'
                AND pg_catalog.jsonb_typeof(kv.value) = 'object'
                AND pg_catalog.jsonb_typeof(kv.value -> 'all') = 'array'
              THEN pg_catalog.jsonb_set(
                kv.value,
                '{all}',
                COALESCE(
                  (
                    SELECT pg_catalog.jsonb_agg(
                      CASE
                        WHEN pg_catalog.jsonb_typeof(c.cond) = 'object'
                          AND pg_catalog.jsonb_typeof(c.cond -> 'value') = 'string'
                          AND ${freeTextMatch(probe, sql`c.cond ->> 'value'`)}
                        THEN pg_catalog.jsonb_set(c.cond, '{value}', pg_catalog.to_jsonb(${freeTextRedact(probe, sql`c.cond ->> 'value'`, mark)}))
                        WHEN pg_catalog.jsonb_typeof(c.cond) = 'object'
                          AND pg_catalog.jsonb_typeof(c.cond -> 'value') = 'array'
                        THEN pg_catalog.jsonb_set(
                          c.cond,
                          '{value}',
                          COALESCE(
                            (
                              SELECT pg_catalog.jsonb_agg(
                                CASE
                                  WHEN pg_catalog.jsonb_typeof(el.val) = 'string'
                                    AND ${freeTextMatch(probe, sql`(el.val #>> '{}')`)}
                                  THEN pg_catalog.to_jsonb(${freeTextRedact(probe, sql`(el.val #>> '{}')`, mark)})
                                  ELSE el.val
                                END
                                ORDER BY el.ord
                              )
                              FROM pg_catalog.jsonb_array_elements(c.cond -> 'value') WITH ORDINALITY AS el(val, ord)
                            ),
                            '[]'::jsonb
                          )
                        )
                        ELSE c.cond
                      END
                      ORDER BY c.ord
                    )
                    FROM pg_catalog.jsonb_array_elements(kv.value -> 'all') WITH ORDINALITY AS c(cond, ord)
                  ),
                  '[]'::jsonb
                )
              )
              WHEN kv.key = 'customFields'
                AND pg_catalog.jsonb_typeof(kv.value) = 'array'
              THEN COALESCE(
                (
                  SELECT pg_catalog.jsonb_agg(
                    CASE
                      WHEN pg_catalog.jsonb_typeof(c.cond) = 'object'
                        AND pg_catalog.jsonb_typeof(c.cond -> 'value') = 'string'
                        AND ${freeTextMatch(probe, sql`c.cond ->> 'value'`)}
                      THEN pg_catalog.jsonb_set(c.cond, '{value}', pg_catalog.to_jsonb(${freeTextRedact(probe, sql`c.cond ->> 'value'`, mark)}))
                      WHEN pg_catalog.jsonb_typeof(c.cond) = 'object'
                        AND pg_catalog.jsonb_typeof(c.cond -> 'value') = 'array'
                      THEN pg_catalog.jsonb_set(
                        c.cond,
                        '{value}',
                        COALESCE(
                          (
                            SELECT pg_catalog.jsonb_agg(
                              CASE
                                WHEN pg_catalog.jsonb_typeof(el.val) = 'string'
                                  AND ${freeTextMatch(probe, sql`(el.val #>> '{}')`)}
                                THEN pg_catalog.to_jsonb(${freeTextRedact(probe, sql`(el.val #>> '{}')`, mark)})
                                ELSE el.val
                              END
                              ORDER BY el.ord
                            )
                            FROM pg_catalog.jsonb_array_elements(c.cond -> 'value') WITH ORDINALITY AS el(val, ord)
                          ),
                          '[]'::jsonb
                        )
                      )
                      ELSE c.cond
                    END
                    ORDER BY c.ord
                  )
                  FROM pg_catalog.jsonb_array_elements(kv.value) WITH ORDINALITY AS c(cond, ord)
                ),
                '[]'::jsonb
              )
              WHEN pg_catalog.jsonb_typeof(kv.value) = 'string'
                AND ${freeTextMatch(probe, sql`(kv.value #>> '{}')`)}
              THEN pg_catalog.to_jsonb(${freeTextRedact(probe, sql`(kv.value #>> '{}')`, mark)})
              ELSE kv.value
            END
          )
          FROM pg_catalog.jsonb_each(${column}) AS kv(key, value)
        ),
        '{}'::jsonb
      ) AS next_val
    )
    SELECT CASE
             WHEN pg_catalog.octet_length(next_val::text) <= ${PROJECT_SAVED_VIEW_FILTERS_MAX_BYTES}::int THEN next_val
             ELSE '{}'::jsonb
           END
      FROM transformed
  )`;

const probeValue = (probe: Probe): string => (probe.kind === 'email' ? probe.email : probe.digits);

// The columns a probe is compared with, and how. Phone numbers match with or without Vietnam's +84. Free text is
// searched for the value anywhere inside it (#1678, #1948): freeTextMatch.
function columnMatch(kind: PersonalDataKind, probe: Probe, column: RawBuilder<unknown>): RawBuilder<boolean> | null {
  if (kind === 'free_text') return freeTextMatch(probe, column);
  if (probe.kind === 'email') {
    if (kind === 'email') return sql<boolean>`pg_catalog.lower(${column}) = ${probe.email}`;
    if (kind === 'email_list') return sql<boolean>`EXISTS (SELECT 1 FROM pg_catalog.unnest(${column}) AS r(v) WHERE pg_catalog.lower(r.v) = ${probe.email})`;
    return null;
  }
  const digits = sql`pg_catalog.regexp_replace(${column}, '[^0-9]', '', 'g')`;
  if (kind === 'tax_code' || kind === 'account_number') return sql<boolean>`${digits} = ${probe.digits}`;
  if (kind === 'national_id') return sql<boolean>`pg_catalog.regexp_replace(${column}, '[^0-9A-Za-z]', '', 'g') = ${probe.digits}`;
  if (kind === 'phone') {
    const local = /^84[0-9]{9,10}$/.test(probe.digits) ? `0${probe.digits.slice(2)}` : probe.digits;
    const international = /^0[0-9]{9,10}$/.test(local) ? `84${local.slice(1)}` : local;
    return sql<boolean>`${digits} IN (${local}, ${international})`;
  }
  return null;
}

// What an erasure does to one matched row: the column's handling, or its override when the row says so.
export function rowHandling(entry: PersonalDataColumn, row: Record<string, unknown>): { handling: PersonalDataHandling; reason: string } {
  const override = entry.override;
  if (override && row[override.when] === true) return { handling: override.handling, reason: override.reason };
  return { handling: entry.handling, reason: entry.reason };
}

function requireProbe(value: string): Probe {
  const probe = personalDataProbe(value);
  if (!probe) throw new DomainError('PERSONAL_DATA_QUERY', 422, 'Hãy nhập một địa chỉ email, một số điện thoại, hoặc một mã số thuế hay số căn cước');
  return probe;
}

// A scan of meeting text under a statement timeout of its own (the connection's, or 10 s if that is longer: SQLSTATE 57014), in a savepoint: when the org holds more meeting text than one
// search reads in time, the search goes on without it and says so (meetingTextSkipped), so the other rows are still found and an erasure of everything else is never blocked by meeting
// volume. Any other error (a refusal by the database included) fails the search. The scan changes nothing; an erasure's redaction is in a savepoint too and is rolled back whole.
const MEETING_SCAN_TIMEOUT_MS = 10_000;
async function meetingScan<T>(trx: QueryContext['trx'], run: () => Promise<T>): Promise<T | null> {
  await sql`SAVEPOINT meeting_text_scan`.execute(trx);
  try {
    // Never raised above the connection's own timeout, and put back after the scan.
    const { rows } = await sql<{ was: string; ms: string }>`SELECT pg_catalog.current_setting('statement_timeout') AS was, setting AS ms FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'`.execute(trx);
    const pool = Number(rows[0]?.ms ?? 0);
    const ms = pool > 0 ? Math.min(pool, MEETING_SCAN_TIMEOUT_MS) : MEETING_SCAN_TIMEOUT_MS;
    await sql`SELECT pg_catalog.set_config('statement_timeout', ${`${ms}ms`}, true)`.execute(trx);
    const out = await run();
    await sql`SELECT pg_catalog.set_config('statement_timeout', ${rows[0]?.was ?? '0'}, true)`.execute(trx);
    await sql`RELEASE SAVEPOINT meeting_text_scan`.execute(trx);
    return out;
  } catch (error: unknown) {
    const code = (error as { code?: string }).code;
    if (code !== '57014' && code !== '40P01') throw error;
    // The rollback also puts the timeout back (a local setting made inside the savepoint goes with it).
    await sql`ROLLBACK TO SAVEPOINT meeting_text_scan`.execute(trx);
    await sql`RELEASE SAVEPOINT meeting_text_scan`.execute(trx);
    // A deadlock with a recorder's edit of the same meeting (the database chose this transaction to end): nothing was changed, and the owner can simply ask again.
    if (code === '40P01') throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một cuộc họp đang được sửa hoặc đang gửi thư cùng lúc; hãy thử lại sau ít phút');
    return null;
  }
}

// The tables of ludy_meetings.personal_row_ids's kind codes.
const MEETING_ROW_TABLES: Record<number, string> = {
  1: 'transcript_segment',
  2: 'meeting_result',
  3: 'action_item',
  4: 'meeting',
  5: 'meeting_note',
  6: 'meeting_chapter',
  7: 'meeting_label',
  8: 'live_line',
};

// Caller-RLS meeting visibility and active text retention check for meetings.meeting roadmap signals (#4600, ADR-0047).
function meetingSignalReadable(alias: 't' | 's'): RawBuilder<boolean> {
  const orgRef = sql.ref(`${alias}.org_id`);
  const sourceIdRef = sql.ref(`${alias}.source_id`);
  return sql<boolean>`EXISTS (
    SELECT 1
      FROM ludy_meetings.meeting m
     WHERE m.org_id = ${orgRef}
       AND m.id = ${sourceIdRef}
       AND (m.text_retention_date IS NULL OR m.text_retention_date > (pg_catalog.timezone('Asia/Ho_Chi_Minh', pg_catalog.now()))::date)
  )`;
}

// Scrubs roadmap_signal.quote_excerpt to NULL whenever a meetings.meeting row is unreadable, past text retention, or deleted.
function roadmapSignalRowExpr(alias: 't' | 's'): RawBuilder<Record<string, unknown>> {
  const rowRef = sql.ref(alias);
  const sourceTypeRef = sql.ref(`${alias}.source_type`);
  return sql<Record<string, unknown>>`CASE
    WHEN ${sourceTypeRef} = 'meetings.meeting' AND NOT ${meetingSignalReadable(alias)}
      THEN (pg_catalog.to_jsonb(${rowRef}) - 'search') || pg_catalog.jsonb_build_object('quote_excerpt', NULL)
    ELSE pg_catalog.to_jsonb(${rowRef}) - 'search'
  END`;
}

// Maps roadmap_signal.source_type to its human-readable customer label prefix for party-matched personal-data findings.
const PARTY_SIGNAL_SOURCE_LABEL: Readonly<Record<string, string>> = {
  'crm.deal': 'CRM deal roadmap signal customer label',
  'kernel.conversation': 'Conversation roadmap signal customer label',
  'meetings.meeting': 'Meeting roadmap signal customer label',
};

function partySignalReason(sourceType: string, documented: boolean): string {
  const prefix = PARTY_SIGNAL_SOURCE_LABEL[sourceType] ?? 'Roadmap signal customer label';
  return documented
    ? `${prefix} for a party named on accounting records`
    : `${prefix} copied from a matched party`;
}

// Invoice reads, proposals and file names that hold the value (#6389). The read of an uploaded invoice (ludy_kernel.extraction.result, the parse of an e-invoice XML, a PDF or an image), the proposal raised from
// it (ludy_kernel.proposal.payload) and the name of its file copy the seller's and the buyer's name, tax code, address, email, phone and bank account. They are found by the probe alone (a tax code, an email, a
// phone number or an account number, the same rule as every other column: a name is never a probe) and are only COUNTED, per column and handling, never listed and never changed: a row is kept by law when
// its invoice is posted or its original file is under an evidence hold (the held original holds the same data, Accounting Law 88/2015, Art. 41), and kept as a record otherwise. Read only, in the caller's own
// context, as a bound probe through the same column matches as the rest of the finder, under the meeting scan's statement timeout and savepoint: a scan the timeout stopped says so (null).
const INVOICE_READ_COLUMNS = ['ludy_kernel.extraction.result', 'ludy_kernel.proposal.payload', 'ludy_kernel.file.filename'] as const;
const INVOICE_READ_PARTY_SIDES = ['seller', 'buyer'] as const;
const INVOICE_READ_PARTY_FIELDS: ReadonlyArray<readonly [PersonalDataKind, string]> = [
  ['email', 'email'],
  ['tax_code', 'taxCode'],
  ['phone', 'phone'],
  ['account_number', 'bankAccount'],
];
const INVOICE_READ_LEGAL_REASON =
  'The invoice behind this row is posted to the books, or its original file is under an evidence hold: it copies the names, tax codes, addresses and bank accounts the held original holds, so it is kept with it by law (Accounting Law 88/2015, Art. 41) and the erasure does not change it';
const INVOICE_READ_RECORD_REASON =
  'This row copies an invoice that is not posted to the books (waiting, rejected, failed or never decided): nothing deletes it before the organization leaves and the erasure does not remove it, and no retention for such rows exists yet (asked of the accountant, #61)';
const INVOICE_READ_SKIPPED_REASON =
  'The invoice reads of this organization were too large to search in time, so they were not searched: search again, or ask support, before relying on this erasure for invoice reads';

// Whether the seller's or the buyer's email, tax code, phone or bank account in an invoice copy (a jsonb document) is the probe: the paths are constants, the probe is bound by the column match.
function invoicePartyMatch(probe: Probe, doc: RawBuilder<unknown>): RawBuilder<boolean> {
  const ors: RawBuilder<boolean>[] = [];
  for (const side of INVOICE_READ_PARTY_SIDES) {
    for (const [kind, field] of INVOICE_READ_PARTY_FIELDS) {
      const m = columnMatch(kind, probe, sql`(${doc} -> ${sql.lit(side)} ->> ${sql.lit(field)})`);
      if (m) ors.push(m);
    }
  }
  return ors.length > 0 ? sql<boolean>`(${sql.join(ors, sql` OR `)})` : sql<boolean>`false`;
}

// A purchase document with a journal entry: the invoice is posted to the books.
const POSTED_DOCUMENT = sql`ludy_finance.purchase_document d JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.source_type = 'finance.purchase_document' AND e.source_id = d.id`;

async function invoiceReadCounts(trx: QueryContext['trx'], orgId: string, probe: Probe): Promise<PersonalDataReadCount[] | null> {
  const counted = await meetingScan(trx, async () => {
    const run = async (q: RawBuilder<{ legal: string; record: string }>) => (await q.execute(trx)).rows[0] ?? { legal: '0', record: '0' };
    const extraction = await run(sql<{ legal: string; record: string }>`
      SELECT pg_catalog.count(*) FILTER (WHERE q.posted)::text AS legal, pg_catalog.count(*) FILTER (WHERE NOT q.posted)::text AS record
        FROM (
          SELECT (EXISTS (SELECT 1 FROM ${POSTED_DOCUMENT} WHERE d.org_id = x.org_id AND (d.source_file_id = x.file_id OR (x.original_of_proposal_id IS NOT NULL AND d.proposal_id = x.original_of_proposal_id)))
                  OR EXISTS (SELECT 1 FROM ludy_kernel.file f WHERE f.org_id = x.org_id AND f.id = x.file_id AND f.held_until IS NOT NULL)) AS posted
            FROM ludy_kernel.extraction x
           WHERE x.org_id = ${orgId}::uuid AND x.method IN ('einvoice_xml', 'pdf_text_ai', 'image_ai') AND x.result IS NOT NULL
             AND ${invoicePartyMatch(probe, sql.ref('x.result'))}
        ) q`);
    const proposal = await run(sql<{ legal: string; record: string }>`
      SELECT pg_catalog.count(*) FILTER (WHERE q.posted)::text AS legal, pg_catalog.count(*) FILTER (WHERE NOT q.posted)::text AS record
        FROM (
          SELECT EXISTS (SELECT 1 FROM ${POSTED_DOCUMENT} WHERE d.org_id = p.org_id AND d.proposal_id = p.id) AS posted
            FROM ludy_kernel.proposal p
           WHERE p.org_id = ${orgId}::uuid AND (p.payload -> 'invoice') IS NOT NULL AND ${invoicePartyMatch(probe, sql.ref('p.payload'))}
        ) q`);
    // A file name is found by the probe as free text (an email or the digits among other words) and counted like the rest.
    const filename = await run(sql<{ legal: string; record: string }>`
      SELECT pg_catalog.count(*) FILTER (WHERE q.posted)::text AS legal, pg_catalog.count(*) FILTER (WHERE NOT q.posted)::text AS record
        FROM (
          SELECT (f.held_until IS NOT NULL
                  OR EXISTS (SELECT 1 FROM ${POSTED_DOCUMENT} WHERE d.org_id = f.org_id AND d.source_file_id = f.id)
                  OR EXISTS (SELECT 1 FROM ludy_kernel.extraction x WHERE x.org_id = f.org_id AND x.file_id = f.id AND x.method IN ('einvoice_xml', 'pdf_text_ai', 'image_ai')
                               AND EXISTS (SELECT 1 FROM ${POSTED_DOCUMENT} WHERE d.org_id = x.org_id AND d.proposal_id = x.original_of_proposal_id))) AS posted
            FROM ludy_kernel.file f
           WHERE f.org_id = ${orgId}::uuid AND ${freeTextMatch(probe, sql.ref('f.filename'))}
             -- Only the files of invoices: one an invoice read was made from, or one a purchase document names. Any other file (a bank statement, a recording) is not an invoice copy.
             AND (EXISTS (SELECT 1 FROM ludy_kernel.extraction x WHERE x.org_id = f.org_id AND x.file_id = f.id AND x.method IN ('einvoice_xml', 'pdf_text_ai', 'image_ai'))
                  OR EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = f.org_id AND d.source_file_id = f.id))
        ) q`);
    return { 'ludy_kernel.extraction.result': extraction, 'ludy_kernel.proposal.payload': proposal, 'ludy_kernel.file.filename': filename };
  });
  if (counted === null) return null;
  const out: PersonalDataReadCount[] = [];
  for (const column of INVOICE_READ_COLUMNS) {
    const c = counted[column];
    if (Number(c.legal) > 0) out.push({ column, handling: 'keep_legal', rows: Number(c.legal), reason: INVOICE_READ_LEGAL_REASON });
    if (Number(c.record) > 0) out.push({ column, handling: 'keep_record', rows: Number(c.record), reason: INVOICE_READ_RECORD_REASON });
  }
  return out;
}

// Every row of the org that holds the value, column by column (the finder's answer), and, when privateCounts, per author
// how many of their private notes and to-dos mention it (ADR-0037: counted, never shown, whoever runs the finder).
async function findPersonalData(
  trx: QueryContext['trx'],
  orgId: string,
  probe: Probe,
  privateCounts: boolean,
  documentedPartyIds: readonly string[] = [],
  options: { includePendingNoteAttachments?: boolean; includeLegacyConsentEvents?: boolean } = {},
): Promise<PersonalDataResult> {
  const includePendingNoteAttachments = options.includePendingNoteAttachments ?? true;
  const includeLegacyConsentEvents = options.includeLegacyConsentEvents ?? true;
  const matches: PersonalDataResult['matches'] = [];
  let truncated = false;
  let pendingSharedAttachments = 0;
  let privateItems: PersonalDataResult['privateItems'] = null;
  let pendingPrivateAttachments: number | null = null;
  type AttachmentColSpec = {
    key: string;
    entry: PersonalDataColumn;
    schema: string;
    table: string;
    match: RawBuilder<unknown>;
    shared: RawBuilder<unknown>;
    rowExpr: RawBuilder<unknown>;
  };
  const attachmentSpecs: AttachmentColSpec[] = [];
  let attachmentExecuted = false;
  const runAttachmentSnapshot = async () => {
    if (!includePendingNoteAttachments || attachmentExecuted) return;
    attachmentExecuted = true;
    // Read shared attachment matches (each capped at 201 rows before JSONB projection, streamed without AS MATERIALIZED),
    // shared/private pending counts, and (for owners) private_matches() in one MVCC snapshot so concurrent worker extraction
    // or note visibility flips cannot emit contradictory pending warnings and match counts (#5127).
    const ctes: RawBuilder<unknown>[] = attachmentSpecs.map((spec, i) => {
      const cteName = sql.raw(`c_${i}`);
      return sql`${cteName} AS (
        SELECT ${spec.rowExpr} AS row
          FROM ${sql.table(`${spec.schema}.${spec.table}`)} AS t
         WHERE t.org_id = ${orgId}::uuid AND ${spec.match} ${spec.shared}
         LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}
      )`;
    });
    ctes.push(sql`shared_pending AS (
      SELECT pg_catalog.count(*)::text AS n
        FROM ludy_notes.attachment a
        JOIN ludy_notes.note n ON n.org_id = a.org_id AND n.id = a.note_id
       WHERE a.org_id = ${orgId}::uuid
         AND n.visibility = 'org'
         AND a.extract_status = 'pending'
    )`);
    if (privateCounts) {
      ctes.push(sql`private_pending AS (
        SELECT ludy_notes.private_pending_attachment_count()::text AS n
      )`);
      ctes.push(sql`private_matched AS (
        SELECT m.author_user_id, m.notes::text AS notes, m.todos::text AS todos
          FROM ludy_notes.private_matches(${probe.kind}, ${probeValue(probe)}) m
      )`);
    }
    const branches: RawBuilder<unknown>[] = [
      privateCounts
        ? sql`SELECT 'counts'::text AS row_kind, NULL::text AS col_key, sp.n AS pending_shared, pp.n AS pending_private, NULL::jsonb AS row, NULL::uuid AS author_user_id, NULL::text AS notes, NULL::text AS todos FROM shared_pending sp, private_pending pp`
        : sql`SELECT 'counts'::text AS row_kind, NULL::text AS col_key, sp.n AS pending_shared, NULL::text AS pending_private, NULL::jsonb AS row, NULL::uuid AS author_user_id, NULL::text AS notes, NULL::text AS todos FROM shared_pending sp`,
      ...attachmentSpecs.map((spec, i) => {
        const cteName = sql.raw(`c_${i}`);
        return sql`SELECT 'match'::text AS row_kind, ${spec.key}::text AS col_key, NULL::text AS pending_shared, NULL::text AS pending_private, ${cteName}.row AS row, NULL::uuid AS author_user_id, NULL::text AS notes, NULL::text AS todos FROM ${cteName}`;
      }),
      ...(privateCounts
        ? [
            sql`SELECT 'private_match'::text AS row_kind, NULL::text AS col_key, NULL::text AS pending_shared, NULL::text AS pending_private, NULL::jsonb AS row, pm.author_user_id, pm.notes, pm.todos FROM private_matched pm`,
          ]
        : []),
    ];
    const { rows } = await sql<{
      row_kind: 'counts' | 'match' | 'private_match';
      col_key: string | null;
      pending_shared: string | null;
      pending_private: string | null;
      row: Record<string, unknown> | null;
      author_user_id: string | null;
      notes: string | null;
      todos: string | null;
    }>`WITH ${sql.join(ctes, sql`, `)} ${sql.join(branches, sql` UNION ALL `)}`.execute(trx);
    const countsRow = rows.find((r) => r.row_kind === 'counts');
    pendingSharedAttachments = Number(countsRow?.pending_shared ?? 0);
    if (privateCounts) pendingPrivateAttachments = Number(countsRow?.pending_private ?? 0);
    const byCol = new Map<string, Record<string, unknown>[]>();
    for (const r of rows) {
      if (r.row_kind !== 'match' || r.col_key === null || r.row === null) continue;
      const list = byCol.get(r.col_key);
      if (list) list.push(r.row);
      else byCol.set(r.col_key, [r.row]);
    }
    for (const spec of attachmentSpecs) {
      const matchedRows = byCol.get(spec.key) ?? [];
      if (matchedRows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
      for (const row of matchedRows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
        const { handling, reason } = rowHandling(spec.entry, row);
        if (!searchable(handling)) continue;
        matches.push({ column: spec.key, handling, reason, rowId: typeof row.id === 'string' ? row.id : null, row });
      }
    }
    if (privateCounts) {
      privateItems = rows.flatMap((r) =>
        r.row_kind === 'private_match' && r.author_user_id !== null
          ? [{ authorUserId: r.author_user_id, notes: Number(r.notes), todos: Number(r.todos) }]
          : [],
      );
    }
  };
  // Meeting text: the ids of the rows that hold the value and that the actor reads, found by the text first (row security would check every row's meeting before testing
  // the text, which costs seconds on a large transcript); the rows are then read by id, still under row security.
  const meetingRows = new Map<string, string[]>();
  let meetingTextSkipped = false;
  const rowIds = await meetingScan(trx, async () => (await sql<{ kind: number; id: string }>`SELECT kind, id FROM ludy_meetings.personal_row_ids(${probe.kind}, ${probeValue(probe)})`.execute(trx)).rows);
  if (rowIds === null) meetingTextSkipped = true;
  for (const { kind, id } of rowIds ?? []) {
    const table = MEETING_ROW_TABLES[kind];
    // A kind code this build does not know is a version mismatch between the database and the code: it fails loudly, never a silent gap in what an erasure covers.
    if (!table) throw new Error(`ludy_meetings.personal_row_ids answered an unknown kind ${kind}`);
    meetingRows.set(table, [...(meetingRows.get(table) ?? []), id]);
  }
  let hasProjectSavedViews: boolean | null = null;
  for (const [key, entry] of Object.entries(PERSONAL_DATA_COLUMNS) as Array<[string, PersonalDataColumn]>) {
    if (!searchable(entry.handling)) continue;
    if (entry.privateRows === 'always') continue;
    if (entry.machinery) continue;
    if (key.startsWith('ludy_projects.project_saved_view.')) {
      if (hasProjectSavedViews === null) {
        const { rows: probeRows } = await sql<{ exists: boolean }>`
          SELECT EXISTS (
            SELECT 1 FROM ludy_projects.project_saved_view WHERE org_id = ${orgId}::uuid
          ) AS exists`.execute(trx);
        hasProjectSavedViews = Boolean(probeRows[0]?.exists);
      }
      if (!hasProjectSavedViews) continue;
    }
    const [schema, table, column] = key.split('.') as [string, string, string];
    const ref = sql.ref(`t.${column}`);
    const expr = entry.list
      ? sql`pg_catalog.array_to_string(${ref}, ' ')`
      : entry.jsonbSteps
        ? sql`(SELECT coalesce(pg_catalog.string_agg(s.step ->> 'text', ' | '), '') FROM pg_catalog.jsonb_array_elements(${ref}) AS s(step))`
        : ref;
    const cpMatchExpr =
      key === 'ludy_kernel.contact_point.value_norm'
        ? probe.kind === 'email'
          ? (() => {
              const em = columnMatch('email', probe, expr);
              return em ? sql<boolean>`(t.kind = 'email' AND ${em})` : null;
            })()
          : probe.kind === 'digits'
            ? (() => {
                const pm = columnMatch('phone', probe, expr);
                return pm ? sql<boolean>`(t.kind = 'phone' AND ${pm})` : null;
              })()
            : null
        : null;
    const match =
      key === 'ludy_kernel.contact_point.value_norm'
        ? cpMatchExpr
        : key === 'ludy_projects.project.template_tasks'
          ? templateTasksMatch(probe, ref)
          : key === 'ludy_projects.sop_playbook.steps'
            ? sopPlaybookStepsMatch(probe, ref)
            : key === 'ludy_projects.sop_playbook.schedule_config'
              ? sopPlaybookScheduleConfigMatch(probe, ref)
              : key === 'ludy_crm.dy_action_bundle.items'
            ? dyBundleItemsMatch(probe, ref)
            : key === 'ludy_projects.project_saved_view.filters' || key === 'ludy_projects.project_automation_proposal.payload'
              ? projectSavedViewFiltersMatch(probe, ref)
              : key === 'ludy_projects.project_custom_field.options' ||
                  key === 'ludy_projects.project_meta_field.options_json' ||
                  key === 'ludy_crm.custom_field_definition.options'
              ? projectCustomFieldOptionsMatch(probe, ref)
              : key === 'ludy_projects.project_intake_form.custom_questions'
                ? projectIntakeCustomQuestionsMatch(probe, ref)
                : key === 'ludy_projects.project_triage_item.custom_answers'
                  ? projectTriageCustomAnswersMatch(probe, ref)
                  : key === 'ludy_projects.project_comms_message.poll'
                ? projectCommsMessagePollMatch(probe, ref)
                : key === 'ludy_projects.project_comms_message.checkin'
                  ? projectCommsMessageCheckinMatch(probe, ref)
                  : key === 'ludy_hr.record_minutes.decisions'
            ? recordMinutesDecisionsMatch(probe, ref)
            : key === 'ludy_hr.record_minutes.action_items'
              ? recordMinutesActionItemsMatch(probe, ref)
              : key === 'ludy_crm.activity_log.attendees'
                ? crmActivityAttendeesMatch(probe, ref)
                : key === 'ludy_crm.company_dossier.deck_claims' ||
                    key === 'ludy_crm.company_dossier.public_verified' ||
                    key === 'ludy_crm.company_dossier.unverified_and_questions' ||
                    key === 'ludy_crm.pre_meeting_brief.points' ||
                    key === 'ludy_crm.pre_meeting_brief.facts' ||
                    key === 'ludy_projects.project_handover_pack.snapshot_json' ||
                    key === 'ludy_projects.project_handover_pack.retro_action_items' ||
                    key === 'ludy_projects.project_work_order_submission.deliverable_links' ||
                    key === 'ludy_projects.project_work_order_submission.bank_info' ||
                    key === 'ludy_projects.portal_notification.zns_params_json'
                  ? projectSavedViewFiltersMatch(probe, ref)
                  : columnMatch(entry.kind, probe, expr);
    if (!match) continue;
    // Row security already hides other members' private notes; the finder's own private ones are counted below too,
    // not listed, so every author's are reported alike.
    const shared =
      entry.privateRows === 'unless_shared'
        ? schema === 'ludy_notes' && (table === 'attachment' || table === 'note_version')
          ? sql`AND EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = t.org_id AND n.id = t.note_id AND n.visibility = 'org')`
          : sql`AND t.visibility = 'org'`
        : sql``;
    let byId = sql``;
    if (schema === 'ludy_meetings') {
      const ids = meetingRows.get(table) ?? [];
      if (ids.length === 0) continue;
      byId = sql`AND t.id = ANY(${ids}::uuid[])`;
    }
    const signalVisibility =
      key === 'ludy_projects.roadmap_signal.quote_excerpt'
        ? sql`AND (t.source_type <> 'meetings.meeting' OR ${meetingSignalReadable('t')})`
        : schema === 'ludy_crm' && table === 'pre_meeting_brief'
          ? sql`AND (t.target_kind <> 'meeting' OR EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = t.org_id AND m.id = t.target_id))`
          : sql``;
    // A mail of a source in MAIL_SOURCES_LEFT_OUT (follow-up, weekly, summary-ready and morning meeting mails and the tracked-word alert, #4533, #4967, #5018, #4873) is found by its address but shown as its id, address, status and time only: its payload, subject and source id hold a meeting's text, link or per-member
    // counts, which an owner or admin who may not read an attendees-only meeting or private calendar count must not get through the finder. The row stays findable and erasable (the erasure works on the column, not on this view).
    const rowExpr =
      schema === 'ludy_projects' && table === 'roadmap_signal'
        ? roadmapSignalRowExpr('t')
        : schema === 'ludy_kernel' && table === 'mail_message'
          ? sql`CASE WHEN t.source IN (${sql.join(MAIL_SOURCES_LEFT_OUT)}) THEN pg_catalog.jsonb_build_object('id', t.id, 'to_address', t.to_address, 'status', t.status, 'created_at', t.created_at) ELSE pg_catalog.to_jsonb(t) - 'search' END`
          : schema === 'ludy_kernel' && table === 'calendar_connection'
            ? sql`pg_catalog.to_jsonb(t) - 'search' - 'url_hash'`
            : schema === 'ludy_email' && table === 'subscription'
              ? sql`pg_catalog.to_jsonb(t) - 'search' - 'operator_note'`
              : schema === 'ludy_kernel' && table === 'conversation_attachment'
                ? sql`pg_catalog.to_jsonb(t) - 'source_url' - 'source_ref' - 'storage_key'`
                : sql`pg_catalog.to_jsonb(t) - 'search'`;
    const isUnsealedExpr =
      schema === 'ludy_sign' && table === 'signer'
        ? sql<boolean>`EXISTS (
            SELECT 1 FROM ludy_sign.envelope e
             WHERE e.org_id = t.org_id
               AND e.id = t.envelope_id
               AND e.status IN ('draft', 'voided', 'expired', 'declined')
               AND e.sealed_file_id IS NULL
          )`
        : sql<boolean>`false`;
    if (includePendingNoteAttachments && schema === 'ludy_notes' && table === 'attachment') {
      attachmentSpecs.push({ key, entry, schema, table, match, shared, rowExpr });
      continue;
    }
    if (key === 'ludy_crm.dy_action_bundle.items') {
      interface DyBundleSearchRow {
        row: Record<string, unknown>;
        cursor_at: string;
        bundle_id: string;
        source_kind: string;
        source_id: string;
        source_version: string | null;
      }
      const pageSize = PERSONAL_DATA_ROW_LIMIT;
      const maxPages = 20;
      const accepted: Array<{ row: Record<string, unknown> }> = [];
      let cursor: { createdAt: string; id: string } | null = null;
      for (let page = 0; page < maxPages && accepted.length <= PERSONAL_DATA_ROW_LIMIT; page += 1) {
        const pageCursor: { createdAt: string; id: string } | null = cursor;
        const bundlePageRes = await sql<DyBundleSearchRow>`
          SELECT ${rowExpr} AS row,
                 pg_catalog.to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
                 t.id AS bundle_id,
                 t.source_kind,
                 t.source_id,
                 t.source_version
            FROM ludy_crm.dy_action_bundle AS t
           WHERE t.org_id = ${orgId}::uuid
             AND ${match}
             AND (
               t.source_kind <> 'meeting_published'
               OR t.items = ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb
               OR EXISTS (
                 SELECT 1
                   FROM ludy_meetings.meeting m
                   JOIN ludy_meetings.meeting_result r
                     ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
                  WHERE m.org_id = t.org_id
                    AND m.id = t.source_id
                    AND (m.text_retention_date IS NULL OR m.text_retention_date > (pg_catalog.timezone('Asia/Ho_Chi_Minh', pg_catalog.now()))::date)
               )
             )
             ${
               pageCursor
                 ? sql`AND (t.created_at, t.id) < (${pageCursor.createdAt}::timestamptz, ${pageCursor.id}::uuid)`
                 : sql``
             }
           ORDER BY t.created_at DESC, t.id DESC
           LIMIT ${pageSize}`.execute(trx);
        const bundlePage: DyBundleSearchRow[] = bundlePageRes.rows;
        if (bundlePage.length === 0) break;

        const meetingIds = [
          ...new Set(
            bundlePage
              .filter((r) => r.source_kind === 'meeting_published' && !isScrubbedDyBundleItems(r.row.items))
              .map((r) => r.source_id.toLowerCase()),
          ),
        ].sort();
        const liveVersions = new Map<string, string>();
        if (meetingIds.length > 0) {
          const mRows = await meetingScan(trx, async () =>
            (
              await sql<{
                meeting_id: string;
                meeting_title: string;
                meeting_updated_at: string;
                result_id: string;
                result_updated_at: string;
                action_items: unknown;
              }>`
                SELECT m.id AS meeting_id,
                       m.title AS meeting_title,
                       pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS meeting_updated_at,
                       r.id AS result_id,
                       pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS result_updated_at,
                       COALESCE((
                         SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(a.id, a.title) ORDER BY a.id::text COLLATE "C")
                           FROM ludy_meetings.action_item a
                          WHERE a.org_id = m.org_id
                            AND a.meeting_id = m.id
                            AND a.stage = 'published'
                            AND a.flags = '[]'::jsonb
                       ), '[]'::jsonb) AS action_items
                  FROM ludy_meetings.meeting m
                  JOIN ludy_meetings.meeting_result r
                    ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
                 WHERE m.org_id = ${orgId}::uuid
                   AND m.id = ANY(${meetingIds}::uuid[])
                   AND (m.text_retention_date IS NULL OR m.text_retention_date > (pg_catalog.timezone('Asia/Ho_Chi_Minh', pg_catalog.now()))::date)`.execute(trx)
            ).rows,
          );
          if (mRows === null) {
            meetingTextSkipped = true;
          } else {
            for (const mr of mRows) {
              liveVersions.set(
                mr.meeting_id.toLowerCase(),
                computeMeetingMinutesVersion({
                  meetingId: mr.meeting_id,
                  meetingTitle: mr.meeting_title,
                  meetingUpdatedAt: mr.meeting_updated_at,
                  resultId: mr.result_id,
                  resultUpdatedAt: mr.result_updated_at,
                  publishedActionItems: parseMeetingActionPairs(mr.action_items),
                }),
              );
            }
          }
        }

        for (const r of bundlePage) {
          if (r.source_kind === 'meeting_published' && !isScrubbedDyBundleItems(r.row.items)) {
            const liveVersion = liveVersions.get(r.source_id.toLowerCase());
            if (!liveVersion || (r.source_version !== null && liveVersion !== r.source_version)) {
              continue;
            }
          }
          accepted.push({ row: r.row });
          if (accepted.length > PERSONAL_DATA_ROW_LIMIT) break;
        }
        if (bundlePage.length < pageSize) break;
        const last = bundlePage[bundlePage.length - 1]!;
        cursor = { createdAt: last.cursor_at, id: last.bundle_id };
      }
      if (accepted.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
      for (const { row } of accepted.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
        matches.push({
          column: key,
          handling: entry.handling,
          reason: entry.reason,
          rowId: typeof row.id === 'string' ? row.id : null,
          row,
        });
      }
      continue;
    }
    const { rows } = await sql<{ row: Record<string, unknown>; is_unsealed: boolean }>`
      SELECT ${rowExpr} AS row, ${isUnsealedExpr} AS is_unsealed
        FROM ${sql.table(`${schema}.${table}`)} AS t
       WHERE t.org_id = ${orgId}::uuid AND ${match} ${shared} ${byId} ${signalVisibility}
       LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
    if (rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
    for (const { row, is_unsealed } of rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
      const base = rowHandling(entry, row);
      const { handling, reason } =
        schema === 'ludy_sign' && table === 'signer' && is_unsealed
          ? {
              handling: 'erase' as const,
              reason: 'Signer on an unsealed e-signature envelope (draft, voided, expired, or declined) is erased on request',
            }
          : base;
      if (!searchable(handling)) continue;
      matches.push({ column: key, handling, reason, rowId: typeof row.id === 'string' ? row.id : null, row });
    }
  }
  await runAttachmentSnapshot();
  // The 04/SS notices of a matched e-invoice draft (#6648): a notice holds only the field and the corrected buyer text, never a tax code, email or phone, so a buyer found on a draft (by tax code, email, phone, CCCD or a mention in
  // the late reason) is also the person of its notices. They are returned as the notice column's own rows (keep_legal, immutable), once each, on top of any a free-text mention already matched.
  const noticeColumn = 'ludy_finance.einvoice_notice.correct_text';
  const matchedDraftIds = [...new Set(matches.filter((m) => m.column.startsWith('ludy_finance.einvoice_draft.') && m.rowId !== null).map((m) => m.rowId!))];
  if (matchedDraftIds.length > 0) {
    const seenNotices = new Set(matches.filter((m) => m.column === noticeColumn && m.rowId !== null).map((m) => m.rowId!));
    const draftNotices = await sql<{ id: string; row: Record<string, unknown> }>`
      SELECT n.id, pg_catalog.to_jsonb(n) AS row
        FROM ludy_finance.einvoice_notice n
       WHERE n.org_id = ${orgId}::uuid AND n.draft_id = ANY(${matchedDraftIds}::uuid[])
       ORDER BY n.created_at, n.id
       LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
    if (draftNotices.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
    const noticeEntry = PERSONAL_DATA_COLUMNS[noticeColumn];
    for (const r of draftNotices.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
      if (seenNotices.has(r.id)) continue;
      if (seenNotices.size >= PERSONAL_DATA_ROW_LIMIT) {
        truncated = true;
        break;
      }
      seenNotices.add(r.id);
      matches.push({ column: noticeColumn, handling: noticeEntry.handling, reason: noticeEntry.reason, rowId: r.id, row: r.row });
    }
  }
  // Project weekly status mails (#2609): summary and subject are free text typed by a manager or seeded by AI; search both for personal data.
  const weeklyMails = await sql<{ id: string; org_id: string; source: string; source_id: string | null; status: string; subject: string | null; created_at: Date }>`
    SELECT m.id, m.org_id, m.source, m.source_id, m.status, m.subject, m.created_at
      FROM ludy_kernel.mail_message m
     WHERE m.org_id = ${orgId}::uuid
       AND m.source IN (${PROJECT_WEEKLY_STATUS_MAIL_SOURCE}, ${ROADMAP_SHIPPED_MAIL_SOURCE}, ${PORTAL_OTP_MAIL_SOURCE}, ${PORTAL_NOTIFICATION_MAIL_SOURCE})
       AND (m.payload IS NOT NULL OR m.subject IS NOT NULL)
       AND (${freeTextMatch(probe, sql.ref('m.subject'))} OR ${freeTextMatch(probe, sql.ref('m.payload'))})
     ORDER BY m.created_at DESC, m.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (weeklyMails.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const row of weeklyMails.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    matches.push({
      column: 'ludy_kernel.mail_message.payload',
      handling: 'erase',
      reason: PROJECT_WEEKLY_MAIL_REASON,
      rowId: row.id,
      row,
    });
  }
  // Email subscription operator notes belonging to the searched person's contact_point (deduplicated against
  // freeTextMatch matches from PERSONAL_DATA_COLUMNS above, and stripped of operator_note in the returned row).
  const seenSubNoteIds = new Set(
    matches.filter((m) => m.column === 'ludy_email.subscription.operator_note' && m.rowId !== null).map((m) => m.rowId!),
  );
  let subNoteMatchCount = matches.filter((m) => m.column === 'ludy_email.subscription.operator_note').length;
  const ownedSubNoteRows = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT s.id, (pg_catalog.to_jsonb(s) - 'operator_note') AS row
      FROM ludy_email.subscription s
     WHERE s.org_id = ${orgId}::uuid
       AND s.operator_note IS NOT NULL
       AND ${liveContactPointExistsSql(probe, sql.ref('s.org_id'), sql.ref('s.contact_point_id'))}
     ORDER BY s.updated_at DESC, s.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  const subNoteEntry = PERSONAL_DATA_COLUMNS['ludy_email.subscription.operator_note'];
  for (const r of ownedSubNoteRows.rows) {
    if (seenSubNoteIds.has(r.id)) continue;
    if (subNoteMatchCount >= PERSONAL_DATA_ROW_LIMIT) {
      truncated = true;
      break;
    }
    seenSubNoteIds.add(r.id);
    subNoteMatchCount += 1;
    matches.push({
      column: 'ludy_email.subscription.operator_note',
      handling: subNoteEntry.handling,
      reason: subNoteEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // Pre-#6306 append-only consent_event rows could hold free-text PII in source or legacy evidence fields.
  // Surface matching legacy rows (by SQL EXISTS on contact_point/party or free-text mention) as keep_record
  // without copying free-text fields into find results or idempotency_key.response.
  if (includeLegacyConsentEvents && (await hasUnvalidatedLegacyConsentEvents(trx))) {
    const legacyConsentEvents = await sql<{ id: string; contact_point_id: string; topic_id: string; occurred_at: Date }>`
      SELECT ce.id, ce.contact_point_id, ce.topic_id, ce.occurred_at
        FROM ludy_email.consent_event ce
       WHERE ce.org_id = ${orgId}::uuid
         AND ${legacyConsentEventMatch(probe, null)}
       ORDER BY ce.occurred_at DESC, ce.id
       LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
    if (legacyConsentEvents.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
    for (const row of legacyConsentEvents.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
      matches.push({
        column: 'ludy_email.consent_event',
        handling: 'keep_record',
        reason: LEGACY_CONSENT_EVENT_REASON,
        rowId: row.id,
        row,
      });
    }
  }
  const seenDealSignalIds = new Set(
    matches.filter((m) => m.column === 'ludy_projects.roadmap_signal.account_label' && m.rowId !== null).map((m) => m.rowId!),
  );
  const partySignalNever = sql<boolean>`false`;
  const partySignalMatch = sql<boolean>`(${columnMatch('email', probe, sql.ref('p.email')) ?? partySignalNever} OR ${columnMatch('phone', probe, sql.ref('p.phone')) ?? partySignalNever} OR ${columnMatch('tax_code', probe, sql.ref('p.tax_code')) ?? partySignalNever})`;
  const partySignalFilter =
    documentedPartyIds.length > 0
      ? sql<boolean>`(${partySignalMatch} OR p.id = ANY(${documentedPartyIds}::uuid[]))`
      : partySignalMatch;
  const partyDealSignals = await sql<{ id: string; source_type: string; documented: boolean; row: Record<string, unknown> }>`
    SELECT s.id,
           s.source_type,
           pg_catalog.bool_or(
             EXISTS (SELECT 1 FROM ludy_finance.purchase_document pd WHERE pd.org_id = p.org_id AND pd.party_id = p.id)
             OR EXISTS (SELECT 1 FROM ludy_finance.cash_voucher v WHERE v.org_id = p.org_id AND v.party_id = p.id)
             OR EXISTS (SELECT 1 FROM ludy_finance.journal_line l WHERE l.org_id = p.org_id AND l.party_id = p.id)
           ) AS documented,
           ${roadmapSignalRowExpr('s')} AS row
      FROM ludy_projects.roadmap_signal s
      LEFT JOIN ludy_crm.deal d ON s.source_type = 'crm.deal' AND d.org_id = s.org_id AND d.id = s.source_id
      JOIN ludy_kernel.party p
        ON p.org_id = s.org_id
       AND (p.id = s.source_party_id OR (s.source_type = 'crm.deal' AND p.id = d.party_id))
     WHERE s.org_id = ${orgId}::uuid
       AND s.account_label IS NOT NULL
       AND ${partySignalFilter}
     GROUP BY s.org_id, s.id, s.source_type, s.source_id
     ORDER BY s.created_at DESC, s.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (partyDealSignals.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of partyDealSignals.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenDealSignalIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_projects.roadmap_signal.account_label',
      handling: r.documented ? 'keep_org' : 'erase',
      reason: partySignalReason(r.source_type, r.documented),
      rowId: r.id,
      row: r.row,
    });
  }
  // Bookings linked to a person the value matches (#6556; a company's are not cleared by the link, so not listed): the erasure clears their guest fields and Dy's words by the link (the booking's own email and phone need not match), so the finder shows them too,
  // like the deal signals above. Only the parties the value matches directly are known here; one found only through a contact point is decided by the erasure itself (a person is forgotten, a company is kept).
  // A booking already listed by its own email or phone is not listed twice, and one with nothing left to clear is not listed (the finder after an erasure must not show a cleared booking).
  const seenBookingIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.booking.') && m.rowId !== null).map((m) => m.rowId!));
  const bookingEntry = PERSONAL_DATA_COLUMNS['ludy_crm.booking.visitor_name'];
  const linkedBookings = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT b.id,
           pg_catalog.jsonb_build_object('id', b.id, 'party_id', b.party_id, 'event_type_id', b.event_type_id, 'starts_at', b.starts_at, 'status', b.status,
             'visitor_name', b.visitor_name, 'email', b.email, 'phone', b.phone, 'note', b.note, 'prep_summary', b.prep_summary, 'prep_points', b.prep_points) AS row
      FROM ludy_crm.booking b
      JOIN ludy_kernel.party p ON p.org_id = b.org_id AND p.id = b.party_id
     WHERE b.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (b.visitor_name IS NOT NULL OR b.email IS NOT NULL OR b.phone IS NOT NULL OR b.note IS NOT NULL OR b.prep_summary IS NOT NULL OR b.prep_points IS NOT NULL)
     ORDER BY b.created_at DESC, b.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedBookings.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedBookings.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenBookingIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.booking.visitor_name',
      handling: bookingEntry.handling,
      reason: "A booking linked to a contact the value matches: its guest's name, email, phone and note and Dy's words are cleared with the contact, by the link",
      rowId: r.id,
      row: r.row,
    });
  }
  // Group session registrations linked to a person the value matches (#12628, Wave H2): mirror bookings above.
  const seenGroupRegIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.group_session_registration.') && m.rowId !== null).map((m) => m.rowId!));
  const groupRegEntry = PERSONAL_DATA_COLUMNS['ludy_crm.group_session_registration.visitor_name'];
  const linkedGroupRegs = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT r.id,
           pg_catalog.jsonb_build_object('id', r.id, 'session_id', r.session_id, 'party_id', r.party_id, 'status', r.status,
             'visitor_name', r.visitor_name, 'email', r.email, 'phone', r.phone, 'note', r.note) AS row
      FROM ludy_crm.group_session_registration r
      JOIN ludy_kernel.party p ON p.org_id = r.org_id AND p.id = r.party_id
     WHERE r.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (r.visitor_name IS NOT NULL OR r.email IS NOT NULL OR r.phone IS NOT NULL OR r.note IS NOT NULL)
     ORDER BY r.created_at DESC, r.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedGroupRegs.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedGroupRegs.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenGroupRegIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.group_session_registration.visitor_name',
      handling: groupRegEntry.handling,
      reason: 'A group session registration linked to a contact the value matches: its attendee name, email, phone and note are cleared with the contact, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  // External enrichment proposals linked to a person the value matches (#9548; exclude rows already redacted to '[đã xóa]').
  const seenExternalProposalIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.enrichment_external_proposal.proposed_value' && m.rowId !== null).map((m) => m.rowId!),
  );
  const externalProposalEntry = PERSONAL_DATA_COLUMNS['ludy_crm.enrichment_external_proposal.proposed_value'];
  const linkedExternalProposals = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT ep.id, pg_catalog.to_jsonb(ep) AS row
      FROM ludy_crm.enrichment_external_proposal ep
      JOIN ludy_kernel.party p ON p.org_id = ep.org_id AND p.id = ep.party_id
     WHERE ep.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND ep.proposed_value <> ${ERASED_TEXT_MARK}
     ORDER BY ep.created_at DESC, ep.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedExternalProposals.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedExternalProposals.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenExternalProposalIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.enrichment_external_proposal.proposed_value',
      handling: externalProposalEntry.handling,
      reason: externalProposalEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // Social listening mentions and reviews linked to a person the value matches (#9894; exclude rows already redacted).
  const seenListeningItemIds = new Set(
    matches.filter((m) => m.column.startsWith('ludy_social.listening_item.') && m.rowId !== null).map((m) => m.rowId!),
  );
  const listeningBodyEntry = PERSONAL_DATA_COLUMNS['ludy_social.listening_item.body'];
  const linkedListeningItems = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT li.id, pg_catalog.to_jsonb(li) AS row
      FROM ludy_social.listening_item li
      JOIN ludy_kernel.party p ON p.org_id = li.org_id AND p.id = li.party_id
     WHERE li.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (
         li.body <> ${ERASED_TEXT_MARK}
         OR li.author_name IS NOT NULL
         OR li.author_handle IS NOT NULL
         OR li.title IS NOT NULL
         OR li.external_url IS NOT NULL
         OR li.triage_note IS NOT NULL
         OR li.ai_reason IS NOT NULL
         OR li.ai_reply_draft IS NOT NULL
       )
     ORDER BY li.published_at DESC, li.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedListeningItems.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedListeningItems.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenListeningItemIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_social.listening_item.body',
      handling: listeningBodyEntry.handling,
      reason: listeningBodyEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  const seenActivityIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.activity_log.') && m.rowId !== null).map((m) => m.rowId!));
  const activityEntry = PERSONAL_DATA_COLUMNS['ludy_crm.activity_log.title'];
  const linkedActivities = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT a.id,
           pg_catalog.to_jsonb(a) AS row
      FROM ludy_crm.activity_log a
      JOIN ludy_kernel.party p ON p.org_id = a.org_id AND p.id = a.party_id
     WHERE a.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (a.title <> ${ERASED_TEXT_MARK} OR a.attendees <> '[]'::jsonb OR a.summary <> '' OR a.next_step_text IS NOT NULL)
     ORDER BY a.created_at DESC, a.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedActivities.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedActivities.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenActivityIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.activity_log.title',
      handling: activityEntry.handling,
      reason: 'A CRM activity log entry linked to a person the value matches: its title, attendees, summary and next step are cleared with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const seenRetainerIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.retainer.') && m.rowId !== null).map((m) => m.rowId!));
  const retainerTitleEntry = PERSONAL_DATA_COLUMNS['ludy_crm.retainer.title'];
  const linkedRetainers = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT r.id,
           pg_catalog.to_jsonb(r) AS row
      FROM ludy_crm.retainer r
      JOIN ludy_kernel.party p ON p.org_id = r.org_id AND p.id = r.party_id
     WHERE r.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (r.title <> ${ERASED_TEXT_MARK} OR r.notes IS NOT NULL OR r.cancel_reason IS NOT NULL)
     ORDER BY r.created_at DESC, r.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedRetainers.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedRetainers.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenRetainerIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.retainer.title',
      handling: retainerTitleEntry.handling,
      reason: 'A CRM recurring retainer linked to a person the value matches: its title, notes, and cancel reason are cleared with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const seenRetainerCycleIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.retainer_cycle.') && m.rowId !== null).map((m) => m.rowId!));
  const retainerCycleDraftEntry = PERSONAL_DATA_COLUMNS['ludy_crm.retainer_cycle.checkin_draft'];
  const linkedRetainerCycles = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT rc.id,
           pg_catalog.to_jsonb(rc) AS row
      FROM ludy_crm.retainer_cycle rc
      JOIN ludy_crm.retainer r ON r.org_id = rc.org_id AND r.id = rc.retainer_id
      JOIN ludy_kernel.party p ON p.org_id = r.org_id AND p.id = r.party_id
     WHERE rc.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND rc.checkin_draft IS NOT NULL
     ORDER BY rc.opened_at DESC, rc.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedRetainerCycles.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedRetainerCycles.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenRetainerCycleIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.retainer_cycle.checkin_draft',
      handling: retainerCycleDraftEntry.handling,
      reason: 'A CRM recurring retainer check-in draft linked to a person the value matches: cleared with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const seenDossierIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.company_dossier.') && m.rowId !== null).map((m) => m.rowId!));
  const dossierEntry = PERSONAL_DATA_COLUMNS['ludy_crm.company_dossier.source_filename'];
  const linkedDossiers = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT DISTINCT ON (d.created_at, d.id)
           d.id,
           pg_catalog.to_jsonb(d) AS row
      FROM ludy_crm.company_dossier d
      LEFT JOIN ludy_crm.deal dl ON dl.org_id = d.org_id AND dl.id = d.deal_id
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id
       AND (p.id = d.party_id OR p.id = dl.party_id)
     WHERE d.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (
         d.source_filename <> ${ERASED_TEXT_MARK}
         OR d.deck_claims <> '{}'::jsonb
         OR d.public_verified <> '{}'::jsonb
         OR d.unverified_and_questions <> '{}'::jsonb
       )
     ORDER BY d.created_at DESC, d.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedDossiers.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedDossiers.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenDossierIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.company_dossier.source_filename',
      handling: dossierEntry.handling,
      reason: 'A CRM partner dossier linked to a person the value matches: its filename and extracted JSON payloads are cleared with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const seenConvAttachmentIds = new Set(matches.filter((m) => m.column.startsWith('ludy_kernel.conversation_attachment.') && m.rowId !== null).map((m) => m.rowId!));
  const convAttachmentEntry = PERSONAL_DATA_COLUMNS['ludy_kernel.conversation_attachment.file_name'];
  const linkedConvAttachments = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT DISTINCT ON (a.created_at, a.id)
           a.id,
           pg_catalog.to_jsonb(a) - 'source_url' - 'source_ref' - 'storage_key' AS row
      FROM ludy_kernel.conversation_attachment a
      JOIN ludy_kernel.conversation_message m ON m.org_id = a.org_id AND m.id = a.message_id
      JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
      LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
      LEFT JOIN ludy_kernel.conversation_identity mi ON mi.org_id = m.org_id AND mi.id = m.author_identity_id
      JOIN ludy_kernel.party p
        ON p.org_id = a.org_id
       AND p.kind = 'person'
       AND (p.id = c.party_id OR p.id = ci.party_id OR p.id = mi.party_id)
     WHERE a.org_id = ${orgId}::uuid
       AND ${partySignalFilter}
     ORDER BY a.created_at DESC, a.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedConvAttachments.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedConvAttachments.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenConvAttachmentIds.has(r.id)) continue;
    seenConvAttachmentIds.add(r.id);
    matches.push({
      column: 'ludy_kernel.conversation_attachment.file_name',
      handling: convAttachmentEntry.handling,
      reason: 'A conversation attachment linked to a person the value matches: deleted (and its blob queued for removal) with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const convAvatarEntry = PERSONAL_DATA_COLUMNS['ludy_kernel.conversation_identity.avatar_data_url'];
  const linkedConvAvatars = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT DISTINCT ON (i.created_at, i.id)
           i.id,
           pg_catalog.to_jsonb(i) - 'avatar_data_url' AS row
      FROM ludy_kernel.conversation_identity i
      LEFT JOIN ludy_kernel.conversation c ON c.org_id = i.org_id AND c.identity_id = i.id
      JOIN ludy_kernel.party p
        ON p.org_id = i.org_id
       AND p.kind = 'person'
       AND (p.id = i.party_id OR p.id = c.party_id)
     WHERE i.org_id = ${orgId}::uuid
       AND i.avatar_data_url IS NOT NULL
       AND i.erased_at IS NULL
       AND ${partySignalFilter}
     ORDER BY i.created_at DESC, i.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedConvAvatars.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedConvAvatars.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    matches.push({
      column: 'ludy_kernel.conversation_identity.avatar_data_url',
      handling: convAvatarEntry.handling,
      reason: 'A cached customer avatar on a conversation identity linked to a person the value matches: cleared to NULL with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const seenBriefIds = new Set(matches.filter((m) => m.column.startsWith('ludy_crm.pre_meeting_brief.') && m.rowId !== null).map((m) => m.rowId!));
  const briefEntry = PERSONAL_DATA_COLUMNS['ludy_crm.pre_meeting_brief.summary'];
  const erasedBriefPointsJsonFind = JSON.stringify([ERASED_TEXT_MARK]);
  const linkedBriefs = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT DISTINCT ON (pb.created_at, pb.id)
           pb.id,
           pg_catalog.to_jsonb(pb) AS row
      FROM ludy_crm.pre_meeting_brief pb
      LEFT JOIN ludy_crm.deal dl ON dl.org_id = pb.org_id AND dl.id = pb.deal_id
      JOIN ludy_kernel.party p
        ON p.org_id = pb.org_id
       AND (p.id = pb.party_id OR p.id = dl.party_id)
     WHERE pb.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (pb.target_kind <> 'meeting' OR EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = pb.org_id AND m.id = pb.target_id))
       AND (
         pb.summary <> ${ERASED_TEXT_MARK}
         OR pb.points <> ${erasedBriefPointsJsonFind}::jsonb
         OR pb.facts <> '{}'::jsonb
       )
     ORDER BY pb.created_at DESC, pb.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedBriefs.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedBriefs.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenBriefIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.pre_meeting_brief.summary',
      handling: briefEntry.handling,
      reason: 'A wake-driven Dy pre-meeting brief linked to a person the value matches: its summary, talking points, and facts snapshot are cleared with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  const seenTaskIds = new Set(matches.filter((m) => m.column.startsWith('ludy_kernel.task.') && m.rowId !== null).map((m) => m.rowId!));
  const activityTaskEntry = PERSONAL_DATA_COLUMNS['ludy_kernel.task.title'];
  const linkedActivityTasks = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT DISTINCT ON (t.created_at, t.id)
           t.id,
           pg_catalog.to_jsonb(t) AS row
      FROM ludy_crm.activity_log a
      JOIN ludy_kernel.party p ON p.org_id = a.org_id AND p.id = a.party_id
      JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.linked_task_id
     WHERE a.org_id = ${orgId}::uuid
       AND p.kind = 'person'
       AND ${partySignalFilter}
       AND (t.title <> ${ERASED_TEXT_MARK} OR t.description IS NOT NULL)
     ORDER BY t.created_at DESC, t.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (linkedActivityTasks.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of linkedActivityTasks.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenTaskIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_kernel.task.title',
      handling: activityTaskEntry.handling,
      reason: 'A follow-up task linked from a CRM activity log entry of a matched person: its title and description are cleared with the person, by the link',
      rowId: r.id,
      row: r.row,
    });
  }
  // CRM Target Account & Contact Lifecycle Stage notes (#9551 Slice 2): add person-linked target_notes not already matched by the generic free-text scan above.
  const seenPartyProfileIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.party_profile.target_notes' && m.rowId !== null).map((m) => m.rowId!),
  );
  const partyProfileNotesEntry = PERSONAL_DATA_COLUMNS['ludy_crm.party_profile.target_notes'];
  const partyProfileNotes = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT pp.id,
           pg_catalog.jsonb_build_object(
             'id', pp.id,
             'party_id', pp.party_id,
             'lifecycle_stage', pp.lifecycle_stage,
             'target_tier', pp.target_tier,
             'target_notes', pp.target_notes
           ) AS row
      FROM ludy_crm.party_profile pp
      JOIN ludy_kernel.party p ON p.org_id = pp.org_id AND p.id = pp.party_id
     WHERE pp.org_id = ${orgId}::uuid
       AND pp.target_notes IS NOT NULL
       AND p.kind = 'person'
       AND ${partySignalFilter}
     ORDER BY pp.updated_at DESC, pp.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (partyProfileNotes.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of partyProfileNotes.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenPartyProfileIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.party_profile.target_notes',
      handling: partyProfileNotesEntry.handling,
      reason: partyProfileNotesEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // Customer Birthday Perks (#12846, Wave I2): find person-linked birthday fields on ludy_crm.party_profile and birthday reminder due_on on ludy_crm.lifecycle_reminder across canonical merge clusters.
  const partyProfileBirthdays = await sql<{ id: string; birth_month: number | null; birth_day: number | null; birth_year: number | null; row: Record<string, unknown> }>`
    SELECT pp.id,
           pp.birth_month,
           pp.birth_day,
           pp.birth_year,
           pg_catalog.jsonb_build_object(
             'id', pp.id,
             'party_id', pp.party_id,
             'birth_month', pp.birth_month,
             'birth_day', pp.birth_day,
             'birth_year', pp.birth_year
           ) AS row
      FROM ludy_crm.party_profile pp
      JOIN ludy_kernel.party lp ON lp.org_id = pp.org_id AND lp.id = pp.party_id
     WHERE pp.org_id = ${orgId}::uuid
       AND (pp.birth_month IS NOT NULL OR pp.birth_day IS NOT NULL OR pp.birth_year IS NOT NULL)
       AND lp.kind = 'person'
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = pp.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY pp.updated_at DESC, pp.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (partyProfileBirthdays.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of partyProfileBirthdays.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (r.birth_month !== null) {
      const entry = PERSONAL_DATA_COLUMNS['ludy_crm.party_profile.birth_month'];
      matches.push({ column: 'ludy_crm.party_profile.birth_month', handling: entry.handling, reason: entry.reason, rowId: r.id, row: r.row });
    }
    if (r.birth_day !== null) {
      const entry = PERSONAL_DATA_COLUMNS['ludy_crm.party_profile.birth_day'];
      matches.push({ column: 'ludy_crm.party_profile.birth_day', handling: entry.handling, reason: entry.reason, rowId: r.id, row: r.row });
    }
    if (r.birth_year !== null) {
      const entry = PERSONAL_DATA_COLUMNS['ludy_crm.party_profile.birth_year'];
      matches.push({ column: 'ludy_crm.party_profile.birth_year', handling: entry.handling, reason: entry.reason, rowId: r.id, row: r.row });
    }
  }
  const birthdayReminderRows = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT lr.id,
           pg_catalog.jsonb_build_object(
             'id', lr.id,
             'party_id', lr.party_id,
             'kind', lr.kind,
             'due_on', lr.due_on
           ) AS row
      FROM ludy_crm.lifecycle_reminder lr
      JOIN ludy_kernel.party lp ON lp.org_id = lr.org_id AND lp.id = lr.party_id
     WHERE lr.org_id = ${orgId}::uuid
       AND lr.kind = 'birthday'
       AND lr.due_on IS NOT NULL
       AND lp.kind = 'person'
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = lr.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY lr.updated_at DESC, lr.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (birthdayReminderRows.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  const birthdayDueOnEntry = PERSONAL_DATA_COLUMNS['ludy_crm.lifecycle_reminder.due_on'];
  for (const r of birthdayReminderRows.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    matches.push({
      column: 'ludy_crm.lifecycle_reminder.due_on',
      handling: birthdayDueOnEntry.handling,
      reason: birthdayDueOnEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // Customer loyalty manual override reason (#12391, Wave F5): add person-linked manual_override_reason not already matched by the generic free-text scan above.
  const seenPartyLoyaltyReasonIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.party_loyalty.manual_override_reason' && m.rowId !== null).map((m) => m.rowId!),
  );
  const partyLoyaltyReasonEntry = PERSONAL_DATA_COLUMNS['ludy_crm.party_loyalty.manual_override_reason'];
  const partyLoyaltyReasons = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT pl.id,
           pg_catalog.jsonb_build_object(
             'id', pl.id,
             'party_id', pl.party_id,
             'effective_tier_code', pl.effective_tier_code,
             'manual_override_reason', pl.manual_override_reason
           ) AS row
      FROM ludy_crm.party_loyalty pl
      JOIN ludy_kernel.party lp ON lp.org_id = pl.org_id AND lp.id = pl.party_id
     WHERE pl.org_id = ${orgId}::uuid
       AND pl.manual_override_reason IS NOT NULL
       AND lp.kind = 'person'
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = pl.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY pl.updated_at DESC, pl.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (partyLoyaltyReasons.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of partyLoyaltyReasons.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenPartyLoyaltyReasonIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.party_loyalty.manual_override_reason',
      handling: partyLoyaltyReasonEntry.handling,
      reason: partyLoyaltyReasonEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // Customer prepaid service package custom name & internal notes (#12506, Wave G2): add person-linked packs not already matched by the generic free-text scan above.
  const seenServicePackIds = new Set(
    matches.filter((m) => m.column.startsWith('ludy_crm.customer_service_pack.') && m.rowId !== null).map((m) => m.rowId!),
  );
  const servicePackNameEntry = PERSONAL_DATA_COLUMNS['ludy_crm.customer_service_pack.name'];
  const servicePackNotesEntry = PERSONAL_DATA_COLUMNS['ludy_crm.customer_service_pack.notes'];
  const servicePackRows = await sql<{ id: string; has_name: boolean; has_notes: boolean; row: Record<string, unknown> }>`
    SELECT sp.id,
           (sp.name <> ${ERASED_TEXT_MARK}) AS has_name,
           (sp.notes IS NOT NULL) AS has_notes,
           pg_catalog.jsonb_build_object(
             'id', sp.id,
             'party_id', sp.party_id,
             'name', sp.name,
             'notes', sp.notes
           ) AS row
      FROM ludy_crm.customer_service_pack sp
      JOIN ludy_kernel.party lp ON lp.org_id = sp.org_id AND lp.id = sp.party_id
     WHERE sp.org_id = ${orgId}::uuid
       AND (sp.name <> ${ERASED_TEXT_MARK} OR sp.notes IS NOT NULL)
       AND lp.kind = 'person'
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = sp.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY sp.updated_at DESC, sp.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (servicePackRows.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of servicePackRows.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenServicePackIds.has(r.id)) continue;
    if (r.has_name) {
      matches.push({
        column: 'ludy_crm.customer_service_pack.name',
        handling: servicePackNameEntry.handling,
        reason: servicePackNameEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_notes) {
      matches.push({
        column: 'ludy_crm.customer_service_pack.notes',
        handling: servicePackNotesEntry.handling,
        reason: servicePackNotesEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
  }
  // Digital gift cards & store credit wallets (#12629, Wave H3): add person-linked recipient_label, note, and void_reason not already matched by the generic free-text scan above.
  const seenGiftCardRecipientIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.gift_card.recipient_label' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenGiftCardNoteIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.gift_card.note' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenGiftCardVoidReasonIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.gift_card.void_reason' && m.rowId !== null).map((m) => m.rowId!),
  );
  const giftCardRecipientEntry = PERSONAL_DATA_COLUMNS['ludy_crm.gift_card.recipient_label'];
  const giftCardNoteEntry = PERSONAL_DATA_COLUMNS['ludy_crm.gift_card.note'];
  const giftCardVoidReasonEntry = PERSONAL_DATA_COLUMNS['ludy_crm.gift_card.void_reason'];
  const giftCardRows = await sql<{ id: string; has_recipient: boolean; has_note: boolean; has_void_reason: boolean; row: Record<string, unknown> }>`
    SELECT gc.id,
           (gc.recipient_label IS NOT NULL) AS has_recipient,
           (gc.note IS NOT NULL) AS has_note,
           (gc.void_reason IS NOT NULL) AS has_void_reason,
           pg_catalog.jsonb_build_object(
             'id', gc.id,
             'party_id', gc.party_id,
             'code_norm', gc.code_norm,
             'recipient_label', gc.recipient_label,
             'note', gc.note,
             'void_reason', gc.void_reason
           ) AS row
      FROM ludy_crm.gift_card gc
      JOIN ludy_kernel.party lp ON lp.org_id = gc.org_id AND lp.id = gc.party_id
     WHERE gc.org_id = ${orgId}::uuid
       AND (gc.recipient_label IS NOT NULL OR gc.note IS NOT NULL OR gc.void_reason IS NOT NULL)
       AND lp.kind = 'person'
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = gc.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY gc.updated_at DESC, gc.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (giftCardRows.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of giftCardRows.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (r.has_recipient && !seenGiftCardRecipientIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.gift_card.recipient_label',
        handling: giftCardRecipientEntry.handling,
        reason: giftCardRecipientEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_note && !seenGiftCardNoteIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.gift_card.note',
        handling: giftCardNoteEntry.handling,
        reason: giftCardNoteEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_void_reason && !seenGiftCardVoidReasonIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.gift_card.void_reason',
        handling: giftCardVoidReasonEntry.handling,
        reason: giftCardVoidReasonEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
  }
  // External collaborator (CTV / KOC) affiliate partners (#12847, Wave I3): add person-linked note and finance_handoff_note not already matched by the generic free-text scan above.
  const seenAffiliateNoteIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.affiliate_partner.note' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenAffiliateHandoffIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.affiliate_partner.finance_handoff_note' && m.rowId !== null).map((m) => m.rowId!),
  );
  const affiliateNoteEntry = PERSONAL_DATA_COLUMNS['ludy_crm.affiliate_partner.note'];
  const affiliateHandoffEntry = PERSONAL_DATA_COLUMNS['ludy_crm.affiliate_partner.finance_handoff_note'];
  const affiliatePartnerRows = await sql<{ id: string; has_note: boolean; has_handoff: boolean; row: Record<string, unknown> }>`
    SELECT ap.id,
           (ap.note IS NOT NULL) AS has_note,
           (ap.finance_handoff_note IS NOT NULL) AS has_handoff,
           pg_catalog.jsonb_build_object(
             'id', ap.id,
             'party_id', ap.party_id,
             'code_norm', ap.code_norm,
             'note', ap.note,
             'finance_handoff_note', ap.finance_handoff_note
           ) AS row
      FROM ludy_crm.affiliate_partner ap
      JOIN ludy_kernel.party lp ON lp.org_id = ap.org_id AND lp.id = ap.party_id
     WHERE ap.org_id = ${orgId}::uuid
       AND (ap.note IS NOT NULL OR ap.finance_handoff_note IS NOT NULL)
       AND lp.kind = 'person'
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = ap.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY ap.updated_at DESC, ap.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (affiliatePartnerRows.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of affiliatePartnerRows.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (r.has_note && !seenAffiliateNoteIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.affiliate_partner.note',
        handling: affiliateNoteEntry.handling,
        reason: affiliateNoteEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_handoff && !seenAffiliateHandoffIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.affiliate_partner.finance_handoff_note',
        handling: affiliateHandoffEntry.handling,
        reason: affiliateHandoffEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
  }
  // Customer CSAT feedback (#12508, Wave G4): add person-linked comment, display_name, and recovery_note not already matched by the generic free-text scan above.
  const seenFeedbackCommentIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.customer_feedback.comment' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenFeedbackDisplayNameIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.customer_feedback.display_name' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenFeedbackRecoveryNoteIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.customer_feedback.recovery_note' && m.rowId !== null).map((m) => m.rowId!),
  );
  const feedbackRows = await sql<{
    id: string;
    has_comment: boolean;
    has_display_name: boolean;
    has_recovery_note: boolean;
    row: Record<string, unknown>;
  }>`
    SELECT DISTINCT ON (cf.id)
           cf.id,
           (cf.comment IS NOT NULL) AS has_comment,
           (cf.display_name IS NOT NULL) AS has_display_name,
           (cf.recovery_note IS NOT NULL) AS has_recovery_note,
           pg_catalog.jsonb_build_object(
             'id', cf.id,
             'party_id', cf.party_id,
             'source_kind', cf.source_kind,
             'rating', cf.rating,
             'comment', cf.comment,
             'display_name', cf.display_name,
             'recovery_note', cf.recovery_note
           ) AS row
      FROM ludy_crm.customer_feedback cf
      LEFT JOIN ludy_crm.sales_order so ON so.org_id = cf.org_id AND so.id = cf.sales_order_id
      LEFT JOIN ludy_crm.booking b ON b.org_id = cf.org_id AND b.id = cf.booking_id
      JOIN ludy_kernel.party lp
        ON lp.org_id = cf.org_id
       AND lp.kind = 'person'
       AND lp.id IN (cf.party_id, so.party_id, b.party_id)
     WHERE cf.org_id = ${orgId}::uuid
       AND cf.erased_at IS NULL
       AND (cf.comment IS NOT NULL OR cf.display_name IS NOT NULL OR cf.recovery_note IS NOT NULL)
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = cf.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY cf.id, cf.updated_at DESC
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (feedbackRows.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  const feedbackCommentEntry = PERSONAL_DATA_COLUMNS['ludy_crm.customer_feedback.comment'];
  const feedbackDisplayNameEntry = PERSONAL_DATA_COLUMNS['ludy_crm.customer_feedback.display_name'];
  const feedbackRecoveryNoteEntry = PERSONAL_DATA_COLUMNS['ludy_crm.customer_feedback.recovery_note'];
  for (const r of feedbackRows.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (r.has_comment && !seenFeedbackCommentIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.customer_feedback.comment',
        handling: feedbackCommentEntry.handling,
        reason: feedbackCommentEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_display_name && !seenFeedbackDisplayNameIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.customer_feedback.display_name',
        handling: feedbackDisplayNameEntry.handling,
        reason: feedbackDisplayNameEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_recovery_note && !seenFeedbackRecoveryNoteIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.customer_feedback.recovery_note',
        handling: feedbackRecoveryNoteEntry.handling,
        reason: feedbackRecoveryNoteEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
  }
  // Sales Order return/exchange/warranty claims (#12631, Wave H5): add person-linked reason, evidence_note, and resolution_note not already matched by the generic free-text scan above.
  const seenReturnReasonIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.order_return_claim.reason' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenReturnEvidenceIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.order_return_claim.evidence_note' && m.rowId !== null).map((m) => m.rowId!),
  );
  const seenReturnResolutionIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.order_return_claim.resolution_note' && m.rowId !== null).map((m) => m.rowId!),
  );
  const returnClaimRows = await sql<{
    id: string;
    has_reason: boolean;
    has_evidence_note: boolean;
    has_resolution_note: boolean;
    row: Record<string, unknown>;
  }>`
    SELECT DISTINCT ON (orc.id)
           orc.id,
           (orc.reason <> ${REDACTED_MARK}) AS has_reason,
           (orc.evidence_note IS NOT NULL) AS has_evidence_note,
           (orc.resolution_note IS NOT NULL) AS has_resolution_note,
           pg_catalog.jsonb_build_object(
             'id', orc.id,
             'party_id', orc.party_id,
             'sales_order_id', orc.sales_order_id,
             'claim_type', orc.claim_type,
             'status', orc.status,
             'reason', orc.reason,
             'evidence_note', orc.evidence_note,
             'resolution_note', orc.resolution_note
           ) AS row
      FROM ludy_crm.order_return_claim orc
      JOIN ludy_crm.sales_order so ON so.org_id = orc.org_id AND so.id = orc.sales_order_id
      JOIN ludy_kernel.party lp
        ON lp.org_id = orc.org_id
       AND lp.kind = 'person'
       AND lp.id IN (orc.party_id, so.party_id)
     WHERE orc.org_id = ${orgId}::uuid
       AND orc.erased_at IS NULL
       AND (orc.reason <> ${REDACTED_MARK} OR orc.evidence_note IS NOT NULL OR orc.resolution_note IS NOT NULL)
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.party p
          WHERE p.org_id = orc.org_id
            AND COALESCE(p.duplicate_of, p.id) = COALESCE(lp.duplicate_of, lp.id)
            AND p.kind = 'person'
            AND ${partySignalFilter}
       )
     ORDER BY orc.id, orc.updated_at DESC
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (returnClaimRows.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  const returnReasonEntry = PERSONAL_DATA_COLUMNS['ludy_crm.order_return_claim.reason'];
  const returnEvidenceEntry = PERSONAL_DATA_COLUMNS['ludy_crm.order_return_claim.evidence_note'];
  const returnResolutionEntry = PERSONAL_DATA_COLUMNS['ludy_crm.order_return_claim.resolution_note'];
  for (const r of returnClaimRows.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (r.has_reason && !seenReturnReasonIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.order_return_claim.reason',
        handling: returnReasonEntry.handling,
        reason: returnReasonEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_evidence_note && !seenReturnEvidenceIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.order_return_claim.evidence_note',
        handling: returnEvidenceEntry.handling,
        reason: returnEvidenceEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
    if (r.has_resolution_note && !seenReturnResolutionIds.has(r.id)) {
      matches.push({
        column: 'ludy_crm.order_return_claim.resolution_note',
        handling: returnResolutionEntry.handling,
        reason: returnResolutionEntry.reason,
        rowId: r.id,
        row: r.row,
      });
    }
  }
  // CRM Contact & Company profile tags (#11198): add person-linked non-empty tags not already matched by the generic free-text scan above.
  const seenPartyProfileTagIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.party_profile.tags' && m.rowId !== null).map((m) => m.rowId!),
  );
  const partyProfileTagsEntry = PERSONAL_DATA_COLUMNS['ludy_crm.party_profile.tags'];
  const partyProfileTags = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT pp.id,
           pg_catalog.jsonb_build_object(
             'id', pp.id,
             'party_id', pp.party_id,
             'lifecycle_stage', pp.lifecycle_stage,
             'tags', pp.tags
           ) AS row
      FROM ludy_crm.party_profile pp
      JOIN ludy_kernel.party p ON p.org_id = pp.org_id AND p.id = pp.party_id
     WHERE pp.org_id = ${orgId}::uuid
       AND pg_catalog.cardinality(pp.tags) > 0
       AND p.kind = 'person'
       AND ${partySignalFilter}
     ORDER BY pp.updated_at DESC, pp.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (partyProfileTags.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of partyProfileTags.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenPartyProfileTagIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.party_profile.tags',
      handling: partyProfileTagsEntry.handling,
      reason: partyProfileTagsEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // CRM Custom Fields marked data_class = 'pii' (#12122): add person-linked values (on the person contact or their deals) not already matched by the generic free-text scan above.
  const seenCrmCustomFieldValueIds = new Set(
    matches.filter((m) => m.column === 'ludy_crm.custom_field_value.text_value' && m.rowId !== null).map((m) => m.rowId!),
  );
  const crmCustomFieldValueEntry = PERSONAL_DATA_COLUMNS['ludy_crm.custom_field_value.text_value'];
  const crmPiiCustomFieldValues = await sql<{ id: string; row: Record<string, unknown> }>`
    SELECT cfv.id,
           pg_catalog.jsonb_build_object(
             'id', cfv.id,
             'field_id', cfv.field_id,
             'field_name', cfd.name,
             'data_class', cfd.data_class,
             'entity_type', cfv.entity_type,
             'entity_id', cfv.entity_id,
             'field_type', cfd.field_type,
             'text_value', cfv.text_value,
             'numeric_value', cfv.numeric_value,
             'date_value', cfv.date_value,
             'bool_value', cfv.bool_value,
             'option_key', cfv.option_key
           ) AS row
      FROM ludy_crm.custom_field_value cfv
      JOIN ludy_crm.custom_field_definition cfd
        ON cfd.org_id = cfv.org_id
       AND cfd.id = cfv.field_id
     WHERE cfv.org_id = ${orgId}::uuid
       AND cfd.data_class = 'pii'
       AND (
         (
           cfv.entity_type = 'contact'
           AND EXISTS (
             SELECT 1
               FROM ludy_kernel.party lp
               JOIN ludy_kernel.party p
                 ON p.org_id = lp.org_id
                AND p.id = COALESCE(lp.duplicate_of, lp.id)
              WHERE lp.org_id = cfv.org_id
                AND lp.id = cfv.entity_id
                AND lp.kind = 'person'
                AND p.kind = 'person'
                AND ${partySignalFilter}
           )
         )
         OR (
           cfv.entity_type = 'deal'
           AND EXISTS (
             SELECT 1
               FROM ludy_crm.deal d
               JOIN ludy_kernel.party lp ON lp.org_id = d.org_id AND lp.id = d.party_id
               JOIN ludy_kernel.party p
                 ON p.org_id = lp.org_id
                AND p.id = COALESCE(lp.duplicate_of, lp.id)
              WHERE d.org_id = cfv.org_id
                AND d.id = cfv.entity_id
                AND lp.kind = 'person'
                AND p.kind = 'person'
                AND ${partySignalFilter}
           )
         )
       )
     ORDER BY cfv.updated_at DESC, cfv.id
     LIMIT ${PERSONAL_DATA_ROW_LIMIT + 1}`.execute(trx);
  if (crmPiiCustomFieldValues.rows.length > PERSONAL_DATA_ROW_LIMIT) truncated = true;
  for (const r of crmPiiCustomFieldValues.rows.slice(0, PERSONAL_DATA_ROW_LIMIT)) {
    if (seenCrmCustomFieldValueIds.has(r.id)) continue;
    matches.push({
      column: 'ludy_crm.custom_field_value.text_value',
      handling: crmCustomFieldValueEntry.handling,
      reason: crmCustomFieldValueEntry.reason,
      rowId: r.id,
      row: r.row,
    });
  }
  // Meeting text the owner cannot read (an attendees-only meeting, a draft that is not theirs): counted per recorder, never listed (#2594, ADR-0047 points 2 and 7).
  let meetingText: PersonalDataResult['meetingText'] = null;
  if (privateCounts) {
    const counts = await meetingScan(
      trx,
      async () =>
        (
          await sql<{ recorder_user_id: string; meetings: string; lines: string; results: string; items: string; titles: string }>`
            SELECT recorder_user_id, meetings, lines, results, items, titles FROM ludy_meetings.personal_matches(${probe.kind}, ${probeValue(probe)})`.execute(trx)
        ).rows,
    );
    if (counts === null) meetingTextSkipped = true;
    meetingText = (counts ?? []).map((m) => ({ recorderUserId: m.recorder_user_id, meetings: Number(m.meetings), lines: Number(m.lines), results: Number(m.results), items: Number(m.items), titles: Number(m.titles) }));
    // The recorders' own rough notes (A5, #3163) that the owner cannot read: counted per recorder like the rest, in their own field, and only where there are some.
    const noteCounts = await meetingScan(
      trx,
      async () => (await sql<{ recorder_user_id: string; notes: string }>`SELECT recorder_user_id, notes FROM ludy_meetings.personal_note_counts(${probe.kind}, ${probeValue(probe)})`.execute(trx)).rows,
    );
    if (noteCounts === null) meetingTextSkipped = true;
    for (const n of noteCounts ?? []) {
      const entry = meetingText.find((m) => m.recorderUserId === n.recorder_user_id);
      if (entry) entry.notes = Number(n.notes);
      else meetingText.push({ recorderUserId: n.recorder_user_id, meetings: 0, lines: 0, results: 0, items: 0, titles: 0, notes: Number(n.notes) });
    }
  }
  if (privateCounts && privateItems === null) {
    privateItems = (
      await sql<{ author_user_id: string; notes: string; todos: string }>`
        SELECT author_user_id, notes, todos FROM ludy_notes.private_matches(${probe.kind}, ${probeValue(probe)})`.execute(trx)
    ).rows.map((p) => ({ authorUserId: p.author_user_id, notes: Number(p.notes), todos: Number(p.todos) }));
  }
  const privateVyChannels = privateCounts
    ? Number(
        (
          await sql<{ rows: number }>`
            SELECT ludy_kernel.personal_data_count_vy_channels(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(trx)
        ).rows[0]?.rows ?? 0,
      )
    : 0;
  const hasPendingNoteAttachments =
    pendingSharedAttachments > 0 || (pendingPrivateAttachments !== null && pendingPrivateAttachments > 0);
  const documentReads = await invoiceReadCounts(trx, orgId, probe);
  return {
    kind: probe.kind === 'email' ? 'email' : 'digits',
    matches,
    privateItems,
    meetingText,
    meetingTextSkipped,
    ...(documentReads === null ? { documentReadsSkipped: true } : documentReads.length > 0 ? { documentReads } : {}),
    ...(hasPendingNoteAttachments
      ? { pendingNoteAttachments: { shared: pendingSharedAttachments, private: pendingPrivateAttachments } }
      : {}),
    ...(privateVyChannels > 0 ? { privateVyChannels } : {}),
    truncated,
  };
}

// The finder (#923), a command so that every search leaves an audit row (#1678 review): the counts of private items are
// an oracle, since a probe of a guessed value (a salary, an ID number) tells whether some member's private note holds
// it (ADR-0037 section 3). The row records who searched, the kind and the counts, never the value. Owners and admins
// find rows; only owners, who send the notice and erase, get the private counts (privateItems null for an admin). It
// changes nothing else.
export const personalDataFind = defineCommand({
  name: 'kernel.personal_data.find',
  input: zPersonalDataQuery,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<PersonalDataResult> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tìm được dữ liệu cá nhân');
    const probe = requireProbe(input.value);
    const result = await findPersonalData(ctx.trx, ctx.orgId, probe, ctx.role === 'owner');
    ctx.audit({
      kind: probe.kind,
      matches: result.matches.length,
      truncated: result.truncated,
      private: result.privateItems === null
        ? null
        : { authors: result.privateItems.length, notes: result.privateItems.reduce((n, p) => n + p.notes, 0), todos: result.privateItems.reduce((n, p) => n + p.todos, 0) },
      meeting_text: result.meetingText === null
        ? null
        : { recorders: result.meetingText.length, meetings: result.meetingText.reduce((n, m) => n + m.meetings, 0), lines: result.meetingText.reduce((n, m) => n + m.lines, 0) },
      // Counts only (#6389): how many invoice-read rows hold the value, never which or the value.
      document_reads: result.documentReads === undefined ? null : result.documentReads.reduce((n, d) => n + d.rows, 0),
      document_reads_skipped: result.documentReadsSkipped === true,
      // Never write pending_note_attachments.private (or depend on private existence) in audit_event, which admins can list/export (#5127).
      ...(result.pendingNoteAttachments && result.pendingNoteAttachments.shared > 0
        ? { pending_shared_note_attachments: result.pendingNoteAttachments.shared }
        : {}),
    });
    return result;
  },
});

// What an erasure says of meeting text it left or could not search (#2594).
export const MEETING_TEXT_SKIPPED_REASON = 'The meeting text of this organization was too large to search in time, so it was not searched: search again, or ask support, before relying on this erasure for meeting text';
export const PENDING_NOTE_ATTACHMENT_REASON =
  'Text extraction is still pending for shared note attachments, so their extracted text could not be searched yet: search or erase again once extraction completes';
export const PENDING_PRIVATE_NOTE_ATTACHMENT_REASON =
  'Text extraction is still pending for private note attachments, so their extracted text could not be searched yet (no filenames or notes are disclosed): run find, notify, and erase again once extraction completes';
export const FAILED_NOTE_ATTACHMENT_REASON =
  'Text extraction failed for shared note attachments, so their extracted text could not be searched (filenames were still scanned): inspect or remove those attachments manually if they may contain personal data';
export const FAILED_PRIVATE_NOTE_ATTACHMENT_REASON =
  'Text extraction failed for private note attachments, so their extracted text could not be searched (filenames were still scanned; no filenames or notes are disclosed): ask note owners to review their failed attachments if needed';
export const UNTOLD_MEETING_REASON =
  'Text of a meeting the owner cannot read, where no notice covers its recorder and its text as it is now (not sent, the recorder not told 24 hours ago, or the text changed since): send the notice, wait 24 hours, then erase again; the recorder or an owner can also delete the meeting';
// The statuses of a mail that has left Ludy or may have (the mail table's own set): handed to the worker (sending), outcome unknown (ambiguous), or sent on to its recipient (sent,
// delivered, bounced, complained). Its copies in the recipients' mailboxes cannot be taken back; a queued, failed or suppressed mail never reached one.
const DELIVERED_MAIL_STATUSES: readonly string[] = ['sending', 'ambiguous', 'sent', 'delivered', 'bounced', 'complained'];
export const FOLLOWUP_MAIL_HIDDEN_REASON =
  'Follow-up mails whose own text mentions the value, of a meeting the owner cannot read: the copy of a meeting text stays here as the meeting rows do, since dropping a mail that is still queued would destroy another member\'s pending send unannounced. When the recorder or an owner deletes the meeting its mails lose their payload and subject at once; otherwise the payload expires 30 days after the mail\'s final status and the subject after 13 months';
export const FOLLOWUP_MAIL_SHORT_NUMBER_REASON =
  'Follow-up mails whose text holds a number of fewer than 10 digits: such a number may as well be an amount, a date or a figure of the meeting, and dropping a mail cannot be undone, so the erasure leaves these mails as they are (the meeting text is left too, see the ludy_meetings entries); check them and tell the person, or ask for a longer value';
// A number of fewer than 10 digits may as well be a date or a figure in meeting text (#3064), and a redaction cannot be undone: the meeting text is left as it is, counted, and the finder still lists it.
export const MEETING_TEXT_SHORT_NUMBER_REASON =
  'A number of fewer than 10 digits may also be a date, an amount or a figure in meeting text (a transcript line, a summary, a decision, an action item or a title), so the erasure does not redact it there; check these rows and tell the person, or ask for a longer value, or have the recorder or an owner delete the meeting';
export const FOLLOWUP_MAIL_SKIPPED_REASON =
  'The follow-up mails of this organization were too many to search in time, so their own text was not searched (the mails of meetings whose rows changed were still handled): erase again, or ask support, before relying on this erasure for follow-up mails';
export const FOLLOWUP_MAIL_DELIVERED_REASON =
  'Follow-up mails of a meeting that were already handed to their recipients (delivered, or possibly delivered) cannot be recalled: the erasure dropped the copy of the text that Ludy holds, not the copies in the recipients\' mailboxes';
export const PROJECT_WEEKLY_MAIL_REASON =
  "Text or subject of a project's weekly status email (#2609); erased by dropping the mail's payload and subject (the keyed recipient hash stays so suppressions still hold)";
export const PROJECT_WEEKLY_MAIL_SHORT_NUMBER_REASON =
  'Project weekly status mails whose text holds a number of fewer than 10 digits: such a number may as well be a date, task count or figure, and dropping a mail cannot be undone, so the erasure leaves these mails as they are; check them and tell the person, or ask for a longer value';
export const PROJECT_WEEKLY_MAIL_DELIVERED_REASON =
  'Project weekly status mails that were already handed to their recipients (delivered, or possibly delivered) cannot be recalled: the erasure dropped the copy of the text that Ludy holds, not the copies in the recipients\' mailboxes';
// The eSign envelopes made from the minutes of a meeting this erasure rewrote (#6110, #6129). What the erasure does: an envelope no one has signed is voided, its title, subject, message, signers, fields,
// signing tokens, KYC and CA records, packet document rows, indexed page text and source file reference are erased, the mail copies of its invitations lose their subject and payload, and any unreferenced file
// rows behind it are deleted and queued for BlobStore purge. An envelope on which a person has already signed (completed, still in progress after one signer signed, or declined by a later signer) is a signed
// record that the parties hold and the law may require, so it is kept whole along with its files and may hold the value.
export const MEETING_MINUTES_ENVELOPE_REASON =
  "eSign envelopes of the minutes of a meeting this erasure rewrote on which a person has already signed (completed, still in progress after one signer signed, or declined by a later signer) are kept whole as signed records that the parties hold and the law may require; they may still hold the value in the signed file, and the sender can decide with the parties whether to issue a corrected copy. The envelopes nobody had signed were voided and their title, signers, fields, signing tokens, indexed text, invitation mails, and unreferenced files were erased";
export const MEMBER_VY_RESULT_REASON =
  "Answers of each member's Vy (the row count is all of the organization's, not this person's) are held privately for that member and cannot be read here; they expire on their own (at most 31 days) and are never sent anywhere. Those of a meeting this erasure rewrote were dropped with it";
// What the owner is told when a member's private meeting translations are counted, not read (#3584): a member's machine translations of meetings
// are sealed to that member, so an erasure cannot read them; they go with their meeting and, once the member is removed, in the 30-day former-member purge of their Vy data.
export const MEMBER_TRANSLATION_REASON =
  "Machine translations of meetings (the row count is all of the organization's, not this person's) are held privately for the member who asked and cannot be read here; they go with their meeting, and 30 days after that member is removed";
export const MEMBER_BRIEF_LINES_REASON =
  "Short-lived Vy daily briefing prep lines (the row count is all of the organization's, not this person's) are held privately for the opted-in member and cannot be read here; matching lines were erased, and remaining lines auto-expire within 36 hours, go with their meeting, and go when that member is removed";
export const MEMBER_SUMMARY_MAIL_PREVIEW_REASON =
  "Short-lived post-meeting summary email previews (the row count is all of the organization's, not this person's) are held privately for sealed mail rendering and cannot be read here; matching previews were erased, and remaining previews auto-expire within 36 hours, go with their meeting, and go when that recorder is removed";
export const MEMBER_BRIEF_DRAFT_REASON =
  "Pre-meeting facts drafts (the row count is all of the organization's, not this person's) are held privately for each member and cannot be read here; drafts tied to matched contacts or mentioning the value were erased, and remaining drafts go when their contact or meeting is deleted or the member is removed";
export function meetingMediaReason(kind: 'audio' | 'video', dates: readonly string[], hidden: number): string {
  const first = [...dates].sort()[0];
  const word = kind === 'audio' ? 'The audio' : 'The video';
  const own = dates.length > 0 ? `it is kept until its retention date (the earliest ${first} among the meetings the owner can read) and then shredded` : 'it is kept until its retention date and then shredded';
  // A hidden meeting's date would tell roughly when it took place: only how many there are.
  const more = hidden > 0 ? `; ${hidden} more held in meetings the owner cannot read, kept until their own retention date` : '';
  return `${word} of meetings that held the value cannot be edited, so ${own}${more}; an owner can delete a meeting at once (meetings.meeting.owner_delete), the recorder too`;
}
// Why an erasure keeps the original files of posted invoices (issue #1009), with the end of their retention hold.
export function heldFilesReason(until: Date | null): string {
  const kept = until ? `held in storage until ${new Date(until).toISOString().slice(0, 10)}` : 'kept for the legal period';
  return `Original files behind posted entries that name this party: accounting evidence, ${kept} and never deleted by Ludy (Accounting Law 88/2015, Art. 41)`;
}

// The fewest digits a value needs before the erasure replaces it inside activity lines and tasks (#1948, #1961): a
// shorter number may be an amount or a voucher number there, so those rows are listed for the owner instead, with this
// reason.
export const ACTIVITY_REDACT_MIN_DIGITS = 10;
// What a quoted value becomes in free text the erasure changes, as ludy_kernel.personal_data_redact_activity writes it.
export const REDACTED_MARK = '[đã xóa]';
const SHORT_NUMBER_COLUMNS = new Set([
  'ludy_kernel.party.job_title',
  'ludy_kernel.party.website',
  'ludy_kernel.conversation_attachment.file_name',
  'ludy_kernel.conversation_attachment.ai_note',
  'ludy_kernel.activity.summary',
  'ludy_kernel.task.title',
  'ludy_kernel.task.description',
  'ludy_kernel.task.checklist',
  'ludy_kernel.vy_activity_step.summary',
  'ludy_kernel.member_vy_channel.name',
  'ludy_kernel.vy_routine.name',
  'ludy_kernel.vy_routine.description',
  'ludy_kernel.vy_routine.instruction',
  'ludy_kernel.vy_routine_run.summary',
  'ludy_crm.dy_action_bundle.items',
  'ludy_projects.project.name',
  'ludy_projects.project.description',
  'ludy_projects.project.template_tasks',
  'ludy_projects.sop_playbook.name',
  'ludy_projects.sop_playbook.steps',
  'ludy_projects.sop_playbook.schedule_config',
  'ludy_projects.sop_playbook_run.run_key',
  'ludy_projects.project_column.name',
  'ludy_projects.project_cycle.name',
  'ludy_projects.project_cycle.goal',
  'ludy_projects.project_label.name',
  'ludy_projects.project_label.description',
  'ludy_projects.project_milestone.name',
  'ludy_projects.project_milestone.description',
  'ludy_projects.project_milestone.invoice_ref',
  'ludy_projects.project_goal.title',
  'ludy_projects.project_goal.description',
  'ludy_projects.project_goal.last_checkin_note',
  'ludy_projects.project_automation_rule.name',
  'ludy_projects.project_automation_rule.description',
  'ludy_projects.project_automation_proposal.title',
  'ludy_projects.project_automation_proposal.reason',
  'ludy_projects.project_automation_proposal.payload',
  'ludy_projects.project_automation_proposal.decision_note',
  'ludy_projects.project_saved_view.name',
  'ludy_projects.project_saved_view.filters',
  'ludy_projects.project_comms_channel.name',
  'ludy_projects.project_comms_channel.description',
  'ludy_projects.project_comms_thread.title',
  'ludy_projects.project_comms_message.body',
  'ludy_projects.project_comms_message.poll',
  'ludy_projects.project_comms_message.checkin',
  'ludy_projects.project_comms_attachment.filename',
  'ludy_projects.project_custom_field.name',
  'ludy_projects.project_custom_field.options',
  'ludy_projects.project_task_field_value.text_value',
  'ludy_projects.project_meta_field.label',
  'ludy_projects.project_meta_field.options_json',
  'ludy_projects.project_meta_field_value.value_text',
  'ludy_projects.project_issue_template.name',
  'ludy_projects.project_issue_template.title_prefix',
  'ludy_projects.project_issue_template.body_template',
  'ludy_projects.task_attachment.filename',
  'ludy_projects.portal_link.label',
  'ludy_projects.portal_link.brand_name',
  'ludy_projects.project_intake_form.title',
  'ludy_projects.project_intake_form.description',
  'ludy_projects.project_intake_form.custom_questions',
  'ludy_projects.portal_task.client_title',
  'ludy_projects.portal_task.client_summary',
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
  'ludy_projects.project_equipment_assets.name',
  'ludy_projects.project_equipment_assets.serial_number',
  'ludy_projects.project_equipment_assets.vendor_name',
  'ludy_projects.project_equipment_assets.notes',
  'ludy_projects.project_equipment_checkouts.custodian_name',
  'ludy_projects.project_equipment_checkouts.checkout_note',
  'ludy_projects.project_equipment_checkouts.return_note',
  'ludy_projects.project_equipment_photos.caption',
  'ludy_projects.project_equipment_photos.filename',
  'ludy_projects.project_drawings.title',
  'ludy_projects.project_drawings.description',
  'ludy_projects.project_drawing_revisions.filename',
  'ludy_projects.project_drawing_revisions.change_summary',
  'ludy_projects.project_drawing_revisions.review_note',
  'ludy_projects.project_rfi_submittal.title',
  'ludy_projects.project_rfi_submittal.description',
  'ludy_projects.project_rfi_submittal.spec_section',
  'ludy_projects.project_rfi_submittal.location',
  'ludy_projects.project_rfi_submittal.decided_by_name',
  'ludy_projects.portal_feedback.author_name',
  'ludy_projects.portal_feedback.body',
  'ludy_projects.portal_feedback.reply_body',
  'ludy_projects.portal_feedback.resolution_note',
  'ludy_projects.portal_update.title',
  'ludy_projects.portal_update.body_md',
  'ludy_projects.portal_notification.subject',
  'ludy_projects.portal_notification.body_text',
  'ludy_projects.portal_notification.zns_params_json',
  'ludy_finance.cash_forecast_item.label',
  'ludy_finance.recurring_expense_template.label',
  'ludy_finance.recurring_invoice_template.label',
  'ludy_finance.recurring_sales_invoice.name',
  'ludy_finance.recurring_sales_invoice.note',
  'ludy_finance.employee_advance.purpose',
  'ludy_finance.expense_claim.title',
  'ludy_finance.expense_claim_line.description',
  'ludy_projects.roadmap_board.title',
  'ludy_projects.roadmap_board.description',
  'ludy_projects.roadmap_item.public_title',
  'ludy_projects.roadmap_item.public_summary',
  'ludy_projects.roadmap_item.submitter_display_name',
  'ludy_projects.roadmap_signal.account_label',
  'ludy_projects.roadmap_signal.quote_excerpt',
  'ludy_projects.roadmap_announcement.title',
  'ludy_projects.roadmap_announcement.body_md',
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
  'ludy_projects.github_task_link.latest_commit_message',
  'ludy_crm.enrichment_external_proposal.proposed_value',
  'ludy_crm.enrichment_external_proposal.source_label',
  'ludy_social.listening_item.author_name',
  'ludy_social.listening_item.author_handle',
  'ludy_social.listening_item.title',
  'ludy_social.listening_item.body',
  'ludy_social.listening_item.external_url',
  'ludy_social.listening_item.triage_note',
  'ludy_social.listening_item.ai_reason',
  'ludy_social.listening_item.ai_reply_draft',
  'ludy_hr.candidate.notes',
  'ludy_hr.candidate.cv_filename',
  'ludy_hr.interview_scorecard.notes',
  'ludy_hr.job_offer.notes',
  'ludy_hr.record_minutes.summary',
  'ludy_hr.record_minutes.decisions',
  'ludy_hr.record_minutes.action_items',
  'ludy_crm.activity_log.title',
  'ludy_crm.activity_log.attendees',
  'ludy_crm.activity_log.summary',
  'ludy_crm.activity_log.next_step_text',
  'ludy_crm.company_dossier.source_filename',
  'ludy_crm.company_dossier.deck_claims',
  'ludy_crm.company_dossier.public_verified',
  'ludy_crm.company_dossier.unverified_and_questions',
  'ludy_crm.party_profile.target_notes',
  'ludy_crm.party_profile.tags',
  'ludy_crm.party_loyalty.manual_override_reason',
  'ludy_crm.customer_service_pack.name',
  'ludy_crm.customer_service_pack.notes',
  'ludy_crm.gift_card.recipient_label',
  'ludy_crm.gift_card.note',
  'ludy_crm.gift_card.void_reason',
  'ludy_crm.affiliate_partner.note',
  'ludy_crm.affiliate_partner.finance_handoff_note',
  'ludy_crm.customer_feedback.comment',
  'ludy_crm.customer_feedback.display_name',
  'ludy_crm.customer_feedback.recovery_note',
  'ludy_crm.order_return_claim.reason',
  'ludy_crm.order_return_claim.evidence_note',
  'ludy_crm.order_return_claim.resolution_note',
  'ludy_crm.custom_field_definition.name',
  'ludy_crm.custom_field_definition.options',
  'ludy_crm.custom_field_value.text_value',
  'ludy_crm.retainer.title',
  'ludy_crm.retainer.notes',
  'ludy_crm.retainer.cancel_reason',
  'ludy_crm.retainer_cycle.checkin_draft',
  'ludy_crm.pre_meeting_brief.summary',
  'ludy_crm.pre_meeting_brief.points',
  'ludy_crm.pre_meeting_brief.facts',
  'ludy_crm.rep_style_profile.default_sign_off',
  'ludy_crm.rep_mailbox_message.subject',
  'ludy_crm.rep_mailbox_message.snippet',
  'ludy_crm.rep_mailbox_message.body_text',
  'ludy_crm.rep_mailbox_proposal.summary',
  'ludy_crm.rep_mailbox_proposal.proposed_task_title',
  'ludy_ads.ad_style_profile.brand_tagline',
  'ludy_email.subscription.operator_note',
  'ludy_mail.message.to_addresses',
  'ludy_mail.message.cc_addresses',
  'ludy_mail.message.bcc_addresses',
  'ludy_mail.message.reply_to_addresses',
  'ludy_mail.message.subject',
  'ludy_mail.message.body_text',
  'ludy_mail.thread.subject',
  'ludy_mail.thread.snippet',
  'ludy_mail.thread.participants',
  'ludy_mail.thread.ai_summary',
  'ludy_mail.thread.ai_action_items',
  'ludy_mail.message_attachment.filename',
]);
// The meeting text columns the redaction of ludy_meetings.personal_erase would change, left as they are for a short number (#3064).
const SHORT_NUMBER_MEETING_COLUMNS = new Set([
  'ludy_meetings.meeting.title',
  'ludy_meetings.meeting.place',
  'ludy_meetings.transcript_segment.text',
  'ludy_meetings.transcript_segment.speaker_label',
  'ludy_meetings.live_line.text',
  'ludy_meetings.meeting_result.summary',
  'ludy_meetings.meeting_result.decisions',
  'ludy_meetings.action_item.title',
  'ludy_meetings.action_item.who_drafted',
  'ludy_meetings.action_item.when_drafted',
  'ludy_meetings.meeting_note.body',
  'ludy_meetings.meeting_chapter.title',
  'ludy_meetings.meeting_label.label',
]);
// The same for MISA AMIS's refusal text on a pushed voucher (#4015): a short number there may be an amount or an invoice number MISA quoted.
export const MISA_PUSH_REASON_SHORT_NUMBER_REASON =
  "A number of fewer than 10 digits may also be an amount or an invoice number in MISA AMIS's refusal text, so the erasure does not clear it there; check these rows and tell the person, or ask for a longer value";
export const ACTIVITY_SHORT_NUMBER_REASON =
  'A number of fewer than 10 digits may also be an amount or a voucher number in a timeline line or a task, so the erasure does not replace it there; check these rows and tell the person, or ask for a longer value';

// The name an erased party keeps: a party row cannot lose its name, and nothing in the books names it.
export const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';
// What an erasure leaves in a shared note's text where the value was (#1678).
export const ERASED_TEXT_MARK = '[đã xóa]';
// Private items one notice names at most, and so authors (each has one at least); a request that matches more is
// refused, never named in part.
export const PERSONAL_DATA_NOTICE_ITEMS = 1000;
// Why an erasure keeps a private item that mentions the value: no notice named it as it is now (written or changed since
// the last one), or the notice's notification has not reached its author yet or did less than 24 hours ago, so the
// author has not had the time to read it and take their items (ludy_notes.private_erase).
export const UNTOLD_PRIVATE_REASON =
  'A private item whose author was not told at least 24 hours ago (written or changed since the last notice, its notification not sent yet, or sent less than 24 hours ago): send the notice if needed, wait 24 hours, then erase again';

// The owner's notice before an erasure (#1678, ADR-0037 section 5): the authors of private notes and to-dos that mention
// the value are told how many of theirs do, so they know before the erasure deletes them. Nobody but the author reads
// a private item: ludy_notes.private_notice_items answers their ids and authors only, the audit row records the ids
// with the value's keyed notice key (which the erasure checks, ludy_notes.private_erase: it deletes only what a notice
// for the same value named, at its current revision, and only once its author got the notification), and the event
// kernel.personal_data.notified carries the authors and counts, which kernel.notification.dispatch turns into one
// notification each, sent even when the author turned that kind off. The value itself is in neither.
export const personalDataNotify = defineCommand({
  name: 'kernel.personal_data.notify',
  input: zPersonalDataQuery,
  risk: 'R2',
  sideEffect: 'internal',
  access: OWNERS,
  handler: async (ctx, input): Promise<PersonalDataNotice> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới gửi được thông báo này');
    const probe = requireProbe(input.value);
    const { rows } = await sql<{ item_type: string; item_id: string; author_user_id: string; revision: number }>`
      SELECT item_type, item_id, author_user_id, revision FROM ludy_notes.private_notice_items(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx);
    if (rows.length > PERSONAL_DATA_NOTICE_ITEMS) {
      throw new DomainError('PERSONAL_DATA_NOTICE_TOO_MANY', 422, `Có hơn ${PERSONAL_DATA_NOTICE_ITEMS} ghi chú riêng và việc nhắc đến giá trị này; hãy liên hệ hỗ trợ`);
    }
    // Meetings whose text the owner cannot read and that hold the value (#2594): the recorder is told how many of their meetings do, as an author is of private notes. A scan the statement
    // timeout stopped does not stop the notice of the notes: it is left out and recorded as skipped in the audit row, and the erasure then reports those meetings as kept, never as erased.
    const scanned = await meetingScan(ctx.trx, async () =>
      (await sql<{ meeting_id: string; recorder_user_id: string; stamp: string; key: Uint8Array }>`
        SELECT meeting_id, recorder_user_id, stamp::text AS stamp, key FROM ludy_meetings.personal_notice_items(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx)).rows,
    );
    const meetingsSkipped = scanned === null;
    const meetingRows = scanned ?? [];
    if (rows.length + meetingRows.length > PERSONAL_DATA_NOTICE_ITEMS) {
      throw new DomainError('PERSONAL_DATA_NOTICE_TOO_MANY', 422, `Có hơn ${PERSONAL_DATA_NOTICE_ITEMS} mục riêng và cuộc họp nhắc đến giá trị này; hãy liên hệ hỗ trợ`);
    }
    const authors = new Map<string, { authorUserId: string; notes: number; todos: number; meetings: number }>();
    for (const row of rows) {
      const a = authors.get(row.author_user_id) ?? { authorUserId: row.author_user_id, notes: 0, todos: 0, meetings: 0 };
      if (row.item_type === 'note' || row.item_type === 'note_template' || row.item_type === 'note_attachment' || row.item_type === 'notebook') a.notes += 1;
      else a.todos += 1;
      authors.set(row.author_user_id, a);
    }
    for (const row of meetingRows) {
      const a = authors.get(row.recorder_user_id) ?? { authorUserId: row.recorder_user_id, notes: 0, todos: 0, meetings: 0 };
      a.meetings += 1;
      authors.set(row.recorder_user_id, a);
    }
    const named = [...authors.values()];
    const { rows: keys } = await sql<{ key: string }>`SELECT ludy_notes.private_notice_key(${probe.kind}, ${probeValue(probe)}) AS key`.execute(ctx.trx);
    // The authors a notification reaches: members now, but the owner sending it (dispatch leaves out the actor).
    const actor = ctx.actor.userId;
    const members = named.length === 0 ? [] : await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'in', named.map((a) => a.authorUserId))
      .execute();
    const told = members.filter((m) => m.user_id !== actor).length;
    const event =
      named.length > 0 ? await ctx.emit('kernel.personal_data.notified', { authors: named.map((a) => ({ userId: a.authorUserId, notes: a.notes, todos: a.todos, meetings: a.meetings })) }) : null;
    // What the erasure checks: the value's notice key, each item as '<id>:<revision>' (one changed since is not covered),
    // and the event whose notifications prove the authors were told. A keyed hash, ids and counts, never the value or
    // the text.
    const items = (type: string) => rows.filter((r) => r.item_type === type).map((r) => `${r.item_id}:${r.revision}`);
    // The meetings the same way, as '<meeting id>:<stamp of its text>' under the meetings' own key (a hash of the value, as the notes' is): the erasure redacts an unreadable meeting only at
    // the text a notice saw.
    const meetingKey = meetingRows[0]?.key ? Buffer.from(meetingRows[0].key).toString('hex') : null;
    ctx.audit({
      kind: probe.kind,
      key: keys[0]?.key ?? null,
      notes: items('note'),
      note_templates: items('note_template'),
      note_attachments: items('note_attachment'),
      notebooks: items('notebook'),
      todos: items('todo'),
      todo_lists: items('todo_list'),
      todo_filters: items('todo_filter'),
      meeting_key: meetingKey,
      meetings: meetingRows.map((m) => `${m.meeting_id}:${m.stamp}`),
      meetings_skipped: meetingsSkipped,
      authors: named.length,
      told,
      event,
    });
    return { authors: named, told };
  },
});

// The erase command (#923): an owner erases a person's data on their request, identified by the same value the finder
// takes. R3: it cannot be undone, so it needs a fresh second factor. In the command's transaction it clears
// (`erase` in the registry):
// - on every party the value matches (by email, phone or tax code): its email, phone and address; a party that no
//   recorded invoice, voucher or journal line names also loses its tax code and its name (a placeholder);
// - the sender of forwarded mails and the recipient of mails Ludy sent (the keyed hash stays, so a suppression holds);
// - the org's contact email;
// - the visitor's name, email, phone and note on bookings from a public booking page;
// - the address in Social report schedules (a schedule left with nobody to mail is deleted);
// - every mention of the value in shared notes (edited out, the note stays), and the private notes and to-dos that
//   mention it and that an earlier notice told their authors about (deleted whole, unread; #1678, ADR-0037 section 5);
// - the value wherever an activity line (#1948) or a task's title or description (#1961) quotes it, replaced inside the
//   text; a number under 10 digits is left there and listed (it may be an amount or a voucher number).
// What the law or an append-only record keeps (the names and tax codes of parties in the books and of the legal entities
// the org keeps books for, #1312, cash vouchers, the tax portal's lists, invites, review feedback, task comments and the
// descriptions of journal entries and vouchers that quote the value, #1948, bank statement lines and journal line
// memos, #1961, and the original files of posted invoices naming the party, under their retention hold, #1009) is left
// as it is and listed with its reason.
// The audit row holds counts only, never the value or the rows.
export const personalDataErase = defineCommand({
  name: 'kernel.personal_data.erase',
  input: zPersonalDataQuery,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: OWNERS,
  handler: async (ctx, input): Promise<PersonalDataErasure> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xóa được dữ liệu cá nhân');
    const probe = requireProbe(input.value);
    const erased = new Map<string, number>();
    const add = (column: string, rows: number) => {
      if (rows > 0) erased.set(column, (erased.get(column) ?? 0) + rows);
    };
    const match = (kind: PersonalDataKind, column: string) => columnMatch(kind, probe, sql.ref(column));
    const never = sql<boolean>`false`;

    // Acquire the single bounded org party-erasure barrier BEFORE holding any row lock so multi-row party
    // FOR SHARE readers (crm.dy_bundle.stage / crm.mcp.dy_bundle_stage / crm.dy_bundle.approve) and deleteThreads
    // cannot invert against post-initial party updates (company unlink, profile redaction, extraCp backfill, pass-2 email match).
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${dyBundlePartyEraseAdvisoryKey(ctx.orgId)}, 0))`.execute(ctx.trx);

    // Parties the value identifies, and whether the books name them.
    const partyMatch = sql<boolean>`(${match('email', 'p.email') ?? never} OR ${match('phone', 'p.phone') ?? never} OR ${match('tax_code', 'p.tax_code') ?? never})`;
    // Tax-code lookup cache (#4988, TC1): delete rows matching the probed tax code OR belonging to a party matched by this erasure (before party.tax_code is cleared below).
    const taxLookupMatch = match('tax_code', 'c.tax_code');
    const { rows: erasedTaxLookupCache } = await sql<{ name: boolean; address: boolean }>`
      DELETE FROM ludy_kernel.tax_lookup_cache c
       WHERE c.org_id = ${ctx.orgId}::uuid
         AND (
           ${taxLookupMatch ?? never}
           OR c.tax_code IN (
             SELECT p.tax_code
               FROM ludy_kernel.party p
              WHERE p.org_id = ${ctx.orgId}::uuid
                AND ${partyMatch}
                AND p.tax_code IS NOT NULL
           )
         )
       RETURNING c.name IS NOT NULL AS name, c.address IS NOT NULL AS address`.execute(ctx.trx);
    add('ludy_kernel.tax_lookup_cache.tax_code', erasedTaxLookupCache.length);
    add('ludy_kernel.tax_lookup_cache.name', erasedTaxLookupCache.filter((r) => r.name).length);
    add('ludy_kernel.tax_lookup_cache.address', erasedTaxLookupCache.filter((r) => r.address).length);
    type MatchedPartyRow = {
      id: string;
      email: boolean;
      phone: boolean;
      address: boolean;
      job_title: boolean;
      website: boolean;
      tax_code: boolean;
      company: boolean;
      documented: boolean;
    };
    const queryMatchingParties = async (excludeIds: string[], onlyIds?: string[]): Promise<MatchedPartyRow[]> => {
      const excludeClause = excludeIds.length > 0 ? sql`AND p.id <> ALL(${excludeIds}::uuid[])` : sql``;
      const onlyClause = onlyIds ? sql`AND p.id = ANY(${onlyIds}::uuid[])` : sql``;
      const { rows } = await sql<MatchedPartyRow>`
        SELECT p.id, p.email IS NOT NULL AS email, p.phone IS NOT NULL AS phone, p.address IS NOT NULL AS address,
               p.job_title IS NOT NULL AS job_title, p.website IS NOT NULL AS website,
               p.tax_code IS NOT NULL AS tax_code, p.company_id IS NOT NULL AS company,
               (EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = p.org_id AND d.party_id = p.id)
                OR EXISTS (SELECT 1 FROM ludy_finance.cash_voucher v WHERE v.org_id = p.org_id AND v.party_id = p.id)
                OR EXISTS (SELECT 1 FROM ludy_finance.journal_line l WHERE l.org_id = p.org_id AND l.party_id = p.id)) AS documented
          FROM ludy_kernel.party p
         WHERE p.org_id = ${ctx.orgId}::uuid AND ${partyMatch} ${excludeClause} ${onlyClause}
         ORDER BY p.id ASC
         -- personalDataErase never changes party PK (org_id, id) or deletes party rows; FOR NO KEY UPDATE blocks concurrent party edits without conflicting with FK FOR KEY SHARE inserts (e.g. notes.link.add -> private_erase).
         FOR NO KEY UPDATE OF p`.execute(ctx.trx);
      return rows;
    };
    let keptParties = 0;
    const forgottenPartyIds: string[] = [];
    // Parties matched only by a contact point whose name this erasure replaced (the person-party with nothing else the books or the record keep).
    const forgottenCpPartyIds: string[] = [];
    // Persons matched only by a contact point that a document of the books names and that have nothing else left (as for a forgotten one): kept (the books keep their name), but their bookings' guest fields are not the books' to keep.
    const documentedCpPartyIds: string[] = [];
    const documentedPartyIds: string[] = [];
    const parties: MatchedPartyRow[] = [];
    const partyIdList: string[] = [];
    const erasePartyBatch = async (batch: MatchedPartyRow[]): Promise<void> => {
      if (batch.length === 0) return;
      for (const party of batch) {
        const forget = !party.documented;
        if (forget) forgottenPartyIds.push(party.id);
        else documentedPartyIds.push(party.id);
        await ctx.trx
          .updateTable('ludy_kernel.party')
          .set((eb) => ({
            email: null,
            email_trust: null,
            email_source_conversation_id: null,
            phone: null,
            phone_trust: null,
            phone_source_conversation_id: null,
            address: null,
            job_title: null,
            website: null,
            // The company a person works at (#2438) is a fact about the person, not a line of the books: it goes with the contact details, for a party the books name
            // (which keeps its name and tax code) as for one they do not (which loses its name too).
            company_id: null,
            erased_at: ctx.now,
            ...(forget ? { tax_code: null, name: ERASED_PARTY_NAME } : {}),
            version: eb('version', '+', 1),
            updated_at: ctx.now,
          }))
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', party.id)
          .execute();
        // The people who worked at a forgotten company are not left pointing at the placeholder name.
        if (forget) {
          // The matched parties count their own link in the loop; the others are counted here.
          const unlinked = await ctx.trx
            .updateTable('ludy_kernel.party')
            .set((eb) => ({ company_id: null, version: eb('version', '+', 1), updated_at: ctx.now }))
            .where('org_id', '=', ctx.orgId)
            .where('company_id', '=', party.id)
            .$if(partyIdList.length > 0, (qb) => qb.where('id', 'not in', partyIdList))
            .executeTakeFirst();
          add('ludy_kernel.party.company_id', Number(unlinked.numUpdatedRows));
        }
        add('ludy_kernel.party.email', Number(party.email));
        add('ludy_kernel.party.phone', Number(party.phone));
        add('ludy_kernel.party.address', Number(party.address));
        add('ludy_kernel.party.job_title', Number(party.job_title));
        add('ludy_kernel.party.website', Number(party.website));
        add('ludy_kernel.party.company_id', Number(party.company));
        if (forget) {
          add('ludy_kernel.party.name', 1);
          add('ludy_kernel.party.tax_code', Number(party.tax_code));
        } else {
          keptParties += 1;
        }
      }
      const batchIds = batch.map((p) => p.id);
      // The learned bank-line rules of those parties (#2402): the keyed hash of a payer's name in a statement line points at the
      // person, and a party the books keep (a voucher names it) is never deleted, so the cascade never reaches them. They go,
      // documented or not; the vouchers they were learned from stay as the books keep them.
      const { rows: rules } = await sql<{ id: string; had_mask: boolean }>`
        DELETE FROM ludy_finance.bank_party_rule
         WHERE org_id = ${ctx.orgId}::uuid AND party_id = ANY(${batchIds}::uuid[])
         RETURNING id, account_mask IS NOT NULL AS had_mask`.execute(ctx.trx);
      add('ludy_finance.bank_party_rule.key_hash', rules.length);
      add('ludy_finance.bank_party_rule.account_mask', rules.filter((r) => r.had_mask).length);
      // The name matches of those parties (#4124): a proposal holds the name of a catalogue entry that was found because it is the party's name, and a confirmation says the entry is that party. They go whole, documented
      // party or not (the next check proposes again for a party the books still carry). A name is never a probe, so this is where the proposal's name is erased: with the party it belongs to. The checks are locked first and
      // the waiting ones moved on, as for a tax code above, so a job that read the party's name before this erasure cannot put the proposal back.
      await sql`SELECT 1 FROM ludy_finance.misa_amis_match_check WHERE org_id = ${ctx.orgId}::uuid FOR UPDATE`.execute(ctx.trx);
      const { rows: nameMatches } = await sql<{ proposal: boolean }>`
        DELETE FROM ludy_finance.misa_amis_match
         WHERE org_id = ${ctx.orgId}::uuid AND kind = 'party_name' AND match_key = ANY(${batchIds}::text[])
         RETURNING candidate_name IS NOT NULL AS proposal`.execute(ctx.trx);
      add('ludy_finance.misa_amis_match.candidate_name', nameMatches.filter((r) => r.proposal).length);
      // Always, not only when a row went: a job may have read the party's name and not yet recorded a proposal for it, and that proposal is exactly what must not land after this erasure.
      await sql`UPDATE ludy_finance.misa_amis_match_check SET requested_at = pg_catalog.clock_timestamp() WHERE org_id = ${ctx.orgId}::uuid AND state = 'requested'`.execute(ctx.trx);
    };
    const initialParties = await queryMatchingParties([]);
    parties.push(...initialParties);
    partyIdList.push(...initialParties.map((p) => p.id));
    await erasePartyBatch(initialParties);
    // The learned rule of a counterparty ACCOUNT NUMBER (#2484): an erasure by the number itself (a probe of 8 to 20 digits, the finder's own gate) removes the rules that point it at a party, even when
    // no party matched the probe. The rule holds only the keyed hash of "<version>:<digits>", built here by the same function the learner uses (kernel-contract), so no digits are read back, compared in
    // SQL or written to the audit trail. An owner's context always carries the whole-org le_scope (enter_context gives owner and admin '*'), so no rule of an entity is hidden from this delete.
    if (probe.kind === 'digits') {
      const { rows: accountRules } = await sql<{ id: string; had_mask: boolean }>`
        DELETE FROM ludy_finance.bank_party_rule
         WHERE org_id = ${ctx.orgId}::uuid AND kind = 'account'
           AND key_hash = ludy_finance.bank_party_rule_hash('account', ${bankAccountRuleKey(probe.digits)})
         RETURNING id, account_mask IS NOT NULL AS had_mask`.execute(ctx.trx);
      add('ludy_finance.bank_party_rule.key_hash', accountRules.length);
      add('ludy_finance.bank_party_rule.account_mask', accountRules.filter((r) => r.had_mask).length);
    }

    // Contact points and email consent ledger (ADR-0017, #542): erase matching contact points (matched by email probe or erased party),
    // revoke pending opt-in tokens, append an erasure opt-out event to unsubscribe live subscriptions, and record a non-liftable
    // 'erasure' hash in mail_suppression so the address stays suppressed after the value is cleared.
    const phoneCpMatch = probe.kind === 'digits' ? match('phone', 'value_norm') : null;
    type MatchedContactPointRow = { id: string; party_id: string; kind: string; value_norm: string | null };
    // Parties of matched contact points are locked (party -> contact_point, the order every party writer uses) even when they keep
    // other data, so a concurrent enrichment apply or proposal staging that locks the party first cannot restore or stage the erased
    // value against a contact point this erasure is clearing (#9548).
    const lockedCpPartyIds = new Set<string>();
    const lockContactPointParties = async (pids: Iterable<string>): Promise<void> => {
      const toLock = [...new Set(pids)].filter((pid) => !lockedCpPartyIds.has(pid) && !partyIdList.includes(pid)).sort();
      if (toLock.length === 0) return;
      await sql`
        SELECT p.id
          FROM ludy_kernel.party p
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.id = ANY(${toLock}::uuid[])
         ORDER BY p.id ASC
           FOR NO KEY UPDATE OF p`.execute(ctx.trx);
      for (const pid of toLock) lockedCpPartyIds.add(pid);
      // If a concurrent enrichment apply committed the erased email/phone onto one of these newly locked parties right before we
      // acquired the lock, re-check only those already-locked rows and erase them in the same transaction.
      const newlyMatched = await queryMatchingParties(partyIdList, toLock);
      if (newlyMatched.length > 0) {
        parties.push(...newlyMatched);
        partyIdList.push(...newlyMatched.map((p) => p.id));
        await erasePartyBatch(newlyMatched);
      }
    };
    const matchingContactPointsQuery = (matchedPartyIds: string[], excludeCpIds: string[]) =>
      ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .where('org_id', '=', ctx.orgId)
        .where('erased_at', 'is', null)
        .$if(excludeCpIds.length > 0, (qb) => qb.where('id', 'not in', excludeCpIds))
        .where((eb) => {
          const ors = [];
          if (probe.kind === 'email') {
            ors.push(eb.and([eb('kind', '=', 'email'), eb(sql<string>`pg_catalog.lower(value_norm)`, '=', probe.email)]));
          }
          if (phoneCpMatch) {
            ors.push(eb.and([eb('kind', '=', 'phone'), phoneCpMatch]));
          }
          if (matchedPartyIds.length > 0) {
            ors.push(eb('party_id', 'in', matchedPartyIds));
          }
          return eb.or(ors);
        });
    const queryMatchingContactPoints = async (
      matchedPartyIds: string[],
      excludeCpIds: string[],
    ): Promise<MatchedContactPointRow[]> => {
      if (probe.kind !== 'email' && phoneCpMatch === null && matchedPartyIds.length === 0) return [];
      const candidates = await matchingContactPointsQuery(matchedPartyIds, excludeCpIds).select('party_id').execute();
      await lockContactPointParties(candidates.map((c) => c.party_id));
      const rows = await matchingContactPointsQuery(matchedPartyIds, excludeCpIds)
        .select(['id', 'party_id', 'kind', 'value_norm'])
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
      // A contact point inserted between the two reads: its party is locked now (rare, out of the usual order).
      await lockContactPointParties(rows.map((c) => c.party_id));
      return rows;
    };
    const contactPoints = await queryMatchingContactPoints(partyIdList, []);
    const suppressionHashes = new Map<string, string>();
    const lockedSuppressionBuckets = new Set<number>();
    const lockSuppressionBucketsFor = async (addrs: Iterable<string>): Promise<void> => {
      const newBuckets = new Set<number>();
      for (const addr of addrs) {
        let toHash = suppressionHashes.get(addr);
        if (!toHash) {
          toHash = await mailAddressHash(ctx, addr);
          suppressionHashes.set(addr, toHash);
        }
        const bucket = Number.parseInt(toHash.slice(0, 2), 16) & 31;
        if (!lockedSuppressionBuckets.has(bucket)) newBuckets.add(bucket);
      }
      // An email probe re-queries after this lock (pass 2) and may find rows whose addresses fall in lower buckets than the ones held.
      // Taking those later would break the ascending order every other writer uses (email.import.commit locks its buckets ascending),
      // so two transactions could wait on each other. Take all 32 buckets once, in order, so pass 2 never needs a new lock (#6399).
      if (probe.kind === 'email') {
        for (let b = 0; b < 32; b += 1) {
          if (!lockedSuppressionBuckets.has(b)) newBuckets.add(b);
        }
      }
      const sortedBuckets = [...newBuckets].sort((a, b) => a - b);
      if (sortedBuckets.length === 0) return;
      // Acquire shared 32-bucket mail_suppression advisory locks after party/contact_point locks, matching email.import.commit.
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended('ludy_kernel.mail_suppression:' || ${ctx.orgId} || ':b' || u.b::text, 0)
        )
        FROM pg_catalog.unnest(${sortedBuckets}::int[]) WITH ORDINALITY AS u(b, ord)
        ORDER BY u.ord ASC
      `.execute(ctx.trx);
      for (const b of sortedBuckets) lockedSuppressionBuckets.add(b);
    };
    const collectEmailsFromCps = (cps: MatchedContactPointRow[]): string[] => {
      const out: string[] = [];
      for (const cp of cps) {
        if (cp.kind === 'email' && cp.value_norm) {
          const norm = cp.value_norm.trim().toLowerCase();
          if (norm) out.push(norm);
        }
      }
      return out;
    };
    const initialEmails = [...(probe.kind === 'email' ? [probe.email] : []), ...collectEmailsFromCps(contactPoints)];
    await lockSuppressionBucketsFor(initialEmails);
    if (probe.kind === 'email') {
      // If a concurrent brand-new import/signup committed right before releasing the bucket lock, erase its newly created rows too.
      const extraParties = await queryMatchingParties(partyIdList);
      if (extraParties.length > 0) {
        parties.push(...extraParties);
        partyIdList.push(...extraParties.map((p) => p.id));
        await erasePartyBatch(extraParties);
      }
      const extraCps = await queryMatchingContactPoints(
        partyIdList,
        contactPoints.map((c) => c.id),
      );
      if (extraCps.length > 0) {
        contactPoints.push(...extraCps);
        await lockSuppressionBucketsFor(collectEmailsFromCps(extraCps));
      }
    }
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    for (const toHash of [...new Set(suppressionHashes.values())].sort()) {
      await ctx.trx
        .updateTable('ludy_kernel.mail_suppression')
        .set({ lifted_at: ctx.now, lifted_by: actorUserId, lift_reason: 'superseded_by_erasure' })
        .where('org_id', '=', ctx.orgId)
        .where('to_hash', '=', toHash)
        .where('scope', '=', 'marketing')
        .where('lifted_at', 'is', null)
        .where('reason', '!=', 'erasure')
        .execute();
      await ctx.trx
        .insertInto('ludy_kernel.mail_suppression')
        .values({ org_id: ctx.orgId, to_hash: toHash, scope: 'marketing', reason: 'erasure', created_by: actorUserId })
        .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
        .execute();
    }
    const shortNumber = probe.kind === 'digits' && probe.digits.length < ACTIVITY_REDACT_MIN_DIGITS;
    if (!shortNumber) {
      const jtMatch = freeTextMatch(probe, sql.ref('p.job_title'));
      const wsMatch = freeTextMatch(probe, sql.ref('p.website'));
      const { rows: clearedProfileRows } = await sql<{ job_title: boolean; website: boolean }>`
        UPDATE ludy_kernel.party p
           SET job_title = CASE WHEN p.job_title IS NOT NULL AND ${jtMatch} THEN NULL ELSE p.job_title END,
               website = CASE WHEN p.website IS NOT NULL AND ${wsMatch} THEN NULL ELSE p.website END,
               version = p.version + 1,
               updated_at = ${ctx.now}
          FROM ludy_kernel.party o
         WHERE o.org_id = p.org_id
           AND o.id = p.id
           AND p.org_id = ${ctx.orgId}::uuid
           AND ((p.job_title IS NOT NULL AND ${jtMatch}) OR (p.website IS NOT NULL AND ${wsMatch}))
         RETURNING (o.job_title IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.job_title'))}) AS job_title,
                   (o.website IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.website'))}) AS website`.execute(ctx.trx);
      add('ludy_kernel.party.job_title', clearedProfileRows.filter((r) => r.job_title).length);
      add('ludy_kernel.party.website', clearedProfileRows.filter((r) => r.website).length);
    }
    let clearedEmailSubNotes = 0;
    if (contactPoints.length > 0) {
      const cpIds = contactPoints.map((cp) => cp.id);
      await sql`SELECT ludy_email.personal_data_erase_opt_in_tokens(${cpIds}::uuid[])`.execute(ctx.trx);
      await sql`SELECT ludy_email.personal_data_erase_unsubscribe_revocations(${cpIds}::uuid[])`.execute(ctx.trx);
      const liveSubs = await ctx.trx
        .selectFrom('ludy_email.subscription')
        .select(['id', 'contact_point_id', 'topic_id'])
        .where('org_id', '=', ctx.orgId)
        .where('contact_point_id', 'in', cpIds)
        .where('status', '!=', 'unsubscribed')
        .orderBy('id')
        .forUpdate()
        .execute();
      for (const sub of liveSubs) {
        const eventRow = await ctx.trx
          .insertInto('ludy_email.consent_event')
          .values({
            org_id: ctx.orgId,
            contact_point_id: sub.contact_point_id,
            topic_id: sub.topic_id,
            action: 'opt_out',
            basis: 'erasure',
            source: 'erasure:pdpl',
            evidence: JSON.stringify({ erasedAt: ctx.now.toISOString() }),
            occurred_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ctx.trx
          .updateTable('ludy_email.subscription')
          .set({ status: 'unsubscribed', latest_event_id: eventRow.id, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', sub.id)
          .execute();
      }
      const clearedCpResult = await sql`
        UPDATE ludy_email.subscription
           SET operator_note = NULL, updated_at = ${ctx.now}
         WHERE org_id = ${ctx.orgId}::uuid
           AND contact_point_id = ANY(${cpIds}::uuid[])
           AND operator_note IS NOT NULL`.execute(ctx.trx);
      clearedEmailSubNotes += Number(clearedCpResult.numAffectedRows ?? 0);
      await ctx.trx
        .deleteFrom('ludy_email.journey_enrollment')
        .where('org_id', '=', ctx.orgId)
        .where('contact_point_id', 'in', cpIds)
        .execute();
      await ctx.trx
        .deleteFrom('ludy_email.sequence_enrollment')
        .where('org_id', '=', ctx.orgId)
        .where('contact_point_id', 'in', cpIds)
        .execute();
      await ctx.trx
        .updateTable('ludy_kernel.contact_point')
        .set({ value_norm: null, verified_at: null, erased_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', cpIds)
        .execute();
      add('ludy_kernel.contact_point.value_norm', cpIds.length);
      const extraCpPartyIds = [...new Set(contactPoints.map((c) => c.party_id))].filter((pid) => !partyIdList.includes(pid));
      if (extraCpPartyIds.length > 0) {
        const { rows: erasedCpParties } = await sql<{ id: string }>`
          UPDATE ludy_kernel.party p
             SET name = ${ERASED_PARTY_NAME}, erased_at = ${ctx.now}, updated_at = ${ctx.now}
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${extraCpPartyIds}::uuid[])
             AND p.kind = 'person'
             AND p.email IS NULL
             AND p.phone IS NULL
             AND p.address IS NULL
             AND p.tax_code IS NULL
             AND p.job_title IS NULL
             AND p.website IS NULL
             AND p.name <> ${ERASED_PARTY_NAME}
             AND NOT EXISTS (
               SELECT 1 FROM ludy_kernel.contact_point cp
                WHERE cp.org_id = p.org_id AND cp.party_id = p.id AND cp.erased_at IS NULL
             )
             AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = p.org_id AND d.party_id = p.id)
             AND NOT EXISTS (SELECT 1 FROM ludy_finance.cash_voucher v WHERE v.org_id = p.org_id AND v.party_id = p.id)
             AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_line l WHERE l.org_id = p.org_id AND l.party_id = p.id)
           RETURNING p.id`.execute(ctx.trx);
        add('ludy_kernel.party.name', erasedCpParties.length);
        forgottenCpPartyIds.push(...erasedCpParties.map((p) => p.id));
        const { rows: namedCpParties } = await sql<{ id: string }>`
          SELECT p.id FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${extraCpPartyIds}::uuid[])
             AND p.kind = 'person'
             AND p.email IS NULL
             AND p.phone IS NULL
             AND p.address IS NULL
             AND p.tax_code IS NULL
             AND p.job_title IS NULL
             AND p.website IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM ludy_kernel.contact_point cp
                WHERE cp.org_id = p.org_id AND cp.party_id = p.id AND cp.erased_at IS NULL
             )
             AND (EXISTS (SELECT 1 FROM ludy_finance.purchase_document d WHERE d.org_id = p.org_id AND d.party_id = p.id)
                  OR EXISTS (SELECT 1 FROM ludy_finance.cash_voucher v WHERE v.org_id = p.org_id AND v.party_id = p.id)
                  OR EXISTS (SELECT 1 FROM ludy_finance.journal_line l WHERE l.org_id = p.org_id AND l.party_id = p.id))`.execute(ctx.trx);
        documentedCpPartyIds.push(...namedCpParties.map((p) => p.id));
      }
    }
    const clearedMentionCount = shortNumber
      ? 0
      : Number(
          (
            await sql`
              UPDATE ludy_email.subscription
                 SET operator_note = NULL, updated_at = ${ctx.now}
               WHERE org_id = ${ctx.orgId}::uuid
                 AND operator_note IS NOT NULL
                 AND ${freeTextMatch(probe, sql.ref('operator_note'))}`.execute(ctx.trx)
          ).numAffectedRows ?? 0,
        );
    add('ludy_email.subscription.operator_note', clearedEmailSubNotes + clearedMentionCount);
    // A deal signal's account label names the contact of its deal: it goes with a contact forgotten through its contact point too (its name is replaced there as well).
    const forgottenSignalPartyIds = [...new Set([...forgottenPartyIds, ...forgottenCpPartyIds])];
    if (forgottenSignalPartyIds.length > 0) {
      const { rows: clearedDealSignals } = await sql<{ id: string; had_label: boolean }>`
        UPDATE ludy_projects.roadmap_signal s
           SET account_label = NULL,
               source_party_id = CASE WHEN s.source_party_id = ANY(${forgottenSignalPartyIds}::uuid[]) THEN NULL ELSE s.source_party_id END,
               updated_at = ${ctx.now}
          FROM ludy_projects.roadmap_signal o
         WHERE o.org_id = s.org_id
           AND o.id = s.id
           AND s.org_id = ${ctx.orgId}::uuid
           AND (s.account_label IS NOT NULL OR s.source_party_id = ANY(${forgottenSignalPartyIds}::uuid[]))
           AND (
             s.source_party_id = ANY(${forgottenSignalPartyIds}::uuid[])
             OR (
               s.source_type = 'crm.deal'
               AND EXISTS (
                 SELECT 1
                   FROM ludy_crm.deal d
                  WHERE d.org_id = s.org_id
                    AND d.id = s.source_id
                    AND d.party_id = ANY(${forgottenSignalPartyIds}::uuid[])
               )
             )
           )
         RETURNING s.id, (o.account_label IS NOT NULL) AS had_label`.execute(ctx.trx);
      add('ludy_projects.roadmap_signal.account_label', clearedDealSignals.filter((r) => r.had_label).length);
      if (clearedDealSignals.length > 0) {
        const clearedIds = clearedDealSignals.map((r) => r.id);
        const nullLabels = clearedDealSignals.map(() => null);
        await sql`
          SELECT ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(
            ${clearedIds}::text[],
            ${nullLabels}::text[],
            ${nullLabels}::text[],
            false
          )`.execute(ctx.trx);
      }
    }

    // Bookings the visitor made on a public booking page (#1318), matched by their email or phone: the visitor's name,
    // email, phone and note all go (the booking keeps its time and its link to the calendar event).
    // A booking linked to a contact this erasure reached also loses the guest's fields when its own email and phone do not match the probe: the link is the proof it is that contact's. The contacts are every
    // party the value matched (forgotten, or kept because a document of the books names it) and those found only through a contact point that were forgotten or are named by a document. The books keep a
    // party's name and tax code (Accounting Law 88/2015, Art. 41) on the party record and on their documents; a booking is not a document, so its guest name, email, phone and note are not kept with them.
    // Only a party of kind person is a data subject (PDPL) and a company's bookings usually carry other people's details (its staff), so a company matched by the value keeps its bookings' guests (the booking's own email or phone still matches by the first two terms).
    // A contact the record keeps for another reason (a contact left with another live contact point) is not reached either, so its bookings keep their guests.
    const linkedPartyIds = [...new Set([...partyIdList, ...forgottenCpPartyIds, ...documentedCpPartyIds])];
    const bookingMatch = sql<boolean>`(${match('email', 'b.email') ?? never} OR ${match('phone', 'b.phone') ?? never}${linkedPartyIds.length > 0 ? sql` OR b.party_id IN (SELECT lp.id FROM ludy_kernel.party lp WHERE lp.org_id = b.org_id AND lp.id = ANY(${linkedPartyIds}::uuid[]) AND lp.kind = 'person')` : sql``})`;
    const { rows: bookings } = await sql<{ id: string; visitor_name: boolean; email: boolean; phone: boolean; note: boolean; prep_summary: boolean; prep_points: boolean }>`
      UPDATE ludy_crm.booking b SET visitor_name = NULL, email = NULL, phone = NULL, note = NULL, prep_summary = NULL, prep_points = NULL, prep_state = CASE WHEN b.prep_state = 'ai' THEN 'plain' ELSE b.prep_state END
        FROM ludy_crm.booking o
       WHERE o.org_id = b.org_id AND o.id = b.id AND b.org_id = ${ctx.orgId}::uuid AND ${bookingMatch}
       RETURNING b.id, o.visitor_name IS NOT NULL AS visitor_name, o.email IS NOT NULL AS email, o.phone IS NOT NULL AS phone,
                 o.note IS NOT NULL AS note, o.prep_summary IS NOT NULL AS prep_summary, o.prep_points IS NOT NULL AS prep_points`.execute(ctx.trx);
    for (const b of bookings) {
      add('ludy_crm.booking.visitor_name', Number(b.visitor_name));
      add('ludy_crm.booking.email', Number(b.email));
      add('ludy_crm.booking.phone', Number(b.phone));
      add('ludy_crm.booking.note', Number(b.note));
      add('ludy_crm.booking.prep_summary', Number(b.prep_summary));
      add('ludy_crm.booking.prep_points', Number(b.prep_points));
    }
    // Group session registrations (#12628, Wave H2): clear visitor fields, revoke public self-status token hash,
    // and cancel erased waitlisted rows so they cannot block open seats for new public registrants.
    const groupRegMatch = sql<boolean>`(${match('email', 'r.email') ?? never} OR ${match('phone', 'r.phone') ?? never}${linkedPartyIds.length > 0 ? sql` OR r.party_id IN (SELECT lp.id FROM ludy_kernel.party lp WHERE lp.org_id = r.org_id AND lp.id = ANY(${linkedPartyIds}::uuid[]) AND lp.kind = 'person')` : sql``})`;
    const { rows: groupRegs } = await sql<{ id: string; visitor_name: boolean; email: boolean; phone: boolean; note: boolean }>`
      UPDATE ludy_crm.group_session_registration r
         SET visitor_name = NULL,
             email = NULL,
             phone = NULL,
             note = NULL,
             request_token_sha256 = NULL,
             status = CASE WHEN r.status = 'waitlisted' THEN 'cancelled' ELSE r.status END,
             waitlist_position = CASE WHEN r.status = 'waitlisted' THEN NULL ELSE r.waitlist_position END,
             cancelled_at = CASE WHEN r.status = 'waitlisted' THEN COALESCE(r.cancelled_at, ${ctx.now}) ELSE r.cancelled_at END,
             cancel_reason = CASE WHEN r.status = 'waitlisted' THEN 'erased' ELSE r.cancel_reason END,
             updated_at = ${ctx.now}
        FROM ludy_crm.group_session_registration o
       WHERE o.org_id = r.org_id
         AND o.id = r.id
         AND r.org_id = ${ctx.orgId}::uuid
         AND ${groupRegMatch}
         AND (r.visitor_name IS NOT NULL OR r.email IS NOT NULL OR r.phone IS NOT NULL OR r.note IS NOT NULL OR r.request_token_sha256 IS NOT NULL OR r.status = 'waitlisted')
       RETURNING r.id,
                 o.visitor_name IS NOT NULL AS visitor_name,
                 o.email IS NOT NULL AS email,
                 o.phone IS NOT NULL AS phone,
                 o.note IS NOT NULL AS note`.execute(ctx.trx);
    for (const gr of groupRegs) {
      add('ludy_crm.group_session_registration.visitor_name', Number(gr.visitor_name));
      add('ludy_crm.group_session_registration.email', Number(gr.email));
      add('ludy_crm.group_session_registration.phone', Number(gr.phone));
      add('ludy_crm.group_session_registration.note', Number(gr.note));
    }
    if (groupRegs.length > 0) {
      // Scrub queued/sent waitlist-offer mail payload, subject, and recipient address for erased registrations (#12628).
      const { rows: clearedWaitlistMails } = await sql<{
        had_payload: boolean;
        had_subject: boolean;
        had_to_address: boolean;
      }>`
        UPDATE ludy_kernel.mail_message m
           SET payload = NULL,
               subject = NULL,
               to_address = NULL
          FROM ludy_kernel.mail_message o
         WHERE o.org_id = m.org_id
           AND o.id = m.id
           AND m.org_id = ${ctx.orgId}::uuid
           AND m.source = 'crm.group_session.send_waitlist_offer'
           AND m.source_id = ANY(${groupRegs.map((gr) => gr.id)}::uuid[])
           AND (m.payload IS NOT NULL OR m.subject IS NOT NULL OR m.to_address IS NOT NULL)
        RETURNING o.payload IS NOT NULL AS had_payload,
                  o.subject IS NOT NULL AS had_subject,
                  o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
      add('ludy_kernel.mail_message.payload', clearedWaitlistMails.filter((m) => m.had_payload).length);
      add('ludy_kernel.mail_message.subject', clearedWaitlistMails.filter((m) => m.had_subject).length);
      add('ludy_kernel.mail_message.to_address', clearedWaitlistMails.filter((m) => m.had_to_address).length);
    }
    // CRM Target Account, Contact Lifecycle Stage notes, tags & birthday (#9551 Slice 2, #11198, #12846): clear notes, tags, and birthday on erased person parties across canonical merge cluster.
    if (linkedPartyIds.length > 0) {
      const { rows: clearedPersonProfiles } = await sql<{
        had_notes: boolean;
        had_tags: boolean;
        had_birth_month: boolean;
        had_birth_day: boolean;
        had_birth_year: boolean;
      }>`
        UPDATE ludy_crm.party_profile pp
           SET target_notes = NULL,
               tags = '{}'::text[],
               birth_month = NULL,
               birth_day = NULL,
               birth_year = NULL,
               updated_at = ${ctx.now}
          FROM ludy_crm.party_profile o
         WHERE o.org_id = pp.org_id
           AND o.id = pp.id
           AND pp.org_id = ${ctx.orgId}::uuid
           AND (
             pp.target_notes IS NOT NULL
             OR pg_catalog.cardinality(pp.tags) > 0
             OR pp.birth_month IS NOT NULL
             OR pp.birth_day IS NOT NULL
             OR pp.birth_year IS NOT NULL
           )
           AND pp.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = pp.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = pp.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )
         RETURNING (o.target_notes IS NOT NULL) AS had_notes,
                   (pg_catalog.cardinality(o.tags) > 0) AS had_tags,
                   (o.birth_month IS NOT NULL) AS had_birth_month,
                   (o.birth_day IS NOT NULL) AS had_birth_day,
                   (o.birth_year IS NOT NULL) AS had_birth_year`.execute(ctx.trx);
      add('ludy_crm.party_profile.target_notes', clearedPersonProfiles.filter((r) => r.had_notes).length);
      add('ludy_crm.party_profile.tags', clearedPersonProfiles.filter((r) => r.had_tags).length);
      add('ludy_crm.party_profile.birth_month', clearedPersonProfiles.filter((r) => r.had_birth_month).length);
      add('ludy_crm.party_profile.birth_day', clearedPersonProfiles.filter((r) => r.had_birth_day).length);
      add('ludy_crm.party_profile.birth_year', clearedPersonProfiles.filter((r) => r.had_birth_year).length);
      // Customer birthday lifecycle reminders (#12846, Wave I2): scrub birthday due_on and cycle_key across the erased person's canonical merge cluster.
      const { rows: clearedBirthdayReminders } = await sql<{ id: string; had_due_on: boolean }>`
        UPDATE ludy_crm.lifecycle_reminder lr
           SET due_on = NULL,
               cycle_key = 'erased:' || lr.id::text,
               updated_at = ${ctx.now}
          FROM ludy_crm.lifecycle_reminder o
         WHERE o.org_id = lr.org_id
           AND o.id = lr.id
           AND lr.org_id = ${ctx.orgId}::uuid
           AND lr.kind = 'birthday'
           AND (lr.due_on IS NOT NULL OR lr.cycle_key NOT LIKE 'erased:%')
           AND lr.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = lr.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = lr.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )
         RETURNING lr.id, (o.due_on IS NOT NULL) AS had_due_on`.execute(ctx.trx);
      add('ludy_crm.lifecycle_reminder.due_on', clearedBirthdayReminders.filter((r) => r.had_due_on).length);
      // Scrub queued/sent 1-to-1 lifecycle reminder mail payload, subject, and recipient address across both birthday and reorder rows (#12846).
      const { rows: allPartyLifecycleReminders } = await sql<{ id: string }>`
        SELECT lr.id
          FROM ludy_crm.lifecycle_reminder lr
         WHERE lr.org_id = ${ctx.orgId}::uuid
           AND lr.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = lr.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = lr.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )`.execute(ctx.trx);
      if (allPartyLifecycleReminders.length > 0) {
        const { rows: clearedLifecycleMails } = await sql<{
          had_payload: boolean;
          had_subject: boolean;
          had_to_address: boolean;
        }>`
          UPDATE ludy_kernel.mail_message m
             SET payload = NULL,
                 subject = NULL,
                 to_address = NULL
            FROM ludy_kernel.mail_message o
           WHERE o.org_id = m.org_id
             AND o.id = m.id
             AND m.org_id = ${ctx.orgId}::uuid
             AND m.source = 'crm.lifecycle.send_reminder'
             AND m.source_id = ANY(${allPartyLifecycleReminders.map((r) => r.id)}::uuid[])
             AND (m.payload IS NOT NULL OR m.subject IS NOT NULL OR m.to_address IS NOT NULL)
          RETURNING o.payload IS NOT NULL AS had_payload,
                    o.subject IS NOT NULL AS had_subject,
                    o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
        add('ludy_kernel.mail_message.payload', clearedLifecycleMails.filter((m) => m.had_payload).length);
        add('ludy_kernel.mail_message.subject', clearedLifecycleMails.filter((m) => m.had_subject).length);
        add('ludy_kernel.mail_message.to_address', clearedLifecycleMails.filter((m) => m.had_to_address).length);
      }
      // Customer loyalty manual override reason (#12391, Wave F5): clear free-text override reason across the erased person party's canonical merge cluster (keeper and merged duplicates).
      const { rows: clearedPartyLoyaltyReasons } = await sql<{ id: string }>`
        UPDATE ludy_crm.party_loyalty pl
           SET manual_override_reason = NULL,
               updated_at = ${ctx.now}
         WHERE pl.org_id = ${ctx.orgId}::uuid
           AND pl.manual_override_reason IS NOT NULL
           AND pl.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = pl.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = pl.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )
         RETURNING pl.id`.execute(ctx.trx);
      add('ludy_crm.party_loyalty.manual_override_reason', clearedPartyLoyaltyReasons.length);
      // Prepaid customer service package custom name & notes (#12506, Wave G2): scrub name and clear free-text notes across the erased person party's canonical merge cluster.
      const { rows: clearedServicePacks } = await sql<{ had_name: boolean; had_notes: boolean }>`
        UPDATE ludy_crm.customer_service_pack sp
           SET name = ${ERASED_TEXT_MARK},
               notes = NULL,
               updated_at = ${ctx.now}
          FROM (
            SELECT id, name, notes FROM ludy_crm.customer_service_pack WHERE org_id = ${ctx.orgId}::uuid
          ) o
         WHERE sp.org_id = ${ctx.orgId}::uuid
           AND sp.id = o.id
           AND (sp.name <> ${ERASED_TEXT_MARK} OR sp.notes IS NOT NULL)
           AND sp.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = sp.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = sp.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )
         RETURNING (o.name <> ${ERASED_TEXT_MARK}) AS had_name, (o.notes IS NOT NULL) AS had_notes`.execute(ctx.trx);
      add('ludy_crm.customer_service_pack.name', clearedServicePacks.filter((r) => r.had_name).length);
      add('ludy_crm.customer_service_pack.notes', clearedServicePacks.filter((r) => r.had_notes).length);
      // Scrub queued/sent service pack renewal mail payload, subject, and recipient address across the erased person
      // party's canonical merge cluster (#12506); select all cluster packs separately so already-erased packs are covered.
      const { rows: servicePackIds } = await sql<{ id: string }>`
        SELECT sp.id
          FROM ludy_crm.customer_service_pack sp
         WHERE sp.org_id = ${ctx.orgId}::uuid
           AND sp.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = sp.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = sp.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )`.execute(ctx.trx);
      if (servicePackIds.length > 0) {
        const { rows: clearedServicePackMails } = await sql<{
          had_payload: boolean;
          had_subject: boolean;
          had_to_address: boolean;
        }>`
          UPDATE ludy_kernel.mail_message m
             SET payload = NULL,
                 subject = NULL,
                 to_address = NULL,
                 status = CASE WHEN m.status = 'queued' THEN 'suppressed' ELSE m.status END,
                 updated_at = ${ctx.now}
            FROM ludy_kernel.mail_message o
           WHERE o.org_id = m.org_id
             AND o.id = m.id
             AND m.org_id = ${ctx.orgId}::uuid
             AND m.source = 'crm.service_pack.send_renewal'
             AND m.source_id = ANY(${servicePackIds.map((r) => r.id)}::uuid[])
             AND (m.payload IS NOT NULL OR m.subject IS NOT NULL OR m.to_address IS NOT NULL OR m.status = 'queued')
          RETURNING o.payload IS NOT NULL AS had_payload,
                    o.subject IS NOT NULL AS had_subject,
                    o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
        add('ludy_kernel.mail_message.payload', clearedServicePackMails.filter((m) => m.had_payload).length);
        add('ludy_kernel.mail_message.subject', clearedServicePackMails.filter((m) => m.had_subject).length);
        add('ludy_kernel.mail_message.to_address', clearedServicePackMails.filter((m) => m.had_to_address).length);
      }
      // Digital gift cards & store credit wallets (#12629, Wave H3): clear recipient_label, note, and void_reason, revoke public token, and mark erased_at across the erased person party's canonical merge cluster.
      const { rows: clearedGiftCards } = await sql<{ had_recipient: boolean; had_note: boolean; had_void_reason: boolean }>`
        UPDATE ludy_crm.gift_card gc
           SET recipient_label = NULL,
               note = NULL,
               void_reason = NULL,
               token_sha256 = NULL,
               token_revoked_at = COALESCE(gc.token_revoked_at, ${ctx.now}),
               erased_at = COALESCE(gc.erased_at, ${ctx.now}),
               updated_at = ${ctx.now}
          FROM (
            SELECT id, recipient_label, note, void_reason, token_sha256, erased_at
              FROM ludy_crm.gift_card
             WHERE org_id = ${ctx.orgId}::uuid
          ) o
         WHERE gc.org_id = ${ctx.orgId}::uuid
           AND gc.id = o.id
           AND (o.recipient_label IS NOT NULL OR o.note IS NOT NULL OR o.void_reason IS NOT NULL OR o.token_sha256 IS NOT NULL OR o.erased_at IS NULL)
           AND gc.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = gc.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = gc.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )
         RETURNING (o.recipient_label IS NOT NULL) AS had_recipient, (o.note IS NOT NULL) AS had_note, (o.void_reason IS NOT NULL) AS had_void_reason`.execute(ctx.trx);
      add('ludy_crm.gift_card.recipient_label', clearedGiftCards.filter((r) => r.had_recipient).length);
      add('ludy_crm.gift_card.note', clearedGiftCards.filter((r) => r.had_note).length);
      add('ludy_crm.gift_card.void_reason', clearedGiftCards.filter((r) => r.had_void_reason).length);
      // Scrub queued/sent gift card expiry reminder mail payload, subject, and recipient address across the erased
      // person party's canonical merge cluster (#12629); select all cluster cards separately so already-erased cards
      // still have their reminder mails scrubbed.
      const { rows: giftCardIds } = await sql<{ id: string }>`
        SELECT gc.id
          FROM ludy_crm.gift_card gc
         WHERE gc.org_id = ${ctx.orgId}::uuid
           AND gc.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = gc.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = gc.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )`.execute(ctx.trx);
      if (giftCardIds.length > 0) {
        const { rows: clearedGiftCardMails } = await sql<{
          had_payload: boolean;
          had_subject: boolean;
          had_to_address: boolean;
        }>`
          UPDATE ludy_kernel.mail_message m
             SET payload = NULL,
                 subject = NULL,
                 to_address = NULL,
                 status = CASE WHEN m.status = 'queued' THEN 'suppressed' ELSE m.status END,
                 updated_at = ${ctx.now}
            FROM ludy_kernel.mail_message o
           WHERE o.org_id = m.org_id
             AND o.id = m.id
             AND m.org_id = ${ctx.orgId}::uuid
             AND m.source = 'crm.gift_card.send_expiry_reminder'
             AND m.source_id = ANY(${giftCardIds.map((r) => r.id)}::uuid[])
             AND (m.payload IS NOT NULL OR m.subject IS NOT NULL OR m.to_address IS NOT NULL OR m.status = 'queued')
          RETURNING o.payload IS NOT NULL AS had_payload,
                    o.subject IS NOT NULL AS had_subject,
                    o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
        add('ludy_kernel.mail_message.payload', clearedGiftCardMails.filter((m) => m.had_payload).length);
        add('ludy_kernel.mail_message.subject', clearedGiftCardMails.filter((m) => m.had_subject).length);
        add('ludy_kernel.mail_message.to_address', clearedGiftCardMails.filter((m) => m.had_to_address).length);
      }
      // Restock waitlist rows (#12849, Wave I5): close active waiting entries and scrub queued/sent back-in-stock notice
      // emails across the erased person party's canonical merge cluster.
      await sql`
        UPDATE ludy_crm.restock_waitlist rw
           SET status = 'erased',
               updated_at = ${ctx.now}
         WHERE rw.org_id = ${ctx.orgId}::uuid
           AND rw.status <> 'erased'
           AND rw.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = rw.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = rw.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )`.execute(ctx.trx);
      const { rows: restockWaitlistIds } = await sql<{ id: string }>`
        SELECT rw.id
          FROM ludy_crm.restock_waitlist rw
         WHERE rw.org_id = ${ctx.orgId}::uuid
           AND rw.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = rw.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = rw.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )`.execute(ctx.trx);
      if (restockWaitlistIds.length > 0) {
        const { rows: clearedRestockMails } = await sql<{
          had_payload: boolean;
          had_subject: boolean;
          had_to_address: boolean;
        }>`
          UPDATE ludy_kernel.mail_message m
             SET payload = NULL,
                 subject = NULL,
                 to_address = NULL,
                 status = CASE WHEN m.status = 'queued' THEN 'suppressed' ELSE m.status END,
                 updated_at = ${ctx.now}
            FROM ludy_kernel.mail_message o
           WHERE o.org_id = m.org_id
             AND o.id = m.id
             AND m.org_id = ${ctx.orgId}::uuid
             AND m.source = 'crm.restock_waitlist.send_notice'
             AND m.source_id = ANY(${restockWaitlistIds.map((r) => r.id)}::uuid[])
             AND (m.payload IS NOT NULL OR m.subject IS NOT NULL OR m.to_address IS NOT NULL OR m.status = 'queued')
          RETURNING o.payload IS NOT NULL AS had_payload,
                    o.subject IS NOT NULL AS had_subject,
                    o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
        add('ludy_kernel.mail_message.payload', clearedRestockMails.filter((m) => m.had_payload).length);
        add('ludy_kernel.mail_message.subject', clearedRestockMails.filter((m) => m.had_subject).length);
        add('ludy_kernel.mail_message.to_address', clearedRestockMails.filter((m) => m.had_to_address).length);
      }
      // External collaborator (CTV / KOC) affiliate partners (#12847, Wave I3): clear note and finance_handoff_note, pause partner, and mark erased_at across the erased person party's canonical merge cluster.
      const { rows: clearedAffiliatePartners } = await sql<{ had_note: boolean; had_handoff: boolean }>`
        UPDATE ludy_crm.affiliate_partner ap
           SET note = NULL,
               finance_handoff_note = NULL,
               status = 'paused',
               erased_at = COALESCE(ap.erased_at, ${ctx.now}),
               updated_at = ${ctx.now}
          FROM (
            SELECT id, note, finance_handoff_note, status, erased_at
              FROM ludy_crm.affiliate_partner
             WHERE org_id = ${ctx.orgId}::uuid
          ) o
         WHERE ap.org_id = ${ctx.orgId}::uuid
           AND ap.id = o.id
           AND (o.note IS NOT NULL OR o.finance_handoff_note IS NOT NULL OR o.status <> 'paused' OR o.erased_at IS NULL)
           AND ap.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = ap.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = ap.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )
         RETURNING (o.note IS NOT NULL) AS had_note, (o.finance_handoff_note IS NOT NULL) AS had_handoff`.execute(ctx.trx);
      add('ludy_crm.affiliate_partner.note', clearedAffiliatePartners.filter((r) => r.had_note).length);
      add('ludy_crm.affiliate_partner.finance_handoff_note', clearedAffiliatePartners.filter((r) => r.had_handoff).length);
      // Scrub queued/sent affiliate settlement notice mail payload, subject, and recipient address across the erased
      // person party's canonical merge cluster (#12847); select all cluster partners so already-erased rows are covered.
      const { rows: affiliatePartnerIds } = await sql<{ id: string }>`
        SELECT ap.id
          FROM ludy_crm.affiliate_partner ap
         WHERE ap.org_id = ${ctx.orgId}::uuid
           AND ap.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = ap.org_id
                AND lp.kind = 'person'
                AND COALESCE(lp.duplicate_of, lp.id) IN (
                  SELECT COALESCE(m.duplicate_of, m.id)
                    FROM ludy_kernel.party m
                   WHERE m.org_id = ap.org_id
                     AND m.id = ANY(${linkedPartyIds}::uuid[])
                     AND m.kind = 'person'
                )
           )`.execute(ctx.trx);
      if (affiliatePartnerIds.length > 0) {
        const { rows: clearedAffiliateMails } = await sql<{
          had_payload: boolean;
          had_subject: boolean;
          had_to_address: boolean;
        }>`
          UPDATE ludy_kernel.mail_message m
             SET payload = NULL,
                 subject = NULL,
                 to_address = NULL,
                 status = CASE WHEN m.status = 'queued' THEN 'suppressed' ELSE m.status END,
                 updated_at = ${ctx.now}
            FROM ludy_kernel.mail_message o
           WHERE o.org_id = m.org_id
             AND o.id = m.id
             AND m.org_id = ${ctx.orgId}::uuid
             AND m.source = 'crm.affiliate.send_settlement_notice'
             AND m.source_id = ANY(${affiliatePartnerIds.map((r) => r.id)}::uuid[])
             AND (m.payload IS NOT NULL OR m.subject IS NOT NULL OR m.to_address IS NOT NULL OR m.status = 'queued')
          RETURNING o.payload IS NOT NULL AS had_payload,
                    o.subject IS NOT NULL AS had_subject,
                    o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
        add('ludy_kernel.mail_message.payload', clearedAffiliateMails.filter((m) => m.had_payload).length);
        add('ludy_kernel.mail_message.subject', clearedAffiliateMails.filter((m) => m.had_subject).length);
        add('ludy_kernel.mail_message.to_address', clearedAffiliateMails.filter((m) => m.had_to_address).length);
      }
      // CRM Custom Fields marked data_class = 'pii' (#12122): delete values belonging to erased person contacts or their deals.
      const { rows: deletedPiiCustomFieldValues } = await sql<{ id: string }>`
        DELETE FROM ludy_crm.custom_field_value cfv
         USING ludy_crm.custom_field_definition cfd
         WHERE cfv.org_id = ${ctx.orgId}::uuid
           AND cfd.org_id = cfv.org_id
           AND cfd.id = cfv.field_id
           AND cfd.data_class = 'pii'
           AND (
             (
               cfv.entity_type = 'contact'
               AND cfv.entity_id IN (
                 SELECT lp.id
                   FROM ludy_kernel.party lp
                  WHERE lp.org_id = cfv.org_id
                    AND (lp.id = ANY(${linkedPartyIds}::uuid[]) OR lp.duplicate_of = ANY(${linkedPartyIds}::uuid[]))
                    AND lp.kind = 'person'
               )
             )
             OR (
               cfv.entity_type = 'deal'
               AND cfv.entity_id IN (
                 SELECT d.id
                   FROM ludy_crm.deal d
                   JOIN ludy_kernel.party lp ON lp.org_id = d.org_id AND lp.id = d.party_id
                  WHERE d.org_id = cfv.org_id
                    AND (lp.id = ANY(${linkedPartyIds}::uuid[]) OR lp.duplicate_of = ANY(${linkedPartyIds}::uuid[]))
                    AND lp.kind = 'person'
               )
             )
           )
         RETURNING cfv.id`.execute(ctx.trx);
      add('ludy_crm.custom_field_value.text_value', deletedPiiCustomFieldValues.length);
      // CRM Recurring Retainers (#12304): redact title and clear free-text notes, cancel_reason, and renewal check-in drafts linked to an erased person party.
      const { rows: clearedPersonRetainers } = await sql<{ had_title: boolean; had_notes: boolean; had_cancel: boolean }>`
        UPDATE ludy_crm.retainer r
           SET title = ${ERASED_TEXT_MARK},
               notes = NULL,
               cancel_reason = NULL,
               updated_at = ${ctx.now}
          FROM (
            SELECT id, title, notes, cancel_reason FROM ludy_crm.retainer WHERE org_id = ${ctx.orgId}::uuid
          ) o
         WHERE r.org_id = ${ctx.orgId}::uuid
           AND r.id = o.id
           AND (r.title <> ${ERASED_TEXT_MARK} OR r.notes IS NOT NULL OR r.cancel_reason IS NOT NULL)
           AND r.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = r.org_id
                AND (lp.id = ANY(${linkedPartyIds}::uuid[]) OR lp.duplicate_of = ANY(${linkedPartyIds}::uuid[]))
                AND lp.kind = 'person'
           )
         RETURNING (o.title <> ${ERASED_TEXT_MARK}) AS had_title, (o.notes IS NOT NULL) AS had_notes, (o.cancel_reason IS NOT NULL) AS had_cancel`.execute(ctx.trx);
      add('ludy_crm.retainer.title', clearedPersonRetainers.filter((r) => r.had_title).length);
      add('ludy_crm.retainer.notes', clearedPersonRetainers.filter((r) => r.had_notes).length);
      add('ludy_crm.retainer.cancel_reason', clearedPersonRetainers.filter((r) => r.had_cancel).length);
      const { rows: clearedPersonRetainerCycles } = await sql<{ id: string }>`
        UPDATE ludy_crm.retainer_cycle rc
           SET checkin_draft = NULL,
               updated_at = ${ctx.now}
          FROM ludy_crm.retainer r
         WHERE rc.org_id = ${ctx.orgId}::uuid
           AND r.org_id = rc.org_id
           AND r.id = rc.retainer_id
           AND rc.checkin_draft IS NOT NULL
           AND r.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = r.org_id
                AND (lp.id = ANY(${linkedPartyIds}::uuid[]) OR lp.duplicate_of = ANY(${linkedPartyIds}::uuid[]))
                AND lp.kind = 'person'
           )
         RETURNING rc.id`.execute(ctx.trx);
      add('ludy_crm.retainer_cycle.checkin_draft', clearedPersonRetainerCycles.length);
      // Unified Customer Self-Service Hub links (#12389): revoke all active portal links across the full
      // multi-hop merged party cluster for any person party reached by erasure or any party whose erased_at was set.
      const revokedByUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
      await sql`
        WITH RECURSIVE up_chain(id, duplicate_of, depth) AS (
          SELECT p.id, p.duplicate_of, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${linkedPartyIds}::uuid[])
             AND (p.kind = 'person' OR p.erased_at IS NOT NULL)
          UNION
          SELECT p.id, p.duplicate_of, u.depth + 1
            FROM up_chain u
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.duplicate_of
           WHERE u.depth < 10
        ),
        cluster(id, depth) AS (
          SELECT id, 1 FROM up_chain
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        UPDATE ludy_crm.customer_portal_link cpl
           SET revoked_at = ${ctx.now},
               revoked_by = ${revokedByUserId}::uuid
         WHERE cpl.org_id = ${ctx.orgId}::uuid
           AND cpl.revoked_at IS NULL
           AND cpl.party_id IN (SELECT id FROM cluster)`.execute(ctx.trx);
      // Customer referral codes & unredeemed personal reward vouchers (#12507, Wave G3):
      // revoke active/paused referral codes and archive unredeemed personal reward vouchers across the erased merge cluster.
      await sql`
        WITH RECURSIVE up_chain(id, duplicate_of, depth) AS (
          SELECT p.id, p.duplicate_of, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${linkedPartyIds}::uuid[])
             AND (p.kind = 'person' OR p.erased_at IS NOT NULL)
          UNION
          SELECT p.id, p.duplicate_of, u.depth + 1
            FROM up_chain u
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.duplicate_of
           WHERE u.depth < 10
        ),
        cluster(id, depth) AS (
          SELECT id, 1 FROM up_chain
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        UPDATE ludy_crm.customer_referral_code crc
           SET status = 'revoked',
               updated_at = ${ctx.now}
         WHERE crc.org_id = ${ctx.orgId}::uuid
           AND crc.status <> 'revoked'
           AND crc.party_id IN (SELECT id FROM cluster)`.execute(ctx.trx);
      await sql`
        WITH RECURSIVE up_chain(id, duplicate_of, depth) AS (
          SELECT p.id, p.duplicate_of, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${linkedPartyIds}::uuid[])
             AND (p.kind = 'person' OR p.erased_at IS NOT NULL)
          UNION
          SELECT p.id, p.duplicate_of, u.depth + 1
            FROM up_chain u
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.duplicate_of
           WHERE u.depth < 10
        ),
        cluster(id, depth) AS (
          SELECT id, 1 FROM up_chain
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p
              ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        UPDATE ludy_crm.promo_code pc
           SET status = 'archived',
               updated_at = ${ctx.now}
         WHERE pc.org_id = ${ctx.orgId}::uuid
           AND pc.status <> 'archived'
           AND pc.redemption_count = 0
           AND pc.restricted_party_id IN (SELECT id FROM cluster)`.execute(ctx.trx);
      // Cross-channel attribution (#12390, click IDs #13108): scrub optional UTM/source_ref_id/referrer_host/click_id on attribution_touch rows
      // belonging to erased person parties while preserving source_kind and structural keys for aggregate funnel counts.
      await sql`SELECT pg_catalog.set_config('ludy.pdpl_erase', ${ctx.orgId}, true)`.execute(ctx.trx);
      try {
        const { rows: clearedAttributionTouches } = await sql<{ id: string }>`
          WITH RECURSIVE cluster(id) AS (
            SELECT p.id
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND p.id = ANY(${linkedPartyIds}::uuid[])
               AND p.kind = 'person'
            UNION
            SELECT cand.id
              FROM ludy_kernel.party p
              JOIN cluster c ON p.id = c.id OR p.duplicate_of = c.id
              CROSS JOIN LATERAL (VALUES (p.id), (p.duplicate_of)) AS cand(id)
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND cand.id IS NOT NULL
               AND p.kind = 'person'
          )
          UPDATE ludy_crm.attribution_touch t
             SET source_ref_id = NULL,
                 utm_source = NULL,
                 utm_medium = NULL,
                 utm_campaign = NULL,
                 utm_content = NULL,
                 referrer_host = NULL,
                 click_id = NULL,
                 click_id_kind = NULL,
                 click_touched_at = NULL,
                 updated_at = ${ctx.now}
           WHERE t.org_id = ${ctx.orgId}::uuid
             AND (
               t.source_ref_id IS NOT NULL
               OR t.utm_source IS NOT NULL
               OR t.utm_medium IS NOT NULL
               OR t.utm_campaign IS NOT NULL
               OR t.utm_content IS NOT NULL
               OR t.referrer_host IS NOT NULL
               OR t.click_id IS NOT NULL
               OR t.click_id_kind IS NOT NULL
               OR t.click_touched_at IS NOT NULL
             )
             AND t.party_id IN (
               SELECT lp.id
                 FROM ludy_kernel.party lp
                 JOIN cluster c ON lp.id = c.id
                WHERE lp.org_id = t.org_id
                  AND lp.kind = 'person'
             )
           RETURNING t.id`.execute(ctx.trx);
        add('ludy_crm.attribution_touch.utm_source', clearedAttributionTouches.length);
        // Outbound Ad Conversions API (#13108, Wave J1): revoke ad-conversion consent and scrub hashed signals/click IDs
        // on conversion_event_log rows across the full multi-hop duplicate_of merge cluster, skipping queued/failed rows.
        await sql`
          WITH RECURSIVE cluster(id) AS (
            SELECT p.id
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND p.id = ANY(${linkedPartyIds}::uuid[])
               AND p.kind = 'person'
            UNION
            SELECT cand.id
              FROM ludy_kernel.party p
              JOIN cluster c ON p.id = c.id OR p.duplicate_of = c.id
              CROSS JOIN LATERAL (VALUES (p.id), (p.duplicate_of)) AS cand(id)
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND cand.id IS NOT NULL
               AND p.kind = 'person'
          )
          UPDATE ludy_ads.party_conversion_consent c
             SET consent_status = 'revoked',
                 consent_source = 'pdpl_erasure',
                 revoked_at = ${ctx.now},
                 updated_at = ${ctx.now}
           WHERE c.org_id = ${ctx.orgId}::uuid
             AND c.consent_status <> 'revoked'
             AND c.party_id IN (
               SELECT lp.id
                 FROM ludy_kernel.party lp
                 JOIN cluster cl ON lp.id = cl.id
                WHERE lp.org_id = c.org_id
                  AND lp.kind = 'person'
             )`.execute(ctx.trx);
        await sql`
          WITH RECURSIVE cluster(id) AS (
            SELECT p.id
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND p.id = ANY(${linkedPartyIds}::uuid[])
               AND p.kind = 'person'
            UNION
            SELECT cand.id
              FROM ludy_kernel.party p
              JOIN cluster c ON p.id = c.id OR p.duplicate_of = c.id
              CROSS JOIN LATERAL (VALUES (p.id), (p.duplicate_of)) AS cand(id)
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND cand.id IS NOT NULL
               AND p.kind = 'person'
          )
          UPDATE ludy_ads.conversion_event_log l
             SET email_sha256 = NULL,
                 phone_sha256 = NULL,
                 click_id = NULL,
                 click_id_kind = NULL,
                 has_email_hash = false,
                 has_phone_hash = false,
                 has_click_id = false,
                 status = CASE WHEN l.status IN ('queued', 'failed') THEN 'skipped_no_consent' ELSE l.status END,
                 next_attempt_at = CASE WHEN l.status IN ('queued', 'failed') THEN NULL ELSE l.next_attempt_at END,
                 last_error_code = CASE WHEN l.status IN ('queued', 'failed') THEN 'PDPL_ERASED' ELSE l.last_error_code END,
                 response_summary = CASE WHEN l.status IN ('queued', 'failed') THEN 'erased_by_pdpl' ELSE l.response_summary END,
                 updated_at = ${ctx.now}
           WHERE l.org_id = ${ctx.orgId}::uuid
             AND (
               l.email_sha256 IS NOT NULL
               OR l.phone_sha256 IS NOT NULL
               OR l.click_id IS NOT NULL
               OR l.has_email_hash = true
               OR l.has_phone_hash = true
               OR l.has_click_id = true
               OR l.status IN ('queued', 'failed')
             )
             AND l.party_id IN (
               SELECT lp.id
                 FROM ludy_kernel.party lp
                 JOIN cluster cl ON lp.id = cl.id
                WHERE lp.org_id = l.org_id
                  AND lp.kind = 'person'
             )`.execute(ctx.trx);
        // Post-order/post-booking CSAT feedback (#12508, Wave G4): immediately scrub text, revoke active links,
        // unpublish approved testimonials (public_consent = false, moderation_status = 'hidden'), close recovery,
        // and stamp erased_at across the full multi-hop canonical merge cluster.
        const { rows: clearedFeedback } = await sql<{
          had_comment: boolean;
          had_display_name: boolean;
          had_recovery_note: boolean;
        }>`
          WITH RECURSIVE up_chain(id, duplicate_of, depth) AS (
            SELECT p.id, p.duplicate_of, 1
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND p.id = ANY(${linkedPartyIds}::uuid[])
               AND (p.kind = 'person' OR p.erased_at IS NOT NULL)
            UNION
            SELECT p.id, p.duplicate_of, u.depth + 1
              FROM up_chain u
              JOIN ludy_kernel.party p
                ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.duplicate_of
             WHERE u.depth < 10
          ),
          cluster(id, depth) AS (
            SELECT id, 1 FROM up_chain
            UNION
            SELECT p.id, c.depth + 1
              FROM cluster c
              JOIN ludy_kernel.party p
                ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
             WHERE c.depth < 10
          )
          UPDATE ludy_crm.customer_feedback cf
             SET comment = NULL,
                 display_name = NULL,
                 recovery_note = NULL,
                 public_consent = false,
                 moderation_status = 'hidden',
                 recovery_status = 'none',
                 recovery_resolved_by = NULL,
                 recovery_resolved_at = NULL,
                 revoked_at = COALESCE(cf.revoked_at, ${ctx.now}),
                 revoked_by = COALESCE(cf.revoked_by, ${revokedByUserId}::uuid),
                 erased_at = COALESCE(cf.erased_at, ${ctx.now}),
                 updated_at = ${ctx.now}
            FROM (
              SELECT id, comment, display_name, recovery_note
                FROM ludy_crm.customer_feedback
               WHERE org_id = ${ctx.orgId}::uuid
            ) o
           WHERE cf.org_id = ${ctx.orgId}::uuid
             AND cf.id = o.id
             AND (
               cf.party_id IN (SELECT id FROM cluster)
               OR (
                 cf.sales_order_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                     FROM ludy_crm.sales_order so
                    WHERE so.org_id = cf.org_id
                      AND so.id = cf.sales_order_id
                      AND so.party_id IN (SELECT id FROM cluster)
                 )
               )
               OR (
                 cf.booking_id IS NOT NULL
                 AND EXISTS (
                   SELECT 1
                     FROM ludy_crm.booking b
                    WHERE b.org_id = cf.org_id
                      AND b.id = cf.booking_id
                      AND b.party_id IN (SELECT id FROM cluster)
                 )
               )
             )
             AND (
               cf.erased_at IS NULL
               OR cf.comment IS NOT NULL
               OR cf.display_name IS NOT NULL
               OR cf.recovery_note IS NOT NULL
               OR cf.public_consent IS TRUE
               OR cf.moderation_status <> 'hidden'
               OR cf.revoked_at IS NULL
             )
           RETURNING (o.comment IS NOT NULL) AS had_comment,
                     (o.display_name IS NOT NULL) AS had_display_name,
                     (o.recovery_note IS NOT NULL) AS had_recovery_note`.execute(ctx.trx);
        add('ludy_crm.customer_feedback.comment', clearedFeedback.filter((r) => r.had_comment).length);
        add('ludy_crm.customer_feedback.display_name', clearedFeedback.filter((r) => r.had_display_name).length);
        add('ludy_crm.customer_feedback.recovery_note', clearedFeedback.filter((r) => r.had_recovery_note).length);

        const { rows: clearedReturnClaims } = await sql<{
          had_reason: boolean;
          had_evidence_note: boolean;
          had_resolution_note: boolean;
        }>`
          WITH RECURSIVE cluster(id, depth) AS (
            SELECT p.id, 0
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid
               AND (p.id = ANY(${linkedPartyIds}::uuid[]) OR p.duplicate_of = ANY(${linkedPartyIds}::uuid[]))
               AND p.kind = 'person'
            UNION
            SELECT p.id, c.depth + 1
              FROM cluster c
              JOIN ludy_kernel.party p
                ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
             WHERE c.depth < 10
          )
          UPDATE ludy_crm.order_return_claim orc
             SET reason = ${REDACTED_MARK},
                 evidence_note = NULL,
                 resolution_note = NULL,
                 erased_at = COALESCE(orc.erased_at, ${ctx.now}),
                 updated_at = ${ctx.now}
            FROM (
              SELECT id, reason, evidence_note, resolution_note
                FROM ludy_crm.order_return_claim
               WHERE org_id = ${ctx.orgId}::uuid
            ) o
           WHERE orc.org_id = ${ctx.orgId}::uuid
             AND orc.id = o.id
             AND (
               orc.party_id IN (SELECT id FROM cluster)
               OR EXISTS (
                 SELECT 1
                   FROM ludy_crm.sales_order so
                  WHERE so.org_id = orc.org_id
                    AND so.id = orc.sales_order_id
                    AND so.party_id IN (SELECT id FROM cluster)
               )
             )
             AND (
               orc.erased_at IS NULL
               OR orc.reason <> ${REDACTED_MARK}
               OR orc.evidence_note IS NOT NULL
               OR orc.resolution_note IS NOT NULL
             )
           RETURNING (o.reason <> ${REDACTED_MARK}) AS had_reason,
                     (o.evidence_note IS NOT NULL) AS had_evidence_note,
                     (o.resolution_note IS NOT NULL) AS had_resolution_note`.execute(ctx.trx);
        add('ludy_crm.order_return_claim.reason', clearedReturnClaims.filter((r) => r.had_reason).length);
        add('ludy_crm.order_return_claim.evidence_note', clearedReturnClaims.filter((r) => r.had_evidence_note).length);
        add('ludy_crm.order_return_claim.resolution_note', clearedReturnClaims.filter((r) => r.had_resolution_note).length);
      } finally {
        await sql`SELECT pg_catalog.set_config('ludy.pdpl_erase', '', true)`.execute(ctx.trx);
      }
      // Cross-channel attribution (#12390, click IDs #13108): also scrub raw UTM/click-ID/referrer JSON stored on
      // conversations and bookings linked to erased person parties across the full multi-hop duplicate_of cluster.
      const { rows: clearedConversationAttribution } = await sql<{ id: string }>`
        WITH RECURSIVE cluster(id) AS (
          SELECT p.id
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${linkedPartyIds}::uuid[])
             AND p.kind = 'person'
          UNION
          SELECT cand.id
            FROM ludy_kernel.party p
            JOIN cluster c ON p.id = c.id OR p.duplicate_of = c.id
            CROSS JOIN LATERAL (VALUES (p.id), (p.duplicate_of)) AS cand(id)
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND cand.id IS NOT NULL
             AND p.kind = 'person'
        )
        UPDATE ludy_kernel.conversation c
           SET attribution = NULL,
               updated_at = ${ctx.now}
         WHERE c.org_id = ${ctx.orgId}::uuid
           AND c.attribution IS NOT NULL
           AND c.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
               JOIN cluster cl ON lp.id = cl.id
              WHERE lp.org_id = c.org_id
                AND lp.kind = 'person'
           )
         RETURNING c.id`.execute(ctx.trx);
      add('ludy_kernel.conversation.attribution', clearedConversationAttribution.length);
      const { rows: clearedPartyBookingAttribution } = await sql<{ id: string }>`
        WITH RECURSIVE cluster(id) AS (
          SELECT p.id
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND p.id = ANY(${linkedPartyIds}::uuid[])
             AND p.kind = 'person'
          UNION
          SELECT cand.id
            FROM ludy_kernel.party p
            JOIN cluster c ON p.id = c.id OR p.duplicate_of = c.id
            CROSS JOIN LATERAL (VALUES (p.id), (p.duplicate_of)) AS cand(id)
           WHERE p.org_id = ${ctx.orgId}::uuid
             AND cand.id IS NOT NULL
             AND p.kind = 'person'
        )
        UPDATE ludy_crm.booking b
           SET attribution = NULL
         WHERE b.org_id = ${ctx.orgId}::uuid
           AND b.attribution IS NOT NULL
           AND b.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
               JOIN cluster cl ON lp.id = cl.id
              WHERE lp.org_id = b.org_id
                AND lp.kind = 'person'
           )
         RETURNING b.id`.execute(ctx.trx);
      add('ludy_crm.booking.attribution', clearedPartyBookingAttribution.length);
    }
    // The calendar events a cleared booking holds are titled "<event type>: <visitor name>": the title goes back to the event type's alone (the booking's own name column may be cleared already, so every
    // cleared booking's events are looked at, not only those that held a name just now).
    if (bookings.length > 0) {
      const { rows: retitled } = await sql<{ id: string }>`
        UPDATE ludy_kernel.calendar_event ev SET title = pg_catalog.left(et.title, 200)
          FROM ludy_crm.booking b
          JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
         WHERE ev.org_id = ${ctx.orgId}::uuid AND b.org_id = ev.org_id AND b.id = ANY(${bookings.map((b) => b.id)}::uuid[])
           AND (ev.id = b.calendar_event_id OR ev.id = ANY(b.hold_event_ids))
           AND ev.kind = 'booking' AND ev.title IS DISTINCT FROM pg_catalog.left(et.title, 200)
        RETURNING ev.id`.execute(ctx.trx);
      add('ludy_kernel.calendar_event.title', retitled.length);
      // Clear optional free-text note inside queued/sent rebook invite and deposit mail payloads for erased bookings (#8185, #12388).
      const { rows: clearedRebookMails } = await sql<{ id: string }>`
        UPDATE ludy_kernel.mail_message
           SET payload = NULL
         WHERE org_id = ${ctx.orgId}::uuid
           AND source IN ('crm.booking.rebook_invite', 'crm.booking.deposit_hold', 'crm.booking.deposit_remind')
           AND source_id = ANY(${bookings.map((b) => b.id)}::uuid[])
           AND payload IS NOT NULL
        RETURNING id`.execute(ctx.trx);
      add('ludy_kernel.mail_message.payload', clearedRebookMails.length);
      // Also scrub/unpublish any CSAT feedback tied directly to erased bookings (even when matched only by booking email/phone).
      const bookingRevokedByUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
      await sql`SELECT pg_catalog.set_config('ludy.pdpl_erase', ${ctx.orgId}, true)`.execute(ctx.trx);
      try {
        const { rows: clearedBookingFeedback } = await sql<{
          had_comment: boolean;
          had_display_name: boolean;
          had_recovery_note: boolean;
        }>`
          UPDATE ludy_crm.customer_feedback cf
             SET comment = NULL,
                 display_name = NULL,
                 recovery_note = NULL,
                 public_consent = false,
                 moderation_status = 'hidden',
                 recovery_status = 'none',
                 recovery_resolved_by = NULL,
                 recovery_resolved_at = NULL,
                 revoked_at = COALESCE(cf.revoked_at, ${ctx.now}),
                 revoked_by = COALESCE(cf.revoked_by, ${bookingRevokedByUserId}::uuid),
                 erased_at = COALESCE(cf.erased_at, ${ctx.now}),
                 updated_at = ${ctx.now}
            FROM (
              SELECT id, comment, display_name, recovery_note
                FROM ludy_crm.customer_feedback
               WHERE org_id = ${ctx.orgId}::uuid
            ) o
           WHERE cf.org_id = ${ctx.orgId}::uuid
             AND cf.id = o.id
             AND cf.booking_id = ANY(${bookings.map((b) => b.id)}::uuid[])
             AND (
               cf.erased_at IS NULL
               OR cf.comment IS NOT NULL
               OR cf.display_name IS NOT NULL
               OR cf.recovery_note IS NOT NULL
               OR cf.public_consent IS TRUE
               OR cf.moderation_status <> 'hidden'
               OR cf.revoked_at IS NULL
             )
           RETURNING (o.comment IS NOT NULL) AS had_comment,
                     (o.display_name IS NOT NULL) AS had_display_name,
                     (o.recovery_note IS NOT NULL) AS had_recovery_note`.execute(ctx.trx);
        add('ludy_crm.customer_feedback.comment', clearedBookingFeedback.filter((r) => r.had_comment).length);
        add('ludy_crm.customer_feedback.display_name', clearedBookingFeedback.filter((r) => r.had_display_name).length);
        add('ludy_crm.customer_feedback.recovery_note', clearedBookingFeedback.filter((r) => r.had_recovery_note).length);
      } finally {
        await sql`SELECT pg_catalog.set_config('ludy.pdpl_erase', '', true)`.execute(ctx.trx);
      }
      // Clear optional UTM attribution snapshot on erased bookings (#12390).
      const { rows: clearedBookingAttribution } = await sql<{ id: string }>`
        UPDATE ludy_crm.booking
           SET attribution = NULL
         WHERE org_id = ${ctx.orgId}::uuid
           AND id = ANY(${bookings.map((b) => b.id)}::uuid[])
           AND attribution IS NOT NULL
        RETURNING id`.execute(ctx.trx);
      add('ludy_crm.booking.attribution', clearedBookingAttribution.length);
    }
    // Dy's words before a booking name the contact and its deals, and the contact is matched by email or phone of the booking, of its own record or of one of its contact points: the words go with
    // a forgotten contact too, by the booking's link to it (the booking keeps its state, now a brief with the facts alone).
    const prepPartyIds = [...new Set([...partyIdList, ...contactPoints.map((c) => c.party_id)])];
    if (prepPartyIds.length > 0) {
      const { rows: prepared } = await sql<{ prep_summary: boolean; prep_points: boolean }>`
        UPDATE ludy_crm.booking b SET prep_summary = NULL, prep_points = NULL, prep_state = CASE WHEN b.prep_state = 'ai' THEN 'plain' ELSE b.prep_state END
          FROM ludy_crm.booking o
         WHERE o.org_id = b.org_id AND o.id = b.id AND b.org_id = ${ctx.orgId}::uuid AND b.party_id = ANY(${prepPartyIds}::uuid[])
           AND (o.prep_summary IS NOT NULL OR o.prep_points IS NOT NULL)
        RETURNING o.prep_summary IS NOT NULL AS prep_summary, o.prep_points IS NOT NULL AS prep_points`.execute(ctx.trx);
      for (const b of prepared) {
        add('ludy_crm.booking.prep_summary', Number(b.prep_summary));
        add('ludy_crm.booking.prep_points', Number(b.prep_points));
      }
    }
    // Manual CRM activity logs linked to a person party the erasure reached: clear their free-text and attendee fields by the link while keeping structure/timestamps/linked tasks intact (#9550).
    if (linkedPartyIds.length > 0) {
      const { rows: erasedLinkedActivities } = await sql<{ title: boolean; attendees: boolean; summary: boolean; next_step_text: boolean }>`
        UPDATE ludy_crm.activity_log a
           SET title = ${ERASED_TEXT_MARK},
               attendees = '[]'::jsonb,
               summary = '',
               next_step_text = NULL,
               updated_at = ${ctx.now}
          FROM ludy_crm.activity_log o
         WHERE o.org_id = a.org_id
           AND o.id = a.id
           AND a.org_id = ${ctx.orgId}::uuid
           AND a.party_id IN (
             SELECT lp.id
               FROM ludy_kernel.party lp
              WHERE lp.org_id = a.org_id
                AND lp.id = ANY(${linkedPartyIds}::uuid[])
                AND lp.kind = 'person'
           )
           AND (a.title <> ${ERASED_TEXT_MARK} OR a.attendees <> '[]'::jsonb OR a.summary <> '' OR a.next_step_text IS NOT NULL)
         RETURNING (o.title <> ${ERASED_TEXT_MARK}) AS title,
                   (o.attendees <> '[]'::jsonb) AS attendees,
                   (o.summary <> '') AS summary,
                   (o.next_step_text IS NOT NULL) AS next_step_text`.execute(ctx.trx);
      add('ludy_crm.activity_log.title', erasedLinkedActivities.filter((r) => r.title).length);
      add('ludy_crm.activity_log.attendees', erasedLinkedActivities.filter((r) => r.attendees).length);
      add('ludy_crm.activity_log.summary', erasedLinkedActivities.filter((r) => r.summary).length);
      add('ludy_crm.activity_log.next_step_text', erasedLinkedActivities.filter((r) => r.next_step_text).length);

      // Partner dossiers linked to an erased person party directly or via a person-linked deal (#9552): clear filename and extracted JSON blobs while keeping audit row intact.
      const { rows: erasedLinkedDossiers } = await sql<{
        source_filename: boolean;
        deck_claims: boolean;
        public_verified: boolean;
        unverified_and_questions: boolean;
      }>`
        UPDATE ludy_crm.company_dossier d
           SET source_filename = ${ERASED_TEXT_MARK},
               deck_claims = '{}'::jsonb,
               public_verified = '{}'::jsonb,
               unverified_and_questions = '{}'::jsonb,
               updated_at = ${ctx.now}
          FROM ludy_crm.company_dossier o
         WHERE o.org_id = d.org_id
           AND o.id = d.id
           AND d.org_id = ${ctx.orgId}::uuid
           AND (
             d.party_id IN (
               SELECT lp.id
                 FROM ludy_kernel.party lp
                WHERE lp.org_id = d.org_id
                  AND lp.id = ANY(${linkedPartyIds}::uuid[])
                  AND lp.kind = 'person'
             )
             OR EXISTS (
               SELECT 1
                 FROM ludy_crm.deal dl
                 JOIN ludy_kernel.party lp
                   ON lp.org_id = dl.org_id
                  AND lp.id = dl.party_id
                WHERE dl.org_id = d.org_id
                  AND dl.id = d.deal_id
                  AND lp.id = ANY(${linkedPartyIds}::uuid[])
                  AND lp.kind = 'person'
             )
           )
           AND (
             d.source_filename <> ${ERASED_TEXT_MARK}
             OR d.deck_claims <> '{}'::jsonb
             OR d.public_verified <> '{}'::jsonb
             OR d.unverified_and_questions <> '{}'::jsonb
           )
         RETURNING (o.source_filename <> ${ERASED_TEXT_MARK}) AS source_filename,
                   (o.deck_claims <> '{}'::jsonb) AS deck_claims,
                   (o.public_verified <> '{}'::jsonb) AS public_verified,
                   (o.unverified_and_questions <> '{}'::jsonb) AS unverified_and_questions`.execute(ctx.trx);
      add('ludy_crm.company_dossier.source_filename', erasedLinkedDossiers.filter((r) => r.source_filename).length);
      add('ludy_crm.company_dossier.deck_claims', erasedLinkedDossiers.filter((r) => r.deck_claims).length);
      add('ludy_crm.company_dossier.public_verified', erasedLinkedDossiers.filter((r) => r.public_verified).length);
      add('ludy_crm.company_dossier.unverified_and_questions', erasedLinkedDossiers.filter((r) => r.unverified_and_questions).length);

      // Conversation attachments linked to an erased person party (#9833): deleted via owner-only definer, queuing blobs in conversation_blob_doomed.
      const { rows: erasedLinkedConvAttachments } = await sql<{ rows: number }>`
        SELECT ludy_kernel.personal_data_erase_conversation_attachments(${linkedPartyIds}::uuid[], NULL, NULL) AS rows`.execute(ctx.trx);
      add('ludy_kernel.conversation_attachment.file_name', Number(erasedLinkedConvAttachments[0]?.rows ?? 0));

      // Cached customer avatars on conversation identities linked to an erased person party (#11991):
      // cleared to NULL and stamped synced inline under owner RLS (ludy_tenant has column UPDATE on the avatar fields
      // and owner satisfies conversation_identity_scope and conversation_access for every org thread) so background backfill never re-downloads them.
      const { rows: erasedLinkedConvAvatars } = await sql<{ had_avatar: boolean }>`
        UPDATE ludy_kernel.conversation_identity i
           SET avatar_data_url = NULL,
               avatar_synced_at = COALESCE(i.avatar_synced_at, ${ctx.now}),
               updated_at = ${ctx.now}
          FROM ludy_kernel.conversation_identity o
         WHERE o.org_id = i.org_id
           AND o.id = i.id
           AND i.org_id = ${ctx.orgId}::uuid
           AND i.erased_at IS NULL
           AND i.external_user_id !~ '^erased:k1:[0-9a-f]{64}$'
           AND (i.avatar_data_url IS NOT NULL OR i.avatar_synced_at IS NULL)
           AND (
             i.party_id IN (
               SELECT lp.id
                 FROM ludy_kernel.party lp
                WHERE lp.org_id = i.org_id
                  AND lp.id = ANY(${linkedPartyIds}::uuid[])
                  AND lp.kind = 'person'
             )
             OR EXISTS (
               SELECT 1
                 FROM ludy_kernel.conversation c
                 JOIN ludy_kernel.party lp
                   ON lp.org_id = c.org_id
                  AND lp.id = c.party_id
                WHERE c.org_id = i.org_id
                  AND c.identity_id = i.id
                  AND lp.id = ANY(${linkedPartyIds}::uuid[])
                  AND lp.kind = 'person'
             )
           )
         RETURNING (o.avatar_data_url IS NOT NULL) AS had_avatar`.execute(ctx.trx);
      add('ludy_kernel.conversation_identity.avatar_data_url', erasedLinkedConvAvatars.filter((r) => r.had_avatar).length);

      // Wake-driven Dy pre-meeting brief drafts for erased person parties (#9751): scrub text/facts and dismiss pending rows cleanly.
      const erasedBriefPointsJson = JSON.stringify([ERASED_TEXT_MARK]);
      const { rows: erasedLinkedBriefs } = await sql<{ summary: boolean; points: boolean; facts: boolean }>`
        UPDATE ludy_crm.pre_meeting_brief pb
           SET summary = ${ERASED_TEXT_MARK},
               points = ${erasedBriefPointsJson}::jsonb,
               facts = '{}'::jsonb,
               status = CASE WHEN pb.status = 'pending' THEN 'dismissed' ELSE pb.status END,
               decided_at = CASE WHEN pb.status = 'pending' THEN ${ctx.now} ELSE pb.decided_at END,
               updated_at = ${ctx.now}
          FROM ludy_crm.pre_meeting_brief o
         WHERE o.org_id = pb.org_id
           AND o.id = pb.id
           AND pb.org_id = ${ctx.orgId}::uuid
           AND (
             pb.party_id IN (
               SELECT lp.id
                 FROM ludy_kernel.party lp
                WHERE lp.org_id = pb.org_id
                  AND lp.id = ANY(${linkedPartyIds}::uuid[])
                  AND lp.kind = 'person'
             )
             OR EXISTS (
               SELECT 1
                 FROM ludy_crm.deal dl
                 JOIN ludy_kernel.party lp
                   ON lp.org_id = dl.org_id
                  AND lp.id = dl.party_id
                WHERE dl.org_id = pb.org_id
                  AND dl.id = pb.deal_id
                  AND lp.id = ANY(${linkedPartyIds}::uuid[])
                  AND lp.kind = 'person'
             )
           )
           AND (
             pb.summary <> ${ERASED_TEXT_MARK}
             OR pb.points <> ${erasedBriefPointsJson}::jsonb
             OR pb.facts <> '{}'::jsonb
             OR pb.status = 'pending'
           )
         RETURNING (o.summary <> ${ERASED_TEXT_MARK}) AS summary,
                   (o.points <> ${erasedBriefPointsJson}::jsonb) AS points,
                   (o.facts <> '{}'::jsonb) AS facts`.execute(ctx.trx);
      add('ludy_crm.pre_meeting_brief.summary', erasedLinkedBriefs.filter((r) => r.summary).length);
      add('ludy_crm.pre_meeting_brief.points', erasedLinkedBriefs.filter((r) => r.points).length);
      add('ludy_crm.pre_meeting_brief.facts', erasedLinkedBriefs.filter((r) => r.facts).length);

      // Clear any follow-up ludy_kernel.task rows created from those person-linked activities (#9550).
      const { rows: linkedActivityTaskRows } = await sql<{ linked_task_id: string }>`
        SELECT DISTINCT a.linked_task_id
          FROM ludy_crm.activity_log a
          JOIN ludy_kernel.party lp
            ON lp.org_id = a.org_id AND lp.id = a.party_id
         WHERE a.org_id = ${ctx.orgId}::uuid
           AND lp.id = ANY(${linkedPartyIds}::uuid[])
           AND lp.kind = 'person'
           AND a.linked_task_id IS NOT NULL
         ORDER BY a.linked_task_id ASC`.execute(ctx.trx);
      const linkedActivityTaskIds = linkedActivityTaskRows.map((r) => r.linked_task_id);
      if (linkedActivityTaskIds.length > 0) {
        const { rows: erasedLinkedActivityTasks } = await sql<{ title: boolean; description: boolean }>`
          UPDATE ludy_kernel.task t
             SET title = ${ERASED_TEXT_MARK},
                 description = NULL
            FROM ludy_kernel.task o
           WHERE o.org_id = t.org_id
             AND o.id = t.id
             AND t.org_id = ${ctx.orgId}::uuid
             AND t.id = ANY(${linkedActivityTaskIds}::uuid[])
             AND (t.title <> ${ERASED_TEXT_MARK} OR t.description IS NOT NULL)
           RETURNING (o.title <> ${ERASED_TEXT_MARK}) AS title,
                     (o.description IS NOT NULL) AS description`.execute(ctx.trx);
        add('ludy_kernel.task.title', erasedLinkedActivityTasks.filter((t) => t.title).length);
        add('ludy_kernel.task.description', erasedLinkedActivityTasks.filter((t) => t.description).length);
      }
    }
    // Any engage proposals referencing an erased party, booking, or group session registration (such as
    // crm.booking.create_approved, crm.booking.rebook_invite_approved, and crm.group_session.send_waitlist_offer_approved,
    // whose payloads may hold free text): blank their payloads and reject pending ones via the definer sweep (#6604, #8185, #12628).
    if (partyIdList.length > 0 || forgottenCpPartyIds.length > 0 || documentedCpPartyIds.length > 0 || bookings.length > 0 || groupRegs.length > 0) {
      const { rows: swept } = await sql<{ n: number }>`SELECT ludy_kernel.engage_proposal_erase_gone() AS n`.execute(ctx.trx);
      const erasedProposals = Number(swept[0]?.n ?? 0);
      if (erasedProposals > 0) add('ludy_kernel.proposal.payload', erasedProposals);
    }

    // External enrichment proposals linked to an erased/forgotten party or a matched person (even when retained on books or via another field) or mentioning the erased value (#9548).
    const forgottenExternalPartyIds = [...new Set([...forgottenPartyIds, ...forgottenCpPartyIds])];
    const matchedExternalPersonIds = [
      ...new Set([...partyIdList, ...forgottenCpPartyIds, ...documentedCpPartyIds, ...contactPoints.map((c) => c.party_id)]),
    ];
    if (forgottenExternalPartyIds.length > 0 || matchedExternalPersonIds.length > 0 || !shortNumber) {
      const proposalTextMatch = !shortNumber ? freeTextMatch(probe, sql.ref('ep.proposed_value')) : sql<boolean>`false`;
      const sourceLabelTextMatch = !shortNumber ? freeTextMatch(probe, sql.ref('ep.source_label')) : sql<boolean>`false`;
      const { rows: redactedExternalProposals } = await sql<{ erased_value: boolean; erased_label: boolean }>`
        UPDATE ludy_crm.enrichment_external_proposal ep
           SET proposed_value = ${ERASED_TEXT_MARK},
               source_label = CASE
                 WHEN ep.source = 'mcp_external' OR ${sourceLabelTextMatch} THEN ${ERASED_TEXT_MARK}
                 ELSE ep.source_label
               END,
               status = CASE WHEN ep.status = 'pending' THEN 'dismissed' ELSE ep.status END,
               decided_at = COALESCE(ep.decided_at, ${ctx.now}),
               updated_at = ${ctx.now}
          FROM ludy_crm.enrichment_external_proposal o
          JOIN ludy_kernel.party p ON p.org_id = o.org_id AND p.id = o.party_id
         WHERE o.org_id = ep.org_id
           AND o.id = ep.id
           AND ep.org_id = ${ctx.orgId}::uuid
           AND (
             ep.proposed_value <> ${ERASED_TEXT_MARK}
             OR (ep.source_label <> ${ERASED_TEXT_MARK} AND (ep.source = 'mcp_external' OR ${sourceLabelTextMatch}))
           )
           AND (
             (${forgottenExternalPartyIds.length > 0} AND ep.party_id = ANY(${forgottenExternalPartyIds}::uuid[]))
             OR (${matchedExternalPersonIds.length > 0} AND p.kind = 'person' AND ep.party_id = ANY(${matchedExternalPersonIds}::uuid[]))
             OR ${proposalTextMatch}
             OR ${sourceLabelTextMatch}
           )
         RETURNING (o.proposed_value <> ${ERASED_TEXT_MARK}) AS erased_value,
                   (ep.source_label = ${ERASED_TEXT_MARK} AND o.source_label <> ${ERASED_TEXT_MARK}) AS erased_label`.execute(ctx.trx);
      add('ludy_crm.enrichment_external_proposal.proposed_value', redactedExternalProposals.filter((r) => r.erased_value).length);
      add('ludy_crm.enrichment_external_proposal.source_label', redactedExternalProposals.filter((r) => r.erased_label).length);
    }

    // Social listening mentions and reviews linked to an erased/forgotten party or a matched person, or mentioning the erased value (#9894).
    // Clear external_url to NULL (never the text mark) so its https?:// CHECK holds, and leave triage status/decided_by/decided_at intact.
    if (forgottenExternalPartyIds.length > 0 || matchedExternalPersonIds.length > 0 || !shortNumber) {
      const listeningTextMatch = !shortNumber
        ? sql<boolean>`(
            ${freeTextMatch(probe, sql.ref('li.author_name'))}
            OR ${freeTextMatch(probe, sql.ref('li.author_handle'))}
            OR ${freeTextMatch(probe, sql.ref('li.title'))}
            OR ${freeTextMatch(probe, sql.ref('li.body'))}
            OR ${freeTextMatch(probe, sql.ref('li.external_url'))}
            OR ${freeTextMatch(probe, sql.ref('li.triage_note'))}
            OR ${freeTextMatch(probe, sql.ref('li.ai_reason'))}
            OR ${freeTextMatch(probe, sql.ref('li.ai_reply_draft'))}
          )`
        : sql<boolean>`false`;
      const { rows: redactedListening } = await sql<{
        erased_author_name: boolean;
        erased_author_handle: boolean;
        erased_title: boolean;
        erased_body: boolean;
        erased_external_url: boolean;
        erased_triage_note: boolean;
        erased_ai_reason: boolean;
        erased_ai_reply_draft: boolean;
      }>`
        UPDATE ludy_social.listening_item li
           SET author_name = NULL,
               author_handle = NULL,
               title = NULL,
               body = ${ERASED_TEXT_MARK},
               external_url = NULL,
               triage_note = NULL,
               ai_reason = NULL,
               ai_reply_draft = NULL,
               updated_at = ${ctx.now}
          FROM ludy_social.listening_item o
          LEFT JOIN ludy_kernel.party p ON p.org_id = o.org_id AND p.id = o.party_id
         WHERE o.org_id = li.org_id
           AND o.id = li.id
           AND li.org_id = ${ctx.orgId}::uuid
           AND (
             li.body <> ${ERASED_TEXT_MARK}
             OR li.author_name IS NOT NULL
             OR li.author_handle IS NOT NULL
             OR li.title IS NOT NULL
             OR li.external_url IS NOT NULL
             OR li.triage_note IS NOT NULL
             OR li.ai_reason IS NOT NULL
             OR li.ai_reply_draft IS NOT NULL
           )
           AND (
             (${forgottenExternalPartyIds.length > 0} AND li.party_id = ANY(${forgottenExternalPartyIds}::uuid[]))
             OR (${matchedExternalPersonIds.length > 0} AND p.kind = 'person' AND li.party_id = ANY(${matchedExternalPersonIds}::uuid[]))
             OR ${listeningTextMatch}
           )
         RETURNING (o.author_name IS NOT NULL) AS erased_author_name,
                   (o.author_handle IS NOT NULL) AS erased_author_handle,
                   (o.title IS NOT NULL) AS erased_title,
                   (o.body <> ${ERASED_TEXT_MARK}) AS erased_body,
                   (o.external_url IS NOT NULL) AS erased_external_url,
                   (o.triage_note IS NOT NULL) AS erased_triage_note,
                   (o.ai_reason IS NOT NULL) AS erased_ai_reason,
                   (o.ai_reply_draft IS NOT NULL) AS erased_ai_reply_draft`.execute(ctx.trx);
      add('ludy_social.listening_item.author_name', redactedListening.filter((r) => r.erased_author_name).length);
      add('ludy_social.listening_item.author_handle', redactedListening.filter((r) => r.erased_author_handle).length);
      add('ludy_social.listening_item.title', redactedListening.filter((r) => r.erased_title).length);
      add('ludy_social.listening_item.body', redactedListening.filter((r) => r.erased_body).length);
      add('ludy_social.listening_item.external_url', redactedListening.filter((r) => r.erased_external_url).length);
      add('ludy_social.listening_item.triage_note', redactedListening.filter((r) => r.erased_triage_note).length);
      add('ludy_social.listening_item.ai_reason', redactedListening.filter((r) => r.erased_ai_reason).length);
      add('ludy_social.listening_item.ai_reply_draft', redactedListening.filter((r) => r.erased_ai_reply_draft).length);
    }

    // Zalo OA share-info consent records (#8183): erasing the contact erases both pending shared values and the Decree 13 consent record.
    const shareConsentMatch = sql<boolean>`(
      (${prepPartyIds.length > 0} AND party_id = ANY(${prepPartyIds}::uuid[]))
      OR ${match('phone', 'pending_phone') ?? never}
      OR ${match('name', 'pending_name') ?? never}
      OR ${match('address', 'pending_address') ?? never}
    )`;
    const { rows: erasedShareConsents } = await sql<{ pending_phone: boolean; pending_name: boolean; pending_address: boolean }>`
      DELETE FROM ludy_kernel.contact_share_consent
      WHERE org_id = ${ctx.orgId}::uuid AND ${shareConsentMatch}
      RETURNING pending_phone IS NOT NULL AS pending_phone, pending_name IS NOT NULL AS pending_name, pending_address IS NOT NULL AS pending_address`.execute(ctx.trx);
    for (const c of erasedShareConsents) {
      add('ludy_kernel.contact_share_consent.pending_phone', Number(c.pending_phone));
      add('ludy_kernel.contact_share_consent.pending_name', Number(c.pending_name));
      add('ludy_kernel.contact_share_consent.pending_address', Number(c.pending_address));
    }

    // Recruiting candidates matched by their email or phone: their name, email, phone, CV metadata, and notes (plus scorecard/offer notes) are cleared.
    const candidateMatch = sql<boolean>`(${match('email', 'c.email') ?? never} OR ${match('phone', 'c.phone') ?? never})`;
    const { rows: candidates } = await sql<{ id: string; display_name: boolean; email: boolean; phone: boolean; notes: boolean; cv_filename: boolean }>`
      UPDATE ludy_hr.candidate c
         SET display_name = ${ERASED_PARTY_NAME}, email = NULL, phone = NULL, notes = NULL, source_channel = NULL,
             cv_filename = NULL, cv_mime_type = NULL, cv_size_bytes = NULL, cv_sha256 = NULL, cv_storage_key = NULL, cv_storage_generation = NULL,
             erased_at = COALESCE(c.erased_at, ${ctx.now}), updated_at = ${ctx.now}
        FROM ludy_hr.candidate o
       WHERE o.org_id = c.org_id AND o.id = c.id AND c.org_id = ${ctx.orgId}::uuid AND ${candidateMatch}
       RETURNING c.id, o.display_name <> ${ERASED_PARTY_NAME} AS display_name, o.email IS NOT NULL AS email,
                 o.phone IS NOT NULL AS phone, o.notes IS NOT NULL AS notes, o.cv_filename IS NOT NULL AS cv_filename`.execute(ctx.trx);
    for (const c of candidates) {
      add('ludy_hr.candidate.display_name', Number(c.display_name));
      add('ludy_hr.candidate.email', Number(c.email));
      add('ludy_hr.candidate.phone', Number(c.phone));
      add('ludy_hr.candidate.notes', Number(c.notes));
      add('ludy_hr.candidate.cv_filename', Number(c.cv_filename));
    }
    if (candidates.length > 0) {
      const matchedCandidateIds = candidates.map((c) => c.id);
      const { rows: clearedScorecardNotes } = await sql<{ id: string }>`
        UPDATE ludy_hr.interview_scorecard sc
           SET notes = NULL, updated_at = ${ctx.now}
         WHERE sc.org_id = ${ctx.orgId}::uuid AND sc.candidate_id = ANY(${matchedCandidateIds}::uuid[]) AND sc.notes IS NOT NULL
         RETURNING sc.id`.execute(ctx.trx);
      add('ludy_hr.interview_scorecard.notes', clearedScorecardNotes.length);
      const { rows: clearedOfferNotes } = await sql<{ id: string }>`
        UPDATE ludy_hr.job_offer jo
           SET notes = NULL, updated_at = ${ctx.now}
         WHERE jo.org_id = ${ctx.orgId}::uuid AND jo.candidate_id = ANY(${matchedCandidateIds}::uuid[]) AND jo.notes IS NOT NULL
         RETURNING jo.id`.execute(ctx.trx);
      add('ludy_hr.job_offer.notes', clearedOfferNotes.length);
      const { rows: clearedCandidateEmails } = await sql<{ id: string }>`
        UPDATE ludy_hr.candidate_email_delivery ced
           SET recipient_email = NULL,
               subject = NULL,
               body_preview = NULL,
               failure_reason = NULL,
               erased_at = COALESCE(ced.erased_at, ${ctx.now}),
               updated_at = ${ctx.now}
         WHERE ced.org_id = ${ctx.orgId}::uuid
           AND ced.candidate_id = ANY(${matchedCandidateIds}::uuid[])
           AND (
             ced.erased_at IS NULL
             OR ced.recipient_email IS NOT NULL
             OR ced.subject IS NOT NULL
             OR ced.body_preview IS NOT NULL
             OR ced.failure_reason IS NOT NULL
           )
         RETURNING ced.id`.execute(ctx.trx);
      if (clearedCandidateEmails.length > 0) {
        add('ludy_hr.candidate_email_delivery.recipient_email', clearedCandidateEmails.length);
        add('ludy_hr.candidate_email_delivery.subject', clearedCandidateEmails.length);
        add('ludy_hr.candidate_email_delivery.body_preview', clearedCandidateEmails.length);
        add('ludy_hr.candidate_email_delivery.failure_reason', clearedCandidateEmails.length);
      }
      await sql`
        UPDATE ludy_hr.interview_booking_link ibl
           SET status = 'cancelled', cancelled_at = ${ctx.now}, updated_at = ${ctx.now}
         WHERE ibl.org_id = ${ctx.orgId}::uuid AND ibl.candidate_id = ANY(${matchedCandidateIds}::uuid[]) AND ibl.status = 'active'`.execute(ctx.trx);
      const { rows: clearedRecordMinutes } = await sql<{ id: string }>`
        UPDATE ludy_hr.record_minutes rm
           SET summary = '[erased]',
               decisions = '[]'::jsonb,
               action_items = '[]'::jsonb,
               consent_subject_name = ${ERASED_PARTY_NAME},
               erased_at = COALESCE(rm.erased_at, ${ctx.now}),
               updated_at = ${ctx.now}
         WHERE rm.org_id = ${ctx.orgId}::uuid
           AND rm.candidate_id = ANY(${matchedCandidateIds}::uuid[])
           AND (
             rm.erased_at IS NULL
             OR rm.summary <> '[erased]'
             OR rm.decisions <> '[]'::jsonb
             OR rm.action_items <> '[]'::jsonb
             OR rm.consent_subject_name <> ${ERASED_PARTY_NAME}
           )
         RETURNING rm.id`.execute(ctx.trx);
      if (clearedRecordMinutes.length > 0) {
        add('ludy_hr.record_minutes.summary', clearedRecordMinutes.length);
        add('ludy_hr.record_minutes.decisions', clearedRecordMinutes.length);
        add('ludy_hr.record_minutes.action_items', clearedRecordMinutes.length);
        add('ludy_hr.record_minutes.consent_subject_name', clearedRecordMinutes.length);
      }
    }

    // Pre-boarding invites not yet promoted to a payroll_employee (#7795 Stage 17B): matched by candidate_id, email, or phone.
    const matchedCandidateIdArray = candidates.map((c) => c.id);
    const preboardCandidateCond =
      matchedCandidateIdArray.length > 0 ? sql`pi.candidate_id = ANY(${matchedCandidateIdArray}::uuid[])` : never;
    const preboardMatch = sql<boolean>`(${preboardCandidateCond} OR ${match('email', 'pi.email') ?? never} OR ${match('phone', 'pi.phone') ?? never})`;
    type ClearedPreboardRow = {
      id: string;
      display_name: boolean;
      email: boolean;
      phone: boolean;
      address: boolean;
      emergency_contact: boolean;
      birth_date: boolean;
      bank_code: boolean;
      bank_name: boolean;
      bank_routing_code: boolean;
      dependents_json: boolean;
      staging_subject_ref: string | null;
    };
    const { rows: clearedPreboards } = await sql<ClearedPreboardRow>`
      UPDATE ludy_hr.preboarding_invite pi
         SET status = CASE WHEN pi.status = 'pending' THEN 'revoked' ELSE pi.status END,
             display_name = NULL,
             email = NULL,
             phone = NULL,
             address = NULL,
             emergency_contact = NULL,
             birth_date = NULL,
             bank_code = NULL,
             bank_name = NULL,
             bank_routing_code = NULL,
             national_id_sealed = NULL,
             tax_code_sealed = NULL,
             insurance_number_sealed = NULL,
             bank_account_sealed = NULL,
             dependents_json = NULL,
             staging_subject_ref = NULL,
             updated_at = ${ctx.now}
        FROM ludy_hr.preboarding_invite o
       WHERE o.org_id = pi.org_id
         AND o.id = pi.id
         AND pi.org_id = ${ctx.orgId}::uuid
         AND pi.employee_id IS NULL
         AND ${preboardMatch}
       RETURNING pi.id,
                 o.display_name IS NOT NULL AS display_name,
                 o.email IS NOT NULL AS email,
                 o.phone IS NOT NULL AS phone,
                 o.address IS NOT NULL AS address,
                 o.emergency_contact IS NOT NULL AS emergency_contact,
                 o.birth_date IS NOT NULL AS birth_date,
                 o.bank_code IS NOT NULL AS bank_code,
                 o.bank_name IS NOT NULL AS bank_name,
                 o.bank_routing_code IS NOT NULL AS bank_routing_code,
                 o.dependents_json IS NOT NULL AS dependents_json,
                 o.staging_subject_ref`.execute(ctx.trx);
    if (clearedPreboards.length > 0) {
      for (const r of clearedPreboards) {
        add('ludy_hr.preboarding_invite.display_name', Number(r.display_name));
        add('ludy_hr.preboarding_invite.email', Number(r.email));
        add('ludy_hr.preboarding_invite.phone', Number(r.phone));
        add('ludy_hr.preboarding_invite.address', Number(r.address));
        add('ludy_hr.preboarding_invite.emergency_contact', Number(r.emergency_contact));
        add('ludy_hr.preboarding_invite.birth_date', Number(r.birth_date));
        add('ludy_hr.preboarding_invite.bank_code', Number(r.bank_code));
        add('ludy_hr.preboarding_invite.bank_name', Number(r.bank_name));
        add('ludy_hr.preboarding_invite.bank_routing_code', Number(r.bank_routing_code));
        add('ludy_hr.preboarding_invite.dependents_json', Number(r.dependents_json));
      }
      const preboardRefs = [
        ...new Set([
          ...clearedPreboards.map((r) => `employee:${r.id}`),
          ...clearedPreboards
            .map((r) => r.staging_subject_ref)
            .filter((ref): ref is string => ref !== null),
        ]),
      ];
      await sql`SELECT ludy_kernel.subject_key_shred(${preboardRefs}::text[]) AS n`.execute(ctx.trx);
    }

    // Rows of a contact import not yet committed (#2229), matched by email, phone or tax code: deleted whole, for the row
    // holds the person's name and details as read from the file. The batch keeps its counts.
    // Lock staged batches first in id order (using import_batch_status_idx), matching importCommit/Cancel/Expire so
    // concurrent import commands and erasure never deadlock.
    await sql`
      SELECT b.id
        FROM ludy_crm.import_batch b
       WHERE b.org_id = ${ctx.orgId}::uuid
         AND b.status = 'staged'
       ORDER BY b.id
       FOR UPDATE`.execute(ctx.trx);
    const importCustomFieldsMatch = !shortNumber
      ? sql<boolean>`(r.custom_fields <> '{}'::jsonb AND EXISTS (SELECT 1 FROM pg_catalog.jsonb_each_text(r.custom_fields) kv WHERE ${freeTextMatch(probe, sql.ref('kv.value'))}))`
      : never;
    const importMatch = sql<boolean>`(${match('email', 'r.email') ?? never} OR ${match('phone', 'r.phone') ?? never} OR ${match('tax_code', 'r.tax_code') ?? never} OR ${importCustomFieldsMatch})`;
    const { rows: staged } = await sql<{ batch_id: string; email: boolean; phone: boolean; tax_code: boolean; address: boolean; has_custom_fields: boolean }>`
      DELETE FROM ludy_crm.import_row r
       WHERE r.org_id = ${ctx.orgId}::uuid AND ${importMatch}
       RETURNING r.batch_id, r.email IS NOT NULL AS email, r.phone IS NOT NULL AS phone, r.tax_code IS NOT NULL AS tax_code,
                 r.address IS NOT NULL AS address, r.custom_fields <> '{}'::jsonb AS has_custom_fields`.execute(ctx.trx);
    // The staged batches that lost rows count what is left, so the preview and the Import button do not promise rows that are gone.
    const touched = [...new Set(staged.map((r) => r.batch_id))];
    if (touched.length > 0) {
      await sql`
        UPDATE ludy_crm.import_batch b SET
          total_rows = (SELECT count(*)::int FROM ludy_crm.import_row r WHERE r.org_id = b.org_id AND r.batch_id = b.id),
          new_rows = (SELECT count(*)::int FROM ludy_crm.import_row r WHERE r.org_id = b.org_id AND r.batch_id = b.id AND r.outcome = 'new'),
          duplicate_rows = (SELECT count(*)::int FROM ludy_crm.import_row r WHERE r.org_id = b.org_id AND r.batch_id = b.id AND r.outcome = 'duplicate'),
          conflict_rows = (SELECT count(*)::int FROM ludy_crm.import_row r WHERE r.org_id = b.org_id AND r.batch_id = b.id AND r.outcome = 'conflict'),
          invalid_rows = (SELECT count(*)::int FROM ludy_crm.import_row r WHERE r.org_id = b.org_id AND r.batch_id = b.id AND r.outcome = 'invalid'),
          new_companies = (SELECT count(DISTINCT ludy_kernel.search_fold(r.company_name))::int FROM ludy_crm.import_row r
                           WHERE r.org_id = b.org_id AND r.batch_id = b.id AND r.outcome = 'new' AND r.company_state = 'new')
        WHERE b.org_id = ${ctx.orgId}::uuid AND b.status = 'staged' AND b.id = ANY(${touched}::uuid[])`.execute(ctx.trx);
    }
    for (const r of staged) {
      add('ludy_crm.import_row.email', Number(r.email));
      add('ludy_crm.import_row.phone', Number(r.phone));
      add('ludy_crm.import_row.tax_code', Number(r.tax_code));
      add('ludy_crm.import_row.address', Number(r.address));
      add('ludy_crm.import_row.custom_fields', Number(r.has_custom_fields));
    }
    // Staged contact import batch filenames (#2256): decided batches always have filename = NULL (enforced by
    // import_batch_decided_filename_null_ck), so filtering on status = 'staged' uses import_batch_status_idx.
    const { rows: clearedImportFilenames } = await sql<{ id: string }>`
      UPDATE ludy_crm.import_batch b
         SET filename = NULL
       WHERE b.org_id = ${ctx.orgId}::uuid
         AND b.status = 'staged'
         AND b.filename IS NOT NULL
         AND (${freeTextMatch(probe, sql.ref('b.filename'))}
              OR (b.id = ANY(${touched}::uuid[])
                  AND NOT EXISTS (SELECT 1 FROM ludy_crm.import_row r WHERE r.org_id = b.org_id AND r.batch_id = b.id)))
       RETURNING b.id`.execute(ctx.trx);
    add('ludy_crm.import_batch.filename', clearedImportFilenames.length);

    // The stored results of a MISA catalogue check (#4112), keyed by the party's tax code: the rows of a party matching the probe are deleted whole (an item row's key is an item code, so only party rows are looked at).
    // Through the command's own transaction: the delete policy of the table lets an owner's context delete. A short tax code (fewer than 10 digits) is never matched here, as the stored keys are 10 or 13 digits.
    const matchKey = match('tax_code', 'm.match_key');
    if (matchKey) {
      // The checks are locked first (record_check locks its row too): a record that is writing results finishes before the delete looks, or waits and then finds its request moved on.
      await sql`SELECT 1 FROM ludy_finance.misa_amis_match_check WHERE org_id = ${ctx.orgId}::uuid FOR UPDATE`.execute(ctx.trx);
      const { rows: misaMatches } = await sql<{ n: number }>`
        WITH gone AS (
          DELETE FROM ludy_finance.misa_amis_match m
           WHERE m.org_id = ${ctx.orgId}::uuid AND m.kind = 'party' AND ${matchKey}
           RETURNING 1)
        SELECT count(*)::int AS n FROM gone`.execute(ctx.trx);
      add('ludy_finance.misa_amis_match.match_key', Number(misaMatches[0]?.n ?? 0));
      // A check that waits may have read the tax code before this erasure: its time is moved on, so a job that took the old time has its record ignored (record_check compares it) and cannot put the code back. The
      // check stays waiting until its ten minutes pass or a person asks again. Known limit (decided in #4128, noted for #4124): a job that only starts after this erasure takes the new time and may record a match
      // again for a tax code the books still carry (the vouchers keep their party's tax code under the legal hold); the match is derived data and the next erasure deletes it.
      await sql`UPDATE ludy_finance.misa_amis_match_check SET requested_at = pg_catalog.clock_timestamp() WHERE org_id = ${ctx.orgId}::uuid AND state = 'requested'`.execute(ctx.trx);
    }

    if (probe.kind === 'email') {
      // A mail from the person goes with its text (#779), which may name or describe them.
      const { rows: inbound } = await sql<{ body_text: boolean }>`
        UPDATE ludy_kernel.inbound_message t SET from_address = NULL, body_text = NULL
          FROM ludy_kernel.inbound_message o
         WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid AND ${match('email', 't.from_address') ?? never}
         RETURNING o.body_text IS NOT NULL AS body_text`.execute(ctx.trx);
      add('ludy_kernel.inbound_message.from_address', inbound.length);
      add('ludy_kernel.inbound_message.body_text', inbound.filter((m) => m.body_text).length);
      // Scrub any remaining gift card / service pack / affiliate settlement / lifecycle reminder mails matched directly by recipient address (e.g. if party.email changed after sending; #12629, #12506, #12847, #12846).
      const { rows: clearedCrmReminderMailsByEmail } = await sql<{
        had_payload: boolean;
        had_subject: boolean;
        had_to_address: boolean;
      }>`
        UPDATE ludy_kernel.mail_message m
           SET payload = NULL,
               subject = NULL,
               to_address = NULL,
               status = CASE WHEN m.status = 'queued' THEN 'suppressed' ELSE m.status END,
               updated_at = ${ctx.now}
          FROM ludy_kernel.mail_message o
         WHERE o.org_id = m.org_id
           AND o.id = m.id
           AND m.org_id = ${ctx.orgId}::uuid
           AND m.source IN ('crm.gift_card.send_expiry_reminder', 'crm.service_pack.send_renewal', 'crm.affiliate.send_settlement_notice', 'crm.lifecycle.send_reminder', 'crm.restock_waitlist.send_notice')
           AND ${match('email', 'm.to_address') ?? never}
        RETURNING o.payload IS NOT NULL AS had_payload,
                  o.subject IS NOT NULL AS had_subject,
                  o.to_address IS NOT NULL AS had_to_address`.execute(ctx.trx);
      add('ludy_kernel.mail_message.payload', clearedCrmReminderMailsByEmail.filter((m) => m.had_payload).length);
      add('ludy_kernel.mail_message.subject', clearedCrmReminderMailsByEmail.filter((m) => m.had_subject).length);
      add('ludy_kernel.mail_message.to_address', clearedCrmReminderMailsByEmail.filter((m) => m.had_to_address).length);
      const mails = await sql`
        UPDATE ludy_kernel.mail_message t SET to_address = NULL
         WHERE t.org_id = ${ctx.orgId}::uuid AND ${match('email', 't.to_address') ?? never}`.execute(ctx.trx);
      add('ludy_kernel.mail_message.to_address', Number(mails.numAffectedRows ?? 0));
      const contact = await sql`
        UPDATE ludy_kernel.tenant t SET contact_email = NULL
         WHERE t.org_id = ${ctx.orgId}::uuid AND ${match('email', 't.contact_email') ?? never}`.execute(ctx.trx);
      add('ludy_kernel.tenant.contact_email', Number(contact.numAffectedRows ?? 0));
      // A schedule keeps its other recipients; one left with nobody is deleted (it mailed only this person).
      // Deleted first, so an address listed twice in different cases never leaves an empty list.
      const dropped = await sql`
        DELETE FROM ludy_social.report_schedule t
         WHERE t.org_id = ${ctx.orgId}::uuid AND ${match('email_list', 't.recipients') ?? never}
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(t.recipients) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})`.execute(ctx.trx);
      const schedules = await sql`
        UPDATE ludy_social.report_schedule t
           SET recipients = ARRAY(SELECT r.v FROM pg_catalog.unnest(t.recipients) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
         WHERE t.org_id = ${ctx.orgId}::uuid AND ${match('email_list', 't.recipients') ?? never}`.execute(ctx.trx);
      add('ludy_social.report_schedule.recipients', Number(schedules.numAffectedRows ?? 0) + Number(dropped.numAffectedRows ?? 0));

      // Client portal allowed_emails (#5893, ADR-0062): compute remaining emails and revoke in one atomic UPDATE
      // so concurrent erasures never strip the last email without setting revoked_at.
      const portalErased = await sql`
        UPDATE ludy_projects.portal_link t
           SET allowed_emails = CASE
                 WHEN COALESCE(
                   pg_catalog.cardinality(
                     ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
                   ),
                   0
                 ) = 0 THEN NULL
                 ELSE ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
               END,
               revoked_at = CASE
                 WHEN COALESCE(
                   pg_catalog.cardinality(
                     ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
                   ),
                   0
                 ) = 0 THEN COALESCE(t.revoked_at, ${ctx.now})
                 ELSE t.revoked_at
               END,
               updated_at = ${ctx.now}
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.allowed_emails IS NOT NULL
           AND ${match('email_list', 't.allowed_emails') ?? never}`.execute(ctx.trx);
      add('ludy_projects.portal_link.allowed_emails', Number(portalErased.numAffectedRows ?? 0));

      // Public note share link allowed_emails (#8344, Wave 17A Slice 2): remove matching email and revoke in one atomic UPDATE
      // if removing the email empties the allowlist so a restricted link never degrades into an open link.
      const noteShareErased = await sql`
        UPDATE ludy_notes.note_share_link t
           SET allowed_emails = CASE
                 WHEN COALESCE(
                   pg_catalog.cardinality(
                     ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
                   ),
                   0
                 ) = 0 THEN NULL
                 ELSE ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
               END,
               revoked_at = CASE
                 WHEN COALESCE(
                   pg_catalog.cardinality(
                     ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
                   ),
                   0
                 ) = 0 THEN COALESCE(t.revoked_at, ${ctx.now})
                 ELSE t.revoked_at
               END,
               updated_at = ${ctx.now}
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.allowed_emails IS NOT NULL
           AND ${match('email_list', 't.allowed_emails') ?? never}`.execute(ctx.trx);
      add('ludy_notes.note_share_link.allowed_emails', Number(noteShareErased.numAffectedRows ?? 0));

      // Public multi-page wiki notebook share link allowed_emails (#10619, Wave 34D Slice 1): remove matching email and revoke in one atomic UPDATE
      // if removing the email empties the allowlist so a restricted link never degrades into an open link.
      const notebookShareErased = await sql`
        UPDATE ludy_notes.notebook_share_link t
           SET allowed_emails = CASE
                 WHEN COALESCE(
                   pg_catalog.cardinality(
                     ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
                   ),
                   0
                 ) = 0 THEN NULL
                 ELSE ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
               END,
               revoked_at = CASE
                 WHEN COALESCE(
                   pg_catalog.cardinality(
                     ARRAY(SELECT r.v FROM pg_catalog.unnest(t.allowed_emails) AS r(v) WHERE pg_catalog.lower(r.v) <> ${probe.email})
                   ),
                   0
                 ) = 0 THEN COALESCE(t.revoked_at, ${ctx.now})
                 ELSE t.revoked_at
               END,
               updated_at = ${ctx.now}
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND t.allowed_emails IS NOT NULL
           AND ${match('email_list', 't.allowed_emails') ?? never}`.execute(ctx.trx);
      add('ludy_notes.notebook_share_link.allowed_emails', Number(notebookShareErased.numAffectedRows ?? 0));
    }

    // Unsealed eSign recipients (#3323, #3427): erase unsealed signers (locking envelope -> signer -> signing_token ->
    // field -> signing_otp) BEFORE ludy_sign.personal_erase_otp so we never acquire signing_otp prior to parent locks.
    const { rows: erasedSignRows } = await sql<{
      counts: {
        signers: number;
        emails: number;
        phones: number;
        typedSignatures: number;
        userAgents: number;
        fieldSignatures: number;
        otps: number;
        delegatedNames?: number;
        delegatedEmails?: number;
        delegationReasons?: number;
        comments?: number;
        changeRequests?: number;
        fixedRoles?: number;
        templateApprovers?: number;
        approvalDecisionNotes?: number;
        bulkRecipientNames?: number;
        bulkRecipientEmails?: number;
        bulkRecipientPhones?: number;
        bulkRecipientMergeValues?: number;
      };
    }>`
      SELECT ludy_sign.personal_erase_unsealed_signers(${probe.kind}, ${probeValue(probe)}) AS counts
    `.execute(ctx.trx);
    const erasedSign = erasedSignRows[0]?.counts;
    if (erasedSign) {
      add('ludy_sign.signing_otp.email', erasedSign.otps);
      add('ludy_sign.signer.name', erasedSign.signers);
      add('ludy_sign.signer.email', erasedSign.emails);
      add('ludy_sign.signer.phone', erasedSign.phones);
      add('ludy_sign.signer.signature_typed_text', erasedSign.typedSignatures);
      add('ludy_sign.signer.signer_user_agent', erasedSign.userAgents);
      add('ludy_sign.field.signature_png_base64', erasedSign.fieldSignatures);
      add('ludy_sign.signer.delegated_from_name', erasedSign.delegatedNames ?? 0);
      add('ludy_sign.signer.delegated_from_email', erasedSign.delegatedEmails ?? 0);
      add('ludy_sign.signer.delegation_reason', erasedSign.delegationReasons ?? 0);
      add('ludy_sign.envelope_comment.body', erasedSign.comments ?? 0);
      add('ludy_sign.envelope_change_request.comment', erasedSign.changeRequests ?? 0);
      add('ludy_sign.template_role.fixed_user_id', erasedSign.fixedRoles ?? 0);
      add('ludy_sign.template_approver.approver_user_id', erasedSign.templateApprovers ?? 0);
      add('ludy_sign.envelope_approval_step.decision_note', erasedSign.approvalDecisionNotes ?? 0);
      add('ludy_sign.bulk_send_recipient.recipient_name', erasedSign.bulkRecipientNames ?? 0);
      add('ludy_sign.bulk_send_recipient.recipient_email', erasedSign.bulkRecipientEmails ?? 0);
      add('ludy_sign.bulk_send_recipient.recipient_phone', erasedSign.bulkRecipientPhones ?? 0);
      add('ludy_sign.bulk_send_recipient.merge_values_json', erasedSign.bulkRecipientMergeValues ?? 0);
    }
    if (probe.kind === 'email') {
      const { rows: signOtp } = await sql<{ count: number }>`
        SELECT ludy_sign.personal_erase_otp(${probe.email}) AS count`.execute(ctx.trx);
      add('ludy_sign.signing_otp.email', Number(signOtp[0]?.count ?? 0));

      const { rows: roadmapMachinery } = await sql<{ counts: { otps: number; subscribers: number } }>`
        SELECT ludy_projects.personal_erase_roadmap_machinery(${probe.email}) AS counts`.execute(ctx.trx);
      add('ludy_projects.roadmap_otp.email', Number(roadmapMachinery[0]?.counts?.otps ?? 0));
      add('ludy_projects.roadmap_subscriber.email_sealed', Number(roadmapMachinery[0]?.counts?.subscribers ?? 0));

      const { rows: portalMachinery } = await sql<{ counts: { otps: number } }>`
        SELECT ludy_projects.personal_erase_portal_machinery(${probe.email}) AS counts`.execute(ctx.trx);
      add('ludy_projects.portal_otp.email', Number(portalMachinery[0]?.counts?.otps ?? 0));

      const { rows: noteShareMachinery } = await sql<{ counts: { otps: number; private_links?: number } }>`
        SELECT ludy_notes.personal_erase_note_share_machinery(${probe.email}) AS counts`.execute(ctx.trx);
      add('ludy_notes.note_share_otp.email', Number(noteShareMachinery[0]?.counts?.otps ?? 0));
      add('ludy_notes.note_share_link.allowed_emails', Number(noteShareMachinery[0]?.counts?.private_links ?? 0));

      const { rows: notebookShareMachinery } = await sql<{ counts: { otps: number; private_links?: number } }>`
        SELECT ludy_notes.personal_erase_notebook_share_machinery(${probe.email}) AS counts`.execute(ctx.trx);
      add('ludy_notes.notebook_share_otp.email', Number(notebookShareMachinery[0]?.counts?.otps ?? 0));
      add('ludy_notes.notebook_share_link.allowed_emails', Number(notebookShareMachinery[0]?.counts?.private_links ?? 0));
    }

    // The raw body of a bank feed notice that waits for the worker (#4203): a notice whose text mentions the value is deleted (it is only a hint to pull and is deleted, not redacted, so the short-number guard below does not apply to it: a short number can only delete a hint that is rebuilt by the next notice). Through the owner-only definer: the table has no login role grant.
    const { rows: hookNotices } = await sql<{ rows: number }>`
      SELECT ludy_finance.personal_data_erase_bank_feed_notice(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
    add('ludy_finance.bank_feed_webhook_notice.body', Number(hookNotices[0]?.rows ?? 0));

    // The raw body of a payment collection notice waiting for the worker (#12908): deleted when its text mentions the value.
    const { rows: paymentCollectionNotices } = await sql<{ rows: number }>`
      SELECT ludy_finance.personal_data_erase_payment_collection_notice(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
    add('ludy_finance.payment_collection_webhook_notice.body', Number(paymentCollectionNotices[0]?.rows ?? 0));

    // The raw body of a marketplace push that waits for the worker (#4316): the same, deleted when its text mentions the value.
    const { rows: marketplaceNotices } = await sql<{ rows: number }>`
      SELECT ludy_finance.personal_data_erase_marketplace_hook_notice(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
    add('ludy_finance.marketplace_hook_notice.body', Number(marketplaceNotices[0]?.rows ?? 0));

    // Transient raw GitHub webhook notice waiting for worker claim (#5158): deleted when its text mentions the value.
    const { rows: githubNotices } = await sql<{ rows: number }>`
      SELECT ludy_projects.personal_data_erase_github_notice(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
    add('ludy_projects.github_webhook_notice.body', Number(githubNotices[0]?.rows ?? 0));

    // Sender-side KYC attachment checks (#4443, PDPL Law 91/2025/QH15; summary counts #4510): delete any
    // kyc_check row in the org whose findings_json quotes the value (including 8/9-digit legacy CMND numbers
    // and rows on attendees-only meeting_minutes envelopes via the owner-only definer), detach matching unsealed
    // attachment links, and report both KYC row and attachment counts; sealed agreement files stay untouched.
    const { rows: kycRows } = await sql<{
      summary: { rows?: number; attachments?: number; unsealedAttachments?: number };
    }>`
      SELECT ludy_sign.personal_data_erase_kyc_check_summary(${probe.kind}, ${probeValue(probe)}) AS summary`.execute(ctx.trx);
    const kycSummary = kycRows[0]?.summary;
    add('ludy_sign.kyc_check.findings_json', Number(kycSummary?.rows ?? 0));
    add('ludy_sign.kyc_check.file_id', Number(kycSummary?.attachments ?? 0));
    add('ludy_sign.field.attachment_file_id', Number(kycSummary?.unsealedAttachments ?? 0));

    // Notes (#1678, ADR-0037 section 5). A shared note stays and has every mention of the value edited out, the one
    // case where someone other than its author edits a note: ERASED_TEXT_MARK in its title and body where the value
    // was, cut to the column's limit should the mark be longer than the value, and a tag that mentions it goes (all of
    // them, when the value only shows across tags). Its search words
    // follow by trigger. A private note or to-do is its author's alone: ludy_notes.private_erase deletes it whole,
    // unread, once an earlier notice told the author (kernel.personal_data.notify); one never named stays, reported
    // below as kept.
    const mentions = (column: string) => freeTextMatch(probe, sql.ref(column));
    const tagsOf = (alias: string) => sql`pg_catalog.array_to_string(${sql.ref(`${alias}.tags`)}, ' ')`;
    const keptTags = sql`ARRAY(SELECT g.v FROM pg_catalog.unnest(t.tags) WITH ORDINALITY AS g(v, i) WHERE NOT ${freeTextMatch(probe, sql.ref('g.v'))} ORDER BY g.i)`;
    const stillAcross = freeTextMatch(probe, sql`pg_catalog.array_to_string(${keptTags}, ' ')`);
    // Acquire the single bounded org erasure barrier before any ludy_notes lock/update and update shared notebooks
    // before shared/private notes so concurrent notebook-referencing writes (noteUpdate/noteSetVisibility/notebookUpdate)
    // stay strictly deadlock-free in canonical notes.erase -> notebook[id ASC] -> note[id ASC] order.
    const notesEraseLockKey = `notes.erase:${ctx.orgId.toLowerCase()}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${notesEraseLockKey}, 0))`.execute(ctx.trx);
    await sql`
      SELECT b.id FROM ludy_notes.notebook b
       WHERE b.org_id = ${ctx.orgId}::uuid AND b.visibility = 'org'
         AND (${mentions('b.name')} OR (b.stack_name IS NOT NULL AND ${mentions('b.stack_name')}))
       ORDER BY b.id
       FOR NO KEY UPDATE OF b`.execute(ctx.trx);
    const { rows: notebooks } = await sql<{ name: boolean; stack_name: boolean }>`
      UPDATE ludy_notes.notebook t
         SET name = COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('t.name'), ERASED_TEXT_MARK)}, ${NOTEBOOK_NAME_MAX}::int)), ''), ${ERASED_TEXT_MARK}),
             stack_name = CASE
               WHEN t.stack_name IS NOT NULL AND ${mentions('t.stack_name')}
                 THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('t.stack_name'), ERASED_TEXT_MARK)}, ${NOTEBOOK_STACK_MAX}::int)), ''), ${ERASED_TEXT_MARK})
               ELSE t.stack_name
             END,
             revision = t.revision + 1, updated_at = GREATEST(t.updated_at, pg_catalog.clock_timestamp(), ${ctx.now})
        FROM ludy_notes.notebook o
       WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid AND t.visibility = 'org'
         AND (${mentions('t.name')} OR (t.stack_name IS NOT NULL AND ${mentions('t.stack_name')}))
       RETURNING ${mentions('o.name')} AS name, (o.stack_name IS NOT NULL AND ${mentions('o.stack_name')}) AS stack_name`.execute(ctx.trx);
    add('ludy_notes.notebook.name', notebooks.filter((b) => b.name).length);
    add('ludy_notes.notebook.stack_name', notebooks.filter((b) => b.stack_name).length);
    // Lock every shared note whose text, snapshot, or attachment names the value first, in id order (#3562, #5035).
    // Keep this two-step explicit query separate from the later DELETE FROM ludy_notes.attachment (#5127):
    // 1) Locking every matched note upfront in ORDER BY n.id BEFORE updating note/note_template or deleting
    //    note_version/attachment guarantees canonical notes.erase -> notebook[id ASC] -> note[id ASC] -> attachment
    //    lock acquisition order (matching noteAttachmentDelete and avoiding AB-BA deadlocks when only a snapshot or
    //    attachment matches).
    // 2) Folding this into an un-materialized CTE inside DELETE FROM attachment would let PostgreSQL pipeline/reorder
    //    joins and lock attachment rows before every parent note is locked, and would skip notes matched only via
    //    note_version/attachment prior to the note/note_version steps above.
    const { rows: lockedSharedNotes } = await sql<{ id: string }>`
      SELECT n.id FROM ludy_notes.note n
       WHERE n.org_id = ${ctx.orgId}::uuid AND n.visibility = 'org'
         AND (${mentions('n.title')} OR ${mentions('n.body')} OR ${freeTextMatch(probe, tagsOf('n'))}
              OR (n.verified_signoff_note IS NOT NULL AND ${mentions('n.verified_signoff_note')})
              OR EXISTS (
                SELECT 1 FROM ludy_notes.note_version v
                 WHERE v.org_id = n.org_id AND v.note_id = n.id
                   AND (${mentions('v.title')} OR ${mentions('v.body')} OR ${freeTextMatch(probe, tagsOf('v'))}))
              OR EXISTS (
                SELECT 1 FROM ludy_notes.attachment a
                 WHERE a.org_id = n.org_id AND a.note_id = n.id
                   AND (${mentions('a.filename')} OR ${mentions('a.extracted_text')}))
              OR EXISTS (
                SELECT 1 FROM ludy_notes.note_comment c
                 WHERE c.org_id = n.org_id AND c.note_id = n.id
                   AND (${mentions('c.body')} OR (c.section_heading IS NOT NULL AND ${mentions('c.section_heading')}))))
       ORDER BY n.id
       -- personalDataErase only redacts non-key text columns on shared notes; FOR NO KEY UPDATE blocks concurrent edits without conflicting with FK FOR KEY SHARE inserts (e.g. todoCreate/todoAcceptSuggestions).
       FOR NO KEY UPDATE OF n`.execute(ctx.trx);
    const lockedSharedNoteIds = lockedSharedNotes.map((n) => n.id);
    const { rows: notes } = await sql<{ title: boolean; body: boolean; tags: boolean; verified_signoff_note: boolean }>`
      UPDATE ludy_notes.note t
         SET title = pg_catalog.left(${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}, ${NOTE_TITLE_MAX}::int),
             body = pg_catalog.left(${freeTextRedact(probe, sql.ref('t.body'), ERASED_TEXT_MARK)}, ${NOTE_BODY_MAX}::int),
             tags = CASE WHEN ${stillAcross} THEN '{}'::text[] ELSE ${keptTags} END,
             verified_by = CASE WHEN t.doc_kind = 'sop' AND (${mentions('t.title')} OR ${mentions('t.body')}) THEN NULL ELSE t.verified_by END,
             verified_at = CASE WHEN t.doc_kind = 'sop' AND (${mentions('t.title')} OR ${mentions('t.body')}) THEN NULL ELSE t.verified_at END,
             verified_revision = CASE WHEN t.doc_kind = 'sop' AND (${mentions('t.title')} OR ${mentions('t.body')}) THEN NULL ELSE t.verified_revision END,
             verified_content_sha256 = CASE WHEN t.doc_kind = 'sop' AND (${mentions('t.title')} OR ${mentions('t.body')}) THEN NULL ELSE t.verified_content_sha256 END,
             verified_signoff_note = CASE
               WHEN t.doc_kind = 'sop' AND (${mentions('t.title')} OR ${mentions('t.body')}) THEN NULL
               WHEN t.verified_signoff_note IS NOT NULL AND ${mentions('t.verified_signoff_note')}
                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.verified_signoff_note'), ERASED_TEXT_MARK)}, ${NOTE_SOP_SIGNOFF_NOTE_MAX}::int)
               ELSE t.verified_signoff_note
             END,
             revision = t.revision + 1, updated_at = GREATEST(t.updated_at, pg_catalog.clock_timestamp(), ${ctx.now})
        FROM ludy_notes.note o
       WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid AND t.visibility = 'org'
         AND (${mentions('t.title')} OR ${mentions('t.body')} OR ${freeTextMatch(probe, tagsOf('t'))} OR (t.verified_signoff_note IS NOT NULL AND ${mentions('t.verified_signoff_note')}))
       RETURNING ${mentions('o.title')} AS title, ${mentions('o.body')} AS body, ${freeTextMatch(probe, tagsOf('o'))} AS tags, (o.verified_signoff_note IS NOT NULL AND ${mentions('o.verified_signoff_note')}) AS verified_signoff_note`.execute(ctx.trx);
    add('ludy_notes.note.title', notes.filter((n) => n.title).length);
    add('ludy_notes.note.body', notes.filter((n) => n.body).length);
    add('ludy_notes.note.tags', notes.filter((n) => n.tags).length);
    add('ludy_notes.note.verified_signoff_note', notes.filter((n) => n.verified_signoff_note).length);
    // Shared note templates (#3562): redact mentions in place so the org's template stays usable, matching shared notes.
    const { rows: noteTemplates } = await sql<{ name: boolean; title: boolean; body: boolean; tags: boolean }>`
      UPDATE ludy_notes.note_template t
         SET name = COALESCE(
               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('t.name'), ERASED_TEXT_MARK)}, ${NOTE_TEMPLATE_NAME_MAX}::int)), ''),
               ${ERASED_TEXT_MARK}
             ),
             title = pg_catalog.left(${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}, ${NOTE_TITLE_MAX}::int),
             body = pg_catalog.left(${freeTextRedact(probe, sql.ref('t.body'), ERASED_TEXT_MARK)}, ${NOTE_BODY_MAX}::int),
             tags = CASE WHEN ${stillAcross} THEN '{}'::text[] ELSE ${keptTags} END,
             revision = t.revision + 1, updated_at = GREATEST(t.updated_at, pg_catalog.clock_timestamp(), ${ctx.now})
        FROM ludy_notes.note_template o
       WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid AND t.visibility = 'org'
         AND (${mentions('t.name')} OR ${mentions('t.title')} OR ${mentions('t.body')} OR ${freeTextMatch(probe, tagsOf('t'))})
       RETURNING ${mentions('o.name')} AS name, ${mentions('o.title')} AS title, ${mentions('o.body')} AS body, ${freeTextMatch(probe, tagsOf('o'))} AS tags`.execute(ctx.trx);
    add('ludy_notes.note_template.name', noteTemplates.filter((n) => n.name).length);
    add('ludy_notes.note_template.title', noteTemplates.filter((n) => n.title).length);
    add('ludy_notes.note_template.body', noteTemplates.filter((n) => n.body).length);
    add('ludy_notes.note_template.tags', noteTemplates.filter((n) => n.tags).length);
    // Version snapshots of shared notes (#3562): immutable rows, so matching snapshots are deleted rather than edited in place.
    const { rows: noteVersions } = await sql<{ title: boolean; body: boolean; tags: boolean }>`
      DELETE FROM ludy_notes.note_version t
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = t.org_id AND n.id = t.note_id AND n.visibility = 'org')
         AND (${mentions('t.title')} OR ${mentions('t.body')} OR ${freeTextMatch(probe, tagsOf('t'))})
       RETURNING ${mentions('t.title')} AS title, ${mentions('t.body')} AS body, ${freeTextMatch(probe, tagsOf('t'))} AS tags`.execute(ctx.trx);
    add('ludy_notes.note_version.title', noteVersions.filter((n) => n.title).length);
    add('ludy_notes.note_version.body', noteVersions.filter((n) => n.body).length);
    add('ludy_notes.note_version.tags', noteVersions.filter((n) => n.tags).length);
    // Review comments on shared org notes (#8778): redact matching text in place while preserving char_length(btrim(body)) >= 1.
    const { rows: noteComments } = await sql<{ body: boolean; section_heading: boolean }>`
      UPDATE ludy_notes.note_comment t
         SET body = CASE
               WHEN ${mentions('t.body')} THEN COALESCE(
                 NULLIF(
                   pg_catalog.btrim(
                     CASE
                       WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.body'), ERASED_TEXT_MARK)}) > ${NOTE_COMMENT_BODY_MAX}::int
                         THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.body'), ERASED_TEXT_MARK)}, ${NOTE_COMMENT_BODY_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                       ELSE ${freeTextRedact(probe, sql.ref('t.body'), ERASED_TEXT_MARK)}
                     END
                   ),
                   ''
                 ),
                 ${ERASED_TEXT_MARK}
               )
               ELSE t.body
             END,
             section_heading = CASE
               WHEN t.section_heading IS NOT NULL AND ${mentions('t.section_heading')} THEN
                 NULLIF(
                   pg_catalog.btrim(
                     CASE
                       WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.section_heading'), ERASED_TEXT_MARK)}) > ${NOTE_COMMENT_SECTION_HEADING_MAX}::int
                         THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.section_heading'), ERASED_TEXT_MARK)}, ${NOTE_COMMENT_SECTION_HEADING_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                       ELSE ${freeTextRedact(probe, sql.ref('t.section_heading'), ERASED_TEXT_MARK)}
                     END
                   ),
                   ''
                 )
               ELSE t.section_heading
             END,
             updated_at = GREATEST(t.updated_at, pg_catalog.clock_timestamp(), ${ctx.now})
        FROM ludy_notes.note_comment o
       WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid
         AND EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = t.org_id AND n.id = t.note_id AND n.visibility = 'org')
         AND (${mentions('t.body')} OR (t.section_heading IS NOT NULL AND ${mentions('t.section_heading')}))
       RETURNING ${mentions('o.body')} AS body, (o.section_heading IS NOT NULL AND ${mentions('o.section_heading')}) AS section_heading`.execute(ctx.trx);
    add('ludy_notes.note_comment.body', noteComments.filter((c) => c.body).length);
    add('ludy_notes.note_comment.section_heading', noteComments.filter((c) => c.section_heading).length);
    // Onboarding SOP packs (#10619): redact matching text in place while preserving title non-empty and nullable description/role_label constraints.
    const { rows: sopOnboardingPacks } = await sql<{ title: boolean; description: boolean; role_label: boolean }>`
      UPDATE ludy_notes.sop_onboarding_pack t
         SET title = CASE
               WHEN ${mentions('t.title')} THEN COALESCE(
                 NULLIF(
                   pg_catalog.btrim(
                     CASE
                       WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}) > ${SOP_ONBOARDING_PACK_TITLE_MAX}::int
                         THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}, ${SOP_ONBOARDING_PACK_TITLE_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                       ELSE ${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}
                     END
                   ),
                   ''
                 ),
                 ${ERASED_TEXT_MARK}
               )
               ELSE t.title
             END,
             description = CASE
               WHEN t.description IS NOT NULL AND ${mentions('t.description')} THEN
                 NULLIF(
                   pg_catalog.btrim(
                     CASE
                       WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.description'), ERASED_TEXT_MARK)}) > ${SOP_ONBOARDING_PACK_DESC_MAX}::int
                         THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.description'), ERASED_TEXT_MARK)}, ${SOP_ONBOARDING_PACK_DESC_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                       ELSE ${freeTextRedact(probe, sql.ref('t.description'), ERASED_TEXT_MARK)}
                     END
                   ),
                   ''
                 )
               ELSE t.description
             END,
             role_label = CASE
               WHEN t.role_label IS NOT NULL AND ${mentions('t.role_label')} THEN
                 NULLIF(
                   pg_catalog.btrim(
                     CASE
                       WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.role_label'), ERASED_TEXT_MARK)}) > ${SOP_ONBOARDING_PACK_ROLE_MAX}::int
                         THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.role_label'), ERASED_TEXT_MARK)}, ${SOP_ONBOARDING_PACK_ROLE_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                       ELSE ${freeTextRedact(probe, sql.ref('t.role_label'), ERASED_TEXT_MARK)}
                     END
                   ),
                   ''
                 )
               ELSE t.role_label
             END,
             updated_by = COALESCE(${ctx.actor.type === 'user' ? ctx.actor.userId : null}::uuid, t.updated_by),
             updated_at = GREATEST(t.updated_at, pg_catalog.clock_timestamp(), ${ctx.now})
        FROM ludy_notes.sop_onboarding_pack o
       WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid
         AND (${mentions('t.title')} OR (t.description IS NOT NULL AND ${mentions('t.description')}) OR (t.role_label IS NOT NULL AND ${mentions('t.role_label')}))
       RETURNING ${mentions('o.title')} AS title,
                 (o.description IS NOT NULL AND ${mentions('o.description')}) AS description,
                 (o.role_label IS NOT NULL AND ${mentions('o.role_label')}) AS role_label`.execute(ctx.trx);
    add('ludy_notes.sop_onboarding_pack.title', sopOnboardingPacks.filter((p) => p.title).length);
    add('ludy_notes.sop_onboarding_pack.description', sopOnboardingPacks.filter((p) => p.description).length);
    add('ludy_notes.sop_onboarding_pack.role_label', sopOnboardingPacks.filter((p) => p.role_label).length);
    // Coworker Company Playbooks / SOPs (#13441): redact matching personal data in place while preserving title non-empty and length constraints.
    const { rows: agentPlaybooks } = await sql<{ title: boolean; instructions: boolean }>`
      UPDATE ludy_kernel.agent_playbook t
         SET title = CASE
               WHEN ${mentions('t.title')} THEN COALESCE(
                 NULLIF(
                   pg_catalog.btrim(
                     CASE
                       WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}) > ${AGENT_PLAYBOOK_TITLE_MAX}::int
                         THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}, ${AGENT_PLAYBOOK_TITLE_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                       ELSE ${freeTextRedact(probe, sql.ref('t.title'), ERASED_TEXT_MARK)}
                     END
                   ),
                   ''
                 ),
                 ${ERASED_TEXT_MARK}
               )
               ELSE t.title
             END,
             instructions = CASE
               WHEN ${mentions('t.instructions')} THEN
                 CASE
                   WHEN pg_catalog.char_length(${freeTextRedact(probe, sql.ref('t.instructions'), ERASED_TEXT_MARK)}) > ${AGENT_PLAYBOOK_INSTRUCTIONS_MAX}::int
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.instructions'), ERASED_TEXT_MARK)}, ${AGENT_PLAYBOOK_INSTRUCTIONS_MAX - ERASED_TEXT_MARK.length}::int) || ${ERASED_TEXT_MARK}
                   ELSE ${freeTextRedact(probe, sql.ref('t.instructions'), ERASED_TEXT_MARK)}
                 END
               ELSE t.instructions
             END,
             version = t.version + 1,
             updated_by = COALESCE(${ctx.actor.type === 'user' ? ctx.actor.userId : null}::uuid, t.updated_by),
             updated_at = GREATEST(t.updated_at, pg_catalog.clock_timestamp(), ${ctx.now})
        FROM ludy_kernel.agent_playbook o
       WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid
         AND (${mentions('t.title')} OR ${mentions('t.instructions')})
       RETURNING ${mentions('o.title')} AS title, ${mentions('o.instructions')} AS instructions`.execute(ctx.trx);
    add('ludy_kernel.agent_playbook.title', agentPlaybooks.filter((p) => p.title).length);
    add('ludy_kernel.agent_playbook.instructions', agentPlaybooks.filter((p) => p.instructions).length);
    const { rows: sharedNoteAttachments } =
      lockedSharedNoteIds.length === 0
        ? { rows: [] }
        : await sql<{ note_id: string; filename: boolean; extracted_text: boolean }>`
            DELETE FROM ludy_notes.attachment a
             WHERE a.org_id = ${ctx.orgId}::uuid
               AND a.note_id = ANY(${lockedSharedNoteIds}::uuid[])
               AND (${mentions('a.filename')} OR ${mentions('a.extracted_text')})
             RETURNING a.note_id, ${mentions('a.filename')} AS filename, ${mentions('a.extracted_text')} AS extracted_text`.execute(ctx.trx);
    add('ludy_notes.attachment.filename', sharedNoteAttachments.filter((a) => a.filename).length);
    add('ludy_notes.attachment.extracted_text', sharedNoteAttachments.filter((a) => a.extracted_text).length);
    const touchedSharedNoteIds = [...new Set(sharedNoteAttachments.map((a) => a.note_id))];
    if (touchedSharedNoteIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_notes.note')
        .set({ updated_at: sql<Date>`GREATEST(updated_at, pg_catalog.clock_timestamp(), ${ctx.now})` })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', touchedSharedNoteIds)
        .execute();
    }
    const { rows: incompleteSharedAttRows } = await sql<{ pending: string; failed: string }>`
      SELECT pg_catalog.count(*) FILTER (WHERE a.extract_status = 'pending')::text AS pending,
             pg_catalog.count(*) FILTER (WHERE a.extract_status = 'failed')::text AS failed
        FROM ludy_notes.attachment a
        JOIN ludy_notes.note n ON n.org_id = a.org_id AND n.id = a.note_id
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND n.visibility = 'org'
         AND a.extract_status IN ('pending', 'failed')`.execute(ctx.trx);
    const pendingSharedAttachments = Number(incompleteSharedAttRows[0]?.pending ?? 0);
    const failedSharedAttachments = Number(incompleteSharedAttRows[0]?.failed ?? 0);
    const { rows: privateRows } = await sql<{ notes: string; todos: string; untold_notes: string; untold_todos: string; note_ids: string[]; todo_ids: string[] }>`
      SELECT notes, todos, untold_notes, untold_todos, note_ids, todo_ids FROM ludy_notes.private_erase(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx);
    // Count still-pending and extraction-failed private attachments after private_erase so erased rows are not falsely reported in kept[].
    const { rows: pendingPrivateAttRows } = await sql<{ pending: string }>`
      SELECT ludy_notes.private_pending_attachment_count()::text AS pending`.execute(ctx.trx);
    const pendingPrivateAttachments = Number(pendingPrivateAttRows[0]?.pending ?? 0);
    const { rows: failedPrivateAttRows } = await sql<{ failed: string }>`
      SELECT ludy_notes.private_failed_attachment_count()::text AS failed`.execute(ctx.trx);
    const failedPrivateAttachments = Number(failedPrivateAttRows[0]?.failed ?? 0);
    const sum = (key: 'notes' | 'todos' | 'untold_notes' | 'untold_todos') => privateRows.reduce((n, r) => n + Number(r[key]), 0);
    const privateDeleted = { notes: sum('notes'), todos: sum('todos') };
    const untold = { notes: sum('untold_notes'), todos: sum('untold_todos') };
    add('ludy_notes.note', privateDeleted.notes);
    add('ludy_notes.todo', privateDeleted.todos);
    // Meeting text (#2594, ADR-0047 points 2 and 7, ADR-0037 section 5): every whole mention of the value is redacted in place. In a row the owner reads (their own meeting, a
    // published row of a meeting they are a reader of) at once: the owner's own erasure is the authority, as for a shared note. In a row the owner cannot read, only when an earlier
    // notice named its meeting at the text it has now and its recorder was told at least 24 hours ago (ludy_meetings.personal_erase): the rest stays, counted. Nothing but the text
    // changes: the taint of a draft, the audio, the video and the files stay as they are; the private Vy results of a meeting it rewrote are dropped (#5950), those of the others stay. A scan the statement timeout stopped redacts nothing and is said so.
    // A number of fewer than 10 digits may as well be a date or a figure in the text (#3064), and a redaction cannot be undone: the definer is not called, nothing of the meeting text (nor its
    // follow-up mails, nor the retention dates it would have reported) changes, and the rows are counted below, as the activity lines and tasks are (ACTIVITY_REDACT_MIN_DIGITS).
    const matchedPartyIds = parties.map((p) => p.id);
    const matchedPartySql = matchedPartyIds.length > 0 ? sql`${matchedPartyIds}::uuid[]` : sql`ARRAY[]::uuid[]`;
    const briefLinesErased =
      shortNumber && matchedPartyIds.length === 0
        ? 0
        : await meetingScan(ctx.trx, async () =>
            Number(
              (
                await sql<{ erased: string }>`
                  SELECT ludy_meetings.morning_brief_lines_erase_for(${probe.kind}, ${probeValue(probe)}, ${matchedPartySql}, ${!shortNumber}, ARRAY[]::uuid[])::text AS erased`.execute(ctx.trx)
              ).rows[0]?.erased ?? 0,
            ),
          );
    if (briefLinesErased === null) {
      throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một bản tin buổi sáng đang được cập nhật; hãy thử lại sau ít phút');
    }
    add('ludy_meetings.morning_brief_lines.lines', briefLinesErased);
    const summaryPreviewsErased =
      shortNumber && matchedPartyIds.length === 0
        ? 0
        : await meetingScan(ctx.trx, async () =>
            Number(
              (
                await sql<{ erased: string }>`
                  SELECT ludy_meetings.summary_mail_preview_erase_for(${probe.kind}, ${probeValue(probe)}, ${matchedPartySql}, ${!shortNumber}, ARRAY[]::uuid[])::text AS erased`.execute(ctx.trx)
              ).rows[0]?.erased ?? 0,
            ),
          );
    if (summaryPreviewsErased === null) {
      throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Bản xem trước tóm tắt cuộc họp đang được cập nhật; hãy thử lại sau ít phút');
    }
    add('ludy_meetings.summary_mail_preview.summary', summaryPreviewsErased);
    const briefDraftsErased =
      shortNumber && matchedPartyIds.length === 0
        ? 0
        : await meetingScan(ctx.trx, async () =>
            Number(
              (
                await sql<{ erased: string }>`
                  SELECT ludy_meetings.meeting_brief_draft_erase(${probe.kind}, ${probeValue(probe)}, ${matchedPartySql}, ${!shortNumber})::text AS erased`.execute(ctx.trx)
              ).rows[0]?.erased ?? 0,
            ),
          );
    add('ludy_meetings.meeting_brief_draft.body', briefDraftsErased ?? 0);
    const redaction = shortNumber
      ? []
      : await meetingScan(ctx.trx, async () =>
          (
            await sql<{ meeting_id: string; lines: string; results: string; items: string; titles: string; kept: string; audio_until: string | null; video_until: string | null }>`
              SELECT meeting_id, lines, results, items, titles, kept, audio_until::text AS audio_until, video_until::text AS video_until
                FROM ludy_meetings.personal_erase(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx)
          ).rows,
        );
    const changedMeetings = [...new Set((redaction ?? []).filter((r) => Number(r.lines) + Number(r.results) + Number(r.items) + Number(r.titles) > 0).map((r) => r.meeting_id))];
    const dyBundlePred = buildDyBundleErasePredicate(probe, prepPartyIds, shortNumber);
    const pendingBundleMeetings = dyBundlePred.active
      ? (
          await sql<{ source_id: string }>`
            SELECT DISTINCT dab.source_id
              FROM ludy_crm.dy_action_bundle dab
             WHERE dab.org_id = ${ctx.orgId}::uuid
               AND dab.source_kind = 'meeting_published'
               AND dab.status = 'pending'
               AND (${dyBundlePred.pass1Cond} OR ${dyBundlePred.pass2Cond})`.execute(ctx.trx)
        ).rows.map((r) => r.source_id)
      : [];
    const dyBundleLockMeetings = [...new Set([...changedMeetings, ...pendingBundleMeetings])].sort();
    for (const meetingId of dyBundleLockMeetings) {
      // Non-blocking try-lock matching meetings.dy_bundle.visible_for_user(lockShare: true) before task/bundle passes:
      // serializes against concurrent crm.dy_bundle.approve without blocking or inverting meeting -> task -> dy_action_bundle order.
      const { rows: dyLock } = await sql<{ ok: boolean }>`
        SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.dy_bundle:${ctx.orgId.toLowerCase()}:${meetingId.toLowerCase()}`}, 0)) AS ok`.execute(ctx.trx);
      if (dyLock[0]?.ok !== true) {
        throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một cuộc họp đang được sửa hoặc đang gửi thư cùng lúc; hãy thử lại sau ít phút');
      }
    }
    if (changedMeetings.length > 0) {
      const changedMeetingSql = sql`${changedMeetings}::uuid[]`;
      const meetingBriefLinesErased = await meetingScan(ctx.trx, async () =>
        Number(
          (
            await sql<{ erased: string }>`
              SELECT ludy_meetings.morning_brief_lines_erase_for(${probe.kind}, ${probeValue(probe)}, ARRAY[]::uuid[], false, ${changedMeetingSql})::text AS erased`.execute(ctx.trx)
          ).rows[0]?.erased ?? 0,
        ),
      );
      if (meetingBriefLinesErased === null) {
        throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một bản tin buổi sáng đang được cập nhật; hãy thử lại sau ít phút');
      }
      add('ludy_meetings.morning_brief_lines.lines', meetingBriefLinesErased);
      const meetingSummaryPreviewsErased = await meetingScan(ctx.trx, async () =>
        Number(
          (
            await sql<{ erased: string }>`
              SELECT ludy_meetings.summary_mail_preview_erase_for(${probe.kind}, ${probeValue(probe)}, ARRAY[]::uuid[], false, ${changedMeetingSql})::text AS erased`.execute(ctx.trx)
          ).rows[0]?.erased ?? 0,
        ),
      );
      if (meetingSummaryPreviewsErased === null) {
        throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Bản xem trước tóm tắt cuộc họp đang được cập nhật; hãy thử lại sau ít phút');
      }
      add('ludy_meetings.summary_mail_preview.summary', meetingSummaryPreviewsErased);
    }
    // The recorders' rough notes (A5, #3163): the value is redacted in the notes of every recorder of the org (the org is the data controller and the owner's erasure is its authority, as it is for
    // the machine translations), and the changed notes are counted per recorder. A short number is left (as above) and counted below.
    const noteErase = shortNumber
      ? []
      : await meetingScan(ctx.trx, async () =>
          (await sql<{ recorder_user_id: string; erased: string }>`SELECT recorder_user_id, erased FROM ludy_meetings.personal_note_erase(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx)).rows.map((r) => ({
            recorderUserId: r.recorder_user_id,
            notes: Number(r.erased),
          })),
        );
    add('ludy_meetings.meeting_note.body', (noteErase ?? []).reduce((n, r) => n + r.notes, 0));
    // The private Vy results of the meetings this erasure rewrote (#5950): a result held under the subject (meeting, id) can hold the words the rows no longer do (a summary, chapters, a transcription, the minutes of
    // a note, a procedure), and lives 30 days; they are dropped here, whatever the feature and whichever member asked, and so are the results of the meetings recorded by a member whose rough notes were rewritten.
    // The definer is the owner's (the results are sealed to their member, so no member-scoped command reaches them all); a failure here rolls the whole erasure back.
    const changedRecorders = [...new Set((noteErase ?? []).filter((r) => r.notes > 0).map((r) => r.recorderUserId))];
    const privateResultsDropped =
      changedMeetings.length + changedRecorders.length === 0
        ? 0
        : Number((await sql<{ n: number }>`SELECT ludy_meetings.erase_drop_private_results(${sql.val(changedMeetings)}::uuid[], ${sql.val(changedRecorders)}::uuid[]) AS n`.execute(ctx.trx)).rows[0]?.n ?? 0);
    // The eSign minutes envelopes of those meetings (#6110): the ones nobody signed are voided and erased in the same transaction (an envelope holds a frozen copy of the text and cannot be redacted in place);
    // an envelope a person has signed, whatever its status says, is a legal record and stays, counted for the answer. The definer is the owner's, and it answers counts and ids and no text; a failure here rolls
    // the whole erasure back. The mail copies of the invitations to the signers of an erased envelope (their subject and payload hold its title) are dropped here, as the follow-up mails are below: the mail guard
    // lets only those two columns be dropped, and the tenant role holds UPDATE on exactly them.
    let minutesEnvelopes = { voided: 0, kept: 0, erased: 0, mails: 0, delivered: 0 };
    if (changedMeetings.length > 0) {
      // Rows of ids and counts (the meetings definer-return rule allows no array): one row per erased envelope and per signer, then one last row of kind 'total' with the two counts.
      const rows = (await sql<{ kind: string; id: string | null; voided: number | null; kept: number | null }>`SELECT kind, id, voided, kept FROM ludy_meetings.erase_void_minutes_envelopes(${sql.val(changedMeetings)}::uuid[])`.execute(ctx.trx)).rows;
      const r = rows.find((row) => row.kind === 'total');
      const envelopeIds = rows.filter((row) => row.kind === 'envelope' && row.id !== null).map((row) => row.id as string);
      const signerIds = rows.filter((row) => row.kind === 'signer' && row.id !== null).map((row) => row.id as string);
      const ids = [...envelopeIds, ...signerIds];
      const dropped =
        ids.length === 0
          ? []
          : await ctx.trx
              .updateTable('ludy_kernel.mail_message')
              .set({ payload: null, subject: null })
              .where('org_id', '=', ctx.orgId)
              .where('source', 'like', 'sign.%')
              .where('source_id', 'in', ids)
              .where((eb) => eb.or([eb('payload', 'is not', null), eb('subject', 'is not', null)]))
              .returning('status')
              .execute();
      minutesEnvelopes = { voided: Number(r?.voided ?? 0), kept: Number(r?.kept ?? 0), erased: envelopeIds.length, mails: dropped.length, delivered: dropped.filter((m) => DELIVERED_MAIL_STATUSES.includes(m.status)).length };
    }
    // The rows the owner cannot read, counted for the answer (the finder below lists the ones they read): read only, by the same matcher, under the same timeout.
    const shortMeetingCounts = shortNumber
      ? await meetingScan(ctx.trx, async () =>
          (
            await sql<{ lines: string; results: string; items: string; titles: string }>`
              SELECT lines, results, items, titles FROM ludy_meetings.personal_matches(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx)
          ).rows,
        )
      : [];
    const meetingsKept = { rows: 0, meetings: 0 };
    const mediaOf: { id: string; audio: string | null; video: string | null }[] = [];
    for (const r of redaction ?? []) {
      add('ludy_meetings.transcript_segment.text', Number(r.lines));
      add('ludy_meetings.meeting_result.summary', Number(r.results));
      add('ludy_meetings.action_item.title', Number(r.items));
      add('ludy_meetings.meeting.title', Number(r.titles));
      if (Number(r.kept) > 0) {
        meetingsKept.rows += Number(r.kept);
        meetingsKept.meetings += 1;
      }
      if (r.audio_until || r.video_until) mediaOf.push({ id: r.meeting_id, audio: r.audio_until, video: r.video_until });
    }
    // The copy of a meeting's text in its follow-up mails (#3020, ADR-0047 point 7): meetings.followup.send stores the shared summary, decisions and owners as the mail's payload, and the
    // recorder may type meeting content into its subject. When the redaction changed rows of a meeting, those two columns of that meeting's follow-up mails are dropped in the same
    // transaction (the mail guard lets them only be dropped; the tenant role holds UPDATE on exactly them). A meeting where nothing changed keeps its mails. The lock is the one of
    // modules/meetings/src/followup-erase.ts, so a send running at the same moment either finishes first (its mail is dropped too) or is refused its retry. The definer above already holds the
    // meeting rows, while the meeting delete commands take this lock first and the row after: waiting for the lock here could deadlock with them, so it is only tried, and a busy meeting
    // answers the same retryable PERSONAL_DATA_BUSY as a deadlock in the scan (the whole erasure rolls back, nothing is half done). Only the count reaches the audit row.
    let followupMails = 0;
    let followupDelivered = 0;
    // The tracked-word alert mails of a meeting whose rows changed (#5012): their payload holds a count of words found in the meeting and its link, so it goes with the meeting's text like the follow-up
    // mail's. They hold no value an erasure looks for, so only this per-meeting pass applies (not the by-text pass below). Counted apart: the follow-up numbers and the delivered-mail note stay as they were.
    let trackerAlertMails = 0;
    let projectWeeklyMails = 0;
    let projectWeeklyDelivered = 0;
    for (const r of redaction ?? []) {
      if (Number(r.lines) + Number(r.results) + Number(r.items) + Number(r.titles) === 0) continue;
      const { rows: lock } = await sql<{ ok: boolean }>`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.followup:${ctx.orgId}:${r.meeting_id}`}, 0)) AS ok`.execute(ctx.trx);
      if (lock[0]?.ok !== true) throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một cuộc họp đang được sửa hoặc đang gửi thư cùng lúc; hãy thử lại sau ít phút');
      const dropped = await ctx.trx
        .updateTable('ludy_kernel.mail_message')
        .set({ payload: null, subject: null })
        .where('org_id', '=', ctx.orgId)
        .where('source', '=', FOLLOWUP_MAIL_SOURCE)
        .where('source_id', '=', r.meeting_id)
        .where((eb) => eb.or([eb('payload', 'is not', null), eb('subject', 'is not', null)]))
        .returning('status')
        .execute();
      followupMails += dropped.length;
      followupDelivered += dropped.filter((m) => DELIVERED_MAIL_STATUSES.includes(m.status)).length;
      const alerts = await ctx.trx
        .updateTable('ludy_kernel.mail_message')
        .set({ payload: null, subject: null })
        .where('org_id', '=', ctx.orgId)
        .where('source', '=', TRACKER_ALERT_MAIL_SOURCE)
        .where('source_id', '=', r.meeting_id)
        .where((eb) => eb.or([eb('payload', 'is not', null), eb('subject', 'is not', null)]))
        .executeTakeFirst();
      trackerAlertMails += Number(alerts.numUpdatedRows);
    }
    // The follow-up mails whose OWN text mentions the value (#3025), whether or not the meeting's rows changed: the recorder may have edited the value out of the summary after the send
    // (the meeting then has no hit), or typed it only into the subject. The same matcher (text_mentions) reads the subject and the payload; the rows of the first pass are already dropped
    // in this transaction, so none is counted twice. Only mails of a meeting the owner reads (row security shows its row) are dropped, as the meeting rows follow the notice rule: a mail of a
    // meeting the owner cannot read, or of one that no longer exists, stays and is counted. A meeting's mails are dropped under the same try-lock as above (busy: the same retryable refusal).
    const scanned = await meetingScan(
      ctx.trx,
      async () =>
        (
          await sql<{ source_id: string; readable: boolean; text_kept: boolean }>`
            SELECT m.source_id,
                   EXISTS (SELECT 1 FROM ludy_meetings.meeting g WHERE g.org_id = m.org_id AND g.id = m.source_id) AS readable,
                   m.payload IS NOT NULL AS text_kept
              FROM ludy_kernel.mail_message m
             WHERE m.org_id = ${ctx.orgId}::uuid AND m.source = ${FOLLOWUP_MAIL_SOURCE} AND (m.payload IS NOT NULL OR m.subject IS NOT NULL)
               AND (${freeTextMatch(probe, sql.ref('m.subject'))} OR ${freeTextMatch(probe, sql.ref('m.payload'))})`.execute(ctx.trx)
        ).rows,
    );
    // A scan the statement timeout stopped drops nothing and is said so (the per-meeting pass above is not affected). A number of fewer than 10 digits may as well be a date or a figure in
    // the text, and a dropped mail cannot be undone: the mails are counted and left, as the activity redaction leaves its lines.
    const followupSkipped = scanned === null;
    const shortFollowupNumber = probe.kind === 'digits' && probe.digits.length < ACTIVITY_REDACT_MIN_DIGITS;
    const followupShort = shortFollowupNumber ? (scanned ?? []).length : 0;
    const leftovers = shortFollowupNumber ? [] : (scanned ?? []);
    // A mail whose payload is already gone (its meeting was deleted or its text purged) fails to render when it is still queued, so dropping what is left of its subject destroys no pending
    // send: it is dropped whatever its meeting's readability. Every other mail of a meeting the owner cannot read, or that no longer exists, stays and is counted.
    const followupHidden = leftovers.filter((m) => !m.readable && m.text_kept).length;
    const leftoverMeetings = new Map<string, boolean>();
    for (const m of leftovers) if (m.readable || !m.text_kept) leftoverMeetings.set(m.source_id, (leftoverMeetings.get(m.source_id) ?? false) || m.readable);
    for (const [meetingId, readable] of leftoverMeetings) {
      const { rows: lock } = await sql<{ ok: boolean }>`SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${`meetings.followup:${ctx.orgId}:${meetingId}`}, 0)) AS ok`.execute(ctx.trx);
      if (lock[0]?.ok !== true) throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một cuộc họp đang được sửa hoặc đang gửi thư cùng lúc; hãy thử lại sau ít phút');
      // Selected again by the meeting once the lock is held, so a send that committed after the scan above is dropped too.
      const dropped = await sql<{ status: string }>`
        UPDATE ludy_kernel.mail_message m SET payload = NULL, subject = NULL
         WHERE m.org_id = ${ctx.orgId}::uuid AND m.source = ${FOLLOWUP_MAIL_SOURCE} AND m.source_id = ${meetingId}::uuid
           AND (m.payload IS NOT NULL OR m.subject IS NOT NULL)
           AND (${freeTextMatch(probe, sql.ref('m.subject'))} OR ${freeTextMatch(probe, sql.ref('m.payload'))})
           AND (${readable} OR m.payload IS NULL)
        RETURNING m.status`.execute(ctx.trx);
      followupMails += dropped.rows.length;
      followupDelivered += dropped.rows.filter((m) => DELIVERED_MAIL_STATUSES.includes(m.status)).length;
    }
    // The retention dates of the meetings the owner reads (row security shows only those); the others are counted, their dates never shown.
    const readable = new Set(
      mediaOf.length === 0
        ? []
        : (await sql<{ id: string }>`SELECT id FROM ludy_meetings.meeting WHERE id = ANY(${mediaOf.map((m) => m.id)}::uuid[])`.execute(ctx.trx)).rows.map((r) => r.id),
    );
    const media = { audio: [] as string[], video: [] as string[], audioHidden: 0, videoHidden: 0 };
    for (const m of mediaOf) {
      if (m.audio) { if (readable.has(m.id)) media.audio.push(m.audio); else media.audioHidden++; }
      if (m.video) { if (readable.has(m.id)) media.video.push(m.video); else media.videoHidden++; }
    }
    // Activity lines that quote the person (#1948): the mention is replaced inside the line, through the owner-only
    // definer (tenant roles may not update activity rows). Comments and the books' descriptions are append-only and
    // stay; the finder's answer below lists them with their reasons.
    // Structured Client Portal ZNS consent & notification party/hash erasure (#11180, Wave 36B Slice 1):
    // runs unconditionally (even when shortNumber is true) because it matches structured party_id / HMAC hashes.
    const resolvedPortalZnsPhoneHash =
      probe.kind === 'digits'
        ? await (() => {
            const norm = normalizeVietnamZnsPhone(probe.digits);
            return norm ? mailAddressHash(ctx, znsPhoneHashInput(ctx.orgId, norm)) : Promise.resolve(null);
          })()
        : null;
    const portalEmailHash = probe.kind === 'email' ? await mailAddressHash(ctx, probe.email) : null;
    const portalRecipientHashes: string[] = [];
    if (resolvedPortalZnsPhoneHash) portalRecipientHashes.push(resolvedPortalZnsPhoneHash);
    if (portalEmailHash) portalRecipientHashes.push(portalEmailHash);
    for (const h of suppressionHashes.values()) {
      if (!portalRecipientHashes.includes(h)) portalRecipientHashes.push(h);
    }

    if (partyIdList.length > 0 || resolvedPortalZnsPhoneHash !== null) {
      const { rows: portalConsentRows } = await sql<{ had_last3: boolean }>`
        UPDATE ludy_projects.portal_zns_consent pzc
           SET phone_last3 = '***',
               revoked_at = COALESCE(pzc.revoked_at, ${ctx.now}),
               revoked_by = COALESCE(pzc.revoked_by, ${actorUserId}::uuid),
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_zns_consent o
         WHERE o.org_id = pzc.org_id
           AND o.id = pzc.id
           AND pzc.org_id = ${ctx.orgId}::uuid
           AND (
             (${partyIdList.length > 0} AND pzc.party_id = ANY(${partyIdList}::uuid[]))
             OR (${resolvedPortalZnsPhoneHash !== null} AND pzc.phone_hash = ${resolvedPortalZnsPhoneHash ?? ''})
           )
           AND (pzc.phone_last3 <> '***' OR pzc.revoked_at IS NULL)
         RETURNING (o.phone_last3 <> '***') AS had_last3`.execute(ctx.trx);
      add('ludy_projects.portal_zns_consent.phone_last3', portalConsentRows.filter((r) => r.had_last3).length);
    }

    if (partyIdList.length > 0 || portalRecipientHashes.length > 0) {
      const { rows: portalNotifStructuredRows } = await sql<{
        recipient_masked: boolean;
        subject: boolean;
        body_text: boolean;
        zns_params_json: boolean;
      }>`
        UPDATE ludy_projects.portal_notification pn
           SET recipient_masked = CASE
                                    WHEN pn.recipient_masked <> ${REDACTED_MARK} THEN ${REDACTED_MARK}
                                    ELSE pn.recipient_masked
                                  END,
               subject = CASE
                           WHEN pn.subject IS NOT NULL AND pn.subject <> ${REDACTED_MARK} THEN ${REDACTED_MARK}
                           ELSE pn.subject
                         END,
               body_text = CASE
                             WHEN pn.body_text IS NOT NULL AND pn.body_text <> ${REDACTED_MARK} THEN ${REDACTED_MARK}
                             ELSE pn.body_text
                           END,
               zns_params_json = NULL,
               status = CASE WHEN pn.status = 'pending_approval' THEN 'dismissed' ELSE pn.status END,
               settled_at = CASE WHEN pn.status = 'pending_approval' THEN COALESCE(pn.settled_at, ${ctx.now}) ELSE pn.settled_at END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_notification o
         WHERE o.org_id = pn.org_id
           AND o.id = pn.id
           AND pn.org_id = ${ctx.orgId}::uuid
           AND (
             (${partyIdList.length > 0} AND pn.party_id = ANY(${partyIdList}::uuid[]))
             OR (${portalRecipientHashes.length > 0} AND pn.recipient_hash = ANY(${portalRecipientHashes}::text[]))
           )
           AND (
             pn.recipient_masked <> ${REDACTED_MARK}
             OR (pn.subject IS NOT NULL AND pn.subject <> ${REDACTED_MARK})
             OR (pn.body_text IS NOT NULL AND pn.body_text <> ${REDACTED_MARK})
             OR pn.zns_params_json IS NOT NULL
             OR pn.status = 'pending_approval'
           )
         RETURNING (o.recipient_masked <> ${REDACTED_MARK}) AS recipient_masked,
                   (o.subject IS NOT NULL AND o.subject <> ${REDACTED_MARK}) AS subject,
                   (o.body_text IS NOT NULL AND o.body_text <> ${REDACTED_MARK}) AS body_text,
                   (o.zns_params_json IS NOT NULL) AS zns_params_json`.execute(ctx.trx);
      add('ludy_projects.portal_notification.recipient_masked', portalNotifStructuredRows.filter((r) => r.recipient_masked).length);
      add('ludy_projects.portal_notification.subject', portalNotifStructuredRows.filter((r) => r.subject).length);
      add('ludy_projects.portal_notification.body_text', portalNotifStructuredRows.filter((r) => r.body_text).length);
      add('ludy_projects.portal_notification.zns_params_json', portalNotifStructuredRows.filter((r) => r.zns_params_json).length);
    }

    let otherVyChannelErasedCount = 0;
    // A number of 8 or 9 digits may as well be an amount or a voucher number in a line, and a redaction cannot be
    // undone: those lines are left as they are and listed with ACTIVITY_SHORT_NUMBER_REASON (the definer refuses them
    // too).
    if (!shortNumber) {
      const { rows: redacted } = await sql<{ rows: number }>`
        SELECT ludy_kernel.personal_data_redact_activity(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
      add('ludy_kernel.activity.summary', Number(redacted[0]?.rows ?? 0));

      // MISA AMIS's refusal text on a pushed voucher (#4015): cleared on the refused rows that quote the value, through the owner-only definer (the table's guard lets a tenant role move a row only along its graph);
      // the row and its state stay.
      const { rows: misaReasons } = await sql<{ rows: number }>`
        SELECT ludy_finance.personal_data_clear_misa_amis_push_reason(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
      add('ludy_finance.misa_amis_push.reason', Number(misaReasons[0]?.rows ?? 0));

      // The preview of a column check (#4036): a check whose preview of parsed lines quotes the value is deleted whole (a preview is personal data kept for seven days at most); the file is not touched, and a member
      // asks for the check again. Through the command's own transaction: the tenant role deletes a check of its own org by the table's policy.
      const previewMatch = freeTextMatch(probe, sql.ref('c.preview'));
      const { rows: previewRows } = await sql<{ id: string }>`
        DELETE FROM ludy_finance.marketplace_column_check c
         WHERE c.org_id = ${ctx.orgId}::uuid AND c.preview IS NOT NULL AND coalesce(${previewMatch}, false)
         RETURNING c.id`.execute(ctx.trx);
      add('ludy_finance.marketplace_column_check.preview', previewRows.length);

      // Project triage items BEFORE tasks (#4493) and roadmap items/boards BEFORE projects (#4689): preserves canonical lock order
      // ludy_projects.project_triage_item -> ludy_kernel.task -> ludy_projects.roadmap_item -> ludy_projects.roadmap_board -> ludy_projects.project
      // matching projectTriageAccept, roadmapItemConvertToTask, roadmapBoardUpdate, roadmap_board_guard_tr, and roadmap_item_privacy_guard_tr
      // (zero deadlock) and closing both READ COMMITTED races:
      // if projectTriageAccept locks pti first, erase waits for commit and then redacts the new task;
      // if erase updates pti first, projectTriageAccept waits on FOR UPDATE and reads the already-redacted text.
      const triageTitle = freeTextMatch(probe, sql.ref('pti.title'));
      const triageDesc = freeTextMatch(probe, sql.ref('pti.description'));
      const triageDecline = freeTextMatch(probe, sql.ref('pti.decline_reason'));
      const triageCustomAnswers = projectTriageCustomAnswersMatch(probe, sql.ref('pti.custom_answers'));
      const { rows: triageRows } = await sql<{
        triage_id: string;
        next_title: string;
        next_description: string | null;
        next_decline_reason: string | null;
        title: boolean;
        description: boolean;
        decline_reason: boolean;
        custom_answers: boolean;
      }>`
        UPDATE ludy_projects.project_triage_item pti
           SET title = CASE
                         WHEN ${triageTitle} THEN COALESCE(
                           NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pti.title'), REDACTED_MARK)}, 300)), ''),
                           ${REDACTED_MARK}
                         )
                         ELSE pti.title
                       END,
               description = CASE
                               WHEN ${triageDesc} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pti.description'), REDACTED_MARK)}, 10000)
                               ELSE pti.description
                             END,
               decline_reason = CASE
                                  WHEN ${triageDecline} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pti.decline_reason'), REDACTED_MARK)}, 1000)
                                  ELSE pti.decline_reason
                                END,
               custom_answers = CASE
                                  WHEN pti.custom_answers IS NOT NULL AND ${triageCustomAnswers}
                                    THEN ${projectTriageCustomAnswersRedact(probe, sql.ref('pti.custom_answers'), REDACTED_MARK)}
                                  ELSE pti.custom_answers
                                END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_triage_item o
         WHERE o.org_id = pti.org_id AND o.id = pti.id AND pti.org_id = ${ctx.orgId}::uuid
           AND (${triageTitle} OR coalesce(${triageDesc}, false) OR coalesce(${triageDecline}, false) OR coalesce(${triageCustomAnswers}, false))
         RETURNING pti.id AS triage_id,
                   pti.title AS next_title,
                   pti.description AS next_description,
                   pti.decline_reason AS next_decline_reason,
                   ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false) AS description,
                   coalesce(${freeTextMatch(probe, sql.ref('o.decline_reason'))}, false) AS decline_reason,
                   coalesce(${projectTriageCustomAnswersMatch(probe, sql.ref('o.custom_answers'))}, false) AS custom_answers`.execute(ctx.trx);
      add('ludy_projects.project_triage_item.title', triageRows.filter((r) => r.title).length);
      add('ludy_projects.project_triage_item.description', triageRows.filter((r) => r.description).length);
      add('ludy_projects.project_triage_item.decline_reason', triageRows.filter((r) => r.decline_reason).length);
      add('ludy_projects.project_triage_item.custom_answers', triageRows.filter((r) => r.custom_answers).length);
      if (triageRows.length > 0) {
        const ids = triageRows.map((r) => r.triage_id);
        const nextTitles = triageRows.map((r) => r.next_title);
        const nextDescriptions = triageRows.map((r) => r.next_description);
        const nextDeclines = triageRows.map((r) => r.next_decline_reason);
        await sql`
          SELECT ludy_kernel.idempotency_scrub_personal_data_triage(
            ${ids}::text[],
            ${nextTitles}::text[],
            ${nextDescriptions}::text[],
            ${nextDeclines}::text[]
          )`.execute(ctx.trx);
      }

      // Tasks that quote the person (#1961): the value is replaced in the title and the description, as the owner (an
      // owner's update passes the task guards, which hold agents; taint, lease, status and entity stay as they are, and
      // updated_at moves to now). Through the command's own transaction: the tenant role may update tasks, so no definer
      // is needed. The lengths stay within the columns' limits, in case the mark is longer than a short address.
      const title = freeTextMatch(probe, sql.ref('t.title'));
      const description = freeTextMatch(probe, sql.ref('t.description'));
      const checklistStepText = sql`s.step ->> 'text'`;
      const checklistStepMatch = freeTextMatch(probe, checklistStepText);
      const checklist = sql`EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(t.checklist) AS s(step) WHERE ${checklistStepMatch})`;
      const oldChecklist = sql`EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(o.checklist) AS s(step) WHERE ${checklistStepMatch})`;
      const checklistStepRedact = sql`coalesce(
        nullif(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, checklistStepText, REDACTED_MARK)}, 300)), ''),
        ${REDACTED_MARK}
      )`;
      const { rows: tasks } = await sql<{ title: boolean; description: boolean; checklist: boolean }>`
        UPDATE ludy_kernel.task t
           SET title = CASE WHEN ${title} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.title'), REDACTED_MARK)}, 300) ELSE t.title END,
               description = CASE WHEN ${description} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.description'), REDACTED_MARK)}, 10000)
                                  ELSE t.description END,
               checklist = CASE WHEN ${checklist}
                                THEN coalesce((
                                  SELECT pg_catalog.jsonb_agg(
                                    pg_catalog.jsonb_build_object(
                                      'text',
                                      CASE WHEN ${checklistStepMatch} THEN ${checklistStepRedact} ELSE s.step ->> 'text' END,
                                      'done',
                                      (s.step -> 'done')
                                    )
                                    ORDER BY s.ord
                                  )
                                  FROM pg_catalog.jsonb_array_elements(t.checklist) WITH ORDINALITY AS s(step, ord)
                                ), '[]'::jsonb)
                                ELSE t.checklist END
          FROM ludy_kernel.task o
         WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid
           AND (${title} OR coalesce(${description}, false) OR ${checklist})
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false) AS description,
                   ${oldChecklist} AS checklist`.execute(ctx.trx);
      add('ludy_kernel.task.title', tasks.filter((t) => t.title).length);
      add('ludy_kernel.task.description', tasks.filter((t) => t.description).length);
      add('ludy_kernel.task.checklist', tasks.filter((t) => t.checklist).length);

      const vyStepSummary = freeTextMatch(probe, sql.ref('s.summary'));
      // Lock matching parent rows first in canonical (subject_type, subject_id) order matching appendVyActivityStep so
      // concurrent writers and PDPL erasure never invert lock order or deadlock.
      const { rows: vyParents } = await sql<{ subject_type: VyActivitySubjectType; subject_id: string }>`
        SELECT DISTINCT s.subject_type, s.subject_id
          FROM ludy_kernel.vy_activity_step s
         WHERE s.org_id = ${ctx.orgId}::uuid
           AND ${vyStepSummary}
         ORDER BY s.subject_type ASC, s.subject_id ASC`.execute(ctx.trx);
      for (const parent of vyParents) {
        await lockVyActivityParent(ctx.trx, ctx.orgId, parent.subject_type, parent.subject_id);
      }
      const vyStepRedact = sql`coalesce(
        nullif(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('s.summary'), REDACTED_MARK)}, 300)), ''),
        ${REDACTED_MARK}
      )`;
      const { rows: vySteps } = await sql<{ id: string }>`
        UPDATE ludy_kernel.vy_activity_step s
           SET summary = ${vyStepRedact}
         WHERE s.org_id = ${ctx.orgId}::uuid
           AND ${vyStepSummary}
         RETURNING s.id`.execute(ctx.trx);
      add('ludy_kernel.vy_activity_step.summary', vySteps.length);

      otherVyChannelErasedCount = Number(
        (
          await sql<{ rows: number }>`
            SELECT ludy_kernel.personal_data_count_vy_channels(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx)
        ).rows[0]?.rows ?? 0,
      );
      const { rows: vyChannelsErased } = await sql<{ rows: number }>`
        SELECT ludy_kernel.personal_data_redact_vy_channels(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
      add('ludy_kernel.member_vy_channel.name', Number(vyChannelsErased[0]?.rows ?? 0));

      const routineNameMatch = freeTextMatch(probe, sql.ref('r.name'));
      const routineDescMatch = freeTextMatch(probe, sql.ref('r.description'));
      const routineInstrMatch = freeTextMatch(probe, sql.ref('r.instruction'));
      const routineNameRedact = sql`coalesce(
        nullif(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.name'), REDACTED_MARK)}, 120)), ''),
        ${REDACTED_MARK}
      )`;
      const routineDescRedact = sql`pg_catalog.left(${freeTextRedact(probe, sql.ref('r.description'), REDACTED_MARK)}, 500)`;
      const routineInstrRedact = sql`coalesce(
        nullif(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.instruction'), REDACTED_MARK)}, 4000)), ''),
        ${REDACTED_MARK}
      )`;
      const { rows: vyRoutinesErased } = await sql<{ name: boolean; description: boolean; instruction: boolean }>`
        UPDATE ludy_kernel.vy_routine r
           SET name = CASE WHEN ${routineNameMatch} THEN ${routineNameRedact} ELSE r.name END,
               description = CASE WHEN ${routineDescMatch} THEN ${routineDescRedact} ELSE r.description END,
               instruction = CASE WHEN ${routineInstrMatch} THEN ${routineInstrRedact} ELSE r.instruction END,
               updated_at = ${ctx.now}
          FROM ludy_kernel.vy_routine o
         WHERE o.org_id = r.org_id AND o.id = r.id AND r.org_id = ${ctx.orgId}::uuid
           AND (${routineNameMatch} OR ${routineDescMatch} OR ${routineInstrMatch})
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name,
                   ${freeTextMatch(probe, sql.ref('o.description'))} AS description,
                   ${freeTextMatch(probe, sql.ref('o.instruction'))} AS instruction`.execute(ctx.trx);
      add('ludy_kernel.vy_routine.name', vyRoutinesErased.filter((r) => r.name).length);
      add('ludy_kernel.vy_routine.description', vyRoutinesErased.filter((r) => r.description).length);
      add('ludy_kernel.vy_routine.instruction', vyRoutinesErased.filter((r) => r.instruction).length);

      const routineRunSummaryMatch = freeTextMatch(probe, sql.ref('rr.summary'));
      const routineRunSummaryRedact = sql`pg_catalog.left(${freeTextRedact(probe, sql.ref('rr.summary'), REDACTED_MARK)}, 4000)`;
      const { rows: vyRoutineRunsErased } = await sql<{ id: string }>`
        UPDATE ludy_kernel.vy_routine_run rr
           SET summary = ${routineRunSummaryRedact},
               updated_at = ${ctx.now}
         WHERE rr.org_id = ${ctx.orgId}::uuid
           AND rr.summary IS NOT NULL
           AND ${routineRunSummaryMatch}
         RETURNING rr.id`.execute(ctx.trx);
      add('ludy_kernel.vy_routine_run.summary', vyRoutineRunsErased.length);

      if (probe.kind === 'email') {
        const targetEmail = probeValue(probe).trim().toLowerCase();
        if (targetEmail !== '') {
          const members = await ctx.trx
            .selectFrom('ludy_kernel.tenant_member')
            .select('user_id')
            .where('org_id', '=', ctx.orgId)
            .execute();
          const profiles = await memberProfiles(
            ctx.trx,
            members.map((m) => m.user_id),
          );
          const matchedUserIds = [...profiles.values()]
            .filter((p) => p.email.trim().toLowerCase() === targetEmail)
            .map((p) => p.userId);
          if (matchedUserIds.length > 0) {
            await sql`
              UPDATE ludy_kernel.vy_routine
                 SET status = CASE WHEN status IN ('active', 'paused') THEN 'halted_permission' ELSE status END,
                     halt_reason = CASE WHEN status IN ('active', 'paused') THEN 'pdpl_erased' ELSE halt_reason END,
                     next_run_at = CASE WHEN status IN ('active', 'paused') THEN NULL ELSE next_run_at END,
                     owner_user_id = NULL,
                     updated_at = ${ctx.now}
               WHERE org_id = ${ctx.orgId}::uuid
                 AND owner_user_id = ANY (${matchedUserIds}::uuid[])`.execute(ctx.trx);
            await sql`
              UPDATE ludy_kernel.vy_routine_run
                 SET status = CASE WHEN status IN ('queued', 'running') THEN 'halted' ELSE status END,
                     error_code = CASE WHEN status IN ('queued', 'running') THEN 'PDPL_ERASED' ELSE error_code END,
                     finished_at = CASE WHEN status IN ('queued', 'running') THEN ${ctx.now} ELSE finished_at END,
                     owner_user_id = CASE WHEN owner_user_id = ANY (${matchedUserIds}::uuid[]) THEN NULL ELSE owner_user_id END,
                     triggered_by_user_id = CASE WHEN triggered_by_user_id = ANY (${matchedUserIds}::uuid[]) THEN NULL ELSE triggered_by_user_id END,
                     updated_at = ${ctx.now}
               WHERE org_id = ${ctx.orgId}::uuid
                 AND (owner_user_id = ANY (${matchedUserIds}::uuid[]) OR triggered_by_user_id = ANY (${matchedUserIds}::uuid[]))`.execute(ctx.trx);
          }
        }
      }

      // Take the exclusive advisory lock paired with projects.weekly_status.send_mail's shared lock before dropping weekly mails and redacting projects:
      // a concurrent send_mail either committed before this lock or sees redacted project text after it; if one is mid-flight, fail fast with PERSONAL_DATA_BUSY.
      const { rows: mailLock } = await sql<{ ok: boolean }>`
        SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.weekly_mail:${ctx.orgId}`}, 0)) AS ok`.execute(ctx.trx);
      if (mailLock[0]?.ok !== true) {
        throw new DomainError('PERSONAL_DATA_BUSY', 409, 'Một báo cáo tuần dự án đang được gửi cùng lúc; hãy thử lại sau ít phút');
      }
      // Project weekly status mails that quote the person directly or belong to a project whose name or description quoted them (#2609):
      // drop payload and subject before redacting ludy_projects.project so source_id matches still see unredacted project text.
      const { rows: droppedWeekly } = await sql<{ status: string }>`
        UPDATE ludy_kernel.mail_message m
           SET payload = NULL, subject = NULL
         WHERE m.org_id = ${ctx.orgId}::uuid
           AND m.source IN (${PROJECT_WEEKLY_STATUS_MAIL_SOURCE}, ${ROADMAP_SHIPPED_MAIL_SOURCE}, ${PORTAL_OTP_MAIL_SOURCE}, ${PORTAL_NOTIFICATION_MAIL_SOURCE})
           AND (m.payload IS NOT NULL OR m.subject IS NOT NULL)
           AND (
             ${freeTextMatch(probe, sql.ref('m.subject'))}
             OR ${freeTextMatch(probe, sql.ref('m.payload'))}
             OR EXISTS (
               SELECT 1
                 FROM ludy_projects.project p
                WHERE p.org_id = m.org_id
                  AND p.id = m.source_id
                  AND (${freeTextMatch(probe, sql.ref('p.name'))} OR ${freeTextMatch(probe, sql.ref('p.description'))})
             )
             OR EXISTS (
               SELECT 1
                 FROM ludy_projects.roadmap_announcement a
                WHERE a.org_id = m.org_id
                  AND a.id = m.source_id
                  AND (${freeTextMatch(probe, sql.ref('a.title'))} OR ${freeTextMatch(probe, sql.ref('a.body_md'))})
             )
           )
         RETURNING m.status`.execute(ctx.trx);
      projectWeeklyMails = droppedWeekly.length;
      projectWeeklyDelivered = droppedWeekly.filter((m) => DELIVERED_MAIL_STATUSES.includes(m.status)).length;
      add('ludy_kernel.mail_message.payload', projectWeeklyMails);
      // Public roadmap items and boards (#4399, ADR-0057) BEFORE projects (#4689):
      // preserves canonical lock order (roadmap_item -> roadmap_board -> project) matching
      // roadmap_item_privacy_guard_tr, roadmap_board_guard_tr, and roadmapItemConvertToTask,
      // while staying after mail_message drop so mail predicates still see unredacted project text.
      const itemTitleMatch = freeTextMatch(probe, sql.ref('i.public_title'));
      const itemSummaryMatch = freeTextMatch(probe, sql.ref('i.public_summary'));
      const itemSubmitterMatch = freeTextMatch(probe, sql.ref('i.submitter_display_name'));
      const { rows: roadmapItems } = await sql<{ public_title: boolean; public_summary: boolean; submitter_display_name: boolean }>`
        UPDATE ludy_projects.roadmap_item i
           SET public_title = CASE
                                WHEN ${itemTitleMatch}
                                  THEN COALESCE(
                                    NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('i.public_title'), REDACTED_MARK)}, ${ROADMAP_ITEM_TITLE_MAX}::int)), ''),
                                    ${REDACTED_MARK}
                                  )
                                ELSE i.public_title
                              END,
               public_summary = CASE WHEN ${itemSummaryMatch} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('i.public_summary'), REDACTED_MARK)}, ${ROADMAP_ITEM_SUMMARY_MAX}::int)
                                     ELSE i.public_summary END,
               submitter_display_name = CASE WHEN ${itemSubmitterMatch} THEN NULL ELSE i.submitter_display_name END,
               updated_at = ${ctx.now}
          FROM ludy_projects.roadmap_item o
         WHERE o.org_id = i.org_id AND o.id = i.id AND i.org_id = ${ctx.orgId}::uuid
           AND (${itemTitleMatch} OR coalesce(${itemSummaryMatch}, false) OR coalesce(${itemSubmitterMatch}, false))
         RETURNING ${freeTextMatch(probe, sql.ref('o.public_title'))} AS public_title, coalesce(${freeTextMatch(probe, sql.ref('o.public_summary'))}, false) AS public_summary, coalesce(${freeTextMatch(probe, sql.ref('o.submitter_display_name'))}, false) AS submitter_display_name`.execute(ctx.trx);
      add('ludy_projects.roadmap_item.public_title', roadmapItems.filter((r) => r.public_title).length);
      add('ludy_projects.roadmap_item.public_summary', roadmapItems.filter((r) => r.public_summary).length);
      add('ludy_projects.roadmap_item.submitter_display_name', roadmapItems.filter((r) => r.submitter_display_name).length);

      const boardTitleMatch = freeTextMatch(probe, sql.ref('b.title'));
      const boardDescMatch = freeTextMatch(probe, sql.ref('b.description'));
      const { rows: roadmapBoards } = await sql<{ title: boolean; description: boolean }>`
        UPDATE ludy_projects.roadmap_board b
           SET title = CASE
                         WHEN ${boardTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('b.title'), REDACTED_MARK)}, ${ROADMAP_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE b.title
                       END,
               description = CASE WHEN ${boardDescMatch} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('b.description'), REDACTED_MARK)}, ${ROADMAP_DESCRIPTION_MAX}::int)
                                  ELSE b.description END,
               updated_at = ${ctx.now}
          FROM ludy_projects.roadmap_board o
         WHERE o.org_id = b.org_id AND o.id = b.id AND b.org_id = ${ctx.orgId}::uuid
           AND (${boardTitleMatch} OR coalesce(${boardDescMatch}, false))
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title, coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false) AS description`.execute(ctx.trx);
      add('ludy_projects.roadmap_board.title', roadmapBoards.filter((r) => r.title).length);
      add('ludy_projects.roadmap_board.description', roadmapBoards.filter((r) => r.description).length);

      // Client portal notification free-text mention redaction (#11180, Wave 36B Slice 1) BEFORE portal_csat_rating, portal_link, and project.
      const portalNotifSubjectMatch = freeTextMatch(probe, sql.ref('pn.subject'));
      const portalNotifBodyMatch = freeTextMatch(probe, sql.ref('pn.body_text'));
      const portalNotifZnsParamsMatch = freeTextMatch(probe, sql`pn.zns_params_json::text`);
      const portalNotifOldZnsParamsMatch = freeTextMatch(probe, sql`o.zns_params_json::text`);
      const { rows: portalNotifMentionRows } = await sql<{
        subject: boolean;
        body_text: boolean;
        zns_params_json: boolean;
      }>`
        UPDATE ludy_projects.portal_notification pn
           SET subject = CASE
                           WHEN pn.subject IS NOT NULL AND ${portalNotifSubjectMatch}
                             THEN COALESCE(
                               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pn.subject'), REDACTED_MARK)}, ${PORTAL_NOTIFICATION_SUBJECT_MAX}::int)), ''),
                               ${REDACTED_MARK}
                             )
                           ELSE pn.subject
                         END,
               body_text = CASE
                             WHEN pn.body_text IS NOT NULL AND ${portalNotifBodyMatch}
                               THEN COALESCE(
                                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pn.body_text'), REDACTED_MARK)}, ${PORTAL_NOTIFICATION_BODY_MAX}::int)), ''),
                                 ${REDACTED_MARK}
                               )
                             ELSE pn.body_text
                           END,
               zns_params_json = CASE
                                   WHEN pn.zns_params_json IS NOT NULL AND coalesce(${portalNotifZnsParamsMatch}, false)
                                     THEN NULL
                                   ELSE pn.zns_params_json
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_notification o
         WHERE o.org_id = pn.org_id
           AND o.id = pn.id
           AND pn.org_id = ${ctx.orgId}::uuid
           AND (
             (pn.subject IS NOT NULL AND coalesce(${portalNotifSubjectMatch}, false))
             OR (pn.body_text IS NOT NULL AND coalesce(${portalNotifBodyMatch}, false))
             OR (pn.zns_params_json IS NOT NULL AND coalesce(${portalNotifZnsParamsMatch}, false))
           )
         RETURNING (o.subject IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.subject'))}, false)) AS subject,
                   (o.body_text IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.body_text'))}, false)) AS body_text,
                   (o.zns_params_json IS NOT NULL AND coalesce(${portalNotifOldZnsParamsMatch}, false)) AS zns_params_json`.execute(ctx.trx);
      add('ludy_projects.portal_notification.subject', portalNotifMentionRows.filter((r) => r.subject).length);
      add('ludy_projects.portal_notification.body_text', portalNotifMentionRows.filter((r) => r.body_text).length);
      add('ludy_projects.portal_notification.zns_params_json', portalNotifMentionRows.filter((r) => r.zns_params_json).length);

      // Client portal document requests, feedback, updates, tasks, and links (#5893, #5894, #10250, ADR-0062) BEFORE projects: preserves child-before-parent lock order.
      // Client portal CSAT ratings (#10803, Wave 35A Slice 1) BEFORE portal_link and project: preserves child-before-parent lock order.
      const portalCsatAuthorMatch = freeTextMatch(probe, sql.ref('pcr.author_name'));
      const portalCsatNoteMatch = freeTextMatch(probe, sql.ref('pcr.note'));
      const portalCsatRecoveryNoteMatch = freeTextMatch(probe, sql.ref('pcr.recovery_note'));
      const { rows: portalCsatRows } = await sql<{
        author_name: boolean;
        note: boolean;
        recovery_note: boolean;
      }>`
        UPDATE ludy_projects.portal_csat_rating pcr
           SET author_name = CASE
                               WHEN ${portalCsatAuthorMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pcr.author_name'), REDACTED_MARK)}, ${PROJECT_PORTAL_CSAT_AUTHOR_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pcr.author_name
                             END,
               note = CASE
                        WHEN pcr.note IS NOT NULL AND ${portalCsatNoteMatch}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pcr.note'), REDACTED_MARK)}, ${PROJECT_PORTAL_CSAT_NOTE_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE pcr.note
                      END,
               recovery_note = CASE
                                 WHEN pcr.recovery_note IS NOT NULL AND ${portalCsatRecoveryNoteMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pcr.recovery_note'), REDACTED_MARK)}, ${PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE pcr.recovery_note
                               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_csat_rating o
         WHERE o.org_id = pcr.org_id AND o.id = pcr.id AND pcr.org_id = ${ctx.orgId}::uuid
           AND (${portalCsatAuthorMatch}
             OR (pcr.note IS NOT NULL AND coalesce(${portalCsatNoteMatch}, false))
             OR (pcr.recovery_note IS NOT NULL AND coalesce(${portalCsatRecoveryNoteMatch}, false)))
         RETURNING ${freeTextMatch(probe, sql.ref('o.author_name'))} AS author_name,
                   (o.note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.note'))}, false)) AS note,
                   (o.recovery_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.recovery_note'))}, false)) AS recovery_note`.execute(ctx.trx);
      add('ludy_projects.portal_csat_rating.author_name', portalCsatRows.filter((r) => r.author_name).length);
      add('ludy_projects.portal_csat_rating.note', portalCsatRows.filter((r) => r.note).length);
      add('ludy_projects.portal_csat_rating.recovery_note', portalCsatRows.filter((r) => r.recovery_note).length);

      const portalDocReqTitleMatch = freeTextMatch(probe, sql.ref('pdr.title'));
      const portalDocReqDescMatch = freeTextMatch(probe, sql.ref('pdr.description'));
      const portalDocReqReuploadNoteMatch = freeTextMatch(probe, sql.ref('pdr.reupload_note'));
      const portalDocReqFilenameMatch = freeTextMatch(probe, sql.ref('pdr.filename'));
      const portalDocReqUploaderNameMatch = freeTextMatch(probe, sql.ref('pdr.uploader_name'));
      const { rows: portalDocReqRows } = await sql<{
        title: boolean;
        description: boolean;
        reupload_note: boolean;
        filename: boolean;
        uploader_name: boolean;
      }>`
        UPDATE ludy_projects.portal_document_request pdr
           SET title = CASE
                         WHEN ${portalDocReqTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.title'), REDACTED_MARK)}, ${PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pdr.title
                       END,
               description = CASE
                               WHEN pdr.description IS NOT NULL AND ${portalDocReqDescMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.description'), REDACTED_MARK)}, ${PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pdr.description
                             END,
               reupload_note = CASE
                                 WHEN pdr.reupload_note IS NOT NULL AND ${portalDocReqReuploadNoteMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.reupload_note'), REDACTED_MARK)}, ${PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE pdr.reupload_note
                               END,
               filename = CASE
                            WHEN pdr.filename IS NOT NULL AND ${portalDocReqFilenameMatch}
                              THEN COALESCE(
                                NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.filename'), REDACTED_MARK)}, 255::int)), ''),
                                ${REDACTED_MARK}
                              )
                            ELSE pdr.filename
                          END,
               uploader_name = CASE
                                 WHEN pdr.uploader_name IS NOT NULL AND ${portalDocReqUploaderNameMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.uploader_name'), REDACTED_MARK)}, ${PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE pdr.uploader_name
                               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_document_request o
         WHERE o.org_id = pdr.org_id AND o.id = pdr.id AND pdr.org_id = ${ctx.orgId}::uuid
           AND (${portalDocReqTitleMatch}
             OR (pdr.description IS NOT NULL AND coalesce(${portalDocReqDescMatch}, false))
             OR (pdr.reupload_note IS NOT NULL AND coalesce(${portalDocReqReuploadNoteMatch}, false))
             OR (pdr.filename IS NOT NULL AND coalesce(${portalDocReqFilenameMatch}, false))
             OR (pdr.uploader_name IS NOT NULL AND coalesce(${portalDocReqUploaderNameMatch}, false)))
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.description IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false)) AS description,
                   (o.reupload_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.reupload_note'))}, false)) AS reupload_note,
                   (o.filename IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.filename'))}, false)) AS filename,
                   (o.uploader_name IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.uploader_name'))}, false)) AS uploader_name`.execute(ctx.trx);
      add('ludy_projects.portal_document_request.title', portalDocReqRows.filter((r) => r.title).length);
      add('ludy_projects.portal_document_request.description', portalDocReqRows.filter((r) => r.description).length);
      add('ludy_projects.portal_document_request.reupload_note', portalDocReqRows.filter((r) => r.reupload_note).length);
      add('ludy_projects.portal_document_request.filename', portalDocReqRows.filter((r) => r.filename).length);
      add('ludy_projects.portal_document_request.uploader_name', portalDocReqRows.filter((r) => r.uploader_name).length);

      // Project scope change orders (#10401, Wave 33B Slice 1) BEFORE portal_link and project: preserves child-before-parent lock order.
      const changeOrderTitleMatch = freeTextMatch(probe, sql.ref('pco.title'));
      const changeOrderDescMatch = freeTextMatch(probe, sql.ref('pco.description'));
      const changeOrderDecisionNoteMatch = freeTextMatch(probe, sql.ref('pco.decision_note'));
      const changeOrderDecidedByNameMatch = freeTextMatch(probe, sql.ref('pco.decided_by_name'));
      const { rows: changeOrderRows } = await sql<{
        title: boolean;
        description: boolean;
        decision_note: boolean;
        decided_by_name: boolean;
      }>`
        UPDATE ludy_projects.project_change_order pco
           SET title = CASE
                         WHEN ${changeOrderTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pco.title'), REDACTED_MARK)}, ${PROJECT_CHANGE_ORDER_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pco.title
                       END,
               description = CASE
                               WHEN pco.description IS NOT NULL AND ${changeOrderDescMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pco.description'), REDACTED_MARK)}, ${PROJECT_CHANGE_ORDER_DESCRIPTION_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pco.description
                             END,
               decision_note = CASE
                                 WHEN pco.decision_note IS NOT NULL AND ${changeOrderDecisionNoteMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pco.decision_note'), REDACTED_MARK)}, ${PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE pco.decision_note
                               END,
               decided_by_name = CASE
                                   WHEN pco.decided_by_name IS NOT NULL AND ${changeOrderDecidedByNameMatch}
                                     THEN COALESCE(
                                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pco.decided_by_name'), REDACTED_MARK)}, ${PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX}::int)), ''),
                                       ${REDACTED_MARK}
                                     )
                                   ELSE pco.decided_by_name
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_change_order o
         WHERE o.org_id = pco.org_id AND o.id = pco.id AND pco.org_id = ${ctx.orgId}::uuid
           AND (${changeOrderTitleMatch}
             OR (pco.description IS NOT NULL AND coalesce(${changeOrderDescMatch}, false))
             OR (pco.decision_note IS NOT NULL AND coalesce(${changeOrderDecisionNoteMatch}, false))
             OR (pco.decided_by_name IS NOT NULL AND coalesce(${changeOrderDecidedByNameMatch}, false)))
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.description IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false)) AS description,
                   (o.decision_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.decision_note'))}, false)) AS decision_note,
                   (o.decided_by_name IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.decided_by_name'))}, false)) AS decided_by_name`.execute(ctx.trx);
      add('ludy_projects.project_change_order.title', changeOrderRows.filter((r) => r.title).length);
      add('ludy_projects.project_change_order.description', changeOrderRows.filter((r) => r.description).length);
      add('ludy_projects.project_change_order.decision_note', changeOrderRows.filter((r) => r.decision_note).length);
      add('ludy_projects.project_change_order.decided_by_name', changeOrderRows.filter((r) => r.decided_by_name).length);

      // External Subcontractor Work Orders (#11031, Wave 36A Slice 1): redact child attachment, submission, and parent work order fields.
      const woAttFilenameMatch = freeTextMatch(probe, sql.ref('pwoa.filename'));
      const { rows: woAttRows } = await sql<{ filename: boolean }>`
        UPDATE ludy_projects.project_work_order_attachment pwoa
           SET filename = CASE
                            WHEN ${woAttFilenameMatch}
                              THEN COALESCE(
                                NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwoa.filename'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_FILENAME_MAX}::int)), ''),
                                ${REDACTED_MARK}
                              )
                            ELSE pwoa.filename
                          END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_work_order_attachment o
         WHERE o.org_id = pwoa.org_id AND o.id = pwoa.id AND pwoa.org_id = ${ctx.orgId}::uuid
           AND ${woAttFilenameMatch}
         RETURNING ${freeTextMatch(probe, sql.ref('o.filename'))} AS filename`.execute(ctx.trx);
      add('ludy_projects.project_work_order_attachment.filename', woAttRows.filter((r) => r.filename).length);

      const woSubNoteMatch = freeTextMatch(probe, sql.ref('pwos.delivery_note'));
      const woSubLinksMatch = projectSavedViewFiltersMatch(probe, sql.ref('pwos.deliverable_links'));
      const woSubBankMatch = projectSavedViewFiltersMatch(probe, sql.ref('pwos.bank_info'));
      const woSubInvoiceRefMatch = freeTextMatch(probe, sql.ref('pwos.invoice_ref'));
      const woSubSubmitterMatch = freeTextMatch(probe, sql.ref('pwos.submitter_name'));
      const woSubDecisionNoteMatch = freeTextMatch(probe, sql.ref('pwos.decision_note'));
      const { rows: woSubRows } = await sql<{
        delivery_note: boolean;
        deliverable_links: boolean;
        bank_info: boolean;
        invoice_ref: boolean;
        submitter_name: boolean;
        decision_note: boolean;
      }>`
        UPDATE ludy_projects.project_work_order_submission pwos
           SET delivery_note = CASE
                                 WHEN pwos.delivery_note IS NOT NULL AND ${woSubNoteMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pwos.delivery_note'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_DELIVERY_NOTE_MAX}::int)
                                 ELSE pwos.delivery_note
                               END,
               deliverable_links = CASE
                                     WHEN ${woSubLinksMatch} THEN '[]'::jsonb
                                     ELSE pwos.deliverable_links
                                   END,
               bank_info = CASE
                             WHEN pwos.bank_info IS NOT NULL AND ${woSubBankMatch} THEN NULL
                             ELSE pwos.bank_info
                           END,
               invoice_ref = CASE
                               WHEN pwos.invoice_ref IS NOT NULL AND ${woSubInvoiceRefMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwos.invoice_ref'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_INVOICE_REF_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pwos.invoice_ref
                             END,
               submitter_name = CASE
                                  WHEN pwos.submitter_name IS NOT NULL AND ${woSubSubmitterMatch}
                                    THEN COALESCE(
                                      NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwos.submitter_name'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_SUBMITTER_NAME_MAX}::int)), ''),
                                      ${REDACTED_MARK}
                                    )
                                  ELSE pwos.submitter_name
                                END,
               decision_note = CASE
                                 WHEN pwos.decision_note IS NOT NULL AND ${woSubDecisionNoteMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pwos.decision_note'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_DECISION_NOTE_MAX}::int)
                                 ELSE pwos.decision_note
                               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_work_order_submission o
         WHERE o.org_id = pwos.org_id AND o.id = pwos.id AND pwos.org_id = ${ctx.orgId}::uuid
           AND (
             (pwos.delivery_note IS NOT NULL AND coalesce(${woSubNoteMatch}, false))
             OR ${woSubLinksMatch}
             OR (pwos.bank_info IS NOT NULL AND ${woSubBankMatch})
             OR (pwos.invoice_ref IS NOT NULL AND coalesce(${woSubInvoiceRefMatch}, false))
             OR (pwos.submitter_name IS NOT NULL AND coalesce(${woSubSubmitterMatch}, false))
             OR (pwos.decision_note IS NOT NULL AND coalesce(${woSubDecisionNoteMatch}, false))
           )
         RETURNING (o.delivery_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.delivery_note'))}, false)) AS delivery_note,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.deliverable_links'))} AS deliverable_links,
                   (o.bank_info IS NOT NULL AND ${projectSavedViewFiltersMatch(probe, sql.ref('o.bank_info'))}) AS bank_info,
                   (o.invoice_ref IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.invoice_ref'))}, false)) AS invoice_ref,
                   (o.submitter_name IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.submitter_name'))}, false)) AS submitter_name,
                   (o.decision_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.decision_note'))}, false)) AS decision_note`.execute(ctx.trx);
      add('ludy_projects.project_work_order_submission.delivery_note', woSubRows.filter((r) => r.delivery_note).length);
      add('ludy_projects.project_work_order_submission.deliverable_links', woSubRows.filter((r) => r.deliverable_links).length);
      add('ludy_projects.project_work_order_submission.bank_info', woSubRows.filter((r) => r.bank_info).length);
      add('ludy_projects.project_work_order_submission.invoice_ref', woSubRows.filter((r) => r.invoice_ref).length);
      add('ludy_projects.project_work_order_submission.submitter_name', woSubRows.filter((r) => r.submitter_name).length);
      add('ludy_projects.project_work_order_submission.decision_note', woSubRows.filter((r) => r.decision_note).length);

      const woVendorNameMatch = freeTextMatch(probe, sql.ref('pwo.vendor_name'));
      const woVendorContactMatch = freeTextMatch(probe, sql.ref('pwo.vendor_contact'));
      const woVendorTaxMatch = freeTextMatch(probe, sql.ref('pwo.vendor_tax_code'));
      const woTitleMatch = freeTextMatch(probe, sql.ref('pwo.title'));
      const woScopeMatch = freeTextMatch(probe, sql.ref('pwo.scope_md'));
      const { rows: woRows } = await sql<{
        vendor_name: boolean;
        vendor_contact: boolean;
        vendor_tax_code: boolean;
        title: boolean;
        scope_md: boolean;
      }>`
        UPDATE ludy_projects.project_work_order pwo
           SET vendor_name = CASE
                               WHEN ${woVendorNameMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwo.vendor_name'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_VENDOR_NAME_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pwo.vendor_name
                             END,
               vendor_contact = CASE
                                  WHEN pwo.vendor_contact IS NOT NULL AND ${woVendorContactMatch}
                                    THEN COALESCE(
                                      NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwo.vendor_contact'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_VENDOR_CONTACT_MAX}::int)), ''),
                                      ${REDACTED_MARK}
                                    )
                                  ELSE pwo.vendor_contact
                                END,
               vendor_tax_code = CASE
                                   WHEN pwo.vendor_tax_code IS NOT NULL AND ${woVendorTaxMatch}
                                     THEN COALESCE(
                                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwo.vendor_tax_code'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_VENDOR_TAX_CODE_MAX}::int)), ''),
                                       ${REDACTED_MARK}
                                     )
                                   ELSE pwo.vendor_tax_code
                                 END,
               title = CASE
                         WHEN ${woTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pwo.title'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pwo.title
                       END,
               scope_md = CASE
                            WHEN pwo.scope_md IS NOT NULL AND ${woScopeMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pwo.scope_md'), REDACTED_MARK)}, ${PROJECT_WORK_ORDER_SCOPE_MD_MAX}::int)
                            ELSE pwo.scope_md
                          END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_work_order o
         WHERE o.org_id = pwo.org_id AND o.id = pwo.id AND pwo.org_id = ${ctx.orgId}::uuid
           AND (
             ${woVendorNameMatch}
             OR (pwo.vendor_contact IS NOT NULL AND coalesce(${woVendorContactMatch}, false))
             OR (pwo.vendor_tax_code IS NOT NULL AND coalesce(${woVendorTaxMatch}, false))
             OR ${woTitleMatch}
             OR (pwo.scope_md IS NOT NULL AND coalesce(${woScopeMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.vendor_name'))} AS vendor_name,
                   (o.vendor_contact IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.vendor_contact'))}, false)) AS vendor_contact,
                   (o.vendor_tax_code IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.vendor_tax_code'))}, false)) AS vendor_tax_code,
                   ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.scope_md IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.scope_md'))}, false)) AS scope_md`.execute(ctx.trx);
      add('ludy_projects.project_work_order.vendor_name', woRows.filter((r) => r.vendor_name).length);
      add('ludy_projects.project_work_order.vendor_contact', woRows.filter((r) => r.vendor_contact).length);
      add('ludy_projects.project_work_order.vendor_tax_code', woRows.filter((r) => r.vendor_tax_code).length);
      add('ludy_projects.project_work_order.title', woRows.filter((r) => r.title).length);
      add('ludy_projects.project_work_order.scope_md', woRows.filter((r) => r.scope_md).length);

      // Project Cash Advances & Material Consumption (#11385, Wave 36C Slice 1): redact free-text columns across all 4 tables.
      const cashAdvSettlementNoteMatch = freeTextMatch(probe, sql.ref('pcas.note'));
      const { rows: cashAdvSettlementRows } = await sql<{ note: boolean }>`
        UPDATE ludy_projects.project_cash_advance_settlement pcas
           SET note = CASE
                        WHEN pcas.note IS NOT NULL AND ${cashAdvSettlementNoteMatch}
                          THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pcas.note'), REDACTED_MARK)}, ${PROJECT_CASH_ADVANCE_SETTLEMENT_NOTE_MAX}::int)
                        ELSE pcas.note
                      END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_cash_advance_settlement o
         WHERE o.org_id = pcas.org_id AND o.id = pcas.id AND pcas.org_id = ${ctx.orgId}::uuid
           AND pcas.note IS NOT NULL AND coalesce(${cashAdvSettlementNoteMatch}, false)
         RETURNING (o.note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.note'))}, false)) AS note`.execute(ctx.trx);
      add('ludy_projects.project_cash_advance_settlement.note', cashAdvSettlementRows.filter((r) => r.note).length);

      const cashAdvRecipientNameMatch = freeTextMatch(probe, sql.ref('pca.recipient_name'));
      const cashAdvPurposeMatch = freeTextMatch(probe, sql.ref('pca.purpose'));
      const cashAdvNoteMatch = freeTextMatch(probe, sql.ref('pca.note'));
      const { rows: cashAdvRows } = await sql<{
        recipient_name: boolean;
        purpose: boolean;
        note: boolean;
      }>`
        UPDATE ludy_projects.project_cash_advance pca
           SET recipient_name = CASE
                                  WHEN ${cashAdvRecipientNameMatch}
                                    THEN COALESCE(
                                      NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pca.recipient_name'), REDACTED_MARK)}, ${PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX}::int)), ''),
                                      ${REDACTED_MARK}
                                    )
                                  ELSE pca.recipient_name
                                END,
               purpose = CASE
                           WHEN ${cashAdvPurposeMatch}
                             THEN COALESCE(
                               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pca.purpose'), REDACTED_MARK)}, ${PROJECT_CASH_ADVANCE_PURPOSE_MAX}::int)), ''),
                               ${REDACTED_MARK}
                             )
                           ELSE pca.purpose
                         END,
               note = CASE
                        WHEN pca.note IS NOT NULL AND ${cashAdvNoteMatch}
                          THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pca.note'), REDACTED_MARK)}, ${PROJECT_CASH_ADVANCE_NOTE_MAX}::int)
                        ELSE pca.note
                      END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_cash_advance o
         WHERE o.org_id = pca.org_id AND o.id = pca.id AND pca.org_id = ${ctx.orgId}::uuid
           AND (
             ${cashAdvRecipientNameMatch}
             OR ${cashAdvPurposeMatch}
             OR (pca.note IS NOT NULL AND coalesce(${cashAdvNoteMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.recipient_name'))} AS recipient_name,
                   ${freeTextMatch(probe, sql.ref('o.purpose'))} AS purpose,
                   (o.note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.note'))}, false)) AS note`.execute(ctx.trx);
      add('ludy_projects.project_cash_advance.recipient_name', cashAdvRows.filter((r) => r.recipient_name).length);
      add('ludy_projects.project_cash_advance.purpose', cashAdvRows.filter((r) => r.purpose).length);
      add('ludy_projects.project_cash_advance.note', cashAdvRows.filter((r) => r.note).length);

      const matReturnNoteMatch = freeTextMatch(probe, sql.ref('pmr.return_note'));
      const { rows: matReturnRows } = await sql<{ return_note: boolean }>`
        UPDATE ludy_projects.project_material_return pmr
           SET return_note = CASE
                               WHEN pmr.return_note IS NOT NULL AND ${matReturnNoteMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pmr.return_note'), REDACTED_MARK)}, ${PROJECT_MATERIAL_RETURN_NOTE_MAX}::int)
                               ELSE pmr.return_note
                             END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_material_return o
         WHERE o.org_id = pmr.org_id AND o.id = pmr.id AND pmr.org_id = ${ctx.orgId}::uuid
           AND pmr.return_note IS NOT NULL AND coalesce(${matReturnNoteMatch}, false)
         RETURNING (o.return_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.return_note'))}, false)) AS return_note`.execute(ctx.trx);
      add('ludy_projects.project_material_return.return_note', matReturnRows.filter((r) => r.return_note).length);

      const matIssueItemNameMatch = freeTextMatch(probe, sql.ref('pmi.item_name'));
      const matIssueNoteMatch = freeTextMatch(probe, sql.ref('pmi.note'));
      const { rows: matIssueRows } = await sql<{ item_name: boolean; note: boolean }>`
        UPDATE ludy_projects.project_material_issue pmi
           SET item_name = CASE
                             WHEN ${matIssueItemNameMatch}
                               THEN COALESCE(
                                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pmi.item_name'), REDACTED_MARK)}, ${PROJECT_MATERIAL_ITEM_NAME_MAX}::int)), ''),
                                 ${REDACTED_MARK}
                               )
                             ELSE pmi.item_name
                           END,
               note = CASE
                        WHEN pmi.note IS NOT NULL AND ${matIssueNoteMatch}
                          THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pmi.note'), REDACTED_MARK)}, ${PROJECT_MATERIAL_NOTE_MAX}::int)
                        ELSE pmi.note
                      END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_material_issue o
         WHERE o.org_id = pmi.org_id AND o.id = pmi.id AND pmi.org_id = ${ctx.orgId}::uuid
           AND (
             ${matIssueItemNameMatch}
             OR (pmi.note IS NOT NULL AND coalesce(${matIssueNoteMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.item_name'))} AS item_name,
                   (o.note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.note'))}, false)) AS note`.execute(ctx.trx);
      add('ludy_projects.project_material_issue.item_name', matIssueRows.filter((r) => r.item_name).length);
      add('ludy_projects.project_material_issue.note', matIssueRows.filter((r) => r.note).length);

      // Project BOQ Budget Lines (#11763, Wave 37A Slice 1): redact free-text name and note columns.
      const budgetLineNameMatch = freeTextMatch(probe, sql.ref('pbl.name'));
      const budgetLineNoteMatch = freeTextMatch(probe, sql.ref('pbl.note'));
      const { rows: budgetLineRows } = await sql<{ name: boolean; note: boolean }>`
        UPDATE ludy_projects.project_budget_line pbl
           SET name = CASE
                        WHEN ${budgetLineNameMatch}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pbl.name'), REDACTED_MARK)}, ${PROJECT_BUDGET_LINE_NAME_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE pbl.name
                      END,
               note = CASE
                        WHEN pbl.note IS NOT NULL AND ${budgetLineNoteMatch}
                          THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pbl.note'), REDACTED_MARK)}, ${PROJECT_BUDGET_LINE_NOTE_MAX}::int)
                        ELSE pbl.note
                      END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_budget_line o
         WHERE o.org_id = pbl.org_id AND o.id = pbl.id AND pbl.org_id = ${ctx.orgId}::uuid
           AND (
             ${budgetLineNameMatch}
             OR (pbl.note IS NOT NULL AND coalesce(${budgetLineNoteMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name,
                   (o.note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.note'))}, false)) AS note`.execute(ctx.trx);
      add('ludy_projects.project_budget_line.name', budgetLineRows.filter((r) => r.name).length);
      add('ludy_projects.project_budget_line.note', budgetLineRows.filter((r) => r.note).length);

      // Project Warranties & Retention (#11829, Wave 37C Slice 1): redact free-text title, scope_md, and note columns.
      const warrantyTitleMatch = freeTextMatch(probe, sql.ref('pw.title'));
      const warrantyScopeMatch = freeTextMatch(probe, sql.ref('pw.scope_md'));
      const warrantyNoteMatch = freeTextMatch(probe, sql.ref('pw.note'));
      const { rows: warrantyRows } = await sql<{ title: boolean; scope_md: boolean; note: boolean }>`
        UPDATE ludy_projects.project_warranty pw
           SET title = CASE
                         WHEN ${warrantyTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pw.title'), REDACTED_MARK)}, ${PROJECT_WARRANTY_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pw.title
                       END,
               scope_md = CASE
                            WHEN pw.scope_md IS NOT NULL AND ${warrantyScopeMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pw.scope_md'), REDACTED_MARK)}, ${PROJECT_WARRANTY_SCOPE_MD_MAX}::int)
                            ELSE pw.scope_md
                          END,
               note = CASE
                        WHEN pw.note IS NOT NULL AND ${warrantyNoteMatch}
                          THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pw.note'), REDACTED_MARK)}, ${PROJECT_WARRANTY_NOTE_MAX}::int)
                        ELSE pw.note
                      END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_warranty o
         WHERE o.org_id = pw.org_id AND o.id = pw.id AND pw.org_id = ${ctx.orgId}::uuid
           AND (
             ${warrantyTitleMatch}
             OR (pw.scope_md IS NOT NULL AND coalesce(${warrantyScopeMatch}, false))
             OR (pw.note IS NOT NULL AND coalesce(${warrantyNoteMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.scope_md IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.scope_md'))}, false)) AS scope_md,
                   (o.note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.note'))}, false)) AS note`.execute(ctx.trx);
      add('ludy_projects.project_warranty.title', warrantyRows.filter((r) => r.title).length);
      add('ludy_projects.project_warranty.scope_md', warrantyRows.filter((r) => r.scope_md).length);
      add('ludy_projects.project_warranty.note', warrantyRows.filter((r) => r.note).length);

      // Project Snags & Portal Defect Tickets (#11829, Wave 37C Slice 1): redact free-text columns.
      const snagTitleMatch = freeTextMatch(probe, sql.ref('ps.title'));
      const snagDescMatch = freeTextMatch(probe, sql.ref('ps.description'));
      const snagLocMatch = freeTextMatch(probe, sql.ref('ps.location'));
      const snagReporterNameMatch = freeTextMatch(probe, sql.ref('ps.reporter_name'));
      const snagReporterContactMatch = freeTextMatch(probe, sql.ref('ps.reporter_contact'));
      const snagPhotoFilenameMatch = freeTextMatch(probe, sql.ref('ps.photo_filename'));
      const snagResolutionNoteMatch = freeTextMatch(probe, sql.ref('ps.resolution_note'));
      const { rows: snagRows } = await sql<{
        title: boolean;
        description: boolean;
        location: boolean;
        reporter_name: boolean;
        reporter_contact: boolean;
        photo_filename: boolean;
        resolution_note: boolean;
      }>`
        UPDATE ludy_projects.project_snag ps
           SET title = CASE
                         WHEN ${snagTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.title'), REDACTED_MARK)}, ${PROJECT_SNAG_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE ps.title
                       END,
               description = CASE
                               WHEN ps.description IS NOT NULL AND ${snagDescMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.description'), REDACTED_MARK)}, ${PROJECT_SNAG_DESCRIPTION_MAX}::int)
                               ELSE ps.description
                             END,
               location = CASE
                            WHEN ps.location IS NOT NULL AND ${snagLocMatch}
                              THEN COALESCE(
                                NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.location'), REDACTED_MARK)}, ${PROJECT_SNAG_LOCATION_MAX}::int)), ''),
                                ${REDACTED_MARK}
                              )
                            ELSE ps.location
                          END,
               reporter_name = CASE
                                 WHEN ps.reporter_name IS NOT NULL AND ${snagReporterNameMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.reporter_name'), REDACTED_MARK)}, ${PROJECT_SNAG_REPORTER_NAME_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE ps.reporter_name
                               END,
               reporter_contact = CASE
                                    WHEN ps.reporter_contact IS NOT NULL AND ${snagReporterContactMatch}
                                      THEN COALESCE(
                                        NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.reporter_contact'), REDACTED_MARK)}, ${PROJECT_SNAG_REPORTER_CONTACT_MAX}::int)), ''),
                                        ${REDACTED_MARK}
                                      )
                                    ELSE ps.reporter_contact
                                  END,
               photo_filename = CASE
                                  WHEN ps.photo_filename IS NOT NULL AND ${snagPhotoFilenameMatch}
                                    THEN COALESCE(
                                      NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.photo_filename'), REDACTED_MARK)}, ${PROJECT_SNAG_PHOTO_FILENAME_MAX}::int)), ''),
                                      ${REDACTED_MARK}
                                    )
                                  ELSE ps.photo_filename
                                END,
               resolution_note = CASE
                                   WHEN ps.resolution_note IS NOT NULL AND ${snagResolutionNoteMatch}
                                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ps.resolution_note'), REDACTED_MARK)}, ${PROJECT_SNAG_RESOLUTION_NOTE_MAX}::int)
                                   ELSE ps.resolution_note
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_snag o
         WHERE o.org_id = ps.org_id AND o.id = ps.id AND ps.org_id = ${ctx.orgId}::uuid
           AND (
             ${snagTitleMatch}
             OR (ps.description IS NOT NULL AND coalesce(${snagDescMatch}, false))
             OR (ps.location IS NOT NULL AND coalesce(${snagLocMatch}, false))
             OR (ps.reporter_name IS NOT NULL AND coalesce(${snagReporterNameMatch}, false))
             OR (ps.reporter_contact IS NOT NULL AND coalesce(${snagReporterContactMatch}, false))
             OR (ps.photo_filename IS NOT NULL AND coalesce(${snagPhotoFilenameMatch}, false))
             OR (ps.resolution_note IS NOT NULL AND coalesce(${snagResolutionNoteMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.description IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false)) AS description,
                   (o.location IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.location'))}, false)) AS location,
                   (o.reporter_name IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.reporter_name'))}, false)) AS reporter_name,
                   (o.reporter_contact IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.reporter_contact'))}, false)) AS reporter_contact,
                   (o.photo_filename IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.photo_filename'))}, false)) AS photo_filename,
                   (o.resolution_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.resolution_note'))}, false)) AS resolution_note`.execute(ctx.trx);
      add('ludy_projects.project_snag.title', snagRows.filter((r) => r.title).length);
      add('ludy_projects.project_snag.description', snagRows.filter((r) => r.description).length);
      add('ludy_projects.project_snag.location', snagRows.filter((r) => r.location).length);
      add('ludy_projects.project_snag.reporter_name', snagRows.filter((r) => r.reporter_name).length);
      add('ludy_projects.project_snag.reporter_contact', snagRows.filter((r) => r.reporter_contact).length);
      add('ludy_projects.project_snag.photo_filename', snagRows.filter((r) => r.photo_filename).length);
      add('ludy_projects.project_snag.resolution_note', snagRows.filter((r) => r.resolution_note).length);

      const proofTitleMatch = freeTextMatch(probe, sql.ref('pdp.title'));
      const proofDescMatch = freeTextMatch(probe, sql.ref('pdp.description'));
      const proofDecisionNoteMatch = freeTextMatch(probe, sql.ref('pdp.decision_note'));
      const proofDecidedByNameMatch = freeTextMatch(probe, sql.ref('pdp.decided_by_name'));
      const { rows: proofRows } = await sql<{
        title: boolean;
        description: boolean;
        decision_note: boolean;
        decided_by_name: boolean;
      }>`
        UPDATE ludy_projects.project_deliverable_proof pdp
           SET title = CASE
                         WHEN ${proofTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdp.title'), REDACTED_MARK)}, ${PROJECT_PROOF_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pdp.title
                       END,
               description = CASE
                               WHEN pdp.description IS NOT NULL AND ${proofDescMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pdp.description'), REDACTED_MARK)}, ${PROJECT_PROOF_DESCRIPTION_MAX}::int)
                               ELSE pdp.description
                             END,
               decision_note = CASE
                                 WHEN pdp.decision_note IS NOT NULL AND ${proofDecisionNoteMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pdp.decision_note'), REDACTED_MARK)}, ${PROJECT_PROOF_DECISION_NOTE_MAX}::int)
                                 ELSE pdp.decision_note
                               END,
               decided_by_name = CASE
                                   WHEN pdp.decided_by_name IS NOT NULL AND ${proofDecidedByNameMatch}
                                     THEN COALESCE(
                                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdp.decided_by_name'), REDACTED_MARK)}, ${PROJECT_PROOF_AUTHOR_NAME_MAX}::int)), ''),
                                       ${REDACTED_MARK}
                                     )
                                   ELSE pdp.decided_by_name
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_deliverable_proof o
         WHERE o.org_id = pdp.org_id AND o.id = pdp.id AND pdp.org_id = ${ctx.orgId}::uuid
           AND (
             ${proofTitleMatch}
             OR (pdp.description IS NOT NULL AND coalesce(${proofDescMatch}, false))
             OR (pdp.decision_note IS NOT NULL AND coalesce(${proofDecisionNoteMatch}, false))
             OR (pdp.decided_by_name IS NOT NULL AND coalesce(${proofDecidedByNameMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.description IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false)) AS description,
                   (o.decision_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.decision_note'))}, false)) AS decision_note,
                   (o.decided_by_name IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.decided_by_name'))}, false)) AS decided_by_name`.execute(ctx.trx);
      add('ludy_projects.project_deliverable_proof.title', proofRows.filter((r) => r.title).length);
      add('ludy_projects.project_deliverable_proof.description', proofRows.filter((r) => r.description).length);
      add('ludy_projects.project_deliverable_proof.decision_note', proofRows.filter((r) => r.decision_note).length);
      add('ludy_projects.project_deliverable_proof.decided_by_name', proofRows.filter((r) => r.decided_by_name).length);

      const proofRevFilenameMatch = freeTextMatch(probe, sql.ref('pdpr.filename'));
      const proofRevNotesMatch = freeTextMatch(probe, sql.ref('pdpr.notes'));
      const { rows: proofRevRows } = await sql<{
        filename: boolean;
        notes: boolean;
      }>`
        UPDATE ludy_projects.project_deliverable_proof_revision pdpr
           SET filename = CASE
                            WHEN ${proofRevFilenameMatch}
                              THEN COALESCE(
                                NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdpr.filename'), REDACTED_MARK)}, ${PROJECT_PROOF_REVISION_FILENAME_MAX}::int)), ''),
                                ${REDACTED_MARK}
                              )
                            ELSE pdpr.filename
                          END,
               notes = CASE
                         WHEN pdpr.notes IS NOT NULL AND ${proofRevNotesMatch}
                           THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pdpr.notes'), REDACTED_MARK)}, ${PROJECT_PROOF_REVISION_NOTES_MAX}::int)
                         ELSE pdpr.notes
                       END
          FROM ludy_projects.project_deliverable_proof_revision o
         WHERE o.org_id = pdpr.org_id AND o.id = pdpr.id AND pdpr.org_id = ${ctx.orgId}::uuid
           AND (
             ${proofRevFilenameMatch}
             OR (pdpr.notes IS NOT NULL AND coalesce(${proofRevNotesMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.filename'))} AS filename,
                   (o.notes IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.notes'))}, false)) AS notes`.execute(ctx.trx);
      add('ludy_projects.project_deliverable_proof_revision.filename', proofRevRows.filter((r) => r.filename).length);
      add('ludy_projects.project_deliverable_proof_revision.notes', proofRevRows.filter((r) => r.notes).length);

      const proofPinBodyMatch = freeTextMatch(probe, sql.ref('pdpp.body'));
      const proofPinAuthorNameMatch = freeTextMatch(probe, sql.ref('pdpp.author_name'));
      const { rows: proofPinRows } = await sql<{
        body: boolean;
        author_name: boolean;
      }>`
        UPDATE ludy_projects.project_deliverable_proof_pin pdpp
           SET body = CASE
                        WHEN ${proofPinBodyMatch}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdpp.body'), REDACTED_MARK)}, ${PROJECT_PROOF_PIN_BODY_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE pdpp.body
                      END,
               author_name = CASE
                               WHEN ${proofPinAuthorNameMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdpp.author_name'), REDACTED_MARK)}, ${PROJECT_PROOF_AUTHOR_NAME_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pdpp.author_name
                             END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_deliverable_proof_pin o
         WHERE o.org_id = pdpp.org_id AND o.id = pdpp.id AND pdpp.org_id = ${ctx.orgId}::uuid
           AND (
             ${proofPinBodyMatch}
             OR ${proofPinAuthorNameMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.body'))} AS body,
                   ${freeTextMatch(probe, sql.ref('o.author_name'))} AS author_name`.execute(ctx.trx);
      add('ludy_projects.project_deliverable_proof_pin.body', proofPinRows.filter((r) => r.body).length);
      add('ludy_projects.project_deliverable_proof_pin.author_name', proofPinRows.filter((r) => r.author_name).length);

      const siteLogTitleMatch = freeTextMatch(probe, sql.ref('psl.title'));
      const siteLogSummaryMatch = freeTextMatch(probe, sql.ref('psl.summary'));
      const siteLogWorkMatch = freeTextMatch(probe, sql.ref('psl.work_completed'));
      const siteLogBlockersMatch = freeTextMatch(probe, sql.ref('psl.blockers'));
      const siteLogSafetyMatch = freeTextMatch(probe, sql.ref('psl.safety_notes'));
      const { rows: siteLogRows } = await sql<{
        title: boolean;
        summary: boolean;
        work_completed: boolean;
        blockers: boolean;
        safety_notes: boolean;
      }>`
        UPDATE ludy_projects.project_site_log psl
           SET title = CASE
                         WHEN ${siteLogTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('psl.title'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE psl.title
                       END,
               summary = CASE
                           WHEN ${siteLogSummaryMatch}
                             THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('psl.summary'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_SUMMARY_MAX}::int)
                           ELSE psl.summary
                         END,
               work_completed = CASE
                                  WHEN ${siteLogWorkMatch}
                                    THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('psl.work_completed'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_WORK_COMPLETED_MAX}::int)
                                  ELSE psl.work_completed
                                END,
               blockers = CASE
                            WHEN ${siteLogBlockersMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('psl.blockers'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_BLOCKERS_MAX}::int)
                            ELSE psl.blockers
                          END,
               safety_notes = CASE
                                WHEN ${siteLogSafetyMatch}
                                  THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('psl.safety_notes'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_SAFETY_NOTES_MAX}::int)
                                ELSE psl.safety_notes
                              END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_site_log o
         WHERE o.org_id = psl.org_id AND o.id = psl.id AND psl.org_id = ${ctx.orgId}::uuid
           AND (
             ${siteLogTitleMatch}
             OR ${siteLogSummaryMatch}
             OR ${siteLogWorkMatch}
             OR ${siteLogBlockersMatch}
             OR ${siteLogSafetyMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.summary'))} AS summary,
                   ${freeTextMatch(probe, sql.ref('o.work_completed'))} AS work_completed,
                   ${freeTextMatch(probe, sql.ref('o.blockers'))} AS blockers,
                   ${freeTextMatch(probe, sql.ref('o.safety_notes'))} AS safety_notes`.execute(ctx.trx);
      add('ludy_projects.project_site_log.title', siteLogRows.filter((r) => r.title).length);
      add('ludy_projects.project_site_log.summary', siteLogRows.filter((r) => r.summary).length);
      add('ludy_projects.project_site_log.work_completed', siteLogRows.filter((r) => r.work_completed).length);
      add('ludy_projects.project_site_log.blockers', siteLogRows.filter((r) => r.blockers).length);
      add('ludy_projects.project_site_log.safety_notes', siteLogRows.filter((r) => r.safety_notes).length);

      const siteLogPhotoCaptionMatch = freeTextMatch(probe, sql.ref('pslp.caption'));
      const siteLogPhotoFilenameMatch = freeTextMatch(probe, sql.ref('pslp.filename'));
      const { rows: siteLogPhotoRows } = await sql<{
        caption: boolean;
        filename: boolean;
      }>`
        UPDATE ludy_projects.project_site_log_photo pslp
           SET caption = CASE
                           WHEN ${siteLogPhotoCaptionMatch}
                             THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pslp.caption'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_PHOTO_CAPTION_MAX}::int)
                           ELSE pslp.caption
                         END,
               filename = CASE
                            WHEN ${siteLogPhotoFilenameMatch}
                              THEN COALESCE(
                                NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pslp.filename'), REDACTED_MARK)}, ${PROJECT_SITE_LOG_PHOTO_FILENAME_MAX}::int)), ''),
                                ${REDACTED_MARK}
                              )
                            ELSE pslp.filename
                          END
          FROM ludy_projects.project_site_log_photo o
         WHERE o.org_id = pslp.org_id AND o.id = pslp.id AND pslp.org_id = ${ctx.orgId}::uuid
           AND (
             ${siteLogPhotoCaptionMatch}
             OR ${siteLogPhotoFilenameMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.caption'))} AS caption,
                   ${freeTextMatch(probe, sql.ref('o.filename'))} AS filename`.execute(ctx.trx);
      add('ludy_projects.project_site_log_photo.caption', siteLogPhotoRows.filter((r) => r.caption).length);
      add('ludy_projects.project_site_log_photo.filename', siteLogPhotoRows.filter((r) => r.filename).length);

      const subcontractVendorNameMatch = freeTextMatch(probe, sql.ref('psc.vendor_name'));
      const subcontractVendorContactMatch = freeTextMatch(probe, sql.ref('psc.vendor_contact'));
      const subcontractTitleMatch = freeTextMatch(probe, sql.ref('psc.title'));
      const subcontractScopeMatch = freeTextMatch(probe, sql.ref('psc.scope_summary'));
      const { rows: subcontractRows } = await sql<{
        vendor_name: boolean;
        vendor_contact: boolean;
        title: boolean;
        scope_summary: boolean;
      }>`
        UPDATE ludy_projects.project_subcontract psc
           SET vendor_name = CASE
                               WHEN ${subcontractVendorNameMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('psc.vendor_name'), REDACTED_MARK)}, ${PROJECT_SUBCONTRACT_VENDOR_NAME_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE psc.vendor_name
                             END,
               vendor_contact = CASE
                                  WHEN ${subcontractVendorContactMatch}
                                    THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('psc.vendor_contact'), REDACTED_MARK)}, ${PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX}::int)
                                  ELSE psc.vendor_contact
                                END,
               title = CASE
                         WHEN ${subcontractTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('psc.title'), REDACTED_MARK)}, ${PROJECT_SUBCONTRACT_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE psc.title
                       END,
               scope_summary = CASE
                                 WHEN ${subcontractScopeMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('psc.scope_summary'), REDACTED_MARK)}, ${PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX}::int)
                                 ELSE psc.scope_summary
                               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_subcontract o
         WHERE o.org_id = psc.org_id AND o.id = psc.id AND psc.org_id = ${ctx.orgId}::uuid
           AND (
             ${subcontractVendorNameMatch}
             OR ${subcontractVendorContactMatch}
             OR ${subcontractTitleMatch}
             OR ${subcontractScopeMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.vendor_name'))} AS vendor_name,
                   ${freeTextMatch(probe, sql.ref('o.vendor_contact'))} AS vendor_contact,
                   ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.scope_summary'))} AS scope_summary`.execute(ctx.trx);
      add('ludy_projects.project_subcontract.vendor_name', subcontractRows.filter((r) => r.vendor_name).length);
      add('ludy_projects.project_subcontract.vendor_contact', subcontractRows.filter((r) => r.vendor_contact).length);
      add('ludy_projects.project_subcontract.title', subcontractRows.filter((r) => r.title).length);
      add('ludy_projects.project_subcontract.scope_summary', subcontractRows.filter((r) => r.scope_summary).length);

      const subcontractCertWorkMatch = freeTextMatch(probe, sql.ref('pscc.work_summary'));
      const subcontractCertNotesMatch = freeTextMatch(probe, sql.ref('pscc.inspection_notes'));
      const { rows: subcontractCertRows } = await sql<{
        work_summary: boolean;
        inspection_notes: boolean;
      }>`
        UPDATE ludy_projects.project_subcontract_cert pscc
           SET work_summary = CASE
                                WHEN ${subcontractCertWorkMatch}
                                  THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pscc.work_summary'), REDACTED_MARK)}, ${PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX}::int)
                                ELSE pscc.work_summary
                              END,
               inspection_notes = CASE
                                    WHEN ${subcontractCertNotesMatch}
                                      THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pscc.inspection_notes'), REDACTED_MARK)}, ${PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX}::int)
                                    ELSE pscc.inspection_notes
                                  END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_subcontract_cert o
         WHERE o.org_id = pscc.org_id AND o.id = pscc.id AND pscc.org_id = ${ctx.orgId}::uuid
           AND (
             ${subcontractCertWorkMatch}
             OR ${subcontractCertNotesMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.work_summary'))} AS work_summary,
                   ${freeTextMatch(probe, sql.ref('o.inspection_notes'))} AS inspection_notes`.execute(ctx.trx);
      add('ludy_projects.project_subcontract_cert.work_summary', subcontractCertRows.filter((r) => r.work_summary).length);
      add('ludy_projects.project_subcontract_cert.inspection_notes', subcontractCertRows.filter((r) => r.inspection_notes).length);

      const matReceiptNameMatch = freeTextMatch(probe, sql.ref('pmr.material_name'));
      const matReceiptSupplierNameMatch = freeTextMatch(probe, sql.ref('pmr.supplier_name'));
      const matReceiptSupplierContactMatch = freeTextMatch(probe, sql.ref('pmr.supplier_contact'));
      const matReceiptNotesMatch = freeTextMatch(probe, sql.ref('pmr.notes'));
      const { rows: matReceiptRows } = await sql<{
        material_name: boolean;
        supplier_name: boolean;
        supplier_contact: boolean;
        notes: boolean;
      }>`
        UPDATE ludy_projects.project_material_receipt pmr
           SET material_name = CASE
                                 WHEN ${matReceiptNameMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pmr.material_name'), REDACTED_MARK)}, ${PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE pmr.material_name
                               END,
               supplier_name = CASE
                                 WHEN ${matReceiptSupplierNameMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pmr.supplier_name'), REDACTED_MARK)}, ${PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX}::int)
                                 ELSE pmr.supplier_name
                               END,
               supplier_contact = CASE
                                    WHEN ${matReceiptSupplierContactMatch}
                                      THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pmr.supplier_contact'), REDACTED_MARK)}, ${PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX}::int)
                                    ELSE pmr.supplier_contact
                                  END,
               notes = CASE
                         WHEN ${matReceiptNotesMatch}
                           THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pmr.notes'), REDACTED_MARK)}, ${PROJECT_MATERIAL_RECEIPT_NOTES_MAX}::int)
                         ELSE pmr.notes
                       END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_material_receipt o
         WHERE o.org_id = pmr.org_id AND o.id = pmr.id AND pmr.org_id = ${ctx.orgId}::uuid
           AND (
             ${matReceiptNameMatch}
             OR ${matReceiptSupplierNameMatch}
             OR ${matReceiptSupplierContactMatch}
             OR ${matReceiptNotesMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.material_name'))} AS material_name,
                   ${freeTextMatch(probe, sql.ref('o.supplier_name'))} AS supplier_name,
                   ${freeTextMatch(probe, sql.ref('o.supplier_contact'))} AS supplier_contact,
                   ${freeTextMatch(probe, sql.ref('o.notes'))} AS notes`.execute(ctx.trx);
      add('ludy_projects.project_material_receipt.material_name', matReceiptRows.filter((r) => r.material_name).length);
      add('ludy_projects.project_material_receipt.supplier_name', matReceiptRows.filter((r) => r.supplier_name).length);
      add('ludy_projects.project_material_receipt.supplier_contact', matReceiptRows.filter((r) => r.supplier_contact).length);
      add('ludy_projects.project_material_receipt.notes', matReceiptRows.filter((r) => r.notes).length);

      const punchTitleMatch = freeTextMatch(probe, sql.ref('ppi.title'));
      const punchDescMatch = freeTextMatch(probe, sql.ref('ppi.description'));
      const punchLocMatch = freeTextMatch(probe, sql.ref('ppi.location'));
      const punchResMatch = freeTextMatch(probe, sql.ref('ppi.resolution_note'));
      const { rows: punchRows } = await sql<{
        title: boolean;
        description: boolean;
        location: boolean;
        resolution_note: boolean;
      }>`
        UPDATE ludy_projects.project_punch_items ppi
           SET title = CASE
                         WHEN ${punchTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ppi.title'), REDACTED_MARK)}, ${PROJECT_PUNCH_ITEM_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE ppi.title
                       END,
               description = CASE
                               WHEN ${punchDescMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ppi.description'), REDACTED_MARK)}, ${PROJECT_PUNCH_ITEM_DESCRIPTION_MAX}::int)
                               ELSE ppi.description
                             END,
               location = CASE
                            WHEN ${punchLocMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ppi.location'), REDACTED_MARK)}, ${PROJECT_PUNCH_ITEM_LOCATION_MAX}::int)
                            ELSE ppi.location
                          END,
               resolution_note = CASE
                                   WHEN ${punchResMatch}
                                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ppi.resolution_note'), REDACTED_MARK)}, ${PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX}::int)
                                   ELSE ppi.resolution_note
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_punch_items o
         WHERE o.org_id = ppi.org_id AND o.id = ppi.id AND ppi.org_id = ${ctx.orgId}::uuid
           AND (
             ${punchTitleMatch}
             OR ${punchDescMatch}
             OR ${punchLocMatch}
             OR ${punchResMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.description'))} AS description,
                   ${freeTextMatch(probe, sql.ref('o.location'))} AS location,
                   ${freeTextMatch(probe, sql.ref('o.resolution_note'))} AS resolution_note`.execute(ctx.trx);
      add('ludy_projects.project_punch_items.title', punchRows.filter((r) => r.title).length);
      add('ludy_projects.project_punch_items.description', punchRows.filter((r) => r.description).length);
      add('ludy_projects.project_punch_items.location', punchRows.filter((r) => r.location).length);
      add('ludy_projects.project_punch_items.resolution_note', punchRows.filter((r) => r.resolution_note).length);

      const punchPhotoCaptionMatch = freeTextMatch(probe, sql.ref('ppip.caption'));
      const punchPhotoFilenameMatch = freeTextMatch(probe, sql.ref('ppip.filename'));
      const { rows: punchPhotoRows } = await sql<{
        caption: boolean;
        filename: boolean;
      }>`
        UPDATE ludy_projects.project_punch_item_photos ppip
           SET caption = CASE
                           WHEN ${punchPhotoCaptionMatch}
                             THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ppip.caption'), REDACTED_MARK)}, ${PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX}::int)
                           ELSE ppip.caption
                         END,
               filename = CASE
                            WHEN ${punchPhotoFilenameMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ppip.filename'), REDACTED_MARK)}, ${PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX}::int)
                            ELSE ppip.filename
                          END
          FROM ludy_projects.project_punch_item_photos o
         WHERE o.org_id = ppip.org_id AND o.id = ppip.id AND ppip.org_id = ${ctx.orgId}::uuid
           AND (
             ${punchPhotoCaptionMatch}
             OR ${punchPhotoFilenameMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.caption'))} AS caption,
                   ${freeTextMatch(probe, sql.ref('o.filename'))} AS filename`.execute(ctx.trx);
      add('ludy_projects.project_punch_item_photos.caption', punchPhotoRows.filter((r) => r.caption).length);
      add('ludy_projects.project_punch_item_photos.filename', punchPhotoRows.filter((r) => r.filename).length);

      // Signed handovers are strictly immutable per DB trigger project_handovers_signed_immutable (#12670),
      // so in-place redaction skips status = 'signed' rows (removed on org purge).
      const handoverTitleMatch = freeTextMatch(probe, sql.ref('ph.title'));
      const handoverScopeMatch = freeTextMatch(probe, sql.ref('ph.scope_summary'));
      const handoverClientNameMatch = freeTextMatch(probe, sql.ref('ph.client_name'));
      const handoverClientContactMatch = freeTextMatch(probe, sql.ref('ph.client_contact'));
      const { rows: handoverRows } = await sql<{
        title: boolean;
        scope_summary: boolean;
        client_name: boolean;
        client_contact: boolean;
      }>`
        UPDATE ludy_projects.project_handovers ph
           SET title = CASE
                         WHEN ${handoverTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ph.title'), REDACTED_MARK)}, ${PROJECT_HANDOVER_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE ph.title
                       END,
               scope_summary = CASE
                                 WHEN ${handoverScopeMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ph.scope_summary'), REDACTED_MARK)}, ${PROJECT_HANDOVER_SCOPE_SUMMARY_MAX}::int)
                                 ELSE ph.scope_summary
                               END,
               client_name = CASE
                               WHEN ${handoverClientNameMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ph.client_name'), REDACTED_MARK)}, ${PROJECT_HANDOVER_CLIENT_NAME_MAX}::int)
                               ELSE ph.client_name
                             END,
               client_contact = CASE
                                  WHEN ${handoverClientContactMatch}
                                    THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('ph.client_contact'), REDACTED_MARK)}, ${PROJECT_HANDOVER_CLIENT_CONTACT_MAX}::int)
                                  ELSE ph.client_contact
                                END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_handovers o
         WHERE o.org_id = ph.org_id
           AND o.id = ph.id
           AND ph.org_id = ${ctx.orgId}::uuid
           AND ph.status <> 'signed'
           AND (
             ${handoverTitleMatch}
             OR ${handoverScopeMatch}
             OR ${handoverClientNameMatch}
             OR ${handoverClientContactMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.scope_summary'))} AS scope_summary,
                   ${freeTextMatch(probe, sql.ref('o.client_name'))} AS client_name,
                   ${freeTextMatch(probe, sql.ref('o.client_contact'))} AS client_contact`.execute(ctx.trx);
      add('ludy_projects.project_handovers.title', handoverRows.filter((r) => r.title).length);
      add('ludy_projects.project_handovers.scope_summary', handoverRows.filter((r) => r.scope_summary).length);
      add('ludy_projects.project_handovers.client_name', handoverRows.filter((r) => r.client_name).length);
      add('ludy_projects.project_handovers.client_contact', handoverRows.filter((r) => r.client_contact).length);

      const equipAssetNameMatch = freeTextMatch(probe, sql.ref('pea.name'));
      const equipAssetSerialMatch = freeTextMatch(probe, sql.ref('pea.serial_number'));
      const equipAssetVendorMatch = freeTextMatch(probe, sql.ref('pea.vendor_name'));
      const equipAssetNotesMatch = freeTextMatch(probe, sql.ref('pea.notes'));
      const { rows: equipAssetRows } = await sql<{
        name: boolean;
        serial_number: boolean;
        vendor_name: boolean;
        notes: boolean;
      }>`
        UPDATE ludy_projects.project_equipment_assets pea
           SET name = CASE
                        WHEN ${equipAssetNameMatch}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pea.name'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_ASSET_NAME_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE pea.name
                      END,
               serial_number = CASE
                                 WHEN ${equipAssetSerialMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pea.serial_number'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_ASSET_SERIAL_MAX}::int)
                                 ELSE pea.serial_number
                               END,
               vendor_name = CASE
                               WHEN ${equipAssetVendorMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pea.vendor_name'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX}::int)
                               ELSE pea.vendor_name
                             END,
               notes = CASE
                         WHEN ${equipAssetNotesMatch}
                           THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pea.notes'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_ASSET_NOTES_MAX}::int)
                         ELSE pea.notes
                       END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_equipment_assets o
         WHERE o.org_id = pea.org_id AND o.id = pea.id AND pea.org_id = ${ctx.orgId}::uuid
           AND (
             ${equipAssetNameMatch}
             OR ${equipAssetSerialMatch}
             OR ${equipAssetVendorMatch}
             OR ${equipAssetNotesMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name,
                   ${freeTextMatch(probe, sql.ref('o.serial_number'))} AS serial_number,
                   ${freeTextMatch(probe, sql.ref('o.vendor_name'))} AS vendor_name,
                   ${freeTextMatch(probe, sql.ref('o.notes'))} AS notes`.execute(ctx.trx);
      add('ludy_projects.project_equipment_assets.name', equipAssetRows.filter((r) => r.name).length);
      add('ludy_projects.project_equipment_assets.serial_number', equipAssetRows.filter((r) => r.serial_number).length);
      add('ludy_projects.project_equipment_assets.vendor_name', equipAssetRows.filter((r) => r.vendor_name).length);
      add('ludy_projects.project_equipment_assets.notes', equipAssetRows.filter((r) => r.notes).length);

      const equipCheckoutCustodianMatch = freeTextMatch(probe, sql.ref('pec.custodian_name'));
      const equipCheckoutNoteMatch = freeTextMatch(probe, sql.ref('pec.checkout_note'));
      const equipCheckoutReturnNoteMatch = freeTextMatch(probe, sql.ref('pec.return_note'));
      const { rows: equipCheckoutRows } = await sql<{
        custodian_name: boolean;
        checkout_note: boolean;
        return_note: boolean;
      }>`
        UPDATE ludy_projects.project_equipment_checkouts pec
           SET custodian_name = CASE
                                  WHEN ${equipCheckoutCustodianMatch}
                                    THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pec.custodian_name'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX}::int)
                                  ELSE pec.custodian_name
                                END,
               checkout_note = CASE
                                 WHEN ${equipCheckoutNoteMatch}
                                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pec.checkout_note'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX}::int)
                                 ELSE pec.checkout_note
                               END,
               return_note = CASE
                               WHEN ${equipCheckoutReturnNoteMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pec.return_note'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX}::int)
                               ELSE pec.return_note
                             END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_equipment_checkouts o
         WHERE o.org_id = pec.org_id AND o.id = pec.id AND pec.org_id = ${ctx.orgId}::uuid
           AND (
             ${equipCheckoutCustodianMatch}
             OR ${equipCheckoutNoteMatch}
             OR ${equipCheckoutReturnNoteMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.custodian_name'))} AS custodian_name,
                   ${freeTextMatch(probe, sql.ref('o.checkout_note'))} AS checkout_note,
                   ${freeTextMatch(probe, sql.ref('o.return_note'))} AS return_note`.execute(ctx.trx);
      add('ludy_projects.project_equipment_checkouts.custodian_name', equipCheckoutRows.filter((r) => r.custodian_name).length);
      add('ludy_projects.project_equipment_checkouts.checkout_note', equipCheckoutRows.filter((r) => r.checkout_note).length);
      add('ludy_projects.project_equipment_checkouts.return_note', equipCheckoutRows.filter((r) => r.return_note).length);

      const equipPhotoCaptionMatch = freeTextMatch(probe, sql.ref('pep.caption'));
      const equipPhotoFilenameMatch = freeTextMatch(probe, sql.ref('pep.filename'));
      const { rows: equipPhotoRows } = await sql<{
        caption: boolean;
        filename: boolean;
      }>`
        UPDATE ludy_projects.project_equipment_photos pep
           SET caption = CASE
                           WHEN ${equipPhotoCaptionMatch}
                             THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pep.caption'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX}::int)
                           ELSE pep.caption
                         END,
               filename = CASE
                            WHEN ${equipPhotoFilenameMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pep.filename'), REDACTED_MARK)}, ${PROJECT_EQUIPMENT_PHOTO_FILENAME_MAX}::int)
                            ELSE pep.filename
                          END
          FROM ludy_projects.project_equipment_photos o
         WHERE o.org_id = pep.org_id AND o.id = pep.id AND pep.org_id = ${ctx.orgId}::uuid
           AND (
             ${equipPhotoCaptionMatch}
             OR ${equipPhotoFilenameMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.caption'))} AS caption,
                   ${freeTextMatch(probe, sql.ref('o.filename'))} AS filename`.execute(ctx.trx);
      add('ludy_projects.project_equipment_photos.caption', equipPhotoRows.filter((r) => r.caption).length);
      add('ludy_projects.project_equipment_photos.filename', equipPhotoRows.filter((r) => r.filename).length);

      const drawingTitleMatch = freeTextMatch(probe, sql.ref('pd.title'));
      const drawingDescMatch = freeTextMatch(probe, sql.ref('pd.description'));
      const { rows: drawingRows } = await sql<{
        title: boolean;
        description: boolean;
      }>`
        UPDATE ludy_projects.project_drawings pd
           SET title = CASE
                         WHEN ${drawingTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pd.title'), REDACTED_MARK)}, ${PROJECT_DRAWING_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pd.title
                       END,
               description = CASE
                               WHEN ${drawingDescMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pd.description'), REDACTED_MARK)}, ${PROJECT_DRAWING_DESCRIPTION_MAX}::int)
                               ELSE pd.description
                             END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_drawings o
         WHERE o.org_id = pd.org_id AND o.id = pd.id AND pd.org_id = ${ctx.orgId}::uuid
           AND (
             ${drawingTitleMatch}
             OR ${drawingDescMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.description'))} AS description`.execute(ctx.trx);
      add('ludy_projects.project_drawings.title', drawingRows.filter((r) => r.title).length);
      add('ludy_projects.project_drawings.description', drawingRows.filter((r) => r.description).length);

      // Approved IFC and superseded drawing revisions are strictly immutable per DB trigger
      // project_drawing_revisions_immutable (#13028), so in-place redaction skips them (removed on org purge).
      const drawingRevFilenameMatch = freeTextMatch(probe, sql.ref('pdr.filename'));
      const drawingRevSummaryMatch = freeTextMatch(probe, sql.ref('pdr.change_summary'));
      const drawingRevNoteMatch = freeTextMatch(probe, sql.ref('pdr.review_note'));
      const { rows: drawingRevRows } = await sql<{
        filename: boolean;
        change_summary: boolean;
        review_note: boolean;
      }>`
        UPDATE ludy_projects.project_drawing_revisions pdr
           SET filename = CASE
                            WHEN ${drawingRevFilenameMatch}
                              THEN COALESCE(
                                NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.filename'), REDACTED_MARK)}, ${PROJECT_DRAWING_REVISION_FILENAME_MAX}::int)), ''),
                                ${REDACTED_MARK}
                              )
                            ELSE pdr.filename
                          END,
               change_summary = CASE
                                  WHEN ${drawingRevSummaryMatch}
                                    THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.change_summary'), REDACTED_MARK)}, ${PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX}::int)
                                  ELSE pdr.change_summary
                                END,
               review_note = CASE
                               WHEN ${drawingRevNoteMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pdr.review_note'), REDACTED_MARK)}, ${PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX}::int)
                               ELSE pdr.review_note
                             END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_drawing_revisions o
         WHERE o.org_id = pdr.org_id
           AND o.id = pdr.id
           AND pdr.org_id = ${ctx.orgId}::uuid
           AND pdr.status NOT IN ('approved_ifc', 'superseded')
           AND (
             ${drawingRevFilenameMatch}
             OR ${drawingRevSummaryMatch}
             OR ${drawingRevNoteMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.filename'))} AS filename,
                   ${freeTextMatch(probe, sql.ref('o.change_summary'))} AS change_summary,
                   ${freeTextMatch(probe, sql.ref('o.review_note'))} AS review_note`.execute(ctx.trx);
      add('ludy_projects.project_drawing_revisions.filename', drawingRevRows.filter((r) => r.filename).length);
      add('ludy_projects.project_drawing_revisions.change_summary', drawingRevRows.filter((r) => r.change_summary).length);
      add('ludy_projects.project_drawing_revisions.review_note', drawingRevRows.filter((r) => r.review_note).length);

      // Closed and void RFI/submittal rows are strictly immutable per DB trigger
      // project_rfi_submittal_immutable (#13145), so in-place redaction skips them (removed on org purge).
      const rfiTitleMatch = freeTextMatch(probe, sql.ref('r.title'));
      const rfiDescMatch = freeTextMatch(probe, sql.ref('r.description'));
      const rfiSpecMatch = freeTextMatch(probe, sql.ref('r.spec_section'));
      const rfiLocationMatch = freeTextMatch(probe, sql.ref('r.location'));
      const rfiDecidedByMatch = freeTextMatch(probe, sql.ref('r.decided_by_name'));
      const { rows: rfiRows } = await sql<{
        title: boolean;
        description: boolean;
        spec_section: boolean;
        location: boolean;
        decided_by_name: boolean;
      }>`
        UPDATE ludy_projects.project_rfi_submittal r
           SET title = CASE
                         WHEN ${rfiTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.title'), REDACTED_MARK)}, ${PROJECT_RFI_SUBMITTAL_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE r.title
                       END,
               description = CASE
                               WHEN ${rfiDescMatch}
                                 THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('r.description'), REDACTED_MARK)}, ${PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX}::int)
                               ELSE r.description
                             END,
               spec_section = CASE
                                WHEN ${rfiSpecMatch}
                                  THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('r.spec_section'), REDACTED_MARK)}, ${PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX}::int)
                                ELSE r.spec_section
                              END,
               location = CASE
                            WHEN ${rfiLocationMatch}
                              THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('r.location'), REDACTED_MARK)}, ${PROJECT_RFI_SUBMITTAL_LOCATION_MAX}::int)
                            ELSE r.location
                          END,
               decided_by_name = CASE
                                   WHEN ${rfiDecidedByMatch}
                                     THEN COALESCE(
                                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.decided_by_name'), REDACTED_MARK)}, ${PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX}::int)), ''),
                                       ${REDACTED_MARK}
                                     )
                                   ELSE r.decided_by_name
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_rfi_submittal o
         WHERE o.org_id = r.org_id
           AND o.id = r.id
           AND r.org_id = ${ctx.orgId}::uuid
           AND r.status NOT IN ('closed', 'void')
           AND (
             ${rfiTitleMatch}
             OR ${rfiDescMatch}
             OR ${rfiSpecMatch}
             OR ${rfiLocationMatch}
             OR ${rfiDecidedByMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.description'))} AS description,
                   ${freeTextMatch(probe, sql.ref('o.spec_section'))} AS spec_section,
                   ${freeTextMatch(probe, sql.ref('o.location'))} AS location,
                   ${freeTextMatch(probe, sql.ref('o.decided_by_name'))} AS decided_by_name`.execute(ctx.trx);
      add('ludy_projects.project_rfi_submittal.title', rfiRows.filter((r) => r.title).length);
      add('ludy_projects.project_rfi_submittal.description', rfiRows.filter((r) => r.description).length);
      add('ludy_projects.project_rfi_submittal.spec_section', rfiRows.filter((r) => r.spec_section).length);
      add('ludy_projects.project_rfi_submittal.location', rfiRows.filter((r) => r.location).length);
      add('ludy_projects.project_rfi_submittal.decided_by_name', rfiRows.filter((r) => r.decided_by_name).length);

      const portalFbAuthorMatch = freeTextMatch(probe, sql.ref('pf.author_name'));
      const portalFbBodyMatch = freeTextMatch(probe, sql.ref('pf.body'));
      const portalFbReplyMatch = freeTextMatch(probe, sql.ref('pf.reply_body'));
      const portalFbResolutionNoteMatch = freeTextMatch(probe, sql.ref('pf.resolution_note'));
      const { rows: portalFeedbackRows } = await sql<{
        author_name: boolean;
        body: boolean;
        reply_body: boolean;
        resolution_note: boolean;
      }>`
        UPDATE ludy_projects.portal_feedback pf
           SET author_name = CASE
                               WHEN ${portalFbAuthorMatch}
                                 THEN COALESCE(
                                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pf.author_name'), REDACTED_MARK)}, ${PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX}::int)), ''),
                                   ${REDACTED_MARK}
                                 )
                               ELSE pf.author_name
                             END,
               body = CASE
                        WHEN pf.body IS NOT NULL AND ${portalFbBodyMatch}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pf.body'), REDACTED_MARK)}, ${PROJECT_PORTAL_FEEDBACK_BODY_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE pf.body
                      END,
               reply_body = CASE
                              WHEN pf.reply_body IS NOT NULL AND ${portalFbReplyMatch}
                                THEN COALESCE(
                                  NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pf.reply_body'), REDACTED_MARK)}, ${PROJECT_PORTAL_FEEDBACK_BODY_MAX}::int)), ''),
                                  ${REDACTED_MARK}
                                )
                              ELSE pf.reply_body
                            END,
               resolution_note = CASE
                                   WHEN pf.resolution_note IS NOT NULL AND ${portalFbResolutionNoteMatch}
                                     THEN COALESCE(
                                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pf.resolution_note'), REDACTED_MARK)}, ${PROJECT_PORTAL_FEEDBACK_RESOLUTION_NOTE_MAX}::int)), ''),
                                       ${REDACTED_MARK}
                                     )
                                   ELSE pf.resolution_note
                                 END
          FROM ludy_projects.portal_feedback o
         WHERE o.org_id = pf.org_id AND o.id = pf.id AND pf.org_id = ${ctx.orgId}::uuid
           AND (${portalFbAuthorMatch}
             OR (pf.body IS NOT NULL AND coalesce(${portalFbBodyMatch}, false))
             OR (pf.reply_body IS NOT NULL AND coalesce(${portalFbReplyMatch}, false))
             OR (pf.resolution_note IS NOT NULL AND coalesce(${portalFbResolutionNoteMatch}, false)))
         RETURNING ${freeTextMatch(probe, sql.ref('o.author_name'))} AS author_name,
                   (o.body IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.body'))}, false)) AS body,
                   (o.reply_body IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.reply_body'))}, false)) AS reply_body,
                   (o.resolution_note IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.resolution_note'))}, false)) AS resolution_note`.execute(ctx.trx);
      add('ludy_projects.portal_feedback.author_name', portalFeedbackRows.filter((r) => r.author_name).length);
      add('ludy_projects.portal_feedback.body', portalFeedbackRows.filter((r) => r.body).length);
      add('ludy_projects.portal_feedback.reply_body', portalFeedbackRows.filter((r) => r.reply_body).length);
      add('ludy_projects.portal_feedback.resolution_note', portalFeedbackRows.filter((r) => r.resolution_note).length);

      const portalUpdateTitleMatch = freeTextMatch(probe, sql.ref('pu.title'));
      const portalUpdateBodyMatch = freeTextMatch(probe, sql.ref('pu.body_md'));
      const { rows: portalUpdateRows } = await sql<{ title: boolean; body_md: boolean }>`
        UPDATE ludy_projects.portal_update pu
           SET title = CASE
                         WHEN ${portalUpdateTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pu.title'), REDACTED_MARK)}, ${PROJECT_PORTAL_UPDATE_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pu.title
                       END,
               body_md = CASE
                           WHEN ${portalUpdateBodyMatch}
                             THEN COALESCE(
                               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pu.body_md'), REDACTED_MARK)}, ${PROJECT_PORTAL_UPDATE_BODY_MAX}::int)), ''),
                               ${REDACTED_MARK}
                             )
                           ELSE pu.body_md
                         END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_update o
         WHERE o.org_id = pu.org_id AND o.id = pu.id AND pu.org_id = ${ctx.orgId}::uuid
           AND (${portalUpdateTitleMatch} OR ${portalUpdateBodyMatch})
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   ${freeTextMatch(probe, sql.ref('o.body_md'))} AS body_md`.execute(ctx.trx);
      add('ludy_projects.portal_update.title', portalUpdateRows.filter((r) => r.title).length);
      add('ludy_projects.portal_update.body_md', portalUpdateRows.filter((r) => r.body_md).length);

      // Client portal tasks and links (#5893, ADR-0062) BEFORE projects: preserves child-before-parent lock order.
      const portalTaskTitleMatch = freeTextMatch(probe, sql.ref('pt.client_title'));
      const portalTaskSummaryMatch = freeTextMatch(probe, sql.ref('pt.client_summary'));
      const { rows: portalTasks } = await sql<{ client_title: boolean; client_summary: boolean }>`
        UPDATE ludy_projects.portal_task pt
           SET client_title = CASE
                                WHEN pt.client_title IS NOT NULL AND ${portalTaskTitleMatch}
                                  THEN COALESCE(
                                    NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pt.client_title'), REDACTED_MARK)}, ${PROJECT_PORTAL_TASK_TITLE_MAX}::int)), ''),
                                    ${REDACTED_MARK}
                                  )
                                ELSE pt.client_title
                              END,
               client_summary = CASE
                                  WHEN pt.client_summary IS NOT NULL AND ${portalTaskSummaryMatch}
                                    THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pt.client_summary'), REDACTED_MARK)}, ${PROJECT_PORTAL_TASK_SUMMARY_MAX}::int)
                                  ELSE pt.client_summary
                                END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_task o
         WHERE o.org_id = pt.org_id AND o.id = pt.id AND pt.org_id = ${ctx.orgId}::uuid
           AND ((pt.client_title IS NOT NULL AND coalesce(${portalTaskTitleMatch}, false))
             OR (pt.client_summary IS NOT NULL AND coalesce(${portalTaskSummaryMatch}, false)))
         RETURNING (o.client_title IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.client_title'))}, false)) AS client_title,
                   (o.client_summary IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.client_summary'))}, false)) AS client_summary`.execute(ctx.trx);
      add('ludy_projects.portal_task.client_title', portalTasks.filter((r) => r.client_title).length);
      add('ludy_projects.portal_task.client_summary', portalTasks.filter((r) => r.client_summary).length);

      const portalLinkLabelMatch = freeTextMatch(probe, sql.ref('pl.label'));
      const portalLinkBrandNameMatch = freeTextMatch(probe, sql.ref('pl.brand_name'));
      const { rows: portalLinks } = await sql<{ label: boolean; brand_name: boolean }>`
        UPDATE ludy_projects.portal_link pl
           SET label = CASE
                         WHEN ${portalLinkLabelMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pl.label'), REDACTED_MARK)}, ${PROJECT_PORTAL_LABEL_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE pl.label
                       END,
               brand_name = CASE
                              WHEN pl.brand_name IS NOT NULL AND ${portalLinkBrandNameMatch}
                                THEN COALESCE(
                                  NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pl.brand_name'), REDACTED_MARK)}, ${PROJECT_PORTAL_BRAND_NAME_MAX}::int)), ''),
                                  ${REDACTED_MARK}
                                )
                              ELSE pl.brand_name
                            END,
               updated_at = ${ctx.now}
          FROM ludy_projects.portal_link o
         WHERE o.org_id = pl.org_id AND o.id = pl.id AND pl.org_id = ${ctx.orgId}::uuid
           AND (${portalLinkLabelMatch}
             OR (pl.brand_name IS NOT NULL AND coalesce(${portalLinkBrandNameMatch}, false)))
         RETURNING ${freeTextMatch(probe, sql.ref('o.label'))} AS label,
                   (o.brand_name IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.brand_name'))}, false)) AS brand_name`.execute(ctx.trx);
      add('ludy_projects.portal_link.label', portalLinks.filter((r) => r.label).length);
      add('ludy_projects.portal_link.brand_name', portalLinks.filter((r) => r.brand_name).length);

      const intakeTitleMatch = freeTextMatch(probe, sql.ref('pif.title'));
      const intakeDescMatch = freeTextMatch(probe, sql.ref('pif.description'));
      const intakeCustomQuestionsMatch = projectIntakeCustomQuestionsMatch(probe, sql.ref('pif.custom_questions'));
      const { rows: intakeForms } = await sql<{ title: boolean; description: boolean; custom_questions: boolean }>`
        UPDATE ludy_projects.project_intake_form pif
           SET title = CASE
                         WHEN ${intakeTitleMatch} THEN COALESCE(
                           NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pif.title'), REDACTED_MARK)}, 120)), ''),
                           ${REDACTED_MARK}
                         )
                         ELSE pif.title
                       END,
               description = CASE
                               WHEN pif.description IS NOT NULL AND ${intakeDescMatch} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pif.description'), REDACTED_MARK)}, 2000)
                               ELSE pif.description
                             END,
               custom_questions = CASE
                                    WHEN ${intakeCustomQuestionsMatch}
                                      THEN ${projectIntakeCustomQuestionsRedact(probe, sql.ref('pif.custom_questions'), REDACTED_MARK)}
                                    ELSE pif.custom_questions
                                  END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_intake_form o
         WHERE o.org_id = pif.org_id AND o.id = pif.id AND pif.org_id = ${ctx.orgId}::uuid
           AND (
             ${intakeTitleMatch}
             OR (pif.description IS NOT NULL AND COALESCE(${intakeDescMatch}, false))
             OR COALESCE(${intakeCustomQuestionsMatch}, false)
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.description IS NOT NULL AND COALESCE(${freeTextMatch(probe, sql.ref('o.description'))}, false)) AS description,
                   COALESCE(${projectIntakeCustomQuestionsMatch(probe, sql.ref('o.custom_questions'))}, false) AS custom_questions`.execute(ctx.trx);
      add('ludy_projects.project_intake_form.title', intakeForms.filter((r) => r.title).length);
      add('ludy_projects.project_intake_form.description', intakeForms.filter((r) => r.description).length);
      add('ludy_projects.project_intake_form.custom_questions', intakeForms.filter((r) => r.custom_questions).length);

      // SOP playbook runs (#10092) lock before sop_playbook and project so child-before-parent ordering matches sopPlaybookRunNow.
      const sopPlaybookRunKeyMatch = freeTextMatch(probe, sql.ref('spr.run_key'));
      const { rows: sopPlaybookRuns } = await sql<{ id: string }>`
        UPDATE ludy_projects.sop_playbook_run spr
           SET run_key = pg_catalog.left(${REDACTED_MARK} || ':' || spr.id::text, ${SOP_PLAYBOOK_RUN_KEY_MAX}::int)
         WHERE spr.org_id = ${ctx.orgId}::uuid
           AND ${sopPlaybookRunKeyMatch}
           AND spr.run_key IS DISTINCT FROM pg_catalog.left(${REDACTED_MARK} || ':' || spr.id::text, ${SOP_PLAYBOOK_RUN_KEY_MAX}::int)
         RETURNING spr.id`.execute(ctx.trx);
      add('ludy_projects.sop_playbook_run.run_key', sopPlaybookRuns.length);

      // SOP playbooks (#10092) lock before ludy_projects.project so child-before-parent ordering matches sopPlaybookUpdate/runNow.
      const sopPlaybookNameMatch = freeTextMatch(probe, sql.ref('sp.name'));
      const sopPlaybookStepsMatchExpr = sopPlaybookStepsMatch(probe, sql.ref('sp.steps'));
      const sopPlaybookScheduleConfigMatchExpr = sopPlaybookScheduleConfigMatch(probe, sql.ref('sp.schedule_config'));
      const { rows: sopPlaybooks } = await sql<{ name: boolean; steps: boolean; schedule_config: boolean }>`
        UPDATE ludy_projects.sop_playbook sp
           SET name = CASE
                        WHEN ${sopPlaybookNameMatch}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('sp.name'), REDACTED_MARK)}, ${SOP_PLAYBOOK_NAME_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE sp.name
                      END,
               steps = CASE
                         WHEN ${sopPlaybookStepsMatchExpr}
                           THEN ${sopPlaybookStepsRedact(probe, sql.ref('sp.steps'), REDACTED_MARK)}
                         ELSE sp.steps
                       END,
               schedule_config = CASE
                                   WHEN ${sopPlaybookScheduleConfigMatchExpr}
                                     THEN ${sopPlaybookScheduleConfigRedact(probe, sql.ref('sp.schedule_config'), REDACTED_MARK)}
                                   ELSE sp.schedule_config
                                 END,
               updated_at = ${ctx.now}
          FROM ludy_projects.sop_playbook o
         WHERE o.org_id = sp.org_id AND o.id = sp.id AND sp.org_id = ${ctx.orgId}::uuid
           AND (${sopPlaybookNameMatch} OR ${sopPlaybookStepsMatchExpr} OR ${sopPlaybookScheduleConfigMatchExpr})
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name,
                   ${sopPlaybookStepsMatch(probe, sql.ref('o.steps'))} AS steps,
                   ${sopPlaybookScheduleConfigMatch(probe, sql.ref('o.schedule_config'))} AS schedule_config`.execute(ctx.trx);
      add('ludy_projects.sop_playbook.name', sopPlaybooks.filter((r) => r.name).length);
      add('ludy_projects.sop_playbook.steps', sopPlaybooks.filter((r) => r.steps).length);
      add('ludy_projects.sop_playbook.schedule_config', sopPlaybooks.filter((r) => r.schedule_config).length);

      // Projects and project templates that quote the person (#2591, #2607): replace mentions in name, description, and template_tasks, bounded to column limits.
      const projectName = freeTextMatch(probe, sql.ref('p.name'));
      const projectDescription = freeTextMatch(probe, sql.ref('p.description'));
      const projectTemplateTasks = templateTasksMatch(probe, sql.ref('p.template_tasks'));
      const { rows: projects } = await sql<{ name: boolean; description: boolean; template_tasks: boolean }>`
        UPDATE ludy_projects.project p
           SET name = CASE
                        WHEN ${projectName}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('p.name'), REDACTED_MARK)}, ${PROJECT_NAME_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE p.name
                      END,
               description = CASE WHEN ${projectDescription} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('p.description'), REDACTED_MARK)}, ${PROJECT_DESCRIPTION_MAX}::int)
                                  ELSE p.description END,
               template_tasks = CASE WHEN ${projectTemplateTasks} THEN ${templateTasksRedact(probe, sql.ref('p.template_tasks'), REDACTED_MARK)}
                                     ELSE p.template_tasks END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project o
         WHERE o.org_id = p.org_id AND o.id = p.id AND p.org_id = ${ctx.orgId}::uuid AND (${projectName} OR coalesce(${projectDescription}, false) OR ${projectTemplateTasks})
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name, coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false) AS description, ${templateTasksMatch(probe, sql.ref('o.template_tasks'))} AS template_tasks`.execute(ctx.trx);
      add('ludy_projects.project.name', projects.filter((p) => p.name).length);
      add('ludy_projects.project.description', projects.filter((p) => p.description).length);
      add('ludy_projects.project.template_tasks', projects.filter((p) => p.template_tasks).length);

      // Project custom board columns that quote the person (#2605): replace mentions in name, bounded to column limit.
      const projectColumnName = freeTextMatch(probe, sql.ref('pc.name'));
      const { rows: projectColumns } = await sql<{ name: boolean }>`
        UPDATE ludy_projects.project_column pc
           SET name = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pc.name'), REDACTED_MARK)}, ${PROJECT_COLUMN_NAME_MAX}::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
          FROM ludy_projects.project_column o
         WHERE o.org_id = pc.org_id AND o.id = pc.id AND pc.org_id = ${ctx.orgId}::uuid AND ${projectColumnName}
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name`.execute(ctx.trx);
      add('ludy_projects.project_column.name', projectColumns.filter((c) => c.name).length);

      // Project labels and milestones (#6339, ADR-0064): replace mentions bounded to column limits while preserving per-project lowercase name uniqueness.
      const labelNameMatch = freeTextMatch(probe, sql.ref('pl.name'));
      const labelDescriptionMatch = freeTextMatch(probe, sql.ref('pl.description'));
      const { rows: projectLabels } = await sql<{ name: boolean; description: boolean }>`
        WITH matched AS (
          SELECT pl.org_id,
                 pl.id,
                 pl.project_id,
                 ${labelNameMatch} AS name_matched,
                 coalesce(${labelDescriptionMatch}, false) AS description_matched,
                 CASE
                   WHEN ${labelNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pl.name'), REDACTED_MARK)}, ${PROJECT_LABEL_NAME_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pl.name
                 END AS base_name,
                 CASE
                   WHEN pl.description IS NOT NULL AND ${labelDescriptionMatch}
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pl.description'), REDACTED_MARK)}, ${PROJECT_LABEL_DESCRIPTION_MAX}::int)
                   ELSE pl.description
                 END AS next_description
            FROM ludy_projects.project_label pl
           WHERE pl.org_id = ${ctx.orgId}::uuid
             AND (${labelNameMatch} OR coalesce(${labelDescriptionMatch}, false))
        ),
        deduped AS (
          SELECT m.org_id,
                 m.id,
                 m.name_matched,
                 m.description_matched,
                 m.next_description,
                 CASE
                   WHEN m.name_matched AND (
                     EXISTS (
                       SELECT 1
                         FROM ludy_projects.project_label ex
                        WHERE ex.org_id = m.org_id
                          AND ex.project_id = m.project_id
                          AND ex.id <> m.id
                          AND NOT EXISTS (
                            SELECT 1
                              FROM matched m2
                             WHERE m2.org_id = ex.org_id
                               AND m2.id = ex.id
                               AND m2.name_matched
                          )
                          AND pg_catalog.lower(ex.name) = pg_catalog.lower(m.base_name)
                     )
                     OR pg_catalog.row_number() OVER (
                       PARTITION BY m.org_id, m.project_id, pg_catalog.lower(m.base_name), m.name_matched
                       ORDER BY m.id
                     ) > 1
                   )
                     THEN pg_catalog.btrim(pg_catalog.left(m.base_name, ${PROJECT_LABEL_NAME_MAX - 9}::int)) || ' ' || pg_catalog.right(m.id::text, 8)
                   ELSE m.base_name
                 END AS final_name
            FROM matched m
        )
        UPDATE ludy_projects.project_label pl
           SET name = d.final_name,
               description = d.next_description
          FROM deduped d
         WHERE pl.org_id = d.org_id
           AND pl.id = d.id
         RETURNING d.name_matched AS name, d.description_matched AS description`.execute(ctx.trx);
      add('ludy_projects.project_label.name', projectLabels.filter((l) => l.name).length);
      add('ludy_projects.project_label.description', projectLabels.filter((l) => l.description).length);

      const milestoneNameMatch = freeTextMatch(probe, sql.ref('pm.name'));
      const milestoneDescriptionMatch = freeTextMatch(probe, sql.ref('pm.description'));
      const milestoneInvoiceRefMatch = freeTextMatch(probe, sql.ref('pm.invoice_ref'));
      const { rows: projectMilestones } = await sql<{ name: boolean; description: boolean; invoice_ref: boolean }>`
        WITH matched AS (
          SELECT pm.org_id,
                 pm.id,
                 pm.project_id,
                 pm.status,
                 ${milestoneNameMatch} AS name_matched,
                 coalesce(${milestoneDescriptionMatch}, false) AS description_matched,
                 coalesce(${milestoneInvoiceRefMatch}, false) AS invoice_ref_matched,
                 CASE
                   WHEN ${milestoneNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pm.name'), REDACTED_MARK)}, ${PROJECT_MILESTONE_NAME_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pm.name
                 END AS base_name,
                 CASE
                   WHEN pm.description IS NOT NULL AND ${milestoneDescriptionMatch}
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pm.description'), REDACTED_MARK)}, ${PROJECT_MILESTONE_DESCRIPTION_MAX}::int)
                   ELSE pm.description
                 END AS next_description,
                 CASE
                   WHEN pm.invoice_ref IS NOT NULL AND ${milestoneInvoiceRefMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pm.invoice_ref'), REDACTED_MARK)}, ${PROJECT_MILESTONE_INVOICE_REF_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pm.invoice_ref
                 END AS next_invoice_ref
            FROM ludy_projects.project_milestone pm
           WHERE pm.org_id = ${ctx.orgId}::uuid
             AND (${milestoneNameMatch} OR coalesce(${milestoneDescriptionMatch}, false) OR coalesce(${milestoneInvoiceRefMatch}, false))
        ),
        deduped AS (
          SELECT m.org_id,
                 m.id,
                 m.name_matched,
                 m.description_matched,
                 m.invoice_ref_matched,
                 m.next_description,
                 m.next_invoice_ref,
                 CASE
                   WHEN m.name_matched AND m.status <> 'archived' AND (
                     EXISTS (
                       SELECT 1
                         FROM ludy_projects.project_milestone ex
                        WHERE ex.org_id = m.org_id
                          AND ex.project_id = m.project_id
                          AND ex.status <> 'archived'
                          AND ex.id <> m.id
                          AND NOT EXISTS (
                            SELECT 1
                              FROM matched m2
                             WHERE m2.org_id = ex.org_id
                               AND m2.id = ex.id
                               AND m2.name_matched
                          )
                          AND pg_catalog.lower(ex.name) = pg_catalog.lower(m.base_name)
                     )
                     OR pg_catalog.row_number() OVER (
                       PARTITION BY m.org_id, m.project_id, pg_catalog.lower(m.base_name), (m.status <> 'archived'), m.name_matched
                       ORDER BY m.id
                     ) > 1
                   )
                     THEN pg_catalog.btrim(pg_catalog.left(m.base_name, ${PROJECT_MILESTONE_NAME_MAX - 9}::int)) || ' ' || pg_catalog.right(m.id::text, 8)
                   ELSE m.base_name
                 END AS final_name
            FROM matched m
        )
        UPDATE ludy_projects.project_milestone pm
           SET name = d.final_name,
               description = d.next_description,
               invoice_ref = d.next_invoice_ref,
               updated_at = ${ctx.now}
          FROM deduped d
         WHERE pm.org_id = d.org_id
           AND pm.id = d.id
         RETURNING d.name_matched AS name, d.description_matched AS description, d.invoice_ref_matched AS invoice_ref`.execute(ctx.trx);
      add('ludy_projects.project_milestone.name', projectMilestones.filter((m) => m.name).length);
      add('ludy_projects.project_milestone.description', projectMilestones.filter((m) => m.description).length);
      add('ludy_projects.project_milestone.invoice_ref', projectMilestones.filter((m) => m.invoice_ref).length);

      const goalTitleMatch = freeTextMatch(probe, sql.ref('pg.title'));
      const goalDescriptionMatch = freeTextMatch(probe, sql.ref('pg.description'));
      const goalCheckinNoteMatch = freeTextMatch(probe, sql.ref('pg.last_checkin_note'));
      const { rows: projectGoals } = await sql<{ title: boolean; description: boolean; last_checkin_note: boolean }>`
        WITH matched AS (
          SELECT pg.org_id,
                 pg.id,
                 ${goalTitleMatch} AS title_matched,
                 coalesce(${goalDescriptionMatch}, false) AS description_matched,
                 coalesce(${goalCheckinNoteMatch}, false) AS checkin_note_matched,
                 CASE
                   WHEN ${goalTitleMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pg.title'), REDACTED_MARK)}, ${PROJECT_GOAL_TITLE_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pg.title
                 END AS next_title,
                 CASE
                   WHEN pg.description IS NOT NULL AND ${goalDescriptionMatch}
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pg.description'), REDACTED_MARK)}, ${PROJECT_GOAL_DESCRIPTION_MAX}::int)
                   ELSE pg.description
                 END AS next_description,
                 CASE
                   WHEN pg.last_checkin_note IS NOT NULL AND ${goalCheckinNoteMatch}
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pg.last_checkin_note'), REDACTED_MARK)}, ${PROJECT_GOAL_CHECKIN_NOTE_MAX}::int)
                   ELSE pg.last_checkin_note
                 END AS next_last_checkin_note
            FROM ludy_projects.project_goal pg
           WHERE pg.org_id = ${ctx.orgId}::uuid
             AND (${goalTitleMatch} OR coalesce(${goalDescriptionMatch}, false) OR coalesce(${goalCheckinNoteMatch}, false))
        )
        UPDATE ludy_projects.project_goal pg
           SET title = m.next_title,
               description = m.next_description,
               last_checkin_note = m.next_last_checkin_note,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE pg.org_id = m.org_id
           AND pg.id = m.id
         RETURNING m.title_matched AS title, m.description_matched AS description, m.checkin_note_matched AS last_checkin_note`.execute(ctx.trx);
      add('ludy_projects.project_goal.title', projectGoals.filter((g) => g.title).length);
      add('ludy_projects.project_goal.description', projectGoals.filter((g) => g.description).length);
      add('ludy_projects.project_goal.last_checkin_note', projectGoals.filter((g) => g.last_checkin_note).length);

      const { rows: anyProjectSavedView } = await sql<{ id: string }>`
        SELECT psv.id
          FROM ludy_projects.project_saved_view psv
         WHERE psv.org_id = ${ctx.orgId}::uuid
         LIMIT 1`.execute(ctx.trx);
      let projectSavedViews: Array<{ name: boolean; filters: boolean }> = [];
      if (anyProjectSavedView.length > 0) {
        const savedViewNameMatch = freeTextMatch(probe, sql.ref('psv.name'));
        const savedViewFiltersMatch = projectSavedViewFiltersMatch(probe, sql.ref('psv.filters'));
        const { rows: matchedSavedViewRows } = await sql<{ id: string }>`
          SELECT psv.id
            FROM ludy_projects.project_saved_view psv
           WHERE psv.org_id = ${ctx.orgId}::uuid
             AND (${savedViewNameMatch} OR coalesce(${savedViewFiltersMatch}, false))`.execute(ctx.trx);
        if (matchedSavedViewRows.length > 0) {
          const matchedIds = matchedSavedViewRows.map((r) => r.id);
          const { rows } = await sql<{ name: boolean; filters: boolean }>`
            WITH matched AS (
              SELECT psv.org_id,
                     psv.id,
                     psv.project_id,
                     psv.user_id,
                     ${savedViewNameMatch} AS name_matched,
                     coalesce(${savedViewFiltersMatch}, false) AS filters_matched,
                     CASE
                       WHEN ${savedViewNameMatch}
                         THEN COALESCE(
                           NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('psv.name'), REDACTED_MARK)}, ${PROJECT_SAVED_VIEW_NAME_MAX}::int)), ''),
                           ${REDACTED_MARK}
                         )
                       ELSE psv.name
                     END AS base_name,
                     CASE
                       WHEN coalesce(${savedViewFiltersMatch}, false)
                         THEN ${projectSavedViewFiltersRedact(probe, sql.ref('psv.filters'), REDACTED_MARK)}
                       ELSE psv.filters
                     END AS next_filters
                FROM ludy_projects.project_saved_view psv
               WHERE psv.org_id = ${ctx.orgId}::uuid
                 AND psv.id = ANY(${matchedIds}::uuid[])
            ),
            deduped AS (
              SELECT m.org_id,
                     m.id,
                     m.name_matched,
                     m.filters_matched,
                     m.next_filters,
                     CASE
                       WHEN m.name_matched AND (
                         EXISTS (
                           SELECT 1
                             FROM ludy_projects.project_saved_view ex
                            WHERE ex.org_id = m.org_id
                              AND ex.project_id = m.project_id
                              AND ex.user_id = m.user_id
                              AND ex.id <> m.id
                              AND NOT EXISTS (
                                SELECT 1
                                  FROM matched m2
                                 WHERE m2.org_id = ex.org_id
                                   AND m2.id = ex.id
                                   AND m2.name_matched
                              )
                              AND pg_catalog.lower(ex.name) = pg_catalog.lower(m.base_name)
                         )
                         OR pg_catalog.row_number() OVER (
                           PARTITION BY m.org_id, m.project_id, m.user_id, pg_catalog.lower(m.base_name), m.name_matched
                           ORDER BY m.id
                         ) > 1
                       )
                         THEN pg_catalog.btrim(pg_catalog.left(m.base_name, ${PROJECT_SAVED_VIEW_NAME_MAX - 9}::int)) || ' ' || pg_catalog.right(m.id::text, 8)
                       ELSE m.base_name
                     END AS final_name
                FROM matched m
            )
            UPDATE ludy_projects.project_saved_view psv
               SET name = d.final_name,
                   filters = d.next_filters,
                   updated_at = ${ctx.now}
              FROM deduped d
             WHERE psv.org_id = d.org_id
               AND psv.id = d.id
             RETURNING d.name_matched AS name, d.filters_matched AS filters`.execute(ctx.trx);
          projectSavedViews = rows;
        }
      }
      add('ludy_projects.project_saved_view.name', projectSavedViews.filter((v) => v.name).length);
      add('ludy_projects.project_saved_view.filters', projectSavedViews.filter((v) => v.filters).length);

      const customFieldNameMatch = freeTextMatch(probe, sql.ref('pcf.name'));
      const customFieldOptionsMatch = projectCustomFieldOptionsMatch(probe, sql.ref('pcf.options'));
      const { rows: customFields } = await sql<{ name: boolean; options: boolean }>`
        WITH matched AS (
          SELECT pcf.org_id,
                 pcf.id,
                 pcf.project_id,
                 pcf.archived_at,
                 ${customFieldNameMatch} AS name_matched,
                 (pcf.options IS NOT NULL AND coalesce(${customFieldOptionsMatch}, false)) AS options_matched,
                 CASE
                   WHEN ${customFieldNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pcf.name'), REDACTED_MARK)}, ${PROJECT_CUSTOM_FIELD_NAME_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pcf.name
                 END AS base_name,
                 CASE
                   WHEN pcf.options IS NOT NULL AND coalesce(${customFieldOptionsMatch}, false)
                     THEN ${projectCustomFieldOptionsRedact(probe, sql.ref('pcf.options'), REDACTED_MARK)}
                   ELSE pcf.options
                 END AS next_options
            FROM ludy_projects.project_custom_field pcf
           WHERE pcf.org_id = ${ctx.orgId}::uuid
             AND (${customFieldNameMatch} OR (pcf.options IS NOT NULL AND coalesce(${customFieldOptionsMatch}, false)))
        ),
        deduped AS (
          SELECT m.org_id,
                 m.id,
                 m.name_matched,
                 m.options_matched,
                 m.next_options,
                 CASE
                   WHEN m.name_matched AND m.archived_at IS NULL AND (
                     EXISTS (
                       SELECT 1
                         FROM ludy_projects.project_custom_field ex
                        WHERE ex.org_id = m.org_id
                          AND ex.project_id = m.project_id
                          AND ex.archived_at IS NULL
                          AND ex.id <> m.id
                          AND NOT EXISTS (
                            SELECT 1
                              FROM matched m2
                             WHERE m2.org_id = ex.org_id
                               AND m2.id = ex.id
                               AND m2.name_matched
                          )
                          AND pg_catalog.lower(ex.name) = pg_catalog.lower(m.base_name)
                     )
                     OR pg_catalog.row_number() OVER (
                       PARTITION BY m.org_id, m.project_id, pg_catalog.lower(m.base_name), m.name_matched, (m.archived_at IS NULL)
                       ORDER BY m.id
                     ) > 1
                   )
                     THEN pg_catalog.btrim(pg_catalog.left(m.base_name, ${PROJECT_CUSTOM_FIELD_NAME_MAX - 9}::int)) || ' ' || pg_catalog.right(m.id::text, 8)
                   ELSE m.base_name
                 END AS final_name
            FROM matched m
        )
        UPDATE ludy_projects.project_custom_field pcf
           SET name = d.final_name,
               options = d.next_options,
               updated_at = ${ctx.now}
          FROM deduped d
         WHERE pcf.org_id = d.org_id
           AND pcf.id = d.id
         RETURNING d.name_matched AS name, d.options_matched AS options`.execute(ctx.trx);
      add('ludy_projects.project_custom_field.name', customFields.filter((f) => f.name).length);
      add('ludy_projects.project_custom_field.options', customFields.filter((f) => f.options).length);

      const customFieldValueMatch = freeTextMatch(probe, sql.ref('ptfv.text_value'));
      const { rows: customFieldValues } = await sql<{ id: string }>`
        UPDATE ludy_projects.project_task_field_value ptfv
           SET text_value = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ptfv.text_value'), REDACTED_MARK)}, ${PROJECT_CUSTOM_FIELD_TEXT_MAX}::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
         WHERE ptfv.org_id = ${ctx.orgId}::uuid
           AND ptfv.text_value IS NOT NULL
           AND ${customFieldValueMatch}
         RETURNING ptfv.id`.execute(ctx.trx);
      add('ludy_projects.project_task_field_value.text_value', customFieldValues.length);

      const metaFieldLabelMatch = freeTextMatch(probe, sql.ref('pmf.label'));
      const metaFieldOptionsMatch = projectCustomFieldOptionsMatch(probe, sql.ref('pmf.options_json'));
      const { rows: metaFields } = await sql<{ label: boolean; options_json: boolean }>`
        WITH matched AS (
          SELECT pmf.org_id,
                 pmf.id,
                 pmf.archived_at,
                 ${metaFieldLabelMatch} AS label_matched,
                 (pmf.options_json IS NOT NULL AND coalesce(${metaFieldOptionsMatch}, false)) AS options_matched,
                 CASE
                   WHEN ${metaFieldLabelMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pmf.label'), REDACTED_MARK)}, ${PROJECT_META_FIELD_LABEL_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pmf.label
                 END AS base_label,
                 CASE
                   WHEN pmf.options_json IS NOT NULL AND coalesce(${metaFieldOptionsMatch}, false)
                     THEN ${projectCustomFieldOptionsRedact(probe, sql.ref('pmf.options_json'), REDACTED_MARK)}
                   ELSE pmf.options_json
                 END AS next_options
            FROM ludy_projects.project_meta_field pmf
           WHERE pmf.org_id = ${ctx.orgId}::uuid
             AND (${metaFieldLabelMatch} OR (pmf.options_json IS NOT NULL AND coalesce(${metaFieldOptionsMatch}, false)))
        ),
        deduped AS (
          SELECT m.org_id,
                 m.id,
                 m.label_matched,
                 m.options_matched,
                 m.next_options,
                 CASE
                   WHEN m.label_matched AND m.archived_at IS NULL AND (
                     EXISTS (
                       SELECT 1
                         FROM ludy_projects.project_meta_field ex
                        WHERE ex.org_id = m.org_id
                          AND ex.archived_at IS NULL
                          AND ex.id <> m.id
                          AND NOT EXISTS (
                            SELECT 1
                              FROM matched m2
                             WHERE m2.org_id = ex.org_id
                               AND m2.id = ex.id
                               AND m2.label_matched
                          )
                          AND pg_catalog.lower(ex.label) = pg_catalog.lower(m.base_label)
                     )
                     OR pg_catalog.row_number() OVER (
                       PARTITION BY m.org_id, pg_catalog.lower(m.base_label), m.label_matched, (m.archived_at IS NULL)
                       ORDER BY m.id
                     ) > 1
                   )
                     THEN pg_catalog.btrim(pg_catalog.left(m.base_label, ${PROJECT_META_FIELD_LABEL_MAX - 9}::int)) || ' ' || pg_catalog.right(m.id::text, 8)
                   ELSE m.base_label
                 END AS final_label
            FROM matched m
        )
        UPDATE ludy_projects.project_meta_field pmf
           SET label = d.final_label,
               options_json = d.next_options,
               updated_at = ${ctx.now}
          FROM deduped d
         WHERE pmf.org_id = d.org_id
           AND pmf.id = d.id
         RETURNING d.label_matched AS label, d.options_matched AS options_json`.execute(ctx.trx);
      add('ludy_projects.project_meta_field.label', metaFields.filter((f) => f.label).length);
      add('ludy_projects.project_meta_field.options_json', metaFields.filter((f) => f.options_json).length);

      const metaFieldValueMatch = freeTextMatch(probe, sql.ref('pmfv.value_text'));
      const { rows: metaFieldValues } = await sql<{ id: string }>`
        UPDATE ludy_projects.project_meta_field_value pmfv
           SET value_text = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pmfv.value_text'), REDACTED_MARK)}, ${PROJECT_META_FIELD_TEXT_MAX}::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_by = NULL,
               updated_at = ${ctx.now}
         WHERE pmfv.org_id = ${ctx.orgId}::uuid
           AND pmfv.value_text IS NOT NULL
           AND ${metaFieldValueMatch}
         RETURNING pmfv.id`.execute(ctx.trx);
      add('ludy_projects.project_meta_field_value.value_text', metaFieldValues.length);

      const commsChannelNameMatch = freeTextMatch(probe, sql.ref('pcc.name'));
      const commsChannelDescMatch = freeTextMatch(probe, sql.ref('pcc.description'));
      const { rows: commsChannels } = await sql<{
        id: string;
        next_name: string;
        next_desc: string;
        name: boolean;
        description: boolean;
      }>`
        WITH matched AS (
          SELECT pcc.org_id,
                 pcc.id,
                 ${commsChannelNameMatch} AS name_matched,
                 (pcc.description <> '' AND coalesce(${commsChannelDescMatch}, false)) AS desc_matched,
                 CASE
                   WHEN ${commsChannelNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pcc.name'), REDACTED_MARK)}, 80)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pcc.name
                 END AS next_name,
                 CASE
                   WHEN pcc.description <> '' AND coalesce(${commsChannelDescMatch}, false)
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pcc.description'), REDACTED_MARK)}, 500)
                   ELSE pcc.description
                 END AS next_desc
            FROM ludy_projects.project_comms_channel pcc
           WHERE pcc.org_id = ${ctx.orgId}::uuid
             AND (${commsChannelNameMatch} OR (pcc.description <> '' AND coalesce(${commsChannelDescMatch}, false)))
        )
        UPDATE ludy_projects.project_comms_channel pcc
           SET name = m.next_name,
               description = m.next_desc,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE pcc.org_id = m.org_id
           AND pcc.id = m.id
         RETURNING pcc.id, pcc.name AS next_name, pcc.description AS next_desc, m.name_matched AS name, m.desc_matched AS description`.execute(ctx.trx);
      add('ludy_projects.project_comms_channel.name', commsChannels.filter((c) => c.name).length);
      add('ludy_projects.project_comms_channel.description', commsChannels.filter((c) => c.description).length);

      const commsThreadTitleMatch = freeTextMatch(probe, sql.ref('pct.title'));
      const { rows: commsThreads } = await sql<{
        id: string;
        next_title: string;
        linked_task_id: string | null;
      }>`
        UPDATE ludy_projects.project_comms_thread pct
           SET title = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pct.title'), REDACTED_MARK)}, 200)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
         WHERE pct.org_id = ${ctx.orgId}::uuid
           AND ${commsThreadTitleMatch}
         RETURNING pct.id, pct.title AS next_title, pct.linked_task_id`.execute(ctx.trx);
      add('ludy_projects.project_comms_thread.title', commsThreads.length);

      // Pending unpublished scheduled Project Comms drafts across all org authors (#8340): deleted via owner-only definer
      // inside !shortNumber so 8-9 digit probes respect SHORT_NUMBER_COLUMNS, while remaining callable when Projects is off.
      const { rows: commsScheduledErased } = await sql<{
        summary: { messages?: number; attachments?: number; message_ids?: unknown };
      }>`
        SELECT ludy_projects.personal_data_erase_comms_scheduled(${probe.kind}, ${probeValue(probe)}) AS summary`.execute(ctx.trx);
      const commsScheduledSummary = commsScheduledErased[0]?.summary;
      const commsScheduledMessageIds = Array.isArray(commsScheduledSummary?.message_ids)
        ? commsScheduledSummary.message_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      add('ludy_projects.project_comms_message.body', Number(commsScheduledSummary?.messages ?? 0));
      add('ludy_projects.project_comms_attachment.filename', Number(commsScheduledSummary?.attachments ?? 0));

      const commsMessageBodyMatch = freeTextMatch(probe, sql.ref('pcm.body'));
      const commsMessagePollMatch = projectCommsMessagePollMatch(probe, sql.ref('pcm.poll'));
      const commsMessageCheckinMatch = projectCommsMessageCheckinMatch(probe, sql.ref('pcm.checkin'));
      const { rows: commsMessages } = await sql<{
        id: string;
        next_body: string;
        linked_task_id: string | null;
        body: boolean;
        poll: boolean;
        checkin: boolean;
      }>`
        WITH matched AS (
          SELECT pcm.org_id,
                 pcm.id,
                 (pcm.body <> '' AND coalesce(${commsMessageBodyMatch}, false)) AS body_matched,
                 (pcm.poll IS NOT NULL AND coalesce(${commsMessagePollMatch}, false)) AS poll_matched,
                 (pcm.checkin IS NOT NULL AND coalesce(${commsMessageCheckinMatch}, false)) AS checkin_matched,
                 CASE
                   WHEN pcm.body <> '' AND coalesce(${commsMessageBodyMatch}, false)
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pcm.body'), REDACTED_MARK)}, 10000)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pcm.body
                 END AS next_body,
                 CASE
                   WHEN pcm.poll IS NOT NULL AND coalesce(${commsMessagePollMatch}, false)
                     THEN ${projectCommsMessagePollRedact(probe, sql.ref('pcm.poll'), REDACTED_MARK)}
                   ELSE pcm.poll
                 END AS next_poll,
                 CASE
                   WHEN pcm.checkin IS NOT NULL AND coalesce(${commsMessageCheckinMatch}, false)
                     THEN ${projectCommsMessageCheckinRedact(probe, sql.ref('pcm.checkin'), REDACTED_MARK)}
                   ELSE pcm.checkin
                 END AS next_checkin
            FROM ludy_projects.project_comms_message pcm
           WHERE pcm.org_id = ${ctx.orgId}::uuid
             AND (
               (pcm.body <> '' AND coalesce(${commsMessageBodyMatch}, false))
               OR (pcm.poll IS NOT NULL AND coalesce(${commsMessagePollMatch}, false))
               OR (pcm.checkin IS NOT NULL AND coalesce(${commsMessageCheckinMatch}, false))
             )
        )
        UPDATE ludy_projects.project_comms_message pcm
           SET body = m.next_body,
               poll = m.next_poll,
               checkin = m.next_checkin,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE pcm.org_id = m.org_id
           AND pcm.id = m.id
         RETURNING pcm.id, pcm.body AS next_body, pcm.linked_task_id, m.body_matched AS body, m.poll_matched AS poll, m.checkin_matched AS checkin`.execute(ctx.trx);
      add('ludy_projects.project_comms_message.body', commsMessages.filter((m) => m.body).length);
      add('ludy_projects.project_comms_message.poll', commsMessages.filter((m) => m.poll).length);
      add('ludy_projects.project_comms_message.checkin', commsMessages.filter((m) => m.checkin).length);

      // Lock parent project_comms_message rows in ID order before deleting matching comms attachments (UPDATE is revoked on project_comms_attachment; AFTER DELETE enqueues blob cleanup).
      const { rows: lockedCommsAttMsgs } = await sql<{ id: string }>`
        SELECT pcm.id
          FROM ludy_projects.project_comms_message pcm
         WHERE pcm.org_id = ${ctx.orgId}::uuid
           AND EXISTS (
             SELECT 1
               FROM ludy_projects.project_comms_attachment pca
              WHERE pca.org_id = pcm.org_id
                AND pca.message_id = pcm.id
                AND ${freeTextMatch(probe, sql.ref('pca.filename'))}
           )
         ORDER BY pcm.id ASC
         FOR UPDATE OF pcm`.execute(ctx.trx);
      const lockedCommsMsgIds = lockedCommsAttMsgs.map((r) => r.id);
      const { rows: erasedCommsAttachments } =
        lockedCommsMsgIds.length === 0
          ? { rows: [] as Array<{ id: string }> }
          : await sql<{ id: string }>`
              DELETE FROM ludy_projects.project_comms_attachment pca
               WHERE pca.org_id = ${ctx.orgId}::uuid
                 AND pca.message_id = ANY(${lockedCommsMsgIds}::uuid[])
                 AND ${freeTextMatch(probe, sql.ref('pca.filename'))}
               RETURNING pca.id`.execute(ctx.trx);
      add('ludy_projects.project_comms_attachment.filename', erasedCommsAttachments.length);

      if (
        commsChannels.length > 0 ||
        commsThreads.length > 0 ||
        commsMessages.length > 0 ||
        commsScheduledMessageIds.length > 0
      ) {
        const channelIds = commsChannels.map((c) => c.id);
        const nextChannelNames = commsChannels.map((c) => c.next_name);
        const nextChannelDescriptions = commsChannels.map((c) => c.next_desc);
        const threadIds = commsThreads.map((t) => t.id);
        const nextThreadTitles = commsThreads.map((t) => t.next_title);
        const messageIds = [...commsMessages.map((m) => m.id), ...commsScheduledMessageIds];
        const nextMessageBodies = [
          ...commsMessages.map((m) => m.next_body),
          ...commsScheduledMessageIds.map(() => REDACTED_MARK),
        ];
        await sql`
          SELECT ludy_kernel.idempotency_scrub_personal_data_comms(
            ${channelIds}::text[],
            ${nextChannelNames}::text[],
            ${nextChannelDescriptions}::text[],
            ${threadIds}::text[],
            ${nextThreadTitles}::text[],
            ${messageIds}::text[],
            ${nextMessageBodies}::text[]
          )`.execute(ctx.trx);
      }

      const linkedTaskIds = Array.from(
        new Set(
          [...commsThreads, ...commsMessages]
            .map((r) => r.linked_task_id)
            .filter((id): id is string => id !== null),
        ),
      );
      if (linkedTaskIds.length > 0) {
        // Close the READ COMMITTED race where convert_to_task committed after the earlier ludy_kernel.task
        // pass (#8040): re-check only tasks linked from redacted comms threads/messages without inverting lock order.
        const { rows: followUpTasks } = await sql<{ title: boolean; description: boolean; checklist: boolean }>`
          UPDATE ludy_kernel.task t
             SET title = CASE WHEN ${title} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.title'), REDACTED_MARK)}, 300) ELSE t.title END,
                 description = CASE WHEN ${description} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.description'), REDACTED_MARK)}, 10000)
                                    ELSE t.description END,
                 checklist = CASE WHEN ${checklist}
                                  THEN coalesce((
                                    SELECT pg_catalog.jsonb_agg(
                                      pg_catalog.jsonb_build_object(
                                        'text',
                                        CASE WHEN ${checklistStepMatch} THEN ${checklistStepRedact} ELSE s.step ->> 'text' END,
                                        'done',
                                        (s.step -> 'done')
                                      )
                                      ORDER BY s.ord
                                    )
                                    FROM pg_catalog.jsonb_array_elements(t.checklist) WITH ORDINALITY AS s(step, ord)
                                  ), '[]'::jsonb)
                                  ELSE t.checklist END
            FROM ludy_kernel.task o
           WHERE o.org_id = t.org_id AND o.id = t.id AND t.org_id = ${ctx.orgId}::uuid
             AND t.id = ANY(${linkedTaskIds}::uuid[])
             AND (${title} OR coalesce(${description}, false) OR ${checklist})
           RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                     coalesce(${freeTextMatch(probe, sql.ref('o.description'))}, false) AS description,
                     ${oldChecklist} AS checklist`.execute(ctx.trx);
        add('ludy_kernel.task.title', followUpTasks.filter((t) => t.title).length);
        add('ludy_kernel.task.description', followUpTasks.filter((t) => t.description).length);
        add('ludy_kernel.task.checklist', followUpTasks.filter((t) => t.checklist).length);
      }

      const ruleNameMatch = freeTextMatch(probe, sql.ref('par.name'));
      const ruleDescriptionMatch = freeTextMatch(probe, sql.ref('par.description'));
      const { rows: automationRules } = await sql<{ name: boolean; description: boolean }>`
        WITH matched AS (
          SELECT par.org_id,
                 par.id,
                 ${ruleNameMatch} AS name_matched,
                 (par.description IS NOT NULL AND coalesce(${ruleDescriptionMatch}, false)) AS description_matched,
                 CASE
                   WHEN ${ruleNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('par.name'), REDACTED_MARK)}, ${PROJECT_AUTOMATION_RULE_NAME_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE par.name
                 END AS next_name,
                 CASE
                   WHEN par.description IS NOT NULL AND coalesce(${ruleDescriptionMatch}, false)
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('par.description'), REDACTED_MARK)}, ${PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX}::int)
                   ELSE par.description
                 END AS next_description
            FROM ludy_projects.project_automation_rule par
           WHERE par.org_id = ${ctx.orgId}::uuid
             AND (${ruleNameMatch} OR (par.description IS NOT NULL AND coalesce(${ruleDescriptionMatch}, false)))
        )
        UPDATE ludy_projects.project_automation_rule par
           SET name = m.next_name,
               description = m.next_description,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE par.org_id = m.org_id
           AND par.id = m.id
         RETURNING m.name_matched AS name, m.description_matched AS description`.execute(ctx.trx);
      add('ludy_projects.project_automation_rule.name', automationRules.filter((r) => r.name).length);
      add('ludy_projects.project_automation_rule.description', automationRules.filter((r) => r.description).length);

      const proposalTitleMatch = freeTextMatch(probe, sql.ref('pap.title'));
      const proposalReasonMatch = freeTextMatch(probe, sql.ref('pap.reason'));
      const proposalPayloadMatch = projectSavedViewFiltersMatch(probe, sql.ref('pap.payload'));
      const proposalDecisionNoteMatch = freeTextMatch(probe, sql.ref('pap.decision_note'));
      const { rows: automationProposals } = await sql<{
        title: boolean;
        reason: boolean;
        payload: boolean;
        decision_note: boolean;
      }>`
        WITH matched AS (
          SELECT pap.org_id,
                 pap.id,
                 (pap.title IS NOT NULL AND coalesce(${proposalTitleMatch}, false)) AS title_matched,
                 (pap.reason IS NOT NULL AND coalesce(${proposalReasonMatch}, false)) AS reason_matched,
                 coalesce(${proposalPayloadMatch}, false) AS payload_matched,
                 (pap.decision_note IS NOT NULL AND coalesce(${proposalDecisionNoteMatch}, false)) AS decision_note_matched,
                 CASE
                   WHEN pap.title IS NOT NULL AND coalesce(${proposalTitleMatch}, false)
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pap.title'), REDACTED_MARK)}, ${PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX}::int)
                   ELSE pap.title
                 END AS next_title,
                 CASE
                   WHEN pap.reason IS NOT NULL AND coalesce(${proposalReasonMatch}, false)
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pap.reason'), REDACTED_MARK)}, ${PROJECT_AUTOMATION_REASON_MAX}::int)
                   ELSE pap.reason
                 END AS next_reason,
                 CASE
                   WHEN coalesce(${proposalPayloadMatch}, false)
                     THEN ${projectAutomationProposalPayloadRedact(probe, sql.ref('pap.payload'), REDACTED_MARK)}
                   ELSE pap.payload
                 END AS next_payload,
                 CASE
                   WHEN pap.decision_note IS NOT NULL AND coalesce(${proposalDecisionNoteMatch}, false)
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pap.decision_note'), REDACTED_MARK)}, ${PROJECT_AUTOMATION_DECISION_NOTE_MAX}::int)
                   ELSE pap.decision_note
                 END AS next_decision_note
            FROM ludy_projects.project_automation_proposal pap
           WHERE pap.org_id = ${ctx.orgId}::uuid
             AND (
               (pap.title IS NOT NULL AND coalesce(${proposalTitleMatch}, false))
               OR (pap.reason IS NOT NULL AND coalesce(${proposalReasonMatch}, false))
               OR coalesce(${proposalPayloadMatch}, false)
               OR (pap.decision_note IS NOT NULL AND coalesce(${proposalDecisionNoteMatch}, false))
             )
        )
        UPDATE ludy_projects.project_automation_proposal pap
           SET title = m.next_title,
               reason = m.next_reason,
               payload = m.next_payload,
               decision_note = m.next_decision_note,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE pap.org_id = m.org_id
           AND pap.id = m.id
         RETURNING m.title_matched AS title, m.reason_matched AS reason, m.payload_matched AS payload, m.decision_note_matched AS decision_note`.execute(ctx.trx);
      add('ludy_projects.project_automation_proposal.title', automationProposals.filter((p) => p.title).length);
      add('ludy_projects.project_automation_proposal.reason', automationProposals.filter((p) => p.reason).length);
      add('ludy_projects.project_automation_proposal.payload', automationProposals.filter((p) => p.payload).length);
      add('ludy_projects.project_automation_proposal.decision_note', automationProposals.filter((p) => p.decision_note).length);

      const templateNameMatch = freeTextMatch(probe, sql.ref('pit.name'));
      const templatePrefixMatch = freeTextMatch(probe, sql.ref('pit.title_prefix'));
      const templateBodyMatch = freeTextMatch(probe, sql.ref('pit.body_template'));
      const { rows: issueTemplates } = await sql<{ name: boolean; title_prefix: boolean; body_template: boolean }>`
        WITH matched AS (
          SELECT pit.org_id,
                 pit.id,
                 pit.project_id,
                 ${templateNameMatch} AS name_matched,
                 coalesce(${templatePrefixMatch}, false) AS prefix_matched,
                 coalesce(${templateBodyMatch}, false) AS body_matched,
                 CASE
                   WHEN ${templateNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pit.name'), REDACTED_MARK)}, ${PROJECT_ISSUE_TEMPLATE_NAME_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE pit.name
                 END AS base_name,
                 CASE
                   WHEN pit.title_prefix IS NOT NULL AND ${templatePrefixMatch}
                     THEN NULLIF(
                       pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pit.title_prefix'), REDACTED_MARK)}, ${PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX}::int)),
                       ''
                     )
                   ELSE pit.title_prefix
                 END AS next_prefix,
                 CASE
                   WHEN pit.body_template IS NOT NULL AND ${templateBodyMatch}
                     THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pit.body_template'), REDACTED_MARK)}, ${PROJECT_ISSUE_TEMPLATE_BODY_MAX}::int)
                   ELSE pit.body_template
                 END AS next_body
            FROM ludy_projects.project_issue_template pit
           WHERE pit.org_id = ${ctx.orgId}::uuid
             AND (${templateNameMatch} OR coalesce(${templatePrefixMatch}, false) OR coalesce(${templateBodyMatch}, false))
        ),
        deduped AS (
          SELECT m.org_id,
                 m.id,
                 m.name_matched,
                 m.prefix_matched,
                 m.body_matched,
                 m.next_prefix,
                 m.next_body,
                 CASE
                   WHEN m.name_matched AND (
                     EXISTS (
                       SELECT 1
                         FROM ludy_projects.project_issue_template ex
                        WHERE ex.org_id = m.org_id
                          AND ex.project_id = m.project_id
                          AND ex.id <> m.id
                          AND NOT EXISTS (
                            SELECT 1
                              FROM matched m2
                             WHERE m2.org_id = ex.org_id
                               AND m2.id = ex.id
                               AND m2.name_matched
                          )
                          AND pg_catalog.lower(ex.name) = pg_catalog.lower(m.base_name)
                     )
                     OR pg_catalog.row_number() OVER (
                       PARTITION BY m.org_id, m.project_id, pg_catalog.lower(m.base_name), m.name_matched
                       ORDER BY m.id
                     ) > 1
                   )
                     THEN pg_catalog.btrim(pg_catalog.left(m.base_name, ${PROJECT_ISSUE_TEMPLATE_NAME_MAX - 9}::int)) || ' ' || pg_catalog.right(m.id::text, 8)
                   ELSE m.base_name
                 END AS final_name
            FROM matched m
        )
        UPDATE ludy_projects.project_issue_template pit
           SET name = d.final_name,
               title_prefix = d.next_prefix,
               body_template = d.next_body,
               updated_at = ${ctx.now}
          FROM deduped d
         WHERE pit.org_id = d.org_id
           AND pit.id = d.id
         RETURNING d.name_matched AS name, d.prefix_matched AS title_prefix, d.body_matched AS body_template`.execute(ctx.trx);
      add('ludy_projects.project_issue_template.name', issueTemplates.filter((t) => t.name).length);
      add('ludy_projects.project_issue_template.title_prefix', issueTemplates.filter((t) => t.title_prefix).length);
      add('ludy_projects.project_issue_template.body_template', issueTemplates.filter((t) => t.body_template).length);

      // Lock parent project_task rows in ID order before deleting matching task attachments (UPDATE is revoked on task_attachment; AFTER DELETE enqueues blob cleanup).
      const { rows: lockedAttachmentPts } = await sql<{ id: string }>`
        SELECT pt.id
          FROM ludy_projects.project_task pt
         WHERE pt.org_id = ${ctx.orgId}::uuid
           AND EXISTS (
             SELECT 1
               FROM ludy_projects.task_attachment ta
              WHERE ta.org_id = pt.org_id
                AND ta.project_task_id = pt.id
                AND ${freeTextMatch(probe, sql.ref('ta.filename'))}
           )
         ORDER BY pt.id ASC
         FOR UPDATE OF pt`.execute(ctx.trx);
      const lockedPtIds = lockedAttachmentPts.map((r) => r.id);
      const { rows: erasedTaskAttachments } =
        lockedPtIds.length === 0
          ? { rows: [] as Array<{ id: string }> }
          : await sql<{ id: string }>`
              DELETE FROM ludy_projects.task_attachment ta
               WHERE ta.org_id = ${ctx.orgId}::uuid
                 AND ta.project_task_id = ANY(${lockedPtIds}::uuid[])
                 AND ${freeTextMatch(probe, sql.ref('ta.filename'))}
               RETURNING ta.id`.execute(ctx.trx);
      add('ludy_projects.task_attachment.filename', erasedTaskAttachments.length);

      // Cash forecast items whose label quotes the person (#5326): replace the mention, cut to the column's limit and trimmed, since the table checks a label has no edge spaces (a label is never emptied: the mark stands in).
      const itemLabel = freeTextMatch(probe, sql.ref('i.label'));
      const { rows: forecastItems } = await sql<{ label: boolean }>`
        UPDATE ludy_finance.cash_forecast_item i
           SET label = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('i.label'), REDACTED_MARK)}, ${CASH_FORECAST_ITEM_LABEL_MAX}::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
          FROM ludy_finance.cash_forecast_item o
         WHERE o.org_id = i.org_id AND o.id = i.id AND i.org_id = ${ctx.orgId}::uuid AND ${itemLabel}
         RETURNING ${freeTextMatch(probe, sql.ref('o.label'))} AS label`.execute(ctx.trx);
      add('ludy_finance.cash_forecast_item.label', forecastItems.filter((r) => r.label).length);

      // Recurring fixed-expense templates whose label quotes the person (#7929, Wave 65a; Refs #7892): replace the mention, bounded to the column limit and trimmed.
      const recurringLabel = freeTextMatch(probe, sql.ref('r.label'));
      const { rows: recurringTemplates } = await sql<{ label: boolean }>`
        UPDATE ludy_finance.recurring_expense_template r
           SET label = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.label'), REDACTED_MARK)}, ${RECURRING_EXPENSE_TEMPLATE_LABEL_MAX}::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
          FROM ludy_finance.recurring_expense_template o
         WHERE o.org_id = r.org_id AND o.id = r.id AND r.org_id = ${ctx.orgId}::uuid AND ${recurringLabel}
         RETURNING ${freeTextMatch(probe, sql.ref('o.label'))} AS label`.execute(ctx.trx);
      add('ludy_finance.recurring_expense_template.label', recurringTemplates.filter((r) => r.label).length);

      // Recurring customer invoice templates whose label quotes the person (#12904, Wave 25-5): replace the mention, bounded to 120 chars and trimmed.
      const recurringInvoiceLabel = freeTextMatch(probe, sql.ref('ri.label'));
      const { rows: recurringInvoiceTemplates } = await sql<{ label: boolean }>`
        UPDATE ludy_finance.recurring_invoice_template ri
           SET label = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ri.label'), REDACTED_MARK)}, 120::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
          FROM ludy_finance.recurring_invoice_template o
         WHERE o.org_id = ri.org_id AND o.id = ri.id AND ri.org_id = ${ctx.orgId}::uuid AND ${recurringInvoiceLabel}
         RETURNING ${freeTextMatch(probe, sql.ref('o.label'))} AS label`.execute(ctx.trx);
      add('ludy_finance.recurring_invoice_template.label', recurringInvoiceTemplates.filter((r) => r.label).length);

      // Standalone TK 141 employee advances and expense claims (#10102, Wave 5C-B1): redact mentions out of mutable free-text fields, bounded to column CHECK limits.
      const advancePurpose = freeTextMatch(probe, sql.ref('a.purpose'));
      const { rows: employeeAdvances } = await sql<{ purpose: boolean }>`
        UPDATE ludy_finance.employee_advance a
           SET purpose = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('a.purpose'), REDACTED_MARK)}, 500::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
          FROM ludy_finance.employee_advance o
         WHERE o.org_id = a.org_id AND o.id = a.id AND a.org_id = ${ctx.orgId}::uuid AND ${advancePurpose}
         RETURNING ${freeTextMatch(probe, sql.ref('o.purpose'))} AS purpose`.execute(ctx.trx);
      add('ludy_finance.employee_advance.purpose', employeeAdvances.filter((r) => r.purpose).length);

      const claimTitle = freeTextMatch(probe, sql.ref('c.title'));
      const { rows: expenseClaims } = await sql<{ title: boolean }>`
        UPDATE ludy_finance.expense_claim c
           SET title = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('c.title'), REDACTED_MARK)}, 300::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
          FROM ludy_finance.expense_claim o
         WHERE o.org_id = c.org_id AND o.id = c.id AND c.org_id = ${ctx.orgId}::uuid AND ${claimTitle}
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title`.execute(ctx.trx);
      add('ludy_finance.expense_claim.title', expenseClaims.filter((r) => r.title).length);

      const claimLineDesc = freeTextMatch(probe, sql.ref('l.description'));
      const { rows: expenseClaimLines } = await sql<{ description: boolean }>`
        UPDATE ludy_finance.expense_claim_line l
           SET description = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('l.description'), REDACTED_MARK)}, 500::int)), ''),
                 ${REDACTED_MARK}
               )
          FROM ludy_finance.expense_claim_line o
         WHERE o.org_id = l.org_id AND o.id = l.id AND l.org_id = ${ctx.orgId}::uuid AND ${claimLineDesc}
         RETURNING ${freeTextMatch(probe, sql.ref('o.description'))} AS description`.execute(ctx.trx);
      add('ludy_finance.expense_claim_line.description', expenseClaimLines.filter((r) => r.description).length);

      // Project cycles whose name or goal quotes the person (#4361): replace mentions bounded to column limits.
      const cycleName = freeTextMatch(probe, sql.ref('c.name'));
      const cycleGoal = freeTextMatch(probe, sql.ref('c.goal'));
      const { rows: cycles } = await sql<{ name: boolean; goal: boolean }>`
        UPDATE ludy_projects.project_cycle c
           SET name = CASE
                        WHEN ${cycleName}
                          THEN COALESCE(
                            NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('c.name'), REDACTED_MARK)}, ${PROJECT_CYCLE_NAME_MAX}::int)), ''),
                            ${REDACTED_MARK}
                          )
                        ELSE c.name
                      END,
               goal = CASE WHEN ${cycleGoal} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('c.goal'), REDACTED_MARK)}, ${PROJECT_CYCLE_GOAL_MAX}::int)
                           ELSE c.goal END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_cycle o
         WHERE o.org_id = c.org_id AND o.id = c.id AND c.org_id = ${ctx.orgId}::uuid AND (${cycleName} OR coalesce(${cycleGoal}, false))
         RETURNING ${freeTextMatch(probe, sql.ref('o.name'))} AS name, coalesce(${freeTextMatch(probe, sql.ref('o.goal'))}, false) AS goal`.execute(ctx.trx);
      add('ludy_projects.project_cycle.name', cycles.filter((c) => c.name).length);
      add('ludy_projects.project_cycle.goal', cycles.filter((c) => c.goal).length);

      const signalAccountMatch = freeTextMatch(probe, sql.ref('s.account_label'));
      const signalQuoteMatch = freeTextMatch(probe, sql.ref('s.quote_excerpt'));
      const { rows: roadmapSignals } = await sql<{
        signal_id: string;
        source_type: string;
        next_account_label: string | null;
        next_quote_excerpt: string | null;
        account_label: boolean;
        quote_excerpt: boolean;
      }>`
        UPDATE ludy_projects.roadmap_signal s
           SET account_label = CASE
                                 WHEN s.account_label IS NOT NULL AND ${signalAccountMatch}
                                   THEN NULLIF(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('s.account_label'), REDACTED_MARK)}, ${ROADMAP_SIGNAL_ACCOUNT_LABEL_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE s.account_label
                               END,
               quote_excerpt = CASE
                                 WHEN s.quote_excerpt IS NOT NULL AND ${signalQuoteMatch}
                                   THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('s.quote_excerpt'), REDACTED_MARK)}, ${ROADMAP_SIGNAL_QUOTE_EXCERPT_MAX}::int)), '')
                                 ELSE s.quote_excerpt
                               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.roadmap_signal o
         WHERE o.org_id = s.org_id AND o.id = s.id AND s.org_id = ${ctx.orgId}::uuid
           AND ((s.account_label IS NOT NULL AND ${signalAccountMatch}) OR coalesce(${signalQuoteMatch}, false))
         RETURNING s.id AS signal_id,
                   s.source_type AS source_type,
                   s.account_label AS next_account_label,
                   s.quote_excerpt AS next_quote_excerpt,
                   (o.account_label IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.account_label'))}, false)) AS account_label,
                   coalesce(${freeTextMatch(probe, sql.ref('o.quote_excerpt'))}, false) AS quote_excerpt`.execute(ctx.trx);
      add('ludy_projects.roadmap_signal.account_label', roadmapSignals.filter((r) => r.account_label).length);
      add('ludy_projects.roadmap_signal.quote_excerpt', roadmapSignals.filter((r) => r.quote_excerpt).length);
      if (roadmapSignals.length > 0) {
        const ids = roadmapSignals.map((r) => r.signal_id);
        const nextAccounts = roadmapSignals.map((r) => r.next_account_label);
        const nextQuotes = roadmapSignals.map((r) => (r.source_type === 'meetings.meeting' ? null : r.next_quote_excerpt));
        await sql`
          SELECT ludy_kernel.idempotency_scrub_personal_data_roadmap_signals(
            ${ids}::text[],
            ${nextAccounts}::text[],
            ${nextQuotes}::text[],
            true
          )`.execute(ctx.trx);
      }

      const annTitleMatch = freeTextMatch(probe, sql.ref('a.title'));
      const annBodyMatch = freeTextMatch(probe, sql.ref('a.body_md'));
      const { rows: roadmapAnnouncements } = await sql<{ title: boolean; body_md: boolean }>`
        UPDATE ludy_projects.roadmap_announcement a
           SET title = CASE
                         WHEN ${annTitleMatch}
                           THEN COALESCE(
                             NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('a.title'), REDACTED_MARK)}, ${ROADMAP_ANNOUNCEMENT_TITLE_MAX}::int)), ''),
                             ${REDACTED_MARK}
                           )
                         ELSE a.title
                       END,
               body_md = CASE
                           WHEN ${annBodyMatch}
                             THEN COALESCE(
                               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('a.body_md'), REDACTED_MARK)}, ${ROADMAP_ANNOUNCEMENT_BODY_MAX}::int)), ''),
                               ${REDACTED_MARK}
                             )
                           ELSE a.body_md
                         END,
               updated_at = ${ctx.now}
          FROM ludy_projects.roadmap_announcement o
         WHERE o.org_id = a.org_id AND o.id = a.id AND a.org_id = ${ctx.orgId}::uuid
           AND (${annTitleMatch} OR ${annBodyMatch})
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title, ${freeTextMatch(probe, sql.ref('o.body_md'))} AS body_md`.execute(ctx.trx);
      add('ludy_projects.roadmap_announcement.title', roadmapAnnouncements.filter((r) => r.title).length);
      add('ludy_projects.roadmap_announcement.body_md', roadmapAnnouncements.filter((r) => r.body_md).length);

      // Project time entry notes, billing references, and rejection notes that quote the person (#2600, #8347, #10397):
      // replace mentions in place while keeping non-null invoice_ref and rejection_note non-empty (satisfying
      // time_entry_billed_pair_ck, time_entry_invoice_ref_ck, and time_entry_rejection_note_ck).
      const timeEntryNote = freeTextMatch(probe, sql.ref('te.note'));
      const timeEntryInvoiceRef = freeTextMatch(probe, sql.ref('te.invoice_ref'));
      const timeEntryRejectionNote = freeTextMatch(probe, sql.ref('te.rejection_note'));
      const { rows: timeEntries } = await sql<{ note: boolean; invoice_ref: boolean; rejection_note: boolean }>`
        UPDATE ludy_projects.time_entry te
           SET note = CASE
                 WHEN ${timeEntryNote} THEN COALESCE(
                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('te.note'), REDACTED_MARK)}, ${PROJECT_TIME_NOTE_MAX}::int)), ''),
                   ${REDACTED_MARK}
                 )
                 ELSE te.note
               END,
               invoice_ref = CASE
                 WHEN te.invoice_ref IS NOT NULL AND ${timeEntryInvoiceRef} THEN COALESCE(
                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('te.invoice_ref'), REDACTED_MARK)}, ${PROJECT_TIME_INVOICE_REF_MAX}::int)), ''),
                   ${REDACTED_MARK}
                 )
                 ELSE te.invoice_ref
               END,
               rejection_note = CASE
                 WHEN te.rejection_note IS NOT NULL AND ${timeEntryRejectionNote} THEN COALESCE(
                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('te.rejection_note'), REDACTED_MARK)}, ${PROJECT_TIME_REJECTION_NOTE_MAX}::int)), ''),
                   ${REDACTED_MARK}
                 )
                 ELSE te.rejection_note
               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.time_entry o
         WHERE o.org_id = te.org_id AND o.id = te.id AND te.org_id = ${ctx.orgId}::uuid
           AND (
             ${timeEntryNote}
             OR (te.invoice_ref IS NOT NULL AND ${timeEntryInvoiceRef})
             OR (te.rejection_note IS NOT NULL AND ${timeEntryRejectionNote})
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.note'))} AS note,
                   (o.invoice_ref IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.invoice_ref'))}) AS invoice_ref,
                   (o.rejection_note IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.rejection_note'))}) AS rejection_note`.execute(ctx.trx);
      add('ludy_projects.time_entry.note', timeEntries.filter((e) => e.note).length);
      add('ludy_projects.time_entry.invoice_ref', timeEntries.filter((e) => e.invoice_ref).length);
      add('ludy_projects.time_entry.rejection_note', timeEntries.filter((e) => e.rejection_note).length);

      // Project expense text fields that quote the person (#9539): replace mentions in place while preserving CHECK constraints.
      const expenseTitleMatch = freeTextMatch(probe, sql.ref('pe.title'));
      const expenseVendorMatch = freeTextMatch(probe, sql.ref('pe.vendor_name'));
      const expenseNoteMatch = freeTextMatch(probe, sql.ref('pe.note'));
      const expenseInvoiceRefMatch = freeTextMatch(probe, sql.ref('pe.invoice_ref'));
      const { rows: projectExpenses } = await sql<{
        title: boolean;
        vendor_name: boolean;
        note: boolean;
        invoice_ref: boolean;
      }>`
        UPDATE ludy_projects.project_expense pe
           SET title = CASE
                 WHEN ${expenseTitleMatch} THEN COALESCE(
                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pe.title'), REDACTED_MARK)}, ${PROJECT_EXPENSE_TITLE_MAX}::int)), ''),
                   ${REDACTED_MARK}
                 )
                 ELSE pe.title
               END,
               vendor_name = CASE
                 WHEN pe.vendor_name IS NOT NULL AND ${expenseVendorMatch} THEN COALESCE(
                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pe.vendor_name'), REDACTED_MARK)}, ${PROJECT_EXPENSE_VENDOR_MAX}::int)), ''),
                   ${REDACTED_MARK}
                 )
                 ELSE pe.vendor_name
               END,
               note = CASE
                 WHEN pe.note IS NOT NULL AND ${expenseNoteMatch} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('pe.note'), REDACTED_MARK)}, ${PROJECT_EXPENSE_NOTE_MAX}::int)
                 ELSE pe.note
               END,
               invoice_ref = CASE
                 WHEN pe.invoice_ref IS NOT NULL AND ${expenseInvoiceRefMatch} THEN COALESCE(
                   NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pe.invoice_ref'), REDACTED_MARK)}, ${PROJECT_EXPENSE_INVOICE_REF_MAX}::int)), ''),
                   ${REDACTED_MARK}
                 )
                 ELSE pe.invoice_ref
               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_expense o
         WHERE o.org_id = pe.org_id AND o.id = pe.id AND pe.org_id = ${ctx.orgId}::uuid
           AND (
             ${expenseTitleMatch}
             OR (pe.vendor_name IS NOT NULL AND ${expenseVendorMatch})
             OR (pe.note IS NOT NULL AND ${expenseNoteMatch})
             OR (pe.invoice_ref IS NOT NULL AND ${expenseInvoiceRefMatch})
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   (o.vendor_name IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.vendor_name'))}) AS vendor_name,
                   (o.note IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.note'))}) AS note,
                   (o.invoice_ref IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.invoice_ref'))}) AS invoice_ref`.execute(ctx.trx);
      add('ludy_projects.project_expense.title', projectExpenses.filter((e) => e.title).length);
      add('ludy_projects.project_expense.vendor_name', projectExpenses.filter((e) => e.vendor_name).length);
      add('ludy_projects.project_expense.note', projectExpenses.filter((e) => e.note).length);
      add('ludy_projects.project_expense.invoice_ref', projectExpenses.filter((e) => e.invoice_ref).length);

      // Project handover pack & retrospective fields that quote the person (#10093): redact mentions in place while preserving CHECK constraints.
      const handoverSnapshotMatch = projectSavedViewFiltersMatch(probe, sql.ref('hp.snapshot_json'));
      const handoverSummaryMatch = freeTextMatch(probe, sql.ref('hp.client_summary_md'));
      const handoverWellMatch = freeTextMatch(probe, sql.ref('hp.retro_what_went_well'));
      const handoverImproveMatch = freeTextMatch(probe, sql.ref('hp.retro_what_to_improve'));
      const handoverActionsMatch = projectSavedViewFiltersMatch(probe, sql.ref('hp.retro_action_items'));
      const handoverActionTitle = sql`act.elem ->> 'title'`;
      const handoverActionOwner = sql`act.elem ->> 'owner'`;
      const handoverActionTitleMatch = freeTextMatch(probe, handoverActionTitle);
      const handoverActionOwnerMatch = freeTextMatch(probe, handoverActionOwner);
      const handoverActionTitleRedact = freeTextRedact(probe, handoverActionTitle, REDACTED_MARK);
      const handoverActionOwnerRedact = freeTextRedact(probe, handoverActionOwner, REDACTED_MARK);
      const { rows: handoverPacks } = await sql<{
        snapshot_json: boolean;
        client_summary_md: boolean;
        retro_what_went_well: boolean;
        retro_what_to_improve: boolean;
        retro_action_items: boolean;
      }>`
        UPDATE ludy_projects.project_handover_pack hp
           SET snapshot_json = CASE
                 WHEN ${handoverSnapshotMatch} THEN '{}'::jsonb
                 ELSE hp.snapshot_json
               END,
               client_summary_md = CASE
                 WHEN hp.client_summary_md <> '' AND ${handoverSummaryMatch}
                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('hp.client_summary_md'), REDACTED_MARK)}, ${PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX}::int)
                 ELSE hp.client_summary_md
               END,
               retro_what_went_well = CASE
                 WHEN hp.retro_what_went_well <> '' AND ${handoverWellMatch}
                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('hp.retro_what_went_well'), REDACTED_MARK)}, ${PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX}::int)
                 ELSE hp.retro_what_went_well
               END,
               retro_what_to_improve = CASE
                 WHEN hp.retro_what_to_improve <> '' AND ${handoverImproveMatch}
                   THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('hp.retro_what_to_improve'), REDACTED_MARK)}, ${PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX}::int)
                 ELSE hp.retro_what_to_improve
               END,
               retro_action_items = CASE
                 WHEN ${handoverActionsMatch}
                   THEN COALESCE(
                     (
                       SELECT pg_catalog.jsonb_agg(
                         CASE
                           WHEN pg_catalog.jsonb_typeof(act.elem) = 'object' THEN
                             act.elem || pg_catalog.jsonb_build_object(
                               'title',
                               CASE
                                 WHEN pg_catalog.jsonb_typeof(act.elem -> 'title') = 'string' AND ${handoverActionTitleMatch}
                                   THEN COALESCE(
                                     NULLIF(pg_catalog.btrim(pg_catalog.left(${handoverActionTitleRedact}, ${PROJECT_HANDOVER_PACK_ACTION_TITLE_MAX}::int)), ''),
                                     ${REDACTED_MARK}
                                   )
                                 ELSE act.elem ->> 'title'
                               END,
                               'owner',
                               CASE
                                 WHEN pg_catalog.jsonb_typeof(act.elem -> 'owner') = 'string' AND ${handoverActionOwnerMatch}
                                   THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${handoverActionOwnerRedact}, ${PROJECT_HANDOVER_PACK_ACTION_OWNER_MAX}::int)), '')
                                 ELSE act.elem ->> 'owner'
                               END
                             )
                           ELSE act.elem
                         END
                         ORDER BY act.ord
                       )
                       FROM pg_catalog.jsonb_array_elements(hp.retro_action_items) WITH ORDINALITY AS act(elem, ord)
                     ),
                     '[]'::jsonb
                   )
                 ELSE hp.retro_action_items
               END,
               updated_at = ${ctx.now}
          FROM ludy_projects.project_handover_pack o
         WHERE o.org_id = hp.org_id
           AND o.id = hp.id
           AND hp.org_id = ${ctx.orgId}::uuid
           AND (
             ${handoverSnapshotMatch}
             OR (hp.client_summary_md <> '' AND ${handoverSummaryMatch})
             OR (hp.retro_what_went_well <> '' AND ${handoverWellMatch})
             OR (hp.retro_what_to_improve <> '' AND ${handoverImproveMatch})
             OR ${handoverActionsMatch}
           )
         RETURNING ${projectSavedViewFiltersMatch(probe, sql.ref('o.snapshot_json'))} AS snapshot_json,
                   (o.client_summary_md <> '' AND ${freeTextMatch(probe, sql.ref('o.client_summary_md'))}) AS client_summary_md,
                   (o.retro_what_went_well <> '' AND ${freeTextMatch(probe, sql.ref('o.retro_what_went_well'))}) AS retro_what_went_well,
                   (o.retro_what_to_improve <> '' AND ${freeTextMatch(probe, sql.ref('o.retro_what_to_improve'))}) AS retro_what_to_improve,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.retro_action_items'))} AS retro_action_items`.execute(ctx.trx);
      add('ludy_projects.project_handover_pack.snapshot_json', handoverPacks.filter((r) => r.snapshot_json).length);
      add('ludy_projects.project_handover_pack.client_summary_md', handoverPacks.filter((r) => r.client_summary_md).length);
      add('ludy_projects.project_handover_pack.retro_what_went_well', handoverPacks.filter((r) => r.retro_what_went_well).length);
      add('ludy_projects.project_handover_pack.retro_what_to_improve', handoverPacks.filter((r) => r.retro_what_to_improve).length);
      add('ludy_projects.project_handover_pack.retro_action_items', handoverPacks.filter((r) => r.retro_action_items).length);

      // Manual CRM activity log text fields on remaining rows that quote the probe (#9550): redact mentions in place while preserving CHECK constraints.
      const actTitleMatch = freeTextMatch(probe, sql.ref('a.title'));
      const actAttMatch = crmActivityAttendeesMatch(probe, sql.ref('a.attendees'));
      const actSummaryMatch = freeTextMatch(probe, sql.ref('a.summary'));
      const actNextStepMatch = freeTextMatch(probe, sql.ref('a.next_step_text'));
      const actTitleRedact = freeTextRedact(probe, sql.ref('a.title'), REDACTED_MARK);
      const actSummaryRedact = freeTextRedact(probe, sql.ref('a.summary'), REDACTED_MARK);
      const actNextStepRedact = freeTextRedact(probe, sql.ref('a.next_step_text'), REDACTED_MARK);
      const actAttElemName = sql`att.elem ->> 'name'`;
      const actAttElemRole = sql`att.elem ->> 'role'`;
      const actAttNameMatch = freeTextMatch(probe, actAttElemName);
      const actAttRoleMatch = freeTextMatch(probe, actAttElemRole);
      const actAttNameRedact = freeTextRedact(probe, actAttElemName, REDACTED_MARK);
      const actAttRoleRedact = freeTextRedact(probe, actAttElemRole, REDACTED_MARK);
      const { rows: crmActivities } = await sql<{ title: boolean; attendees: boolean; summary: boolean; next_step_text: boolean }>`
        UPDATE ludy_crm.activity_log a
           SET title = CASE
                 WHEN ${actTitleMatch}
                   THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${actTitleRedact}, ${CRM_ACTIVITY_TITLE_MAX}::int)), ''), ${REDACTED_MARK})
                 ELSE a.title
               END,
               attendees = CASE
                 WHEN coalesce(${actAttMatch}, false)
                   THEN COALESCE(
                     (
                       SELECT pg_catalog.jsonb_agg(
                         CASE
                           WHEN pg_catalog.jsonb_typeof(att.elem) = 'object' THEN
                             pg_catalog.jsonb_strip_nulls(
                               pg_catalog.jsonb_build_object(
                                 'name',
                                 CASE
                                   WHEN pg_catalog.jsonb_typeof(att.elem -> 'name') = 'string' AND ${actAttNameMatch}
                                     THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${actAttNameRedact}, ${CRM_ACTIVITY_ATTENDEE_NAME_MAX}::int)), ''), ${REDACTED_MARK})
                                   ELSE att.elem ->> 'name'
                                 END,
                                 'role',
                                 CASE
                                   WHEN pg_catalog.jsonb_typeof(att.elem -> 'role') = 'string' AND ${actAttRoleMatch}
                                     THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${actAttRoleRedact}, ${CRM_ACTIVITY_ATTENDEE_ROLE_MAX}::int)), '')
                                   ELSE att.elem ->> 'role'
                                 END
                               )
                             )
                           ELSE att.elem
                         END
                         ORDER BY att.ord
                       )
                       FROM pg_catalog.jsonb_array_elements(a.attendees) WITH ORDINALITY AS att(elem, ord)
                     ),
                     '[]'::jsonb
                   )
                 ELSE a.attendees
               END,
               summary = CASE
                 WHEN a.summary <> '' AND coalesce(${actSummaryMatch}, false)
                   THEN pg_catalog.left(${actSummaryRedact}, ${CRM_ACTIVITY_SUMMARY_MAX}::int)
                 ELSE a.summary
               END,
               next_step_text = CASE
                 WHEN a.next_step_text IS NOT NULL AND coalesce(${actNextStepMatch}, false)
                   THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${actNextStepRedact}, ${CRM_ACTIVITY_NEXT_STEP_MAX}::int)), '')
                 ELSE a.next_step_text
               END,
               updated_at = ${ctx.now}
          FROM ludy_crm.activity_log o
         WHERE o.org_id = a.org_id
           AND o.id = a.id
           AND a.org_id = ${ctx.orgId}::uuid
           AND (
             ${actTitleMatch}
             OR coalesce(${actAttMatch}, false)
             OR (a.summary <> '' AND coalesce(${actSummaryMatch}, false))
             OR (a.next_step_text IS NOT NULL AND coalesce(${actNextStepMatch}, false))
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.title'))} AS title,
                   coalesce(${crmActivityAttendeesMatch(probe, sql.ref('o.attendees'))}, false) AS attendees,
                   (o.summary <> '' AND coalesce(${freeTextMatch(probe, sql.ref('o.summary'))}, false)) AS summary,
                   (o.next_step_text IS NOT NULL AND coalesce(${freeTextMatch(probe, sql.ref('o.next_step_text'))}, false)) AS next_step_text`.execute(ctx.trx);
      add('ludy_crm.activity_log.title', crmActivities.filter((r) => r.title).length);
      add('ludy_crm.activity_log.attendees', crmActivities.filter((r) => r.attendees).length);
      add('ludy_crm.activity_log.summary', crmActivities.filter((r) => r.summary).length);
      add('ludy_crm.activity_log.next_step_text', crmActivities.filter((r) => r.next_step_text).length);

      // Partner pitch deck dossiers that quote the probe in filename or extracted JSON payloads (#9552): redact filename and clear matched JSON blobs cleanly.
      const dossierFileMatch = freeTextMatch(probe, sql.ref('d.source_filename'));
      const dossierClaimsMatch = projectSavedViewFiltersMatch(probe, sql.ref('d.deck_claims'));
      const dossierVerifiedMatch = projectSavedViewFiltersMatch(probe, sql.ref('d.public_verified'));
      const dossierGapsMatch = projectSavedViewFiltersMatch(probe, sql.ref('d.unverified_and_questions'));
      const dossierFileRedact = freeTextRedact(probe, sql.ref('d.source_filename'), REDACTED_MARK);
      const { rows: crmDossiers } = await sql<{
        source_filename: boolean;
        deck_claims: boolean;
        public_verified: boolean;
        unverified_and_questions: boolean;
      }>`
        UPDATE ludy_crm.company_dossier d
           SET source_filename = CASE
                 WHEN ${dossierFileMatch}
                   THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${dossierFileRedact}, 300)), ''), ${REDACTED_MARK})
                 ELSE d.source_filename
               END,
               deck_claims = CASE WHEN ${dossierClaimsMatch} THEN '{}'::jsonb ELSE d.deck_claims END,
               public_verified = CASE WHEN ${dossierVerifiedMatch} THEN '{}'::jsonb ELSE d.public_verified END,
               unverified_and_questions = CASE WHEN ${dossierGapsMatch} THEN '{}'::jsonb ELSE d.unverified_and_questions END,
               updated_at = ${ctx.now}
          FROM ludy_crm.company_dossier o
         WHERE o.org_id = d.org_id
           AND o.id = d.id
           AND d.org_id = ${ctx.orgId}::uuid
           AND (
             ${dossierFileMatch}
             OR ${dossierClaimsMatch}
             OR ${dossierVerifiedMatch}
             OR ${dossierGapsMatch}
           )
         RETURNING ${freeTextMatch(probe, sql.ref('o.source_filename'))} AS source_filename,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.deck_claims'))} AS deck_claims,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.public_verified'))} AS public_verified,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.unverified_and_questions'))} AS unverified_and_questions`.execute(ctx.trx);
      add('ludy_crm.company_dossier.source_filename', crmDossiers.filter((r) => r.source_filename).length);
      add('ludy_crm.company_dossier.deck_claims', crmDossiers.filter((r) => r.deck_claims).length);
      add('ludy_crm.company_dossier.public_verified', crmDossiers.filter((r) => r.public_verified).length);
      add('ludy_crm.company_dossier.unverified_and_questions', crmDossiers.filter((r) => r.unverified_and_questions).length);

      // Conversation attachments whose filename mentions the personal-data probe (#9833): deleted via owner-only definer inside !shortNumber.
      const { rows: erasedMatchingConvAttachments } = await sql<{ rows: number }>`
        SELECT ludy_kernel.personal_data_erase_conversation_attachments(NULL::uuid[], ${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx);
      add('ludy_kernel.conversation_attachment.file_name', Number(erasedMatchingConvAttachments[0]?.rows ?? 0));

      // Cross-channel attribution (#12390): scrub raw UTM/referrer JSON on any conversation (including unlinked
      // party_id IS NULL web-chat threads) whose attribution JSON, identity, or messages match the erased subject.
      const convAttrJsonMatch = projectSavedViewFiltersMatch(probe, sql.ref('c.attribution'));
      const convAttrIdentityMatch = sql<boolean>`EXISTS (
        SELECT 1
          FROM ludy_kernel.conversation_identity ci
         WHERE ci.org_id = c.org_id
           AND ci.id = c.identity_id
           AND (
             ${freeTextMatch(probe, sql.ref('ci.display_name'))}
             OR ${match('email', 'ci.external_user_id') ?? never}
             OR ${match('phone', 'ci.external_user_id') ?? never}
           )
      )`;
      const convAttrMessageMatch = sql<boolean>`EXISTS (
        SELECT 1
          FROM ludy_kernel.conversation_message cm
         WHERE cm.org_id = c.org_id
           AND cm.conversation_id = c.id
           AND ${freeTextMatch(probe, sql.ref('cm.body'))}
      )`;
      const { rows: clearedMatchedConvAttribution } = await sql<{ id: string }>`
        UPDATE ludy_kernel.conversation c
           SET attribution = NULL,
               updated_at = ${ctx.now}
         WHERE c.org_id = ${ctx.orgId}::uuid
           AND c.attribution IS NOT NULL
           AND (${convAttrJsonMatch} OR ${convAttrIdentityMatch} OR ${convAttrMessageMatch})
         RETURNING c.id`.execute(ctx.trx);
      add('ludy_kernel.conversation.attribution', clearedMatchedConvAttribution.length);

      // Wake-driven Dy pre-meeting brief drafts quoting the probe in summary, points, or facts (#9751): redact inside !shortNumber.
      const briefSummaryMatch = freeTextMatch(probe, sql.ref('pb.summary'));
      const briefPointsMatch = projectSavedViewFiltersMatch(probe, sql.ref('pb.points'));
      const briefFactsMatch = projectSavedViewFiltersMatch(probe, sql.ref('pb.facts'));
      const redactedBriefPointsJson = JSON.stringify([REDACTED_MARK]);
      const { rows: redactedBriefs } = await sql<{ summary: boolean; points: boolean; facts: boolean }>`
        UPDATE ludy_crm.pre_meeting_brief pb
           SET summary = CASE WHEN ${briefSummaryMatch} THEN ${REDACTED_MARK} ELSE pb.summary END,
               points = CASE WHEN ${briefPointsMatch} THEN ${redactedBriefPointsJson}::jsonb ELSE pb.points END,
               facts = CASE WHEN ${briefFactsMatch} THEN '{}'::jsonb ELSE pb.facts END,
               updated_at = ${ctx.now}
          FROM ludy_crm.pre_meeting_brief o
         WHERE o.org_id = pb.org_id
           AND o.id = pb.id
           AND pb.org_id = ${ctx.orgId}::uuid
           AND (${briefSummaryMatch} OR ${briefPointsMatch} OR ${briefFactsMatch})
         RETURNING ${freeTextMatch(probe, sql.ref('o.summary'))} AS summary,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.points'))} AS points,
                   ${projectSavedViewFiltersMatch(probe, sql.ref('o.facts'))} AS facts`.execute(ctx.trx);
      add('ludy_crm.pre_meeting_brief.summary', redactedBriefs.filter((r) => r.summary).length);
      add('ludy_crm.pre_meeting_brief.points', redactedBriefs.filter((r) => r.points).length);
      add('ludy_crm.pre_meeting_brief.facts', redactedBriefs.filter((r) => r.facts).length);

      // CRM Target Account & Contact Lifecycle Stage free-text notes (#9551 Slice 2): redact direct mentions only when not a short number.
      const profileMentionPred = freeTextMatch(probe, sql.ref('pp.target_notes'));
      const { rows: redactedProfileNotes } = await sql<{ id: string }>`
        UPDATE ludy_crm.party_profile pp
           SET target_notes = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pp.target_notes'), REDACTED_MARK)}, 2000)), ''),
               updated_at = ${ctx.now}
         WHERE pp.org_id = ${ctx.orgId}::uuid
           AND pp.target_notes IS NOT NULL
           AND ${profileMentionPred}
         RETURNING pp.id`.execute(ctx.trx);
      add('ludy_crm.party_profile.target_notes', redactedProfileNotes.length);

      // Customer loyalty manual override reason (#12391, Wave F5): redact free-text mentions when not a short number.
      const loyaltyReasonMentionPred = freeTextMatch(probe, sql.ref('pl.manual_override_reason'));
      const { rows: redactedLoyaltyReasons } = await sql<{ id: string }>`
        UPDATE ludy_crm.party_loyalty pl
           SET manual_override_reason = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('pl.manual_override_reason'), REDACTED_MARK)}, 300)), ''),
               updated_at = ${ctx.now}
         WHERE pl.org_id = ${ctx.orgId}::uuid
           AND pl.manual_override_reason IS NOT NULL
           AND ${loyaltyReasonMentionPred}
         RETURNING pl.id`.execute(ctx.trx);
      add('ludy_crm.party_loyalty.manual_override_reason', redactedLoyaltyReasons.length);

      // Prepaid customer service package custom name & internal notes (#12506, Wave G2): redact free-text mentions when not a short number.
      const servicePackNameMentionPred = freeTextMatch(probe, sql.ref('sp.name'));
      const servicePackNotesMentionPred = freeTextMatch(probe, sql.ref('sp.notes'));
      const { rows: redactedServicePacks } = await sql<{ name: boolean; notes: boolean }>`
        WITH matched AS (
          SELECT sp.org_id,
                 sp.id,
                 (${servicePackNameMentionPred}) AS name_matched,
                 (sp.notes IS NOT NULL AND ${servicePackNotesMentionPred}) AS notes_matched
            FROM ludy_crm.customer_service_pack sp
           WHERE sp.org_id = ${ctx.orgId}::uuid
             AND (
               (${servicePackNameMentionPred})
               OR (sp.notes IS NOT NULL AND ${servicePackNotesMentionPred})
             )
        )
        UPDATE ludy_crm.customer_service_pack sp
           SET name = CASE
                 WHEN m.name_matched THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('sp.name'), REDACTED_MARK)}, 120)), ''), ${REDACTED_MARK})
                 ELSE sp.name
               END,
               notes = CASE
                 WHEN m.notes_matched THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('sp.notes'), REDACTED_MARK)}, 1000)), '')
                 ELSE sp.notes
               END,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE sp.org_id = m.org_id
           AND sp.id = m.id
         RETURNING m.name_matched AS name, m.notes_matched AS notes`.execute(ctx.trx);
      add('ludy_crm.customer_service_pack.name', redactedServicePacks.filter((r) => r.name).length);
      add('ludy_crm.customer_service_pack.notes', redactedServicePacks.filter((r) => r.notes).length);

      // Digital gift cards & store credit wallets (#12629, Wave H3): redact third-party free-text mentions in recipient_label, note, and void_reason.
      const giftCardRecipientPred = freeTextMatch(probe, sql.ref('gc.recipient_label'));
      const giftCardNotePred = freeTextMatch(probe, sql.ref('gc.note'));
      const giftCardVoidReasonPred = freeTextMatch(probe, sql.ref('gc.void_reason'));
      const { rows: redactedGiftCards } = await sql<{ recipient: boolean; note: boolean; void_reason: boolean }>`
        WITH matched AS (
          SELECT gc.org_id,
                 gc.id,
                 (gc.recipient_label IS NOT NULL AND ${giftCardRecipientPred}) AS recipient_matched,
                 (gc.note IS NOT NULL AND ${giftCardNotePred}) AS note_matched,
                 (gc.void_reason IS NOT NULL AND ${giftCardVoidReasonPred}) AS void_reason_matched
            FROM ludy_crm.gift_card gc
           WHERE gc.org_id = ${ctx.orgId}::uuid
             AND (
               (gc.recipient_label IS NOT NULL AND ${giftCardRecipientPred})
               OR (gc.note IS NOT NULL AND ${giftCardNotePred})
               OR (gc.void_reason IS NOT NULL AND ${giftCardVoidReasonPred})
             )
        )
        UPDATE ludy_crm.gift_card gc
           SET recipient_label = CASE
                 WHEN m.recipient_matched THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('gc.recipient_label'), REDACTED_MARK)}, 120)), '')
                 ELSE gc.recipient_label
               END,
               note = CASE
                 WHEN m.note_matched THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('gc.note'), REDACTED_MARK)}, 500)), '')
                 ELSE gc.note
               END,
               void_reason = CASE
                 WHEN m.void_reason_matched THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('gc.void_reason'), REDACTED_MARK)}, 200)), '')
                 ELSE gc.void_reason
               END,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE gc.org_id = m.org_id
           AND gc.id = m.id
         RETURNING m.recipient_matched AS recipient, m.note_matched AS note, m.void_reason_matched AS void_reason`.execute(ctx.trx);
      add('ludy_crm.gift_card.recipient_label', redactedGiftCards.filter((r) => r.recipient).length);
      add('ludy_crm.gift_card.note', redactedGiftCards.filter((r) => r.note).length);
      add('ludy_crm.gift_card.void_reason', redactedGiftCards.filter((r) => r.void_reason).length);

      // External collaborator (CTV / KOC) affiliate partners (#12847, Wave I3): redact third-party free-text mentions in note and finance_handoff_note.
      const affNotePred = freeTextMatch(probe, sql.ref('ap.note'));
      const affHandoffPred = freeTextMatch(probe, sql.ref('ap.finance_handoff_note'));
      const { rows: redactedAffiliatePartners } = await sql<{ note: boolean; handoff: boolean }>`
        WITH matched AS (
          SELECT ap.org_id,
                 ap.id,
                 (ap.note IS NOT NULL AND ${affNotePred}) AS note_matched,
                 (ap.finance_handoff_note IS NOT NULL AND ${affHandoffPred}) AS handoff_matched
            FROM ludy_crm.affiliate_partner ap
           WHERE ap.org_id = ${ctx.orgId}::uuid
             AND (
               (ap.note IS NOT NULL AND ${affNotePred})
               OR (ap.finance_handoff_note IS NOT NULL AND ${affHandoffPred})
             )
        )
        UPDATE ludy_crm.affiliate_partner ap
           SET note = CASE
                 WHEN m.note_matched THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ap.note'), REDACTED_MARK)}, 500)), '')
                 ELSE ap.note
               END,
               finance_handoff_note = CASE
                 WHEN m.handoff_matched THEN NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('ap.finance_handoff_note'), REDACTED_MARK)}, 500)), '')
                 ELSE ap.finance_handoff_note
               END,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE ap.org_id = m.org_id
           AND ap.id = m.id
         RETURNING m.note_matched AS note, m.handoff_matched AS handoff`.execute(ctx.trx);
      add('ludy_crm.affiliate_partner.note', redactedAffiliatePartners.filter((r) => r.note).length);
      add('ludy_crm.affiliate_partner.finance_handoff_note', redactedAffiliatePartners.filter((r) => r.handoff).length);

      // Customer CSAT feedback (#12508, Wave G4): redact third-party free-text mentions in comment, display_name,
      // and recovery_note inside the ludy.pdpl_erase guard window when not a short number.
      const feedbackCommentPred = freeTextMatch(probe, sql.ref('cf.comment'));
      const feedbackDisplayPred = freeTextMatch(probe, sql.ref('cf.display_name'));
      const feedbackRecoveryPred = freeTextMatch(probe, sql.ref('cf.recovery_note'));
      await sql`SELECT pg_catalog.set_config('ludy.pdpl_erase', ${ctx.orgId}, true)`.execute(ctx.trx);
      try {
        const { rows: redactedFeedbackComments } = await sql<{ id: string }>`
          UPDATE ludy_crm.customer_feedback cf
             SET comment = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('cf.comment'), REDACTED_MARK)}, 1000)), ''),
                 updated_at = ${ctx.now}
           WHERE cf.org_id = ${ctx.orgId}::uuid
             AND cf.comment IS NOT NULL
             AND ${feedbackCommentPred}
           RETURNING cf.id`.execute(ctx.trx);
        add('ludy_crm.customer_feedback.comment', redactedFeedbackComments.length);

        const { rows: redactedFeedbackDisplayNames } = await sql<{ id: string }>`
          UPDATE ludy_crm.customer_feedback cf
             SET display_name = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('cf.display_name'), REDACTED_MARK)}, 80)), ''),
                 updated_at = ${ctx.now}
           WHERE cf.org_id = ${ctx.orgId}::uuid
             AND cf.display_name IS NOT NULL
             AND ${feedbackDisplayPred}
           RETURNING cf.id`.execute(ctx.trx);
        add('ludy_crm.customer_feedback.display_name', redactedFeedbackDisplayNames.length);

        const { rows: redactedFeedbackRecoveryNotes } = await sql<{ id: string }>`
          UPDATE ludy_crm.customer_feedback cf
             SET recovery_note = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('cf.recovery_note'), REDACTED_MARK)}, 1000)), ''),
                 updated_at = ${ctx.now}
           WHERE cf.org_id = ${ctx.orgId}::uuid
             AND cf.recovery_note IS NOT NULL
             AND ${feedbackRecoveryPred}
           RETURNING cf.id`.execute(ctx.trx);
        add('ludy_crm.customer_feedback.recovery_note', redactedFeedbackRecoveryNotes.length);

        // Sales Order return/exchange/warranty claims (#12631, Wave H5): redact third-party free-text mentions
        // in reason, evidence_note, and resolution_note inside the ludy.pdpl_erase guard window.
        const returnReasonPred = freeTextMatch(probe, sql.ref('orc.reason'));
        const returnEvidencePred = freeTextMatch(probe, sql.ref('orc.evidence_note'));
        const returnResolutionPred = freeTextMatch(probe, sql.ref('orc.resolution_note'));

        const { rows: redactedReturnReasons } = await sql<{ id: string }>`
          UPDATE ludy_crm.order_return_claim orc
             SET reason = COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('orc.reason'), REDACTED_MARK)}, 1000)), ''), ${REDACTED_MARK}),
                 updated_at = ${ctx.now}
           WHERE orc.org_id = ${ctx.orgId}::uuid
             AND orc.reason <> ${REDACTED_MARK}
             AND ${returnReasonPred}
           RETURNING orc.id`.execute(ctx.trx);
        add('ludy_crm.order_return_claim.reason', redactedReturnReasons.length);

        const { rows: redactedReturnEvidence } = await sql<{ id: string }>`
          UPDATE ludy_crm.order_return_claim orc
             SET evidence_note = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('orc.evidence_note'), REDACTED_MARK)}, 500)), ''),
                 updated_at = ${ctx.now}
           WHERE orc.org_id = ${ctx.orgId}::uuid
             AND orc.evidence_note IS NOT NULL
             AND ${returnEvidencePred}
           RETURNING orc.id`.execute(ctx.trx);
        add('ludy_crm.order_return_claim.evidence_note', redactedReturnEvidence.length);

        const { rows: redactedReturnResolution } = await sql<{ id: string }>`
          UPDATE ludy_crm.order_return_claim orc
             SET resolution_note = NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('orc.resolution_note'), REDACTED_MARK)}, 1000)), ''),
                 updated_at = ${ctx.now}
           WHERE orc.org_id = ${ctx.orgId}::uuid
             AND orc.resolution_note IS NOT NULL
             AND ${returnResolutionPred}
           RETURNING orc.id`.execute(ctx.trx);
        add('ludy_crm.order_return_claim.resolution_note', redactedReturnResolution.length);
      } finally {
        await sql`SELECT pg_catalog.set_config('ludy.pdpl_erase', '', true)`.execute(ctx.trx);
      }

      // CRM Contact & Company profile tags (#11198): remove matching tags (or clear all tags when the value spans across tags) when not a short number.
      const profileTagsText = sql`pg_catalog.array_to_string(pp.tags, ' ')`;
      const profileKeptTags = sql`ARRAY(SELECT g.v FROM pg_catalog.unnest(pp.tags) WITH ORDINALITY AS g(v, i) WHERE NOT ${freeTextMatch(probe, sql.ref('g.v'))} ORDER BY g.i)`;
      const profileStillAcross = freeTextMatch(probe, sql`pg_catalog.array_to_string(${profileKeptTags}, ' ')`);
      const { rows: redactedProfileTags } = await sql<{ id: string }>`
        UPDATE ludy_crm.party_profile pp
           SET tags = CASE WHEN ${profileStillAcross} THEN '{}'::text[] ELSE ${profileKeptTags} END,
               updated_at = ${ctx.now}
         WHERE pp.org_id = ${ctx.orgId}::uuid
           AND pg_catalog.cardinality(pp.tags) > 0
           AND ${freeTextMatch(probe, profileTagsText)}
         RETURNING pp.id`.execute(ctx.trx);
      add('ludy_crm.party_profile.tags', redactedProfileTags.length);

      // CRM Custom Fields (#12122): redact free-text mentions in field names, select option labels, and text values (guarded against short numbers).
      const crmCfNameMatch = freeTextMatch(probe, sql.ref('cfd.name'));
      const crmCfOptionsMatch = projectCustomFieldOptionsMatch(probe, sql.ref('cfd.options'));
      const { rows: redactedCrmCfDefs } = await sql<{ name: boolean; options: boolean }>`
        WITH matched AS (
          SELECT cfd.org_id,
                 cfd.id,
                 (${crmCfNameMatch}) AS name_matched,
                 (cfd.options IS NOT NULL AND coalesce(${crmCfOptionsMatch}, false)) AS options_matched,
                 CASE
                   WHEN ${crmCfNameMatch}
                     THEN COALESCE(
                       NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('cfd.name'), REDACTED_MARK)}, ${CRM_CUSTOM_FIELD_NAME_MAX}::int)), ''),
                       ${REDACTED_MARK}
                     )
                   ELSE cfd.name
                 END AS next_name,
                 CASE
                   WHEN cfd.options IS NOT NULL AND coalesce(${crmCfOptionsMatch}, false)
                     THEN ${projectCustomFieldOptionsRedact(probe, sql.ref('cfd.options'), REDACTED_MARK, 'slate')}
                   ELSE cfd.options
                 END AS next_options
            FROM ludy_crm.custom_field_definition cfd
           WHERE cfd.org_id = ${ctx.orgId}::uuid
             AND (${crmCfNameMatch} OR (cfd.options IS NOT NULL AND coalesce(${crmCfOptionsMatch}, false)))
        )
        UPDATE ludy_crm.custom_field_definition cfd
           SET name = m.next_name,
               options = m.next_options,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE cfd.org_id = m.org_id
           AND cfd.id = m.id
         RETURNING m.name_matched AS name, m.options_matched AS options`.execute(ctx.trx);
      add('ludy_crm.custom_field_definition.name', redactedCrmCfDefs.filter((r) => r.name).length);
      add('ludy_crm.custom_field_definition.options', redactedCrmCfDefs.filter((r) => r.options).length);

      const crmCfValueMatch = freeTextMatch(probe, sql.ref('cfv.text_value'));
      const { rows: redactedCrmCfValues } = await sql<{ id: string }>`
        UPDATE ludy_crm.custom_field_value cfv
           SET text_value = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('cfv.text_value'), REDACTED_MARK)}, ${CRM_CUSTOM_FIELD_TEXT_MAX}::int)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
         WHERE cfv.org_id = ${ctx.orgId}::uuid
           AND cfv.text_value IS NOT NULL
           AND ${crmCfValueMatch}
         RETURNING cfv.id`.execute(ctx.trx);
      add('ludy_crm.custom_field_value.text_value', redactedCrmCfValues.length);

      // CRM Recurring Retainers (#12304): redact matching free-text mentions in retainer title, notes, cancel_reason, and cycle check-in drafts.
      const retainerTitleMatch = freeTextMatch(probe, sql.ref('r.title'));
      const retainerNotesMatch = freeTextMatch(probe, sql.ref('r.notes'));
      const retainerCancelMatch = freeTextMatch(probe, sql.ref('r.cancel_reason'));
      const { rows: redactedRetainers } = await sql<{ title: boolean; notes: boolean; cancel_reason: boolean }>`
        WITH matched AS (
          SELECT r.org_id,
                 r.id,
                 (${retainerTitleMatch}) AS title_matched,
                 (r.notes IS NOT NULL AND ${retainerNotesMatch}) AS notes_matched,
                 (r.cancel_reason IS NOT NULL AND ${retainerCancelMatch}) AS cancel_matched
            FROM ludy_crm.retainer r
           WHERE r.org_id = ${ctx.orgId}::uuid
             AND (
               ${retainerTitleMatch}
               OR (r.notes IS NOT NULL AND ${retainerNotesMatch})
               OR (r.cancel_reason IS NOT NULL AND ${retainerCancelMatch})
             )
        )
        UPDATE ludy_crm.retainer r
           SET title = CASE
                 WHEN m.title_matched THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.title'), REDACTED_MARK)}, 200)), ''), ${REDACTED_MARK})
                 ELSE r.title
               END,
               notes = CASE
                 WHEN m.notes_matched THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.notes'), REDACTED_MARK)}, 1000)), ''), ${REDACTED_MARK})
                 ELSE r.notes
               END,
               cancel_reason = CASE
                 WHEN m.cancel_matched THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('r.cancel_reason'), REDACTED_MARK)}, 500)), ''), ${REDACTED_MARK})
                 ELSE r.cancel_reason
               END,
               updated_at = ${ctx.now}
          FROM matched m
         WHERE r.org_id = m.org_id
           AND r.id = m.id
         RETURNING m.title_matched AS title, m.notes_matched AS notes, m.cancel_matched AS cancel_reason`.execute(ctx.trx);
      add('ludy_crm.retainer.title', redactedRetainers.filter((r) => r.title).length);
      add('ludy_crm.retainer.notes', redactedRetainers.filter((r) => r.notes).length);
      add('ludy_crm.retainer.cancel_reason', redactedRetainers.filter((r) => r.cancel_reason).length);

      const cycleCheckinMatch = freeTextMatch(probe, sql.ref('rc.checkin_draft'));
      const { rows: redactedRetainerCycles } = await sql<{ id: string }>`
        UPDATE ludy_crm.retainer_cycle rc
           SET checkin_draft = COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('rc.checkin_draft'), REDACTED_MARK)}, 2000)), ''),
                 ${REDACTED_MARK}
               ),
               updated_at = ${ctx.now}
         WHERE rc.org_id = ${ctx.orgId}::uuid
           AND rc.checkin_draft IS NOT NULL
           AND ${cycleCheckinMatch}
         RETURNING rc.id`.execute(ctx.trx);
      add('ludy_crm.retainer_cycle.checkin_draft', redactedRetainerCycles.length);

      // Org Uy ad-draft style optional brand-voice tagline (#2474): clear when mentioning an erased person's name/contact (guarded against short numbers).
      const adTaglinePred = freeTextMatch(probe, sql.ref('asp.brand_tagline'));
      const { rows: clearedAdTaglines } = await sql<{ id: string }>`
        UPDATE ludy_ads.ad_style_profile asp
           SET brand_tagline = NULL,
               updated_at = ${ctx.now}
         WHERE asp.org_id = ${ctx.orgId}::uuid
           AND asp.brand_tagline IS NOT NULL
           AND ${adTaglinePred}
         RETURNING asp.id`.execute(ctx.trx);
      add('ludy_ads.ad_style_profile.brand_tagline', clearedAdTaglines.length);

      const githubLinkTitle = freeTextMatch(probe, sql.ref('gtl.external_title'));
      const githubLinkAuthor = freeTextMatch(probe, sql.ref('gtl.author_login'));
      const githubLinkCommitMsg = freeTextMatch(probe, sql.ref('gtl.latest_commit_message'));
      const { rows: githubLinkRows } = await sql<{ external_title: boolean; author_login: boolean; latest_commit_message: boolean }>`
        UPDATE ludy_projects.github_task_link gtl
           SET external_title = CASE WHEN ${githubLinkTitle} THEN COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('gtl.external_title'), REDACTED_MARK)}, 300)), ''),
                 ${REDACTED_MARK}
               ) ELSE gtl.external_title END,
               author_login = CASE WHEN gtl.author_login IS NOT NULL AND ${githubLinkAuthor} THEN NULL ELSE gtl.author_login END,
               latest_commit_message = CASE WHEN gtl.latest_commit_message IS NOT NULL AND ${githubLinkCommitMsg} THEN COALESCE(
                 NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('gtl.latest_commit_message'), REDACTED_MARK)}, 200)), ''),
                 ${REDACTED_MARK}
               ) ELSE gtl.latest_commit_message END,
               updated_at = ${ctx.now}
          FROM ludy_projects.github_task_link o
         WHERE o.org_id = gtl.org_id AND o.id = gtl.id AND gtl.org_id = ${ctx.orgId}::uuid
           AND (${githubLinkTitle} OR (gtl.author_login IS NOT NULL AND ${githubLinkAuthor}) OR (gtl.latest_commit_message IS NOT NULL AND ${githubLinkCommitMsg}))
         RETURNING ${freeTextMatch(probe, sql.ref('o.external_title'))} AS external_title,
                   (o.author_login IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.author_login'))}) AS author_login,
                   (o.latest_commit_message IS NOT NULL AND ${freeTextMatch(probe, sql.ref('o.latest_commit_message'))}) AS latest_commit_message`.execute(ctx.trx);
      add('ludy_projects.github_task_link.external_title', githubLinkRows.filter((r) => r.external_title).length);
      add('ludy_projects.github_task_link.author_login', githubLinkRows.filter((r) => r.author_login).length);
      add('ludy_projects.github_task_link.latest_commit_message', githubLinkRows.filter((r) => r.latest_commit_message).length);

      // Recruiting candidate notes, CV filenames, scorecard notes, and offer notes that quote the person (#3425, #5383): replace mentions.
      const candidateNotes = freeTextMatch(probe, sql.ref('c.notes'));
      const candidateCvName = freeTextMatch(probe, sql.ref('c.cv_filename'));
      const { rows: candidateNoteRows } = await sql<{ notes: boolean; cv_filename: boolean }>`
        UPDATE ludy_hr.candidate c
           SET notes = CASE WHEN coalesce(${candidateNotes}, false) THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('c.notes'), REDACTED_MARK)}, 2000)
                            ELSE c.notes END,
               cv_filename = CASE WHEN coalesce(${candidateCvName}, false)
                                  THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('c.cv_filename'), REDACTED_MARK)}, 255)), ''), ${REDACTED_MARK})
                                  ELSE c.cv_filename END,
               updated_at = ${ctx.now}
          FROM ludy_hr.candidate o
         WHERE o.org_id = c.org_id AND o.id = c.id AND c.org_id = ${ctx.orgId}::uuid
           AND (coalesce(${candidateNotes}, false) OR coalesce(${candidateCvName}, false))
         RETURNING coalesce(${freeTextMatch(probe, sql.ref('o.notes'))}, false) AS notes,
                   coalesce(${freeTextMatch(probe, sql.ref('o.cv_filename'))}, false) AS cv_filename`.execute(ctx.trx);
      add('ludy_hr.candidate.notes', candidateNoteRows.filter((r) => r.notes).length);
      add('ludy_hr.candidate.cv_filename', candidateNoteRows.filter((r) => r.cv_filename).length);

      const scorecardNotes = freeTextMatch(probe, sql.ref('sc.notes'));
      const { rows: scorecardNoteRows } = await sql<{ notes: boolean }>`
        UPDATE ludy_hr.interview_scorecard sc
           SET notes = CASE WHEN ${scorecardNotes} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('sc.notes'), REDACTED_MARK)}, 2000)
                            ELSE sc.notes END,
               updated_at = ${ctx.now}
          FROM ludy_hr.interview_scorecard o
         WHERE o.org_id = sc.org_id AND o.id = sc.id AND sc.org_id = ${ctx.orgId}::uuid AND coalesce(${scorecardNotes}, false)
         RETURNING coalesce(${freeTextMatch(probe, sql.ref('o.notes'))}, false) AS notes`.execute(ctx.trx);
      add('ludy_hr.interview_scorecard.notes', scorecardNoteRows.filter((r) => r.notes).length);

      const offerNotes = freeTextMatch(probe, sql.ref('jo.notes'));
      const { rows: offerNoteRows } = await sql<{ notes: boolean }>`
        UPDATE ludy_hr.job_offer jo
           SET notes = CASE WHEN ${offerNotes} THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('jo.notes'), REDACTED_MARK)}, 2000)
                            ELSE jo.notes END,
               updated_at = ${ctx.now}
          FROM ludy_hr.job_offer o
         WHERE o.org_id = jo.org_id AND o.id = jo.id AND jo.org_id = ${ctx.orgId}::uuid AND coalesce(${offerNotes}, false)
         RETURNING coalesce(${freeTextMatch(probe, sql.ref('o.notes'))}, false) AS notes`.execute(ctx.trx);
      add('ludy_hr.job_offer.notes', offerNoteRows.filter((r) => r.notes).length);

      const rmSummaryMatch = freeTextMatch(probe, sql.ref('rm.summary'));
      const rmDecisionsMatch = recordMinutesDecisionsMatch(probe, sql.ref('rm.decisions'));
      const rmActionItemsMatch = recordMinutesActionItemsMatch(probe, sql.ref('rm.action_items'));
      const rmSummaryRedact = freeTextRedact(probe, sql.ref('rm.summary'), REDACTED_MARK);
      const rmDecisionVal = sql<string>`(d.val #>> '{}')`;
      const rmDecisionValMatch = freeTextMatch(probe, rmDecisionVal);
      const rmDecisionValRedact = freeTextRedact(probe, rmDecisionVal, REDACTED_MARK);
      const rmActionObjVal = sql<string>`(kv.value #>> '{}')`;
      const rmActionObjValMatch = freeTextMatch(probe, rmActionObjVal);
      const rmActionObjValRedact = freeTextRedact(probe, rmActionObjVal, REDACTED_MARK);
      const rmActionStrVal = sql<string>`(a.val #>> '{}')`;
      const rmActionStrValMatch = freeTextMatch(probe, rmActionStrVal);
      const rmActionStrValRedact = freeTextRedact(probe, rmActionStrVal, REDACTED_MARK);
      const rmReturningSummaryMatch = freeTextMatch(probe, sql.ref('o.summary'));
      const rmReturningDecisionsMatch = recordMinutesDecisionsMatch(probe, sql.ref('o.decisions'));
      const rmReturningActionItemsMatch = recordMinutesActionItemsMatch(probe, sql.ref('o.action_items'));
      const { rows: recordMinuteRows } = await sql<{ summary: boolean; decisions: boolean; action_items: boolean }>`
        UPDATE ludy_hr.record_minutes rm
           SET summary = CASE
                           WHEN coalesce(${rmSummaryMatch}, false)
                             THEN COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.left(${rmSummaryRedact}, 8000)), ''), ${REDACTED_MARK})
                           ELSE rm.summary
                         END,
               decisions = CASE
                             WHEN coalesce(${rmDecisionsMatch}, false)
                               THEN COALESCE(
                                 (
                                   SELECT pg_catalog.jsonb_agg(
                                     CASE
                                       WHEN pg_catalog.jsonb_typeof(d.val) = 'string' AND ${rmDecisionValMatch}
                                         THEN pg_catalog.to_jsonb(${rmDecisionValRedact})
                                       ELSE d.val
                                     END
                                     ORDER BY d.ord
                                   )
                                   FROM pg_catalog.jsonb_array_elements(rm.decisions) WITH ORDINALITY AS d(val, ord)
                                 ),
                                 '[]'::jsonb
                               )
                             ELSE rm.decisions
                           END,
               action_items = CASE
                                WHEN coalesce(${rmActionItemsMatch}, false)
                                  THEN COALESCE(
                                    (
                                      SELECT pg_catalog.jsonb_agg(
                                        CASE
                                          WHEN pg_catalog.jsonb_typeof(a.val) = 'object' THEN COALESCE(
                                            (
                                              SELECT pg_catalog.jsonb_object_agg(
                                                kv.key,
                                                CASE
                                                  WHEN pg_catalog.jsonb_typeof(kv.value) = 'string' AND ${rmActionObjValMatch}
                                                    THEN pg_catalog.to_jsonb(${rmActionObjValRedact})
                                                  ELSE kv.value
                                                END
                                              )
                                              FROM pg_catalog.jsonb_each(a.val) AS kv(key, value)
                                            ),
                                            '{}'::jsonb
                                          )
                                          WHEN pg_catalog.jsonb_typeof(a.val) = 'string' AND ${rmActionStrValMatch}
                                            THEN pg_catalog.to_jsonb(${rmActionStrValRedact})
                                          ELSE a.val
                                        END
                                        ORDER BY a.ord
                                      )
                                      FROM pg_catalog.jsonb_array_elements(rm.action_items) WITH ORDINALITY AS a(val, ord)
                                    ),
                                    '[]'::jsonb
                                  )
                                ELSE rm.action_items
                              END,
               updated_at = ${ctx.now}
          FROM ludy_hr.record_minutes o
         WHERE o.org_id = rm.org_id AND o.id = rm.id AND rm.org_id = ${ctx.orgId}::uuid
           AND (coalesce(${rmSummaryMatch}, false) OR coalesce(${rmDecisionsMatch}, false) OR coalesce(${rmActionItemsMatch}, false))
         RETURNING coalesce(${rmReturningSummaryMatch}, false) AS summary,
                   coalesce(${rmReturningDecisionsMatch}, false) AS decisions,
                   coalesce(${rmReturningActionItemsMatch}, false) AS action_items`.execute(ctx.trx);
      add('ludy_hr.record_minutes.summary', recordMinuteRows.filter((r) => r.summary).length);
      add('ludy_hr.record_minutes.decisions', recordMinuteRows.filter((r) => r.decisions).length);
      add('ludy_hr.record_minutes.action_items', recordMinuteRows.filter((r) => r.action_items).length);
    }

    // Dy pre-staged action bundles (#9313): scrub AFTER ludy_meetings.personal_erase, project_triage_item,
    // and ludy_kernel.task erasure so global lock order matches ludy_meetings.meeting_copies_clear()
    // (meeting -> project_triage_item -> task -> dy_action_bundle) and avoids AB-BA deadlocks (40P01).
    // Lock Pass 1 (matched contacts, regardless of shortNumber) and Pass 2 (free-text mentions when !shortNumber)
    // together in primary-key order (ORDER BY dab.id FOR UPDATE) and run UPDATE without RETURNING so unlinking
    // conversation_id on deal_inbound rows never trips SELECT RLS (dy_action_bundle_read).
    if (dyBundlePred.active) {
      const { rows: bundleLocks } = await sql<{ id: string; is_party_match: boolean }>`
        SELECT dab.id,
               (${dyBundlePred.pass1Cond}) AS is_party_match
          FROM ludy_crm.dy_action_bundle dab
         WHERE dab.org_id = ${ctx.orgId}::uuid
           AND (${dyBundlePred.pass1Cond} OR ${dyBundlePred.pass2Cond})
         ORDER BY dab.id
         FOR UPDATE OF dab`.execute(ctx.trx);
      const wipeIds = bundleLocks.filter((b) => b.is_party_match).map((b) => b.id);
      const redactIds = bundleLocks.filter((b) => !b.is_party_match).map((b) => b.id);
      if (wipeIds.length > 0) {
        await sql`
          UPDATE ludy_crm.dy_action_bundle
             SET items = ${DY_BUNDLE_SENTINEL_ITEMS_JSON}::jsonb,
                 conversation_id = NULL,
                 source_id = ${DY_BUNDLE_ERASED_SOURCE_ID}::uuid,
                 source_version = NULL,
                 context_message_ids = '{}'::uuid[],
                 idempotency_key = NULL,
                 status = CASE WHEN status = 'pending' THEN 'dismissed' ELSE status END,
                 decided_at = CASE WHEN status = 'pending' THEN ${ctx.now} ELSE decided_at END,
                 updated_at = ${ctx.now}
           WHERE org_id = ${ctx.orgId}::uuid
             AND id = ANY(${wipeIds}::uuid[])`.execute(ctx.trx);
      }
      if (redactIds.length > 0) {
        const bundleRedactStr = (expr: RawBuilder<unknown>, max: number) => {
          const replaced = freeTextRedact(probe, sql`(${expr} #>> '{}')`, REDACTED_MARK);
          const clipped = sql`pg_catalog.btrim(pg_catalog.left(${replaced}, ${max}::int))`;
          return sql`
          CASE
            WHEN pg_catalog.jsonb_typeof(${expr}) = 'string' AND ${freeTextMatch(probe, sql`(${expr} #>> '{}')`)}
              THEN pg_catalog.to_jsonb(
                CASE
                  WHEN pg_catalog.strpos(${clipped}, ${REDACTED_MARK}) > 0 THEN ${clipped}
                  ELSE ${REDACTED_MARK}
                END
              )
            ELSE ${expr}
          END`;
        };
        const nextDealNote = sql`
          CASE
            WHEN pg_catalog.jsonb_typeof(dab.items -> 'dealNote') = 'object'
              THEN pg_catalog.jsonb_build_object(
                'summary', ${bundleRedactStr(sql`(dab.items -> 'dealNote' -> 'summary')`, 1000)},
                'nextStep', ${bundleRedactStr(sql`(dab.items -> 'dealNote' -> 'nextStep')`, 300)},
                'dueOn', dab.items -> 'dealNote' -> 'dueOn'
              )
            ELSE COALESCE(dab.items -> 'dealNote', 'null'::jsonb)
          END`;
        const nextReplyDraft = sql`
          CASE
            WHEN pg_catalog.jsonb_typeof(dab.items -> 'replyDraft') = 'object'
              THEN pg_catalog.jsonb_build_object(
                'subject', ${bundleRedactStr(sql`(dab.items -> 'replyDraft' -> 'subject')`, 300)},
                'body', ${bundleRedactStr(sql`(dab.items -> 'replyDraft' -> 'body')`, 4000)},
                'conversationId', dab.items -> 'replyDraft' -> 'conversationId'
              )
            ELSE COALESCE(dab.items -> 'replyDraft', 'null'::jsonb)
          END`;
        const nextProposedTask = sql`
          CASE
            WHEN pg_catalog.jsonb_typeof(dab.items -> 'proposedTask') = 'object'
              THEN pg_catalog.jsonb_build_object(
                'title', ${bundleRedactStr(sql`(dab.items -> 'proposedTask' -> 'title')`, 300)},
                'description', ${bundleRedactStr(sql`(dab.items -> 'proposedTask' -> 'description')`, 1000)},
                'dueOn', dab.items -> 'proposedTask' -> 'dueOn'
              )
            ELSE COALESCE(dab.items -> 'proposedTask', 'null'::jsonb)
          END`;
        await sql`
          UPDATE ludy_crm.dy_action_bundle dab
             SET items = pg_catalog.jsonb_build_object(
                   'dealNote', ${nextDealNote},
                   'replyDraft', ${nextReplyDraft},
                   'proposedTask', ${nextProposedTask}
                 ),
                 updated_at = ${ctx.now}
           WHERE dab.org_id = ${ctx.orgId}::uuid
             AND dab.id = ANY(${redactIds}::uuid[])`.execute(ctx.trx);
      }
      add('ludy_crm.dy_action_bundle.items', bundleLocks.length);
    }

    // Per-rep Dy writing style optional default sign-off (#9314, #9714): clear AFTER locking ludy_crm.dy_action_bundle
    // so lock order matches crm.dy_bundle.approve (dy_action_bundle -> rep_style_profile) and avoids AB-BA deadlocks.
    if (!shortNumber) {
      const repSignOffPred = freeTextMatch(probe, sql.ref('rsp.default_sign_off'));
      const { rows: clearedRepSignOffs } = await sql<{ id: string }>`
        UPDATE ludy_crm.rep_style_profile rsp
           SET default_sign_off = NULL,
               updated_at = ${ctx.now}
         WHERE rsp.org_id = ${ctx.orgId}::uuid
           AND rsp.default_sign_off IS NOT NULL
           AND ${repSignOffPred}
         RETURNING rsp.id`.execute(ctx.trx);
      add('ludy_crm.rep_style_profile.default_sign_off', clearedRepSignOffs.length);
    }

    // 2-Way Sales Rep Mailbox Sync (#13111, Wave J4): invoke the owner-only SECURITY DEFINER helper
    // `ludy_crm.rep_mailbox_private_erase` so BOTH shared_with_crm and other reps' private_to_rep messages
    // and Dy proposals (including merged-duplicate rows filed under a keeper, contact-point matches, and
    // Cc-only / free-text mentions) are redacted atomically without leaking private text to the owner.
    {
      const mailboxPartyIds = parties.map((p) => p.id);
      const { rows: mailboxEraseRows } = await sql<{
        from_count: string | number;
        to_count: string | number;
        subject_count: string | number;
        snippet_count: string | number;
        body_count: string | number;
        proposal_summary_count: string | number;
        proposal_title_count: string | number;
      }>`
        SELECT from_count, to_count, subject_count, snippet_count, body_count,
               proposal_summary_count, proposal_title_count
          FROM ludy_crm.rep_mailbox_private_erase(
            ${probe.kind},
            ${probeValue(probe)},
            ${mailboxPartyIds}::uuid[],
            ${shortNumber}
          )`.execute(ctx.trx);
      const counts = mailboxEraseRows[0];
      if (counts) {
        add('ludy_crm.rep_mailbox_message.from_email', Number(counts.from_count));
        add('ludy_crm.rep_mailbox_message.to_emails', Number(counts.to_count));
        add('ludy_crm.rep_mailbox_message.subject', Number(counts.subject_count));
        add('ludy_crm.rep_mailbox_message.snippet', Number(counts.snippet_count));
        add('ludy_crm.rep_mailbox_message.body_text', Number(counts.body_count));
        add('ludy_crm.rep_mailbox_proposal.summary', Number(counts.proposal_summary_count));
        add('ludy_crm.rep_mailbox_proposal.proposed_task_title', Number(counts.proposal_title_count));
      }
    }

    // Ludy Mail (#13487, ADR-0071): redact accessible shared and own-mailbox rows under RLS
    // (other users' private mailboxes remain strictly hidden per ADR-0071).
    // Clears sanitized_html_key whenever a message is redacted so /api/mail/message-preview never serves stale PII,
    // and invalidates draft_version/draft_content_hash + reverts queued->draft so erased content cannot send without fresh approval.
    {
      const fromMatch = columnMatch('email', probe, sql.ref('m.from_address'));
      if (fromMatch) {
        const { rows: redactedFrom } = await sql<{ id: string }>`
          UPDATE ludy_mail.message m
             SET from_address = 'redacted@erased.invalid',
                 from_name = NULL,
                 sanitized_html_key = NULL,
                 pii_erased_at = ${ctx.now},
                 draft_version = CASE WHEN m.status IN ('draft', 'queued') THEN m.draft_version + 1 ELSE m.draft_version END,
                 draft_content_hash = CASE WHEN m.status IN ('draft', 'queued') THEN NULL ELSE m.draft_content_hash END,
                 status = CASE WHEN m.status = 'queued' THEN 'draft' ELSE m.status END,
                 external_call_key = CASE WHEN m.status = 'queued' THEN NULL ELSE m.external_call_key END,
                 updated_at = ${ctx.now}
           WHERE m.org_id = ${ctx.orgId}::uuid
             AND ${fromMatch}
           RETURNING m.id`.execute(ctx.trx);
        add('ludy_mail.message.from_address', redactedFrom.length);
        add('ludy_mail.message.from_name', redactedFrom.length);
      }
      if (!shortNumber) {
        const redactAddrArray = (col: RawBuilder<unknown>) => sql`
          COALESCE(
            (
              SELECT pg_catalog.jsonb_agg(
                CASE
                  WHEN pg_catalog.jsonb_typeof(elem) = 'object' THEN
                    pg_catalog.jsonb_build_object(
                      'email', CASE WHEN ${freeTextMatch(probe, sql`COALESCE(elem ->> 'email', '')`)} THEN 'redacted@erased.invalid' ELSE elem ->> 'email' END,
                      'name', CASE WHEN elem ? 'name' AND ${freeTextMatch(probe, sql`COALESCE(elem ->> 'name', '')`)} THEN ${REDACTED_MARK} ELSE elem ->> 'name' END
                    )
                  WHEN pg_catalog.jsonb_typeof(elem) = 'string' AND ${freeTextMatch(probe, sql`(elem #>> '{}')`)}
                    THEN pg_catalog.to_jsonb(${REDACTED_MARK}::text)
                  ELSE elem
                END
              )
              FROM pg_catalog.jsonb_array_elements(${col}) AS elem
            ),
            '[]'::jsonb
          )`;
        const msgFromNamePred = sql`m.from_name IS NOT NULL AND ${freeTextMatch(probe, sql.ref('m.from_name'))}`;
        const msgToPred = freeTextMatch(probe, sql.ref('m.to_addresses'));
        const msgCcPred = freeTextMatch(probe, sql.ref('m.cc_addresses'));
        const msgBccPred = freeTextMatch(probe, sql.ref('m.bcc_addresses'));
        const msgReplyToPred = freeTextMatch(probe, sql.ref('m.reply_to_addresses'));
        const msgSubjPred = freeTextMatch(probe, sql.ref('m.subject'));
        const msgBodyPred = freeTextMatch(probe, sql.ref('m.body_text'));
        const { rows: msgRedacted } = await sql<{
          from_name_hit: boolean;
          to_hit: boolean;
          cc_hit: boolean;
          bcc_hit: boolean;
          reply_to_hit: boolean;
          subj_hit: boolean;
          body_hit: boolean;
        }>`
          WITH matched AS (
            SELECT m.org_id, m.id,
                   (${msgFromNamePred}) AS from_name_hit,
                   (${msgToPred}) AS to_hit,
                   (${msgCcPred}) AS cc_hit,
                   (${msgBccPred}) AS bcc_hit,
                   (${msgReplyToPred}) AS reply_to_hit,
                   (${msgSubjPred}) AS subj_hit,
                   (${msgBodyPred}) AS body_hit
              FROM ludy_mail.message m
             WHERE m.org_id = ${ctx.orgId}::uuid
               AND (${msgFromNamePred} OR ${msgToPred} OR ${msgCcPred} OR ${msgBccPred} OR ${msgReplyToPred} OR ${msgSubjPred} OR ${msgBodyPred})
             FOR UPDATE
          )
          UPDATE ludy_mail.message m
             SET from_name = CASE WHEN matched.from_name_hit THEN NULL ELSE m.from_name END,
                 to_addresses = CASE WHEN matched.to_hit THEN ${redactAddrArray(sql.ref('m.to_addresses'))} ELSE m.to_addresses END,
                 cc_addresses = CASE WHEN matched.cc_hit THEN ${redactAddrArray(sql.ref('m.cc_addresses'))} ELSE m.cc_addresses END,
                 bcc_addresses = CASE WHEN matched.bcc_hit THEN ${redactAddrArray(sql.ref('m.bcc_addresses'))} ELSE m.bcc_addresses END,
                 reply_to_addresses = CASE WHEN matched.reply_to_hit THEN ${redactAddrArray(sql.ref('m.reply_to_addresses'))} ELSE m.reply_to_addresses END,
                 subject = CASE WHEN matched.subj_hit THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('m.subject'), REDACTED_MARK)}, 1000) ELSE m.subject END,
                 body_text = CASE WHEN matched.body_hit THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('m.body_text'), REDACTED_MARK)}, 200000) ELSE m.body_text END,
                 sanitized_html_key = NULL,
                 pii_erased_at = ${ctx.now},
                 draft_version = CASE WHEN m.status IN ('draft', 'queued') THEN m.draft_version + 1 ELSE m.draft_version END,
                 draft_content_hash = CASE WHEN m.status IN ('draft', 'queued') THEN NULL ELSE m.draft_content_hash END,
                 status = CASE WHEN m.status = 'queued' THEN 'draft' ELSE m.status END,
                 external_call_key = CASE WHEN m.status = 'queued' THEN NULL ELSE m.external_call_key END,
                 updated_at = ${ctx.now}
            FROM matched
           WHERE m.org_id = matched.org_id
             AND m.id = matched.id
          RETURNING matched.from_name_hit, matched.to_hit, matched.cc_hit, matched.bcc_hit, matched.reply_to_hit, matched.subj_hit, matched.body_hit`.execute(ctx.trx);
        add('ludy_mail.message.from_name', msgRedacted.filter((r) => r.from_name_hit).length);
        add('ludy_mail.message.to_addresses', msgRedacted.filter((r) => r.to_hit).length);
        add('ludy_mail.message.cc_addresses', msgRedacted.filter((r) => r.cc_hit).length);
        add('ludy_mail.message.bcc_addresses', msgRedacted.filter((r) => r.bcc_hit).length);
        add('ludy_mail.message.reply_to_addresses', msgRedacted.filter((r) => r.reply_to_hit).length);
        add('ludy_mail.message.subject', msgRedacted.filter((r) => r.subj_hit).length);
        add('ludy_mail.message.body_text', msgRedacted.filter((r) => r.body_hit).length);

        const thrSubjPred = freeTextMatch(probe, sql.ref('t.subject'));
        const thrSnipPred = freeTextMatch(probe, sql.ref('t.snippet'));
        const thrPartPred = freeTextMatch(probe, sql.ref('t.participants'));
        const thrAiSumPred = freeTextMatch(probe, sql.ref('t.ai_summary'));
        const thrAiActPred = freeTextMatch(probe, sql.ref('t.ai_action_items'));
        const { rows: thrRedacted } = await sql<{
          subj_hit: boolean;
          snip_hit: boolean;
          part_hit: boolean;
          sum_hit: boolean;
          act_hit: boolean;
        }>`
          WITH matched AS (
            SELECT t.org_id, t.id,
                   (${thrSubjPred}) AS subj_hit,
                   (${thrSnipPred}) AS snip_hit,
                   (${thrPartPred}) AS part_hit,
                   (t.ai_summary IS NOT NULL AND ${thrAiSumPred}) AS sum_hit,
                   (t.ai_action_items IS NOT NULL AND ${thrAiActPred}) AS act_hit
              FROM ludy_mail.thread t
             WHERE t.org_id = ${ctx.orgId}::uuid
               AND (${thrSubjPred} OR ${thrSnipPred} OR ${thrPartPred} OR (t.ai_summary IS NOT NULL AND ${thrAiSumPred}) OR (t.ai_action_items IS NOT NULL AND ${thrAiActPred}))
             FOR UPDATE
          )
          UPDATE ludy_mail.thread t
             SET subject = CASE WHEN matched.subj_hit THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.subject'), REDACTED_MARK)}, 1000) ELSE t.subject END,
                 snippet = CASE WHEN matched.snip_hit THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.snippet'), REDACTED_MARK)}, 600) ELSE t.snippet END,
                 participants = CASE WHEN matched.part_hit THEN ${redactAddrArray(sql.ref('t.participants'))} ELSE t.participants END,
                 ai_summary = CASE WHEN matched.sum_hit THEN pg_catalog.left(${freeTextRedact(probe, sql.ref('t.ai_summary'), REDACTED_MARK)}, 2000) ELSE t.ai_summary END,
                 ai_action_items = CASE WHEN matched.act_hit THEN '[]'::jsonb ELSE t.ai_action_items END,
                 updated_at = ${ctx.now}
            FROM matched
           WHERE t.org_id = matched.org_id
             AND t.id = matched.id
          RETURNING matched.subj_hit, matched.snip_hit, matched.part_hit, matched.sum_hit, matched.act_hit`.execute(ctx.trx);
        add('ludy_mail.thread.subject', thrRedacted.filter((r) => r.subj_hit).length);
        add('ludy_mail.thread.snippet', thrRedacted.filter((r) => r.snip_hit).length);
        add('ludy_mail.thread.participants', thrRedacted.filter((r) => r.part_hit).length);
        add('ludy_mail.thread.ai_summary', thrRedacted.filter((r) => r.sum_hit).length);
        add('ludy_mail.thread.ai_action_items', thrRedacted.filter((r) => r.act_hit).length);

        const attFilePred = freeTextMatch(probe, sql.ref('a.filename'));
        const { rows: attRedacted } = await sql<{ id: string; message_id: string }>`
          UPDATE ludy_mail.message_attachment a
             SET filename = COALESCE(NULLIF(pg_catalog.left(${freeTextRedact(probe, sql.ref('a.filename'), REDACTED_MARK)}, 512), ''), ${REDACTED_MARK})
           WHERE a.org_id = ${ctx.orgId}::uuid
             AND ${attFilePred}
           RETURNING a.id, a.message_id`.execute(ctx.trx);
        add('ludy_mail.message_attachment.filename', attRedacted.length);
        if (attRedacted.length > 0) {
          const affectedMsgIds = [...new Set(attRedacted.map((r) => r.message_id))];
          await sql`
            UPDATE ludy_mail.message m
               SET draft_version = m.draft_version + 1,
                   draft_content_hash = NULL,
                   status = CASE WHEN m.status = 'queued' THEN 'draft' ELSE m.status END,
                   external_call_key = CASE WHEN m.status = 'queued' THEN NULL ELSE m.external_call_key END,
                   updated_at = ${ctx.now}
             WHERE m.org_id = ${ctx.orgId}::uuid
               AND m.id = ANY(${affectedMsgIds}::uuid[])
               AND m.status IN ('draft', 'queued')`.execute(ctx.trx);
        }
      }
    }

    // Recurring sales invoice schedules (#10100, Wave 5C-A1; Refs #10099): runs outside if (!shortNumber) so structured
    // buyer fields and erased buyer_party_id references are cleared even for 8-9 digit probes; only free-text name & note
    // are gated on !shortNumber. Matching a buyer by party, tax code, or email clears all 4 buyer fields on the template.
    const recurringSalesPartyIds = parties.map((p) => p.id);
    const rsName = !shortNumber ? freeTextMatch(probe, sql.ref('s.name')) : sql<boolean>`false`;
    const rsTax = columnMatch('tax_code', probe, sql.ref('s.buyer_tax_code')) ?? sql<boolean>`false`;
    const rsBuyerName = columnMatch('name', probe, sql.ref('s.buyer_name')) ?? sql<boolean>`false`;
    const rsBuyerAddr = columnMatch('address', probe, sql.ref('s.buyer_address')) ?? sql<boolean>`false`;
    const rsBuyerEmail = columnMatch('email', probe, sql.ref('s.buyer_email')) ?? sql<boolean>`false`;
    const rsNote = !shortNumber ? freeTextMatch(probe, sql.ref('s.note')) : sql<boolean>`false`;
    const rsParty =
      recurringSalesPartyIds.length > 0
        ? sql<boolean>`s.buyer_party_id = ANY(${recurringSalesPartyIds}::uuid[])`
        : sql<boolean>`false`;
    const rsBuyer = sql<boolean>`(${rsTax} OR ${rsBuyerEmail} OR ${rsParty})`;
    const rsNameOld = !shortNumber ? freeTextMatch(probe, sql.ref('o.name')) : sql<boolean>`false`;
    const rsTaxOld = columnMatch('tax_code', probe, sql.ref('o.buyer_tax_code')) ?? sql<boolean>`false`;
    const rsBuyerNameOld = columnMatch('name', probe, sql.ref('o.buyer_name')) ?? sql<boolean>`false`;
    const rsBuyerAddrOld = columnMatch('address', probe, sql.ref('o.buyer_address')) ?? sql<boolean>`false`;
    const rsBuyerEmailOld = columnMatch('email', probe, sql.ref('o.buyer_email')) ?? sql<boolean>`false`;
    const rsNoteOld = !shortNumber ? freeTextMatch(probe, sql.ref('o.note')) : sql<boolean>`false`;
    const rsPartyOld =
      recurringSalesPartyIds.length > 0
        ? sql<boolean>`o.buyer_party_id = ANY(${recurringSalesPartyIds}::uuid[])`
        : sql<boolean>`false`;
    const rsBuyerOld = sql<boolean>`(${rsTaxOld} OR ${rsBuyerEmailOld} OR ${rsPartyOld})`;
    const { rows: recurringSalesRows } = await sql<{
      name: boolean;
      buyer_tax_code: boolean;
      buyer_name: boolean;
      buyer_address: boolean;
      buyer_email: boolean;
      note: boolean;
    }>`
      UPDATE ludy_finance.recurring_sales_invoice s
         SET name = CASE WHEN ${rsName} THEN COALESCE(
               NULLIF(pg_catalog.btrim(pg_catalog.left(${freeTextRedact(probe, sql.ref('s.name'), REDACTED_MARK)}, 200)), ''),
               ${REDACTED_MARK}
             ) ELSE s.name END,
             buyer_tax_code = CASE WHEN ${rsBuyer} THEN NULL ELSE s.buyer_tax_code END,
             buyer_name = CASE WHEN (${rsBuyerName} OR ${rsBuyer}) THEN NULL ELSE s.buyer_name END,
             buyer_address = CASE WHEN (${rsBuyerAddr} OR ${rsBuyer}) THEN NULL ELSE s.buyer_address END,
             buyer_email = CASE WHEN ${rsBuyer} THEN NULL ELSE s.buyer_email END,
             note = CASE WHEN ${rsNote} THEN NULL ELSE s.note END,
             updated_at = ${ctx.now}
        FROM ludy_finance.recurring_sales_invoice o
       WHERE o.org_id = s.org_id
         AND o.id = s.id
         AND s.org_id = ${ctx.orgId}::uuid
         AND (${rsName} OR ${rsBuyer} OR ${rsBuyerName} OR ${rsBuyerAddr} OR ${rsNote})
       RETURNING
         ${rsNameOld} AS name,
         (${rsBuyerOld} AND o.buyer_tax_code IS NOT NULL) AS buyer_tax_code,
         ((${rsBuyerNameOld} OR ${rsBuyerOld}) AND o.buyer_name IS NOT NULL) AS buyer_name,
         ((${rsBuyerAddrOld} OR ${rsBuyerOld}) AND o.buyer_address IS NOT NULL) AS buyer_address,
         (${rsBuyerOld} AND o.buyer_email IS NOT NULL) AS buyer_email,
         ${rsNoteOld} AS note`.execute(ctx.trx);
    add('ludy_finance.recurring_sales_invoice.name', recurringSalesRows.filter((r) => r.name).length);
    add('ludy_finance.recurring_sales_invoice.buyer_tax_code', recurringSalesRows.filter((r) => r.buyer_tax_code).length);
    add('ludy_finance.recurring_sales_invoice.buyer_name', recurringSalesRows.filter((r) => r.buyer_name).length);
    add('ludy_finance.recurring_sales_invoice.buyer_address', recurringSalesRows.filter((r) => r.buyer_address).length);
    add('ludy_finance.recurring_sales_invoice.buyer_email', recurringSalesRows.filter((r) => r.buyer_email).length);
    add('ludy_finance.recurring_sales_invoice.note', recurringSalesRows.filter((r) => r.note).length);

    // What stays, with its reason: the finder's answer after the erasure (the cleared values no longer match);
    // skip recounting pending note attachments here since erase already queried both pending and failed attachment queues.
    const after = await findPersonalData(ctx.trx, ctx.orgId, probe, false, documentedPartyIds, {
      includePendingNoteAttachments: false,
      includeLegacyConsentEvents: false,
    });
    // Count all unredacted quote_excerpt rows skipped by shortNumber in one org-scoped aggregate (both readable rows
    // beyond PERSONAL_DATA_ROW_LIMIT and unreadable, expired, or deleted meeting rows omitted by findPersonalData),
    // keeping kept[] accurate and count-only without leaking text or meeting IDs (#4600).
    const shortQuoteExcerptCount = shortNumber
      ? Number(
          (
            await sql<{ rows: string }>`
              SELECT pg_catalog.count(*)::text AS rows
                FROM ludy_projects.roadmap_signal s
               WHERE s.org_id = ${ctx.orgId}::uuid
                 AND s.quote_excerpt IS NOT NULL
                 AND ${freeTextMatch(probe, sql.ref('s.quote_excerpt'))}`.execute(ctx.trx)
          ).rows[0]?.rows ?? 0,
        )
      : 0;
    const shortOperatorNoteCount = shortNumber
      ? Number(
          (
            await sql<{ rows: string }>`
              SELECT pg_catalog.count(*)::text AS rows
                FROM ludy_email.subscription s
               WHERE s.org_id = ${ctx.orgId}::uuid
                 AND s.operator_note IS NOT NULL
                 AND ${freeTextMatch(probe, sql.ref('s.operator_note'))}`.execute(ctx.trx)
          ).rows[0]?.rows ?? 0,
        )
      : 0;
    const hasLegacyCe = await hasUnvalidatedLegacyConsentEvents(ctx.trx);
    const partyCpIds =
      hasLegacyCe && partyIdList.length > 0
        ? (
            await ctx.trx
              .selectFrom('ludy_kernel.contact_point')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('party_id', 'in', partyIdList)
              .execute()
          ).map((c) => c.id)
        : [];
    const consentCpIds = [...new Set([...contactPoints.map((c) => c.id), ...partyCpIds])];
    const legacyConsentEventCount = hasLegacyCe
      ? Number(
          (
            await sql<{ rows: string }>`
              SELECT pg_catalog.count(*)::text AS rows
                FROM ludy_email.consent_event ce
               WHERE ce.org_id = ${ctx.orgId}::uuid
                 AND ${legacyConsentEventMatch(probe, consentCpIds)}`.execute(ctx.trx)
          ).rows[0]?.rows ?? 0,
        )
      : 0;
    // Grouped by column and reason: rows of one column may be kept for different reasons (the default legal entity and
    // the others).
    const kept = new Map<string, { column: string; rows: number; reason: string }>();
    for (const m of after.matches) {
      if (m.column === 'ludy_email.consent_event') continue;
      if (shortNumber && (m.column === 'ludy_projects.roadmap_signal.quote_excerpt' || m.column === 'ludy_email.subscription.operator_note')) continue;
      const reason = !shortNumber
        ? m.reason
        : m.column === 'ludy_finance.misa_amis_push.reason'
          ? MISA_PUSH_REASON_SHORT_NUMBER_REASON
          : SHORT_NUMBER_COLUMNS.has(m.column)
            ? ACTIVITY_SHORT_NUMBER_REASON
            : SHORT_NUMBER_MEETING_COLUMNS.has(m.column)
              ? MEETING_TEXT_SHORT_NUMBER_REASON
              : m.column === 'ludy_kernel.mail_message.payload'
                ? PROJECT_WEEKLY_MAIL_SHORT_NUMBER_REASON
                : m.reason;
      const group = `${m.column}\n${reason}`;
      const k = kept.get(group) ?? { column: m.column, rows: 0, reason };
      k.rows += 1;
      kept.set(group, k);
    }
    let otherVyChannelShortCount = 0;
    if (shortNumber) {
      otherVyChannelShortCount = Number(
        (
          await sql<{ rows: number }>`
            SELECT ludy_kernel.personal_data_count_vy_channels(${probe.kind}, ${probeValue(probe)}) AS rows`.execute(ctx.trx)
        ).rows[0]?.rows ?? 0,
      );
      if (otherVyChannelShortCount > 0) {
        const column = 'ludy_kernel.member_vy_channel.name';
        const group = `${column}\n${ACTIVITY_SHORT_NUMBER_REASON}`;
        const existing = kept.get(group) ?? { column, rows: 0, reason: ACTIVITY_SHORT_NUMBER_REASON };
        existing.rows += otherVyChannelShortCount;
        kept.set(group, existing);
      }
    }
    if (shortQuoteExcerptCount > 0) {
      const column = 'ludy_projects.roadmap_signal.quote_excerpt';
      kept.set(`${column}\n${ACTIVITY_SHORT_NUMBER_REASON}`, {
        column,
        rows: shortQuoteExcerptCount,
        reason: ACTIVITY_SHORT_NUMBER_REASON,
      });
    }
    if (shortOperatorNoteCount > 0) {
      const column = 'ludy_email.subscription.operator_note';
      kept.set(`${column}\n${ACTIVITY_SHORT_NUMBER_REASON}`, {
        column,
        rows: shortOperatorNoteCount,
        reason: ACTIVITY_SHORT_NUMBER_REASON,
      });
    }
    if (legacyConsentEventCount > 0) {
      const column = 'ludy_email.consent_event';
      kept.set(`${column}\n${LEGACY_CONSENT_EVENT_REASON}`, {
        column,
        rows: legacyConsentEventCount,
        reason: LEGACY_CONSENT_EVENT_REASON,
      });
    }
    // The original files behind posted entries that name these parties (issue #1009, #2334): accounting evidence the
    // erasure never deletes, held in the bucket for the legal period, including attached original e-invoice XMLs.
    const partyIds = parties.map((p) => p.id);
    if (partyIds.length > 0) {
      const { rows: held } = await sql<{ files: string; until: Date | null }>`
        WITH party_docs AS (
          SELECT d.org_id, d.source_file_id, d.proposal_id
            FROM ludy_finance.purchase_document d
            JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.source_type = 'finance.purchase_document' AND e.source_id = d.id
           WHERE d.org_id = ${ctx.orgId}::uuid AND d.party_id = ANY(${partyIds}::uuid[])
        ), doc_files AS (
          SELECT pd.org_id, pd.source_file_id AS file_id
            FROM party_docs pd
           WHERE pd.source_file_id IS NOT NULL
          UNION
          SELECT pd.org_id, x.file_id
            FROM party_docs pd
            JOIN ludy_kernel.extraction x ON x.org_id = pd.org_id AND x.original_of_proposal_id = pd.proposal_id
           WHERE pd.proposal_id IS NOT NULL
        )
        SELECT count(*) AS files,
               -- A date only when every file has a recorded hold, and then the earliest: never a date one file lacks.
               CASE WHEN bool_and(f.held_until IS NOT NULL) THEN min(f.held_until) END AS until
          FROM doc_files df
          JOIN ludy_kernel.file f ON f.org_id = df.org_id AND f.id = df.file_id`.execute(ctx.trx);
      const files = Number(held[0]?.files ?? 0);
      if (files > 0) kept.set('ludy_kernel.file', { column: 'ludy_kernel.file', rows: files, reason: heldFilesReason(held[0]?.until ?? null) });
    }
    // Meeting text the redaction could not reach (#2594): a meeting the owner cannot read that no notice covers at its text now, or the redaction itself stopped by the timeout.
    if (redaction === null || shortMeetingCounts === null) kept.set('ludy_meetings', { column: 'ludy_meetings', rows: 0, reason: MEETING_TEXT_SKIPPED_REASON });
    // A short number: the rows of meetings the owner cannot read are counted under the short-number reason (the ones they read are listed above by column, with the same reason).
    const shortNoteRows = shortNumber
      ? ((await meetingScan(ctx.trx, async () => (await sql<{ notes: string }>`SELECT notes FROM ludy_meetings.personal_note_counts(${probe.kind}, ${probeValue(probe)})`.execute(ctx.trx)).rows)) ?? []).reduce((n, c) => n + Number(c.notes), 0)
      : 0;
    const shortMeetingRows = (shortMeetingCounts ?? []).reduce((n, c) => n + Number(c.lines) + Number(c.results) + Number(c.items) + Number(c.titles), 0) + shortNoteRows;
    if (shortMeetingRows > 0) kept.set('ludy_meetings.text.short', { column: 'ludy_meetings.text', rows: shortMeetingRows, reason: MEETING_TEXT_SHORT_NUMBER_REASON });
    if (meetingsKept.rows > 0) kept.set('ludy_meetings.text', { column: 'ludy_meetings.text', rows: meetingsKept.rows, reason: UNTOLD_MEETING_REASON });
    if (noteErase === null) kept.set('ludy_meetings.meeting_note.skipped', { column: 'ludy_meetings.meeting_note', rows: 0, reason: MEETING_TEXT_SKIPPED_REASON });
    // Follow-up mail copies (#3025): the ones of a meeting the owner cannot read stay, counted; and the copies that already reached their recipients cannot be taken back.
    if (followupSkipped) kept.set('ludy_meetings.followup_mail.skipped', { column: 'ludy_meetings.followup_mail', rows: 0, reason: FOLLOWUP_MAIL_SKIPPED_REASON });
    if (followupShort > 0) kept.set('ludy_meetings.followup_mail.short', { column: 'ludy_meetings.followup_mail', rows: followupShort, reason: FOLLOWUP_MAIL_SHORT_NUMBER_REASON });
    if (followupHidden > 0) kept.set('ludy_meetings.followup_mail', { column: 'ludy_meetings.followup_mail', rows: followupHidden, reason: FOLLOWUP_MAIL_HIDDEN_REASON });
    if (followupDelivered > 0) kept.set('ludy_kernel.mail_message.payload', { column: 'ludy_kernel.mail_message.payload', rows: followupDelivered, reason: FOLLOWUP_MAIL_DELIVERED_REASON });
    if (projectWeeklyDelivered > 0) {
      kept.set('ludy_kernel.mail_message.payload.projects', {
        column: 'ludy_kernel.mail_message.payload',
        rows: projectWeeklyDelivered,
        reason: PROJECT_WEEKLY_MAIL_DELIVERED_REASON,
      });
    }
    // The voices of the meetings that held the value stay until their retention dates: a voice cannot be edited out. The owner deletes a meeting at once with meetings.meeting.owner_delete.
    if (mediaOf.some((m) => m.audio)) kept.set('ludy_meetings.audio', { column: 'ludy_meetings.audio', rows: media.audio.length + media.audioHidden, reason: meetingMediaReason('audio', media.audio, media.audioHidden) });
    if (mediaOf.some((m) => m.video)) kept.set('ludy_meetings.video', { column: 'ludy_meetings.video', rows: media.video.length + media.videoHidden, reason: meetingMediaReason('video', media.video, media.videoHidden) });
    // What each member's Vy keeps privately (ADR-0049): sealed to its member, so the erasure cannot read it; it expires on its own. Counted per org, never read.
    const vyResults = Number(
      (await sql<{ n: string }>`SELECT COALESCE(pg_catalog.sum(results), 0)::text AS n FROM ludy_kernel.member_vy_private_counts()`.execute(ctx.trx)).rows[0]?.n ?? 0,
    );
    const meetingCounts = (
      await sql<{ translations: string }>`SELECT COALESCE(pg_catalog.sum(translations), 0)::text AS translations FROM ludy_meetings.member_private_counts()`.execute(ctx.trx)
    ).rows[0];
    if (minutesEnvelopes.kept > 0) kept.set('ludy_sign.envelope.meeting_minutes', { column: 'ludy_sign.envelope', rows: minutesEnvelopes.kept, reason: MEETING_MINUTES_ENVELOPE_REASON });
    if (vyResults > 0) kept.set('ludy_kernel.member_vy_result.body', { column: 'ludy_kernel.member_vy_result.body', rows: vyResults, reason: MEMBER_VY_RESULT_REASON });
    // A member's translations of meetings (#3584): private to that member, counted per org as the results are, never read.
    // Matching live_line rows are now scanned and redacted in-place via personal_erase (and un-notified ones reported in ludy_meetings.text).
    const vyTranslations = Number(meetingCounts?.translations ?? 0);
    if (vyTranslations > 0) kept.set('ludy_meetings.translation.body', { column: 'ludy_meetings.translation.body', rows: vyTranslations, reason: MEMBER_TRANSLATION_REASON });
    const vyBriefLines = Number(
      (await sql<{ n: string }>`SELECT COALESCE(pg_catalog.sum(brief_lines), 0)::text AS n FROM ludy_meetings.morning_brief_lines_counts()`.execute(ctx.trx)).rows[0]?.n ?? 0,
    );
    if (vyBriefLines > 0) kept.set('ludy_meetings.morning_brief_lines.lines', { column: 'ludy_meetings.morning_brief_lines.lines', rows: vyBriefLines, reason: MEMBER_BRIEF_LINES_REASON });
    const summaryMailPreviews = Number(
      (await sql<{ n: string }>`SELECT COALESCE(pg_catalog.sum(preview_rows), 0)::text AS n FROM ludy_meetings.summary_mail_preview_counts()`.execute(ctx.trx)).rows[0]?.n ?? 0,
    );
    if (summaryMailPreviews > 0) {
      kept.set('ludy_meetings.summary_mail_preview.summary', {
        column: 'ludy_meetings.summary_mail_preview.summary',
        rows: summaryMailPreviews,
        reason: MEMBER_SUMMARY_MAIL_PREVIEW_REASON,
      });
    }
    const memberBriefDrafts = Number(
      (await sql<{ n: string }>`SELECT COALESCE(pg_catalog.sum(drafts), 0)::text AS n FROM ludy_meetings.meeting_brief_draft_counts()`.execute(ctx.trx)).rows[0]?.n ?? 0,
    );
    if (memberBriefDrafts > 0) kept.set('ludy_meetings.meeting_brief_draft.body', { column: 'ludy_meetings.meeting_brief_draft.body', rows: memberBriefDrafts, reason: MEMBER_BRIEF_DRAFT_REASON });
    // Private items no notice named: counted, never listed (the finder's privateItems after the erasure).
    if (untold.notes > 0) kept.set('ludy_notes.note', { column: 'ludy_notes.note', rows: untold.notes, reason: UNTOLD_PRIVATE_REASON });
    if (untold.todos > 0) kept.set('ludy_notes.todo', { column: 'ludy_notes.todo', rows: untold.todos, reason: UNTOLD_PRIVATE_REASON });
    // Meeting text the search could not read in time: said in the answer, never left out silently (#2594).
    if (after.meetingTextSkipped) kept.set('ludy_meetings', { column: 'ludy_meetings', rows: 0, reason: MEETING_TEXT_SKIPPED_REASON });
    // Invoice reads, proposals and file names that copy the value (#6389): never removed here, always said. A scan the timeout stopped is said too, never left as "nothing found".
    for (const d of after.documentReads ?? []) kept.set(`${d.column}.${d.handling}`, { column: d.column, rows: d.rows, reason: d.reason });
    if (after.documentReadsSkipped) kept.set('ludy_kernel.extraction.result.skipped', { column: 'ludy_kernel.extraction.result', rows: 0, reason: INVOICE_READ_SKIPPED_REASON });
    if (pendingSharedAttachments > 0) {
      kept.set('ludy_notes.attachment.extracted_text', {
        column: 'ludy_notes.attachment.extracted_text',
        rows: pendingSharedAttachments,
        reason: PENDING_NOTE_ATTACHMENT_REASON,
      });
    }
    if (failedSharedAttachments > 0) {
      kept.set('ludy_notes.attachment.extracted_text.failed', {
        column: 'ludy_notes.attachment.extracted_text',
        rows: failedSharedAttachments,
        reason: FAILED_NOTE_ATTACHMENT_REASON,
      });
    }
    if (pendingPrivateAttachments > 0) {
      kept.set('ludy_notes.attachment', {
        column: 'ludy_notes.attachment',
        rows: pendingPrivateAttachments,
        reason: PENDING_PRIVATE_NOTE_ATTACHMENT_REASON,
      });
    }
    if (failedPrivateAttachments > 0) {
      kept.set('ludy_notes.attachment.failed', {
        column: 'ludy_notes.attachment',
        rows: failedPrivateAttachments,
        reason: FAILED_PRIVATE_NOTE_ATTACHMENT_REASON,
      });
    }
    const keptRows = new Map<string, number>();
    for (const k of kept.values()) {
      // Never write private attachment counts (ludy_notes.attachment) or other members' private Vy channel counts
      // to audit_event, which admins can list/export (#5127, #13588).
      if (k.column === 'ludy_notes.attachment') continue;
      const auditedRows =
        k.column === 'ludy_kernel.member_vy_channel.name' && k.reason === ACTIVITY_SHORT_NUMBER_REASON
          ? Math.max(0, k.rows - otherVyChannelShortCount)
          : k.rows;
      if (auditedRows > 0) keptRows.set(k.column, (keptRows.get(k.column) ?? 0) + auditedRows);
    }
    // Unexpired sealed org exports (#6048): kept intact until expires_at (+1 day retention) so archive verification
    // and audit trail integrity hold; report count and latest expiry to the owner without exposing manifest keys or PII.
    const { rows: sealedExportRows } = await sql<{ count: number; latest_expires_at: Date | null }>`
      WITH export_records AS MATERIALIZED (
        SELECT a.detail ->> 'manifest_key' AS manifest_key,
               a.detail ->> 'expires_at' AS expires_at_text
          FROM ludy_kernel.audit_event a
         WHERE a.org_id = ${ctx.orgId}::uuid
           AND a.occurred_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${EXPORT_RETENTION_MAX_DAYS + 1}::int)
           AND a.command = 'kernel.org.export.record'
           AND a.outcome = 'ok'
           AND a.actor_type = 'system'
           AND a.detail ->> 'format' = ${EXPORT_FORMAT}
           AND NULLIF(a.detail ->> 'manifest_key', '') IS NOT NULL
           AND a.detail ->> 'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      ), live_exports AS (
        SELECT manifest_key,
               pg_catalog.max(expires_at_text::timestamptz) AS expires_at
          FROM export_records
         WHERE expires_at_text::timestamptz > pg_catalog.now()
         GROUP BY manifest_key
      )
      SELECT pg_catalog.count(*)::int AS count,
             pg_catalog.max(expires_at) AS latest_expires_at
        FROM live_exports`.execute(ctx.trx);
    const sealedExportCount = Number(sealedExportRows[0]?.count ?? 0);
    const sealedExportLatest = sealedExportRows[0]?.latest_expires_at ?? null;
    const sealedExports =
      sealedExportCount > 0 && sealedExportLatest
        ? { count: sealedExportCount, latestExpiresAt: new Date(sealedExportLatest).toISOString() }
        : undefined;
    const result: PersonalDataErasure = {
      erased: [...erased].map(([column, rows]) => ({ column, rows })),
      ...((noteErase ?? []).length > 0 ? { meetingNotes: noteErase ?? [] } : {}),
      kept: [...kept.values()].map((k) => ({ column: k.column, rows: k.rows, reason: k.reason })),
      ...(sealedExports ? { sealedExports } : {}),
    };
    const auditedErased = new Map(erased);
    if (otherVyChannelErasedCount > 0) {
      const col = 'ludy_kernel.member_vy_channel.name';
      const remaining = Math.max(0, (auditedErased.get(col) ?? 0) - otherVyChannelErasedCount);
      if (remaining > 0) auditedErased.set(col, remaining);
      else auditedErased.delete(col);
    }
    // Counts and ids only: the value and the text never reach the audit log, nor do other members' private Vy channel counts (#13588).
    ctx.audit({
      kind: probe.kind,
      erased: Object.fromEntries(auditedErased),
      kept: Object.fromEntries(keptRows),
      kept_parties: keptParties,
      follow_up_mails: followupMails,
      private_vy_results_dropped: privateResultsDropped,
      minutes_envelopes_voided: minutesEnvelopes.voided,
      minutes_envelopes_kept: minutesEnvelopes.kept,
      minutes_envelope_mails: minutesEnvelopes.mails,
      minutes_envelopes_erased: minutesEnvelopes.erased,
      tracker_alert_mails: trackerAlertMails,
      project_weekly_mails: projectWeeklyMails,
      private_deleted: { notes: privateRows.flatMap((r) => r.note_ids), todos: privateRows.flatMap((r) => r.todo_ids) },
      ...(sealedExports ? { sealed_exports: sealedExports.count } : {}),
    });
    return result;
  },
});

export const personalDataCommands = [personalDataFind, personalDataNotify, personalDataErase];
