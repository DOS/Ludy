// Kysely types for the Ludy schemas: the types generated from the migrated database (./generated/database.ts,
// `pnpm db:types`, issue #48) with the refinements the catalog cannot express, such as CHECK-constraint unions and
// columns only a trigger or a definer writes. numeric, int8 and date columns are strings (see the pool type parsers);
// timestamptz is Date.
//
// The generated Database holds only the tables ludy_tenant may read. ludy_kernel.user_account (identity) and the
// other control-plane tables (plan §3.6, Decision 14) have no Kysely type on purpose: tenant code reaches them only
// through definers (ludy_kernel.member_profiles, identity_resolve, my_orgs and the like), so a direct selectFrom does
// not compile. The invariant test control-plane-reads.test.ts catches raw SQL.
import type { ColumnType, Generated, InsertType, SelectType, UpdateType } from 'kysely';
import type * as G from './generated/database.ts';

// A refinement narrows what a column holds (a CHECK-constraint union) or restricts how it is written (never, insert
// only); it never contradicts the database. Each refined column must exist in the generated table, its select type
// must fit the generated one, it is nullable exactly when the column is, and it is optional on insert only when the
// column has a default or is nullable, unless the column is listed as assigned by a trigger (the third parameter).
// A migration that renames, retypes, changes the nullability or drops the default of a refined column fails
// typecheck here until the refinement follows (the default check means little for a column ludy_tenant may not
// insert, whose insert type is undefined). The generated write types follow ludy_tenant's privileges (issue #266):
// a column the role may not insert or update has the write type G.NotGranted there, which a refinement keeps
// whatever it says, so a refinement cannot make a forbidden write compile; a refinement's never is treated the same.
//
// Each CHECK-constraint union is a const array below with the type derived from it; check-unions.db.test.ts
// compares every such array with the values its CHECK constraint allows on a freshly migrated database, and fails
// when a migration widens or narrows the constraint without the union following.

// Kysely lets an insert omit a column whose insert type takes undefined or null.
type Optional<T> = undefined extends T ? true : null extends T ? true : false;
type NullMismatch<Column, Refined> = unknown extends SelectType<Column> // json: null is part of unknown
  ? never
  : null extends SelectType<Column>
    ? null extends SelectType<Refined>
      ? never
      : 'the column is nullable in the database'
    : never;
type DefaultMismatch<Column, Refined, ByTrigger extends boolean> = Optional<InsertType<Refined>> extends true
  ? Optional<InsertType<Column>> extends true
    ? never
    : ByTrigger extends true
      ? never
      : 'the column has no default in the database (list it as assigned by a trigger if one sets it)'
  : never;
type Mismatch<Column, Refined, ByTrigger extends boolean> = [SelectType<Refined>] extends [SelectType<Column>]
  ? NullMismatch<Column, Refined> | DefaultMismatch<Column, Refined, ByTrigger>
  : 'the select type does not fit the database column';
type Refinement<Table, R, ByTrigger> = {
  [K in keyof R]: K extends keyof Table
    ? [Mismatch<Table[K], R[K], K extends ByTrigger ? true : false>] extends [never]
      ? R[K]
      : Mismatch<Table[K], R[K], K extends ByTrigger ? true : false>
    : 'not a column of the generated table';
};
// The refined column under the generated column's privileges: an insert or update ludy_tenant is not granted
// (G.NotGranted) stays NotGranted whatever the refinement says, and a refinement's never becomes NotGranted too
// (Kysely drops a never column, so an object carrying it, or a table left with no writable column, would pass).
type WriteType<Column, Refined> = [Column] extends [G.NotGranted] ? G.NotGranted : [Refined] extends [never] ? G.NotGranted : Refined;
type Granted<Column, Refined> = ColumnType<
  SelectType<Refined>,
  WriteType<InsertType<Column>, InsertType<Refined>>,
  WriteType<UpdateType<Column>, UpdateType<Refined>>
>;
export type Refine<Table, R extends Refinement<Table, R, ByTrigger>, ByTrigger extends keyof R = never> = {
  [K in keyof Table]: K extends keyof R ? Granted<Table[K], R[K]> : Table[K];
};
type Tables<R extends { [K in keyof R]: K extends keyof G.Database ? unknown : 'not a table of the generated Database' }> = R;

export const PARTNER_ACCESS_AUDIT_SCOPES = [
  'finance:partner:read',
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const;
export type PartnerAccessAuditScope = (typeof PARTNER_ACCESS_AUDIT_SCOPES)[number];
export const PARTNER_ACCESS_AUDIT_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type PartnerAccessAuditHttpMethod = (typeof PARTNER_ACCESS_AUDIT_HTTP_METHODS)[number];
export type PartnerAccessAuditTable = Refine<
  G.FinancePartnerAccessAuditTable,
  {
    scope_used: ColumnType<PartnerAccessAuditScope | null, PartnerAccessAuditScope | null, never>;
    http_method: ColumnType<PartnerAccessAuditHttpMethod, PartnerAccessAuditHttpMethod, never>;
  }
>;

export const MEMBER_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const ACTOR_TYPES = ['user', 'system', 'agent'] as const;
type ActorType = (typeof ACTOR_TYPES)[number];

export const TENANT_STATUSES = ['active', 'offboarding', 'closed'] as const;
// How often the org files its VAT return (issue #318); null until an owner or admin chooses.
export const VAT_FILING_PERIODS = ['month', 'quarter'] as const;
// "Cần xác nhận trước khi ghi" (Meetings A2, #3160): which consent methods a new meeting may use.
export const MEETING_CONSENT_POLICIES = ['standard', 'strict'] as const;
export const HR_ADVANCE_CAP_MODES = ['reject', 'warn'] as const;
export type HrAdvanceCapMode = (typeof HR_ADVANCE_CAP_MODES)[number];
export const LOCALIZATION_PACKS = ['vn', 'global'] as const;
export type LocalizationPack = (typeof LOCALIZATION_PACKS)[number];

export type TenantTable = Refine<
  G.KernelTenantTable,
  {
    // 'offboarding': only owners may enter (kernel.org.offboard, issue #38); 'closed' is set by staff.
    status: Generated<(typeof TENANT_STATUSES)[number]>;
    vat_filing_period: (typeof VAT_FILING_PERIODS)[number] | null;
    meeting_consent_policy: Generated<(typeof MEETING_CONSENT_POLICIES)[number]>;
    hr_advance_cap_mode: Generated<HrAdvanceCapMode>;
    localization_pack: Generated<LocalizationPack>;
    // inbound_token is the active inbound token. Every token ever issued, retired ones included, is in
    // ludy_kernel.inbound_address, which only definers read and write; rotation is the command kernel.inbound.rotate.
  }
>;

export type TenantMemberTable = Refine<G.KernelTenantMemberTable, { role: MemberRole }>;

// The tax calendar of an org (issue #921): the obligations that apply to it and its settings (one row per org), and
// the obligations marked done per period. The rules themselves are data in @ludy/kernel-contract (tax-calendar.ts).
export const TAX_OBLIGATION_CODES = ['vat_return', 'pit_withholding', 'cit_provisional', 'cit_finalization', 'pit_finalization', 'financial_statements', 'license_fee'] as const;
export const PIT_FILING_PERIODS = ['month', 'quarter'] as const;
export type TaxProfileTable = Refine<
  G.KernelTaxProfileTable,
  {
    obligations: Generated<Array<(typeof TAX_OBLIGATION_CODES)[number]>>;
    pit_filing_period: (typeof PIT_FILING_PERIODS)[number] | null;
  }
>;
// The org-wide records a link to a legal entity can name (#1280 part 3b, ludy_kernel.record_le).
// The language of the daily brief mail (#2406): the member's choice when they opted in; NULL is Vietnamese.
export const TODAY_MAIL_LANGUAGES = ['vi', 'en'] as const;
export type TodayMailTable = Refine<G.KernelTodayMailTable, { language: ColumnType<(typeof TODAY_MAIL_LANGUAGES)[number] | null, (typeof TODAY_MAIL_LANGUAGES)[number] | null, never> }>;

export const NATIVE_PUSH_PLATFORMS = ['apns', 'fcm'] as const;
export type NativePushDeviceTable = Refine<
  G.KernelNativePushDeviceTable,
  { platform: ColumnType<(typeof NATIVE_PUSH_PLATFORMS)[number], (typeof NATIVE_PUSH_PLATFORMS)[number], never> }
>;

export const RECORD_LE_TYPES = ['kernel.party'] as const;
export type RecordLeTable = Refine<G.KernelRecordLeTable, { record_type: ColumnType<(typeof RECORD_LE_TYPES)[number], (typeof RECORD_LE_TYPES)[number], never> }>;

// Inbox items the system raises (#1720): a job that failed its last retry, in its own org; and (#2286) a mail with no
// invoice attachment but with the seller's lookup link or code, whose original invoice is needed. Only a system context
// inserts them; tenant roles update the dismissal columns only.
export const INBOX_ITEM_KINDS = ['kernel.job.dead_lettered', 'finance.invoice.original_needed'] as const;
export type InboxItemKind = (typeof INBOX_ITEM_KINDS)[number];
export type InboxItemTable = Refine<G.KernelInboxItemTable, { kind: ColumnType<InboxItemKind, InboxItemKind, never> }>;

export type TaxObligationDoneTable = Refine<G.KernelTaxObligationDoneTable, { obligation: (typeof TAX_OBLIGATION_CODES)[number] }>;

// Gapless numbering (ADR-0021 section 2, #1401): the reset policy of a document type's series in a legal entity.
// Tenant roles only read the numbering tables; the kernel's definers write them.
export const NUMBER_RESETS = ['yearly', 'monthly', 'never'] as const;
export type NumberSeriesPolicyTable = Refine<G.KernelNumberSeriesPolicyTable, { reset: (typeof NUMBER_RESETS)[number] }>;

// The calendar core (issue #1313): a member's weekly working hours and the events on their calendar. Holidays and the
// slot rules are in @ludy/kernel-contract (calendar.ts).
export const CALENDAR_EVENT_KINDS = ['manual', 'time_off', 'booking', 'google', 'microsoft', 'caldav', 'todo'] as const;
export const CALENDAR_CONNECTION_STATUSES = ['active', 'expired', 'disconnecting'] as const;
export const CALENDAR_PROVIDERS = ['google', 'microsoft', 'caldav'] as const;
export const CALENDAR_LINK_STATES = ['pending', 'written', 'removed', 'error'] as const;
export const CALENDAR_EVENT_STATUSES = ['active', 'cancelled'] as const;
export const CALENDAR_ATTENDEE_RSVP_STATUSES = ['pending', 'accepted', 'tentative', 'declined'] as const;
export type CalendarEventTable = Refine<
  G.KernelCalendarEventTable,
  {
    kind: Generated<(typeof CALENDAR_EVENT_KINDS)[number]>;
    status: Generated<(typeof CALENDAR_EVENT_STATUSES)[number]>;
  }
>;

export type CalendarEventAttendeeTable = Refine<
  G.KernelCalendarEventAttendeeTable,
  {
    rsvp_status: Generated<(typeof CALENDAR_ATTENDEE_RSVP_STATUSES)[number]>;
  }
>;

export type CalendarEventLinkTable = Refine<G.KernelCalendarEventLinkTable, { state: (typeof CALENDAR_LINK_STATES)[number] }>;
export type CalendarConnectionTable = Refine<
  G.KernelCalendarConnectionTable,
  {
    provider: ColumnType<(typeof CALENDAR_PROVIDERS)[number], (typeof CALENDAR_PROVIDERS)[number], never>;
    status: Generated<(typeof CALENDAR_CONNECTION_STATUSES)[number]>;
  }
>;

// Meeting platforms a member connects and the recordings they offer (meetings integrations C1, #3173). The recording rows are written by definers alone.
export const MEETING_PLATFORM_PROVIDERS = ['sandbox', 'google_meet', 'zoom', 'microsoft_teams'] as const;
export const MEETING_PLATFORM_CONNECTION_STATUSES = ['active', 'expired'] as const;
export const MEETING_PLATFORM_RECORDING_STATUSES = ['suggested', 'importing', 'staged', 'claimed', 'imported', 'failed', 'dismissed'] as const;
export type MeetingPlatformConnectionTable = Refine<
  G.KernelMeetingPlatformConnectionTable,
  {
    provider: ColumnType<(typeof MEETING_PLATFORM_PROVIDERS)[number], (typeof MEETING_PLATFORM_PROVIDERS)[number], never>;
    status: Generated<(typeof MEETING_PLATFORM_CONNECTION_STATUSES)[number]>;
  }
>;
export type MeetingPlatformRecordingTable = Refine<G.KernelMeetingPlatformRecordingTable, { status: ColumnType<(typeof MEETING_PLATFORM_RECORDING_STATUSES)[number], never, never> }>;

// The legal entities of an org (issue #1278): a company or other organization, a branch or other dependent unit, or a
// household or individual business. One default per org, created with the org.
export const LEGAL_ENTITY_KINDS = ['company', 'branch', 'household'] as const;
export type LegalEntityKind = (typeof LEGAL_ENTITY_KINDS)[number];
export type LegalEntityTable = Refine<G.KernelLegalEntityTable, { kind: Generated<LegalEntityKind> }>;

// The built-in roles a member can hold on top of their base role (issue #1279, plan §4.6), and their assignments: an
// org-wide role covers the whole org, a legal_entity role (external_accountant) names one legal entity. Tenant roles
// only read the three tables; ludy_kernel.role_assignment_grant() and role_assignment_revoke() write assignments.
export const ROLE_SCOPES = ['org', 'legal_entity'] as const;
export type RoleScope = (typeof ROLE_SCOPES)[number];
export type RoleTable = Refine<G.KernelRoleTable, { scope: RoleScope }>;
export type RoleAssignmentTable = Refine<G.KernelRoleAssignmentTable, { scope: RoleScope }>;

// A pending, accepted or revoked invite (issue #35). Tenant roles insert invites and may only set status,
// revoked_at and revoked_by; ludy_kernel.invite_accept() is the only writer of accepted_at and accepted_by.
export const INVITE_ROLES = ['admin', 'member', 'viewer'] as const;
export const INVITE_STATUSES = ['pending', 'accepted', 'revoked'] as const;
export type MemberInviteTable = Refine<
  G.KernelMemberInviteTable,
  {
    role: (typeof INVITE_ROLES)[number];
    token_sha256: string;
    status: Generated<(typeof INVITE_STATUSES)[number]>;
    expires_at: ColumnType<Date, Date | string, Date | string>;
    accepted_at: ColumnType<Date | null, never, never>;
    accepted_by: ColumnType<string | null, never, never>;
  }
>;

export const AUDIT_OUTCOMES = ['ok', 'pending_approval', 'denied', 'failed'] as const;

export type AuditEventTable = Refine<
  G.KernelAuditEventTable,
  {
    actor_type: ActorType;
    outcome: (typeof AUDIT_OUTCOMES)[number];
  }
>;

export const PARTY_KINDS = ['organization', 'person'] as const;
export const PARTY_SOURCE_TRUSTS = ['external', 'user', 'system'] as const;
export const PARTY_CONTACT_TRUSTS = ['unverified'] as const;

export type PartyTable = Refine<
  G.KernelPartyTable,
  {
    kind: Generated<(typeof PARTY_KINDS)[number]>;
    source_trust: Generated<(typeof PARTY_SOURCE_TRUSTS)[number]>;
    email_trust: (typeof PARTY_CONTACT_TRUSTS)[number] | null;
    phone_trust: (typeof PARTY_CONTACT_TRUSTS)[number] | null;
    actor_origin: Generated<ActorOrigin>;
  }
>;

export const CONTACT_POINT_KINDS = ['email', 'phone'] as const;
export type ContactPointKind = (typeof CONTACT_POINT_KINDS)[number];
export type ContactPointTable = Refine<
  G.KernelContactPointTable,
  {
    kind: ColumnType<ContactPointKind, ContactPointKind | undefined, G.NotGranted>;
    source_trust: Generated<(typeof PARTY_SOURCE_TRUSTS)[number]>;
  }
>;

// generation is the object version the bytes were written as (ADR-0013); null only on rows from before it.
// A file row never changes, for every role (trigger file_guard; a move to another org is refused by RLS): ludy_tenant
// keeps UPDATE only to lock the row (SELECT ... FOR UPDATE), so no column has an update type here.
// social: an image uploaded for a Social post (#372); import: a spreadsheet for a module's import (#465). Neither is
// extracted or shown in the Inbox. meeting_audio and meeting_video: encrypted meeting recordings (#2576).
export const FILE_SOURCES = ['upload', 'email', 'social', 'import', 'meeting_audio', 'meeting_video', 'sign_document', 'sign_sealed', 'sign_certificate', 'sign_attachment', 'sign_deposit_qr', 'sign_template_docx', 'agreement', 'expense_receipt', 'hr_evidence', 'user_avatar'] as const;
type Frozen<T> = ColumnType<SelectType<T>, InsertType<T>, G.NotGranted>;
export type FileTable = Refine<
  G.KernelFileTable,
  { [K in Exclude<keyof G.KernelFileTable, 'source'>]: Frozen<G.KernelFileTable[K]> } & { source: Frozen<(typeof FILE_SOURCES)[number]> }
>;

export const FILE_UPLOAD_PURPOSES = ['document', 'social', 'import', 'meeting_audio', 'meeting_video', 'sign_document', 'agreement', 'expense_receipt', 'hr_evidence', 'hr_self_document'] as const;
export type FileUploadPurpose = (typeof FILE_UPLOAD_PURPOSES)[number];
export type FileUploadTable = Refine<G.KernelFileUploadTable, { purpose: Generated<FileUploadPurpose> }>;

// archive: a ZIP whose entries were filed as files of their own (#314); such a run never has a proposal.
export const EXTRACTION_METHODS = ['einvoice_xml', 'pdf_text_ai', 'image_ai', 'unsupported', 'archive'] as const;
export type ExtractionMethod = (typeof EXTRACTION_METHODS)[number];

export const EXTRACTION_STATUSES = ['pending', 'done', 'failed'] as const;
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];

// requested_by is the user who asked for a re-extraction; NULL for the first extraction.
export type ExtractionTable = Refine<
  G.KernelExtractionTable,
  {
    // NULL only while a re-extraction is pending (or for one that timed out before it was read).
    method: ExtractionMethod | null;
    status: ExtractionStatus;
    // 1, 2, 3, ... per file; assigned by the database on insert (trigger extraction_assign_version).
    version: Generated<number>;
    // How many entries an archive run's result lists (#432); NULL for every other run. Set by the database from the
    // result on every insert and update (trigger extraction_entry_count), never by the code.
    entry_count: ColumnType<number | null, never, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'version' | 'legal_entity_id'
>;

// 'approved' exists only inside the transaction of kernel.proposal.approve today: it marks the proposal approved for
// its command while that command runs (the runtime's proposal state gate), and the same transaction ends 'executed'.
// 'expired' (#876) is terminal like 'rejected': a proposal left pending past its org's expiry, which nobody decides
// any more; its author may ask for it again as a new proposal.
export const PROPOSAL_STATUSES = ['pending', 'approved', 'executed', 'rejected', 'failed', 'expired'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
// Canonical roster keys a company MCP grant and its proposals may be linked to (#8293).
export const MCP_COWORKER_KEYS = ['gm', 'finance', 'sales', 'marketing'] as const;
export type McpCoworkerKey = (typeof MCP_COWORKER_KEYS)[number];

// eligible_approvers is set on every new proposal; NULL only on proposals decided before the approval policy existed.
// legal_entity_id: filled by the trigger b_legal_entity (the extraction's, the writer's or the default entity), never
// changed (#1538).
export type ProposalTable = Refine<
  G.KernelProposalTable,
  { status: Generated<ProposalStatus>; legal_entity_id: LegalEntityColumn; mcp_coworker: ColumnType<McpCoworkerKey | null, never, never> },
  'legal_entity_id'
>;
export type NotificationTable = Refine<G.KernelNotificationTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;

// Ludy Flows (#13408, Refs #13365): declarative automation flows and execution traces.
export const AUTOMATION_FLOW_STATUSES = ['draft', 'enabled', 'paused', 'archived'] as const;
export type AutomationFlowStatus = (typeof AUTOMATION_FLOW_STATUSES)[number];
export const AUTOMATION_FLOW_TRIGGER_TYPES = ['event', 'schedule'] as const;
export type AutomationFlowTriggerType = (typeof AUTOMATION_FLOW_TRIGGER_TYPES)[number];
export const AUTOMATION_FLOW_RISKS = ['R0', 'R1', 'R2', 'R3'] as const;
export type AutomationFlowRisk = (typeof AUTOMATION_FLOW_RISKS)[number];
export const AUTOMATION_FLOW_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_ai',
  'succeeded',
  'partial',
  'waiting_approval',
  'skipped',
  'failed',
  'blocked',
] as const;
export type AutomationFlowRunStatus = (typeof AUTOMATION_FLOW_RUN_STATUSES)[number];
export const AUTOMATION_FLOW_STEP_KINDS = ['action', 'ai'] as const;
export type AutomationFlowStepKind = (typeof AUTOMATION_FLOW_STEP_KINDS)[number];
export const AUTOMATION_FLOW_STEP_EXECUTION_MODES = [
  'auto_executed',
  'proposal_enqueued',
  'ai_executed',
  'ai_fallback',
  'skipped',
] as const;
export type AutomationFlowStepExecutionMode = (typeof AUTOMATION_FLOW_STEP_EXECUTION_MODES)[number];
export const AUTOMATION_FLOW_STEP_STATUSES = [
  'running',
  'succeeded',
  'waiting_approval',
  'skipped',
  'failed',
  'refused',
] as const;
export type AutomationFlowStepStatus = (typeof AUTOMATION_FLOW_STEP_STATUSES)[number];

export type AutomationFlowTable = Refine<
  G.KernelAutomationFlowTable,
  {
    status: Generated<AutomationFlowStatus>;
    trigger_type: AutomationFlowTriggerType;
    max_risk: AutomationFlowRisk;
  }
>;
export type AutomationFlowRunTable = Refine<
  G.KernelAutomationFlowRunTable,
  {
    status: AutomationFlowRunStatus;
  }
>;
export type AutomationFlowStepRunTable = Refine<
  G.KernelAutomationFlowStepRunTable,
  {
    step_kind: AutomationFlowStepKind;
    risk_tier: AutomationFlowRisk;
    execution_mode: AutomationFlowStepExecutionMode;
    status: AutomationFlowStepStatus;
  }
>;

// ADR-0029 Phase 1 (issue #79): agents in an org chart shared with humans. See the migration
// 20261018050000_crove_kernel_agents_org_chart.sql for the rules the database enforces.
export const AGENT_RISKS = ['R0', 'R1', 'R2'] as const;
export type AgentRisk = (typeof AGENT_RISKS)[number];

export type AgentTemplateTable = Refine<
  G.KernelAgentTemplateTable,
  {
    max_risk: AgentRisk;
    subscribes: string[];
    daily_run_cap: number;
  }
>;

export const AGENT_STATUSES = ['active', 'paused', 'retired'] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];
export const AGENT_KINDS = ['org_chart', 'member_vy'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];
export const MEMBER_PERMISSION_OVERRIDE_PERMISSIONS = ['vy.use'] as const;
export const MEMBER_VY_TABLE_MODES = ['read', 'write'] as const;
export const MCP_MEMBER_TABLE_MODES = ['read'] as const;
export const MEMBER_BRIEFING_TABLE_MODES = ['read'] as const;
// The write scopes an MCP proposal may be listed under (ludy_kernel.mcp_proposal_command, #3858 slice d): the same three as the grant's CHECK.
export const MCP_PROPOSAL_COMMAND_SCOPES = ['ludy.social.draft', 'ludy.engage.write', 'ludy.ads.draft'] as const;
export const MEMBER_VY_RESULT_STATUSES = ['running', 'ready', 'failed'] as const;
export type MemberVyResultStatus = (typeof MEMBER_VY_RESULT_STATUSES)[number];
export const AGENT_RUNTIMES = ['builtin', 'external'] as const;

export type AgentTable = Refine<
  G.KernelAgentTable,
  {
    runtime: Generated<(typeof AGENT_RUNTIMES)[number]>;
    kind: Generated<AgentKind>;
    status: Generated<AgentStatus>;
    max_risk: Generated<AgentRisk>;
  }
>;

// Per-org per-coworker Company Playbook / SOP (#13441, Refs #13379).
export const AGENT_PLAYBOOK_COWORKER_KEYS = ['gm', 'finance', 'sales', 'marketing', 'analytics', 'system'] as const;
export type AgentPlaybookCoworkerKey = (typeof AGENT_PLAYBOOK_COWORKER_KEYS)[number];
export type AgentPlaybookTable = Refine<
  G.KernelAgentPlaybookTable,
  {
    coworker_key: AgentPlaybookCoworkerKey;
  }
>;

// External coworker entitlements and per-member coworker chat threads (#5681, #5673).
export const ORG_COWORKER_KEYS = ['gm', 'finance', 'sales', 'marketing', 'system'] as const;
export type OrgCoworkerKey = (typeof ORG_COWORKER_KEYS)[number];
export const ORG_COWORKER_ENTITLEMENT_STATUSES = ['active', 'disabled', 'suspended'] as const;
export type OrgCoworkerEntitlementStatus = (typeof ORG_COWORKER_ENTITLEMENT_STATUSES)[number];
export const ORG_COWORKER_ENTITLEMENT_GRANT_MODES = ['company', 'member'] as const;
export type OrgCoworkerEntitlementGrantMode = (typeof ORG_COWORKER_ENTITLEMENT_GRANT_MODES)[number];

export type OrgCoworkerEntitlementTable = Refine<
  G.KernelOrgCoworkerEntitlementTable,
  {
    coworker_key: OrgCoworkerKey;
    status: OrgCoworkerEntitlementStatus;
    external_grant_mode: Generated<OrgCoworkerEntitlementGrantMode>;
  }
>;

export const ORG_EXTERNAL_LINK_STATUSES = ['active', 'suspended'] as const;
export type OrgExternalLinkStatus = (typeof ORG_EXTERNAL_LINK_STATUSES)[number];
export type OrgExternalLinkTable = Refine<
  G.KernelOrgExternalLinkTable,
  {
    status: Generated<OrgExternalLinkStatus>;
  }
>;

export type MemberCoworkerThreadTable = Refine<
  G.KernelMemberCoworkerThreadTable,
  {
    coworker_key: OrgCoworkerKey;
  }
>;

export const VY_CHANNEL_SCOPE_APPS = [
  'finance',
  'crm',
  'projects',
  'hr',
  'social',
  'ads',
  'sign',
  'meetings',
  'notes',
  'mail',
  'messenger',
  'email',
  'analytics',
  'conversations',
] as const;
export type VyChannelScopeApp = (typeof VY_CHANNEL_SCOPE_APPS)[number];

export type MemberVyChannelTable = Refine<
  G.KernelMemberVyChannelTable,
  {
    scope_app: VyChannelScopeApp | null;
  }
>;

export const VY_ACTIVITY_SUBJECT_TYPES = ['task', 'proposal', 'external_mcp_action', 'routine_run'] as const;
export type VyActivitySubjectType = (typeof VY_ACTIVITY_SUBJECT_TYPES)[number];

export const VY_ACTIVITY_STEP_KINDS = [
  'started',
  'tool_run',
  'coworker_handoff',
  'checkpoint',
  'proposal_created',
  'human_decision',
  'completed',
  'failed',
] as const;
export type VyActivityStepKind = (typeof VY_ACTIVITY_STEP_KINDS)[number];

export const VY_ACTIVITY_STEP_STATUSES = ['done', 'active', 'needs_attention', 'upcoming', 'failed'] as const;
export type VyActivityStepStatus = (typeof VY_ACTIVITY_STEP_STATUSES)[number];

export const VY_ACTIVITY_COWORKER_KEYS = ['gm', 'finance', 'sales', 'marketing', 'analytics', 'system'] as const;
export type VyActivityCoworkerKey = (typeof VY_ACTIVITY_COWORKER_KEYS)[number];

export const VY_ACTIVITY_ACTOR_TYPES = ['user', 'system', 'agent'] as const;
export type VyActivityActorType = (typeof VY_ACTIVITY_ACTOR_TYPES)[number];

export const VY_ACTIVITY_DELEGATION_STATUSES = [
  'running',
  'waiting_approval',
  'completed',
  'skipped_unhired',
  'failed',
] as const;
export type VyActivityDelegationStatus = (typeof VY_ACTIVITY_DELEGATION_STATUSES)[number];

export type VyActivityStepTable = Refine<
  G.KernelVyActivityStepTable,
  {
    subject_type: VyActivitySubjectType;
    kind: VyActivityStepKind;
    status: VyActivityStepStatus;
    coworker_key: VyActivityCoworkerKey | null;
    actor_type: VyActivityActorType;
    delegated_from_coworker: VyActivityCoworkerKey | null;
    delegated_to_coworker: VyActivityCoworkerKey | null;
    delegation_status: VyActivityDelegationStatus | null;
  }
>;

export const VY_ROUTINE_STARTER_KINDS = [
  'morning_executive_brief',
  'weekly_pipeline_stale_deals',
  'weekly_receivables_cash_risk',
  'weekly_content_campaign_pace',
  'weekly_teamwork_blockers',
  'custom',
] as const;
export type VyRoutineStarterKind = (typeof VY_ROUTINE_STARTER_KINDS)[number];

export const VY_ROUTINE_SCHEDULE_KINDS = [
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'custom_cron',
  'manual',
] as const;
export type VyRoutineScheduleKind = (typeof VY_ROUTINE_SCHEDULE_KINDS)[number];

export const VY_ROUTINE_UNHIRED_POLICIES = ['deterministic_fallback', 'skip_step', 'pause_routine'] as const;
export type VyRoutineUnhiredPolicy = (typeof VY_ROUTINE_UNHIRED_POLICIES)[number];

export const VY_ROUTINE_STATUSES = ['active', 'paused', 'halted_permission', 'halted_kill_switch', 'archived'] as const;
export type VyRoutineStatus = (typeof VY_ROUTINE_STATUSES)[number];

export const VY_ROUTINE_HALT_REASONS = [
  'owner_removed',
  'owner_lost_vy_use',
  'owner_role_downgraded',
  'owner_entity_scope_changed',
  'pdpl_erased',
  'kill_switch',
  'coworker_disabled',
  'system_paused',
] as const;
export type VyRoutineHaltReason = (typeof VY_ROUTINE_HALT_REASONS)[number];

export const VY_ROUTINE_RUN_TRIGGER_KINDS = ['scheduled', 'manual_run', 'manual_test'] as const;
export type VyRoutineRunTriggerKind = (typeof VY_ROUTINE_RUN_TRIGGER_KINDS)[number];

export const VY_ROUTINE_RUN_EXECUTION_MODES = ['open_core_deterministic', 'open_core_metered_ai', 'dos_claw_wake'] as const;
export type VyRoutineRunExecutionMode = (typeof VY_ROUTINE_RUN_EXECUTION_MODES)[number];

export const VY_ROUTINE_RUN_EXECUTION_OWNERS = ['worker', 'external_mcp'] as const;
export type VyRoutineRunExecutionOwner = (typeof VY_ROUTINE_RUN_EXECUTION_OWNERS)[number];

export const VY_ROUTINE_RUN_SOURCE_SCOPES = ['org', 'member_private'] as const;
export type VyRoutineRunSourceScope = (typeof VY_ROUTINE_RUN_SOURCE_SCOPES)[number];

export const VY_ROUTINE_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'partial',
  'failed',
  'halted',
  'skipped',
] as const;
export type VyRoutineRunStatus = (typeof VY_ROUTINE_RUN_STATUSES)[number];

export const VY_ROUTINE_PROPOSAL_COWORKER_KEYS = ['gm', 'finance', 'sales', 'marketing', 'analytics', 'system'] as const;
export type VyRoutineProposalCoworkerKey = (typeof VY_ROUTINE_PROPOSAL_COWORKER_KEYS)[number];

export type VyRoutineTable = Refine<
  G.KernelVyRoutineTable,
  {
    starter_kind: VyRoutineStarterKind | null;
    schedule_kind: VyRoutineScheduleKind;
    unhired_policy: Generated<VyRoutineUnhiredPolicy>;
    status: Generated<VyRoutineStatus>;
    halt_reason: VyRoutineHaltReason | null;
    last_run_status: VyRoutineRunStatus | null;
  }
>;

export type VyRoutineRunTable = Refine<
  G.KernelVyRoutineRunTable,
  {
    trigger_kind: VyRoutineRunTriggerKind;
    execution_mode: VyRoutineRunExecutionMode;
    execution_owner: Generated<VyRoutineRunExecutionOwner>;
    source_scope: Generated<VyRoutineRunSourceScope>;
    status: Generated<VyRoutineRunStatus>;
  }
>;

export type VyRoutineRunProposalTable = Refine<
  G.KernelVyRoutineRunProposalTable,
  {
    coworker_key: VyRoutineProposalCoworkerKey;
  }
>;

export const COWORKER_ATTACHMENT_KEYS = ['gm'] as const;
export type CoworkerAttachmentKey = (typeof COWORKER_ATTACHMENT_KEYS)[number];

export const COWORKER_ATTACHMENT_EXTRACTION_STATUSES = ['pending', 'ready', 'image_no_text', 'failed'] as const;
export type CoworkerAttachmentExtractionStatus = (typeof COWORKER_ATTACHMENT_EXTRACTION_STATUSES)[number];

export type MemberCoworkerAttachmentTable = Refine<
  G.KernelMemberCoworkerAttachmentTable,
  {
    coworker_key: CoworkerAttachmentKey;
    extraction_status: CoworkerAttachmentExtractionStatus;
  }
>;

export const POSITION_STATUSES = ['active', 'paused', 'archived'] as const;
export type PositionStatus = (typeof POSITION_STATUSES)[number];

export type PositionTable = Refine<G.KernelPositionTable, { status: Generated<PositionStatus> }>;

// Currencies accepted by ludy_kernel.ai_overage_event (#12738 Slice 1B).
export const BILLING_AI_CURRENCIES = ['VND', 'USD'] as const;
export type BillingAiCurrency = (typeof BILLING_AI_CURRENCIES)[number];

export type AiOverageEventTable = Refine<G.KernelAiOverageEventTable, { currency: BillingAiCurrency }>;

export const AI_RUN_STATUSES = ['running', 'succeeded', 'failed', 'expired', 'cancelled'] as const;
export type AiRunStatus = (typeof AI_RUN_STATUSES)[number];

export type AiRunTable = Refine<G.KernelAiRunTable, { status: Generated<AiRunStatus> }>;

// How a metered model call ended (ludy_kernel.ai_step, #7279): succeeded; unusable (paid, the answer was not); cut_off (an abort or a deadline settled it); failed (released, counted nothing); refused (the budget refused it).
export const AI_STEP_OUTCOMES = ['succeeded', 'unusable', 'cut_off', 'failed', 'refused'] as const;
export type AiStepOutcome = (typeof AI_STEP_OUTCOMES)[number];

export type AiStepTable = Refine<G.KernelAiStepTable, { outcome: AiStepOutcome }>;

export const TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_KINDS = ['general', 'proposal_review', 'escalation', 'delegation'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_SOURCES = ['event', 'proposal', 'human', 'schedule'] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];

export type TaskTable = Refine<
  G.KernelTaskTable,
  {
    kind: Generated<TaskKind>;
    source: TaskSource;
    // Stamped from the context by a trigger, with created_by_id, created_by_run, done_at, and completed_by.
    created_by_type: ActorType;
    status: Generated<TaskStatus>;
    fence: ColumnType<string, string | number | undefined, string | number>;
    done_at: ColumnType<Date | null, never, never>;
    completed_by: ColumnType<string | null, never, never>;
  }
>;

export type TaskCommentTable = Refine<
  G.KernelTaskCommentTable,
  {
    // Stamped from the context by a trigger, with author_id and run_id.
    author_type: ActorType;
  }
>;

export const CHANNEL_CONNECTION_STATUSES = ['active', 'expired', 'revoked', 'error'] as const;
export type ChannelConnectionStatus = (typeof CHANNEL_CONNECTION_STATUSES)[number];

// A connected social or messaging account (ADR-0025). Its sealed tokens live in ludy_kernel.credential, which has
// no Kysely type: only the credential_* definers reach it.
export type ChannelConnectionTable = Refine<G.KernelChannelConnectionTable, { status: Generated<ChannelConnectionStatus> }>;

// Zalo OA follower broadcast (#8182): drafts, per-OA monthly cap and cooldown settings, and keyed-hash opt-outs.
export const ZALO_BROADCAST_STATUSES = ['draft', 'queued', 'sending', 'sent', 'failed', 'unknown', 'cancelled'] as const;
type ZaloBroadcastStatus = (typeof ZALO_BROADCAST_STATUSES)[number];
export const ZALO_BROADCAST_ORIGINS = ['human', 'ai'] as const;
type ZaloBroadcastOrigin = (typeof ZALO_BROADCAST_ORIGINS)[number];
export const ZALO_BROADCAST_OPT_OUT_REASONS = ['unfollow', 'stop_request', 'manual'] as const;
type ZaloBroadcastOptOutReason = (typeof ZALO_BROADCAST_OPT_OUT_REASONS)[number];

type ZaloBroadcastConfigTable = G.KernelZaloBroadcastConfigTable;
type ZaloBroadcastOptOutTable = Refine<G.KernelZaloBroadcastOptOutTable, { reason: ZaloBroadcastOptOutReason }>;
type ZaloBroadcastTable = Refine<
  G.KernelZaloBroadcastTable,
  {
    status: Generated<ZaloBroadcastStatus>;
    origin: Generated<ZaloBroadcastOrigin>;
    actor_origin: Generated<ActorOrigin>;
  }
>;

// The ledger of visible calls to outside services (Social plan §3.4): a call is recorded as started before it is made.
export const EXTERNAL_CALL_STATES = ['started', 'succeeded', 'failed', 'ambiguous'] as const;
export type ExternalCallState = (typeof EXTERNAL_CALL_STATES)[number];
export const EXTERNAL_CALL_RETRY_SAFETIES = ['safe', 'idempotent', 'reconcile_only', 'never'] as const;
export const EXTERNAL_CALL_ERROR_KINDS = ['token_expired', 'permission', 'bad_request', 'rate_limited', 'transient', 'unknown'] as const;
export type ExternalCallTable = Refine<
  G.KernelExternalCallTable,
  {
    retry_safety: (typeof EXTERNAL_CALL_RETRY_SAFETIES)[number];
    state: Generated<ExternalCallState>;
    error_kind: (typeof EXTERNAL_CALL_ERROR_KINDS)[number] | null;
  }
>;

// Pillar 3 External MCP Connectors (#11758).
export const EXTERNAL_MCP_AUTH_MODES = ['none', 'bearer', 'oauth_bearer'] as const;
export type ExternalMcpAuthMode = (typeof EXTERNAL_MCP_AUTH_MODES)[number];
export const EXTERNAL_MCP_SERVER_STATUSES = ['pending', 'connected', 'error', 'disabled'] as const;
export type ExternalMcpServerStatus = (typeof EXTERNAL_MCP_SERVER_STATUSES)[number];
export const EXTERNAL_MCP_TOOL_ACCESS_MODES = ['read_only', 'approval_required'] as const;
export type ExternalMcpToolAccessMode = (typeof EXTERNAL_MCP_TOOL_ACCESS_MODES)[number];
export const EXTERNAL_MCP_PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'executed', 'failed', 'unknown'] as const;
export type ExternalMcpProposalStatus = (typeof EXTERNAL_MCP_PROPOSAL_STATUSES)[number];

export type ExternalMcpServerTable = Refine<
  G.KernelExternalMcpServerTable,
  {
    auth_mode: Generated<ExternalMcpAuthMode>;
    status: Generated<ExternalMcpServerStatus>;
  }
>;
export type ExternalMcpToolTable = Refine<
  G.KernelExternalMcpToolTable,
  {
    access_mode: Generated<ExternalMcpToolAccessMode>;
  }
>;
export type ExternalMcpActionProposalTable = Refine<
  G.KernelExternalMcpActionProposalTable,
  {
    status: Generated<ExternalMcpProposalStatus>;
  }
>;

// Outbound mail (Email plan §3.2-3.3, #538): one row per mail, and the addresses an org must not mail.
export const MAIL_STREAMS = ['system', 'transactional', 'marketing'] as const;
export const MAIL_STATUSES = [
  'queued',
  'scheduled',
  'sending',
  'sent',
  'delivered',
  'bounced',
  'complained',
  'suppressed',
  'failed',
  'ambiguous',
  'cancelled',
] as const;
export type MailStatus = (typeof MAIL_STATUSES)[number];
export type MailMessageTable = Refine<
  G.KernelMailMessageTable,
  { stream: (typeof MAIL_STREAMS)[number]; status: Generated<MailStatus> }
>;
export const MAIL_SUPPRESSION_SCOPES = ['all', 'marketing', 'followup'] as const;
export const MAIL_SUPPRESSION_REASONS = ['hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure'] as const;
export type MailSuppressionTable = Refine<
  G.KernelMailSuppressionTable,
  { scope: (typeof MAIL_SUPPRESSION_SCOPES)[number]; reason: (typeof MAIL_SUPPRESSION_REASONS)[number] }
>;
// Delivery events from the mail provider (Email plan §3.3, #539), one row per provider event.
export const MAIL_EVENT_KINDS = ['delivered', 'deferred', 'bounce_hard', 'bounce_soft', 'complaint'] as const;
export type MailEventTable = Refine<G.KernelMailEventTable, { kind: (typeof MAIL_EVENT_KINDS)[number] }>;

// Per-org abuse limits (#675): what an org used, and the items kept for its next day's budget.
export const USAGE_METRICS = ['inbound_emails', 'attachment_bytes', 'extraction_pages', 'ai_cost', 'conversation_emails'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];
// What a deferral may wait for: a limit above, or the AI budget of the month (#2382).
export const USAGE_DEFERRAL_METRICS = [...USAGE_METRICS, 'ai_budget'] as const;
export type UsageDeferralMetric = (typeof USAGE_DEFERRAL_METRICS)[number];
export const USAGE_DEFERRAL_SUBJECTS = ['inbound_email', 'file'] as const;
export type UsageDeferralSubject = (typeof USAGE_DEFERRAL_SUBJECTS)[number];
// The bytes members upload themselves (#7253): counted in the same table and window, checked by kernel.file.upload.admit before
// the blob is written. Apart from USAGE_METRICS: the worker's deferral and mail machinery never sees it.
export const UPLOAD_USAGE_METRIC = 'upload_bytes' as const;
// The metrics the table's CHECK allows: the ones the worker defers and mails on, and the upload bytes, which only refuse (#7253).
export const ORG_USAGE_METRICS = [...USAGE_METRICS, UPLOAD_USAGE_METRIC] as const;
export type OrgUsageMetric = (typeof ORG_USAGE_METRICS)[number];
export type OrgUsageTable = Refine<G.KernelOrgUsageTable, { metric: OrgUsageMetric }>;
export type UsageDeferralTable = Refine<G.KernelUsageDeferralTable, { metric: UsageDeferralMetric; subject_type: UsageDeferralSubject }>;

export const AGENT_WAKEUP_STATUSES = ['pending', 'claimed', 'done'] as const;
export type AgentWakeupTable = Refine<G.KernelAgentWakeupTable, { status: Generated<(typeof AGENT_WAKEUP_STATUSES)[number]> }>;

export const AGENT_SCOPES = ['org', 'module', 'agent'] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export type KillSwitchTable = Refine<G.KernelKillSwitchTable, { scope: AgentScope }>;

export type BudgetPolicyTable = Refine<G.KernelBudgetPolicyTable, { scope: AgentScope }>;

// A purchase (the org bought; party_id is the seller) or a sale (the org issued the invoice; party_id is the
// customer), issue #313. Both live in purchase_document; the table keeps its name.
export const DOCUMENT_DIRECTIONS = ['purchase', 'sale'] as const;
export type DocumentDirection = (typeof DOCUMENT_DIRECTIONS)[number];
// A replacement (thay thế) or an adjustment (điều chỉnh) invoice of another (#916).
export const CORRECTION_KINDS = ['replacement', 'adjustment'] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];
// Where the exchange rate of a foreign-currency document comes from (#918): the e-invoice's own TGia, or the accountant.
export const EXCHANGE_RATE_SOURCES = ['invoice', 'entered'] as const;
export type ExchangeRateSource = (typeof EXCHANGE_RATE_SOURCES)[number];

// The legal entity of a finance or kernel row (#1280): the parent's, or the one the writer names, or the org's default
// entity, filled in by the insert trigger b_legal_entity (ludy_finance.legal_entity_fill, ludy_kernel.legal_entity_fill)
// and never changed afterwards.
type LegalEntityColumn = ColumnType<string, string | undefined, never>;

export type PurchaseDocumentTable = Refine<
  G.FinancePurchaseDocumentTable,
  {
    // The voided document of the same invoice that this one replaces (#165), or null for the first one.
    replaces_document_id: ColumnType<string | null, string | null | undefined, never>;
    direction: ColumnType<DocumentDirection, DocumentDirection | undefined, never>;
    correction_kind: ColumnType<CorrectionKind | null, CorrectionKind | null | undefined, never>;
    // A foreign-currency document's rate and original totals (#918); null on a VND document.
    exchange_rate: ColumnType<string | null, string | null | undefined, never>;
    exchange_rate_source: ColumnType<ExchangeRateSource | null, ExchangeRateSource | null | undefined, never>;
    foreign_subtotal: ColumnType<string | null, string | null | undefined, never>;
    foreign_vat_amount: ColumnType<string | null, string | null | undefined, never>;
    foreign_total: ColumnType<string | null, string | null | undefined, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// Entries are written only by ludy_finance.post_journal_entry().
export type JournalEntryTable = Refine<
  G.FinanceJournalEntryTable,
  {
    // xid8 stamped by a trigger.
    created_xact_id: ColumnType<string | null, never, never>;
    // Start of that transaction, stamped by the same trigger: xid8 alone repeats after a logical restore.
    created_xact_start: ColumnType<Date | null, never, never>;
    // The entry this one reverses (its mirror), or null; set only by the posting function.
    reverses_entry_id: ColumnType<string | null, never, never>;
  }
>;

// An org's sub-accounts under the TT133 chart (#319). The insert trigger fills root_code (the TT133 account the code
// rolls up to) and makes every new sub-account active; code, parent and root never change.
export type OrgAccountTable = Refine<
  G.FinanceOrgAccountTable,
  {
    root_code: ColumnType<string, never, never>;
    active: ColumnType<boolean, never, boolean>;
  },
  'root_code'
>;

// Cash and bank vouchers (#327): phiếu thu, phiếu chi, giấy báo Có, giấy báo Nợ. The insert trigger numbers each one
// per org and type (any number given is replaced), and rows never change.
export const VOUCHER_TYPES = ['cash_receipt', 'cash_payment', 'bank_credit', 'bank_debit'] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];
export interface StoredCashVoucherFxSettlement {
  voucherLineNo: number;
  settlementJournalLineNo: number;
  diffJournalLineNo: number | null;
  documentId: string;
  accountCode: string;
  invoiceSeries?: string;
  invoiceNumber?: string;
  currency: string;
  foreignAmount: string;
  bookRate: string;
  settlementRate: string;
  bookVnd: string;
  paidVnd: string;
  fxDiffAccount: '515' | '635' | '7050' | '7150' | null;
  fxDiffVnd: string;
}

export const COST_OBJECT_KINDS = ['project', 'contract', 'department'] as const;
export type CostObjectKind = (typeof COST_OBJECT_KINDS)[number];

export type CashVoucherTable = Refine<
  G.FinanceCashVoucherTable,
  {
    voucher_type: ColumnType<VoucherType, VoucherType, never>;
    number: ColumnType<number, never, never>;
    legal_entity_id: LegalEntityColumn;
    // Set with number by the insert trigger, from the kernel's number series (#1401); a row written with triggers off
    // (replica mode) keeps number_period '-' and has no allocation.
    number_period: ColumnType<string, never, never>;
    number_allocation_id: ColumnType<string | null, never, never>;
    fx_settlements: ColumnType<StoredCashVoucherFxSettlement[] | null, StoredCashVoucherFxSettlement[] | null | undefined, never>;
    cost_object_kind: ColumnType<CostObjectKind | null, CostObjectKind | null | undefined, never>;
  },
  'number' | 'legal_entity_id' | 'number_period' | 'number_allocation_id' | 'fx_settlements'
>;

export type JournalLineTable = Refine<
  G.FinanceJournalLineTable,
  {
    cost_object_kind: ColumnType<CostObjectKind | null, never, never>;
  }
>;

// The accountant's marks on input invoices that need proof of non-cash payment (#917). Append-only; the latest mark
// of a document is its state.
export const INPUT_VAT_CHECK_OUTCOMES = ['paid_by_bank', 'not_deductible', 'cleared'] as const;
export type InputVatCheckOutcome = (typeof INPUT_VAT_CHECK_OUTCOMES)[number];
export type InputVatCheckTable = Refine<
  G.FinanceInputVatCheckTable,
  { outcome: ColumnType<InputVatCheckOutcome, InputVatCheckOutcome, never>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;

// The items an owner enters into the 90-day cash forecast (#5326): the words their CHECK constraints allow. Tenant roles insert, delete and update the editable columns (category, direction and recurrence among them).
export const CASH_FORECAST_ITEM_CATEGORIES = ['payroll', 'insurance', 'tax', 'rent', 'loan', 'other'] as const;
export type CashForecastItemCategory = (typeof CASH_FORECAST_ITEM_CATEGORIES)[number];
export const CASH_FORECAST_ITEM_DIRECTIONS = ['out', 'in'] as const;
export type CashForecastItemDirection = (typeof CASH_FORECAST_ITEM_DIRECTIONS)[number];
export const CASH_FORECAST_ITEM_RECURRENCES = ['once', 'monthly', 'quarterly'] as const;
export type CashForecastItemRecurrence = (typeof CASH_FORECAST_ITEM_RECURRENCES)[number];
export type CashForecastItemTable = Refine<
  G.FinanceCashForecastItemTable,
  {
    category: ColumnType<CashForecastItemCategory, CashForecastItemCategory, CashForecastItemCategory>;
    direction: ColumnType<CashForecastItemDirection, CashForecastItemDirection, CashForecastItemDirection>;
    recurrence: ColumnType<CashForecastItemRecurrence, CashForecastItemRecurrence, CashForecastItemRecurrence>;
  }
>;

// Standalone TK 141 Employee Advances & Multi-line Expense Claims (#10102, Wave 5C-B1; Refs #10099).
// currency widened to ISO-4217 enforced against tenant.base_currency in Slice 4 (#11185).
export const EMPLOYEE_ADVANCE_STATUSES = ['draft', 'pending_approval', 'disbursed', 'partially_settled', 'settled', 'cancelled'] as const;
export type EmployeeAdvanceStatus = (typeof EMPLOYEE_ADVANCE_STATUSES)[number];
export const EXPENSE_CLAIM_KINDS = ['advance_settlement', 'direct_reimbursement'] as const;
export type ExpenseClaimKind = (typeof EXPENSE_CLAIM_KINDS)[number];
export const EXPENSE_CLAIM_DELTA_MODES = ['none', 'keep_open', 'refund_now', 'payout_now'] as const;
export type ExpenseClaimDeltaMode = (typeof EXPENSE_CLAIM_DELTA_MODES)[number];
export const EXPENSE_CLAIM_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'cancelled'] as const;
export type ExpenseClaimStatus = (typeof EXPENSE_CLAIM_STATUSES)[number];
export const EXPENSE_CLAIM_LINE_PAYMENT_METHODS = ['cash', 'bank'] as const;
export type ExpenseClaimLinePaymentMethod = (typeof EXPENSE_CLAIM_LINE_PAYMENT_METHODS)[number];

export type EmployeeAdvanceTable = Refine<
  G.FinanceEmployeeAdvanceTable,
  {
    status: ColumnType<EmployeeAdvanceStatus, EmployeeAdvanceStatus | undefined, EmployeeAdvanceStatus>;
  }
>;
export type ExpenseClaimTable = Refine<
  G.FinanceExpenseClaimTable,
  {
    kind: ColumnType<ExpenseClaimKind, ExpenseClaimKind, ExpenseClaimKind>;
    delta_mode: ColumnType<ExpenseClaimDeltaMode, ExpenseClaimDeltaMode | undefined, ExpenseClaimDeltaMode>;
    status: ColumnType<ExpenseClaimStatus, ExpenseClaimStatus | undefined, ExpenseClaimStatus>;
  }
>;
export type ExpenseClaimLineTable = Refine<
  G.FinanceExpenseClaimLineTable,
  {
    payment_method: ColumnType<ExpenseClaimLinePaymentMethod, ExpenseClaimLinePaymentMethod, ExpenseClaimLinePaymentMethod>;
    cost_object_kind: ColumnType<CostObjectKind | null, CostObjectKind | null | undefined, CostObjectKind | null>;
  }
>;

// Monthly operating expense budgets and recurring fixed-expense voucher templates (#7929, Wave 65a; Refs #7892, #13189).
export const EXPENSE_BUDGET_CATEGORIES = ['rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other'] as const;
export type ExpenseBudgetCategory = (typeof EXPENSE_BUDGET_CATEGORIES)[number];
export const BUDGET_LINE_CATEGORIES = ['revenue_target', 'cogs_target', 'rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other'] as const;
export type BudgetLineCategory = (typeof BUDGET_LINE_CATEGORIES)[number];
export const RECURRING_EXPENSE_VOUCHER_TYPES = ['cash_payment', 'bank_debit'] as const;
export type RecurringExpenseVoucherType = (typeof RECURRING_EXPENSE_VOUCHER_TYPES)[number];
export const EXPENSE_CAT_RULE_STATUSES = ['pending_approval', 'active', 'disabled', 'rejected'] as const;
export type ExpenseCatRuleStatus = (typeof EXPENSE_CAT_RULE_STATUSES)[number];
export const EXPENSE_CAT_RULE_SOURCE_KINDS = ['correction_detected', 'manual'] as const;
export type ExpenseCatRuleSourceKind = (typeof EXPENSE_CAT_RULE_SOURCE_KINDS)[number];
export const EXPENSE_CAT_RULE_REGIMES = ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'] as const;
export const EXPENSE_CAT_RULE_VAT_RATES = ['0', '5', '8', '10', 'KCT', 'KKKNT', 'other'] as const;
export type ExpenseCategorizationRuleTable = Refine<
  G.FinanceExpenseCategorizationRuleTable,
  {
    regime: ColumnType<(typeof EXPENSE_CAT_RULE_REGIMES)[number], (typeof EXPENSE_CAT_RULE_REGIMES)[number], never>;
    vat_rate_code: (typeof EXPENSE_CAT_RULE_VAT_RATES)[number] | null;
    cost_object_kind: (typeof COST_OBJECT_KINDS)[number] | null;
    status: ColumnType<ExpenseCatRuleStatus, ExpenseCatRuleStatus | undefined, ExpenseCatRuleStatus>;
    source_kind: ColumnType<ExpenseCatRuleSourceKind, ExpenseCatRuleSourceKind | undefined, never>;
  }
>;
export type CostObjectTargetTable = Refine<
  G.FinanceCostObjectTargetTable,
  {
    cost_object_kind: ColumnType<CostObjectKind, CostObjectKind, never>;
  }
>;
export type ExpenseBudgetTable = Refine<
  G.FinanceExpenseBudgetTable,
  {
    category: ColumnType<BudgetLineCategory, BudgetLineCategory, never>;
  }
>;
export type RecurringExpenseTemplateTable = Refine<
  G.FinanceRecurringExpenseTemplateTable,
  {
    category: ColumnType<ExpenseBudgetCategory, ExpenseBudgetCategory, ExpenseBudgetCategory>;
    voucher_type: ColumnType<RecurringExpenseVoucherType, RecurringExpenseVoucherType, RecurringExpenseVoucherType>;
    cost_object_kind: ColumnType<CostObjectKind | null, CostObjectKind | null | undefined, CostObjectKind | null>;
  }
>;
export type RecurringExpenseGenerationTable = G.FinanceRecurringExpenseGenerationTable;

// Recurring customer invoice templates and idempotent period generation log (#12904, Wave 25-5).
export const RECURRING_INVOICE_FREQUENCIES = ['monthly', 'quarterly'] as const;
export type RecurringInvoiceFrequency = (typeof RECURRING_INVOICE_FREQUENCIES)[number];
export type RecurringInvoiceTemplateTable = Refine<
  G.FinanceRecurringInvoiceTemplateTable,
  {
    frequency: ColumnType<RecurringInvoiceFrequency, RecurringInvoiceFrequency, RecurringInvoiceFrequency>;
  }
>;
export type RecurringInvoiceGenerationTable = G.FinanceRecurringInvoiceGenerationTable;

// Recurring sales invoice schedules and idempotent period run log (#10100, Wave 5C-A1; Refs #10099).
export const RECURRING_SALES_INVOICE_STATUSES = ['active', 'paused', 'ended'] as const;
export type RecurringSalesInvoiceStatus = (typeof RECURRING_SALES_INVOICE_STATUSES)[number];
export const RECURRING_SALES_INVOICE_CADENCES = ['monthly', 'quarterly', 'yearly'] as const;
export type RecurringSalesInvoiceCadence = (typeof RECURRING_SALES_INVOICE_CADENCES)[number];
export const RECURRING_SALES_INVOICE_RUN_TRIGGERS = ['scheduled', 'manual'] as const;
export type RecurringSalesInvoiceRunTrigger = (typeof RECURRING_SALES_INVOICE_RUN_TRIGGERS)[number];
export const RECURRING_SALES_INVOICE_RUN_STATUSES = ['generated', 'failed'] as const;
export type RecurringSalesInvoiceRunStatus = (typeof RECURRING_SALES_INVOICE_RUN_STATUSES)[number];
export type RecurringSalesInvoiceTable = Refine<
  G.FinanceRecurringSalesInvoiceTable,
  {
    status: ColumnType<RecurringSalesInvoiceStatus, RecurringSalesInvoiceStatus | undefined, RecurringSalesInvoiceStatus>;
    cadence: ColumnType<RecurringSalesInvoiceCadence, RecurringSalesInvoiceCadence, RecurringSalesInvoiceCadence>;
    buyer_kind: ColumnType<(typeof EINVOICE_BUYER_KINDS)[number], (typeof EINVOICE_BUYER_KINDS)[number], (typeof EINVOICE_BUYER_KINDS)[number]>;
  }
>;
export type RecurringSalesInvoiceRunTable = Refine<
  G.FinanceRecurringSalesInvoiceRunTable,
  {
    trigger_kind: ColumnType<RecurringSalesInvoiceRunTrigger, RecurringSalesInvoiceRunTrigger, never>;
    status: ColumnType<RecurringSalesInvoiceRunStatus, RecurringSalesInvoiceRunStatus, RecurringSalesInvoiceRunStatus>;
  }
>;

// A person's mark that one hit of the monthly review of unusual entries was looked at (#5182): one row per (entry, rule); insert-only for the tenant role.
export const ENTRY_REVIEW_RULES = ['duplicate_invoice', 'control_manual', 'amount_outlier', 'new_account', 'off_day'] as const;
export type EntryReviewRule = (typeof ENTRY_REVIEW_RULES)[number];
export type EntryReviewMarkTable = Refine<G.FinanceEntryReviewMarkTable, { rule: ColumnType<EntryReviewRule, EntryReviewRule, never> }>;

// The VAT return 01/GTGT marked filed for a period (#1400), with [22], [25] and [43] as filed. Append-only; the latest
// row of a period is its state. source: 'entered' on the VAT screen, 'computed' when marked done from the tax calendar.
export const VAT_RETURN_FILED_STATUSES = ['filed', 'withdrawn'] as const;
export const VAT_RETURN_FILED_SOURCES = ['entered', 'computed'] as const;
export type VatReturnFiledTable = Refine<
  G.FinanceVatReturnFiledTable,
  {
    status: ColumnType<(typeof VAT_RETURN_FILED_STATUSES)[number], (typeof VAT_RETURN_FILED_STATUSES)[number], never>;
    source: ColumnType<(typeof VAT_RETURN_FILED_SOURCES)[number] | null, (typeof VAT_RETURN_FILED_SOURCES)[number] | null, never>;
  }
>;

// Archived electronic tax filing receipts (#7930, Wave 64b; #8573 FCT-1): append-only PDF/XML evidence linked to ludy_kernel.file.
export const TAX_FILING_RETURN_KINDS = ['vat_01_gtgt', 'vat_01_cnkd', 'pit_05_kk', 'pit_05_qtt', 'cit_03_tndn', 'fs_annual', 'fct_01_ntnn'] as const;
export type TaxFilingReturnKind = (typeof TAX_FILING_RETURN_KINDS)[number];
export const TAX_FILING_RECEIPT_CONTENT_TYPES = ['application/pdf', 'application/xml', 'text/xml'] as const;
export type TaxFilingReceiptContentType = (typeof TAX_FILING_RECEIPT_CONTENT_TYPES)[number];
export type TaxFilingReceiptTable = Refine<
  G.FinanceTaxFilingReceiptTable,
  {
    return_kind: ColumnType<TaxFilingReturnKind, TaxFilingReturnKind, never>;
    content_type: ColumnType<TaxFilingReceiptContentType, TaxFilingReceiptContentType, never>;
  }
>;

// Append-only versioned tax risk explanations (#8645, RISK-2; Refs #8572).
export const TAX_RISK_EXPLANATION_DISPOSITIONS = ['explained', 'accepted_risk', 'remediation_planned'] as const;
export type TaxRiskExplanationDisposition = (typeof TAX_RISK_EXPLANATION_DISPOSITIONS)[number];
export type TaxRiskExplanationTable = Refine<
  G.FinanceTaxRiskExplanationTable,
  {
    disposition: ColumnType<TaxRiskExplanationDisposition, TaxRiskExplanationDisposition, never>;
  }
>;

// Append-only 1-page owner tax confirmation brief sign-off (#8732, BRIEF-1; Refs #8572).
export const OWNER_TAX_CONFIRMATION_RISK_LEVELS = ['R2', 'R3'] as const;
export type OwnerTaxConfirmationRiskLevel = (typeof OWNER_TAX_CONFIRMATION_RISK_LEVELS)[number];
export type OwnerTaxConfirmationTable = Refine<
  G.FinanceOwnerTaxConfirmationTable,
  {
    risk_level: ColumnType<OwnerTaxConfirmationRiskLevel, OwnerTaxConfirmationRiskLevel, never>;
  }
>;

// Month-end open-item carry-forward snapshots (#8732, BRIEF-1; Refs #8572).
export const PERIOD_CARRY_FORWARD_ITEM_KINDS = ['missing_invoice', 'unresolved_finding', 'unlinked_bank_line'] as const;
export type PeriodCarryForwardItemKind = (typeof PERIOD_CARRY_FORWARD_ITEM_KINDS)[number];
export const PERIOD_CARRY_FORWARD_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type PeriodCarryForwardStatus = (typeof PERIOD_CARRY_FORWARD_STATUSES)[number];
export type PeriodCarryForwardTable = Refine<
  G.FinancePeriodCarryForwardTable,
  {
    item_kind: ColumnType<PeriodCarryForwardItemKind, PeriodCarryForwardItemKind, PeriodCarryForwardItemKind>;
    status: ColumnType<PeriodCarryForwardStatus, PeriodCarryForwardStatus | undefined, PeriodCarryForwardStatus>;
  }
>;

// External accountant period review queries and sign-offs (Wave 25-6, #12905).
export const PERIOD_REVIEW_QUERY_STATUSES = ['open', 'answered', 'resolved'] as const;
export type PeriodReviewQueryStatus = (typeof PERIOD_REVIEW_QUERY_STATUSES)[number];
export type PeriodReviewQueryTable = Refine<
  G.FinancePeriodReviewQueryTable,
  {
    status: ColumnType<PeriodReviewQueryStatus, PeriodReviewQueryStatus | undefined, PeriodReviewQueryStatus>;
  }
>;

export const PERIOD_REVIEW_SIGNOFF_STATUSES = ['in_review', 'needs_changes', 'ready_for_filing'] as const;
export type PeriodReviewSignoffStatus = (typeof PERIOD_REVIEW_SIGNOFF_STATUSES)[number];
export type PeriodReviewSignoffTable = Refine<
  G.FinancePeriodReviewSignoffTable,
  {
    status: ColumnType<PeriodReviewSignoffStatus, PeriodReviewSignoffStatus | undefined, PeriodReviewSignoffStatus>;
  }
>;

// Foreign Contractor Tax assessments (Circular 103/2014/TT-BTC, #8573 FCT-1).
export const FCT_CONTRACT_MODES = ['net', 'gross'] as const;
export type FctContractMode = (typeof FCT_CONTRACT_MODES)[number];
export const FCT_SERVICE_CATEGORIES = [
  'services_saas',
  'software_royalty',
  'trading_goods',
  'equipment_lease',
  'construction_without_materials',
  'construction_with_materials',
  'loan_interest',
  'international_transport',
] as const;
export type FctServiceCategory = (typeof FCT_SERVICE_CATEGORIES)[number];
export const FCT_ASSESSMENT_STATUSES = ['draft', 'posted', 'voided'] as const;
export type FctAssessmentStatus = (typeof FCT_ASSESSMENT_STATUSES)[number];
export type FctAssessmentTable = Refine<
  G.FinanceFctAssessmentTable,
  {
    contract_mode: ColumnType<FctContractMode, FctContractMode, FctContractMode>;
    service_category: ColumnType<FctServiceCategory, FctServiceCategory, FctServiceCategory>;
    status: ColumnType<FctAssessmentStatus, FctAssessmentStatus | undefined, FctAssessmentStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// Learned bank-line rules (#2402): what a statement line's key is the key of. The key is stored only as a keyed hash.
export const BANK_PARTY_RULE_KINDS = ['text', 'account'] as const;
export type BankPartyRuleKind = (typeof BANK_PARTY_RULE_KINDS)[number];

// How the last pull of a mapped bank feed account ended (#4244): a closed kind, never a provider's text. The same set as the
// CHECK on bank_feed_account.last_pull_outcome and the contract's BANK_FEED_PULL_OUTCOMES.
export const BANK_FEED_PULL_OUTCOMES = ['ok', 'credentials', 'clock', 'rate_limited', 'upstream', 'config', 'bad_page', 'too_many_lines'] as const;
export type BankFeedPullOutcome = (typeof BANK_FEED_PULL_OUTCOMES)[number];
export type BankFeedAccountTable = Refine<G.FinanceBankFeedAccountTable, { last_pull_outcome: ColumnType<BankFeedPullOutcome | null, BankFeedPullOutcome | null, BankFeedPullOutcome | null> }>;
// A sales e-invoice draft (#2500, ADR-0044): its state, and the kind of buyer it is for (a business, a named individual, a consumer).
export const EINVOICE_DRAFT_STATES = ['draft', 'submitting', 'pending', 'issued', 'rejected', 'failed'] as const;
export const EINVOICE_BUYER_KINDS = ['business', 'individual', 'consumer'] as const;
// What an individual buyer gives instead of a tax code (#3678): a CCCD, a passport number or a budget-relation unit code.
export const EINVOICE_BUYER_IDENTITY_KINDS = ['cccd', 'passport', 'budget_code'] as const;
// The day the 8% of an adjusting or a replacing invoice's lines is judged on, as a person confirmed it (#3709): the original's date or the correction's own.
export const EINVOICE_CORRECTION_RATE_BASES = ['original', 'correction_date'] as const;
export const EINVOICE_EOD_TRANSMISSION_STATES = ['not_applicable', 'pending_eod', 'transmitted', 'failed'] as const;
export type EInvoiceDraftTable = Refine<
  G.FinanceEinvoiceDraftTable,
  {
    state: Generated<(typeof EINVOICE_DRAFT_STATES)[number]>;
    buyer_kind: (typeof EINVOICE_BUYER_KINDS)[number];
    buyer_identity_kind: (typeof EINVOICE_BUYER_IDENTITY_KINDS)[number] | null;
    correction_rate_basis: (typeof EINVOICE_CORRECTION_RATE_BASES)[number] | null;
    eod_transmission_state: Generated<(typeof EINVOICE_EOD_TRANSMISSION_STATES)[number]>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
// Stock (#2512, ADR-0045 point 1): the kind of an item, the trade it is sold in, and where a move of stock comes from.
export const STOCK_ITEM_KINDS = ['goods'] as const;
export type StockItemKind = (typeof STOCK_ITEM_KINDS)[number];
export const STOCK_TRADES = ['goods', 'services', 'catering', 'digital_content', 'asset_rental_agents', 'property_rental', 'other'] as const;
export type StockTrade = (typeof STOCK_TRADES)[number];
// The household business kind (#2517): the fixed sets its CHECK constraints keep.
export const HOUSEHOLD_PIT_METHODS = ['percentage', 'income'] as const;
export const HOUSEHOLD_VAT_CUT_ANSWERS = ['yes', 'no'] as const;
export type HouseholdVatCutAnswer = (typeof HOUSEHOLD_VAT_CUT_ANSWERS)[number];
export const HOUSEHOLD_RULE_STATUSES = ['commentary', 'confirmed'] as const;
export const HOUSEHOLD_EXPENSE_GROUPS = ['materials_goods', 'wages_insurance', 'depreciation', 'outside_services', 'interest', 'other'] as const;
export const HOUSEHOLD_BOOKS = ['S1a', 'S2a', 'S2b', 'S2c', 'S2d', 'S2e', 'S3a'] as const;
export const HOUSEHOLD_RETURN_FORMS = ['01/CNKD', '02/CNKD-TNCN-QTT'] as const;
export type HouseholdPitMethod = (typeof HOUSEHOLD_PIT_METHODS)[number];
export type HouseholdRuleStatus = (typeof HOUSEHOLD_RULE_STATUSES)[number];
export type HouseholdExpenseGroup = (typeof HOUSEHOLD_EXPENSE_GROUPS)[number];
export type HouseholdBook = (typeof HOUSEHOLD_BOOKS)[number];
export type HouseholdReturnForm = (typeof HOUSEHOLD_RETURN_FORMS)[number];
export const STOCK_MOVE_SOURCES = ['document_line', 'manual', 'manual_return', 'reversal', 'order_line', 'count', 'crm_order_line', 'sale_return', 'transfer'] as const;
export type StockMoveSource = (typeof STOCK_MOVE_SOURCES)[number];
export const STOCK_TRANSFER_STATUSES = ['draft', 'confirmed', 'cancelled'] as const;
export type StockTransferStatus = (typeof STOCK_TRANSFER_STATUSES)[number];
export const STOCK_TRANSFER_SIDES = ['out', 'in'] as const;
export type StockTransferSide = (typeof STOCK_TRANSFER_SIDES)[number];
export type StockItemTable = Refine<
  G.FinanceStockItemTable,
  { kind: ColumnType<StockItemKind, StockItemKind | undefined, G.NotGranted>; trade: Generated<StockTrade>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
export type StockAliasTable = Refine<G.FinanceStockAliasTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// The household business kind (#2517): the profile of an entity of kind household, and the law as dated rows (global, read-only for every org).
export type HouseholdProfileTable = Refine<
  G.FinanceHouseholdProfileTable,
  { pit_method: HouseholdPitMethod | null; trades: StockTrade[]; vat_cut_eligible: ColumnType<HouseholdVatCutAnswer | null, HouseholdVatCutAnswer | null, G.NotGranted>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
// Per-line human confirm/override decisions on flagged non-deductible expenses in 02/CNKD-TNCN-QTT (#6782).
export const HOUSEHOLD_QTT_EXPENSE_DECISIONS = ['confirm_exclude', 'override_deductible'] as const;
export type HouseholdQttExpenseDecision = (typeof HOUSEHOLD_QTT_EXPENSE_DECISIONS)[number];
// The open invoices behind an opening balance line (#6898): the entity is the opening entry's, filled by the check trigger when the writer leaves it out; the line (entry_id, line_no) never changes.
export type OpeningInvoiceTable = Refine<G.FinanceOpeningInvoiceTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type HouseholdQttExpenseOverrideTable = Refine<
  G.FinanceHouseholdQttExpenseOverrideTable,
  { decision: HouseholdQttExpenseDecision; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
// The VAT method of an entity's marketplace sales (#4303 S3a): `deduction` carries a rate, `none` carries no output VAT line.
export const MARKETPLACE_VAT_METHODS = ['deduction', 'none'] as const;
export type MarketplaceVatMethod = (typeof MARKETPLACE_VAT_METHODS)[number];
export type MarketplaceVatRateTable = Refine<G.FinanceMarketplaceVatRateTable, { method: MarketplaceVatMethod; legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// Circular 58/2026/TT-BTC micro-enterprise opt-in profile (#8905, TT58-1; Refs #8461): dated VAT/CIT tax-method preset over TT133 books.
export const MICRO_ENTERPRISE_VAT_METHODS = ['deduction', 'percentage'] as const;
export type MicroEnterpriseVatMethod = (typeof MICRO_ENTERPRISE_VAT_METHODS)[number];
export const MICRO_ENTERPRISE_CIT_METHODS = ['income', 'percentage'] as const;
export type MicroEnterpriseCitMethod = (typeof MICRO_ENTERPRISE_CIT_METHODS)[number];
export type MicroEnterpriseProfileTable = Refine<
  G.FinanceMicroEnterpriseProfileTable,
  {
    vat_method: ColumnType<MicroEnterpriseVatMethod, MicroEnterpriseVatMethod, never>;
    cit_method: ColumnType<MicroEnterpriseCitMethod, MicroEnterpriseCitMethod, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HouseholdThresholdTable = Refine<G.FinanceHouseholdThresholdTable, { status: HouseholdRuleStatus }>;
// The 2026 reductions as dated law rows (#3710): `kind` is the tax the cut applies to.
export const HOUSEHOLD_REDUCTION_KINDS = ['vat', 'pit'] as const;
export type HouseholdReductionKind = (typeof HOUSEHOLD_REDUCTION_KINDS)[number];
export type HouseholdTaxReductionTable = Refine<G.FinanceHouseholdTaxReductionTable, { kind: HouseholdReductionKind; status: HouseholdRuleStatus }>;
// The PIT rate of the income method by band of the year's revenue (#5285): a global law table like the others.
export type HouseholdIncomeRateTable = Refine<G.FinanceHouseholdIncomeRateTable, { status: HouseholdRuleStatus }>;
export type HouseholdTradeRateTable = Refine<G.FinanceHouseholdTradeRateTable, { trade: StockTrade; status: HouseholdRuleStatus }>;
export type HouseholdExpenseGroupMapTable = Refine<G.FinanceHouseholdExpenseGroupMapTable, { expense_group: HouseholdExpenseGroup; status: HouseholdRuleStatus }>;
export type HouseholdFormVersionTable = Refine<G.FinanceHouseholdFormVersionTable, { book: HouseholdBook; pit_methods: Array<'none' | HouseholdPitMethod>; status: HouseholdRuleStatus }>;
// The return worksheet's form version (#2518): a global law table of its own, so a return never shows up in the list of books.
export type HouseholdReturnFormVersionTable = Refine<G.FinanceHouseholdReturnFormVersionTable, { form: HouseholdReturnForm; pit_methods: HouseholdPitMethod[]; status: HouseholdRuleStatus }>;
// Marketplace orders (#2515, ADR-0045 point 5): the platform, how far a line has got, and which move of an order line a stock move is (a shipment out, a return in).
export const CHANNEL_PLATFORMS = ['shopee', 'tiktok_shop', 'lazada'] as const;
export type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];
export const CHANNEL_STAGES = ['placed', 'shipped', 'completed', 'cancelled', 'returned', 'unknown'] as const;
export type ChannelStage = (typeof CHANNEL_STAGES)[number];
export const STOCK_ORDER_MOVES = ['ship', 'return'] as const;
export type StockOrderMove = (typeof STOCK_ORDER_MOVES)[number];
export type StockMoveTable = Refine<
  G.FinanceStockMoveTable,
  {
    source_type: ColumnType<StockMoveSource, StockMoveSource, G.NotGranted>;
    order_move: ColumnType<StockOrderMove | null, StockOrderMove | null | undefined, G.NotGranted>;
    warehouse_id: ColumnType<string | null, string | null | undefined, G.NotGranted>;
    transfer_line_id: ColumnType<string | null, string | null | undefined, G.NotGranted>;
    transfer_side: ColumnType<StockTransferSide | null, StockTransferSide | null | undefined, G.NotGranted>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type StockTransferTable = Refine<
  G.FinanceStockTransferTable,
  {
    status: ColumnType<StockTransferStatus, StockTransferStatus | undefined, StockTransferStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type StockTransferLineTable = Refine<G.FinanceStockTransferLineTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type StockWarehouseTable = Refine<G.FinanceStockWarehouseTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// The close of a month of stock (#2513, #7039): a closed month, what it held of each item, its remaining FIFO layers, and per-entity fiscal-year costing policy.
export const STOCK_COSTING_METHODS = ['monthly_weighted_average', 'moving_average', 'fifo'] as const;
type StockCostingMethod = (typeof STOCK_COSTING_METHODS)[number];
// 3-stage smart payment reminders & cross-channel delivery log (#7985, Wave 63b).
export const PAYMENT_REMINDER_CHANNELS = ['email', 'zalo_oa'] as const;
export type PaymentReminderChannel = (typeof PAYMENT_REMINDER_CHANNELS)[number];
export const PAYMENT_REMINDER_STAGES = ['pre_due_3d', 'due', 'overdue'] as const;
export type PaymentReminderStage = (typeof PAYMENT_REMINDER_STAGES)[number];
export const PAYMENT_REMINDER_LOG_STATUSES = ['queued', 'sent', 'suppressed', 'failed'] as const;
export type PaymentReminderLogStatus = (typeof PAYMENT_REMINDER_LOG_STATUSES)[number];
export type CollectionSettingTable = Refine<
  G.FinanceCollectionSettingTable,
  { default_channel: ColumnType<PaymentReminderChannel, PaymentReminderChannel | undefined, PaymentReminderChannel> }
>;
export type PaymentReminderLogTable = Refine<
  G.FinancePaymentReminderLogTable,
  {
    legal_entity_id: LegalEntityColumn;
    channel: ColumnType<PaymentReminderChannel, PaymentReminderChannel, G.NotGranted>;
    stage: ColumnType<PaymentReminderStage, PaymentReminderStage, G.NotGranted>;
    status: PaymentReminderLogStatus;
  },
  'legal_entity_id'
>;

export const PAYMENT_COLLECTION_PROVIDERS = ['tingee', 'sandbox'] as const;
export type PaymentCollectionProviderDb = (typeof PAYMENT_COLLECTION_PROVIDERS)[number];
export const PAYMENT_COLLECTION_REFERENCE_KINDS = ['invoice', 'quote', 'sales_order', 'deposit', 'manual'] as const;
export type PaymentCollectionReferenceKind = (typeof PAYMENT_COLLECTION_REFERENCE_KINDS)[number];
export const PAYMENT_COLLECTION_CURRENCIES = ['VND'] as const;
export type PaymentCollectionCurrencyDb = (typeof PAYMENT_COLLECTION_CURRENCIES)[number];
export const PAYMENT_COLLECTION_INTENT_STATUSES = ['pending', 'partial', 'paid', 'cancelled', 'expired'] as const;
export type PaymentCollectionIntentStatus = (typeof PAYMENT_COLLECTION_INTENT_STATUSES)[number];
export const VIRTUAL_ACCOUNT_SCOPE_KINDS = ['partner', 'invoice'] as const;
export type VirtualAccountScopeKindDb = (typeof VIRTUAL_ACCOUNT_SCOPE_KINDS)[number];
export const VIRTUAL_ACCOUNT_STATUSES = ['active', 'closed'] as const;
export type VirtualAccountStatus = (typeof VIRTUAL_ACCOUNT_STATUSES)[number];
export const PAYMENT_COLLECTION_WEBHOOK_STATUSES = ['received', 'matched', 'unmatched', 'ignored', 'needs_review'] as const;
export type PaymentCollectionWebhookStatus = (typeof PAYMENT_COLLECTION_WEBHOOK_STATUSES)[number];

export const PAYMENT_COLLECTION_DISPATCH_STATUSES = ['queued', 'ready', 'failed'] as const;
export type PaymentCollectionDispatchStatus = (typeof PAYMENT_COLLECTION_DISPATCH_STATUSES)[number];

export type PaymentCollectionIntentTable = Refine<
  G.FinancePaymentCollectionIntentTable,
  {
    legal_entity_id: LegalEntityColumn;
    provider: PaymentCollectionProviderDb;
    reference_kind: PaymentCollectionReferenceKind;
    currency: Generated<PaymentCollectionCurrencyDb>;
    status: Generated<PaymentCollectionIntentStatus>;
    dispatch_status: Generated<PaymentCollectionDispatchStatus>;
  },
  'legal_entity_id'
>;

export type VirtualAccountAssignmentTable = Refine<
  G.FinanceVirtualAccountAssignmentTable,
  {
    legal_entity_id: LegalEntityColumn;
    provider: PaymentCollectionProviderDb;
    scope_kind: VirtualAccountScopeKindDb;
    currency: Generated<PaymentCollectionCurrencyDb>;
    status: Generated<VirtualAccountStatus>;
    dispatch_status: Generated<PaymentCollectionDispatchStatus>;
  },
  'legal_entity_id'
>;

export type PaymentCollectionWebhookEventTable = Refine<
  G.FinancePaymentCollectionWebhookEventTable,
  {
    legal_entity_id: ColumnType<string, string | undefined, string>;
    provider: PaymentCollectionProviderDb;
    currency: Generated<PaymentCollectionCurrencyDb>;
    processing_status: Generated<PaymentCollectionWebhookStatus>;
  },
  'legal_entity_id'
>;
export const DISBURSEMENT_PROVIDERS = ['disbursement_tingee', 'disbursement_sandbox'] as const;
export type DisbursementProviderDb = (typeof DISBURSEMENT_PROVIDERS)[number];
export const DISBURSEMENT_CURRENCIES = ['VND'] as const;
export type DisbursementCurrency = (typeof DISBURSEMENT_CURRENCIES)[number];
export const DISBURSEMENT_BATCH_STATUSES = [
  'queued',
  'submitting',
  'submitted',
  'partial',
  'succeeded',
  'failed',
  'ambiguous',
  'cancelled',
] as const;
export type DisbursementBatchStatus = (typeof DISBURSEMENT_BATCH_STATUSES)[number];
export const DISBURSEMENT_ITEM_STATUSES = [
  'queued',
  'submitting',
  'submitted',
  'succeeded',
  'failed',
  'ambiguous',
  'cancelled',
] as const;
export type DisbursementItemStatus = (typeof DISBURSEMENT_ITEM_STATUSES)[number];
export const DISBURSEMENT_WEBHOOK_STATUSES = ['received', 'processed', 'ignored', 'failed'] as const;
export type DisbursementWebhookStatus = (typeof DISBURSEMENT_WEBHOOK_STATUSES)[number];

export type DisbursementLimitPolicyTable = G.FinanceDisbursementLimitPolicyTable;

export type DisbursementBatchTable = Refine<
  G.FinanceDisbursementBatchTable,
  {
    legal_entity_id: LegalEntityColumn;
    provider: DisbursementProviderDb;
    currency: Generated<DisbursementCurrency>;
    status: Generated<DisbursementBatchStatus>;
  },
  'legal_entity_id'
>;

export type DisbursementBatchItemTable = Refine<
  G.FinanceDisbursementBatchItemTable,
  {
    legal_entity_id: LegalEntityColumn;
    status: Generated<DisbursementItemStatus>;
  },
  'legal_entity_id'
>;

export type DisbursementWebhookEventTable = Refine<
  G.FinanceDisbursementWebhookEventTable,
  {
    provider: DisbursementProviderDb;
    processing_status: Generated<DisbursementWebhookStatus>;
  }
>;

export type StockCostingPolicyTable = Refine<
  G.FinanceStockCostingPolicyTable,
  { method: StockCostingMethod; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
export type StockPeriodTable = Refine<
  G.FinanceStockPeriodTable,
  { costing_method: ColumnType<StockCostingMethod, StockCostingMethod | undefined, G.NotGranted>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
export type StockPeriodItemTable = Refine<G.FinanceStockPeriodItemTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type StockPeriodLayerTable = Refine<G.FinanceStockPeriodLayerTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// The count of stock (#2513 part b): a header that is a draft until it is confirmed or cancelled, and what was counted of each item.
export const STOCK_COUNT_STATUSES = ['draft', 'confirmed', 'cancelled'] as const;
export type StockCountStatus = (typeof STOCK_COUNT_STATUSES)[number];
export type StockCountTable = Refine<
  G.FinanceStockCountTable,
  {
    status: ColumnType<StockCountStatus, StockCountStatus | undefined, StockCountStatus>;
    warehouse_id: ColumnType<string | null, string | null | undefined, G.NotGranted>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type StockCountLineTable = Refine<G.FinanceStockCountLineTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type ChannelOrderTable = Refine<G.FinanceChannelOrderTable, { platform: ColumnType<ChannelPlatform, ChannelPlatform, G.NotGranted>; legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type ChannelOrderLineTable = Refine<G.FinanceChannelOrderLineTable, { stage: ChannelStage; legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// The income reports of the marketplaces (#2516): a settlement per platform and period and what the platform paid for each order of it, both append-only.
export type ChannelSettlementTable = Refine<G.FinanceChannelSettlementTable, { platform: ColumnType<ChannelPlatform, ChannelPlatform, G.NotGranted>; legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type ChannelSettlementLineTable = Refine<G.FinanceChannelSettlementLineTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// A connection to an e-invoice provider (#2501): the result of its last test, as a state and never the provider's own text.
export const EINVOICE_CONNECTION_STATES = ['works', 'wrong_credentials', 'api_not_enabled', 'ip_not_allowed', 'unreachable', 'signing_needs_person'] as const;
export type EInvoiceConnectionState = (typeof EINVOICE_CONNECTION_STATES)[number];
export type EInvoiceConnectionTable = Refine<
  G.FinanceEinvoiceConnectionTable,
  { last_test_state: EInvoiceConnectionState | null; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
// The notice of an error only in the non-core content of an issued sales e-invoice (#2504): the field that was wrong, and two steps the seller does outside Ludy, each ticked once.
export const EINVOICE_NOTICE_FIELDS = ['buyer_name', 'buyer_address', 'amount_in_words'] as const;
export type EInvoiceNoticeField = (typeof EINVOICE_NOTICE_FIELDS)[number];
export const EINVOICE_NOTICE_BUYER_STATES = ['todo', 'sent'] as const;
export const EINVOICE_NOTICE_FORM_STATES = ['todo', 'filed'] as const;
export type EInvoiceNoticeTable = Refine<
  G.FinanceEinvoiceNoticeTable,
  { field: EInvoiceNoticeField; buyer_notice_state: Generated<(typeof EINVOICE_NOTICE_BUYER_STATES)[number]>; form_state: Generated<(typeof EINVOICE_NOTICE_FORM_STATES)[number]>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
// A supplier's bank account and the history of its changes (#3113): an account is active or retired, a change adds, replaces or retires one.
export const SUPPLIER_BANK_ACCOUNT_STATUSES = ['active', 'retired'] as const;
export const SUPPLIER_BANK_ACCOUNT_CHANGE_KINDS = ['added', 'replaced', 'retired'] as const;
export type SupplierBankAccountChangeKind = (typeof SUPPLIER_BANK_ACCOUNT_CHANGE_KINDS)[number];
export type SupplierBankAccountTable = Refine<G.FinanceSupplierBankAccountTable, { status: Generated<(typeof SUPPLIER_BANK_ACCOUNT_STATUSES)[number]> }>;
export type SupplierBankAccountChangeTable = Refine<G.FinanceSupplierBankAccountChangeTable, { kind: SupplierBankAccountChangeKind }>;
// A payment to a supplier approved in Ludy (#3113 S2): approved, paid, cancelled or stale (the supplier's account changed after the approval); the hold reason and the channel the supplier confirmed by are closed lists.
export const SUPPLIER_PAYMENT_STATUSES = ['approved', 'paid', 'cancelled', 'stale'] as const;
export const SUPPLIER_PAYMENT_HOLD_REASONS = ['new_account'] as const;
export const SUPPLIER_PAYMENT_CHANNELS = ['phone_on_file', 'in_person', 'email_on_file'] as const;
export type SupplierPaymentTable = Refine<
  G.FinanceSupplierPaymentTable,
  {
    status: Generated<(typeof SUPPLIER_PAYMENT_STATUSES)[number]>;
    hold_reason: (typeof SUPPLIER_PAYMENT_HOLD_REASONS)[number] | null;
    confirmed_channel: (typeof SUPPLIER_PAYMENT_CHANNELS)[number] | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
// A connection to a marketplace (#2519): the result of its last test and of its last poll, as states and never the platform's own text.
export const MARKETPLACE_TEST_STATES = ['works', 'wrong_credentials', 'api_not_enabled', 'ip_not_allowed', 'unreachable'] as const;
export type MarketplaceTestState = (typeof MARKETPLACE_TEST_STATES)[number];
export const MARKETPLACE_AUTHORIZE_STATES = ['pending', 'authorized', 'refused', 'failed', 'shop_changed'] as const;
export type MarketplaceAuthorizeState = (typeof MARKETPLACE_AUTHORIZE_STATES)[number];
export const MARKETPLACE_POLL_STATES = ['ok', 'unreachable', 'credentials', 'rate_limited', 'too_large', 'not_recognized'] as const;
export type MarketplacePollState = (typeof MARKETPLACE_POLL_STATES)[number];
// A connection to MISA AMIS Kế toán (#3875): the result of its last test, as a state and never MISA's own text; a tenant updates only that (the entity, the channel connection and the code are fixed for the row's life).
export const MISA_AMIS_TEST_STATES = ['works', 'wrong_credentials', 'unreachable'] as const;
export type MisaAmisTestState = (typeof MISA_AMIS_TEST_STATES)[number];
// The MISA product a connection is for (#4111, S2 of #4103): AMIS Kế toán (the default) or MISA ASP. Fixed for the row's life; the channel connection's provider must be the product's (a guard).
export const MISA_AMIS_PRODUCTS = ['amis', 'asp'] as const;
export type MisaAmisProduct = (typeof MISA_AMIS_PRODUCTS)[number];
// The browse of a connection's item catalogue (#4153): NULL (no list), requested (the worker has it), ready (the list is there) or failed (with one of the fixed reasons). The CHECKs of migration 20270405180000 hold the same lists.
export const MISA_AMIS_ITEM_LOOKUP_STATES = ['requested', 'ready', 'failed'] as const;
export type MisaAmisItemLookupState = (typeof MISA_AMIS_ITEM_LOOKUP_STATES)[number];
export const MISA_AMIS_ITEM_LOOKUP_FAILURES = ['credentials', 'unreachable', 'invalid_response', 'catalogue_too_large'] as const;
export type MisaAmisItemLookupFailure = (typeof MISA_AMIS_ITEM_LOOKUP_FAILURES)[number];
export type MisaAmisConnectionTable = Refine<
  G.FinanceMisaAmisConnectionTable,
  {
    last_test_state: MisaAmisTestState | null;
    product: ColumnType<MisaAmisProduct, MisaAmisProduct | undefined, G.NotGranted>;
    legal_entity_id: LegalEntityColumn;
    item_lookup_state: MisaAmisItemLookupState | null;
    item_lookup_failure: MisaAmisItemLookupFailure | null;
  },
  'legal_entity_id'
>;
// The vouchers pushed to MISA AMIS (#3902, S3b of #3854): one row per AMIS voucher part. queued -> sending -> sent -> accepted | refused; ambiguous after a lost answer; failed when ours could not send.
export const MISA_AMIS_PUSH_STATES = ['queued', 'sending', 'sent', 'accepted', 'refused', 'ambiguous', 'failed'] as const;
export type MisaAmisPushState = (typeof MISA_AMIS_PUSH_STATES)[number];
export const MISA_AMIS_PUSH_SOURCES = ['cash_voucher', 'purchase_document', 'sales_document'] as const;
export type MisaAmisPushSource = (typeof MISA_AMIS_PUSH_SOURCES)[number];
export type MisaAmisPushTable = Refine<
  G.FinanceMisaAmisPushTable,
  {
    source_type: ColumnType<MisaAmisPushSource, MisaAmisPushSource, G.NotGranted>;
    state: ColumnType<MisaAmisPushState, MisaAmisPushState | undefined, MisaAmisPushState>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
// The check of a column mapping on an unrecognised marketplace order report (#4036, slice 1c of #3850): the last request per file, and what the worker found (the masked sheet, the check's refusal, a preview).
export const MARKETPLACE_COLUMN_CHECK_STATES = ['requested', 'done', 'failed'] as const;
export type MarketplaceColumnCheckState = (typeof MARKETPLACE_COLUMN_CHECK_STATES)[number];
export const MARKETPLACE_COLUMN_CHECK_FAILURES = ['not_a_sheet', 'too_large', 'unavailable', 'unreadable'] as const;
export type MarketplaceColumnCheckFailure = (typeof MARKETPLACE_COLUMN_CHECK_FAILURES)[number];
export const MARKETPLACE_COLUMN_CHECK_REFUSALS = ['no_header', 'bad_column', 'buyer_column', 'field_twice', 'column_twice', 'no_order_no', 'no_line', 'nothing_read', 'row_stops_file', 'too_many_rows', 'rows_without_order', 'return_without_status', 'quantity_exceeds_amount', 'dates_swapped', 'buyer_text'] as const;
export type MarketplaceColumnCheckRefusal = (typeof MARKETPLACE_COLUMN_CHECK_REFUSALS)[number];
export type MarketplaceColumnCheckTable = Refine<
  G.FinanceMarketplaceColumnCheckTable,
  {
    platform: ChannelPlatform | null;
    state: Generated<MarketplaceColumnCheckState>;
    failure: MarketplaceColumnCheckFailure | null;
    refusal: MarketplaceColumnCheckRefusal | null;
  }
>;
// The check of a connection's vouchers against the firm's MISA catalogue (#4112, S3a of #4103): the last request, and what the worker found for each party (by tax code) and item (by code).
export const MISA_AMIS_MATCH_CHECK_STATES = ['requested', 'done', 'failed'] as const;
export type MisaAmisMatchCheckState = (typeof MISA_AMIS_MATCH_CHECK_STATES)[number];
export const MISA_AMIS_MATCH_FAILURES = ['credentials', 'unreachable', 'invalid_response', 'catalogue_too_large'] as const;
export type MisaAmisMatchFailure = (typeof MISA_AMIS_MATCH_FAILURES)[number];
export type MisaAmisMatchCheckTable = Refine<
  G.FinanceMisaAmisMatchCheckTable,
  {
    state: Generated<MisaAmisMatchCheckState>;
    failure: MisaAmisMatchFailure | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
// `party_name` (S3b, #4124): a party with no tax code, keyed by its id in Ludy and found by name.
export const MISA_AMIS_MATCH_KINDS = ['party', 'item', 'party_name', 'unit', 'stock'] as const;
export type MisaAmisMatchKind = (typeof MISA_AMIS_MATCH_KINDS)[number];
export const MISA_AMIS_MATCH_STATES = ['matched', 'unknown', 'ambiguous', 'name_proposal', 'confirmed'] as const;
export type MisaAmisMatchState = (typeof MISA_AMIS_MATCH_STATES)[number];
export type MisaAmisMatchTable = Refine<
  G.FinanceMisaAmisMatchTable,
  {
    kind: ColumnType<MisaAmisMatchKind, MisaAmisMatchKind, G.NotGranted>;
    state: ColumnType<MisaAmisMatchState, MisaAmisMatchState, G.NotGranted>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
// The mapping of a marketplace report's columns a person confirmed (#4037): append-only, the latest row of an org and platform wins. `columns` is a jsonb list of the mapped columns (the place, the
// header text as the file words it and the standard field), never a cell value or a buyer column; the module reads it through its contract schema.
export type MarketplaceColumnProfileTable = Refine<G.FinanceMarketplaceColumnProfileTable, { platform: ColumnType<ChannelPlatform, ChannelPlatform, never> }>;
export type MarketplaceConnectionTable = Refine<
  G.FinanceMarketplaceConnectionTable,
  {
    platform: ColumnType<ChannelPlatform, ChannelPlatform, G.NotGranted>;
    last_test_state: MarketplaceTestState | null;
    last_poll_state: MarketplacePollState | null;
    last_income_poll_state: MarketplacePollState | null;
    authorize_state: MarketplaceAuthorizeState | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
// Marketplace stock write-back (#7360, Build 14e-1, Refs #2525): per-connection SKU listing mapping, digest-bound push batch header, and per-listing push item rows.
export const MARKETPLACE_STOCK_PUSH_BATCH_STATUSES = ['queued', 'running', 'completed', 'partial', 'failed'] as const;
export type MarketplaceStockPushBatchStatus = (typeof MARKETPLACE_STOCK_PUSH_BATCH_STATUSES)[number];
export const MARKETPLACE_STOCK_PUSH_ITEM_STATUSES = ['queued', 'sending', 'succeeded', 'failed', 'ambiguous'] as const;
export type MarketplaceStockPushItemStatus = (typeof MARKETPLACE_STOCK_PUSH_ITEM_STATUSES)[number];
export type MarketplaceStockListingTable = Refine<
  G.FinanceMarketplaceStockListingTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type MarketplaceStockPushBatchTable = Refine<
  G.FinanceMarketplaceStockPushBatchTable,
  {
    status: Generated<MarketplaceStockPushBatchStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type MarketplaceStockPushItemTable = Refine<
  G.FinanceMarketplaceStockPushItemTable,
  {
    status: Generated<MarketplaceStockPushItemStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type BankPartyRuleTable = Refine<G.FinanceBankPartyRuleTable, { kind: ColumnType<BankPartyRuleKind, BankPartyRuleKind, never>; legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type BankAccountRuleTable = Refine<G.FinanceBankAccountRuleTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;

// Learned account rules (#1399, #1452): the line's whole item description, normalized, or a keyword in it, for
// purchases or sales. What a rule matches and its direction never change in place.
export const CATEGORIZATION_RULE_MATCH_KINDS = ['description', 'keyword'] as const;
export type CategorizationRuleMatchKind = (typeof CATEGORIZATION_RULE_MATCH_KINDS)[number];
export type CategorizationRuleTable = Refine<
  G.FinanceCategorizationRuleTable,
  {
    direction: ColumnType<DocumentDirection, DocumentDirection | undefined, never>;
    match_kind: ColumnType<CategorizationRuleMatchKind, CategorizationRuleMatchKind, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// Universal multi-file intake batches, Tier 1.5 classification rules, and per-file intake items (Wave 66a, #7989).
export const INTAKE_BATCH_STATUSES = ['open', 'completed', 'archived'] as const;
export type IntakeBatchStatus = (typeof INTAKE_BATCH_STATUSES)[number];
export type IntakeBatchTable = Refine<
  G.FinanceIntakeBatchTable,
  {
    status: ColumnType<IntakeBatchStatus, IntakeBatchStatus | undefined, IntakeBatchStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

export const INTAKE_RULE_MATCH_KINDS = ['tax_code', 'filename_keyword', 'header_keyword'] as const;
export type IntakeRuleMatchKind = (typeof INTAKE_RULE_MATCH_KINDS)[number];
export const INTAKE_RULE_TARGET_KINDS = ['purchase_invoice', 'sale_invoice', 'bank_statement', 'cash_voucher', 'portal_list', 'supporting_doc'] as const;
export type IntakeRuleTargetKind = (typeof INTAKE_RULE_TARGET_KINDS)[number];
export type IntakeClassificationRuleTable = Refine<
  G.FinanceIntakeClassificationRuleTable,
  {
    match_kind: ColumnType<IntakeRuleMatchKind, IntakeRuleMatchKind, never>;
    target_kind: IntakeRuleTargetKind;
    direction: DocumentDirection | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

export const INTAKE_ITEM_STATUSES = ['pending', 'classified', 'approved', 'routed', 'rejected', 'failed'] as const;
export type IntakeItemStatus = (typeof INTAKE_ITEM_STATUSES)[number];
export const INTAKE_ITEM_TARGET_KINDS = ['purchase_invoice', 'sale_invoice', 'bank_statement', 'cash_voucher', 'portal_list', 'supporting_doc', 'unknown'] as const;
export type IntakeItemTargetKind = (typeof INTAKE_ITEM_TARGET_KINDS)[number];
export const INTAKE_CONFIDENCE_TIERS = ['high', 'medium', 'low'] as const;
export type IntakeConfidenceTier = (typeof INTAKE_CONFIDENCE_TIERS)[number];
export const INTAKE_CLASSIFIER_TIERS = ['tier1_deterministic', 'tier1_5_memory', 'tier2_ai', 'manual'] as const;
export type IntakeClassifierTier = (typeof INTAKE_CLASSIFIER_TIERS)[number];
export type IntakeItemTable = Refine<
  G.FinanceIntakeItemTable,
  {
    status: ColumnType<IntakeItemStatus, IntakeItemStatus | undefined, IntakeItemStatus>;
    target_kind: ColumnType<IntakeItemTargetKind, IntakeItemTargetKind | undefined, IntakeItemTargetKind>;
    direction: DocumentDirection | null;
    confidence_tier: ColumnType<IntakeConfidenceTier, IntakeConfidenceTier | undefined, IntakeConfidenceTier>;
    classifier_tier: ColumnType<IntakeClassifierTier, IntakeClassifierTier | undefined, IntakeClassifierTier>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// The charts of accounts Ludy knows (#1403, #11393): a regime and its version. Read only for tenant roles.
export const BOOKS_REGIMES = ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'] as const;
export type BooksRegime = (typeof BOOKS_REGIMES)[number];
export type ChartTable = Refine<G.FinanceChartTable, { regime: ColumnType<BooksRegime, never, never> }>;
// The chart an entity's books follow from a fiscal year on (no row: TT133 2026.1). Read only for tenant roles.
export type LegalEntityBooksTable = Refine<G.FinanceLegalEntityBooksTable, { regime: ColumnType<BooksRegime, never, never> }>;

// Org-scoped custom Excel export templates (Wave 66c, #7990).
export const EXPORT_TEMPLATE_VOUCHER_KINDS = ['purchase', 'sale', 'cash'] as const;
export type ExportTemplateVoucherKind = (typeof EXPORT_TEMPLATE_VOUCHER_KINDS)[number];
export const EXPORT_TEMPLATE_DATE_FORMATS = ['DD/MM/YYYY', 'YYYY-MM-DD'] as const;
export type ExportTemplateDateFormat = (typeof EXPORT_TEMPLATE_DATE_FORMATS)[number];
export type ExportTemplateTable = Refine<
  G.FinanceExportTemplateTable,
  {
    voucher_kind: ColumnType<ExportTemplateVoucherKind, ExportTemplateVoucherKind, ExportTemplateVoucherKind>;
    date_format: ColumnType<ExportTemplateDateFormat, ExportTemplateDateFormat, ExportTemplateDateFormat>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// 1-row-per-slot MISA 5-catalog master store per legal entity (Wave 32-3, #13401).
export const MISA_CATALOG_SLOTS = ['partners', 'items', 'units', 'accounts', 'general_ledger'] as const;
export type MisaCatalogSlotDb = (typeof MISA_CATALOG_SLOTS)[number];
export const MISA_CATALOG_SYNC_MODES = ['merge', 'replace'] as const;
export type MisaCatalogSyncModeDb = (typeof MISA_CATALOG_SYNC_MODES)[number];
export const MISA_CATALOG_SYNC_STATUSES = ['idle', 'pending', 'failed'] as const;
export type MisaCatalogSyncStatusDb = (typeof MISA_CATALOG_SYNC_STATUSES)[number];
export type MisaMasterCatalogTable = Refine<
  G.FinanceMisaMasterCatalogTable,
  {
    catalog_slot: ColumnType<MisaCatalogSlotDb, MisaCatalogSlotDb, G.NotGranted>;
    sync_mode: ColumnType<MisaCatalogSyncModeDb, MisaCatalogSyncModeDb | undefined, MisaCatalogSyncModeDb>;
    sync_status: ColumnType<MisaCatalogSyncStatusDb, MisaCatalogSyncStatusDb | undefined, MisaCatalogSyncStatusDb>;
    pending_mode: ColumnType<MisaCatalogSyncModeDb | null, MisaCatalogSyncModeDb | null | undefined, MisaCatalogSyncModeDb | null>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// The register of fixed assets and prepaid costs (#919). Tenant roles update only the end of a schedule, once.
export const FIXED_ASSET_KINDS = ['fixed_asset', 'prepaid_cost'] as const;
export type FixedAssetKind = (typeof FIXED_ASSET_KINDS)[number];
export type FixedAssetTable = Refine<
  G.FinanceFixedAssetTable,
  {
    kind: ColumnType<FixedAssetKind, FixedAssetKind, never>;
    accumulated_account: ColumnType<string | null, string | null | undefined, never>;
    source_document_id: ColumnType<string | null, string | null | undefined, never>;
    source_line_no: ColumnType<number | null, number | null | undefined, never>;
    ended_month: ColumnType<string | null, string | null | undefined, string | null>;
    end_reason: ColumnType<string | null, string | null | undefined, string | null>;
    ended_by: ColumnType<string | null, string | null | undefined, string | null>;
    created_by: ColumnType<string | null, string | null | undefined, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// General journal vouchers (#888): phiếu kế toán khác, NVK. The insert trigger numbers each one per org (any number
// given is replaced), and rows never change.
export type AdInvoicePostingTable = Refine<
  G.FinanceAdInvoicePostingTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

export type JournalVoucherTable = Refine<
  G.FinanceJournalVoucherTable,
  {
    number: ColumnType<number, never, never>;
    legal_entity_id: LegalEntityColumn;
    // Set with number by the insert trigger, from the kernel's number series (#1401); a row written with triggers off
    // (replica mode) keeps number_period '-' and has no allocation.
    number_period: ColumnType<string, never, never>;
    number_allocation_id: ColumnType<string | null, never, never>;
  },
  'number' | 'legal_entity_id' | 'number_period' | 'number_allocation_id'
>;

// The tax portal's purchase-invoice lists (#465). A list starts pending; the insert trigger stamps created_at and the
// update trigger stamps recorded_at and removed_at with the database clock. Rows are append-only.
export const PORTAL_LIST_STATUSES = ['pending', 'done', 'failed'] as const;
export const PORTAL_INVOICE_STATUSES = ['original', 'replacement', 'adjustment', 'replaced', 'adjusted', 'cancelled', 'unknown'] as const;
// The org is the buyer (the purchase list) or the seller (the sales list, #2141).
export const PORTAL_LIST_DIRECTIONS = ['purchase', 'sale'] as const;

export type PortalInvoiceListTable = Refine<
  G.FinancePortalInvoiceListTable,
  {
    status: ColumnType<(typeof PORTAL_LIST_STATUSES)[number], (typeof PORTAL_LIST_STATUSES)[number] | undefined, (typeof PORTAL_LIST_STATUSES)[number]>;
    direction: ColumnType<(typeof PORTAL_LIST_DIRECTIONS)[number], (typeof PORTAL_LIST_DIRECTIONS)[number] | undefined, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

export type PortalInvoiceRowTable = Refine<
  G.FinancePortalInvoiceRowTable,
  { status: ColumnType<(typeof PORTAL_INVOICE_STATUSES)[number], (typeof PORTAL_INVOICE_STATUSES)[number], never>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;

// Finance tables refined only for their legal entity (#1280).
export const DOCUMENT_REQUEST_CHANNELS = ['email', 'zalo_copy', 'link'] as const;
export type DocumentRequestChannel = (typeof DOCUMENT_REQUEST_CHANNELS)[number];
export const DOCUMENT_REQUEST_STATUSES = ['draft', 'sent', 'partially_received', 'completed', 'cancelled'] as const;
export type DocumentRequestStatus = (typeof DOCUMENT_REQUEST_STATUSES)[number];
export const DOCUMENT_REQUEST_ITEM_STATUSES = ['pending', 'received', 'matched', 'waived'] as const;
export type DocumentRequestItemStatus = (typeof DOCUMENT_REQUEST_ITEM_STATUSES)[number];

export const BALANCE_CONFIRMATION_DIRECTIONS = ['131', '331'] as const;
export type BalanceConfirmationDirection = (typeof BALANCE_CONFIRMATION_DIRECTIONS)[number];
export const BALANCE_CONFIRMATION_STATUSES = ['draft', 'sent', 'viewed', 'confirmed', 'disputed', 'cancelled'] as const;
export type BalanceConfirmationStatus = (typeof BALANCE_CONFIRMATION_STATUSES)[number];
export const BALANCE_CONFIRMATION_TRIAGE_STATUSES = ['none', 'pending', 'completed', 'failed'] as const;
export type BalanceConfirmationTriageStatus = (typeof BALANCE_CONFIRMATION_TRIAGE_STATUSES)[number];

export type BalanceConfirmationRequestTable = Refine<
  G.FinanceBalanceConfirmationRequestTable,
  {
    legal_entity_id: LegalEntityColumn;
    direction: BalanceConfirmationDirection;
    status: Generated<BalanceConfirmationStatus>;
    triage_status: Generated<BalanceConfirmationTriageStatus>;
  },
  'legal_entity_id'
>;

export type DocumentRequestTable = Refine<
  G.FinanceDocumentRequestTable,
  {
    legal_entity_id: LegalEntityColumn;
    channel: DocumentRequestChannel;
    status: Generated<DocumentRequestStatus>;
  },
  'legal_entity_id'
>;
export type DocumentRequestItemTable = Refine<
  G.FinanceDocumentRequestItemTable,
  {
    legal_entity_id: LegalEntityColumn;
    status: Generated<DocumentRequestItemStatus>;
  },
  'legal_entity_id'
>;
export type BankLineTable = Refine<G.FinanceBankLineTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// Links between open bank statement lines and already-posted bank vouchers (#8168); one-way soft-unlink.
export type BankLineVoucherLinkTable = Refine<G.FinanceBankLineVoucherLinkTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
// The disposal voucher proposal of a fixed asset's end (#6715): append-only, the latest row of an asset is the live link; the entity is the asset's, filled by the database.
export type FixedAssetEndProposalTable = Refine<G.FinanceFixedAssetEndProposalTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type DepreciationLineTable = Refine<G.FinanceDepreciationLineTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type PurchaseLineTable = Refine<
  G.FinancePurchaseLineTable,
  {
    legal_entity_id: LegalEntityColumn;
    cost_object_kind: ColumnType<CostObjectKind | null, CostObjectKind | null | undefined, never>;
  },
  'legal_entity_id'
>;
export type PurchaseTaxRateTable = Refine<G.FinancePurchaseTaxRateTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type PurchaseDocumentVoidTable = Refine<G.FinancePurchaseDocumentVoidTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;

// Ludy Social (Social plan §3.2, S3).
export const SOCIAL_POST_STATUSES = ['draft', 'scheduled', 'publishing', 'published', 'partially_published', 'failed', 'cancelled'] as const;
export const SOCIAL_VARIANT_STATUSES = [
  'draft',
  'in_review',
  'changes_requested',
  'rejected',
  'approved',
  'scheduled',
  'publishing',
  'processing',
  'published',
  'failed',
  'ambiguous',
  'needs_attention',
  'paused',
  'cancelled',
  // Taken down from its platform (#860).
  'removed',
] as const;
export const SOCIAL_ORIGINS = ['human', 'ai'] as const;
export const SOCIAL_ACTOR_ORIGINS = ['ui', 'api', 'mcp', 'agent', 'system'] as const;
export const SOCIAL_DECISIONS = ['approved', 'changes_requested', 'rejected'] as const;
// What a client said through a review link (#589): a signal for the team, never an approval.
export const SOCIAL_REVIEW_VERDICTS = ['approved', 'changes_requested', 'comment'] as const;
// A review link of one post (#589), or of a content plan's posts (#902).
export const SOCIAL_REVIEW_LINK_KINDS = ['post', 'plan'] as const;
// What an in-app notification is about (#637); a member may turn each kind off. weekly_digest is the weekly email
// digest (#1104): never a notification row, only a member's switch to turn the digest off.
export const SOCIAL_NOTIFICATION_KINDS = ['review_requested', 'decided', 'failed', 'needs_attention', 'channel_expired', 'comment', 'client_answer', 'assigned', 'review_reminder', 'feed_paused', 'mention', 'publishing_hold', 'queue_low', 'weekly_digest', 'post_outperforming', 'assignment_due', 'listening_urgent'] as const;
// Campaign landing pages (#12123, #12504).
export const SOCIAL_LANDING_PAGE_STATUSES = ['draft', 'published', 'archived'] as const;
export const SOCIAL_LANDING_PAGE_ACCENTS = ['brand', 'emerald', 'amber', 'rose', 'slate'] as const;
export const SOCIAL_LANDING_PAGE_SUBMISSION_STATUSES = ['queued', 'processed', 'failed'] as const;
export const SOCIAL_LANDING_PAGE_SUBMISSION_KINDS = ['lead', 'order'] as const;
export const SOCIAL_LANDING_PAGE_CATALOG_SOURCE_KINDS = ['quote_preset', 'stock_item', 'custom'] as const;
export const SOCIAL_LANDING_PAGE_CATALOG_VAT_RATES = ['0%', '5%', '8%', '10%', 'exempt'] as const;
export type SocialLandingPageStatus = (typeof SOCIAL_LANDING_PAGE_STATUSES)[number];
export type SocialLandingPageAccent = (typeof SOCIAL_LANDING_PAGE_ACCENTS)[number];
export type SocialLandingPageSubmissionStatus = (typeof SOCIAL_LANDING_PAGE_SUBMISSION_STATUSES)[number];
export type SocialLandingPageSubmissionKind = (typeof SOCIAL_LANDING_PAGE_SUBMISSION_KINDS)[number];
export type SocialLandingPageCatalogSourceKind = (typeof SOCIAL_LANDING_PAGE_CATALOG_SOURCE_KINDS)[number];
export type SocialLandingPageCatalogVatRate = (typeof SOCIAL_LANDING_PAGE_CATALOG_VAT_RATES)[number];
// Offline-to-online campaign QR studio (#12630).
export const SOCIAL_CAMPAIGN_QR_PLACEMENTS = ['counter_standee', 'packaging_card', 'flyer', 'menu', 'event_booth', 'other'] as const;
export const SOCIAL_CAMPAIGN_QR_TARGET_KINDS = ['landing_page', 'bio_page', 'booking_page', 'feedback'] as const;
export const SOCIAL_CAMPAIGN_QR_STATUSES = ['active', 'archived'] as const;
export type SocialCampaignQrPlacement = (typeof SOCIAL_CAMPAIGN_QR_PLACEMENTS)[number];
export type SocialCampaignQrTargetKind = (typeof SOCIAL_CAMPAIGN_QR_TARGET_KINDS)[number];
export type SocialCampaignQrStatus = (typeof SOCIAL_CAMPAIGN_QR_STATUSES)[number];
// Unified multi-channel marketing campaign workspace (#12848).
export const SOCIAL_MARKETING_CAMPAIGN_STATUSES = ['draft', 'ready', 'active', 'completed', 'archived'] as const;
export const SOCIAL_MARKETING_CAMPAIGN_PRESETS = [
  'tet',
  'valentine',
  'women_day',
  'reunification',
  'mid_autumn',
  'sale_9_9',
  'sale_10_10',
  'vietnam_women_day',
  'sale_11_11',
  'black_friday',
  'sale_12_12',
  'product_launch',
  'custom',
] as const;
export const SOCIAL_MARKETING_CAMPAIGN_ASSET_KINDS = [
  'social_post',
  'email_campaign',
  'ads_campaign',
  'landing_page',
  'campaign_qr',
  'promo_code',
] as const;
export type SocialMarketingCampaignStatus = (typeof SOCIAL_MARKETING_CAMPAIGN_STATUSES)[number];
export type SocialMarketingCampaignPreset = (typeof SOCIAL_MARKETING_CAMPAIGN_PRESETS)[number];
export type SocialMarketingCampaignAssetKind = (typeof SOCIAL_MARKETING_CAMPAIGN_ASSET_KINDS)[number];
// BYO social listening & review connector enums (#9894).
export const SOCIAL_LISTENING_SOURCE_KINDS = ['webhook', 'mcp', 'rss', 'owned_mentions'] as const;
export const SOCIAL_LISTENING_INGEST_CHANNELS = ['webhook', 'mcp_external', 'rss', 'owned_scan', 'manual'] as const;
export const SOCIAL_LISTENING_ITEM_KINDS = ['mention', 'review', 'news', 'owned_comment'] as const;
export const SOCIAL_LISTENING_SENTIMENTS = ['unclassified', 'positive', 'neutral', 'negative', 'urgent_complaint'] as const;
export const SOCIAL_LISTENING_TRIAGE_SOURCES = ['rules', 'uy_ai', 'human'] as const;
export const SOCIAL_LISTENING_ITEM_STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'] as const;
export const SOCIAL_LISTENING_ACTOR_ORIGINS = ['user', 'mcp', 'webhook', 'system'] as const;
export type SocialListeningSourceKind = (typeof SOCIAL_LISTENING_SOURCE_KINDS)[number];
export type SocialListeningIngestChannel = (typeof SOCIAL_LISTENING_INGEST_CHANNELS)[number];
export type SocialListeningItemKind = (typeof SOCIAL_LISTENING_ITEM_KINDS)[number];
export type SocialListeningSentiment = (typeof SOCIAL_LISTENING_SENTIMENTS)[number];
export type SocialListeningTriageSource = (typeof SOCIAL_LISTENING_TRIAGE_SOURCES)[number];
export type SocialListeningItemStatus = (typeof SOCIAL_LISTENING_ITEM_STATUSES)[number];
export type SocialListeningActorOrigin = (typeof SOCIAL_LISTENING_ACTOR_ORIGINS)[number];
// Why a channel's daily account snapshot has no counts (#645), and why a bring-in of its outside posts found none (#1054).
export const SOCIAL_ACCOUNT_SNAPSHOT_ERRORS = ['no_answer', 'token_expired', 'permission'] as const;
export const SOCIAL_ERROR_KINDS = ['token_expired', 'permission', 'bad_request', 'rate_limited', 'transient', 'unknown'] as const;
// Where a correction of a published variant's text stands (#1223): on its way, refused, or unclear.
export const SOCIAL_EDIT_STATES = ['pending', 'failed', 'unknown'] as const;
export type SocialEditState = (typeof SOCIAL_EDIT_STATES)[number];
// A link preview card (#641): waiting for the worker, read, or not readable and why.
export const SOCIAL_LINK_PREVIEW_STATUSES = ['pending', 'ready', 'failed'] as const;
export const SOCIAL_LINK_PREVIEW_ERRORS = ['invalid_url', 'blocked', 'dns', 'timeout', 'too_large', 'redirects', 'encoding', 'network', 'http', 'not_html'] as const;
export type SocialLinkPreviewStatus = (typeof SOCIAL_LINK_PREVIEW_STATUSES)[number];
export type SocialLinkPreviewError = (typeof SOCIAL_LINK_PREVIEW_ERRORS)[number];
// A channel's options for the composer (#1120): what a list holds (a Pinterest board's sections; since #1131 a YouTube
// channel's playlists and a WordPress site's categories and tags; since #1497 a TikTok account's creator options),
// where its read stands and why it failed.
export const SOCIAL_CHANNEL_OPTION_KINDS = ['pinterest_section', 'youtube_playlist', 'wordpress_term', 'tiktok_creator'] as const;
export const SOCIAL_CHANNEL_OPTION_STATUSES = ['pending', 'ready', 'failed'] as const;
export const SOCIAL_CHANNEL_OPTION_ERRORS = ['token_expired', 'permission', 'not_found', 'no_answer'] as const;
export type SocialChannelOptionKind = (typeof SOCIAL_CHANNEL_OPTION_KINDS)[number];
export type SocialChannelOptionStatus = (typeof SOCIAL_CHANNEL_OPTION_STATUSES)[number];
export type SocialChannelOptionError = (typeof SOCIAL_CHANNEL_OPTION_ERRORS)[number];
// The palette a label's colour comes from (#639); the app maps each name to a theme tone.
export const SOCIAL_LABEL_COLORS = ['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
// Where a library file saved from a stock photo site came from (#1106).
export const SOCIAL_MEDIA_ATTRIBUTION_PROVIDERS = ['pexels'] as const;
export type SocialMediaAttributionProvider = (typeof SOCIAL_MEDIA_ATTRIBUTION_PROVIDERS)[number];
// The corner of an image the org's logo watermark goes in (#834).
export const SOCIAL_WATERMARK_CORNERS = ['top_left', 'top_right', 'bottom_left', 'bottom_right'] as const;
// The org's team chat for Social alerts (#863): where it is, and the kinds of alert it may get.
export const SOCIAL_CHAT_ALERT_TARGETS = ['telegram', 'discord'] as const;
export const SOCIAL_CHAT_ALERT_KINDS = ['needs_approval', 'failed', 'published', 'client_answered'] as const;
// The stages of an idea on the ideas board (#701).
export const SOCIAL_IDEA_STAGES = ['new', 'planned', 'drafted', 'archived'] as const;
// Where an idea came from (#1181): a person, or an AI suggestion the member kept. Set at insert only.
export const SOCIAL_IDEA_ORIGINS = ['human', 'ai'] as const;
// Scheduled client report mail (#704): how often, the period each mail covers, and a run's kind.
export const SOCIAL_REPORT_CADENCES = ['weekly', 'monthly'] as const;
export const SOCIAL_REPORT_PERIODS = ['previous_week', 'previous_month', 'last_7_days', 'last_30_days'] as const;
export const SOCIAL_REPORT_RUN_KINDS = ['scheduled', 'test'] as const;
// The sections of a client report (#1259), on a report link and a report schedule: a list of these, each at most once
// (an array CHECK, which check-unions.db.test.ts does not read), or null for every section.
export const SOCIAL_REPORT_SECTIONS = ['note', 'goals', 'totals', 'comparison', 'channels', 'top', 'reels', 'stories', 'audience', 'clicks'] as const;
// A banned or sensitive word (#1055): shown as a warning, or blocking submit, approval and scheduling.
export const SOCIAL_BANNED_WORD_LEVELS = ['warn', 'block'] as const;
// A suggested edit on a post comment (#1236): the text it changes (the post's own, or the comment's channel's own), and
// where it stands.
export const SOCIAL_SUGGEST_FIELDS = ['post', 'channel'] as const;
export const SOCIAL_SUGGEST_STATES = ['open', 'accepted', 'skipped', 'outdated'] as const;
export type SocialSuggestField = (typeof SOCIAL_SUGGEST_FIELDS)[number];
export type SocialSuggestState = (typeof SOCIAL_SUGGEST_STATES)[number];
export type SocialVariantStatus = (typeof SOCIAL_VARIANT_STATUSES)[number];
export type SocialPostStatus = (typeof SOCIAL_POST_STATUSES)[number];
export type SocialActorOrigin = (typeof SOCIAL_ACTOR_ORIGINS)[number];
export type SocialDecision = (typeof SOCIAL_DECISIONS)[number];
export type SocialReviewVerdict = (typeof SOCIAL_REVIEW_VERDICTS)[number];
export type SocialReviewLinkKind = (typeof SOCIAL_REVIEW_LINK_KINDS)[number];
export type SocialAccountSnapshotError = (typeof SOCIAL_ACCOUNT_SNAPSHOT_ERRORS)[number];
export type SocialNotificationKind = (typeof SOCIAL_NOTIFICATION_KINDS)[number];
export type SocialLabelColor = (typeof SOCIAL_LABEL_COLORS)[number];
export type SocialIdeaStage = (typeof SOCIAL_IDEA_STAGES)[number];
export type SocialIdeaOrigin = (typeof SOCIAL_IDEA_ORIGINS)[number];
export type SocialWatermarkCorner = (typeof SOCIAL_WATERMARK_CORNERS)[number];
export type SocialChatAlertTarget = (typeof SOCIAL_CHAT_ALERT_TARGETS)[number];
export type SocialChatAlertKind = (typeof SOCIAL_CHAT_ALERT_KINDS)[number];
export type SocialReportCadence = (typeof SOCIAL_REPORT_CADENCES)[number];
export type SocialReportPeriod = (typeof SOCIAL_REPORT_PERIODS)[number];
export type SocialReportRunKind = (typeof SOCIAL_REPORT_RUN_KINDS)[number];
export type SocialReportSection = (typeof SOCIAL_REPORT_SECTIONS)[number];
export type SocialBannedWordLevel = (typeof SOCIAL_BANNED_WORD_LEVELS)[number];

export type SocialCampaignQrTable = Refine<
  G.SocialCampaignQrTable,
  {
    placement: SocialCampaignQrPlacement;
    target_kind: SocialCampaignQrTargetKind;
    status: Generated<SocialCampaignQrStatus>;
  }
>;
export type SocialMarketingCampaignTable = Refine<
  G.SocialMarketingCampaignTable,
  {
    status: Generated<SocialMarketingCampaignStatus>;
    occasion_preset: SocialMarketingCampaignPreset | null;
  }
>;
export type SocialMarketingCampaignItemTable = Refine<
  G.SocialMarketingCampaignItemTable,
  {
    asset_kind: SocialMarketingCampaignAssetKind;
  }
>;
export type SocialLandingPageTable = Refine<
  G.SocialLandingPageTable,
  {
    status: Generated<SocialLandingPageStatus>;
    accent: Generated<SocialLandingPageAccent>;
  }
>;
export type SocialLandingPageCatalogItemTable = Refine<
  G.SocialLandingPageCatalogItemTable,
  {
    source_kind: SocialLandingPageCatalogSourceKind;
    vat_rate: Generated<SocialLandingPageCatalogVatRate>;
  }
>;
export type SocialLandingPageSubmissionTable = Refine<
  G.SocialLandingPageSubmissionTable,
  {
    status: Generated<SocialLandingPageSubmissionStatus>;
    submission_kind: Generated<SocialLandingPageSubmissionKind>;
  }
>;
export type SocialListeningSourceTable = Refine<
  G.SocialListeningSourceTable,
  {
    kind: SocialListeningSourceKind;
  }
>;
export type SocialListeningItemTable = Refine<
  G.SocialListeningItemTable,
  {
    ingest_channel: ColumnType<SocialListeningIngestChannel, SocialListeningIngestChannel, never>;
    item_kind: ColumnType<SocialListeningItemKind, SocialListeningItemKind, never>;
    sentiment: Generated<SocialListeningSentiment>;
    triage_source: Generated<SocialListeningTriageSource>;
    status: Generated<SocialListeningItemStatus>;
    actor_origin: ColumnType<SocialListeningActorOrigin, SocialListeningActorOrigin, never>;
  }
>;

export type SocialPostTable = Refine<
  G.SocialPostTable,
  {
    origin: Generated<(typeof SOCIAL_ORIGINS)[number]>;
    actor_origin: Generated<SocialActorOrigin>;
    status: Generated<SocialPostStatus>;
  }
>;
export type SocialPostVariantTable = Refine<
  G.SocialPostVariantTable,
  {
    status: Generated<SocialVariantStatus>;
    error_kind: (typeof SOCIAL_ERROR_KINDS)[number] | null;
    edit_state: SocialEditState | null;
  }
>;
export type SocialReviewFeedbackTable = Refine<G.SocialReviewFeedbackTable, { verdict: ColumnType<SocialReviewVerdict, never, never> }>;
export type SocialReviewLinkTable = Refine<G.SocialReviewLinkTable, { kind: ColumnType<SocialReviewLinkKind, SocialReviewLinkKind | undefined, never> }>;
export type SocialAccountSnapshotTable = Refine<G.SocialAccountSnapshotTable, { error: ColumnType<SocialAccountSnapshotError | null, SocialAccountSnapshotError | null | undefined, never> }>;
export type SocialExternalImportTable = Refine<G.SocialExternalImportTable, { error: ColumnType<SocialAccountSnapshotError | null, SocialAccountSnapshotError | null | undefined, SocialAccountSnapshotError | null> }>;
export type SocialLinkPreviewTable = Refine<
  G.SocialLinkPreviewTable,
  {
    status: ColumnType<SocialLinkPreviewStatus, SocialLinkPreviewStatus, SocialLinkPreviewStatus>;
    error: ColumnType<SocialLinkPreviewError | null, SocialLinkPreviewError | null | undefined, SocialLinkPreviewError | null>;
  }
>;
export type SocialChannelOptionTable = Refine<
  G.SocialChannelOptionTable,
  {
    kind: ColumnType<SocialChannelOptionKind, SocialChannelOptionKind, never>;
    status: ColumnType<SocialChannelOptionStatus, SocialChannelOptionStatus, SocialChannelOptionStatus>;
    error: ColumnType<SocialChannelOptionError | null, SocialChannelOptionError | null | undefined, SocialChannelOptionError | null>;
  }
>;
export type SocialNotificationTable = Refine<G.SocialNotificationTable, { kind: ColumnType<SocialNotificationKind, SocialNotificationKind, never> }>;
export type SocialNotificationMuteTable = Refine<G.SocialNotificationMuteTable, { kind: ColumnType<SocialNotificationKind, SocialNotificationKind, never> }>;
export const SOCIAL_OCCASION_OFF_OCCASIONS = ['tet', 'women_day', 'vietnam_women_day', 'black_friday'] as const;
type SocialOccasionOffOccasion = (typeof SOCIAL_OCCASION_OFF_OCCASIONS)[number];
export type SocialOccasionOffTable = Refine<G.SocialOccasionOffTable, { occasion: ColumnType<SocialOccasionOffOccasion, SocialOccasionOffOccasion, never> }>;
export type SocialCalendarNoteTable = Refine<G.SocialCalendarNoteTable, { color: Generated<SocialLabelColor> }>;
export type SocialMediaAttributionTable = Refine<G.SocialMediaAttributionTable, { provider: SocialMediaAttributionProvider }>;
export type SocialWatermarkTable = Refine<G.SocialWatermarkTable, { corner: SocialWatermarkCorner }>;
export type SocialChatAlertTable = Refine<G.SocialChatAlertTable, { kind: SocialChatAlertTarget; events: SocialChatAlertKind[] }>;
export type SocialLabelTable = Refine<G.SocialLabelTable, { color: Generated<SocialLabelColor> }>;
export type SocialIdeaTable = Refine<G.SocialIdeaTable, { stage: Generated<SocialIdeaStage>; origin: ColumnType<SocialIdeaOrigin, SocialIdeaOrigin | undefined, never> }>;
export type SocialReportScheduleTable = Refine<G.SocialReportScheduleTable, { cadence: SocialReportCadence; period: SocialReportPeriod; sections: SocialReportSection[] | null }>;
export type SocialReportLinkTable = Refine<G.SocialReportLinkTable, { sections: SocialReportSection[] | null }>;
export type SocialReportScheduleRunTable = Refine<G.SocialReportScheduleRunTable, { kind: SocialReportRunKind }>;
export type SocialBannedWordTable = Refine<G.SocialBannedWordTable, { level: SocialBannedWordLevel }>;
export type SocialPostCommentTable = Refine<G.SocialPostCommentTable, { suggest_field: SocialSuggestField | null; suggest_state: SocialSuggestState | null }>;

export type SocialPostApprovalTable = Refine<
  G.SocialPostApprovalTable,
  {
    decision: ColumnType<SocialDecision, SocialDecision, never>;
    actor_origin: ColumnType<SocialActorOrigin, SocialActorOrigin | undefined, never>;
  }
>;

// The crm module (issue #1314): event types of booking pages.
export const EVENT_TYPE_LOCATION_KINDS = ['in_person', 'phone', 'video', 'google_meet'] as const;
// Who hosts a booking of the type (#1373): the lead host alone, one free host of the team, or every host together.
export const EVENT_TYPE_ASSIGNMENTS = ['single', 'round_robin', 'collective'] as const;
export type CrmEventTypeTable = Refine<
  G.CrmEventTypeTable,
  { location_kind: Generated<(typeof EVENT_TYPE_LOCATION_KINDS)[number]>; assignment: Generated<(typeof EVENT_TYPE_ASSIGNMENTS)[number]> }
>;
// Group classes, workshops, and capacity-capped event registrations with waitlist (#12628, Wave H2).
export const CRM_GROUP_SESSION_STATUSES = ['scheduled', 'cancelled', 'completed'] as const;
export type CrmGroupSessionStatus = (typeof CRM_GROUP_SESSION_STATUSES)[number];
export const CRM_GROUP_SESSION_REGISTRATION_STATUSES = ['confirmed', 'waitlisted', 'cancelled', 'checked_in', 'no_show'] as const;
export type CrmGroupSessionRegistrationStatus = (typeof CRM_GROUP_SESSION_REGISTRATION_STATUSES)[number];
export const CRM_GROUP_SESSION_REGISTRATION_SOURCES = ['public', 'staff'] as const;
export type CrmGroupSessionRegistrationSource = (typeof CRM_GROUP_SESSION_REGISTRATION_SOURCES)[number];
export const CRM_GROUP_SESSION_DEPOSIT_STATUSES = ['none', 'pending', 'paid', 'waived'] as const;
export type CrmGroupSessionDepositStatus = (typeof CRM_GROUP_SESSION_DEPOSIT_STATUSES)[number];
export const CRM_GROUP_SESSION_CANCEL_REASONS = ['hold_expired', 'guest', 'staff', 'erased'] as const;
export type CrmGroupSessionCancelReason = (typeof CRM_GROUP_SESSION_CANCEL_REASONS)[number];
export type CrmGroupSessionTable = Refine<
  G.CrmGroupSessionTable,
  { location_kind: Generated<(typeof EVENT_TYPE_LOCATION_KINDS)[number]>; status: Generated<CrmGroupSessionStatus> }
>;
export type CrmGroupSessionRegistrationTable = Refine<
  G.CrmGroupSessionRegistrationTable,
  {
    status: Generated<CrmGroupSessionRegistrationStatus>;
    source: Generated<CrmGroupSessionRegistrationSource>;
    deposit_status: Generated<CrmGroupSessionDepositStatus>;
    cancel_reason: CrmGroupSessionCancelReason | null;
  }
>;
// The CRM pipeline (#2225, #11193, #11938): up to 5 active pipelines per org, each with ordered stages (open, won, lost); currency references ludy_kernel.currency.
export const PIPELINE_STAGE_KINDS = ['open', 'won', 'lost'] as const;
export type CrmPipelineTable = G.CrmPipelineTable;
export type CrmPipelineStageTable = Refine<
  G.CrmPipelineStageTable,
  { kind: (typeof PIPELINE_STAGE_KINDS)[number]; pipeline_id: Generated<string> },
  'pipeline_id'
>;
export type CrmDealTable = Refine<G.CrmDealTable, { actor_origin: Generated<ActorOrigin>; referred_by_origin: Generated<ActorOrigin> }>;

// Cross-channel marketing attribution touches per contact and immutable deal snapshots (#12390, Wave F4).
export const CRM_ATTRIBUTION_TOUCH_ROLES = ['first', 'last'] as const;
export type CrmAttributionTouchRole = (typeof CRM_ATTRIBUTION_TOUCH_ROLES)[number];
export const CRM_ATTRIBUTION_SOURCE_KINDS = [
  'landing_page',
  'bio_page',
  'web_chat',
  'email_campaign',
  'booking',
  'meta_ads',
  'social_inbox',
  'referral',
  'direct',
] as const;
export type CrmAttributionSourceKind = (typeof CRM_ATTRIBUTION_SOURCE_KINDS)[number];
export type CrmAttributionTouchTable = Refine<
  G.CrmAttributionTouchTable,
  {
    touch_role: CrmAttributionTouchRole;
    source_kind: CrmAttributionSourceKind;
    click_id_kind: AdsConversionClickIdKind | null;
  }
>;
// A quote of a deal (#2693): a draft until a person sends it (crm.quote.send, #2694); the status, the number and the sent columns change only through the guard trigger's transitions.
export const QUOTE_STATUSES = ['draft', 'sent', 'accepted', 'declined', 'superseded'] as const;
export const QUOTE_SENT_VIA = ['link', 'email'] as const;
export const QUOTE_LINE_KINDS = ['item', 'text'] as const;
export const QUOTE_PAYMENT_STATUSES = ['unpaid', 'proposed', 'paid'] as const;
export const QUOTE_PAYMENT_PROPOSED_SOURCES = ['bank_feed', 'payment_collection'] as const;
export const QUOTE_PAYMENT_PAID_SOURCES = ['bank_feed', 'payment_collection', 'manual'] as const;
export const QUOTE_CUSTOMER_RESPONSE_ACTIONS = ['decline', 'request_revision'] as const;
export const QUOTE_DECLINE_REASON_CODES = ['price', 'scope', 'timeline', 'other'] as const;
export type CrmQuoteTable = Refine<
  G.CrmQuoteTable,
  {
    status: Generated<(typeof QUOTE_STATUSES)[number]>;
    sent_via: (typeof QUOTE_SENT_VIA)[number] | null;
    actor_origin: Generated<ActorOrigin>;
    payment_status: Generated<(typeof QUOTE_PAYMENT_STATUSES)[number]>;
    payment_proposed_source: (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number] | null;
    payment_dismissed_source: (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number] | null;
    payment_paid_source: (typeof QUOTE_PAYMENT_PAID_SOURCES)[number] | null;
    customer_response_action: ColumnType<
      (typeof QUOTE_CUSTOMER_RESPONSE_ACTIONS)[number] | null,
      (typeof QUOTE_CUSTOMER_RESPONSE_ACTIONS)[number] | null | undefined,
      never
    >;
    customer_response_reason_code: ColumnType<
      (typeof QUOTE_DECLINE_REASON_CODES)[number] | null,
      (typeof QUOTE_DECLINE_REASON_CODES)[number] | null | undefined,
      never
    >;
  }
>;
export type CrmQuoteLineTable = Refine<G.CrmQuoteLineTable, { kind: (typeof QUOTE_LINE_KINDS)[number]; actor_origin: Generated<ActorOrigin> }>;
// Split-milestone payment schedule tranches on Quotes and Sales Orders (#12627, Wave H1).
export const QUOTE_PAYMENT_MILESTONE_DUE_KINDS = ['on_acceptance', 'days_after_order', 'fixed_date'] as const;
export type CrmQuotePaymentMilestoneTable = Refine<
  G.CrmQuotePaymentMilestoneTable,
  {
    due_kind: Generated<(typeof QUOTE_PAYMENT_MILESTONE_DUE_KINDS)[number]>;
  }
>;
export const SALES_ORDER_PAYMENT_MILESTONE_STATUSES = ['pending', 'paid', 'waived'] as const;
export type CrmSalesOrderPaymentMilestoneTable = Refine<
  G.CrmSalesOrderPaymentMilestoneTable,
  {
    status: Generated<(typeof SALES_ORDER_PAYMENT_MILESTONE_STATUSES)[number]>;
    proposed_source: (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number] | null;
    dismissed_source: (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number] | null;
  }
>;
// The sales order of an accepted quote, direct chat-commerce order, or self-service landing-page order (#2696, #12121, #12504, ADR-0050).
export const SALES_ORDER_STATUSES = ['pending_confirmation', 'confirmed', 'cancelled'] as const;
export const QUOTE_ACCEPTED_VIA = ['chat', 'email', 'phone', 'in_person', 'other', 'esign', 'public_link'] as const;
export const SALES_ORDER_SOURCE_CHANNELS = [
  'zalo_oa',
  'facebook_page',
  'instagram',
  'whatsapp',
  'telegram',
  'threads',
  'youtube',
  'google_business',
  'tiktok_shop',
  'email',
  'bio_inquiry',
  'web_chat',
  'landing_page',
  'web_inquiry',
  'sandbox',
] as const;
export type CrmSalesOrderTable = Refine<
  G.CrmSalesOrderTable,
  {
    status: Generated<(typeof SALES_ORDER_STATUSES)[number]>;
    accepted_via: (typeof QUOTE_ACCEPTED_VIA)[number] | null;
    source_channel: ColumnType<(typeof SALES_ORDER_SOURCE_CHANNELS)[number] | null, (typeof SALES_ORDER_SOURCE_CHANNELS)[number] | null | undefined, never>;
    payment_status: Generated<(typeof QUOTE_PAYMENT_STATUSES)[number]>;
    payment_proposed_source: (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number] | null;
    payment_dismissed_source: (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number] | null;
    payment_paid_source: (typeof QUOTE_PAYMENT_PAID_SOURCES)[number] | null;
  }
>;
// The delivery of a sales order line (Q4b, #2697): a delivery or the reversal of one (the same set as the CHECK constraint, compared by check-unions.db.test.ts).
export const SALES_ORDER_DELIVERY_KINDS = ['delivery', 'reversal'] as const;
export type CrmSalesOrderDeliveryTable = Refine<G.CrmSalesOrderDeliveryTable, { kind: (typeof SALES_ORDER_DELIVERY_KINDS)[number] }>;
export type CrmSalesOrderLineTable = Refine<G.CrmSalesOrderLineTable, { kind: (typeof QUOTE_LINE_KINDS)[number] }>;
// The next step a stale deal raises (#2381): why it was raised, whether it is open, done by a person or closed by the deal's own change, and why it
// closed. Written by the stale-deal rule (system context) and by the commands that mark it done, snooze it or close it.
export const DEAL_NEXT_STEP_REASONS = ['no_activity', 'past_close', 'quote_unanswered', 'quote_expiring'] as const;
export const PARTY_ATTENTION_KINDS = ['quote_viewed', 'quote_expiring', 'quote_unanswered', 'customer_replied'] as const;
export type CrmPartyAttentionSeenTable = Refine<
  G.CrmPartyAttentionSeenTable,
  { kind: (typeof PARTY_ATTENTION_KINDS)[number] }
>;
// Target Accounts & Contact Lifecycle Stage + Monthly/Quarterly Sales Revenue Targets (#9551 Slice 2).
export const PARTY_LIFECYCLE_STAGES = ['target', 'lead', 'prospect', 'customer', 'churned'] as const;
export const TARGET_ACCOUNT_TIERS = ['a', 'b', 'c'] as const;
export type CrmPartyProfileTable = Refine<
  G.CrmPartyProfileTable,
  {
    lifecycle_stage: Generated<(typeof PARTY_LIFECYCLE_STAGES)[number]>;
    target_tier: (typeof TARGET_ACCOUNT_TIERS)[number] | null;
  }
>;
export const SALES_TARGET_PERIOD_KINDS = ['month', 'quarter'] as const;
export const SALES_TARGET_SCOPE_KINDS = ['org', 'member'] as const;
export type CrmSalesTargetTable = Refine<
  G.CrmSalesTargetTable,
  {
    period_kind: (typeof SALES_TARGET_PERIOD_KINDS)[number];
    scope_kind: (typeof SALES_TARGET_SCOPE_KINDS)[number];
  }
>;
export const DEAL_NEXT_STEP_STATUSES = ['open', 'done', 'closed'] as const;
export const DEAL_NEXT_STEP_CLOSE_REASONS = ['deal_edited', 'deal_moved', 'deal_closed', 'quote_decided'] as const;
export type CrmDealNextStepTable = Refine<
  G.CrmDealNextStepTable,
  {
    reason: (typeof DEAL_NEXT_STEP_REASONS)[number];
    status: Generated<(typeof DEAL_NEXT_STEP_STATUSES)[number]>;
    closed_reason: (typeof DEAL_NEXT_STEP_CLOSE_REASONS)[number] | null;
  }
>;
// Manual meetings, calls, and deal/contact activity notes (#9550).
export const CRM_ACTIVITY_KINDS = ['meeting', 'call', 'note'] as const;
export const CRM_ACTIVITY_CHANNELS = ['in_person', 'phone', 'video', 'zalo', 'other'] as const;
export const CRM_ACTIVITY_OUTCOMES = ['completed', 'no_show', 'rescheduled', 'follow_up_needed'] as const;
export type CrmActivityLogTable = Refine<
  G.CrmActivityLogTable,
  {
    kind: (typeof CRM_ACTIVITY_KINDS)[number];
    channel: (typeof CRM_ACTIVITY_CHANNELS)[number] | null;
    outcome: (typeof CRM_ACTIVITY_OUTCOMES)[number] | null;
  }
>;
// Event-driven Dy pre-staged action bundles on deal-linked meetings and inbound emails (#9313).
export const DY_BUNDLE_STATUSES = ['pending', 'applied', 'partially_applied', 'dismissed', 'expired'] as const;
export const DY_BUNDLE_SOURCE_KINDS = ['meeting_published', 'deal_inbound'] as const;
export const DY_BUNDLE_ORIGINS = ['builtin', 'mcp'] as const;
export const DY_BUNDLE_COWORKERS = ['sales'] as const;
export type CrmDyActionBundleTable = Refine<
  G.CrmDyActionBundleTable,
  {
    source_kind: (typeof DY_BUNDLE_SOURCE_KINDS)[number];
    origin: (typeof DY_BUNDLE_ORIGINS)[number];
    coworker: Generated<(typeof DY_BUNDLE_COWORKERS)[number]>;
    status: Generated<(typeof DY_BUNDLE_STATUSES)[number]>;
  }
>;
// Wake-driven Dy pre-meeting brief drafts for upcoming bookings and org-visible CRM-linked meetings (#9751).
export const PRE_MEETING_BRIEF_TARGET_KINDS = ['booking', 'meeting'] as const;
export const PRE_MEETING_BRIEF_STATUSES = ['pending', 'acknowledged', 'dismissed', 'expired'] as const;
export const PRE_MEETING_BRIEF_ORIGINS = ['ai', 'fallback'] as const;
export type CrmPreMeetingBriefTable = Refine<
  G.CrmPreMeetingBriefTable,
  {
    target_kind: ColumnType<(typeof PRE_MEETING_BRIEF_TARGET_KINDS)[number], (typeof PRE_MEETING_BRIEF_TARGET_KINDS)[number], never>;
    status: Generated<(typeof PRE_MEETING_BRIEF_STATUSES)[number]>;
    origin: ColumnType<(typeof PRE_MEETING_BRIEF_ORIGINS)[number], (typeof PRE_MEETING_BRIEF_ORIGINS)[number] | undefined, never>;
  }
>;
// Lightweight PDPL-safe per-rep writing style memory for Dy drafts (#9314).
export const REP_STYLE_SALUTATIONS = ['anh_chi', 'ban', 'auto'] as const;
export const REP_STYLE_LENGTH_PREFS = ['short', 'balanced', 'detailed'] as const;
export type CrmRepStyleProfileTable = Refine<
  G.CrmRepStyleProfileTable,
  {
    salutation: Generated<(typeof REP_STYLE_SALUTATIONS)[number]>;
    length_pref: Generated<(typeof REP_STYLE_LENGTH_PREFS)[number]>;
  }
>;
export const ENRICHMENT_RUN_TRIGGERS = ['manual', 'scheduled'] as const;
export const ENRICHMENT_RUN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export const ENRICHMENT_STOP_REASONS = ['rate_limit', 'unavailable', 'disabled'] as const;
export const ENRICHMENT_SCHEDULE_CADENCES = ['off', 'weekly', 'biweekly'] as const;
export type CrmEnrichmentRunTable = Refine<
  G.CrmEnrichmentRunTable,
  {
    trigger_kind: ColumnType<(typeof ENRICHMENT_RUN_TRIGGERS)[number], (typeof ENRICHMENT_RUN_TRIGGERS)[number], G.NotGranted>;
    status: Generated<(typeof ENRICHMENT_RUN_STATUSES)[number]>;
    stop_reason: (typeof ENRICHMENT_STOP_REASONS)[number] | null;
  }
>;
export type CrmEnrichmentScheduleTable = Refine<
  G.CrmEnrichmentScheduleTable,
  {
    cadence: Generated<(typeof ENRICHMENT_SCHEDULE_CADENCES)[number]>;
  }
>;
// Partner pitch deck & company profile 3-column verifiable dossier (#9552).
export const CRM_COMPANY_DOSSIER_STATUSES = ['processing', 'ready', 'failed'] as const;
export type CrmCompanyDossierTable = Refine<
  G.CrmCompanyDossierTable,
  {
    status: Generated<(typeof CRM_COMPANY_DOSSIER_STATUSES)[number]>;
  }
>;
// CRM custom fields for Contacts, Companies, and Deals (#12122, Wave D2).
export const CRM_CUSTOM_FIELD_ENTITY_TYPES = ['contact', 'company', 'deal'] as const;
export const CRM_CUSTOM_FIELD_TYPES = ['text', 'number', 'decimal', 'date', 'boolean', 'select'] as const;
export const CRM_CUSTOM_FIELD_DATA_CLASSES = ['internal', 'pii'] as const;
export const CRM_CUSTOM_FIELD_VALUE_SOURCES = ['human', 'ai_accepted'] as const;
export type CrmCustomFieldDefinitionTable = Refine<
  G.CrmCustomFieldDefinitionTable,
  {
    entity_type: (typeof CRM_CUSTOM_FIELD_ENTITY_TYPES)[number];
    field_type: (typeof CRM_CUSTOM_FIELD_TYPES)[number];
    data_class: Generated<(typeof CRM_CUSTOM_FIELD_DATA_CLASSES)[number]>;
  }
>;
export type CrmCustomFieldValueTable = Refine<
  G.CrmCustomFieldValueTable,
  {
    entity_type: (typeof CRM_CUSTOM_FIELD_ENTITY_TYPES)[number];
    source: Generated<(typeof CRM_CUSTOM_FIELD_VALUE_SOURCES)[number]>;
  }
>;
// Recurring CRM retainers and auto-renewal cycle tracking (#12304, Wave E2).
export const CRM_RETAINER_SOURCE_KINDS = ['deal', 'sales_order'] as const;
export const CRM_RETAINER_CADENCES = ['monthly', 'quarterly', 'annual'] as const;
export const CRM_RETAINER_STATUSES = ['active', 'paused', 'cancelled'] as const;
export const CRM_RETAINER_CYCLE_STATUSES = ['open', 'proposal_pending', 'quoted', 'won', 'lost', 'skipped'] as const;
export const CRM_RETAINER_CYCLE_AI_ORIGINS = ['ai', 'deterministic'] as const;
export type CrmRetainerTable = Refine<
  G.CrmRetainerTable,
  {
    source_kind: (typeof CRM_RETAINER_SOURCE_KINDS)[number];
    cadence: (typeof CRM_RETAINER_CADENCES)[number];
    status: Generated<(typeof CRM_RETAINER_STATUSES)[number]>;
  }
>;
export type CrmRetainerCycleTable = Refine<
  G.CrmRetainerCycleTable,
  {
    status: Generated<(typeof CRM_RETAINER_CYCLE_STATUSES)[number]>;
    ai_origin: Generated<(typeof CRM_RETAINER_CYCLE_AI_ORIGINS)[number]>;
  }
>;
// Post-order and post-booking CSAT collector and verified testimonials (#12508, Wave G4).
export const CRM_FEEDBACK_SOURCE_KINDS = ['order', 'booking'] as const;
export const CRM_FEEDBACK_MODERATION_STATUSES = ['pending', 'approved', 'hidden'] as const;
export const CRM_FEEDBACK_RECOVERY_STATUSES = ['none', 'open', 'resolved'] as const;
export type CrmCustomerFeedbackTable = Refine<
  G.CrmCustomerFeedbackTable,
  {
    source_kind: (typeof CRM_FEEDBACK_SOURCE_KINDS)[number];
    moderation_status: Generated<(typeof CRM_FEEDBACK_MODERATION_STATUSES)[number]>;
    recovery_status: Generated<(typeof CRM_FEEDBACK_RECOVERY_STATUSES)[number]>;
  }
>;
// Sales order returns, exchanges, and warranty claims (#12631, Wave H5).
export const CRM_ORDER_RETURN_CLAIM_TYPES = ['return', 'exchange', 'warranty'] as const;
export const CRM_ORDER_RETURN_CLAIM_STATUSES = [
  'submitted',
  'reviewing',
  'approved_exchange',
  'approved_credit',
  'approved_refund_pending',
  'warranty_repair',
  'rejected',
  'closed',
] as const;
export const CRM_ORDER_RETURN_CLAIM_FINAL_DECISIONS = [
  'approved_exchange',
  'approved_credit',
  'approved_refund_pending',
  'warranty_repair',
  'rejected',
] as const;
export const CRM_ORDER_RETURN_CLAIM_SOURCE_CHANNELS = ['order_link', 'customer_portal', 'internal'] as const;
export type CrmOrderReturnClaimTable = Refine<
  G.CrmOrderReturnClaimTable,
  {
    claim_type: (typeof CRM_ORDER_RETURN_CLAIM_TYPES)[number];
    status: Generated<(typeof CRM_ORDER_RETURN_CLAIM_STATUSES)[number]>;
    final_decision: (typeof CRM_ORDER_RETURN_CLAIM_FINAL_DECISIONS)[number] | null;
    source_channel: Generated<(typeof CRM_ORDER_RETURN_CLAIM_SOURCE_CHANNELS)[number]>;
  }
>;
// Customer loyalty tiers and per-party repeat-buyer LTV projection (#12391, Wave F5).
export const CRM_LOYALTY_WINDOW_MODES = ['rolling_12m', 'lifetime'] as const;
export const CRM_LOYALTY_ACCENT_COLORS = ['slate', 'sky', 'amber', 'violet', 'emerald', 'rose'] as const;
export type CrmLoyaltyTierTable = Refine<
  G.CrmLoyaltyTierTable,
  {
    window_mode: Generated<(typeof CRM_LOYALTY_WINDOW_MODES)[number]>;
    accent_color: Generated<(typeof CRM_LOYALTY_ACCENT_COLORS)[number]>;
  }
>;
export type CrmPartyLoyaltyTable = G.CrmPartyLoyaltyTable;
// Prepaid service packages and append-only session credit ledger (#12506, Wave G2).
export const CRM_SERVICE_PACK_STATUSES = ['active', 'exhausted', 'expired', 'cancelled'] as const;
export const CRM_SESSION_CREDIT_ENTRY_KINDS = ['grant', 'redeem', 'undo', 'expire', 'adjust'] as const;
export const CRM_SESSION_CREDIT_REASON_CODES = [
  'manual_grant',
  'order_grant',
  'quote_grant',
  'booking_attended',
  'staff_checkin',
  'staff_undo',
  'pack_expired',
  'manual_adjustment',
] as const;
export type CrmServicePackTemplateTable = G.CrmServicePackTemplateTable;
export type CrmCustomerServicePackTable = Refine<
  G.CrmCustomerServicePackTable,
  {
    status: Generated<(typeof CRM_SERVICE_PACK_STATUSES)[number]>;
  }
>;
export type CrmSessionCreditLedgerTable = Refine<
  G.CrmSessionCreditLedgerTable,
  {
    entry_kind: ColumnType<
      (typeof CRM_SESSION_CREDIT_ENTRY_KINDS)[number],
      (typeof CRM_SESSION_CREDIT_ENTRY_KINDS)[number],
      G.NotGranted
    >;
    reason_code: ColumnType<
      (typeof CRM_SESSION_CREDIT_REASON_CODES)[number] | null,
      (typeof CRM_SESSION_CREDIT_REASON_CODES)[number] | null,
      G.NotGranted
    >;
  }
>;
// Digital Gift Cards and Prepaid Store Credit Wallets VND (#12629, Wave H3).
export const CRM_GIFT_CARD_KINDS = ['gift_card', 'store_credit'] as const;
export const CRM_GIFT_CARD_STATUSES = ['active', 'depleted', 'expired', 'voided'] as const;
export const CRM_GIFT_CARD_LEDGER_ENTRY_KINDS = ['issue', 'redeem', 'refund_restore', 'expire', 'void'] as const;
// Restock waitlist entries for sold-out mini-catalog items (#12849, Wave I5).
export const CRM_RESTOCK_WAITLIST_STATUSES = ['waiting', 'notified', 'cancelled', 'erased'] as const;
export type CrmRestockWaitlistTable = Refine<
  G.CrmRestockWaitlistTable,
  {
    status: Generated<(typeof CRM_RESTOCK_WAITLIST_STATUSES)[number]>;
  }
>;
// 2-Way Sales Rep Mailbox Sync for Gmail and Microsoft 365 (#13111, Wave J4).
export const CRM_REP_MAILBOX_PROVIDERS = ['gmail', 'outlook'] as const;
export const CRM_REP_MAILBOX_VISIBILITIES = ['shared_with_crm', 'private_to_rep'] as const;
export const CRM_REP_MAILBOX_STATUSES = ['active', 'paused', 'expired', 'disconnecting'] as const;
export const CRM_REP_MAILBOX_DIRECTIONS = ['inbound', 'outbound'] as const;
export const CRM_REP_MAILBOX_DELIVERY_STATUSES = ['synced', 'pending_send', 'sending', 'sent', 'send_failed'] as const;
export const CRM_REP_MAILBOX_PROPOSAL_KINDS = ['follow_up_task', 'deal_stage_change', 'commitment'] as const;
export const CRM_REP_MAILBOX_PROPOSAL_CONFIDENCES = ['low', 'medium', 'high'] as const;
export const CRM_REP_MAILBOX_PROPOSAL_ACTOR_ORIGINS = ['ai', 'system'] as const;
export const CRM_REP_MAILBOX_PROPOSAL_STATUSES = ['pending', 'approved', 'dismissed'] as const;
export type CrmRepMailboxConnectionTable = Refine<
  G.CrmRepMailboxConnectionTable,
  {
    provider: ColumnType<(typeof CRM_REP_MAILBOX_PROVIDERS)[number], (typeof CRM_REP_MAILBOX_PROVIDERS)[number], G.NotGranted>;
    default_visibility: Generated<(typeof CRM_REP_MAILBOX_VISIBILITIES)[number]>;
    status: Generated<(typeof CRM_REP_MAILBOX_STATUSES)[number]>;
  }
>;
export type CrmRepMailboxMessageTable = Refine<
  G.CrmRepMailboxMessageTable,
  {
    direction: ColumnType<(typeof CRM_REP_MAILBOX_DIRECTIONS)[number], (typeof CRM_REP_MAILBOX_DIRECTIONS)[number], G.NotGranted>;
    visibility: Generated<(typeof CRM_REP_MAILBOX_VISIBILITIES)[number]>;
    delivery_status: Generated<(typeof CRM_REP_MAILBOX_DELIVERY_STATUSES)[number]>;
  }
>;
export type CrmRepMailboxProposalTable = Refine<
  G.CrmRepMailboxProposalTable,
  {
    visibility: Generated<(typeof CRM_REP_MAILBOX_VISIBILITIES)[number]>;
    kind: ColumnType<(typeof CRM_REP_MAILBOX_PROPOSAL_KINDS)[number], (typeof CRM_REP_MAILBOX_PROPOSAL_KINDS)[number], G.NotGranted>;
    confidence: Generated<(typeof CRM_REP_MAILBOX_PROPOSAL_CONFIDENCES)[number]>;
    actor_origin: ColumnType<
      (typeof CRM_REP_MAILBOX_PROPOSAL_ACTOR_ORIGINS)[number],
      (typeof CRM_REP_MAILBOX_PROPOSAL_ACTOR_ORIGINS)[number] | undefined,
      G.NotGranted
    >;
    status: Generated<(typeof CRM_REP_MAILBOX_PROPOSAL_STATUSES)[number]>;
  }
>;
export type CrmGiftCardTable = Refine<
  G.CrmGiftCardTable,
  {
    kind: (typeof CRM_GIFT_CARD_KINDS)[number];
    status: Generated<(typeof CRM_GIFT_CARD_STATUSES)[number]>;
  }
>;
export type CrmGiftCardLedgerTable = Refine<
  G.CrmGiftCardLedgerTable,
  {
    entry_kind: ColumnType<
      (typeof CRM_GIFT_CARD_LEDGER_ENTRY_KINDS)[number],
      (typeof CRM_GIFT_CARD_LEDGER_ENTRY_KINDS)[number],
      G.NotGranted
    >;
  }
>;
// Customer Birthday Perks and Product Consumable Reorder Cadence (#12846, Wave I2).
export const CRM_LEAD_SCORE_SIGNAL_TYPES = [
  'inbox_reply',
  'catalog_checkout',
  'restock_waitlist',
  'booking_scheduled',
  'email_engagement',
  'quote_viewed',
  'quote_requested',
  'repeat_paid_order',
  'email_bounced',
] as const;
export type CrmLeadScoreSignalType = (typeof CRM_LEAD_SCORE_SIGNAL_TYPES)[number];
export const CRM_LEAD_SCORE_TIERS = ['hot', 'warm', 'cold'] as const;
export type CrmLeadScoreTier = (typeof CRM_LEAD_SCORE_TIERS)[number];
export type CrmLeadScoreRuleTable = Refine<
  G.CrmLeadScoreRuleTable,
  {
    signal_type: CrmLeadScoreSignalType;
  }
>;
export type CrmLeadScoreSnapshotTable = Refine<
  G.CrmLeadScoreSnapshotTable,
  {
    tier: CrmLeadScoreTier;
  }
>;
export const CRM_HELP_ARTICLE_STATUSES = ['draft', 'published', 'archived'] as const;
export type CrmHelpArticleStatus = (typeof CRM_HELP_ARTICLE_STATUSES)[number];
export type CrmHelpArticleTable = Refine<
  G.CrmHelpArticleTable,
  {
    status: CrmHelpArticleStatus;
  }
>;
export const LIFECYCLE_REMINDER_KINDS = ['birthday', 'reorder'] as const;
export const LIFECYCLE_ACTION_KINDS = [
  'voucher_issued',
  'sequence_enrolled',
  'message_sent',
  'snoozed',
  'dismissed',
] as const;
export type CrmLifecycleReminderTable = Refine<
  G.CrmLifecycleReminderTable,
  {
    kind: (typeof LIFECYCLE_REMINDER_KINDS)[number];
    action_kind: (typeof LIFECYCLE_ACTION_KINDS)[number];
  }
>;
// External Collaborator (CTV / KOC) Affiliate Tracking & Monthly Commissions (#12847, Wave I3).
export const CRM_AFFILIATE_RATE_KINDS = ['percent', 'fixed_vnd'] as const;
export const CRM_AFFILIATE_PARTNER_STATUSES = ['active', 'paused'] as const;
export const CRM_AFFILIATE_LEDGER_ENTRY_KINDS = [
  'accrual',
  'clawback',
  'clawback_reversal',
  'carry_forward_out',
  'carry_forward_in',
  'settlement',
] as const;
export const CRM_AFFILIATE_CURRENCIES = ['VND'] as const;
export type CrmAffiliatePartnerTable = Refine<
  G.CrmAffiliatePartnerTable,
  {
    rate_kind: (typeof CRM_AFFILIATE_RATE_KINDS)[number];
    status: Generated<(typeof CRM_AFFILIATE_PARTNER_STATUSES)[number]>;
    currency: Generated<(typeof CRM_AFFILIATE_CURRENCIES)[number]>;
  }
>;
export type CrmAffiliateCommissionLedgerTable = Refine<
  G.CrmAffiliateCommissionLedgerTable,
  {
    entry_kind: ColumnType<
      (typeof CRM_AFFILIATE_LEDGER_ENTRY_KINDS)[number],
      (typeof CRM_AFFILIATE_LEDGER_ENTRY_KINDS)[number],
      G.NotGranted
    >;
    rate_kind: ColumnType<
      (typeof CRM_AFFILIATE_RATE_KINDS)[number] | null,
      (typeof CRM_AFFILIATE_RATE_KINDS)[number] | null,
      G.NotGranted
    >;
    currency: ColumnType<
      (typeof CRM_AFFILIATE_CURRENCIES)[number],
      (typeof CRM_AFFILIATE_CURRENCIES)[number] | undefined,
      G.NotGranted
    >;
  }
>;
// Customer-group & loyalty-tier price lists and multi-line combo bundles (#12509, Wave G5).
export const CRM_PRICE_LIST_STATUSES = ['active', 'archived'] as const;
export const CRM_PRICE_LIST_ITEM_TARGET_KINDS = ['stock_item', 'quote_preset', 'description'] as const;
export const CRM_PRICE_LIST_ITEM_PRICING_MODES = ['fixed', 'percent_discount'] as const;
export const CRM_ITEM_BUNDLE_PRICING_MODES = ['sum_lines', 'fixed_bundle_price', 'percent_discount'] as const;
export const CRM_ITEM_BUNDLE_STATUSES = ['active', 'archived'] as const;
export type CrmPriceListTable = Refine<
  G.CrmPriceListTable,
  {
    status: Generated<(typeof CRM_PRICE_LIST_STATUSES)[number]>;
  }
>;
export type CrmPriceListItemTable = Refine<
  G.CrmPriceListItemTable,
  {
    target_kind: (typeof CRM_PRICE_LIST_ITEM_TARGET_KINDS)[number];
    pricing_mode: (typeof CRM_PRICE_LIST_ITEM_PRICING_MODES)[number];
  }
>;
export type CrmItemBundleTable = Refine<
  G.CrmItemBundleTable,
  {
    pricing_mode: Generated<(typeof CRM_ITEM_BUNDLE_PRICING_MODES)[number]>;
    status: Generated<(typeof CRM_ITEM_BUNDLE_STATUSES)[number]>;
  }
>;
export type CrmItemBundleLineTable = G.CrmItemBundleLineTable;
// Promo and voucher codes for Quotes, Sales Orders, and Landing Pages (#12387, Wave F1).
export const CRM_PROMO_DISCOUNT_KINDS = ['percent', 'fixed'] as const;
export const CRM_PROMO_STATUSES = ['active', 'paused', 'archived'] as const;
export const CRM_PROMO_REDEMPTION_TARGET_KINDS = ['quote', 'sales_order'] as const;
export const CRM_PROMO_REDEMPTION_STATUSES = ['applied', 'released'] as const;
export type CrmPromoCodeTable = Refine<
  G.CrmPromoCodeTable,
  {
    discount_kind: (typeof CRM_PROMO_DISCOUNT_KINDS)[number];
    status: Generated<(typeof CRM_PROMO_STATUSES)[number]>;
  }
>;
export type CrmPromoRedemptionTable = Refine<
  G.CrmPromoRedemptionTable,
  {
    target_kind: (typeof CRM_PROMO_REDEMPTION_TARGET_KINDS)[number];
    status: Generated<(typeof CRM_PROMO_REDEMPTION_STATUSES)[number]>;
  }
>;
// Customer referral program, per-customer referral codes, and automated reward voucher ledger (#12507, Wave G3).
export const CRM_REFERRAL_SHARE_TARGET_KINDS = ['auto', 'landing_page', 'bio_page'] as const;
export const CRM_REFERRAL_CODE_STATUSES = ['active', 'paused', 'revoked'] as const;
export const CRM_REFERRAL_CONVERSION_SOURCE_KINDS = ['sales_order', 'deal', 'landing_page', 'bio_page', 'quote', 'manual'] as const;
export const CRM_REFERRAL_CONVERSION_STATUSES = ['pending', 'rewarded', 'capped', 'rejected', 'revoked'] as const;
export const CRM_REFERRAL_REJECTION_REASONS = [
  'program_disabled',
  'code_inactive',
  'self_referral',
  'contact_collision',
  'already_referred',
  'below_minimum',
  'currency_mismatch',
  'monthly_cap_reached',
  'party_erased',
  'order_cancelled',
] as const;
export type CrmReferralProgramTable = Refine<
  G.CrmReferralProgramTable,
  {
    referee_discount_kind: Generated<(typeof CRM_PROMO_DISCOUNT_KINDS)[number]>;
    referrer_reward_kind: Generated<(typeof CRM_PROMO_DISCOUNT_KINDS)[number]>;
    share_target_kind: Generated<(typeof CRM_REFERRAL_SHARE_TARGET_KINDS)[number]>;
  }
>;
export type CrmCustomerReferralCodeTable = Refine<
  G.CrmCustomerReferralCodeTable,
  {
    status: Generated<(typeof CRM_REFERRAL_CODE_STATUSES)[number]>;
  }
>;
export type CrmReferralConversionTable = Refine<
  G.CrmReferralConversionTable,
  {
    source_kind: Generated<(typeof CRM_REFERRAL_CONVERSION_SOURCE_KINDS)[number]>;
    status: Generated<(typeof CRM_REFERRAL_CONVERSION_STATUSES)[number]>;
    rejection_reason: (typeof CRM_REFERRAL_REJECTION_REASONS)[number] | null;
  }
>;
// Contact import staging (#2229): a batch is staged until it is committed, cancelled or expired; a row is classified as
// new, a duplicate of a party or of an earlier row, a conflict between two parties, or invalid.
export const IMPORT_BATCH_STATUSES = ['staged', 'committed', 'cancelled', 'expired'] as const;
export const IMPORT_ON_DUPLICATE_CHOICES = ['skip', 'fill_empty'] as const;
export const IMPORT_ROW_OUTCOMES = ['new', 'duplicate', 'conflict', 'invalid'] as const;
// What the company cell of a staged person's row came to (#2438).
export const IMPORT_ROW_COMPANY_STATES = ['none', 'matched', 'new', 'in_file', 'unknown_tax_code', 'ambiguous'] as const;
export type CrmImportBatchTable = Refine<
  G.CrmImportBatchTable,
  { status: Generated<(typeof IMPORT_BATCH_STATUSES)[number]>; on_duplicate: Generated<(typeof IMPORT_ON_DUPLICATE_CHOICES)[number]> }
>;
export type CrmImportRowTable = Refine<
  G.CrmImportRowTable,
  { kind: Generated<(typeof PARTY_KINDS)[number]>; outcome: (typeof IMPORT_ROW_OUTCOMES)[number]; company_state: Generated<(typeof IMPORT_ROW_COMPANY_STATES)[number]> }
>;
// The conversation core (#2303, #8175): a thread is a comment thread, a private message, an email, or a read-only lead form; it is new until a member answers or handles it, pending
// while the customer has not, resolved when a person closes it; an outbound message is queued, sending, sent, failed or unknown.
export const CONVERSATION_KINDS = ['comment_thread', 'direct', 'email', 'lead'] as const;
export const CONVERSATION_STATUSES = ['new', 'pending', 'resolved'] as const;
// Who linked a thread to its customer (#8188): a person, or a connected AI app (a 'grant'); stamped by the database, null exactly when the thread has no customer.
export const CONVERSATION_PARTY_LINKED_BYS = ['person', 'grant'] as const;
// The intent a person applies to a conversation (CV3, #2306); what the AI coworker suggests is never stored, only this decision is.
export const CONVERSATION_INTENTS = ['question', 'order_or_price', 'complaint', 'invoice_request', 'spam'] as const;
// Inbox smart routing (#12124, Wave D4): opt-in deterministic rules and round-robin fallback.
export const CONVERSATION_ROUTING_FALLBACK_MODES = ['unassigned', 'round_robin'] as const;
export const CONVERSATION_ROUTING_ASSIGN_MODES = ['member', 'round_robin'] as const;
export const CONVERSATION_ROUTING_PROVIDERS = [
  'sandbox',
  'facebook_page',
  'instagram',
  'threads',
  'zalo_oa',
  'whatsapp',
  'telegram',
  'youtube',
  'google_business',
  'tiktok_shop',
  'email',
  'bio_inquiry',
  'landing_page',
  'web_chat',
  'web_inquiry',
] as const;
export type ConversationSettingTable = Refine<
  G.KernelConversationSettingTable,
  {
    routing_fallback_mode: Generated<(typeof CONVERSATION_ROUTING_FALLBACK_MODES)[number]>;
  }
>;
export type ConversationRoutingRuleTable = Refine<
  G.KernelConversationRoutingRuleTable,
  {
    channel_provider: (typeof CONVERSATION_ROUTING_PROVIDERS)[number] | null;
    conversation_kind: (typeof CONVERSATION_KINDS)[number] | null;
    assign_mode: (typeof CONVERSATION_ROUTING_ASSIGN_MODES)[number];
  }
>;
export type ConversationRoutingCursorTable = G.KernelConversationRoutingCursorTable;
// Inbox owner-approved fixed keyword/FAQ auto-replies and Uy/Dy weekly repeated-question mining (#12306, Wave E4).
export const CONVERSATION_FAQ_MATCH_MODES = ['contains', 'exact'] as const;
export const CONVERSATION_FAQ_TEMPLATE_KEYS = ['hours', 'address', 'shipping', 'pricing'] as const;
export const CONVERSATION_FAQ_SUGGESTION_COWORKERS = ['uy', 'dy'] as const;
export const CONVERSATION_FAQ_SUGGESTION_SOURCES = ['deterministic', 'ai'] as const;
export const CONVERSATION_FAQ_SUGGESTION_STATUSES = ['pending', 'approved', 'dismissed'] as const;
export const MESSAGE_AUTO_REPLY_KINDS = ['away', 'faq', 'comment_keyword'] as const;
export const MESSAGE_AUTO_HIDDEN_REASONS = ['vn_phone'] as const;
// Facebook/Instagram comment anti-sniping auto-hide and keyword comment-to-DM funnel (#12845, Wave I1).
export const CONVERSATION_COMMENT_MATCH_MODES = ['contains', 'exact'] as const;
export const CONVERSATION_COMMENT_LINK_KINDS = ['landing_page', 'bio_page', 'booking'] as const;
export const CONVERSATION_COMMENT_ACTION_KINDS = ['auto_hide', 'private_reply'] as const;
export const CONVERSATION_COMMENT_LOG_STATUSES = ['queued', 'done', 'skipped', 'failed'] as const;
export const CONVERSATION_COMMENT_LEAD_STATUSES = ['pending', 'followed_up', 'dismissed'] as const;
export const CONVERSATION_COMMENT_OPT_OUT_REASONS = ['stop_request', 'recipient_unavailable', 'manual'] as const;
export const CONVERSATION_COMMENT_SUGGESTION_COWORKERS = ['dy'] as const;
export const CONVERSATION_COMMENT_SUGGESTION_SOURCES = ['deterministic', 'ai'] as const;
export const CONVERSATION_COMMENT_SUGGESTION_STATUSES = ['pending', 'approved', 'dismissed'] as const;
export type ConversationCommentRuleTable = Refine<
  G.KernelConversationCommentRuleTable,
  {
    match_mode: Generated<(typeof CONVERSATION_COMMENT_MATCH_MODES)[number]>;
    link_kind: (typeof CONVERSATION_COMMENT_LINK_KINDS)[number] | null;
  }
>;
export type ConversationCommentLogTable = Refine<
  G.KernelConversationCommentLogTable,
  {
    action_kind: (typeof CONVERSATION_COMMENT_ACTION_KINDS)[number];
    status: (typeof CONVERSATION_COMMENT_LOG_STATUSES)[number];
    lead_follow_up_status: (typeof CONVERSATION_COMMENT_LEAD_STATUSES)[number] | null;
  }
>;
export type ConversationCommentOptOutTable = Refine<
  G.KernelConversationCommentOptOutTable,
  {
    reason: (typeof CONVERSATION_COMMENT_OPT_OUT_REASONS)[number];
  }
>;
export type ConversationCommentSuggestionTable = Refine<
  G.KernelConversationCommentSuggestionTable,
  {
    coworker: Generated<(typeof CONVERSATION_COMMENT_SUGGESTION_COWORKERS)[number]>;
    source: Generated<(typeof CONVERSATION_COMMENT_SUGGESTION_SOURCES)[number]>;
    match_mode: Generated<(typeof CONVERSATION_COMMENT_MATCH_MODES)[number]>;
    status: Generated<(typeof CONVERSATION_COMMENT_SUGGESTION_STATUSES)[number]>;
  }
>;
export type ConversationFaqRuleTable = Refine<
  G.KernelConversationFaqRuleTable,
  {
    match_mode: Generated<(typeof CONVERSATION_FAQ_MATCH_MODES)[number]>;
    template_key: (typeof CONVERSATION_FAQ_TEMPLATE_KEYS)[number] | null;
  }
>;
export type ConversationFaqHitTable = G.KernelConversationFaqHitTable;
export type ConversationFaqSuggestionTable = Refine<
  G.KernelConversationFaqSuggestionTable,
  {
    coworker: (typeof CONVERSATION_FAQ_SUGGESTION_COWORKERS)[number];
    source: Generated<(typeof CONVERSATION_FAQ_SUGGESTION_SOURCES)[number]>;
    match_mode: Generated<(typeof CONVERSATION_FAQ_MATCH_MODES)[number]>;
    status: Generated<(typeof CONVERSATION_FAQ_SUGGESTION_STATUSES)[number]>;
  }
>;
export const WEB_CHAT_ACCENTS = ['blue', 'emerald', 'amber', 'rose', 'slate'] as const;
export const WEB_CHAT_LOCALES = ['vi', 'en'] as const;
export type WebChatWidgetTable = Refine<
  G.KernelWebChatWidgetTable,
  {
    accent: Generated<(typeof WEB_CHAT_ACCENTS)[number]>;
    locale: Generated<(typeof WEB_CHAT_LOCALES)[number]>;
  }
>;
export const MESSAGE_DIRECTIONS = ['in', 'out'] as const;
export const MESSAGE_AUTHOR_KINDS = ['contact', 'member', 'system'] as const;
export const MESSAGE_SEND_STATES = ['queued', 'sending', 'sent', 'failed', 'unknown'] as const;
export const MESSAGE_HIDE_REQUESTS = ['hide', 'unhide'] as const;
export const MESSAGE_TEMPLATE_KINDS = ['zalo_share_info'] as const;
export const CONTACT_SHARE_CONSENT_SOURCES = ['zalo_share_info'] as const;
export const CONTACT_SHARE_PENDING_PHONE_STATUSES = ['none', 'pending', 'accepted', 'dismissed'] as const;
export type ContactShareConsentTable = Refine<
  G.KernelContactShareConsentTable,
  {
    source: ColumnType<(typeof CONTACT_SHARE_CONSENT_SOURCES)[number], (typeof CONTACT_SHARE_CONSENT_SOURCES)[number], G.NotGranted>;
    pending_phone_status: Generated<(typeof CONTACT_SHARE_PENDING_PHONE_STATUSES)[number]>;
  }
>;
export type ConversationTable = Refine<
  G.KernelConversationTable,
  {
    kind: (typeof CONVERSATION_KINDS)[number];
    status: Generated<(typeof CONVERSATION_STATUSES)[number]>;
    intent: (typeof CONVERSATION_INTENTS)[number] | null;
    party_linked_by: (typeof CONVERSATION_PARTY_LINKED_BYS)[number] | null;
  }
>;
export const REPLY_ASSIST_MODES = ['ai_draft', 'saved_reply', 'manual'] as const;
export type ConversationMessageTable = Refine<
  G.KernelConversationMessageTable,
  {
    kind: (typeof CONVERSATION_KINDS)[number];
    direction: (typeof MESSAGE_DIRECTIONS)[number];
    author_kind: (typeof MESSAGE_AUTHOR_KINDS)[number];
    send_state: (typeof MESSAGE_SEND_STATES)[number] | null;
    hide_request: (typeof MESSAGE_HIDE_REQUESTS)[number] | null;
    template_kind: ColumnType<(typeof MESSAGE_TEMPLATE_KINDS)[number] | null, (typeof MESSAGE_TEMPLATE_KINDS)[number] | null, G.NotGranted>;
    reply_assist_mode: ColumnType<(typeof REPLY_ASSIST_MODES)[number] | null, (typeof REPLY_ASSIST_MODES)[number] | null, G.NotGranted>;
    auto_reply_kind: ColumnType<(typeof MESSAGE_AUTO_REPLY_KINDS)[number] | null, (typeof MESSAGE_AUTO_REPLY_KINDS)[number] | null, G.NotGranted>;
    auto_hidden_reason: (typeof MESSAGE_AUTO_HIDDEN_REASONS)[number] | null;
  }
>;
// A customer's media attachment of a message (#2357, #9833): pending while only the platform's address/ref is known,
// stored once its bytes are verified and written, or failed when permanently refused (oversize or unsupported type).
export const ATTACHMENT_MEDIA_KINDS = ['image', 'audio', 'video', 'file'] as const;
export const ATTACHMENT_STATES = ['pending', 'stored', 'failed'] as const;
export const ATTACHMENT_AI_STATES = ['none', 'requested', 'ready', 'failed'] as const;
export const ATTACHMENT_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/wav',
  'audio/webm',
  'audio/amr',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/3gpp',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] as const;
// Vy's reply draft of a thread (#2310): asked for (requested), written (live), then used, discarded or made stale by a newer customer message.
export const DRAFT_STATES = ['requested', 'live', 'used', 'discarded', 'stale'] as const;
export const DRAFT_SOURCES = ['auto', 'asked'] as const;
export const DRAFT_EDIT_BANDS = ['unchanged', 'minor_edit', 'major_edit'] as const;
export const DRAFT_DISCARD_REASONS = ['dismissed', 'retried', 'manual_reply', 'system_none'] as const;
export type ConversationDraftTable = Refine<
  G.KernelConversationDraftTable,
  {
    kind: (typeof CONVERSATION_KINDS)[number];
    source: (typeof DRAFT_SOURCES)[number];
    state: Generated<(typeof DRAFT_STATES)[number]>;
    edit_band: (typeof DRAFT_EDIT_BANDS)[number] | null;
    discard_reason: (typeof DRAFT_DISCARD_REASONS)[number] | null;
  }
>;
// The inbox (#2306): the marker of a member typing a reply to a thread (its kind is the thread's), and a member's availability for new conversations.
export const MEMBER_AVAILABILITY_STATUSES = ['available', 'away'] as const;
// Where a row came from: a connected AI app in its sealed write context ('mcp'), or not ('ui': a person's own act, and also what the system or an org-chart agent writes), stamped by the database (#4149).
export const ACTOR_ORIGINS = ['ui', 'mcp'] as const;
type ActorOrigin = (typeof ACTOR_ORIGINS)[number];
export type ActivityTable = Refine<G.KernelActivityTable, { actor_origin: Generated<ActorOrigin> }>;
// The other five tables that carry the mark (a note, a contact, a deal, a quote and a quote line): their CHECK is a compound one (the origin is `ui` or `mcp`, and `mcp` only with `tainted`), which check-unions reads.
export type ConversationNoteTable = Refine<G.KernelConversationNoteTable, { actor_origin: Generated<ActorOrigin> }>;
export type ConversationComposingTable = Refine<G.KernelConversationComposingTable, { kind: (typeof CONVERSATION_KINDS)[number] }>;
export type MemberPermissionOverrideTable = Refine<G.KernelMemberPermissionOverrideTable, { permission: (typeof MEMBER_PERMISSION_OVERRIDE_PERMISSIONS)[number] }>;
export type MemberVyTableTable = Refine<G.KernelMemberVyTableTable, { mode: (typeof MEMBER_VY_TABLE_MODES)[number] }>;
export type McpMemberTableTable = Refine<G.KernelMcpMemberTableTable, { mode: (typeof MCP_MEMBER_TABLE_MODES)[number] }>;
export type MemberBriefingTableTable = Refine<G.KernelMemberBriefingTableTable, { mode: (typeof MEMBER_BRIEFING_TABLE_MODES)[number] }>;
export type McpWakeEventTypeTable = Refine<G.KernelMcpWakeEventTypeTable, { scope: (typeof MCP_PROPOSAL_COMMAND_SCOPES)[number] }>;
export type McpProposalCommandTable = Refine<G.KernelMcpProposalCommandTable, { scope: (typeof MCP_PROPOSAL_COMMAND_SCOPES)[number] }>;
export type PermissionDefaultTable = Refine<G.KernelPermissionDefaultTable, { base_role: MemberRole }>;
export type MemberVyResultTable = Refine<G.KernelMemberVyResultTable, { status: Generated<MemberVyResultStatus> }>;
export type MemberAvailabilityTable = Refine<G.KernelMemberAvailabilityTable, { status: Generated<(typeof MEMBER_AVAILABILITY_STATUSES)[number]> }>;
export type ConversationAttachmentTable = Refine<
  G.KernelConversationAttachmentTable,
  {
    kind: (typeof CONVERSATION_KINDS)[number];
    media_kind: Generated<(typeof ATTACHMENT_MEDIA_KINDS)[number]>;
    state: Generated<(typeof ATTACHMENT_STATES)[number]>;
    content_type: (typeof ATTACHMENT_CONTENT_TYPES)[number] | null;
    ai_state: Generated<(typeof ATTACHMENT_AI_STATES)[number]>;
  }
>;
export const OUTBOUND_STAGING_KINDS = ['comment_thread', 'direct', 'email'] as const;
export const OUTBOUND_STAGING_MEDIA_KINDS = ['image', 'video', 'file'] as const;
export const OUTBOUND_STAGING_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/3gpp',
  'application/pdf',
] as const;
export type ConversationOutboundStagingTable = Refine<
  G.KernelConversationOutboundStagingTable,
  {
    kind: (typeof OUTBOUND_STAGING_KINDS)[number];
    media_kind: (typeof OUTBOUND_STAGING_MEDIA_KINDS)[number];
    content_type: (typeof OUTBOUND_STAGING_CONTENT_TYPES)[number];
  }
>;
// Bookings of the public booking page (#1318, #8185, #12388): requested, then awaiting_deposit or confirmed or refused by the worker; expired unpaid holds move to deposit_expired; ended confirmed bookings may be marked no_show.
export const BOOKING_STATUSES = ['pending', 'awaiting_deposit', 'confirmed', 'refused', 'cancelled', 'no_show', 'deposit_expired'] as const;
export const BOOKING_DEPOSIT_STATUSES = ['none', 'pending', 'proposed', 'paid', 'expired', 'late_received', 'refund_marked'] as const;
export const BOOKING_DEPOSIT_MATCH_SOURCES = ['bank_feed', 'payment_collection'] as const;
export const BOOKING_DEPOSIT_PAID_SOURCES = ['bank_feed', 'payment_collection', 'manual'] as const;
export const BOOKING_REFUSALS = ['taken', 'unavailable'] as const;
// The Google Meet of a booking (C7, #1375).
export const BOOKING_MEETING_STATES = ['none', 'pending', 'ready', 'failed'] as const;
// A visitor's ask from a manage link (#1319), and the worker's answer to it.
export const BOOKING_MANAGE_ACTIONS = ['cancel', 'move'] as const;
export const BOOKING_MANAGE_OUTCOMES = ['cancelled', 'moved', 'taken', 'unavailable'] as const;
// How a booking got its deal link (#3116): via the public booking page (?deal=) or manually by a member.
export const BOOKING_DEAL_LINK_SOURCES = ['page', 'manual'] as const;
// Zalo ZNS booking reminders and order notices (#6829, #8197, #8178): PDPL consent sources, notice types, and send lead/status on the shared monthly cap ledger.
export const BOOKING_ZNS_CONSENT_SOURCES = ['page', 'page_unverified', 'zalo_share_info', 'manual'] as const;
export const PARTY_ZNS_CONSENT_SOURCES = ['manual', 'zalo_share_info'] as const;
export const ORDER_ZNS_NOTICE_TYPES = ['order_confirmed', 'order_shipped', 'order_delivered'] as const;
export const BOOKING_ZNS_SEND_LEADS = ['24h', '1h', 'one_off', 'auto'] as const;
export const BOOKING_ZNS_SEND_STATUSES = ['queued', 'sent', 'failed', 'unknown'] as const;
export type CrmBookingTable = Refine<
  G.CrmBookingTable,
  {
    status: Generated<(typeof BOOKING_STATUSES)[number]>;
    deposit_status: Generated<(typeof BOOKING_DEPOSIT_STATUSES)[number]>;
    deposit_proposed_source: (typeof BOOKING_DEPOSIT_PAID_SOURCES)[number] | null;
    deposit_dismissed_source: (typeof BOOKING_DEPOSIT_MATCH_SOURCES)[number] | null;
    deposit_paid_source: (typeof BOOKING_DEPOSIT_PAID_SOURCES)[number] | null;
    refusal: (typeof BOOKING_REFUSALS)[number] | null;
    meeting_state: Generated<(typeof BOOKING_MEETING_STATES)[number]>;
    manage_action: (typeof BOOKING_MANAGE_ACTIONS)[number] | null;
    manage_outcome: (typeof BOOKING_MANAGE_OUTCOMES)[number] | null;
    deal_link_source: (typeof BOOKING_DEAL_LINK_SOURCES)[number] | null;
    zns_consent_source: (typeof BOOKING_ZNS_CONSENT_SOURCES)[number] | null;
  }
>;
export type CrmBookingZnsSendTable = Refine<
  G.CrmBookingZnsSendTable,
  {
    notice_type: (typeof ORDER_ZNS_NOTICE_TYPES)[number] | null;
    lead: (typeof BOOKING_ZNS_SEND_LEADS)[number];
    status: Generated<(typeof BOOKING_ZNS_SEND_STATUSES)[number]>;
  }
>;
export type CrmOrderZnsTemplateTable = Refine<
  G.CrmOrderZnsTemplateTable,
  {
    notice_type: (typeof ORDER_ZNS_NOTICE_TYPES)[number];
  }
>;
export type CrmPartyZnsConsentTable = Refine<
  G.CrmPartyZnsConsentTable,
  {
    consent_source: (typeof PARTY_ZNS_CONSENT_SOURCES)[number];
  }
>;
export const WHATSAPP_TEMPLATE_NOTICE_TYPES = ['booking_confirmation', 'booking_reminder', 'order_confirmation', 'payment_receipt'] as const;
export const PARTY_WHATSAPP_CONSENT_SOURCES = ['manual', 'whatsapp_opt_in'] as const;
export const WHATSAPP_TEMPLATE_SEND_STATUSES = ['queued', 'sent', 'simulated', 'failed', 'unknown'] as const;
export const WHATSAPP_TEMPLATE_TRANSPORT_MODES = ['live', 'stub'] as const;
export type CrmWhatsappTemplateConfigTable = G.CrmWhatsappTemplateConfigTable;
export type CrmWhatsappTemplateTable = Refine<
  G.CrmWhatsappTemplateTable,
  {
    notice_type: (typeof WHATSAPP_TEMPLATE_NOTICE_TYPES)[number];
  }
>;
export type CrmPartyWhatsappConsentTable = Refine<
  G.CrmPartyWhatsappConsentTable,
  {
    consent_source: (typeof PARTY_WHATSAPP_CONSENT_SOURCES)[number];
  }
>;
export type CrmWhatsappTemplateSendTable = Refine<
  G.CrmWhatsappTemplateSendTable,
  {
    notice_type: (typeof WHATSAPP_TEMPLATE_NOTICE_TYPES)[number];
    status: (typeof WHATSAPP_TEMPLATE_SEND_STATUSES)[number];
    transport_mode: (typeof WHATSAPP_TEMPLATE_TRANSPORT_MODES)[number];
  }
>;
export const SHIPPING_CARRIERS = ['ghn', 'ghtk', 'viettel_post'] as const;
export const SHIPPING_CARRIER_TEST_STATUSES = ['ok', 'auth_error', 'rate_limited', 'unreachable', 'failed'] as const;
export const SALES_ORDER_SHIPMENT_STATUSES = [
  'quoting',
  'quoted',
  'queued',
  'created',
  'picking',
  'in_transit',
  'delivering',
  'delivery_failed',
  'delivered',
  'returning',
  'returned',
  'cancelled',
  'lost',
  'failed',
  'unknown',
] as const;
export type CrmShippingCarrierConfigTable = Refine<
  G.CrmShippingCarrierConfigTable,
  {
    carrier: (typeof SHIPPING_CARRIERS)[number];
    last_test_status: (typeof SHIPPING_CARRIER_TEST_STATUSES)[number] | null;
  }
>;
export type CrmSalesOrderShipmentTable = Refine<
  G.CrmSalesOrderShipmentTable,
  {
    carrier: (typeof SHIPPING_CARRIERS)[number];
    status: Generated<(typeof SALES_ORDER_SHIPMENT_STATUSES)[number]>;
  }
>;
export const ENRICHMENT_CONNECTOR_PRESETS = ['generic_https_json', 'hunter', 'apollo', 'vn_registry_openapi'] as const;
export type EnrichmentConnectorPreset = (typeof ENRICHMENT_CONNECTOR_PRESETS)[number];
export const ENRICHMENT_CONNECTOR_AUTH_MODES = ['bearer', 'header', 'none'] as const;
export type EnrichmentConnectorAuthMode = (typeof ENRICHMENT_CONNECTOR_AUTH_MODES)[number];
export const ENRICHMENT_CONNECTOR_TEST_STATUSES = [
  'untested',
  'ok',
  'auth_error',
  'http_error',
  'timeout',
  'blocked',
  'invalid_response',
  'network_error',
  'rate_limited',
] as const;
export type EnrichmentConnectorTestStatus = (typeof ENRICHMENT_CONNECTOR_TEST_STATUSES)[number];
export type CrmEnrichmentConnectorTable = Refine<
  G.CrmEnrichmentConnectorTable,
  {
    preset: EnrichmentConnectorPreset;
    auth_mode: EnrichmentConnectorAuthMode;
    last_test_status: Generated<EnrichmentConnectorTestStatus>;
  }
>;
export const ENRICHMENT_EXTERNAL_PROPOSAL_SOURCES = ['byo_connector', 'mcp_external'] as const;
export type EnrichmentExternalProposalSource = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_SOURCES)[number];
export const ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS = [
  'name',
  'email',
  'phone',
  'company',
  'job_title',
  'tax_code',
  'address',
  'website',
  'description',
  'logo_url',
] as const;
export type EnrichmentExternalProposalField = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS)[number];
export const ENRICHMENT_EXTERNAL_PROPOSAL_ORIGINS = ['user', 'mcp'] as const;
export type EnrichmentExternalProposalOrigin = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_ORIGINS)[number];
export const ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES = ['pending', 'applied', 'dismissed'] as const;
export type EnrichmentExternalProposalStatus = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES)[number];
export type CrmEnrichmentExternalProposalTable = Refine<
  G.CrmEnrichmentExternalProposalTable,
  {
    source: ColumnType<EnrichmentExternalProposalSource, EnrichmentExternalProposalSource | undefined, G.NotGranted>;
    field: ColumnType<EnrichmentExternalProposalField, EnrichmentExternalProposalField, G.NotGranted>;
    actor_origin: ColumnType<EnrichmentExternalProposalOrigin, EnrichmentExternalProposalOrigin | undefined, G.NotGranted>;
    status: Generated<EnrichmentExternalProposalStatus>;
  }
>;

// The notes module (issue #1671, ADR-0037): a note is private to its author or shared with the org, and links to a
// party, a file, a purchase document, a journal entry, a booking, a task, a project or a meeting (#1672, #2595, #1679).
export const NOTE_VISIBILITIES = ['private', 'org'] as const;
// What a note with a source meeting was copied from (#6036): a written procedure Vy drafted from the transcript, or the meeting's shared summary and decisions.
export const NOTE_SOURCE_KINDS = ['procedure', 'summary'] as const;
export type NoteSourceKind = (typeof NOTE_SOURCE_KINDS)[number];
export const NOTE_LINK_TARGET_TYPES = ['kernel.party', 'kernel.file', 'kernel.task', 'finance.purchase_document', 'finance.journal_entry', 'crm.booking', 'projects.project', 'meetings.meeting'] as const;
export const NOTE_ATTACHMENT_EXTRACT_STATUSES = ['pending', 'done', 'skipped', 'failed'] as const;
export type NoteAttachmentExtractStatus = (typeof NOTE_ATTACHMENT_EXTRACT_STATUSES)[number];
export const NOTE_ACTOR_ORIGINS = ['ui', 'mcp'] as const;
export type NoteActorOrigin = (typeof NOTE_ACTOR_ORIGINS)[number];
export const NOTE_AI_COWORKERS = ['uy', 'dy'] as const;
export type NoteAiCoworker = (typeof NOTE_AI_COWORKERS)[number];
export type NotesNoteTable = Refine<
  G.NotesNoteTable,
  {
    visibility: Generated<(typeof NOTE_VISIBILITIES)[number]>;
    source_kind: ColumnType<NoteSourceKind, NoteSourceKind | undefined, never>;
    actor_origin: ColumnType<NoteActorOrigin, NoteActorOrigin | undefined, never>;
    ai_coworker: ColumnType<NoteAiCoworker | null, NoteAiCoworker | null, never>;
  }
>;
export type NotesNoteTemplateTable = Refine<G.NotesNoteTemplateTable, { visibility: Generated<(typeof NOTE_VISIBILITIES)[number]> }>;
export type NotesNotebookTable = Refine<G.NotesNotebookTable, { visibility: Generated<(typeof NOTE_VISIBILITIES)[number]> }>;
export type NotesLinkTable = Refine<G.NotesLinkTable, { target_type: (typeof NOTE_LINK_TARGET_TYPES)[number] }>;
export type NotesAttachmentTable = Refine<G.NotesAttachmentTable, { extract_status: Generated<NoteAttachmentExtractStatus> }>;
// A member's own to-do (#1673): open, done, handed over to a position (N5) or cancelled.
export const TODO_STATUSES = ['open', 'done', 'handed_over', 'cancelled'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];
export type NotesTodoTable = Refine<G.NotesTodoTable, { status: Generated<TodoStatus> }>;
export type NotesTodoFeedTable = G.NotesTodoFeedTable;
// Author-only saved smart filters on My Work (#8350, ADR-0037).
export const TODO_FILTER_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet'] as const;
export type TodoFilterColor = (typeof TODO_FILTER_COLORS)[number];
export type NotesTodoFilterTable = Refine<G.NotesTodoFilterTable, { color: TodoFilterColor | null }>;

// The ads module (#2217, ADR-0040): the level of a row of daily figures (the account, or one of its campaigns), how a sync
// of an ad account ended, and how it failed (the channel layer's typed errors).
export const AD_LEVELS = ['account', 'campaign'] as const;
export const AD_INVOICE_TYPES = ['invoice', 'credit_memo'] as const;
export type AdInvoiceType = (typeof AD_INVOICE_TYPES)[number];
export const AD_SYNC_RUN_STATUSES = ['ok', 'failed'] as const;
export const AD_ERROR_KINDS = ['token_expired', 'permission', 'bad_request', 'rate_limited', 'transient', 'unknown'] as const;
export type AdErrorKind = (typeof AD_ERROR_KINDS)[number];
export type AdsAdAccountTable = Refine<G.AdsAdAccountTable, { last_error_kind: AdErrorKind | null }>;
export const EMAIL_BYO_PROVIDERS = ['resend', 'ses', 'postmark'] as const;
export type EmailByoProvider = (typeof EMAIL_BYO_PROVIDERS)[number];
export const EMAIL_PROVIDER_ACCOUNT_STATUSES = ['active', 'auth_error'] as const;
export type EmailProviderAccountStatus = (typeof EMAIL_PROVIDER_ACCOUNT_STATUSES)[number];
export const EMAIL_PROVIDER_SES_REGIONS = [
  'us-east-1',
  'us-east-2',
  'us-west-1',
  'us-west-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-northeast-1',
  'ap-northeast-2',
  'ap-south-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-central-1',
  'eu-north-1',
  'ca-central-1',
  'sa-east-1',
] as const;
export type EmailProviderSesRegion = (typeof EMAIL_PROVIDER_SES_REGIONS)[number];
export const EMAIL_PROVIDER_HEALTH_CHECK_STATUSES = ['untested', 'ok', 'auth_error', 'error'] as const;
export type EmailProviderHealthCheckStatus = (typeof EMAIL_PROVIDER_HEALTH_CHECK_STATUSES)[number];
export type EmailProviderAccountTable = Refine<
  G.EmailProviderAccountTable,
  {
    provider: EmailByoProvider;
    status: Generated<EmailProviderAccountStatus>;
    ses_region: EmailProviderSesRegion | null;
    last_health_check_status: Generated<EmailProviderHealthCheckStatus>;
  }
>;
// The email module (#540, #541, email plan 3.4-3.5): sender domains and block templates.
export const EMAIL_SENDER_DOMAIN_STATUSES = ['pending', 'verified', 'failing'] as const;
export type EmailSenderDomainStatus = (typeof EMAIL_SENDER_DOMAIN_STATUSES)[number];
export const EMAIL_SENDER_DOMAIN_CHECK_ERRORS = ['dns_unavailable'] as const;
export type EmailSenderDomainCheckError = (typeof EMAIL_SENDER_DOMAIN_CHECK_ERRORS)[number];
export const EMAIL_DMARC_POLICIES = ['none', 'quarantine', 'reject'] as const;
export type EmailDmarcPolicy = (typeof EMAIL_DMARC_POLICIES)[number];
export type EmailSenderDomainTable = Refine<
  G.EmailSenderDomainTable,
  {
    status: Generated<EmailSenderDomainStatus>;
    check_error: EmailSenderDomainCheckError | null;
    dmarc_policy: EmailDmarcPolicy | null;
  }
>;
// The email module (#542, email plan 3.6 and 3.12): topics, append-only consent events, derived subscriptions, and hosted signup forms.
export const EMAIL_CONSENT_ACTIONS = ['opt_in', 'confirm', 'opt_out'] as const;
export type EmailConsentAction = (typeof EMAIL_CONSENT_ACTIONS)[number];
export const EMAIL_CONSENT_BASES = ['double_opt_in', 'form', 'import_attested', 'in_person', 'api', 'erasure'] as const;
export type EmailConsentBasis = (typeof EMAIL_CONSENT_BASES)[number];
export const EMAIL_SUBSCRIPTION_STATUSES = ['pending', 'subscribed', 'unsubscribed'] as const;
export type EmailSubscriptionStatus = (typeof EMAIL_SUBSCRIPTION_STATUSES)[number];
export type EmailTopicTable = G.EmailTopicTable;
export type EmailConsentEventTable = Refine<
  G.EmailConsentEventTable,
  {
    action: ColumnType<EmailConsentAction, EmailConsentAction, G.NotGranted>;
    basis: ColumnType<EmailConsentBasis, EmailConsentBasis, G.NotGranted>;
  }
>;
export type EmailSubscriptionTable = Refine<
  G.EmailSubscriptionTable,
  {
    status: EmailSubscriptionStatus;
  }
>;
export const EMAIL_SIGNUP_ACCENT_PRESETS = ['brand', 'neutral', 'emerald', 'amber'] as const;
export type EmailSignupAccentPreset = (typeof EMAIL_SIGNUP_ACCENT_PRESETS)[number];
export type EmailSignupFormTable = Refine<
  G.EmailSignupFormTable,
  {
    accent_preset: ColumnType<EmailSignupAccentPreset, EmailSignupAccentPreset | undefined, EmailSignupAccentPreset>;
  }
>;
export const EMAIL_TEMPLATE_KINDS = ['transactional', 'campaign'] as const;
export type EmailTemplateKind = (typeof EMAIL_TEMPLATE_KINDS)[number];
export const EMAIL_TEMPLATE_LOCALES = ['vi', 'en'] as const;
export type EmailTemplateLocale = (typeof EMAIL_TEMPLATE_LOCALES)[number];
export type EmailTemplateTable = Refine<
  G.EmailTemplateTable,
  {
    kind: ColumnType<EmailTemplateKind, EmailTemplateKind, never>;
    locale: ColumnType<EmailTemplateLocale, EmailTemplateLocale | undefined, never>;
  }
>;
export type EmailTemplateVersionTable = G.EmailTemplateVersionTable;
// The email module (#544, email plan 3.3, 3.6, 3.7): audiences, campaigns, approvals, recipients, and marketing settings.
export const EMAIL_AUDIENCE_KINDS = ['list', 'segment'] as const;
export type EmailAudienceKind = (typeof EMAIL_AUDIENCE_KINDS)[number];
export const EMAIL_CAMPAIGN_STATUSES = ['draft', 'in_review', 'approved', 'scheduled', 'sending', 'sent', 'paused', 'cancelled'] as const;
export type EmailCampaignStatus = (typeof EMAIL_CAMPAIGN_STATUSES)[number];
export const EMAIL_CAMPAIGN_PAUSE_REASONS = ['manual', 'guard', 'domain_failing', 'daily_cap', 'monthly_cap'] as const;
export type EmailCampaignPauseReason = (typeof EMAIL_CAMPAIGN_PAUSE_REASONS)[number];
export const EMAIL_CAMPAIGN_APPROVAL_DECISIONS = ['approved', 'rejected'] as const;
export type EmailCampaignApprovalDecision = (typeof EMAIL_CAMPAIGN_APPROVAL_DECISIONS)[number];
export const EMAIL_CAMPAIGN_RECIPIENT_STATUSES = ['pending', 'queued', 'skipped', 'sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous'] as const;
export type EmailCampaignRecipientStatus = (typeof EMAIL_CAMPAIGN_RECIPIENT_STATUSES)[number];
export const EMAIL_CAMPAIGN_SKIP_REASONS = ['suppressed', 'unsubscribed', 'freq_cap_24h', 'erased', 'daily_cap', 'cancelled'] as const;
export type EmailCampaignSkipReason = (typeof EMAIL_CAMPAIGN_SKIP_REASONS)[number];
export const EMAIL_GUARD_PAUSE_REASONS = ['complaint_rate', 'hard_bounce_rate', 'both'] as const;
export type EmailGuardPauseReason = (typeof EMAIL_GUARD_PAUSE_REASONS)[number];
export const EMAIL_AB_WINNER_METRICS = ['clicks', 'delivered'] as const;
export type EmailAbWinnerMetric = (typeof EMAIL_AB_WINNER_METRICS)[number];
export const EMAIL_AB_WINNERS = ['A', 'B'] as const;
export type EmailAbWinner = (typeof EMAIL_AB_WINNERS)[number];
export const EMAIL_AB_VARIANTS = ['A', 'B', 'winner'] as const;
export type EmailAbVariant = (typeof EMAIL_AB_VARIANTS)[number];
export const EMAIL_AB_PHASES = ['test', 'remainder'] as const;
export type EmailAbPhase = (typeof EMAIL_AB_PHASES)[number];
export const EMAIL_LINK_AB_VARIANTS = ['', 'A', 'B', 'winner'] as const;
export type EmailLinkAbVariant = (typeof EMAIL_LINK_AB_VARIANTS)[number];
export const EMAIL_SEQUENCE_TRIGGER_KINDS = ['topic_subscribed', 'tag_added', 'deal_won', 'deal_lost', 'manual_api'] as const;
export type EmailSequenceTriggerKind = (typeof EMAIL_SEQUENCE_TRIGGER_KINDS)[number];
export const EMAIL_SEQUENCE_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'archived'] as const;
export type EmailSequenceStatus = (typeof EMAIL_SEQUENCE_STATUSES)[number];
export const EMAIL_SEQUENCE_ENROLLMENT_STATUSES = [
  'active',
  'completed',
  'stopped_unsubscribed',
  'stopped_replied',
  'stopped_suppressed',
  'stopped_manual',
  'paused',
] as const;
export type EmailSequenceEnrollmentStatus = (typeof EMAIL_SEQUENCE_ENROLLMENT_STATUSES)[number];
export const EMAIL_JOURNEY_TEMPLATE_KEYS = [
  'welcome_new_customer',
  'abandoned_quote_48h',
  'post_purchase_vip',
  'winback_30d',
] as const;
export type EmailJourneyTemplateKey = (typeof EMAIL_JOURNEY_TEMPLATE_KEYS)[number];
export const EMAIL_JOURNEY_TRIGGER_KINDS = [
  'topic_subscribed',
  'contact_created',
  'quote_unaccepted',
  'order_completed',
  'tag_added',
  'inactive_30d',
  'manual',
] as const;
export type EmailJourneyTriggerKind = (typeof EMAIL_JOURNEY_TRIGGER_KINDS)[number];
export const EMAIL_JOURNEY_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'archived'] as const;
export type EmailJourneyStatus = (typeof EMAIL_JOURNEY_STATUSES)[number];
export const EMAIL_JOURNEY_ENROLLMENT_STATUSES = [
  'active',
  'waiting',
  'completed',
  'exited',
  'paused',
  'failed',
] as const;
export type EmailJourneyEnrollmentStatus = (typeof EMAIL_JOURNEY_ENROLLMENT_STATUSES)[number];
export const EMAIL_JOURNEY_EXIT_REASONS = [
  'completed_exit_node',
  'unsubscribed',
  'suppressed',
  'zns_no_consent',
  'manual_stop',
  'journey_paused',
  'journey_archived',
  'max_steps_exceeded',
  'node_missing',
  'contact_erased',
  'guard_paused',
] as const;
export type EmailJourneyExitReason = (typeof EMAIL_JOURNEY_EXIT_REASONS)[number];
export const EMAIL_JOURNEY_NODE_TYPES = [
  'trigger',
  'wait',
  'condition',
  'action_email',
  'action_zns',
  'action_tag',
  'action_crm_task',
  'exit',
] as const;
export type EmailJourneyNodeType = (typeof EMAIL_JOURNEY_NODE_TYPES)[number];
export const EMAIL_JOURNEY_STEP_OUTCOMES = [
  'entered',
  'scheduled_wait',
  'branch_yes',
  'branch_no',
  'executed',
  'skipped_consent',
  'skipped_freq_cap',
  'deferred_quiet_hours',
  'deferred_cap',
  'deferred_domain',
  'exited',
  'failed',
] as const;
export type EmailJourneyStepOutcome = (typeof EMAIL_JOURNEY_STEP_OUTCOMES)[number];
export type EmailJourneyTable = Refine<
  G.EmailJourneyTable,
  {
    template_key: EmailJourneyTemplateKey | null;
    trigger_kind: Generated<EmailJourneyTriggerKind>;
    status: Generated<EmailJourneyStatus>;
  }
>;
export type EmailJourneyEnrollmentTable = Refine<
  G.EmailJourneyEnrollmentTable,
  {
    status: Generated<EmailJourneyEnrollmentStatus>;
    exit_reason: EmailJourneyExitReason | null;
  }
>;
export type EmailJourneyStepLogTable = Refine<
  G.EmailJourneyStepLogTable,
  {
    node_type: EmailJourneyNodeType;
    outcome: EmailJourneyStepOutcome;
  }
>;
export type EmailAudienceTable = Refine<G.EmailAudienceTable, { kind: ColumnType<EmailAudienceKind, EmailAudienceKind, G.NotGranted> }>;
export type EmailAudienceMemberTable = G.EmailAudienceMemberTable;
export type EmailSequenceTable = Refine<
  G.EmailSequenceTable,
  {
    trigger_kind: Generated<EmailSequenceTriggerKind>;
    status: Generated<EmailSequenceStatus>;
  }
>;
export type EmailSequenceStepTable = Refine<
  G.EmailSequenceStepTable,
  {
    locale: Generated<EmailTemplateLocale>;
  }
>;
export type EmailSequenceEnrollmentTable = Refine<
  G.EmailSequenceEnrollmentTable,
  {
    status: Generated<EmailSequenceEnrollmentStatus>;
  }
>;
export type EmailCampaignTable = Refine<
  G.EmailCampaignTable,
  {
    locale: Generated<EmailTemplateLocale>;
    status: Generated<EmailCampaignStatus>;
    pause_reason: EmailCampaignPauseReason | null;
    ab_winner_metric: EmailAbWinnerMetric | null;
    ab_winner: EmailAbWinner | null;
  }
>;
export type EmailCampaignApprovalTable = Refine<
  G.EmailCampaignApprovalTable,
  { decision: ColumnType<EmailCampaignApprovalDecision, EmailCampaignApprovalDecision, G.NotGranted> }
>;
export type EmailCampaignLinkTable = Refine<
  G.EmailCampaignLinkTable,
  { ab_variant: ColumnType<EmailLinkAbVariant, EmailLinkAbVariant | undefined, G.NotGranted> }
>;
export type EmailCampaignRecipientTable = Refine<
  G.EmailCampaignRecipientTable,
  {
    status: Generated<EmailCampaignRecipientStatus>;
    skip_reason: EmailCampaignSkipReason | null;
    ab_variant: EmailAbVariant | null;
    ab_phase: ColumnType<EmailAbPhase | null, EmailAbPhase | null, G.NotGranted>;
  }
>;
export type EmailMarketingSettingTable = Refine<
  G.EmailMarketingSettingTable,
  {
    guard_pause_reason: EmailGuardPauseReason | null;
    api_guard_pause_reason: ColumnType<EmailGuardPauseReason | null, EmailGuardPauseReason | null, G.NotGranted>;
  }
>;
export type AdsAdInvoiceTable = Refine<G.AdsAdInvoiceTable, { invoice_type: Generated<AdInvoiceType> }>;
export type AdsAdSpendDayTable = Refine<G.AdsAdSpendDayTable, { level: ColumnType<(typeof AD_LEVELS)[number], (typeof AD_LEVELS)[number], never> }>;
export type AdsAdSyncRunTable = Refine<
  G.AdsAdSyncRunTable,
  {
    status: ColumnType<(typeof AD_SYNC_RUN_STATUSES)[number], (typeof AD_SYNC_RUN_STATUSES)[number], never>;
    error_kind: ColumnType<AdErrorKind | null, AdErrorKind | null, never>;
  }
>;

// Running ads (#2294, ADR-0043): whose cap a row of ad_spend_cap is (the org's or one account's) and its period. Insert-only.
export const AD_CAP_SCOPES = ['org', 'account'] as const;
export const AD_CAP_PERIODS = ['daily', 'monthly'] as const;
export type AdsAdSpendCapTable = Refine<
  G.AdsAdSpendCapTable,
  {
    scope: ColumnType<(typeof AD_CAP_SCOPES)[number], (typeof AD_CAP_SCOPES)[number], never>;
    period: ColumnType<(typeof AD_CAP_PERIODS)[number], (typeof AD_CAP_PERIODS)[number], never>;
  }
>;

// A campaign draft (#2295, W1): its objective, where it stands (a draft, approved by an approved proposal, or discarded) and who wrote it.
export const AD_OBJECTIVES = ['traffic', 'engagement', 'messenger'] as const;
export const AD_DRAFT_STATUSES = ['draft', 'approved', 'discarded'] as const;
export const AD_DRAFT_ORIGINS = ['human', 'ai'] as const;
export type AdsAdCampaignDraftTable = Refine<
  G.AdsAdCampaignDraftTable,
  {
    objective: (typeof AD_OBJECTIVES)[number];
    status: Generated<(typeof AD_DRAFT_STATUSES)[number]>;
    origin: Generated<(typeof AD_DRAFT_ORIGINS)[number]>;
  }
>;

// A request to the AI coworker for a campaign draft (#2295, W1b): waiting, written (a draft exists) or none (a code says why).
export const AD_REQUEST_STATES = ['requested', 'written', 'none'] as const;
export type AdsAdCampaignRequestTable = Refine<
  G.AdsAdCampaignRequestTable,
  {
    objective: (typeof AD_OBJECTIVES)[number];
    state: Generated<(typeof AD_REQUEST_STATES)[number]>;
  }
>;

// AI Creative Asset Studio visual + multi-variant copy assets and async requests (Wave K2, #13207).
export const AD_CREATIVE_ASPECT_RATIOS = ['1:1', '4:5', '9:16', '1.91:1'] as const;
export const AD_CREATIVE_CTAS = ['learn_more', 'shop_now', 'sign_up', 'contact_us', 'send_message', 'no_button'] as const;
export const AD_CREATIVE_ORIGINS = ['ai', 'template', 'upload'] as const;
export const AD_CREATIVE_STATUSES = ['draft', 'approved', 'archived'] as const;
export const AD_CREATIVE_MODES = ['ai', 'template'] as const;
export type AdsAdCreativeAssetTable = Refine<
  G.AdsAdCreativeAssetTable,
  {
    aspect_ratio: (typeof AD_CREATIVE_ASPECT_RATIOS)[number];
    cta: (typeof AD_CREATIVE_CTAS)[number];
    origin: Generated<(typeof AD_CREATIVE_ORIGINS)[number]>;
    status: Generated<(typeof AD_CREATIVE_STATUSES)[number]>;
  }
>;
export type AdsAdCreativeRequestTable = Refine<
  G.AdsAdCreativeRequestTable,
  {
    objective: (typeof AD_OBJECTIVES)[number];
    aspect_ratio: (typeof AD_CREATIVE_ASPECT_RATIOS)[number];
    mode: Generated<(typeof AD_CREATIVE_MODES)[number]>;
    state: Generated<(typeof AD_REQUEST_STATES)[number]>;
  }
>;

// An automatic Boost rule (#6511, W6): the values an approval froze, and the posts the rule dealt with. The database's guards hold who writes them
// (ludy_ads.autoboost_rule_guard, ludy_ads.autoboost_post_guard).
export const AD_AUTOBOOST_AUDIENCES = ['vn_all', 'vn_young', 'vn_women', 'hcm_hn'] as const;
export const AD_AUTOBOOST_OUTCOMES = ['launched', 'needs_approval', 'refused'] as const;
export type AdsAdAutoboostRuleTable = Refine<
  G.AdsAdAutoboostRuleTable,
  {
    objective: (typeof AD_OBJECTIVES)[number];
    audience: (typeof AD_AUTOBOOST_AUDIENCES)[number];
  }
>;
export type AdsAdAutoboostPostTable = Refine<G.AdsAdAutoboostPostTable, { outcome: (typeof AD_AUTOBOOST_OUTCOMES)[number] }>;

// Autonomous Ad Budget Optimization and Stop-Loss Guardrails Engine (Uy Autopilot, #13209, Wave K4).
export const AD_AUTOPILOT_POLICY_STATUSES = ['draft', 'active', 'paused', 'revoked', 'expired'] as const;
export const AD_AUTOPILOT_PAUSED_REASONS = ['manual_pause', 'kill_switch', 'write_disabled', 'account_disabled', 'policy_revoked', 'policy_expired'] as const;
export const AD_AUTOPILOT_ACTION_KINDS = ['auto_pause', 'auto_budget_lower', 'auto_rebalance', 'escalate_cap_raise', 'escalate_fatigue'] as const;
export const AD_AUTOPILOT_REASON_CODES = ['budget_cap_reached', 'zero_result_bleeder', 'cpa_stop_loss', 'roas_stop_loss', 'loser_to_winner_rebalance', 'cap_constrained_winner', 'creative_fatigue', 'kill_switch_halt'] as const;
export const AD_AUTOPILOT_ACTION_STATES = ['queued', 'pending_lower', 'pending_raise', 'applied', 'partial_lower_only', 'escalated', 'failed', 'cancelled'] as const;
export type AdsAdAutopilotPolicyTable = Refine<
  G.AdsAdAutopilotPolicyTable,
  {
    status: Generated<(typeof AD_AUTOPILOT_POLICY_STATUSES)[number]>;
    paused_reason: (typeof AD_AUTOPILOT_PAUSED_REASONS)[number] | null;
  }
>;
export type AdsAdAutopilotActionTable = Refine<
  G.AdsAdAutopilotActionTable,
  {
    action_kind: ColumnType<(typeof AD_AUTOPILOT_ACTION_KINDS)[number], (typeof AD_AUTOPILOT_ACTION_KINDS)[number], G.NotGranted>;
    reason_code: ColumnType<(typeof AD_AUTOPILOT_REASON_CODES)[number], (typeof AD_AUTOPILOT_REASON_CODES)[number], G.NotGranted>;
    state: Generated<(typeof AD_AUTOPILOT_ACTION_STATES)[number]>;
  }
>;

// Lightweight PDPL-safe org ad-draft style preference memory for Uy (#2474).
export const AD_STYLE_TONES = ['direct', 'friendly', 'professional', 'balanced'] as const;
export const AD_STYLE_HEADLINE_LENGTHS = ['short', 'balanced', 'detailed'] as const;
export const AD_STYLE_CTA_STYLES = ['auto', 'learn_more', 'shop_now', 'sign_up', 'contact_us', 'send_message', 'no_button'] as const;
export type AdsAdStyleProfileTable = Refine<
  G.AdsAdStyleProfileTable,
  {
    tone: Generated<(typeof AD_STYLE_TONES)[number]>;
    headline_length: Generated<(typeof AD_STYLE_HEADLINE_LENGTHS)[number]>;
    cta_style: Generated<(typeof AD_STYLE_CTA_STYLES)[number]>;
  }
>;

// Outbound Ad Conversions API Feedback Loop (#13108, Wave J1): Meta CAPI, Google Offline Conversions, and TikTok Events API.
export const ADS_CONVERSION_PLATFORMS = ['meta_capi', 'google_offline', 'tiktok_events'] as const;
export type AdsConversionPlatform = (typeof ADS_CONVERSION_PLATFORMS)[number];
export const ADS_CONVERSION_SOURCE_TYPES = ['sales_order', 'deal', 'booking', 'test_event'] as const;
export type AdsConversionSourceType = (typeof ADS_CONVERSION_SOURCE_TYPES)[number];
export const ADS_CONVERSION_EVENT_NAMES = ['Purchase', 'Lead', 'Schedule', 'CompleteRegistration'] as const;
export type AdsConversionEventName = (typeof ADS_CONVERSION_EVENT_NAMES)[number];
export const ADS_CONVERSION_CLICK_ID_KINDS = ['fbclid', 'gclid', 'ttclid'] as const;
export type AdsConversionClickIdKind = (typeof ADS_CONVERSION_CLICK_ID_KINDS)[number];
export const ADS_CONVERSION_STATUSES = ['queued', 'sent', 'skipped_no_consent', 'failed'] as const;
export type AdsConversionStatus = (typeof ADS_CONVERSION_STATUSES)[number];
export const ADS_CONVERSION_TRANSPORT_MODES = ['stub', 'test_event', 'live'] as const;
export type AdsConversionTransportMode = (typeof ADS_CONVERSION_TRANSPORT_MODES)[number];
export const ADS_CONVERSION_CONSENT_STATUSES = ['granted', 'revoked'] as const;
export type AdsConversionConsentStatus = (typeof ADS_CONVERSION_CONSENT_STATUSES)[number];
export const ADS_CONVERSION_CONSENT_SOURCES = ['crm_manual', 'landing_form', 'checkout', 'booking_form', 'pdpl_erasure'] as const;
export type AdsConversionConsentSource = (typeof ADS_CONVERSION_CONSENT_SOURCES)[number];
export type AdsConversionDestinationTable = Refine<
  G.AdsConversionDestinationTable,
  {
    platform: AdsConversionPlatform;
  }
>;
export type AdsConversionEventLogTable = Refine<
  G.AdsConversionEventLogTable,
  {
    source_type: AdsConversionSourceType;
    event_name: AdsConversionEventName;
    click_id_kind: AdsConversionClickIdKind | null;
    status: Generated<AdsConversionStatus>;
    transport_mode: Generated<AdsConversionTransportMode>;
  }
>;
export type AdsPartyConversionConsentTable = Refine<
  G.AdsPartyConversionConsentTable,
  {
    consent_status: AdsConversionConsentStatus;
    consent_source: AdsConversionConsentSource;
  }
>;

// The launch ledger (#2296, W2-2): where an approved plan's launch stands (queued until W2-3's writer runs it). The database's guard holds the moves.
export const AD_LAUNCH_STATES = ['queued', 'launching', 'live', 'needs_attention', 'stopped', 'failed', 'cancelled'] as const;
export type AdsAdLaunchTable = Refine<
  G.AdsAdLaunchTable,
  {
    state: Generated<(typeof AD_LAUNCH_STATES)[number]>;
  }
>;

// The changes of a running ad (#3835, W4): what was asked (pause, resume, archive, a lower or raised daily budget, a shorter or longer schedule) and where it stands
// (queued until the platform confirms it). The database's guard holds who inserts and who moves it.
export const AD_MANAGE_KINDS = ['pause', 'resume', 'archive', 'budget_lower', 'budget_raise', 'schedule_shorten', 'schedule_extend'] as const;
export const AD_MANAGE_STATES = ['queued', 'applied', 'failed', 'cancelled', 'unclear'] as const;
export const AD_MANAGE_LEVELS = ['campaign', 'ad_set', 'ad'] as const;
export type AdsAdManageChangeTable = Refine<
  G.AdsAdManageChangeTable,
  {
    kind: (typeof AD_MANAGE_KINDS)[number];
    level: (typeof AD_MANAGE_LEVELS)[number];
    state: Generated<(typeof AD_MANAGE_STATES)[number]>;
  }
>;

// What a launch created at the platform (#2296, W2-3): the level of each object and what Ludy set it to (paused or archived; nothing here un-pauses). The
// database's guard holds who writes it.
export const AD_OBJECT_LEVELS = ['campaign', 'ad_set', 'creative', 'ad'] as const;
export const AD_OBJECT_STATUSES = ['paused', 'archived'] as const;
export type AdsAdObjectTable = Refine<
  G.AdsAdObjectTable,
  {
    level: (typeof AD_OBJECT_LEVELS)[number];
    configured_status: Generated<(typeof AD_OBJECT_STATUSES)[number]>;
  }
>;

// The revoke at the platform of a closed ads connection's token (#2296, W2-1): which token it was, where the obligation stands, how it ended or why it gave
// up, and the kinds of error a try ended in. Read only for tenant roles: the definers write it.
export const AD_TOKEN_KINDS = ['write', 'read_spend'] as const;
export const AD_REVOKE_STATES = ['pending', 'done', 'gave_up'] as const;
export const AD_REVOKE_HOWS = ['revoked', 'already_invalid', 'sandbox', 'shared_grant', 'reconnected'] as const;
export const AD_REVOKE_GIVE_UPS = ['attempts', 'age', 'unrevocable'] as const;
export const AD_REVOKE_ERROR_KINDS = ['rate_limited', 'transient', 'permission', 'bad_request', 'unknown'] as const;
export type AdsAdTokenRevokeTable = Refine<
  G.AdsAdTokenRevokeTable,
  {
    kind: (typeof AD_TOKEN_KINDS)[number];
    state: Generated<(typeof AD_REVOKE_STATES)[number]>;
    how_done: (typeof AD_REVOKE_HOWS)[number] | null;
    give_up: (typeof AD_REVOKE_GIVE_UPS)[number] | null;
    last_error_kind: (typeof AD_REVOKE_ERROR_KINDS)[number] | null;
  }
>;

// The HR module (#2530, payroll plan 6.1): an employee is active or ended; the terms of an employment name a contract type and a wage region (Decree 74/2024).
export const HR_EMPLOYEE_STATUSES = ['active', 'ended'] as const;
export const HR_CONTRACT_TYPES = ['indefinite', 'fixed_term', 'none'] as const;
export const HR_CONTRACT_FORMS = ['written', 'electronic', 'oral'] as const;
export const HR_PROBATION_ROLE_TIERS = ['enterprise_manager', 'college_or_above', 'intermediate_technical', 'other'] as const;
export const HR_REGIONS = ['I', 'II', 'III', 'IV'] as const;
export const HR_PAY_FUNCTIONS = ['admin', 'sales', 'production', 'overhead', 'construction'] as const;
export const HR_PAY_BASES = ['monthly', 'hourly', 'piece_rate'] as const;
export const HR_JOB_OPENING_STATUSES = ['open', 'closed'] as const;
export const HR_CANDIDATE_STAGES = ['applied', 'screening', 'interview', 'offer', 'hired', 'rejected'] as const;
export const HR_CANDIDATE_SOURCES = ['direct', 'zalo_oa', 'facebook', 'referral', 'job_board', 'other'] as const;
export type HrCandidateSource = (typeof HR_CANDIDATE_SOURCES)[number];
export const HR_CV_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;
export type HrCvMimeType = (typeof HR_CV_MIME_TYPES)[number];
export const HR_SCORECARD_RECOMMENDATIONS = ['strong_yes', 'yes', 'neutral', 'no'] as const;
export type HrScorecardRecommendation = (typeof HR_SCORECARD_RECOMMENDATIONS)[number];
export const HR_JOB_OFFER_STATUSES = ['draft', 'approved', 'sent', 'accepted', 'declined', 'voided'] as const;
export type HrJobOfferStatus = (typeof HR_JOB_OFFER_STATUSES)[number];
export const HR_CANDIDATE_EMAIL_TEMPLATE_KINDS = ['interview_invite', 'rejection_thankyou', 'offer_letter'] as const;
export type HrCandidateEmailTemplateKind = (typeof HR_CANDIDATE_EMAIL_TEMPLATE_KINDS)[number];
export const HR_CANDIDATE_EMAIL_STATUSES = ['queued', 'sent', 'delivered', 'bounced', 'suppressed', 'failed'] as const;
export type HrCandidateEmailStatus = (typeof HR_CANDIDATE_EMAIL_STATUSES)[number];
export type HrCandidateEmailDeliveryTable = Refine<
  G.HrCandidateEmailDeliveryTable,
  {
    legal_entity_id: LegalEntityColumn;
    template_kind: ColumnType<HrCandidateEmailTemplateKind, HrCandidateEmailTemplateKind, G.NotGranted>;
    status: ColumnType<HrCandidateEmailStatus, HrCandidateEmailStatus | undefined, G.NotGranted>;
  },
  'legal_entity_id'
>;
export const HR_INTERVIEW_BOOKING_LINK_STATUSES = ['active', 'booked', 'cancelled', 'expired'] as const;
export type HrInterviewBookingLinkStatus = (typeof HR_INTERVIEW_BOOKING_LINK_STATUSES)[number];
export const HR_PREBOARDING_INVITE_STATUSES = ['pending', 'submitted', 'approved', 'rejected', 'revoked'] as const;
export type HrPreboardingInviteStatus = (typeof HR_PREBOARDING_INVITE_STATUSES)[number];
export const HR_PREBOARDING_INVITE_KINDS = ['candidate', 'employee_self_onboarding'] as const;
export type HrPreboardingInviteKind = (typeof HR_PREBOARDING_INVITE_KINDS)[number];
// Departments per legal entity (#3412): optional team structure with default pay_function.
export type HrDepartmentTable = Refine<
  G.HrDepartmentTable,
  {
    legal_entity_id: LegalEntityColumn;
    pay_function: Generated<(typeof HR_PAY_FUNCTIONS)[number]>;
  },
  'legal_entity_id'
>;
export type HrJobOpeningTable = Refine<
  G.HrJobOpeningTable,
  {
    legal_entity_id: LegalEntityColumn;
    contract_type: Generated<(typeof HR_CONTRACT_TYPES)[number]>;
    region: Generated<(typeof HR_REGIONS)[number]>;
    pay_function: Generated<(typeof HR_PAY_FUNCTIONS)[number]>;
    status: Generated<(typeof HR_JOB_OPENING_STATUSES)[number]>;
  },
  'legal_entity_id'
>;
export type HrCandidateTable = Refine<
  G.HrCandidateTable,
  {
    legal_entity_id: LegalEntityColumn;
    stage: Generated<(typeof HR_CANDIDATE_STAGES)[number]>;
    source: Generated<HrCandidateSource>;
    cv_mime_type: HrCvMimeType | null;
  },
  'legal_entity_id'
>;
export type HrInterviewBookingLinkTable = Refine<
  G.HrInterviewBookingLinkTable,
  {
    legal_entity_id: LegalEntityColumn;
    status: Generated<HrInterviewBookingLinkStatus>;
  },
  'legal_entity_id'
>;
export type HrPreboardingInviteTable = Refine<
  G.HrPreboardingInviteTable,
  {
    legal_entity_id: LegalEntityColumn;
    status: Generated<HrPreboardingInviteStatus>;
    invite_kind: ColumnType<HrPreboardingInviteKind, HrPreboardingInviteKind | undefined, G.NotGranted>;
  },
  'legal_entity_id'
>;
export type HrInterviewScorecardTable = Refine<
  G.HrInterviewScorecardTable,
  {
    legal_entity_id: LegalEntityColumn;
    recommendation: HrScorecardRecommendation;
  },
  'legal_entity_id'
>;
export type HrJobOfferTable = Refine<
  G.HrJobOfferTable,
  {
    legal_entity_id: LegalEntityColumn;
    contract_type: Generated<(typeof HR_CONTRACT_TYPES)[number]>;
    status: Generated<HrJobOfferStatus>;
  },
  'legal_entity_id'
>;
export type HrCandidateStageTransitionTable = Refine<
  G.HrCandidateStageTransitionTable,
  {
    legal_entity_id: LegalEntityColumn;
    from_stage: ColumnType<(typeof HR_CANDIDATE_STAGES)[number] | null, (typeof HR_CANDIDATE_STAGES)[number] | null, G.NotGranted>;
    to_stage: ColumnType<(typeof HR_CANDIDATE_STAGES)[number], (typeof HR_CANDIDATE_STAGES)[number], G.NotGranted>;
  },
  'legal_entity_id'
>;
// A bank template (#2532): the entity is filled by the trigger b_legal_entity (the one the writer names or the org's default); the layout is a JSON object checked by the database.
export type HrPayrollBankTemplateTable = Refine<G.HrPayrollBankTemplateTable, { legal_entity_id: LegalEntityColumn }, 'legal_entity_id'>;
export type HrPayrollEmployeeTable = Refine<G.HrPayrollEmployeeTable, { status: Generated<(typeof HR_EMPLOYEE_STATUSES)[number]> }>;
export type HrPayrollEmploymentTable = Refine<
  G.HrPayrollEmploymentTable,
  {
    contract_type: ColumnType<(typeof HR_CONTRACT_TYPES)[number], (typeof HR_CONTRACT_TYPES)[number], never>;
    contract_form: ColumnType<(typeof HR_CONTRACT_FORMS)[number] | null, (typeof HR_CONTRACT_FORMS)[number] | null, never>;
    probation_role_tier: ColumnType<(typeof HR_PROBATION_ROLE_TIERS)[number] | null, (typeof HR_PROBATION_ROLE_TIERS)[number] | null, never>;
    region: ColumnType<(typeof HR_REGIONS)[number], (typeof HR_REGIONS)[number], never>;
    pay_function: ColumnType<(typeof HR_PAY_FUNCTIONS)[number], (typeof HR_PAY_FUNCTIONS)[number] | undefined, never>;
    pay_basis: ColumnType<(typeof HR_PAY_BASES)[number], (typeof HR_PAY_BASES)[number] | undefined, never>;
  }
>;
// The pay run (#2531): a run is a draft until a person approves it; the posting and payment builds (#2532) take it on to paid and closed. A line is a pay line or a signed adjustment, and
// is calculated or refused by the calculator.
export const HR_RUN_STATUSES = ['draft', 'approved', 'paid', 'closed'] as const;
export const HR_LINE_KINDS = ['pay', 'adjustment'] as const;
export const HR_LINE_STATUSES = ['calculated', 'refused'] as const;
export const HR_LEAVE_ENTRY_KINDS = ['opening_balance', 'annual_leave', 'personal_paid', 'unpaid_leave', 'sickness_bhxh', 'maternity_bhxh', 'comp_off'] as const;
export type HrLeaveEntryKind = (typeof HR_LEAVE_ENTRY_KINDS)[number];
export const HR_LEAVE_REQUEST_KINDS = ['annual_leave', 'personal_paid', 'unpaid_leave', 'sickness_bhxh', 'maternity_bhxh', 'comp_off'] as const;
export type HrLeaveRequestKind = (typeof HR_LEAVE_REQUEST_KINDS)[number];
export const HR_LEAVE_REQUEST_STATUSES = ['pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrLeaveRequestStatus = (typeof HR_LEAVE_REQUEST_STATUSES)[number];
export const HR_DEPENDENT_RELATIONS = ['child', 'spouse', 'parent', 'other'] as const;
export type HrDependentRelation = (typeof HR_DEPENDENT_RELATIONS)[number];
export const HR_DEPENDENT_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrDependentRequestStatus = (typeof HR_DEPENDENT_REQUEST_STATUSES)[number];
export type HrDependentRequestTable = Refine<
  G.HrDependentRequestTable,
  {
    relationship: ColumnType<HrDependentRelation, HrDependentRelation, never>;
    status: Generated<HrDependentRequestStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrPayrollLeaveEntryTable = Refine<
  G.HrPayrollLeaveEntryTable,
  { kind: ColumnType<HrLeaveEntryKind, HrLeaveEntryKind, never>; legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
export type HrLeaveRequestTable = Refine<
  G.HrLeaveRequestTable,
  {
    kind: ColumnType<HrLeaveRequestKind, HrLeaveRequestKind, never>;
    status: Generated<HrLeaveRequestStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_ATTENDANCE_METHODS = ['web', 'qr', 'manual', 'kiosk_pin'] as const;
export type HrAttendanceMethod = (typeof HR_ATTENDANCE_METHODS)[number];
export const HR_ATTENDANCE_QR_MODES = ['static', 'rotating'] as const;
export type HrAttendanceQrMode = (typeof HR_ATTENDANCE_QR_MODES)[number];
export const HR_KIOSK_DEVICE_STATUSES = ['active', 'revoked'] as const;
export type HrKioskDeviceStatus = (typeof HR_KIOSK_DEVICE_STATUSES)[number];
export const HR_KIOSK_PUNCH_KINDS = ['check_in', 'check_out'] as const;
export type HrKioskPunchKind = (typeof HR_KIOSK_PUNCH_KINDS)[number];
export const HR_KIOSK_OFFLINE_REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type HrKioskOfflineReviewStatus = (typeof HR_KIOSK_OFFLINE_REVIEW_STATUSES)[number];
export const HR_ATTENDANCE_STATUSES = ['present', 'half_day', 'missing_checkout', 'adjusted'] as const;
export type HrAttendanceStatus = (typeof HR_ATTENDANCE_STATUSES)[number];
export const HR_GEOFENCE_ENFORCEMENT_MODES = ['advisory', 'strict'] as const;
export type HrGeofenceEnforcementMode = (typeof HR_GEOFENCE_ENFORCEMENT_MODES)[number];
export const HR_ATTENDANCE_GEOFENCE_STATUSES = ['not_configured', 'verified', 'out_of_zone', 'unverified'] as const;
export type HrAttendanceGeofenceStatus = (typeof HR_ATTENDANCE_GEOFENCE_STATUSES)[number];
export const HR_ATTENDANCE_EXCEPTION_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type HrAttendanceExceptionStatus = (typeof HR_ATTENDANCE_EXCEPTION_STATUSES)[number];
export const HR_APPROVAL_DELEGATION_SCOPES = ['hr_operational'] as const;
export type HrApprovalDelegationScope = (typeof HR_APPROVAL_DELEGATION_SCOPES)[number];
export const HR_APPROVAL_DELEGATION_STATUSES = ['active', 'revoked'] as const;
export type HrApprovalDelegationStatus = (typeof HR_APPROVAL_DELEGATION_STATUSES)[number];
export type HrApprovalDelegationTable = Refine<
  G.HrApprovalDelegationTable,
  {
    legal_entity_id: LegalEntityColumn;
    scope: Generated<HrApprovalDelegationScope>;
    status: Generated<HrApprovalDelegationStatus>;
  },
  'legal_entity_id'
>;
export const HR_ATTENDANCE_CORRECTION_KINDS = ['missed_checkin', 'missed_checkout', 'client_visit', 'time_adjustment'] as const;
export type HrAttendanceCorrectionKind = (typeof HR_ATTENDANCE_CORRECTION_KINDS)[number];
export const HR_ATTENDANCE_CORRECTION_STATUSES = ['pending', 'pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrAttendanceCorrectionStatus = (typeof HR_ATTENDANCE_CORRECTION_STATUSES)[number];
export type HrAttendanceCorrectionRequestTable = Refine<
  G.HrAttendanceCorrectionRequestTable,
  {
    kind: ColumnType<HrAttendanceCorrectionKind, HrAttendanceCorrectionKind, never>;
    status: Generated<HrAttendanceCorrectionStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_COMP_OFF_SOURCE_KINDS = ['overtime_credit', 'leave_debit', 'manual_adjustment', 'expiry_debit', 'reversal'] as const;
export type HrCompOffSourceKind = (typeof HR_COMP_OFF_SOURCE_KINDS)[number];
export const HR_COMP_OFF_STATUSES = ['active', 'voided'] as const;
export type HrCompOffStatus = (typeof HR_COMP_OFF_STATUSES)[number];
export type HrCompOffEntryTable = Refine<
  G.HrCompOffEntryTable,
  {
    source_kind: ColumnType<HrCompOffSourceKind, HrCompOffSourceKind, never>;
    status: Generated<HrCompOffStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_ATTENDANCE_IMPORT_VENDOR_FORMATS = ['ronald_jack', 'zkteco', 'misa', 'generic'] as const;
export type HrAttendanceImportVendorFormat = (typeof HR_ATTENDANCE_IMPORT_VENDOR_FORMATS)[number];
export const HR_ATTENDANCE_IMPORT_BATCH_STATUSES = ['preview', 'committed', 'rejected'] as const;
export type HrAttendanceImportBatchStatus = (typeof HR_ATTENDANCE_IMPORT_BATCH_STATUSES)[number];
export type HrAttendanceImportBatchTable = Refine<
  G.HrAttendanceImportBatchTable,
  {
    vendor_format: ColumnType<HrAttendanceImportVendorFormat, HrAttendanceImportVendorFormat, never>;
    status: Generated<HrAttendanceImportBatchStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrAttendanceLogTable = Refine<
  G.HrAttendanceLogTable,
  {
    check_in_method: Generated<HrAttendanceMethod>;
    status: Generated<HrAttendanceStatus>;
    geofence_status: Generated<HrAttendanceGeofenceStatus>;
    checkout_geofence_status: HrAttendanceGeofenceStatus | null;
    exception_status: HrAttendanceExceptionStatus | null;
    qr_mode: ColumnType<HrAttendanceQrMode | null, HrAttendanceQrMode | null, G.NotGranted>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrKioskDeviceTable = Refine<
  G.HrKioskDeviceTable,
  {
    status: Generated<HrKioskDeviceStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrKioskOfflinePunchTable = Refine<
  G.HrKioskOfflinePunchTable,
  {
    punch_kind: ColumnType<HrKioskPunchKind, G.NotGranted, G.NotGranted>;
    review_status: ColumnType<HrKioskOfflineReviewStatus, G.NotGranted, HrKioskOfflineReviewStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrAttendanceQrConfigTable = Refine<
  G.HrAttendanceQrConfigTable,
  { legal_entity_id: LegalEntityColumn },
  'legal_entity_id'
>;
export const HR_BHXH_C12_STATUSES = ['previewed', 'confirmed', 'archived'] as const;
export type HrBhxhC12Status = (typeof HR_BHXH_C12_STATUSES)[number];
export type HrBhxhC12ReconcileTable = Refine<
  G.HrBhxhC12ReconcileTable,
  {
    status: Generated<HrBhxhC12Status>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_CHAT_CHANNEL_KINDS = ['telegram', 'slack', 'zalo_oa', 'ludy_messenger'] as const;
export type HrChatChannelKind = (typeof HR_CHAT_CHANNEL_KINDS)[number];
export type HrChatChannelTable = Refine<
  G.HrChatChannelTable,
  { kind: HrChatChannelKind }
>;
export const HR_CHAT_DELIVERY_STATUSES = ['queued', 'sending', 'sent', 'failed', 'skipped', 'ambiguous'] as const;
export type HrChatDeliveryStatus = (typeof HR_CHAT_DELIVERY_STATUSES)[number];
export type HrChatDeliveryTable = Refine<
  G.HrChatDeliveryTable,
  { status: Generated<HrChatDeliveryStatus> }
>;
export const HR_MEMBER_CHAT_LINK_KINDS = ['telegram', 'zalo_oa'] as const;
export type HrMemberChatLinkKind = (typeof HR_MEMBER_CHAT_LINK_KINDS)[number];
export type HrMemberChatLinkTable = Refine<
  G.HrMemberChatLinkTable,
  { kind: HrMemberChatLinkKind }
>;
export type HrWorkplaceGeofenceTable = Refine<
  G.HrWorkplaceGeofenceTable,
  {
    enforcement_mode: Generated<HrGeofenceEnforcementMode>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_ONBOARDING_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrOnboardingStatus = (typeof HR_ONBOARDING_STATUSES)[number];
export type HrOnboardingSubmissionTable = Refine<
  G.HrOnboardingSubmissionTable,
  {
    status: Generated<HrOnboardingStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_HOLIDAY_OVERRIDE_KINDS = ['holiday', 'compensatory_workday'] as const;
export type HrHolidayOverrideKind = (typeof HR_HOLIDAY_OVERRIDE_KINDS)[number];
export type HrOrgHolidayOverrideTable = Refine<
  G.HrOrgHolidayOverrideTable,
  {
    kind: HrHolidayOverrideKind;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_OVERTIME_DAY_TYPES = ['weekday', 'weekend', 'holiday'] as const;
export type HrOvertimeDayType = (typeof HR_OVERTIME_DAY_TYPES)[number];
export const HR_OVERTIME_STATUSES = ['pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrOvertimeStatus = (typeof HR_OVERTIME_STATUSES)[number];
export type HrOvertimeRequestTable = Refine<
  G.HrOvertimeRequestTable,
  {
    day_type: ColumnType<HrOvertimeDayType, HrOvertimeDayType, never>;
    status: Generated<HrOvertimeStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_PROBATION_DECISIONS = ['pass', 'extend', 'terminate'] as const;
export type HrProbationDecision = (typeof HR_PROBATION_DECISIONS)[number];
export type HrProbationReviewTable = Refine<
  G.HrProbationReviewTable,
  {
    decision: HrProbationDecision;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_SALARY_ADVANCE_STATUSES = ['pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrSalaryAdvanceStatus = (typeof HR_SALARY_ADVANCE_STATUSES)[number];
export const HR_SALARY_ADVANCE_REASON_KINDS = ['general', 'civic_duty'] as const;
export type HrSalaryAdvanceReasonKind = (typeof HR_SALARY_ADVANCE_REASON_KINDS)[number];
export type HrSalaryAdvanceRequestTable = Refine<
  G.HrSalaryAdvanceRequestTable,
  {
    status: Generated<HrSalaryAdvanceStatus>;
    advance_reason_kind: ColumnType<HrSalaryAdvanceReasonKind, HrSalaryAdvanceReasonKind | undefined, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_SALARY_ADVANCE_INSTALLMENT_STATUSES = ['scheduled', 'deducted', 'cancelled'] as const;
export type HrSalaryAdvanceInstallmentStatus = (typeof HR_SALARY_ADVANCE_INSTALLMENT_STATUSES)[number];
export type HrSalaryAdvanceInstallmentTable = Refine<
  G.HrSalaryAdvanceInstallmentTable,
  {
    status: Generated<HrSalaryAdvanceInstallmentStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_PAYROLL_ADJUSTMENT_KINDS = ['retro_pay', 'offset_deduction'] as const;
export type HrPayrollAdjustmentKind = (typeof HR_PAYROLL_ADJUSTMENT_KINDS)[number];
export const HR_PAYROLL_ADJUSTMENT_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrPayrollAdjustmentStatus = (typeof HR_PAYROLL_ADJUSTMENT_STATUSES)[number];
export const HR_LEAVE_CARRYOVER_STATUSES = ['preview', 'committed', 'expired', 'settled', 'cancelled'] as const;
export type HrLeaveCarryoverStatus = (typeof HR_LEAVE_CARRYOVER_STATUSES)[number];
export type HrLeaveCarryoverEntryTable = Refine<
  G.HrLeaveCarryoverEntryTable,
  {
    status: Generated<HrLeaveCarryoverStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrPayrollAdjustmentItemTable = Refine<
  G.HrPayrollAdjustmentItemTable,
  {
    kind: ColumnType<HrPayrollAdjustmentKind, HrPayrollAdjustmentKind, never>;
    status: Generated<HrPayrollAdjustmentStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_BUSINESS_TRIP_STATUSES = ['pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled'] as const;
export type HrBusinessTripStatus = (typeof HR_BUSINESS_TRIP_STATUSES)[number];
export type HrBusinessTripRequestTable = Refine<
  G.HrBusinessTripRequestTable,
  {
    status: Generated<HrBusinessTripStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_BUSINESS_TRIP_EXPENSE_CATEGORIES = ['transport', 'lodging', 'meal', 'client_hospitality', 'other'] as const;
export type HrBusinessTripExpenseCategory = (typeof HR_BUSINESS_TRIP_EXPENSE_CATEGORIES)[number];
export const HR_BUSINESS_TRIP_EXPENSE_STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'cancelled'] as const;
export type HrBusinessTripExpenseStatus = (typeof HR_BUSINESS_TRIP_EXPENSE_STATUSES)[number];
export const HR_BUSINESS_TRIP_EXPENSE_SETTLEMENT_MODES = ['payroll', 'voucher'] as const;
export type HrBusinessTripExpenseSettlementMode = (typeof HR_BUSINESS_TRIP_EXPENSE_SETTLEMENT_MODES)[number];
export const HR_RECEIPT_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'] as const;
export type HrReceiptMimeType = (typeof HR_RECEIPT_MIME_TYPES)[number];
export type HrBusinessTripExpenseTable = Refine<
  G.HrBusinessTripExpenseTable,
  {
    category: HrBusinessTripExpenseCategory;
    receipt_mime_type: HrReceiptMimeType | null;
    status: Generated<HrBusinessTripExpenseStatus>;
    settlement_mode: HrBusinessTripExpenseSettlementMode | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_STAFF_EXPENSE_CATEGORIES = [
  'transport_grab',
  'delivery_courier',
  'stationery_supplies',
  'client_hospitality',
  'branch_petty_cash',
  'utilities_other',
] as const;
export type HrStaffExpenseCategory = (typeof HR_STAFF_EXPENSE_CATEGORIES)[number];
export const HR_STAFF_EXPENSE_STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'cancelled'] as const;
export type HrStaffExpenseStatus = (typeof HR_STAFF_EXPENSE_STATUSES)[number];
export const HR_STAFF_EXPENSE_SETTLEMENT_MODES = ['payroll_reimbursement', 'finance_voucher'] as const;
export type HrStaffExpenseSettlementMode = (typeof HR_STAFF_EXPENSE_SETTLEMENT_MODES)[number];
export type HrStaffExpensePolicyTable = Refine<
  G.HrStaffExpensePolicyTable,
  {
    category: ColumnType<HrStaffExpenseCategory, HrStaffExpenseCategory, never>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrStaffExpenseClaimTable = Refine<
  G.HrStaffExpenseClaimTable,
  {
    category: HrStaffExpenseCategory;
    receipt_mime_type: HrReceiptMimeType | null;
    status: Generated<HrStaffExpenseStatus>;
    settlement_mode: HrStaffExpenseSettlementMode | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_COMMISSION_PRESET_KINDS = [
  'flat_rate',
  'progressive_tiers',
  'quota_attainment',
] as const;
export type HrCommissionPresetKind = (typeof HR_COMMISSION_PRESET_KINDS)[number];
export const HR_COMMISSION_RECOGNITION_BASES = [
  'collected_131',
  'confirmed_order',
  'manual_batch',
] as const;
export type HrCommissionRecognitionBasis = (typeof HR_COMMISSION_RECOGNITION_BASES)[number];
export const HR_COMMISSION_REVENUE_BASES = ['subtotal_ex_vat', 'total_incl_vat'] as const;
export type HrCommissionRevenueBasis = (typeof HR_COMMISSION_REVENUE_BASES)[number];
export const HR_COMMISSION_LINE_KINDS = ['commission', 'clawback', 'adjustment'] as const;
export type HrCommissionLineKind = (typeof HR_COMMISSION_LINE_KINDS)[number];
export const HR_COMMISSION_SOURCE_KINDS = ['crm_sales_order', 'manual_batch'] as const;
export type HrCommissionSourceKind = (typeof HR_COMMISSION_SOURCE_KINDS)[number];
export const HR_COMMISSION_SETTLEMENT_STATES = [
  'paid',
  'partly_paid',
  'unpaid',
  'overdue',
  'not_invoiced',
  'confirmed_order',
  'cancelled',
  'manual',
] as const;
export type HrCommissionSettlementState = (typeof HR_COMMISSION_SETTLEMENT_STATES)[number];
export const HR_COMMISSION_LINE_STATUSES = ['draft', 'approved', 'rejected', 'cancelled'] as const;
export type HrCommissionLineStatus = (typeof HR_COMMISSION_LINE_STATUSES)[number];
export type HrCommissionPlanTable = Refine<
  G.HrCommissionPlanTable,
  {
    preset_kind: HrCommissionPresetKind;
    recognition_basis: Generated<HrCommissionRecognitionBasis>;
    revenue_basis: Generated<HrCommissionRevenueBasis>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrCommissionStatementLineTable = Refine<
  G.HrCommissionStatementLineTable,
  {
    line_kind: ColumnType<HrCommissionLineKind, HrCommissionLineKind | undefined, never>;
    source_kind: ColumnType<HrCommissionSourceKind, HrCommissionSourceKind, never>;
    settlement_state: Generated<HrCommissionSettlementState>;
    status: Generated<HrCommissionLineStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_BUDGET_SCOPE_TYPES = ['org', 'department', 'work_location'] as const;
export type HrBudgetScopeType = (typeof HR_BUDGET_SCOPE_TYPES)[number];
export const HR_BUDGET_STATUSES = ['active', 'archived'] as const;
export type HrBudgetStatus = (typeof HR_BUDGET_STATUSES)[number];
export type HrPayrollBudgetPlanTable = Refine<
  G.HrPayrollBudgetPlanTable,
  {
    scope_type: HrBudgetScopeType;
    status: Generated<HrBudgetStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrHeadcountBudgetLineTable = Refine<
  G.HrHeadcountBudgetLineTable,
  {
    scope_type: HrBudgetScopeType;
    status: Generated<HrBudgetStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_ADDENDUM_STATUSES = ['draft', 'issued', 'voided'] as const;
export type HrAddendumStatus = (typeof HR_ADDENDUM_STATUSES)[number];
export const HR_ADDENDUM_ESIGN_STATUSES = ['pending_sign', 'completed', 'declined', 'voided', 'expired'] as const;
export type HrAddendumEsignStatus = (typeof HR_ADDENDUM_ESIGN_STATUSES)[number];
export type HrContractAddendumTable = Refine<
  G.HrContractAddendumTable,
  {
    status: Generated<HrAddendumStatus>;
    esign_status: HrAddendumEsignStatus | null;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_CONTRACTOR_RESIDENCY_STATUSES = ['resident', 'non_resident'] as const;
export type HrContractorResidencyStatus = (typeof HR_CONTRACTOR_RESIDENCY_STATUSES)[number];
export const HR_CONTRACTOR_STATUSES = ['active', 'ended'] as const;
export type HrContractorStatus = (typeof HR_CONTRACTOR_STATUSES)[number];
export type HrContractorTable = Refine<
  G.HrContractorTable,
  {
    residency_status: Generated<HrContractorResidencyStatus>;
    status: Generated<HrContractorStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_CONTRACTOR_COMMITMENT_CODES = ['08/CK-TNCN'] as const;
export type HrContractorCommitmentCode = (typeof HR_CONTRACTOR_COMMITMENT_CODES)[number];
export const HR_CONTRACTOR_COMMITMENT_STATUSES = ['active', 'revoked'] as const;
export type HrContractorCommitmentStatus = (typeof HR_CONTRACTOR_COMMITMENT_STATUSES)[number];
export type HrContractorCommitmentTable = Refine<
  G.HrContractorCommitmentTable,
  {
    commitment_code: Generated<HrContractorCommitmentCode>;
    status: Generated<HrContractorCommitmentStatus>;
  }
>;
export const HR_CONTRACTOR_PAYOUT_STATUSES = ['draft', 'approved', 'paid', 'void'] as const;
export type HrContractorPayoutStatus = (typeof HR_CONTRACTOR_PAYOUT_STATUSES)[number];
export const HR_CONTRACTOR_PAYMENT_METHODS = ['bank', 'cash'] as const;
export type HrContractorPaymentMethod = (typeof HR_CONTRACTOR_PAYMENT_METHODS)[number];
export type HrContractorPayoutTable = Refine<
  G.HrContractorPayoutTable,
  {
    cost_function: Generated<(typeof HR_PAY_FUNCTIONS)[number]>;
    status: Generated<HrContractorPayoutStatus>;
    payment_method: Generated<HrContractorPaymentMethod>;
    localization_pack: Generated<LocalizationPack>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_ASSET_STATUSES = ['assigned', 'returned', 'lost_waived'] as const;
export type HrAssetStatus = (typeof HR_ASSET_STATUSES)[number];
export type HrEmployeeAssetHandoverTable = Refine<
  G.HrEmployeeAssetHandoverTable,
  {
    status: Generated<HrAssetStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_CERTIFICATE_CATEGORIES = [
  'safety_atld',
  'fire_pccc',
  'driver_forklift',
  'practicing_cpa',
  'food_hygiene',
  'training_course',
  'ehs_safety',
  'data_privacy',
  'anti_harassment',
  'professional_license',
  'other',
] as const;
export type HrCertificateCategory = (typeof HR_CERTIFICATE_CATEGORIES)[number];
export const HR_CERTIFICATE_STATUSES = ['valid', 'renewed', 'revoked'] as const;
export type HrCertificateStatus = (typeof HR_CERTIFICATE_STATUSES)[number];
export const HR_CERTIFICATE_RECORD_KINDS = ['certificate', 'training', 'skill'] as const;
export type HrCertificateRecordKind = (typeof HR_CERTIFICATE_RECORD_KINDS)[number];
export const HR_CERTIFICATE_PROFICIENCY_LEVELS = [
  'beginner',
  'intermediate',
  'proficient',
  'expert',
] as const;
export type HrCertificateProficiencyLevel = (typeof HR_CERTIFICATE_PROFICIENCY_LEVELS)[number];
export const HR_CERTIFICATE_COMPLETION_STATUSES = [
  'enrolled',
  'in_progress',
  'completed',
] as const;
export type HrCertificateCompletionStatus = (typeof HR_CERTIFICATE_COMPLETION_STATUSES)[number];
export type HrEmployeeCertificateTable = Refine<
  G.HrEmployeeCertificateTable,
  {
    category: Generated<HrCertificateCategory>;
    status: Generated<HrCertificateStatus>;
    record_kind: Generated<HrCertificateRecordKind>;
    proficiency_level: HrCertificateProficiencyLevel | null;
    completion_status: Generated<HrCertificateCompletionStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_DOCUMENT_KINDS = [
  'cccd_id',
  'degree_certificate',
  'health_check',
  'tax_commitment_08',
  'prior_decision',
  'other',
] as const;
export type HrDocumentKind = (typeof HR_DOCUMENT_KINDS)[number];
export const HR_DOCUMENT_STATUSES = ['valid', 'pending_review', 'expired', 'revoked'] as const;
export type HrDocumentStatus = (typeof HR_DOCUMENT_STATUSES)[number];
export type HrEmployeeDocumentTable = Refine<
  G.HrEmployeeDocumentTable,
  {
    document_kind: HrDocumentKind;
    status: Generated<HrDocumentStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_PROFILE_CHANGE_KINDS = ['bank_account', 'contact', 'address', 'emergency_contact'] as const;
export type HrProfileChangeKind = (typeof HR_PROFILE_CHANGE_KINDS)[number];
export const HR_PROFILE_CHANGE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrProfileChangeStatus = (typeof HR_PROFILE_CHANGE_STATUSES)[number];
export type HrEmployeeProfileChangeRequestTable = Refine<
  G.HrEmployeeProfileChangeRequestTable,
  {
    request_kind: ColumnType<HrProfileChangeKind, HrProfileChangeKind | undefined, never>;
    status: Generated<HrProfileChangeStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_RECOGNITION_DISCIPLINE_KINDS = ['recognition', 'kudos', 'discipline'] as const;
export type HrRecognitionDisciplineKind = (typeof HR_RECOGNITION_DISCIPLINE_KINDS)[number];
export const HR_DISCIPLINE_FORMS = ['khien_trach', 'keo_dai_nang_luong', 'cach_chuc', 'sa_thai'] as const;
export type HrDisciplineForm = (typeof HR_DISCIPLINE_FORMS)[number];
export const HR_RECOGNITION_DISCIPLINE_STATUSES = ['active', 'expunged', 'revoked'] as const;
export type HrRecognitionDisciplineStatus = (typeof HR_RECOGNITION_DISCIPLINE_STATUSES)[number];
export type HrEmployeeRecognitionDisciplineTable = Refine<
  G.HrEmployeeRecognitionDisciplineTable,
  {
    entry_kind: ColumnType<HrRecognitionDisciplineKind, HrRecognitionDisciplineKind, never>;
    discipline_form: ColumnType<HrDisciplineForm | null, HrDisciplineForm | null, never>;
    status: Generated<HrRecognitionDisciplineStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_EMPLOYMENT_LETTER_KINDS = ['employment_verification', 'income_verification'] as const;
export type HrEmploymentLetterKind = (typeof HR_EMPLOYMENT_LETTER_KINDS)[number];
export const HR_EMPLOYMENT_LETTER_STATUSES = ['pending', 'approved', 'rejected', 'issued', 'cancelled'] as const;
export type HrEmploymentLetterStatus = (typeof HR_EMPLOYMENT_LETTER_STATUSES)[number];
export type HrEmploymentLetterRequestTable = Refine<
  G.HrEmploymentLetterRequestTable,
  {
    letter_kind: ColumnType<HrEmploymentLetterKind, HrEmploymentLetterKind | undefined, never>;
    status: Generated<HrEmploymentLetterStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_OKR_SCOPES = ['company', 'department', 'individual'] as const;
export type HrOkrScope = (typeof HR_OKR_SCOPES)[number];
export const HR_OKR_STATUSES = ['draft', 'active', 'completed', 'archived'] as const;
export type HrOkrStatus = (typeof HR_OKR_STATUSES)[number];
export const HR_OKR_METRIC_TYPES = ['percent', 'number', 'currency', 'boolean', 'project_tasks'] as const;
export type HrOkrMetricType = (typeof HR_OKR_METRIC_TYPES)[number];
export type HrOkrObjectiveTable = Refine<
  G.HrOkrObjectiveTable,
  {
    scope: HrOkrScope;
    status: Generated<HrOkrStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrOkrKeyResultTable = Refine<
  G.HrOkrKeyResultTable,
  {
    metric_type: HrOkrMetricType;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_PAYSLIP_EMAIL_NOTICE_KINDS = ['payslip', 'tax_03_tncn'] as const;
export type HrPayslipEmailNoticeKind = (typeof HR_PAYSLIP_EMAIL_NOTICE_KINDS)[number];
export const HR_PAYSLIP_EMAIL_DELIVERY_STATUSES = ['queued', 'sent', 'failed', 'skipped_no_email'] as const;
export type HrPayslipEmailDeliveryStatus = (typeof HR_PAYSLIP_EMAIL_DELIVERY_STATUSES)[number];
export type HrPayslipEmailDeliveryTable = Refine<
  G.HrPayslipEmailDeliveryTable,
  {
    notice_kind: Generated<HrPayslipEmailNoticeKind>;
    status: Generated<HrPayslipEmailDeliveryStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_PAYSLIP_RECEIPT_STATUSES = ['published', 'viewed', 'confirmed', 'disputed'] as const;
export type HrPayslipReceiptStatus = (typeof HR_PAYSLIP_RECEIPT_STATUSES)[number];
export type HrPayslipReceiptTable = Refine<
  G.HrPayslipReceiptTable,
  {
    status: Generated<HrPayslipReceiptStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_POLICY_ACK_STATUSES = ['pending', 'acknowledged'] as const;
export type HrPolicyAckStatus = (typeof HR_POLICY_ACK_STATUSES)[number];
export type HrPolicyAcknowledgementTable = Refine<
  G.HrPolicyAcknowledgementTable,
  {
    status: Generated<HrPolicyAckStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_RECURRING_ALLOWANCE_CODES = [
  'lunch',
  'phone',
  'transport',
  'uniform',
  'housing',
  'responsibility',
  'other',
] as const;
export type HrRecurringAllowanceCode = (typeof HR_RECURRING_ALLOWANCE_CODES)[number];
export const HR_RECURRING_ALLOWANCE_CALC_BASES = ['flat_monthly', 'per_worked_day'] as const;
export type HrRecurringAllowanceCalcBasis = (typeof HR_RECURRING_ALLOWANCE_CALC_BASES)[number];
export type HrRecurringAllowanceTable = Refine<
  G.HrRecurringAllowanceTable,
  {
    code: ColumnType<HrRecurringAllowanceCode, HrRecurringAllowanceCode, never>;
    calc_basis: Generated<HrRecurringAllowanceCalcBasis>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrAttendanceBonusPolicyTable = Refine<
  G.HrAttendanceBonusPolicyTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_BRANCH_ALLOCATION_METHODS = ['hours_weighted', 'home_location'] as const;
export type HrBranchAllocationMethod = (typeof HR_BRANCH_ALLOCATION_METHODS)[number];
export type HrPayrollBranchAllocationTable = Refine<
  G.HrPayrollBranchAllocationTable,
  {
    allocation_method: Generated<HrBranchAllocationMethod>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_REVIEW_CYCLE_STATUSES = ['draft', 'open', 'closed'] as const;
export type HrReviewCycleStatus = (typeof HR_REVIEW_CYCLE_STATUSES)[number];
export type HrReviewCycleTable = Refine<
  G.HrReviewCycleTable,
  {
    legal_entity_id: LegalEntityColumn;
    status: Generated<HrReviewCycleStatus>;
  },
  'legal_entity_id'
>;
export const HR_REVIEW_STEP_STATUSES = [
  'pending_self',
  'pending_manager',
  'pending_final',
  'finalized',
] as const;
export type HrReviewStepStatus = (typeof HR_REVIEW_STEP_STATUSES)[number];
export const HR_REVIEW_RATING_BANDS = [
  'exceeds',
  'meets',
  'developing',
  'needs_attention',
] as const;
export type HrReviewRatingBand = (typeof HR_REVIEW_RATING_BANDS)[number];
export const HR_REVIEW_FINAL_OUTCOMES = [
  'keep',
  'commend',
  'coaching',
  'followup_later',
] as const;
export type HrReviewFinalOutcome = (typeof HR_REVIEW_FINAL_OUTCOMES)[number];
export type HrReviewParticipantTable = Refine<
  G.HrReviewParticipantTable,
  {
    legal_entity_id: LegalEntityColumn;
    step_status: Generated<HrReviewStepStatus>;
    self_rating_band: HrReviewRatingBand | null;
    manager_rating_band: HrReviewRatingBand | null;
    final_rating_band: HrReviewRatingBand | null;
    final_outcome: HrReviewFinalOutcome | null;
  },
  'legal_entity_id'
>;
export const HR_KPI_COMMISSION_KINDS = ['kpi_bonus', 'commission'] as const;
export type HrKpiCommissionKind = (typeof HR_KPI_COMMISSION_KINDS)[number];
export const HR_KPI_COMMISSION_STATUSES = ['draft', 'approved', 'rejected', 'cancelled'] as const;
export type HrKpiCommissionStatus = (typeof HR_KPI_COMMISSION_STATUSES)[number];
export type HrKpiCommissionEntryTable = Refine<
  G.HrKpiCommissionEntryTable,
  {
    kind: ColumnType<HrKpiCommissionKind, HrKpiCommissionKind, never>;
    status: Generated<HrKpiCommissionStatus>;
    legal_entity_id: LegalEntityColumn;
    review_participant_id: ColumnType<string | null, string | null | undefined, G.NotGranted>;
  },
  'legal_entity_id'
>;
export const HR_OFFBOARDING_TASK_CATEGORIES = ['asset', 'access', 'handover', 'settlement', 'other'] as const;
export type HrOffboardingTaskCategory = (typeof HR_OFFBOARDING_TASK_CATEGORIES)[number];
export const HR_OFFBOARDING_TASK_STATUSES = ['pending', 'completed', 'waived', 'cancelled'] as const;
export type HrOffboardingTaskStatus = (typeof HR_OFFBOARDING_TASK_STATUSES)[number];
export type HrOffboardingTaskTable = Refine<
  G.HrOffboardingTaskTable,
  {
    category: HrOffboardingTaskCategory;
    status: Generated<HrOffboardingTaskStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrOneOnOneNoteTable = Refine<
  G.HrOneOnOneNoteTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_PULSE_SURVEY_STATUSES = ['draft', 'open', 'closed'] as const;
export type HrPulseSurveyStatus = (typeof HR_PULSE_SURVEY_STATUSES)[number];
export type HrPulseSurveyTable = Refine<
  G.HrPulseSurveyTable,
  {
    status: Generated<HrPulseSurveyStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_RECORD_MINUTES_KINDS = ['interview', 'one_on_one'] as const;
export type HrRecordMinutesKind = (typeof HR_RECORD_MINUTES_KINDS)[number];
export const HR_RECORD_MINUTES_LANGUAGES = ['vi', 'en'] as const;
export type HrRecordMinutesLanguage = (typeof HR_RECORD_MINUTES_LANGUAGES)[number];
export const HR_RECORD_MINUTES_FEATURES = ['manual', 'meetings.summary', 'meetings.live_notes'] as const;
export type HrRecordMinutesFeature = (typeof HR_RECORD_MINUTES_FEATURES)[number];
export const HR_RECORD_MINUTES_CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat'] as const;
export type HrRecordMinutesConsentMethod = (typeof HR_RECORD_MINUTES_CONSENT_METHODS)[number];
export type HrRecordMinutesTable = Refine<
  G.HrRecordMinutesTable,
  {
    legal_entity_id: LegalEntityColumn;
    kind: ColumnType<HrRecordMinutesKind, HrRecordMinutesKind, G.NotGranted>;
    language: ColumnType<HrRecordMinutesLanguage, HrRecordMinutesLanguage, G.NotGranted>;
    feature: ColumnType<HrRecordMinutesFeature, HrRecordMinutesFeature, G.NotGranted>;
    consent_method: ColumnType<HrRecordMinutesConsentMethod, HrRecordMinutesConsentMethod, G.NotGranted>;
  },
  'legal_entity_id'
>;
export const HR_GLOBAL_DEDUCTION_RULE_KINDS = ['withholding_tax', 'benefit_deduction', 'other_deduction'] as const;
export type HrGlobalDeductionRuleKind = (typeof HR_GLOBAL_DEDUCTION_RULE_KINDS)[number];
export const HR_GLOBAL_DEDUCTION_CALC_MODES = ['flat', 'pct_of_gross'] as const;
export type HrGlobalDeductionCalcMode = (typeof HR_GLOBAL_DEDUCTION_CALC_MODES)[number];
export type HrGlobalDeductionRuleTable = Refine<
  G.HrGlobalDeductionRuleTable,
  {
    legal_entity_id: LegalEntityColumn;
    kind: HrGlobalDeductionRuleKind;
    calc_mode: HrGlobalDeductionCalcMode;
  },
  'legal_entity_id'
>;
export const HR_LIFECYCLE_CHANGE_KINDS = [
  'raise',
  'promotion',
  'transfer',
  'title_change',
  'manager_change',
  'location_change',
  'pay_adjustment',
  'probation_conversion',
] as const;
export type HrLifecycleChangeKind = (typeof HR_LIFECYCLE_CHANGE_KINDS)[number];
export const HR_LIFECYCLE_CHANGE_STATUSES = [
  'pending_approval',
  'scheduled',
  'applied',
  'cancelled',
  'rejected',
] as const;
export type HrLifecycleChangeStatus = (typeof HR_LIFECYCLE_CHANGE_STATUSES)[number];
export interface HrLifecycleAllowanceChange {
  op: 'upsert' | 'deactivate';
  allowanceId?: string | null;
  code: HrRecurringAllowanceCode;
  label?: string;
  amount?: string;
  taxExemptAmount?: string | null;
  namedInContract?: boolean;
  calcBasis?: HrRecurringAllowanceCalcBasis;
  prorateCapDays?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}
export const HR_JOURNEY_KINDS = ['onboarding', 'exit'] as const;
export type HrJourneyKind = (typeof HR_JOURNEY_KINDS)[number];
export const HR_JOURNEY_MILESTONES = ['day_1', 'day_30', 'day_60', 'day_90', 'exit'] as const;
export type HrJourneyMilestone = (typeof HR_JOURNEY_MILESTONES)[number];
export const HR_JOURNEY_CATEGORIES = [
  'paperwork',
  'access_it',
  'equipment',
  'orientation',
  'training',
  'compliance',
  'feedback',
  'goals',
  'knowledge_transfer',
  'final_pay',
  'offboarding_admin',
] as const;
export type HrJourneyCategory = (typeof HR_JOURNEY_CATEGORIES)[number];
export const HR_JOURNEY_OWNER_ROLES = ['hr', 'manager', 'it', 'employee', 'finance'] as const;
export type HrJourneyOwnerRole = (typeof HR_JOURNEY_OWNER_ROLES)[number];
export const HR_JOURNEY_STATUSES = ['pending', 'completed'] as const;
export type HrJourneyStatus = (typeof HR_JOURNEY_STATUSES)[number];
export type HrEmployeeJourneyItemTable = Refine<
  G.HrEmployeeJourneyItemTable,
  {
    legal_entity_id: LegalEntityColumn;
    journey_kind: ColumnType<HrJourneyKind, HrJourneyKind, G.NotGranted>;
    milestone: ColumnType<HrJourneyMilestone, HrJourneyMilestone, G.NotGranted>;
    category: ColumnType<HrJourneyCategory, HrJourneyCategory, G.NotGranted>;
    owner_role: Generated<HrJourneyOwnerRole>;
    status: Generated<HrJourneyStatus>;
  },
  'legal_entity_id'
>;
export type HrEmployeeLifecycleChangeTable = Refine<
  G.HrEmployeeLifecycleChangeTable,
  {
    legal_entity_id: LegalEntityColumn;
    change_kind: ColumnType<HrLifecycleChangeKind, HrLifecycleChangeKind, G.NotGranted>;
    status: Generated<HrLifecycleChangeStatus>;
    previous_pay_basis: ColumnType<(typeof HR_PAY_BASES)[number] | null, (typeof HR_PAY_BASES)[number] | null, G.NotGranted>;
    new_pay_basis: ColumnType<(typeof HR_PAY_BASES)[number] | null, (typeof HR_PAY_BASES)[number] | null, G.NotGranted>;
    review_participant_id: ColumnType<string | null, string | null | undefined, G.NotGranted>;
    allowance_changes: ColumnType<HrLifecycleAllowanceChange[] | null, string | null | undefined, string | null>;
  },
  'legal_entity_id'
>;
export type HrPayrollRunTable = Refine<
  G.HrPayrollRunTable,
  {
    status: Generated<(typeof HR_RUN_STATUSES)[number]>;
    localization_pack: ColumnType<LocalizationPack, LocalizationPack | undefined, G.NotGranted>;
  }
>;
export type HrPayrollLineTable = Refine<
  G.HrPayrollLineTable,
  { kind: ColumnType<(typeof HR_LINE_KINDS)[number], (typeof HR_LINE_KINDS)[number] | undefined, never>; status: Generated<(typeof HR_LINE_STATUSES)[number]> }
>;
export const HR_PIT_ELIGIBILITY_STATUSES = [
  'eligible',
  'ineligible_mid_year',
  'ineligible_multi_income',
  'ineligible_ended',
  'ineligible_flat_tax',
  'unverified',
] as const;
export type HrPitEligibilityStatus = (typeof HR_PIT_ELIGIBILITY_STATUSES)[number];
export const HR_PIT_AUTHORIZATION_STATUSES = [
  'not_requested',
  'pending_employee',
  'pending_sign',
  'authorized',
  'declined',
  'not_applicable',
] as const;
export type HrPitAuthorizationStatus = (typeof HR_PIT_AUTHORIZATION_STATUSES)[number];
export type HrPitFinalizationItemTable = Refine<
  G.HrPitFinalizationItemTable,
  {
    eligibility_status: Generated<HrPitEligibilityStatus>;
    authorization_status: Generated<HrPitAuthorizationStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_SHIFT_PUBLISH_STATUSES = ['draft', 'published'] as const;
export type HrShiftPublishStatus = (typeof HR_SHIFT_PUBLISH_STATUSES)[number];
export const HR_SHIFT_OPEN_SLOT_STATUSES = ['open', 'filled', 'closed', 'cancelled'] as const;
export type HrShiftOpenSlotStatus = (typeof HR_SHIFT_OPEN_SLOT_STATUSES)[number];
export const HR_SHIFT_OPEN_CLAIM_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrShiftOpenClaimStatus = (typeof HR_SHIFT_OPEN_CLAIM_STATUSES)[number];
export const HR_SHIFT_SWAP_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrShiftSwapStatus = (typeof HR_SHIFT_SWAP_STATUSES)[number];
export type HrShiftTemplateTable = Refine<
  G.HrShiftTemplateTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrShiftAssignmentTable = Refine<
  G.HrShiftAssignmentTable,
  {
    publish_status: Generated<HrShiftPublishStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrShiftOpenSlotTable = Refine<
  G.HrShiftOpenSlotTable,
  {
    status: Generated<HrShiftOpenSlotStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrShiftOpenClaimTable = Refine<
  G.HrShiftOpenClaimTable,
  {
    status: Generated<HrShiftOpenClaimStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrShiftStaffingTargetTable = Refine<
  G.HrShiftStaffingTargetTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrWorkLocationTable = Refine<
  G.HrWorkLocationTable,
  {
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrShiftSwapRequestTable = Refine<
  G.HrShiftSwapRequestTable,
  {
    status: Generated<HrShiftSwapStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export const HR_TIMESHEET_PERIOD_STATUSES = ['draft', 'published', 'locked'] as const;
export type HrTimesheetPeriodStatus = (typeof HR_TIMESHEET_PERIOD_STATUSES)[number];
export const HR_TIMESHEET_CONFIRMATION_STATUSES = ['pending', 'confirmed', 'disputed', 'resolved'] as const;
export type HrTimesheetConfirmationStatus = (typeof HR_TIMESHEET_CONFIRMATION_STATUSES)[number];
export type HrTimesheetPeriodTable = Refine<
  G.HrTimesheetPeriodTable,
  {
    status: Generated<HrTimesheetPeriodStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;
export type HrTimesheetConfirmationTable = Refine<
  G.HrTimesheetConfirmationTable,
  {
    status: Generated<HrTimesheetConfirmationStatus>;
    legal_entity_id: LegalEntityColumn;
  },
  'legal_entity_id'
>;

// The meetings module (#2576, ADR-0047): recorded meetings with consent records, retention dates and reader permissions.
export const MEETING_VISIBILITIES = ['attendees', 'org'] as const;
export type MeetingVisibility = (typeof MEETING_VISIBILITIES)[number];
export const MEETING_LANGUAGES = ['vi', 'en'] as const;
export type MeetingLanguage = (typeof MEETING_LANGUAGES)[number];
// The languages a translation can be made into (E3, #3186): the two a meeting is held in, and Chinese, Japanese and Korean as targets only (kernel-contract's TRANSLATION_TARGETS names the same five).
export const TRANSLATION_TARGET_LANGUAGES = ['vi', 'en', 'zh', 'ja', 'ko'] as const;
export type TranslationTargetLanguage = (typeof TRANSLATION_TARGET_LANGUAGES)[number];
export const MEETING_STATUSES = ['ready', 'processing', 'completed', 'error'] as const;
export type MeetingStatus = (typeof MEETING_STATUSES)[number];
export const MEETING_CONSENT_METHODS = ['told_at_start', 'in_invite', 'in_writing', 'in_call_chat', 'platform_notice'] as const;
export type MeetingConsentMethod = (typeof MEETING_CONSENT_METHODS)[number];
// Why a recording stopped without the recorder's own click (A1, #3159): a code, never text.
export const MEETING_RECORDING_STOP_REASONS = ['tab_closed', 'mic_lost', 'permission_lost', 'storage_full', 'left_screen', 'unknown'] as const;
export type MeetingRecordingStopReason = (typeof MEETING_RECORDING_STOP_REASONS)[number];
// The minutes template a recorder picked for a meeting (A4, #3162): a code, never text. The sections of each live in code (packages/kernel-contract); 'custom' (#3578) is a template the org
// wrote, whose sections are the meeting's own copy (minutes_template_sections).
export const MEETING_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one', 'custom'] as const;
export type MeetingSummaryTemplate = (typeof MEETING_SUMMARY_TEMPLATES)[number];
// Video meeting provider stored on a Meetings Hub row (#13369).
export const MEETING_HUB_PROVIDERS = ['google_meet', 'zoom', 'microsoft_teams', 'sandbox', 'manual'] as const;
export type MeetingHubProviderColumn = (typeof MEETING_HUB_PROVIDERS)[number];

export type MeetingsMeetingTable = Refine<
  G.MeetingsMeetingTable,
  {
    visibility: Generated<MeetingVisibility>;
    language: Generated<MeetingLanguage>;
    status: Generated<MeetingStatus>;
    consent_method: MeetingConsentMethod;
    summary_template: Generated<MeetingSummaryTemplate>;
    recording_stop_reason: ColumnType<MeetingRecordingStopReason | null, MeetingRecordingStopReason | null | undefined, MeetingRecordingStopReason | null>;
    meeting_provider: ColumnType<MeetingHubProviderColumn | null, MeetingHubProviderColumn | null | undefined, MeetingHubProviderColumn | null>;
  }
>;

// A member's own opt-in to the alert when a tracked word comes up in a new meeting (#4873): the language of their mail is one of the two the CHECK allows.
export type MeetingsTrackerAlertTable = Refine<G.MeetingsTrackerAlertTable, { language: Generated<MeetingLanguage> }>;
export type MeetingsSampleDismissalTable = G.MeetingsSampleDismissalTable;

// Links a published meeting to the manual calendar blocks its recorder added (#6239): language is one of the two the CHECK allows.
export type MeetingsNextMeetingBlockTable = Refine<
  G.MeetingsNextMeetingBlockTable,
  { language: ColumnType<MeetingLanguage, MeetingLanguage, never> }
>;

// The morning briefing delivery setting of a member (#5080): content mode is 'count' (titles omitted in mail body) or 'full'.
export const MORNING_NOTICE_CONTENTS = ['count', 'full'] as const;
export type MorningNoticeContent = (typeof MORNING_NOTICE_CONTENTS)[number];
export type MeetingsMorningNoticeTable = Refine<G.MeetingsMorningNoticeTable, { content: Generated<MorningNoticeContent> }>;
// Short-lived 36h post-meeting AI summary email preview (#13619, ADR-0049): read-only for ludy_tenant, language is 'vi' | 'en'.
export type MeetingsSummaryMailPreviewTable = Refine<
  G.MeetingsSummaryMailPreviewTable,
  { language: ColumnType<MeetingLanguage, never, never> }
>;

// Pre-meeting facts draft kept privately by one member for a synced calendar event, booking, or meeting (#4991 PM1).
export const MEETING_BRIEF_DRAFT_TARGET_KINDS = ['agenda', 'booking', 'meeting'] as const;
export type MeetingBriefDraftTargetKind = (typeof MEETING_BRIEF_DRAFT_TARGET_KINDS)[number];
export type MeetingsMeetingBriefDraftTable = Refine<
  G.MeetingsMeetingBriefDraftTable,
  { target_kind: ColumnType<MeetingBriefDraftTargetKind, MeetingBriefDraftTargetKind, never> }
>;

// The transcript of a meeting (#2578): a segment is a draft, the recorder's own copy, until the recorder publishes it.
export const TRANSCRIPT_STAGES = ['draft', 'published'] as const;
export type TranscriptStageValue = (typeof TRANSCRIPT_STAGES)[number];
// Whose transcription a line is (C2, #3174; C4, #3176): Ludy's own (or typed by the recorder), or the one Google Meet or Microsoft Teams wrote.
export const TRANSCRIPTION_MAKERS = ['ludy', 'google_meet', 'microsoft_teams', 'zoom', 'file'] as const;
export type TranscriptionMakerValue = (typeof TRANSCRIPTION_MAKERS)[number];

export type MeetingsTranscriptSegmentTable = Refine<
  G.MeetingsTranscriptSegmentTable,
  {
    stage: ColumnType<TranscriptStageValue, TranscriptStageValue | undefined, never>;
    source: ColumnType<TranscriptionMakerValue, TranscriptionMakerValue | undefined, never>;
  }
>;

// The summary and the action items of a meeting (#2580): a row is a draft, the recorder's own, until the recorder publishes it.
export const MEETING_RESULT_STAGES = ['draft', 'published'] as const;
export type MeetingResultStage = (typeof MEETING_RESULT_STAGES)[number];
export const MEETING_RESULT_FEATURES = ['manual', 'meetings.summary', 'meetings.live_notes'] as const;
export type MeetingResultFeature = (typeof MEETING_RESULT_FEATURES)[number];
export const ACTION_ITEM_STATUSES = ['suggested', 'accepted', 'dismissed'] as const;
export type ActionItemStatus = (typeof ACTION_ITEM_STATUSES)[number];

export type MeetingsMeetingResultTable = Refine<
  G.MeetingsMeetingResultTable,
  {
    feature: MeetingResultFeature;
    stage: Generated<MeetingResultStage>;
  }
>;

// The chapters (table of contents) of a meeting (#3844): a draft the recorder writes, published with the minutes.
export type MeetingsMeetingChapterTable = Refine<
  G.MeetingsMeetingChapterTable,
  {
    stage: Generated<MeetingResultStage>;
  }
>;

export const CALENDAR_AGENDA_RSVP_STATUSES = ['accepted', 'tentative', 'needs_action', 'declined'] as const;
export type CalendarAgendaRsvpStatus = (typeof CALENDAR_AGENDA_RSVP_STATUSES)[number];
export type MeetingsCalendarAgendaTable = Refine<
  G.MeetingsCalendarAgendaTable,
  {
    rsvp_status: Generated<CalendarAgendaRsvpStatus>;
  }
>;

// status, accepted_*, and dismissed_* are written only by ludy_meetings.action_item_accept / action_item_dismiss (the generated type keeps them NotGranted for update).
export type MeetingsActionItemTable = Refine<
  G.MeetingsActionItemTable,
  {
    stage: Generated<MeetingResultStage>;
    status: Generated<ActionItemStatus>;
  }
>;

// The machine translation of a meeting's summary (meetings integrations E1, #3184): what kind of text it translates, in which language, and which stage of the summary it was made from.
export const TRANSLATION_KINDS = ['summary', 'transcript'] as const;
export type TranslationKind = (typeof TRANSLATION_KINDS)[number];
export type MeetingsTranslationTable = Refine<
  G.MeetingsTranslationTable,
  {
    kind: TranslationKind;
    target_language: TranslationTargetLanguage;
    source_stage: MeetingResultStage;
  }
>;

// The recorder's published second-language version of a meeting's minutes (#4777): the language it is in (the targets of a translation).
export type MeetingsMinutesVersionTable = Refine<G.MeetingsMinutesVersionTable, { language: TranslationTargetLanguage }>;

// The org's channels for minutes (meetings integrations B4, #3168): which service the webhook belongs to, and how far one click's post got.
export const MEETING_CHAT_KINDS = ['slack', 'teams'] as const;
export type MeetingChatKind = (typeof MEETING_CHAT_KINDS)[number];
export const MEETING_CHAT_POST_STATES = ['queued', 'sent', 'failed', 'ambiguous', 'dropped'] as const;
export type MeetingChatPostState = (typeof MEETING_CHAT_POST_STATES)[number];
export type MeetingsChatChannelTable = Refine<G.MeetingsChatChannelTable, { kind: MeetingChatKind }>;
export type MeetingsChatPostTable = Refine<G.MeetingsChatPostTable, { state: Generated<MeetingChatPostState> }>;

// The capture session of a call (ADR-0055 slice 1, #4123; desktop kind added in slice 3, #4516; bot kind in #6080): which kind of client holds a capture, and why a finished one ended.
export const MEETING_CAPTURE_KINDS = ['extension', 'app', 'desktop', 'bot'] as const;
export type MeetingCaptureKind = (typeof MEETING_CAPTURE_KINDS)[number];
export const MEETING_CAPTURE_ENDED_REASONS = ['media', 'stopped', 'lost'] as const;
export type MeetingCaptureEndedReason = (typeof MEETING_CAPTURE_ENDED_REASONS)[number];
export type MeetingsCaptureSessionTable = Refine<
  G.MeetingsCaptureSessionTable,
  { kind: MeetingCaptureKind; ended_reason: MeetingCaptureEndedReason | null }
>;

// Projects that group kernel tasks (#2591, ADR-0048), custom board columns (#2605, ADR-0056), and private projects (#2604, ADR-0056).
export const PROJECT_STATUSES = ['active', 'on_hold', 'done', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export const PROJECT_VISIBILITIES = ['org', 'private'] as const;
export type ProjectVisibility = (typeof PROJECT_VISIBILITIES)[number];
export const PROJECT_BILLING_MODES = ['fixed_fee', 'time_and_materials', 'retainer'] as const;
export type ProjectBillingMode = (typeof PROJECT_BILLING_MODES)[number];
export const PROJECT_BUDGET_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type ProjectBudgetCurrency = (typeof PROJECT_BUDGET_CURRENCIES)[number];
export const PROJECT_RETAINER_CADENCES = ['monthly', 'quarterly'] as const;
export type ProjectRetainerCadence = (typeof PROJECT_RETAINER_CADENCES)[number];
export const PROJECT_RETAINER_ROLLOVER_MODES = ['none', 'carry_unused'] as const;
export type ProjectRetainerRolloverMode = (typeof PROJECT_RETAINER_ROLLOVER_MODES)[number];
export const PROJECT_COST_ALERT_TIERS = ['none', 'warning_80', 'over_100'] as const;
export type ProjectCostAlertTier = (typeof PROJECT_COST_ALERT_TIERS)[number];
export const PROJECT_EXPENSE_CATEGORIES = ['contractor', 'software', 'travel', 'ads', 'equipment', 'other'] as const;
export type ProjectExpenseCategory = (typeof PROJECT_EXPENSE_CATEGORIES)[number];
export const PROJECT_HANDOVER_PACK_KINDS = ['completion', 'retainer_end'] as const;
export type ProjectHandoverPackKind = (typeof PROJECT_HANDOVER_PACK_KINDS)[number];
export const PROJECT_HANDOVER_PACK_STATUSES = ['draft', 'approved', 'published_to_portal'] as const;
export type ProjectHandoverPackStatus = (typeof PROJECT_HANDOVER_PACK_STATUSES)[number];
export const PROJECT_HEALTH_STATUSES = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectHealthStatus = (typeof PROJECT_HEALTH_STATUSES)[number];
export const PROJECT_COLUMN_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review', 'done'] as const;
export type ProjectColumnStatus = (typeof PROJECT_COLUMN_STATUSES)[number];
export const PROJECT_COLUMN_COLORS = ['neutral', 'primary', 'warning', 'proposal', 'success', 'destructive'] as const;
export type ProjectColumnColor = (typeof PROJECT_COLUMN_COLORS)[number];

export const ROADMAP_ITEM_SOURCES = ['internal', 'public_submission'] as const;
export type RoadmapItemSource = (typeof ROADMAP_ITEM_SOURCES)[number];

export const ROADMAP_ITEM_MODERATION_STATUSES = ['pending', 'published', 'merged', 'archived'] as const;
export type RoadmapItemModerationStatus = (typeof ROADMAP_ITEM_MODERATION_STATUSES)[number];

export const ROADMAP_ITEM_STAGES = ['under_review', 'planned', 'in_progress', 'shipped'] as const;
export type RoadmapItemStage = (typeof ROADMAP_ITEM_STAGES)[number];

export type ProjectsProjectTable = Refine<
  G.ProjectsProjectTable,
  {
    status: Generated<ProjectStatus>;
    visibility: Generated<ProjectVisibility>;
    billing_mode: ProjectBillingMode | null;
    budget_currency: Generated<ProjectBudgetCurrency>;
    health_status: ProjectHealthStatus | null;
    cost_alert_tier: Generated<ProjectCostAlertTier>;
    retainer_cadence: ProjectRetainerCadence | null;
    retainer_fee_currency: Generated<ProjectBudgetCurrency>;
    retainer_rollover_mode: Generated<ProjectRetainerRolloverMode>;
  }
>;

export const PROJECT_EXPENSE_VOUCHER_HANDOFF_STATUSES = ['none', 'proposed', 'posted'] as const;
export type ProjectExpenseVoucherHandoffStatus = (typeof PROJECT_EXPENSE_VOUCHER_HANDOFF_STATUSES)[number];

export type ProjectsProjectExpenseTable = Refine<
  G.ProjectsProjectExpenseTable,
  {
    category: ProjectExpenseCategory;
    currency: Generated<ProjectBudgetCurrency>;
    voucher_handoff_status: Generated<ProjectExpenseVoucherHandoffStatus>;
  }
>;

export const PROJECT_TIME_APPROVAL_STATUSES = ['draft', 'submitted', 'approved'] as const;
export type ProjectTimeApprovalStatus = (typeof PROJECT_TIME_APPROVAL_STATUSES)[number];

export type ProjectsTimeEntryTable = Refine<
  G.ProjectsTimeEntryTable,
  {
    approval_status: Generated<ProjectTimeApprovalStatus>;
  }
>;

export const PROJECT_AUTOMATION_TRIGGER_EVENTS = [
  'task.created',
  'task.status_changed',
  'task.priority_changed',
  'task.subtasks_all_done',
  'github.pr_merged',
  'triage.received',
  'cycle.completed',
  'task.overdue',
  'task.due_soon',
  'custom_field.changed',
  'meeting.minutes_published',
  'meeting.action_item_overdue',
  'goal.health_changed',
  'cycle.started',
  'milestone.completed',
  'budget.threshold_crossed',
] as const;
export type ProjectAutomationTriggerEvent = (typeof PROJECT_AUTOMATION_TRIGGER_EVENTS)[number];

export const PROJECT_AUTOMATION_RUN_STATUSES = ['applied', 'deferred_locked', 'skipped', 'failed'] as const;
export type ProjectAutomationRunStatus = (typeof PROJECT_AUTOMATION_RUN_STATUSES)[number];

export const PROJECT_AUTOMATION_PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export type ProjectAutomationProposalStatus = (typeof PROJECT_AUTOMATION_PROPOSAL_STATUSES)[number];

export const PROJECT_AUTOMATION_PROPOSAL_ACTION_TYPES = [
  'send_portal_reply',
  'bulk_edit',
  'change_committed_due_date',
  'triage_suggest',
  'summarize_thread',
  'draft_subtasks',
  'draft_release_notes',
  'draft_portal_reply',
  'create_milestone_invoice_draft',
] as const;
export type ProjectAutomationProposalActionType = (typeof PROJECT_AUTOMATION_PROPOSAL_ACTION_TYPES)[number];

export type ProjectsProjectAutomationProposalTable = Refine<
  G.ProjectsProjectAutomationProposalTable,
  {
    action_type: ProjectAutomationProposalActionType;
    status: Generated<ProjectAutomationProposalStatus>;
  }
>;

export type ProjectsProjectAutomationRuleTable = Refine<
  G.ProjectsProjectAutomationRuleTable,
  {
    trigger_event: ProjectAutomationTriggerEvent;
  }
>;

export type ProjectsProjectAutomationRunTable = Refine<
  G.ProjectsProjectAutomationRunTable,
  {
    trigger_event: ProjectAutomationTriggerEvent;
    status: ProjectAutomationRunStatus;
  }
>;

export type ProjectsProjectColumnTable = Refine<
  G.ProjectsProjectColumnTable,
  {
    task_status: ProjectColumnStatus;
    color: Generated<ProjectColumnColor>;
  }
>;

export const PROJECT_CYCLE_STATUSES = ['upcoming', 'active', 'completed'] as const;
export type ProjectCycleStatus = (typeof PROJECT_CYCLE_STATUSES)[number];

export type ProjectsProjectCycleTable = Refine<
  G.ProjectsProjectCycleTable,
  {
    status: Generated<ProjectCycleStatus>;
  }
>;

export const PROJECT_CYCLE_HISTORY_LEFT_REASONS = ['reassigned', 'removed_from_project', 'carryover'] as const;
export type ProjectCycleHistoryLeftReason = (typeof PROJECT_CYCLE_HISTORY_LEFT_REASONS)[number];

export type ProjectsProjectCycleSnapshotTable = Refine<
  G.ProjectsProjectCycleSnapshotTable,
  {
    task_status: TaskStatus;
  }
>;

export type ProjectsProjectCycleTaskHistoryTable = Refine<
  G.ProjectsProjectCycleTaskHistoryTable,
  {
    left_reason: ProjectCycleHistoryLeftReason | null;
  }
>;

export const PORTAL_FEEDBACK_VERDICTS = ['approved', 'changes_requested', 'comment'] as const;
export type PortalFeedbackVerdict = (typeof PORTAL_FEEDBACK_VERDICTS)[number];

export const PORTAL_FEEDBACK_RESOLUTION_STATUSES = ['open', 'resolved'] as const;
export type PortalFeedbackResolutionStatus = (typeof PORTAL_FEEDBACK_RESOLUTION_STATUSES)[number];

export type ProjectsPortalFeedbackTable = Refine<
  G.ProjectsPortalFeedbackTable,
  {
    verdict: PortalFeedbackVerdict;
    resolution_status: Generated<PortalFeedbackResolutionStatus>;
  }
>;

export const PORTAL_CSAT_TARGET_KINDS = ['project', 'milestone', 'handover_pack'] as const;
export type PortalCsatTargetKind = (typeof PORTAL_CSAT_TARGET_KINDS)[number];

export const PORTAL_CSAT_RECOVERY_STATUSES = ['none', 'needs_recovery', 'acknowledged', 'resolved'] as const;
export type PortalCsatRecoveryStatus = (typeof PORTAL_CSAT_RECOVERY_STATUSES)[number];

export type ProjectsPortalCsatRatingTable = Refine<
  G.ProjectsPortalCsatRatingTable,
  {
    target_kind: PortalCsatTargetKind;
    recovery_status: Generated<PortalCsatRecoveryStatus>;
  }
>;

export const PORTAL_DOCUMENT_REQUEST_STATUSES = ['requested', 'uploaded', 'accepted', 'reupload_requested'] as const;
export type PortalDocumentRequestStatus = (typeof PORTAL_DOCUMENT_REQUEST_STATUSES)[number];

export type ProjectsPortalDocumentRequestTable = Refine<
  G.ProjectsPortalDocumentRequestTable,
  {
    status: Generated<PortalDocumentRequestStatus>;
  }
>;

export const PORTAL_NOTIFICATION_TARGET_KINDS = [
  'deliverable_approval',
  'change_order',
  'doc_request',
  'milestone_payment',
  'portal_update',
] as const;
export type PortalNotificationTargetKind = (typeof PORTAL_NOTIFICATION_TARGET_KINDS)[number];

export const PORTAL_NOTIFICATION_CHANNELS = ['email', 'zns', 'zalo_manual'] as const;
export type PortalNotificationChannel = (typeof PORTAL_NOTIFICATION_CHANNELS)[number];

export const PORTAL_NOTIFICATION_STATUSES = [
  'pending_approval',
  'queued',
  'claimed',
  'sent',
  'failed',
  'unknown',
  'suppressed',
  'dismissed',
] as const;
export type PortalNotificationStatus = (typeof PORTAL_NOTIFICATION_STATUSES)[number];

export const PORTAL_NOTIFICATION_SOURCES = ['manual', 'overdue_sweep'] as const;
export type PortalNotificationSource = (typeof PORTAL_NOTIFICATION_SOURCES)[number];

export const PORTAL_NOTIFICATION_CONSENT_SOURCES = ['portal_manual', 'crm_manual', 'zalo_share_info'] as const;
export type PortalNotificationConsentSource = (typeof PORTAL_NOTIFICATION_CONSENT_SOURCES)[number];

export type ProjectsPortalNotificationTable = Refine<
  G.ProjectsPortalNotificationTable,
  {
    target_kind: PortalNotificationTargetKind;
    channel: PortalNotificationChannel;
    status: Generated<PortalNotificationStatus>;
    source: Generated<PortalNotificationSource>;
    pdpl_consent_source: PortalNotificationConsentSource | null;
  }
>;

export const PROJECT_CHANGE_ORDER_STATUSES = [
  'draft',
  'sent',
  'approved',
  'declined',
  'applied',
  'cancelled',
] as const;
export type ProjectChangeOrderStatus = (typeof PROJECT_CHANGE_ORDER_STATUSES)[number];

export const PROJECT_CHANGE_ORDER_APPROVED_VIAS = ['portal', 'esign', 'internal'] as const;
export type ProjectChangeOrderApprovedVia = (typeof PROJECT_CHANGE_ORDER_APPROVED_VIAS)[number];

export type ProjectsProjectChangeOrderTable = Refine<
  G.ProjectsProjectChangeOrderTable,
  {
    status: Generated<ProjectChangeOrderStatus>;
    approved_via: ProjectChangeOrderApprovedVia | null;
  }
>;

export const PROJECT_WORK_ORDER_VENDOR_KINDS = ['person', 'company'] as const;
export type ProjectWorkOrderVendorKind = (typeof PROJECT_WORK_ORDER_VENDOR_KINDS)[number];

export const PROJECT_WORK_ORDER_VAT_RATES = ['KCT', '0%', '5%', '8%', '10%'] as const;
export type ProjectWorkOrderVatRate = (typeof PROJECT_WORK_ORDER_VAT_RATES)[number];

export const PROJECT_WORK_ORDER_STATUSES = [
  'draft',
  'sent',
  'submitted',
  'revision_requested',
  'accepted',
  'cancelled',
] as const;
export type ProjectWorkOrderStatus = (typeof PROJECT_WORK_ORDER_STATUSES)[number];

export const PROJECT_WORK_ORDER_PAYABLE_STATUSES = [
  'none',
  'proposal_pending',
  'manual_recorded',
] as const;
export type ProjectWorkOrderPayableStatus = (typeof PROJECT_WORK_ORDER_PAYABLE_STATUSES)[number];

export type ProjectsProjectWorkOrderTable = Refine<
  G.ProjectsProjectWorkOrderTable,
  {
    vendor_kind: Generated<ProjectWorkOrderVendorKind>;
    currency: Generated<ProjectBudgetCurrency>;
    vat_rate: Generated<ProjectWorkOrderVatRate>;
    status: Generated<ProjectWorkOrderStatus>;
    payable_status: Generated<ProjectWorkOrderPayableStatus>;
  }
>;

export const PROJECT_WORK_ORDER_SUBMISSION_DECISIONS = [
  'pending',
  'accepted',
  'revision_requested',
] as const;
export type ProjectWorkOrderSubmissionDecision = (typeof PROJECT_WORK_ORDER_SUBMISSION_DECISIONS)[number];

export type ProjectsProjectWorkOrderSubmissionTable = Refine<
  G.ProjectsProjectWorkOrderSubmissionTable,
  {
    decision: Generated<ProjectWorkOrderSubmissionDecision>;
  }
>;

export const PROJECT_WORK_ORDER_ATTACHMENT_CONTENT_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/zip',
] as const;
export type ProjectWorkOrderAttachmentContentType =
  (typeof PROJECT_WORK_ORDER_ATTACHMENT_CONTENT_TYPES)[number];

export type ProjectsProjectWorkOrderAttachmentTable = Refine<
  G.ProjectsProjectWorkOrderAttachmentTable,
  {
    content_type: ProjectWorkOrderAttachmentContentType;
  }
>;

export const PROJECT_CASH_ADVANCE_STATUSES = [
  'open',
  'partially_settled',
  'settled',
  'cancelled',
] as const;
export type ProjectCashAdvanceStatus = (typeof PROJECT_CASH_ADVANCE_STATUSES)[number];

export type ProjectsProjectCashAdvanceTable = Refine<
  G.ProjectsProjectCashAdvanceTable,
  {
    currency: Generated<ProjectBudgetCurrency>;
    status: Generated<ProjectCashAdvanceStatus>;
  }
>;

export const PROJECT_CASH_ADVANCE_SETTLEMENT_KINDS = [
  'expense_receipt',
  'cash_return',
] as const;
export type ProjectCashAdvanceSettlementKind =
  (typeof PROJECT_CASH_ADVANCE_SETTLEMENT_KINDS)[number];

export type ProjectsProjectCashAdvanceSettlementTable = Refine<
  G.ProjectsProjectCashAdvanceSettlementTable,
  {
    settlement_kind: ProjectCashAdvanceSettlementKind;
  }
>;

export const PROJECT_MATERIAL_ISSUE_SOURCE_KINDS = ['manual', 'finance_stock'] as const;
export type ProjectMaterialIssueSourceKind = (typeof PROJECT_MATERIAL_ISSUE_SOURCE_KINDS)[number];

export const PROJECT_MATERIAL_ISSUE_STATUSES = [
  'issued',
  'partially_returned',
  'fully_returned',
  'voided',
] as const;
export type ProjectMaterialIssueStatus = (typeof PROJECT_MATERIAL_ISSUE_STATUSES)[number];

export type ProjectsProjectMaterialIssueTable = Refine<
  G.ProjectsProjectMaterialIssueTable,
  {
    source_kind: Generated<ProjectMaterialIssueSourceKind>;
    currency: Generated<ProjectBudgetCurrency>;
    status: Generated<ProjectMaterialIssueStatus>;
  }
>;

export const PROJECT_MATERIAL_RETURN_KINDS = ['partial_return', 'full_return', 'void'] as const;
export type ProjectMaterialReturnKind = (typeof PROJECT_MATERIAL_RETURN_KINDS)[number];

export type ProjectsProjectMaterialReturnTable = Refine<
  G.ProjectsProjectMaterialReturnTable,
  {
    return_kind: Generated<ProjectMaterialReturnKind>;
  }
>;

export const PROJECT_BUDGET_LINE_CATEGORIES = [
  'materials',
  'subcontractor',
  'labor',
  'equipment',
  'travel',
  'software',
  'overhead',
  'other',
] as const;
export type ProjectBudgetLineCategory = (typeof PROJECT_BUDGET_LINE_CATEGORIES)[number];

export const PROJECT_BUDGET_LINE_SOURCE_KINDS = [
  'manual',
  'crm_quote',
  'change_order',
  'csv_import',
  'template',
] as const;
export type ProjectBudgetLineSourceKind = (typeof PROJECT_BUDGET_LINE_SOURCE_KINDS)[number];

export const PROJECT_BUDGET_LINE_STATUSES = ['active', 'locked', 'archived'] as const;
export type ProjectBudgetLineStatus = (typeof PROJECT_BUDGET_LINE_STATUSES)[number];

export type ProjectsProjectBudgetLineTable = Refine<
  G.ProjectsProjectBudgetLineTable,
  {
    category: ProjectBudgetLineCategory;
    currency: Generated<ProjectBudgetCurrency>;
    source_kind: Generated<ProjectBudgetLineSourceKind>;
    status: Generated<ProjectBudgetLineStatus>;
  }
>;

export const PROJECT_WARRANTY_RETENTION_STATUSES = [
  'none',
  'held',
  'release_proposed',
  'released',
  'forfeited',
] as const;
export type ProjectWarrantyRetentionStatus = (typeof PROJECT_WARRANTY_RETENTION_STATUSES)[number];

export const PROJECT_WARRANTY_MAINTENANCE_CADENCES = [
  'none',
  'monthly',
  'quarterly',
  'semi_annual',
  'annual',
] as const;
export type ProjectWarrantyMaintenanceCadence = (typeof PROJECT_WARRANTY_MAINTENANCE_CADENCES)[number];

export const PROJECT_WARRANTY_STATUSES = ['active', 'expired', 'closed', 'voided'] as const;
export type ProjectWarrantyStatus = (typeof PROJECT_WARRANTY_STATUSES)[number];

export type ProjectsProjectWarrantyTable = Refine<
  G.ProjectsProjectWarrantyTable,
  {
    retention_currency: Generated<ProjectBudgetCurrency>;
    retention_status: Generated<ProjectWarrantyRetentionStatus>;
    maintenance_cadence: Generated<ProjectWarrantyMaintenanceCadence>;
    status: Generated<ProjectWarrantyStatus>;
  }
>;

export const PROJECT_SNAG_SEVERITIES = ['critical', 'major', 'minor'] as const;
export type ProjectSnagSeverity = (typeof PROJECT_SNAG_SEVERITIES)[number];

export const PROJECT_SNAG_STATUSES = ['open', 'in_progress', 'fixed', 'verified', 'wont_fix'] as const;
export type ProjectSnagStatus = (typeof PROJECT_SNAG_STATUSES)[number];

export const PROJECT_SNAG_ORIGINS = ['internal', 'portal_defect'] as const;
export type ProjectSnagOrigin = (typeof PROJECT_SNAG_ORIGINS)[number];

export const PROJECT_SNAG_COVERAGE_VERDICTS = [
  'unassessed',
  'covered',
  'out_of_scope',
  'billable_change',
] as const;
export type ProjectSnagCoverageVerdict = (typeof PROJECT_SNAG_COVERAGE_VERDICTS)[number];

export const PROJECT_SNAG_PHOTO_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
] as const;
export type ProjectSnagPhotoContentType = (typeof PROJECT_SNAG_PHOTO_CONTENT_TYPES)[number];

export type ProjectsProjectSnagTable = Refine<
  G.ProjectsProjectSnagTable,
  {
    severity: Generated<ProjectSnagSeverity>;
    status: Generated<ProjectSnagStatus>;
    origin: Generated<ProjectSnagOrigin>;
    coverage_verdict: Generated<ProjectSnagCoverageVerdict>;
    photo_content_type: ProjectSnagPhotoContentType | null;
  }
>;

export const PROJECT_DELIVERABLE_PROOF_KINDS = [
  'design',
  'document',
  'video_frame',
  'cad',
  'other',
] as const;
export type ProjectDeliverableProofKind = (typeof PROJECT_DELIVERABLE_PROOF_KINDS)[number];

export const PROJECT_DELIVERABLE_PROOF_STATUSES = [
  'draft',
  'in_review',
  'changes_requested',
  'approved',
  'archived',
] as const;
export type ProjectDeliverableProofStatus = (typeof PROJECT_DELIVERABLE_PROOF_STATUSES)[number];

export const PROJECT_DELIVERABLE_PROOF_DECISIONS = ['approved', 'changes_requested'] as const;
export type ProjectDeliverableProofDecision = (typeof PROJECT_DELIVERABLE_PROOF_DECISIONS)[number];

export const PROJECT_DELIVERABLE_PROOF_DECIDED_VIAS = ['internal', 'portal'] as const;
export type ProjectDeliverableProofDecidedVia = (typeof PROJECT_DELIVERABLE_PROOF_DECIDED_VIAS)[number];

export const PROJECT_DELIVERABLE_PROOF_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
] as const;
export type ProjectDeliverableProofContentType = (typeof PROJECT_DELIVERABLE_PROOF_CONTENT_TYPES)[number];

export const PROJECT_DELIVERABLE_PROOF_PIN_AUTHOR_KINDS = ['member', 'client'] as const;
export type ProjectDeliverableProofPinAuthorKind =
  (typeof PROJECT_DELIVERABLE_PROOF_PIN_AUTHOR_KINDS)[number];

export const PROJECT_DELIVERABLE_PROOF_PIN_STATUSES = ['open', 'resolved'] as const;
export type ProjectDeliverableProofPinStatus = (typeof PROJECT_DELIVERABLE_PROOF_PIN_STATUSES)[number];

export type ProjectsProjectDeliverableProofTable = Refine<
  G.ProjectsProjectDeliverableProofTable,
  {
    deliverable_kind: Generated<ProjectDeliverableProofKind>;
    status: Generated<ProjectDeliverableProofStatus>;
    decision: ProjectDeliverableProofDecision | null;
    decided_via: ProjectDeliverableProofDecidedVia | null;
  }
>;

export type ProjectsProjectDeliverableProofRevisionTable = Refine<
  G.ProjectsProjectDeliverableProofRevisionTable,
  {
    content_type: ProjectDeliverableProofContentType;
  }
>;

export type ProjectsProjectDeliverableProofPinTable = Refine<
  G.ProjectsProjectDeliverableProofPinTable,
  {
    author_kind: ProjectDeliverableProofPinAuthorKind;
    status: Generated<ProjectDeliverableProofPinStatus>;
  }
>;

export const PROJECT_SITE_LOG_WEATHERS = ['sunny', 'cloudy', 'rainy', 'stormy', 'other'] as const;
export type ProjectSiteLogWeather = (typeof PROJECT_SITE_LOG_WEATHERS)[number];

export const PROJECT_SITE_LOG_STATUSES = ['draft', 'published'] as const;
export type ProjectSiteLogStatus = (typeof PROJECT_SITE_LOG_STATUSES)[number];

export const PROJECT_SITE_LOG_PHOTO_KINDS = ['before', 'after', 'progress', 'issue'] as const;
export type ProjectSiteLogPhotoKind = (typeof PROJECT_SITE_LOG_PHOTO_KINDS)[number];

export const PROJECT_SITE_LOG_PHOTO_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ProjectSiteLogPhotoContentType = (typeof PROJECT_SITE_LOG_PHOTO_CONTENT_TYPES)[number];

export type ProjectsProjectSiteLogTable = Refine<
  G.ProjectsProjectSiteLogTable,
  {
    weather: Generated<ProjectSiteLogWeather>;
    status: Generated<ProjectSiteLogStatus>;
  }
>;

export type ProjectsProjectSiteLogPhotoTable = Refine<
  G.ProjectsProjectSiteLogPhotoTable,
  {
    photo_kind: Generated<ProjectSiteLogPhotoKind>;
    content_type: ProjectSiteLogPhotoContentType;
  }
>;

export const PROJECT_SUBCONTRACT_CURRENCIES = ['VND', 'USD'] as const;
export type ProjectSubcontractCurrency = (typeof PROJECT_SUBCONTRACT_CURRENCIES)[number];

export const PROJECT_SUBCONTRACT_STATUSES = ['draft', 'active', 'completed', 'terminated'] as const;
export type ProjectSubcontractStatus = (typeof PROJECT_SUBCONTRACT_STATUSES)[number];

export const PROJECT_SUBCONTRACT_CERT_STATUSES = ['draft', 'submitted', 'approved', 'rejected'] as const;
export type ProjectSubcontractCertStatus = (typeof PROJECT_SUBCONTRACT_CERT_STATUSES)[number];

export type ProjectsProjectSubcontractTable = Refine<
  G.ProjectsProjectSubcontractTable,
  {
    currency: ProjectSubcontractCurrency;
    status: Generated<ProjectSubcontractStatus>;
  }
>;

export type ProjectsProjectSubcontractCertTable = Refine<
  G.ProjectsProjectSubcontractCertTable,
  {
    currency: ProjectSubcontractCurrency;
    status: Generated<ProjectSubcontractCertStatus>;
  }
>;

export const PROJECT_MATERIAL_RECEIPT_CURRENCIES = ['VND', 'USD'] as const;
export type ProjectMaterialReceiptCurrency = (typeof PROJECT_MATERIAL_RECEIPT_CURRENCIES)[number];

export const PROJECT_MATERIAL_RECEIPT_STATUSES = ['draft', 'submitted', 'approved', 'rejected'] as const;
export type ProjectMaterialReceiptStatus = (typeof PROJECT_MATERIAL_RECEIPT_STATUSES)[number];

export type ProjectsProjectMaterialReceiptTable = Refine<
  G.ProjectsProjectMaterialReceiptTable,
  {
    currency: Generated<ProjectMaterialReceiptCurrency>;
    status: Generated<ProjectMaterialReceiptStatus>;
  }
>;

export const PROJECT_PUNCH_ITEM_SEVERITIES = ['critical', 'major', 'minor'] as const;
export type ProjectPunchItemSeverity = (typeof PROJECT_PUNCH_ITEM_SEVERITIES)[number];

export const PROJECT_PUNCH_ITEM_STATUSES = [
  'open',
  'in_progress',
  'ready_for_verify',
  'verified',
  'waived',
] as const;
export type ProjectPunchItemStatus = (typeof PROJECT_PUNCH_ITEM_STATUSES)[number];

export type ProjectsProjectPunchItemsTable = Refine<
  G.ProjectsProjectPunchItemsTable,
  {
    severity: Generated<ProjectPunchItemSeverity>;
    status: Generated<ProjectPunchItemStatus>;
  }
>;

export const PROJECT_PUNCH_ITEM_PHOTO_KINDS = ['before', 'after', 'verification'] as const;
export type ProjectPunchItemPhotoKind = (typeof PROJECT_PUNCH_ITEM_PHOTO_KINDS)[number];

export const PROJECT_PUNCH_ITEM_PHOTO_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type ProjectPunchItemPhotoContentType =
  (typeof PROJECT_PUNCH_ITEM_PHOTO_CONTENT_TYPES)[number];

export type ProjectsProjectPunchItemPhotosTable = Refine<
  G.ProjectsProjectPunchItemPhotosTable,
  {
    kind: Generated<ProjectPunchItemPhotoKind>;
    content_type: ProjectPunchItemPhotoContentType | null;
  }
>;

export const PROJECT_HANDOVER_STATUSES = ['draft', 'ready', 'signed', 'voided'] as const;
export type ProjectHandoverStatus = (typeof PROJECT_HANDOVER_STATUSES)[number];

export type ProjectsProjectHandoversTable = Refine<
  G.ProjectsProjectHandoversTable,
  {
    status: Generated<ProjectHandoverStatus>;
  }
>;

export const PROJECT_EQUIPMENT_ASSET_CATEGORIES = [
  'machinery',
  'power_tool',
  'measuring',
  'vehicle',
  'scaffolding',
  'av_event',
  'other',
] as const;
export type ProjectEquipmentAssetCategory = (typeof PROJECT_EQUIPMENT_ASSET_CATEGORIES)[number];

export const PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS = ['owned', 'rented'] as const;
export type ProjectEquipmentAssetOwnershipKind =
  (typeof PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS)[number];

export const PROJECT_EQUIPMENT_ASSET_STATUSES = [
  'available',
  'checked_out',
  'maintenance',
  'retired',
] as const;
export type ProjectEquipmentAssetStatus = (typeof PROJECT_EQUIPMENT_ASSET_STATUSES)[number];

export type ProjectsProjectEquipmentAssetsTable = Refine<
  G.ProjectsProjectEquipmentAssetsTable,
  {
    category: Generated<ProjectEquipmentAssetCategory>;
    ownership_kind: Generated<ProjectEquipmentAssetOwnershipKind>;
    status: Generated<ProjectEquipmentAssetStatus>;
  }
>;

export const PROJECT_EQUIPMENT_CHECKOUT_STATUSES = [
  'checked_out',
  'returned',
  'lost_damaged',
  'cancelled',
] as const;
export type ProjectEquipmentCheckoutStatus =
  (typeof PROJECT_EQUIPMENT_CHECKOUT_STATUSES)[number];

export const PROJECT_EQUIPMENT_CONDITIONS = ['good', 'fair', 'damaged'] as const;
export type ProjectEquipmentCondition = (typeof PROJECT_EQUIPMENT_CONDITIONS)[number];

export type ProjectsProjectEquipmentCheckoutsTable = Refine<
  G.ProjectsProjectEquipmentCheckoutsTable,
  {
    status: Generated<ProjectEquipmentCheckoutStatus>;
    checkout_condition: Generated<ProjectEquipmentCondition>;
    return_condition: ProjectEquipmentCondition | null;
  }
>;

export const PROJECT_EQUIPMENT_PHOTO_KINDS = ['checkout', 'return', 'damage'] as const;
export type ProjectEquipmentPhotoKind = (typeof PROJECT_EQUIPMENT_PHOTO_KINDS)[number];

export const PROJECT_EQUIPMENT_PHOTO_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;
export type ProjectEquipmentPhotoMimeType =
  (typeof PROJECT_EQUIPMENT_PHOTO_MIME_TYPES)[number];

export type ProjectsProjectEquipmentPhotosTable = Refine<
  G.ProjectsProjectEquipmentPhotosTable,
  {
    kind: Generated<ProjectEquipmentPhotoKind>;
    mime_type: ProjectEquipmentPhotoMimeType;
  }
>;

export const PROJECT_DRAWING_DISCIPLINES = [
  'architectural',
  'structural',
  'mep',
  'interior',
  'civil',
  'shop_drawing',
  'other',
] as const;
export type ProjectDrawingDiscipline = (typeof PROJECT_DRAWING_DISCIPLINES)[number];

export const PROJECT_DRAWING_STATUSES = ['active', 'archived'] as const;
export type ProjectDrawingStatus = (typeof PROJECT_DRAWING_STATUSES)[number];

export type ProjectsProjectDrawingsTable = Refine<
  G.ProjectsProjectDrawingsTable,
  {
    discipline: Generated<ProjectDrawingDiscipline>;
    status: Generated<ProjectDrawingStatus>;
  }
>;

export const PROJECT_DRAWING_REVISION_STATUSES = [
  'draft',
  'in_review',
  'approved_ifc',
  'superseded',
] as const;
export type ProjectDrawingRevisionStatus = (typeof PROJECT_DRAWING_REVISION_STATUSES)[number];

export const PROJECT_DRAWING_REVISION_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type ProjectDrawingRevisionMimeType = (typeof PROJECT_DRAWING_REVISION_MIME_TYPES)[number];

export type ProjectsProjectDrawingRevisionsTable = Refine<
  G.ProjectsProjectDrawingRevisionsTable,
  {
    status: Generated<ProjectDrawingRevisionStatus>;
    mime_type: ProjectDrawingRevisionMimeType;
  }
>;

export const PROJECT_RFI_SUBMITTAL_KINDS = ['rfi', 'submittal'] as const;
export type ProjectRfiSubmittalKind = (typeof PROJECT_RFI_SUBMITTAL_KINDS)[number];

export const PROJECT_RFI_SUBMITTAL_DISCIPLINES = [
  'architectural',
  'structural',
  'mep',
  'interior',
  'civil',
  'landscape',
  'shop_drawing',
  'other',
] as const;
export type ProjectRfiSubmittalDiscipline = (typeof PROJECT_RFI_SUBMITTAL_DISCIPLINES)[number];

export const PROJECT_RFI_SUBMITTAL_BALL_IN_COURT = [
  'internal',
  'design',
  'consultant',
  'subcontractor',
  'client',
  'closed',
] as const;
export type ProjectRfiSubmittalBallInCourt = (typeof PROJECT_RFI_SUBMITTAL_BALL_IN_COURT)[number];

export const PROJECT_RFI_SUBMITTAL_STATUSES = [
  'draft',
  'open',
  'in_review',
  'answered',
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
  'closed',
  'void',
] as const;
export type ProjectRfiSubmittalStatus = (typeof PROJECT_RFI_SUBMITTAL_STATUSES)[number];

export const PROJECT_RFI_SUBMITTAL_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type ProjectRfiSubmittalPriority = (typeof PROJECT_RFI_SUBMITTAL_PRIORITIES)[number];

export const PROJECT_RFI_SUBMITTAL_COST_CURRENCIES = ['VND', 'USD', 'EUR', 'SGD', 'JPY'] as const;
export type ProjectRfiSubmittalCostCurrency = (typeof PROJECT_RFI_SUBMITTAL_COST_CURRENCIES)[number];

export type ProjectsProjectRfiSubmittalTable = Refine<
  G.ProjectsProjectRfiSubmittalTable,
  {
    kind: ProjectRfiSubmittalKind;
    discipline: Generated<ProjectRfiSubmittalDiscipline>;
    ball_in_court: Generated<ProjectRfiSubmittalBallInCourt>;
    status: Generated<ProjectRfiSubmittalStatus>;
    priority: Generated<ProjectRfiSubmittalPriority>;
    cost_impact_currency: ProjectRfiSubmittalCostCurrency | null;
  }
>;

export const PROJECT_RFI_SUBMITTAL_ENTRY_KINDS = [
  'question',
  'clarification',
  'response',
  'handoff',
  'internal_note',
  'portal_decision',
  'status_change',
] as const;
export type ProjectRfiSubmittalEntryKind = (typeof PROJECT_RFI_SUBMITTAL_ENTRY_KINDS)[number];

export const PROJECT_RFI_SUBMITTAL_DECISIONS = [
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
] as const;
export type ProjectRfiSubmittalDecision = (typeof PROJECT_RFI_SUBMITTAL_DECISIONS)[number];

export type ProjectsProjectRfiSubmittalEntryTable = Refine<
  G.ProjectsProjectRfiSubmittalEntryTable,
  {
    entry_kind: ColumnType<ProjectRfiSubmittalEntryKind, ProjectRfiSubmittalEntryKind, G.NotGranted>;
    from_ball_in_court: ColumnType<
      ProjectRfiSubmittalBallInCourt | null,
      ProjectRfiSubmittalBallInCourt | null,
      G.NotGranted
    >;
    to_ball_in_court: ColumnType<
      ProjectRfiSubmittalBallInCourt | null,
      ProjectRfiSubmittalBallInCourt | null,
      G.NotGranted
    >;
    decision: ColumnType<
      ProjectRfiSubmittalDecision | null,
      ProjectRfiSubmittalDecision | null,
      G.NotGranted
    >;
  }
>;

export const PORTAL_UPDATE_STATUSES = ['draft', 'published'] as const;
export type PortalUpdateStatus = (typeof PORTAL_UPDATE_STATUSES)[number];

export type ProjectsPortalUpdateTable = Refine<
  G.ProjectsPortalUpdateTable,
  {
    status: Generated<PortalUpdateStatus>;
  }
>;

export type ProjectsProjectHandoverPackTable = Refine<
  G.ProjectsProjectHandoverPackTable,
  {
    kind: ProjectHandoverPackKind;
    status: Generated<ProjectHandoverPackStatus>;
  }
>;

export const ROADMAP_ANNOUNCEMENT_STATUSES = ['draft', 'published'] as const;
export type RoadmapAnnouncementStatus = (typeof ROADMAP_ANNOUNCEMENT_STATUSES)[number];

export type ProjectsRoadmapAnnouncementTable = Refine<
  G.ProjectsRoadmapAnnouncementTable,
  {
    status: Generated<RoadmapAnnouncementStatus>;
  }
>;

export type ProjectsRoadmapItemTable = Refine<
  G.ProjectsRoadmapItemTable,
  {
    source: RoadmapItemSource;
    moderation_status: Generated<RoadmapItemModerationStatus>;
    stage: Generated<RoadmapItemStage>;
  }
>;

export const ROADMAP_SIGNAL_SOURCE_TYPES = ['crm.deal', 'kernel.conversation', 'meetings.meeting'] as const;
export type RoadmapSignalSourceType = (typeof ROADMAP_SIGNAL_SOURCE_TYPES)[number];

export type ProjectsRoadmapSignalTable = Refine<
  G.ProjectsRoadmapSignalTable,
  {
    source_type: RoadmapSignalSourceType;
  }
>;

export const PROJECT_TRIAGE_SOURCE_TYPES = ['roadmap.item', 'kernel.conversation', 'meetings.meeting', 'manual', 'projects.intake_form'] as const;
export type ProjectTriageSourceType = (typeof PROJECT_TRIAGE_SOURCE_TYPES)[number];

export const PROJECT_TRIAGE_SOURCE_CHANNELS = ['zalo', 'messenger', 'email', 'whatsapp', 'portal', 'manual', 'other'] as const;
export type ProjectTriageSourceChannel = (typeof PROJECT_TRIAGE_SOURCE_CHANNELS)[number];

export const PROJECT_TRIAGE_STATUSES = ['pending', 'snoozed', 'accepted', 'merged', 'declined'] as const;
export type ProjectTriageStatus = (typeof PROJECT_TRIAGE_STATUSES)[number];

export const PROJECT_TRIAGE_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type ProjectTriagePriority = (typeof PROJECT_TRIAGE_PRIORITIES)[number];

export const PROJECT_TASK_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type ProjectTaskPriority = (typeof PROJECT_TASK_PRIORITIES)[number];

export const PROJECT_TASK_ISSUE_TYPES = ['task', 'bug', 'feature', 'improvement'] as const;
export type ProjectTaskIssueType = (typeof PROJECT_TASK_ISSUE_TYPES)[number];

export const PROJECT_LABEL_COLOR_TOKENS = [
  'neutral',
  'primary',
  'warning',
  'proposal',
  'success',
  'destructive',
  'label-red',
  'label-orange',
  'label-yellow',
  'label-green',
  'label-teal',
  'label-blue',
  'label-purple',
  'label-pink',
] as const;
export type ProjectLabelColorToken = (typeof PROJECT_LABEL_COLOR_TOKENS)[number];

export const PROJECT_GOAL_STATUSES = ['draft', 'active', 'at_risk', 'achieved', 'archived'] as const;
export type ProjectGoalStatus = (typeof PROJECT_GOAL_STATUSES)[number];

export const PROJECT_GOAL_PROGRESS_MODES = ['auto_tasks', 'auto_milestones', 'auto_children', 'metric', 'manual'] as const;
export type ProjectGoalProgressMode = (typeof PROJECT_GOAL_PROGRESS_MODES)[number];

export const PROJECT_GOAL_HEALTHS = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectGoalHealth = (typeof PROJECT_GOAL_HEALTHS)[number];

export const PROJECT_GOAL_METRIC_TYPES = ['percent', 'number', 'currency'] as const;
export type ProjectGoalMetricType = (typeof PROJECT_GOAL_METRIC_TYPES)[number];

export const PROJECT_MILESTONE_STATUSES = ['open', 'completed', 'archived'] as const;
export type ProjectMilestoneStatus = (typeof PROJECT_MILESTONE_STATUSES)[number];

export const PROJECT_MILESTONE_BILLING_STATUSES = [
  'none',
  'ready_for_acceptance',
  'acceptance_sent',
  'accepted',
  'invoice_proposed',
  'invoiced',
  'partially_collected',
  'collected',
] as const;
export type ProjectMilestoneBillingStatus = (typeof PROJECT_MILESTONE_BILLING_STATUSES)[number];

export const PROJECT_SAVED_VIEW_MODES = ['board', 'list', 'table', 'calendar', 'timeline', 'analytics'] as const;
export type ProjectSavedViewMode = (typeof PROJECT_SAVED_VIEW_MODES)[number];

export const PROJECT_CUSTOM_FIELD_TYPES = [
  'text',
  'number',
  'money',
  'date',
  'select',
  'multi_select',
  'url',
  'checkbox',
] as const;
export type ProjectCustomFieldType = (typeof PROJECT_CUSTOM_FIELD_TYPES)[number];

export const PROJECT_META_FIELD_TYPES = ['text', 'number', 'money', 'date', 'select'] as const;
export type ProjectMetaFieldType = (typeof PROJECT_META_FIELD_TYPES)[number];

export const PROJECT_COMMS_THREAD_STATUSES = ['open', 'resolved'] as const;
export type ProjectCommsThreadStatus = (typeof PROJECT_COMMS_THREAD_STATUSES)[number];

export const SOP_PLAYBOOK_CADENCES = ['manual', 'weekly', 'monthly', 'quarterly', 'onboarding', 'month_end'] as const;
export type SopPlaybookCadence = (typeof SOP_PLAYBOOK_CADENCES)[number];

export const SOP_PLAYBOOK_RUN_STATUSES = ['running', 'completed', 'cancelled'] as const;
export type SopPlaybookRunStatus = (typeof SOP_PLAYBOOK_RUN_STATUSES)[number];

export type ProjectsSopPlaybookTable = Refine<
  G.ProjectsSopPlaybookTable,
  {
    cadence: Generated<SopPlaybookCadence>;
  }
>;

export type ProjectsSopPlaybookRunTable = Refine<
  G.ProjectsSopPlaybookRunTable,
  {
    status: Generated<SopPlaybookRunStatus>;
  }
>;

export type ProjectsProjectCommsThreadTable = Refine<
  G.ProjectsProjectCommsThreadTable,
  {
    status: Generated<ProjectCommsThreadStatus>;
  }
>;

export type ProjectsProjectCustomFieldTable = Refine<
  G.ProjectsProjectCustomFieldTable,
  {
    field_type: ColumnType<ProjectCustomFieldType, ProjectCustomFieldType, G.NotGranted>;
  }
>;

export type ProjectsProjectMetaFieldTable = Refine<
  G.ProjectsProjectMetaFieldTable,
  {
    field_type: ColumnType<ProjectMetaFieldType, ProjectMetaFieldType, G.NotGranted>;
  }
>;

export type ProjectsProjectGoalTable = Refine<
  G.ProjectsProjectGoalTable,
  {
    status: Generated<ProjectGoalStatus>;
    progress_mode: Generated<ProjectGoalProgressMode>;
    health: Generated<ProjectGoalHealth>;
    metric_type: Generated<ProjectGoalMetricType>;
  }
>;

export type ProjectsProjectLabelTable = Refine<
  G.ProjectsProjectLabelTable,
  {
    color_token: Generated<ProjectLabelColorToken>;
  }
>;

export type ProjectsProjectSavedViewTable = Refine<
  G.ProjectsProjectSavedViewTable,
  {
    view_mode: Generated<ProjectSavedViewMode>;
  }
>;

export type ProjectsProjectIssueTemplateTable = Refine<
  G.ProjectsProjectIssueTemplateTable,
  {
    issue_type: Generated<ProjectTaskIssueType>;
    default_priority: Generated<ProjectTaskPriority>;
  }
>;

export type ProjectsProjectMilestoneTable = Refine<
  G.ProjectsProjectMilestoneTable,
  {
    status: Generated<ProjectMilestoneStatus>;
    billing_currency: Generated<ProjectBudgetCurrency>;
    billing_status: Generated<ProjectMilestoneBillingStatus>;
  }
>;

export type ProjectsProjectTaskTable = Refine<
  G.ProjectsProjectTaskTable,
  {
    priority: Generated<ProjectTaskPriority>;
    issue_type: Generated<ProjectTaskIssueType>;
  }
>;

export type ProjectsProjectTriageItemTable = Refine<
  G.ProjectsProjectTriageItemTable,
  {
    source_type: ProjectTriageSourceType;
    source_channel: Generated<ProjectTriageSourceChannel>;
    status: Generated<ProjectTriageStatus>;
    priority: Generated<ProjectTriagePriority>;
  }
>;

export const GIT_PROVIDERS = ['github', 'gitlab', 'bitbucket'] as const;
export type GitProvider = (typeof GIT_PROVIDERS)[number];
export const GITHUB_TASK_LINK_KINDS = ['issue', 'pull_request'] as const;
export type GithubTaskLinkKind = (typeof GITHUB_TASK_LINK_KINDS)[number];
export const GITHUB_EXTERNAL_STATES = ['open', 'closed', 'merged', 'draft'] as const;
export type GithubExternalState = (typeof GITHUB_EXTERNAL_STATES)[number];
export const GITHUB_OUTBOUND_STATES = ['open', 'closed'] as const;
export type GithubOutboundState = (typeof GITHUB_OUTBOUND_STATES)[number];
export const GITHUB_LINK_SOURCES = ['manual', 'mention', 'branch'] as const;
export type GithubLinkSource = (typeof GITHUB_LINK_SOURCES)[number];
export const GITHUB_REVIEW_STATES = ['pending', 'approved', 'changes_requested', 'commented'] as const;
export type GithubReviewState = (typeof GITHUB_REVIEW_STATES)[number];
export const GITHUB_CI_STATES = ['pending', 'success', 'failure', 'neutral'] as const;
export type GithubCiState = (typeof GITHUB_CI_STATES)[number];
export type ProjectsGithubProjectBindingTable = Refine<
  G.ProjectsGithubProjectBindingTable,
  {
    provider: ColumnType<GitProvider, GitProvider | undefined, GitProvider>;
  }
>;
export type ProjectsGithubProjectRepoTable = Refine<
  G.ProjectsGithubProjectRepoTable,
  {
    provider: ColumnType<GitProvider, GitProvider | undefined, GitProvider>;
  }
>;
export type ProjectsGithubTaskLinkTable = Refine<
  G.ProjectsGithubTaskLinkTable,
  {
    provider: ColumnType<GitProvider, GitProvider | undefined, GitProvider>;
    kind: GithubTaskLinkKind;
    external_state: GithubExternalState;
    last_outbound_state: GithubOutboundState | null;
    link_source: GithubLinkSource;
    review_state: GithubReviewState | null;
    ci_state: GithubCiState | null;
  }
>;

// Electronic signatures (Sign, #3323): envelope workflow, signers, fields, AI analysis, and hash-chained events.
export const SIGN_ENVELOPE_STATUSES = ['draft', 'sent', 'in_progress', 'completed', 'declined', 'voided', 'expired'] as const;
export type SignEnvelopeStatus = (typeof SIGN_ENVELOPE_STATUSES)[number];
export const SIGN_ROUTING_MODES = ['parallel', 'sequential'] as const;
export type SignRoutingMode = (typeof SIGN_ROUTING_MODES)[number];
export const SIGN_SOURCE_KINDS = [
  'standalone',
  'crm_quote',
  'crm_order',
  'hr_contract',
  'project_acceptance',
  'meeting_minutes',
  'external_archived',
] as const;
export type SignSourceKind = (typeof SIGN_SOURCE_KINDS)[number];
export const SIGN_RELATIONSHIP_KINDS = ['renewal', 'addendum', 'termination', 'revision'] as const;
export type SignRelationshipKind = (typeof SIGN_RELATIONSHIP_KINDS)[number];
export const SIGN_INSPECT_STATUSES = ['pending', 'passed', 'failed'] as const;
export type SignInspectStatus = (typeof SIGN_INSPECT_STATUSES)[number];
export const SIGN_PACKET_ROLES = ['contract', 'intro_deck', 'appendix'] as const;
export type SignPacketRole = (typeof SIGN_PACKET_ROLES)[number];
export const SIGN_SEAL_STATUSES = ['pending', 'sealed', 'failed'] as const;
export type SignSealStatus = (typeof SIGN_SEAL_STATUSES)[number];
export const SIGN_SIGNER_ROLES = ['signer', 'approver', 'cc'] as const;
export type SignSignerRole = (typeof SIGN_SIGNER_ROLES)[number];
export const SIGN_DELIVERY_MODES = ['link', 'email'] as const;
export type SignDeliveryMode = (typeof SIGN_DELIVERY_MODES)[number];
export const SIGN_BULK_SEND_SOURCE_KINDS = ['csv', 'xlsx', 'crm', 'manual'] as const;
export type SignBulkSendSourceKind = (typeof SIGN_BULK_SEND_SOURCE_KINDS)[number];
export const SIGN_BULK_SEND_STATUSES = ['queued', 'processing', 'completed', 'partial_failure', 'failed', 'cancelled'] as const;
export type SignBulkSendStatus = (typeof SIGN_BULK_SEND_STATUSES)[number];
export const SIGN_BULK_SEND_RECIPIENT_STATUSES = ['queued', 'merging', 'sent', 'failed', 'cancelled'] as const;
export type SignBulkSendRecipientStatus = (typeof SIGN_BULK_SEND_RECIPIENT_STATUSES)[number];
export const SIGN_SIGNER_STATUSES = ['waiting', 'pending', 'viewed', 'signed', 'declined', 'voided', 'expired'] as const;
export type SignSignerStatus = (typeof SIGN_SIGNER_STATUSES)[number];
export const SIGN_SIGNATURE_KINDS = ['draw', 'type'] as const;
export type SignSignatureKind = (typeof SIGN_SIGNATURE_KINDS)[number];
export const SIGN_FIELD_TYPES = [
  'signature',
  'initials',
  'stamp',
  'date',
  'text',
  'number',
  'formula',
  'checkbox',
  'dropdown',
  'radio',
  'attachment',
  'pricing_table',
  'image',
] as const;
export type SignFieldType = (typeof SIGN_FIELD_TYPES)[number];
export const SIGN_ATTACHMENT_CONTENT_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export type SignAttachmentContentType = (typeof SIGN_ATTACHMENT_CONTENT_TYPES)[number];
export const SIGN_MEMBER_SIGNATURE_KINDS = ['signature', 'initials'] as const;
export type SignMemberSignatureKind = (typeof SIGN_MEMBER_SIGNATURE_KINDS)[number];
export const SIGN_ORG_STAMP_KINDS = ['company', 'title', 'custom'] as const;
export type SignOrgStampKind = (typeof SIGN_ORG_STAMP_KINDS)[number];
export const SIGN_ORG_STAMP_STATUSES = ['active', 'archived'] as const;
export type SignOrgStampStatus = (typeof SIGN_ORG_STAMP_STATUSES)[number];
export const SIGN_AI_ANALYSIS_STATUSES = ['pending', 'completed', 'failed'] as const;
export type SignAiAnalysisStatus = (typeof SIGN_AI_ANALYSIS_STATUSES)[number];
export const SIGN_ACTOR_TYPES = ['user', 'signer', 'system', 'ai'] as const;
export type SignActorType = (typeof SIGN_ACTOR_TYPES)[number];
export const SIGN_EVENT_TYPES = [
  'envelope_created',
  'document_added',
  'document_removed',
  'documents_reordered',
  'document_inspected',
  'document_inspect_failed',
  'envelope_updated',
  'envelope_shared_summary_updated',
  'signer_added',
  'signer_removed',
  'signers_reordered',
  'fields_set',
  'envelope_sent',
  'link_created',
  'in_person_session_started',
  'signer_reminded',
  'signer_pre_expiry_reminded',
  'signer_auto_reminded',
  'reminder_schedule_updated',
  'signer_corrected',
  'signer_delegated',
  'signer_viewed',
  'signer_otp_verified',
  'signer_passcode_verified',
  'signer_passcode_failed',
  'attachment_uploaded',
  'comment_added',
  'comment_replied',
  'comment_resolved',
  'revision_created',
  'deposit_notice_recorded',
  'signer_signed',
  'in_person_signed',
  'signer_declined',
  'envelope_decline_acknowledged',
  'envelope_completed',
  'envelope_voided',
  'envelope_expired',
  'envelope_sealed',
  'envelope_seal_failed',
  'ca_requested',
  'ca_completed',
  'ca_failed',
] as const;
export type SignEventType = (typeof SIGN_EVENT_TYPES)[number];
export const SIGN_TEMPLATE_STATUSES = ['draft', 'active', 'archived'] as const;
export type SignTemplateStatus = (typeof SIGN_TEMPLATE_STATUSES)[number];
export const SIGN_CA_PROVIDERS = ['sandbox', 'vnpt_smartca', 'viettel_mysign', 'misa_wesign'] as const;
export type SignCaProvider = (typeof SIGN_CA_PROVIDERS)[number];
export const SIGN_CA_CONNECTION_STATUSES = ['active', 'disabled'] as const;
export type SignCaConnectionStatus = (typeof SIGN_CA_CONNECTION_STATUSES)[number];
export const SIGN_CA_TEST_STATES = [
  'works',
  'wrong_credentials',
  'api_not_enabled',
  'ip_not_allowed',
  'unreachable',
  'signing_needs_person',
  'usb_token_unsupported',
] as const;
export type SignCaTestState = (typeof SIGN_CA_TEST_STATES)[number];
export const SIGN_CA_REQUEST_STATUSES = ['pending', 'signed', 'rejected', 'expired', 'failed'] as const;
export type SignCaRequestStatus = (typeof SIGN_CA_REQUEST_STATUSES)[number];
export const SIGN_CA_RETRY_SAFETIES = ['reconcile_only'] as const;
export type SignCaRetrySafety = (typeof SIGN_CA_RETRY_SAFETIES)[number];
export const SIGN_CA_SUBFILTERS = ['ETSI.CAdES.detached', 'adbe.pkcs7.detached'] as const;
export type SignCaSubFilter = (typeof SIGN_CA_SUBFILTERS)[number];
export const SIGN_OBLIGATION_STATUSES = ['proposed', 'confirmed', 'dismissed'] as const;
export type SignObligationStatus = (typeof SIGN_OBLIGATION_STATUSES)[number];
export const SIGN_PLAYBOOK_SEVERITIES = ['info', 'warn', 'critical'] as const;
export type SignPlaybookSeverity = (typeof SIGN_PLAYBOOK_SEVERITIES)[number];
export const SIGN_PLAYBOOK_MODES = ['ai', 'deterministic', 'manual'] as const;
export type SignPlaybookMode = (typeof SIGN_PLAYBOOK_MODES)[number];
export const SIGN_KYC_CHECK_STATUSES = ['pending', 'matched', 'mismatch', 'needs_review'] as const;
export type SignKycCheckStatus = (typeof SIGN_KYC_CHECK_STATUSES)[number];
export const SIGN_KYC_CHECK_MODES = ['deterministic', 'ai', 'manual'] as const;
export type SignKycCheckMode = (typeof SIGN_KYC_CHECK_MODES)[number];
export const SIGN_DEPOSIT_CURRENCIES = ['VND'] as const;
export type SignDepositCurrency = (typeof SIGN_DEPOSIT_CURRENCIES)[number];
export const SIGN_COMMENT_AUTHOR_TYPES = ['signer', 'member'] as const;
export type SignCommentAuthorType = (typeof SIGN_COMMENT_AUTHOR_TYPES)[number];
export const SIGN_COMMENT_STATUSES = ['open', 'answered', 'resolved'] as const;
export type SignCommentStatus = (typeof SIGN_COMMENT_STATUSES)[number];

export const SIGN_CHANGE_REQUEST_STATUSES = ['open', 'addressed', 'dismissed'] as const;
export type SignChangeRequestStatus = (typeof SIGN_CHANGE_REQUEST_STATUSES)[number];

export interface SignEnvelopeChangeRequestTable extends Omit<G.SignEnvelopeChangeRequestTable, 'status'> {
  status: Generated<SignChangeRequestStatus>;
}

export const SIGN_POST_SEAL_CONTRACT_DIRECTIONS = ['revenue', 'expense', 'internal'] as const;
export type SignPostSealContractDirection = (typeof SIGN_POST_SEAL_CONTRACT_DIRECTIONS)[number];

export const SIGN_POST_SEAL_OPS_STATUSES = ['pending', 'completed', 'skipped'] as const;
export type SignPostSealOpsStatus = (typeof SIGN_POST_SEAL_OPS_STATUSES)[number];

export interface SignEnvelopePostSealStateTable
  extends Omit<G.SignEnvelopePostSealStateTable, 'contract_direction' | 'ops_status'> {
  contract_direction: Generated<SignPostSealContractDirection>;
  ops_status: Generated<SignPostSealOpsStatus>;
}
export const SIGN_DEPOSIT_AMOUNT_MODES = ['fixed', 'formula'] as const;
export type SignDepositAmountMode = (typeof SIGN_DEPOSIT_AMOUNT_MODES)[number];
export const SIGN_APPROVAL_MODES = ['sequential', 'all', 'any'] as const;
export type SignApprovalMode = (typeof SIGN_APPROVAL_MODES)[number];
export const SIGN_APPROVAL_STATUSES = ['none', 'pending', 'approved', 'changes_requested'] as const;
export type SignApprovalStatus = (typeof SIGN_APPROVAL_STATUSES)[number];
export const SIGN_APPROVAL_STEP_STATUSES = [
  'configured',
  'waiting',
  'pending',
  'approved',
  'changes_requested',
  'skipped',
  'withdrawn',
] as const;
export type SignApprovalStepStatus = (typeof SIGN_APPROVAL_STEP_STATUSES)[number];

export type SignEnvelopeTable = Refine<
  G.SignEnvelopeTable,
  {
    status: Generated<SignEnvelopeStatus>;
    routing_mode: Generated<SignRoutingMode>;
    source_kind: Generated<SignSourceKind>;
    inspect_status: Generated<SignInspectStatus>;
    seal_status: SignSealStatus | null;
    relationship_kind: SignRelationshipKind | null;
    approval_mode: Generated<SignApprovalMode>;
    approval_status: Generated<SignApprovalStatus>;
  }
>;

export const SIGN_CLAUSE_SNIPPET_CATEGORIES = [
  'payment',
  'penalty',
  'confidentiality',
  'termination',
  'warranty',
  'dispute',
  'custom',
] as const;
export type SignClauseSnippetCategory = (typeof SIGN_CLAUSE_SNIPPET_CATEGORIES)[number];

export type SignClauseSnippetTable = Refine<
  G.SignClauseSnippetTable,
  {
    category: SignClauseSnippetCategory;
  }
>;

export const SIGN_FOLDER_COLORS = ['slate', 'violet', 'blue', 'emerald', 'amber', 'rose'] as const;
export type SignFolderColor = (typeof SIGN_FOLDER_COLORS)[number];

export type SignFolderTable = Refine<
  G.SignFolderTable,
  {
    color: SignFolderColor | null;
  }
>;

export type SignEnvelopeApprovalStepTable = Refine<
  G.SignEnvelopeApprovalStepTable,
  {
    status: SignApprovalStepStatus;
  }
>;

export type SignBulkSendTable = Refine<
  G.SignBulkSendTable,
  {
    delivery_mode: SignDeliveryMode;
    source_kind: Generated<SignBulkSendSourceKind>;
    status: Generated<SignBulkSendStatus>;
  }
>;

export type SignBulkSendRecipientTable = Refine<
  G.SignBulkSendRecipientTable,
  {
    status: Generated<SignBulkSendRecipientStatus>;
  }
>;

export type SignEnvelopeDocumentTable = Refine<
  G.SignEnvelopeDocumentTable,
  {
    inspect_status: Generated<SignInspectStatus>;
    packet_role: Generated<SignPacketRole>;
  }
>;

export type SignSignerTable = Refine<
  G.SignSignerTable,
  {
    signer_role: Generated<SignSignerRole>;
    delivery_mode: Generated<SignDeliveryMode>;
    status: Generated<SignSignerStatus>;
    signature_kind: SignSignatureKind | null;
  }
>;

export type SignFieldTable = Refine<
  G.SignFieldTable,
  {
    field_type: SignFieldType;
    attachment_content_type: SignAttachmentContentType | null;
  }
>;
export type SignAiAnalysisTable = Refine<G.SignAiAnalysisTable, { status: Generated<SignAiAnalysisStatus> }>;
export type SignSigningEventTable = Refine<G.SignSigningEventTable, { actor_type: SignActorType }>;
export type SignTemplateTable = Refine<
  G.SignTemplateTable,
  {
    routing_mode: Generated<SignRoutingMode>;
    inspect_status: Generated<SignInspectStatus>;
    status: Generated<SignTemplateStatus>;
    approval_mode: Generated<SignApprovalMode>;
  }
>;
export type SignTemplateApproverTable = G.SignTemplateApproverTable;
export type SignTemplateDocumentTable = Refine<
  G.SignTemplateDocumentTable,
  { inspect_status: Generated<SignInspectStatus> }
>;
export type SignTemplateRoleTable = Refine<
  G.SignTemplateRoleTable,
  {
    signer_role: Generated<SignSignerRole>;
    delivery_mode: Generated<SignDeliveryMode>;
  }
>;
export type SignTemplateFieldTable = Refine<G.SignTemplateFieldTable, { field_type: SignFieldType }>;
export type SignCaSigningRequestTable = Refine<
  G.SignCaSigningRequestTable,
  {
    provider: SignCaProvider;
    status: Generated<SignCaRequestStatus>;
    retry_safety: Generated<SignCaRetrySafety>;
    sub_filter: SignCaSubFilter | null;
  }
>;
export const SIGN_ANCHOR_PROVIDER_KINDS = ['none', 'opentimestamps', 'rfc3161_tsa', 'evm_json_rpc', 'custom'] as const;
export type SignAnchorProviderKind = (typeof SIGN_ANCHOR_PROVIDER_KINDS)[number];
export const SIGN_ANCHOR_STATUSES = ['pending', 'anchored', 'failed', 'skipped'] as const;
export type SignAnchorStatus = (typeof SIGN_ANCHOR_STATUSES)[number];

export const SIGN_MESSAGING_CHANNELS = ['zns', 'sms'] as const;
export type SignMessagingChannel = (typeof SIGN_MESSAGING_CHANNELS)[number];

export const SIGN_MESSAGING_KINDS = ['otp', 'invite', 'reminder'] as const;
export type SignMessagingKind = (typeof SIGN_MESSAGING_KINDS)[number];

export const SIGN_MESSAGING_STATUSES = ['queued', 'claimed', 'sent', 'failed', 'unknown'] as const;
export type SignMessagingStatus = (typeof SIGN_MESSAGING_STATUSES)[number];

export const SIGN_SEAL_MODES = ['self_signed', 'pkcs12', 'csc'] as const;
export type SignSealMode = (typeof SIGN_SEAL_MODES)[number];

export type SignOrgSealConfigTable = Refine<
  G.SignOrgSealConfigTable,
  {
    mode: Generated<SignSealMode>;
  }
>;

export type SignMessagingDeliveryTable = Refine<
  G.SignMessagingDeliveryTable,
  {
    channel: SignMessagingChannel;
    kind: SignMessagingKind;
    status: Generated<SignMessagingStatus>;
  }
>;

export type SignEnvelopeAnchorReceiptTable = Refine<
  G.SignEnvelopeAnchorReceiptTable,
  {
    provider_kind: SignAnchorProviderKind;
    status: Generated<SignAnchorStatus>;
  }
>;

export const SIGN_INSTALLMENT_STATUSES = ['pending', 'paid', 'waived'] as const;
export type SignInstallmentStatus = (typeof SIGN_INSTALLMENT_STATUSES)[number];

export type SignEnvelopeInstallmentTable = Refine<
  G.SignEnvelopeInstallmentTable,
  {
    currency: Generated<SignDepositCurrency>;
    status: Generated<SignInstallmentStatus>;
  }
>;

export type SignEnvelopeDepositTable = Refine<
  G.SignEnvelopeDepositTable,
  { currency: Generated<SignDepositCurrency>; amount_mode: Generated<SignDepositAmountMode> }
>;
export type SignEnvelopeCommentTable = Refine<
  G.SignEnvelopeCommentTable,
  {
    author_type: SignCommentAuthorType;
    status: Generated<SignCommentStatus>;
  }
>;
export type SignEnvelopeObligationTable = Refine<
  G.SignEnvelopeObligationTable,
  { status: Generated<SignObligationStatus> }
>;
export type SignEnvelopePageTextTable = G.SignEnvelopePageTextTable;
export type SignKycCheckTable = Refine<
  G.SignKycCheckTable,
  {
    status: Generated<SignKycCheckStatus>;
    mode: SignKycCheckMode;
  }
>;
export type SignMemberSignatureTable = Refine<
  G.SignMemberSignatureTable,
  {
    kind: SignMemberSignatureKind;
    signature_kind: SignSignatureKind;
  }
>;
export type SignOrgStampTable = Refine<
  G.SignOrgStampTable,
  {
    stamp_kind: Generated<SignOrgStampKind>;
    status: Generated<SignOrgStampStatus>;
  }
>;
export type SignPlaybookCheckTable = Refine<
  G.SignPlaybookCheckTable,
  {
    mode: Generated<SignPlaybookMode>;
  }
>;
export type SignPlaybookRuleTable = Refine<
  G.SignPlaybookRuleTable,
  {
    severity: Generated<SignPlaybookSeverity>;
  }
>;

// Analytics V1 Wave 1 Slice 1 (#9060, docs/plan/analytics-v1.md): CHECK-constraint unions for ludy_analytics.
export const ANALYTICS_DATA_SOURCE_KINDS = [
  'ludy_internal',
  'ga4',
  'appsflyer',
  'unity_analytics',
  'ads',
  'app_store',
  'google_play',
  'bigquery',
  'postgres',
  'clickhouse',
  'webhook',
  'csv',
] as const;
export type AnalyticsDataSourceKind = (typeof ANALYTICS_DATA_SOURCE_KINDS)[number];
export const ANALYTICS_DATA_SOURCE_LAYERS = ['rollup', 'live_query', 'fallback'] as const;
export type AnalyticsDataSourceLayer = (typeof ANALYTICS_DATA_SOURCE_LAYERS)[number];
export const ANALYTICS_DATA_SOURCE_STATUSES = ['active', 'paused', 'error', 'disconnected'] as const;
export type AnalyticsDataSourceStatus = (typeof ANALYTICS_DATA_SOURCE_STATUSES)[number];
export const ANALYTICS_REFRESH_CADENCES = ['daily', 'hourly'] as const;
export type AnalyticsRefreshCadence = (typeof ANALYTICS_REFRESH_CADENCES)[number];
export const ANALYTICS_CHART_TYPES = ['line', 'bar', 'area', 'funnel', 'cohort', 'kpi', 'table'] as const;
export type AnalyticsChartType = (typeof ANALYTICS_CHART_TYPES)[number];
export const ANALYTICS_ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type AnalyticsAlertSeverity = (typeof ANALYTICS_ALERT_SEVERITIES)[number];

export type AnalyticsDataSourceTable = Refine<
  G.AnalyticsDataSourceTable,
  {
    kind: AnalyticsDataSourceKind;
    layer: AnalyticsDataSourceLayer;
    status: Generated<AnalyticsDataSourceStatus>;
    refresh_cadence: Generated<AnalyticsRefreshCadence>;
  }
>;
export type AnalyticsSavedViewTable = Refine<
  G.AnalyticsSavedViewTable,
  {
    chart_type: Generated<AnalyticsChartType>;
  }
>;
export type AnalyticsAnomalyAlertTable = Refine<
  G.AnalyticsAnomalyAlertTable,
  {
    severity: Generated<AnalyticsAlertSeverity>;
  }
>;

// Ludy Messenger Phase 2A (#9580, Refs #9274): CHECK-constraint unions for ludy_messenger.
export const MESSENGER_CHANNEL_KINDS = ['public', 'private', 'dm'] as const;
export type MessengerChannelKind = (typeof MESSENGER_CHANNEL_KINDS)[number];
export const MESSENGER_OBJECT_TYPES = [
  'invoice',
  'deal',
  'contract',
  'task',
  'proposal',
  'voucher',
  'project',
  'hr_opening',
  'hr_shift_roster',
  'hr_leave_request',
] as const;
export type MessengerObjectType = (typeof MESSENGER_OBJECT_TYPES)[number];
export const MESSENGER_CHANNEL_MEMBER_ROLES = ['owner', 'member'] as const;
export type MessengerChannelMemberRole = (typeof MESSENGER_CHANNEL_MEMBER_ROLES)[number];
export const MESSENGER_MESSAGE_SENDER_KINDS = ['user', 'vy', 'system', 'app'] as const;
export type MessengerMessageSenderKind = (typeof MESSENGER_MESSAGE_SENDER_KINDS)[number];
export const MESSENGER_ATTACHMENT_CONTENT_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip',
  'text/plain',
  'text/csv',
  'text/markdown',
] as const;
export type MessengerAttachmentContentType = (typeof MESSENGER_ATTACHMENT_CONTENT_TYPES)[number];

export type MessengerChannelTable = Refine<
  G.MessengerChannelTable,
  {
    kind: MessengerChannelKind;
    object_type: MessengerObjectType | null;
  }
>;
export type MessengerChannelMemberTable = Refine<
  G.MessengerChannelMemberTable,
  {
    role: Generated<MessengerChannelMemberRole>;
  }
>;
export type MessengerMessageTable = Refine<
  G.MessengerMessageTable,
  {
    sender_kind: Generated<MessengerMessageSenderKind>;
    object_type: MessengerObjectType | null;
  }
>;
export type MessengerMessageAttachmentTable = Refine<
  G.MessengerMessageAttachmentTable,
  {
    content_type: MessengerAttachmentContentType;
  }
>;

// Ludy Mail Slice 1 (#13414, Refs #13355, ADR-0071): CHECK-constraint unions for ludy_mail.
export const MAIL_MAILBOX_SCOPES = ['private', 'shared'] as const;
export type MailMailboxScope = (typeof MAIL_MAILBOX_SCOPES)[number];
export const MAIL_MAILBOX_PROVIDERS = ['gmail', 'outlook', 'imap_smtp', 'hosted_jmap', 'sandbox'] as const;
export type MailMailboxProvider = (typeof MAIL_MAILBOX_PROVIDERS)[number];
export const MAIL_MAILBOX_STATUSES = ['active', 'paused', 'needs_reauth', 'disconnecting', 'disconnected', 'suspended'] as const;
export type MailMailboxStatus = (typeof MAIL_MAILBOX_STATUSES)[number];
export const MAIL_MEMBER_ROLES = ['manager', 'sender', 'viewer'] as const;
export type MailMemberRole = (typeof MAIL_MEMBER_ROLES)[number];
export const MAIL_FOLDER_KINDS = ['inbox', 'sent', 'drafts', 'archive', 'spam', 'trash', 'custom'] as const;
export type MailFolderKind = (typeof MAIL_FOLDER_KINDS)[number];
export const MAIL_MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export type MailMessageDirection = (typeof MAIL_MESSAGE_DIRECTIONS)[number];
export const MAIL_MESSAGE_STATUSES = ['received', 'draft', 'queued', 'sending', 'sent', 'ambiguous', 'failed'] as const;
export type MailMessageStatus = (typeof MAIL_MESSAGE_STATUSES)[number];
export const MAIL_DRAFT_VISIBILITIES = ['author_only', 'shared'] as const;
export type MailDraftVisibility = (typeof MAIL_DRAFT_VISIBILITIES)[number];
export const MAIL_THREAD_LINK_TARGET_KINDS = ['messenger_message', 'task', 'crm_party', 'crm_deal', 'finance_document'] as const;
export type MailThreadLinkTargetKind = (typeof MAIL_THREAD_LINK_TARGET_KINDS)[number];
export const MAIL_HOSTED_DOMAIN_STATUSES = ['pending', 'verified', 'failing'] as const;
export type MailHostedDomainStatus = (typeof MAIL_HOSTED_DOMAIN_STATUSES)[number];
export const MAIL_HOSTED_PROVISIONING_PROVIDERS = ['sandbox', 'stalwart', 'external_imap'] as const;
export type MailHostedProvisioningProvider = (typeof MAIL_HOSTED_PROVISIONING_PROVIDERS)[number];
export const MAIL_HOSTED_DMARC_POLICIES = ['none', 'quarantine', 'reject'] as const;
export type MailHostedDmarcPolicy = (typeof MAIL_HOSTED_DMARC_POLICIES)[number];

export type MailHostedDomainTable = Refine<
  G.MailHostedDomainTable,
  {
    provisioning_provider: Generated<MailHostedProvisioningProvider>;
    status: Generated<MailHostedDomainStatus>;
    dmarc_policy: MailHostedDmarcPolicy | null;
  }
>;

export type MailMailboxAccountTable = Refine<
  G.MailMailboxAccountTable,
  {
    scope: MailMailboxScope;
    provider: MailMailboxProvider;
    status: Generated<MailMailboxStatus>;
  }
>;
export type MailMailboxMemberTable = Refine<
  G.MailMailboxMemberTable,
  {
    role: MailMemberRole;
  }
>;
export type MailFolderTable = Refine<
  G.MailFolderTable,
  {
    kind: MailFolderKind;
  }
>;
export type LudyMailMessageTable = Refine<
  G.MailMessageTable,
  {
    direction: MailMessageDirection;
    status: MailMessageStatus;
    draft_visibility: Generated<MailDraftVisibility>;
  }
>;
export type MailThreadLinkTable = Refine<
  G.MailThreadLinkTable,
  {
    target_kind: MailThreadLinkTargetKind;
  }
>;

type Refined = Tables<{
  'ludy_analytics.anomaly_alert': AnalyticsAnomalyAlertTable;
  'ludy_analytics.data_source': AnalyticsDataSourceTable;
  'ludy_analytics.saved_view': AnalyticsSavedViewTable;
  'ludy_mail.folder': MailFolderTable;
  'ludy_mail.hosted_domain': MailHostedDomainTable;
  'ludy_mail.mailbox_account': MailMailboxAccountTable;
  'ludy_mail.mailbox_member': MailMailboxMemberTable;
  'ludy_mail.message': LudyMailMessageTable;
  'ludy_mail.thread_link': MailThreadLinkTable;
  'ludy_messenger.channel': MessengerChannelTable;
  'ludy_messenger.channel_member': MessengerChannelMemberTable;
  'ludy_messenger.message': MessengerMessageTable;
  'ludy_messenger.message_attachment': MessengerMessageAttachmentTable;
  'ludy_email.audience': EmailAudienceTable;
  'ludy_email.audience_member': EmailAudienceMemberTable;
  'ludy_email.campaign': EmailCampaignTable;
  'ludy_email.campaign_approval': EmailCampaignApprovalTable;
  'ludy_email.campaign_link': EmailCampaignLinkTable;
  'ludy_email.campaign_recipient': EmailCampaignRecipientTable;
  'ludy_email.consent_event': EmailConsentEventTable;
  'ludy_email.journey': EmailJourneyTable;
  'ludy_email.journey_enrollment': EmailJourneyEnrollmentTable;
  'ludy_email.journey_step_log': EmailJourneyStepLogTable;
  'ludy_email.marketing_setting': EmailMarketingSettingTable;
  'ludy_email.provider_account': EmailProviderAccountTable;
  'ludy_email.sender_domain': EmailSenderDomainTable;
  'ludy_email.sequence': EmailSequenceTable;
  'ludy_email.sequence_enrollment': EmailSequenceEnrollmentTable;
  'ludy_email.sequence_step': EmailSequenceStepTable;
  'ludy_email.signup_form': EmailSignupFormTable;
  'ludy_email.subscription': EmailSubscriptionTable;
  'ludy_email.template': EmailTemplateTable;
  'ludy_email.template_version': EmailTemplateVersionTable;
  'ludy_email.topic': EmailTopicTable;
  'ludy_ads.ad_account': AdsAdAccountTable;
  'ludy_ads.ad_autoboost_post': AdsAdAutoboostPostTable;
  'ludy_ads.ad_autoboost_rule': AdsAdAutoboostRuleTable;
  'ludy_ads.ad_autopilot_action': AdsAdAutopilotActionTable;
  'ludy_ads.ad_autopilot_policy': AdsAdAutopilotPolicyTable;
  'ludy_ads.ad_campaign_draft': AdsAdCampaignDraftTable;
  'ludy_ads.ad_campaign_request': AdsAdCampaignRequestTable;
  'ludy_ads.ad_creative_asset': AdsAdCreativeAssetTable;
  'ludy_ads.ad_creative_request': AdsAdCreativeRequestTable;
  'ludy_ads.ad_invoice': AdsAdInvoiceTable;
  'ludy_ads.ad_launch': AdsAdLaunchTable;
  'ludy_ads.ad_manage_change': AdsAdManageChangeTable;
  'ludy_ads.ad_object': AdsAdObjectTable;
  'ludy_ads.ad_spend_cap': AdsAdSpendCapTable;
  'ludy_ads.ad_spend_day': AdsAdSpendDayTable;
  'ludy_ads.ad_style_profile': AdsAdStyleProfileTable;
  'ludy_ads.ad_sync_run': AdsAdSyncRunTable;
  'ludy_ads.ad_token_revoke': AdsAdTokenRevokeTable;
  'ludy_ads.conversion_destination': AdsConversionDestinationTable;
  'ludy_ads.conversion_event_log': AdsConversionEventLogTable;
  'ludy_ads.party_conversion_consent': AdsPartyConversionConsentTable;
  'ludy_crm.activity_log': CrmActivityLogTable;
  'ludy_crm.affiliate_commission_ledger': CrmAffiliateCommissionLedgerTable;
  'ludy_crm.affiliate_partner': CrmAffiliatePartnerTable;
  'ludy_crm.booking': CrmBookingTable;
  'ludy_crm.booking_zns_send': CrmBookingZnsSendTable;
  'ludy_crm.company_dossier': CrmCompanyDossierTable;
  'ludy_crm.custom_field_definition': CrmCustomFieldDefinitionTable;
  'ludy_crm.custom_field_value': CrmCustomFieldValueTable;
  'ludy_crm.customer_feedback': CrmCustomerFeedbackTable;
  'ludy_crm.customer_referral_code': CrmCustomerReferralCodeTable;
  'ludy_crm.customer_service_pack': CrmCustomerServicePackTable;
  'ludy_crm.attribution_touch': CrmAttributionTouchTable;
  'ludy_crm.deal': CrmDealTable;
  'ludy_crm.deal_next_step': CrmDealNextStepTable;
  'ludy_crm.dy_action_bundle': CrmDyActionBundleTable;
  'ludy_crm.enrichment_connector': CrmEnrichmentConnectorTable;
  'ludy_crm.enrichment_external_proposal': CrmEnrichmentExternalProposalTable;
  'ludy_crm.enrichment_run': CrmEnrichmentRunTable;
  'ludy_crm.enrichment_schedule': CrmEnrichmentScheduleTable;
  'ludy_crm.event_type': CrmEventTypeTable;
  'ludy_crm.group_session': CrmGroupSessionTable;
  'ludy_crm.group_session_registration': CrmGroupSessionRegistrationTable;
  'ludy_crm.gift_card': CrmGiftCardTable;
  'ludy_crm.gift_card_ledger': CrmGiftCardLedgerTable;
  'ludy_crm.help_article': CrmHelpArticleTable;
  'ludy_crm.import_batch': CrmImportBatchTable;
  'ludy_crm.import_row': CrmImportRowTable;
  'ludy_crm.item_bundle': CrmItemBundleTable;
  'ludy_crm.item_bundle_line': CrmItemBundleLineTable;
  'ludy_crm.lead_score_rule': CrmLeadScoreRuleTable;
  'ludy_crm.lead_score_snapshot': CrmLeadScoreSnapshotTable;
  'ludy_crm.lifecycle_reminder': CrmLifecycleReminderTable;
  'ludy_crm.loyalty_tier': CrmLoyaltyTierTable;
  'ludy_crm.order_return_claim': CrmOrderReturnClaimTable;
  'ludy_crm.order_zns_template': CrmOrderZnsTemplateTable;
  'ludy_crm.party_attention_seen': CrmPartyAttentionSeenTable;
  'ludy_crm.party_loyalty': CrmPartyLoyaltyTable;
  'ludy_crm.party_profile': CrmPartyProfileTable;
  'ludy_crm.party_whatsapp_consent': CrmPartyWhatsappConsentTable;
  'ludy_crm.party_zns_consent': CrmPartyZnsConsentTable;
  'ludy_crm.pipeline': CrmPipelineTable;
  'ludy_crm.pipeline_stage': CrmPipelineStageTable;
  'ludy_crm.pre_meeting_brief': CrmPreMeetingBriefTable;
  'ludy_crm.price_list': CrmPriceListTable;
  'ludy_crm.price_list_item': CrmPriceListItemTable;
  'ludy_crm.promo_code': CrmPromoCodeTable;
  'ludy_crm.promo_redemption': CrmPromoRedemptionTable;
  'ludy_crm.quote': CrmQuoteTable;
  'ludy_crm.quote_line': CrmQuoteLineTable;
  'ludy_crm.quote_payment_milestone': CrmQuotePaymentMilestoneTable;
  'ludy_crm.referral_conversion': CrmReferralConversionTable;
  'ludy_crm.referral_program': CrmReferralProgramTable;
  'ludy_crm.rep_mailbox_connection': CrmRepMailboxConnectionTable;
  'ludy_crm.rep_mailbox_message': CrmRepMailboxMessageTable;
  'ludy_crm.rep_mailbox_proposal': CrmRepMailboxProposalTable;
  'ludy_crm.rep_style_profile': CrmRepStyleProfileTable;
  'ludy_crm.restock_waitlist': CrmRestockWaitlistTable;
  'ludy_crm.retainer': CrmRetainerTable;
  'ludy_crm.retainer_cycle': CrmRetainerCycleTable;
  'ludy_crm.sales_order': CrmSalesOrderTable;
  'ludy_crm.sales_order_delivery': CrmSalesOrderDeliveryTable;
  'ludy_crm.sales_order_line': CrmSalesOrderLineTable;
  'ludy_crm.sales_order_payment_milestone': CrmSalesOrderPaymentMilestoneTable;
  'ludy_crm.sales_order_shipment': CrmSalesOrderShipmentTable;
  'ludy_crm.sales_target': CrmSalesTargetTable;
  'ludy_crm.service_pack_template': CrmServicePackTemplateTable;
  'ludy_crm.session_credit_ledger': CrmSessionCreditLedgerTable;
  'ludy_crm.shipping_carrier_config': CrmShippingCarrierConfigTable;
  'ludy_crm.whatsapp_template': CrmWhatsappTemplateTable;
  'ludy_crm.whatsapp_template_config': CrmWhatsappTemplateConfigTable;
  'ludy_crm.whatsapp_template_send': CrmWhatsappTemplateSendTable;
  'ludy_hr.approval_delegation': HrApprovalDelegationTable;
  'ludy_hr.attendance_bonus_policy': HrAttendanceBonusPolicyTable;
  'ludy_hr.attendance_correction_request': HrAttendanceCorrectionRequestTable;
  'ludy_hr.attendance_import_batch': HrAttendanceImportBatchTable;
  'ludy_hr.attendance_log': HrAttendanceLogTable;
  'ludy_hr.attendance_qr_config': HrAttendanceQrConfigTable;
  'ludy_hr.bhxh_c12_reconcile': HrBhxhC12ReconcileTable;
  'ludy_hr.business_trip_expense': HrBusinessTripExpenseTable;
  'ludy_hr.business_trip_request': HrBusinessTripRequestTable;
  'ludy_hr.candidate': HrCandidateTable;
  'ludy_hr.candidate_email_delivery': HrCandidateEmailDeliveryTable;
  'ludy_hr.candidate_stage_transition': HrCandidateStageTransitionTable;
  'ludy_hr.chat_channel': HrChatChannelTable;
  'ludy_hr.chat_delivery': HrChatDeliveryTable;
  'ludy_hr.commission_plan': HrCommissionPlanTable;
  'ludy_hr.commission_statement_line': HrCommissionStatementLineTable;
  'ludy_hr.comp_off_entry': HrCompOffEntryTable;
  'ludy_hr.contract_addendum': HrContractAddendumTable;
  'ludy_hr.contractor': HrContractorTable;
  'ludy_hr.contractor_commitment': HrContractorCommitmentTable;
  'ludy_hr.contractor_payout': HrContractorPayoutTable;
  'ludy_hr.department': HrDepartmentTable;
  'ludy_hr.dependent_request': HrDependentRequestTable;
  'ludy_hr.employee_asset_handover': HrEmployeeAssetHandoverTable;
  'ludy_hr.employee_certificate': HrEmployeeCertificateTable;
  'ludy_hr.employee_document': HrEmployeeDocumentTable;
  'ludy_hr.employee_journey_item': HrEmployeeJourneyItemTable;
  'ludy_hr.employee_lifecycle_change': HrEmployeeLifecycleChangeTable;
  'ludy_hr.employee_profile_change_request': HrEmployeeProfileChangeRequestTable;
  'ludy_hr.employee_recognition_discipline': HrEmployeeRecognitionDisciplineTable;
  'ludy_hr.employment_letter_request': HrEmploymentLetterRequestTable;
  'ludy_hr.global_deduction_rule': HrGlobalDeductionRuleTable;
  'ludy_hr.headcount_budget_line': HrHeadcountBudgetLineTable;
  'ludy_hr.interview_booking_link': HrInterviewBookingLinkTable;
  'ludy_hr.interview_scorecard': HrInterviewScorecardTable;
  'ludy_hr.job_offer': HrJobOfferTable;
  'ludy_hr.job_opening': HrJobOpeningTable;
  'ludy_hr.kiosk_device': HrKioskDeviceTable;
  'ludy_hr.kiosk_offline_punch': HrKioskOfflinePunchTable;
  'ludy_hr.kpi_commission_entry': HrKpiCommissionEntryTable;
  'ludy_hr.leave_carryover_entry': HrLeaveCarryoverEntryTable;
  'ludy_hr.leave_request': HrLeaveRequestTable;
  'ludy_hr.member_chat_link': HrMemberChatLinkTable;
  'ludy_hr.offboarding_task': HrOffboardingTaskTable;
  'ludy_hr.okr_key_result': HrOkrKeyResultTable;
  'ludy_hr.okr_objective': HrOkrObjectiveTable;
  'ludy_hr.onboarding_submission': HrOnboardingSubmissionTable;
  'ludy_hr.one_on_one_note': HrOneOnOneNoteTable;
  'ludy_hr.org_holiday_override': HrOrgHolidayOverrideTable;
  'ludy_hr.overtime_request': HrOvertimeRequestTable;
  'ludy_hr.payroll_adjustment_item': HrPayrollAdjustmentItemTable;
  'ludy_hr.payroll_bank_template': HrPayrollBankTemplateTable;
  'ludy_hr.payroll_branch_allocation': HrPayrollBranchAllocationTable;
  'ludy_hr.payroll_budget_plan': HrPayrollBudgetPlanTable;
  'ludy_hr.payroll_employee': HrPayrollEmployeeTable;
  'ludy_hr.payroll_employment': HrPayrollEmploymentTable;
  'ludy_hr.payroll_leave_entry': HrPayrollLeaveEntryTable;
  'ludy_hr.payroll_line': HrPayrollLineTable;
  'ludy_hr.payroll_run': HrPayrollRunTable;
  'ludy_hr.payslip_email_delivery': HrPayslipEmailDeliveryTable;
  'ludy_hr.payslip_receipt': HrPayslipReceiptTable;
  'ludy_hr.pit_finalization_item': HrPitFinalizationItemTable;
  'ludy_hr.policy_acknowledgement': HrPolicyAcknowledgementTable;
  'ludy_hr.preboarding_invite': HrPreboardingInviteTable;
  'ludy_hr.probation_review': HrProbationReviewTable;
  'ludy_hr.pulse_survey': HrPulseSurveyTable;
  'ludy_hr.record_minutes': HrRecordMinutesTable;
  'ludy_hr.recurring_allowance': HrRecurringAllowanceTable;
  'ludy_hr.review_cycle': HrReviewCycleTable;
  'ludy_hr.review_participant': HrReviewParticipantTable;
  'ludy_hr.salary_advance_installment': HrSalaryAdvanceInstallmentTable;
  'ludy_hr.salary_advance_request': HrSalaryAdvanceRequestTable;
  'ludy_hr.shift_assignment': HrShiftAssignmentTable;
  'ludy_hr.shift_open_claim': HrShiftOpenClaimTable;
  'ludy_hr.shift_open_slot': HrShiftOpenSlotTable;
  'ludy_hr.shift_staffing_target': HrShiftStaffingTargetTable;
  'ludy_hr.shift_swap_request': HrShiftSwapRequestTable;
  'ludy_hr.shift_template': HrShiftTemplateTable;
  'ludy_hr.staff_expense_claim': HrStaffExpenseClaimTable;
  'ludy_hr.staff_expense_policy': HrStaffExpensePolicyTable;
  'ludy_hr.timesheet_confirmation': HrTimesheetConfirmationTable;
  'ludy_hr.timesheet_period': HrTimesheetPeriodTable;
  'ludy_hr.work_location': HrWorkLocationTable;
  'ludy_hr.workplace_geofence': HrWorkplaceGeofenceTable;
  'ludy_meetings.action_item': MeetingsActionItemTable;
  'ludy_meetings.calendar_agenda': MeetingsCalendarAgendaTable;
  'ludy_meetings.capture_session': MeetingsCaptureSessionTable;
  'ludy_meetings.chat_channel': MeetingsChatChannelTable;
  'ludy_meetings.chat_post': MeetingsChatPostTable;
  'ludy_meetings.meeting': MeetingsMeetingTable;
  'ludy_meetings.meeting_brief_draft': MeetingsMeetingBriefDraftTable;
  'ludy_meetings.meeting_chapter': MeetingsMeetingChapterTable;
  'ludy_meetings.meeting_result': MeetingsMeetingResultTable;
  'ludy_meetings.minutes_version': MeetingsMinutesVersionTable;
  'ludy_meetings.morning_notice': MeetingsMorningNoticeTable;
  'ludy_meetings.next_meeting_block': MeetingsNextMeetingBlockTable;
  'ludy_meetings.sample_dismissal': MeetingsSampleDismissalTable;
  'ludy_meetings.summary_mail_preview': MeetingsSummaryMailPreviewTable;
  'ludy_meetings.tracker_alert': MeetingsTrackerAlertTable;
  'ludy_meetings.transcript_segment': MeetingsTranscriptSegmentTable;
  'ludy_meetings.translation': MeetingsTranslationTable;
  'ludy_notes.attachment': NotesAttachmentTable;
  'ludy_notes.link': NotesLinkTable;
  'ludy_notes.note': NotesNoteTable;
  'ludy_notes.note_template': NotesNoteTemplateTable;
  'ludy_notes.notebook': NotesNotebookTable;
  'ludy_notes.todo': NotesTodoTable;
  'ludy_notes.todo_feed': NotesTodoFeedTable;
  'ludy_notes.todo_filter': NotesTodoFilterTable;
  'ludy_projects.github_project_binding': ProjectsGithubProjectBindingTable;
  'ludy_projects.github_project_repo': ProjectsGithubProjectRepoTable;
  'ludy_projects.github_task_link': ProjectsGithubTaskLinkTable;
  'ludy_projects.portal_csat_rating': ProjectsPortalCsatRatingTable;
  'ludy_projects.portal_document_request': ProjectsPortalDocumentRequestTable;
  'ludy_projects.portal_feedback': ProjectsPortalFeedbackTable;
  'ludy_projects.portal_messaging_settings': G.ProjectsPortalMessagingSettingsTable;
  'ludy_projects.portal_notification': ProjectsPortalNotificationTable;
  'ludy_projects.portal_update': ProjectsPortalUpdateTable;
  'ludy_projects.portal_zns_consent': G.ProjectsPortalZnsConsentTable;
  'ludy_projects.project': ProjectsProjectTable;
  'ludy_projects.project_automation_proposal': ProjectsProjectAutomationProposalTable;
  'ludy_projects.project_automation_rule': ProjectsProjectAutomationRuleTable;
  'ludy_projects.project_automation_run': ProjectsProjectAutomationRunTable;
  'ludy_projects.project_budget_line': ProjectsProjectBudgetLineTable;
  'ludy_projects.project_calendar_feed': G.ProjectsProjectCalendarFeedTable;
  'ludy_projects.project_cash_advance': ProjectsProjectCashAdvanceTable;
  'ludy_projects.project_cash_advance_settlement': ProjectsProjectCashAdvanceSettlementTable;
  'ludy_projects.project_change_order': ProjectsProjectChangeOrderTable;
  'ludy_projects.project_column': ProjectsProjectColumnTable;
  'ludy_projects.project_comms_attachment': G.ProjectsProjectCommsAttachmentTable;
  'ludy_projects.project_comms_bookmark': G.ProjectsProjectCommsBookmarkTable;
  'ludy_projects.project_comms_channel': G.ProjectsProjectCommsChannelTable;
  'ludy_projects.project_comms_message': G.ProjectsProjectCommsMessageTable;
  'ludy_projects.project_comms_read': G.ProjectsProjectCommsReadTable;
  'ludy_projects.project_comms_thread': ProjectsProjectCommsThreadTable;
  'ludy_projects.project_custom_field': ProjectsProjectCustomFieldTable;
  'ludy_projects.project_cycle': ProjectsProjectCycleTable;
  'ludy_projects.project_cycle_snapshot': ProjectsProjectCycleSnapshotTable;
  'ludy_projects.project_cycle_task_history': ProjectsProjectCycleTaskHistoryTable;
  'ludy_projects.project_deliverable_proof': ProjectsProjectDeliverableProofTable;
  'ludy_projects.project_deliverable_proof_pin': ProjectsProjectDeliverableProofPinTable;
  'ludy_projects.project_deliverable_proof_revision': ProjectsProjectDeliverableProofRevisionTable;
  'ludy_projects.project_drawing_revisions': ProjectsProjectDrawingRevisionsTable;
  'ludy_projects.project_drawings': ProjectsProjectDrawingsTable;
  'ludy_projects.project_equipment_assets': ProjectsProjectEquipmentAssetsTable;
  'ludy_projects.project_equipment_checkouts': ProjectsProjectEquipmentCheckoutsTable;
  'ludy_projects.project_equipment_photos': ProjectsProjectEquipmentPhotosTable;
  'ludy_projects.project_expense': ProjectsProjectExpenseTable;
  'ludy_projects.project_goal': ProjectsProjectGoalTable;
  'ludy_projects.project_handover_pack': ProjectsProjectHandoverPackTable;
  'ludy_projects.project_handovers': ProjectsProjectHandoversTable;
  'ludy_projects.project_issue_template': ProjectsProjectIssueTemplateTable;
  'ludy_projects.project_label': ProjectsProjectLabelTable;
  'ludy_projects.project_material_issue': ProjectsProjectMaterialIssueTable;
  'ludy_projects.project_material_receipt': ProjectsProjectMaterialReceiptTable;
  'ludy_projects.project_material_return': ProjectsProjectMaterialReturnTable;
  'ludy_projects.project_meta_field': ProjectsProjectMetaFieldTable;
  'ludy_projects.project_meta_field_value': G.ProjectsProjectMetaFieldValueTable;
  'ludy_projects.project_milestone': ProjectsProjectMilestoneTable;
  'ludy_projects.project_punch_item_photos': ProjectsProjectPunchItemPhotosTable;
  'ludy_projects.project_punch_items': ProjectsProjectPunchItemsTable;
  'ludy_projects.project_rfi_submittal': ProjectsProjectRfiSubmittalTable;
  'ludy_projects.project_rfi_submittal_entry': ProjectsProjectRfiSubmittalEntryTable;
  'ludy_projects.project_saved_view': ProjectsProjectSavedViewTable;
  'ludy_projects.project_site_log': ProjectsProjectSiteLogTable;
  'ludy_projects.project_site_log_photo': ProjectsProjectSiteLogPhotoTable;
  'ludy_projects.project_snag': ProjectsProjectSnagTable;
  'ludy_projects.project_subcontract': ProjectsProjectSubcontractTable;
  'ludy_projects.project_subcontract_cert': ProjectsProjectSubcontractCertTable;
  'ludy_projects.project_task': ProjectsProjectTaskTable;
  'ludy_projects.project_task_field_value': G.ProjectsProjectTaskFieldValueTable;
  'ludy_projects.project_triage_item': ProjectsProjectTriageItemTable;
  'ludy_projects.project_warranty': ProjectsProjectWarrantyTable;
  'ludy_projects.project_work_order': ProjectsProjectWorkOrderTable;
  'ludy_projects.project_work_order_attachment': ProjectsProjectWorkOrderAttachmentTable;
  'ludy_projects.project_work_order_submission': ProjectsProjectWorkOrderSubmissionTable;
  'ludy_projects.roadmap_announcement': ProjectsRoadmapAnnouncementTable;
  'ludy_projects.roadmap_item': ProjectsRoadmapItemTable;
  'ludy_projects.roadmap_signal': ProjectsRoadmapSignalTable;
  'ludy_projects.sop_playbook': ProjectsSopPlaybookTable;
  'ludy_projects.sop_playbook_run': ProjectsSopPlaybookRunTable;
  'ludy_projects.task_attachment': G.ProjectsTaskAttachmentTable;
  'ludy_projects.time_entry': ProjectsTimeEntryTable;
  'ludy_sign.ai_analysis': SignAiAnalysisTable;
  'ludy_sign.brand_settings': G.SignBrandSettingsTable;
  'ludy_sign.bulk_send': SignBulkSendTable;
  'ludy_sign.bulk_send_recipient': SignBulkSendRecipientTable;
  'ludy_sign.ca_signing_request': SignCaSigningRequestTable;
  'ludy_sign.clause_snippet': SignClauseSnippetTable;
  'ludy_sign.deposit_profile': G.SignDepositProfileTable;
  'ludy_sign.envelope': SignEnvelopeTable;
  'ludy_sign.envelope_anchor_receipt': SignEnvelopeAnchorReceiptTable;
  'ludy_sign.envelope_approval_step': SignEnvelopeApprovalStepTable;
  'ludy_sign.envelope_change_request': SignEnvelopeChangeRequestTable;
  'ludy_sign.envelope_comment': SignEnvelopeCommentTable;
  'ludy_sign.envelope_deposit': SignEnvelopeDepositTable;
  'ludy_sign.envelope_document': SignEnvelopeDocumentTable;
  'ludy_sign.envelope_folder': G.SignEnvelopeFolderTable;
  'ludy_sign.envelope_installment': SignEnvelopeInstallmentTable;
  'ludy_sign.envelope_obligation': SignEnvelopeObligationTable;
  'ludy_sign.envelope_page_text': SignEnvelopePageTextTable;
  'ludy_sign.envelope_post_seal_state': SignEnvelopePostSealStateTable;
  'ludy_sign.envelope_star': G.SignEnvelopeStarTable;
  'ludy_sign.field': SignFieldTable;
  'ludy_sign.folder': SignFolderTable;
  'ludy_sign.kyc_check': SignKycCheckTable;
  'ludy_sign.member_signature': SignMemberSignatureTable;
  'ludy_sign.messaging_delivery': SignMessagingDeliveryTable;
  'ludy_sign.messaging_settings': G.SignMessagingSettingsTable;
  'ludy_sign.org_seal_config': SignOrgSealConfigTable;
  'ludy_sign.org_stamp': SignOrgStampTable;
  'ludy_sign.playbook_check': SignPlaybookCheckTable;
  'ludy_sign.playbook_rule': SignPlaybookRuleTable;
  'ludy_sign.reminder_settings': G.SignReminderSettingsTable;
  'ludy_sign.signer': SignSignerTable;
  'ludy_sign.signer_page_view': G.SignSignerPageViewTable;
  'ludy_sign.signing_event': SignSigningEventTable;
  'ludy_sign.template': SignTemplateTable;
  'ludy_sign.template_approver': SignTemplateApproverTable;
  'ludy_sign.template_catalog_source': G.SignTemplateCatalogSourceTable;
  'ludy_sign.template_document': SignTemplateDocumentTable;
  'ludy_sign.template_field': SignTemplateFieldTable;
  'ludy_sign.template_role': SignTemplateRoleTable;
  'ludy_kernel.calendar_connection': CalendarConnectionTable;
  'ludy_kernel.calendar_event': CalendarEventTable;
  'ludy_kernel.calendar_event_attendee': CalendarEventAttendeeTable;
  'ludy_kernel.calendar_event_link': CalendarEventLinkTable;
  'ludy_kernel.meeting_platform_connection': MeetingPlatformConnectionTable;
  'ludy_kernel.meeting_platform_recording': MeetingPlatformRecordingTable;
  'ludy_kernel.legal_entity': LegalEntityTable;
  'ludy_kernel.number_series_policy': NumberSeriesPolicyTable;
  'ludy_kernel.role': RoleTable;
  'ludy_kernel.role_assignment': RoleAssignmentTable;
  'ludy_kernel.tax_obligation_done': TaxObligationDoneTable;
  'ludy_kernel.tax_profile': TaxProfileTable;
  'ludy_kernel.tenant': TenantTable;
  'ludy_kernel.tenant_member': TenantMemberTable;
  'ludy_kernel.member_invite': MemberInviteTable;
  'ludy_kernel.audit_event': AuditEventTable;
  'ludy_kernel.automation_flow': AutomationFlowTable;
  'ludy_kernel.automation_flow_run': AutomationFlowRunTable;
  'ludy_kernel.automation_flow_step_run': AutomationFlowStepRunTable;
  'ludy_kernel.party': PartyTable;
  'ludy_kernel.contact_point': ContactPointTable;
  'ludy_kernel.contact_share_consent': ContactShareConsentTable;
  'ludy_kernel.file': FileTable;
  'ludy_kernel.file_upload': FileUploadTable;
  'ludy_kernel.extraction': ExtractionTable;
  'ludy_kernel.notification': NotificationTable;
  'ludy_kernel.inbox_item': InboxItemTable;
  'ludy_kernel.record_le': RecordLeTable;
  'ludy_kernel.proposal': ProposalTable;
  'ludy_kernel.agent_template': AgentTemplateTable;
  'ludy_kernel.agent': AgentTable;
  'ludy_kernel.position': PositionTable;
  'ludy_kernel.ai_overage_event': AiOverageEventTable;
  'ludy_kernel.ai_run': AiRunTable;
  'ludy_kernel.ai_step': AiStepTable;
  'ludy_kernel.task': TaskTable;
  'ludy_kernel.task_comment': TaskCommentTable;
  'ludy_kernel.agent_wakeup': AgentWakeupTable;
  'ludy_kernel.agent_playbook': AgentPlaybookTable;
  'ludy_kernel.kill_switch': KillSwitchTable;
  'ludy_kernel.budget_policy': BudgetPolicyTable;
  'ludy_kernel.channel_connection': ChannelConnectionTable;
  'ludy_kernel.conversation': ConversationTable;
  'ludy_kernel.conversation_message': ConversationMessageTable;
  'ludy_kernel.conversation_attachment': ConversationAttachmentTable;
  'ludy_kernel.conversation_comment_log': ConversationCommentLogTable;
  'ludy_kernel.conversation_comment_opt_out': ConversationCommentOptOutTable;
  'ludy_kernel.conversation_comment_rule': ConversationCommentRuleTable;
  'ludy_kernel.conversation_comment_suggestion': ConversationCommentSuggestionTable;
  'ludy_kernel.conversation_composing': ConversationComposingTable;
  'ludy_kernel.conversation_draft': ConversationDraftTable;
  'ludy_kernel.conversation_faq_hit': ConversationFaqHitTable;
  'ludy_kernel.conversation_faq_rule': ConversationFaqRuleTable;
  'ludy_kernel.conversation_faq_suggestion': ConversationFaqSuggestionTable;
  'ludy_kernel.conversation_note': ConversationNoteTable;
  'ludy_kernel.conversation_outbound_staging': ConversationOutboundStagingTable;
  'ludy_kernel.conversation_routing_cursor': ConversationRoutingCursorTable;
  'ludy_kernel.conversation_routing_rule': ConversationRoutingRuleTable;
  'ludy_kernel.conversation_setting': ConversationSettingTable;
  'ludy_kernel.external_call': ExternalCallTable;
  'ludy_kernel.external_mcp_action_proposal': ExternalMcpActionProposalTable;
  'ludy_kernel.external_mcp_server': ExternalMcpServerTable;
  'ludy_kernel.external_mcp_tool': ExternalMcpToolTable;
  'ludy_kernel.activity': ActivityTable;
  'ludy_kernel.member_availability': MemberAvailabilityTable;
  'ludy_kernel.member_permission_override': MemberPermissionOverrideTable;
  'ludy_kernel.member_vy_result': MemberVyResultTable;
  'ludy_kernel.member_vy_table': MemberVyTableTable;
  'ludy_kernel.mcp_member_table': McpMemberTableTable;
  'ludy_kernel.member_briefing_table': MemberBriefingTableTable;
  'ludy_kernel.mcp_proposal_command': McpProposalCommandTable;
  'ludy_kernel.mcp_wake_event_type': McpWakeEventTypeTable;
  'ludy_kernel.permission_default': PermissionDefaultTable;
  'ludy_kernel.mail_message': MailMessageTable;
  'ludy_kernel.mail_suppression': MailSuppressionTable;
  'ludy_kernel.mail_event': MailEventTable;
  'ludy_kernel.native_push_device': NativePushDeviceTable;
  'ludy_kernel.member_coworker_attachment': MemberCoworkerAttachmentTable;
  'ludy_kernel.member_coworker_thread': MemberCoworkerThreadTable;
  'ludy_kernel.member_vy_channel': MemberVyChannelTable;
  'ludy_kernel.org_coworker_entitlement': OrgCoworkerEntitlementTable;
  'ludy_kernel.org_external_link': OrgExternalLinkTable;
  'ludy_kernel.org_usage': OrgUsageTable;
  'ludy_kernel.today_mail': TodayMailTable;
  'ludy_kernel.usage_deferral': UsageDeferralTable;
  'ludy_kernel.vy_activity_step': VyActivityStepTable;
  'ludy_kernel.vy_routine': VyRoutineTable;
  'ludy_kernel.vy_routine_run': VyRoutineRunTable;
  'ludy_kernel.vy_routine_run_proposal': VyRoutineRunProposalTable;
  'ludy_kernel.web_chat_widget': WebChatWidgetTable;
  'ludy_kernel.zalo_broadcast': ZaloBroadcastTable;
  'ludy_kernel.zalo_broadcast_config': ZaloBroadcastConfigTable;
  'ludy_kernel.zalo_broadcast_opt_out': ZaloBroadcastOptOutTable;
  'ludy_finance.purchase_document': PurchaseDocumentTable;
  'ludy_finance.journal_entry': JournalEntryTable;
  'ludy_finance.journal_line': JournalLineTable;
  'ludy_finance.org_account': OrgAccountTable;
  'ludy_finance.cash_voucher': CashVoucherTable;
  'ludy_finance.fixed_asset': FixedAssetTable;
  'ludy_finance.fixed_asset_end_proposal': FixedAssetEndProposalTable;
  'ludy_finance.bank_account_rule': BankAccountRuleTable;
  'ludy_finance.bank_party_rule': BankPartyRuleTable;
  'ludy_finance.bank_feed_account': BankFeedAccountTable;
  'ludy_finance.einvoice_draft': EInvoiceDraftTable;
  'ludy_finance.einvoice_connection': EInvoiceConnectionTable;
  'ludy_finance.einvoice_notice': EInvoiceNoticeTable;
  'ludy_finance.marketplace_column_check': MarketplaceColumnCheckTable;
  'ludy_finance.marketplace_column_profile': MarketplaceColumnProfileTable;
  'ludy_finance.marketplace_connection': MarketplaceConnectionTable;
  'ludy_finance.marketplace_stock_listing': MarketplaceStockListingTable;
  'ludy_finance.marketplace_stock_push_batch': MarketplaceStockPushBatchTable;
  'ludy_finance.marketplace_stock_push_item': MarketplaceStockPushItemTable;
  'ludy_finance.misa_amis_connection': MisaAmisConnectionTable;
  'ludy_finance.misa_amis_match': MisaAmisMatchTable;
  'ludy_finance.misa_amis_match_check': MisaAmisMatchCheckTable;
  'ludy_finance.misa_amis_push': MisaAmisPushTable;
  'ludy_finance.stock_item': StockItemTable;
  'ludy_finance.channel_order': ChannelOrderTable;
  'ludy_finance.channel_order_line': ChannelOrderLineTable;
  'ludy_finance.channel_settlement': ChannelSettlementTable;
  'ludy_finance.channel_settlement_line': ChannelSettlementLineTable;
  'ludy_finance.stock_alias': StockAliasTable;
  'ludy_finance.cash_forecast_item': CashForecastItemTable;
  'ludy_finance.employee_advance': EmployeeAdvanceTable;
  'ludy_finance.cost_object_target': CostObjectTargetTable;
  'ludy_finance.expense_budget': ExpenseBudgetTable;
  'ludy_finance.expense_categorization_rule': ExpenseCategorizationRuleTable;
  'ludy_finance.expense_claim': ExpenseClaimTable;
  'ludy_finance.expense_claim_line': ExpenseClaimLineTable;
  'ludy_finance.recurring_expense_template': RecurringExpenseTemplateTable;
  'ludy_finance.recurring_expense_generation': RecurringExpenseGenerationTable;
  'ludy_finance.recurring_invoice_template': RecurringInvoiceTemplateTable;
  'ludy_finance.recurring_invoice_generation': RecurringInvoiceGenerationTable;
  'ludy_finance.recurring_sales_invoice': RecurringSalesInvoiceTable;
  'ludy_finance.recurring_sales_invoice_run': RecurringSalesInvoiceRunTable;
  'ludy_finance.household_profile': HouseholdProfileTable;
  'ludy_finance.household_qtt_expense_override': HouseholdQttExpenseOverrideTable;
  'ludy_finance.opening_invoice': OpeningInvoiceTable;
  'ludy_finance.marketplace_vat_rate': MarketplaceVatRateTable;
  'ludy_finance.micro_enterprise_profile': MicroEnterpriseProfileTable;
  'ludy_finance.household_threshold': HouseholdThresholdTable;
  'ludy_finance.household_trade_rate': HouseholdTradeRateTable;
  'ludy_finance.household_tax_reduction': HouseholdTaxReductionTable;
  'ludy_finance.household_income_rate': HouseholdIncomeRateTable;
  'ludy_finance.household_expense_group_map': HouseholdExpenseGroupMapTable;
  'ludy_finance.household_form_version': HouseholdFormVersionTable;
  'ludy_finance.household_return_form_version': HouseholdReturnFormVersionTable;
  'ludy_finance.collection_setting': CollectionSettingTable;
  'ludy_finance.payment_collection_intent': PaymentCollectionIntentTable;
  'ludy_finance.payment_collection_webhook_event': PaymentCollectionWebhookEventTable;
  'ludy_finance.disbursement_batch': DisbursementBatchTable;
  'ludy_finance.disbursement_batch_item': DisbursementBatchItemTable;
  'ludy_finance.disbursement_limit_policy': DisbursementLimitPolicyTable;
  'ludy_finance.disbursement_webhook_event': DisbursementWebhookEventTable;
  'ludy_finance.payment_reminder_log': PaymentReminderLogTable;
  'ludy_finance.virtual_account_assignment': VirtualAccountAssignmentTable;
  'ludy_finance.stock_costing_policy': StockCostingPolicyTable;
  'ludy_finance.stock_move': StockMoveTable;
  'ludy_finance.stock_period': StockPeriodTable;
  'ludy_finance.stock_period_item': StockPeriodItemTable;
  'ludy_finance.stock_period_layer': StockPeriodLayerTable;
  'ludy_finance.stock_transfer': StockTransferTable;
  'ludy_finance.stock_transfer_line': StockTransferLineTable;
  'ludy_finance.stock_warehouse': StockWarehouseTable;
  'ludy_finance.supplier_bank_account': SupplierBankAccountTable;
  'ludy_finance.supplier_bank_account_change': SupplierBankAccountChangeTable;
  'ludy_finance.supplier_payment': SupplierPaymentTable;
  'ludy_finance.stock_count': StockCountTable;
  'ludy_finance.stock_count_line': StockCountLineTable;
  'ludy_finance.categorization_rule': CategorizationRuleTable;
  'ludy_finance.intake_batch': IntakeBatchTable;
  'ludy_finance.intake_classification_rule': IntakeClassificationRuleTable;
  'ludy_finance.intake_item': IntakeItemTable;
  'ludy_finance.chart': ChartTable;
  'ludy_finance.legal_entity_books': LegalEntityBooksTable;
  'ludy_finance.input_vat_check': InputVatCheckTable;
  'ludy_finance.entry_review_mark': EntryReviewMarkTable;
  'ludy_finance.ad_invoice_posting': AdInvoicePostingTable;
  'ludy_finance.export_template': ExportTemplateTable;
  'ludy_finance.misa_master_catalog': MisaMasterCatalogTable;
  'ludy_finance.fct_assessment': FctAssessmentTable;
  'ludy_finance.tax_filing_receipt': TaxFilingReceiptTable;
  'ludy_finance.tax_risk_explanation': TaxRiskExplanationTable;
  'ludy_finance.owner_tax_confirmation': OwnerTaxConfirmationTable;
  'ludy_finance.partner_access_audit': PartnerAccessAuditTable;
  'ludy_finance.period_carry_forward': PeriodCarryForwardTable;
  'ludy_finance.period_review_query': PeriodReviewQueryTable;
  'ludy_finance.period_review_signoff': PeriodReviewSignoffTable;
  'ludy_finance.vat_return_filed': VatReturnFiledTable;
  'ludy_finance.journal_voucher': JournalVoucherTable;
  'ludy_finance.portal_invoice_list': PortalInvoiceListTable;
  'ludy_finance.portal_invoice_row': PortalInvoiceRowTable;
  'ludy_finance.balance_confirmation_request': BalanceConfirmationRequestTable;
  'ludy_finance.document_request': DocumentRequestTable;
  'ludy_finance.document_request_item': DocumentRequestItemTable;
  'ludy_finance.bank_line': BankLineTable;
  'ludy_finance.bank_line_voucher_link': BankLineVoucherLinkTable;
  'ludy_finance.depreciation_line': DepreciationLineTable;
  'ludy_finance.purchase_line': PurchaseLineTable;
  'ludy_finance.purchase_tax_rate': PurchaseTaxRateTable;
  'ludy_finance.purchase_document_void': PurchaseDocumentVoidTable;
  'ludy_social.post': SocialPostTable;
  'ludy_social.post_variant': SocialPostVariantTable;
  'ludy_social.post_approval': SocialPostApprovalTable;
  'ludy_social.review_feedback': SocialReviewFeedbackTable;
  'ludy_social.review_link': SocialReviewLinkTable;
  'ludy_social.account_snapshot': SocialAccountSnapshotTable;
  'ludy_social.external_import': SocialExternalImportTable;
  'ludy_social.campaign_qr': SocialCampaignQrTable;
  'ludy_social.marketing_campaign': SocialMarketingCampaignTable;
  'ludy_social.marketing_campaign_item': SocialMarketingCampaignItemTable;
  'ludy_social.landing_page': SocialLandingPageTable;
  'ludy_social.landing_page_catalog_item': SocialLandingPageCatalogItemTable;
  'ludy_social.landing_page_submission': SocialLandingPageSubmissionTable;
  'ludy_social.link_preview': SocialLinkPreviewTable;
  'ludy_social.listening_item': SocialListeningItemTable;
  'ludy_social.listening_source': SocialListeningSourceTable;
  'ludy_social.channel_option': SocialChannelOptionTable;
  'ludy_social.notification': SocialNotificationTable;
  'ludy_social.notification_mute': SocialNotificationMuteTable;
  'ludy_social.occasion_off': SocialOccasionOffTable;
  'ludy_social.calendar_note': SocialCalendarNoteTable;
  'ludy_social.media_attribution': SocialMediaAttributionTable;
  'ludy_social.watermark': SocialWatermarkTable;
  'ludy_social.chat_alert': SocialChatAlertTable;
  'ludy_social.label': SocialLabelTable;
  'ludy_social.idea': SocialIdeaTable;
  'ludy_social.report_schedule': SocialReportScheduleTable;
  'ludy_social.report_link': SocialReportLinkTable;
  'ludy_social.report_schedule_run': SocialReportScheduleRunTable;
  'ludy_social.banned_word': SocialBannedWordTable;
  'ludy_social.post_comment': SocialPostCommentTable;
}>;

type BaseDatabase = { [K in keyof G.Database]: K extends keyof Refined ? Refined[K] : G.Database[K] };

// Every table ludy_tenant may read: the generated table type, or its refinement above.
export interface Database extends BaseDatabase {}
