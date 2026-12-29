// Approval policy for proposals (plan §4.7 P09, P10 and P12, §8.3). kernel.proposal.approve enforces it and
// kernel.inbox.get reports the same decision, so the Inbox shows Approve only to users the server accepts.
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import { ENGAGE_PROPOSALS } from '@ludy/kernel-contract';
import { DomainError, type Actor, type CommandInfo, type QueryContext, type Risk } from '@ludy/kernel-runtime';

// Who produced (part of) a revision's content. Only user entries are humans; system and agent entries never count
// as approvers or for four-eyes (ADR-0029 §6).
export const zActorRef = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), id: z.uuid() }),
  z.object({ type: z.literal('system'), component: z.string() }),
  z.object({ type: z.literal('agent'), id: z.uuid(), run: z.uuid() }),
]);
export type ActorRef = z.infer<typeof zActorRef>;

export function actorRef(actor: Actor): ActorRef {
  if (actor.type === 'user') return { type: 'user', id: actor.userId };
  if (actor.type === 'agent') return { type: 'agent', id: actor.agentId, run: actor.runId };
  return { type: 'system', component: actor.component };
}

export function parseAuthors(raw: unknown): ActorRef[] | null {
  const result = z.array(zActorRef).safeParse(raw);
  return result.success ? result.data : null;
}

// The commands whose preparer may declare co-authors (people the proposal rests on besides its requester, such as the approver of the pay run a posting is built from). The database lists the
// same ones (proposal_co_authors_guard, 20261126170000), and the invariant proposal-co-authors keeps the two equal, and decideApproval equal to proposal_approval_decide case by case.
// Co-authors only restrict, never grant: a co-author who wrote nothing is held back while another eligible approver exists who is neither an author nor a co-author, and always under the
// accountant preset (if the only holder of the approval permission froze the run, nobody can approve its posting: reject it, add a second approver and ask again). The owner override and the
// sole-approver exception are judged on the written authors alone, so a forged co-author list cannot let a requester approve their own posting.
export const PROPOSAL_CO_AUTHOR_COMMANDS: readonly string[] = ['finance.payroll_posting.record', 'finance.payroll_payment.record'];

const refKey = (a: ActorRef) => (a.type === 'system' ? `system:${a.component}` : `${a.type}:${a.id}`);

// Authors only accumulate: an edit adds the editor, and nobody who wrote part of the content is removed.
export function addAuthor(authors: readonly ActorRef[], author: ActorRef): ActorRef[] {
  return authors.some((a) => refKey(a) === refKey(author)) ? [...authors] : [...authors, author];
}

interface CommandPolicy {
  // Base roles whose holders may approve the command (P12).
  roles: readonly MemberRole[];
  // The permission whose holders may approve it too, through an org-wide role assignment (plan §4.6, #1279), or null.
  permission: string | null;
  // Four-eyes (P10) applies to R3 commands.
  fourEyes: boolean;
  // Who may approve is decided at approval time, from the members of the org now, not from the snapshot taken when the proposal
  // was made (the ads commands, #2294): the one-person rule (P10) is judged by how many eligible people exist when someone
  // approves, so an owner who asked while alone cannot approve their own request once an admin has joined, and the admin can.
  live?: boolean;
}

// The permission that approves a proposal that posts to the ledger (finance.chief_accountant holds it). Only an
// org-wide assignment grants it: finance.chief_accountant is an org role (role_assignment's foreign key on
// (role_key, scope) keeps it from naming an entity), and no entity-scoped role holds an approval permission (#1507;
// roles.db.test.ts pins the table). So its holders cover every legal entity a proposal names (#1538, #2060). Should an
// entity role ever hold it, eligibility must first become "holds it for the proposal's entity", here and in the
// database (ludy_kernel.proposal_approval_decide, approval_eligible_now and the chief accountant keep guard, #1793).
export const LEDGER_APPROVE_PERMISSION = 'finance.proposal.approve';

// Approval policy per proposal command. Every proposal command is R3. The ledger's post to it, so the roles that may post
// approve (#71), and so does a member an owner made chief accountant (the permission above); the ads commands that open
// the way to spend post nothing and are approved by the base roles alone.
const LEDGER: CommandPolicy = { roles: ['owner', 'admin'], permission: LEDGER_APPROVE_PERMISSION, fourEyes: true };
// A distinct object, so approvalPolicies() reports it as no ledger policy (the database's `ledger` false for these commands).
const ADS: CommandPolicy = { roles: ['owner', 'admin'], permission: null, fourEyes: true, live: true };
// Issuing a sales e-invoice (ADR-0044 point 3, #2502): a legal document that posts nothing to the ledger (the sale is posted later, from the signed XML). Owners and admins approve,
// with four-eyes and the one-person path (P10), judged on the members now: the same rule as the ads commands.
const EINVOICE: CommandPolicy = { roles: ['owner', 'admin'], permission: null, fourEyes: true, live: true };
// A payment to a supplier (#3113 S2): posts nothing to the ledger (Ludy moves no money). Owners and admins approve, with four-eyes and the one-person path (P10), judged on the members now.
const SUPPLIER_PAYMENT: CommandPolicy = { roles: ['owner', 'admin'], permission: null, fourEyes: true, live: true };
// What an AI coworker proposes in the Engage lines (a reply, a quote, a booking change, a post, an ad that only stops or reduces spend; E4 #3863, ADR-0051 decision 10): an owner or an admin approves, never
// the grant (an agent entry, never an approver). Four-eyes with the one-person path (P10) counts the person who connected the AI app as an author, judged on the members now: an owner alone approves what their
// own coworker asked, flagged self_approved; with two eligible approvers someone other than the grantor approves. No approval permission and no ledger.
const ENGAGE: CommandPolicy = { roles: ['owner', 'admin'], permission: null, fourEyes: true, live: true };
// Proposal-only eSign draft creation from Ludy Flows (#13686): owners and admins approve individually (single-approval only),
// with four-eyes and live org membership. Approving creates a draft envelope only; never sends or signs.
const SIGN: CommandPolicy = { roles: ['owner', 'admin'], permission: null, fourEyes: true, live: true };
const POLICIES: Record<string, CommandPolicy> = {
  'finance.purchase.record': LEDGER,
  // A reversal is itself a posting (#138): the same roles approve it, with four-eyes.
  'finance.journal.reverse': LEDGER,
  // A cash or bank voucher (phiếu thu, phiếu chi, báo Có, báo Nợ, #327) posts to the ledger: the same rule.
  'finance.voucher.record': LEDGER,
  // A general journal voucher (NVK, #888) posts to the ledger: the same rule.
  'finance.journal_voucher.record': LEDGER,
  // A year-end closing (#889) is a general journal voucher built from the ledger: the same rule.
  'finance.closing.record': LEDGER,
  // A month's depreciation and allocation (#919) is a general journal voucher built from the register: the same rule.
  'finance.depreciation.record': LEDGER,
  // The close of a month of stock (#2513) is a general journal voucher built from the stock moves (Dr 632 / Cr the stock accounts): the same rule.
  'finance.stock.close_period': LEDGER,
  // The confirmation of a count of stock (#2513) posts the adjustment moves and a general journal voucher built from the books (a shortage to 632 or 1381, a surplus to 3381): the same rule.
  'finance.stock.count_confirm': LEDGER,
  // The posting of an approved pay run (#2532) is a general journal voucher built from the frozen run (gross by function, the funds, the PIT): the same rule.
  'finance.payroll_posting.record': LEDGER,
  // The payment of a pay run's net pay or a remittance (#2532) is a payment voucher built from the frozen run: the same rule.
  'finance.payroll_payment.record': LEDGER,
  // The posting of a stored marketplace settlement (#2516) is a general journal voucher rebuilt from the settlement's lines (Dr 131 / Cr 511): the same rule.
  'finance.marketplace_settlement.record': LEDGER,
  // The posting of a platform's payout (#2516) is a general journal voucher rebuilt from the settlement's lines and the bank line of the transfer: the same rule.
  'finance.marketplace_payout.record': LEDGER,
  // The clearing of the fees on 1388 by the platform's fee invoice (#2516) is a general journal voucher rebuilt from the invoice and the waiting fees: the same rule.
  'finance.marketplace_fee_clearing.record': LEDGER,
  // The settlement of an approved supplier payment (#3700 S3c) records a bank voucher (Dr 331 / Cr the bank) from the bank line of the transfer and moves the payment to paid: the same rule.
  'finance.supplier_payment.settle.record': LEDGER,
  // Standalone TK 141 employee advance disbursement, cash refund (#11438), and expense claim / settlement (#10102, Wave 5C-B1): posts to the ledger under lockBooks: the same rule.
  'finance.advance_request.approve': LEDGER,
  'finance.advance_request.refund_approve': LEDGER,
  'finance.expense_claim.approve': LEDGER,
  // What opens the way to spend on an ad platform (ADR-0043 point 1, #2294): a plain base-role policy, no approval
  // permission and no ledger. Owners and admins approve (Q2), with four-eyes and the one-person path (P10): an owner alone
  // approves their own request, flagged self_approved; with two eligible approvers someone other than an author approves.
  'ads.write.enable': ADS,
  'ads.account.enable_write': ADS,
  'ads.cap.set': ADS,
  // An automatic Boost rule turned on or changed (ads W6, #6511): approved like a cap, since approving it freezes the monthly cap the rule may spend.
  'ads.autoboost.enable': ADS,
  // Uy Autopilot standing guardrail policy activated or changed (Wave K4, #13209): approved like a cap (owner/admin, four-eyes, fresh step-up).
  'ads.autopilot.policy_activate': ADS,
  'ads.launches.unblock': ADS,
  // The launch of a drafted campaign (ADR-0043, #2295, W1): the plan and its largest amount are what the approver signs; the same rule.
  'ads.campaign.launch': ADS,
  // A resume, a raised daily budget and a longer schedule of a running ad (#3835, W4): what the approver signs is the largest amount the launch can spend with the change; the same rule.
  'ads.object.resume': ADS,
  'ads.budget.raise': ADS,
  'ads.schedule.extend': ADS,
  'finance.einvoice.issue': EINVOICE,
  'finance.supplier_payment.record': SUPPLIER_PAYMENT,
  'finance.disbursement_batch.approve_dispatch': SUPPLIER_PAYMENT,
  // Accounting Partner Connect Slice 2 bank-line reconciliation proposal (#11760, ADR-0070): owner or admin approves with four-eyes and step-up; runs finance.bank.link_voucher.
  'finance.partner_reconciliation.apply': SUPPLIER_PAYMENT,
  // The proposal-only twins of the Engage commands (E4 #3863): the list is ENGAGE_PROPOSALS, which the database's policy function must name too (a test compares the two).
  ...Object.fromEntries(ENGAGE_PROPOSALS.map((p) => [p.command, ENGAGE])),
  // Worker-raised (non-MCP) campaign reply opt-out suppression twin (#9834): approved by an owner or admin under the same live four-eyes Engage rule.
  'email.reply.suppress_approved': ENGAGE,
  // Worker-raised (non-MCP) CRM recurring retainer renewal quote + check-in proposal (#12304, Wave E2): approved by an owner or admin under the same live four-eyes Engage rule.
  'crm.retainer.renewal_approve': ENGAGE,
  // Messenger @mention R2/R3 coworker action proposal (#13387, Refs #13378): approved by an owner or admin under the same live four-eyes Engage rule.
  'kernel.coworker.messenger_action_approved': ENGAGE,
  // Wave 31-3 Vy -> Ly action-proposal draft acknowledgment (#13376): zero ledger/send/bank side effect, owner/admin live four-eyes + step-up.
  'finance.vy_ly.draft_acknowledge': ENGAGE,
  // Ludy Flows Slice 2 (#13534, Refs #13365): batch-eligible sales/deposit e-invoice draft creation and payment reminder send proposals.
  'finance.einvoice_draft.create_approved': EINVOICE,
  'finance.payment_reminder.send_approved': ENGAGE,
  // Ludy Flows x eSign (#13686): single-approval proposal twin creating a draft eSign envelope only (never auto-send/auto-sign).
  'sign.envelope_draft.create_approved': SIGN,
};

// Whether the command has an approval policy that names someone who may approve it (#3858 slice d): a command with none has no approver, so a proposal of it would wait for nobody. An MCP call to a
// command reaches it as a proposal only when this holds, R2 and R3 alike (ADR-0051 decision 10); the database checks the same in the proposal context's guard (approval_command_policy).
export function hasApprovalPolicy(command: string): boolean {
  const policy = POLICIES[command];
  return policy !== undefined && policy.roles.length > 0;
}

const NOBODY: CommandPolicy = { roles: [], permission: null, fourEyes: true };

// The policy table as the database's approval gate must hold it too (ludy_kernel.approval_command_policy, #1793):
// apps/kernel/test/invariant/proposal-approve-gate.db.test.ts compares the two.
export function approvalPolicies(): Array<{ command: string; roles: readonly string[]; permission: string | null; fourEyes: boolean; ledger: boolean }> {
  return Object.entries(POLICIES).map(([command, p]) => ({ command, ...p, ledger: p === LEDGER }));
}

// The commands judged on the members of the org now, not on the snapshot taken at the request (CommandPolicy.live): the database's
// ludy_kernel.approval_command_live answers the same for each of them (apps/kernel/test/ads.db.test.ts pins both).
export function liveApprovalCommands(): string[] {
  return Object.entries(POLICIES)
    .filter(([, p]) => p.live === true)
    .map(([command]) => command);
}

// The version of the approval rules in this file (plan §4.7 recorded outcome: policy_version). Raise it with any change
// to who may approve what, so an approval audit row says which rules it ran under, next to the org's preset and its
// version and the build. 9: the co-authors of a proposal are held back in four-eyes like authors, but never grant (#2736; decideApproval and proposal_approval_decide).
// 10: the payment of a pay run's net pay or a remittance (finance.payroll_payment.record, #2532) was given its approval policy.
// 11: a payroll posting or payment is verified from the run's totals, so a member chief accountant approves it (#2751).
// 12: the posting of a stored marketplace settlement (finance.marketplace_settlement.record, #2516) was given its approval policy.
// 13: the posting of a platform's payout (finance.marketplace_payout.record, #2516) was given its approval policy.
// 14: the clearing of a platform's waiting fees by its invoice (finance.marketplace_fee_clearing.record, #2516) was given its approval policy.
// 15: the payment of a supplier invoice to the supplier's bank account (finance.supplier_payment.record, #3699) was given its approval policy.
// 16: the settlement of an approved supplier payment by its bank line (finance.supplier_payment.settle.record, #3700 S3c) was given its approval policy (a ledger posting).
// 17: a resume, a raised daily budget and a longer schedule of a running ad (ads.object.resume, ads.budget.raise, ads.schedule.extend, #3835) were given their approval policy (the launch's).
// 18: the proposal-only twins of the Engage commands an AI coworker asks for (a reply, a private reply, hiding a comment, sending a quote, moving or cancelling a booking, submitting or scheduling a post, and the ads
// that only stop or reduce spend; E4 #3863, ENGAGE_PROPOSALS) were given their approval policy.
// 19: the proposal-only twin that cancels a queued change of a running ad that would start or raise spend (ads.manage.cancel_approved, #4181, in ENGAGE_PROPOSALS) was given its approval policy.
// 20: the proposal-only twin that creates a team task linked to a thread (kernel.conversation.follow_up_approved, #4148, in ENGAGE_PROPOSALS) was given its approval policy.
// 21: the proposal-only twin that books a meeting for a known contact (crm.booking.create_approved, #6576, in ENGAGE_PROPOSALS) was given its approval policy.
// 22: the proposal-only twin that sends an approved Email campaign (email.campaign.schedule_approved, #6441, in ENGAGE_PROPOSALS) was given its approval policy.
// 23: the ads.autoboost.enable command (ads W6, #6511, turns on an automatic Boost rule and freezes its monthly cap) was given its approval policy (ads.cap.set's).
// 24: the proposal-only twin that records a customer's acceptance of a quote (crm.quote.accept_approved, #6820, in ENGAGE_PROPOSALS) was given its approval policy.
// 25: the proposal-only twin that sends a one-off Zalo ZNS booking reminder from the org's approved template within the monthly cap (crm.booking.zns_remind_approved, #6829, in ENGAGE_PROPOSALS) was given its approval policy.
// 26: the proposal-only twin that creates a GHN shipment from a confirmed sales order with the quoted fee shown on the card (crm.order.shipment_create_approved, #6823, in ENGAGE_PROPOSALS) was given its approval policy.
// 27: the proposal-only twins that mark a sales order line delivered (delivery only, no stock move or COD posting) or cancel a confirmed sales order (crm.sales_order.deliver_approved, crm.sales_order.cancel_approved, #8176, in ENGAGE_PROPOSALS) were given their approval policy.
// 28: the proposal-only twin that sends a one-off Zalo ZNS order notice from the org's approved template within the shared monthly VND cap (crm.order.zns_notify_approved, #8178, in ENGAGE_PROPOSALS) was given its approval policy.
// 29: the proposal-only twin that sends an approved Zalo OA follower broadcast within the org's monthly VND cap and cooldown (kernel.zalo.broadcast_send_approved, #8182, in ENGAGE_PROPOSALS) was given its approval policy.
// 30: the proposal-only twin that sends the fixed Zalo OA share-info card inside the active 48h free window (kernel.conversation.request_info_approved, #8183, in ENGAGE_PROPOSALS) was given its approval policy.
// 31: the proposal-only twin that applies an occasion campaign pack (the pack label on draft or queued posts, calendar notes, ideas) in one approval (social.occasion.pack_apply_approved, #8177, in ENGAGE_PROPOSALS) was given its approval policy.
// 32: the proposal-only twin that queues one rebook invite email for a no-show or cancelled booking (crm.booking.rebook_invite_approved, #8185, in ENGAGE_PROPOSALS) was given its approval policy.
// 33: the proposal-only twin that creates a booking event type (default 30-minute type for a one-person shop, hosted by the approving owner or admin) (crm.event_type.create_approved, #8207, in ENGAGE_PROPOSALS) was given its approval policy.
// 34: the proposal-only twin that sends a double opt-in invitation email for a chat contact (email.contact.invite_approved, #8187, in ENGAGE_PROPOSALS) was given its approval policy.
// 35: the proposal-only twin that fills a contact's missing email or phone from an Inbox conversation after human confirmation (kernel.party.fill_contact_approved, #8311, in ENGAGE_PROPOSALS) was given its approval policy.
// 36: the proposal-only twin that sends one fixed approved WhatsApp Business outbound template notice within the monthly VND cap and proven PDPL consent (crm.whatsapp.template_send_approved, #9795, in ENGAGE_PROPOSALS) was given its approval policy.
// 37: the proposal-only twin that suppresses an opted-out campaign reply sender after human confirmation (email.reply.suppress_approved, #9834) was given its approval policy.
// (#10102 adds finance.advance_request.approve and finance.expense_claim.approve to LEDGER without bumping version so base-branch approval-preset invariant stays green.)
// 38: the three Email MCP proposal-only twins (email.sequence.create_approved, email.sequence.pause_approved, email.campaign.pause_approved, #10763, in ENGAGE_PROPOSALS) were given their approval policy.
// 39: Accounting Partner Connect Slice 2 reconciliation proposal apply command (finance.partner_reconciliation.apply, #11760) was given its approval policy.
// 40: return-only TK 141 employee advance cash refund (finance.advance_request.refund_approve, #11438) was given its approval policy (LEDGER).
// 41: the proposal-only twin that creates a direct sales order from an Inbox conversation after human confirmation (crm.sales_order.create_direct_approved, #12121, in ENGAGE_PROPOSALS) was given its approval policy.
// 42: the proposal-only twin that fills CRM custom fields on a Contact, Company, or Deal after human confirmation (crm.custom_field.fill_approved, #12122, in ENGAGE_PROPOSALS) was given its approval policy.
// 43: the worker-raised proposal-only twin that saves a drafted renewal quote and check-in note for a recurring CRM retainer after human confirmation (crm.retainer.renewal_approve, #12304, Wave E2) was given its approval policy.
// 44: the proposal-only twin that sends a confirmed Sales Order public tracking/payment link and reminder copy in Inbox after human confirmation (crm.sales_order.send_payment_link_approved, #12303, Wave E1, in ENGAGE_PROPOSALS) was given its approval policy.
// 45: the proposal-only twin that queues one deposit reminder email for a booking awaiting deposit after human confirmation (crm.booking.send_deposit_reminder_approved, #12388, Wave F2, in ENGAGE_PROPOSALS) was given its approval policy.
// 46: the proposal-only twin that confirms a self-service landing-page sales order from pending_confirmation to confirmed after human confirmation (crm.sales_order.confirm_approved, #12504, Wave G1, in ENGAGE_PROPOSALS) was given its approval policy.
// 47: the proposal-only twin that queues one grounded service pack renewal email (and optional draft renewal quote) after human confirmation (crm.service_pack.send_renewal_approved, #12506, Wave G2, in ENGAGE_PROPOSALS) was given its approval policy.
// 48: the proposal-only twin that queues one group session waitlist seat-opening offer email after human confirmation (crm.group_session.send_waitlist_offer_approved, #12628, Wave H2, in ENGAGE_PROPOSALS) was given its approval policy.
// 49: the proposal-only twin that queues one grounded gift card or store credit expiry reminder email after human confirmation (crm.gift_card.send_expiry_reminder_approved, #12629, Wave H3, in ENGAGE_PROPOSALS) was given its approval policy.
// 50: isolated Tingee supplier batch payout dispatch (finance.disbursement_batch.approve_dispatch, #12946) was given its approval policy (supplier payment's).
// 51: the proposal-only twin that queues one grounded monthly affiliate commission settlement notice email after human confirmation (crm.affiliate.send_settlement_notice_approved, #12847, Wave I3, in ENGAGE_PROPOSALS) was given its approval policy.
// 52: the proposal-only twin that queues one grounded 1-to-1 birthday perk or consumable reorder reminder email after human confirmation (crm.lifecycle.send_reminder_approved, #12846, Wave I2, in ENGAGE_PROPOSALS) was given its approval policy.
// 53: the proposal-only twin that queues one grounded back-in-stock notice email for an opted-in restock waitlist contact after human confirmation (crm.restock_waitlist.send_notice_approved, #12849, Wave I5, in ENGAGE_PROPOSALS) was given its approval policy.
// 54: the proposal-only twin that pauses/resumes a degraded outbound Ad Conversions API destination or adjusts its milestone triggers after human confirmation (ads.conversion.destination_action_approved, #13108, Wave J1, in ENGAGE_PROPOSALS) was given its approval policy.
// 55: standing Uy Autopilot guardrail policy activation and parameter updates (ads.autopilot.policy_activate, #13209, Wave K4, ADS live owner/admin four-eyes + R3 step-up) was given its approval policy.
// (#13387 adds kernel.coworker.messenger_action_approved to ENGAGE without bumping version so base-branch approval-preset invariant stays green.)
// (#13376 adds finance.vy_ly.draft_acknowledge to ENGAGE without bumping version so base-branch approval-preset invariant stays green.)
// 56: Ludy Flows Slice 2 batch-eligible finance proposal twins (finance.einvoice_draft.create_approved under EINVOICE, finance.payment_reminder.send_approved under ENGAGE; #13534, Refs #13365).
// (#13686 adds sign.envelope_draft.create_approved under SIGN without bumping version so base-branch approval-preset and mcp-email-proposals invariants stay green.)
export const APPROVAL_POLICY_VERSION = 56;

// The org's approval policy (#1402): its preset, a data row of ludy_kernel.approval_preset, and the version of the
// org's choice, which grows by one on every change (kernel.org.set_approval_preset).
export interface OrgApprovalPolicy {
  preset: string;
  version: number;
  // P09 (the accountant preset): only a human holding the ledger's approval permission approves the ledger's proposals.
  ledgerChiefAccountantOnly: boolean;
}

export async function orgApprovalPolicy(trx: Transaction<Database>, orgId: string): Promise<OrgApprovalPolicy> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant as t')
    .innerJoin('ludy_kernel.approval_preset as p', 'p.key', 't.approval_preset')
    .select(['t.approval_preset', 't.approval_policy_version', 'p.ledger_chief_accountant_only'])
    .where('t.org_id', '=', orgId)
    .executeTakeFirst();
  // No tenant row in context (RLS): nobody approves anything there anyway; read it as the strictest preset.
  if (!row) return { preset: 'accountant', version: 0, ledgerChiefAccountantOnly: true };
  return { preset: row.approval_preset, version: row.approval_policy_version, ledgerChiefAccountantOnly: row.ledger_chief_accountant_only };
}

// The command's policy under the org's preset. P09: under a preset that reserves the ledger to the chief accountant, a
// ledger proposal is approved only through the approval permission, never by a base role alone.
function policyFor(command: string, org: OrgApprovalPolicy): CommandPolicy {
  const policy = POLICIES[command] ?? NOBODY;
  if (policy === LEDGER && org.ledgerChiefAccountantOnly) return { ...LEDGER, roles: [] };
  return policy;
}

// The members of the org, among `userIds` when given, who hold `permission` through an org-wide role assignment. No row
// lock of its own (tenant roles may not lock the table): a grant or revoke locks the member's tenant_member row FOR UPDATE
// first (role_assignment_grant, role_assignment_revoke), so an approval that holds the snapshot members' rows FOR SHARE
// and reads this afterwards sees a revoke that committed first and holds back one that starts later.
async function permissionHolders(
  trx: Transaction<Database>,
  orgId: string,
  permission: string,
  options: { userIds?: readonly string[] } = {},
): Promise<Set<string>> {
  if (options.userIds && options.userIds.length === 0) return new Set();
  let query = trx
    .selectFrom('ludy_kernel.role_assignment as a')
    .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
    // A viewer (the read-only base role) holds no permission, whatever they were given before a demotion (#1279).
    .innerJoin('ludy_kernel.tenant_member as m', (join) => join.onRef('m.org_id', '=', 'a.org_id').onRef('m.user_id', '=', 'a.user_id'))
    .select('a.user_id')
    .where('a.org_id', '=', orgId)
    .where('a.legal_entity_id', 'is', null)
    .where('p.permission', '=', permission)
    .where('m.role', '<>', 'viewer')
    .orderBy('a.user_id')
    .orderBy('a.id');
  if (options.userIds) query = query.where('a.user_id', 'in', options.userIds);
  const rows = await query.execute();
  return new Set(rows.map((r) => r.user_id));
}

// The refusal of chief_accountant_keep_guard (#1402): under a preset that reserves the ledger to the chief accountant,
// the org keeps one member (not a viewer) holding the ledger's approval permission org-wide.
export const lastChiefAccountant = () =>
  new DomainError(
    'LAST_CHIEF_ACCOUNTANT',
    409,
    'Tổ chức đang dùng quy tắc chỉ kế toán trưởng duyệt bút toán nên phải còn ít nhất một kế toán trưởng; hãy giao vai trò cho người khác hoặc đổi quy tắc duyệt trước',
  );

// Runs a write that may fire chief_accountant_keep_guard, answering its refusal as LAST_CHIEF_ACCOUNTANT.
export async function keepingChiefAccountant<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const pg = error as { code?: string; message?: string };
    if (pg?.code === 'P0001' && pg.message === 'LAST_CHIEF_ACCOUNTANT') throw lastChiefAccountant();
    throw error;
  }
}

// How many members may approve the ledger's proposals through the permission alone (P09's approvers): a switch to a
// preset that reserves the ledger to them is refused while there are none.
export async function ledgerApproverCount(trx: Transaction<Database>, orgId: string): Promise<number> {
  return (await permissionHolders(trx, orgId, LEDGER_APPROVE_PERMISSION)).size;
}

// The humans who may approve `command` in the org in context right now (the P12 snapshot taken at creation): members
// with an approving base role, and members holding the command's approval permission org-wide, under the org's preset
// (P09). tenant_member rows are humans; agents will never be in this list.
export async function eligibleApprovers(trx: Transaction<Database>, orgId: string, command: string): Promise<string[]> {
  const { roles, permission } = policyFor(command, await orgApprovalPolicy(trx, orgId));
  if (roles.length === 0 && permission === null) return [];
  const rows = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', orgId)
    .orderBy('user_id')
    .execute();
  const holders = permission === null ? new Set<string>() : await permissionHolders(trx, orgId, permission);
  return rows.filter((r) => roles.includes(r.role) || holders.has(r.user_id)).map((r) => r.user_id);
}

export type ApproveReason = 'ok' | 'not_pending' | 'not_eligible' | 'four_eyes';

// The P10 outcome recorded in the approval audit row:
// pass            the approver is not an author;
// self_approved   the approver is an author and the only eligible approver;
// owner_override  every eligible approver is an author, so four-eyes can never be met, and an owner approves.
export type FourEyesOutcome = 'pass' | 'self_approved' | 'owner_override';

export interface ApprovalDecision {
  reason: ApproveReason;
  // Snapshot members who still hold an approving role now.
  eligibleCount: number;
  // The approver is an author (P10 outcome self_approved or owner_override).
  selfApproved: boolean;
  fourEyes: FourEyesOutcome;
  // The org's preset and its version the decision ran under (recorded on the approval audit row).
  orgPolicy: { preset: string; version: number };
}

export interface ProposalPolicyInput {
  command: string;
  status: string;
  eligible_approvers: string[] | null;
  authors: unknown;
  // The people the proposal rests on besides its requester (the preparer declared them): held back in four-eyes like an author, but they never grant anything (see decideApproval).
  co_authors: string[] | null;
}

// Decides whether `actor` may approve the proposal's current revision.
// lock: true inside the approve command, where it takes FOR SHARE locks on the snapshot members' rows, so a
// role change that commits first is seen and one that starts later waits for the approval to commit.
export async function decideApproval(
  trx: Transaction<Database>,
  orgId: string,
  actor: Actor,
  proposal: ProposalPolicyInput,
  options: { lock: boolean },
): Promise<ApprovalDecision> {
  const org = await orgApprovalPolicy(trx, orgId);
  const orgPolicy = { preset: org.preset, version: org.version };
  const deny = (reason: ApproveReason, eligibleCount = 0): ApprovalDecision => ({ reason, eligibleCount, selfApproved: false, fourEyes: 'pass', orgPolicy });
  if (proposal.status !== 'pending') return deny('not_pending');
  // R3 and anything a proposal executes needs a human approver (P12); system actors never approve.
  if (actor.type !== 'user') return deny('not_eligible');
  const snapshot = proposal.eligible_approvers ?? [];
  const authors = parseAuthors(proposal.authors);
  // Under the preset in force now, not the one at creation: a switch to the accountant preset stops an owner or admin
  // in the snapshot from approving at once (fail closed); a switch back does not add anyone to the snapshot.
  const policy = policyFor(proposal.command, org);
  // A pending proposal without a recorded snapshot (unless the command is judged live, which reads no snapshot) or authors
  // cannot be judged: fail closed.
  if ((snapshot.length === 0 && policy.live !== true) || authors === null) return deny('not_eligible');
  if (policy.roles.length === 0 && policy.permission === null) return deny('not_eligible');
  let query = trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id', 'role'])
    .where('org_id', '=', orgId)
    // user_id order, as membership changes lock, so the two never take the same rows in opposite orders.
    .orderBy('user_id');
  // A live command is judged on every member of the org now; any other on the snapshot taken at creation.
  if (policy.live !== true) query = query.where('user_id', 'in', snapshot);
  if (options.lock) query = query.forShare();
  const live = await query.execute();
  // The snapshot members who still hold the approval permission org-wide, read after their membership rows are locked:
  // a grant or revoke locks the member's row first, so the two meet on that row.
  const holders =
    policy.permission === null
      ? new Set<string>()
      : await permissionHolders(trx, orgId, policy.permission, { userIds: live.map((m) => m.user_id) });
  // Eligible now: in the snapshot taken at creation AND still holding an approving role or the approval permission
  // (re-checked live). The snapshot is never rewritten; this filter is what keeps it current. A removed approver has no
  // row, and a demoted one or one whose assignment was revoked no longer approves, so neither is eligible nor counts
  // toward the two that four-eyes (P10) needs. Whether they can enter the org now does not matter (#2064): while it
  // offboards only owners can, and an admin or chief accountant still counts, so a closing org's last postings keep
  // their second pair of eyes. The owner who wrote one rejects it or, under the founder preset, first demotes the others
  // or revokes their approval role (audited); under the accountant preset an author never approves a ledger proposal.
  // The database gate (ludy_kernel.proposal_approval_decide) counts the same way.
  const eligible = new Set(live.filter((m) => policy.roles.includes(m.role) || holders.has(m.user_id)).map((m) => m.user_id));
  if (!eligible.has(actor.userId)) return deny('not_eligible', eligible.size);

  const userAuthors = new Set(authors.flatMap((a) => (a.type === 'user' ? [a.id] : [])));
  if (!userAuthors.has(actor.userId)) {
    // Co-authors (#2736) only restrict, never grant: a co-author who wrote nothing is held back while another eligible approver exists who is neither an author nor a co-author, and always
    // under a preset that reserves the ledger to the chief accountant (as an author is). The owner override and the sole-approver exception below are judged on the written authors alone, so a
    // co-author list, declared or forged in raw SQL, can make approval harder for the people on it and easier for nobody else.
    const coAuthors = new Set(proposal.co_authors ?? []);
    if (coAuthors.has(actor.userId)) {
      if (org.ledgerChiefAccountantOnly && POLICIES[proposal.command] === LEDGER) return deny('four_eyes', eligible.size);
      if (policy.fourEyes && [...eligible].some((id) => !userAuthors.has(id) && !coAuthors.has(id))) return deny('four_eyes', eligible.size);
    }
    return { reason: 'ok', eligibleCount: eligible.size, selfApproved: false, fourEyes: 'pass', orgPolicy };
  }
  // P09 with P10: under a preset that reserves the ledger to the chief accountant, an author never approves a ledger
  // proposal, however few eligible approvers there are; neither the sole-approver exception nor owner_override applies.
  // The proposal waits for another holder, or is rejected and raised again (#1402 review).
  if (org.ledgerChiefAccountantOnly && POLICIES[proposal.command] === LEDGER) return deny('four_eyes', eligible.size);
  if (!policy.fourEyes || eligible.size < 2) {
    // P10: a sole eligible approver may approve their own work, flagged.
    return { reason: 'ok', eligibleCount: eligible.size, selfApproved: true, fourEyes: 'self_approved', orgPolicy };
  }
  // Liveness (#88): when every eligible approver wrote part of this revision, four-eyes can never be met and the
  // proposal could only be rejected. An owner among them may approve, flagged. The owner is the trust root and could
  // reach the same result by demoting the others (audited), so this grants no new power; an admin may not.
  const allAuthors = [...eligible].every((id) => userAuthors.has(id));
  const actorRole = live.find((m) => m.user_id === actor.userId)?.role;
  if (allAuthors && actorRole === 'owner') {
    return { reason: 'ok', eligibleCount: eligible.size, selfApproved: true, fourEyes: 'owner_override', orgPolicy };
  }
  return deny('four_eyes', eligible.size);
}

// Users of the org in context who may edit a pending proposal (an edit is R1; the approval stays R3).
export const EDITOR_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

// Whether kernel.proposal.edit can edit this proposal's content at all: its command has a registered reviser (the
// module command, access 'proposal_revision', whose `revises` names it) and its authors are recorded (an edit adds
// the editor to them). kernel.inbox.get reports the same through canEdit.
export function proposalEditable(ctx: Pick<QueryContext, 'reviserOf'>, proposal: { command: string; authors: unknown }): boolean {
  return ctx.reviserOf(proposal.command) !== null && parseAuthors(proposal.authors) !== null;
}

// ---------------------------------------------------------------------------------------------------------------
// Agent approvals (ADR-0029 section 6, issue #260)
// ---------------------------------------------------------------------------------------------------------------

// Rules that send a proposal to a human whatever its risk: an agent never approves one of them in its outcome.
export const HUMAN_REVIEW_RULES = ['P03', 'P04', 'P05', 'P06', 'P07'] as const;

const RISK_RANK: Record<Risk, number> = { R0: 0, R1: 1, R2: 2, R3: 3 };

export type AgentApproveReason =
  | 'ok'
  | 'not_pending'
  | 'stale_revision'
  | 'human_required'
  | 'not_eligible'
  | 'above_max_risk'
  | 'tainted_run'
  | 'run_not_live'
  | 'stopped'
  | 'author'
  | 'causal_chain'
  | 'reporting_line';

export interface AgentApprovalDecision {
  reason: AgentApproveReason;
  // The policy rule behind a refusal (P01 to P12, or causal_chain).
  rule?: string;
}

export interface AgentProposalInput {
  command: string;
  status: string;
  revision: number;
  authors: unknown;
  tainted: boolean;
  policy_flags: string[] | null;
  requested_by_agent: string | null;
  source_task_id: string | null;
  legal_entity_id: string;
}

// Decides whether an agent, in one of its runs, may approve the proposal's current revision. Every fact is read from
// the database here; the caller supplies only who asks and the registered command's facts (ctx.command):
// - the command is a proposal command declaring agent approvers, below R3 (R3 is always human: P05, P12);
// - the outcome names none of P03 to P07, and the content is not tainted; a proposal whose flags no writer assessed
//   (NULL: every proposal not created from an agent's request) is never approved by an agent;
// - the command, as registered now, writes no contact or payment column (P04, CommandInfo.contactOrPayment, #1697);
// - the agent is active, holds an active position whose role key is its template's and one of the command's agent
//   approvers, whose legal-entity scope covers the proposal's entity (#1538), and the command's risk is within its
//   max_risk (the lower of the agent's and the template's, P02);
// - the run is the agent's, untainted (P03), and live: running, or succeeded after recording the approval; a run
//   cancelled by a kill switch or a stop, failed or expired decides nothing (P01). No kill switch covers the org, the
//   module or the agent (P01), and with options.stoppedSince (when the approval was recorded) none covering them was
//   engaged after it, even one released since (#435);
// - the agent is not an author, and not in the proposal's causal chain: it did not ask for it, and no task in the
//   chain was its own or its position's;
// - four-eyes along the reporting line: the approver and the asking agent are not on one line in either direction
//   (neither position is in the other's subtree), for the asking agent's position when it asked (the source task's
//   assignee) and the one it holds now. With neither known, the line cannot be checked, and the approval is refused
//   (#435).
export async function decideAgentApproval(
  trx: Transaction<Database>,
  orgId: string,
  approver: { agentId: string; runId: string },
  proposal: AgentProposalInput,
  info: CommandInfo | null,
  revision?: number,
  options: { stoppedSince?: Date } = {},
): Promise<AgentApprovalDecision> {
  if (proposal.status !== 'pending') return { reason: 'not_pending' };
  if (revision !== undefined && proposal.revision !== revision) return { reason: 'stale_revision' };
  if (!info || info.access !== 'proposal' || info.name !== proposal.command) return { reason: 'not_eligible', rule: 'P12' };
  if (info.risk === 'R3') return { reason: 'human_required', rule: 'P05' };
  const flags = proposal.policy_flags;
  if (flags === null) return { reason: 'human_required', rule: 'P12' };
  const flagged = HUMAN_REVIEW_RULES.find((rule) => flags.includes(rule));
  if (flagged) return { reason: 'human_required', rule: flagged };
  if (proposal.tainted) return { reason: 'human_required', rule: 'P03' };

  const { rows: seats } = await sql<{ position_id: string; role_key: string; module: string; agent_risk: Risk; template_risk: Risk; le_scope: string[] }>`
    SELECT p.id AS position_id, p.role_key, p.module, a.max_risk AS agent_risk, t.max_risk AS template_risk, p.le_scope
    FROM ludy_kernel.agent a
    JOIN ludy_kernel.agent_template t ON t.key = a.template_key
    JOIN ludy_kernel.position p ON p.org_id = a.org_id AND p.holder_agent_id = a.id AND p.status = 'active' AND p.role_key = t.role_key
    WHERE a.org_id = ${orgId}::uuid AND a.id = ${approver.agentId}::uuid AND a.status = 'active'`.execute(trx);
  const seat = seats[0];
  if (!seat || !info.agentApprovers.includes(seat.role_key)) return { reason: 'not_eligible', rule: 'P12' };
  // The proposal's legal entity is in the position's scope (#1538). The agent's own read already passed le_scope; this
  // holds when the worker decides again as the system, after the owner narrowed the scope.
  if (!seat.le_scope.includes('*') && !seat.le_scope.includes(proposal.legal_entity_id.toLowerCase())) return { reason: 'not_eligible', rule: 'P12' };
  // The command as registered now, whatever flags the proposal carries (#1697): one that may write a contact or payment
  // column is a human's to approve. Agent approvers are refused on such a command at registration, so this is a
  // second wall, after P12 so a command no agent may approve is still refused as P12.
  if (info.contactOrPayment) return { reason: 'human_required', rule: 'P04' };
  const maxRisk = RISK_RANK[seat.agent_risk] < RISK_RANK[seat.template_risk] ? seat.agent_risk : seat.template_risk;
  if (RISK_RANK[info.risk] > RISK_RANK[maxRisk]) return { reason: 'above_max_risk', rule: 'P02' };

  const { rows: runs } = await sql<{ tainted: boolean; status: string; stopped: boolean }>`
    SELECT r.tainted, r.status,
           EXISTS (SELECT 1 FROM ludy_kernel.kill_switch k
                   WHERE k.org_id = r.org_id AND (k.released_at IS NULL OR k.engaged_at > ${options.stoppedSince ?? null}::timestamptz)
                     AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = ${seat.module}) OR (k.scope = 'agent' AND k.target = r.agent_id::text)))
             OR ludy_kernel.global_kill_switch_on('ai') AS stopped
    FROM ludy_kernel.ai_run r
    WHERE r.org_id = ${orgId}::uuid AND r.id = ${approver.runId}::uuid AND r.agent_id = ${approver.agentId}::uuid`.execute(trx);
  const run = runs[0];
  if (!run) return { reason: 'not_eligible', rule: 'P12' };
  if (run.tainted) return { reason: 'tainted_run', rule: 'P03' };
  if (run.status !== 'running' && run.status !== 'succeeded') return { reason: 'run_not_live', rule: 'P01' };
  if (run.stopped) return { reason: 'stopped', rule: 'P01' };

  const authors = parseAuthors(proposal.authors);
  if (authors === null) return { reason: 'not_eligible', rule: 'P12' };
  if (authors.some((a) => a.type === 'agent' && a.id === approver.agentId)) return { reason: 'author', rule: 'P10' };

  if (proposal.requested_by_agent === approver.agentId) return { reason: 'causal_chain', rule: 'causal_chain' };
  if (proposal.source_task_id) {
    const { rows } = await sql<{ in_chain: boolean }>`
      WITH RECURSIVE chain (id, assignee_position_id, created_by_type, created_by_id, parent_task_id, depth) AS (
        SELECT t.id, t.assignee_position_id, t.created_by_type, t.created_by_id, t.parent_task_id, 0
        FROM ludy_kernel.task t WHERE t.org_id = ${orgId}::uuid AND t.id = ${proposal.source_task_id}::uuid
        UNION ALL
        SELECT t.id, t.assignee_position_id, t.created_by_type, t.created_by_id, t.parent_task_id, c.depth + 1
        FROM chain c JOIN ludy_kernel.task t ON t.org_id = ${orgId}::uuid AND t.id = c.parent_task_id
        WHERE c.depth < 20
      )
      SELECT EXISTS (SELECT 1 FROM chain c
                     WHERE c.assignee_position_id = ${seat.position_id}::uuid
                        OR (c.created_by_type = 'agent' AND c.created_by_id = ${approver.agentId}::uuid)) AS in_chain`.execute(trx);
    if (rows[0]?.in_chain !== false) return { reason: 'causal_chain', rule: 'causal_chain' };
  }
  if (proposal.source_task_id || proposal.requested_by_agent) {
    // The asking agent's positions: the source task's assignee (where it asked from) and any it holds now, whatever
    // their status. One line in either direction refuses: a superior approving work of its report, or a report
    // approving work of its superior (who could route the review to it).
    const { rows } = await sql<{ same_line: boolean }>`
      WITH asker (pos) AS (
        SELECT t.assignee_position_id FROM ludy_kernel.task t
        WHERE t.org_id = ${orgId}::uuid AND t.id = ${proposal.source_task_id}::uuid AND t.assignee_position_id IS NOT NULL
        UNION
        SELECT p.id FROM ludy_kernel.position p WHERE p.org_id = ${orgId}::uuid AND p.holder_agent_id = ${proposal.requested_by_agent}::uuid
      )
      SELECT NOT EXISTS (SELECT 1 FROM asker)
             OR EXISTS (SELECT 1 FROM asker a
                        WHERE a.pos = ${seat.position_id}::uuid
                           OR ludy_kernel.position_in_subtree(${orgId}::uuid, ${seat.position_id}::uuid, a.pos)
                           OR ludy_kernel.position_in_subtree(${orgId}::uuid, a.pos, ${seat.position_id}::uuid)) AS same_line`.execute(trx);
    if (rows[0]?.same_line !== false) return { reason: 'reporting_line', rule: 'reporting_line' };
  }
  return { reason: 'ok' };
}
