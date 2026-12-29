// SPDX-License-Identifier: AGPL-3.0-only
// oRPC procedure contract for Ludy Mail Phase 2 Slice 5b (#13551, Refs #13355, ADR-0071):
// hosted custom domains, DNS verification wizard, and company mailbox lifecycle.
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zMailHostedDomainListInput,
  zMailHostedDomainListResult,
  zMailHostedDomainRegisterRpcInput,
  zMailHostedDomainRemoveInput,
  zMailHostedDomainRemoveResult,
  zMailHostedDomainVerifyInput,
  zMailHostedDomainVerifyResult,
  zMailHostedDomainView,
  zMailHostedMailboxAliasSetInput,
  zMailHostedMailboxCreateRpcInput,
  zMailHostedMailboxListInput,
  zMailHostedMailboxListResult,
  zMailHostedMailboxResetPasswordResult,
  zMailHostedMailboxResetPasswordRpcInput,
  zMailHostedMailboxStatusActionInput,
  zMailHostedMailboxTransferRpcInput,
  zMailHostedMailboxTransferResult,
  zMailHostedMailboxView,
} from './mail-hosted.ts';

const zIdempotencyKey = z.string().min(1).max(128).optional();

export const mailHostedContract = {
  listDomains: oc.input(zMailHostedDomainListInput).output(zMailHostedDomainListResult),
  registerDomain: oc.input(zMailHostedDomainRegisterRpcInput).output(zMailHostedDomainView),
  verifyDomain: oc
    .input(zMailHostedDomainVerifyInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailHostedDomainVerifyResult),
  removeDomain: oc
    .input(zMailHostedDomainRemoveInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailHostedDomainRemoveResult),
  listMailboxes: oc.input(zMailHostedMailboxListInput).output(zMailHostedMailboxListResult),
  createMailbox: oc.input(zMailHostedMailboxCreateRpcInput).output(zMailHostedMailboxView),
  setAliases: oc
    .input(zMailHostedMailboxAliasSetInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailHostedMailboxView),
  suspendMailbox: oc
    .input(zMailHostedMailboxStatusActionInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailHostedMailboxView),
  resumeMailbox: oc
    .input(zMailHostedMailboxStatusActionInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailHostedMailboxView),
  transferMailbox: oc
    .input(zMailHostedMailboxTransferRpcInput)
    .output(zMailHostedMailboxTransferResult),
  resetPassword: oc
    .input(zMailHostedMailboxResetPasswordRpcInput)
    .output(zMailHostedMailboxResetPasswordResult),
};
