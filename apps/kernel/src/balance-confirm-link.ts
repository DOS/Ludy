// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for Finance public online balance-confirmation links (#9888, Wave 5B-1).
// Every route enforces publicPageAllowed (token_hash lookup + org_app_on + active non-viewer issuer with
// legal_entity le_scope + billing entitlement), uniform opaque 404 on invalid/expired/revoked/cancelled/
// unentitled tokens, per-IP + per-token-hash rate limits, bounded concurrency, and writes exclusively
// through the narrow SECURITY DEFINER ludy_finance.balance_confirmation_public_respond.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BALANCE_CONFIRMATION_TOKEN_PATTERN,
  zBalanceConfirmationPublicRespondBody,
  zBalanceConfirmationPublicView,
  type BalanceConfirmationPublicRespondResult,
  type BalanceConfirmationPublicView,
} from '@ludy/kernel-contract';
import { DomainError, sha256Hex, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';

export const BALANCE_CONFIRM_TOKEN_HEADER = 'x-balance-confirm-token';
export const BALANCE_CONFIRM_VIEWS_PER_MINUTE = 60;
export const BALANCE_CONFIRM_TOKEN_VIEWS_PER_MINUTE = 30;
export const BALANCE_CONFIRM_RESPONDS_PER_MINUTE = 20;
export const BALANCE_CONFIRM_TOKEN_RESPONDS_PER_MINUTE = 10;
export const BALANCE_CONFIRM_RESPOND_MAX_CONCURRENT = 4;
export const BALANCE_CONFIRM_RESPOND_PER_IP_CONCURRENT = 2;

export type BalanceConfirmRateLimiterFn = (tokenHash: string) => RateLimitDecision;

const zViewInput = z.strictObject({
  token: z.string().regex(BALANCE_CONFIRMATION_TOKEN_PATTERN),
});

export async function balanceConfirmationPublicView(
  runtime: Runtime,
  body: unknown,
  limitToken?: BalanceConfirmRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; view: BalanceConfirmationPublicView }
> {
  const input = zViewInput.safeParse(body);
  if (!input.success) return { status: 'not_found' };

  const tokenHash = sha256Hex(input.data.token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'finance', kind: 'balance_confirmation_link' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT ludy_finance.balance_confirmation_public_view(${tokenHash}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });

  if (page === null) return { status: 'not_found' };
  const parsed = zBalanceConfirmationPublicView.safeParse(page);
  if (!parsed.success) return { status: 'not_found' };
  return { status: 'ok', view: parsed.data };
}

type SqlRespondRow =
  | { status: 'not_found' }
  | { status: 'already_responded'; recordedStatus: 'confirmed' | 'disputed'; respondedAt: string | null }
  | { status: 'validation_error' }
  | { status: 'ok'; recordedStatus: 'confirmed' | 'disputed'; respondedAt: string }
  | null;

export async function balanceConfirmationPublicRespond(
  runtime: Runtime,
  token: unknown,
  body: unknown,
  limitToken?: BalanceConfirmRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; result: BalanceConfirmationPublicRespondResult }
> {
  if (typeof token !== 'string' || !BALANCE_CONFIRMATION_TOKEN_PATTERN.test(token)) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(token);
  const tokenDecision = limitToken?.(tokenHash);
  if (tokenDecision && !tokenDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: tokenDecision.retryAfterSeconds };
  }

  if (!(await publicPageAllowed(runtime, { module: 'finance', kind: 'balance_confirmation_link' }, token))) {
    return { status: 'not_found' };
  }

  const parsedBody = zBalanceConfirmationPublicRespondBody.safeParse(body);
  if (!parsedBody.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin xác nhận công nợ không hợp lệ');
  }

  const { decision, responderName, disputeNote, disputeClaimedAmount } = parsedBody.data;
  const cleanNote = disputeNote?.trim() ?? null;
  if (decision === 'disputed' && (!cleanNote || cleanNote.length === 0)) {
    throw new DomainError(
      'BALANCE_CONFIRMATION_DISPUTE_NOTE_REQUIRED',
      422,
      'Vui lòng nhập lý do chênh lệch công nợ',
    );
  }
  const claimedNumeric = decision === 'disputed' && disputeClaimedAmount ? disputeClaimedAmount : null;

  const recorded = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlRespondRow }>`
      SELECT ludy_finance.balance_confirmation_public_respond(
        ${tokenHash},
        ${decision},
        ${responderName},
        ${decision === 'disputed' ? cleanNote : null},
        ${claimedNumeric}::numeric
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!recorded || recorded.status === 'not_found') {
    return { status: 'not_found' };
  }
  if (recorded.status === 'already_responded') {
    throw new DomainError(
      'BALANCE_CONFIRMATION_ALREADY_RESPONDED',
      409,
      'Biên bản đối chiếu công nợ này đã được phản hồi trước đó',
    );
  }
  if (recorded.status === 'validation_error') {
    throw new DomainError('VALIDATION', 422, 'Thông tin xác nhận công nợ không hợp lệ');
  }

  return {
    status: 'ok',
    result: {
      recorded: true,
      status: recorded.recordedStatus,
      respondedAt: recorded.respondedAt,
    },
  };
}
