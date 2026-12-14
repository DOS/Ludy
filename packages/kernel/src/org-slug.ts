// SPDX-License-Identifier: AGPL-3.0-only
// Owner-only org slug rename (issue #8759, owner decision 2026-12-14).
// R3 (requires fresh step-up MFA, P11): renames ludy_kernel.tenant.slug atomically through ludy_kernel.rename_org_slug,
// enforces reserved-slug and format rules at both contract and PostgreSQL layers, respects externally synced org locks,
// and audits { oldSlug, newSlug }.
import { sql } from 'kysely';
import { isReservedOrgSlug, isValidOrgSlugFormat, normalizeOrgSlug, zOrgSlugRenameInput } from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { assertOrgSlugMutable } from './external-org-sync.ts';

interface PgErrorShape {
  code?: string;
  message?: string;
}

export const renameOrgSlug = defineCommand({
  name: 'kernel.org.rename_slug',
  input: zOrgSlugRenameInput,
  risk: 'R3',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<{ orgId: string; slug: string }> => {
    const newSlug = normalizeOrgSlug(input.slug);
    if (isReservedOrgSlug(newSlug)) {
      throw new DomainError('ORG_SLUG_RESERVED', 400, 'Đường dẫn này được hệ thống sử dụng, hãy chọn tên khác');
    }
    if (!isValidOrgSlugFormat(newSlug)) {
      throw new DomainError(
        'ORG_SLUG_INVALID',
        400,
        'Đường dẫn tổ chức phải dài 2 đến 48 ký tự, chỉ gồm chữ thường, chữ số và dấu gạch ngang đơn',
      );
    }

    await assertOrgSlugMutable(ctx.trx, ctx.orgId);

    let row: { org_id: string; old_slug: string; new_slug: string } | undefined;
    try {
      const { rows } = await sql<{ org_id: string; old_slug: string; new_slug: string }>`
        SELECT org_id, old_slug, new_slug FROM ludy_kernel.rename_org_slug(${newSlug})
      `.execute(ctx.trx);
      row = rows[0];
    } catch (error) {
      const pg = error as PgErrorShape;
      if (pg?.code === '23505' || pg?.message === 'ORG_SLUG_TAKEN') {
        throw new DomainError('ORG_SLUG_TAKEN', 409, 'Đường dẫn tổ chức này đã được sử dụng, hãy chọn tên khác');
      }
      if (pg?.message === 'ORG_SLUG_RESERVED') {
        throw new DomainError('ORG_SLUG_RESERVED', 400, 'Đường dẫn này được hệ thống sử dụng, hãy chọn tên khác');
      }
      if (pg?.message === 'ORG_SLUG_INVALID') {
        throw new DomainError(
          'ORG_SLUG_INVALID',
          400,
          'Đường dẫn tổ chức phải dài 2 đến 48 ký tự, chỉ gồm chữ thường, chữ số và dấu gạch ngang đơn',
        );
      }
      if (pg?.message === 'EXTERNAL_ORG_SLUG_LOCKED') {
        throw new DomainError(
          'EXTERNAL_ORG_SLUG_LOCKED',
          403,
          'Đường dẫn tổ chức được đồng bộ từ hệ thống đăng nhập và không thể thay đổi',
        );
      }
      throw error;
    }

    if (!row) {
      throw new DomainError('INTERNAL', 500, 'Không đổi được đường dẫn tổ chức');
    }

    if (row.old_slug !== row.new_slug) {
      await ctx.activity('kernel.tenant', ctx.orgId, 'org.slug_renamed', `Đổi đường dẫn tổ chức thành ${row.new_slug}`);
    }
    ctx.audit({ oldSlug: row.old_slug, newSlug: row.new_slug });
    return { orgId: row.org_id, slug: row.new_slug };
  },
});
