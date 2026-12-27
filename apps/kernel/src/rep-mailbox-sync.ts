// SPDX-License-Identifier: AGPL-3.0-only
// CRM Wave J4 (#13111): Worker execution for 2-way sales rep mailbox sync, outbound reply delivery,
// disconnect revocation, periodic delta sync sweep, and metered Dy next-step/commitment extraction.
import { sql } from 'kysely';
import {
  AiBudgetExhaustedError,
  withAiScope,
  type AiMeter,
  type DyBundleWriter,
  type RepMailboxExtractFacts,
  type RepMailboxExtractedProposal,
} from '@ludy/agent';
import type { Db } from '@ludy/db';
import type { RepMailboxProvider } from '@ludy/kernel-contract';
import { DomainError, type Actor, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import {
  SandboxMailboxAdapter,
  createRepMailboxAdapters,
  repMailboxBinding,
  repMailboxConfigFromEnv,
  zRepMailboxSecret,
  type RepMailboxAdapter,
  type RepMailboxSecret,
} from './rep-mailbox-adapters.ts';

const SYSTEM: Actor = { type: 'system', component: 'crm.rep_mailbox' };
const REFRESH_MARGIN_MS = 5 * 60_000;
const PENDING_REPLY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const REVOKE_GIVE_UP_MS = 3 * 24 * 60 * 60 * 1000;
const STALE_SENDING_MINUTES = 15;
export const REP_MAILBOX_EXTRACT_COALESCE_SECONDS = 120;

// Persists keyset sweep position across periodic ticks so fleets > 1,000 mailboxes wrap cleanly with zero starvation.
let sweepCursor: { orgId: string; connectionId: string } | null = null;

export interface RepMailboxSyncJob {
  orgId: string;
  connectionId: string;
}

export interface RepMailboxExtractJob {
  orgId: string;
  messageId: string;
}

interface WorkerContextResult {
  connection: {
    id: string;
    memberId: string;
    provider: RepMailboxProvider;
    mailboxEmail: string;
    displayName: string;
    syncCursor: string | null;
    status: 'active' | 'paused' | 'expired' | 'disconnecting';
    sandboxMode: boolean;
    expiresAt: string | null;
    lastSyncedAt: string | null;
    connectedAt: string;
    updatedAt: string;
  };
  credential: { keyId: string; envelope: string } | null;
  pendingReplies: Array<{
    id: string;
    providerMessageId?: string;
    threadId: string;
    replyToProviderMessageId: string | null;
    fromEmail: string;
    toEmails: string[];
    subject: string;
    bodyText: string;
    createdAt: string;
  }>;
  sampleContacts: Array<{ name: string; email: string }>;
}

interface ExtractContextResult {
  messageId: string;
  contactId: string;
  contactName: string;
  dealId: string | null;
  dealTitle: string | null;
  currentStageName: string | null;
  candidateStages: Array<{ id: string; name: string }>;
  direction: 'inbound' | 'outbound';
  subject: string;
  bodyText: string;
  sentAtIso: string;
  priorInboundMessages?: Array<{ id?: string; subject: string; bodyText: string; sentAtIso: string }>;
  aiAllowed?: boolean;
}

function adapterFor(
  provider: RepMailboxProvider,
  sandboxMode: boolean,
  liveAdapters: Partial<Record<RepMailboxProvider, RepMailboxAdapter>>,
  sandboxAvailable: boolean,
): RepMailboxAdapter | null {
  if (sandboxMode) return sandboxAvailable ? new SandboxMailboxAdapter(provider) : null;
  return liveAdapters[provider] ?? null;
}

type OpenSecretResult =
  | { kind: 'ok'; secret: RepMailboxSecret }
  | { kind: 'operator_error'; reason: string }
  | { kind: 'invalid_credential' };

function openMailboxSecret(
  broker: CredentialBroker | null,
  orgId: string,
  provider: RepMailboxProvider,
  mailboxEmail: string,
  cred: { keyId: string; envelope: string } | null,
): OpenSecretResult {
  if (!broker || broker.id === 'none') {
    return { kind: 'operator_error', reason: 'Credential broker is not configured in worker' };
  }
  if (!cred) {
    return { kind: 'invalid_credential' };
  }
  const knownIds = (broker as { keyIds?: unknown }).keyIds;
  if (Array.isArray(knownIds) && knownIds.every((id) => typeof id === 'string') && !knownIds.includes(cred.keyId)) {
    // Missing server CREDENTIAL_KEY / CREDENTIAL_KEY_PREVIOUS: retryable operator error, never expire user mailboxes.
    return { kind: 'operator_error', reason: `Credential key ${cred.keyId} is not loaded in worker` };
  }
  try {
    const plain = broker.open(
      { keyId: cred.keyId, envelope: Buffer.from(cred.envelope, 'base64') },
      repMailboxBinding(orgId, provider, mailboxEmail),
    );
    return { kind: 'ok', secret: zRepMailboxSecret.parse(JSON.parse(plain)) };
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    if (msg.includes('unknown key') || msg.includes('key not found') || msg.includes('no key')) {
      return { kind: 'operator_error', reason: 'Credential key unavailable in worker' };
    }
    return { kind: 'invalid_credential' };
  }
}

export async function runRepMailboxSyncJob(
  deps: {
    runtime: Runtime;
    broker: CredentialBroker | null;
    workerDb: Db;
    adapters?: Partial<Record<RepMailboxProvider, RepMailboxAdapter>>;
    sandboxAvailable?: boolean;
  },
  job: RepMailboxSyncJob,
  options?: { skipOutboundReplies?: boolean; now?: () => Date },
): Promise<{ synced: boolean; sent: number; ingested: number; disconnected: boolean }> {
  const ctxData = await deps.runtime.query<WorkerContextResult | null>(
    'crm.rep_mailbox.worker_context',
    { connectionId: job.connectionId },
    { actor: SYSTEM, orgId: job.orgId },
  );
  if (!ctxData) return { synced: false, sent: 0, ingested: 0, disconnected: false };

  const { connection, credential, pendingReplies, sampleContacts } = ctxData;
  const liveAdapters = deps.adapters ?? createRepMailboxAdapters();
  const sandboxAvailable = deps.sandboxAvailable ?? repMailboxConfigFromEnv().sandboxAvailable;
  const adapter = adapterFor(connection.provider, connection.sandboxMode, liveAdapters, sandboxAvailable);

  // 1. Handle disconnecting connections: retry transient revoke/key/adapter failures up to REVOKE_GIVE_UP_MS (3 days),
  //    then complete finish_disconnect with an explicit audit reason so a temporary outage never orphans a live grant.
  if (connection.status === 'disconnecting') {
    const nowMs = (options?.now ?? (() => new Date()))().getTime();
    const updatedMs = Date.parse(connection.updatedAt);
    const expired = !Number.isNaN(updatedMs) && nowMs - updatedMs > REVOKE_GIVE_UP_MS;
    const finishDisconnect = async (revoked: boolean, reason?: string) => {
      await deps.runtime.execute(
        'crm.rep_mailbox.finish_disconnect',
        { connectionId: connection.id, revoked, ...(reason ? { reason } : {}) },
        { actor: SYSTEM, orgId: job.orgId },
      );
      return { synced: false, sent: 0, ingested: 0, disconnected: true };
    };

    if (connection.sandboxMode) {
      return finishDisconnect(true);
    }
    if (!credential) {
      return finishDisconnect(false, 'no_credential');
    }
    // Google's /revoke endpoint revokes the entire OAuth grant for that Google account + OAuth client.
    // Skip remote revocation when another active/paused non-sandbox connection still uses the same Gmail address.
    if (connection.provider === 'gmail') {
      const { rows } = await sql<{ shared: boolean }>`
        SELECT ludy_crm.rep_mailbox_grant_shared(
          ${job.orgId}::uuid,
          ${connection.id}::uuid,
          ${connection.provider}::text,
          ${connection.mailboxEmail}::text
        ) AS shared`.execute(deps.workerDb);
      if (rows[0]?.shared === true) {
        return finishDisconnect(false, 'grant_shared');
      }
    }
    if (!adapter) {
      if (!expired) {
        throw new DomainError('MAILBOX_REVOKE_RETRY', 503, 'Provider adapter unavailable for OAuth revocation');
      }
      return finishDisconnect(false, 'no_adapter');
    }

    const opened = openMailboxSecret(deps.broker, job.orgId, connection.provider, connection.mailboxEmail, credential);
    if (opened.kind === 'operator_error') {
      if (!expired) {
        throw new DomainError('CREDENTIAL_BROKER_UNAVAILABLE', 503, opened.reason);
      }
      return finishDisconnect(false, 'credential_key_unavailable');
    }
    if (opened.kind === 'invalid_credential') {
      return finishDisconnect(false, 'credential_unreadable');
    }
    const tokenToRevoke = opened.secret.refreshToken ?? opened.secret.accessToken ?? null;
    if (!tokenToRevoke) {
      return finishDisconnect(false, 'no_token');
    }
    const rev = await adapter.revokeMailboxToken(tokenToRevoke);
    if (rev.revoked) {
      return finishDisconnect(true);
    }
    if (rev.permanent) {
      return finishDisconnect(false, rev.reason);
    }
    if (!expired) {
      throw new DomainError('MAILBOX_REVOKE_RETRY', 503, `OAuth revocation failed transiently (${rev.reason})`);
    }
    return finishDisconnect(false, 'revoke_failed');
  }

  if (connection.sandboxMode && !sandboxAvailable) {
    // Fail closed on any pre-existing sandbox connection once the deployment disables sandbox mode (e.g. moved to a
    // public URL): never synthesize fake sent/ingested emails, and fail any already-queued replies cleanly.
    for (const reply of pendingReplies) {
      await deps.runtime.execute(
        'crm.rep_mailbox.reply_mark',
        {
          messageId: reply.id,
          deliveryStatus: 'send_failed',
          expectedDeliveryStatus: 'pending_send',
          sendError: 'Mailbox sandbox mode is disabled on this deployment',
        },
        { actor: SYSTEM, orgId: job.orgId },
      );
    }
    return { synced: false, sent: 0, ingested: 0, disconnected: false };
  }

  if (connection.status !== 'active' || !adapter) {
    return { synced: false, sent: 0, ingested: 0, disconnected: false };
  }

  // 2. Open and refresh access token if live connection.
  let accessToken = 'sandbox-token';
  let currentRefreshToken: string | null = null;
  let refreshedThisJob = false;

  const tryRefreshAccessToken = async (): Promise<'refreshed' | 'expired' | 'no_refresh_token'> => {
    if (connection.sandboxMode || !currentRefreshToken || refreshedThisJob) {
      return 'no_refresh_token';
    }
    refreshedThisJob = true;
    try {
      const refreshed = await adapter.refreshToken(currentRefreshToken);
      accessToken = refreshed.accessToken;
      currentRefreshToken = refreshed.refreshToken ?? currentRefreshToken;
      if (deps.broker && deps.broker.id !== 'none') {
        const sealed = deps.broker.seal(
          JSON.stringify(refreshed),
          repMailboxBinding(job.orgId, connection.provider, connection.mailboxEmail),
        );
        await deps.runtime.execute(
          'crm.rep_mailbox.mark_connection',
          {
            connectionId: connection.id,
            expectedConnectedAt: connection.connectedAt,
            expiresAt: refreshed.expiresAt,
            credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
          },
          { actor: SYSTEM, orgId: job.orgId },
        );
      }
      return 'refreshed';
    } catch (error) {
      if (error instanceof DomainError && error.status === 401) {
        return 'expired';
      }
      throw error;
    }
  };

  if (!connection.sandboxMode) {
    const opened = openMailboxSecret(deps.broker, job.orgId, connection.provider, connection.mailboxEmail, credential);
    if (opened.kind === 'operator_error') {
      // Server key misconfiguration or missing broker: fail the job as retryable without expiring every rep's mailbox.
      throw new DomainError('CREDENTIAL_BROKER_UNAVAILABLE', 503, opened.reason);
    }
    if (opened.kind === 'invalid_credential') {
      await deps.runtime.execute(
        'crm.rep_mailbox.mark_connection',
        {
          connectionId: connection.id,
          expectedConnectedAt: connection.connectedAt,
          status: 'expired',
          statusReason: 'Credential could not be opened; reconnect mailbox',
        },
        { actor: SYSTEM, orgId: job.orgId },
      );
      return { synced: false, sent: 0, ingested: 0, disconnected: false };
    }
    const secret = opened.secret;
    accessToken = secret.accessToken;
    currentRefreshToken = secret.refreshToken ?? null;

    const expMs = secret.expiresAt ? Date.parse(secret.expiresAt) : Number.NaN;
    if (currentRefreshToken && !Number.isNaN(expMs) && expMs - Date.now() < REFRESH_MARGIN_MS) {
      const outcome = await tryRefreshAccessToken();
      if (outcome === 'expired') {
        await deps.runtime.execute(
          'crm.rep_mailbox.mark_connection',
          {
            connectionId: connection.id,
            expectedConnectedAt: connection.connectedAt,
            status: 'expired',
            statusReason: 'OAuth refresh rejected; reconnect mailbox',
          },
          { actor: SYSTEM, orgId: job.orgId },
        );
        return { synced: false, sent: 0, ingested: 0, disconnected: false };
      }
    }
  }

  // 3. Deliver queued human-initiated outbound CRM replies first (atomic pending_send -> sending claim prevents double sends).
  let sentCount = 0;
  if (!options?.skipOutboundReplies) {
    for (const reply of pendingReplies) {
      if (!connection.sandboxMode && reply.providerMessageId?.startsWith('pending:sandbox:')) {
        await deps.runtime.execute(
          'crm.rep_mailbox.reply_mark',
          {
            messageId: reply.id,
            deliveryStatus: 'send_failed',
            expectedDeliveryStatus: 'pending_send',
            sendError: 'sandbox_transition_cancelled: Sandbox-queued reply cannot be sent through a live mailbox',
          },
          { actor: SYSTEM, orgId: job.orgId },
        );
        continue;
      }

      const claim = await deps.runtime.execute<{
        claimed: boolean;
        message: {
          providerMessageId?: string;
          fromEmail: string;
          toEmails: string[];
          subject: string;
          bodyText: string;
          threadId: string;
          replyToProviderMessageId: string | null;
          createdAt: string;
        } | null;
      }>(
        'crm.rep_mailbox.reply_claim',
        { messageId: reply.id, expectedSandboxMode: connection.sandboxMode },
        { actor: SYSTEM, orgId: job.orgId },
      );
      if (!claim.claimed || !claim.message) continue;
      const claimedMsg = claim.message;

      if (!connection.sandboxMode && claimedMsg.providerMessageId?.startsWith('pending:sandbox:')) {
        await deps.runtime.execute(
          'crm.rep_mailbox.reply_mark',
          {
            messageId: reply.id,
            deliveryStatus: 'send_failed',
            expectedDeliveryStatus: 'sending',
            sendError: 'sandbox_transition_cancelled: Sandbox-queued reply cannot be sent through a live mailbox',
          },
          { actor: SYSTEM, orgId: job.orgId },
        );
        continue;
      }

      // Never fire stale queued replies days later after an outage or long pause; fail cleanly so rep can confirm & retry.
      const queuedAtMs = Date.parse(claimedMsg.createdAt);
      if (!Number.isNaN(queuedAtMs) && Date.now() - queuedAtMs > PENDING_REPLY_MAX_AGE_MS) {
        await deps.runtime.execute(
          'crm.rep_mailbox.reply_mark',
          {
            messageId: reply.id,
            deliveryStatus: 'send_failed',
            sendError: 'Reply expired after 24 hours without delivery; please resend manually',
          },
          { actor: SYSTEM, orgId: job.orgId },
        );
        continue;
      }

      const toEmail = claimedMsg.toEmails[0];
      if (!toEmail) {
        await deps.runtime.execute(
          'crm.rep_mailbox.reply_mark',
          { messageId: reply.id, deliveryStatus: 'send_failed', sendError: 'Missing recipient email' },
          { actor: SYSTEM, orgId: job.orgId },
        );
        continue;
      }

      let sent: { providerMessageId: string; threadId: string };
      try {
        try {
          sent = await adapter.sendReply({
            accessToken,
            fromEmail: claimedMsg.fromEmail,
            toEmail,
            subject: claimedMsg.subject,
            bodyText: claimedMsg.bodyText,
            threadId: claimedMsg.threadId,
            replyToProviderMessageId: claimedMsg.replyToProviderMessageId,
          });
        } catch (firstErr) {
          if (firstErr instanceof DomainError && firstErr.status === 401) {
            let refreshOutcome: 'refreshed' | 'expired' | 'no_refresh_token';
            try {
              refreshOutcome = await tryRefreshAccessToken();
            } catch {
              // Transient refresh outage: fail the claimed reply cleanly without falsely expiring the connection.
              await deps.runtime.execute(
                'crm.rep_mailbox.reply_mark',
                {
                  messageId: reply.id,
                  deliveryStatus: 'send_failed',
                  sendError: 'Mailbox token refresh failed temporarily; please resend',
                },
                { actor: SYSTEM, orgId: job.orgId },
              );
              continue;
            }
            if (refreshOutcome === 'refreshed') {
              sent = await adapter.sendReply({
                accessToken,
                fromEmail: claimedMsg.fromEmail,
                toEmail,
                subject: claimedMsg.subject,
                bodyText: claimedMsg.bodyText,
                threadId: claimedMsg.threadId,
                replyToProviderMessageId: claimedMsg.replyToProviderMessageId,
              });
            } else {
              throw firstErr;
            }
          } else {
            throw firstErr;
          }
        }
      } catch (error) {
        // Definite provider 4xx rejection reports the error directly; ambiguous transport, timeout, 5xx, or
        // unparseable 2xx outcomes (MAILBOX_SEND_UNKNOWN) warn the rep to check Sent before resending.
        const isDefiniteRejection = error instanceof DomainError && error.code !== 'MAILBOX_SEND_UNKNOWN';
        const reason = isDefiniteRejection
          ? error.message.slice(0, 480)
          : 'Delivery status unknown after network, timeout, or server error; check Sent folder before resending';
        await deps.runtime.execute(
          'crm.rep_mailbox.reply_mark',
          { messageId: reply.id, deliveryStatus: 'send_failed', sendError: reason },
          { actor: SYSTEM, orgId: job.orgId },
        );
        if (error instanceof DomainError && error.status === 401) {
          await deps.runtime.execute(
            'crm.rep_mailbox.mark_connection',
            {
              connectionId: connection.id,
              expectedConnectedAt: connection.connectedAt,
              status: 'expired',
              statusReason: 'Mailbox token expired while sending',
            },
            { actor: SYSTEM, orgId: job.orgId },
          );
          return { synced: false, sent: sentCount, ingested: 0, disconnected: false };
        }
        continue;
      }

      // Provider send succeeded: persist 'sent' in its own block so a transient DB error never flips
      // an already-sent customer email to 'send_failed' (leaves row in 'sending', preventing duplicate sends).
      try {
        await deps.runtime.execute(
          'crm.rep_mailbox.reply_mark',
          {
            messageId: reply.id,
            deliveryStatus: 'sent',
            providerMessageId: sent.providerMessageId,
            threadId: sent.threadId,
          },
          { actor: SYSTEM, orgId: job.orgId },
        );
        sentCount += 1;
      } catch {
        // Leave row in 'sending' state so a subsequent retry never re-sends to the customer.
      }
    }
  }

  // 4. Incremental delta sync from provider -> CRM privacy-fenced ingestion command.
  try {
    let delta: Awaited<ReturnType<RepMailboxAdapter['syncDelta']>>;
    try {
      delta = await adapter.syncDelta({
        accessToken,
        mailboxEmail: connection.mailboxEmail,
        cursor: connection.syncCursor,
        lastSyncedAt: connection.lastSyncedAt,
        ...(connection.sandboxMode ? { sampleContacts } : {}),
      });
    } catch (firstErr) {
      if (firstErr instanceof DomainError && firstErr.status === 401) {
        const refreshOutcome = await tryRefreshAccessToken();
        if (refreshOutcome === 'refreshed') {
          delta = await adapter.syncDelta({
            accessToken,
            mailboxEmail: connection.mailboxEmail,
            cursor: connection.syncCursor,
            lastSyncedAt: connection.lastSyncedAt,
            ...(connection.sandboxMode ? { sampleContacts } : {}),
          });
        } else {
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }
    const batch = await deps.runtime.execute<{ ingested: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: connection.id,
        expectedConnectedAt: connection.connectedAt,
        nextSyncCursor: delta.nextCursor,
        messages: delta.messages,
      },
      { actor: SYSTEM, orgId: job.orgId },
    );
    return { synced: true, sent: sentCount, ingested: batch.ingested, disconnected: false };
  } catch (error) {
    if (error instanceof DomainError && error.status === 401) {
      await deps.runtime.execute(
        'crm.rep_mailbox.mark_connection',
        {
          connectionId: connection.id,
          expectedConnectedAt: connection.connectedAt,
          status: 'expired',
          statusReason: 'Mailbox token expired during sync',
        },
        { actor: SYSTEM, orgId: job.orgId },
      );
      return { synced: false, sent: sentCount, ingested: 0, disconnected: false };
    }
    throw error;
  }
}

export async function runRepMailboxExtractJob(
  deps: {
    runtime: Runtime;
    dyBundleWriter: (Pick<DyBundleWriter, 'generate'> & Partial<Pick<DyBundleWriter, 'extractMailboxNextStep'>>) | null;
    meter: AiMeter | null;
  },
  job: RepMailboxExtractJob,
): Promise<{ staged: boolean; origin: 'ai' | 'skipped' }> {
  // Retry at most once if a burst source message was decided mid-flight so the newest email's own request
  // is re-extracted cleanly against the refreshed context without resurrecting the decided card (#13316).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ctxData = await deps.runtime.query<ExtractContextResult | null>(
      'crm.rep_mailbox.extract_context',
      { messageId: job.messageId },
      { actor: SYSTEM, orgId: job.orgId },
    );
    if (!ctxData) return { staged: false, origin: 'skipped' };

    // When AI is disabled (kill-switch or unconfigured), skip staging noisy generic fallback follow-up cards;
    // synced emails and manual CRM replies continue working cleanly in the timeline (#13216).
    if (ctxData.aiAllowed === false || !deps.dyBundleWriter?.extractMailboxNextStep || !deps.meter) {
      return { staged: false, origin: 'skipped' };
    }

    const facts: RepMailboxExtractFacts = {
      contactName: ctxData.contactName,
      dealTitle: ctxData.dealTitle,
      currentStageName: ctxData.currentStageName,
      candidateStages: ctxData.candidateStages,
      direction: ctxData.direction,
      subject: ctxData.subject,
      bodyText: ctxData.bodyText,
      sentAtIso: ctxData.sentAtIso,
      ...(ctxData.priorInboundMessages && ctxData.priorInboundMessages.length > 0
        ? { priorInboundMessages: ctxData.priorInboundMessages }
        : {}),
    };

    let proposal: RepMailboxExtractedProposal | null = null;
    try {
      const aiRes = await withAiScope({ orgId: job.orgId, meter: deps.meter }, () =>
        deps.dyBundleWriter!.extractMailboxNextStep!(facts),
      );
      if (aiRes.kind !== 'proposal') {
        if (aiRes.reason === 'TRANSIENT_ERROR') {
          throw new Error('Transient AI failure during rep mailbox extraction');
        }
        // EMPTY, FAILED (budget exhaustion), UNSAFE, TOO_LONG, or INVALID_STAGE:
        // do not stage generic fallback follow-up cards (#13216).
        return { staged: false, origin: 'skipped' };
      }
      proposal = aiRes.proposal;
    } catch (err) {
      if (err instanceof AiBudgetExhaustedError) {
        // Budget exhaustion: skip cleanly without retrying or staging noisy fallback cards (#13216).
        return { staged: false, origin: 'skipped' };
      }
      // Rethrow transient upstream/network errors so pg-boss retries up to retryLimit (#13216).
      throw err;
    }

    const sourceMessageIds = (ctxData.priorInboundMessages ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

    const stagedRes = await deps.runtime.execute<{ proposalId?: string | null; skippedDecidedSource?: boolean }>(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: ctxData.messageId,
        ...(sourceMessageIds.length > 0 ? { sourceMessageIds } : {}),
        kind: proposal.kind,
        summary: proposal.summary,
        proposedTaskTitle: proposal.proposedTaskTitle,
        proposedDueDate: proposal.proposedDueDate,
        proposedStageId: proposal.proposedStageId,
        confidence: proposal.confidence,
        actorOrigin: 'ai',
      },
      { actor: SYSTEM, orgId: job.orgId },
    );

    if (stagedRes?.proposalId) {
      return { staged: true, origin: 'ai' };
    }
    if (stagedRes?.skippedDecidedSource === true && attempt === 0) {
      continue;
    }
    return { staged: false, origin: 'skipped' };
  }
  return { staged: false, origin: 'skipped' };
}

/** Periodic sweep: fails stale sending rows, cleans up orphaned connections, and keyset-sweeps due mailboxes across ticks. */
export async function syncDueRepMailboxes(
  deps: {
    runtime: Runtime;
    broker: CredentialBroker | null;
    workerDb: Db;
    adapters?: Partial<Record<RepMailboxProvider, RepMailboxAdapter>>;
  },
  options?: { resetCursor?: boolean },
): Promise<{
  orphansDropped: number;
  staleSendingFailed: number;
  expiredPendingFailed: number;
  synced: number;
  disconnected: number;
  failed: number;
}> {
  if (options?.resetCursor) sweepCursor = null;

  let staleSendingFailed = 0;
  let expiredPendingFailed = 0;
  let orphansDropped = 0;
  let synced = 0;
  let disconnected = 0;
  let failed = 0;

  const { rows: staleRows } = await sql<{ org_id: string; message_id: string }>`
    SELECT org_id, message_id
      FROM ludy_crm.rep_mailbox_stale_sending_due(${STALE_SENDING_MINUTES}, 200)`.execute(deps.workerDb);
  for (const row of staleRows) {
    try {
      const res = await deps.runtime.execute<{ updated?: boolean }>(
        'crm.rep_mailbox.reply_mark',
        {
          messageId: row.message_id,
          deliveryStatus: 'send_failed',
          expectedDeliveryStatus: 'sending',
          sendError: 'Delivery status unknown after worker interruption; check Sent folder before resending',
        },
        { actor: SYSTEM, orgId: row.org_id },
      );
      if (res?.updated !== false) staleSendingFailed += 1;
    } catch {
      failed += 1;
    }
  }

  const { rows: expiredPendingRows } = await sql<{ org_id: string; message_id: string }>`
    SELECT org_id, message_id
      FROM ludy_crm.rep_mailbox_expired_pending_due(24, 200)`.execute(deps.workerDb);
  for (const row of expiredPendingRows) {
    try {
      const res = await deps.runtime.execute<{ updated?: boolean }>(
        'crm.rep_mailbox.reply_mark',
        {
          messageId: row.message_id,
          deliveryStatus: 'send_failed',
          expectedDeliveryStatus: 'pending_send',
          sendError: 'Reply expired after 24 hours without delivery; please resend manually',
        },
        { actor: SYSTEM, orgId: row.org_id },
      );
      if (res?.updated !== false) expiredPendingFailed += 1;
    } catch {
      failed += 1;
    }
  }

  const { rows: orphanRows } = await sql<{ org_id: string; connection_id: string; reason: string }>`
    SELECT org_id, connection_id, reason
      FROM ludy_crm.rep_mailbox_orphans_due(200)`.execute(deps.workerDb);
  for (const row of orphanRows) {
    try {
      const res = await deps.runtime.execute<{ markedDisconnecting?: boolean }>(
        'crm.rep_mailbox.finish_disconnect',
        {
          connectionId: row.connection_id,
          mode: 'mark_disconnecting',
          reason: row.reason,
        },
        { actor: SYSTEM, orgId: row.org_id },
      );
      if (res?.markedDisconnecting !== false) orphansDropped += 1;
    } catch {
      failed += 1;
    }
  }
  let afterOrg: string | null = sweepCursor?.orgId ?? null;
  let afterId: string | null = sweepCursor?.connectionId ?? null;
  const PAGE_SIZE = 50;
  const MAX_PAGES = 20;
  let reachedEnd = false;

  // Keyset-paginate by (org_id, id) and remember the cursor across sweeps so failing connections
  // never starve healthy mailboxes and fleets > 1,000 connections rotate evenly across ticks.
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { rows: dueRows } = await sql<{ org_id: string; connection_id: string }>`
      SELECT org_id, connection_id
        FROM ludy_crm.rep_mailbox_sync_due(${afterOrg}::uuid, ${afterId}::uuid, ${PAGE_SIZE})`.execute(deps.workerDb);
    if (dueRows.length === 0) {
      reachedEnd = true;
      break;
    }
    for (const row of dueRows) {
      try {
        const res = await runRepMailboxSyncJob(
          {
            runtime: deps.runtime,
            broker: deps.broker,
            workerDb: deps.workerDb,
            ...(deps.adapters ? { adapters: deps.adapters } : {}),
          },
          { orgId: row.org_id, connectionId: row.connection_id },
        );
        if (res.disconnected) disconnected += 1;
        else if (res.synced) synced += 1;
      } catch {
        failed += 1;
      }
    }
    const last = dueRows.at(-1);
    if (!last || dueRows.length < PAGE_SIZE) {
      reachedEnd = true;
      break;
    }
    afterOrg = last.org_id;
    afterId = last.connection_id;
  }

  sweepCursor = reachedEnd || !afterOrg || !afterId ? null : { orgId: afterOrg, connectionId: afterId };
  return { orphansDropped, staleSendingFailed, expiredPendingFailed, synced, disconnected, failed };
}
