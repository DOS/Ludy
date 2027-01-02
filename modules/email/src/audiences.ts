// SPDX-License-Identifier: AGPL-3.0-only
// Audiences (static contact lists and saved-filter segments) narrowed to subscribed contacts at send time
// (#544, email plan section 3.6).
import { sql, type Expression, type SqlBool } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { mailAddressHashes } from '@ludy/kernel';
import {
  tableWrite,
  zEmailAudienceCreateCall,
  zEmailAudienceGetInput,
  zEmailAudienceListInput,
  zEmailAudienceMembersMutateCall,
  zEmailAudiencePreviewCountInput,
  zEmailAudienceUpdateCall,
  zEmailSegmentFilter,
  type CrmSegmentBehaviourPartiesResult,
  type CrmSegmentDealPartiesInput,
  type CrmSegmentDealPartiesResult,
  type CrmSegmentLifecyclePartiesInput,
  type CrmSegmentLifecyclePartiesResult,
  type CrmSegmentLoyaltyPartiesInput,
  type CrmSegmentLoyaltyPartiesResult,
  type EmailAudience,
  type EmailAudienceContactPreview,
  type EmailAudienceDetail,
  type EmailAudienceKind,
  type EmailAudienceList,
  type EmailAudiencePreviewCountResult,
  type EmailBehaviourFilter,
  type EmailSegmentFilter,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { emailManifest } from './manifest.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MAX_ACTIVE_AUDIENCES_PER_ORG = 200;
const MS_PER_DAY = 86_400_000;
const SUPPRESSION_LOOKUP_CHUNK = 1_000;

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

export function hasLoyaltySegmentFilter(filter: EmailSegmentFilter): boolean {
  return (
    (filter.loyaltyTiers !== undefined && filter.loyaltyTiers.length > 0) ||
    filter.minLtv !== undefined ||
    typeof filter.repeatBuyer === 'boolean'
  );
}

/**
 * Segments that join CRM behaviour or loyalty signals require k-anonymity masking
 * in MCP audience reads: counts are masked to 0 whenever fewer than
 * `EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE` distinct canonical parties match, preventing
 * multi-email or merged-duplicate parties from bypassing the minimum-person threshold.
 */
export function requiresMcpSegmentPrivacyMask(filter: EmailSegmentFilter): boolean {
  return filter.behaviour !== undefined || hasLoyaltySegmentFilter(filter);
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

export async function resolveDealPartyIds(
  ctx: AudienceQueryContext,
  input: CrmSegmentDealPartiesInput,
): Promise<string[]> {
  if (!ctx.installed('crm')) return [];
  if (ctx.appEnabled && !(await ctx.appEnabled('crm'))) return [];
  try {
    const res = await ctx.query<CrmSegmentDealPartiesResult>('crm.segment.deal_parties', input);
    if (res.status !== 'ok') return [];
    return res.value.partyIds;
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN')) {
      return [];
    }
    throw error;
  }
}

export async function resolveLoyaltyPartyIds(
  ctx: AudienceQueryContext,
  input: CrmSegmentLoyaltyPartiesInput,
): Promise<string[]> {
  if (!ctx.installed('crm')) return [];
  if (ctx.appEnabled && !(await ctx.appEnabled('crm'))) return [];
  const collected: string[] = [];
  let afterPartyId: string | undefined = input.afterPartyId;
  const maxPages = 20;
  try {
    for (let page = 0; page < maxPages; page += 1) {
      const res = await ctx.query<CrmSegmentLoyaltyPartiesResult>(
        'crm.segment.loyalty_parties',
        afterPartyId !== undefined ? { ...input, afterPartyId } : input,
      );
      if (res.status !== 'ok') return [];
      collected.push(...res.value.partyIds);
      const next = res.value.nextAfterPartyId ?? null;
      if (!next) break;
      afterPartyId = next;
    }
    return collected;
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN')) {
      return [];
    }
    throw error;
  }
}

export async function resolveLifecyclePartyIds(
  ctx: AudienceQueryContext,
  input: CrmSegmentLifecyclePartiesInput,
): Promise<string[]> {
  if (!ctx.installed('crm')) return [];
  if (ctx.appEnabled && !(await ctx.appEnabled('crm'))) return [];
  const collected: string[] = [];
  let afterPartyId: string | undefined = input.afterPartyId;
  const maxPages = 20;
  try {
    for (let page = 0; page < maxPages; page += 1) {
      const res = await ctx.query<CrmSegmentLifecyclePartiesResult>(
        'crm.segment.lifecycle_parties',
        afterPartyId !== undefined ? { ...input, afterPartyId } : input,
      );
      if (res.status !== 'ok') return [];
      collected.push(...res.value.partyIds);
      const next = res.value.nextAfterPartyId ?? null;
      if (!next) break;
      afterPartyId = next;
    }
    return collected;
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN')) {
      return [];
    }
    throw error;
  }
}

interface ResolvedSegmentPartySets {
  behaviourPartyIds?: readonly string[];
  dealStagePartyIds?: readonly string[];
  dealStatusPartyIds?: readonly string[];
  combinedLoyaltyPartyIds?: readonly string[];
  loyaltyTiersPartyIds?: readonly string[];
  minLtvPartyIds?: readonly string[];
  repeatBuyerPartyIds?: readonly string[];
  birthdayMonthPartyIds?: readonly string[];
  reorderDuePartyIds?: readonly string[];
}

async function resolveSegmentExternalPartySets(
  ctx: AudienceQueryContext,
  filter: EmailSegmentFilter,
  cache?: Map<string, string[]>,
): Promise<ResolvedSegmentPartySets> {
  const resolved: ResolvedSegmentPartySets = {};

  if (filter.behaviour) {
    const key = `behaviour:${filter.behaviour.preset}:${filter.behaviour.withinDays}`;
    let partyIds = cache?.get(key);
    if (!partyIds) {
      partyIds = await resolveBehaviourPartyIds(ctx, filter.behaviour);
      cache?.set(key, partyIds);
    }
    resolved.behaviourPartyIds = partyIds;
  }

  if (filter.dealStageIds && filter.dealStageIds.length > 0) {
    const sortedStageIds = [...new Set(filter.dealStageIds)].sort();
    const key = `dealStages:${sortedStageIds.join(',')}`;
    let partyIds = cache?.get(key);
    if (!partyIds) {
      partyIds = await resolveDealPartyIds(ctx, { dealStageIds: sortedStageIds });
      cache?.set(key, partyIds);
    }
    resolved.dealStagePartyIds = partyIds;
  }

  if (filter.dealStatus) {
    const key = `dealStatus:${filter.dealStatus}`;
    let partyIds = cache?.get(key);
    if (!partyIds) {
      partyIds = await resolveDealPartyIds(ctx, { dealStatus: filter.dealStatus });
      cache?.set(key, partyIds);
    }
    resolved.dealStatusPartyIds = partyIds;
  }

  const hasLoyaltyTiers = Boolean(filter.loyaltyTiers && filter.loyaltyTiers.length > 0);
  const hasMinLtv = filter.minLtv !== undefined;
  const hasRepeatBuyer = typeof filter.repeatBuyer === 'boolean';
  const matchMode = filter.matchMode ?? 'all';

  if (matchMode === 'all' && (hasLoyaltyTiers || hasMinLtv || hasRepeatBuyer)) {
    const sortedTiers = hasLoyaltyTiers ? [...new Set(filter.loyaltyTiers!)].sort() : undefined;
    const key = `loyaltyAll:${sortedTiers?.join(',') ?? ''}|${filter.minLtv ?? ''}|${hasRepeatBuyer ? (filter.repeatBuyer ? '1' : '0') : ''}`;
    let partyIds = cache?.get(key);
    if (!partyIds) {
      partyIds = await resolveLoyaltyPartyIds(ctx, {
        ...(sortedTiers ? { loyaltyTiers: sortedTiers } : {}),
        ...(hasMinLtv ? { minLtv: filter.minLtv } : {}),
        ...(hasRepeatBuyer ? { repeatBuyer: filter.repeatBuyer } : {}),
      });
      cache?.set(key, partyIds);
    }
    resolved.combinedLoyaltyPartyIds = partyIds;
  } else {
    if (hasLoyaltyTiers) {
      const sortedTiers = [...new Set(filter.loyaltyTiers!)].sort();
      const key = `loyaltyTiers:${sortedTiers.join(',')}`;
      let partyIds = cache?.get(key);
      if (!partyIds) {
        partyIds = await resolveLoyaltyPartyIds(ctx, { loyaltyTiers: sortedTiers });
        cache?.set(key, partyIds);
      }
      resolved.loyaltyTiersPartyIds = partyIds;
    }

    if (hasMinLtv) {
      const key = `minLtv:${filter.minLtv}`;
      let partyIds = cache?.get(key);
      if (!partyIds) {
        partyIds = await resolveLoyaltyPartyIds(ctx, { minLtv: filter.minLtv });
        cache?.set(key, partyIds);
      }
      resolved.minLtvPartyIds = partyIds;
    }

    if (hasRepeatBuyer) {
      const key = `repeatBuyer:${filter.repeatBuyer ? '1' : '0'}`;
      let partyIds = cache?.get(key);
      if (!partyIds) {
        partyIds = await resolveLoyaltyPartyIds(ctx, { repeatBuyer: filter.repeatBuyer });
        cache?.set(key, partyIds);
      }
      resolved.repeatBuyerPartyIds = partyIds;
    }
  }

  if (filter.birthdayMonth !== undefined) {
    const key = `birthdayMonth:${String(filter.birthdayMonth)}`;
    let partyIds = cache?.get(key);
    if (!partyIds) {
      partyIds = await resolveLifecyclePartyIds(ctx, { birthdayMonth: filter.birthdayMonth });
      cache?.set(key, partyIds);
    }
    resolved.birthdayMonthPartyIds = partyIds;
  }

  if (filter.reorderDue === true) {
    const key = 'reorderDue:1';
    let partyIds = cache?.get(key);
    if (!partyIds) {
      partyIds = await resolveLifecyclePartyIds(ctx, { reorderDue: true });
      cache?.set(key, partyIds);
    }
    resolved.reorderDuePartyIds = partyIds;
  }

  return resolved;
}

async function countUnsuppressedEmails(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  emails: readonly string[],
): Promise<number> {
  if (emails.length === 0) return 0;
  const uniqueEmails = [...new Set(emails)];
  const hashesByEmail = await mailAddressHashes(ctx, uniqueEmails);
  const uniqueHashes = [...new Set(hashesByEmail.values())];
  const suppressedHashes = new Set<string>();
  for (let i = 0; i < uniqueHashes.length; i += SUPPRESSION_LOOKUP_CHUNK) {
    const chunk = uniqueHashes.slice(i, i + SUPPRESSION_LOOKUP_CHUNK);
    const sups = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select('to_hash')
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', 'in', chunk)
      // A follow-up email stop (scope `followup`, #12178) is no bar to a campaign (#12195): only `all`, `marketing` and a scope not known here block.
      .where('scope', '<>', 'followup')
      .where('lifted_at', 'is', null)
      .execute();
    for (const s of sups) suppressedHashes.add(s.to_hash);
  }
  let count = 0;
  for (const email of emails) {
    const hash = hashesByEmail.get(email);
    if (!hash || !suppressedHashes.has(hash)) {
      count += 1;
    }
  }
  return count;
}

export interface BehaviourPresetStats {
  memberCount: number;
  distinctPartyCount: number;
}

export async function countBehaviourPresetStats(
  ctx: AudienceQueryContext,
  behaviour: EmailBehaviourFilter,
  topicId?: string,
): Promise<BehaviourPresetStats> {
  const partyIds = await resolveBehaviourPartyIds(ctx, behaviour);
  if (partyIds.length === 0) return { memberCount: 0, distinctPartyCount: 0 };
  let q = ctx.trx
    .selectFrom('ludy_kernel.contact_point as cp')
    .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
    .select([
      sql<string>`count(*)::text`.as('cnt'),
      sql<string>`count(DISTINCT COALESCE(p.duplicate_of, p.id))::text`.as('party_cnt'),
    ])
    .where('cp.org_id', '=', ctx.orgId)
    .where('cp.kind', '=', 'email')
    .where('cp.erased_at', 'is', null)
    .where('cp.value_norm', 'is not', null)
    .where('p.erased_at', 'is', null)
    .where(sql<SqlBool>`cp.party_id = ANY(${[...partyIds]}::uuid[])`);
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
  return {
    memberCount: Number(row?.cnt ?? '0'),
    distinctPartyCount: Number(row?.party_cnt ?? '0'),
  };
}

export async function countBehaviourPresetContacts(
  ctx: AudienceQueryContext,
  behaviour: EmailBehaviourFilter,
  topicId?: string,
): Promise<number> {
  const stats = await countBehaviourPresetStats(ctx, behaviour, topicId);
  return stats.memberCount;
}

function buildAudienceBaseQuery(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  audience: Pick<AudienceRow, 'id' | 'kind' | 'filter'>,
  topicId?: string,
  resolved?: ResolvedSegmentPartySets,
  nowMs: number = Date.now(),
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
    .where('cp.value_norm', 'is not', null)
    .where('p.erased_at', 'is', null);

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
    const matchMode = filter.matchMode ?? 'all';
    const trimmedQuery = filter.query?.trim() ?? '';
    const trimmedAddress = filter.addressQuery?.trim() ?? '';
    const hasRules =
      filter.sourceTrust !== undefined ||
      filter.verifiedOnly === true ||
      filter.partyKind !== undefined ||
      trimmedQuery.length > 0 ||
      filter.topicId !== undefined ||
      filter.behaviour !== undefined ||
      (filter.dealStageIds !== undefined && filter.dealStageIds.length > 0) ||
      filter.dealStatus !== undefined ||
      (filter.companyIds !== undefined && filter.companyIds.length > 0) ||
      trimmedAddress.length > 0 ||
      typeof filter.hasTaxCode === 'boolean' ||
      filter.createdWithinDays !== undefined ||
      filter.receivedWithinDays !== undefined ||
      filter.clickedWithinDays !== undefined ||
      filter.neverEmailed === true ||
      (filter.loyaltyTiers !== undefined && filter.loyaltyTiers.length > 0) ||
      filter.minLtv !== undefined ||
      typeof filter.repeatBuyer === 'boolean' ||
      filter.birthdayMonth !== undefined ||
      filter.reorderDue === true;

    if (hasRules) {
      q = q.where((eb) => {
        const predicates: Expression<SqlBool>[] = [];

        if (filter.sourceTrust) {
          predicates.push(eb('cp.source_trust', '=', filter.sourceTrust));
        }
        if (filter.verifiedOnly) {
          predicates.push(eb('cp.verified_at', 'is not', null));
        }
        if (filter.partyKind) {
          predicates.push(eb('p.kind', '=', filter.partyKind));
        }
        if (trimmedQuery) {
          const lowerNeedle = trimmedQuery.toLowerCase();
          predicates.push(
            sql<SqlBool>`(pg_catalog.strpos(pg_catalog.lower(p.name), ${lowerNeedle}) > 0 OR pg_catalog.strpos(cp.value_norm, ${lowerNeedle}) > 0)`,
          );
        }
        if (filter.topicId) {
          const filterTopicId = filter.topicId;
          predicates.push(
            eb.exists(
              eb
                .selectFrom('ludy_email.subscription as sf')
                .select('sf.id')
                .whereRef('sf.org_id', '=', 'cp.org_id')
                .whereRef('sf.contact_point_id', '=', 'cp.id')
                .where('sf.topic_id', '=', filterTopicId)
                .where('sf.status', '=', 'subscribed'),
            ),
          );
        }
        if (filter.behaviour) {
          const ids = resolved?.behaviourPartyIds;
          if (!ids || ids.length === 0) {
            predicates.push(sql<SqlBool>`false`);
          } else {
            predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
          }
        }
        if (filter.dealStageIds && filter.dealStageIds.length > 0) {
          const ids = resolved?.dealStagePartyIds;
          if (!ids || ids.length === 0) {
            predicates.push(sql<SqlBool>`false`);
          } else {
            predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
          }
        }
        if (filter.dealStatus) {
          const ids = resolved?.dealStatusPartyIds;
          if (!ids || ids.length === 0) {
            predicates.push(sql<SqlBool>`false`);
          } else {
            predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
          }
        }
        const hasAnyLoyaltyRule = hasLoyaltySegmentFilter(filter);
        if (matchMode === 'all' && hasAnyLoyaltyRule) {
          const ids = resolved?.combinedLoyaltyPartyIds;
          if (!ids || ids.length === 0) {
            predicates.push(sql<SqlBool>`false`);
          } else {
            predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
          }
        } else {
          if (filter.loyaltyTiers && filter.loyaltyTiers.length > 0) {
            const ids = resolved?.loyaltyTiersPartyIds;
            if (!ids || ids.length === 0) {
              predicates.push(sql<SqlBool>`false`);
            } else {
              predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
            }
          }
          if (filter.minLtv !== undefined) {
            const ids = resolved?.minLtvPartyIds;
            if (!ids || ids.length === 0) {
              predicates.push(sql<SqlBool>`false`);
            } else {
              predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
            }
          }
          if (typeof filter.repeatBuyer === 'boolean') {
            const ids = resolved?.repeatBuyerPartyIds;
            if (!ids || ids.length === 0) {
              predicates.push(sql<SqlBool>`false`);
            } else {
              predicates.push(sql<SqlBool>`cp.party_id = ANY(${[...ids]}::uuid[])`);
            }
          }
        }
        if (filter.birthdayMonth !== undefined) {
          const ids = resolved?.birthdayMonthPartyIds;
          if (!ids || ids.length === 0) {
            predicates.push(sql<SqlBool>`false`);
          } else {
            predicates.push(sql<SqlBool>`COALESCE(p.duplicate_of, p.id) = ANY(${[...ids]}::uuid[])`);
          }
        }
        if (filter.reorderDue === true) {
          const ids = resolved?.reorderDuePartyIds;
          if (!ids || ids.length === 0) {
            predicates.push(sql<SqlBool>`false`);
          } else {
            predicates.push(sql<SqlBool>`COALESCE(p.duplicate_of, p.id) = ANY(${[...ids]}::uuid[])`);
          }
        }
        if (filter.companyIds && filter.companyIds.length > 0) {
          const uniqueCompanyIds = [...new Set(filter.companyIds)];
          predicates.push(
            eb.or([
              eb('p.company_id', 'in', uniqueCompanyIds),
              eb.and([eb('p.kind', '=', 'organization'), eb('p.id', 'in', uniqueCompanyIds)]),
            ]),
          );
        }
        if (trimmedAddress) {
          predicates.push(
            sql<SqlBool>`(
              p.address IS NOT NULL AND CASE
                WHEN ludy_kernel.search_fold(${trimmedAddress}) = ''
                  THEN pg_catalog.strpos(pg_catalog.lower(p.address), pg_catalog.lower(${trimmedAddress})) > 0
                ELSE pg_catalog.strpos(ludy_kernel.search_fold(p.address), ludy_kernel.search_fold(${trimmedAddress})) > 0
              END
            )`,
          );
        }
        if (typeof filter.hasTaxCode === 'boolean') {
          if (filter.hasTaxCode) {
            predicates.push(sql<SqlBool>`(p.tax_code IS NOT NULL AND pg_catalog.btrim(p.tax_code) <> '')`);
          } else {
            predicates.push(sql<SqlBool>`(p.tax_code IS NULL OR pg_catalog.btrim(p.tax_code) = '')`);
          }
        }
        if (filter.createdWithinDays !== undefined) {
          const createdCutoff = new Date(nowMs - filter.createdWithinDays * MS_PER_DAY);
          predicates.push(eb('p.created_at', '>=', createdCutoff));
        }
        if (filter.receivedWithinDays !== undefined) {
          const receivedCutoff = new Date(nowMs - filter.receivedWithinDays * MS_PER_DAY);
          predicates.push(
            sql<SqlBool>`EXISTS (
              SELECT 1
                FROM ludy_email.campaign_recipient cr
               WHERE cr.org_id = cp.org_id
                 AND cr.contact_point_id = cp.id
                 AND cr.status IN ('sent', 'delivered')
                 AND COALESCE(cr.sent_at, cr.updated_at) >= ${receivedCutoff}
            )`,
          );
        }
        if (filter.clickedWithinDays !== undefined) {
          // Evaluated strictly from org-scoped campaign_recipient + opt-in zero-PII campaign_link clicks
          // (no open-tracking pixels, ADR-0034 / ADR-0053).
          const clickedCutoff = new Date(nowMs - filter.clickedWithinDays * MS_PER_DAY);
          predicates.push(
            sql<SqlBool>`EXISTS (
              SELECT 1
                FROM ludy_email.campaign_recipient cr
                JOIN ludy_email.campaign_link cl
                  ON cl.org_id = cr.org_id
                 AND cl.campaign_id = cr.campaign_id
                 AND ((cr.ab_variant IS NULL AND cl.ab_variant = '') OR cl.ab_variant = cr.ab_variant)
               WHERE cr.org_id = cp.org_id
                 AND cr.contact_point_id = cp.id
                 AND cr.status IN ('sent', 'delivered')
                 AND cl.click_count > 0
                 AND cl.last_clicked_at IS NOT NULL
                 AND cl.last_clicked_at >= ${clickedCutoff}
            )`,
          );
        }
        if (filter.neverEmailed === true) {
          predicates.push(
            sql<SqlBool>`NOT EXISTS (
              SELECT 1
                FROM ludy_email.campaign_recipient cr
               WHERE cr.org_id = cp.org_id
                 AND cr.contact_point_id = cp.id
                 AND (cr.status IN ('sent', 'delivered', 'bounced', 'complained') OR cr.sent_at IS NOT NULL)
            )`,
          );
        }

        return matchMode === 'any' ? eb.or(predicates) : eb.and(predicates);
      });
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
  const resolved = audience.kind === 'segment' ? await resolveSegmentExternalPartySets(ctx, filter) : undefined;
  const { q } = buildAudienceBaseQuery(ctx, audience, topicId, resolved);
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
  const resolved = audience.kind === 'segment' ? await resolveSegmentExternalPartySets(ctx, filter) : undefined;
  const { q } = buildAudienceBaseQuery(ctx, audience, topicId, resolved);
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

export interface AudienceStats {
  memberCount: number;
  /**
   * Count of distinct canonical parties (`COALESCE(p.duplicate_of, p.id)`).
   * Populated only when requested via `ComputeAudienceStatsOptions.distinctPartyCount`
   * (e.g. for privacy-masked behaviour or loyalty segments in MCP reads); otherwise `null`
   * so callers that do not mask skip the SQL `COUNT(DISTINCT ...)` cost.
   */
  distinctPartyCount: number | null;
}

export type DistinctPartyCountMode = 'none' | 'privacy_masked';

export interface ComputeAudienceStatsOptions {
  /**
   * Controls when segment queries compute `COUNT(DISTINCT COALESCE(p.duplicate_of, p.id))`:
   * - `'privacy_masked'` (default): compute only for segments requiring MCP k-anonymity masking
   *   (behaviour or loyalty segments); other segments and static lists skip `COUNT(DISTINCT ...)`
   *   and report `distinctPartyCount: null`.
   * - `'none'`: skip `COUNT(DISTINCT ...)` for all audiences (used by `computeAudienceCounts`).
   */
  distinctPartyCount?: DistinctPartyCountMode;
}

export async function computeAudienceStats(
  ctx: AudienceQueryContext,
  audiences: readonly AudienceRow[],
  options?: ComputeAudienceStatsOptions,
): Promise<Map<string, AudienceStats>> {
  const stats = new Map<string, AudienceStats>();
  const externalCache = new Map<string, string[]>();
  const distinctMode: DistinctPartyCountMode = options?.distinctPartyCount ?? 'privacy_masked';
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
      stats.set(r.audience_id, { memberCount: Number(r.cnt), distinctPartyCount: null });
    }
  }
  const nowMs = Date.now();
  for (const a of audiences) {
    if (a.kind === 'segment') {
      const filter = parseSegmentFilter(a.filter);
      const resolved = await resolveSegmentExternalPartySets(ctx, filter, externalCache);
      const { q } = buildAudienceBaseQuery(ctx, a, undefined, resolved, nowMs);
      const needDistinctPartyCount = distinctMode === 'privacy_masked' && requiresMcpSegmentPrivacyMask(filter);
      if (needDistinctPartyCount) {
        const row = await q
          .clearSelect()
          .select([
            sql<string>`count(*)::text`.as('cnt'),
            sql<string>`count(DISTINCT COALESCE(p.duplicate_of, p.id))::text`.as('party_cnt'),
          ])
          .executeTakeFirst();
        stats.set(a.id, {
          memberCount: Number(row?.cnt ?? '0'),
          distinctPartyCount: Number(row?.party_cnt ?? '0'),
        });
      } else {
        const row = await q.clearSelect().select(sql<string>`count(*)::text`.as('cnt')).executeTakeFirst();
        stats.set(a.id, {
          memberCount: Number(row?.cnt ?? '0'),
          distinctPartyCount: null,
        });
      }
    } else if (!stats.has(a.id)) {
      stats.set(a.id, { memberCount: 0, distinctPartyCount: null });
    }
  }
  return stats;
}

export async function computeAudienceCounts(
  ctx: AudienceQueryContext,
  audiences: readonly AudienceRow[],
): Promise<Map<string, number>> {
  const stats = await computeAudienceStats(ctx, audiences, { distinctPartyCount: 'none' });
  const counts = new Map<string, number>();
  for (const [id, entry] of stats) {
    counts.set(id, entry.memberCount);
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

export interface AudienceContactSampleRow {
  contactPointId: string;
  partyId: string;
}

/**
 * Returns a bounded sample of active (non-erased) email contact points and their parties
 * for an audience (static list or dynamic segment), using indexed lookups.
 */
export async function resolveAudienceContactSample(
  ctx: AudienceQueryContext,
  audience: AudienceRow,
  limit: number,
): Promise<AudienceContactSampleRow[]> {
  const safeLimit = Math.max(1, Math.min(1_000, Math.trunc(limit)));
  if (audience.kind === 'list') {
    const { rows } = await sql<{ contact_point_id: string; party_id: string }>`
      SELECT am.contact_point_id, cp.party_id
        FROM ludy_email.audience_member am
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = am.org_id
         AND cp.id = am.contact_point_id
       WHERE am.org_id = ${ctx.orgId}::uuid
         AND am.audience_id = ${audience.id}::uuid
         AND cp.erased_at IS NULL
       ORDER BY am.created_at DESC, am.contact_point_id ASC
       LIMIT ${safeLimit}`.execute(ctx.trx);
    return rows.map((r) => ({ contactPointId: r.contact_point_id, partyId: r.party_id }));
  }

  const filter = parseSegmentFilter(audience.filter);
  const resolved = await resolveSegmentExternalPartySets(ctx, filter);
  const { q } = buildAudienceBaseQuery(ctx, audience, undefined, resolved);
  const rows = await q.orderBy('cp.updated_at', 'desc').orderBy('cp.id', 'asc').limit(safeLimit).execute();
  return rows.map((r) => ({ contactPointId: r.contact_point_id, partyId: r.party_id }));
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
    const resolved = row.kind === 'segment' ? await resolveSegmentExternalPartySets(ctx, filter) : undefined;
    const { q, effectiveTopicId } = buildAudienceBaseQuery(ctx, row, input.topicId, resolved);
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
        .where('scope', '<>', 'followup')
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
      eligibleCount = await countUnsuppressedEmails(
        ctx,
        eligible.map((c) => c.email),
      );
    }

    return {
      audience: audienceView(row, counts.get(row.id) ?? 0),
      contacts,
      eligibleCount,
    };
  },
});

export const emailAudiencePreviewCount = defineQuery({
  name: 'email.audience.preview_count',
  input: zEmailAudiencePreviewCountInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailAudiencePreviewCountResult> => {
    const filter = parseSegmentFilter(input.filter);
    if (input.topicId) {
      await assertTopicExists(ctx, input.topicId);
    }
    if (filter.topicId && filter.topicId !== input.topicId) {
      await assertTopicExists(ctx, filter.topicId);
    }

    const virtualAudience: Pick<AudienceRow, 'id' | 'kind' | 'filter'> = {
      id: '',
      kind: 'segment',
      filter,
    };
    const nowMs = Date.now();
    const resolved = await resolveSegmentExternalPartySets(ctx, filter);

    const { q: totalQ } = buildAudienceBaseQuery(ctx, virtualAudience, input.topicId, resolved, nowMs);
    const totalRow = await totalQ.clearSelect().select(sql<string>`count(*)::text`.as('cnt')).executeTakeFirst();
    const totalMatched = Number(totalRow?.cnt ?? '0');

    const targetTopicId = input.topicId ?? filter.topicId;
    let subscribedEmails: string[];
    if (targetTopicId) {
      const { q: subQ } = buildAudienceBaseQuery(ctx, virtualAudience, targetTopicId, resolved, nowMs);
      const subRows = await subQ
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_email.subscription as s')
              .select('s.id')
              .whereRef('s.org_id', '=', 'cp.org_id')
              .whereRef('s.contact_point_id', '=', 'cp.id')
              .where('s.topic_id', '=', targetTopicId)
              .where('s.status', '=', 'subscribed'),
          ),
        )
        .clearSelect()
        .select('cp.value_norm as email')
        .execute();
      subscribedEmails = subRows.map((r) => r.email).filter((e): e is string => typeof e === 'string' && e.length > 0);
    } else {
      const { q: anySubQ } = buildAudienceBaseQuery(ctx, virtualAudience, undefined, resolved, nowMs);
      const subRows = await anySubQ
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_email.subscription as s')
              .innerJoin('ludy_email.topic as tp', (j) =>
                j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'),
              )
              .select('s.id')
              .whereRef('s.org_id', '=', 'cp.org_id')
              .whereRef('s.contact_point_id', '=', 'cp.id')
              .where('s.status', '=', 'subscribed')
              .where('tp.archived_at', 'is', null),
          ),
        )
        .clearSelect()
        .select('cp.value_norm as email')
        .execute();
      subscribedEmails = subRows.map((r) => r.email).filter((e): e is string => typeof e === 'string' && e.length > 0);
    }

    const subscribedMailable = await countUnsuppressedEmails(ctx, subscribedEmails);
    return { totalMatched, subscribedMailable };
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
  emailAudiencePreviewCount,
];
