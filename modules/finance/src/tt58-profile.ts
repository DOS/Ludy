// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC micro-enterprise profile commands and queries (issue #8905, TT58-1; parent #8461).
// View-Over-TT133 pattern mirroring modules/finance/src/household.ts:
// - finance.tt58.profile_get (ALL roles): returns the active profile on a date/year plus append-only history and eligibility.
// - finance.tt58.profile_set (owner/admin, user-only, R1, metadata-only ctx.audit): inserts a dated append-only row
//   (enabled: true opt-in or enabled: false non-destructive opt-out) aligned to fiscal-year start >= 2026-07-01,
//   for non-household entities on TT133 books, outside locked periods.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  TT58_EFFECTIVE_FLOOR,
  vietnamToday,
  zTt58ProfileGetInput,
  zTt58ProfileSetInput,
  type BooksRegimeCode,
  type Tt58ProfileRow,
  type Tt58ProfileView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  earliestTt58EffectiveFrom,
  isTt58FiscalYearStart,
  resolveTt58AsOfDate,
  tt58Eligibility,
} from './domain/tt58-profile.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

async function readFiscalYearEndMonth(ctx: Ctx, entityKind: string): Promise<number> {
  if (entityKind === 'household') return 12;
  const profile = await ctx.trx
    .selectFrom('ludy_kernel.tax_profile')
    .select('fiscal_year_end_month')
    .where('org_id', '=', ctx.orgId)
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  return profile?.fiscal_year_end_month ?? 12;
}

async function readBooksRegimeAt(ctx: Ctx, entityId: string, date: string): Promise<BooksRegimeCode> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.legal_entity_books')
    .select('regime')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .where('effective_from', '<=', date)
    .orderBy('effective_from', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row?.regime === 'tt99' ? 'tt99' : 'tt133';
}

function mapProfileRow(row: {
  id: string;
  effective_from: string;
  enabled: boolean;
  vat_method: 'deduction' | 'percentage';
  cit_method: 'income' | 'percentage';
  created_at: Date;
}): Tt58ProfileRow {
  return {
    id: row.id,
    effectiveFrom: row.effective_from,
    enabled: row.enabled,
    vatMethod: row.vat_method,
    citMethod: row.cit_method,
    createdAt: row.created_at.toISOString(),
  };
}

export async function readTt58ProfileView(
  ctx: Ctx,
  entityId: string,
  params: { date?: string | undefined; year?: number | undefined; today: string },
): Promise<Tt58ProfileView> {
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'kind'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', entityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân');
  }

  const fiscalYearEndMonth = await readFiscalYearEndMonth(ctx, entity.kind);
  const date = resolveTt58AsOfDate({
    date: params.date,
    year: params.year,
    fiscalYearEndMonth,
    today: params.today,
  });
  const booksRegime = await readBooksRegimeAt(ctx, entityId, date);
  const { eligible, ineligibleReason } = tt58Eligibility(entity.kind, booksRegime);

  const lockRow = await ctx.trx
    .selectFrom('ludy_finance.period_lock')
    .select('locked_through')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .executeTakeFirst();
  const lockedThrough = lockRow?.locked_through ?? null;

  const rows = await ctx.trx
    .selectFrom('ludy_finance.micro_enterprise_profile')
    .select(['id', 'effective_from', 'enabled', 'vat_method', 'cit_method', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityId)
    .orderBy('effective_from', 'desc')
    .execute();

  const history = rows.map(mapProfileRow);
  const active = history.find((r) => r.effectiveFrom <= date) ?? null;
  const latestEffectiveFrom = history[0]?.effectiveFrom ?? null;
  const earliestEffectiveFrom = earliestTt58EffectiveFrom({
    fiscalYearEndMonth,
    latestEffectiveFrom,
    lockedThrough,
  });

  return {
    legalEntityId: entity.id,
    entityName: entity.name,
    entityKind: entity.kind,
    booksRegime,
    fiscalYearEndMonth,
    date,
    eligible,
    ineligibleReason,
    lockedThrough,
    earliestEffectiveFrom,
    active,
    history,
  };
}

export const tt58ProfileGet = defineQuery({
  name: 'finance.tt58.profile_get',
  input: zTt58ProfileGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<Tt58ProfileView> => {
    const entityId = await resolveLegalEntity(ctx, input.legalEntityId);
    return readTt58ProfileView(ctx, entityId, {
      date: input.date,
      year: input.year,
      today: vietnamToday(),
    });
  },
});

export const tt58ProfileSet = defineCommand({
  name: 'finance.tt58.profile_set',
  input: zTt58ProfileSetInput,
  // R1 internal configuration: chooses the optional Circular 58 reporting view over TT133 books; no ledger posting or filing.
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<Tt58ProfileView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được cấu hình hồ sơ doanh nghiệp siêu nhỏ (TT58)');
    }

    const entityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', entityId)
      .executeTakeFirst();
    if (!entity) {
      throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân');
    }
    if (entity.kind === 'household') {
      throw new DomainError(
        'TT58_HOUSEHOLD_NOT_ELIGIBLE',
        422,
        'Hộ kinh doanh dùng bộ sổ Thông tư 152 (hồ sơ hộ kinh doanh), không bật gói doanh nghiệp siêu nhỏ Thông tư 58',
      );
    }

    if (input.effectiveFrom < TT58_EFFECTIVE_FLOOR) {
      throw new DomainError(
        'TT58_DATE_BEFORE_EFFECTIVE',
        422,
        'Thông tư 58/2026/TT-BTC chỉ áp dụng cho năm tài chính bắt đầu từ ngày 01/07/2026 trở đi',
      );
    }

    const today = vietnamToday(ctx.now);
    const maxYear = Math.max(2030, Number(today.slice(0, 4)) + 3);
    const latestAllowedDate = `${maxYear}-12-31`;
    if (input.effectiveFrom > latestAllowedDate) {
      throw new DomainError(
        'TT58_DATE_TOO_FAR',
        422,
        `Ngày hiệu lực không được vượt quá ${latestAllowedDate}`,
      );
    }

    const fiscalYearEndMonth = await readFiscalYearEndMonth(ctx, entity.kind);
    if (!isTt58FiscalYearStart(input.effectiveFrom, fiscalYearEndMonth)) {
      throw new DomainError(
        'TT58_NOT_FISCAL_YEAR_START',
        422,
        'Ngày hiệu lực hồ sơ Thông tư 58 phải là ngày đầu năm tài chính của pháp nhân',
      );
    }

    const booksRegime = await readBooksRegimeAt(ctx, entityId, input.effectiveFrom);
    if (booksRegime !== 'tt133') {
      throw new DomainError(
        'TT58_TT99_NOT_ELIGIBLE',
        422,
        'Gói doanh nghiệp siêu nhỏ Thông tư 58 chỉ áp dụng trên sổ Thông tư 133; pháp nhân đang theo Thông tư 99 không thể bật cùng lúc',
      );
    }

    // Serialize concurrent writers per entity so append-only order and lock checks see the latest committed row.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.micro_enterprise_profile:${ctx.orgId}:${entityId}`}, 0))`.execute(ctx.trx);

    const latest = await ctx.trx
      .selectFrom('ludy_finance.micro_enterprise_profile')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .orderBy('effective_from', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (latest && input.effectiveFrom <= latest.effective_from) {
      throw new DomainError(
        'TT58_PROFILE_ORDER',
        409,
        `Hồ sơ mới phải có hiệu lực sau ngày ${latest.effective_from} của hồ sơ gần nhất; thay đổi luôn được ghi thành dòng mới`,
      );
    }

    const lockedThrough =
      (
        await sql<{ locked_through: string | null }>`SELECT ludy_finance.period_lock_share(${entityId}::uuid) AS locked_through`.execute(
          ctx.trx,
        )
      ).rows[0]?.locked_through ?? null;
    if (lockedThrough && input.effectiveFrom <= lockedThrough) {
      throw new DomainError(
        'TT58_PROFILE_LOCKED',
        409,
        `Kỳ đến hết ngày ${lockedThrough} đã khóa sổ; hồ sơ Thông tư 58 mới phải có hiệu lực sau ngày khóa sổ`,
      );
    }

    await ctx.trx
      .insertInto('ludy_finance.micro_enterprise_profile')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entityId,
        effective_from: input.effectiveFrom,
        enabled: input.enabled,
        vat_method: input.vatMethod,
        cit_method: input.citMethod,
        created_by: ctx.actor.userId,
      })
      .execute();

    // Metadata-only audit entry (zero PII).
    ctx.audit({
      legalEntityId: entityId,
      effectiveFrom: input.effectiveFrom,
      enabled: input.enabled,
      vatMethod: input.vatMethod,
      citMethod: input.citMethod,
    });

    return readTt58ProfileView(ctx, entityId, {
      date: input.effectiveFrom,
      today,
    });
  },
});

export const tt58ProfileCommands = [tt58ProfileSet];
export const tt58ProfileQueries = [tt58ProfileGet];
