// SPDX-License-Identifier: AGPL-3.0-only
// Signer-side clause Q&A threads (list, reply, resolve, Vy draft source) and tracked revision
// envelope cloning for Ludy eSign Slice 7c-2 (#6022).
import { sql } from 'kysely';
import { z } from 'zod';
import { SIGN_READERS,
  SIGN_WRITERS,
  assertEsignQuotaForCreate,
  assertQuoteDiscountApproved,
  assertSignSourceFileConfidentiality,
  assertValidEnvelopeExpiry,
  getContextEsignQuota,
  parseFieldCondition,
  parseFieldFormula,
  parseFieldOptions,
  parseFieldValidation,
  requireSignSourceFile,
  rethrowSignInvalidSigner,
  serializeFieldCondition,
  serializeFieldFormula,
  serializeFieldOptionsForType,
  serializeFieldValidation,
  SIGNING_EVENT_WRITE,
  SIGNING_OTP_INVALIDATE_WRITE,
  userIdOf, type SignCommandList, type SignQueryList } from './shared.ts';
import { isSignAiStoppedOnTrx } from './ai.ts';
import {
  assertCanUseProjectAcceptanceSource,
  insertEnvelopeGuardingProjectAcceptance,
} from './acceptance.ts';
import { ENVELOPE_DEPOSIT_CONFIG_WRITE, generateUniqueMemoToken } from './deposit.ts';
import { verifySourceDocxProvenance } from './docx-convert.ts';
import { appendSigningEvent } from './events.ts';
import { assertCanAccessEnvelopeRow, assertCanCreateEnvelopeForSource } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import { assertCanAccessMeetingMinutesEnvelopeRow } from './meeting-visibility.ts';
import { listEffectivePlaybookRulesOnTrx } from './playbook.ts';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import {
  tableWrite,
  zId,
  zSignCommentListInput,
  zSignCommentReplyInput,
  zSignCommentResolveInput,
  zSignEnvelopeCreateRevisionInput,
  type SignCommentListResult,
  type SignCommentReplyResult,
  type SignCommentResolveResult,
  type SignEnvelopeCommentRecord,
  type SignEnvelopeCreateRevisionResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const TERMINAL_STATUSES = new Set(['completed', 'declined', 'voided', 'expired']);

export interface SignCommentDraftSource {
  envelopeId: string;
  envelopeTitle: string;
  pageCount: number;
  documentId: string | null;
  docIndex: number;
  comment: {
    id: string;
    pageNumber: number;
    quoteExcerpt: string | null;
    body: string;
    signerName: string;
    signerRoleLabel: string;
  };
  playbookRules: Array<{
    id: string;
    title: string;
    guidance: string;
    severity: 'info' | 'warn' | 'critical';
    matchKeywords: string[];
  }>;
  aiStopped: boolean;
}

const SIGNER_CURRENT_IDENTITY_HASH_SQL = sql<string>`pg_catalog.encode(
  pg_catalog.sha256(
    pg_catalog.convert_to(
      s.org_id::text
        || '|' || s.id::text
        || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
        || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
        || '|' || s.delegation_count::text,
      'UTF8'
    )
  ),
  'hex'
)`;

interface ThreadReplyCheckInput {
  envStatus: string;
  envExpiresAt: Date | null;
  now: Date;
  parentCommentId: string | null;
  authorType: 'signer' | 'member';
  commentStatus: 'open' | 'answered' | 'resolved';
  commentSignerIdentityHash: string | null;
  signerStatus: string;
  signerRequireEmailOtp: boolean;
  signerCurrentIdentityHash: string;
}

function getThreadReplyRejection(
  check: ThreadReplyCheckInput,
): { code: string; status: 409 | 422; message: string } | null {
  if (check.envStatus !== 'sent' && check.envStatus !== 'in_progress') {
    return {
      code: 'SIGN_ENVELOPE_NOT_ACTIVE',
      status: 409,
      message: 'Replies are only allowed while the envelope is active',
    };
  }
  if (check.envExpiresAt && check.envExpiresAt.getTime() <= check.now.getTime()) {
    return {
      code: 'SIGN_ENVELOPE_EXPIRED',
      status: 409,
      message: 'Envelope has expired',
    };
  }
  if (check.parentCommentId !== null || check.authorType !== 'signer') {
    return {
      code: 'SIGN_INVALID_PARENT_COMMENT',
      status: 422,
      message: 'Replies must target a signer question',
    };
  }
  if (check.commentStatus === 'resolved') {
    return {
      code: 'SIGN_COMMENT_RESOLVED',
      status: 409,
      message: 'Cannot reply to a resolved comment thread',
    };
  }
  if (!check.signerRequireEmailOtp) {
    return {
      code: 'SIGN_OTP_REQUIRED',
      status: 409,
      message: 'Signer email OTP verification was disabled; clause Q&A is unavailable',
    };
  }
  if (check.signerStatus !== 'pending' && check.signerStatus !== 'viewed') {
    return {
      code: 'SIGN_SIGNER_ALREADY_COMPLETED',
      status: 409,
      message: 'Signer can no longer view replies',
    };
  }
  if (check.commentSignerIdentityHash !== null && check.commentSignerIdentityHash !== check.signerCurrentIdentityHash) {
    return {
      code: 'SIGN_SIGNER_ALREADY_COMPLETED',
      status: 409,
      message: 'Signer identity changed; replies to prior recipient threads are closed',
    };
  }
  return null;
}

function assertThreadCanAcceptReply(check: ThreadReplyCheckInput): void {
  const err = getThreadReplyRejection(check);
  if (err) {
    throw new DomainError(err.code, err.status, err.message);
  }
}

function formatCommentRow(
  row: {
    id: string;
    envelope_id: string;
    signer_id: string;
    signer_name: string;
    signer_role_label: string;
    signer_status: string;
    signer_require_email_otp: boolean;
    current_identity_hash: string;
    parent_comment_id: string | null;
    document_id: string | null;
    doc_index: number;
    page_number: number;
    quote_excerpt: string | null;
    author_type: 'signer' | 'member';
    author_user_id: string | null;
    author_label: string | null;
    body: string;
    tainted: boolean;
    status: 'open' | 'answered' | 'resolved';
    signer_identity_hash: string | null;
    resolved_by: string | null;
    resolved_at: Date | null;
    created_at: Date;
    updated_at: Date;
  },
  env: { status: string; expires_at: Date | null },
  now: Date,
): SignEnvelopeCommentRecord {
  const canReply =
    getThreadReplyRejection({
      envStatus: env.status,
      envExpiresAt: env.expires_at,
      now,
      parentCommentId: row.parent_comment_id,
      authorType: row.author_type,
      commentStatus: row.status,
      commentSignerIdentityHash: row.signer_identity_hash,
      signerStatus: row.signer_status,
      signerRequireEmailOtp: row.signer_require_email_otp,
      signerCurrentIdentityHash: row.current_identity_hash,
    }) === null;
  return {
    id: row.id,
    envelopeId: row.envelope_id,
    signerId: row.signer_id,
    signerName: row.author_type === 'signer' ? (row.author_label ?? row.signer_name) : row.signer_name,
    signerRoleLabel: row.signer_role_label,
    parentCommentId: row.parent_comment_id,
    documentId: row.document_id,
    docIndex: row.doc_index,
    pageNumber: row.page_number,
    quoteExcerpt: row.quote_excerpt,
    authorType: row.author_type,
    authorUserId: row.author_user_id,
    authorLabel: row.author_label,
    body: row.body,
    tainted: row.tainted,
    status: row.status,
    canReply,
    resolvedBy: row.resolved_by,
    resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function actorLabelForCommand(ctx: CommandContext, userId: string): Promise<string> {
  const { rows } = await sql<{ display_name: string | null; email: string | null }>`
    SELECT display_name, email FROM ludy_kernel.member_profiles(${[userId]}::uuid[]) LIMIT 1
  `.execute(ctx.trx);
  const row = rows[0];
  const raw = (row?.display_name ?? row?.email ?? 'Sender').trim();
  return (raw || 'Sender').slice(0, 200);
}

async function loadEnvelopeForComments(ctx: CommandContext | QueryContext, envelopeId: string, lock = false) {
  let query = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'id',
      'title',
      'status',
      'source_kind',
      'source_id',
      'source_sha256',
      'page_count',
      'expires_at',
      'created_by',
      'retained_org_visible',
      'retained_reader_ids',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', envelopeId);
  if (lock) {
    query = query.forUpdate();
  }
  const env = await query.executeTakeFirst();
  if (!env) {
    throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
  }
  assertCanAccessEnvelopeRow(ctx, env, 'Envelope not found');
  await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Envelope not found');
  return env;
}

const signCommentList = defineQuery({
  name: 'sign.comment.list',
  input: zSignCommentListInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignCommentListResult> => {
    const env = await loadEnvelopeForComments(ctx, input.envelopeId);
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN',
        403,
        'Clause Q&A comments are forbidden on HR contract and meeting minutes envelopes',
      );
    }
    const rows = await ctx.trx
      .selectFrom('ludy_sign.envelope_comment as c')
      .innerJoin('ludy_sign.signer as s', (join) =>
        join.onRef('s.org_id', '=', 'c.org_id').onRef('s.id', '=', 'c.signer_id'),
      )
      .select([
        'c.id',
        'c.envelope_id',
        'c.signer_id',
        's.name as signer_name',
        's.role_label as signer_role_label',
        's.status as signer_status',
        's.require_email_otp as signer_require_email_otp',
        SIGNER_CURRENT_IDENTITY_HASH_SQL.as('current_identity_hash'),
        'c.parent_comment_id',
        'c.document_id',
        'c.doc_index',
        'c.page_number',
        'c.quote_excerpt',
        'c.author_type',
        'c.author_user_id',
        'c.author_label',
        'c.body',
        'c.tainted',
        'c.status',
        'c.signer_identity_hash',
        'c.resolved_by',
        'c.resolved_at',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.envelope_id', '=', env.id)
      .orderBy('c.created_at', 'asc')
      .orderBy('c.id', 'asc')
      .limit(200)
      .execute();
    const now = new Date();
    return {
      comments: rows.map((row) => formatCommentRow(row, env, now)),
    };
  },
});

const signCommentDraftSource = defineQuery({
  name: 'sign.comment.draft_source',
  input: z.strictObject({ envelopeId: zId, commentId: zId }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignCommentDraftSource> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'User context required');
    }
    const env = await loadEnvelopeForComments(ctx, input.envelopeId);
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN',
        403,
        'Clause Q&A comments are forbidden on HR contract and meeting minutes envelopes',
      );
    }

    const commentRow = await ctx.trx
      .selectFrom('ludy_sign.envelope_comment as c')
      .innerJoin('ludy_sign.signer as s', (join) =>
        join.onRef('s.org_id', '=', 'c.org_id').onRef('s.id', '=', 'c.signer_id'),
      )
      .select([
        'c.id',
        'c.parent_comment_id',
        'c.document_id',
        'c.doc_index',
        'c.page_number',
        'c.quote_excerpt',
        'c.author_type',
        'c.author_label',
        'c.body',
        'c.status',
        'c.signer_identity_hash',
        's.name as signer_name',
        's.role_label as signer_role_label',
        's.status as signer_status',
        's.require_email_otp as signer_require_email_otp',
        SIGNER_CURRENT_IDENTITY_HASH_SQL.as('current_identity_hash'),
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.envelope_id', '=', env.id)
      .where('c.id', '=', input.commentId)
      .executeTakeFirst();

    if (!commentRow) {
      throw new DomainError('SIGN_COMMENT_NOT_FOUND', 404, 'Comment not found');
    }

    assertThreadCanAcceptReply({
      envStatus: env.status,
      envExpiresAt: env.expires_at,
      now: new Date(),
      parentCommentId: commentRow.parent_comment_id,
      authorType: commentRow.author_type,
      commentStatus: commentRow.status,
      commentSignerIdentityHash: commentRow.signer_identity_hash,
      signerStatus: commentRow.signer_status,
      signerRequireEmailOtp: commentRow.signer_require_email_otp,
      signerCurrentIdentityHash: commentRow.current_identity_hash,
    });

    const docRow = commentRow.document_id
      ? await ctx.trx
          .selectFrom('ludy_sign.envelope_document')
          .select(['id', 'doc_index', 'page_count'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', env.id)
          .where('id', '=', commentRow.document_id)
          .executeTakeFirst()
      : await ctx.trx
          .selectFrom('ludy_sign.envelope_document')
          .select(['id', 'doc_index', 'page_count'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', env.id)
          .where('doc_index', '=', commentRow.doc_index)
          .executeTakeFirst();

    const [{ items: effectiveRules }, aiStopped] = await Promise.all([
      listEffectivePlaybookRulesOnTrx(ctx.trx, ctx.orgId),
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    ]);
    const rules = effectiveRules.filter((r) => r.active).slice(0, 15);

    return {
      envelopeId: env.id,
      envelopeTitle: env.title,
      pageCount: Math.max(1, docRow?.page_count ?? env.page_count ?? 1),
      documentId: docRow?.id ?? commentRow.document_id ?? null,
      docIndex: docRow?.doc_index ?? commentRow.doc_index,
      comment: {
        id: commentRow.id,
        pageNumber: commentRow.page_number,
        quoteExcerpt: commentRow.quote_excerpt,
        body: commentRow.body,
        signerName: commentRow.author_type === 'signer' ? (commentRow.author_label ?? commentRow.signer_name) : commentRow.signer_name,
        signerRoleLabel: commentRow.signer_role_label,
      },
      playbookRules: rules.map((r) => ({
        id: r.id,
        title: r.title,
        guidance: r.guidance,
        severity: r.severity,
        matchKeywords: [...r.matchKeywords],
      })),
      aiStopped,
    };
  },
});

const signCommentReply = defineCommand({
  name: 'sign.comment.reply',
  input: zSignCommentReplyInput,
  risk: 'R2',
  sideEffect: 'external',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_comment', [
      'org_id',
      'envelope_id',
      'signer_id',
      'parent_comment_id',
      'document_id',
      'doc_index',
      'page_number',
      'quote_excerpt',
      'author_type',
      'author_user_id',
      'author_label',
      'body',
      'tainted',
      'status',
      'signer_identity_hash',
      'created_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input): Promise<SignCommentReplyResult> => {
    const userId = userIdOf(ctx);
    const env = await loadEnvelopeForComments(ctx, input.envelopeId, true);
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN',
        403,
        'Clause Q&A comments are forbidden on HR contract and meeting minutes envelopes',
      );
    }
    if (env.status !== 'sent' && env.status !== 'in_progress') {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_ACTIVE',
        409,
        'Replies are only allowed while the envelope is active',
      );
    }
    if (env.expires_at && env.expires_at.getTime() <= ctx.now.getTime()) {
      throw new DomainError('SIGN_ENVELOPE_EXPIRED', 409, 'Envelope has expired');
    }

    const parent = await ctx.trx
      .selectFrom('ludy_sign.envelope_comment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.parentCommentId)
      .forUpdate()
      .executeTakeFirst();

    if (!parent) {
      throw new DomainError('SIGN_COMMENT_NOT_FOUND', 404, 'Parent comment not found');
    }
    if (parent.parent_comment_id !== null || parent.author_type !== 'signer') {
      throw new DomainError('SIGN_INVALID_PARENT_COMMENT', 422, 'Replies must target a signer question');
    }
    if (parent.status === 'resolved') {
      throw new DomainError('SIGN_COMMENT_RESOLVED', 409, 'Cannot reply to a resolved comment thread');
    }

    const existingReplies = await ctx.trx
      .selectFrom('ludy_sign.envelope_comment')
      .select(['id', 'parent_comment_id'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('parent_comment_id', 'is not', null)
      .execute();
    if (existingReplies.length >= 50) {
      throw new DomainError('SIGN_COMMENT_LIMIT_REACHED', 429, 'Maximum replies per envelope reached');
    }
    if (existingReplies.filter((r) => r.parent_comment_id === parent.id).length >= 10) {
      throw new DomainError('SIGN_COMMENT_LIMIT_REACHED', 429, 'Maximum replies per question thread reached');
    }

    const signer = await ctx.trx
      .selectFrom('ludy_sign.signer as s')
      .select([
        's.id',
        's.name',
        's.role_label',
        's.status',
        's.require_email_otp',
        SIGNER_CURRENT_IDENTITY_HASH_SQL.as('current_identity_hash'),
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', parent.signer_id)
      .executeTakeFirstOrThrow();

    assertThreadCanAcceptReply({
      envStatus: env.status,
      envExpiresAt: env.expires_at,
      now: ctx.now,
      parentCommentId: parent.parent_comment_id,
      authorType: parent.author_type,
      commentStatus: parent.status,
      commentSignerIdentityHash: parent.signer_identity_hash,
      signerStatus: signer.status,
      signerRequireEmailOtp: signer.require_email_otp,
      signerCurrentIdentityHash: signer.current_identity_hash,
    });

    const memberLabel = await actorLabelForCommand(ctx, userId);

    const inserted = await ctx.trx
      .insertInto('ludy_sign.envelope_comment')
      .values({
        org_id: ctx.orgId,
        envelope_id: env.id,
        signer_id: parent.signer_id,
        parent_comment_id: parent.id,
        document_id: parent.document_id,
        doc_index: parent.doc_index,
        page_number: parent.page_number,
        quote_excerpt: null,
        author_type: 'member',
        author_user_id: userId,
        author_label: memberLabel,
        body: input.body,
        tainted: Boolean(input.proposedByAi),
        status: 'answered',
        signer_identity_hash: parent.signer_identity_hash,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'tainted', 'created_at'])
      .executeTakeFirstOrThrow();

    if (parent.status === 'open') {
      await ctx.trx
        .updateTable('ludy_sign.envelope_comment')
        .set({ status: 'answered', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parent.id)
        .execute();
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      signerId: parent.signer_id,
      eventType: 'comment_replied',
      actorType: 'user',
      actorId: userId,
      actorLabel: memberLabel,
      documentSha256: env.source_sha256,
      payloadJson: {
        commentId: inserted.id,
        parentCommentId: parent.id,
        proposedByAi: Boolean(input.proposedByAi),
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId: env.id,
      commentId: inserted.id,
      parentCommentId: parent.id,
      signerId: parent.signer_id,
      proposedByAi: Boolean(input.proposedByAi),
    });

    return {
      commentId: inserted.id,
      parentStatus: 'answered',
      tainted: inserted.tainted,
      createdAt: inserted.created_at.toISOString(),
    };
  },
});

const signCommentResolve = defineCommand({
  name: 'sign.comment.resolve',
  input: zSignCommentResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_comment', [
      'status',
      'resolved_by',
      'resolved_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input): Promise<SignCommentResolveResult> => {
    const userId = userIdOf(ctx);
    const env = await loadEnvelopeForComments(ctx, input.envelopeId, true);
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_COMMENTS_FORBIDDEN',
        403,
        'Clause Q&A comments are forbidden on HR contract and meeting minutes envelopes',
      );
    }

    const comment = await ctx.trx
      .selectFrom('ludy_sign.envelope_comment')
      .select(['id', 'signer_id', 'parent_comment_id', 'status', 'resolved_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.commentId)
      .forUpdate()
      .executeTakeFirst();

    if (!comment) {
      throw new DomainError('SIGN_COMMENT_NOT_FOUND', 404, 'Comment not found');
    }
    if (comment.parent_comment_id !== null) {
      throw new DomainError('SIGN_INVALID_PARENT_COMMENT', 422, 'Only root signer questions can be resolved');
    }
    if (comment.status === 'resolved' && comment.resolved_at) {
      return {
        commentId: comment.id,
        status: 'resolved',
        resolvedAt: comment.resolved_at.toISOString(),
      };
    }

    const memberLabel = await actorLabelForCommand(ctx, userId);

    await ctx.trx
      .updateTable('ludy_sign.envelope_comment')
      .set({
        status: 'resolved',
        resolved_by: userId,
        resolved_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', comment.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: env.id,
      signerId: comment.signer_id,
      eventType: 'comment_resolved',
      actorType: 'user',
      actorId: userId,
      actorLabel: memberLabel,
      documentSha256: env.source_sha256,
      payloadJson: {
        commentId: comment.id,
      },
      occurredAt: ctx.now,
    });

    ctx.audit({
      envelopeId: env.id,
      commentId: comment.id,
      signerId: comment.signer_id,
    });

    return {
      commentId: comment.id,
      status: 'resolved',
      resolvedAt: ctx.now.toISOString(),
    };
  },
});

const envelopeCreateRevision = defineCommand({
  name: 'sign.envelope.create_revision',
  input: zSignEnvelopeCreateRevisionInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'org_id',
      'title',
      'subject',
      'message',
      'status',
      'routing_mode',
      'allow_delegation',
      'source_kind',
      'source_id',
      'parent_envelope_id',
      'relationship_kind',
      'source_file_id',
      'source_storage_key',
      'source_generation',
      'source_sha256',
      'inspect_status',
      'share_summary_with_signers',
      'shared_summary_json',
      'seller_contact_json',
      'auto_remind_before_expiry',
      'expires_at',
      'voided_at',
      'voided_by',
      'void_reason',
      'version',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_document', [
      'org_id',
      'envelope_id',
      'doc_index',
      'title',
      'file_id',
      'storage_key',
      'generation',
      'source_sha256',
      'inspect_status',
      'packet_role',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signer', [
      'org_id',
      'envelope_id',
      'role_key',
      'routing_order',
      'signer_role',
      'role_label',
      'name',
      'email',
      'phone',
      'delivery_mode',
      'require_email_otp',
      'user_id',
      'status',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'field', [
      'org_id',
      'envelope_id',
      'document_id',
      'signer_id',
      'field_type',
      'page_number',
      'x_norm',
      'y_norm',
      'w_norm',
      'h_norm',
      'label',
      'required',
      'proposed_by_ai',
      'font_size_pt',
      'options_json',
      'field_key',
      'condition_json',
      'formula_json',
      'validation_json',
      'created_at',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'signing_token', ['revoked_at', 'revoked_by']),
    SIGNING_OTP_INVALIDATE_WRITE,
    ENVELOPE_DEPOSIT_CONFIG_WRITE,
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input): Promise<SignEnvelopeCreateRevisionResult> => {
    const userId = userIdOf(ctx);
    await assertEsignQuotaForCreate(ctx, getContextEsignQuota(ctx));
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`sign.deposit_profile:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const parent = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.parentEnvelopeId)
      .forUpdate()
      .executeTakeFirst();

    if (!parent) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Parent envelope not found');
    }
    assertCanAccessEnvelopeRow(ctx, parent, 'Parent envelope not found');
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, parent, 'Parent envelope not found');

    if (parent.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_INVALID_PARENT',
        422,
        'Meeting minutes envelopes cannot create revisions here',
      );
    }
    if (parent.status === 'completed') {
      throw new DomainError(
        'SIGN_INVALID_PARENT',
        409,
        'Completed contracts cannot create a revision; create a follow-up addendum or renewal instead',
      );
    }
    if (parent.relationship_kind === 'renewal' || parent.relationship_kind === 'termination') {
      throw new DomainError(
        'SIGN_INVALID_PARENT',
        409,
        'Renewal and termination envelopes cannot be revised directly; create a new follow-up from the completed parent contract instead',
      );
    }

    const canVoidActiveParent = !TERMINAL_STATUSES.has(parent.status);
    if (input.voidParent && canVoidActiveParent) {
      if (parent.created_by !== userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
        throw new DomainError('SIGN_FORBIDDEN', 403, 'Only the envelope creator, owner, or admin can void the parent envelope');
      }
    }

    const childSourceKind = parent.source_kind;
    const childSourceId = parent.source_id;
    if (childSourceKind === 'crm_quote' && childSourceId) await assertQuoteDiscountApproved(ctx, childSourceId, userId);
    assertCanCreateEnvelopeForSource(ctx, childSourceKind);
    await assertCanUseProjectAcceptanceSource(ctx, childSourceKind, childSourceId);

    const expiresAt =
      input.expiresAt !== undefined
        ? input.expiresAt
          ? new Date(input.expiresAt)
          : null
        : parent.expires_at && parent.expires_at.getTime() > ctx.now.getTime()
          ? parent.expires_at
          : null;
    assertValidEnvelopeExpiry(expiresAt, ctx.now);

    const parentDocs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', parent.id)
      .orderBy('doc_index', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const createdEvent = await ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .select('payload_json')
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', parent.id)
      .where('event_type', '=', 'envelope_created')
      .orderBy('seq', 'asc')
      .limit(1)
      .executeTakeFirst();
    const createdPayload =
      createdEvent?.payload_json && typeof createdEvent.payload_json === 'object'
        ? (createdEvent.payload_json as Record<string, unknown>)
        : null;
    if (createdPayload?.pendingDocxMerge === true) {
      const mergeDocIds = Array.isArray(createdPayload.pendingDocxMergeDocIds)
        ? new Set(createdPayload.pendingDocxMergeDocIds.filter((v): v is string => typeof v === 'string'))
        : null;
      const clonedParentDocs = input.sourceFileId ? parentDocs.slice(1) : parentDocs;
      const hasIncompleteMergeDoc =
        clonedParentDocs.length > 0
          ? clonedParentDocs.some(
              (doc) =>
                doc.inspect_status !== 'passed' &&
                (mergeDocIds ? mergeDocIds.has(doc.id) : doc.doc_index === 1),
            )
          : !input.sourceFileId && parent.inspect_status !== 'passed';
      if (hasIncompleteMergeDoc) {
        throw new DomainError(
          'SIGN_INVALID_PARENT',
          409,
          'Cannot create revision until template Word merge completes',
        );
      }
    }

    let primaryFile: { id: string; storage_key: string; generation: string; sha256: string };
    if (input.sourceFileId) {
      const replacement = await requireSignSourceFile(ctx, input.sourceFileId);
      await assertSignSourceFileConfidentiality(ctx, {
        fileId: replacement.id,
        storageKey: replacement.storage_key,
        sourceKind: childSourceKind,
        sourceId: childSourceId,
        envelopeCreatedAt: ctx.now,
        allowTemplate: false,
      });
      if (input.sourceDocxSha256) {
        await verifySourceDocxProvenance(ctx, input.sourceDocxSha256, replacement.sha256);
      }
      primaryFile = replacement;
    } else {
      if (parentDocs.length > 0) {
        primaryFile = {
          id: parentDocs[0]!.file_id,
          storage_key: parentDocs[0]!.storage_key,
          generation: parentDocs[0]!.generation,
          sha256: parentDocs[0]!.source_sha256,
        };
      } else if (parent.source_file_id && parent.source_storage_key && parent.source_generation) {
        primaryFile = {
          id: parent.source_file_id,
          storage_key: parent.source_storage_key,
          generation: parent.source_generation,
          sha256: parent.source_sha256,
        };
      } else {
        throw new DomainError('SIGN_INVALID_PARENT', 422, 'Parent envelope has no source document');
      }
      if (input.sourceDocxSha256) {
        throw new DomainError(
          'SIGN_INVALID_SOURCE_FILE',
          422,
          'sourceDocxSha256 requires a replacement sourceFileId',
        );
      }
      await assertSignSourceFileConfidentiality(ctx, {
        fileId: primaryFile.id,
        storageKey: primaryFile.storage_key,
        sourceKind: childSourceKind,
        sourceId: childSourceId,
        envelopeCreatedAt: ctx.now,
        allowTemplate: true,
      });
    }
    for (const extraDoc of parentDocs.slice(1)) {
      await assertSignSourceFileConfidentiality(ctx, {
        fileId: extraDoc.file_id,
        storageKey: extraDoc.storage_key,
        sourceKind: childSourceKind,
        sourceId: childSourceId,
        envelopeCreatedAt: ctx.now,
        allowTemplate: true,
      });
    }

    const packetFileIds = [primaryFile.id, ...parentDocs.slice(1).map((d) => d.file_id)];
    const uniquePacketFileIds = [...new Set(packetFileIds)];
    const packetFileRows = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'size_bytes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniquePacketFileIds)
      .execute();
    const sizeByFileId = new Map(packetFileRows.map((row) => [row.id, Number(row.size_bytes)]));
    let totalPacketBytes = 0;
    for (const fileId of packetFileIds) {
      const sizeBytes = sizeByFileId.get(fileId);
      if (sizeBytes === undefined || !Number.isFinite(sizeBytes)) {
        throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Packet source file not found');
      }
      totalPacketBytes += sizeBytes;
    }
    if (totalPacketBytes > EXTRACT_LIMITS.maxFileBytes) {
      throw new DomainError(
        'SIGN_PACKET_SIZE_LIMIT',
        422,
        'Total PDF size across packet documents exceeds 25 MiB limit',
      );
    }

    const childTitle = input.title ?? parent.title;
    const childSubject = input.subject !== undefined ? input.subject : parent.subject;
    const childMessage = input.message !== undefined ? input.message : parent.message;

    const child = await insertEnvelopeGuardingProjectAcceptance(childSourceKind, () =>
      ctx.trx
        .insertInto('ludy_sign.envelope')
        .values({
          org_id: ctx.orgId,
          title: childTitle,
          subject: childSubject,
          message: childMessage,
          status: 'draft',
          routing_mode: parent.routing_mode,
          allow_delegation: parent.allow_delegation,
          source_kind: childSourceKind,
          source_id: childSourceId,
          parent_envelope_id: parent.id,
          relationship_kind: 'revision',
          source_file_id: primaryFile.id,
          source_storage_key: primaryFile.storage_key,
          source_generation: primaryFile.generation,
          source_sha256: primaryFile.sha256,
          inspect_status: 'pending',
          share_summary_with_signers: input.sourceFileId ? false : parent.share_summary_with_signers,
          shared_summary_json:
            !input.sourceFileId && parent.shared_summary_json
              ? JSON.stringify(parent.shared_summary_json)
              : null,
          seller_contact_json:
            childSourceKind !== 'hr_contract' && parent.seller_contact_json
              ? JSON.stringify(parent.seller_contact_json)
              : null,
          auto_remind_before_expiry: parent.auto_remind_before_expiry,
          expires_at: expiresAt,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'status', 'inspect_status', 'version'])
        .executeTakeFirstOrThrow(),
    );

    const docSpecs =
      parentDocs.length > 0
        ? parentDocs.map((d, idx) =>
            idx === 0 && input.sourceFileId
              ? {
                  oldId: d.id,
                  docIndex: d.doc_index,
                  title: parentDocs.length === 1 ? childTitle : d.title,
                  fileId: primaryFile.id,
                  storageKey: primaryFile.storage_key,
                  generation: primaryFile.generation,
                  sourceSha256: primaryFile.sha256,
                  packetRole: d.packet_role,
                }
              : {
                  oldId: d.id,
                  docIndex: d.doc_index,
                  title: parentDocs.length === 1 ? childTitle : d.title,
                  fileId: d.file_id,
                  storageKey: d.storage_key,
                  generation: d.generation,
                  sourceSha256: d.source_sha256,
                  packetRole: d.packet_role,
                },
          )
        : [
            {
              oldId: null as string | null,
              docIndex: 1,
              title: childTitle,
              fileId: primaryFile.id,
              storageKey: primaryFile.storage_key,
              generation: primaryFile.generation,
              sourceSha256: primaryFile.sha256,
              packetRole: 'contract' as const,
            },
          ];

    const insertedDocs = await ctx.trx
      .insertInto('ludy_sign.envelope_document')
      .values(
        docSpecs.map((d) => ({
          org_id: ctx.orgId,
          envelope_id: child.id,
          doc_index: d.docIndex,
          title: d.title,
          file_id: d.fileId,
          storage_key: d.storageKey,
          generation: d.generation,
          source_sha256: d.sourceSha256,
          packet_role: d.packetRole,
          inspect_status: 'pending' as const,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'doc_index'])
      .execute();

    const oldDocIdToNew = new Map<string, string>();
    docSpecs.forEach((spec, idx) => {
      const inserted = insertedDocs[idx];
      if (spec.oldId && inserted) {
        oldDocIdToNew.set(spec.oldId, inserted.id);
      }
    });
    const doc1NewId = insertedDocs[0]?.id ?? null;

    const parentSigners = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', parent.id)
      .orderBy('routing_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    if (parentSigners.length > EXTRACT_LIMITS.maxPdfSealSigners) {
      throw new DomainError(
        'SIGN_SIGNER_LIMIT',
        409,
        `An envelope can have at most ${EXTRACT_LIMITS.maxPdfSealSigners} signers`,
      );
    }

    const oldSignerIdToNew = new Map<string, string>();
    if (parentSigners.length > 0) {
      let insertedSigners: Array<{ id: string }>;
      try {
        insertedSigners = await ctx.trx
          .insertInto('ludy_sign.signer')
          .values(
            parentSigners.map((s) => ({
              org_id: ctx.orgId,
              envelope_id: child.id,
              role_key: s.role_key,
              routing_order: s.routing_order,
              signer_role: s.signer_role,
              role_label: s.role_label,
              name: s.name,
              email: s.email,
              phone: s.phone,
              delivery_mode: s.delivery_mode,
              require_email_otp: s.require_email_otp,
              user_id: s.signer_role === 'cc' ? null : (s.user_id ?? null),
              status: 'waiting' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .returning(['id'])
          .execute();
      } catch (err) {
        rethrowSignInvalidSigner(err);
      }

      parentSigners.forEach((s, idx) => {
        const inserted = insertedSigners[idx];
        if (inserted) {
          oldSignerIdToNew.set(s.id, inserted.id);
        }
      });
    }

    const parentFields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select([
        'id',
        'document_id',
        'signer_id',
        'field_type',
        'page_number',
        'x_norm',
        'y_norm',
        'w_norm',
        'h_norm',
        'label',
        'required',
        'proposed_by_ai',
        'font_size_pt',
        'options_json',
        'field_key',
        'condition_json',
        'formula_json',
        'validation_json',
        'value_text',
        'filled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', parent.id)
      .orderBy('page_number', 'asc')
      .orderBy('y_norm', 'asc')
      .orderBy('x_norm', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const fieldInsertEntries = parentFields.flatMap((f) => {
      const newSignerId = oldSignerIdToNew.get(f.signer_id);
      if (!newSignerId) return [];
      const mappedDocId = (f.document_id ? oldDocIdToNew.get(f.document_id) : undefined) ?? doc1NewId;
      return [
        {
          row: {
            org_id: ctx.orgId,
            envelope_id: child.id,
            document_id: mappedDocId,
            signer_id: newSignerId,
            field_type: f.field_type,
            page_number: f.page_number,
            x_norm: String(f.x_norm),
            y_norm: String(f.y_norm),
            w_norm: String(f.w_norm),
            h_norm: String(f.h_norm),
            label: f.label,
            required: f.required,
            proposed_by_ai: f.proposed_by_ai,
            font_size_pt: f.font_size_pt,
            options_json: serializeFieldOptionsForType(f.field_type, parseFieldOptions(f.options_json)),
            field_key: f.field_key,
            condition_json: serializeFieldCondition(f.field_type, parseFieldCondition(f.condition_json)),
            formula_json: serializeFieldFormula(f.field_type, parseFieldFormula(f.formula_json)),
            validation_json: serializeFieldValidation(f.field_type, parseFieldValidation(f.validation_json)),
            created_at: ctx.now,
            updated_at: ctx.now,
          },
          defaultText:
            f.field_type === 'text' && f.filled_at === null && f.value_text !== null
              ? f.value_text
              : null,
        },
      ];
    });
    const fieldInsertValues = fieldInsertEntries.map((entry) => entry.row);

    if (fieldInsertValues.length > 0) {
      const insertedFields = await ctx.trx
        .insertInto('ludy_sign.field')
        .values(fieldInsertValues)
        .returning(['id', 'signer_id'])
        .execute();
      const textDefaults = fieldInsertEntries.flatMap((entry, idx) => {
        const insertedField = insertedFields[idx];
        if (!insertedField || entry.defaultText === null) {
          return [];
        }
        return [
          {
            fieldId: insertedField.id,
            signerId: insertedField.signer_id,
            valueText: entry.defaultText,
          },
        ];
      });
      if (textDefaults.length > 0) {
        await sql`
          SELECT ludy_sign.preserve_draft_field_text_defaults(
            ${child.id}::uuid,
            ${JSON.stringify(textDefaults)}::jsonb
          )
        `.execute(ctx.trx);
      }
    }

    let copiedDeposit = false;
    if (childSourceKind !== 'hr_contract') {
      const parentDeposit = await ctx.trx
        .selectFrom('ludy_sign.envelope_deposit')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', parent.id)
        .executeTakeFirst();

      if (parentDeposit) {
        let validProfileId: string | null = null;
        if (parentDeposit.deposit_profile_id) {
          const profile = await ctx.trx
            .selectFrom('ludy_sign.deposit_profile')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', parentDeposit.deposit_profile_id)
            .executeTakeFirst();
          validProfileId = profile?.id ?? null;
        }
        const freshMemoToken = await generateUniqueMemoToken(ctx);
        const isFormulaDeposit = parentDeposit.amount_mode === 'formula';
        await ctx.trx
          .insertInto('ludy_sign.envelope_deposit')
          .values({
            org_id: ctx.orgId,
            envelope_id: child.id,
            amount: isFormulaDeposit ? null : (parentDeposit.amount !== null ? String(parentDeposit.amount) : null),
            amount_mode: parentDeposit.amount_mode,
            formula_field_key: isFormulaDeposit ? parentDeposit.formula_field_key : null,
            deposit_percent: isFormulaDeposit ? parentDeposit.deposit_percent : null,
            currency: parentDeposit.currency,
            memo_token: freshMemoToken,
            due_days: parentDeposit.due_days,
            deposit_profile_id: validProfileId,
            note: parentDeposit.note,
            created_by: userId,
            updated_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
        copiedDeposit = true;
      }
    }

    const memberLabel = await actorLabelForCommand(ctx, userId);
    let parentVoided = false;

    if (input.voidParent && canVoidActiveParent) {
      const nextParentVersion = parent.version + 1;
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          status: 'voided',
          voided_at: ctx.now,
          voided_by: userId,
          void_reason: 'Superseded by revision',
          version: nextParentVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parent.id)
        .execute();

      await ctx.trx
        .updateTable('ludy_sign.signer')
        .set({ status: 'voided', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', parent.id)
        .where('status', 'in', ['waiting', 'pending', 'viewed'])
        .execute();

      const { rows: revokedRows } = await sql<{ count: number }>`
        SELECT ludy_sign.revoke_envelope_tokens(${parent.id}::uuid) AS count
      `.execute(ctx.trx);
      const revokedTokens = Number(revokedRows[0]?.count ?? 0);

      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: parent.id,
        eventType: 'envelope_voided',
        actorType: 'user',
        actorId: userId,
        actorLabel: memberLabel,
        documentSha256: parent.source_sha256,
        payloadJson: {
          reasonProvided: true,
          revokedTokens,
          supersededByEnvelopeId: child.id,
        },
        occurredAt: ctx.now,
      });
      parentVoided = true;
    } else {
      await appendSigningEvent(ctx.trx, {
        orgId: ctx.orgId,
        envelopeId: parent.id,
        eventType: 'revision_created',
        actorType: 'user',
        actorId: userId,
        actorLabel: memberLabel,
        documentSha256: parent.source_sha256,
        payloadJson: {
          childEnvelopeId: child.id,
        },
        occurredAt: ctx.now,
      });
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: child.id,
      eventType: 'envelope_created',
      actorType: 'user',
      actorId: userId,
      actorLabel: memberLabel,
      documentSha256: primaryFile.sha256,
      payloadJson: {
        routingMode: parent.routing_mode,
        sourceKind: childSourceKind,
        parent_envelope_id: parent.id,
        relationship_kind: 'revision',
        copiedDocumentsCount: insertedDocs.length,
        copiedSignersCount: parentSigners.length,
        copiedFieldsCount: fieldInsertValues.length,
        copiedDeposit,
        ...(input.sourceDocxSha256 ? { sourceDocxSha256: input.sourceDocxSha256 } : {}),
      },
      occurredAt: ctx.now,
    });

    for (const doc of insertedDocs) {
      await ctx.emit('sign.envelope.document_inspect_queued', {
        envelopeId: child.id,
        documentId: doc.id,
      });
    }
    ctx.audit({
      envelopeId: child.id,
      parentEnvelopeId: parent.id,
      relationshipKind: 'revision',
      copiedDocumentsCount: insertedDocs.length,
      copiedSignersCount: parentSigners.length,
      copiedFieldsCount: fieldInsertValues.length,
      copiedDeposit,
      parentVoided,
      ...(input.sourceDocxSha256 ? { sourceDocxSha256: input.sourceDocxSha256 } : {}),
    });

    return {
      envelopeId: child.id,
      status: child.status,
      inspectStatus: child.inspect_status,
      version: child.version,
      parentVoided,
    };
  },
});

export const signCommentQueries: SignQueryList = [signCommentList, signCommentDraftSource];
export const signCommentCommands: SignCommandList = [signCommentReply, signCommentResolve, envelopeCreateRevision];
