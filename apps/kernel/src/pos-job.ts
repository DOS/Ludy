// SPDX-License-Identifier: AGPL-3.0-only
// Worker-side execution for saved read-only Vietnamese SME POS connections (KiotViet, Sapo, Haravan; Refs #13957).
// - Credentials are opened exclusively here (never in the API) via kernel.channel.credential and CredentialBroker.
// - Calls testPosConnection and syncPosConnectionPeriod from pos-sync.ts with an injectable connectorOptions seam.
// - Persists compact last test/pull metadata via kernel.pos.record_state (status_reason JSON on active rows, 0 migrations).
// - Persists read-only draft reconciliation previews as content-addressed SHA-256 blobs in BlobStore (org/<orgId>/<sha256>).
// - Never mutates POS data, inventory, or the ledger; never logs secrets or raw upstream response bodies.
import { mapErrorToTestState, type PosApiConnectorOptions, type PosProviderId } from '@ludy/channel';
import { zId, zPosReconciliationPreview, type PosTestState } from '@ludy/kernel-contract';
import {
  DomainError,
  fileKey,
  putFile,
  sha256Hex,
  type BlobStore,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';
import { z } from 'zod';
import {
  syncPosConnectionPeriod,
  testPosConnection,
  type PosChannelConnectionRecord,
} from './pos-sync.ts';

const SYSTEM = { type: 'system' as const, component: 'kernel.pos_sync' };

export const POS_PREVIEW_MAX_BYTES = 512 * 1024;
export const POS_JOB_KINDS = ['pos_test', 'pos_sync'] as const;

export const zPosJob = z.strictObject({
  orgId: zId,
  connectionId: zId,
  kind: z.enum(POS_JOB_KINDS),
  periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
});
export type PosJob = z.infer<typeof zPosJob>;

export interface PosJobDeps {
  readonly runtime: Runtime;
  readonly broker: CredentialBroker;
  readonly store: BlobStore;
  readonly connectorOptions?: PosApiConnectorOptions | undefined;
}

interface PosConnectionRow {
  readonly id: string;
  readonly provider: PosProviderId;
  readonly externalAccountId: string;
  readonly displayName: string;
  readonly status: 'active' | 'expired' | 'revoked' | 'error';
  readonly connectedBy: string;
  readonly updatedAt: string;
}

interface SealedChannelCredential {
  readonly provider: string;
  readonly externalAccountId: string;
  readonly keyId: string;
  readonly envelope: string;
}

function credentialDigest(sealed: SealedChannelCredential): string {
  return sha256Hex(Buffer.from(`${sealed.keyId}:${sealed.envelope}`, 'utf8'));
}

export type PosTestJobOutcome =
  | { readonly state: 'skipped'; readonly reason: string }
  | { readonly state: 'expired' }
  | { readonly state: PosTestState };

export type PosSyncJobOutcome =
  | { readonly state: 'skipped'; readonly reason: string }
  | { readonly state: 'expired' }
  | { readonly state: 'ok'; readonly orderCount: number; readonly previewSha256: string }
  | { readonly state: Exclude<PosTestState, 'works'> };

async function loadActivePosConnection(
  deps: PosJobDeps,
  connectionId: string,
  options: { readonly actor: typeof SYSTEM; readonly orgId: string },
): Promise<PosConnectionRow | null> {
  const row = await deps.runtime.query<PosConnectionRow | null>('kernel.pos.preview_ref', { connectionId }, options);
  if (!row || row.status !== 'active') return null;
  return row;
}

async function loadSealedCredential(
  deps: PosJobDeps,
  connectionId: string,
  options: { readonly actor: typeof SYSTEM; readonly orgId: string },
  ifVersion?: string,
): Promise<{ readonly sealed: SealedChannelCredential } | { readonly outcome: 'expired' | 'inactive' }> {
  try {
    const sealed = await deps.runtime.query<SealedChannelCredential>(
      'kernel.channel.credential',
      { connectionId },
      options,
    );
    return { sealed };
  } catch (error) {
    if (error instanceof DomainError && error.code === 'CHANNEL_OWNER_LEFT') {
      await deps.runtime.execute(
        'kernel.channel.mark_expired',
        { connectionId, reason: 'owner_left', ...(ifVersion ? { ifVersion } : {}) },
        options,
      );
      return { outcome: 'expired' };
    }
    if (error instanceof DomainError && (error.code === 'CHANNEL_NOT_ACTIVE' || error.code === 'CHANNEL_NOT_FOUND')) {
      return { outcome: 'inactive' };
    }
    throw error;
  }
}

async function credentialUnchanged(
  deps: PosJobDeps,
  connectionId: string,
  expectedDigest: string,
  options: { readonly actor: typeof SYSTEM; readonly orgId: string },
  ifVersion?: string,
): Promise<boolean> {
  const current = await loadSealedCredential(deps, connectionId, options, ifVersion);
  if ('outcome' in current) return false;
  return credentialDigest(current.sealed) === expectedDigest;
}

async function executeRecordState(
  deps: PosJobDeps,
  payload: Record<string, unknown>,
  connectionId: string,
  ifVersion: string,
  options: { readonly actor: typeof SYSTEM; readonly orgId: string },
): Promise<'updated' | 'expired' | 'skipped' | 'stale_sync' | 'stale_test'> {
  try {
    const saved = await deps.runtime.execute<{ updated: boolean; reason?: 'stale_sync' | 'stale_test' }>(
      'kernel.pos.record_state',
      payload,
      options,
    );
    if (saved.updated) return 'updated';
    if (saved.reason === 'stale_sync' || saved.reason === 'stale_test') return saved.reason;
    return 'skipped';
  } catch (error) {
    if (error instanceof DomainError && error.code === 'CHANNEL_OWNER_LEFT') {
      await deps.runtime.execute(
        'kernel.channel.mark_expired',
        { connectionId, reason: 'owner_left', ifVersion },
        options,
      );
      return 'expired';
    }
    if (error instanceof DomainError && (error.code === 'CHANNEL_NOT_ACTIVE' || error.code === 'CHANNEL_NOT_FOUND')) {
      return 'skipped';
    }
    throw error;
  }
}

export async function runPosConnectionTest(deps: PosJobDeps, job: Pick<PosJob, 'orgId' | 'connectionId'>): Promise<PosTestJobOutcome> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const row = await loadActivePosConnection(deps, job.connectionId, options);
  if (!row) return { state: 'skipped', reason: 'not_active' };

  const cred = await loadSealedCredential(deps, row.id, options, row.updatedAt);
  if ('outcome' in cred) {
    return cred.outcome === 'expired' ? { state: 'expired' } : { state: 'skipped', reason: 'not_active' };
  }
  const startDigest = credentialDigest(cred.sealed);

  const connection: PosChannelConnectionRecord = {
    id: row.id,
    orgId: job.orgId,
    provider: row.provider,
    externalAccountId: row.externalAccountId,
    displayName: row.displayName,
    status: row.status,
    sealed: {
      keyId: cred.sealed.keyId,
      envelope: Buffer.from(cred.sealed.envelope, 'base64'),
    },
  };

  // Capture test start time BEFORE the upstream probe so a slow test that starts before
  // a newer test/sync and finishes later never overwrites newer lastTestState/lastTestedAt.
  const testStartedAt = (deps.connectorOptions?.now?.() ?? new Date()).toISOString();
  let state: PosTestState;
  try {
    const result = await testPosConnection({
      broker: deps.broker,
      orgId: job.orgId,
      connection,
      ...(deps.connectorOptions ? { connectorOptions: deps.connectorOptions } : {}),
    });
    state = result.state;
  } catch (error) {
    state = mapErrorToTestState(error).state;
  }

  // Atomically check live credential digest under FOR UPDATE inside kernel.pos.record_state.
  const recorded = await executeRecordState(
    deps,
    {
      connectionId: row.id,
      expectedConnectedBy: row.connectedBy,
      expectedCredentialDigest: startDigest,
      lastTestState: state,
      lastTestedAt: testStartedAt,
    },
    row.id,
    row.updatedAt,
    options,
  );
  if (recorded === 'expired') return { state: 'expired' };
  if (recorded === 'stale_sync' || recorded === 'stale_test') return { state: 'skipped', reason: recorded };
  if (recorded === 'skipped') return { state: 'skipped', reason: 'credential_changed' };
  return { state };
}

export async function runPosConnectionSync(
  deps: PosJobDeps,
  job: Pick<PosJob, 'orgId' | 'connectionId' | 'periodYm'>,
): Promise<PosSyncJobOutcome> {
  if (!job.periodYm) return { state: 'skipped', reason: 'missing_period' };
  const options = { actor: SYSTEM, orgId: job.orgId };
  const row = await loadActivePosConnection(deps, job.connectionId, options);
  if (!row) return { state: 'skipped', reason: 'not_active' };

  const cred = await loadSealedCredential(deps, row.id, options, row.updatedAt);
  if ('outcome' in cred) {
    return cred.outcome === 'expired' ? { state: 'expired' } : { state: 'skipped', reason: 'not_active' };
  }
  const startDigest = credentialDigest(cred.sealed);

  const connection: PosChannelConnectionRecord = {
    id: row.id,
    orgId: job.orgId,
    provider: row.provider,
    externalAccountId: row.externalAccountId,
    displayName: row.displayName,
    status: row.status,
    sealed: {
      keyId: cred.sealed.keyId,
      envelope: Buffer.from(cred.sealed.envelope, 'base64'),
    },
  };

  let syncResult: Awaited<ReturnType<typeof syncPosConnectionPeriod>>;
  // Capture pull start time BEFORE the first upstream page request so a pull that starts
  // before midnight UTC+7 on month-end and finishes after midnight is never treated as closed.
  const pullStartedAt = (deps.connectorOptions?.now?.() ?? new Date()).toISOString();
  try {
    syncResult = await syncPosConnectionPeriod({
      broker: deps.broker,
      orgId: job.orgId,
      connection,
      periodYm: job.periodYm,
      pageSize: 100,
      maxPages: 100,
      ...(deps.connectorOptions ? { connectorOptions: deps.connectorOptions } : {}),
    });
  } catch (error) {
    const mapped = mapErrorToTestState(error).state;
    const failureState: Exclude<PosTestState, 'works'> = mapped === 'works' ? 'unreachable' : mapped;
    const recorded = await executeRecordState(
      deps,
      {
        connectionId: row.id,
        expectedConnectedBy: row.connectedBy,
        expectedCredentialDigest: startDigest,
        lastTestState: failureState,
        lastTestedAt: pullStartedAt,
      },
      row.id,
      row.updatedAt,
      options,
    );
    if (recorded === 'expired') return { state: 'expired' };
    if (recorded === 'stale_sync' || recorded === 'stale_test') return { state: 'skipped', reason: recorded };
    if (recorded === 'skipped') return { state: 'skipped', reason: 'credential_changed' };
    return { state: failureState };
  }

  if (!(await credentialUnchanged(deps, row.id, startDigest, options, row.updatedAt))) {
    return { state: 'skipped', reason: 'credential_changed' };
  }

  const validatedPreview = zPosReconciliationPreview.parse(syncResult.preview);
  const bytes = Buffer.from(JSON.stringify(validatedPreview), 'utf8');
  if (bytes.byteLength > POS_PREVIEW_MAX_BYTES) {
    const recorded = await executeRecordState(
      deps,
      {
        connectionId: row.id,
        expectedConnectedBy: row.connectedBy,
        expectedCredentialDigest: startDigest,
        lastTestState: 'invalid_response',
        lastTestedAt: pullStartedAt,
      },
      row.id,
      row.updatedAt,
      options,
    );
    if (recorded === 'expired') return { state: 'expired' };
    if (recorded === 'stale_sync' || recorded === 'stale_test') return { state: 'skipped', reason: recorded };
    if (recorded === 'skipped') return { state: 'skipped', reason: 'credential_changed' };
    return { state: 'invalid_response' };
  }
  const previewSha256 = sha256Hex(bytes);
  let generation: string;
  try {
    generation = await putFile(deps.store, fileKey(job.orgId, previewSha256), bytes, 'application/json', previewSha256);
  } catch (error) {
    await executeRecordState(
      deps,
      {
        connectionId: row.id,
        expectedConnectedBy: row.connectedBy,
        expectedCredentialDigest: startDigest,
        lastTestState: 'unreachable',
        lastTestedAt: pullStartedAt,
      },
      row.id,
      row.updatedAt,
      options,
    ).catch(() => undefined);
    throw error;
  }

  const recorded = await executeRecordState(
    deps,
    {
      connectionId: row.id,
      expectedConnectedBy: row.connectedBy,
      expectedCredentialDigest: startDigest,
      lastTestState: 'works',
      lastTestedAt: pullStartedAt,
      lastSyncedAt: pullStartedAt,
      lastOrderCount: syncResult.sync.orderCount,
      lastPeriodYm: job.periodYm,
      previewSha256,
      previewSizeBytes: bytes.byteLength,
      ...(generation ? { previewGeneration: generation } : {}),
    },
    row.id,
    row.updatedAt,
    options,
  );
  if (recorded === 'expired') return { state: 'expired' };
  if (recorded === 'stale_sync' || recorded === 'stale_test') return { state: 'skipped', reason: recorded };
  if (recorded === 'skipped') return { state: 'skipped', reason: 'credential_changed' };
  return {
    state: 'ok',
    orderCount: syncResult.sync.orderCount,
    previewSha256,
  };
}
