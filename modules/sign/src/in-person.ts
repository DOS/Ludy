// SPDX-License-Identifier: AGPL-3.0-only
// In-person host signing ceremony command (Slice 4d, #3820, docs/plan/esign.md):
// starts a short-lived (<= 2h) single-use face-to-face signing session on /-/sign?in_person=1#<token>
// for an active unsigned signer/approver whose routing turn is current, recording host_user_id and
// appending in_person_session_started onto the hash-chained ludy_sign.signing_event ledger.
import { sql } from 'kysely';
import {
  SIGN_IN_PERSON_DEFAULT_TTL_MINUTES,
  SIGN_IN_PERSON_MAX_TTL_MINUTES,
  SIGN_PAGE_PATH,
  zSignInPersonStatusInput,
  zSignSignerStartInPersonInput,
  type SignInPersonStatusOutput,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { appendSigningEvent, parseEventPayload } from './events.ts';
import { assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { assertCanAccessMeetingMinutesEnvelopeRow, assertCanActOnMeetingMinutesEnvelope } from './meeting-visibility.ts';
import { generateRawSigningToken, hashSigningToken } from './sealing.ts';
import { SIGNING_EVENT_WRITE,
  SIGNING_OTP_INVALIDATE_WRITE,
  SIGNING_TOKEN_WRITE,
  SIGN_READERS,
  SIGN_WRITERS,
  actorLabelOfCtx,
  isDirectLinkEnvelopeInTrx,
  userIdOf, type SignCommandList, type SignQueryList } from './shared.ts';

const envelopeTarget = (input: { envelopeId: string }) => ({ type: 'sign.envelope', id: input.envelopeId });

const signerStartInPerson = defineCommand({
  name: 'sign.signer.start_in_person',
  input: zSignSignerStartInPersonInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  // Returns raw single-use in-person signing token once; disallow idempotency replay storage so plaintext tokens are never persisted.
  noIdempotency: true,
  target: envelopeTarget,
  writes: [SIGNING_TOKEN_WRITE, SIGNING_OTP_INVALIDATE_WRITE, SIGNING_EVENT_WRITE],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'status', 'direct_link_id', 'source_kind', 'source_id', 'created_by', 'retained_org_visible', 'retained_reader_ids', 'expires_at', 'source_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);

    if (await isDirectLinkEnvelopeInTrx(ctx.trx, ctx.orgId, row.id, row.direct_link_id)) {
      throw new DomainError(
        'SIGN_IN_PERSON_NOT_SUPPORTED',
        409,
        'In-person host signing is not supported for self-serve direct link or Public Hub envelopes',
      );
    }

    if (row.status !== 'sent' && row.status !== 'in_progress') {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_ACTIVE',
        409,
        'In-person signing can only be started while envelope is sent or in progress',
      );
    }
    if (row.expires_at !== null && new Date(row.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'signer_role', 'status', 'routing_order', 'user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('id', '=', input.signerId)
      .forUpdate()
      .executeTakeFirst();
    if (!signer) {
      throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');
    }
    if (signer.user_id !== null) {
      throw new DomainError(
        'SIGN_IN_PERSON_NOT_SUPPORTED',
        409,
        'Fixed internal countersigner roles cannot use in-person kiosk signing',
      );
    }
    if (signer.signer_role === 'cc') {
      throw new DomainError('SIGN_INVALID_SIGNER', 422, 'In-person signing cannot be started for CC recipients');
    }
    if (signer.status !== 'pending' && signer.status !== 'viewed') {
      throw new DomainError('SIGN_SIGNER_NOT_DUE', 409, 'Signer is not currently awaiting signature');
    }

    const ttlMinutes = Math.min(
      SIGN_IN_PERSON_MAX_TTL_MINUTES,
      Math.max(5, input.expiresInMinutes ?? SIGN_IN_PERSON_DEFAULT_TTL_MINUTES),
    );
    const baseNowMs = ctx.now.getTime();
    const requestedExpiry = new Date(baseNowMs + ttlMinutes * 60_000);
    const expiresAt =
      row.expires_at && new Date(row.expires_at).getTime() < requestedExpiry.getTime()
        ? new Date(row.expires_at)
        : requestedExpiry;
    if (expiresAt.getTime() <= baseNowMs) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }

    const rawToken = generateRawSigningToken();
    const tokenHash = hashSigningToken(rawToken);
    const { rows: minted } = await sql<{ id: string }>`
      SELECT ludy_sign.mint_in_person_signing_token(
        ${row.id}::uuid,
        ${signer.id}::uuid,
        ${tokenHash},
        ${expiresAt}::timestamptz
      ) AS id
    `.execute(ctx.trx);
    const tokenId = minted[0]?.id;
    if (!tokenId) {
      throw new Error('mint_in_person_signing_token returned no id');
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      signerId: signer.id,
      hostUserId: userId,
      eventType: 'in_person_session_started',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        tokenId,
        hostUserId: userId,
        routingOrder: signer.routing_order,
        expiresAt: expiresAt.toISOString(),
      },
      occurredAt: ctx.now,
    });
    ctx.audit({ envelopeId: row.id, signerId: signer.id, tokenId, inPerson: true });

    return {
      envelopeId: row.id,
      signerId: signer.id,
      hostUserId: userId,
      tokenId,
      token: rawToken,
      ceremonyPath: `${SIGN_PAGE_PATH}?in_person=1#${rawToken}`,
      expiresAt: expiresAt.toISOString(),
    };
  },
});

const signSignerInPersonStatusQuery = defineQuery({
  name: 'sign.signer.in_person_status',
  input: zSignInPersonStatusInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignInPersonStatusOutput> => {
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select([
        'id',
        'status',
        'seal_status',
        'certificate_code',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'name', 'status', 'routing_order', 'viewed_at', 'signed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.signerId)
      .executeTakeFirst();
    if (!signer) {
      throw new DomainError('SIGN_SIGNER_NOT_FOUND', 404, 'Signer not found on envelope');
    }

    let activeInPersonExpiresAt: string | null = null;
    if (
      (env.status === 'sent' || env.status === 'in_progress') &&
      (signer.status === 'pending' || signer.status === 'viewed')
    ) {
      const latestInPersonEvent = await ctx.trx
        .selectFrom('ludy_sign.signing_event')
        .select(['payload_json'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('signer_id', '=', signer.id)
        .where('event_type', '=', 'in_person_session_started')
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (latestInPersonEvent) {
        const payload = parseEventPayload(latestInPersonEvent.payload_json);
        const rawExpiresAt =
          payload &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          typeof (payload as Record<string, unknown>).expiresAt === 'string'
            ? ((payload as Record<string, unknown>).expiresAt as string)
            : null;
        if (rawExpiresAt) {
          const parsed = new Date(rawExpiresAt);
          if (Number.isFinite(parsed.getTime()) && parsed.getTime() > Date.now()) {
            activeInPersonExpiresAt = parsed.toISOString();
          }
        }
      }
    }

    const attachmentFields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select([
        'id',
        'label',
        'attachment_file_id',
        'attachment_filename',
        'attachment_content_type',
        'attachment_sha256',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('signer_id', '=', signer.id)
      .where('field_type', '=', 'attachment')
      .where('attachment_file_id', 'is not', null)
      .where('attachment_sha256', 'is not', null)
      .orderBy('page_number', 'asc')
      .orderBy('created_at', 'asc')
      .execute();

    const fieldIds = attachmentFields.map((f) => f.id);
    const kycRows =
      fieldIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_sign.kyc_check')
            .select(['field_id', 'file_id', 'status'])
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', '=', env.id)
            .where('field_id', 'in', fieldIds)
            .execute()
        : [];
    const kycByFieldId = new Map(kycRows.map((k) => [k.field_id, k]));

    const uploadedAttachments = attachmentFields.map((f) => {
      const check = kycByFieldId.get(f.id);
      const kycStatus = check && check.file_id === f.attachment_file_id ? check.status : null;
      return {
        fieldId: f.id,
        label: f.label,
        filename: f.attachment_filename ?? 'attachment',
        contentType: f.attachment_content_type ?? 'application/octet-stream',
        sha256: f.attachment_sha256!,
        kycStatus,
      };
    });

    const otherUnsignedSigners = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'name', 'role_label', 'routing_order'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '!=', signer.id)
      .where('signer_role', '!=', 'cc')
      .where('status', 'in', ['pending', 'viewed', 'waiting'])
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .execute();

    const nextSignerRow = otherUnsignedSigners[0] ?? null;

    return {
      envelopeId: env.id,
      envelopeStatus: env.status,
      sealStatus: env.seal_status,
      certificateCode: env.certificate_code,
      sourceKind: env.source_kind,
      signerId: signer.id,
      signerName: signer.name,
      signerStatus: signer.status,
      viewedAt: signer.viewed_at ? new Date(signer.viewed_at).toISOString() : null,
      signedAt: signer.signed_at ? new Date(signer.signed_at).toISOString() : null,
      activeInPersonExpiresAt,
      uploadedAttachments,
      nextDueSigner: nextSignerRow
        ? {
            id: nextSignerRow.id,
            name: nextSignerRow.name,
            roleLabel: nextSignerRow.role_label,
          }
        : null,
    };
  },
});

export const signInPersonCommands: SignCommandList = [signerStartInPerson];
export const signInPersonQueries: SignQueryList = [signSignerInPersonStatusQuery];
