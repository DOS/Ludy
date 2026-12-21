// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): Worker delivery job for HR chat notifications.
// Opens the sealed CredentialBroker envelope inside the worker only, sends link-only PDPL-safe
// Telegram or Slack notifications through egressFetch / @ludy/channel, and classifies outcomes
// cleanly (sent, failed with bounded backoff for retryable errors, ambiguous never retried, skipped).
import {
  minutesHostAllowed,
  parseMinutesUrl,
  sendTelegramText,
  sendZaloOaCsText,
  slackEscape,
  TelegramError,
  ZALO_ACCESS_ERRORS,
  ZALO_INVALID_PARAM,
  ZALO_RATE_LIMITED,
  ZALO_TOKEN_ERRORS,
  ZaloError,
  type Fetch,
  type TelegramChatTarget,
} from '@ludy/channel';
import {
  formatHrChatNotificationText,
  HR_CHAT_PROVIDER,
  isHrChatGroupPayloadSafe,
  type HrChatDeliveryContextRow,
} from '@ludy/kernel-contract';
import {
  DomainError,
  EgressError,
  egressFetch,
  type CredentialBroker,
  type EgressOptions,
  type Runtime,
} from '@ludy/kernel-runtime';

const ACTOR = { type: 'system' as const, component: 'hr.chat' };
const ATTEMPT_MS = 10_000;
const MAX_ANSWER = 4 * 1024;
const HR_CHAT_RETRY_DELAYS_MS = [60_000, 120_000, 240_000] as const;

export interface HrChatJob {
  orgId: string;
  id: string;
}

export interface HrChatJobDeps {
  runtime: Runtime;
  broker?: Pick<CredentialBroker, 'open'> | null;
  publicUrl?: string;
  telegramFetch?: Fetch;
  slackFetch?: typeof fetch;
  zaloFetch?: Fetch;
  egress?: Partial<EgressOptions>;
}

export type HrChatJobResult = 'sent' | 'failed' | 'ambiguous' | 'skipped';

type SealedTargetSecret =
  | { kind: 'telegram'; botToken: string; chatId: string }
  | { kind: 'slack'; webhookUrl: string }
  | { kind: 'zalo_oa'; oaAccessToken: string; oaId?: string };

const codeOf = (error: unknown): string => {
  if (error instanceof DomainError) return error.code;
  if (error instanceof Error) return error.name;
  return 'ERROR';
};

function parseSealedTarget(raw: string): SealedTargetSecret | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.kind === 'telegram' &&
      typeof parsed.botToken === 'string' &&
      typeof parsed.chatId === 'string'
    ) {
      return {
        kind: 'telegram',
        botToken: parsed.botToken,
        chatId: parsed.chatId,
      };
    }
    if (parsed.kind === 'slack' && typeof parsed.webhookUrl === 'string') {
      return { kind: 'slack', webhookUrl: parsed.webhookUrl };
    }
    if (
      parsed.kind === 'zalo_oa' &&
      typeof parsed.oaAccessToken === 'string' &&
      parsed.oaAccessToken.trim().length >= 10
    ) {
      return {
        kind: 'zalo_oa',
        oaAccessToken: parsed.oaAccessToken.trim(),
        ...(typeof parsed.oaId === 'string' && parsed.oaId.trim().length > 0
          ? { oaId: parsed.oaId.trim() }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function resolveDeepLinkUrl(publicUrl: string | undefined, path: string): string | null {
  if (!publicUrl) return null;
  const base = publicUrl.trim().replace(/\/$/, '');
  if (!base.startsWith('https://')) return null;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

const ZALO_ERROR_CODES: Readonly<Record<number, string>> = {
  [-213]: 'ZALO_NOT_FOLLOWER',
  [-232]: 'ZALO_BLOCKED',
  [-223]: 'ZALO_QUOTA',
  [ZALO_INVALID_PARAM]: 'ZALO_BAD_PARAM',
};

function classifyZaloFailure(
  error: unknown,
  nextRetryIso: string | null,
): { outcome: 'failed' | 'ambiguous'; httpStatus: number | null; code: string; nextAttemptAt: string | null } {
  if (error instanceof ZaloError) {
    const httpStatus = error.status >= 100 && error.status <= 599 ? error.status : null;
    const code = error.code;
    if ((code !== undefined && ZALO_TOKEN_ERRORS.has(code)) || error.status === 401) {
      return { outcome: 'failed', httpStatus, code: 'ZALO_TOKEN_REFUSED', nextAttemptAt: null };
    }
    if (code === ZALO_RATE_LIMITED || error.status === 429) {
      return { outcome: 'failed', httpStatus, code: 'ZALO_RATE_LIMITED', nextAttemptAt: nextRetryIso };
    }
    if (code !== undefined && code in ZALO_ERROR_CODES) {
      return { outcome: 'failed', httpStatus, code: ZALO_ERROR_CODES[code]!, nextAttemptAt: null };
    }
    if (code !== undefined && ZALO_ACCESS_ERRORS.has(code)) {
      return { outcome: 'failed', httpStatus, code: 'ZALO_OA_ACCESS', nextAttemptAt: null };
    }
    if (
      error.status >= 500 ||
      (code === undefined && (error.status < 400 || error.status === 408))
    ) {
      return { outcome: 'ambiguous', httpStatus, code: 'ZALO_SERVER_ERROR', nextAttemptAt: null };
    }
    return { outcome: 'failed', httpStatus, code: 'ZALO_REJECTED', nextAttemptAt: null };
  }
  if (error instanceof EgressError) {
    if (error.code === 'blocked' || error.code === 'invalid_url' || error.code === 'redirects') {
      return { outcome: 'failed', httpStatus: null, code: `EGRESS_${error.code.toUpperCase()}`, nextAttemptAt: null };
    }
    if (error.code === 'dns') {
      return { outcome: 'failed', httpStatus: null, code: 'EGRESS_DNS', nextAttemptAt: nextRetryIso };
    }
  }
  if (error instanceof DomainError && error.code === 'EGRESS_FORBIDDEN') {
    return { outcome: 'failed', httpStatus: null, code: 'EGRESS_FORBIDDEN', nextAttemptAt: null };
  }
  return { outcome: 'ambiguous', httpStatus: null, code: 'ZALO_NO_ANSWER', nextAttemptAt: null };
}

async function recordOutcome(
  deps: HrChatJobDeps,
  orgId: string,
  input: {
    id: string;
    outcome: 'begin' | 'sent' | 'failed' | 'ambiguous' | 'skipped' | 'expired';
    httpStatus: number | null;
    code: string | null;
    nextAttemptAt?: string | null;
  },
): Promise<boolean> {
  const ctx = { actor: ACTOR, orgId };
  for (let tries = 1; tries <= 3; tries += 1) {
    try {
      const res = await deps.runtime.execute<{ recorded: boolean }>(
        'hr.chat.delivery.record',
        input,
        ctx,
      );
      return res.recorded;
    } catch (error) {
      console.warn(`[hr-chat] ${input.id.slice(0, 8)} record failed (try ${tries})`, codeOf(error));
    }
  }
  return false;
}

export async function runHrChatJob(
  deps: HrChatJobDeps,
  job: HrChatJob,
): Promise<HrChatJobResult> {
  const ctx = { actor: ACTOR, orgId: job.orgId };
  if (!(await deps.runtime.appOn(job.orgId, 'hr', { fresh: true }))) {
    return 'skipped';
  }

  const row = await deps.runtime.query<HrChatDeliveryContextRow | null>(
    'hr.chat.delivery.context',
    { id: job.id },
    ctx,
  );
  if (!row || (row.status !== 'queued' && row.status !== 'failed')) {
    return 'skipped';
  }

  const skipWith = async (code: string): Promise<HrChatJobResult> => {
    await recordOutcome(deps, job.orgId, {
      id: job.id,
      outcome: 'skipped',
      httpStatus: null,
      code,
    });
    return 'skipped';
  };

  if (!row.channelEnabled) return skipWith('HR_CHAT_CHANNEL_DISABLED');
  if (!row.channelStanding) return skipWith('CHAT_ALERT_OWNER_LEFT');

  if (row.channelKind === 'ludy_messenger') {
    const bodyWithoutUrl = formatHrChatNotificationText({
      lang: 'vi',
      kind: row.kind,
      summaryMeta: row.summaryMeta,
      deepLinkUrl: null,
    });
    if (
      row.recipientUserId !== null ||
      !isHrChatGroupPayloadSafe({
        kind: row.kind,
        summaryMeta: row.summaryMeta,
        deepLinkPath: row.deepLinkPath,
        text: bodyWithoutUrl,
      })
    ) {
      return skipWith('HR_CHAT_PDPL_FORBIDDEN_FIELD');
    }
    const deepLinkUrl = resolveDeepLinkUrl(deps.publicUrl, row.deepLinkPath);
    const text = formatHrChatNotificationText({
      lang: 'vi',
      kind: row.kind,
      summaryMeta: row.summaryMeta,
      deepLinkUrl,
    });
    if (!row.messengerChannelId) return skipWith('HR_CHAT_TARGET_UNREADABLE');
    if (
      !deps.runtime.installed('messenger') ||
      !(await deps.runtime.appOn(job.orgId, 'messenger', { fresh: true }))
    ) {
      return skipWith('HR_CHAT_MESSENGER_DISABLED');
    }

    const begun = await recordOutcome(deps, job.orgId, {
      id: job.id,
      outcome: 'begin',
      httpStatus: null,
      code: null,
    });
    if (!begun) return 'skipped';

    const attemptIndex = row.attempts;
    const nextRetryDelay = HR_CHAT_RETRY_DELAYS_MS[attemptIndex] ?? null;
    const nextRetryIso =
      nextRetryDelay !== null ? new Date(Date.now() + nextRetryDelay).toISOString() : null;

    try {
      await deps.runtime.execute(
        'messenger.message.system_post',
        {
          channelId: row.messengerChannelId,
          body: text,
          clientIdempotencyKey: `hr-chat:${row.id}`,
        },
        ctx,
      );
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'sent',
        httpStatus: 200,
        code: null,
      });
      return 'sent';
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.code === 'NOT_FOUND') {
          await recordOutcome(deps, job.orgId, {
            id: job.id,
            outcome: 'skipped',
            httpStatus: null,
            code: 'HR_CHAT_MESSENGER_NOT_FOUND',
          });
          return 'skipped';
        }
        if (error.code === 'CONFLICT') {
          await recordOutcome(deps, job.orgId, {
            id: job.id,
            outcome: 'skipped',
            httpStatus: null,
            code: 'HR_CHAT_MESSENGER_ARCHIVED',
          });
          return 'skipped';
        }
        if (error.code === 'MODULE_OFF') {
          await recordOutcome(deps, job.orgId, {
            id: job.id,
            outcome: 'skipped',
            httpStatus: null,
            code: 'HR_CHAT_MESSENGER_DISABLED',
          });
          return 'skipped';
        }
      }
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'failed',
        httpStatus: null,
        code: 'HR_CHAT_MESSENGER_ERROR',
        nextAttemptAt: nextRetryIso,
      });
      return 'failed';
    }
  }

  if (row.recipientUserId !== null && (!row.recipientConsented || !row.recipientChatId)) {
    return skipWith('HR_CHAT_CONSENT_REVOKED');
  }
  if (
    row.channelKind === 'zalo_oa' &&
    (!row.recipientUserId || !row.recipientConsented || !row.recipientChatId)
  ) {
    return skipWith('HR_CHAT_RECIPIENT_REQUIRED');
  }

  // Defer external deliveries with backoff when no broker is configured so they never starve ludy_messenger rows.
  if (!deps.broker) {
    const deferred = await recordOutcome(deps, job.orgId, {
      id: job.id,
      outcome: 'begin',
      httpStatus: null,
      code: null,
    });
    if (!deferred) return 'skipped';
    const nextRetryDelay = HR_CHAT_RETRY_DELAYS_MS[row.attempts] ?? 5 * 60_000;
    await recordOutcome(deps, job.orgId, {
      id: job.id,
      outcome: 'failed',
      httpStatus: null,
      code: 'BROKER_NOT_CONFIGURED',
      nextAttemptAt: new Date(Date.now() + nextRetryDelay).toISOString(),
    });
    return 'failed';
  }

  const sealed = await deps.runtime.query<{ keyId: string; envelope: string } | null>(
    'hr.chat.target',
    { channelId: row.channelId },
    ctx,
  );
  if (!sealed) return skipWith('CHAT_ALERT_OWNER_LEFT');

  let secret: SealedTargetSecret | null = null;
  try {
    const raw = deps.broker.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
      { orgId: job.orgId, provider: HR_CHAT_PROVIDER, externalAccountId: row.channelId },
    );
    secret = parseSealedTarget(raw);
  } catch (error) {
    console.warn(`[hr-chat] ${job.id.slice(0, 8)} target open failed`, codeOf(error));
  }
  if (!secret || secret.kind !== row.channelKind) {
    return skipWith('HR_CHAT_TARGET_UNREADABLE');
  }

  const begun = await recordOutcome(deps, job.orgId, {
    id: job.id,
    outcome: 'begin',
    httpStatus: null,
    code: null,
  });
  if (!begun) return 'skipped';

  const deepLinkUrl = resolveDeepLinkUrl(deps.publicUrl, row.deepLinkPath);
  const text = formatHrChatNotificationText({
    lang: 'vi',
    kind: row.kind,
    summaryMeta: row.summaryMeta,
    deepLinkUrl,
  });

  const attemptIndex = row.attempts; // 0-based before increment in DB; record('begin') just incremented
  const nextRetryDelay = HR_CHAT_RETRY_DELAYS_MS[attemptIndex] ?? null;
  const nextRetryIso =
    nextRetryDelay !== null ? new Date(Date.now() + nextRetryDelay).toISOString() : null;

  if (secret.kind === 'telegram') {
    const chatId = row.recipientUserId !== null ? row.recipientChatId! : secret.chatId;
    const target: TelegramChatTarget = { botToken: secret.botToken, chatId };
    try {
      await sendTelegramText(
        target,
        text,
        deps.telegramFetch,
        deepLinkUrl
          ? {
              settings: {
                telegram: {
                  buttons: [[{ text: 'Mở Ludy HR', url: deepLinkUrl }]],
                },
              },
            }
          : undefined,
      );
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'sent',
        httpStatus: 200,
        code: null,
      });
      return 'sent';
    } catch (error) {
      if (error instanceof TelegramError) {
        if (error.status === 429) {
          await recordOutcome(deps, job.orgId, {
            id: job.id,
            outcome: 'failed',
            httpStatus: error.status,
            code: 'TELEGRAM_RATE_LIMITED',
            nextAttemptAt: nextRetryIso,
          });
          return 'failed';
        }
        if (error.status >= 400 && error.status < 500) {
          await recordOutcome(deps, job.orgId, {
            id: job.id,
            outcome: 'failed',
            httpStatus: error.status,
            code: 'TELEGRAM_REJECTED',
            nextAttemptAt: null,
          });
          return 'failed';
        }
        await recordOutcome(deps, job.orgId, {
          id: job.id,
          outcome: 'ambiguous',
          httpStatus: error.status,
          code: 'TELEGRAM_SERVER_ERROR',
          nextAttemptAt: null,
        });
        return 'ambiguous';
      }
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'ambiguous',
        httpStatus: null,
        code: 'TELEGRAM_NO_ANSWER',
        nextAttemptAt: null,
      });
      return 'ambiguous';
    }
  }

  // Zalo OA Customer Care (v3.0/oa/message/cs) via egressFetch + allowlisted openapi.zalo.me
  if (secret.kind === 'zalo_oa') {
    try {
      const fetchFn: Fetch =
        deps.zaloFetch ??
        egressFetch({
          timeoutMs: ATTEMPT_MS,
          maxBytes: MAX_ANSWER,
          overLimit: 'truncate',
          httpsOnly: true,
          userAgent: 'Ludy-HR/1',
          hostAllowed: (host) => host === 'openapi.zalo.me',
          ...deps.egress,
        });
      await sendZaloOaCsText(
        {
          oaAccessToken: secret.oaAccessToken,
          recipientId: row.recipientChatId!,
          ...(secret.oaId ? { oaId: secret.oaId } : {}),
        },
        text,
        fetchFn,
      );
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'sent',
        httpStatus: 200,
        code: null,
      });
      return 'sent';
    } catch (error) {
      const failure = classifyZaloFailure(error, nextRetryIso);
      await recordOutcome(deps, job.orgId, { id: job.id, ...failure });
      return failure.outcome;
    }
  }

  // Slack Incoming Webhook via strict URL check + egress guard (HTTPS hooks.slack.com only, no redirects)
  try {
    const parsedSlack = parseMinutesUrl('slack', secret.webhookUrl);
    if (!parsedSlack || !minutesHostAllowed('slack', parsedSlack.host)) {
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'failed',
        httpStatus: null,
        code: 'SLACK_HOST_FORBIDDEN',
        nextAttemptAt: null,
      });
      return 'failed';
    }

    const fetchFn =
      deps.slackFetch ??
      egressFetch({
        timeoutMs: ATTEMPT_MS,
        maxBytes: MAX_ANSWER,
        overLimit: 'truncate',
        httpsOnly: true,
        userAgent: 'Ludy-HR/1',
        hostAllowed: (host) => minutesHostAllowed('slack', host),
        ...deps.egress,
      });

    const response = await fetchFn(parsedSlack.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: slackEscape(text) }),
    });

    if (response.ok) {
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'sent',
        httpStatus: response.status,
        code: null,
      });
      return 'sent';
    }

    if (response.status === 429) {
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'failed',
        httpStatus: response.status,
        code: 'CHANNEL_RATE_LIMITED',
        nextAttemptAt: nextRetryIso,
      });
      return 'failed';
    }

    if (response.status >= 400 && response.status < 500) {
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'failed',
        httpStatus: response.status,
        code: 'SLACK_REJECTED',
        nextAttemptAt: null,
      });
      return 'failed';
    }

    await recordOutcome(deps, job.orgId, {
      id: job.id,
      outcome: 'ambiguous',
      httpStatus: response.status,
      code: 'SLACK_SERVER_ERROR',
      nextAttemptAt: null,
    });
    return 'ambiguous';
  } catch (error) {
    if (error instanceof EgressError) {
      if (error.code === 'blocked' || error.code === 'invalid_url' || error.code === 'redirects') {
        await recordOutcome(deps, job.orgId, {
          id: job.id,
          outcome: 'failed',
          httpStatus: null,
          code: `EGRESS_${error.code.toUpperCase()}`,
          nextAttemptAt: null,
        });
        return 'failed';
      }
      if (error.code === 'dns' || error.code === 'network') {
        await recordOutcome(deps, job.orgId, {
          id: job.id,
          outcome: 'failed',
          httpStatus: null,
          code: `EGRESS_${error.code.toUpperCase()}`,
          nextAttemptAt: nextRetryIso,
        });
        return 'failed';
      }
    }
    if (error instanceof DomainError && error.code === 'EGRESS_FORBIDDEN') {
      await recordOutcome(deps, job.orgId, {
        id: job.id,
        outcome: 'failed',
        httpStatus: null,
        code: 'EGRESS_FORBIDDEN',
        nextAttemptAt: null,
      });
      return 'failed';
    }
    await recordOutcome(deps, job.orgId, {
      id: job.id,
      outcome: 'ambiguous',
      httpStatus: null,
      code: 'SLACK_NO_ANSWER',
      nextAttemptAt: null,
    });
    return 'ambiguous';
  }
}
