// SPDX-License-Identifier: AGPL-3.0-only
// Shared transaction-scoped PostgreSQL advisory lock helper (#3447).
//
// Acquires a 64-bit transaction-level advisory lock via `pg_catalog.hashtextextended(key, 0)` on the command's
// transaction (`ctx.trx`) so concurrent writers on the same logical resource serialize cleanly and release the
// lock automatically on commit or rollback without holding session locks on pooled connections.
import { sql } from 'kysely';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';

/** Builds a canonical colon-delimited advisory lock key (`<namespace>:<part1>:<part2>...`) from non-empty segments. */
export function advisoryLockKey(namespace: string, ...parts: readonly string[]): string {
  const cleanNamespace = namespace.trim();
  if (!cleanNamespace) {
    throw new Error('advisoryLockKey requires a non-empty namespace');
  }
  for (const part of parts) {
    if (!part || !part.trim()) {
      throw new Error('advisoryLockKey requires non-empty key parts');
    }
  }
  return [cleanNamespace, ...parts.map((part) => part.trim())].join(':');
}

/** Acquires a transaction-scoped PostgreSQL advisory lock (`pg_advisory_xact_lock(hashtextextended(key, 0))`) on `trx`. */
export async function acquireAdvisoryXactLock(trx: CommandContext['trx'], key: string): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) {
    throw new Error('acquireAdvisoryXactLock requires a non-empty lock key');
  }
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${trimmed}, 0))`.execute(trx);
}

/** Acquires a transaction-scoped PostgreSQL shared advisory lock (`pg_advisory_xact_lock_shared(hashtextextended(key, 0))`) on `trx`. */
export async function acquireAdvisoryXactLockShared(trx: CommandContext['trx'], key: string): Promise<void> {
  const trimmed = key.trim();
  if (!trimmed) {
    throw new Error('acquireAdvisoryXactLockShared requires a non-empty lock key');
  }
  await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${trimmed}, 0))`.execute(trx);
}

// Global lock hierarchy for note-bound Vy runs (#4725, synchronized with packages/kernel/src/member-vy.ts):
//   (note row locks of DELETE) -> adv_lock('ludy.note_vy:<org>') -> ai_run FOR UPDATE -> member_vy_result
/** Canonical per-org lock key serializing note-bound Vy starts (shared) against note hard-delete trigger (exclusive). */
export function noteVyLockKey(orgId: string): string {
  return advisoryLockKey('ludy.note_vy', orgId.toLowerCase());
}

/** Acquires the shared transaction-scoped advisory lock for starting a note-bound Vy run without requiring UPDATE RLS on notes. */
export async function acquireNoteVyLock(trx: CommandContext['trx'], orgId: string): Promise<void> {
  const { rows } = await sql<{ iso: string }>`SELECT pg_catalog.current_setting('transaction_isolation') AS iso`.execute(trx);
  const iso = rows[0]?.iso;
  if (iso !== 'read committed') {
    throw new DomainError('CONFLICT', 409, 'Giao dịch cần ở mức READ COMMITTED để đồng bộ hóa khóa ghi chú', {
      isolation: iso ?? 'unknown',
    });
  }
  await acquireAdvisoryXactLockShared(trx, noteVyLockKey(orgId));
}

export function isHandoverChannelProvider(provider: string): boolean {
  const clean = provider.trim();
  return clean === 'whatsapp' || clean === 'github_app';
}

// Per-org lock serializing non-handover channel connect / disconnect / revoke transitions that reference external OAuth hub grants (#9255).
export async function acquireOrgChannelHubLock(trx: CommandContext['trx'], orgId: string): Promise<void> {
  await acquireAdvisoryXactLock(trx, advisoryLockKey('ludy.org_channel_hub', orgId));
}

/** Canonical lock key serializing connect vs worker hub-revocation for the same external OAuth hub grant (#9255). */
export function hubGrantLockKey(hubSlug: string, hubConnectionId: string): string {
  return advisoryLockKey('ludy.hub_grant', hubSlug.trim().toLowerCase(), hubConnectionId.trim().toLowerCase());
}

/** Acquires the transaction-scoped advisory lock for an external OAuth hub grant before channel locks (#9255). */
export async function acquireHubGrantLock(
  trx: CommandContext['trx'],
  hubSlug: string,
  hubConnectionId: string,
): Promise<void> {
  await acquireAdvisoryXactLock(trx, hubGrantLockKey(hubSlug, hubConnectionId));
}

// Global lock hierarchy for channel transitions (hub grants, cross-org handovers, per-org channel serialization):
//   1. ludy.hub_grant:<hubSlug>:<hubConnectionId> (cross-org external OAuth hub grant serialization lock, #9255)
//   2. ludy.whatsapp_handover:<externalAccountId> or ludy.github_app_handover:<externalAccountId> (cross-org advisory lock)
//   3. ludy.org_channel_hub:<orgId> (per-org OAuth hub serialization lock, non-Ads/non-handover only)
//   4. crove.channel:<orgId>:<provider>:<externalAccountId> (per-org advisory lock)
//   5. SELECT ... FOR UPDATE (row lock acquired by the caller after this helper returns)
function handoverLockKey(provider: string, externalAccountId: string | null): string | null {
  const clean = provider.trim();
  const prefix =
    clean === 'whatsapp'
      ? 'ludy.whatsapp_handover'
      : clean === 'github_app'
        ? 'ludy.github_app_handover'
        : null;
  if (!prefix) return null;
  return externalAccountId === null ? `${prefix}:` : advisoryLockKey(prefix, externalAccountId);
}

// Check without importing @ludy/kernel-contract to keep advisory-lock dependencies leaf-minimal.
function isHubLockableChannel(provider: string): boolean {
  const clean = provider.trim();
  return !clean.endsWith('_ads') && !isHandoverChannelProvider(clean);
}

export async function acquireChannelLocks(
  trx: CommandContext['trx'],
  orgId: string,
  provider: string,
  externalAccountId: string,
): Promise<void> {
  const channelKey = advisoryLockKey('crove.channel', orgId, provider, externalAccountId);
  const handoverKey = handoverLockKey(provider, externalAccountId);
  if (handoverKey !== null) {
    await acquireAdvisoryXactLock(trx, handoverKey);
  }
  if (isHubLockableChannel(provider)) {
    await acquireOrgChannelHubLock(trx, orgId);
  }
  await acquireAdvisoryXactLock(trx, channelKey);
}

// Disconnecting, revoking, or erasing an existing channel_connection row must keep working and drop credentials even
// if a historical row written before connect validation holds a whitespace-only external_account_id (#5047).
export async function acquireChannelLocksForStoredRow(
  trx: CommandContext['trx'],
  orgId: string,
  provider: string,
  externalAccountId: string,
): Promise<void> {
  if (externalAccountId.trim()) {
    await acquireChannelLocks(trx, orgId, provider, externalAccountId);
    return;
  }
  const channelPrefix = advisoryLockKey('crove.channel', orgId, provider);
  const handoverEmptyKey = handoverLockKey(provider, null);
  if (handoverEmptyKey !== null) {
    await acquireAdvisoryXactLock(trx, handoverEmptyKey);
  }
  if (isHubLockableChannel(provider)) {
    await acquireOrgChannelHubLock(trx, orgId);
  }
  await acquireAdvisoryXactLock(trx, `${channelPrefix}:`);
}

/**
 * Canonical per-org host calendar advisory lock key shared across CRM bookings and HR interview scheduling
 * so concurrent bookings on the same host serialize cleanly (`ludy_kernel.calendar_host:<org>:<uid>`).
 */
export function hostCalendarLockKey(orgId: string, hostUserId: string): string {
  return advisoryLockKey('ludy_kernel.calendar_host', orgId, hostUserId);
}
