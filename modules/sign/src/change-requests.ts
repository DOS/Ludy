// SPDX-License-Identifier: AGPL-3.0-only
// Counterparty clause change-request thread before signing for Ludy eSign Wave 38B Slice 108 (#11871).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_READERS,
  SIGN_WRITERS,
  userIdOf,
  type SignCommandList,
  type SignQueryList,
} from './shared.ts';
import { isSignAiStoppedOnTrx } from './ai.ts';
import { assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import {
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanActOnMeetingMinutesEnvelope,
} from './meeting-visibility.ts';
import { listEffectivePlaybookRulesOnTrx } from './playbook.ts';
import {
  tableWrite,
  zId,
  zSignEnvelopeChangeRequestResolveInput,
  zSignEnvelopeChangeRequestsListInput,
  type SignEnvelopeChangeRequestItem,
  type SignEnvelopeChangeRequestResolveResult,
  type SignEnvelopeChangeRequestsListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

export interface SignChangeRequestSummarySource {
  envelopeId: string;
  envelopeTitle: string;
  pageCount: number;
  requests: Array<{
    id: string;
    pageNumber: number;
    clauseExcerpt: string;
    comment: string;
    signerName: string;
    signerRoleLabel: string;
  }>;
  playbookRules: Array<{
    id: string;
    title: string;
    guidance: string;
    severity: 'info' | 'warn' | 'critical';
    matchKeywords: string[];
  }>;
  pages: Array<{
    page: number;
    text: string;
  }>;
  aiStopped: boolean;
}

async function loadEnvelopeForChangeRequests(
  ctx: CommandContext | QueryContext,
  envelopeId: string,
  lock = false,
) {
  let query = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'id',
      'title',
      'status',
      'source_kind',
      'source_id',
      'page_count',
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

const signEnvelopeChangeRequestsList = defineQuery({
  name: 'sign.envelope.change_requests.list',
  input: zSignEnvelopeChangeRequestsListInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignEnvelopeChangeRequestsListResult> => {
    const env = await loadEnvelopeForChangeRequests(ctx, input.envelopeId);

    const [rows, openCountRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_change_request as r')
        .innerJoin('ludy_sign.signer as s', (join) =>
          join.onRef('s.org_id', '=', 'r.org_id').onRef('s.id', '=', 'r.signer_id'),
        )
        .select([
          'r.id',
          'r.envelope_id',
          'r.signer_id',
          's.name as signer_name',
          's.role_label as signer_role_label',
          'r.page_number',
          'r.clause_excerpt',
          'r.comment',
          'r.author_label',
          'r.status',
          'r.resolved_by',
          'r.resolved_at',
          'r.created_at',
          'r.updated_at',
        ])
        .where('r.org_id', '=', ctx.orgId)
        .where('r.envelope_id', '=', env.id)
        .orderBy(sql`CASE WHEN r.status = 'open' THEN 0 ELSE 1 END`, 'asc')
        .orderBy('r.created_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(200)
        .execute(),
      ctx.trx
        .selectFrom('ludy_sign.envelope_change_request')
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .where('status', '=', 'open')
        .executeTakeFirst(),
    ]);

    const items: SignEnvelopeChangeRequestItem[] = rows.map((row) => ({
      id: row.id,
      envelopeId: row.envelope_id,
      signerId: row.signer_id,
      signerName: row.author_label || row.signer_name,
      signerRoleLabel: row.signer_role_label,
      pageNumber: row.page_number,
      clauseExcerpt: row.clause_excerpt,
      comment: row.comment,
      status: row.status,
      resolvedBy: row.resolved_by,
      resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));

    const openCount = Number(openCountRow?.cnt ?? '0');
    return { items, openCount };
  },
});

const signEnvelopeChangeRequestResolve = defineCommand({
  name: 'sign.envelope.change_request.resolve',
  input: zSignEnvelopeChangeRequestResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_change_request', [
      'status',
      'resolved_by',
      'resolved_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SignEnvelopeChangeRequestResolveResult> => {
    const userId = userIdOf(ctx);
    const env = await loadEnvelopeForChangeRequests(ctx, input.envelopeId, true);
    assertCanActOnMeetingMinutesEnvelope(ctx, env, userId);

    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_change_request')
      .select(['id', 'signer_id', 'status', 'resolved_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('SIGN_CHANGE_REQUEST_NOT_FOUND', 404, 'Change request not found');
    }

    if (row.status === input.status && row.resolved_at) {
      return {
        requestId: row.id,
        status: input.status,
        resolvedAt: row.resolved_at.toISOString(),
      };
    }

    if (row.status !== 'open') {
      throw new DomainError(
        'SIGN_CHANGE_REQUEST_ALREADY_RESOLVED',
        409,
        'Change request has already been resolved with a different status',
      );
    }

    await ctx.trx
      .updateTable('ludy_sign.envelope_change_request')
      .set({
        status: input.status,
        resolved_by: userId,
        resolved_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      envelopeId: env.id,
      requestId: row.id,
      signerId: row.signer_id,
      status: input.status,
    });

    return {
      requestId: row.id,
      status: input.status,
      resolvedAt: ctx.now.toISOString(),
    };
  },
});

const signEnvelopeChangeRequestsSummarySource = defineQuery({
  name: 'sign.envelope.change_requests.summary_source',
  input: z.strictObject({ envelopeId: zId }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignChangeRequestSummarySource> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'User context required');
    }
    const env = await loadEnvelopeForChangeRequests(ctx, input.envelopeId);
    if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
      throw new DomainError(
        'SIGN_CONFIDENTIAL_AI_FORBIDDEN',
        403,
        'AI Playbook summary is forbidden on HR contract and meeting minutes envelopes',
      );
    }

    const [rows, { items: effectiveRules }, aiStopped] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.envelope_change_request as r')
        .innerJoin('ludy_sign.signer as s', (join) =>
          join.onRef('s.org_id', '=', 'r.org_id').onRef('s.id', '=', 'r.signer_id'),
        )
        .select([
          'r.id',
          'r.page_number',
          'r.clause_excerpt',
          'r.comment',
          'r.author_label',
          's.name as signer_name',
          's.role_label as signer_role_label',
        ])
        .where('r.org_id', '=', ctx.orgId)
        .where('r.envelope_id', '=', env.id)
        .where('r.status', '=', 'open')
        .orderBy('r.created_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(20)
        .execute(),
      listEffectivePlaybookRulesOnTrx(ctx.trx, ctx.orgId),
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
    ]);

    const citedPageNumbers = [...new Set(rows.map((r) => r.page_number))];
    const [citedPageRows, fallbackPageRows] = await Promise.all([
      citedPageNumbers.length > 0
        ? ctx.trx
            .selectFrom('ludy_sign.envelope_page_text')
            .select(['global_page_number', 'page_text'])
            .where('org_id', '=', ctx.orgId)
            .where('envelope_id', '=', env.id)
            .where('global_page_number', 'in', citedPageNumbers)
            .orderBy('global_page_number', 'asc')
            .limit(10)
            .execute()
        : Promise.resolve([]),
      ctx.trx
        .selectFrom('ludy_sign.envelope_page_text')
        .select(['global_page_number', 'page_text'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .orderBy('global_page_number', 'asc')
        .limit(10)
        .execute(),
    ]);

    const seenPages = new Set<number>();
    const prioritizedPages: Array<{ page: number; text: string }> = [];
    for (const p of [...citedPageRows, ...fallbackPageRows]) {
      if (prioritizedPages.length >= 10) break;
      if (seenPages.has(p.global_page_number) || p.page_text.trim().length === 0) continue;
      seenPages.add(p.global_page_number);
      prioritizedPages.push({ page: p.global_page_number, text: p.page_text });
    }

    const rules = effectiveRules.filter((r) => r.active).slice(0, 15);
    return {
      envelopeId: env.id,
      envelopeTitle: env.title,
      pageCount: Math.max(1, env.page_count ?? 1),
      requests: rows.map((row) => ({
        id: row.id,
        pageNumber: row.page_number,
        clauseExcerpt: row.clause_excerpt,
        comment: row.comment,
        signerName: row.author_label || row.signer_name,
        signerRoleLabel: row.signer_role_label,
      })),
      playbookRules: rules.map((r) => ({
        id: r.id,
        title: r.title,
        guidance: r.guidance,
        severity: r.severity,
        matchKeywords: [...r.matchKeywords],
      })),
      pages: prioritizedPages,
      aiStopped,
    };
  },
});

export const signChangeRequestCommands: SignCommandList = [signEnvelopeChangeRequestResolve];
export const signChangeRequestQueries: SignQueryList = [
  signEnvelopeChangeRequestsList,
  signEnvelopeChangeRequestsSummarySource,
];
