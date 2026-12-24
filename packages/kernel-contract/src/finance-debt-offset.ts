// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

export const DEBT_OFFSET_CANDIDATES_MAX = 500;

export const zDebtOffsetCandidatesInput = z.strictObject({
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});
export type DebtOffsetCandidatesInput = z.infer<typeof zDebtOffsetCandidatesInput>;

export const zDebtOffsetCandidate = z.strictObject({
  partyId: zId,
  partyName: z.string().max(300),
  open131: zMoney,
  open331: zMoney,
  offsetable: zMoney,
});
export type DebtOffsetCandidate = z.infer<typeof zDebtOffsetCandidate>;

export const zDebtOffsetCandidates = z.strictObject({
  asOf: zLocalDate,
  legalEntityId: zId,
  candidates: z.array(zDebtOffsetCandidate),
  truncated: z.boolean(),
});
export type DebtOffsetCandidates = z.infer<typeof zDebtOffsetCandidates>;

export const zDebtOffsetProposeInput = z.strictObject({
  partyId: zId,
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  amount: zMoney,
}).superRefine((val, ctx) => {
  if (!/^\d{1,15}(\.\d{1,4})?$/.test(val.amount) || !/[1-9]/.test(val.amount)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Số tiền không hợp lệ', path: ['amount'] });
  }
});
export type DebtOffsetProposeInput = z.infer<typeof zDebtOffsetProposeInput>;
