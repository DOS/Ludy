// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helpers for Projects Shareable Public Intake Forms (#8342, Wave 17F Slice 1, ADR-0062, ADR-0053, #203).
// Every public route enforces publicPageAllowed (token_hash lookup + org_app_on + active creator + billing entitlement)
// -> uniform opaque 404, zero query tokens, zero CAPTCHA, per-IP and per-form rate limits, and tainted = true triage writes.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_INTAKE_TOKEN_PATTERN,
  zProjectIntakePublicSubmitInput,
  zProjectIntakePublicView,
  type ProjectIntakePublicSubmitResult,
  type ProjectIntakePublicView,
} from '@ludy/kernel-contract';
import { sha256Hex, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimitDecision } from './rate-limit.ts';

export const PROJECT_INTAKE_VIEWS_PER_MINUTE = 60;
export const PROJECT_INTAKE_SUBMITS_PER_MINUTE = 10;
export const PROJECT_INTAKE_FORM_SUBMITS_PER_MINUTE = 20;

export type IntakeRateLimiterFn = (bucket: string) => RateLimitDecision;

const zIntakeViewInput = z.strictObject({
  token: z.string().regex(PROJECT_INTAKE_TOKEN_PATTERN),
});

interface SqlIntakeSubmitOk {
  status: 'ok';
  submittedAt: string;
}

interface SqlIntakeSubmitError {
  status: 'error';
  code?: string;
  httpStatus?: number;
  message?: string;
}

type SqlIntakeSubmitRow = SqlIntakeSubmitOk | SqlIntakeSubmitError | null;

export async function projectIntakeView(
  runtime: Runtime,
  body: unknown,
): Promise<ProjectIntakePublicView | null> {
  const input = zIntakeViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_intake_form' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT page FROM ludy_projects.project_intake_form_view_v2(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zProjectIntakePublicView.safeParse(page);
  return parsed.success ? parsed.data : null;
}

export async function projectIntakeViewLegacyV1(
  runtime: Runtime,
  body: unknown,
): Promise<ProjectIntakePublicView | null> {
  const input = zIntakeViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_intake_form' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT page FROM ludy_projects.project_intake_form_view(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zProjectIntakePublicView.safeParse(page);
  return parsed.success ? parsed.data : null;
}

export async function projectIntakeSubmit(
  runtime: Runtime,
  body: unknown,
  ip: string | null,
  limitForm?: IntakeRateLimiterFn,
): Promise<
  | { status: 'not_found' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'validation_error'; message: string }
  | { status: 'ok'; result: ProjectIntakePublicSubmitResult }
> {
  const input = zProjectIntakePublicSubmitInput.safeParse(body);
  if (!input.success) {
    return {
      status: 'validation_error',
      message: input.error.issues[0]?.message ?? 'Nội dung yêu cầu không hợp lệ',
    };
  }
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'project_intake_form' }, input.data.token))) {
    return { status: 'not_found' };
  }

  const tokenHash = sha256Hex(input.data.token);
  const formDecision = limitForm?.(tokenHash);
  if (formDecision && !formDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: formDecision.retryAfterSeconds };
  }

  const ipHash = sha256Hex(ip?.trim() || 'unknown');
  const customAnswers = input.data.customAnswers;
  const hasCustomAnswers = Array.isArray(customAnswers) && customAnswers.length > 0;
  const customAnswersJson = hasCustomAnswers ? JSON.stringify(customAnswers) : null;
  const res = await runtime.orgless(async (db) => {
    const { rows } = hasCustomAnswers
      ? await sql<{ result: SqlIntakeSubmitRow }>`
          SELECT ludy_projects.project_intake_form_submit(
            ${tokenHash},
            ${input.data.title},
            ${input.data.description ?? null},
            ${input.data.priority ?? 'none'},
            ${input.data.submitterName ?? null},
            ${input.data.submitterContact ?? null},
            ${ipHash},
            ${customAnswersJson}::jsonb
          ) AS result`.execute(db)
      : await sql<{ result: SqlIntakeSubmitRow }>`
          SELECT ludy_projects.project_intake_form_submit(
            ${tokenHash},
            ${input.data.title},
            ${input.data.description ?? null},
            ${input.data.priority ?? 'none'},
            ${input.data.submitterName ?? null},
            ${input.data.submitterContact ?? null},
            ${ipHash}
          ) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });

  if (!res) return { status: 'not_found' };
  if (res.status === 'error') {
    if (res.code === 'INTAKE_RATE_LIMIT') {
      return { status: 'rate_limited', retryAfterSeconds: 60 };
    }
    return { status: 'validation_error', message: res.message ?? 'Nội dung yêu cầu không hợp lệ' };
  }
  return {
    status: 'ok',
    result: {
      submitted: true,
      submittedAt: res.submittedAt,
    },
  };
}
