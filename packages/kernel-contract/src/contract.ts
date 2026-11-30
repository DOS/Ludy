import { oc } from '@orpc/contract';
import { z } from 'zod';
import { ORG_KINDS } from './apps.ts';
import {
  zPartyTaxLookupInput,
  zPartyTaxLookupResult,
  zPartyTaxLookupSwitch,
  zPartyTaxLookupSwitchInput,
} from './tax-lookup.ts';
import {
  zBulkApproveItems,
  zAgentBudget,
  zAiMeter,
  zAiUsageReport,
  zAgentRisk,
  zAgentRoleKey,
  zAgentScope,
  zAgentStatus,
  zAgentTemplate,
  zAiAmount,
  zChart,
  zClientOverviews,
  zOrgOverview,
  zJobDescription,
  zPositionLeScope,
  zModuleId,
  zPositionStatus,
  zTask,
  zTaskChecklist,
  zTaskDetail,
  zTaskStatus,
  zAccountCode,
  zChannelConnection,
  zOAuthProvider,
  zOAuthState,
  MAX_BATCH_FILES,
  zBatchFile,
  zFileStatus,
  zFilesStagedInput,
  zId,
  zStagedStatementsPage,
  zInboxDetail,
  zInboxItem,
  zInvite,
  zInviteCreated,
  zInvitePreview,
  zInviteRole,
  zInviteLegalEntityIds,
  zInviteToken,
  zJournalReversal,
  zLocalDate,
  zMe,
  zOrgAppSet,
  zOrgAppSetResult,
  zOrgApps,
  zOrgDetail,
  zOrgExport,
  zOrgSummary,
  zParty,
  zCustomerCursor,
  zCustomerPage,
  zDuplicateHint,
  zProposalStatus,
  zPurchaseDocument,
  zDocumentExport,
  zSearchResult,
  zNativePushRegister,
  zNativePushStatus,
  zNativePushUnregister,
  zNotificationKind,
  zNotifications,
  zPushStatus,
  zPushSubscribe,
  zRaisedInboxItems,
  zOriginalNeededItems,
  zRole,
  zSession,
  zSessionRevoke,
  zVatFilingPeriod,
  zExchangeRate,
  zTaxRegistryEntry,
} from './schemas.ts';
import { zMarketplaceFeeClearingRequest, zMarketplacePayoutRequest, zMarketplaceSettlementRequest } from './marketplace.ts';
import { zStockCloseRequest, zStockCountIdInput } from './stock.ts';
import { zSupplierPaymentPrepare, zSupplierPaymentSettlePrepare } from './supplier-payment.ts';
import { zPartyCreate, zPartyKind } from './contacts.ts';
import {
  zFilterAstShape,
  zSavedView,
  zSavedViewDelete,
  zSavedViewList,
  zSavedViewRename,
  zSavedViewSaveShape,
  zSavedViewSetShared,
  zSavedViewSortShape,
} from './saved-view.ts';
import {
  zConversationAssign,
  zConversationCounted,
  zConversationCounts,
  zConversationPostCounted,
  zConversationPostCounts,
  zConversationDetail,
  zConversationGet,
  zConversationHide,
  zConversationId,
  zConversationLinkContact,
  zConversationIntent,
  zConversationSetIntent,
  zConversationIntentSuggest,
  zConversationIntentSuggested,
  zConversationContactMatches,
  zConversationContactMatched,
  zConversationList,
  zConversationListed,
  zConversationMarkRead,
  zConversationComposing,
  zConversationComposed,
  zAvailability,
  zAvailabilityEntry,
  zAvailabilitySet,
  zConversationNoteAdd,
  zConversationFollowUp,
  zConversationFollowedUp,
  zConversationTaskList,
  zConversationPrivateReplied,
  zConversationPrivateReply,
  zConversationReplied,
  zConversationReply,
  zConversationRetention,
  zConversationRetentionSet,
  zConversationEraseContact,
  zConversationEraseChannel,
  zConversationChannelErased,
  zConversationChannelCounts,
  zConversationErased,
  zConversationPersonalDataResult,
  zConversationSandboxComment,
  zConversationSandboxQueued,
  zConversationSettle,
  zConversationAutoDraft,
  zConversationAutoDraftSet,
  zYoutubeCommentsSet,
  zYoutubeCommentsStatusList,
  zConversationDraftDiscard,
  zConversationDraftRequest,
  zSavedReplyId,
  zSavedReplyInput,
  zSavedReplyList,
  zSavedReplyListed,
  zSavedReplyUpdate,
  zConversationAddress,
} from './conversations.ts';
import { zEngageWakeRules, zEngageWakeRulesView } from './engage-wake.ts';
import { zCashVoucherRequest } from './cash-voucher.ts';
import {
  zDepreciationRequest,
  zJournalVoucherRequest,
  zSurplusResolutionRequest,
  zYearClosingRequest,
} from './journal-voucher.ts';
import { zTaxObligationMark, zTaxProfile } from './tax-calendar.ts';
import {
  zSinceYesterday,
  zTodayBrief,
  zTodayBriefInput,
  zTodayItems,
  zTodayList,
  zTodayMailSet,
  zTodayMailSetting,
  zTodayWeekly,
  zTodayWeeklyInput,
} from './today.ts';
import { zHomeLayoutSaveInput, zHomeLayoutView } from './home-layout.ts';
import { zLegalEntity, zLegalEntityInput } from './legal-entity.ts';
import { zBuiltinRoleKey, zMemberRoles, zRoleAssignInput } from './roles.ts';
import {
  zMeetingPlatformConnectProvider,
  zMeetingPlatformConnectionRef,
  zMeetingPlatformConnectionView,
  zMeetingPlatformRecordingPick,
  zMeetingPlatformRecordingRef,
  zMeetingPlatformRecordingView,
} from './meeting-platform.ts';
import {
  zCalDavConnect,
  zCalendarConnectionView,
  zCalendarEventAdd,
  zCalendarEventCancel,
  zCalendarEventView,
  zCalendarRange,
  zCalendarSlot,
  zCalendarSlotsQuery,
  zCalendarOAuthProvider,
  zMyCalendar,
  zWorkingHours,
} from './calendar.ts';
import { zHrPaymentRequest, zHrPostingRequest } from './hr-payroll.ts';
import {
  zExtensionOrgToken,
  zExtensionToken,
  zExtensionTokenRevoke,
  zExtensionTokenRevoked,
  zExtensionTokenRevokedMember,
} from './extension.ts';
import {
  zMcpGrantRevoke,
  zMcpGrantRevoked,
  zMcpPairingIssue,
  zMcpPairingIssued,
  zMcpGrantView,
  zMcpMemberGrantsSet,
  zMcpMemberGrantsView,
  zMcpWakeCleared,
  zMcpWakeTested,
  zMcpWakeGetInput,
  zMcpWakeGrantRef,
  zMcpWakeSet,
  zMcpWakeView,
  zMcpWakeWithSecret,
} from './mcp.ts';
import { zTimeline } from './timeline.ts';
import {
  zAuditCursor,
  zAuditExport,
  zAuditFilter,
  zAuditPage,
} from './audit.ts';
import {
  zPersonalDataErasure,
  zPersonalDataNotice,
  zPersonalDataQuery,
  zPersonalDataResult,
} from './personal-data.ts';
import { crmContract, hrContract } from './contract-crm-hr.ts';
import { meetingsContract, notesContract } from './contract-meetings-notes.ts';
import { socialContract } from './contract-social.ts';
import { financeContractParts } from './contract-finance.ts';
import { adsContract, projectsContract, signContract } from './contract-ads-projects-sign.ts';

// Proposal reminders (issue #676): days before the approvers are reminded and before the owners are told; and expiry
// (#876): days after which a proposal still pending expires. Expiry needs the escalation and comes after it.
export const zProposalPolicy = z.object({
  remindAfterDays: z.number().int().min(1).max(30).nullable(),
  escalateAfterDays: z.number().int().min(1).max(60).nullable(),
  expireAfterDays: z.number().int().min(2).max(90).nullable(),
});

// An AI draft from the post's photos (#1191): 1 to AI_DRAFT_IMAGES_MAX of the org's Social images (SOCIAL_PHOTO_TYPES), each
// of at most AI_IMAGE_MAX_BYTES, as the writer in @ludy/agent takes them (DRAFT_IMAGES_MAX, ALT_TEXT_IMAGE_MAX_BYTES).
export const AI_DRAFT_IMAGES_MAX = 4;
export const AI_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// The org for org-scoped procedures comes from the `x-ludy-org` header (slug), never from input.
export const contract = {
  me: {
    get: oc.output(zMe),
    // The multi-client home screen (issue #318): the orgs of me.get (at most 200) with their figures, each read in its
    // own org, and how many orgs the user has (#495). One at a time per user: a second while the first runs is
    // refused with OVERLOADED (503).
    clients: oc.output(zClientOverviews),
  },
  // "Hôm nay cần bạn" on Home (issue #2383): what needs the member today across the apps, merged from each line's own
  // today read and ordered flags first. Every role; each line shows only what the member could open there. Reads only.
  today: {
    list: oc.output(zTodayList),
    contactAttention: oc.output(zTodayItems),
    // What each AI coworker prepared over the last day, counts only, for the rows the member can open (#3256). Every role; no model.
    sinceYesterday: oc.output(zSinceYesterday),
    // Vy's brief of the same list: a few checked sentences, or the plain template, or none (#2383). One model call at most, counted
    // against the AI budget; every role.
    brief: oc.input(zTodayBriefInput).output(zTodayBrief),
    // "Tuần này" (#3257): the last 7 days in figures computed by code from the lines' reads in the member's own context, with Vy's checked sentences or the template. One model call at most, counted
    // against the AI budget (`today.weekly`); every role; nothing is stored.
    weekly: oc.input(zTodayWeeklyInput).output(zTodayWeekly),
    // The caller's own opt-in to the daily brief by email (#2406); every role, only their own setting.
    mail: {
      get: oc.output(zTodayMailSetting),
      set: oc.input(zTodayMailSet).output(zTodayMailSetting),
    },
  },
  // Global Home customizable block layout (#4923 Phase 1, #4925); every member role reads/writes only their own.
  overview: {
    homeLayout: {
      get: oc.output(zHomeLayoutView),
      save: oc.input(zHomeLayoutSaveInput).output(zHomeLayoutView),
    },
  },
  org: {
    // A retry with the same idempotencyKey returns the org the first request created. `kind` (ORG_KINDS): 'solo' starts the org with only Tài chính, Cộng tác and Ludy AI on,
    // 'team' (and no kind) with every app on (ADR-0053 amendment, #4802); the apps stay one switch each in Settings afterwards.
    create: oc.input(z.object({ name: z.string().trim().min(1).max(200), idempotencyKey: zId, kind: z.enum(ORG_KINDS).optional() })).output(zOrgSummary),
    get: oc.output(zOrgDetail),
    // Every role (ADR-0053, #3313): the apps the org may switch, and for each whether the deployment runs it, the org holds
    // it and its owner or admin left it on. Owners and admins switch one with setApp (R2, audited); every app is on by default.
    apps: oc.output(zOrgApps),
    setApp: oc.input(zOrgAppSet).output(zOrgAppSetResult),
    // The org's overview (#1249): its figures, the same as the multi-client home screen reads for it. Every role.
    overview: oc.output(zOrgOverview),
    // Owners and admins (issue #313): the org's own tax code (MST), or null to clear it. Stored normalized; a value
    // that is not a Vietnamese tax code is refused. Invoices read from then on whose seller has it become sales.
    setTaxCode: oc.input(z.object({ taxCode: z.string().trim().max(20).nullable() })).output(z.object({ taxCode: z.string().nullable() })),
    // Owners and admins (issue #318): how often the org files its VAT return, or null to clear it.
    setVatFilingPeriod: oc
      .input(z.object({ vatFilingPeriod: zVatFilingPeriod.nullable() }))
      .output(z.object({ vatFilingPeriod: zVatFilingPeriod.nullable() })),
    // Owners only, R3 (issue #1402): the org's approval policy preset (founder or accountant). Switching to accountant
    // is refused while no member holds the chief accountant role.
    setApprovalPreset: oc
      .input(z.object({ preset: z.string().regex(/^[a-z][a-z0-9_]*$/).max(50) }))
      .output(z.object({ preset: z.string(), version: z.number().int().positive() })),
    // Owners and admins (issue #324): the org's address, or null to clear it. Stored on one line, at most 500
    // characters; a value with control characters is refused.
    setAddress: oc.input(z.object({ address: z.string().max(2000).nullable() })).output(z.object({ address: z.string().nullable() })),
    // Owners and admins (issue #669): the org's contact email, where its own mail goes (a request for missing invoices),
    // or null to clear it.
    setContactEmail: oc.input(z.object({ email: z.email().max(320).nullable() })).output(z.object({ contactEmail: z.string().nullable() })),
    // Everyone reads, owners and admins set (issue #676): after how many days a pending proposal reminds the people who
    // may approve it, and after how many its owners are told; null turns either off. Escalation must come later.
    proposalPolicy: oc.output(zProposalPolicy),
    setProposalPolicy: oc.input(zProposalPolicy).output(zProposalPolicy),
    // The tax calendar (issue #921): everyone reads which obligations apply, owners and admins set them; owners, admins
    // and members mark an obligation done for a period (or take the mark back), which removes it from the home screen.
    taxProfile: oc.output(zTaxProfile.extend({ since: zLocalDate.nullable() })),
    setTaxProfile: oc.input(zTaxProfile).output(zTaxProfile.extend({ since: zLocalDate.nullable() })),
    markTaxObligation: oc.input(zTaxObligationMark.extend({ done: z.boolean() })).output(zTaxObligationMark.extend({ done: z.boolean() })),
    // Owners and admins (issue #672): the org's audit log, newest first, filtered and paged; the commands it holds, for
    // the filter; and the filtered list as a CSV file (the export leaves its own audit row).
    audit: oc.input(zAuditFilter.extend({ before: zAuditCursor.optional() })).output(zAuditPage),
    auditCommands: oc.output(z.array(z.string())),
    auditExport: oc.input(zAuditFilter).output(zAuditExport),
    // Owners and admins (issue #923, PDPL): every row of the org that holds a person's email, phone, or tax code or
    // national ID, with what an erasure would do to each, for the person's request to see or export their data.
    personalData: oc.input(zPersonalDataQuery).output(zPersonalDataResult),
    // Owners only (issue #923). R3: needs fresh MFA. Erases the person's data the finder shows as "erase" and lists
    // what it kept and why. A retry with the same idempotencyKey returns the first result.
    personalDataErase: oc.input(zPersonalDataQuery.extend({ idempotencyKey: zId })).output(zPersonalDataErasure),
    // Owners only (issue #1678, ADR-0037 section 5): tells the authors of private notes and to-dos that mention the value
    // how many of theirs do, before an erasure, which deletes only what a notice named.
    personalDataNotify: oc.input(zPersonalDataQuery.extend({ idempotencyKey: zId })).output(zPersonalDataNotice),
    // Owners and admins (admins cannot invite admins). R3: needs fresh MFA. Nobody becomes a member until the
    // invitee accepts (invites.accept). The answer is the same whether or not the email has an account.
    // An owner may scope the invite to legal entities (#1281): the invitee joins as a member or viewer holding the
    // external_accountant role for those entities only. An owner may also send one department role (#2611, a catalog role
    // of scope org), granted when the invite is accepted; it never goes with legalEntityIds.
    invite: oc
      .input(z.object({ email: z.email().max(320), role: zInviteRole, legalEntityIds: zInviteLegalEntityIds.optional(), roleKey: zBuiltinRoleKey.optional() }))
      .output(zInviteCreated),
    // Owners and admins: the org's invites that are still pending or expired, newest first.
    listInvites: oc.output(z.array(zInvite)),
    revokeInvite: oc.input(z.object({ inviteId: zId })).output(z.object({ ok: z.literal(true) })),
    // Owner only. Retires the org's inbound email address for good and returns the new one (null when the server
    // has no inbound domain). A retry with the same idempotencyKey does not rotate again.
    rotateInbound: oc.input(z.object({ idempotencyKey: zId })).output(z.object({ inboundAddress: z.string().nullable() })),
    // Owners and admins (#2439): the Inbox's own email address, made the first time it is asked for and the same one after; null when the server has no
    // inbound domain.
    issueConversationAddress: oc.input(z.object({})).output(zConversationAddress),
    // Owner only (R3): retires the Inbox's email address for good and returns the new one. A retry with the same idempotencyKey does not rotate again.
    rotateConversationAddress: oc.input(z.object({ idempotencyKey: zId })).output(zConversationAddress),
    // Owners only (R3). A retry with the same idempotencyKey returns the first result.
    changeMemberRole: oc
      .input(z.object({ userId: zId, role: zRole, idempotencyKey: zId }))
      .output(z.object({ userId: zId, role: zRole, previousRole: zRole })),
    removeMember: oc.input(z.object({ userId: zId, idempotencyKey: zId })).output(z.object({ userId: zId, previousRole: zRole })),
    // Role assignments (issue #1279): owners and admins read the roles the deployment offers and who holds which; owners
    // grant and revoke (R3: fresh MFA). A retry with the same idempotencyKey returns the first result.
    memberRoles: oc.output(zMemberRoles),
    assignRole: oc.input(zRoleAssignInput.extend({ idempotencyKey: zId })).output(z.object({ assignmentId: zId, created: z.boolean() })),
    revokeRole: oc.input(z.object({ assignmentId: zId, idempotencyKey: zId })).output(z.object({ assignmentId: zId })),
    // Owner only (R3, issue #38): the owner types the org's slug to confirm. The org moves to 'offboarding', where only
    // owners can enter it, and the worker exports its data. Run again while offboarding, it asks for a new export.
    offboard: oc
      .input(z.object({ confirmSlug: z.string().max(48), idempotencyKey: zId }))
      .output(z.object({ status: z.literal('offboarding'), exportRequested: z.literal(true) })),
    // Owner only: the offboarding state and the newest finished export.
    export: oc.output(zOrgExport),
  },
  // Org-less (issue #324): the public tax registry's name and address for a tax code, to prefill a new org. Answers
  // TAX_LOOKUP_DISABLED (404) when the server has no lookup configured (TAX_CODE_LOOKUP_URL), INVALID_TAX_CODE (422),
  // TAX_CODE_NOT_FOUND (404) when the registry does not know the code, and TAX_LOOKUP_UNAVAILABLE (503).
  // The org's legal entities (issue #1278): owners and admins list them, add one, and change one (the whole entity).
  // The default entity is the org's own, created with it; changing its tax code changes the org's (org.setTaxCode).
  legalEntities: {
    list: oc.output(z.array(zLegalEntity)),
    create: oc.input(zLegalEntityInput).output(zLegalEntity),
    update: oc.input(zLegalEntityInput.extend({ legalEntityId: zId })).output(zLegalEntity),
  },
  // The member's own calendar (issue #1313): working hours, events and days off in a range, and the free slots a
  // booking page of theirs would offer. Viewers read; owners, admins and members change their own.
  calendar: {
    get: oc.input(zCalendarRange).output(zMyCalendar),
    slots: oc.input(zCalendarSlotsQuery).output(z.array(zCalendarSlot)),
    saveHours: oc.input(zWorkingHours).output(z.strictObject({ hours: zWorkingHours, saved: z.boolean() })),
    addEvent: oc.input(zCalendarEventAdd).output(zCalendarEventView),
    cancelEvent: oc.input(zCalendarEventCancel).output(z.strictObject({ eventId: zId, cancelled: z.literal(true) })),
    // Outside calendars (#2123): the OAuth providers this server offers (empty without the app credentials), the
    // member's own connections, and connect and disconnect. Start returns where to send the browser; the provider
    // sends it back to /calendar/oauth/:provider/callback, whose screen finishes the attempt with the code and state.
    providers: oc.output(z.array(zCalendarOAuthProvider)),
    connections: oc.output(z.array(zCalendarConnectionView)),
    connectStart: oc
      .input(z.strictObject({ provider: zCalendarOAuthProvider, writeBack: z.boolean().optional(), readEvents: z.boolean().optional() }))
      .output(z.strictObject({ authorizeUrl: z.url({ protocol: /^https$/ }), state: zOAuthState, expiresAt: z.iso.datetime({ offset: true }) })),
    connectFinish: oc
      .input(z.strictObject({ provider: zCalendarOAuthProvider, state: zOAuthState, code: z.string().min(1).max(2048) }))
      .output(z.strictObject({ connectionId: zId, displayName: z.string(), reconnected: z.boolean() })),
    // CalDAV (C6d, #2126), which has no OAuth dialog: whether this server offers it (a credential key is set), and the connect with an address, a user name and an app password, which the server checks
    // and seals in the one call.
    caldavAvailable: oc.output(z.boolean()),
    connectCaldav: oc.input(zCalDavConnect).output(z.strictObject({ connectionId: zId, displayName: z.string(), reconnected: z.boolean() })),
    disconnect: oc.input(z.strictObject({ connectionId: zId })).output(z.strictObject({ connectionId: zId, disconnected: z.literal(true) })),
    // Whether bookings are written to this connection's calendar (#2124); on only for a grant with the events scope.
    setWriteBack: oc.input(z.strictObject({ connectionId: zId, enabled: z.boolean() })).output(z.strictObject({ connectionId: zId, writeBack: z.boolean() })),
  },
  // Meeting platforms a member connects (meetings integrations C1, #3173): their own connections and the recordings the platform finished, to import with a click. The OAuth steps of the real
  // providers are C2 to C4; the offline sandbox connects here when the deployment enables it.
  meetingPlatform: {
    connections: oc.output(z.array(zMeetingPlatformConnectionView)),
    recordings: oc.output(z.array(zMeetingPlatformRecordingView)),
    // Lists the member's connections again at the sweep's next pass (nothing is fetched by the request).
    refresh: oc.input(z.strictObject({ connectionId: zId.optional() })).output(z.strictObject({ refreshed: z.number().int() })),
    dismiss: oc.input(zMeetingPlatformRecordingRef).output(z.strictObject({ recordingId: zId, dismissed: z.literal(true) })),
    // Google Meet's Picker route (#3174): the member picked the recording's file in Google Picker and sends the Drive file id (never a token); the worker's import job checks it against the id Meet gave.
    pick: oc.input(zMeetingPlatformRecordingPick).output(z.strictObject({ recordingId: zId, picked: z.literal(true) })),
    disconnect: oc.input(zMeetingPlatformConnectionRef).output(z.strictObject({ connectionId: zId, disconnected: z.literal(true) })),
    connectSandbox: oc.input(z.strictObject({})).output(z.strictObject({ connectionId: zId, reconnected: z.boolean() })),
    // The platforms this deployment lets a member connect through the platform's own dialog (Zoom, C3): empty without the app credentials and a credential key, so the screen shows no connect button the
    // server could not finish. Start returns where to send the browser; the platform sends it back to /meetings/oauth/<platform>/callback, whose screen finishes the attempt with the code and state.
    providers: oc.output(z.array(zMeetingPlatformConnectProvider)),
    connectStart: oc
      .input(z.strictObject({ provider: zMeetingPlatformConnectProvider }))
      .output(z.strictObject({ authorizeUrl: z.url({ protocol: /^https$/ }), state: zOAuthState, expiresAt: z.iso.datetime({ offset: true }) })),
    connectFinish: oc
      .input(z.strictObject({ provider: zMeetingPlatformConnectProvider, state: zOAuthState, code: z.string().min(1).max(2048) }))
      .output(z.strictObject({ connectionId: zId, displayName: z.string(), reconnected: z.boolean() })),
  },
  taxRegistry: {
    lookup: oc.input(z.object({ taxCode: z.string().trim().max(20) })).output(zTaxRegistryEntry),
  },
  // Org-less: the signed-in invitee previews and accepts an invite by its token. Only the invited email may.
  invites: {
    peek: oc.input(z.object({ token: zInviteToken })).output(zInvitePreview),
    accept: oc.input(z.object({ token: zInviteToken })).output(zOrgSummary),
  },
  // Sessions (devices) of a member of the org in the header. API only; the screen is a follow-up.
  sessions: {
    list: oc.input(z.object({ userId: zId })).output(z.array(zSession)),
    revoke: oc.input(zSessionRevoke).output(z.object({ revoked: z.array(zId) })),
  },
  // The member's connected extension devices in the org of the request (issue #2582, ADR-0047 point 10): their tokens'
  // standing, never a hash, and a revoke of one. Only the member's own; the extension itself cannot reach either.
  // The grants an owner or admin gave MCP clients (ADR-0051, #2975): the org's list (never a token) and the revoke of one. The consent itself is an
  // HTTP route of the authorization server, not a procedure.
  mcp: {
    grant: {
      list: oc.input(z.strictObject({})).output(z.array(zMcpGrantView)),
      revoke: oc.input(zMcpGrantRevoke).output(zMcpGrantRevoked),
    },
    // The pairing-code fallback for an AI app without OAuth (#4591): the code is made by the API and returned once.
    pairing: {
      issue: oc.input(zMcpPairingIssue).output(zMcpPairingIssued),
    },
    // Whether members may connect their own AI app (an owner turns it on; off by default).
    memberGrants: {
      get: oc.input(z.strictObject({})).output(zMcpMemberGrantsView),
      set: oc.input(zMcpMemberGrantsSet).output(zMcpMemberGrantsView),
    },
    // The wake-up webhook of a grant (ADR-0051 decision 4, #3024): the receiver and schedule an owner or admin sets, and a secret shown once.
    wake: {
      get: oc.input(zMcpWakeGetInput).output(z.array(zMcpWakeView)),
      set: oc.input(zMcpWakeSet).output(zMcpWakeWithSecret),
      rotateSecret: oc.input(zMcpWakeGrantRef).output(zMcpWakeWithSecret),
      clear: oc.input(zMcpWakeGrantRef).output(zMcpWakeCleared),
      // A `ping` to the receiver, to see it arrive: at most one a minute per grant.
      test: oc.input(zMcpWakeGrantRef).output(zMcpWakeTested),
    },
  },
  extension: {
    tokens: {
      list: oc.input(z.strictObject({})).output(z.array(zExtensionToken)),
      revoke: oc.input(zExtensionTokenRevoke).output(zExtensionTokenRevoked),
      // Owners and admins: every member's devices in the org, and a revoke of one (issue #2740).
      listOrg: oc.input(z.strictObject({})).output(z.array(zExtensionOrgToken)),
      revokeMember: oc.input(zExtensionTokenRevoke).output(zExtensionTokenRevokedMember),
    },
  },
  // Connected channel accounts (ADR-0025). Every member lists them; owners and admins connect and disconnect.
  channels: {
    // includeEmail: every channel a member may read, email and the messaging-only ones included. includeMessaging: the messaging-only channels (WhatsApp, #3131), which
    // never publish, so the composer and every Social picker leave them out unless they ask.
    list: oc.input(z.object({ includeRevoked: z.boolean().optional(), includeEmail: z.boolean().optional(), includeMessaging: z.boolean().optional() })).output(z.array(zChannelConnection)),
    // The offline sandbox channel, when the deployment enables it. Connecting again with the same key reconnects the
    // same sandbox account.
    connectSandbox: oc
      .input(z.object({ displayName: z.string().trim().min(1).max(200), key: zId }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    disconnect: oc.input(z.object({ connectionId: zId, idempotencyKey: zId })).output(z.object({ connectionId: zId, status: z.literal('revoked') })),
    // Bluesky with an app password (S9): checked once by opening a session, then sealed; the account password is refused.
    connectBluesky: oc
      // The format of an app password is checked by the server, which says so in words rather than as a validation error.
      .input(z.object({ handle: z.string().trim().min(3).max(260), appPassword: z.string().trim().min(1).max(100) }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    // A Telegram channel (#747): a bot token from @BotFather and the channel's @username, t.me link or numeric id. The
    // server checks the bot may post there, then seals the token; the formats are checked by the server, in words.
    // A Mastodon account (#748): the instance's address and an access token made in its settings. The server checks the
    // token with the instance through the egress guard, then seals it.
    connectMastodon: oc
      .input(z.object({ instance: z.string().trim().min(1).max(260), accessToken: z.string().trim().min(1).max(300) }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    // A WordPress site (#833): its address (https, with the path WordPress lives under, if any), a user name and an
    // application password from that user's profile. The server checks the user may publish, through the egress guard,
    // then seals the password; the formats are checked by the server, in words.
    connectWordPress: oc
      .input(z.object({ site: z.string().trim().min(1).max(300), username: z.string().trim().min(1).max(100), appPassword: z.string().trim().min(1).max(100) }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    connectTelegram: oc
      .input(z.object({ botToken: z.string().trim().min(1).max(100), channel: z.string().trim().min(1).max(100) }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    // A WhatsApp Business number, Cloud API (#3131): a system user token, the phone number id and the WABA id, pasted by an owner or admin. The server checks the
    // token against the phone number once, then seals it with the phone number id and drops it; the formats are checked by the server, in words.
    connectWhatsApp: oc
      .input(z.object({ accessToken: z.string().trim().min(1).max(700), phoneNumberId: z.string().trim().min(1).max(40), wabaId: z.string().trim().min(1).max(40) }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    // Turns the bot's private chats on or off for a Telegram connection (#3132): on points the bot's webhook at this deployment, off takes it
    // away. The call to Telegram is a job's; the answer is the state the connection is in now (enabling or disabling until the job is done).
    setTelegramChats: oc
      .input(z.object({ connectionId: zId, on: z.boolean() }))
      .output(z.object({ chatState: z.enum(['off', 'enabling', 'on', 'disabling']) })),
    // Allows a Telegram Business account's chats in, or stops them (#3191): any Premium user can connect a bot that has Business Mode on, so an owner or
    // admin chooses which accounts count. The account is named by the `ref` the connection list gave.
    setTelegramBusiness: oc
      .input(
        z
          .object({ connectionId: zId, ref: z.string().regex(/^[0-9a-f]{12}$/), allow: z.boolean(), dismiss: z.boolean().optional() })
          .refine((v) => !(v.allow && v.dismiss), 'cannot allow and dismiss together'),
      )
      .output(z.object({ approved: z.boolean() })),
    // A Discord channel (#832): the URL of a webhook a server admin made in the channel's settings. The server checks the
    // webhook with Discord, then seals its token; the format is checked by the server, in words.
    connectDiscord: oc
      .input(z.object({ webhookUrl: z.string().trim().min(1).max(300) }))
      .output(z.object({ connectionId: zId, reconnected: z.boolean() })),
    // Connecting through a provider's OAuth dialog (Social plan S6). Start returns where to send the browser; the
    // provider sends it back to /channels/oauth/:provider/callback, and that screen finishes the attempt with the code
    // and state. Finish connects every account the grant covers (for Facebook, the Pages picked in Meta's dialog).
    oauthStart: oc
      .input(z.object({ provider: zOAuthProvider, comments: z.boolean().optional() }))
      .output(z.object({ authorizeUrl: z.url({ protocol: /^https$/ }), state: zOAuthState, expiresAt: z.iso.datetime({ offset: true }) })),
    oauthFinish: oc
      .input(z.object({ provider: zOAuthProvider, state: zOAuthState, code: z.string().min(1).max(2048) }))
      .output(
        z.object({
          connections: z.array(z.object({ connectionId: zId, displayName: z.string(), reconnected: z.boolean() })),
          // Accounts of the grant that did not connect, with the error code; the others stay connected.
          failed: z.array(z.object({ displayName: z.string(), code: z.string() })),
          // Accounts of the grant beyond what one request connects.
          skipped: z.number().int().min(0),
        }),
      ),
  },
  crm: crmContract,
  hr: hrContract,
  notes: notesContract,
  meetings: meetingsContract,
  social: socialContract,
  inbox: {
    list: oc.input(z.object({ status: zProposalStatus.optional() })).output(z.array(zInboxItem)),
    // How many waiting things the list leaves out because their app is switched off for the org (ADR-0053, slice e).
    hidden: oc.input(z.object({})).output(z.object({ count: z.number().int().nonnegative() })),
    get: oc.input(z.object({ id: zId })).output(zInboxDetail),
    // Every member who can open the proposal (issue #672): what happened to it, its file and the records it touched.
    timeline: oc.input(z.object({ id: zId })).output(zTimeline),
    approve: oc
      .input(
        z.object({
          id: zId,
          revision: z.number().int().positive(),
          lineAccounts: z.array(z.object({ lineNo: z.number().int().positive(), debitAccount: zAccountCode })).optional(),
          note: z.string().max(500).optional(),
          acceptFailedChecks: z.boolean().optional(),
          // The approver confirmed this revision of an invoice whose digital signature is unverified (#674); required for one.
          acceptUnverifiedSignature: z.boolean().optional(),
          // A purchase invoice dated in a locked month (#478): the date its journal entry is posted on, in an open month,
          // chosen by the approver. Omitted, the entry is dated on the invoice date.
          postingDate: zLocalDate.optional(),
          idempotencyKey: zId,
        }),
      )
      // A purchase returns its document, and the posting date when it was posted later than its invoice date (#478); a
      // reversal (#138) returns the entry it reversed and, when that entry recorded a purchase, the document it voided
      // (#165); a cash or bank voucher (#327) returns the voucher; an ads proposal (#2294) posts nothing, so it returns none of these.
      .output(
        z.object({
          documentId: zId.optional(),
          postingDate: zLocalDate.optional(),
          journalEntryId: zId.optional(),
          reversedEntryId: zId.optional(),
          voidedDocumentId: zId.optional(),
          voucherId: zId.optional(),
        }),
      ),
    // Approves many pending proposals in one action (issue #315): owners and admins, R3 with one fresh step-up for the
    // whole batch (a stale one refuses all of it). Each item gets the same four-eyes (P10) and eligibility (P12)
    // decision and its own audit row as approving it alone; a refused item is reported with its code and the others
    // are still approved. revision: the one the caller saw in the list. At most 50 items, each once. A retry with the
    // same idempotencyKey returns the first result.
    approveMany: oc
      .input(
        z.object({
          items: zBulkApproveItems,
          idempotencyKey: zId,
        }),
      )
      .output(
        z.object({
          results: z.array(
            z.discriminatedUnion('outcome', [
              z.object({
                id: zId,
                outcome: z.literal('approved'),
                journalEntryId: zId.optional(),
                documentId: zId.optional(),
                reversedEntryId: zId.optional(),
                voidedDocumentId: zId.optional(),
                voucherId: zId.optional(),
              }),
              z.object({ id: zId, outcome: z.literal('refused'), code: z.string(), rule: z.string().nullable() }),
            ]),
          ),
        }),
      ),
    // Saves changed line accounts, the exchange rate of a foreign-currency invoice read without one (#918), or a
    // purchase invoice's payment due date (#4395) as a new revision authored by the caller (who then cannot approve it,
    // P10); it never approves. RATE_NOT_EDITABLE (422): the invoice is in VND or already has its rate.
    edit: oc
      .input(
        z.object({
          id: zId,
          revision: z.number().int().positive(),
          lineAccounts: z.array(z.object({ lineNo: z.number().int().positive(), debitAccount: zAccountCode })).min(1).max(1000).optional(),
          exchangeRate: zExchangeRate.optional(),
          // The legal entity whose books a purchase or sale invoice is recorded in (#1280); approval then posts it there.
          legalEntityId: zId.optional(),
          // Optional payment due date for purchase invoices (#4395); null clears it, undefined keeps current value.
          dueDate: zLocalDate.nullable().optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ revision: z.number().int(), changed: z.boolean() })),
    reject: oc.input(z.object({ id: zId, reason: z.string().max(500).optional() })).output(z.object({ ok: z.literal(true) })),
    // Asks again for a proposal that expired (#876; owners, admins and members who wrote it): a new pending proposal from
    // the same source, approved like any other. A retry with the same idempotencyKey returns the first one.
    resubmit: oc.input(z.object({ id: zId, idempotencyKey: zId })).output(z.object({ proposalId: zId })),
    // Owners and admins (#1720): the open items the system raised, a job that failed its last retry among them,
    // newest first (50 at most; total counts them all), and dismissing one. Members and viewers get an empty list.
    raised: oc.input(z.object({})).output(zRaisedInboxItems),
    dismiss: oc.input(z.strictObject({ id: zId })).output(z.object({ ok: z.literal(true) })),
    // Owners, admins and members whose scope is the whole org (#2286): the mails with no invoice attachment whose text held
    // the seller's lookup link or code, one item per hint, newest first (50 at most; total counts them all), and
    // dismissing one. Viewers and members limited to some legal entities get an empty list.
    originals: oc.input(z.object({})).output(zOriginalNeededItems),
    dismissOriginal: oc.input(z.strictObject({ id: zId })).output(z.object({ ok: z.literal(true) })),
    // Asks for a proposal that no file produced (kernel.proposal.request; owners, admins and members): reversing a
    // posted journal entry (#138, #165), or a cash or bank voucher entered by hand (#327). It posts nothing; the
    // proposal is approved like any other (R3, P10 four-eyes, P11 step-up). Reversing a purchase entry also voids
    // Ludy's record of the document on approval; approving a voucher numbers it and posts it. A retry with the same
    // idempotencyKey returns the first proposal.
    request: oc
      .input(
        z.discriminatedUnion('command', [
          z.object({ command: z.literal('finance.journal.reverse'), input: zJournalReversal, idempotencyKey: zId }),
          z.object({ command: z.literal('finance.voucher.record'), input: zCashVoucherRequest, idempotencyKey: zId }),
          // A general journal voucher (NVK, #888) entered by hand.
          // A voucher as entered, or the resolution of a count's surplus (#3712 slice 2a): a count and an account, the lines and the amount come from the books.
          z.object({ command: z.literal('finance.journal_voucher.record'), input: z.union([zJournalVoucherRequest, zSurplusResolutionRequest]), idempotencyKey: zId }),
          // The year-end closing (#889): the server builds the lines from the ledger.
          z.object({ command: z.literal('finance.closing.record'), input: zYearClosingRequest, idempotencyKey: zId }),
          // A month's depreciation and allocation (#919): the server builds the lines from the register.
          z.object({ command: z.literal('finance.depreciation.record'), input: zDepreciationRequest, idempotencyKey: zId }),
          // A sales e-invoice draft asked to be issued (#2502, ADR-0044 point 3): the server checks the draft and hashes what it is issued from; an owner or an admin approves.
          // EINVOICE_DRAFT_INVALID, EINVOICE_DRAFT_MISMATCH, EINVOICE_NOT_DRAFT (409/422), EINVOICE_ISSUE_PENDING (409) while a request for the same content is open.
          z.object({ command: z.literal('finance.einvoice.issue'), input: z.strictObject({ draftId: zId }), idempotencyKey: zId }),
          // The close of a month of stock (#2513): the server builds the cost of goods sold of the month from the stock moves; an owner or an admin approves.
          // STOCK_CLOSE_NOT_ENDED, STOCK_CLOSE_NEGATIVE, STOCK_CLOSE_UNPRICED, STOCK_CLOSE_NO_COST (422), STOCK_CLOSE_DONE, STOCK_CLOSE_ORDER, PERIOD_LOCKED (409).
          z.object({ command: z.literal('finance.stock.close_period'), input: zStockCloseRequest, idempotencyKey: zId }),
          // The confirmation of a count of stock (#2513): the server works out the differences from the books and builds the entry; an owner or an admin approves, and approving writes
          // the adjustment moves. STOCK_COUNT_NOT_DRAFT, STOCK_COUNT_CLOSED, PERIOD_LOCKED, STOCK_COUNT_STALE (409), STOCK_COUNT_UNPRICED, STOCK_COUNT_NO_DIFFERENCE (422).
          z.object({ command: z.literal('finance.stock.count_confirm'), input: zStockCountIdInput, idempotencyKey: zId }),
          // The posting of an approved pay run (#2532, ADR-0046): the server builds one line per account from the frozen run, with the account map of the entity's chart; an owner or an admin
          // approves it. HR_RUN_NOT_FOUND (404), HR_RUN_NOT_APPROVED, HR_POSTING_OPEN, HR_POSTING_DONE, PERIOD_LOCKED (409), HR_POSTING_ADJUSTMENTS, HR_POSTING_MISMATCH (422).
          z.object({ command: z.literal('finance.payroll_posting.record'), input: zHrPostingRequest, idempotencyKey: zId }),
          // The payment of a pay run's net pay or one remittance (#2532): the server builds the voucher from the frozen run; an owner or an admin approves. HR_RUN_NOT_FOUND (404),
          // HR_RUN_NOT_APPROVED, HR_PAYMENT_NOT_POSTED, HR_PAYMENT_POSTING_REVERSED, HR_PAYMENT_DONE, HR_PAYMENT_OPEN (409), HR_PAYMENT_NOTHING_DUE, HR_POSTING_MISMATCH, VOUCHER_INVALID (422).
          z.object({ command: z.literal('finance.payroll_payment.record'), input: zHrPaymentRequest, idempotencyKey: zId }),
          // The payment of a received invoice to its supplier's bank account (#3113 S4b): the server builds the request from the invoice and the supplier's one active account; an owner or an admin approves (four-eyes,
          // or a fresh second factor and a 24 hour hold on a new account). SUPPLIER_PAYMENT_INVOICE_NOT_FOUND (404), SUPPLIER_PAYMENT_NO_ACCOUNT, _ACCOUNT_AMBIGUOUS, _EXISTS, _PENDING (409).
          z.object({ command: z.literal('finance.supplier_payment.record'), input: zSupplierPaymentPrepare, idempotencyKey: zId }),
          // The settlement of an approved supplier payment by its bank line (#3700 S3c): the server builds the voucher (Dr 331 / Cr the bank) from the payment and the line; an owner or an admin (or the chief
          // accountant) approves. SUPPLIER_PAYMENT_NOT_FOUND (404), SUPPLIER_PAYMENT_NOT_APPROVED, _HELD, _ACCOUNT_CHANGED, _DOCUMENT, _NOT_EXPORTED, _ACCOUNT_MISMATCH, _SETTLE_PENDING (409), _CURRENCY, _LINE_MISMATCH, _LINE_BEFORE_FILE (422).
          z.object({ command: z.literal('finance.supplier_payment.settle.record'), input: zSupplierPaymentSettlePrepare, idempotencyKey: zId }),
          // The posting of a stored marketplace settlement (#2516): the server builds one journal voucher from its lines; an owner or an admin approves. Refused until the accountant has confirmed
          // the account map. MARKETPLACE_POSTING_MAP_UNCONFIRMED, MARKETPLACE_SETTLEMENT_POSTED, PERIOD_LOCKED (409), MARKETPLACE_SETTLEMENT_NOT_POSTABLE (422), MARKETPLACE_SETTLEMENT_NOT_FOUND (404).
          z.object({ command: z.literal('finance.marketplace_settlement.record'), input: zMarketplaceSettlementRequest, idempotencyKey: zId }),
          // The posting of a platform's payout (#2516): the server builds one journal voucher from the settlement's lines, and the bank line only has to match the net; an owner or an admin approves. Refused
          // until the accountant has confirmed the account map, and while the settlement is not posted. MARKETPLACE_PAYOUT_SETTLEMENT_NOT_POSTED, MARKETPLACE_PAYOUT_BANK_LINE, MARKETPLACE_PAYOUT_POSTED (409).
          z.object({ command: z.literal('finance.marketplace_payout.record'), input: zMarketplacePayoutRequest, idempotencyKey: zId }),
          // The clearing of the fees on 1388 by the platform's fee invoice (#2516): one journal voucher Dr 331 / Cr 1388 built from a posted purchase document; an owner or an admin approves. Refused until the
          // accountant has confirmed the account map. MARKETPLACE_FEE_DOCUMENT (422), MARKETPLACE_FEE_NOTHING_TO_CLEAR (409), PERIOD_LOCKED (409).
          z.object({ command: z.literal('finance.marketplace_fee_clearing.record'), input: zMarketplaceFeeClearingRequest, idempotencyKey: zId }),
        ]),
      )
      .output(z.object({ proposalId: zId })),
  },
  // Mails forwarded to the org's inbound address (#779), newest first, for the Inbox's *Soạn bài đăng từ thư này*:
  // owners, admins and members.
  inbound: {
    recent: oc.output(
      z.array(z.object({ id: zId, from: z.string().nullable(), subject: z.string().nullable(), attachmentCount: z.number().int().min(0), receivedAt: z.string(), hasText: z.boolean() })),
    ),
  },
  files: {
    recent: oc.output(z.array(zFileStatus)),
    // Every role: the bank statements read from files that wait for a member to import or skip them (#2142, #2187), newest first,
    // however many files came since (recent lists only the newest). Callers omitting cursor and limit receive the legacy
    // newest-100 array; passing cursor or limit returns a keyset page with nextCursor and totalCount.
    staged: oc.input(zFilesStagedInput.optional()).output(z.union([z.array(zFileStatus), zStagedStatementsPage])),
    // Every role: the status of the given files of the org, in the order asked (ids it cannot see are left out), and
    // for a ZIP archive the entries it was opened into, each with its own file's status (bulk intake, #314).
    batch: oc.input(z.object({ ids: z.array(zId).min(1).max(MAX_BATCH_FILES) })).output(z.array(zBatchFile)),
    // Owners, admins and members: reads the file again (issue #40). The result is a new extraction version and,
    // when it reads an invoice, a new revision of the file's pending proposal (or a new proposal after a rejected
    // one). Refused while a run is in flight and once the invoice is booked. A retry with the same idempotencyKey
    // returns the first result.
    reextract: oc.input(z.object({ fileId: zId, idempotencyKey: zId })).output(z.object({ fileId: zId, version: z.number().int() })),
  },
  parties: {
    // Vendors by default; all: true lists customers too (the party picker of vouchers, #327).
    list: oc.input(z.object({ q: z.string().max(100).optional(), all: z.boolean().optional() })).output(z.array(zParty)),
    // Owners and admins (R1, #319): the debit account proposed first for a vendor's invoices, a TT133 account or an
    // active sub-account; null clears it (the keyword rules apply again).
    setDefaultAccount: oc
      .input(z.object({ partyId: zId, accountCode: zAccountCode.nullable() }))
      .output(z.object({ partyId: zId, accountCode: zAccountCode.nullable() })),
    // Every role (#670): the customers, by name, a page at a time (after: the last customer shown; more: others
    // follow), each with its receivable on 131 and its last invoice date. q searches the name and the tax code.
    // The customers of one legal entity (#1534): legalEntityId as in zLegalEntityChoice.
    customers: oc.input(z.object({ q: z.string().max(100).optional(), after: zCustomerCursor.optional(), legalEntityId: zId.optional() })).output(zCustomerPage),
    // Owners, admins and members (R1, CRM K4 #2228): a person or a company by hand, validated as an edit is; a tax code
    // another party uses refuses (409) and names it.
    create: oc.input(zPartyCreate).output(z.object({ partyId: zId, version: z.number().int() })),
    // Owners, admins and members (R1, #887): the party's name and contact details, from the version the editor read.
    // A tax code can be added, never changed or removed.
    update: oc
      .input(
        z.object({
          partyId: zId,
          version: z.number().int().min(1),
          name: z.string().max(1000),
          taxCode: z.string().max(40).nullable(),
          address: z.string().max(2000).nullable(),
          email: z.string().max(1000).nullable(),
          phone: z.string().max(100).nullable(),
          // The kind, when it changes (#2438): only for a party nothing points at (PARTY_KIND_LOCKED), and a person with a company clears the link first.
          kind: zPartyKind.optional(),
        }),
      )
      .output(z.object({ partyId: zId, version: z.number().int() })),
    // Owners and admins (R1, #887): partyId becomes a duplicate of keepId, hidden from lists and search and reported
    // under it; nothing is deleted. unmarkDuplicate undoes it.
    markDuplicate: oc.input(z.object({ partyId: zId, keepId: zId })).output(z.object({ partyId: zId, keepId: zId })),
    unmarkDuplicate: oc.input(z.object({ partyId: zId })).output(z.object({ partyId: zId })),
    // Owners, admins and members (R1, #2438): the company a person works at, set, changed or cleared (companyId null), from the version the editor read. The company
    // is an organization of the org that is not merged into another; only a person has one.
    setCompany: oc.input(z.object({ partyId: zId, companyId: zId.nullable(), version: z.number().int().min(1) })).output(z.object({ partyId: zId, version: z.number().int() })),
    // Every role (K4, #2228): what happened to a contact, oldest first (fixed text, never a name or contact detail).
    timeline: oc.input(z.object({ partyId: zId })).output(zTimeline),
    // Owners, admins and members: pairs of parties that look like duplicates, strongest first.
    duplicateHints: oc.input(z.object({})).output(z.array(zDuplicateHint)),
    // TC1 (#4988): pluggable enterprise tax-code lookup (10 or 10-3 digits, writes nothing to party, refuses 12-digit citizen IDs)
    // and its per-org opt-in switch (off by default; owner or admin changes it; enabling acknowledges tax codes go to the configured provider).
    taxLookup: oc.input(zPartyTaxLookupInput).output(zPartyTaxLookupResult),
    taxLookupSwitch: {
      get: oc.input(z.strictObject({})).output(zPartyTaxLookupSwitch),
      set: oc.input(zPartyTaxLookupSwitchInput).output(zPartyTaxLookupSwitch),
    },
  },
  documents: {
    list: oc.input(z.object({ from: zLocalDate.optional(), to: zLocalDate.optional(), legalEntityId: zId.optional() })).output(z.array(zPurchaseDocument)),
    // Every role (issue #878): the exports a recorded document went out in, for its history.
    exports: oc.input(z.object({ documentId: zId })).output(z.array(zDocumentExport)),
  },
  // In-app notifications of the kernel and finance (#671): each member reads, marks and turns off only their own.
  notifications: {
    list: oc.input(z.object({})).output(zNotifications),
    read: oc.input(z.union([z.strictObject({ ids: z.array(zId).min(1).max(100) }), z.strictObject({ all: z.literal(true) })])).output(z.object({ read: z.number().int() })),
    mute: oc.input(z.strictObject({ kind: zNotificationKind, muted: z.boolean() })).output(z.object({ kind: zNotificationKind, muted: z.boolean() })),
    // Browser push (#1238, the kernel's since #3736), per device: whether the deployment offers it (VAPID keys set) with the key browsers subscribe with, the viewer's devices and whether the asking browser
    // (its endpoint) is one; subscribe answers PUSH_DISABLED without the keys. Each member sees and changes only their own; no endpoint or key comes back. One subscription serves every app's notices.
    push: {
      status: oc.input(z.strictObject({ endpoint: z.string().max(2048).nullable() })).output(zPushStatus),
      subscribe: oc.input(zPushSubscribe).output(z.object({ id: zId })),
      unsubscribe: oc.input(z.union([z.strictObject({ endpoint: z.string().min(1).max(2048) }), z.strictObject({ id: zId })])).output(z.object({ removed: z.number().int() })),
    },
    // Mobile native push (#4883, ADR-0059): APNs/FCM device registration bound to the signed-in session.
    // register answers NATIVE_PUSH_DISABLED when the deployment leaves the native push sender interface unset.
    nativePush: {
      status: oc.input(z.object({})).output(zNativePushStatus),
      register: oc.input(zNativePushRegister).output(z.object({ id: zId })),
      unregister: oc.input(zNativePushUnregister).output(z.object({ removed: z.number().int() })),
    },
  },
  // Saved views of a list (CRM plan 4.3, #2227), the kernel's: named filters and a sort, private or shared with the org, at
  // most 30 per member per scope. Members see their own and the shared ones; the owner changes and deletes a view, and
  // owners and admins a shared one. The input is checked against the scope registry by the command (422).
  savedViews: {
    list: oc.input(zSavedViewList).output(z.array(zSavedView)),
    save: oc.input(zSavedViewSaveShape).output(z.object({ viewId: zId })),
    rename: oc.input(zSavedViewRename).output(z.object({ viewId: zId })),
    setShared: oc.input(zSavedViewSetShared).output(z.object({ viewId: zId })),
    remove: oc.input(zSavedViewDelete).output(z.object({ viewId: zId })),
  },
  // The conversation core (#2303): comments under the org's posts and private messages, one store. Every role reads what the
  // database lets it read (a comment thread of a channel it may use; a private message only owners, admins and holders of
  // kernel.conversation.direct.read); owners, admins and members answer, hide, assign, resolve and note; a viewer only reads. A reply
  // carries the last seq its sender saw (409 CONVERSATION_MOVED when a newer message exists).
  conversations: {
    list: oc.input(zConversationList).output(zConversationListed),
    counts: oc.input(zConversationCounts).output(zConversationCounted),
    // The comment threads still New under each of the posts a screen shows, in one read (#3298).
    postCounts: oc.input(zConversationPostCounts).output(zConversationPostCounted),
    get: oc.input(zConversationGet).output(zConversationDetail),
    reply: oc.input(zConversationReply).output(zConversationReplied),
    replyPrivately: oc.input(zConversationPrivateReply).output(zConversationPrivateReplied),
    // A refused or unclear reply: send it again as a new attempt, or record that it did go out.
    settle: oc.input(zConversationSettle).output(z.object({ messageId: zId, state: z.string() })),
    hide: oc.input(zConversationHide).output(z.object({ messageId: zId })),
    assign: oc.input(zConversationAssign).output(z.object({ conversationId: zId })),
    resolve: oc.input(zConversationId).output(z.object({ conversationId: zId })),
    reopen: oc.input(zConversationId).output(z.object({ conversationId: zId })),
    note: oc.input(zConversationNoteAdd).output(z.object({ noteId: zId })),
    linkContact: oc.input(zConversationLinkContact).output(z.object({ conversationId: zId })),
    // "Create task" (CV3, #3295): a person makes a kernel task that links back to the thread; the thread lists its open tasks. No agent, no model.
    followUp: oc.input(zConversationFollowUp.extend({ idempotencyKey: zId })).output(zConversationFollowedUp),
    tasks: oc.input(zConversationId).output(zConversationTaskList),
    // The intent (CV3, #2306): a person applies, changes or clears it (the only thing stored). The AI coworker's suggestion and the likely contacts of a
    // customer are read apart: a model call through the AI budget meter, never stored, and with the model off, spent or failing the answer is no suggestion.
    setIntent: oc.input(zConversationSetIntent).output(z.object({ conversationId: zId, intent: zConversationIntent.nullable() })),
    suggestIntents: oc.input(zConversationIntentSuggest).output(zConversationIntentSuggested),
    contactMatches: oc.input(zConversationContactMatches).output(zConversationContactMatched),
    markRead: oc.input(zConversationMarkRead).output(z.object({ conversationId: zId })),
    // The inbox (CV3, #2306): the "you are replying" marker (at most one write in 20 seconds per thread and member), and the member's availability
    // for new conversations (every staff member reads the team's, a member sets their own).
    composing: oc.input(zConversationComposing).output(zConversationComposed),
    availability: oc.input(z.strictObject({})).output(zAvailability),
    setAvailability: oc.input(zAvailabilitySet).output(zAvailabilityEntry),
    // A demo comment on a post of a sandbox connection (owners and admins): it goes through the same intake a platform's notice takes.
    sandboxComment: oc.input(zConversationSandboxComment).output(zConversationSandboxQueued),
    // The retention of the org's threads (every member reads it; owners and admins set it), and the erasure of one customer (owners and
    // admins, with a fresh second factor).
    retention: oc.input(z.strictObject({})).output(zConversationRetention),
    setRetention: oc.input(zConversationRetentionSet).output(zConversationRetention),
    // Engage's wake rules (#3862): the org's N for the three rules that have one (every member reads, owners and admins set; set in Settings, never on the inbox screen).
    wakeRules: oc.input(z.strictObject({})).output(zEngageWakeRulesView),
    setWakeRules: oc.input(zEngageWakeRules).output(zEngageWakeRulesView),
    // Finding customer conversation identities matching a typed email or phone (#3669): owners and admins only, every search audited.
    personalDataFind: oc.input(zPersonalDataQuery).output(zConversationPersonalDataResult),
    eraseContact: oc.input(zConversationEraseContact.extend({ idempotencyKey: zId })).output(zConversationErased),
    // Deleting a disconnected channel's conversations too (#3299): the counts the confirmation names, then the erasure (owners and admins, a fresh
    // second factor; the channel must be disconnected first).
    channelCounts: oc.input(z.strictObject({ connectionId: zId })).output(zConversationChannelCounts),
    eraseChannel: oc.input(zConversationEraseChannel.extend({ idempotencyKey: zId })).output(zConversationChannelErased),
    // Vy's drafts (CV8, #2310): a member asks for one ("Vy soạn": the draft arrives in the thread's detail within seconds, written by the worker) or sets
    // one aside; owners and admins switch the drafting of new conversations on or off (a customer's message goes to the AI endpoint for it).
    draftRequest: oc.input(zConversationDraftRequest).output(z.object({ draftId: zId, queued: z.boolean() })),
    draftDiscard: oc.input(zConversationDraftDiscard).output(z.object({ discarded: z.boolean() })),
    autoDraft: oc.input(z.strictObject({})).output(zConversationAutoDraft),
    setAutoDraft: oc.input(zConversationAutoDraftSet).output(zConversationAutoDraft),
    // YouTube comments (#3134): the connections' opt-in and the day's quota units, and the owner or admin's switch (reading comments spends the project's quota).
    youtubeComments: oc.input(z.strictObject({})).output(zYoutubeCommentsStatusList),
    setYoutubeComments: oc.input(zYoutubeCommentsSet).output(z.object({ enabled: z.boolean() })),
    // The org's saved replies: every member reads them; owners, admins and members write them.
    savedReplies: oc.input(zSavedReplyList).output(zSavedReplyListed),
    createSavedReply: oc.input(zSavedReplyInput).output(z.object({ id: zId })),
    updateSavedReply: oc.input(zSavedReplyUpdate).output(z.object({ id: zId })),
    deleteSavedReply: oc.input(zSavedReplyId).output(z.object({ id: zId })),
  },
  // Every role (#673): parties by name or tax code, documents by series, number or party, journal entries by
  // description or amount. Vietnamese marks and case are ignored, and each word matches the start of a word.
  search: {
    query: oc.input(z.object({ q: z.string().trim().min(2).max(100), legalEntityId: zId.optional() })).output(zSearchResult),
  },
  journal: financeContractParts.journal,
  vouchers: financeContractParts.vouchers,
  openingBalance: financeContractParts.openingBalance,
  accounts: financeContractParts.accounts,
  misaGoodsCodes: financeContractParts.misaGoodsCodes,
  bankPartyRules: financeContractParts.bankPartyRules,
  bankAccountRules: financeContractParts.bankAccountRules,
  household: financeContractParts.household,
  supplierBank: financeContractParts.supplierBank,
  supplierPayment: financeContractParts.supplierPayment,
  paymentReminders: financeContractParts.paymentReminders,
  einvoice: financeContractParts.einvoice,
  originals: financeContractParts.originals,
  marketplace: financeContractParts.marketplace,
  misaAmis: financeContractParts.misaAmis,
  stock: financeContractParts.stock,
  accountRules: financeContractParts.accountRules,
  vat: financeContractParts.vat,
  portalList: financeContractParts.portalList,
  portalSync: financeContractParts.portalSync,
  missingInvoices: financeContractParts.missingInvoices,
  financeCashForecast: financeContractParts.financeCashForecast,
  financeAskBooks: financeContractParts.financeAskBooks,
  financeOverview: financeContractParts.financeOverview,
  financeHomeMoney: financeContractParts.financeHomeMoney,
  financeMonthClose: financeContractParts.financeMonthClose,
  financeYearEnd: financeContractParts.financeYearEnd,
  financeExpenseVariance: financeContractParts.financeExpenseVariance,
  financeUnusualEntries: financeContractParts.financeUnusualEntries,
  financeQuarterSummary: financeContractParts.financeQuarterSummary,
  ledger: financeContractParts.ledger,
  bookEntities: financeContractParts.bookEntities,
  periodLock: financeContractParts.periodLock,
  booksRegime: financeContractParts.booksRegime,
  fixedAssets: financeContractParts.fixedAssets,
  yearArchive: financeContractParts.yearArchive,
  bank: financeContractParts.bank,
  bankFeeds: financeContractParts.bankFeeds,
  bankAccountNumbers: financeContractParts.bankAccountNumbers,
  ads: adsContract,
  // The org chart (ADR-0029): positions shared by members and AI agents. Every member reads it; changing it is the
  // owner's (R3: role keys, holders and reporting lines decide what agents may do). A retry with the same
  // idempotencyKey returns the first result.
  chart: {
    get: oc.output(zChart),
    createPosition: oc
      .input(
        z.object({
          title: z.string().trim().min(1).max(200),
          module: zModuleId,
          roleKey: zAgentRoleKey,
          reportsTo: zId.nullable().optional(),
          jobDescription: zJobDescription.optional(),
          leScope: zPositionLeScope.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ positionId: zId })),
    updatePosition: oc
      .input(
        z.object({
          id: zId,
          title: z.string().trim().min(1).max(200).optional(),
          reportsTo: zId.nullable().optional(),
          status: zPositionStatus.optional(),
          leScope: zPositionLeScope.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ positionId: zId })),
    // Gives the position to a member or an active agent of a matching template, or vacates it (holder null).
    assign: oc
      .input(
        z.object({
          id: zId,
          holder: z.discriminatedUnion('type', [z.object({ type: z.literal('user'), userId: zId }), z.object({ type: z.literal('agent'), agentId: zId })]).nullable(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ positionId: zId })),
    // The agent templates modules declare; moduleEnabled false means installing it answers MODULE_DISABLED.
    templates: oc.output(z.array(zAgentTemplate)),
    // Owner (R3): an agent and the position it holds, from a template. MODULE_DISABLED when the deployment does not
    // enable the template's module.
    installTemplate: oc
      .input(
        z.object({
          templateKey: z.string().min(1).max(100),
          reportsTo: zId.nullable().optional(),
          displayName: z.string().trim().min(1).max(200).optional(),
          leScope: zPositionLeScope.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ agentId: zId, positionId: zId })),
  },
  agents: {
    // Owner (R3): status (pausing or retiring stops its runs at once), max_risk, name and daily run cap.
    update: oc
      .input(
        z.object({
          id: zId,
          status: zAgentStatus.optional(),
          maxRisk: zAgentRisk.optional(),
          displayName: z.string().trim().min(1).max(200).optional(),
          dailyRunCap: z.number().int().min(1).max(10000).optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ agentId: zId })),
    // Owners and admins: the monthly budgets and this month's spend.
    budgets: oc.output(z.array(zAgentBudget)),
    // Owner (R3): sets the monthly budget of the org (target '*'), a module or an agent.
    setBudget: oc
      .input(
        z.object({
          scope: zAgentScope,
          target: z.string().min(1).max(100),
          monthlyLimit: zAiAmount,
          warnPercent: z.number().int().min(1).max(100).optional(),
          hardStop: z.boolean().optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ budgetId: zId })),
    // "Stop AI": owners and admins, R1, so it never waits for a second factor. Engaging a switch that is already on
    // is a no-op that returns it.
    stop: oc
      .input(z.object({ scope: zAgentScope, target: z.string().min(1).max(100), reason: z.string().max(500).optional(), idempotencyKey: zId }))
      .output(z.object({ killSwitchId: zId, stoppedRuns: z.number().int() })),
    // Owner (R3, fresh MFA): turns a kill switch off again.
    release: oc.input(z.object({ id: zId, idempotencyKey: zId })).output(z.object({ ok: z.literal(true) })),
  },
  // The AI budget meter (#2382). Raising a budget is agents.setBudget: R3, owner only, a fresh second factor.
  ai: {
    // Every member: where the tightest org or module budget stands (the small meter beside Vy's panels).
    meter: oc.input(z.object({ module: z.string().max(40).optional() })).output(zAiMeter),
    // Owners and admins: this month's use by feature and by agent.
    usage: oc.output(zAiUsageReport),
  },
  // Work given to positions, held by members or agents (ADR-0029). Every member reads; owners, admins and members
  // create, comment and change status.
  tasks: {
    list: oc
      .input(
        z.object({
          positionId: zId.optional(),
          mine: z.boolean().optional(),
          status: z.array(zTaskStatus).max(6).optional(),
          filters: zFilterAstShape.optional(),
          sort: zSavedViewSortShape.nullable().optional(),
        }),
      )
      .output(z.array(zTask)),
    get: oc.input(z.object({ id: zId })).output(zTaskDetail),
    create: oc
      .input(
        z.object({
          title: z.string().trim().min(1).max(300),
          description: z.string().max(10000).optional(),
          assigneePositionId: zId.nullable(),
          due: z.iso.datetime().optional(),
          checklist: zTaskChecklist.optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ taskId: zId })),
    update: oc
      .input(
        z.object({
          id: zId,
          title: z.string().trim().min(1).max(300).optional(),
          description: z.string().max(10000).nullable().optional(),
          assigneePositionId: zId.nullable().optional(),
          due: z.iso.datetime().nullable().optional(),
          checklist: zTaskChecklist.optional(),
          expectedRevision: z.number().int().positive().optional(),
          idempotencyKey: zId,
        }),
      )
      .output(z.object({ taskId: zId, revision: z.number().int().positive().optional() })),
    comment: oc.input(z.object({ id: zId, body: z.string().trim().min(1).max(10000), idempotencyKey: zId })).output(z.object({ commentId: zId })),
    setStatus: oc.input(z.object({ id: zId, status: zTaskStatus, idempotencyKey: zId })).output(z.object({ taskId: zId, status: zTaskStatus })),
  },
  projects: projectsContract,
  sign: signContract,
};

export type Contract = typeof contract;
