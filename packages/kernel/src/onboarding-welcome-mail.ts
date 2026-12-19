// SPDX-License-Identifier: AGPL-3.0-only
// One-time Ludy Welcome & Quick-Start transactional onboarding email (#10383).
// Triggered once per user on first org creation (org.create) or first entry with a synced/invited org (me.get).
// Atomically claims the one-time send through ludy_kernel.claim_welcome_mail so concurrent tabs or second orgs
// never queue a duplicate. Separate from DOS ID / Supabase Auth confirmation emails.
import { sql } from 'kysely';
import { z } from 'zod';
import type { Db, MemberRole } from '@ludy/db';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { createMailMessage } from './mail.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const ONBOARDING_WELCOME_MAIL_SOURCE = 'kernel.onboarding.welcome';
export const ONBOARDING_WELCOME_MAIL_TEMPLATE = 'kernel.onboarding.welcome';

export type OnboardingWelcomeMailState = 'queued' | 'suppressed' | 'already_sent' | 'skipped';

// Truncates by Unicode code points without exceeding max UTF-16 code units (matching Zod .max(n)).
function clampCodeUnits(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  let out = '';
  for (const ch of trimmed) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trim();
}

export const onboardingWelcomeMailEnqueue = defineCommand({
  name: 'kernel.onboarding.welcome.enqueue',
  input: z.strictObject({
    orgKind: z.enum(['solo', 'team', 'firm']).nullable().optional(),
    language: z.enum(['vi', 'en']).optional(),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: ALL,
  handler: async (ctx, input): Promise<{ state: OnboardingWelcomeMailState }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }

    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (org?.status !== 'active') {
      return { state: 'skipped' };
    }

    const { rows } = await sql<{ claimed: boolean; email: string | null; display_name: string | null }>`
      SELECT claimed, email, display_name
        FROM ludy_kernel.claim_welcome_mail(${ctx.actor.userId}::uuid)`.execute(ctx.trx);
    const claim = rows[0];
    if (!claim?.claimed || !claim.email) {
      return { state: 'already_sent' };
    }

    const orgKind = input.orgKind ?? null;
    const language = input.language ?? 'vi';
    const displayName = claim.display_name ? clampCodeUnits(claim.display_name, 120) || null : null;

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: ONBOARDING_WELCOME_MAIL_SOURCE,
      sourceId: ctx.actor.userId,
      templateKey: ONBOARDING_WELCOME_MAIL_TEMPLATE,
      to: claim.email,
      payload: {
        org: org.name,
        displayName,
        orgKind,
        language,
        home: `/${org.slug}/overview`,
        settings: `/${org.slug}/notifications`,
      },
      status: 'queued',
    });

    // Audit non-PII metadata only: never include email address or display name.
    ctx.audit({ orgKind, language, mailStatus: mail.status });
    return { state: mail.status === 'queued' ? 'queued' : 'suppressed' };
  },
});

export async function isWelcomeMailPending(db: Db, userId: string): Promise<boolean> {
  const { rows } = await sql<{ pending: boolean }>`
    SELECT ludy_kernel.welcome_mail_pending(${userId}::uuid) AS pending`.execute(db);
  return rows[0]?.pending === true;
}

// Best-effort wrapper for me.get inside runtime.forUser: uses a SAVEPOINT so any unexpected error
// never aborts the surrounding org-list transaction or blocks user login.
export async function safeIsWelcomeMailPending(db: Db, userId: string): Promise<boolean> {
  await sql`SAVEPOINT welcome_mail_pending`.execute(db);
  try {
    const pending = await isWelcomeMailPending(db, userId);
    await sql`RELEASE SAVEPOINT welcome_mail_pending`.execute(db);
    return pending;
  } catch (error) {
    await sql`ROLLBACK TO SAVEPOINT welcome_mail_pending`.execute(db);
    await sql`RELEASE SAVEPOINT welcome_mail_pending`.execute(db);
    console.warn(
      '[onboarding-welcome-mail] pending check skipped',
      error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
    );
    return false;
  }
}

export const onboardingWelcomeMailCommands = [onboardingWelcomeMailEnqueue];
