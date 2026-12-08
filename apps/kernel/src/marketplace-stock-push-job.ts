// SPDX-License-Identifier: AGPL-3.0-only
// Commit-before-send worker job for marketplace stock write-back (#7360, Build 14e-1, Refs #2525, #2499; plan docs/plan/stock-marketplace-writeback.md).
// Runs exclusively on QUEUES.marketplaceStockPush (QUEUE_EGRESS = ['provider:marketplace']) using dedicated write-only MarketplaceStockWriter
// adapters (never touching read-only order readers). Each item is committed to `sending` and `ludy_kernel.external_call` BEFORE calling the
// external writer; ambiguous outcomes are recorded as `ambiguous` and NEVER auto-retried.
import {
  marketplaceAdapterOf,
  type MarketplaceStockPushBeginResult,
  type MarketplaceStockWriteOutcome,
  type MarketplaceStockWriter,
} from '@ludy/mod-finance';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';

const SYSTEM = { type: 'system' as const, component: 'finance.marketplace_stock' };
export const MAX_ITEMS_PER_RUN = 100;
export const MAX_STOCK_PUSH_ROUNDS = 5;

export interface MarketplaceStockPushJob {
  readonly orgId: string;
  readonly connectionId: string;
  readonly batchId?: string;
  readonly round?: number;
}

export interface MarketplaceStockPushDeps {
  readonly runtime: Runtime;
  readonly broker: CredentialBroker;
  readonly writers: Readonly<Record<string, MarketplaceStockWriter>>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxItemsPerRun?: number;
}

export interface MarketplaceStockPushRunOutcome {
  readonly processed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly ambiguous: number;
  readonly stoppedReason: string | null;
  readonly hasMore: boolean;
}

interface SealedChannelCredential {
  readonly provider: string;
  readonly externalAccountId: string;
  readonly keyId: string;
  readonly envelope: string;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runMarketplaceStockPush(
  deps: MarketplaceStockPushDeps,
  job: MarketplaceStockPushJob,
): Promise<MarketplaceStockPushRunOutcome> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const sleep = deps.sleep ?? defaultSleep;
  const maxItems = deps.maxItemsPerRun ?? MAX_ITEMS_PER_RUN;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let ambiguous = 0;
  let stoppedReason: string | null = null;
  let lastSendAt = 0;

  for (let step = 0; step < maxItems; step++) {
    const begun = await deps.runtime.execute<MarketplaceStockPushBeginResult>(
      'finance.marketplace_stock.push_begin',
      { connectionId: job.connectionId, ...(job.batchId ? { batchId: job.batchId } : {}) },
      options,
    );
    if (begun.action === 'none') {
      stoppedReason = begun.reason;
      break;
    }

    const adapterId = marketplaceAdapterOf(begun.provider);
    const writer = adapterId ? deps.writers[adapterId] : undefined;
    if (!writer) {
      await deps.runtime.execute(
        'finance.marketplace_stock.push_record',
        {
          connectionId: job.connectionId,
          pushItemId: begun.pushItemId,
          callKey: begun.callKey,
          outcome: 'failed',
          errorCode: 'PROVIDER_WRITEBACK_DISABLED',
          providerRequestId: null,
        },
        options,
      );
      processed += 1;
      failed += 1;
      stoppedReason = 'provider_disabled';
      break;
    }

    let credential = '';
    try {
      const sealed = await deps.runtime.query<SealedChannelCredential>(
        'kernel.channel.credential',
        { connectionId: begun.channelConnectionId },
        options,
      );
      if (sealed.provider !== begun.provider) {
        await deps.runtime.execute(
          'finance.marketplace_stock.push_record',
          {
            connectionId: job.connectionId,
            pushItemId: begun.pushItemId,
            callKey: begun.callKey,
            outcome: 'failed',
            errorCode: 'CREDENTIAL_PROVIDER_MISMATCH',
            providerRequestId: null,
          },
          options,
        );
        processed += 1;
        failed += 1;
        continue;
      }
      const opened = deps.broker.open(
        { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
        { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
      );
      credential = typeof opened === 'string' ? opened : String(opened);
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE')) {
        if (error.code === 'CHANNEL_OWNER_LEFT') {
          await deps.runtime.execute(
            'kernel.channel.mark_expired',
            { connectionId: begun.channelConnectionId, reason: 'owner_left' },
            options,
          );
        }
        await deps.runtime.execute(
          'finance.marketplace_stock.push_record',
          {
            connectionId: job.connectionId,
            pushItemId: begun.pushItemId,
            callKey: begun.callKey,
            outcome: 'failed',
            errorCode: 'CREDENTIALS',
            providerRequestId: null,
          },
          options,
        );
        processed += 1;
        failed += 1;
        stoppedReason = 'credentials';
        break;
      }
      // Failed before any external send: record failed cleanly so item never stays stuck in `sending`.
      await deps.runtime.execute(
        'finance.marketplace_stock.push_record',
        {
          connectionId: job.connectionId,
          pushItemId: begun.pushItemId,
          callKey: begun.callKey,
          outcome: 'failed',
          errorCode: 'CREDENTIAL_OPEN_FAILED',
          providerRequestId: null,
        },
        options,
      );
      processed += 1;
      failed += 1;
      stoppedReason = 'credentials';
      break;
    }

    if (writer.minSpacingMs > 0 && lastSendAt > 0) {
      const waitMs = writer.minSpacingMs - (Date.now() - lastSendAt);
      if (waitMs > 0) await sleep(waitMs);
    }
    lastSendAt = Date.now();

    let result: MarketplaceStockWriteOutcome;
    try {
      result = await writer.updateStock(credential, {
        platform: begun.platform,
        platformItemId: begun.platformItemId,
        platformSkuId: begun.platformSkuId,
        platformWarehouseId: begun.platformWarehouseId,
        sellerSku: begun.sellerSku,
        quantity: begun.quantity,
        idempotencyKey: begun.callKey,
      });
    } catch {
      // Unknown post-send fate: fail closed as ambiguous; never auto-retry.
      result = { outcome: 'ambiguous', errorCode: 'UNEXPECTED_ERROR' };
    }

    await deps.runtime.execute(
      'finance.marketplace_stock.push_record',
      {
        connectionId: job.connectionId,
        pushItemId: begun.pushItemId,
        callKey: begun.callKey,
        outcome: result.outcome,
        errorCode: result.outcome === 'succeeded' ? null : result.errorCode,
        providerRequestId: result.outcome === 'succeeded' ? result.providerRequestId : null,
      },
      options,
    );

    processed += 1;
    if (result.outcome === 'succeeded') succeeded += 1;
    else if (result.outcome === 'failed') failed += 1;
    else ambiguous += 1;
  }

  const hasMore = processed === maxItems && stoppedReason === null;
  return { processed, succeeded, failed, ambiguous, stoppedReason, hasMore };
}
