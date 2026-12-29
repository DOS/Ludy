// SPDX-License-Identifier: AGPL-3.0-only
// Proposal commands that must always be approved one by one, never in a bulk batch (ADR-0043 point 1, #2294).
import { ENGAGE_PROPOSALS } from '@ludy/kernel-contract';

export const SINGLE_APPROVAL_COMMANDS: readonly string[] = [
  'ads.write.enable',
  'ads.account.enable_write',
  'ads.cap.set',
  'ads.autoboost.enable',
  'ads.autopilot.policy_activate',
  'ads.launches.unblock',
  'ads.campaign.launch',
  'ads.object.resume',
  'ads.budget.raise',
  'ads.schedule.extend',
  'finance.einvoice.issue',
  'finance.supplier_payment.record',
  'finance.disbursement_batch.approve_dispatch',
  'finance.supplier_payment.settle.record',
  'finance.partner_reconciliation.apply',
  'finance.advance_request.refund_approve',
  'kernel.coworker.messenger_action_approved',
  'finance.vy_ly.draft_acknowledge',
  'sign.envelope_draft.create_approved',
  ...ENGAGE_PROPOSALS.map((p) => p.command),
];
