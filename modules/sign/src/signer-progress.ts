// SPDX-License-Identifier: AGPL-3.0-only
// Signer-level progress tracking read query for Waiting envelopes (Wave 7 / Package W / Slice 40, #7963).
// Enforces org_id, HR visibility, and meeting-minutes visibility isolation; works 100% with AI off.
import type { MemberRole, SignDeliveryMode, SignEnvelopeStatus, SignSignerStatus } from '@ludy/db';
import {
  zSignEnvelopeSignerProgressInput,
  type SignEnvelopeSignerProgressResult,
  type SignSignerProgressBucket,
  type SignSignerProgressCounts,
  type SignSignerProgressItem,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveMemberDisplayMap } from './approval.ts';
import { applyEnvelopeVisibilityFilter } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter } from './meeting-visibility.ts';
import { readOrgReminderDefaults } from './reminders.ts';
import type { SignQueryList } from './shared.ts';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const DEFAULT_SIGNER_PROGRESS_EXPIRING_HOURS = 72;
export const SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT = 500;
const DEFAULT_SIGNER_PROGRESS_LIMIT = 100;

const BUCKET_SORT_ORDER: Record<SignSignerProgressBucket, number> = {
  expiring_soon: 0,
  opened_not_signed: 1,
  not_opened: 2,
  signed: 3,
};

function assertUser(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this query');
  }
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function latestIsoTimestamp(values: ReadonlyArray<Date | string | null | undefined>): string | null {
  let latestMs = -Infinity;
  let latestIso: string | null = null;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const parsed = new Date(value);
    const ms = parsed.getTime();
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = parsed.toISOString();
    }
  }
  return latestIso;
}

function isConfidentialSourceKind(sourceKind: string): boolean {
  return sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
}

export interface ClassifySignerProgressInput {
  signerStatus: SignSignerStatus;
  viewedAt: Date | string | null;
  expiresAt: Date | string | null;
  now: Date;
  expiringWithinHours?: number | undefined;
}

export function classifySignerProgressBucket(
  input: ClassifySignerProgressInput,
): { bucket: SignSignerProgressBucket; autoPaused: boolean } {
  if (input.signerStatus === 'signed') {
    return { bucket: 'signed', autoPaused: true };
  }
  const windowHours = input.expiringWithinHours ?? DEFAULT_SIGNER_PROGRESS_EXPIRING_HOURS;
  if (input.expiresAt !== null) {
    const expiresMs = new Date(input.expiresAt).getTime();
    const nowMs = input.now.getTime();
    if (Number.isFinite(expiresMs) && expiresMs > nowMs && expiresMs - nowMs <= windowHours * 3_600_000) {
      return { bucket: 'expiring_soon', autoPaused: false };
    }
  }
  if (input.viewedAt !== null || input.signerStatus === 'viewed') {
    return { bucket: 'opened_not_signed', autoPaused: false };
  }
  return { bucket: 'not_opened', autoPaused: false };
}

function compareProgressItems(a: SignSignerProgressItem, b: SignSignerProgressItem): number {
  const bucketDiff = BUCKET_SORT_ORDER[a.bucket] - BUCKET_SORT_ORDER[b.bucket];
  if (bucketDiff !== 0) return bucketDiff;

  if (a.bucket === 'expiring_soon') {
    const aExp = a.expiresAt ? new Date(a.expiresAt).getTime() : Number.POSITIVE_INFINITY;
    const bExp = b.expiresAt ? new Date(b.expiresAt).getTime() : Number.POSITIVE_INFINITY;
    if (aExp !== bExp) return aExp - bExp;
  } else if (a.bucket === 'opened_not_signed') {
    const aViewed = a.viewedAt ? new Date(a.viewedAt).getTime() : Number.POSITIVE_INFINITY;
    const bViewed = b.viewedAt ? new Date(b.viewedAt).getTime() : Number.POSITIVE_INFINITY;
    if (aViewed !== bViewed) return aViewed - bViewed;
  } else if (a.bucket === 'signed') {
    const aSigned = a.signedAt ? new Date(a.signedAt).getTime() : 0;
    const bSigned = b.signedAt ? new Date(b.signedAt).getTime() : 0;
    if (aSigned !== bSigned) return bSigned - aSigned;
  }

  if (a.envelopeId !== b.envelopeId) return a.envelopeId < b.envelopeId ? -1 : 1;
  return a.signerId < b.signerId ? -1 : a.signerId > b.signerId ? 1 : 0;
}

const envelopeSignerProgress = defineQuery({
  name: 'sign.envelope.signer_progress',
  input: zSignEnvelopeSignerProgressInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignEnvelopeSignerProgressResult> => {
    assertUser(ctx);
    const now = new Date();
    const expiringWithinHours = input.expiringWithinHours ?? DEFAULT_SIGNER_PROGRESS_EXPIRING_HOURS;
    const limit = input.limit ?? DEFAULT_SIGNER_PROGRESS_LIMIT;
    const searchNeedle = input.search?.trim().toLowerCase() ?? '';

    let envQuery = ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'title', 'status', 'source_kind', 'expires_at', 'sent_at', 'created_at', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ['sent', 'in_progress']);
    if (input.createdBy !== undefined) {
      envQuery = envQuery.where('created_by', '=', input.createdBy);
    }
    envQuery = applyEnvelopeVisibilityFilter(envQuery, ctx);
    envQuery = applyMeetingMinutesVisibilityFilter(envQuery, ctx);

    const [scannedEnvelopes, orgReminderDefaults] = await Promise.all([
      envQuery
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT + 1)
        .execute(),
      readOrgReminderDefaults(ctx.trx, ctx.orgId),
    ]);
    const scanTruncated = scannedEnvelopes.length > SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT;
    const envelopes = scanTruncated
      ? scannedEnvelopes.slice(0, SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT)
      : scannedEnvelopes;

    const emptyCounts: SignSignerProgressCounts = {
      all: 0,
      not_opened: 0,
      opened_not_signed: 0,
      expiring_soon: 0,
      signed: 0,
    };

    if (envelopes.length === 0) {
      return { items: [], counts: emptyCounts, expiringWithinHours, scanTruncated: false };
    }

    const envelopeById = new Map(envelopes.map((env) => [env.id, env]));
    const envelopeIds = envelopes.map((env) => env.id);
    const creatorIds = envelopes
      .map((env) => env.created_by)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    const [signerRows, memberDisplayMap] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.signer')
        .select([
          'id',
          'envelope_id',
          'name',
          'email',
          'signer_role',
          'status',
          'delivery_mode',
          'viewed_at',
          'signed_at',
          'token_last_reminded_at',
          'last_auto_reminded_at',
          'pre_expiry_reminded_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', 'in', envelopeIds)
        .where('signer_role', '!=', 'cc')
        .where('status', 'in', ['waiting', 'pending', 'viewed', 'signed'])
        .orderBy('routing_order', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      resolveMemberDisplayMap(ctx.trx, creatorIds),
    ]);

    const allItems: SignSignerProgressItem[] = [];
    for (const signer of signerRows) {
      const env = envelopeById.get(signer.envelope_id);
      if (!env) continue;

      const trimmedEmail = signer.email?.trim() || null;
      if (searchNeedle.length > 0) {
        const hayTitle = env.title.toLowerCase();
        const hayName = signer.name.toLowerCase();
        const hayEmail = trimmedEmail?.toLowerCase() ?? '';
        if (
          !hayTitle.includes(searchNeedle) &&
          !hayName.includes(searchNeedle) &&
          !hayEmail.includes(searchNeedle)
        ) {
          continue;
        }
      }

      const { bucket, autoPaused } = classifySignerProgressBucket({
        signerStatus: signer.status as SignSignerStatus,
        viewedAt: signer.viewed_at,
        expiresAt: env.expires_at,
        now,
        expiringWithinHours,
      });

      const deliveryMode = signer.delivery_mode as SignDeliveryMode;
      const hasEmail = deliveryMode === 'email' && trimmedEmail !== null;
      const hasZalo = orgReminderDefaults.zalo_remind_enabled && !isConfidentialSourceKind(env.source_kind);

      allItems.push({
        signerId: signer.id,
        envelopeId: env.id,
        envelopeTitle: env.title,
        envelopeStatus: env.status as SignEnvelopeStatus,
        signerName: signer.name,
        signerEmail: trimmedEmail,
        signerRole: signer.signer_role === 'approver' ? 'approver' : 'signer',
        signerStatus: signer.status as SignSignerStatus,
        deliveryMode,
        bucket,
        hasEmail,
        hasZalo,
        autoPaused,
        viewedAt: isoOrNull(signer.viewed_at),
        signedAt: isoOrNull(signer.signed_at),
        lastRemindedAt: latestIsoTimestamp([
          signer.token_last_reminded_at,
          signer.last_auto_reminded_at,
          signer.pre_expiry_reminded_at,
        ]),
        expiresAt: isoOrNull(env.expires_at),
        createdBy: env.created_by ?? null,
        createdByName: env.created_by ? (memberDisplayMap.get(env.created_by) ?? null) : null,
      });
    }

    const counts: SignSignerProgressCounts = {
      all: allItems.length,
      not_opened: 0,
      opened_not_signed: 0,
      expiring_soon: 0,
      signed: 0,
    };
    for (const item of allItems) {
      counts[item.bucket] += 1;
    }

    const filtered =
      input.bucket !== undefined
        ? allItems.filter((item) => item.bucket === input.bucket)
        : allItems;
    filtered.sort(compareProgressItems);

    return {
      items: filtered.slice(0, limit),
      counts,
      expiringWithinHours,
      scanTruncated,
    };
  },
});

export const signSignerProgressQueries: SignQueryList = [envelopeSignerProgress];
