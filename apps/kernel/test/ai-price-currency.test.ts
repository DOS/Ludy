// SPDX-License-Identifier: AGPL-3.0-only
// Config, query builder, and oRPC contract tests for AI_PRICE_CURRENCY (#7351):
// self-host default (null), explicit VND/USD, BILLING_AI_CURRENCY fallback, mismatch fail-fast, and rolling-deploy compatibility.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import type { AiPriceCurrency } from '@ludy/kernel-contract';
import { kernelQueries } from '@ludy/kernel';
import type { QueryContext, Runtime } from '@ludy/kernel-runtime';
import { loadConfig, resolveAiPriceCurrency } from '../src/config.ts';
import { createRpcHandler, type RpcContext } from '../src/rpc.ts';

const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/ludy',
  AUTH_JWT_SECRET: 's'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  AUTH_SESSION_CHECK: 'jwt',
  PUBLIC_AUTH_URL: 'https://auth.example.test',
  WEB_DIST: '/nonexistent',
};

const VALID_BILLING_ENV = {
  BILLING_ENTITLEMENTS_URL: 'https://billing.example.test/v1/entitlements',
  BILLING_ENTITLEMENTS_KEY_ID: 'key-2026-12',
  BILLING_ENTITLEMENTS_SECRET: 'z'.repeat(40),
  BILLING_AI_CURRENCY: 'VND',
};

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const BUDGET_ID = '33333333-3333-4333-8333-333333333333';

const CONTEXT: RpcContext = {
  orgSlug: 'test-org',
  user: {
    userId: USER_ID,
    email: 'owner@example.test',
    name: 'Owner',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

function makeFakeTrx(responder: (sql: string) => unknown[]) {
  const connection: DatabaseConnection = {
    executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => ({
      rows: responder(query.sql) as unknown as R[],
    }),
    streamQuery: async function* () {
      yield* [];
    },
  };
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  };
  return new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

describe('AI_PRICE_CURRENCY boot config (#7351)', () => {
  it('defaults to null on self-host when neither AI_PRICE_CURRENCY nor BILLING_AI_CURRENCY is set', () => {
    const cfg = loadConfig(BASE_ENV);
    expect(cfg.AI_PRICE_CURRENCY).toBeUndefined();
    expect(cfg.aiPriceCurrency).toBeNull();

    const whitespace = loadConfig({ ...BASE_ENV, AI_PRICE_CURRENCY: '   ' });
    expect(whitespace.AI_PRICE_CURRENCY).toBeUndefined();
    expect(whitespace.aiPriceCurrency).toBeNull();
  });

  it('accepts explicit AI_PRICE_CURRENCY=VND or USD on self-host without billing config', () => {
    const vnd = loadConfig({ ...BASE_ENV, AI_PRICE_CURRENCY: 'VND' });
    expect(vnd.AI_PRICE_CURRENCY).toBe('VND');
    expect(vnd.aiPriceCurrency).toBe('VND');

    const usd = loadConfig({ ...BASE_ENV, AI_PRICE_CURRENCY: 'USD' });
    expect(usd.AI_PRICE_CURRENCY).toBe('USD');
    expect(usd.aiPriceCurrency).toBe('USD');
  });

  it('rejects unsupported AI_PRICE_CURRENCY values at boot', () => {
    expect(() => loadConfig({ ...BASE_ENV, AI_PRICE_CURRENCY: 'EUR' })).toThrow(/AI_PRICE_CURRENCY/);
    expect(() => loadConfig({ ...BASE_ENV, AI_PRICE_CURRENCY: 'vnd' })).toThrow(/AI_PRICE_CURRENCY/);
  });

  it('falls back to BILLING_AI_CURRENCY when AI_PRICE_CURRENCY is unset and accepts matching values', () => {
    const fallbackVnd = loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV });
    expect(fallbackVnd.AI_PRICE_CURRENCY).toBeUndefined();
    expect(fallbackVnd.aiPriceCurrency).toBe('VND');

    const fallbackUsd = loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, BILLING_AI_CURRENCY: 'USD' });
    expect(fallbackUsd.aiPriceCurrency).toBe('USD');

    const matched = loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, AI_PRICE_CURRENCY: 'VND' });
    expect(matched.aiPriceCurrency).toBe('VND');
  });

  it('fails fast when both AI_PRICE_CURRENCY and BILLING_AI_CURRENCY are set to different values', () => {
    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, AI_PRICE_CURRENCY: 'USD', BILLING_AI_CURRENCY: 'VND' }),
    ).toThrow(/AI_PRICE_CURRENCY \(USD\) and BILLING_AI_CURRENCY \(VND\) must match/);

    expect(() =>
      loadConfig({ ...BASE_ENV, ...VALID_BILLING_ENV, AI_PRICE_CURRENCY: 'VND', BILLING_AI_CURRENCY: 'USD' }),
    ).toThrow(/AI_PRICE_CURRENCY \(VND\) and BILLING_AI_CURRENCY \(USD\) must match/);

    expect(resolveAiPriceCurrency({})).toBeNull();
    expect(resolveAiPriceCurrency({ AI_PRICE_CURRENCY: 'USD', BILLING_AI_CURRENCY: 'USD' })).toBe('USD');
  });

  it('forwards AI_PRICE_CURRENCY in docker-compose.yml and documents it in .env.example', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../docker-compose.yml', import.meta.url)), 'utf8');
    const envExample = readFileSync(fileURLToPath(new URL('../../../.env.example', import.meta.url)), 'utf8');
    expect(compose).toContain('AI_PRICE_CURRENCY: ${AI_PRICE_CURRENCY:-}');
    expect(envExample).toContain('AI_PRICE_CURRENCY=');
  });
});

describe('kernelQueries and oRPC currency exposure (#7351)', () => {
  it.each<AiPriceCurrency | null>(['VND', 'USD', null])(
    'stamps currency=%s on kernel.agent.budgets.list and kernel.ai.usage.report',
    async (currency) => {
      const queries = kernelQueries({ inboundDomain: null, aiPriceCurrency: currency });
      const budgetsQuery = queries.find((q) => q.name === 'kernel.agent.budgets.list');
      const usageQuery = queries.find((q) => q.name === 'kernel.ai.usage.report');
      expect(budgetsQuery).toBeDefined();
      expect(usageQuery).toBeDefined();

      const trx = makeFakeTrx((querySql) => {
        if (querySql.includes('ludy_kernel.budget_policy')) {
          return [
            {
              id: BUDGET_ID,
              scope: 'org',
              target: '*',
              monthly_limit: '5000000.000000',
              warn_percent: 80,
              hard_stop: true,
              updated_at: new Date('2026-12-01T00:00:00Z'),
              spent: '100000.000000',
            },
          ];
        }
        if (querySql.includes('AS reset_at')) {
          return [
            {
              month: '2026-12',
              reset_at: new Date('2027-01-01T00:00:00Z'),
              spent: '100000.000000',
              calls: 3,
            },
          ];
        }
        return [];
      });
      const ctx = { orgId: ORG_ID, trx } as unknown as QueryContext;

      const listResult = (await budgetsQuery!.handler(ctx, {})) as {
        budgets: Array<{ id: string; currency: AiPriceCurrency | null }>;
      };
      expect(listResult.budgets).toHaveLength(1);
      expect(listResult.budgets[0]?.currency).toBe(currency);

      const usageResult = (await usageQuery!.handler(ctx, {})) as {
        currency: AiPriceCurrency | null;
      };
      expect(usageResult.currency).toBe(currency);
    },
  );

  it.each<AiPriceCurrency | null | undefined>(['VND', 'USD', null, undefined])(
    'serializes agents/budgets and ai/usage cleanly over oRPC when currency is %s',
    async (currency) => {
      const query = vi.fn(async (name: string) => {
        if (name === 'kernel.agent.budgets.list') {
          return {
            budgets: [
              {
                id: BUDGET_ID,
                scope: 'org',
                target: '*',
                monthlyLimit: '5000000',
                warnPercent: 80,
                hardStop: true,
                spent: '100000',
                updatedAt: '2026-12-01T00:00:00.000Z',
                ...(currency !== undefined ? { currency } : {}),
              },
            ],
          };
        }
        if (name === 'kernel.ai.usage.report') {
          return {
            month: '2026-12',
            resetAt: '2027-01-01T00:00:00.000Z',
            spent: '100000',
            calls: 3,
            ...(currency !== undefined ? { currency } : {}),
            byFeature: [],
            byAgent: [],
          };
        }
        throw new Error(`Unexpected query: ${name}`);
      });

      const runtime = {
        installed: () => true,
        forUser: vi.fn(async () => [{ orgId: ORG_ID, slug: 'test-org', name: 'Test Org', role: 'owner' }]),
        query,
      } as unknown as Runtime;

      const handler = createRpcHandler(runtime, { aiEnabled: true });

      const callRpc = async (path: string) => {
        const req = new Request(`http://localhost/api/rpc/${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ json: {} }),
        });
        const matched = await handler.handle(req, { prefix: '/api/rpc', context: CONTEXT });
        if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
        return matched.response;
      };

      const budgetsRes = await callRpc('agents/budgets');
      expect(budgetsRes.status).toBe(200);
      const budgetsBody = ((await budgetsRes.json()) as { json: Array<{ currency?: AiPriceCurrency | null }> }).json;
      expect(budgetsBody).toHaveLength(1);
      expect(budgetsBody[0]?.currency).toBe(currency);

      const usageRes = await callRpc('ai/usage');
      expect(usageRes.status).toBe(200);
      const usageBody = ((await usageRes.json()) as { json: { currency?: AiPriceCurrency | null } }).json;
      expect(usageBody.currency).toBe(currency);
    },
  );
});
