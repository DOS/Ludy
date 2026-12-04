// SPDX-License-Identifier: AGPL-3.0-only
// Worker handler and recovery sweep for eSign Slice 8a (#6296) Bulk Send fan-out.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { mapClosedBulkErrorCode } from '@ludy/mod-sign';

export const SIGN_BULK_ACTOR = { type: 'system' as const, component: 'sign.bulk_worker' };
export const SIGN_BULK_JOB_RETRY_LIMIT = 3;

export type SignBulkDispatchJob =
  | {
      orgId: string;
      kind: 'batch';
      bulkSendId: string;
    }
  | {
      orgId: string;
      kind: 'recipient_ready';
      bulkSendId: string;
      envelopeId: string;
      outcome: 'passed' | 'failed';
    };

interface BulkRecoveryCursor {
  updatedAt: string;
  orgId: string;
  bulkSendId: string;
}

interface PendingRecipientRow {
  recipientId: string;
  rowIndex: number;
  status: string;
  envelopeId: string | null;
  attempts: number;
  envelopeStatus: string | null;
  envelopeInspectStatus: string | null;
}

function bulkWorkerErrorLabel(error: unknown): string {
  return error instanceof DomainError ? error.code : error instanceof Error ? error.name : typeof error;
}

async function markBulkRecipientFailed(
  runtime: Pick<Runtime, 'execute'>,
  params: {
    orgId: string;
    bulkSendId: string;
    recipientId: string;
    errorCode: string;
    expectedEnvelopeId: string | null;
  },
): Promise<boolean> {
  const res = await runtime.execute<{ alreadyHandled?: boolean }>(
    'sign.bulk.mark_recipient_failed',
    {
      bulkSendId: params.bulkSendId,
      recipientId: params.recipientId,
      errorCode: params.errorCode,
      expectedEnvelopeId: params.expectedEnvelopeId,
    },
    { actor: SIGN_BULK_ACTOR, orgId: params.orgId },
  );
  return !res?.alreadyHandled;
}

export async function runSignBulkDispatchJob(
  deps: {
    runtime: Pick<Runtime, 'execute' | 'query' | 'appOn'>;
    log?: Pick<Console, 'warn' | 'error'>;
  },
  job: SignBulkDispatchJob,
): Promise<{ status: 'skipped_app_off' | 'completed'; processed: number; failed: number }> {
  const log = deps.log ?? console;
  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return { status: 'skipped_app_off', processed: 0, failed: 0 };
  }

  if (job.kind === 'recipient_ready') {
    try {
      await deps.runtime.execute(
        'sign.bulk.send_merged_recipient',
        {
          bulkSendId: job.bulkSendId,
          envelopeId: job.envelopeId,
          outcome: job.outcome,
        },
        {
          actor: SIGN_BULK_ACTOR,
          orgId: job.orgId,
          idempotencyKey: `sign-bulk-ready:${job.bulkSendId}:${job.envelopeId}:${job.outcome}`,
        },
      );
      return { status: 'completed', processed: 1, failed: 0 };
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        if (error.code === 'MODULE_OFF') {
          return { status: 'skipped_app_off', processed: 0, failed: 0 };
        }
        if (error.code === 'FORBIDDEN' || error.code === 'SIGN_BULK_NOT_FOUND') {
          return { status: 'completed', processed: 0, failed: 0 };
        }
        let pendingRows: { recipients: PendingRecipientRow[] };
        try {
          pendingRows = await deps.runtime.query<{ recipients: PendingRecipientRow[] }>(
            'sign.bulk.pending_recipients',
            { bulkSendId: job.bulkSendId },
            { actor: SIGN_BULK_ACTOR, orgId: job.orgId },
          );
        } catch (queryError: unknown) {
          if (queryError instanceof DomainError) {
            if (queryError.code === 'MODULE_OFF') {
              return { status: 'skipped_app_off', processed: 0, failed: 0 };
            }
            if (queryError.code === 'FORBIDDEN') {
              return { status: 'completed', processed: 0, failed: 0 };
            }
          }
          log.warn(
            `[sign-bulk] pending_recipients recovery lookup failed for batch ${job.bulkSendId.slice(0, 8)}`,
            bulkWorkerErrorLabel(queryError),
          );
          throw queryError;
        }
        const matched = pendingRows.recipients.find(
          (row) => row.status === 'merging' && row.envelopeId === job.envelopeId,
        );
        if (matched) {
          const markedFailed = await markBulkRecipientFailed(deps.runtime, {
            orgId: job.orgId,
            bulkSendId: job.bulkSendId,
            recipientId: matched.recipientId,
            errorCode: mapClosedBulkErrorCode(error.code),
            expectedEnvelopeId: job.envelopeId,
          });
          return { status: 'completed', processed: 0, failed: markedFailed ? 1 : 0 };
        }
        return { status: 'completed', processed: 0, failed: 0 };
      }
      throw error;
    }
  }

  const pending = await deps.runtime.query<{
    bulkSendId: string;
    batchStatus: string | null;
    recipients: PendingRecipientRow[];
  }>(
    'sign.bulk.pending_recipients',
    { bulkSendId: job.bulkSendId },
    { actor: SIGN_BULK_ACTOR, orgId: job.orgId },
  );

  if (!pending.batchStatus || pending.recipients.length === 0) {
    return { status: 'completed', processed: 0, failed: 0 };
  }

  let processed = 0;
  let failed = 0;

  for (const r of pending.recipients) {
    if (r.status === 'merging') {
      if (
        r.envelopeId &&
        ((r.envelopeStatus === 'draft' && r.envelopeInspectStatus && r.envelopeInspectStatus !== 'pending') ||
          (r.envelopeStatus !== null && r.envelopeStatus !== 'draft'))
      ) {
        const outcome =
          r.envelopeStatus === 'draft' && r.envelopeInspectStatus === 'passed' ? 'passed' : 'failed';
        try {
          await deps.runtime.execute(
            'sign.bulk.send_merged_recipient',
            {
              bulkSendId: job.bulkSendId,
              envelopeId: r.envelopeId,
              outcome,
            },
            {
              actor: SIGN_BULK_ACTOR,
              orgId: job.orgId,
              idempotencyKey: `sign-bulk-ready:${job.bulkSendId}:${r.envelopeId}:${r.envelopeStatus}:${r.envelopeInspectStatus ?? 'settled'}`,
            },
          );
          processed += 1;
        } catch (error: unknown) {
          if (error instanceof DomainError) {
            if (error.code === 'MODULE_OFF') {
              return { status: 'skipped_app_off', processed, failed };
            }
            if (error.code === 'FORBIDDEN' || error.code === 'SIGN_BULK_NOT_FOUND') {
              continue;
            }
            const markedFailed = await markBulkRecipientFailed(deps.runtime, {
              orgId: job.orgId,
              bulkSendId: job.bulkSendId,
              recipientId: r.recipientId,
              errorCode: mapClosedBulkErrorCode(error.code),
              expectedEnvelopeId: r.envelopeId,
            });
            if (markedFailed) failed += 1;
            continue;
          }
          throw error;
        }
      } else if (!r.envelopeId) {
        const markedFailed = await markBulkRecipientFailed(deps.runtime, {
          orgId: job.orgId,
          bulkSendId: job.bulkSendId,
          recipientId: r.recipientId,
          errorCode: 'SIGN_DOCX_MERGE_FAILED',
          expectedEnvelopeId: null,
        }).catch(() => false);
        if (markedFailed) failed += 1;
      }
      continue;
    }

    if (r.status !== 'queued') continue;

    try {
      const res = await deps.runtime.execute<{ status: string }>(
        'sign.bulk.process_recipient',
        {
          bulkSendId: job.bulkSendId,
          recipientId: r.recipientId,
        },
        {
          actor: SIGN_BULK_ACTOR,
          orgId: job.orgId,
        },
      );
      processed += 1;
      if (res.status === 'failed') failed += 1;
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        if (error.code === 'MODULE_OFF') {
          return { status: 'skipped_app_off', processed, failed };
        }
        const markedFailed = await markBulkRecipientFailed(deps.runtime, {
          orgId: job.orgId,
          bulkSendId: job.bulkSendId,
          recipientId: r.recipientId,
          errorCode: mapClosedBulkErrorCode(error.code),
          expectedEnvelopeId: r.envelopeId,
        });
        if (markedFailed) failed += 1;
        continue;
      }
      throw error;
    }
  }

  return { status: 'completed', processed, failed };
}

async function fetchBulkRecoveryPage(
  workerDb: Db,
  olderThan: Date,
  batchSize: number,
  orgId: string | null,
  after: BulkRecoveryCursor | null,
) {
  const { rows } = await sql<{
    org_id: string;
    bulk_send_id: string;
    updated_at_cursor: string;
  }>`
    SELECT org_id, bulk_send_id, updated_at::text AS updated_at_cursor
    FROM ludy_sign.bulk_send_recovery_candidates(
      ${olderThan}::timestamptz,
      ${batchSize},
      ${orgId}::uuid,
      ${after?.updatedAt ?? null}::timestamptz,
      ${after?.orgId ?? null}::uuid,
      ${after?.bulkSendId ?? null}::uuid
    )
  `.execute(workerDb);
  return rows;
}

export async function sweepSignPendingBulkWork(deps: {
  workerDb: Db;
  appOn?: (orgId: string) => Promise<boolean>;
  enqueueBulkDispatch: (orgId: string, bulkSendId: string) => Promise<void>;
  orgId?: string;
  olderThan?: Date;
  batchSize?: number;
  maxPages?: number;
  log?: Pick<Console, 'error'>;
}): Promise<number> {
  const log = deps.log ?? console;
  const olderThan = deps.olderThan ?? new Date(Date.now() - 60_000);
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? 100), 1), 500);
  const maxPages = Math.max(Math.trunc(deps.maxPages ?? 100), 1);
  const cache = new Map<string, boolean>();
  const isEnabled = async (orgId: string): Promise<boolean> => {
    if (!deps.appOn) return true;
    const hit = cache.get(orgId);
    if (hit !== undefined) return hit;
    const enabled = await deps.appOn(orgId);
    cache.set(orgId, enabled);
    return enabled;
  };

  let requeued = 0;
  let after: BulkRecoveryCursor | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const rows = await fetchBulkRecoveryPage(deps.workerDb, olderThan, batchSize, deps.orgId ?? null, after);
    for (const row of rows) {
      try {
        if (!(await isEnabled(row.org_id))) continue;
        await deps.enqueueBulkDispatch(row.org_id, row.bulk_send_id);
        requeued += 1;
      } catch (error: unknown) {
        log.error(
          `[sign-bulk-pending-work] org ${row.org_id.slice(0, 8)} failed`,
          bulkWorkerErrorLabel(error),
        );
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < batchSize) break;
    after = { updatedAt: last.updated_at_cursor, orgId: last.org_id, bulkSendId: last.bulk_send_id };
  }
  return requeued;
}
