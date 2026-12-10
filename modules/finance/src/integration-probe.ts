// SPDX-License-Identifier: AGPL-3.0-only
// Stateless 1-click Test-Before-Save integration probe audit & rate-limit command (Wave 66c, Refs #7990, #7895).
// Two-phase flow prevents outbound HTTP before quota enforcement:
//   - phase: 'begin'  reserves a slot under pg_advisory_xact_lock (30/hr per org) in ludy_kernel.external_call
//                     with state 'started' BEFORE any network I/O, rejecting with 429 RATE_LIMITED when exhausted.
//   - phase: 'finish' updates that reserved row with the closed outcome and writes the audit event.
// Records ONLY org_id, actor, provider_family, provider, and closed outcome. Zero credentials, tokens, or bodies.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { INTEGRATION_PROBE_FAMILIES, INTEGRATION_PROBE_OUTCOMES, type IntegrationProbeOutcome } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
export const INTEGRATION_PROBE_TARGET = 'finance.integration_probe';
export const INTEGRATION_PROBE_PER_HOUR = 30;
const KEY_PREFIX = `${INTEGRATION_PROBE_TARGET}:`;

const ERROR_KIND_OF: Readonly<Record<Exclude<IntegrationProbeOutcome, 'OK'>, 'permission' | 'bad_request' | 'rate_limited' | 'transient' | 'unknown'>> = {
  AUTH_FAILED: 'permission',
  TAX_CODE_MISMATCH: 'bad_request',
  PERMISSION_DENIED: 'permission',
  RATE_LIMITED: 'rate_limited',
  ENDPOINT_UNREACHABLE: 'transient',
  TIMEOUT: 'transient',
  BAD_RESPONSE: 'unknown',
};

const zProviderKey = z.string().regex(/^[a-z0-9_-]{1,64}$/);

export const integrationProbeRecord = defineCommand({
  name: 'finance.integration_probe.record',
  input: z.discriminatedUnion('phase', [
    z.object({
      phase: z.literal('begin'),
      providerFamily: z.enum(INTEGRATION_PROBE_FAMILIES),
      provider: zProviderKey,
    }),
    z.object({
      phase: z.literal('finish'),
      key: z.string().startsWith(KEY_PREFIX).max(200),
      providerFamily: z.enum(INTEGRATION_PROBE_FAMILIES),
      provider: zProviderKey,
      outcome: z.enum(INTEGRATION_PROBE_OUTCOMES),
    }),
  ]),
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ key: string } | { recorded: boolean }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được kết nối');
    }

    if (input.phase === 'begin') {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.integration_probe:${ctx.orgId}`}, 0))`.execute(ctx.trx);
      const recent = await ctx.trx
        .selectFrom('ludy_kernel.external_call')
        .select(sql<string>`count(*)::text`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('target', '=', INTEGRATION_PROBE_TARGET)
        .where('started_at', '>', sql<Date>`pg_catalog.now() - interval '1 hour'`)
        .executeTakeFirstOrThrow();
      if (Number(recent.n) >= INTEGRATION_PROBE_PER_HOUR) {
        throw new DomainError('RATE_LIMITED', 429, 'Đã kiểm tra kết nối quá nhiều lần trong một giờ qua; hãy đợi một lát rồi thử lại');
      }
      const key = `${KEY_PREFIX}${input.providerFamily}:${input.provider}:${randomUUID()}`;
      await ctx.trx
        .insertInto('ludy_kernel.external_call')
        .values({
          org_id: ctx.orgId,
          key,
          module: 'finance',
          target: INTEGRATION_PROBE_TARGET,
          step: `${input.providerFamily}:${input.provider}`,
          retry_safety: 'safe',
          state: 'started',
          started_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
      return { key };
    }

    const errorKind = input.outcome === 'OK' ? null : ERROR_KIND_OF[input.outcome];
    const errorCode = input.outcome === 'OK' ? null : input.outcome;
    const updated = await ctx.trx
      .updateTable('ludy_kernel.external_call')
      .set({
        state: input.outcome === 'OK' ? 'succeeded' : 'failed',
        error_kind: errorKind,
        error_code: errorCode,
        finished_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', input.key)
      .where('target', '=', INTEGRATION_PROBE_TARGET)
      .where('state', '=', 'started')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      return { recorded: false };
    }
    ctx.audit({
      provider_family: input.providerFamily,
      provider: input.provider,
      outcome: input.outcome,
    });
    return { recorded: true };
  },
});

export const integrationProbeCommands = [integrationProbeRecord];
