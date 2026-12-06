// SPDX-License-Identifier: AGPL-3.0-only
// Audiences (static contact lists and saved-filter segments) narrowed to subscribed contacts at send time
// (#544, email plan section 3.6).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { mailAddressHashes } from '@ludy/kernel';
import {
  tableWrite,
  zEmailAudienceCreateCall,
  zEmailAudienceGetInput,
  zEmailAudienceListInput,
  zEmailAudienceMembersMutateCall,
  zEmailAudienceUpdateCall,
  zEmailSegmentFilter,
  type CrmSegmentBehaviourPartiesResult,
  type EmailAudience,
  type EmailAudienceContactPreview,
  type EmailAudienceDetail,
  type EmailAudienceKind,
  type EmailAudienceList,
  type EmailBehaviourFilter,
  type EmailSegmentFilter,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { emailManifest } from './manifest.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MAX_ACTIVE_AUDIENCES_PER_ORG = 200;

function isHumanUser<T extends Pick<QueryContext, 'actor' | 'agent' | 'memberVy'>>(
  ctx: T,
): ctx is T & {
  actor: { type: 'user'; userId: string };
} {
  return ctx.actor.type === 'user' && !ctx.actor.mcp && !ctx.actor.extension && !ctx.agent && !ctx.memberVy;
}

export interface AudienceRow {
  id: string;
  kind: EmailAudienceKind;
  name: string;
  description: string | null;
  filter: unknown;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export const AUDIENCE_COLS = [
  'id',
  'kind',
  'name',
  'description',
  'filter',
  'archived_at',
  'created_at',
  'updated_at',
] as const;

export function parseSegmentFilter(raw: unknown): EmailSegmentFilter {
  const parsed = zEmailSegmentFilter.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

export function audienceView(row: AudienceRow, memberCount: number): EmailAudience {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    description: row.description,
    filter: row.kind === 'segment' ? parseSegmentFilter(row.filter) : {},
    memberCount,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export interface AudienceCandidateRow {
  contact_point_id: string;
  party_id: string;
  party_name: string;
  email: string | null;
  subscribed: boolean;
}

export type AudienceQueryContext = Pick<QueryContext, 'orgId' | 'trx' | 'query' | 'installed' | 'appEnabled'>;

export async function resolveBehaviourPartyIds(
  ctx: AudienceQueryContext,
  behaviour: EmailBehaviourFilter,
): Promise<string[]> {
  if (!ctx.installed('crm')) return [];
  if (ctx.appEnabled && !(await ctx.appEnabled('crm'))) return [];
  try {
    const res = await ctx.query<CrmSegmentBehaviourPartiesResult>('crm.segment.behaviour_parties', {
      preset: behaviour.preset,
      withinDays: behaviour.withinDays,
    });
    if (res.status !== 'ok') return [];
    return res.value.partyIds;
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN')) {
      return [];
    }
    throw error;
  }
}

export async function countBehaviourPresetContacts(
  ctx: AudienceQueryContext,
  behaviour: EmailBehaviourFilter,
  topicId?: string,
): Promise<number> {
  const partyIds = await resolveBehaviourPartyIds(ctx, behaviour);
  if (partyIds.length === 0) return 0;
  let q = ctx.trx
    .selectFrom('ludy_kernel.contact_point as cp')
    .select(sql<string>`count(*)::text`.as('cnt'))
    .where('cp.org_id', '=', ctx.orgId)
    .where('cp.kind', '=', 'email')
    .where('cp.erased_at', 'is', null)
    .where('cp.value_norm', 'is not', null)
    .where('cp.party_id', 'in', partyIds);
  if (topicId) {
    q = q.where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_email.subscription as s')
          .select('s.id')
          .whereRef('s.org_id', '=', 'cp.org_id')
          .whereRef('s.contact_point_id', '=', 'cp.id')
          .where('s.topic_id', '=', topicId)
          .where('s.status', '=', 'subscribed'),
      ),
    );
  }
  const row = await q.executeTakeFirst();
  return Number(row?.cnt ?? '0');
}

function buildAudienceBaseQuery(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  audience: Pick<AudienceRow, 'id' | 'kind' | 'filter'>,
  topicId?: string,
  behaviourPartyIds?: readonly string[],
) {
  const filter = audience.kind === 'segment' ? parseSegmentFilter(audience.filter) : {};
  const effectiveTopicId = topicId ?? filter.topicId;

  let q = ctx.trx
    .selectFrom('ludy_kernel.contact_point as cp')
    .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
    .select([
      'cp.id as contact_point_id',
      'cp.party_id',
      'p.name as party_name',
      'cp.value_norm as email',
    ])
    .where('cp.org_id', '=', ctx.orgId)
    .where('cp.kind', '=', 'email')
    .where('cp.erased_at', 'is', null)
    .where('cp.value_norm', 'is not', null);

  if (audience.kind === 'list') {
    q = q.where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_email.audience_member as am')
          .select('am.id')
          .whereRef('am.org_id', '=', 'cp.org_id')
          .where('am.audience_id', '=', audience.id)
          .whereRef('am.contact_point_id', '=', 'cp.id'),
      ),
    );
  } else {
    if (filter.sourceTrust) {
      q = q.where('cp.source_trust', '=', filter.sourceTrust);
    }
    if (filter.verifiedOnly) {
      q = q.where('cp.verified_at', 'is not', null);
    }
    if (filter.partyKind) {
      q = q.where('p.kind', '=', filter.partyKind);
    }
    if (filter.query && filter.query.trim()) {
      const needle = `%${filter.query.trim().toLowerCase()}%`;
      q = q.where((eb) => eb.or([eb(sql<string>`pg_catalog.lower(p.name)`, 'like', needle), eb('cp.value_norm', 'like', needle)]));
    }
    if (filter.topicId) {
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_email.subscription as sf')
            .select('sf.id')
            .whereRef('sf.org_id', '=', 'cp.org_id')
            .whereRef('sf.contact_point_id', '=', 'cp.id')
            .where('sf.topic_id', '=', filter.topicId!)
            .where('sf.status', '=', 'subscribed'),
        ),
      );
    }
    if (filter.behaviour) {
      if (!behaviourPartyIds || behaviourPartyIds.length === 0) {
        q = q.where(sql<boolean>`false`);
      } else {
        q = q.where('cp.party_id', 'in', [...behaviourPartyIds]);
      }
    }
  }

  return { q, effectiveTopicId };
}

export async function countSubscribedAudienceCandidates(
  ctx: AudienceQueryContext,
  audience: Pick<AudienceRow, 'id' | 'kind' | 'filter'>,
  topicId: string,
): Promise<number> {
  const filter = audience.kind === 'segment' ? parseSegmentFilter(audience.filter) : {};
  const behaviourPartyIds = filter.behaviour ? await resolveBehaviourPartyIds(ctx, filter.behaviour) : undefined;
  const { q } = buildAudienceBaseQuery(ctx, audience, topicId, behaviourPartyIds);
  const row = await q
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_email.subscription as s')
          .select('s.id')
          .whereRef('s.org_id', '=', 'cp.org_id')
          .whereRef('s.contact_point_id', '=', 'cp.id')
          .where('s.topic_id', '=', topicId)
          .where('s.status', '=', 'subscribed'),
      ),
    )
    .clearSelect()
    .select(sql<string>`count(*)::text`.as('cnt'))
    .executeTakeFirst();
  return Number(row?.cnt ?? '0');
}

export async function resolveSubscribedAudienceCandidates(
  ctx: AudienceQueryContext,
  audience: Pick<AudienceRow, 'id' | 'kind' | 'filter'>,
  topicId: string,
): Promise<Array<{ contactPointId: string; partyId: string; partyName: string; email: string }>> {
  const filter = audience.kind === 'segment' ? parseSegmentFilter(audience.filter) : {};
  const behaviourPartyIds = filter.behaviour ? await resolveBehaviourPartyIds(ctx, filter.behaviour) : undefined;
  const { q } = buildAudienceBaseQuery(ctx, audience, topicId, behaviourPartyIds);
  const rows = await q
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_email.subscription as s')
          .select('s.id')
          .whereRef('s.org_id', '=', 'cp.org_id')
          .whereRef('s.contact_point_id', '=', 'cp.id')
          .where('s.topic_id', '=', topicId)
          .where('s.status', '=', 'subscribed'),
      ),
    )
    .orderBy('cp.id', 'asc')
    .execute();

  return rows
    .filter((r): r is typeof r & { email: string } => typeof r.email === 'string' && r.email.length > 0)
    .map((r) => ({
      contactPointId: r.contact_point_id,
      partyId: r.party_id,
      partyName: r.party_name,
      email: r.email,
    }));
}

export async function computeAudienceCounts(
  ctx: AudienceQueryContext,
  audiences: readonly AudienceRow[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const behaviourCache = new Map<string, string[]>();
  const listIds = audiences.filter((a) => a.kind === 'list').map((a) => a.id);
  if (listIds.length > 0) {
    const rows = await ctx.trx
      .selectFrom('ludy_email.audience_member as am')
      .innerJoin('ludy_kernel.contact_point as cp', (j) =>
        j.onRef('cp.org_id', '=', 'am.org_id').onRef('cp.id', '=', 'am.contact_point_id'),
      )
      .select(['am.audience_id', sql<string>`count(*)::text`.as('cnt')])
      .where('am.org_id', '=', ctx.orgId)
      .where('am.audience_id', 'in', listIds)
      .where('cp.erased_at', 'is', null)
      .groupBy('am.audience_id')
      .execute();
    for (const r of rows) {
      counts.set(r.audience_id, Number(r.cnt));
    }
  }
  for (const a of audiences) {
    if (a.kind === 'segment') {
      const filter = parseSegmentFilter(a.filter);
      let behaviourPartyIds: string[] | undefined;
      if (filter.behaviour) {
        const key = `${filter.behaviour.preset}:${filter.behaviour.withinDays}`;
        let cached = behaviourCache.get(key);
        if (!cached) {
          cached = await resolveBehaviourPartyIds(ctx, filter.behaviour);
          behaviourCache.set(key, cached);
        }
        behaviourPartyIds = cached;
      }
      const { q } = buildAudienceBaseQuery(ctx, a, undefined, behaviourPartyIds);
      const row = await q.clearSelect().select(sql<string>`count(*)::text`.as('cnt')).executeTakeFirst();
      counts.set(a.id, Number(row?.cnt ?? '0'));
    } else if (!counts.has(a.id)) {
      counts.set(a.id, 0);
    }
  }
  return counts;
}

async function assertTopicExists(ctx: Pick<QueryContext, 'orgId' | 'trx'>, topicId: string): Promise<void> {
  const topic = await ctx.trx
    .selectFrom('ludy_email.topic')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', topicId)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (!topic) {
    throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề tiếp thị đang hoạt động này');
  }
}

export async function loadAudienceRow(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  id: string,
): Promise<AudienceRow> {
  const row = (await ctx.trx
    .selectFrom('ludy_email.audience')
    .select([...AUDIENCE_COLS])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', id)
    .executeTakeFirst()) as AudienceRow | undefined;
  if (!row) {
    throw new DomainError('AUDIENCE_NOT_FOUND', 404, 'Không tìm thấy tệp người nhận này');
  }
  return row;
}

export const emailAudienceList = defineQuery({
  name: 'email.audience.list',
  input: zEmailAudienceListInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailAudienceList> => {
    let q = ctx.trx
      .selectFrom('ludy_email.audience')
      .select([...AUDIENCE_COLS])
      .where('org_id', '=', ctx.orgId);
    if (!input.includeArchived) {
      q = q.where('archived_at', 'is', null);
    }
    const rows = (await q.orderBy('created_at', 'desc').execute()) as AudienceRow[];
    const counts = await computeAudienceCounts(ctx, rows);
    return {
      audiences: rows.map((row) => audienceView(row, counts.get(row.id) ?? 0)),
    };
  },
});

export const emailAudienceGet = defineQuery({
  name: 'email.audience.get',
  input: zEmailAudienceGetInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailAudienceDetail> => {
    const row = await loadAudienceRow(ctx, input.id);
    const counts = await computeAudienceCounts(ctx, [row]);
    const limit = input.limit ?? 50;
    const filter = row.kind === 'segment' ? parseSegmentFilter(row.filter) : {};
    const behaviourPartyIds = filter.behaviour ? await resolveBehaviourPartyIds(ctx, filter.behaviour) : undefined;
    const { q, effectiveTopicId } = buildAudienceBaseQuery(ctx, row, input.topicId, behaviourPartyIds);
    const candidates = await q.orderBy('cp.updated_at', 'desc').orderBy('cp.id', 'asc').limit(limit).execute();

    const cpIds = candidates.map((c) => c.contact_point_id);
    const subSet = new Set<string>();
    if (effectiveTopicId && cpIds.length > 0) {
      const subs = await ctx.trx
        .selectFrom('ludy_email.subscription')
        .select('contact_point_id')
        .where('org_id', '=', ctx.orgId)
        .where('topic_id', '=', effectiveTopicId)
        .where('contact_point_id', 'in', cpIds)
        .where('status', '=', 'subscribed')
        .execute();
      for (const s of subs) subSet.add(s.contact_point_id);
    }

    const emails = [...new Set(candidates.map((c) => c.email).filter((e): e is string => Boolean(e)))];
    const hashByEmail = await mailAddressHashes(ctx, emails);
    const hashes = [...new Set(hashByEmail.values())];
    const suppressedHashes = new Set<string>();
    if (hashes.length > 0) {
      const sups = await ctx.trx
        .selectFrom('ludy_kernel.mail_suppression')
        .select('to_hash')
        .where('org_id', '=', ctx.orgId)
        .where('to_hash', 'in', hashes)
        .where('lifted_at', 'is', null)
        .execute();
      for (const s of sups) suppressedHashes.add(s.to_hash);
    }

    const contacts: EmailAudienceContactPreview[] = candidates.map((c) => {
      const h = c.email ? hashByEmail.get(c.email) : undefined;
      return {
        contactPointId: c.contact_point_id,
        partyId: c.party_id,
        partyName: c.party_name,
        email: c.email,
        subscribedToTopic: effectiveTopicId ? subSet.has(c.contact_point_id) : null,
        suppressed: h ? suppressedHashes.has(h) : false,
      };
    });

    let eligibleCount = counts.get(row.id) ?? 0;
    if (input.topicId) {
      const eligible = await resolveSubscribedAudienceCandidates(ctx, row, input.topicId);
      const allEmails = [...new Set(eligible.map((c) => c.email))];
      const eligibleHashes = await mailAddressHashes(ctx, allEmails);
      const uniqueHashes = [...new Set(eligibleHashes.values())];
      const supSet = new Set<string>();
      if (uniqueHashes.length > 0) {
        const sups = await ctx.trx
          .selectFrom('ludy_kernel.mail_suppression')
          .select('to_hash')
          .where('org_id', '=', ctx.orgId)
          .where('to_hash', 'in', uniqueHashes)
          .where('lifted_at', 'is', null)
          .execute();
        for (const s of sups) supSet.add(s.to_hash);
      }
      eligibleCount = eligible.filter((c) => {
        const h = eligibleHashes.get(c.email);
        return !h || !supSet.has(h);
      }).length;
    }

    return {
      audience: audienceView(row, counts.get(row.id) ?? 0),
      contacts,
      eligibleCount,
    };
  },
});

export const emailAudienceCreate = defineCommand({
  name: 'email.audience.create',
  input: zEmailAudienceCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'audience', [
      'kind',
      'name',
      'description',
      'filter',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailAudience> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới tạo được tệp người nhận');
    }
    const actorUserId = ctx.actor.userId;

    const activeCountRow = await ctx.trx
      .selectFrom('ludy_email.audience')
      .select(sql<string>`count(*)::text`.as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (Number(activeCountRow?.cnt ?? '0') >= MAX_ACTIVE_AUDIENCES_PER_ORG) {
      throw new DomainError('AUDIENCE_LIMIT', 409, `Mỗi tổ chức có tối đa ${MAX_ACTIVE_AUDIENCES_PER_ORG} tệp người nhận đang hoạt động`);
    }

    const filter = input.kind === 'segment' ? (input.filter ?? {}) : {};
    if (input.kind === 'list' && input.filter && Object.keys(input.filter).length > 0) {
      throw new DomainError('VALIDATION', 422, 'Danh sách tĩnh không sử dụng bộ lọc động');
    }
    if (filter.topicId) {
      await assertTopicExists(ctx, filter.topicId);
    }

    let inserted: AudienceRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_email.audience')
        .values({
          org_id: ctx.orgId,
          kind: input.kind,
          name: input.name,
          description: input.description ?? null,
          filter: JSON.stringify(filter),
          created_by: actorUserId,
        })
        .returning([...AUDIENCE_COLS])
        .executeTakeFirstOrThrow()) as AudienceRow;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new DomainError('AUDIENCE_EXISTS', 409, 'Đã có một tệp người nhận trùng tên này');
      }
      throw error;
    }

    const counts = await computeAudienceCounts(ctx, [inserted]);
    ctx.audit({ audienceId: inserted.id, kind: inserted.kind });
    return audienceView(inserted, counts.get(inserted.id) ?? 0);
  },
});

export const emailAudienceUpdate = defineCommand({
  name: 'email.audience.update',
  input: zEmailAudienceUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'audience', ['name', 'description', 'filter', 'archived_at', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailAudience> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới sửa được tệp người nhận');
    }
    const existing = (await ctx.trx
      .selectFrom('ludy_email.audience')
      .select([...AUDIENCE_COLS])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as AudienceRow | undefined;
    if (!existing) {
      throw new DomainError('AUDIENCE_NOT_FOUND', 404, 'Không tìm thấy tệp người nhận này');
    }

    if (existing.kind === 'list' && input.filter && Object.keys(input.filter).length > 0) {
      throw new DomainError('VALIDATION', 422, 'Danh sách tĩnh không sử dụng bộ lọc động');
    }
    const nextFilter = existing.kind === 'segment' ? (input.filter ?? parseSegmentFilter(existing.filter)) : {};
    if (nextFilter.topicId) {
      await assertTopicExists(ctx, nextFilter.topicId);
    }

    const nextArchivedAt =
      input.archived === undefined ? existing.archived_at : input.archived ? (existing.archived_at ?? ctx.now) : null;

    let updated: AudienceRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_email.audience')
        .set({
          name: input.name ?? existing.name,
          description: input.description !== undefined ? input.description : existing.description,
          filter: JSON.stringify(nextFilter),
          archived_at: nextArchivedAt,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning([...AUDIENCE_COLS])
        .executeTakeFirstOrThrow()) as AudienceRow;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new DomainError('AUDIENCE_EXISTS', 409, 'Đã có một tệp người nhận trùng tên này');
      }
      throw error;
    }

    const counts = await computeAudienceCounts(ctx, [updated]);
    ctx.audit({ audienceId: updated.id, archived: updated.archived_at !== null });
    return audienceView(updated, counts.get(updated.id) ?? 0);
  },
});

export const emailAudienceMembersAdd = defineCommand({
  name: 'email.audience.members.add',
  input: zEmailAudienceMembersMutateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'audience_member', ['audience_id', 'contact_point_id', 'added_by'])],
  handler: async (ctx, input): Promise<{ added: number; alreadyPresent: number }> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới thêm người vào danh sách');
    }
    const actorUserId = ctx.actor.userId;

    const audience = await loadAudienceRow(ctx, input.audienceId);
    if (audience.archived_at !== null) {
      throw new DomainError('AUDIENCE_ARCHIVED', 409, 'Tệp người nhận đã được lưu trữ');
    }
    if (audience.kind !== 'list') {
      throw new DomainError('AUDIENCE_LIST_REQUIRED', 422, 'Chỉ thêm từng liên hệ vào danh sách tĩnh');
    }

    const uniqueIds = [...new Set(input.contactPointIds)];
    const validContacts = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', uniqueIds)
      .where('kind', '=', 'email')
      .where('erased_at', 'is', null)
      .where('value_norm', 'is not', null)
      .execute();

    if (validContacts.length !== uniqueIds.length) {
      throw new DomainError('CONTACT_NOT_FOUND', 404, 'Một hoặc nhiều địa chỉ email liên hệ không tồn tại hoặc đã bị xóa');
    }

    const inserted = await ctx.trx
      .insertInto('ludy_email.audience_member')
      .values(
        uniqueIds.map((cpId) => ({
          org_id: ctx.orgId,
          audience_id: audience.id,
          contact_point_id: cpId,
          added_by: actorUserId,
        })),
      )
      .onConflict((oc) => oc.columns(['org_id', 'audience_id', 'contact_point_id']).doNothing())
      .returning('id')
      .execute();

    ctx.audit({ audienceId: audience.id, requested: uniqueIds.length, added: inserted.length });
    return {
      added: inserted.length,
      alreadyPresent: uniqueIds.length - inserted.length,
    };
  },
});

export const emailAudienceMembersRemove = defineCommand({
  name: 'email.audience.members.remove',
  input: zEmailAudienceMembersMutateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'audience_member', ['audience_id', 'contact_point_id'])],
  handler: async (ctx, input): Promise<{ removed: number }> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới gỡ người khỏi danh sách');
    }
    const audience = await loadAudienceRow(ctx, input.audienceId);
    if (audience.kind !== 'list') {
      throw new DomainError('AUDIENCE_LIST_REQUIRED', 422, 'Chỉ xóa từng liên hệ khỏi danh sách tĩnh');
    }
    const uniqueIds = [...new Set(input.contactPointIds)];
    const deleted = await ctx.trx
      .deleteFrom('ludy_email.audience_member')
      .where('org_id', '=', ctx.orgId)
      .where('audience_id', '=', audience.id)
      .where('contact_point_id', 'in', uniqueIds)
      .returning('id')
      .execute();

    ctx.audit({ audienceId: audience.id, removed: deleted.length });
    return { removed: deleted.length };
  },
});

export const audienceCommands = [
  emailAudienceCreate,
  emailAudienceUpdate,
  emailAudienceMembersAdd,
  emailAudienceMembersRemove,
];

export const audienceQueries = [
  emailAudienceList,
  emailAudienceGet,
];
