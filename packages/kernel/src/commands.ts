import { sql } from 'kysely';
import { z } from 'zod';
import {
  ANOMALY_CHECK_PREFIX,
  ENGAGE_PROPOSALS,
  MAX_IMPORT_BYTES,
  MAX_MEETING_AUDIO_BYTES,
  MAX_MEETING_VIDEO_BYTES,
  MAX_SOCIAL_VIDEO_BYTES,
  MAX_UPLOAD_BYTES,
  PAYROLL_PAYMENT_COMMAND,
  UPLOAD_PURPOSES,
  VOUCHER_COMMAND,
  VOUCHER_TYPES,
  zApprovedCall,
  zBulkApproveItems,
  zExchangeRate,
  zId,
  zLineAccount,
  zLocalDate,
  zLookupHint,
  zMessengerCoworkerKey,
  AD_WRITE_PROVIDERS,
  zProposalSignature,
  zPurchaseProposal,
  zRejectRunBatchItems,
  zRole,
  zSessionRevoke,
} from '@ludy/kernel-contract';
import type { Db, MemberRole } from '@ludy/db';
import {
  DomainError,
  defineCommand,
  newStagingKey,
  sha256Hex,
  type CommandContext,
  type CommandDef,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { acquireChannelLocksForStoredRow } from './advisory-lock.ts';
import { buildAgentCommands } from './agents.ts';
import { agentProfileCommands } from './agent-profile.ts';
import { SINGLE_APPROVAL_COMMANDS } from './single-approval-commands.ts';
import {
  countActiveOrgStorageBytes,
  quotaWarnCommand,
  resolveSoftHardQuota,
  storageQuotaExceededError,
  type ResourceQuotaSnapshotReader,
  type ResourceQuotaSnapshotResult,
  type ResourceQuotasSnapshot,
} from './billing-quotas.ts';
import { channelCommands } from './channels.ts';
import { extensionCommands } from './extension.ts';
import { mcpCommands } from './mcp.ts';
import { partnerConnectCommands } from './partner-connect.ts';
import { conversationProposalCommands, requireApprover } from './engage-proposals.ts';
import { buildConversationCommands, conversationCommands } from './conversations.ts';
import { engageWakeCommands } from './engage-wake.ts';
import { mcpEngageWriteCommands } from './mcp-write.ts';
import { haltMemberVyRoutines, settleRoutineRunForProposal, vyRoutineCommands } from './vy-routines.ts';
import { vyChannelCommands } from './vy-channels.ts';
import { zaloBroadcastCommands } from './zalo-broadcast.ts';
import { zaloShareInfoCommands } from './zalo-share-info.ts';
import {
  actorRef,
  addAuthor,
  APPROVAL_POLICY_VERSION,
  decideApproval,
  eligibleApprovers,
  keepingChiefAccountant,
  LEDGER_APPROVE_PERMISSION,
  parseAuthors,
  type FourEyesOutcome,
} from './approval.ts';
import { archiveCommands } from './archives.ts';
import { imageSizeCommands } from './image-sizes.ts';
import { admitAvatarUpload, admitAvatarUploadCommand, userAvatarCommands } from './user-avatar.ts';
import { fileHoldCommands } from './evidence-holds.ts';
import { extractionCommands, legalEntityMoveRefused, readAgainIn, refuseWhileReextracting } from './extraction.ts';
import { assertCanUploadHrSelfDocument, ingestFileRow, zIngestFile } from './files.ts';
import { createOrgCommand, myOrgs, orgCreateCommand, type OrgCreateLimits, type OrgSummary } from './identity.ts';
import { syncExternalOrgCommand, syncExternalOrgSystemCommand } from './external-org-sync.ts';
import {
  acceptInvite,
  createInvite,
  inviteAcceptCommand,
  inviteCreateCommand,
  revokeInvite,
  type InviteLimits,
  type SeatCeilingSnapshotReader,
  type SeatCeilingSnapshotResult,
} from './invites.ts';
import { buildMailCommands, queueContactMail, queueMemberMail } from './mail.ts';
import { mailReplyStopCommands } from './mail-reply-stop.ts';
import { auditLogCommands } from './audit-log.ts';
import { personalDataCommands } from './personal-data.ts';
import { notificationCommands } from './notifications.ts';
import { pushCommands } from './push.ts';
import { nativePushCommands } from './native-push.ts';
import { FILE_INGEST_WRITES, INBOUND_RECEIVE_WRITES, inboxItemCommands, raiseOriginalNeeded } from './inbox-items.ts';
import { savedViewCommands } from './saved-views.ts';
import { todayMailCommands } from './today-mail.ts';
import { onboardingWelcomeMailCommands } from './onboarding-welcome-mail.ts';
import { offboardingCommands } from './offboarding.ts';
import { memberProfiles } from './profiles.ts';
import { setAddress, setContactEmail } from './org-address.ts';
import { setOrgLocale } from './org-locale.ts';
import { renameOrgSlug } from './org-slug.ts';
import { partyCommands } from './parties.ts';
import { taxLookupCommands } from './tax-lookup.ts';
import { setTaxCode, setVatFilingPeriod } from './tax-code.ts';
import { setApprovalPreset } from './approval-preset.ts';
import { offAppsOf, setAppCommand, type AppBusyProbe } from './org-apps.ts';
import { homeLayoutCommands, type HomeLayoutAppsOptions } from './home-layout.ts';
import { memberNavPrefsCommands } from './member-nav-prefs.ts';
import { legalEntityCommands } from './legal-entities.ts';
import { numberingCommands } from './numbering.ts';
import { buildMemberVyCommands, cancelMemberVyRuns } from './member-vy.ts';
import { roleCommands } from './roles.ts';
import { buildCalendarCommands, calendarCommands, type ManagedCalendarEventsResolver } from './calendar.ts';
import { dropMemberCalendarConnections } from './calendar-connections.ts';
import { meetingPlatformCommands } from './meeting-platform.ts';
import { proposalReminderCommands } from './proposal-reminders.ts';
import { PROPOSAL_PREPARERS, REQUESTABLE, preparedCoAuthors, preparedEntity, resubmitProposal, zPreparedProposal } from './proposal-resubmit.ts';
import {
  buildAiBudgetCommands,
  type BillingSnapshotForAi,
  type BillingSnapshotPort,
  type CommercialAiBudget,
} from './ai-budget.ts';
import { DEFAULT_UPLOAD_BYTES_PER_DAY, admitUpload, admitUploadCommand, assertUploadCapNotReached, usageCommands } from './usage-limits.ts';
import { userStatusCommands } from './user-status.ts';
import { subjectKeyCommands } from './subject-key-reseal.ts';
import { hrMinutesAttachCommands } from './hr-minutes-attach.ts';
import { orgApiKeyCommands } from './api-keys.ts';
import { taxCalendarCommands } from './tax-calendar.ts';
import { lockChartChanges, positionsHeldBy, rerouteStrandedTasks } from './task-reroute.ts';
import {
  buildCoworkerChatCommands,
  type CoworkerBillingEntitlementItem,
  type CoworkerBillingSnapshotPort,
  type CoworkerBillingSnapshotResult,
} from './coworker-chat.ts';
import { externalConnectorCommands } from './external-connectors.ts';
import { externalMcpCommands } from './external-mcp.ts';
import { automationFlowCommands } from './automation-flows.ts';
import { emitProposalDecided } from './proposal-decided.ts';
import { appendVyActivityStepIfAvailable } from './vy-activity.ts';

const MEMBERS = ['owner', 'admin', 'member'] as const;
// The command that records an invoice proposal (a purchase or a sale).
const PURCHASE_COMMAND = 'finance.purchase.record';
// Commands a proposal may execute when approved (they must also declare access: 'proposal', which the runtime checks
// against the proposal row: state 'approved' for that command, approved by the running kernel.proposal.approve).
const PROPOSAL_COMMANDS = new Set([
  PURCHASE_COMMAND,
  'finance.journal.reverse',
  'finance.voucher.record',
  'finance.journal_voucher.record',
  'finance.closing.record',
  'finance.depreciation.record',
  // The close of a month of stock (#2513): posts the month's cost of goods sold as a general journal voucher.
  'finance.stock.close_period',
  // The confirmation of a count of stock (#2513): writes the adjustment moves and posts their difference as a general journal voucher.
  'finance.stock.count_confirm',
  // The posting of an approved pay run (#2532): posts the month's pay, the funds and the PIT as a general journal voucher that names the run.
  'finance.payroll_posting.record',
  // The payment of a pay run's net pay or a remittance (#2532): records a payment voucher that names the run and what it pays.
  'finance.payroll_payment.record',
  // The posting of a stored marketplace settlement (#2516): posts the settlement's sales as a general journal voucher that names it.
  'finance.marketplace_settlement.record',
  // The posting of a platform's payout (#2516): posts the settlement's money received, fees and withheld tax as a general journal voucher that names the settlement and the bank line.
  'finance.marketplace_payout.record',
  // The clearing of the fees on 1388 by the platform's fee invoice (#2516): a general journal voucher Dr 331 / Cr 1388 that names the purchase document it clears.
  'finance.marketplace_fee_clearing.record',
  // Running ads (ADR-0043 point 1, #2294): the commands that open the way to spend, none of which posts to the ledger.
  'ads.write.enable',
  'ads.account.enable_write',
  'ads.cap.set',
  // An automatic Boost rule with its monthly cap (ads W6, #6511): asked for through ads.autoboost.prepare_enable, approved like a cap. Posts nothing to the ledger.
  'ads.autoboost.enable',
  // Uy Autopilot standing guardrail policy (Wave K4, #13209): asked for through ads.autopilot.policy_propose, approved like a cap. Posts nothing to the ledger.
  'ads.autopilot.policy_activate',
  'ads.launches.unblock',
  'ads.campaign.launch',
  // Managing a running ad (ADR-0043, #3835, W4): what can start or raise spend on a live launch, approved like a launch. None posts to the ledger.
  'ads.object.resume',
  'ads.budget.raise',
  'ads.schedule.extend',
  // Issuing a sales e-invoice (ADR-0044 point 3, #2502): a legal document, posted to no ledger.
  'finance.einvoice.issue',
  // A payment to a supplier approved in Ludy (#3113 S2): posts to no ledger (Ludy moves no money).
  'finance.supplier_payment.record',
  'finance.disbursement_batch.approve_dispatch',
  // The settlement of an approved supplier payment (#3700 S3c): records a bank voucher that names the payment and moves it to paid.
  'finance.supplier_payment.settle.record',
  // Standalone TK 141 employee advance disbursement, cash refund (#11438), and expense claim / settlement (#10102, Wave 5C-B1): posts to the ledger under lockBooks.
  'finance.advance_request.approve',
  'finance.advance_request.refund_approve',
  'finance.expense_claim.approve',
  // Accounting Partner Connect Slice 2 reconciliation proposal apply (#11760, ADR-0070): links bank line to posted bank voucher after human approval.
  'finance.partner_reconciliation.apply',
  // What an AI coworker proposes in the Engage lines (E4 #3863): the proposal-only twins of a reply, a quote, a booking change, a post and the ads that only reduce spend. Each runs its original as the approver.
  ...ENGAGE_PROPOSALS.map((p) => p.command),
  // Campaign reply opt-out suppression proposed by Uy (#9834): runs kernel.mail.suppression.add as the approving owner or admin.
  'email.reply.suppress_approved',
  // Recurring retainer renewal quote + check-in proposed by Dy (#12304, Wave E2): runs crm.quote.save as the approving owner or admin.
  'crm.retainer.renewal_approve',
  // Messenger @mention R2/R3 coworker action proposal (#13387, Refs #13378): approved by an owner or admin via kernel.proposal.approve.
  'kernel.coworker.messenger_action_approved',
  // Wave 31-3 Vy -> Ly draft acknowledgment (#13376): review-only, zero ledger/send/bank side effect.
  'finance.vy_ly.draft_acknowledge',
  // Ludy Flows Slice 2 (#13534, Refs #13365): batch-eligible finance proposal twins for e-invoice draft creation and payment reminder sending.
  'finance.einvoice_draft.create_approved',
  'finance.payment_reminder.send_approved',
  // Ludy Flows x eSign (#13686): single-approval proposal twin creating a draft eSign envelope only.
  'sign.envelope_draft.create_approved',
]);
// The proposals a user may ask for and their preparers: PROPOSAL_PREPARERS in proposal-resubmit.ts.
const ADMINS = ['owner', 'admin'] as const;

// Ads write connections require an active owner; demoting or removing their connector closes them synchronously so the
// sealed revoke path runs immediately and canRunAds stops without waiting for the orphan sweep (#2365).
// Canonical lock order across membership and channel commands (#5970):
//   lockChartChanges -> tenant_member (FOR UPDATE here, FOR SHARE in kernel.channel.connect)
//   -> channel advisory locks in (provider, external_account_id) order -> channel_connection FOR UPDATE (by id).
// Plain-reads candidates in canonical (provider, external_account_id, id) order, acquires channel advisory locks
// before any channel_connection FOR UPDATE lock (preventing AB-BA deadlocks with connect/disconnect), and re-checks
// `connected_by` under FOR UPDATE so a concurrent reconnect by another owner is never closed.
async function closeMemberAdWriteConnections(ctx: Pick<CommandContext, 'orgId' | 'trx' | 'run'>, userId: string): Promise<void> {
  const candidates = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'provider', 'external_account_id'])
    .where('org_id', '=', ctx.orgId)
    .where('connected_by', '=', userId)
    .where('provider', 'in', [...AD_WRITE_PROVIDERS])
    .where('status', '!=', 'revoked')
    .orderBy('provider', 'asc')
    .orderBy('external_account_id', 'asc')
    .orderBy('id', 'asc')
    .execute();
  const lockedKeys = new Set<string>();
  for (const row of candidates) {
    const key = `${row.provider}\0${row.external_account_id}`;
    if (lockedKeys.has(key)) continue;
    lockedKeys.add(key);
    await acquireChannelLocksForStoredRow(ctx.trx, ctx.orgId, row.provider, row.external_account_id);
  }
  for (const row of candidates) {
    const stillOwned = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .where('connected_by', '=', userId)
      .where('status', '!=', 'revoked')
      .forUpdate()
      .executeTakeFirst();
    if (stillOwned) await ctx.run('kernel.channel.disconnect', { connectionId: row.id });
  }
}
// Approving executes an R3 command that posts to the ledger, so only roles that may post approve: owner and admin,
// and a member holding the approval permission through an org-wide role assignment (the commands' `permission`,
// #1279). This is the coarse gate; the approval policy in approval.ts (snapshot, live role or permission, four-eyes)
// decides per proposal.
const APPROVERS = ADMINS;

const zLineAccounts = z.array(zLineAccount).max(1000);

// Membership and role changes are R3 (plan §4.7): they need a fresh second factor (P11, ADR-0028). Nobody joins an
// org without consent: members join by accepting an invite (invites.ts, #35); there is no direct add.

interface LockedMembers {
  actorRole: MemberRole | null;
  target: { role: MemberRole; email: string } | null;
  owners: number;
}

// Locks the rows a membership change decides on, in user_id order: every owner of the org, the actor and the
// target. Two owners changing each other at once serialize here; the one that waits re-reads the rows the other
// changed (READ COMMITTED re-checks a locked row's newest version), so it sees its own demotion or the smaller
// owner count and refuses. A row that became owner concurrently can only be missed, never counted twice, so the
// count errs on the side of refusing. RLS and the org_id filter keep other orgs' members out of reach.
async function lockMembers(ctx: CommandContext, actorId: string, targetId: string): Promise<LockedMembers> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', ctx.orgId)
    .where((eb) => eb.or([eb('role', '=', 'owner'), eb('user_id', 'in', [actorId, targetId])]))
    .orderBy('user_id')
    .forUpdate()
    .execute();
  const target = rows.find((r) => r.user_id === targetId);
  let email = '';
  if (target) {
    // Through the definer (plan §3.6, #169): the target is a member of the org in context, so it is found.
    email = (await memberProfiles(ctx.trx, [targetId])).get(targetId)?.email ?? '';
  }
  return {
    actorRole: rows.find((r) => r.user_id === actorId)?.role ?? null,
    target: target ? { role: target.role, email } : null,
    owners: rows.filter((r) => r.role === 'owner').length,
  };
}

// Only owners manage roles and remove members (plan §4.6: role management is an owner right). The role read when
// the context was entered is re-checked under the lock, so an owner demoted by a concurrent command is refused.
async function lockForMemberChange(ctx: CommandContext, targetId: string) {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới quản lý được thành viên');
  // Before the members' locks: both callers re-route (#1858).
  await lockChartChanges(ctx);
  const locked = await lockMembers(ctx, ctx.actor.userId, targetId);
  if (locked.actorRole !== 'owner') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới đổi được vai trò hoặc xóa thành viên');
  }
  if (!locked.target) throw new DomainError('MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên này trong tổ chức');
  return { actorId: ctx.actor.userId, target: locked.target, owners: locked.owners };
}

// The refusal rolls the command back, so its audit row (written apart, plan §4.10) gets the roles from the error.
const LAST_OWNER = (targetUserId: string, newRole: MemberRole | null) =>
  new DomainError('LAST_OWNER', 409, 'Tổ chức phải còn ít nhất một chủ sở hữu', undefined, {
    audit: { target_user: targetUserId, role: newRole, previous_role: 'owner' },
  });

// Changes a member's role, owners included (promoting a member to owner makes a co-owner). R3 like every
// membership change. The new role applies from the member's next request: enter_context reads it in every
// transaction, and approvals re-check roles live (P12).
export const changeMemberRole = defineCommand({
  name: 'kernel.member.change_role',
  input: z.object({ userId: zId, role: zRole }),
  risk: 'R3',
  sideEffect: 'internal',
  access: ['owner'],
  target: (input) => ({ type: 'kernel.user', id: input.userId }),
  handler: async (ctx, input) => {
    const { actorId, target, owners } = await lockForMemberChange(ctx, input.userId);
    const previousRole = target.role;
    // Every role or membership change records target_user, role and previous_role (#88): a demotion can make a
    // self-approval legal (P10), so role changes must be reviewable next to the approvals they enable.
    ctx.audit({ target_user: input.userId, role: input.role, previous_role: previousRole, changed: previousRole !== input.role });
    if (previousRole === input.role) return { userId: input.userId, role: input.role, previousRole };
    if (previousRole === 'owner' && owners <= 1) throw LAST_OWNER(input.userId, input.role);
    // An owner or admin made member or viewer must not hold org-wide and legal-entity roles together (#1367): as a
    // member they would read every entity (any org-wide role lifts the scope, enter_context) while their entity roles
    // still show. For one limited to some entities before a promotion, the demotion would widen what they read, which
    // ROLE_GRANT_WIDENS_SCOPE refuses a grant to do; every mixed demotion is refused rather than tracking how the roles
    // came. Whoever demotes them decides which side goes first.
    if ((previousRole === 'owner' || previousRole === 'admin') && (input.role === 'member' || input.role === 'viewer')) {
      const held = await ctx.trx
        .selectFrom('ludy_kernel.role_assignment')
        .select('legal_entity_id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', input.userId)
        .execute();
      if (held.some((a) => a.legal_entity_id === null) && held.some((a) => a.legal_entity_id !== null)) {
        throw new DomainError(
          'ROLE_DEMOTION_MIXES_SCOPE',
          409,
          'Thành viên này đang có cả vai trò cho cả tổ chức lẫn vai trò theo pháp nhân, nên chưa đổi được thành Thành viên hoặc Chỉ xem. Hãy thu hồi các vai trò cho cả tổ chức để họ chỉ xem các pháp nhân đó, hoặc thu hồi các vai trò theo pháp nhân để họ xem mọi pháp nhân, rồi đổi lại',
          undefined,
          { audit: { target_user: input.userId, role: input.role, previous_role: previousRole } },
        );
      }
    }
    // A demotion to viewer of the last chief accountant under the accountant preset is refused (#1402).
    // A viewer holds vy.use only through a grant or a role: the live runs of a member made a viewer end first, while the caller is still an owner (the definer answers
    // owners and admins only, and a self-demotion would otherwise lock the caller out of it).
    if (input.role === 'viewer') await cancelMemberVyRuns(ctx, { userId: input.userId }, 'ROLE_CHANGED');
    if (input.role !== 'owner') await closeMemberAdWriteConnections(ctx, input.userId);
    await keepingChiefAccountant(() =>
      ctx.trx.updateTable('ludy_kernel.tenant_member').set({ role: input.role }).where('org_id', '=', ctx.orgId).where('user_id', '=', input.userId).execute(),
    );
    if (input.role === 'viewer') {
      await haltMemberVyRoutines(ctx, input.userId, 'owner_role_downgraded');
    } else if ((previousRole === 'owner' || previousRole === 'admin') && input.role === 'member') {
      await haltMemberVyRoutines(ctx, input.userId, 'owner_entity_scope_changed', { onlyIneligible: true });
    }
    // Pending invites the member could no longer issue are revoked in the same transaction, after the membership locks
    // (the order every invite path uses): an admin or owner who becomes a member or viewer loses every invite, an
    // owner who becomes an admin loses their admin invites (only owners grant admin), their scoped invites (only
    // owners scope an invite to legal entities, #1458) and their invites with a department role (only owners give roles,
    // #2611). Accepting re-checks the inviter's role as well, as a backstop for any other path (#134, INVITE_SCOPE_STALE,
    // INVITE_ROLE_STALE).
    const lostRoles: Array<'admin' | 'member' | 'viewer'> = input.role === 'owner' ? [] : input.role === 'admin' ? ['admin'] : ['admin', 'member', 'viewer'];
    const losesScoped = previousRole === 'owner' && input.role !== 'owner';
    const revokedInvites =
      lostRoles.length === 0
        ? []
        : await ctx.trx
            .updateTable('ludy_kernel.member_invite')
            .set({ status: 'revoked', revoked_at: ctx.now, revoked_by: actorId })
            .where('org_id', '=', ctx.orgId)
            .where('invited_by', '=', input.userId)
            .where('status', '=', 'pending')
            .where((eb) => (losesScoped ? eb.or([eb('role', 'in', lostRoles), eb('legal_entity_ids', 'is not', null), eb('role_key', 'is not', null)]) : eb('role', 'in', lostRoles)))
            .returning('id')
            .execute();
    ctx.audit({ revoked_invites: revokedInvites.map((r) => r.id) });
    // An owner or admin made member or viewer reads only their legal-entity assignments, if any: open tasks of their
    // seats outside them go up the chart (#1799).
    await rerouteStrandedTasks(ctx, await positionsHeldBy(ctx, input.userId));
    await ctx.activity('kernel.member', input.userId, 'member.role_changed', `Đổi vai trò thành viên từ ${previousRole} thành ${input.role}`);
    await ctx.emit('kernel.member.role_changed', { userId: input.userId, oldRole: previousRole, newRole: input.role });
    return { userId: input.userId, role: input.role, previousRole };
  },
});

// Removes a member. Deleting the tenant_member row is the revocation: enter_context and my_orgs read membership
// in every transaction, so the member's next request is refused, with any token or session. An owner cannot
// remove themselves, and the org always keeps an owner. Its audit row (outcome ok, target the user) starts the 30 days
// before the notes module's member_items_purge removes their private notes (#1733): another way to end a membership must
// record the same row.
export const removeMember = defineCommand({
  name: 'kernel.member.remove',
  input: z.object({ userId: zId }),
  risk: 'R3',
  sideEffect: 'internal',
  access: ['owner'],
  target: (input) => ({ type: 'kernel.user', id: input.userId }),
  handler: async (ctx, input) => {
    const { actorId, target, owners } = await lockForMemberChange(ctx, input.userId);
    if (input.userId === actorId) throw new DomainError('CANNOT_REMOVE_SELF', 422, 'Bạn không thể tự xóa mình khỏi tổ chức');
    if (target.role === 'owner' && owners <= 1) throw LAST_OWNER(input.userId, null);
    // The org's pending invites addressed to them are revoked too (#1880): a member cannot use one (a scoped one is
    // refused, #1459), but once removed they could rejoin through it, with whatever role and scope it names. Before the
    // membership row goes, in the order the member commands use (membership rows, then invites): an acceptance that
    // holds the invite row meets a member row that is only locked, does not wait for it and finishes first, and one that
    // does not waits for this update and then finds the invite revoked. Matched as invite_for_user matches the
    // accepting account's verified email (lower(btrim(user_account.email))); ludy_kernel.invite_accept also refuses an
    // invite made before its invitee's removal, for invites addressed to members removed before this existed.
    const addressedInvites = target.email
      ? await ctx.trx
          .updateTable('ludy_kernel.member_invite')
          .set({ status: 'revoked', revoked_at: ctx.now, revoked_by: actorId })
          .where('org_id', '=', ctx.orgId)
          .where('email', '=', sql<string>`pg_catalog.lower(pg_catalog.btrim(${target.email}))`)
          .where('status', '=', 'pending')
          .returning('id')
          .execute()
      : [];
    // The seats they hold become vacant (position_holder_user_fk): their open tasks the vacant seat's scope does not
    // read go up the chart once they are gone (#1799).
    const seats = await positionsHeldBy(ctx, input.userId);
    // Their live runs of Vy end with their membership (ADR-0049 decision 1): the run policy hides them from every other context.
    const cancelledVyRuns = await cancelMemberVyRuns(ctx, { userId: input.userId }, 'MEMBER_REMOVED');
    await closeMemberAdWriteConnections(ctx, input.userId);
    // Removing the last chief accountant under the accountant preset is refused (#1402).
    await keepingChiefAccountant(() => ctx.trx.deleteFrom('ludy_kernel.tenant_member').where('org_id', '=', ctx.orgId).where('user_id', '=', input.userId).execute());
    // Retire the removed member's non-disconnecting calendar connections in this org (#2135, #5839): deletes expired
    // and credential-less connections directly, and moves credentialed active connections to disconnecting (clearing busy
    // blocks, event links, and agenda cache immediately so the worker revokes the provider grant before deleting).
    const droppedCalendarConnections = await dropMemberCalendarConnections(ctx, input.userId);
    // Cancel active future internal events hosted by the removed member that still have attendees so remaining
    // org members do not keep blocked slots or stale invites from a departed organizer.
    const cancelledHostedEvents = await ctx.trx
      .updateTable('ludy_kernel.calendar_event')
      .set({ status: 'cancelled', cancelled_by: actorId, cancelled_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .where('status', '=', 'active')
      .where('kind', 'in', ['manual', 'time_off'])
      .where('ends_at', '>', ctx.now)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_kernel.calendar_event_attendee as a')
            .select('a.id')
            .whereRef('a.org_id', '=', 'ludy_kernel.calendar_event.org_id')
            .whereRef('a.event_id', '=', 'ludy_kernel.calendar_event.id'),
        ),
      )
      .returning('id')
      .execute();
    // The removed member's pending invites go with them (they already stop working at acceptance while the inviter is
    // not a member; revoking them keeps them from coming back if the person is invited again later).
    const revokedInvites = await ctx.trx
      .updateTable('ludy_kernel.member_invite')
      .set({ status: 'revoked', revoked_at: ctx.now, revoked_by: actorId })
      .where('org_id', '=', ctx.orgId)
      .where('invited_by', '=', input.userId)
      .where('status', '=', 'pending')
      .returning('id')
      .execute();
    ctx.audit({
      target_user: input.userId,
      role: null,
      previous_role: target.role,
      revoked_invites: revokedInvites.map((r) => r.id),
      revoked_invites_to_member: addressedInvites.map((r) => r.id),
      cancelled_vy_runs: cancelledVyRuns,
      dropped_calendar_connections: droppedCalendarConnections,
      cancelled_hosted_events: cancelledHostedEvents.map((r) => r.id),
    });
    await rerouteStrandedTasks(ctx, seats);
    await ctx.activity('kernel.member', input.userId, 'member.removed', `Xóa thành viên (${target.role})`);
    await ctx.emit('kernel.member.removed', { userId: input.userId, oldRole: target.role });
    return { userId: input.userId, previousRole: target.role };
  },
});

// Uploads (the API, as the uploading member) and email attachments (kernel.inbound.receive, system). The uploader is
// recorded as the file's creator; an email has no authenticated sender, so its files have none.
export const ingestFile = defineCommand({
  name: 'kernel.file.ingest',
  input: zIngestFile,
  // Its event queues the extraction job, which sends the file to the AI endpoint (plan §4.7: a job with egress
  // derives R2; #1662).
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  writes: FILE_INGEST_WRITES,
  handler: async (ctx, input) => {
    const filed = await ingestFileRow(ctx, input, ctx.actor.type === 'user' ? ctx.actor.userId : null);
    // The same document uploaded again in another entity (#1764): read again there when it may be.
    if (filed.duplicate && input.legalEntityId !== undefined && input.source === 'upload' && ctx.actor.type === 'user') {
      await readAgainIn(ctx, filed.fileId, input.legalEntityId);
    }
    return filed;
  },
});

// Staged uploads (plan §7.6, ADR-0013). At most this many open (unused, unexpired) grants per user and org.
export const MAX_OPEN_UPLOADS = 20;

// Grants one user may open per org in any rolling minute (issue #223). A claimed grant is no longer open, so the open
// cap alone does not bound a loop of begin, claim and a late POST to the still valid form, which leaves a staging
// object behind each time; this does, together with the staging sweep and the bucket's lifecycle rule.
export interface UploadBeginLimits {
  perMinute: number;
}

export const DEFAULT_UPLOAD_BEGIN_LIMITS: UploadBeginLimits = { perMinute: 20 };

export interface BeginUploadOptions {
  readonly billingSnapshot?: ResourceQuotaSnapshotReader | undefined;
}

// Opens a single-use grant for one presigned upload to a random staging key. The database sets the 5-minute expiry
// and the creator (the user in the sealed context). The API signs the upload form for the returned key.
export function beginUploadCommand(
  limits: UploadBeginLimits = DEFAULT_UPLOAD_BEGIN_LIMITS,
  limitBytes: string = DEFAULT_UPLOAD_BYTES_PER_DAY,
  options?: BeginUploadOptions,
) {
  if (!Number.isInteger(limits.perMinute) || limits.perMinute < 1 || limits.perMinute > 1000) {
    throw new Error('perMinute must be an integer from 1 to 1000');
  }
  if (!/^[1-9]\d{0,17}$/.test(limitBytes)) {
    throw new Error('the upload limit must be a whole number of bytes of at most 18 digits');
  }
  return defineCommand({
    name: 'kernel.file.upload.begin',
    // social: an image or video for a post, so the grant allows a video's size (#409); a document stays at 25 MB.
    input: z.object({ purpose: z.enum(UPLOAD_PURPOSES).optional() }),
    risk: 'R1',
    sideEffect: 'internal',
    access: MEMBERS,
    // The Ludy extension's meetings scope may ask for a grant for a meeting's audio or video, and for nothing else (#2582).
    extension: { scope: 'meetings' },
    handler: async (ctx, input) => {
      if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tải tệp lên được');
      const userId = ctx.actor.userId;
      if (ctx.actor.extension && input.purpose !== 'meeting_audio' && input.purpose !== 'meeting_video') {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy chỉ tải lên được âm thanh và hình của cuộc họp', { rule: 'extension_scope' });
      }
      if (input.purpose === 'hr_evidence' && ctx.role !== 'owner' && ctx.role !== 'admin') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tải lên minh chứng nhân sự');
      }
      if (input.purpose === 'hr_self_document') {
        await assertCanUploadHrSelfDocument(ctx);
      }
      // Resolve commercial storage quota before acquiring the per-user upload lock (Section 3.5 / 4.4).
      const storageQuota = await resolveSoftHardQuota(options?.billingSnapshot, ctx.orgId, 'storageBytes');
      // import: a spreadsheet for a module's import (#465), at most 10 MB.
      const maxBytes = input.purpose === 'meeting_audio'
        ? MAX_MEETING_AUDIO_BYTES
        : input.purpose === 'meeting_video'
          ? MAX_MEETING_VIDEO_BYTES
          : input.purpose === 'social'
            ? MAX_SOCIAL_VIDEO_BYTES
            : input.purpose === 'import'
              ? MAX_IMPORT_BYTES
              : MAX_UPLOAD_BYTES;
      // Serializes begins of one user in one org, so concurrent requests cannot pass either cap together.
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.file_upload:${ctx.orgId}:${userId}`}, 0))`.execute(ctx.trx);
      // Both counts use the database clock: the insert trigger sets created_at and expires_at from now(), the start
      // of the inserting transaction, and they are compared with now() here. Only grants of the last 5 minutes can
      // count (a grant expires 5 minutes after it is created), which bounds the scan on file_upload_recent_idx.
      const counts = await ctx.trx
        .selectFrom('ludy_kernel.file_upload')
        .select([
          sql<string>`count(*) FILTER (WHERE used_at IS NULL AND expires_at > pg_catalog.now())`.as('open'),
          sql<string>`count(*) FILTER (WHERE created_at > pg_catalog.now() - interval '1 minute')`.as('recent'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('created_by', '=', userId)
        .where(sql<boolean>`created_at > pg_catalog.now() - interval '5 minutes'`)
        .executeTakeFirstOrThrow();
      if (Number(counts.open) >= MAX_OPEN_UPLOADS) {
        throw new DomainError('RATE_LIMITED', 429, 'Quá nhiều lượt tải lên đang mở; hãy chờ vài phút rồi thử lại');
      }
      if (Number(counts.recent) >= limits.perMinute) {
        throw new DomainError('RATE_LIMITED', 429, 'Bạn mở quá nhiều lượt tải lên trong một phút; hãy thử lại sau');
      }
      // Read-only "already over" check (#7263): do not issue a presigned staging grant when the org is already at or over its 24h cap.
      await assertUploadCapNotReached(ctx.trx, ctx.orgId, limitBytes);
      // Commercial active storage hard ceiling (Issue #12738 Slice 1E, Section 4.4).
      if (storageQuota && storageQuota.hard !== null) {
        const currentBytes = await countActiveOrgStorageBytes(ctx.trx, ctx.orgId);
        if (currentBytes >= BigInt(storageQuota.hard)) {
          throw storageQuotaExceededError(storageQuota.hard, Number(currentBytes));
        }
      }
      const row = await ctx.trx
        .insertInto('ludy_kernel.file_upload')
        .values({ org_id: ctx.orgId, staging_key: newStagingKey(), created_by: userId, max_bytes: String(maxBytes), purpose: input.purpose })
        .returning(['id', 'staging_key', 'max_bytes', 'expires_at'])
        .executeTakeFirstOrThrow();
      ctx.audit({ upload_id: row.id });
      return { uploadId: row.id, stagingKey: row.staging_key, maxBytes: Number(row.max_bytes), expiresAt: row.expires_at.toISOString() };
    },
  });
}

export const beginUpload = beginUploadCommand();

// Uses a grant, once: only its creator, only before it expires (database clock). The API reads the staging object
// only after this commits, so a second completion of the same upload never reads it again.
export const claimUpload = defineCommand({
  name: 'kernel.file.upload.claim',
  input: z.object({ uploadId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  // The extension's meetings scope uses a grant it asked for, which is one for a meeting's audio or video (#2582).
  extension: { scope: 'meetings' },
  target: (input) => ({ type: 'kernel.file_upload', id: input.uploadId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tải tệp lên được');
    const row = await ctx.trx
      .selectFrom('ludy_kernel.file_upload')
      .select(['staging_key', 'created_by', 'max_bytes', 'purpose', 'used_at', sql<boolean>`expires_at <= pg_catalog.now()`.as('expired')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.uploadId)
      .forUpdate()
      .executeTakeFirst();
    // Another user's grant reads as missing.
    if (!row || row.created_by !== ctx.actor.userId) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt tải lên');
    // A grant made for anything but a meeting's media reads as missing to an extension token.
    if (ctx.actor.extension && row.purpose !== 'meeting_audio' && row.purpose !== 'meeting_video') throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt tải lên');
    if (row.used_at) throw new DomainError('UPLOAD_USED', 409, 'Lượt tải lên này đã được dùng');
    if (row.expired) throw new DomainError('UPLOAD_EXPIRED', 409, 'Lượt tải lên đã hết hạn; hãy tải lại tệp');
    await ctx.trx
      .updateTable('ludy_kernel.file_upload')
      .set({ used_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.uploadId)
      .execute();
    return { stagingKey: row.staging_key, maxBytes: Number(row.max_bytes), purpose: row.purpose };
  },
});

// The most characters of a mail's text kept with it (#779), as the CHECK on ludy_kernel.inbound_message.body_text.
export const INBOUND_TEXT_MAX = 20_000;

export const receiveInbound = defineCommand({
  name: 'kernel.inbound.receive',
  input: z.object({
    messageId: z.string().min(1).max(500),
    from: z.string().max(320).nullable(),
    subject: z.string().max(500).nullable(),
    // The mail's text (#779); absent from a worker built before it.
    text: z.string().min(1).max(INBOUND_TEXT_MAX).nullable().optional(),
    // The seller's lookup link and code read from the mail's text (#2286), at most three; the worker sends them only for a
    // mail with no invoice attachment, and only where the finance module runs.
    lookupHints: z.array(zLookupHint).max(3).optional(),
    // The link to the mail is set here, from the message this command inserts, never taken from the caller.
    files: z.array(zIngestFile.omit({ inboundMessageId: true })).max(20),
    // Set by the worker when it already reserved inbound_emails and attachment_bytes via kernel.usage.reserve (#7271).
    usageReserved: z.boolean().optional(),
  }),
  // Each attachment runs kernel.file.ingest nested, whose event queues the extraction job that sends the file to the
  // AI endpoint (plan §4.7: a job with egress derives R2, through a nested run too; #1698). A system command, so the
  // worker runs it as before.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: INBOUND_RECEIVE_WRITES,
  handler: async (ctx, input) => {
    const message = await ctx.trx
      .insertInto('ludy_kernel.inbound_message')
      .values({
        org_id: ctx.orgId,
        message_id: input.messageId,
        from_address: input.from,
        subject: input.subject,
        body_text: input.text ?? null,
        attachment_count: input.files.length,
      })
      .onConflict((oc) => oc.columns(['org_id', 'message_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!message) return { duplicate: true, fileIds: [] as string[] };
    // What the org used of its daily limits (#675): the message, and the bytes of the attachments it keeps.
    // Skipped when the worker already reserved them under a per-org lock via kernel.usage.reserve (#7271).
    if (!input.usageReserved) {
      const bytes = input.files.reduce((total, file) => total + file.sizeBytes, 0);
      await ctx.trx
        .insertInto('ludy_kernel.org_usage')
        .values([
          { org_id: ctx.orgId, metric: 'inbound_emails', amount: '1' },
          ...(bytes > 0 ? [{ org_id: ctx.orgId, metric: 'attachment_bytes' as const, amount: String(bytes) }] : []),
        ])
        .execute();
    }
    const fileIds: string[] = [];
    for (const file of input.files) {
      const result = await ctx.run<{ fileId: string }>('kernel.file.ingest', { ...file, ...(file.source === 'email' ? { inboundMessageId: message.id } : {}) });
      fileIds.push(result.fileId);
    }
    // A mail with no invoice attachment but with the seller's lookup link or code (#2286): an Inbox item for each hint, so
    // the mail is not lost. A mail with an attachment is read through its file; the hash is the item's key, so the
    // Message-ID itself is not kept in it. raiseOriginalNeeded re-checks URL hosts against the provider table and skips
    // any 23514 CHECK violation inside a per-hint savepoint so bad hints never dead-letter the mail or leak row detail.
    const hints = (input.lookupHints ?? []).filter((hint) => hint.url !== null || hint.code !== null);
    if (input.files.length === 0 && hints.length > 0) {
      // Counts only in the audit row: never a code or a link.
      const raised = await raiseOriginalNeeded(ctx, sha256Hex(new TextEncoder().encode(input.messageId)), hints);
      ctx.audit({ originalNeeded: raised });
    }
    return { duplicate: false, fileIds };
  },
});

// How often one org may rotate its inbound address (#113): perDay in any rolling 24 hours, total ever. Every
// rotation leaves a permanent tombstone row in ludy_kernel.inbound_address, so the total bounds the ledger.
// Enforced by ludy_kernel.inbound_rotate under a per-org lock, so the limit holds across API instances; a replay of
// an existing idempotency key never reaches the definer and does not count.
export interface InboundRotateLimits {
  perDay: number;
  total: number;
}

// The definer uses the same defaults when the API sets no limits.
export const DEFAULT_INBOUND_ROTATE_LIMITS: InboundRotateLimits = { perDay: 3, total: 50 };

// Matches the range the definer accepts.
const MAX_INBOUND_ROTATE_LIMIT = 999_999;

function assertRotateLimit(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_INBOUND_ROTATE_LIMIT) {
    throw new Error(`${name} must be an integer from 1 to ${MAX_INBOUND_ROTATE_LIMIT}`);
  }
}

// Rotates the org's inbound email address (plan §7.6). The old token is tombstoned and never issued again; mail
// to it is dropped by the worker like mail to an unknown token, including mail that was already queued for it
// when the rotation ran (the worker resolves the org when it processes a message, not when the API accepts it), so
// a supplier's mail in flight is lost without a bounce. R3 (plan §4.7: irreversible), since #113: the old address
// is tombstoned for good and the suppliers holding it are cut off, so a hijacked aal1 owner session must not be
// able to do it. As R3 it needs a fresh second factor (P11, enforced by the runtime) and its audit row records the
// assurance used. Owner only, enforced here and again in the definer. Over the limits the definer refuses with
// INBOUND_ROTATE_RATE_LIMITED (429 RATE_LIMITED) before writing anything.
export function inboundRotateCommand(limits: InboundRotateLimits = DEFAULT_INBOUND_ROTATE_LIMITS) {
  assertRotateLimit('perDay', limits.perDay);
  assertRotateLimit('total', limits.total);
  return defineCommand({
    name: 'kernel.inbound.rotate',
    input: z.object({}),
    risk: 'R3',
    // The old address stops receiving at once and is never given out again (a tombstone).
    sideEffect: 'irreversible',
    access: ['owner'],
    handler: async (ctx) => {
      if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới đổi được địa chỉ nhận hóa đơn');
      // Transaction-local, read by the definer right below.
      await sql`SELECT set_config('ludy.inbound_rotate_limit_per_day', ${String(limits.perDay)}, true),
                       set_config('ludy.inbound_rotate_limit_total', ${String(limits.total)}, true)`.execute(ctx.trx);
      const { rows } = await sql<{ token: string | null }>`SELECT ludy_kernel.inbound_rotate() AS token`.execute(ctx.trx);
      const token = rows[0]?.token;
      if (!token) throw new DomainError('INTERNAL', 500, 'Không đổi được địa chỉ nhận hóa đơn');
      await ctx.activity('kernel.org', ctx.orgId, 'inbound.rotated', 'Đổi địa chỉ email nhận hóa đơn; địa chỉ cũ ngừng nhận thư');
      return { inboundToken: token };
    },
  });
}

export const rotateInbound = inboundRotateCommand();

// Rotates the org's conversation address (#2439, the Inbox's own address): the old token is tombstoned and never issued again, mail to it is dropped by the
// worker like mail to an unknown token. R3 and owner only, as the document address's rotation is, with the same limits (the definer counts the rotations of
// this address apart from the document address's).
export function conversationAddressRotateCommand(limits: InboundRotateLimits = DEFAULT_INBOUND_ROTATE_LIMITS) {
  assertRotateLimit('perDay', limits.perDay);
  assertRotateLimit('total', limits.total);
  return defineCommand({
    name: 'kernel.conversation.address_rotate',
    input: z.object({}),
    risk: 'R3',
    sideEffect: 'irreversible',
    access: ['owner'],
    handler: async (ctx) => {
      if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới đổi được địa chỉ email của Hộp thư');
      await sql`SELECT set_config('ludy.inbound_rotate_limit_per_day', ${String(limits.perDay)}, true),
                       set_config('ludy.inbound_rotate_limit_total', ${String(limits.total)}, true)`.execute(ctx.trx);
      const { rows } = await sql<{ token: string | null }>`SELECT ludy_kernel.conversation_address_rotate() AS token`.execute(ctx.trx);
      if (!rows[0]?.token) throw new DomainError('INTERNAL', 500, 'Không đổi được địa chỉ email của Hộp thư');
      await ctx.activity('kernel.org', ctx.orgId, 'conversation_address.rotated', 'Đổi địa chỉ email của Hộp thư; địa chỉ cũ ngừng nhận thư');
      return { rotated: true };
    },
  });
}

const zMessengerCoworkerActionPayload = z.strictObject({
  source: z.literal('messenger'),
  coworkerKey: zMessengerCoworkerKey,
  channelId: zId,
  triggerMessageId: zId,
  risk: z.enum(['R2', 'R3']),
  category: z.enum(['money', 'outbound', 'spend']),
  summary: z.string().trim().min(1).max(1000),
});

export const approveMessengerCoworkerAction = defineCommand({
  name: 'kernel.coworker.messenger_action_approved',
  input: zApprovedCall(zMessengerCoworkerActionPayload),
  risk: 'R3',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'kernel.messenger_coworker_action',
  target: (input) => ({ type: 'messenger.message', id: input.payload.triggerMessageId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    if (!ctx.installed('messenger')) {
      throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Tin nhắn chưa được kích hoạt');
    }
    const messengerEnabled = ctx.appEnabled
      ? await ctx.appEnabled('messenger')
      : !(await offAppsOf(ctx.trx, ctx.orgId)).includes('messenger');
    if (!messengerEnabled) {
      throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Tin nhắn đang bị tắt cho tổ chức này');
    }
    ctx.audit({
      approved_command: 'kernel.coworker.messenger_action_approved',
    });
    return {
      approved: true,
      coworkerKey: input.payload.coworkerKey,
      channelId: input.payload.channelId,
      triggerMessageId: input.payload.triggerMessageId,
      risk: input.payload.risk,
      category: input.payload.category,
    };
  },
});

export const createMessengerCoworkerProposal = defineCommand({
  name: 'kernel.coworker.messenger_proposal.create',
  input: z.strictObject({
    coworkerKey: zMessengerCoworkerKey,
    channelId: zId,
    triggerMessageId: zId,
    risk: z.enum(['R2', 'R3']),
    category: z.enum(['money', 'outbound', 'spend']),
    title: z.string().trim().min(1).max(300),
    summary: z.string().trim().min(1).max(1000),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo được đề xuất từ Tin nhắn');
    }
    if (!ctx.installed('messenger')) {
      throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Tin nhắn chưa được kích hoạt');
    }
    const messengerEnabled = ctx.appEnabled
      ? await ctx.appEnabled('messenger')
      : !(await offAppsOf(ctx.trx, ctx.orgId)).includes('messenger');
    if (!messengerEnabled) {
      throw new DomainError('MODULE_OFF', 403, 'Ứng dụng Tin nhắn đang bị tắt cho tổ chức này');
    }
    const vyCheck = await sql<{ allowed: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS allowed`.execute(ctx.trx);
    if (vyCheck.rows[0]?.allowed !== true) {
      throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với đồng nghiệp AI');
    }
    // Fail-closed check under caller RLS that the triggering message exists, is not deleted, and belongs to the named channel.
    const triggerLookup = await ctx.query<{ id: string; channelId: string; deletedAt?: string | null }>('messenger.message.get', {
      channelId: input.channelId,
      messageId: input.triggerMessageId,
    });
    if (
      triggerLookup.status !== 'ok' ||
      triggerLookup.value.deletedAt != null ||
      triggerLookup.value.channelId.toLowerCase() !== input.channelId.toLowerCase()
    ) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tin nhắn gốc trong kênh này');
    }
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (!entity) {
      throw new DomainError('FORBIDDEN', 403, 'Không tìm thấy pháp nhân hợp lệ để tạo đề xuất');
    }
    const proposalCommand = 'kernel.coworker.messenger_action_approved';
    const proposalKind = 'kernel.messenger_coworker_action';
    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: proposalKind,
        command: proposalCommand,
        title: input.title,
        payload: JSON.stringify({
          source: 'messenger',
          coworkerKey: input.coworkerKey,
          channelId: input.channelId.toLowerCase(),
          triggerMessageId: input.triggerMessageId.toLowerCase(),
          risk: input.risk,
          category: input.category,
          summary: input.summary,
        }),
        eligible_approvers: await eligibleApprovers(ctx.trx, ctx.orgId, proposalCommand),
        authors: JSON.stringify([actorRef(ctx.actor)]),
        tainted: true,
        legal_entity_id: entity.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({
      proposal_id: proposal.id,
      proposal_command: proposalCommand,
      coworker_key: input.coworkerKey,
      channel_id: input.channelId,
      trigger_message_id: input.triggerMessageId,
      risk: input.risk,
      category: input.category,
      tainted: true,
    });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'Đồng nghiệp AI tạo đề xuất chờ duyệt từ Tin nhắn');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind: proposalKind });
    return { proposalId: proposal.id, status: 'pending' as const, tainted: true as const };
  },
});

export const rotateConversationAddress = conversationAddressRotateCommand();

// A user asks for a proposal that is not read from a file, for example reversing a posted journal entry (#138). The
// requester is its author, so with two or more eligible approvers someone else approves it (P10), and the approval
// runs the command at its own risk level (R3 for a posting, with step-up, P11). Asking is R1 and posts nothing.
export const requestProposal = defineCommand({
  name: 'kernel.proposal.request',
  input: z.object({ command: z.enum(REQUESTABLE), input: z.record(z.string(), z.unknown()) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo được đề xuất');
    const draft = zPreparedProposal.parse(await ctx.run(PROPOSAL_PREPARERS[input.command], input.input));
    if (draft.command !== input.command) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    const entity = preparedEntity(draft);
    const coAuthors = preparedCoAuthors(draft);
    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: draft.kind,
        command: draft.command,
        title: draft.title,
        payload: JSON.stringify(draft.payload),
        // P12: who may approve this command right now; approval re-checks each one's role live.
        eligible_approvers: await eligibleApprovers(ctx.trx, ctx.orgId, draft.command),
        authors: JSON.stringify([actorRef(ctx.actor)]),
        // The people the preparer says the proposal rests on besides the requester (never from the client); they count as authors in four-eyes.
        ...(coAuthors ? { co_authors: coAuthors } : {}),
        // Kept so the requester can ask for it again if it expires (#876); the preparer then checks it all anew.
        request_input: JSON.stringify(input.input),
        // The entity it belongs to (#1538): a member limited to other entities neither sees nor decides it.
        ...(entity ? { legal_entity_id: entity } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ proposal_id: proposal.id, proposal_command: draft.command, ...(coAuthors ? { co_authors: coAuthors } : {}) });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'Tạo đề xuất');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind: draft.kind });
    return { proposalId: proposal.id };
  },
});

// The proposals the SYSTEM may file, and the module command that builds each one from the database (it writes nothing). Never a person's list: a person asks through
// kernel.proposal.request and PROPOSAL_PREPARERS, and no command here is in it, so neither a person nor an MCP grant can name one of these. The only entry is the Inbox item of an
// automatic Boost post that went over its rule's cap (ads W6, #6539): an ordinary ads.campaign.launch proposal for the draft the run saved, which an owner or an admin approves
// exactly as they approve any launch (the approval runs the same command and the database's guards judge it as they judge any launch).
const SYSTEM_PREPARERS = {
  'ads.campaign.launch': 'ads.autoboost.prepare_approval',
  'finance.voucher.record': 'finance.payment_collection.prepare_receipt',
  'email.reply.suppress_approved': 'email.reply.prepare_suppression',
  'crm.retainer.renewal_approve': 'crm.retainer.prepare_renewal_proposal',
} as const;

// The system files a proposal on a person's behalf (never in their name): the request is authored by the system, so with no person among its authors any eligible owner or admin approves
// it (the approver is never the requester because there is none). Asking is R1 and writes nothing but the proposal; the approval is the person's, with its own step-up and the
// database's gate. A draft is asked once: the preparer refuses a draft that already has a request.
export const requestSystemProposal = defineCommand({
  name: 'kernel.proposal.request_system',
  input: z.strictObject({
    command: z.enum(['ads.campaign.launch', 'finance.voucher.record', 'email.reply.suppress_approved', 'crm.retainer.renewal_approve']),
    input: z.record(z.string(), z.unknown()),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới tạo được đề xuất này');
    const draft = zPreparedProposal.parse(await ctx.run(SYSTEM_PREPARERS[input.command], input.input));
    if (draft.command !== input.command) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    const entity = preparedEntity(draft);
    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: draft.kind,
        command: draft.command,
        title: draft.title,
        payload: JSON.stringify(draft.payload),
        // P12: who may approve this command right now; approval re-checks each one's role live.
        eligible_approvers: await eligibleApprovers(ctx.trx, ctx.orgId, draft.command),
        authors: JSON.stringify([actorRef(ctx.actor)]),
        request_input: JSON.stringify(input.input),
        ...(draft.tainted ? { tainted: true } : {}),
        ...(entity ? { legal_entity_id: entity } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (draft.command === 'email.reply.suppress_approved' && typeof draft.payload.conversationId === 'string') {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_draft')
        .set({ state: 'stale', body: null, decided_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', draft.payload.conversationId)
        .where('source', '=', 'auto')
        .where('state', 'in', ['requested', 'live'])
        .execute();
    }
    if (draft.command === 'crm.retainer.renewal_approve' && typeof draft.payload.cycleId === 'string') {
      await ctx.run('crm.retainer.link_proposal', {
        cycleId: draft.payload.cycleId,
        proposalId: proposal.id,
        checkinDraft: typeof draft.payload.checkinDraft === 'string' ? draft.payload.checkinDraft : '',
        aiOrigin: draft.payload.aiOrigin === 'ai' ? 'ai' : 'deterministic',
      });
    }
    ctx.audit({ proposal_id: proposal.id, proposal_command: draft.command, requested_by: 'system' });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'Hệ thống tạo đề xuất');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind: draft.kind });
    return { proposalId: proposal.id };
  },
});

// The database's approval gate (#1793), its refusals as the approval's own (the checks above make them rare).
// It returns the decision the database applied, which the approval's audit row records.
interface GateDecision {
  fourEyes: FourEyesOutcome;
  selfApproved: boolean;
  eligibleCount: number;
  preset: string;
  version: number;
}

async function approveInDatabase(ctx: CommandContext, id: string, revision: number, fallback: GateDecision): Promise<GateDecision> {
  // A database the gate's migration has not reached yet (a runtime ahead of its schema, as some tests build) has
  // neither the gate nor the guard that refuses the plain update: the approval is written as before #1793.
  const { rows: gated } = await sql<{ gate: boolean }>`SELECT pg_catalog.to_regprocedure('ludy_kernel.proposal_approve(uuid,integer,uuid)') IS NOT NULL AS gate`.execute(ctx.trx);
  if (gated[0]?.gate !== true) {
    await ctx.trx
      .updateTable('ludy_kernel.proposal')
      .set({ status: 'approved', decided_by: ctx.actor.type === 'user' ? ctx.actor.userId : null, decided_at: ctx.now, executed_command_id: ctx.commandId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', id)
      .execute();
    return fallback;
  }
  try {
    const { rows } = await sql<{ d: GateDecision }>`SELECT ludy_kernel.proposal_approve(${id}::uuid, ${revision}::int, ${ctx.commandId}::uuid) AS d`.execute(ctx.trx);
    const decided = rows[0]?.d;
    if (!decided) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
    return decided;
  } catch (error) {
    const pg = error as { code?: string; message?: string };
    if (pg?.code !== '42501') throw error;
    if (pg.message === 'NOT_FOUND') throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
    if (pg.message === 'PROPOSAL_DECIDED') throw new DomainError('PROPOSAL_DECIDED', 409, 'Đề xuất này đã được xử lý');
    if (pg.message === 'STALE_REVISION') throw new DomainError('STALE_REVISION', 409, 'Đề xuất đã thay đổi, hãy tải lại');
    if (pg.message === 'FOUR_EYES_REQUIRED') {
      throw new DomainError('FOUR_EYES_REQUIRED', 403, 'Cần một người khác duyệt (bạn đã tải lên hoặc chỉnh sửa đề xuất này)', { rule: 'P10' });
    }
    if (pg.message === 'NOT_ELIGIBLE') throw new DomainError('NOT_ELIGIBLE', 403, 'Bạn không có quyền duyệt đề xuất này', { rule: 'P12' });
    throw error;
  }
}

async function lockPendingProposal(ctx: CommandContext, id: string, revision?: number) {
  const proposal = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!proposal) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất');
  // An expired proposal (#876) is terminal: nobody approves, edits or rejects it any more.
  if (proposal.status === 'expired') {
    throw new DomainError(
      'PROPOSAL_EXPIRED',
      409,
      proposal.superseded_by
        ? 'Đề xuất này đã được thay bằng đề xuất mới hơn nên không duyệt, sửa hay từ chối được nữa'
        : 'Đề xuất này đã quá hạn chờ duyệt nên không duyệt, sửa hay từ chối được nữa',
    );
  }
  if (proposal.status !== 'pending') throw new DomainError('PROPOSAL_DECIDED', 409, 'Đề xuất này đã được xử lý');
  if (revision !== undefined && proposal.revision !== revision) {
    throw new DomainError('STALE_REVISION', 409, 'Đề xuất đã thay đổi, hãy tải lại');
  }
  return proposal;
}

// True when lineAccounts asks for any account or costObject other than the one stored in the revision.
function changesContent(payload: unknown, lineAccounts: z.infer<typeof zLineAccounts>): boolean {
  if (lineAccounts.length === 0) return false;
  const parsed = zPurchaseProposal.safeParse(payload);
  if (!parsed.success) return true;
  const stored = new Map(parsed.data.lines.map((l) => [l.lineNo, l]));
  return lineAccounts.some((l) => {
    const prev = stored.get(l.lineNo);
    if (!prev || prev.account !== l.account) return true;
    if (l.costObject === undefined) return false;
    const a = prev.costObject ?? null;
    const b = l.costObject ?? null;
    if (!a && !b) return false;
    if (!a || !b) return true;
    return a.kind !== b.kind || a.code.trim().toUpperCase() !== b.code.trim().toUpperCase() || (a.id ?? null) !== (b.id ?? null);
  });
}

// Edits a pending proposal: the new content becomes a new revision authored by the editor (plan §8.3), and
// the approval policy runs again on it. An edit never approves; kernel.proposal.approve does, separately.
//
// It declares proposalEditor: the runtime runs a reviser only for the command that declares it (#161, #216).
export const editProposal = defineCommand({
  name: 'kernel.proposal.edit',
  proposalEditor: true,
  // lineAccounts, an exchangeRate for a foreign-currency invoice read without one (#918), the legal entity whose books
  // the invoice goes to (#1280, only the proposal's own since #1764), a purchase invoice dueDate (#4395), or several of them.
  input: z
    .object({
      id: zId,
      revision: z.number().int().positive(),
      lineAccounts: zLineAccounts.min(1).optional(),
      exchangeRate: zExchangeRate.optional(),
      legalEntityId: zId.optional(),
      dueDate: zLocalDate.nullable().optional(),
    })
    .refine(
      (v) => v.lineAccounts !== undefined || v.exchangeRate !== undefined || v.legalEntityId !== undefined || v.dueDate !== undefined,
      'lineAccounts, exchangeRate, legalEntityId or dueDate',
    ),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'kernel.proposal', id: input.id }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới chỉnh sửa được');
    const proposal = await lockPendingProposal(ctx, input.id, input.revision);
    // A proposal stays in its legal entity (#1764): moving it would show one entity's document to another's members,
    // and its entity never changes (ADR-0021, b_legal_entity). The database refuses it too (proposal_entity_payload).
    if (input.legalEntityId !== undefined && input.legalEntityId.toLowerCase() !== proposal.legal_entity_id) throw legalEntityMoveRefused();
    await refuseWhileReextracting(ctx, proposal.source_file_id, proposal.extraction_id);
    // The module's reviser for this proposal's command, from the registered definitions (their `revises`).
    const reviser = ctx.reviserOf(proposal.command);
    if (!reviser) throw new DomainError('NOT_EDITABLE', 422, 'Loại đề xuất này không chỉnh sửa được');
    const authors = parseAuthors(proposal.authors);
    if (!authors) throw new DomainError('NOT_EDITABLE', 422, 'Đề xuất thiếu thông tin người soạn nên không chỉnh sửa được');
    const revised = await ctx.run<{ changed: boolean; payload: unknown }>(
      reviser,
      {
        payload: proposal.payload,
        lineAccounts: input.lineAccounts ?? [],
        ...(input.exchangeRate ? { exchangeRate: input.exchangeRate } : {}),
        ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
        ...(input.dueDate !== undefined ? { dueDate: input.dueDate } : {}),
      },
      { proposalId: proposal.id },
    );
    if (!revised.changed) return { revision: proposal.revision, changed: false };
    const named = zId.safeParse((revised.payload as { legalEntityId?: unknown } | null)?.legalEntityId);
    if (named.success && named.data.toLowerCase() !== proposal.legal_entity_id) throw legalEntityMoveRefused();
    const revision = proposal.revision + 1;
    await ctx.trx
      .updateTable('ludy_kernel.proposal')
      .set({ payload: JSON.stringify(revised.payload), revision, authors: JSON.stringify(addAuthor(authors, actorRef(ctx.actor))) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposal.id)
      .execute();
    ctx.audit({ revision });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.edited', `Chỉnh sửa (bản ${revision})`);
    return { revision, changed: true };
  },
});

// The signature verification stored on an invoice proposal (#674), and whether approving it needs the approver's
// confirmation: an invoice read from e-invoice XML whose signature is not verified, including one read before #674
// (no verification stored) and an unsigned cash register invoice (unverified, cash_register).
function signatureOf(payload: unknown): { status: string | null; reason: string | null; needsConfirmation: boolean } {
  const body = payload as { signature?: unknown; extractionMethod?: unknown } | null;
  const parsed = zProposalSignature.safeParse(body?.signature);
  const status = parsed.success ? parsed.data.status : null;
  const reason = parsed.success ? parsed.data.reason : null;
  const xml = body?.extractionMethod === 'einvoice_xml';
  return { status, reason, needsConfirmation: status === 'unverified' || (xml && status !== 'verified') };
}

export const approveProposal = defineCommand({
  name: 'kernel.proposal.approve',
  input: z.object({
    id: zId,
    revision: z.number().int().positive(),
    // The accounts the approver saw. They must match the revision: changing them is an edit, never an approval.
    lineAccounts: zLineAccounts.optional(),
    note: z.string().max(500).optional(),
    acceptFailedChecks: z.boolean().optional(),
    // The approver confirmed this revision of an invoice whose digital signature is unverified (#674). Required for
    // such an invoice (SIGNATURE_UNVERIFIED otherwise); the revision above binds it to what the approver saw. An
    // approval of such an invoice that went through was therefore confirmed: its audit row and the revision's payload
    // (signature.status) say so.
    acceptUnverifiedSignature: z.boolean().optional(),
    // A purchase invoice dated in a locked month (#478): the approver posts its entry on this date, in an open month.
    // An approval-time choice like acceptFailedChecks, never part of the revision: finance.purchase.record checks it
    // and the audit row records it. Only a user's single approval sets it; a bulk approval and an agent never do.
    postingDate: zLocalDate.optional(),
  }),
  risk: 'R3',
  // Approving runs the proposal's command: a posting, a payment or another R3 effect.
  sideEffect: 'financial',
  access: APPROVERS,
  // A chief accountant (an org-wide role assignment holding it, #1279) passes this gate too; P12 still decides.
  permission: LEDGER_APPROVE_PERMISSION,
  target: (input) => ({ type: 'kernel.proposal', id: input.id }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới duyệt được');
    const proposal = await lockPendingProposal(ctx, input.id, input.revision);
    if (input.postingDate !== undefined && proposal.command !== PURCHASE_COMMAND) {
      throw new DomainError('POSTING_DATE_NOT_ALLOWED', 422, 'Chỉ hóa đơn mua vào mới chọn được ngày ghi sổ khác ngày hóa đơn');
    }
    // A re-extraction in flight would replace this revision's content (issue #40).
    await refuseWhileReextracting(ctx, proposal.source_file_id, proposal.extraction_id);
    if (!PROPOSAL_COMMANDS.has(proposal.command)) throw new DomainError('FORBIDDEN', 403, 'Loại đề xuất không được hỗ trợ');
    if (input.lineAccounts && changesContent(proposal.payload, input.lineAccounts)) {
      throw new DomainError('CONTENT_CHANGED', 409, 'Bạn đã đổi tài khoản nhưng chưa lưu; hãy lưu chỉnh sửa trước khi duyệt');
    }
    // P12 (snapshot and live role) and P10 (four-eyes), on the revision being approved.
    const decision = await decideApproval(ctx.trx, ctx.orgId, ctx.actor, proposal, { lock: true });
    if (decision.reason === 'four_eyes') {
      throw new DomainError('FOUR_EYES_REQUIRED', 403, 'Cần một người khác duyệt (bạn đã tải lên hoặc chỉnh sửa đề xuất này)', { rule: 'P10' });
    }
    if (decision.reason !== 'ok') {
      throw new DomainError('NOT_ELIGIBLE', 403, 'Bạn không có quyền duyệt đề xuất này', { rule: 'P12' });
    }
    // An invoice whose digital signature could not be verified (#674) is approved only with the approver's explicit
    // confirmation of this revision. It never blocks the invoice otherwise: confirmed, it is approved as any other.
    const signature = proposal.command === PURCHASE_COMMAND ? signatureOf(proposal.payload) : null;
    if (signature?.needsConfirmation && input.acceptUnverifiedSignature !== true) {
      throw new DomainError('SIGNATURE_UNVERIFIED', 422, 'Chưa xác minh được chữ ký số của hóa đơn này; hãy kiểm tra hóa đơn gốc rồi xác nhận khi duyệt');
    }
    // Approved for its command by this command: the runtime's proposal state gate lets the command run only now.
    // The same transaction ends 'executed', or rolls back to 'pending' if the command fails. The database decides P09,
    // P10 and P12 again and writes the approval (ludy_kernel.proposal_approve, #1793): a user's session reaches
    // 'approved' no other way. The audit row records the decision it applied.
    const applied = await approveInDatabase(ctx, proposal.id, proposal.revision, {
      fourEyes: decision.fourEyes,
      selfApproved: decision.selfApproved,
      eligibleCount: decision.eligibleCount,
      preset: decision.orgPolicy.preset,
      version: decision.orgPolicy.version,
    });
    // Record co_author: true when a co-author who did not write the proposal approves because nobody else is eligible (#2749).
    const coAuthor = !applied.selfApproved && (proposal.co_authors ?? []).includes(ctx.actor.userId);
    ctx.audit({
      revision: proposal.revision,
      aal: ctx.actor.aal,
      policy: { P12: 'pass', P10: applied.fourEyes },
      // The rules, the org's preset and its version, and the build this approval ran under (plan §4.7, #1402).
      policy_version: APPROVAL_POLICY_VERSION,
      org_policy: { preset: applied.preset, version: applied.version },
      build: ctx.build,
      eligible_approvers: applied.eligibleCount,
      self_approved: applied.selfApproved,
      ...(coAuthor ? { co_author: true } : {}),
      accept_failed_checks: input.acceptFailedChecks ?? false,
      // An invoice's signature verification and whether the approver confirmed it (#674).
      ...(signature
        ? { accept_unverified_signature: input.acceptUnverifiedSignature === true, signature_status: signature.status, signature_reason: signature.reason }
        : {}),
      ...(input.postingDate !== undefined ? { posting_date: input.postingDate } : {}),
    });
    const result = await ctx.run<Record<string, unknown>>(
      proposal.command,
      {
        payload: proposal.payload,
        acceptFailedChecks: input.acceptFailedChecks ?? false,
        ...(input.postingDate !== undefined ? { postingDate: input.postingDate } : {}),
      },
      { proposalId: proposal.id },
    );
    await ctx.trx
      .updateTable('ludy_kernel.proposal')
      .set({
        status: 'executed',
        decision_note: input.note ?? null,
        result: JSON.stringify(result),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposal.id)
      .execute();
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.approved', 'Đã duyệt');
    await appendVyActivityStepIfAvailable(ctx.trx, {
      orgId: ctx.orgId,
      subjectType: 'proposal',
      subjectId: proposal.id,
      kind: 'human_decision',
      status: 'done',
      actorType: 'user',
      actorId: ctx.actor.userId,
      summary: 'Đã duyệt đề xuất',
      detail: { decision: 'approved', revision: proposal.revision },
    });
    await emitProposalDecided(ctx, proposal, 'approved');
    await settleRoutineRunForProposal(ctx.trx, {
      proposalId: proposal.id,
      outcome: 'approved',
      actorType: 'user',
      actorId: ctx.actor.userId,
    });
    return result;
  },
});

// The refusals of one item that leave the rest of the batch going: every per-proposal code the nested
// kernel.proposal.approve can raise for that proposal's state, its approval policy or its content. Listed by code,
// never by status: any other error aborts the whole batch, including an unknown or newly added code, FORBIDDEN (a
// proposal command the kernel does not support, the proposal state gate), a second factor that went stale while the
// batch ran (STEP_UP_REQUIRED: one step-up covers the whole batch or none of it), INVALID, and every server fault.
export const BULK_ITEM_REFUSALS: ReadonlySet<string> = new Set([
  // The proposal (lockPendingProposal, refuseWhileReextracting): another org's id reads like one that does not exist.
  'NOT_FOUND',
  // The proposal's command belongs to an app the org switched off or does not hold (ADR-0053): that item waits, the others go on.
  'MODULE_OFF',
  'PROPOSAL_DECIDED',
  // A proposal that expired while the batch was prepared (#876).
  'PROPOSAL_EXPIRED',
  'STALE_REVISION',
  'EXTRACTION_PENDING',
  // The approval policy (decideApproval): P10 and P12.
  'FOUR_EYES_REQUIRED',
  'NOT_ELIGIBLE',
  // An invoice whose digital signature is unverified, sent without its confirmation (#674).
  'SIGNATURE_UNVERIFIED',
  // Recording a purchase (finance.purchase.record and its account check).
  'CHECKS_BLOCKING',
  'CHECKS_FAILED',
  'DUPLICATE_INVOICE',
  'TOTAL_MISMATCH',
  'UNBALANCED',
  'UNKNOWN_LINE',
  'UNSUPPORTED_CURRENCY',
  // A sale no longer the org's own, or a purchase the org issued (#313): the org tax code changed since.
  'NOT_OWN_SALE',
  'SALE_OTHER_ENTITY',
  'OWN_INVOICE',
  // CRM recurring retainer renewal proposals (#12304): skip cancelled or already-quoted items without aborting the batch.
  'RETAINER_CANCELLED',
  'RETAINER_CYCLE_ALREADY_QUOTED',
  'RETAINER_CYCLE_NOT_FOUND',
  // A line's account against its direction (#430): revenue on a sale line only.
  'NOT_REVENUE_ACCOUNT',
  'REVENUE_ACCOUNT_ON_PURCHASE',
  // A purchase line no rule matched, with no account chosen yet (#2091).
  'ACCOUNT_UNCLASSIFIED',
  'UNKNOWN_ACCOUNT',
  'ACCOUNT_INACTIVE',
  'PARENT_TAGGED',
  // Reversing an entry (finance.journal.reverse).
  'ENTRY_NOT_FOUND',
  'ALREADY_REVERSED',
  'ENTRY_IS_REVERSAL',
  'REVERSAL_DATE_BEFORE_ENTRY',
  'OPENING_REVERSAL_DATE',
  // Posting a cash or bank voucher (finance.voucher.record, #327) and foreign-currency settlements (#963).
  'VOUCHER_INVALID',
  'PARTY_NOT_FOUND',
  'FX_DOCUMENT_NOT_OPEN',
  'FX_INVOICE_OVERSETTLED',
  'FX_SETTLEMENT_STALE',
  'FX_DATE_BEFORE_INVOICE',
  'FX_PARTY_MISMATCH',
  'FX_PAID_AMOUNT_MISMATCH',
  'FX_SETTLEMENT_INVALID',
  'FX_SETTLEMENT_EXISTS',
  // A voucher made from a bank statement line (#326): the line no longer fits it, or another voucher settled it.
  'BANK_LINE_NOT_FOUND',
  'BANK_LINE_MISMATCH',
  'BANK_LINE_MATCHED',
  // Posting into a locked month (#329): the proposal's date is in or before the last locked month.
  'PERIOD_LOCKED',
  // Posting on or before the org's opening entry (#366).
  'BEFORE_OPENING_BALANCE',
  // A legal entity the approver may not see, or a document posted in another entity before (#1280).
  'LEGAL_ENTITY_NOT_ALLOWED',
  'SOURCE_LEGAL_ENTITY',
  // Ludy Flows Slice 2 batch-eligible finance proposal twins (finance.einvoice_draft.create_approved, finance.payment_reminder.send_approved; #13534).
  'EINVOICE_DRAFT_NOT_FOUND',
  'EINVOICE_NOT_DRAFT',
  'EINVOICE_ENTITY_FIXED',
  'EINVOICE_TOTAL_TOO_LARGE',
  'EINVOICE_BUYER_NATIONALITY_REQUIRED',
  'EINVOICE_BUYER_NATIONALITY_INVALID',
  'EINVOICE_SERIES_NOT_FOUND',
  'EINVOICE_SERIES_ENTITY',
  'EINVOICE_SOURCE_LINE_LOCKED',
  'EINVOICE_DRAFT_INVALID',
  'NOTHING_OVERDUE',
  'CUSTOMER_PAUSED',
  'STALE_REMINDER',
  'CUSTOMER_EMAIL_REQUIRED',
  'ZALO_OA_NOT_CONNECTED',
  'CUSTOMER_ZALO_REQUIRED',
  'ZALO_OA_VN_ONLY',
  'REMINDER_AI_TEXT_INVALID',
  'ALREADY_REMINDED',
  'PAY_TO_NOT_FOUND',
  'REMINDER_INVALID',
  'PARTY_CHANGING',
]);

// The proposals approved one at a time, never in a batch: imported from ./single-approval-commands.ts
// so bulk approval and agent profile share the exact same list without duplication.

// Whether a nested approval's error refuses only that item.
export function isBulkItemRefusal(error: unknown): error is DomainError {
  return error instanceof DomainError && BULK_ITEM_REFUSALS.has(error.code);
}

// Commands whose approval records a cash or bank voucher and takes its per-type numbering lock (#509, #2793).
export const VOUCHER_BULK_COMMANDS = [VOUCHER_COMMAND, PAYROLL_PAYMENT_COMMAND] as const;

// The order a bulk approval runs its items in, so that concurrent batches take their locks in one order. Every item
// but a cash or bank voucher comes first, in id order, so two batches over the same proposals lock them in the same
// order. Vouchers (#327) and payroll payment vouchers (#2532, #2793) follow, by voucher type (VOUCHER_TYPES order) and
// then id: posting one holds its entity's numbering lock for its type until commit (20261019270000, 20261103040000),
// so a batch taking PT then PC and another taking PC then PT would deadlock (40P01, both users told to retry). In one
// type order the second batch waits for the first. A voucher made from a bank statement line (#326) also locks that
// line, and a payroll payment voucher locks its (run, kind) slot (20261212114500) after its numbering lock.
// voucherTypes: the voucher type of each voucher item, by proposal id; items not in it are not vouchers.
export function bulkApproveOrder<T extends { id: string }>(items: readonly T[], voucherTypes: ReadonlyMap<string, string>): T[] {
  const rank = (id: string) => {
    const type = voucherTypes.get(id) ?? voucherTypes.get(id.toLowerCase());
    return type === undefined ? 0 : 1 + Math.max(0, (VOUCHER_TYPES as readonly string[]).indexOf(type));
  };
  return [...items].sort((a, b) => {
    const byRank = rank(a.id) - rank(b.id);
    if (byRank !== 0) return byRank;
    const la = a.id.toLowerCase();
    const lb = b.id.toLowerCase();
    return la < lb ? -1 : la > lb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export type BulkApproveResult =
  | { id: string; outcome: 'approved'; result: Record<string, unknown> }
  | { id: string; outcome: 'refused'; code: string; rule: string | null };

// Approves many pending proposals in one action (issue #315): one R3 command, so the runtime checks the role, the
// fresh second factor (P11) and, for a remote Supabase Auth, the live session once, before any item; a stale step-up
// refuses the whole batch. Each item then runs kernel.proposal.approve as a nested command, which applies its own
// P12 eligibility and P10 four-eyes decision and writes its own audit row, exactly as approving it alone would. An
// item refused with a listed per-proposal code (BULK_ITEM_REFUSALS) rolls back to its savepoint and the others go
// on. Each item runs under ctx.tryRun (issue #429), so a refused item also gets its own denied/failed audit row for
// kernel.proposal.approve with the proposal as its target, written by the runtime once the items ran, the
// row approving it alone would have left, linked to the batch (detail parentCommandId, the batch row's command_id).
// The batch's audit row lists every item's outcome. When the whole batch aborts, the item rows roll back with it and
// the batch's own refusal row records it. Items run in the order of
// bulkApproveOrder, so concurrent batches take their locks in the same order. No line
// accounts and no acceptFailedChecks: a bulk approval only approves what it would approve as shown, and an invoice
// with failed checks is refused (CHECKS_FAILED) for a one-by-one review.
export const approveProposals = defineCommand({
  name: 'kernel.proposal.approve_many',
  // At most MAX_BULK_APPROVE (50) items, each once. Each is a ledger posting in the same transaction, so the batch
  // stays short; the Inbox sends a larger selection in several batches, each under the same step-up freshness rule.
  input: z.object({ items: zBulkApproveItems }),
  risk: 'R3',
  // Each item runs its proposal's posting, as kernel.proposal.approve does.
  sideEffect: 'financial',
  access: APPROVERS,
  // A chief accountant (an org-wide role assignment holding it, #1279) passes this gate too; P12 still decides.
  permission: LEDGER_APPROVE_PERMISSION,
  handler: async (ctx, input): Promise<{ results: BulkApproveResult[] }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới duyệt được');
    // The voucher type of each voucher item, read without a lock: a pending voucher is never edited, so its type stays.
    // Each item is still locked and checked by its own nested approval.
    const vouchers = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', sql<string | null>`payload ->> 'type'`.as('voucher_type')])
      .where('org_id', '=', ctx.orgId)
      .where('command', 'in', VOUCHER_BULK_COMMANDS)
      .where('id', 'in', input.items.map((i) => i.id))
      .execute();
    const voucherTypes = new Map(vouchers.map((v) => [v.id, v.voucher_type ?? '']));
    const singleOnly = new Set(
      (
        await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('command', 'in', SINGLE_APPROVAL_COMMANDS)
          .where('id', 'in', input.items.map((i) => i.id))
          .execute()
      ).map((p) => p.id),
    );
    // A proposal carrying an anomaly flag (#2380) is approved one by one, with its flag on the screen: refused here like the
    // single-approval commands, whatever the client sent.
    const flagged = new Set(
      (
        await sql<{ id: string }>`
          SELECT p.id FROM ludy_kernel.proposal p
          WHERE p.org_id = ${ctx.orgId} AND p.id = ANY(${input.items.map((i) => i.id)}::uuid[])
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.payload -> 'checks') = 'array' THEN p.payload -> 'checks' ELSE '[]'::jsonb END) c
              WHERE c ->> 'id' LIKE ${ANOMALY_CHECK_PREFIX + '%'})`.execute(ctx.trx)
      ).rows.map((p) => p.id),
    );
    // Pre-lock all non-refused proposal rows in canonical id ASC order BEFORE running nested approvals so item 1's
    // vy_routine_run settlement lock (vy_routine -> vy_routine_run) can never AB-BA deadlock with concurrent single
    // approvals/rejections locking item 2's proposal row first.
    const lockableIds = [
      ...new Set(
        input.items
          .map((i) => i.id.toLowerCase())
          .filter((id) => !singleOnly.has(id) && !flagged.has(id)),
      ),
    ].sort();
    if (lockableIds.length > 0) {
      await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', lockableIds)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
    }

    const outcomes = new Map<string, BulkApproveResult>();
    for (const item of bulkApproveOrder(input.items, voucherTypes)) {
      // Postgres hands ids back in lower case and zod's uuid accepts upper case: compare in lower case.
      const key = item.id.toLowerCase();
      if (singleOnly.has(key) || flagged.has(key)) {
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: 'BULK_NOT_ALLOWED', rule: null });
        continue;
      }
      // An item's confirmation of an unverified signature (#674) is passed on with its own id and revision.
      const confirm = item.acceptUnverifiedSignature === true ? { acceptUnverifiedSignature: true } : {};
      const attempt = await ctx.tryRun<Record<string, unknown>>('kernel.proposal.approve', { id: item.id, revision: item.revision, ...confirm }, { recover: isBulkItemRefusal });
      if (attempt.status === 'ok') {
        outcomes.set(item.id, { id: item.id, outcome: 'approved', result: attempt.value });
      } else {
        const { refusal } = attempt;
        const rule = typeof refusal.details?.rule === 'string' ? refusal.details.rule : null;
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: refusal.code, rule });
      }
    }
    const results = input.items.map((item) => outcomes.get(item.id) as BulkApproveResult);
    ctx.audit({
      approved: results.filter((r) => r.outcome === 'approved').length,
      refused: results.filter((r) => r.outcome === 'refused').length,
      // Each item's confirmation of an unverified signature as the batch sent it (#674); the item's own approval row
      // records the signature it confirmed.
      items: results.map((r, i) => {
        const accept_unverified_signature = input.items[i]?.acceptUnverifiedSignature === true;
        return r.outcome === 'approved'
          ? { id: r.id, outcome: r.outcome, accept_unverified_signature }
          : { id: r.id, outcome: r.outcome, code: r.code, rule: r.rule, accept_unverified_signature };
      }),
    });
    return { results };
  },
});

export type RejectRunBatchItemResult =
  | { id: string; outcome: 'rejected' }
  | { id: string; outcome: 'refused'; code: string; rule: string | null };

// 1-click Routine Batch Approval (#13531, Refs #13366): R3 step-up once, verifies every item belongs to the target
// routine run under caller RLS (preventing cross-run or unauthorized proposal injection), refuses SINGLE_APPROVAL_COMMANDS
// and anomaly-flagged proposals (BULK_NOT_ALLOWED), and delegates each remaining item via nested ctx.tryRun to
// kernel.proposal.approve in deterministic bulkApproveOrder (preserving P10 four-eyes, P12 role/permission, savepoint
// partial refusal, per-item audit linkage via parentCommandId, and unified run settlement).
export const approveRunBatch = defineCommand({
  name: 'kernel.proposal.approve_run_batch',
  input: z.object({ runId: zId, items: zBulkApproveItems }),
  risk: 'R3',
  sideEffect: 'financial',
  access: APPROVERS,
  permission: LEDGER_APPROVE_PERMISSION,
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ runId: string; results: BulkApproveResult[] }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới duyệt được');
    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }

    const requestedIds = input.items.map((i) => i.id.toLowerCase());
    const linked = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run_proposal')
      .select('proposal_id')
      .where('org_id', '=', ctx.orgId)
      .where('routine_run_id', '=', input.runId)
      .where('proposal_id', 'in', requestedIds)
      .execute();
    const linkedSet = new Set(linked.map((r) => r.proposal_id.toLowerCase()));
    if (linkedSet.size !== requestedIds.length) {
      throw new DomainError(
        'PROPOSAL_NOT_IN_RUN',
        404,
        'Có đề xuất không thuộc lượt chạy định kỳ này hoặc bạn không có quyền xem',
      );
    }

    const vouchers = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', sql<string | null>`payload ->> 'type'`.as('voucher_type')])
      .where('org_id', '=', ctx.orgId)
      .where('command', 'in', VOUCHER_BULK_COMMANDS)
      .where('id', 'in', requestedIds)
      .execute();
    const voucherTypes = new Map(vouchers.map((v) => [v.id, v.voucher_type ?? '']));
    const singleOnly = new Set(
      (
        await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('command', 'in', SINGLE_APPROVAL_COMMANDS)
          .where('id', 'in', requestedIds)
          .execute()
      ).map((p) => p.id.toLowerCase()),
    );
    const flagged = new Set(
      (
        await sql<{ id: string }>`
          SELECT p.id FROM ludy_kernel.proposal p
          WHERE p.org_id = ${ctx.orgId} AND p.id = ANY(${requestedIds}::uuid[])
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.payload -> 'checks') = 'array' THEN p.payload -> 'checks' ELSE '[]'::jsonb END) c
              WHERE c ->> 'id' LIKE ${ANOMALY_CHECK_PREFIX + '%'})`.execute(ctx.trx)
      ).rows.map((p) => p.id.toLowerCase()),
    );

    // Pre-lock all non-refused proposal rows in canonical id ASC order BEFORE running nested approvals so item 1's
    // vy_routine_run settlement lock (vy_routine -> vy_routine_run) can never AB-BA deadlock with concurrent single
    // approvals/rejections locking item 2's proposal row first.
    const lockableIds = [
      ...new Set(requestedIds.filter((id) => !singleOnly.has(id) && !flagged.has(id))),
    ].sort();
    if (lockableIds.length > 0) {
      await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', lockableIds)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();
    }

    const outcomes = new Map<string, BulkApproveResult>();
    for (const item of bulkApproveOrder(input.items, voucherTypes)) {
      const key = item.id.toLowerCase();
      if (singleOnly.has(key) || flagged.has(key)) {
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: 'BULK_NOT_ALLOWED', rule: null });
        continue;
      }
      const confirm = item.acceptUnverifiedSignature === true ? { acceptUnverifiedSignature: true } : {};
      const attempt = await ctx.tryRun<Record<string, unknown>>(
        'kernel.proposal.approve',
        { id: item.id, revision: item.revision, ...confirm },
        { recover: isBulkItemRefusal },
      );
      if (attempt.status === 'ok') {
        outcomes.set(item.id, { id: item.id, outcome: 'approved', result: attempt.value });
      } else {
        const { refusal } = attempt;
        const rule = typeof refusal.details?.rule === 'string' ? refusal.details.rule : null;
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: refusal.code, rule });
      }
    }

    const results = input.items.map((item) => outcomes.get(item.id) as BulkApproveResult);
    ctx.audit({
      run_id: input.runId,
      approved: results.filter((r) => r.outcome === 'approved').length,
      refused: results.filter((r) => r.outcome === 'refused').length,
      items: results.map((r, i) => {
        const accept_unverified_signature = input.items[i]?.acceptUnverifiedSignature === true;
        return r.outcome === 'approved'
          ? { id: r.id, outcome: r.outcome, accept_unverified_signature }
          : { id: r.id, outcome: r.outcome, code: r.code, rule: r.rule, accept_unverified_signature };
      }),
    });
    return { runId: input.runId, results };
  },
});

// 1-click Routine Batch Rejection (#13531, Refs #13366): verifies every item belongs to the target routine run under
// caller RLS, locks each pending proposal FOR UPDATE in canonical id order, explicitly verifies proposal.revision === item.revision
// (refusing concurrent edits with STALE_REVISION without aborting valid siblings), and delegates via ctx.tryRun to
// kernel.proposal.reject (preserving audit linkage via parentCommandId and unified run settlement).
export const rejectRunBatch = defineCommand({
  name: 'kernel.proposal.reject_run_batch',
  input: z.object({
    runId: zId,
    items: zRejectRunBatchItems,
    reason: z.string().max(500).optional(),
  }),
  risk: 'R2',
  sideEffect: 'internal',
  access: APPROVERS,
  permission: LEDGER_APPROVE_PERMISSION,
  target: (input) => ({ type: 'kernel.vy_routine_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ runId: string; results: RejectRunBatchItemResult[] }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới từ chối được');
    const run = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!run) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy lượt chạy định kỳ');
    }

    const requestedIds = input.items.map((i) => i.id.toLowerCase());
    const linked = await ctx.trx
      .selectFrom('ludy_kernel.vy_routine_run_proposal')
      .select('proposal_id')
      .where('org_id', '=', ctx.orgId)
      .where('routine_run_id', '=', input.runId)
      .where('proposal_id', 'in', requestedIds)
      .execute();
    const linkedSet = new Set(linked.map((r) => r.proposal_id.toLowerCase()));
    if (linkedSet.size !== requestedIds.length) {
      throw new DomainError(
        'PROPOSAL_NOT_IN_RUN',
        404,
        'Có đề xuất không thuộc lượt chạy định kỳ này hoặc bạn không có quyền xem',
      );
    }

    const ordered = [...input.items].sort((a, b) => {
      const la = a.id.toLowerCase();
      const lb = b.id.toLowerCase();
      return la < lb ? -1 : la > lb ? 1 : 0;
    });

    // Pre-lock all target proposals in canonical id ASC order upfront BEFORE running nested rejections so item 1's
    // vy_routine_run settlement lock cannot AB-BA deadlock with concurrent single operations locking item 2 first.
    const sortedUniqueIds = [...new Set(ordered.map((item) => item.id.toLowerCase()))];
    const lockedRows = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'status', 'revision'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sortedUniqueIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    const lockedById = new Map(lockedRows.map((row) => [row.id.toLowerCase(), row]));

    const outcomes = new Map<string, RejectRunBatchItemResult>();
    for (const item of ordered) {
      const locked = lockedById.get(item.id.toLowerCase());
      if (!locked) {
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: 'NOT_FOUND', rule: null });
        continue;
      }
      if (locked.status === 'expired') {
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: 'PROPOSAL_EXPIRED', rule: null });
        continue;
      }
      if (locked.status !== 'pending') {
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: 'PROPOSAL_DECIDED', rule: null });
        continue;
      }
      if (locked.revision !== item.revision) {
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: 'STALE_REVISION', rule: null });
        continue;
      }

      const attempt = await ctx.tryRun<{ ok: true }>(
        'kernel.proposal.reject',
        { id: item.id, ...(input.reason !== undefined ? { reason: input.reason } : {}) },
        { recover: isBulkItemRefusal },
      );
      if (attempt.status === 'ok') {
        outcomes.set(item.id, { id: item.id, outcome: 'rejected' });
      } else {
        const { refusal } = attempt;
        const rule = typeof refusal.details?.rule === 'string' ? refusal.details.rule : null;
        outcomes.set(item.id, { id: item.id, outcome: 'refused', code: refusal.code, rule });
      }
    }

    const results = input.items.map((item) => outcomes.get(item.id) as RejectRunBatchItemResult);
    ctx.audit({
      run_id: input.runId,
      rejected: results.filter((r) => r.outcome === 'rejected').length,
      refused: results.filter((r) => r.outcome === 'refused').length,
      items: results.map((r) =>
        r.outcome === 'rejected'
          ? { id: r.id, outcome: r.outcome }
          : { id: r.id, outcome: r.outcome, code: r.code, rule: r.rule }),
    });
    return { runId: input.runId, results };
  },
});

export const rejectProposal = defineCommand({
  name: 'kernel.proposal.reject',
  input: z.object({ id: zId, reason: z.string().max(500).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  target: (input) => ({ type: 'kernel.proposal', id: input.id }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới từ chối được');
    const proposal = await lockPendingProposal(ctx, input.id);
    await refuseWhileReextracting(ctx, proposal.source_file_id, proposal.extraction_id);
    await ctx.trx
      .updateTable('ludy_kernel.proposal')
      .set({ status: 'rejected', decided_by: ctx.actor.userId, decided_at: ctx.now, decision_note: input.reason ?? null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', proposal.id)
      .execute();
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.rejected', 'Từ chối');
    await appendVyActivityStepIfAvailable(ctx.trx, {
      orgId: ctx.orgId,
      subjectType: 'proposal',
      subjectId: proposal.id,
      kind: 'human_decision',
      status: 'done',
      actorType: 'user',
      actorId: ctx.actor.userId,
      summary: 'Đã từ chối đề xuất',
      detail: { decision: 'rejected' },
    });
    await emitProposalDecided(ctx, proposal, 'rejected');
    await settleRoutineRunForProposal(ctx.trx, {
      proposalId: proposal.id,
      outcome: 'rejected',
      actorType: 'user',
      actorId: ctx.actor.userId,
    });
    return { ok: true as const };
  },
});

// Revokes a session or every session of a user (ADR-0028 section 4), effective on the next request with any
// token of that session, refreshed or not. Enforced by the definer:
// - the user themself revokes globally, and the worker then signs the session out in Supabase Auth
//   (kernel.session.revoked; best effort and retried, correctness does not depend on it). For "every session" the
//   caller's own session id lets the definer run the global sign-out from another session, still alive when the
//   worker runs: the web app signs the caller's session out locally right away (issue #163);
// - the org owner revokes a member's session in that org only: no global record, no upstream sign-out, because
//   sessions are global and one org's owner has no say over the member's other orgs;
// - nobody else, admins included.
// The user's own revoke also works without an org: see revokeOwnSessionsWithoutOrg.
export const revokeSession = defineCommand({
  name: 'kernel.session.revoke',
  input: zSessionRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member', 'viewer'],
  target: (input) => ({ type: 'kernel.user', id: input.userId }),
  handler: async (ctx, input) => {
    const current = ctx.actor.type === 'user' ? (ctx.actor.sessionId ?? null) : null;
    const { rows } = await sql<{ revoked_session: string; auth_subject: string | null; sign_out: 'local' | 'global' | null }>`
      SELECT revoked_session, auth_subject, sign_out
      FROM ludy_kernel.session_revoke(${input.userId}::uuid, ${input.sessionId ?? null}::uuid, ${input.reason ?? null}, ${current}::uuid)`.execute(ctx.trx);
    for (const row of rows) {
      if (!row.sign_out || !row.auth_subject) continue;
      // Ids only (#1970): the sign-out job reads the account's identity provider subject itself.
      await ctx.emit('kernel.session.revoked', { userId: input.userId, sessionId: row.revoked_session, scope: row.sign_out });
    }
    const scope = input.all ? 'tất cả phiên đăng nhập' : 'một phiên đăng nhập';
    await ctx.activity('kernel.user', input.userId, 'session.revoked', `Thu hồi ${scope} (${rows.length})`);
    return { revoked: rows.map((r) => r.revoked_session) };
  },
});

// The user's orgs this session can enter (me.get): an org whose owner revoked this session there is left out, so
// the SPA never sends the user back into it (issue #247). The membership checks stay in enter_context.
export async function sessionOrgs(db: Db, userId: string, sessionId: string | null): Promise<OrgSummary[]> {
  const orgs = await myOrgs(db, userId);
  if (!sessionId || orgs.length === 0) return orgs;
  const { rows } = await sql<{ org_id: string }>`
    SELECT r AS org_id FROM ludy_kernel.session_revoked_orgs(${userId}::uuid, ${sessionId}::uuid) r`.execute(db);
  const revoked = new Set(rows.map((r) => r.org_id));
  return orgs.filter((org) => !revoked.has(org.orgId));
}

// The user's own revoke sent without an org (issue #184: sign-out on the onboarding and invite pages). A self revoke
// is global, so the org only decides where the audit row lands:
// - a user who belongs to an org runs kernel.session.revoke through execute() in their orgs, oldest first, as from
//   any other page: the same definer, membership and session checks, audit row and upstream sign-out. An org that
//   cannot run it (its owner revoked this session there, or the user left it since the lookup) passes to the next
//   one, so one org's owner cannot block a global self revoke (issue #196);
// - a user with no org that can run it has nowhere to audit: ludy_kernel.session_revoke_orgless revokes in Ludy
//   only, in the org-less request transaction right after the session check, and refuses while some org could.
// Revoking another user's sessions always needs that user's org: owners revoke in their org only.
export async function revokeOwnSessionsWithoutOrg(runtime: Runtime, actor: UserActor, rawInput: unknown): Promise<{ revoked: string[] }> {
  const parsed = zSessionRevoke.safeParse(rawInput);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Dữ liệu không hợp lệ', { issues: parsed.error.issues.slice(0, 10) });
  }
  const input = parsed.data;
  if (input.userId !== actor.userId) throw new DomainError('ORG_REQUIRED', 400, 'Thiếu tổ chức (header x-ludy-org)');
  // A second pass covers a user who joined an org between the lookup and the org-less definer.
  for (let pass = 0; pass < 2; pass += 1) {
    const orgs = await runtime.forUser(actor, (db) => myOrgs(db, actor.userId));
    for (const org of orgs) {
      try {
        return await runtime.execute<{ revoked: string[] }>('kernel.session.revoke', input, { actor, orgId: org.orgId });
      } catch (error) {
        // Only the refusals that are about this org: any other one, a dead session included, is the answer.
        const code = (error as { code?: unknown } | null)?.code;
        if (code !== 'SESSION_REVOKED_IN_ORG' && code !== 'NOT_A_MEMBER') throw error;
      }
    }
    try {
      return await runtime.forUser(actor, async (db) => {
        try {
          const { rows } = await sql<{ revoked_session: string }>`
            SELECT r AS revoked_session
            FROM ludy_kernel.session_revoke_orgless(${actor.userId}::uuid, ${actor.sessionId ?? null}::uuid,
              ${input.sessionId ?? null}::uuid, ${input.reason ?? null}) r`.execute(db);
          return { revoked: rows.map((r) => r.revoked_session) };
        } catch (error) {
          // Thrown, not returned: the failed statement aborted this transaction, which then rolls back.
          if ((error as { message?: unknown } | null)?.message === 'ORG_REQUIRED') throw new DomainError('ORG_REQUIRED', 409, 'Thử lại trong tổ chức');
          throw error;
        }
      });
    } catch (error) {
      if (!(error instanceof DomainError && error.code === 'ORG_REQUIRED')) throw error;
    }
  }
  throw new DomainError('RETRY', 409, 'Xung đột đồng thời, hãy thử lại');
}

const otherKernelCommands = [
  revokeInvite,
  changeMemberRole,
  removeMember,
  ...userAvatarCommands,
  ingestFile,
  claimUpload,
  receiveInbound,
  ...extractionCommands,
  ...archiveCommands,
  ...imageSizeCommands,
  ...fileHoldCommands,
  ...notificationCommands,
  ...pushCommands,
  ...nativePushCommands,
  ...inboxItemCommands,
  ...savedViewCommands,
  ...todayMailCommands,
  ...onboardingWelcomeMailCommands,
  requestProposal,
  requestSystemProposal,
  createMessengerCoworkerProposal,
  approveMessengerCoworkerAction,
  editProposal,
  approveProposal,
  approveProposals,
  approveRunBatch,
  rejectProposal,
  rejectRunBatch,
  resubmitProposal,
  revokeSession,
  ...offboardingCommands,
  ...channelCommands,
  ...extensionCommands,
  ...mcpCommands,
  ...conversationProposalCommands,
  ...engageWakeCommands,
  ...mcpEngageWriteCommands,
  ...vyRoutineCommands,
  ...vyChannelCommands,
  ...zaloBroadcastCommands,
  setTaxCode,
  setVatFilingPeriod,
  setApprovalPreset,
  ...legalEntityCommands,
  ...numberingCommands,
  ...roleCommands,
  ...meetingPlatformCommands,
  setAddress,
  setContactEmail,
  setOrgLocale,
  renameOrgSlug,
  queueContactMail,
  queueMemberMail,
  ...partyCommands,
  ...mailReplyStopCommands,
  ...proposalReminderCommands,
  ...taxCalendarCommands,
  ...auditLogCommands,
  ...usageCommands,
  quotaWarnCommand,
  ...userStatusCommands,
  ...personalDataCommands,
  ...subjectKeyCommands,
  ...hrMinutesAttachCommands,
  ...orgApiKeyCommands,
  ...partnerConnectCommands,
  ...externalConnectorCommands,
  ...externalMcpCommands,
  ...automationFlowCommands,
  syncExternalOrgCommand,
  syncExternalOrgSystemCommand,
];

// The kernel's commands; options.orgCreateLimits sets the org creation limits (default DEFAULT_ORG_CREATE_LIMITS),
// options.inboundRotateLimits the inbound address rotation limits (default DEFAULT_INBOUND_ROTATE_LIMITS),
// options.uploadBeginLimits the presigned upload grant rate (default DEFAULT_UPLOAD_BEGIN_LIMITS), options.inviteLimits
// the invite mails one address may get from all orgs (default DEFAULT_INVITE_LIMITS), options.messageIdDomain the
// right-hand side of the Message-ID of the mail the kernel records (default DEFAULT_MESSAGE_ID_DOMAIN).
type KernelBillingSnapshotResult =
  | { readonly kind: 'self_host' }
  | {
      readonly kind: 'fresh';
      readonly snapshot: {
        readonly quotas?: ResourceQuotasSnapshot['quotas'] | undefined;
        readonly aiBudget?: CommercialAiBudget | undefined;
        readonly coworkers?: readonly CoworkerBillingEntitlementItem[] | undefined;
      };
      readonly fetchedAt?: number | undefined;
    }
  | {
      readonly kind: 'stale';
      readonly snapshot: {
        readonly quotas?: ResourceQuotasSnapshot['quotas'] | undefined;
        readonly aiBudget?: CommercialAiBudget | undefined;
        readonly coworkers?: readonly CoworkerBillingEntitlementItem[] | undefined;
      };
      readonly fetchedAt?: number | undefined;
    }
  | { readonly kind: 'unavailable'; readonly reason?: string | undefined };

type KernelBillingSnapshotPort = (orgId: string) => Promise<KernelBillingSnapshotResult>;

function toSeatSnapshotReader(port: KernelBillingSnapshotPort | undefined): SeatCeilingSnapshotReader | undefined {
  if (!port) return undefined;
  return async (orgId: string): Promise<SeatCeilingSnapshotResult> => {
    const res = await port(orgId);
    if (res.kind === 'self_host') return { kind: 'self_host' };
    if (res.kind === 'unavailable') return { kind: 'unavailable' };
    if (!res.snapshot.quotas?.seats) return { kind: 'unavailable' };
    return { kind: res.kind, snapshot: { quotas: { seats: res.snapshot.quotas.seats } } };
  };
}

function toQuotaSnapshotReader(port: KernelBillingSnapshotPort | undefined): ResourceQuotaSnapshotReader | undefined {
  if (!port) return undefined;
  return async (orgId: string): Promise<ResourceQuotaSnapshotResult> => {
    const res = await port(orgId);
    if (res.kind === 'self_host') return { kind: 'self_host' };
    if (res.kind === 'unavailable') return res.reason !== undefined ? { kind: 'unavailable', reason: res.reason } : { kind: 'unavailable' };
    if (!res.snapshot.quotas) return { kind: 'unavailable' };
    return { kind: res.kind, snapshot: { quotas: res.snapshot.quotas } };
  };
}

function toAiSnapshotPort(port: KernelBillingSnapshotPort | undefined): BillingSnapshotPort | undefined {
  if (!port) return undefined;
  return async (orgId: string): Promise<BillingSnapshotForAi> => {
    const res = await port(orgId);
    if (res.kind === 'self_host') return { kind: 'self_host' };
    if (res.kind === 'unavailable') return res.reason !== undefined ? { kind: 'unavailable', reason: res.reason } : { kind: 'unavailable' };
    if (!res.snapshot.aiBudget) return { kind: 'unavailable' };
    return {
      kind: res.kind,
      snapshot: { aiBudget: res.snapshot.aiBudget },
      ...(res.fetchedAt !== undefined ? { fetchedAt: res.fetchedAt } : {}),
    };
  };
}

function toCoworkerSnapshotPort(port: KernelBillingSnapshotPort | undefined): CoworkerBillingSnapshotPort | undefined {
  if (!port) return undefined;
  return async (orgId: string): Promise<CoworkerBillingSnapshotResult> => {
    const res = await port(orgId);
    if (res.kind === 'self_host') return { kind: 'self_host' };
    if (res.kind === 'unavailable') return res.reason !== undefined ? { kind: 'unavailable', reason: res.reason } : { kind: 'unavailable' };
    if (!res.snapshot.coworkers) return { kind: 'unavailable' };
    return {
      kind: res.kind,
      snapshot: { coworkers: res.snapshot.coworkers },
    };
  };
}

export function buildKernelCommands(
  options: {
    orgCreateLimits?: OrgCreateLimits;
    inboundRotateLimits?: InboundRotateLimits;
    uploadBeginLimits?: UploadBeginLimits;
    // The bytes an org's members may upload in any 24 hours (kernel.file.upload.admit, #7253), as a whole number of bytes.
    uploadBytesPerDay?: string;
    inviteLimits?: InviteLimits;
    messageIdDomain?: string;
    // The modules this build ships, so kernel.org.set_app refuses an app that does not exist (ADR-0053); absent: any well-formed id.
    shippedModules?: readonly string[];
    // What each app is busy with, so switching it off can be refused while that work is open (ADR-0053, kernel.org.set_app).
    appBusy?: Readonly<Record<string, AppBusyProbe>>;
    // Deployment modules and org entitlements for effective module checks (kernel.member.home_layout.save).
    apps?: HomeLayoutAppsOptions;
    // Server-side billing snapshot reader for commercial quota hooks (seat ceiling in invites + AiMeter cap/overage, #12738).
    billingSnapshot?: KernelBillingSnapshotPort | undefined;
    // True when BILLING_ENTITLEMENTS_URL is configured (hosted commercial mode); keeps disable writes free of network calls.
    billingCommercial?: boolean | undefined;
    // Per-org daily Google/YouTube Data API quota cap across all of an org's YouTube channels (#3149).
    youtubeOrgDailyBudget?: number | undefined;
    // Canonical public origin used to compose optional same-org links in keyword comment-to-DM replies (#12845).
    publicOrigin?: string | null | undefined;
    // Module-owned calendar_event resolvers (e.g. HR recruiting interviews) so kernel.calendar.event.update refuses direct edits (#13257).
    calendarManagedEvents?: readonly ManagedCalendarEventsResolver[] | undefined;
  } = {},
): CommandDef<any, any>[] {
  const seatBillingSnapshot = toSeatSnapshotReader(options.billingSnapshot);
  const quotaBillingSnapshot = toQuotaSnapshotReader(options.billingSnapshot);
  const aiBillingSnapshot = toAiSnapshotPort(options.billingSnapshot);
  const coworkerBillingSnapshot = toCoworkerSnapshotPort(options.billingSnapshot);
  return [
    options.orgCreateLimits || options.shippedModules
      ? orgCreateCommand(options.orgCreateLimits, options.shippedModules ? { shipped: options.shippedModules } : {})
      : createOrgCommand,
    options.inviteLimits || options.messageIdDomain || seatBillingSnapshot
      ? inviteCreateCommand(options.inviteLimits, {
          messageIdDomain: options.messageIdDomain,
          billingSnapshot: seatBillingSnapshot,
        })
      : createInvite,
    seatBillingSnapshot ? inviteAcceptCommand({ billingSnapshot: seatBillingSnapshot }) : acceptInvite,
    ...otherKernelCommands,
    ...(options.calendarManagedEvents !== undefined
      ? buildCalendarCommands({ managedEvents: options.calendarManagedEvents })
      : calendarCommands),
    ...buildMailCommands({ billingSnapshot: quotaBillingSnapshot }),
    ...buildCoworkerChatCommands({
      billingSnapshot: coworkerBillingSnapshot,
      billingCommercial: options.billingCommercial,
    }),
    ...buildAgentCommands({ billingSnapshot: aiBillingSnapshot }),
    ...agentProfileCommands,
    ...buildMemberVyCommands({ billingSnapshot: aiBillingSnapshot }),
    ...buildAiBudgetCommands({ billingSnapshot: aiBillingSnapshot }),
  ...zaloShareInfoCommands,
    ...(options.youtubeOrgDailyBudget !== undefined || options.publicOrigin !== undefined
      ? buildConversationCommands({
          ...(options.youtubeOrgDailyBudget !== undefined ? { youtubeOrgDailyBudget: options.youtubeOrgDailyBudget } : {}),
          ...(options.publicOrigin !== undefined ? { publicOrigin: options.publicOrigin } : {}),
        })
      : conversationCommands),
    ...taxLookupCommands,
    ...homeLayoutCommands(options.apps ? { apps: options.apps } : {}),
    ...memberNavPrefsCommands,
    setAppCommand({ ...(options.shippedModules ? { shipped: options.shippedModules } : {}), ...(options.appBusy ? { busy: options.appBusy } : {}) }),
    options.uploadBeginLimits || options.uploadBytesPerDay || quotaBillingSnapshot
      ? beginUploadCommand(options.uploadBeginLimits, options.uploadBytesPerDay, { billingSnapshot: quotaBillingSnapshot })
      : beginUpload,
    options.uploadBytesPerDay || quotaBillingSnapshot
      ? admitUploadCommand(options.uploadBytesPerDay, { billingSnapshot: quotaBillingSnapshot })
      : admitUpload,
    options.uploadBytesPerDay || quotaBillingSnapshot
      ? admitAvatarUploadCommand(options.uploadBytesPerDay, { billingSnapshot: quotaBillingSnapshot })
      : admitAvatarUpload,
    options.inboundRotateLimits ? inboundRotateCommand(options.inboundRotateLimits) : rotateInbound,
    options.inboundRotateLimits ? conversationAddressRotateCommand(options.inboundRotateLimits) : rotateConversationAddress,
  ];
}

export const kernelCommands: CommandDef<any, any>[] = buildKernelCommands();
