// SPDX-License-Identifier: AGPL-3.0-only
// Least-privilege outbound Zalo ZNS and BYO SMS webhook delivery workers for eSign Wave 35B Slice 102 (#10247, Gap A10).
// - Zero raw OTPs or secrets stored in Postgres; OTPs are minted strictly in memory at atomic claim time.
// - retryLimit: 0 on both queues; ambiguous network/5xx outcomes settle as 'unknown' and remain counted toward monthly caps.
// - Zalo ZNS reaches channels.publishers.zalo_oa.sendZnsTemplate (CHANNELS); BYO SMS reaches postSigned (['tenant_url']).
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import type { SignMessagingDeliveryReadResult } from '@ludy/mod-sign';
import { postSigned, type WakeDeps } from './mcp-wake.ts';

export const SIGN_SMS_WEBHOOK_PROVIDER = 'sign-sms-webhook';

export interface SignMessagingDeliverJob {
  orgId: string;
  deliveryId: string;
}

export interface SealedSignSmsSecret {
  keyId: string;
  envelopeBase64: string;
  hint: string;
}

export function sealSignSmsWebhookSecret(
  broker: CredentialBroker,
  orgId: string,
  plaintextSecret: string,
): SealedSignSmsSecret {
  if (broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  const trimmed = plaintextSecret.trim();
  const sealed = broker.seal(trimmed, {
    orgId,
    provider: SIGN_SMS_WEBHOOK_PROVIDER,
    externalAccountId: orgId,
  });
  const suffix = trimmed.length >= 4 ? trimmed.slice(-4) : '****';
  return {
    keyId: sealed.keyId,
    envelopeBase64: sealed.envelope.toString('base64'),
    hint: `sms_****${suffix}`,
  };
}

export type SignSmsDeliverDeps = WakeDeps & {
  runtime: Runtime;
};

export async function runSignSmsDelivery(
  deps: SignSmsDeliverDeps,
  job: SignMessagingDeliverJob,
): Promise<'sent' | 'failed' | 'unknown' | 'skipped'> {
  const actor = { type: 'system' as const, component: 'sign.messaging.sms' };
  const ctx = { actor, orgId: job.orgId };

  if (!(await deps.runtime.appOn(job.orgId, 'sign', { fresh: true }))) {
    return 'skipped';
  }

  const payload = await deps.runtime.query<SignMessagingDeliveryReadResult | null>(
    'sign.messaging.delivery_read',
    { deliveryId: job.deliveryId },
    ctx,
  );
  if (
    !payload ||
    payload.channel !== 'sms' ||
    !payload.smsWebhookUrl ||
    !payload.smsCredentialKeyId ||
    !payload.smsCredentialEnvelopeBase64
  ) {
    await deps.runtime.execute(
      'sign.messaging.delivery_settle',
      { deliveryId: job.deliveryId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true },
      ctx,
    );
    return 'skipped';
  }

  let secret: string;
  try {
    secret = deps.broker.open(
      {
        keyId: payload.smsCredentialKeyId,
        envelope: Buffer.from(payload.smsCredentialEnvelopeBase64, 'base64'),
      },
      {
        orgId: job.orgId,
        provider: SIGN_SMS_WEBHOOK_PROVIDER,
        externalAccountId: job.orgId,
      },
    );
  } catch (error) {
    const code = error instanceof DomainError ? error.code : 'SMS_CREDENTIAL_ERROR';
    await deps.runtime.execute(
      'sign.messaging.delivery_settle',
      { deliveryId: job.deliveryId, status: 'failed', errorCode: code.slice(0, 64), onlyUnclaimed: true },
      ctx,
    );
    return 'failed';
  }

  const claim = await deps.runtime.execute<{ claimed: boolean }>(
    'sign.messaging.delivery_claim',
    { deliveryId: job.deliveryId },
    ctx,
  );
  if (!claim.claimed) return 'skipped';

  let otpCode: string | null = null;
  let otpExpiresAt: string | null = null;
  if (payload.kind === 'otp') {
    const minted = payload.otpId
      ? await deps.runtime.execute<{ code: string; expiresAt: string } | null>(
          'sign.public.otp_mail_data',
          { signerId: payload.signerId, otpId: payload.otpId },
          ctx,
        )
      : null;
    if (!minted?.code) {
      await deps.runtime.execute(
        'sign.messaging.delivery_settle',
        { deliveryId: job.deliveryId, status: 'failed', errorCode: 'OTP_EXPIRED_BEFORE_SEND' },
        ctx,
      );
      return 'failed';
    }
    otpCode = minted.code;
    otpExpiresAt = minted.expiresAt;
  }

  const body = JSON.stringify({
    deliveryId: payload.deliveryId,
    channel: 'sms',
    kind: payload.kind,
    phone: payload.phone,
    signerName: payload.signerName,
    docTitle: payload.docTitle,
    orgName: payload.orgName,
    ...(payload.kind === 'otp' && otpCode ? { otpCode, expiresAt: otpExpiresAt } : {}),
  });

  let status: number | null = null;
  let errCode: string | null = null;
  try {
    status = await postSigned(deps, {
      url: payload.smsWebhookUrl,
      eventId: payload.deliveryId,
      message: body,
      secrets: [secret],
    });
  } catch (error) {
    errCode = (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'SMS_SEND_ERROR').slice(0, 64);
  }

  if (status !== null && status >= 200 && status < 300) {
    await deps.runtime.execute(
      'sign.messaging.delivery_settle',
      { deliveryId: job.deliveryId, status: 'sent', providerMsgId: `http:${status}`, errorCode: null },
      ctx,
    );
    return 'sent';
  }

  if (status !== null && status >= 400 && status < 500) {
    await deps.runtime.execute(
      'sign.messaging.delivery_settle',
      { deliveryId: job.deliveryId, status: 'failed', providerMsgId: null, errorCode: `HTTP_${status}` },
      ctx,
    );
    return 'failed';
  }

  await deps.runtime.execute(
    'sign.messaging.delivery_settle',
    {
      deliveryId: job.deliveryId,
      status: 'unknown',
      providerMsgId: null,
      errorCode: status !== null ? `HTTP_${status}` : (errCode ?? 'SMS_DELIVERY_UNKNOWN'),
    },
    ctx,
  );
  return 'unknown';
}
