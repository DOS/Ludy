// SPDX-License-Identifier: AGPL-3.0-only
import { oc } from '@orpc/contract';
import { z } from 'zod';
import { ORG_KINDS } from './apps.ts';
import { zOrgSlugRenameInput } from './org-slug.ts';
import {
  zExternalMcpActionDecideInput,
  zExternalMcpActionProposeInput,
  zExternalMcpProposalView,
  zExternalMcpReadInvokeInput,
  zExternalMcpServerRemoveInput,
  zExternalMcpServerTestInput,
  zExternalMcpServerTestResult,
  zExternalMcpServerUpsertInput,
  zExternalMcpServerView,
  zExternalMcpTaintedToolResult,
  zExternalMcpToolUpdateInput,
  zExternalMcpToolView,
} from './external-mcp.ts';
import {
  zOrgApiKeyCreateInput,
  zOrgApiKeyCreateResult,
  zOrgApiKeyListInput,
  zOrgApiKeyListResult,
  zOrgApiKeyRecord,
  zOrgApiKeyRevokeInput,
  zOrgApiKeyRotateInput,
  zOrgApiKeyRotateResult,
} from './org-api-keys.ts';
import {
  zBaseCurrency,
  zChannelConnection,
  zClientOverviews,
  zCountryCode,
  zFacebookHubConnectInput,
  zFacebookHubConnectResult,
  zFacebookHubPagesInput,
  zFacebookHubPagesResult,
  zId,
  zInvite,
  zInviteCreated,
  zInviteLegalEntityIds,
  zInvitePreview,
  zInviteRole,
  zInviteToken,
  zLocalDate,
  zLocalizationPack,
  zMe,
  zOAuthAttemptProvider,
  zOAuthFinishResult,
  zOAuthProvider,
  zOAuthSelectInput,
  zOAuthSelectResult,
  zOAuthState,
  zOrgAppSet,
  zOrgAppSetResult,
  zOrgApps,
  zOrgDetail,
  zOrgExport,
  zOrgLocaleSetInput,
  zOrgLocaleSetResult,
  zOrgOverview,
  zOrgSummary,
  zRole,
  zSession,
  zSessionRevoke,
  zTaxRegistryEntry,
  zVatFilingPeriod,
} from './schemas.ts';
import { zConversationAddress } from './conversations.ts';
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
import { zMemberNavPrefsSetInput, zMemberNavPrefsView } from './member-nav-prefs.ts';
import {
  zVyChannelArchiveInput,
  zVyChannelAssignThreadInput,
  zVyChannelAssignThreadResult,
  zVyChannelCreateInput,
  zVyChannelListInput,
  zVyChannelListResult,
  zVyChannelUpdateInput,
  zVyChannelView,
  zVyOutputsListInput,
  zVyOutputsListResult,
} from './vy-channels.ts';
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
  zCalendarEventRsvp,
  zCalendarEventRsvpResult,
  zCalendarEventUpdate,
  zCalendarEventView,
  zCalendarFindOpenSlotsInput,
  zCalendarFindOpenSlotsResult,
  zCalendarOAuthProvider,
  zCalendarRange,
  zCalendarSlot,
  zCalendarSlotsQuery,
  zCalendarUnifiedRangeInput,
  zCalendarUnifiedRangeResult,
  zCalendarVyScheduleInput,
  zCalendarVyScheduleResult,
  zMyCalendar,
  zWorkingHours,
} from './calendar.ts';
import {
  zExtensionOrgToken,
  zExtensionToken,
  zExtensionTokenRevoke,
  zExtensionTokenRevoked,
  zExtensionTokenRevokedMember,
} from './extension.ts';
import {
  zMcpGrantCoworkerSet,
  zMcpGrantRevoke,
  zMcpGrantRevoked,
  zMcpGrantSetCoworker,
  zMcpGrantView,
  zMcpMemberGrantsSet,
  zMcpMemberGrantsView,
  zMcpPairingIssue,
  zMcpPairingIssued,
  zMcpWakeCleared,
  zMcpWakeGetInput,
  zMcpWakeGrantRef,
  zMcpWakeSet,
  zMcpWakeTested,
  zMcpWakeView,
  zMcpWakeWithSecret,
} from './mcp.ts';
import { zAuditCursor, zAuditExport, zAuditFilter, zAuditPage } from './audit.ts';
import {
  zHrMinutesAttachSwitch,
  zHrMinutesAttachSwitchGet,
  zHrMinutesAttachSwitchState,
} from './hr-minutes-copy.ts';
import { zPersonalDataErasure, zPersonalDataNotice, zPersonalDataQuery, zPersonalDataResult } from './personal-data.ts';
import {
  zVyActivityDetailInput,
  zVyActivityDetailResult,
  zVyActivityListInput,
  zVyActivityListResult,
} from './vy-activity.ts';
import {
  zApproveRunBatchInput,
  zApproveRunBatchResult,
  zCoworkerReadinessListResult,
  zRejectRunBatchInput,
  zRejectRunBatchResult,
  zVyRoutineCreateInput,
  zVyRoutineDraftParseInput,
  zVyRoutineDraftParseResult,
  zVyRoutineEnableInput,
  zVyRoutineIdInput,
  zVyRoutineListInput,
  zVyRoutineRunDetailInput,
  zVyRoutineRunDetailView,
  zVyRoutineRunNowInput,
  zVyRoutineRunProposalsInput,
  zVyRoutineRunProposalsResult,
  zVyRoutineRunView,
  zVyRoutineRunsListInput,
  zVyRoutineUpdateInput,
  zVyRoutineView,
} from './vy-routines.ts';

// Proposal reminders (issue #676): days before the approvers are reminded and before the owners are told; and expiry
// (#876): days after which a proposal still pending expires. Expiry needs the escalation and comes after it.
export const zProposalPolicy = z.object({
  remindAfterDays: z.number().int().min(1).max(30).nullable(),
  escalateAfterDays: z.number().int().min(1).max(60).nullable(),
  expireAfterDays: z.number().int().min(2).max(90).nullable(),
});

export const coreContractParts = {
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
  // Per-member, per-org pinned AppRail sub-apps (#12196, Phase A2); every member role reads/writes only their own.
  navPrefs: {
    get: oc.output(zMemberNavPrefsView),
    set: oc.input(zMemberNavPrefsSetInput).output(zMemberNavPrefsView),
  },
  org: {
    // A retry with the same idempotencyKey returns the org the first request created. `kind` (ORG_KINDS): 'solo' starts the org with only Tài chính, Cộng tác and Ludy AI on,
    // 'team' (and no kind) with every app on (ADR-0053 amendment, #4802); the apps stay one switch each in Settings afterwards.
    create: oc
      .input(
        z.object({
          name: z.string().trim().min(1).max(200),
          idempotencyKey: zId,
          kind: z.enum(ORG_KINDS).optional(),
          countryCode: zCountryCode.optional(),
          localizationPack: zLocalizationPack.optional(),
          baseCurrency: zBaseCurrency.optional(),
        }),
      )
      .output(zOrgSummary),
    get: oc.output(zOrgDetail),
    // Owners and admins (#11155): update the org's country code, localization pack ('vn' or 'global'), or base currency.
    setLocale: oc.input(zOrgLocaleSetInput).output(zOrgLocaleSetResult),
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
    // Owners only, R3 (issue #8759): rename the org's URL slug. Refused for reserved slugs (400 ORG_SLUG_RESERVED),
    // duplicate slugs (409 ORG_SLUG_TAKEN), and externally synced orgs (403 EXTERNAL_ORG_SLUG_LOCKED).
    renameSlug: oc.input(zOrgSlugRenameInput).output(z.object({ orgId: zId, slug: z.string() })),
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
    // Self-only profile avatar removal (#13783); upload goes through POST /api/me/avatar so magic bytes and EXIF stripping run server-side.
    clearMyAvatar: oc.input(z.strictObject({})).output(z.object({ userId: zId, avatarFileId: z.null() })),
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
    // ADR-0063 (#5914): org setting to attach published interview or 1:1 meeting minutes to an HR record.
    // Off by default; gated behind HR_MINUTES_APPROVED_NOTICE_VERSIONS until PDPL lawyer sign-off (#5916).
    hrMinutesAttach: {
      get: oc.input(zHrMinutesAttachSwitchGet).output(zHrMinutesAttachSwitchState),
      set: oc.input(zHrMinutesAttachSwitch).output(zHrMinutesAttachSwitchState),
    },
    // Unified organization REST API keys (ludy_kernel.api_key, #10368): owner/admin only; creating a key needs fresh MFA (5 min).
    // Cleartext secret (ludy_ak_*) is returned once on create and never stored or shown again.
    apiKeys: {
      list: oc.input(zOrgApiKeyListInput).output(zOrgApiKeyListResult),
      create: oc.input(zOrgApiKeyCreateInput).output(zOrgApiKeyCreateResult),
      rotate: oc.input(zOrgApiKeyRotateInput).output(zOrgApiKeyRotateResult),
      revoke: oc.input(zOrgApiKeyRevokeInput).output(zOrgApiKeyRecord),
    },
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
    unifiedRange: oc.input(zCalendarUnifiedRangeInput).output(zCalendarUnifiedRangeResult),
    findOpenSlots: oc.input(zCalendarFindOpenSlotsInput).output(zCalendarFindOpenSlotsResult),
    vySchedulePropose: oc.input(zCalendarVyScheduleInput).output(zCalendarVyScheduleResult),
    slots: oc.input(zCalendarSlotsQuery).output(z.array(zCalendarSlot)),
    saveHours: oc.input(zWorkingHours).output(z.strictObject({ hours: zWorkingHours, saved: z.boolean() })),
    addEvent: oc.input(zCalendarEventAdd).output(zCalendarEventView),
    updateEvent: oc.input(zCalendarEventUpdate).output(zCalendarEventView),
    cancelEvent: oc.input(zCalendarEventCancel).output(z.strictObject({ eventId: zId, cancelled: z.literal(true) })),
    rsvpEvent: oc.input(zCalendarEventRsvp).output(zCalendarEventRsvpResult),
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
    // Opt-in two-way write-back for personal timeblocked to-dos (#6753, ADR-0067); requires write-back scope and defaults to off.
    setWriteBackTodos: oc
      .input(
        z
          .strictObject({
            connectionId: zId,
            writeBackTodos: z.boolean().optional(),
            todoWriteBackTitles: z.boolean().optional(),
          })
          .refine((v) => v.writeBackTodos !== undefined || v.todoWriteBackTitles !== undefined, {
            message: 'At least one todo write-back option is required',
          }),
      )
      .output(z.strictObject({ connectionId: zId, writeBackTodos: z.boolean(), todoWriteBackTitles: z.boolean() })),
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
      .input(z.strictObject({ provider: zMeetingPlatformConnectProvider, createMeeting: z.boolean().optional() }))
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
      setCoworker: oc.input(zMcpGrantSetCoworker).output(zMcpGrantCoworkerSet),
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
    // Authenticated orgless cross-tab recovery (#13286, #13595): resolves the orgSlug (and mailScope for Ludy Mail)
    // of an active unexpired OAuth attempt strictly for the signed-in user who started it, when browser sessionStorage is missing on callback.
    oauthResolveAttempt: oc
      .input(z.object({ provider: zOAuthAttemptProvider, state: zOAuthState }))
      .output(z.object({ orgSlug: z.string().nullable(), mailScope: z.enum(['private', 'shared']).optional() })),
    oauthFinish: oc
      .input(z.object({ provider: zOAuthProvider, state: zOAuthState, code: z.string().min(1).max(2048) }))
      .output(zOAuthFinishResult),
    oauthSelect: oc.input(zOAuthSelectInput).output(zOAuthSelectResult),
    // 1-click Facebook Page discovery & reconnect via an existing org-owned OAuth Hub grant (#13678).
    facebookHubPages: oc.input(zFacebookHubPagesInput).output(zFacebookHubPagesResult),
    facebookHubConnect: oc.input(zFacebookHubConnectInput).output(zFacebookHubConnectResult),
  },
  // Pillar 3 External MCP Connectors client for org workspaces (#11758).
  externalMcp: {
    listServers: oc.output(z.array(zExternalMcpServerView)),
    upsertServer: oc.input(zExternalMcpServerUpsertInput).output(zExternalMcpServerView),
    removeServer: oc.input(zExternalMcpServerRemoveInput).output(z.object({ removed: z.boolean() })),
    testAndDiscover: oc.input(zExternalMcpServerTestInput).output(zExternalMcpServerTestResult),
    updateTool: oc.input(zExternalMcpToolUpdateInput).output(zExternalMcpToolView),
    listProposals: oc
      .input(z.object({ status: z.enum(['all', 'pending', 'decided']).optional() }).optional())
      .output(z.array(zExternalMcpProposalView)),
    proposeAction: oc.input(zExternalMcpActionProposeInput).output(zExternalMcpProposalView),
    decideProposal: oc.input(zExternalMcpActionDecideInput).output(zExternalMcpProposalView),
    resolveStaleProposal: oc
      .input(z.object({ proposalId: zId, note: z.string().trim().max(500).optional() }))
      .output(zExternalMcpProposalView),
    invokeReadTool: oc.input(zExternalMcpReadInvokeInput).output(zExternalMcpTaintedToolResult),
    dispatchForVy: oc
      .input(zExternalMcpActionProposeInput)
      .output(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('executed'), result: zExternalMcpTaintedToolResult }),
          z.object({ kind: z.literal('approval_required'), proposal: zExternalMcpProposalView }),
        ]),
      ),
  },
  // Vy Workspace v2 unified Activity/Tasks lifecycle feed and progress timeline (#13279, Refs #13271), plus Vy Routines (#13418, Refs #13366).
  vy: {
    activity: {
      list: oc.input(zVyActivityListInput.optional()).output(zVyActivityListResult),
      detail: oc.input(zVyActivityDetailInput).output(zVyActivityDetailResult),
    },
    channels: {
      list: oc.input(zVyChannelListInput.optional()).output(zVyChannelListResult),
      create: oc.input(zVyChannelCreateInput).output(zVyChannelView),
      update: oc.input(zVyChannelUpdateInput).output(zVyChannelView),
      archive: oc.input(zVyChannelArchiveInput).output(zVyChannelView),
      assignThread: oc.input(zVyChannelAssignThreadInput).output(zVyChannelAssignThreadResult),
    },
    outputs: {
      list: oc.input(zVyOutputsListInput.optional()).output(zVyOutputsListResult),
    },
    routines: {
      list: oc.input(zVyRoutineListInput.optional()).output(z.array(zVyRoutineView)),
      get: oc.input(zVyRoutineIdInput).output(zVyRoutineView),
      create: oc.input(zVyRoutineCreateInput).output(zVyRoutineView),
      update: oc.input(zVyRoutineUpdateInput).output(zVyRoutineView),
      enable: oc.input(zVyRoutineEnableInput).output(zVyRoutineView),
      pause: oc.input(zVyRoutineIdInput).output(zVyRoutineView),
      archive: oc.input(zVyRoutineIdInput).output(zVyRoutineView),
      runNow: oc.input(zVyRoutineRunNowInput).output(zVyRoutineRunView),
      runsList: oc.input(zVyRoutineRunsListInput.optional()).output(z.array(zVyRoutineRunView)),
      runDetail: oc.input(zVyRoutineRunDetailInput).output(zVyRoutineRunDetailView),
      coworkerReadiness: oc.input(z.object({}).optional()).output(zCoworkerReadinessListResult),
      runProposals: oc.input(zVyRoutineRunProposalsInput).output(zVyRoutineRunProposalsResult),
      approveRunBatch: oc.input(zApproveRunBatchInput).output(zApproveRunBatchResult),
      rejectRunBatch: oc.input(zRejectRunBatchInput).output(zRejectRunBatchResult),
      draftParse: oc.input(zVyRoutineDraftParseInput).output(zVyRoutineDraftParseResult),
    },
  },
};
