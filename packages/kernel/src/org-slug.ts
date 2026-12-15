// SPDX-License-Identifier: AGPL-3.0-only
// Owner-only org slug rename (issue #8759, lowered from R3 to R2 owner-confirmed per owner decision JOY 2026-12-15, #8971).
// R2 (owner-only, no fresh step-up MFA required): locks and updates ludy_kernel.tenant.slug atomically under RLS and the
// tenant_slug_guard / tenant_slug_requires_audit triggers, enforces reserved-slug and format rules at both contract
// and PostgreSQL layers, respects externally synced org locks, and audits { oldSlug, newSlug }.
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
  risk: 'R2',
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

    const before = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['org_id', 'slug', 'status'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirstOrThrow();

    if (before.status !== 'active') {
      throw new DomainError('ORG_CLOSED', 409, 'Tổ chức không ở trạng thái hoạt động');
    }

    if (before.slug !== newSlug) {
      try {
        await ctx.trx
          .updateTable('ludy_kernel.tenant')
          .set({ slug: newSlug })
          .where('org_id', '=', ctx.orgId)
          .execute();
      } catch (error) {
        const pg = error as PgErrorShape;
        if (pg?.code === '23505') {
          throw new DomainError('ORG_SLUG_TAKEN', 409, 'Đường dẫn tổ chức này đã được sử dụng, hãy chọn tên khác');
        }
        if (pg?.message === 'ORG_SLUG_RESERVED') {
          throw new DomainError('ORG_SLUG_RESERVED', 400, 'Đường dẫn này được hệ thống sử dụng, hãy chọn tên khác');
        }
        if (pg?.message === 'EXTERNAL_ORG_SLUG_LOCKED') {
          throw new DomainError(
            'EXTERNAL_ORG_SLUG_LOCKED',
            403,
            'Đường dẫn tổ chức được đồng bộ từ hệ thống đăng nhập và không thể thay đổi',
          );
        }
        if (pg?.message === 'ORG_CLOSED') {
          throw new DomainError('ORG_CLOSED', 409, 'Tổ chức không ở trạng thái hoạt động');
        }
        throw error;
      }
      await ctx.activity('kernel.tenant', ctx.orgId, 'org.slug_renamed', `Đổi đường dẫn tổ chức thành ${newSlug}`);
    }

    ctx.audit({ oldSlug: before.slug, newSlug });
    return { orgId: before.org_id, slug: newSlug };
  },
});
