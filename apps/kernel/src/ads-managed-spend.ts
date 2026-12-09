// SPDX-License-Identifier: AGPL-3.0-only
// Read-only HTTP endpoint for monthly Ludy-managed vs external ad spend attribution (#7749, ADR-0027).
// Mounted after the global /api/* bearer authentication middleware; delegates to `ads.spend.managed`
// through Runtime.query() so org membership, module toggle, org_id, and PostgreSQL RLS are enforced identically.
import type { Context, Hono } from 'hono';
import {
  ADS_MANAGED_SPEND_MONTH_PATTERN,
  zId,
  type AdsManagedSpendInput,
  type AdsManagedSpendSummary,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { actorOf, type AuthUser } from './auth.ts';

export interface AdsManagedSpendRouteDeps {
  runtime: Runtime;
  problem: (c: Context, error: unknown) => Response;
}

export function mountAdsManagedSpendRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: AdsManagedSpendRouteDeps,
): void {
  const { runtime, problem } = deps;

  app.get('/api/orgs/:orgId/ads/managed-spend', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      if (!runtime.installed('ads')) {
        throw new DomainError('MODULE_DISABLED', 404, 'Mô-đun Quảng cáo chưa được bật');
      }

      const orgParsed = zId.safeParse(c.req.param('orgId'));
      if (!orgParsed.success) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tổ chức này');
      }
      const orgId = orgParsed.data;

      const rawMonth = c.req.query('month');
      if (rawMonth !== undefined && !ADS_MANAGED_SPEND_MONTH_PATTERN.test(rawMonth)) {
        throw new DomainError('ADS_MONTH_INVALID', 422, 'Tháng không hợp lệ (định dạng YYYY-MM)');
      }

      const rawAccountId = c.req.query('adAccountId');
      let adAccountId: string | undefined;
      if (rawAccountId !== undefined) {
        const accountParsed = zId.safeParse(rawAccountId);
        if (!accountParsed.success) {
          throw new DomainError('INVALID', 422, 'Mã tài khoản quảng cáo không hợp lệ');
        }
        adAccountId = accountParsed.data;
      }

      const input: AdsManagedSpendInput = {
        ...(rawMonth !== undefined ? { month: rawMonth } : {}),
        ...(adAccountId !== undefined ? { adAccountId } : {}),
      };

      const summary = await runtime.query<AdsManagedSpendSummary>('ads.spend.managed', input, {
        actor: actorOf(user),
        orgId,
      });
      return c.json(summary);
    } catch (error) {
      return problem(c, error);
    }
  });
}
