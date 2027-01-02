// SPDX-License-Identifier: AGPL-3.0-only
// Wave J1 (#13108): Outbound Ad Conversions API Feedback Loop commands and queries.
// - Destination configuration (Meta CAPI, Google Offline, TikTok Events) with sealed API tokens
//   stored exclusively in definer-only `ludy_ads.conversion_destination_secret`.
// - Idempotent conversion enqueueing (`ON CONFLICT DO NOTHING`) gated by explicit VN PDPL
//   marketing/analytics consent (`ludy_ads.party_conversion_consent.consent_status = 'granted'`).
// - SHA-256 hashed normalized E.164 phone + lowercase email, decimal-string money via decimal.js,
//   zero raw PII in read views or MCP outputs, and zero direct cross-module SQL (uses
//   `ctx.query('crm.attribution.conversion_context')` for click IDs and booking party lookups).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ADS_CONVERSION_DESTINATIONS_MAX,
  plainLine,
  zAdsConversionConsentSetInput,
  zAdsConversionDeliveryRecordInput,
  zAdsConversionDestinationApplyActionInput,
  zAdsConversionDestinationDeleteInput,
  zAdsConversionDestinationSaveCommandInput,
  zAdsConversionEnqueueFromEventInput,
  zAdsConversionEventLogListInput,
  zAdsConversionHealthInput,
  zAdsConversionRetryInput,
  zAdsConversionSendTestInput,
  zId,
  type AdsConversionClickIdKind,
  type AdsConversionConsentSource,
  type AdsConversionConsentStatus,
  type AdsConversionConsentView,
  type AdsConversionDestinationHealth,
  type AdsConversionDestinationView,
  type AdsConversionEventLogView,
  type AdsConversionEventName,
  type AdsConversionEventStatus,
  type AdsConversionHealthSummary,
  type AdsConversionPlatform,
  type AdsConversionSourceType,
  type AdsConversionTransportMode,
} from '@ludy/kernel-contract';
import { Decimal } from 'decimal.js';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  computeConversionEventId,
  computeEmqScorePct,
  computePercentString,
  hashEmailForCapi,
  hashPhoneForCapi,
  sanitizeVendorResponseSummary,
  sha256Hex,
} from './conversions-adapters.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

function requireDirectHumanAdmin(ctx: Pick<CommandContext, 'actor' | 'role'>): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên thao tác trực tiếp mới thực hiện được');
  }
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình được Conversion API');
  }
  return ctx.actor.userId;
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

function mapDestination(row: {
  id: string;
  ad_account_id: string | null;
  platform: string;
  label: string;
  pixel_or_dataset_id: string;
  conversion_action_id: string | null;
  test_mode: boolean;
  test_event_code: string | null;
  enabled: boolean;
  trigger_sales_order_paid: boolean;
  trigger_deal_won: boolean;
  trigger_booking_scheduled: boolean;
  has_secret: boolean;
  masked_token_suffix: string | null;
  consecutive_failures: number;
  last_sent_at: Date | string | null;
  last_error_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): AdsConversionDestinationView {
  return {
    id: row.id,
    adAccountId: row.ad_account_id,
    platform: row.platform as AdsConversionPlatform,
    label: plainLine(row.label, 80),
    pixelOrDatasetId: row.pixel_or_dataset_id,
    conversionActionId: row.conversion_action_id,
    testMode: row.test_mode,
    testEventCode: row.test_event_code,
    enabled: row.enabled,
    triggerSalesOrderPaid: row.trigger_sales_order_paid,
    triggerDealWon: row.trigger_deal_won,
    triggerBookingScheduled: row.trigger_booking_scheduled,
    hasSecret: row.has_secret,
    maskedTokenSuffix: row.masked_token_suffix,
    consecutiveFailures: row.consecutive_failures,
    lastSentAt: iso(row.last_sent_at),
    lastErrorCode: row.last_error_code,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

async function loadDestinationOrThrow(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  destinationId: string,
): Promise<AdsConversionDestinationView> {
  const row = await ctx.trx
    .selectFrom('ludy_ads.conversion_destination')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', destinationId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('CONVERSION_DESTINATION_NOT_FOUND', 404, 'Không tìm thấy đích Conversion API này');
  }
  return mapDestination(row);
}

// Creates or updates an outbound Conversion API destination (Meta CAPI, Google Offline, TikTok Events).
// When sealed secret bytes are provided (sealed by the kernel RPC layer via CredentialBroker), stores them
// exclusively through the definer-only `ludy_ads.conversion_destination_secret_put` function.
export const adsConversionDestinationSave = defineCommand({
  name: 'ads.conversion.destination_save',
  input: zAdsConversionDestinationSaveCommandInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<AdsConversionDestinationView> => {
    const userId = requireDirectHumanAdmin(ctx);
    const label = plainLine(input.label, 80);
    if (label.length === 0) {
      throw new DomainError('INVALID_LABEL', 422, 'Tên đích Conversion API không được để trống');
    }

    if (input.adAccountId) {
      const acc = await ctx.trx
        .selectFrom('ludy_ads.ad_account')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.adAccountId)
        .executeTakeFirst();
      if (!acc) {
        throw new DomainError('ADS_ACCOUNT_NOT_FOUND', 404, 'Không tìm thấy tài khoản quảng cáo để liên kết');
      }
    }

    const hasNewSecret = Boolean(input.secretKeyId && input.secretEnvelopeBase64);
    if (hasNewSecret && input.clearSecret) {
      throw new DomainError('CONFLICTING_SECRET_ACTION', 422, 'Không thể vừa lưu vừa xóa mã truy cập cùng lúc');
    }

    const existing = input.destinationId
      ? await ctx.trx
          .selectFrom('ludy_ads.conversion_destination')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.destinationId)
          .forUpdate()
          .executeTakeFirst()
      : undefined;

    if (input.requireExisting && !existing) {
      throw new DomainError('CONVERSION_DESTINATION_NOT_FOUND', 404, 'Không tìm thấy đích Conversion API này');
    }

    if (existing && existing.platform !== input.platform) {
      throw new DomainError(
        'PLATFORM_IMMUTABLE',
        409,
        'Không thể đổi nền tảng sau khi đã tạo đích Conversion API; hãy tạo đích mới',
      );
    }

    const nextConversionActionId =
      input.conversionActionId === undefined ? (existing?.conversion_action_id ?? null) : input.conversionActionId;

    if (input.platform === 'google_offline') {
      const stripped = input.pixelOrDatasetId.replace(/-/g, '');
      if (!/^\d{7,15}$/.test(stripped)) {
        throw new DomainError(
          'INVALID_CUSTOMER_ID',
          422,
          'Google Customer ID phải gồm 7 đến 15 chữ số (có thể kèm dấu gạch ngang)',
        );
      }
      if (!nextConversionActionId || nextConversionActionId.trim() === '') {
        throw new DomainError(
          'INVALID_CONVERSION_ACTION_ID',
          422,
          'Cần nhập Google Conversion Action ID cho đích Google Offline',
        );
      }
    }

    const nextHasSecret = existing
      ? hasNewSecret
        ? true
        : input.clearSecret
          ? false
          : existing.has_secret
      : hasNewSecret;
    const nextTestEventCode =
      input.testEventCode === undefined ? (existing?.test_event_code ?? null) : input.testEventCode;

    if (input.platform === 'google_offline' && (nextHasSecret || !input.testMode)) {
      throw new DomainError(
        'GOOGLE_OFFLINE_OAUTH_REQUIRED',
        422,
        'Google Offline Conversions cần OAuth refresh token và developer token nên hiện chỉ hỗ trợ chế độ thử nghiệm stub cục bộ',
      );
    }

    if (!input.testMode && !nextHasSecret) {
      throw new DomainError(
        'SECRET_REQUIRED_FOR_LIVE',
        422,
        'Chế độ chạy thật cần có mã truy cập API; hãy bật chế độ thử nghiệm để dùng stub nội bộ',
      );
    }
    if (
      input.testMode &&
      nextHasSecret &&
      (input.platform === 'meta_capi' || input.platform === 'tiktok_events') &&
      (!nextTestEventCode || nextTestEventCode.trim() === '')
    ) {
      throw new DomainError(
        'TEST_EVENT_CODE_REQUIRED',
        422,
        'Cần nhập mã Test Event Code khi bật chế độ thử nghiệm có mã truy cập cho Meta/TikTok',
      );
    }

    let destinationId: string;
    try {
      if (existing) {
        destinationId = existing.id;
        const nextMaskedSuffix = hasNewSecret
          ? (input.maskedTokenSuffix ?? null)
          : input.clearSecret
            ? null
            : existing.masked_token_suffix;

        await ctx.trx
          .updateTable('ludy_ads.conversion_destination')
          .set({
            ad_account_id: input.adAccountId === undefined ? existing.ad_account_id : input.adAccountId,
            label,
            pixel_or_dataset_id: input.pixelOrDatasetId,
            conversion_action_id:
              input.conversionActionId === undefined ? existing.conversion_action_id : input.conversionActionId,
            test_mode: input.testMode,
            test_event_code: nextTestEventCode,
            enabled: input.enabled,
            trigger_sales_order_paid: input.triggerSalesOrderPaid,
            trigger_deal_won: input.triggerDealWon,
            trigger_booking_scheduled: input.triggerBookingScheduled,
            has_secret: nextHasSecret,
            masked_token_suffix: nextMaskedSuffix,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', destinationId)
          .execute();
      } else {
        const countRow = await ctx.trx
          .selectFrom('ludy_ads.conversion_destination')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        if (Number(countRow?.n ?? 0) >= ADS_CONVERSION_DESTINATIONS_MAX) {
          throw new DomainError(
            'CONVERSION_DESTINATION_LIMIT',
            422,
            `Mỗi tổ chức chỉ tạo được tối đa ${ADS_CONVERSION_DESTINATIONS_MAX} đích Conversion API`,
          );
        }
        destinationId = input.destinationId ?? randomUUID();
        await ctx.trx
          .insertInto('ludy_ads.conversion_destination')
          .values({
            org_id: ctx.orgId,
            id: destinationId,
            ad_account_id: input.adAccountId ?? null,
            platform: input.platform,
            label,
            pixel_or_dataset_id: input.pixelOrDatasetId,
            conversion_action_id: input.conversionActionId ?? null,
            test_mode: input.testMode,
            test_event_code: nextTestEventCode,
            enabled: input.enabled,
            trigger_sales_order_paid: input.triggerSalesOrderPaid,
            trigger_deal_won: input.triggerDealWon,
            trigger_booking_scheduled: input.triggerBookingScheduled,
            has_secret: hasNewSecret,
            masked_token_suffix: hasNewSecret ? (input.maskedTokenSuffix ?? null) : null,
            consecutive_failures: 0,
            created_by: userId,
            updated_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
      }
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw new DomainError(
          'CONVERSION_DESTINATION_DUPLICATE',
          409,
          'Đích Conversion API cho nền tảng và Pixel/Dataset ID này đã tồn tại',
        );
      }
      throw error;
    }

    if (hasNewSecret && input.secretKeyId && input.secretEnvelopeBase64) {
      const envelopeBuf = Buffer.from(input.secretEnvelopeBase64, 'base64');
      if (envelopeBuf.length === 0 || envelopeBuf.length > 8192) {
        throw new DomainError('INVALID_SECRET_ENVELOPE', 422, 'Gói mã hóa mã truy cập không hợp lệ');
      }
      await sql`SELECT ludy_ads.conversion_destination_secret_put(${destinationId}::uuid, ${input.secretKeyId}, ${envelopeBuf}::bytea)`.execute(
        ctx.trx,
      );
    } else if (input.clearSecret) {
      await sql`SELECT ludy_ads.conversion_destination_secret_drop(${destinationId}::uuid)`.execute(ctx.trx);
    }

    const view = await loadDestinationOrThrow(ctx, destinationId);
    ctx.audit({
      destinationId: view.id,
      platform: view.platform,
      enabled: view.enabled,
      testMode: view.testMode,
      hasSecret: view.hasSecret,
      updated: Boolean(existing),
    });
    return view;
  },
});

export const adsConversionDestinationDelete = defineCommand({
  name: 'ads.conversion.destination_delete',
  input: zAdsConversionDestinationDeleteInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'ads.conversion_destination', id: input.destinationId }),
  handler: async (ctx, input): Promise<{ destinationId: string; deleted: true }> => {
    requireDirectHumanAdmin(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .select(['id', 'platform'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.destinationId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('CONVERSION_DESTINATION_NOT_FOUND', 404, 'Không tìm thấy đích Conversion API này');
    }
    await sql`SELECT ludy_ads.conversion_destination_secret_drop(${existing.id}::uuid)`.execute(ctx.trx);
    await ctx.trx
      .deleteFrom('ludy_ads.conversion_destination')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    ctx.audit({ destinationId: existing.id, platform: existing.platform, deleted: true });
    return { destinationId: existing.id, deleted: true };
  },
});

// Applies an operational action (pause, resume, or update milestone triggers) on a conversion destination.
// Called directly by owners/admins or via Uy's R2 proposal-only twin (`ads.conversion.destination_action_approved`).
export const adsConversionDestinationApplyAction = defineCommand({
  name: 'ads.conversion.destination_apply_action',
  input: zAdsConversionDestinationApplyActionInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'ads.conversion_destination', id: input.destinationId }),
  handler: async (ctx, input): Promise<AdsConversionDestinationView> => {
    const userId = requireDirectHumanAdmin(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.destinationId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('CONVERSION_DESTINATION_NOT_FOUND', 404, 'Không tìm thấy đích Conversion API này');
    }

    const patch: {
      enabled?: boolean;
      trigger_sales_order_paid?: boolean;
      trigger_deal_won?: boolean;
      trigger_booking_scheduled?: boolean;
      updated_by: string;
      updated_at: Date;
    } = {
      updated_by: userId,
      updated_at: ctx.now,
    };

    if (input.action === 'pause') {
      patch.enabled = false;
    } else if (input.action === 'resume') {
      patch.enabled = true;
    } else {
      if (
        input.triggerSalesOrderPaid === undefined &&
        input.triggerDealWon === undefined &&
        input.triggerBookingScheduled === undefined
      ) {
        throw new DomainError('CONVERSION_ACTION_EMPTY', 422, 'Cần chọn ít nhất một sự kiện kích hoạt để cập nhật');
      }
      if (input.triggerSalesOrderPaid !== undefined) patch.trigger_sales_order_paid = input.triggerSalesOrderPaid;
      if (input.triggerDealWon !== undefined) patch.trigger_deal_won = input.triggerDealWon;
      if (input.triggerBookingScheduled !== undefined) {
        patch.trigger_booking_scheduled = input.triggerBookingScheduled;
      }
    }

    await ctx.trx
      .updateTable('ludy_ads.conversion_destination')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const view = await loadDestinationOrThrow(ctx, existing.id);
    ctx.audit({
      destinationId: view.id,
      action: input.action,
      enabled: view.enabled,
      triggerSalesOrderPaid: view.triggerSalesOrderPaid,
      triggerDealWon: view.triggerDealWon,
      triggerBookingScheduled: view.triggerBookingScheduled,
    });
    return view;
  },
});

// Grants or revokes VN PDPL marketing/analytics ad-conversion consent for a CRM party.
// Resolves every party id connected to `partyId` through `duplicate_of` (multi-hop keeper and duplicates)
// so PDPL consent revocation and erasure apply uniformly across merged contact clusters.
async function resolvePartyClusterIds(trx: CommandContext['trx'], orgId: string, partyId: string): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    WITH RECURSIVE cluster(id) AS (
      SELECT p.id
        FROM ludy_kernel.party p
       WHERE p.org_id = ${orgId}::uuid
         AND p.id = ${partyId}::uuid
      UNION
      SELECT n.id
        FROM cluster c
        JOIN ludy_kernel.party p
          ON p.org_id = ${orgId}::uuid
         AND (p.id = c.id OR p.duplicate_of = c.id)
       CROSS JOIN LATERAL (VALUES (p.id), (p.duplicate_of)) AS n(id)
       WHERE n.id IS NOT NULL
    )
    SELECT id FROM cluster
  `.execute(trx);
  return rows.map((r) => r.id);
}

interface ClusterConsentState {
  clusterIds: string[];
  anyErased: boolean;
  anyRevoked: boolean;
  anyGranted: boolean;
  effectiveStatus: AdsConversionConsentStatus | null;
  latestRevokedRow: {
    consent_source: string;
    granted_at: Date | string | null;
    revoked_at: Date | string | null;
    updated_at: Date | string;
  } | null;
  latestGrantedRow: {
    consent_source: string;
    granted_at: Date | string | null;
    revoked_at: Date | string | null;
    updated_at: Date | string;
  } | null;
}

async function loadPartyClusterConsent(
  trx: CommandContext['trx'],
  orgId: string,
  partyId: string,
): Promise<ClusterConsentState> {
  const clusterIds = await resolvePartyClusterIds(trx, orgId, partyId);
  if (clusterIds.length === 0) {
    return {
      clusterIds: [],
      anyErased: true,
      anyRevoked: false,
      anyGranted: false,
      effectiveStatus: null,
      latestRevokedRow: null,
      latestGrantedRow: null,
    };
  }
  const [parties, consents] = await Promise.all([
    trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'erased_at'])
      .where('org_id', '=', orgId)
      .where('id', 'in', clusterIds)
      .execute(),
    trx
      .selectFrom('ludy_ads.party_conversion_consent')
      .select(['party_id', 'consent_status', 'consent_source', 'granted_at', 'revoked_at', 'updated_at'])
      .where('org_id', '=', orgId)
      .where('party_id', 'in', clusterIds)
      .orderBy('updated_at', 'desc')
      .execute(),
  ]);
  const anyErased = parties.length === 0 || parties.some((p) => p.erased_at !== null);
  const latestRevokedRow = consents.find((c) => c.consent_status === 'revoked') ?? null;
  const latestGrantedRow = consents.find((c) => c.consent_status === 'granted') ?? null;
  const anyRevoked = latestRevokedRow !== null;
  const anyGranted = latestGrantedRow !== null;
  const effectiveStatus: AdsConversionConsentStatus | null = anyRevoked
    ? 'revoked'
    : anyGranted
      ? 'granted'
      : null;
  return {
    clusterIds,
    anyErased,
    anyRevoked,
    anyGranted,
    effectiveStatus,
    latestRevokedRow,
    latestGrantedRow,
  };
}

// Revoking consent immediately scrubs hashes/click IDs from any unsent queued or failed conversion events
// across the entire duplicate-merged contact cluster.
export const adsConversionConsentSet = defineCommand({
  name: 'ads.conversion.consent_set',
  input: zAdsConversionConsentSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<AdsConversionConsentView> => {
    const cluster = await loadPartyClusterConsent(ctx.trx, ctx.orgId, input.partyId);
    if (cluster.clusterIds.length === 0) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }
    if (cluster.anyErased && input.consentStatus === 'granted') {
      throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã được xóa theo PDPL nên không thể bật đồng ý chia sẻ quảng cáo');
    }

    const recordedBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const grantedAt = input.consentStatus === 'granted' ? ctx.now : null;
    const revokedAt = input.consentStatus === 'revoked' ? ctx.now : null;

    // Apply consent state across the full merged cluster so revoking on a keeper immediately revokes
    // duplicates (and an explicit re-grant clears prior cluster revocations when not erased).
    for (const targetPartyId of cluster.clusterIds) {
      await sql`
        INSERT INTO ludy_ads.party_conversion_consent (
          org_id, party_id, consent_status, consent_source, recorded_by,
          granted_at, revoked_at, created_at, updated_at
        )
        VALUES (
          ${ctx.orgId}::uuid, ${targetPartyId}::uuid, ${input.consentStatus}, ${input.consentSource},
          ${recordedBy}::uuid, ${grantedAt}, ${revokedAt}, ${ctx.now}, ${ctx.now}
        )
        ON CONFLICT (org_id, party_id)
        DO UPDATE SET
          consent_status = EXCLUDED.consent_status,
          consent_source = EXCLUDED.consent_source,
          recorded_by = EXCLUDED.recorded_by,
          granted_at = CASE WHEN EXCLUDED.consent_status = 'granted' THEN EXCLUDED.granted_at ELSE ludy_ads.party_conversion_consent.granted_at END,
          revoked_at = CASE WHEN EXCLUDED.consent_status = 'revoked' THEN EXCLUDED.revoked_at ELSE NULL END,
          updated_at = EXCLUDED.updated_at
      `.execute(ctx.trx);
    }

    if (input.consentStatus === 'revoked') {
      await ctx.trx
        .updateTable('ludy_ads.conversion_event_log')
        .set({
          status: 'skipped_no_consent',
          email_sha256: null,
          phone_sha256: null,
          click_id: null,
          click_id_kind: null,
          has_email_hash: false,
          has_phone_hash: false,
          has_click_id: false,
          next_attempt_at: null,
          last_error_code: 'CONSENT_REVOKED',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('party_id', 'in', cluster.clusterIds)
        .where('status', 'in', ['queued', 'failed'])
        .execute();
    }

    const row = await ctx.trx
      .selectFrom('ludy_ads.party_conversion_consent')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', input.partyId)
      .executeTakeFirstOrThrow();

    ctx.audit({
      partyId: input.partyId,
      consentStatus: input.consentStatus,
      consentSource: input.consentSource,
    });

    return {
      partyId: row.party_id,
      consentStatus: row.consent_status as AdsConversionConsentStatus,
      consentSource: row.consent_source as AdsConversionConsentSource,
      grantedAt: iso(row.granted_at),
      revokedAt: iso(row.revoked_at),
      updatedAt: iso(row.updated_at),
    };
  },
});

interface CrmConversionContextPayload {
  partyId: string | null;
  clickId: string | null;
  clickIdKind: AdsConversionClickIdKind | null;
  clicksByKind?: Partial<Record<AdsConversionClickIdKind, { clickId: string; touchedAtIso: string | null }>>;
  bookingPartyUnverified?: boolean;
}

function clickIdKindForPlatform(platform: AdsConversionPlatform): AdsConversionClickIdKind {
  switch (platform) {
    case 'meta_capi':
      return 'fbclid';
    case 'google_offline':
      return 'gclid';
    case 'tiktok_events':
      return 'ttclid';
  }
}

function eventNameForSource(sourceType: 'sales_order' | 'deal' | 'booking'): AdsConversionEventName {
  if (sourceType === 'sales_order') return 'Purchase';
  if (sourceType === 'booking') return 'Schedule';
  // Won deals are always sent as non-purchase Lead milestones so revenue is counted solely
  // by `crm.sales_order.paid` (prevents double-counting Purchase revenue regardless of order timing).
  return 'Lead';
}

// System command invoked by `ads-conversion-enqueue` worker (zero network egress).
// Enqueues one deduplicated conversion event per matching enabled destination, strictly gated on VN PDPL consent.
export const adsConversionEnqueueFromEvent = defineCommand({
  name: 'ads.conversion.enqueue_from_event',
  input: zAdsConversionEnqueueFromEventInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (
    ctx,
    input,
  ): Promise<{ enqueued: number; skippedNoConsent: number; deduplicated: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới chạy được lệnh này');
    }

    let destinationsQuery = ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .select(['id', 'platform', 'test_mode', 'has_secret'])
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true);

    if (input.sourceType === 'sales_order') {
      destinationsQuery = destinationsQuery.where('trigger_sales_order_paid', '=', true);
    } else if (input.sourceType === 'deal') {
      destinationsQuery = destinationsQuery.where('trigger_deal_won', '=', true);
    } else {
      destinationsQuery = destinationsQuery.where('trigger_booking_scheduled', '=', true);
    }

    const destinations = await destinationsQuery.orderBy('created_at', 'asc').execute();
    if (destinations.length === 0) {
      return { enqueued: 0, skippedNoConsent: 0, deduplicated: 0 };
    }

    let resolvedPartyId: string | null = input.partyId;
    let fallbackClickId: string | null = null;
    let fallbackClickIdKind: AdsConversionClickIdKind | null = null;
    let clicksByKind: Partial<Record<AdsConversionClickIdKind, { clickId: string; touchedAtIso: string | null }>> = {};

    if (ctx.installed('crm')) {
      try {
        const crmCtx = await ctx.query<CrmConversionContextPayload>('crm.attribution.conversion_context', {
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          partyId: input.partyId,
        });
        if (crmCtx.status === 'ok') {
          // Reject unverified public bookings matched to an existing contact by unsigned email (#13108).
          if (input.sourceType === 'booking' && crmCtx.value.bookingPartyUnverified) {
            return { enqueued: 0, skippedNoConsent: 0, deduplicated: 0 };
          }
          resolvedPartyId = crmCtx.value.partyId ?? resolvedPartyId;
          fallbackClickId = crmCtx.value.clickId;
          fallbackClickIdKind = crmCtx.value.clickIdKind;
          clicksByKind = crmCtx.value.clicksByKind ?? {};
        }
      } catch (error) {
        if (!(error instanceof DomainError && (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED'))) {
          throw error;
        }
      }
    }

    let consentGranted = false;
    let emailSha256: string | null = null;
    let partyPhoneRaw: string | null = null;

    if (resolvedPartyId) {
      const [party, cluster] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'email', 'phone', 'erased_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', resolvedPartyId)
          .executeTakeFirst(),
        loadPartyClusterConsent(ctx.trx, ctx.orgId, resolvedPartyId),
      ]);

      if (party && !cluster.anyErased && !cluster.anyRevoked && cluster.anyGranted) {
        consentGranted = true;
        emailSha256 = hashEmailForCapi(party.email);
        partyPhoneRaw = party.phone;
      }
    }

    const eventTime = input.eventTime ? new Date(input.eventTime) : ctx.now;
    const validEventTime = Number.isNaN(eventTime.getTime()) ? ctx.now : eventTime;
    const safeAmount =
      input.sourceType === 'deal' ? '0.0000' : new Decimal(input.valueAmount).toDecimalPlaces(4).toFixed(4);
    const eventName = eventNameForSource(input.sourceType);

    let enqueued = 0;
    let skippedNoConsent = 0;
    let deduplicated = 0;

    for (const dest of destinations) {
      const platform = dest.platform as AdsConversionPlatform;
      const expectedClickKind = clickIdKindForPlatform(platform);
      const matchedClickId =
        clicksByKind[expectedClickKind]?.clickId ??
        (fallbackClickIdKind === expectedClickKind ? fallbackClickId : null);
      const matchedClickKind: AdsConversionClickIdKind | null = matchedClickId ? expectedClickKind : null;
      const phoneSha256 = consentGranted ? hashPhoneForCapi(partyPhoneRaw, platform) : null;
      const eventId = computeConversionEventId(ctx.orgId, dest.id, input.sourceType, input.sourceId);
      const transportMode: AdsConversionTransportMode =
        dest.test_mode && !dest.has_secret ? 'stub' : dest.test_mode ? 'test_event' : 'live';
      const status: AdsConversionEventStatus = consentGranted ? 'queued' : 'skipped_no_consent';

      const inserted = await ctx.trx
        .insertInto('ludy_ads.conversion_event_log')
        .values({
          org_id: ctx.orgId,
          destination_id: dest.id,
          source_type: input.sourceType,
          source_id: input.sourceId,
          party_id: resolvedPartyId,
          event_id: eventId,
          event_name: eventName,
          event_time: validEventTime,
          value_amount: safeAmount,
          currency: input.currency,
          email_sha256: consentGranted ? emailSha256 : null,
          phone_sha256: consentGranted ? phoneSha256 : null,
          click_id: consentGranted ? matchedClickId : null,
          click_id_kind: consentGranted ? matchedClickKind : null,
          has_email_hash: consentGranted && emailSha256 !== null,
          has_phone_hash: consentGranted && phoneSha256 !== null,
          has_click_id: consentGranted && matchedClickId !== null,
          status,
          transport_mode: transportMode,
          attempt_count: 0,
          next_attempt_at: consentGranted ? ctx.now : null,
          last_error_code: consentGranted ? null : 'NO_PDPL_CONSENT',
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'destination_id', 'source_type', 'source_id']).doNothing())
        .returning(['id'])
        .executeTakeFirst();

      if (!inserted) {
        deduplicated += 1;
      } else if (consentGranted) {
        enqueued += 1;
      } else {
        skippedNoConsent += 1;
      }
    }

    ctx.audit({
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      enqueued,
      skippedNoConsent,
      deduplicated,
    });
    return { enqueued, skippedNoConsent, deduplicated };
  },
});

// Sends one synthetic test event (zero customer PII) for a destination and emits `ads.conversion.delivery_requested`.
// Marked R2 external so outbox delivery to `ads-conversion-deliver` satisfies egress invariants.
export const adsConversionSendTest = defineCommand({
  name: 'ads.conversion.send_test',
  input: zAdsConversionSendTestInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'ads.conversion_destination', id: input.destinationId }),
  handler: async (ctx, input): Promise<{ eventLogId: string; eventId: string; status: AdsConversionEventStatus }> => {
    requireDirectHumanAdmin(ctx);
    const dest = await ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .select(['id', 'platform', 'test_mode', 'test_event_code', 'has_secret'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.destinationId)
      .executeTakeFirst();
    if (!dest) {
      throw new DomainError('CONVERSION_DESTINATION_NOT_FOUND', 404, 'Không tìm thấy đích Conversion API này');
    }
    if (!dest.test_mode) {
      throw new DomainError(
        'TEST_EVENT_REQUIRES_TEST_MODE',
        409,
        'Hãy bật chế độ thử nghiệm trên đích này trước khi gửi sự kiện kiểm thử để tránh làm nhiễu dữ liệu chạy thật',
      );
    }
    if (
      dest.has_secret &&
      (dest.platform === 'meta_capi' || dest.platform === 'tiktok_events') &&
      (!dest.test_event_code || dest.test_event_code.trim() === '')
    ) {
      throw new DomainError(
        'TEST_EVENT_CODE_REQUIRED',
        422,
        'Cần nhập mã Test Event Code trước khi gửi sự kiện kiểm thử qua API thật',
      );
    }

    const sourceId = randomUUID();
    const eventId = computeConversionEventId(ctx.orgId, dest.id, 'test_event', sourceId);
    const transportMode: AdsConversionTransportMode = !dest.has_secret ? 'stub' : 'test_event';
    const safeAmount = new Decimal(input.valueAmount).toDecimalPlaces(4).toFixed(4);
    const platform = dest.platform as AdsConversionPlatform;

    const inserted = await ctx.trx
      .insertInto('ludy_ads.conversion_event_log')
      .values({
        org_id: ctx.orgId,
        destination_id: dest.id,
        source_type: 'test_event',
        source_id: sourceId,
        party_id: null,
        event_id: eventId,
        event_name: 'Purchase',
        event_time: ctx.now,
        value_amount: safeAmount,
        currency: input.currency,
        email_sha256: sha256Hex('test-event@ludy.invalid'),
        phone_sha256: hashPhoneForCapi('+84900000000', platform),
        click_id: null,
        click_id_kind: null,
        has_email_hash: true,
        has_phone_hash: true,
        has_click_id: false,
        status: 'queued',
        transport_mode: transportMode,
        attempt_count: 0,
        next_attempt_at: ctx.now,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    await ctx.emit('ads.conversion.delivery_requested', {
      event_log_id: inserted.id,
      destination_id: dest.id,
    });
    ctx.audit({
      destinationId: dest.id,
      eventLogId: inserted.id,
      transportMode,
      sourceType: 'test_event',
    });
    return { eventLogId: inserted.id, eventId, status: 'queued' };
  },
});

// Retries a failed conversion event (never retries a `skipped_no_consent` row).
export const adsConversionRetry = defineCommand({
  name: 'ads.conversion.retry',
  input: zAdsConversionRetryInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<{ eventLogId: string; status: AdsConversionEventStatus }> => {
    requireDirectHumanAdmin(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_ads.conversion_event_log')
      .select(['id', 'destination_id', 'source_type', 'party_id', 'status', 'transport_mode'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventLogId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('CONVERSION_EVENT_NOT_FOUND', 404, 'Không tìm thấy sự kiện chuyển đổi này');
    }
    if (row.status === 'skipped_no_consent') {
      throw new DomainError('CONVERSION_NO_CONSENT', 409, 'Sự kiện bị chặn vì thiếu đồng ý PDPL nên không thể gửi lại');
    }
    if (row.status === 'sent') {
      throw new DomainError('CONVERSION_ALREADY_SENT', 409, 'Sự kiện này đã được gửi thành công trước đó');
    }
    const dest = await ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .select(['enabled', 'test_mode'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.destination_id)
      .executeTakeFirst();
    if (row.source_type === 'test_event' || row.transport_mode !== 'live') {
      if (!dest || !dest.test_mode) {
        throw new DomainError(
          'TEST_EVENT_REQUIRES_TEST_MODE',
          409,
          'Chỉ có thể gửi lại sự kiện thử nghiệm khi đích đang ở chế độ thử nghiệm',
        );
      }
    }
    if (row.source_type !== 'test_event' && row.transport_mode === 'live' && dest?.test_mode) {
      throw new DomainError(
        'LIVE_EVENT_REQUIRES_LIVE_MODE',
        409,
        'Chỉ có thể gửi lại sự kiện thật khi đích đang ở chế độ chạy thật',
      );
    }
    if (row.source_type !== 'test_event') {
      if (!dest || !dest.enabled) {
        throw new DomainError(
          'CONVERSION_DESTINATION_PAUSED',
          409,
          'Đích chuyển đổi đang tạm dừng; hãy bật lại trước khi gửi lại sự kiện',
        );
      }
      if (!row.party_id) {
        throw new DomainError('CONVERSION_NO_CONSENT', 409, 'Sự kiện thiếu liên hệ có đồng ý PDPL nên không thể gửi lại');
      }
      const cluster = await loadPartyClusterConsent(ctx.trx, ctx.orgId, row.party_id);
      if (cluster.anyErased || cluster.anyRevoked || !cluster.anyGranted) {
        throw new DomainError(
          'CONVERSION_NO_CONSENT',
          409,
          'Liên hệ đã thu hồi đồng ý PDPL hoặc đã xóa dữ liệu nên không thể gửi lại sự kiện này',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_ads.conversion_event_log')
      .set({
        status: 'queued',
        next_attempt_at: ctx.now,
        last_error_code: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await ctx.emit('ads.conversion.delivery_requested', {
      event_log_id: row.id,
      destination_id: row.destination_id,
    });
    ctx.audit({ eventLogId: row.id, destinationId: row.destination_id, retried: true });
    return { eventLogId: row.id, status: 'queued' };
  },
});

// System command called by the `ads-conversion-deliver` worker to record delivery outcome and backoff.
export const adsConversionDeliveryRecord = defineCommand({
  name: 'ads.conversion.delivery_record',
  input: zAdsConversionDeliveryRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới ghi nhận được kết quả gửi');
    }

    const row = await ctx.trx
      .selectFrom('ludy_ads.conversion_event_log')
      .select(['id', 'destination_id', 'status', 'attempt_count', 'transport_mode'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventLogId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status === 'sent' || row.status === 'skipped_no_consent') {
      return { recorded: false };
    }

    const nextAttempts = input.outcome === 'skipped_no_consent' ? row.attempt_count : row.attempt_count + 1;
    const safeSummary = sanitizeVendorResponseSummary(input.responseSummary ?? null);
    const nextStatus: AdsConversionEventStatus =
      input.outcome === 'sent'
        ? 'sent'
        : input.outcome === 'retry'
          ? 'queued'
          : input.outcome === 'skipped_no_consent'
            ? 'skipped_no_consent'
            : 'failed';
    const nextAttemptAt =
      input.outcome === 'retry' && input.nextAttemptAt ? new Date(input.nextAttemptAt) : null;

    await ctx.trx
      .updateTable('ludy_ads.conversion_event_log')
      .set({
        status: nextStatus,
        // Only record the attempt's transport_mode on a completed send; retries/failures/skips
        // preserve the queued transport_mode so toggling testMode temporarily to debug never
        // permanently demotes a live-queued order into test_event/stub mode.
        ...(input.outcome === 'sent' ? { transport_mode: input.transportMode } : {}),
        attempt_count: nextAttempts,
        next_attempt_at: nextAttemptAt,
        sent_at: input.outcome === 'sent' ? ctx.now : null,
        response_status: input.responseStatus ?? null,
        response_summary: safeSummary,
        last_error_code:
          input.outcome === 'sent'
            ? null
            : input.outcome === 'skipped_no_consent'
              ? (input.errorCode ?? 'CONSENT_REVOKED')
              : (input.errorCode ?? 'DELIVERY_FAILED'),
        ...(input.outcome === 'sent'
          ? {
              // Scrub raw hashes and click IDs immediately after delivery; boolean has_* flags preserve EMQ analytics.
              email_sha256: null,
              phone_sha256: null,
              click_id: null,
              click_id_kind: null,
            }
          : input.outcome === 'skipped_no_consent'
            ? {
                email_sha256: null,
                phone_sha256: null,
                click_id: null,
                click_id_kind: null,
                has_email_hash: false,
                has_phone_hash: false,
                has_click_id: false,
              }
            : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    const dest = await ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .select(['test_mode'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.destination_id)
      .executeTakeFirst();
    // Do not let mode-mismatched rows (leftover non-live rows on a live destination, or live-queued
    // rows blocked while a destination is in test mode) reset or inflate destination health counters.
    const updateDestHealth =
      !dest ||
      (dest.test_mode
        ? row.transport_mode !== 'live' && input.transportMode !== 'live'
        : input.transportMode === 'live');

    if (updateDestHealth && input.outcome === 'sent') {
      await ctx.trx
        .updateTable('ludy_ads.conversion_destination')
        .set({
          consecutive_failures: 0,
          last_sent_at: ctx.now,
          last_error_code: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.destination_id)
        .execute();
    } else if (updateDestHealth && input.outcome !== 'skipped_no_consent') {
      await ctx.trx
        .updateTable('ludy_ads.conversion_destination')
        .set({
          consecutive_failures: sql`consecutive_failures + 1`,
          last_error_code: input.errorCode ?? 'DELIVERY_FAILED',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.destination_id)
        .execute();
    }

    ctx.audit({
      eventLogId: row.id,
      destinationId: row.destination_id,
      outcome: input.outcome,
      transportMode: input.transportMode,
      attemptCount: nextAttempts,
      responseStatus: input.responseStatus ?? null,
    });
    return { recorded: true };
  },
});

export const adsConversionDestinations = defineQuery({
  name: 'ads.conversion.destinations',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<AdsConversionDestinationView[]> => {
    const rows = await ctx.trx
      .selectFrom('ludy_ads.conversion_destination')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(ADS_CONVERSION_DESTINATIONS_MAX)
      .execute();
    return rows.map(mapDestination);
  },
});

export const adsConversionEventLog = defineQuery({
  name: 'ads.conversion.event_log',
  input: zAdsConversionEventLogListInput,
  access: ALL,
  handler: async (ctx, input): Promise<AdsConversionEventLogView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_ads.conversion_event_log as e')
      .innerJoin('ludy_ads.conversion_destination as d', (j) =>
        j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.destination_id'),
      )
      .select([
        'e.id',
        'e.destination_id',
        'd.label as destination_label',
        'd.platform',
        'e.source_type',
        'e.source_id',
        'e.event_id',
        'e.event_name',
        'e.event_time',
        'e.value_amount',
        'e.currency',
        'e.has_email_hash',
        'e.has_phone_hash',
        'e.has_click_id',
        'e.click_id_kind',
        'e.status',
        'e.transport_mode',
        'e.attempt_count',
        'e.next_attempt_at',
        'e.sent_at',
        'e.response_status',
        'e.response_summary',
        'e.last_error_code',
        'e.created_at',
      ])
      .where('e.org_id', '=', ctx.orgId);

    if (input.destinationId) {
      q = q.where('e.destination_id', '=', input.destinationId);
    }
    if (input.status) {
      q = q.where('e.status', '=', input.status);
    }

    const rows = await q
      .orderBy('e.created_at', 'desc')
      .orderBy('e.id', 'desc')
      .limit(input.limit)
      .execute();

    return rows.map((r) => ({
      id: r.id,
      destinationId: r.destination_id,
      destinationLabel: plainLine(r.destination_label, 80),
      platform: r.platform as AdsConversionPlatform,
      sourceType: r.source_type as AdsConversionSourceType,
      sourceId: r.source_id,
      eventId: r.event_id,
      eventName: r.event_name as AdsConversionEventName,
      eventTime: iso(r.event_time) ?? new Date(0).toISOString(),
      valueAmount: new Decimal(r.value_amount).toFixed(2),
      currency: r.currency,
      hasEmailHash: r.has_email_hash,
      hasPhoneHash: r.has_phone_hash,
      hasClickId: r.has_click_id,
      clickIdKind: r.click_id_kind as AdsConversionClickIdKind | null,
      status: r.status as AdsConversionEventStatus,
      transportMode: r.transport_mode as AdsConversionTransportMode,
      attemptCount: r.attempt_count,
      nextAttemptAt: iso(r.next_attempt_at),
      sentAt: iso(r.sent_at),
      responseStatus: r.response_status,
      responseSummary: r.response_summary,
      lastErrorCode: r.last_error_code,
      createdAt: iso(r.created_at) ?? new Date(0).toISOString(),
    }));
  },
});

export async function loadAdsConversionHealth(
  ctx: QueryContext,
  days: 7 | 30 | 90,
): Promise<AdsConversionHealthSummary> {
  const destinations = await ctx.trx
    .selectFrom('ludy_ads.conversion_destination')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(ADS_CONVERSION_DESTINATIONS_MAX)
    .execute();

  const { rows: statsRows } = await sql<{
    destination_id: string;
    sent_count: number;
    queued_count: number;
    failed_count: number;
    skipped_count: number;
    eligible_count: number;
    with_email_count: number;
    with_phone_count: number;
    with_click_id_count: number;
  }>`
    SELECT
      e.destination_id,
      pg_catalog.count(*) FILTER (WHERE e.status = 'sent')::int AS sent_count,
      pg_catalog.count(*) FILTER (WHERE e.status = 'queued')::int AS queued_count,
      pg_catalog.count(*) FILTER (WHERE e.status = 'failed')::int AS failed_count,
      pg_catalog.count(*) FILTER (WHERE e.status = 'skipped_no_consent')::int AS skipped_count,
      pg_catalog.count(*) FILTER (WHERE e.status <> 'skipped_no_consent')::int AS eligible_count,
      pg_catalog.count(*) FILTER (WHERE e.status <> 'skipped_no_consent' AND e.has_email_hash)::int AS with_email_count,
      pg_catalog.count(*) FILTER (WHERE e.status <> 'skipped_no_consent' AND e.has_phone_hash)::int AS with_phone_count,
      pg_catalog.count(*) FILTER (WHERE e.status <> 'skipped_no_consent' AND e.has_click_id)::int AS with_click_id_count
    FROM ludy_ads.conversion_event_log e
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int)
    GROUP BY e.destination_id
  `.execute(ctx.trx);

  const statsByDest = new Map(statsRows.map((s) => [s.destination_id, s]));

  let sentEvents = 0;
  let queuedEvents = 0;
  let failedEvents = 0;
  let skippedNoConsentEvents = 0;
  let eligibleTotal = 0;
  let withEmailTotal = 0;
  let withPhoneTotal = 0;
  let withClickIdTotal = 0;
  const alerts: string[] = [];

  const destHealth: AdsConversionDestinationHealth[] = destinations.map((d) => {
    const s = statsByDest.get(d.id);
    const sentCount = s?.sent_count ?? 0;
    const queuedCount = s?.queued_count ?? 0;
    const failedCount = s?.failed_count ?? 0;
    const skippedNoConsentCount = s?.skipped_count ?? 0;
    const eligibleCount = s?.eligible_count ?? 0;
    const withEmailCount = s?.with_email_count ?? 0;
    const withPhoneCount = s?.with_phone_count ?? 0;
    const withClickIdCount = s?.with_click_id_count ?? 0;

    sentEvents += sentCount;
    queuedEvents += queuedCount;
    failedEvents += failedCount;
    skippedNoConsentEvents += skippedNoConsentCount;
    eligibleTotal += eligibleCount;
    withEmailTotal += withEmailCount;
    withPhoneTotal += withPhoneCount;
    withClickIdTotal += withClickIdCount;

    const attempted = sentCount + failedCount;
    const deliveryRatePct = computePercentString(sentCount, attempted);
    const emailCoveragePct = computePercentString(withEmailCount, eligibleCount);
    const phoneCoveragePct = computePercentString(withPhoneCount, eligibleCount);
    const clickIdCoveragePct = computePercentString(withClickIdCount, eligibleCount);
    const emqScorePct = computeEmqScorePct({
      eligibleCount,
      withEmailCount,
      withPhoneCount,
      withClickIdCount,
    });

    const safeLabel = plainLine(d.label, 80);
    if (d.consecutive_failures >= 3) {
      alerts.push(`consecutive_failures:${safeLabel}:${d.consecutive_failures}`);
    }
    if (d.enabled && !d.has_secret && !d.test_mode) {
      alerts.push(`missing_secret:${safeLabel}`);
    }
    if (eligibleCount >= 5 && Number(emqScorePct) < 50) {
      alerts.push(`low_emq:${safeLabel}:${emqScorePct}`);
    }

    return {
      destinationId: d.id,
      label: safeLabel,
      platform: d.platform as AdsConversionPlatform,
      enabled: d.enabled,
      testMode: d.test_mode,
      hasSecret: d.has_secret,
      sentCount,
      queuedCount,
      failedCount,
      skippedNoConsentCount,
      deliveryRatePct,
      emailCoveragePct,
      phoneCoveragePct,
      clickIdCoveragePct,
      emqScorePct,
      consecutiveFailures: d.consecutive_failures,
      lastSentAt: iso(d.last_sent_at),
      lastErrorCode: d.last_error_code,
    };
  });

  const totalEvents = sentEvents + queuedEvents + failedEvents + skippedNoConsentEvents;
  const totalAttempted = sentEvents + failedEvents;

  return {
    days,
    totalDestinations: destinations.length,
    activeDestinations: destinations.filter((d) => d.enabled).length,
    totalEvents,
    sentEvents,
    queuedEvents,
    failedEvents,
    skippedNoConsentEvents,
    deliveryRatePct: computePercentString(sentEvents, totalAttempted),
    emailCoveragePct: computePercentString(withEmailTotal, eligibleTotal),
    phoneCoveragePct: computePercentString(withPhoneTotal, eligibleTotal),
    clickIdCoveragePct: computePercentString(withClickIdTotal, eligibleTotal),
    emqScorePct: computeEmqScorePct({
      eligibleCount: eligibleTotal,
      withEmailCount: withEmailTotal,
      withPhoneCount: withPhoneTotal,
      withClickIdCount: withClickIdTotal,
    }),
    destinations: destHealth,
    alerts,
  };
}

export const adsConversionHealth = defineQuery({
  name: 'ads.conversion.health',
  input: zAdsConversionHealthInput,
  access: ALL,
  handler: async (ctx, input): Promise<AdsConversionHealthSummary> => {
    return loadAdsConversionHealth(ctx, input.days);
  },
});

export interface AdsConversionHealthAdvisorSource {
  health: AdsConversionHealthSummary;
  aiPaused: boolean;
  canInvokeAi: boolean;
}

export const adsConversionHealthAdvisorSource = defineQuery({
  name: 'ads.conversion.health_advisor_source',
  input: zAdsConversionHealthInput,
  access: ALL,
  handler: async (ctx, input): Promise<AdsConversionHealthAdvisorSource> => {
    const [health, gate] = await Promise.all([
      loadAdsConversionHealth(ctx, input.days),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'ads'))
          )
        ) AS blocked
      `.execute(ctx.trx),
    ]);
    return {
      health,
      aiPaused: gate.rows[0]?.blocked === true,
      canInvokeAi: ctx.role !== 'viewer',
    };
  },
});

export const adsConversionConsentGet = defineQuery({
  name: 'ads.conversion.consent_get',
  input: z.strictObject({ partyId: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<AdsConversionConsentView> => {
    const cluster = await loadPartyClusterConsent(ctx.trx, ctx.orgId, input.partyId);
    const chosen =
      cluster.effectiveStatus === 'revoked'
        ? cluster.latestRevokedRow
        : cluster.effectiveStatus === 'granted'
          ? cluster.latestGrantedRow
          : null;
    if (!chosen || !cluster.effectiveStatus) {
      return {
        partyId: input.partyId,
        consentStatus: null,
        consentSource: null,
        grantedAt: null,
        revokedAt: null,
        updatedAt: null,
      };
    }
    return {
      partyId: input.partyId,
      consentStatus: cluster.effectiveStatus,
      consentSource: chosen.consent_source as AdsConversionConsentSource,
      grantedAt: iso(chosen.granted_at),
      revokedAt: iso(chosen.revoked_at),
      updatedAt: iso(chosen.updated_at),
    };
  },
});

export interface ConversionDeliveryLoadOutput {
  eventLogId: string;
  destinationId: string;
  sourceId: string;
  partyId: string | null;
  platform: AdsConversionPlatform;
  pixelOrDatasetId: string;
  conversionActionId: string | null;
  testMode: boolean;
  testEventCode: string | null;
  enabled: boolean;
  hasSecret: boolean;
  sourceType: AdsConversionSourceType;
  eventId: string;
  eventName: AdsConversionEventName;
  eventTimeIso: string;
  valueAmount: string;
  currency: string;
  emailSha256: string | null;
  phoneSha256: string | null;
  clickId: string | null;
  clickIdKind: AdsConversionClickIdKind | null;
  clickTouchedAtIso: string | null;
  consentActive: boolean;
  partyErased: boolean;
  status: AdsConversionEventStatus;
  transportMode: AdsConversionTransportMode;
  attemptCount: number;
  nextAttemptAtIso: string | null;
}

// System-only query used by `ads-conversion-deliver` worker to load one queued event and its destination.
export const adsConversionDeliveryLoad = defineQuery({
  name: 'ads.conversion.delivery_load',
  input: z.strictObject({ eventLogId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<ConversionDeliveryLoadOutput | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_ads.conversion_event_log as e')
      .innerJoin('ludy_ads.conversion_destination as d', (j) =>
        j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.destination_id'),
      )
      .select([
        'e.id',
        'e.destination_id',
        'e.source_id',
        'e.party_id',
        'd.platform',
        'd.pixel_or_dataset_id',
        'd.conversion_action_id',
        'd.test_mode',
        'd.test_event_code',
        'd.enabled',
        'd.has_secret',
        'e.source_type',
        'e.event_id',
        'e.event_name',
        'e.event_time',
        'e.value_amount',
        'e.currency',
        'e.email_sha256',
        'e.phone_sha256',
        'e.click_id',
        'e.click_id_kind',
        'e.status',
        'e.transport_mode',
        'e.attempt_count',
        'e.next_attempt_at',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.eventLogId)
      .executeTakeFirst();

    if (!row) return null;

    let consentActive = row.source_type === 'test_event';
    let partyErased = false;
    if (row.source_type !== 'test_event' && row.party_id) {
      const cluster = await loadPartyClusterConsent(ctx.trx, ctx.orgId, row.party_id);
      partyErased = cluster.anyErased;
      consentActive = !cluster.anyErased && !cluster.anyRevoked && cluster.anyGranted;
    }

    return {
      eventLogId: row.id,
      destinationId: row.destination_id,
      sourceId: row.source_id,
      partyId: row.party_id,
      platform: row.platform as AdsConversionPlatform,
      pixelOrDatasetId: row.pixel_or_dataset_id,
      conversionActionId: row.conversion_action_id,
      testMode: row.test_mode,
      testEventCode: row.test_event_code,
      enabled: row.enabled,
      hasSecret: row.has_secret,
      sourceType: row.source_type as AdsConversionSourceType,
      eventId: row.event_id,
      eventName: row.event_name as AdsConversionEventName,
      eventTimeIso: iso(row.event_time) ?? new Date(0).toISOString(),
      valueAmount: new Decimal(row.value_amount).toFixed(4),
      currency: row.currency,
      emailSha256: row.email_sha256,
      phoneSha256: row.phone_sha256,
      clickId: row.click_id,
      clickIdKind: row.click_id_kind as AdsConversionClickIdKind | null,
      clickTouchedAtIso: null,
      consentActive,
      partyErased,
      status: row.status as AdsConversionEventStatus,
      transportMode: row.transport_mode as AdsConversionTransportMode,
      attemptCount: row.attempt_count,
      nextAttemptAtIso: iso(row.next_attempt_at),
    };
  },
});

export const conversionCommands = [
  adsConversionDestinationSave,
  adsConversionDestinationDelete,
  adsConversionDestinationApplyAction,
  adsConversionConsentSet,
  adsConversionEnqueueFromEvent,
  adsConversionSendTest,
  adsConversionRetry,
  adsConversionDeliveryRecord,
];

export const conversionQueries = [
  adsConversionDestinations,
  adsConversionEventLog,
  adsConversionHealth,
  adsConversionHealthAdvisorSource,
  adsConversionConsentGet,
  adsConversionDeliveryLoad,
];
