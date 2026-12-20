// SPDX-License-Identifier: AGPL-3.0-only
// Client Portal payment bank options and Handover CSAT recovery queries/commands (Wave 35A Slice 1, Refs #10803).
import { sql } from 'kysely';
import {
  auditValue,
  tableWrite,
  zProjectPortalCsatListInput,
  zProjectPortalCsatResolveInput,
  zProjectPortalPaymentBankOptionsInput,
  type ProjectPortalCsatItem,
  type ProjectPortalCsatListResult,
  type ProjectPortalCsatRecoveryStatus,
  type ProjectPortalCsatResolveResult,
  type ProjectPortalCsatTargetKind,
  type ProjectPortalPaymentBankOption,
  type ProjectPortalPaymentBankOptionsResult,
} from '@ludy/kernel-contract';
import { Decimal, bankByCode, vietQrBinOf } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import {
  MANAGERS,
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  memberProfilesMap,
  userOf,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PORTAL_CSAT_COLS = TABLES.ludy_projects.portal_csat_rating;
const PORTAL_CSAT_LIST_LIMIT = 200;

interface PortalCsatRow {
  id: string;
  project_id: string;
  portal_link_id: string;
  target_kind: ProjectPortalCsatTargetKind;
  target_id: string;
  rating: number;
  author_name: string;
  note: string | null;
  allow_testimonial_use: boolean;
  tainted: boolean;
  recovery_status: ProjectPortalCsatRecoveryStatus;
  recovery_note: string | null;
  resolved_by: string | null;
  resolved_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const PORTAL_CSAT_SELECT = [
  'id',
  'project_id',
  'portal_link_id',
  'target_kind',
  'target_id',
  'rating',
  'author_name',
  'note',
  'allow_testimonial_use',
  'tainted',
  'recovery_status',
  'recovery_note',
  'resolved_by',
  'resolved_at',
  'created_at',
  'updated_at',
] as const;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapPortalCsatRow(
  row: PortalCsatRow,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectPortalCsatItem {
  const resolver = row.resolved_by ? profiles.get(row.resolved_by) : undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    portalLinkId: row.portal_link_id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    rating: Number(row.rating),
    authorName: row.author_name,
    note: row.note,
    allowTestimonialUse: Boolean(row.allow_testimonial_use),
    tainted: true,
    recoveryStatus: row.recovery_status,
    recoveryNote: row.recovery_note,
    resolvedBy: row.resolved_by,
    resolvedByName: resolver?.displayName ?? resolver?.email ?? null,
    resolvedAt: row.resolved_at ? toIso(row.resolved_at) : null,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export const projectPortalPaymentBankOptions = defineQuery({
  name: 'projects.portal.payment_bank_options',
  input: zProjectPortalPaymentBankOptionsInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<ProjectPortalPaymentBankOptionsResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const res = await ctx.query('finance.bank_account_number.list', {});
    if (res.status === 'not_installed') {
      return {
        projectId: project.id,
        financeAvailable: false,
        banks: [],
      };
    }

    const rawBanks = Array.isArray(res.value)
      ? (res.value as ReadonlyArray<{
          id?: unknown;
          bankAccount?: unknown;
          accountNumber?: unknown;
          legalEntityId?: unknown;
          bankCode?: unknown;
        }>)
      : [];

    const banks: ProjectPortalPaymentBankOption[] = [];
    for (const row of rawBanks) {
      if (
        typeof row.id !== 'string' ||
        typeof row.bankAccount !== 'string' ||
        typeof row.accountNumber !== 'string' ||
        typeof row.legalEntityId !== 'string'
      ) {
        continue;
      }
      const normalizedCode =
        typeof row.bankCode === 'string' && row.bankCode.trim().length > 0
          ? row.bankCode.trim().toUpperCase()
          : null;
      const vnBank = normalizedCode ? bankByCode(normalizedCode) : undefined;
      banks.push({
        id: row.id,
        bankAccount: row.bankAccount,
        accountNumber: row.accountNumber,
        bankCode: normalizedCode,
        bankName: vnBank?.shortName ?? null,
        legalEntityId: row.legalEntityId,
        vietQrSupported: normalizedCode !== null && vietQrBinOf(normalizedCode) !== undefined,
      });
    }

    return {
      projectId: project.id,
      financeAvailable: true,
      banks,
    };
  },
});

export const projectPortalCsatList = defineQuery({
  name: 'projects.portal.csat.list',
  input: zProjectPortalCsatListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectPortalCsatListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);

    let summaryQuery = ctx.trx
      .selectFrom('ludy_projects.portal_csat_rating')
      .select([
        sql<string>`pg_catalog.count(*)::text`.as('total_count'),
        sql<string | null>`pg_catalog.sum(rating)::text`.as('rating_sum'),
        sql<string>`pg_catalog.count(*) FILTER (WHERE recovery_status = 'needs_recovery')::text`.as('needs_recovery_count'),
        sql<string>`pg_catalog.count(*) FILTER (WHERE recovery_status = 'acknowledged')::text`.as('acknowledged_count'),
        sql<string>`pg_catalog.count(*) FILTER (WHERE recovery_status = 'resolved')::text`.as('resolved_count'),
        sql<string>`pg_catalog.count(*) FILTER (WHERE allow_testimonial_use = true AND rating >= 4)::text`.as(
          'testimonial_opt_in_count',
        ),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    let q = ctx.trx
      .selectFrom('ludy_projects.portal_csat_rating')
      .select(PORTAL_CSAT_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.portalLinkId !== undefined) {
      summaryQuery = summaryQuery.where('portal_link_id', '=', input.portalLinkId);
      q = q.where('portal_link_id', '=', input.portalLinkId);
    }
    if (input.recoveryStatus !== undefined) {
      summaryQuery = summaryQuery.where('recovery_status', '=', input.recoveryStatus);
      q = q.where('recovery_status', '=', input.recoveryStatus);
    }

    const [agg, rows] = await Promise.all([
      summaryQuery.executeTakeFirst(),
      q
        .orderBy(sql`(recovery_status = 'needs_recovery')`, 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(PORTAL_CSAT_LIST_LIMIT)
        .execute(),
    ]);

    const resolverIds = [
      ...new Set(rows.map((r) => r.resolved_by).filter((id): id is string => id !== null)),
    ];
    const profiles = await memberProfilesMap(ctx.trx, resolverIds);
    const ratings = rows.map((r) => mapPortalCsatRow(r, profiles));

    const totalCount = Number(agg?.total_count ?? '0');
    const ratingSum = agg?.rating_sum ? new Decimal(agg.rating_sum) : new Decimal(0);

    return {
      projectId: project.id,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id),
      summary: {
        totalCount,
        averageRating:
          totalCount > 0 ? ratingSum.div(totalCount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2) : null,
        needsRecoveryCount: Number(agg?.needs_recovery_count ?? '0'),
        acknowledgedCount: Number(agg?.acknowledged_count ?? '0'),
        resolvedCount: Number(agg?.resolved_count ?? '0'),
        testimonialOptInCount: Number(agg?.testimonial_opt_in_count ?? '0'),
      },
      ratings,
    };
  },
});

export const projectPortalCsatResolve = defineCommand({
  name: 'projects.portal.csat.resolve',
  input: zProjectPortalCsatResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'portal_csat_rating', [
      'recovery_status',
      'recovery_note',
      'resolved_by',
      'resolved_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.portal_csat_rating', id: input.ratingId }),
  handler: async (ctx, input): Promise<ProjectPortalCsatResolveResult> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_projects.portal_csat_rating')
      .select(PORTAL_CSAT_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', input.projectId)
      .where('id', '=', input.ratingId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('PORTAL_CSAT_NOT_FOUND', 404, 'Không tìm thấy đánh giá khách hàng');
    }

    const project = await loadProject(ctx.trx, ctx.orgId, existing.project_id, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    if (existing.rating > 3 || existing.recovery_status === 'none') {
      throw new DomainError(
        'VALIDATION',
        422,
        'Chỉ áp dụng quy trình khắc phục cho đánh giá thấp từ 1 đến 3 sao',
      );
    }
    if (existing.recovery_status === 'resolved' && input.status === 'acknowledged') {
      throw new DomainError(
        'CONFLICT',
        409,
        'Đánh giá đã hoàn tất xử lý, không thể chuyển về trạng thái tiếp nhận',
      );
    }

    const nextRecoveryNote =
      input.recoveryNote === undefined
        ? existing.recovery_note
        : input.recoveryNote !== null && input.recoveryNote.trim().length > 0
          ? input.recoveryNote.trim()
          : null;

    const updated = await ctx.trx
      .updateTable('ludy_projects.portal_csat_rating')
      .set({
        recovery_status: input.status,
        recovery_note: nextRecoveryNote,
        resolved_by: userId,
        resolved_at: input.status === 'resolved' ? ctx.now : null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(PORTAL_CSAT_SELECT)
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: project.id,
      portalLinkId: updated.portal_link_id,
      ratingId: updated.id,
      rating: updated.rating,
      recoveryStatus: updated.recovery_status,
      recoveryNote: auditValue(PORTAL_CSAT_COLS, 'recovery_note', updated.recovery_note),
    });

    await ctx.activity(
      'projects.project',
      project.id,
      'projects.portal_csat_recovery_updated',
      input.status === 'resolved'
        ? 'Đã hoàn tất xử lý đánh giá thấp từ cổng khách hàng'
        : 'Đã tiếp nhận đánh giá thấp từ cổng khách hàng',
    );

    const profiles = await memberProfilesMap(ctx.trx, updated.resolved_by ? [updated.resolved_by] : []);
    return {
      rating: mapPortalCsatRow(updated, profiles),
    };
  },
});

export const projectPortalCsatCommands = [projectPortalCsatResolve] as const;
export const projectPortalCsatQueries = [projectPortalPaymentBankOptions, projectPortalCsatList] as const;
