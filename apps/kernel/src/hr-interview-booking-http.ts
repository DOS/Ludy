// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for HR Stage 9D 1-time candidate interview slot picker (#6012, ADR-0053, #203).
// - Zero CAPTCHA (#203)
// - Token sent in POST JSON body only (hashed with SHA-256 before DB lookup; never in query strings)
// - Enforces org_app_on + billing entitlement + active/unexpired/non-erased candidate -> opaque 404 on invalid/expired
// - Atomic 1-time consumption via `ludy_hr.public_interview_booking_consume` with zero candidate/interviewer PII returned.
import { sql } from 'kysely';
import {
  zHrPublicInterviewBookingConfirmAsk,
  zHrPublicInterviewBookingConfirmed,
  zHrPublicInterviewBookingView,
  zHrPublicInterviewBookingViewAsk,
  type HrPublicInterviewBookingConfirmed,
  type HrPublicInterviewBookingView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  entitledTo,
  sha256Hex,
  type ErrorStatus,
  type Runtime,
} from '@ludy/kernel-runtime';
import type { SignBilling } from './sign-link.ts';

export const INTERVIEW_BOOKING_VIEWS_PER_MINUTE = 60;
export const INTERVIEW_BOOKING_BOOKS_PER_MINUTE = 10;
export const INTERVIEW_BOOKING_JSON_MAX_BYTES = 4096;

interface SqlViewRow {
  orgId: string;
  orgName: string;
  openingTitle: string;
  timeZone: string;
  expiresAt: string;
  slots: unknown;
}

type SqlConsumeRow =
  | { status: 'not_found' }
  | { status: 'error'; code?: string; httpStatus?: number; message?: string }
  | {
      status: 'ok';
      orgId: string;
      candidateId: string;
      openingTitle: string;
      timeZone: string;
      startsAt: string;
      endsAt: string;
      bookedAt: string;
    };

async function isHrAllowedForOrg(runtime: Runtime, billing: SignBilling, orgId: string): Promise<boolean> {
  const [entitlements, appEnabled] = await Promise.all([
    billing.entitlements(orgId),
    runtime.appOn(orgId, 'hr', { fresh: true }),
  ]);
  return appEnabled && entitledTo(entitlements, 'hr');
}

function toErrorStatus(status: number | undefined): ErrorStatus {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 503
  ) {
    return status;
  }
  return 422;
}

async function resolveBookingOrg(runtime: Runtime, billing: SignBilling, tokenHash: string): Promise<string | null> {
  const orgId = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ org_id: string | null }>`
      SELECT ludy_hr.public_interview_booking_resolve(${tokenHash}) AS org_id
    `.execute(db);
    return rows[0]?.org_id ?? null;
  });
  if (!orgId) return null;
  if (!(await isHrAllowedForOrg(runtime, billing, orgId))) return null;
  return orgId;
}

export async function runPublicInterviewBookingView(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
): Promise<{ status: 'not_found' } | { status: 'ok'; view: HrPublicInterviewBookingView }> {
  const parsedAsk = zHrPublicInterviewBookingViewAsk.safeParse(body);
  if (!parsedAsk.success) {
    return { status: 'not_found' };
  }
  const tokenHash = sha256Hex(parsedAsk.data.token);
  const orgId = await resolveBookingOrg(runtime, billing, tokenHash);
  if (!orgId) {
    return { status: 'not_found' };
  }

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ view: SqlViewRow | null }>`
      SELECT ludy_hr.public_interview_booking_view(${tokenHash}) AS view
    `.execute(db);
    return rows[0]?.view ?? null;
  });
  if (!row || row.orgId !== orgId) {
    return { status: 'not_found' };
  }

  const parsedView = zHrPublicInterviewBookingView.safeParse({
    orgName: row.orgName,
    openingTitle: row.openingTitle,
    timeZone: row.timeZone,
    expiresAt: row.expiresAt,
    slots: row.slots,
  });
  if (!parsedView.success) {
    return { status: 'not_found' };
  }

  return { status: 'ok', view: parsedView.data };
}

export async function runPublicInterviewBookingBook(
  runtime: Runtime,
  billing: SignBilling,
  body: unknown,
): Promise<{ status: 'not_found' } | { status: 'ok'; result: HrPublicInterviewBookingConfirmed }> {
  const tokenCandidate = typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : undefined;
  if (!zHrPublicInterviewBookingViewAsk.shape.token.safeParse(tokenCandidate).success) {
    return { status: 'not_found' };
  }
  const parsedAsk = zHrPublicInterviewBookingConfirmAsk.safeParse(body);
  if (!parsedAsk.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin chọn khung giờ phỏng vấn không hợp lệ');
  }

  const tokenHash = sha256Hex(parsedAsk.data.token);
  const orgId = await resolveBookingOrg(runtime, billing, tokenHash);
  if (!orgId) {
    return { status: 'not_found' };
  }

  const startsAt = new Date(parsedAsk.data.startsAt);
  const endsAt = new Date(parsedAsk.data.endsAt);

  const res = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ out: SqlConsumeRow | null }>`
      SELECT ludy_hr.public_interview_booking_consume(
        ${tokenHash},
        ${startsAt},
        ${endsAt}
      ) AS out
    `.execute(db);
    return rows[0]?.out ?? null;
  });

  if (!res || res.status === 'not_found' || (res.status === 'ok' && res.orgId !== orgId)) {
    return { status: 'not_found' };
  }
  if (res.status === 'error') {
    throw new DomainError(
      res.code ?? 'VALIDATION',
      toErrorStatus(res.httpStatus),
      res.message ?? 'Không thể xác nhận khung giờ phỏng vấn',
    );
  }

  const confirmed = zHrPublicInterviewBookingConfirmed.parse({
    openingTitle: res.openingTitle,
    timeZone: res.timeZone,
    startsAt: res.startsAt,
    endsAt: res.endsAt,
    bookedAt: res.bookedAt,
  });
  return { status: 'ok', result: confirmed };
}
