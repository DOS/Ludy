// SPDX-License-Identifier: AGPL-3.0-only
// The contact list (CRM plan 5 and 6, step K4, #2228): crm.contact.list pages through the org's parties, the contacts of
// the CRM, for the "Liên hệ" screen. The filter bar and the view tabs share one input: a Filter AST of the `crm.party`
// scope (a saved view stores exactly this) and one sort. The AST is checked against the scope registry (422 otherwise) and
// turned into a condition by the kernel's builder, then ANDed into a query that row-level security already narrows, so a
// view only narrows what the member may read. Search ignores case, Vietnamese marks and punctuation (search_fold), so
// "nguyen" finds "Nguyễn"; a typed phone number also matches through the phone key, so "+84 912" finds "0912 345 678".
//
// A party marked as a duplicate of another is left out, as in every party list: the kept one stands for both. Paging is by
// cursor on the sort field with the id as tie-breaker, so a page is stable while contacts are added. Every role reads;
// writes go through kernel.party.create and kernel.party.update.
import { sql, type Expression, type SqlBool } from 'kysely';
import {
  CONTACT_PAGE_DEFAULT,
  phoneKey,
  vietnamToday,
  zContactGet,
  zContactList,
  type Contact,
  type ContactPage,
  type FilterAst,
  type PartyLifecycleStage,
  type PartyReferralCounts,
  type SavedViewSort,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import { filterCondition, flagIs, hasText, resolvePartyReferralCounts, sortTerms, valueIs, withinLastDays, ZERO_REFERRAL_COUNTS, type FieldCondition } from '@ludy/kernel';
import { crmCustomFieldFilterResolver } from './custom-fields.ts';
import {
  buildEffectiveTierSql,
  buildPartyLoyaltyCompact,
  loadCompactLoyaltyByPartyIds,
  loadEffectiveLoyaltyConfig,
  type EffectiveLoyaltyConfig,
} from './loyalty.ts';
import type { PartyLoyaltyCompact } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The list a view of no sort opens on: by name.
export const CONTACT_DEFAULT_SORT: SavedViewSort = { field: 'name', dir: 'asc' };

// The sort fields of the scope, as the column each means; `text` is its value as a cursor carries it (a time in UTC with
// microseconds, so it reads back exactly whatever the session's settings) and `type` how it is read back.
const TIME_TEXT = (column: string) => sql`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const SORT_COLUMNS: Record<string, { column: Expression<unknown>; text: Expression<unknown>; type: 'text' | 'timestamptz' }> = {
  created: { column: sql`p.created_at`, text: TIME_TEXT('p.created_at'), type: 'timestamptz' },
  name: { column: sql`p.name`, text: sql`p.name`, type: 'text' },
  updated: { column: sql`p.updated_at`, text: TIME_TEXT('p.updated_at'), type: 'timestamptz' },
};

// A cursor value as the server wrote it, and nothing else: a made-up value is a 422 and never reaches a cast.
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
function validTime(v: string): boolean {
  if (!TIME.test(v)) return false;
  const at = new Date(`${v.slice(0, 23)}Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 23) === v.slice(0, 23);
}

// A typed phone number (at least four digits, nothing but digits and phone punctuation) also matches the parties whose
// phone key starts with its key, so every way of writing a number finds it.
const PHONE_TYPED = /^\s*\+?[0-9 ().-]{4,30}$/;

const FOLD_FROM =
  'àáạảãâầấậẩẫăằắặẳẵÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴèéẹẻẽêềếệểễÈÉẸẺẼÊỀẾỆỂỄìíịỉĩÌÍỊỈĨòóọỏõôồốộổỗơờớợởỡÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠùúụủũưừứựửữÙÚỤỦŨƯỪỨỰỬỮỳýỵỷỹỲÝỴỶỸđĐ';
const FOLD_TO =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyydd';
const FOLD_MAP = new Map<string, string>([...FOLD_FROM].map((ch, i) => [ch, FOLD_TO[i]!]));

// Mirrors ludy_kernel.search_fold so TypeScript knows when search_query() is non-null without a SQL CASE that blocks index use.
function hasFoldedTokens(raw: string): boolean {
  let out = '';
  for (const ch of raw.normalize('NFC')) out += FOLD_MAP.get(ch) ?? ch;
  return out.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() !== '';
}

const searchContacts: FieldCondition = (_op, value) => {
  const typed = String(value);
  if (!hasFoldedTokens(typed)) {
    const like = `%${typed.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return sql<boolean>`(p.name ILIKE ${like} OR p.email ILIKE ${like} OR p.phone ILIKE ${like} OR p.tax_code ILIKE ${like})`;
  }
  const vector = sql<boolean>`ludy_kernel.search_vector(p.name || ' ' || COALESCE(p.email, '') || ' ' || COALESCE(p.phone, '') || ' ' || COALESCE(p.tax_code, '')) @@ ludy_kernel.search_query(${typed})`;
  const key = PHONE_TYPED.test(typed) ? phoneKey(typed) : null;
  if (key === null || key.length < 4) return vector;
  return sql<boolean>`(${vector} OR (p.phone IS NOT NULL AND ludy_kernel.phone_key(p.phone) LIKE ${`${key}%`}))`;
};

// The company filter (#2438): the people who work at one company, read through a merge (a company merged into another stands for the one kept), or the people with none.
const companyIs: FieldCondition = (op, value) =>
  op === 'is_empty'
    ? sql<boolean>`p.company_id IS NULL`
    : sql<boolean>`EXISTS (SELECT 1 FROM ludy_kernel.party c0 WHERE c0.org_id = p.org_id AND c0.id = p.company_id AND coalesce(c0.duplicate_of, c0.id) = ${value as string}::uuid)`;

// The condition of each field of the `crm.party` scope over the party table (alias p). A contact "has an open deal" when a
// deal of it sits in an open stage (not Won or Lost); deals are the crm module's own tables (step K1).
export function contactFields(opts?: { loyaltyConfig?: EffectiveLoyaltyConfig; useLoyaltyJoin?: boolean }): Record<string, FieldCondition> {
  return {
    search: searchContacts,
    kind: valueIs(sql`p.kind`),
    has_email: flagIs(hasText(sql`p.email`)),
    has_phone: flagIs(hasText(sql`p.phone`)),
    has_tax_code: flagIs(hasText(sql`p.tax_code`)),
    company: companyIs,
    has_open_deal: flagIs(sql<boolean>`EXISTS (
      SELECT 1 FROM ludy_crm.deal d JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      WHERE d.org_id = p.org_id AND d.party_id = p.id AND s.kind = 'open')`),
    lifecycle_stage: (_op, value) =>
      sql<boolean>`COALESCE((SELECT pp.lifecycle_stage FROM ludy_crm.party_profile pp WHERE pp.org_id = p.org_id AND pp.party_id = p.id), 'lead') = ${value as string}`,
    target_tier: (_op, value) =>
      sql<boolean>`EXISTS (SELECT 1 FROM ludy_crm.party_profile pp WHERE pp.org_id = p.org_id AND pp.party_id = p.id AND pp.target_tier = ${value as string})`,
    loyalty_tier: (op, value) => {
      const effectiveExpr =
        opts?.loyaltyConfig && opts.useLoyaltyJoin
          ? buildEffectiveTierSql(
              opts.loyaltyConfig.tiers,
              sql`COALESCE(loa.qualifying_spend, 0::numeric(28,4))`,
              sql`lmlt.code`,
              opts.loyaltyConfig.currency,
            )
          : sql`COALESCE((SELECT pl.effective_tier_code FROM ludy_crm.party_loyalty pl WHERE pl.org_id = p.org_id AND pl.party_id = p.id), COALESCE((SELECT lt.code FROM ludy_crm.loyalty_tier lt WHERE lt.org_id = p.org_id ORDER BY lt.min_spend ASC, lt.position ASC LIMIT 1), 'member'))`;
      if (op === 'in') {
        const codes = Array.isArray(value) ? value.map(String) : [String(value)];
        return sql<boolean>`${effectiveExpr} = ANY(${codes}::text[])`;
      }
      return sql<boolean>`${effectiveExpr} = ${String(value)}`;
    },
    tag: (_op, value) =>
      sql<boolean>`EXISTS (SELECT 1 FROM ludy_crm.party_profile pp, pg_catalog.unnest(pp.tags) AS t(tag) WHERE pp.org_id = p.org_id AND pp.party_id = p.id AND pg_catalog.lower(t.tag) = pg_catalog.lower(${(value as string).trim()}))`,
    archived: flagIs(sql<boolean>`EXISTS (SELECT 1 FROM ludy_crm.party_profile pp WHERE pp.org_id = p.org_id AND pp.party_id = p.id AND pp.archived_at IS NOT NULL)`),
    created: withinLastDays(sql`p.created_at`),
  };
}

// Where the next page starts: the sort it belongs to and the last contact shown with its sort value as the page was served,
// so a contact edited or removed since cannot make a page repeat or skip rows. The value is checked before it is used.
interface Cursor {
  f: string;
  d: 'asc' | 'desc';
  id: string;
  v: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
    if (typeof c.f === 'string' && (c.d === 'asc' || c.d === 'desc') && typeof c.id === 'string' && UUID.test(c.id) && typeof c.v === 'string' && c.v.length <= 1000) return { f: c.f, d: c.d, id: c.id, v: c.v };
  } catch {
    // Falls through to the refusal below.
  }
  throw new DomainError('VALIDATION', 422, 'Con trỏ trang không hợp lệ', { issues: [{ path: 'cursor', code: 'bad_cursor' }] });
}

interface ContactRow {
  id: string;
  kind: 'organization' | 'person';
  name: string;
  tax_code: string | null;
  address: string | null;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  website: string | null;
  version: number;
  created_at: Date;
  company_id: string | null;
  company_name: string | null;
  people_count: number;
  open_deals: number;
  actor_origin: 'ui' | 'mcp';
  tainted: boolean;
  erased_at: Date | null;
  profile_id: string | null;
  profile_lifecycle_stage: PartyLifecycleStage | null;
  profile_target_tier: TargetAccountTier | null;
  profile_target_owner_user_id: string | null;
  profile_target_notes: string | null;
  profile_tags: string[] | null;
  profile_price_list_id: string | null;
  profile_birth_month: number | null;
  profile_birth_day: number | null;
  profile_birth_year: number | null;
  profile_archived_at: Date | null;
  profile_updated_at: Date | null;
}

interface Row extends ContactRow {
  sort_value: string;
}

const CONTACT_DETAILS_SELECT = sql`
  p.id, p.kind, p.name, p.tax_code, p.address, p.email, p.phone, p.job_title, p.website, p.version, p.created_at, p.actor_origin, p.tainted, p.erased_at,
  -- The company of a person, through a merge to the one kept (#2438).
  c.id AS company_id, c.name AS company_name,
  -- The people who work at a company (the lists' columns, excluding archived people), and the open deals of the party.
  (SELECT count(*)::int FROM ludy_kernel.party x
    WHERE x.org_id = p.org_id AND x.duplicate_of IS NULL AND p.kind = 'organization'
      AND NOT EXISTS (SELECT 1 FROM ludy_crm.party_profile xpp WHERE xpp.org_id = x.org_id AND xpp.party_id = x.id AND xpp.archived_at IS NOT NULL)
      AND (x.company_id = p.id OR x.company_id IN (SELECT m.id FROM ludy_kernel.party m WHERE m.org_id = p.org_id AND m.duplicate_of = p.id))) AS people_count,
  (SELECT count(*)::int FROM ludy_crm.deal dl JOIN ludy_crm.pipeline_stage st ON st.org_id = dl.org_id AND st.id = dl.stage_id
    WHERE dl.org_id = p.org_id AND dl.party_id = p.id AND st.kind = 'open') AS open_deals,
  pp.id AS profile_id, pp.lifecycle_stage AS profile_lifecycle_stage, pp.target_tier AS profile_target_tier,
  pp.target_owner_user_id AS profile_target_owner_user_id, pp.target_notes AS profile_target_notes,
  pp.tags AS profile_tags, pp.price_list_id AS profile_price_list_id,
  pp.birth_month AS profile_birth_month, pp.birth_day AS profile_birth_day, pp.birth_year AS profile_birth_year,
  pp.archived_at AS profile_archived_at, pp.updated_at AS profile_updated_at
`;

const toContact = (
  r: ContactRow,
  referrals: PartyReferralCounts,
  loyalty: PartyLoyaltyCompact,
): Contact => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  taxCode: r.tax_code,
  address: r.address,
  email: r.email,
  phone: r.phone,
  jobTitle: r.job_title,
  website: r.website,
  version: r.version,
  createdAt: r.created_at.toISOString(),
  company: r.company_id === null || r.company_name === null ? null : { id: r.company_id, name: r.company_name },
  peopleCount: r.people_count,
  openDeals: r.open_deals,
  referrals,
  loyalty,
  actorOrigin: r.actor_origin,
  tainted: r.tainted,
  ...(r.erased_at !== null ? { erasedAt: r.erased_at.toISOString() } : {}),
  ...(r.profile_id !== null && r.profile_lifecycle_stage !== null && r.profile_updated_at !== null
    ? {
        profile: {
          id: r.profile_id,
          partyId: r.id,
          lifecycleStage: r.profile_lifecycle_stage,
          targetTier: r.profile_target_tier,
          targetOwnerUserId: r.profile_target_owner_user_id,
          targetNotes: r.profile_target_notes,
          tags: r.profile_tags ?? [],
          priceListId: r.profile_price_list_id,
          birthMonth: r.profile_birth_month ?? null,
          birthDay: r.profile_birth_day ?? null,
          birthYear: r.profile_birth_year ?? null,
          archivedAt: r.profile_archived_at ? r.profile_archived_at.toISOString() : null,
          updatedAt: r.profile_updated_at.toISOString(),
        },
      }
    : {}),
});

export const contactList = defineQuery({
  name: 'crm.contact.list',
  input: zContactList,
  access: ALL,
  handler: async (ctx, input): Promise<ContactPage> => {
    const filters: FilterAst = (input.filters as FilterAst | undefined) ?? { v: 1, all: [] };
    const sort = input.sort ?? null;
    const limit = input.limit ?? CONTACT_PAGE_DEFAULT;
    const me = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    // A query has no command clock: one read takes the process clock once, for "created within the last N days" and rolling_12m loyalty.
    const now = new Date();
    const loyaltyConfig = await loadEffectiveLoyaltyConfig(ctx);
    const hasLoyaltyTierFilter = filters.all.some((c) => c.field === 'loyalty_tier');
    const where = filterCondition(
      'crm.party',
      filters,
      contactFields({ loyaltyConfig, useLoyaltyJoin: hasLoyaltyTierFilter }),
      { me, today: vietnamToday(now), now },
      crmCustomFieldFilterResolver('party', sql`p.id`, sql`p.org_id`, sql`p.kind`),
    );
    const sorted = sort ?? CONTACT_DEFAULT_SORT;
    const order = sortTerms('crm.party', sort, Object.fromEntries(Object.entries(SORT_COLUMNS).map(([k, v]) => [k, v.column])), sql`p.id`, CONTACT_DEFAULT_SORT);
    const by = SORT_COLUMNS[sorted.field];
    if (!by) throw new Error(`contact list: no column for sort field ${sorted.field}`);

    let after: Expression<SqlBool> = sql<boolean>`true`;
    if (input.cursor !== undefined) {
      const c = decodeCursor(input.cursor);
      // A cursor belongs to the sort it came from.
      if (c.f !== sorted.field || c.d !== sorted.dir) {
        throw new DomainError('VALIDATION', 422, 'Con trỏ trang không khớp với cách sắp xếp', { issues: [{ path: 'cursor', code: 'bad_cursor' }] });
      }
      if (by.type === 'timestamptz' && !validTime(c.v)) {
        throw new DomainError('VALIDATION', 422, 'Con trỏ trang không hợp lệ', { issues: [{ path: 'cursor', code: 'bad_cursor' }] });
      }
      const value = by.type === 'text' ? sql`${c.v}::text` : sql`${c.v}::timestamptz`;
      const past = sorted.dir === 'asc' ? sql`${by.column} > ${value}` : sql`${by.column} < ${value}`;
      after = sql<boolean>`(${past} OR (${by.column} = ${value} AND p.id > ${c.id}::uuid))`;
    }

    const hasArchivedFilter = filters.all.some((c) => c.field === 'archived');
    const archiveDefault: Expression<SqlBool> =
      hasArchivedFilter || input.includeArchived === true ? sql<boolean>`true` : sql<boolean>`pp.archived_at IS NULL`;

    const loyaltyCutoff = new Date(now.getTime() - 365 * 86_400_000);
    const result = hasLoyaltyTierFilter
      ? await sql<Row>`
          WITH loyalty_order_agg AS (
            SELECT
              COALESCE(op.duplicate_of, op.id) AS party_id,
              COALESCE(
                pg_catalog.sum(so.total) FILTER (
                  WHERE ${loyaltyConfig.windowMode === 'lifetime'} OR so.confirmed_at >= ${loyaltyCutoff}::timestamptz
                ),
                0
              )::numeric(28,4) AS qualifying_spend
            FROM ludy_crm.sales_order so
            JOIN ludy_kernel.party op
              ON op.org_id = so.org_id
             AND op.id = so.party_id
            WHERE so.org_id = ${ctx.orgId}::uuid
              AND so.status = 'confirmed'
              AND so.cancelled_at IS NULL
              AND so.currency = ${loyaltyConfig.currency}
            GROUP BY COALESCE(op.duplicate_of, op.id)
          )
          SELECT ${CONTACT_DETAILS_SELECT}, (${by.text}) AS sort_value
          FROM ludy_kernel.party p
          LEFT JOIN loyalty_order_agg loa ON loa.party_id = p.id
          LEFT JOIN ludy_crm.party_loyalty lpl ON lpl.org_id = p.org_id AND lpl.party_id = p.id
          LEFT JOIN ludy_crm.loyalty_tier lmlt ON lmlt.org_id = lpl.org_id AND lmlt.id = lpl.manual_tier_id AND lmlt.currency = ${loyaltyConfig.currency}
          LEFT JOIN ludy_kernel.party c0 ON c0.org_id = p.org_id AND c0.id = p.company_id
          LEFT JOIN ludy_kernel.party c ON c.org_id = c0.org_id AND c.id = coalesce(c0.duplicate_of, c0.id)
          LEFT JOIN ludy_crm.party_profile pp ON pp.org_id = p.org_id AND pp.party_id = p.id
          WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND ${archiveDefault} AND ${where} AND ${after}
          ORDER BY ${sql.join(order, sql`, `)}
          LIMIT ${limit + 1}`.execute(ctx.trx)
      : await sql<Row>`
          SELECT ${CONTACT_DETAILS_SELECT}, (${by.text}) AS sort_value
          FROM ludy_kernel.party p
          LEFT JOIN ludy_kernel.party c0 ON c0.org_id = p.org_id AND c0.id = p.company_id
          LEFT JOIN ludy_kernel.party c ON c.org_id = c0.org_id AND c.id = coalesce(c0.duplicate_of, c0.id)
          LEFT JOIN ludy_crm.party_profile pp ON pp.org_id = p.org_id AND pp.party_id = p.id
          WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND ${archiveDefault} AND ${where} AND ${after}
          ORDER BY ${sql.join(order, sql`, `)}
          LIMIT ${limit + 1}`.execute(ctx.trx);

    const rows = result.rows.slice(0, limit);
    const last = rows.at(-1);
    const more = result.rows.length > limit && last !== undefined;
    const pageIds = rows.map((r) => r.id);
    const [referralCounts, loyaltyMap] = await Promise.all([
      resolvePartyReferralCounts(ctx, pageIds),
      loadCompactLoyaltyByPartyIds(ctx, loyaltyConfig, pageIds, now),
    ]);
    const emptyLoyalty = buildPartyLoyaltyCompact(loyaltyConfig, null);
    const items: Contact[] = rows.map((r) =>
      toContact(r, referralCounts.get(r.id) ?? ZERO_REFERRAL_COUNTS, loyaltyMap.get(r.id) ?? emptyLoyalty),
    );
    return { items, next: more ? encodeCursor({ f: sorted.field, d: sorted.dir, id: last.id, v: last.sort_value }) : null };
  },
});

export const contactGet = defineQuery({
  name: 'crm.contact.get',
  input: zContactGet,
  access: ALL,
  handler: async (ctx, input): Promise<Contact> => {
    const now = new Date();
    const [result, loyaltyConfig] = await Promise.all([
      sql<ContactRow>`
      SELECT ${CONTACT_DETAILS_SELECT}
      FROM ludy_kernel.party src
      JOIN ludy_kernel.party p ON p.org_id = src.org_id AND p.id = coalesce(src.duplicate_of, src.id)
      LEFT JOIN ludy_kernel.party c0 ON c0.org_id = p.org_id AND c0.id = p.company_id
      LEFT JOIN ludy_kernel.party c ON c.org_id = c0.org_id AND c.id = coalesce(c0.duplicate_of, c0.id)
      LEFT JOIN ludy_crm.party_profile pp ON pp.org_id = p.org_id AND pp.party_id = p.id
      WHERE src.org_id = ${ctx.orgId}::uuid AND src.id = ${input.partyId}::uuid AND p.duplicate_of IS NULL`.execute(ctx.trx),
      loadEffectiveLoyaltyConfig(ctx),
    ]);
    const row = result.rows[0];
    if (!row) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    // Surface an effective birthday from merged duplicate profiles if the canonical keeper has none yet (#12846).
    let effectiveRow: ContactRow = row;
    if (row.profile_birth_month === null && row.profile_archived_at === null) {
      const bdayRes = await sql<{
        id: string;
        lifecycle_stage: PartyLifecycleStage;
        birth_month: number;
        birth_day: number;
        birth_year: number | null;
        updated_at: Date;
      }>`
        SELECT pp.id, pp.lifecycle_stage, pp.birth_month, pp.birth_day, pp.birth_year, pp.updated_at
        FROM ludy_crm.party_profile pp
        JOIN ludy_kernel.party p0
          ON p0.org_id = pp.org_id
         AND p0.id = pp.party_id
        WHERE pp.org_id = ${ctx.orgId}::uuid
          AND p0.duplicate_of = ${row.id}::uuid
          AND pp.birth_month IS NOT NULL
          AND pp.birth_day IS NOT NULL
          AND pp.archived_at IS NULL
        ORDER BY pp.updated_at DESC
        LIMIT 1
      `.execute(ctx.trx);
      const dupBday = bdayRes.rows[0];
      if (dupBday) {
        effectiveRow = {
          ...row,
          profile_id: row.profile_id ?? dupBday.id,
          profile_lifecycle_stage: row.profile_lifecycle_stage ?? dupBday.lifecycle_stage,
          profile_birth_month: dupBday.birth_month,
          profile_birth_day: dupBday.birth_day,
          profile_birth_year: dupBday.birth_year,
          profile_updated_at: row.profile_updated_at ?? dupBday.updated_at,
        };
      }
    }
    const [referralCounts, loyaltyMap] = await Promise.all([
      resolvePartyReferralCounts(ctx, [effectiveRow.id]),
      loadCompactLoyaltyByPartyIds(ctx, loyaltyConfig, [effectiveRow.id], now),
    ]);
    return toContact(
      effectiveRow,
      referralCounts.get(effectiveRow.id) ?? ZERO_REFERRAL_COUNTS,
      loyaltyMap.get(effectiveRow.id) ?? buildPartyLoyaltyCompact(loyaltyConfig, null),
    );
  },
});

export const contactQueries = [contactList, contactGet];
