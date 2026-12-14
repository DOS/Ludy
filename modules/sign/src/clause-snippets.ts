// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 20 (#7731, Refs #3318): per-org reusable SME contract clause snippets library.
// Supports CRUD, case-insensitive unique titles, {{ / }} tag neutralization, search/category/templateKind
// filters, and 6 deterministic Vietnamese SME starter clauses working 100% with AI off.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  SIGN_CLAUSE_SNIPPET_BODY_MAX,
  SIGN_CLAUSE_SNIPPET_LIST_LIMIT,
  SIGN_CLAUSE_SNIPPET_TITLE_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  tableWrite,
  zSignClauseSnippetDeleteInput,
  zSignClauseSnippetListInput,
  zSignClauseSnippetSeedDefaultsInput,
  zSignClauseSnippetUpsertInput,
  type SignClauseSnippetCategory,
  type SignClauseSnippetDeleteResult,
  type SignClauseSnippetListResult,
  type SignClauseSnippetRecord,
  type SignClauseSnippetSeedDefaultsResult,
  type SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { neutralizeContractInputText } from './contract-drafter.ts';
import { signManifest } from './manifest.ts';
import type { SignCommandList, SignQueryList } from './shared.ts';

const SIGN_READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const SIGN_WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const STARTER_KIND_SET = new Set<string>(SIGN_STARTER_TEMPLATE_KINDS);

const SIGN_CLAUSE_SNIPPET_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'clause_snippet', [
  'org_id',
  'title',
  'category',
  'body',
  'template_kinds',
  'created_by',
  'updated_by',
  'created_at',
  'updated_at',
]);

const SIGN_CLAUSE_SNIPPET_DELETE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'clause_snippet', ['org_id']);

interface DefaultClauseSnippetSpec {
  readonly title: string;
  readonly category: SignClauseSnippetCategory;
  readonly body: string;
  readonly templateKinds: readonly SignStarterTemplateKind[];
}

export const DEFAULT_VIETNAM_SME_CLAUSE_SNIPPETS: readonly DefaultClauseSnippetSpec[] = [
  {
    title: 'Thanh toán 2 đợt (50% tạm ứng / 50% nghiệm thu)',
    category: 'payment',
    body: 'Bên B thanh toán cho Bên A theo 2 đợt bằng chuyển khoản ngân hàng: Đợt 1 tạm ứng 50% giá trị hợp đồng trong vòng 05 ngày làm việc kể từ ngày ký hợp đồng; Đợt 2 thanh toán 50% còn lại trong vòng 07 ngày làm việc kể từ ngày hai bên ký biên bản nghiệm thu và Bên A phát hành hóa đơn hợp lệ.',
    templateKinds: ['service_agreement', 'freelancer_contract'],
  },
  {
    title: 'Phạt vi phạm nghĩa vụ (tối đa 8% theo Điều 301 Luật Thương mại 2005)',
    category: 'penalty',
    body: 'Trường hợp một bên vi phạm nghĩa vụ theo hợp đồng mà không thuộc sự kiện bất khả kháng, bên vi phạm chịu mức phạt 8% giá trị phần nghĩa vụ hợp đồng bị vi phạm theo Điều 301 Luật Thương mại 2005 và bồi thường thiệt hại thực tế phát sinh (nếu có).',
    templateKinds: ['service_agreement', 'freelancer_contract', 'office_house_lease'],
  },
  {
    title: 'Bảo mật thông tin kinh doanh (thời hạn 2 năm)',
    category: 'confidentiality',
    body: 'Hai bên cam kết giữ bí mật mọi thông tin kỹ thuật, tài chính, danh sách khách hàng và tài liệu nội bộ trao đổi trong quá trình thực hiện hợp đồng; không tiết lộ cho bên thứ ba nếu không có chấp thuận bằng văn bản. Nghĩa vụ bảo mật tiếp tục có hiệu lực 02 năm kể từ ngày chấm dứt hợp đồng.',
    templateKinds: ['service_agreement', 'nda_mutual', 'freelancer_contract'],
  },
  {
    title: 'Bàn giao sản phẩm & quyền sở hữu trí tuệ',
    category: 'warranty',
    body: 'Sau khi Bên B hoàn tất thanh toán 100% giá trị hợp đồng, toàn bộ sản phẩm bàn giao, mã nguồn, thiết kế và tài liệu tạo ra riêng cho dự án thuộc quyền sở hữu của Bên B. Bên A cam kết sản phẩm bàn giao không xâm phạm quyền sở hữu trí tuệ của bên thứ ba và bảo hành lỗi kỹ thuật trong 30 ngày kể từ ngày nghiệm thu.',
    templateKinds: ['service_agreement', 'freelancer_contract', 'acceptance_minutes'],
  },
  {
    title: 'Chấm dứt hợp đồng trước hạn (báo trước 30 ngày)',
    category: 'termination',
    body: 'Mỗi bên có quyền chấm dứt hợp đồng trước hạn bằng thông báo bằng văn bản gửi bên kia trước ít nhất 30 ngày. Khi chấm dứt trước hạn, hai bên đối chiếu khối lượng công việc đã hoàn thành, lập biên bản thanh lý và thanh toán phần nghĩa vụ tương ứng trong vòng 10 ngày làm việc.',
    templateKinds: ['service_agreement', 'office_house_lease', 'freelancer_contract'],
  },
  {
    title: 'Giải quyết tranh chấp theo pháp luật Việt Nam',
    category: 'dispute',
    body: 'Hợp đồng được điều chỉnh bởi pháp luật nước Cộng hòa Xã hội Chủ nghĩa Việt Nam. Mọi tranh chấp phát sinh trước hết được giải quyết thông qua thương lượng thiện chí trong vòng 15 ngày. Nếu thương lượng không thành, mỗi bên có quyền khởi kiện tại Tòa án nhân dân có thẩm quyền tại Việt Nam để giải quyết theo quy định pháp luật.',
    templateKinds: [
      'service_agreement',
      'office_house_lease',
      'nda_mutual',
      'acceptance_minutes',
      'liquidation_minutes',
      'freelancer_contract',
    ],
  },
];

function requireUserActor(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
  }
  return ctx.actor.userId;
}

function assertNonAgentReader(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user or system context required');
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505';
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function normalizeClauseSnippetTitle(raw: string): string {
  const cleaned = neutralizeContractInputText(raw)
    .normalize('NFC')
    .replace(/[\t\n\r]+/g, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) {
    throw new DomainError('SIGN_CLAUSE_SNIPPET_TITLE_INVALID', 422, 'Clause title must not be empty');
  }
  if (cleaned.length > SIGN_CLAUSE_SNIPPET_TITLE_MAX) {
    throw new DomainError(
      'SIGN_CLAUSE_SNIPPET_TITLE_INVALID',
      422,
      `Clause title must be at most ${SIGN_CLAUSE_SNIPPET_TITLE_MAX} characters`,
    );
  }
  return cleaned;
}

export function normalizeClauseSnippetBody(raw: string): string {
  const cleaned = neutralizeContractInputText(raw)
    .normalize('NFC')
    .replace(/\r\n/g, '\n')
    .trim();
  if (cleaned.length === 0) {
    throw new DomainError('SIGN_CLAUSE_SNIPPET_BODY_INVALID', 422, 'Clause body must not be empty');
  }
  if (cleaned.length > SIGN_CLAUSE_SNIPPET_BODY_MAX) {
    throw new DomainError(
      'SIGN_CLAUSE_SNIPPET_BODY_INVALID',
      422,
      `Clause body must be at most ${SIGN_CLAUSE_SNIPPET_BODY_MAX} characters`,
    );
  }
  return cleaned;
}

function normalizeTemplateKinds(raw?: readonly SignStarterTemplateKind[]): SignStarterTemplateKind[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<SignStarterTemplateKind>();
  const out: SignStarterTemplateKind[] = [];
  for (const kind of raw) {
    if (STARTER_KIND_SET.has(kind) && !seen.has(kind)) {
      seen.add(kind);
      out.push(kind);
    }
  }
  return out;
}

interface ClauseSnippetRow {
  id: string;
  title: string;
  category: SignClauseSnippetCategory;
  body: string;
  template_kinds: string[];
  created_by: string;
  updated_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toClauseSnippetRecord(row: ClauseSnippetRow): SignClauseSnippetRecord {
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    body: row.body,
    templateKinds: row.template_kinds.filter((k): k is SignStarterTemplateKind => STARTER_KIND_SET.has(k)),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function resolveCanManageSnippets(ctx: QueryContext): Promise<boolean> {
  if (ctx.actor.type === 'system') return true;
  if (ctx.actor.type !== 'user') return false;
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .executeTakeFirst();
  return Boolean(member && SIGN_WRITERS.includes(member.role));
}

const signClauseSnippetList = defineQuery({
  name: 'sign.clause_snippet.list',
  input: zSignClauseSnippetListInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignClauseSnippetListResult> => {
    assertNonAgentReader(ctx);
    let query = ctx.trx
      .selectFrom('ludy_sign.clause_snippet')
      .select([
        'id',
        'title',
        'category',
        'body',
        'template_kinds',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    if (input.category) {
      query = query.where('category', '=', input.category);
    }
    if (input.templateKind) {
      query = query.where(sql<boolean>`${input.templateKind} = ANY(template_kinds)`);
    }
    const trimmedSearch = input.search?.trim();
    if (trimmedSearch) {
      const pattern = `%${escapeIlikePattern(trimmedSearch)}%`;
      query = query.where((eb) =>
        eb.or([
          sql<boolean>`title ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`body ILIKE ${pattern} ESCAPE '\\'`,
        ]),
      );
    }

    const rows = await query
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SIGN_CLAUSE_SNIPPET_LIST_LIMIT)
      .execute();

    const canManage = await resolveCanManageSnippets(ctx);
    return {
      items: rows.map((row) => toClauseSnippetRecord(row)),
      canManage,
    };
  },
});

const signClauseSnippetUpsert = defineCommand({
  name: 'sign.clause_snippet.upsert',
  input: zSignClauseSnippetUpsertInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'none',
  access: SIGN_WRITERS,
  writes: [SIGN_CLAUSE_SNIPPET_WRITE],
  handler: async (ctx, input): Promise<SignClauseSnippetRecord> => {
    const userId = requireUserActor(ctx);
    const title = normalizeClauseSnippetTitle(input.title);
    const body = normalizeClauseSnippetBody(input.body);
    const templateKinds = normalizeTemplateKinds(input.templateKinds);

    try {
      if (input.snippetId) {
        const updated = await ctx.trx
          .updateTable('ludy_sign.clause_snippet')
          .set({
            title,
            category: input.category,
            body,
            template_kinds: templateKinds,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.snippetId)
          .returning([
            'id',
            'title',
            'category',
            'body',
            'template_kinds',
            'created_by',
            'updated_by',
            'created_at',
            'updated_at',
          ])
          .executeTakeFirst();
        if (!updated) {
          throw new DomainError('SIGN_CLAUSE_SNIPPET_NOT_FOUND', 404, 'Clause snippet not found');
        }
        ctx.audit({
          action: 'update',
          snippetId: updated.id,
          category: updated.category,
        });
        return toClauseSnippetRecord(updated);
      }

      const created = await ctx.trx
        .insertInto('ludy_sign.clause_snippet')
        .values({
          org_id: ctx.orgId,
          title,
          category: input.category,
          body,
          template_kinds: templateKinds,
          created_by: userId,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning([
          'id',
          'title',
          'category',
          'body',
          'template_kinds',
          'created_by',
          'updated_by',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow();

      ctx.audit({
        action: 'create',
        snippetId: created.id,
        category: created.category,
      });
      return toClauseSnippetRecord(created);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DomainError(
          'SIGN_CLAUSE_SNIPPET_DUPLICATE',
          409,
          'A clause snippet with this title already exists',
        );
      }
      throw err;
    }
  },
});

const signClauseSnippetDelete = defineCommand({
  name: 'sign.clause_snippet.delete',
  input: zSignClauseSnippetDeleteInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'none',
  access: SIGN_WRITERS,
  writes: [SIGN_CLAUSE_SNIPPET_DELETE_WRITE],
  handler: async (ctx, input): Promise<SignClauseSnippetDeleteResult> => {
    requireUserActor(ctx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_sign.clause_snippet')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.snippetId)
      .returning('id')
      .executeTakeFirst();

    ctx.audit({
      snippetId: input.snippetId,
      deleted: Boolean(deleted),
    });

    return {
      snippetId: input.snippetId,
      deleted: Boolean(deleted),
    };
  },
});

const signClauseSnippetSeedDefaults = defineCommand({
  name: 'sign.clause_snippet.seed_defaults',
  input: zSignClauseSnippetSeedDefaultsInput.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'none',
  access: SIGN_WRITERS,
  writes: [SIGN_CLAUSE_SNIPPET_WRITE],
  handler: async (ctx): Promise<SignClauseSnippetSeedDefaultsResult> => {
    const userId = requireUserActor(ctx);
    const baseMs = ctx.now.getTime();
    let insertedCount = 0;

    for (const [idx, spec] of DEFAULT_VIETNAM_SME_CLAUSE_SNIPPETS.entries()) {
      const ts = new Date(baseMs + idx);
      const inserted = await ctx.trx
        .insertInto('ludy_sign.clause_snippet')
        .values({
          org_id: ctx.orgId,
          title: spec.title,
          category: spec.category,
          body: spec.body,
          template_kinds: [...spec.templateKinds],
          created_by: userId,
          updated_by: userId,
          created_at: ts,
          updated_at: ts,
        })
        .onConflict((oc) => oc.doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) {
        insertedCount += 1;
      }
    }

    const rows = await ctx.trx
      .selectFrom('ludy_sign.clause_snippet')
      .select([
        'id',
        'title',
        'category',
        'body',
        'template_kinds',
        'created_by',
        'updated_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SIGN_CLAUSE_SNIPPET_LIST_LIMIT)
      .execute();

    ctx.audit({
      insertedCount,
      totalSnippets: rows.length,
    });

    return {
      insertedCount,
      items: rows.map((row) => toClauseSnippetRecord(row)),
      canManage: true,
    };
  },
});

export const signClauseSnippetCommands: SignCommandList = [
  signClauseSnippetUpsert,
  signClauseSnippetDelete,
  signClauseSnippetSeedDefaults,
];

export const signClauseSnippetQueries: SignQueryList = [signClauseSnippetList];
