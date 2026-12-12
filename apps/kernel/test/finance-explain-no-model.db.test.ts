// SPDX-License-Identifier: AGPL-3.0-only
// The finance `explain` handlers with and without a model (#8226), over HTTP on PostgreSQL 17.
// - No model configured: no report is read (only the one entity check, finance.explain.access), the answer is `off`, and a caller who may not read the entity is refused as before: a member of another org, an
//   entity of another org, and an entity outside a member's own access (an external accountant limited to the default entity).
// - A model configured (a stand-in reader): the report is read once, with no separate entity check.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import type { ConversationReader } from '../src/conversations-ai.ts';
import { createHttpApp } from '../src/http.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-explain-no-model-0123456789';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  async put(_key: string, bytes: Uint8Array) {
    return `content:${sha256Hex(bytes)}`;
  }
  async get(): Promise<Uint8Array> {
    throw new Error('missing blob');
  }
  async delete() {}
}

// A month that has ended (two months back) and a quarter that has ended (four months back), so the reports do not refuse the period.
const ago = (months: number): Date => {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
};
const ENDED_MONTH = `${ago(2).getUTCFullYear()}-${String(ago(2).getUTCMonth() + 1).padStart(2, '0')}`;
const ENDED_QUARTER = `${ago(4).getUTCFullYear()}-Q${Math.floor(ago(4).getUTCMonth() / 3) + 1}`;

// The five handlers that skip their report when there is no model, with the report each one reads.
const ENDPOINTS = [
  { path: 'financeCashForecast/explain', report: 'finance.cash_forecast', body: {}, off: { ai: 'off', text: null } },
  { path: 'financeOverview/explain', report: 'finance.overview', body: { range: 'last_30_days' }, off: { ai: 'off', text: null } },
  { path: 'financeExpenseVariance/explain', report: 'finance.expense_variance', body: { month: ENDED_MONTH }, off: { ai: 'off', notes: [] } },
  { path: 'financeUnusualEntries/explain', report: 'finance.unusual_entries.list', body: { month: ENDED_MONTH }, off: { ai: 'off', notes: [] } },
  { path: 'financeQuarterSummary/explain', report: 'finance.quarter_summary', body: { quarter: ENDED_QUARTER }, off: { ai: 'off', notes: [] } },
] as const;

const suite = ADMIN ? describe : describe.skip;

suite('the finance explain handlers with and without a model (#8226)', () => {
  const dbName = `ludy_test_explain_nomodel_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let runtime: Runtime;
  let appOff: ReturnType<typeof createHttpApp>;
  let appOn: ReturnType<typeof createHttpApp>;
  type Person = { subject: string; email: string; session: string };
  const person = (name: string): Person => ({ subject: randomUUID(), email: `${name}@explain-nomodel.test`, session: randomUUID() });
  const ownerA = person('owner-a');
  const ownerB = person('owner-b');
  const scoped = person('scoped');
  let slugA = '';
  let orgIdA = '';
  let slugB = '';
  let defaultA = '';
  let branchA = '';
  let defaultB = '';

  const token = (who: Person) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const call = async (app: ReturnType<typeof createHttpApp>, who: Person, path: string, body: unknown, slug: string | null) =>
    app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(who)}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify({ json: body }),
    });
  const createOrg = async (who: Person, name: string) => {
    const response = await call(appOff, who, 'org/create', { name, idempotencyKey: randomUUID() }, null);
    expect(response.status).toBe(200);
    return ((await response.json()) as { json: { slug: string; orgId: string } }).json;
  };
  const defaultEntity = (orgId: string) => admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
  // The runtime object is frozen, so it cannot be spied on: the app gets a stand-in that forwards every call and
  // records the names of the queries run.
  const seen: string[] = [];
  const names = () => seen.filter((n) => n.startsWith('finance.'));
  let readerCalls = 0;

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const db: Db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({ DATABASE_URL: appUrl.toString(), AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    const counting = new Proxy({} as Runtime, {
      get: (_target, prop) => {
        const value = (runtime as unknown as Record<string | symbol, unknown>)[prop];
        if (typeof value !== 'function') return value;
        if (prop === 'query') return (name: string, ...rest: unknown[]) => { seen.push(String(name)); return (value as (...a: unknown[]) => unknown).call(runtime, name, ...rest); };
        return (value as (...a: unknown[]) => unknown).bind(runtime);
      },
    });
    const deps = { config, runtime: counting, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool };
    appOff = createHttpApp({ ...deps, aiEnabled: false });
    // A stand-in reader that refuses every note: the answer is then not `off`, and the report has been read.
    const refuse = async () => {
      readerCalls++;
      return { kind: 'none' as const, code: 'stand-in' };
    };
    const reader = {
      cashForecastSentence: refuse,
      overviewSentence: refuse,
      expenseVarianceNotes: refuse,
      unusualEntriesNotes: refuse,
      quarterSummaryNotes: refuse,
      monthEndSummary: async () => {
        readerCalls++;
        return {
          kind: 'summary' as const,
          summary: 'LLM summary',
          topActions: [{ actionKey: 'lock_period' as const, reason: 'Period is clean and ready to lock.' }],
        };
      },
      suggestExportTemplate: async () => {
        readerCalls++;
        return {
          aiStatus: 'ok' as const,
          sheetName: 'AI',
          dateFormat: 'DD/MM/YYYY' as const,
          columns: [{ header: 'Ngày', fieldKey: 'entryDate' as const }],
        };
      },
    } as unknown as ConversationReader;
    appOn = createHttpApp({ ...deps, aiEnabled: false, conversationReader: reader });

    const a = await createOrg(ownerA, 'Công ty A');
    const b = await createOrg(ownerB, 'Công ty B');
    slugA = a.slug;
    orgIdA = a.orgId;
    slugB = b.slug;
    defaultA = await defaultEntity(a.orgId);
    defaultB = await defaultEntity(b.orgId);
    branchA = await admin(async (c) => {
      const owner = (await c.query<{ user_id: string }>("SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner'", [a.orgId])).rows[0]?.user_id;
      return (await c.query<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [a.orgId, owner])).rows[0]?.id as string;
    });
    // An external accountant limited to the default entity of org A: authenticate once so the account exists, then make them a member with that one assignment.
    await call(appOff, scoped, 'me/get', {}, null);
    await admin(async (c) => {
      const userId = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.user_account WHERE subject = $1', [scoped.subject])).rows[0]?.id as string;
      const orgId = orgIdA;
      const owner = (await c.query<{ user_id: string }>("SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner'", [orgId])).rows[0]?.user_id;
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, userId]);
      await c.query("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [orgId, userId, defaultA, owner]);
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  for (const endpoint of ENDPOINTS) {
    describe(endpoint.path, () => {
      it('with no model reads no report, makes the entity check once and answers off', async () => {
        seen.length = 0;
        const response = await call(appOff, ownerA, endpoint.path, endpoint.body, slugA);
        const calls = names();
        expect(response.status).toBe(200);
        // The whole body, so a change of the `off` a handler carries fails here.
        expect(((await response.json()) as { json: unknown }).json).toEqual(endpoint.off);
        expect(calls).toEqual(['finance.explain.access']);
      });

      it('with no model still refuses an entity of another org, an entity outside the member\'s access and a member of another org', async () => {
        const other = await call(appOff, ownerA, endpoint.path, { ...endpoint.body, legalEntityId: defaultB }, slugA);
        expect(other.status).toBe(403);
        expect(JSON.stringify(await other.json())).toContain('LEGAL_ENTITY_NOT_ALLOWED');
        // The accountant limited to the default entity: their own entity answers off, the branch is refused.
        const own = await call(appOff, scoped, endpoint.path, { ...endpoint.body, legalEntityId: defaultA }, slugA);
        expect(own.status).toBe(200);
        const branch = await call(appOff, scoped, endpoint.path, { ...endpoint.body, legalEntityId: branchA }, slugA);
        expect(branch.status).toBe(403);
        expect(JSON.stringify(await branch.json())).toContain('LEGAL_ENTITY_NOT_ALLOWED');
        // The owner of org B has no seat in org A.
        const stranger = await call(appOff, ownerB, endpoint.path, endpoint.body, slugA);
        expect(stranger.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(await stranger.json())).not.toContain('"ai"');
        // And org A's entity is not readable from org B's own page either.
        const crossed = await call(appOff, ownerB, endpoint.path, { ...endpoint.body, legalEntityId: defaultA }, slugB);
        expect(crossed.status).toBe(403);
      });

      it('with no model answers off for a period that is not over yet (the report would have refused it), not an access refusal', async () => {
        const future = endpoint.path.includes('Quarter') ? { quarter: `${new Date().getUTCFullYear()}-Q4` } : endpoint.path.includes('Variance') || endpoint.path.includes('Unusual') ? { month: `${new Date().getUTCFullYear() + 1}-01` } : null;
        if (!future) return;
        const response = await call(appOff, ownerA, endpoint.path, future, slugA);
        expect(response.status).toBe(200);
        expect(((await response.json()) as { json: unknown }).json).toEqual(endpoint.off);
      });

      it('with a model checks kill switch, reads the report once and makes no separate entity check', async () => {
        seen.length = 0;
        const response = await call(appOn, ownerA, endpoint.path, endpoint.body, slugA);
        const calls = names();
        expect(response.status).toBe(200);
        expect(((await response.json()) as { json: { ai: string } }).json.ai).not.toBe('off');
        expect(calls).toEqual(['finance.ly_ops.kill_switch.check', endpoint.report, 'finance.ly_ops.kill_switch.check']);
      });
    });
  }

  describe('AI kill-switch enforcement and Month-End report cache (#8356)', () => {
    it('does not double-compute tax_risk_audit.period when crossAudit and summary run on load', async () => {
      seen.length = 0;
      const [auditRes, summaryRes] = await Promise.all([
        call(appOn, ownerA, 'financeMonthEnd/crossAudit', { month: ENDED_MONTH }, slugA),
        call(appOn, ownerA, 'financeMonthEnd/summary', { month: ENDED_MONTH, lang: 'vi' }, slugA),
      ]);
      expect(auditRes.status).toBe(200);
      expect(summaryRes.status).toBe(200);
      const auditCalls = names().filter((n) => n === 'finance.tax_risk_audit.period');
      expect(auditCalls).toHaveLength(1);
    });

    it('engaging the finance kill switch stops LLM calls on explain*, financeMonthEnd.summary, and exportTemplates.suggest', async () => {
      const stopRes = await call(
        appOn,
        ownerA,
        'agents/stop',
        { scope: 'module', target: 'finance', reason: 'kill-switch test #8356', idempotencyKey: randomUUID() },
        slugA,
      );
      expect(stopRes.status).toBe(200);

      seen.length = 0;
      readerCalls = 0;

      const explainRes = await call(appOn, ownerA, 'financeOverview/explain', { range: 'last_30_days' }, slugA);
      expect(explainRes.status).toBe(200);
      expect(((await explainRes.json()) as { json: unknown }).json).toEqual({ ai: 'off', text: null });
      expect(names()).toEqual(['finance.ly_ops.kill_switch.check', 'finance.explain.access']);

      const monthCloseRes = await call(appOn, ownerA, 'financeMonthClose/explain', { month: ENDED_MONTH, lang: 'vi' }, slugA);
      expect(monthCloseRes.status).toBe(200);
      expect(((await monthCloseRes.json()) as { json: unknown }).json).toEqual({ ai: 'off', text: null, order: [] });

      const summaryRes = await call(appOn, ownerA, 'financeMonthEnd/summary', { month: ENDED_MONTH, lang: 'vi' }, slugA);
      expect(summaryRes.status).toBe(200);
      const summaryJson = ((await summaryRes.json()) as { json: { ai: string; fallback: boolean } }).json;
      expect(summaryJson.ai).toBe('off');
      expect(summaryJson.fallback).toBe(true);

      const suggestRes = await call(
        appOn,
        ownerA,
        'exportTemplates/suggest',
        { voucherKind: 'cash', prompt: 'unknown custom columns xyz', language: 'en' },
        slugA,
      );
      expect(suggestRes.status).toBe(200);
      const suggestJson = ((await suggestRes.json()) as { json: { source: string; aiStatus: string } }).json;
      expect(suggestJson.source).toBe('deterministic');
      expect(suggestJson.aiStatus).toBe('off');

      expect(readerCalls).toBe(0);
    });
  });
});
